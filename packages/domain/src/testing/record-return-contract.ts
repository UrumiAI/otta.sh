import { describe, expect, test } from "vitest";
import { NOOP_LOGGER } from "../ports/logger.js";
import { cents, currency as toCurrency } from "../money/cents.js";
import {
	idempotencyKey,
	orderId as toOrderId,
	productId,
	sku,
	type OrderId,
} from "../money/ids.js";
import type { InventoryStore } from "../ports/inventory-store.js";
import type { OrderStore } from "../ports/order-store.js";
import type { Clock } from "../ports/clock.js";
import { recordFulfillment } from "../orders/record-fulfillment.js";
import { recordReturn } from "../orders/record-return.js";
import { getOrderTimeline } from "../orders/order-timeline.js";
import { refundOrder } from "../orders/refund-order.js";
import { CountingIdGen } from "./deterministic.js";
import { FakePaymentGateway } from "./fake-payment-gateway.js";
import { InMemoryOrderNotesStore } from "./in-memory-order-notes-store.js";

const USD = toCurrency("USD");
const UNIT = 500;
const QTY = 3;
const TOTAL = UNIT * QTY;
const ON_HAND = 10;

function skuOf(id: string): string {
	return `SKU-${id}`;
}

export interface RecordReturnHarness {
	orderStore: OrderStore;
	inventoryStore: InventoryStore;
	clock: Clock;
}

export interface RecordReturnContractOptions {
	dialect: string;
}

async function seedShipped(
	h: RecordReturnHarness,
	id: string,
	opts: { secondLine?: boolean; digital?: boolean } = {},
): Promise<OrderId> {
	const oid = toOrderId(id);
	const lineSku = skuOf(id);
	if (opts.digital !== true) await h.inventoryStore.seedOnHand(lineSku, ON_HAND);
	if (opts.secondLine === true) await h.inventoryStore.seedOnHand(`${lineSku}-B`, ON_HAND);
	await h.orderStore.createFromCart({
		orderId: oid,
		cartId: null,
		currency: USD,
		idempotencyKey: idempotencyKey(`seed-${id}`),
		holdExpiresAt: "2099-01-01T00:00:00.000Z",
		buyerRef: "buyer@example.com",
		paymentMethod: "stripe",
		lines: [
			{
				productId: productId("p-ret"),
				sku: sku(lineSku),
				title: "Widget",
				unitPrice: cents(UNIT),
				currency: USD,
				quantity: QTY,
				fulfillmentKind: opts.digital === true ? "digital" : "physical",
				reservationId: null,
			},
			...(opts.secondLine === true
				? [
						{
							productId: productId("p-ret-b"),
							sku: sku(`${lineSku}-B`),
							title: "Widget B",
							unitPrice: cents(UNIT),
							currency: USD,
							quantity: 1,
							fulfillmentKind: "physical" as const,
							reservationId: null,
						},
					]
				: []),
		],
		totals: {
			subtotal: cents(opts.secondLine === true ? TOTAL + UNIT : TOTAL),
			total: cents(opts.secondLine === true ? TOTAL + UNIT : TOTAL),
			currency: USD,
		},
	});
	await h.orderStore.markPaid(oid);
	await h.orderStore.recordPayment({
		orderId: oid,
		gateway: "stripe",
		providerRef: `pi_${id}`,
		amount: cents(opts.secondLine === true ? TOTAL + UNIT : TOTAL),
		currency: USD,
		status: "succeeded",
	});
	await h.orderStore.transition({
		orderId: oid,
		fromState: "paid",
		toState: "processing",
		idempotencyKey: idempotencyKey(`seed-processing-${id}`),
		enqueueEmail: false,
	});
	const shipped = await recordFulfillment(
		{ orderStore: h.orderStore },
		{
			orderId: oid,
			carrier: "UPS",
			trackingNumber: `1Z${id}`,
			recordedBy: "ops",
			idempotencyKey: idempotencyKey(`seed-ship-${id}`),
		},
	);
	if (!shipped.ok) throw new Error(`seed: could not ship ${id}`);
	return oid;
}

async function onHand(h: RecordReturnHarness, id: string): Promise<number> {
	const row = await h.inventoryStore.getOnHand(skuOf(id));
	return row ?? 0;
}

export function recordReturnContract(
	harness: () => RecordReturnHarness,
	_options: RecordReturnContractOptions,
): void {
	describe("recordReturn (issue #826)", () => {
		test("records a partial return of some units on a shipped order", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-partial");
			const gateway = new FakePaymentGateway({ refundable: true });
			const res = await recordReturn(
				{ logger: NOOP_LOGGER, orderStore: h.orderStore, inventoryStore: h.inventoryStore },
				gateway,
				{
					orderId: id,
					lines: [{ sku: sku(skuOf("ret-partial")), quantity: 1, restock: true }],
					reason: "too small",
					returnedBy: "ops",
					idempotencyKey: idempotencyKey("ret-partial-1"),
				},
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.recorded).toBe(true);
			expect(res.returned.lines).toEqual([
				expect.objectContaining({ sku: skuOf("ret-partial"), quantity: 1, restock: true }),
			]);
			expect(res.order.state).toBe("shipped");
			expect(res.order.returns).toHaveLength(1);
		});

		test("returning more than the remaining returnable qty is refused", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-over");
			const gateway = new FakePaymentGateway({ refundable: true });
			const deps = {
				logger: NOOP_LOGGER,
				orderStore: h.orderStore,
				inventoryStore: h.inventoryStore,
			};
			const first = await recordReturn(deps, gateway, {
				orderId: id,
				lines: [{ sku: sku(skuOf("ret-over")), quantity: 2, restock: false }],
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-over-1"),
			});
			expect(first.ok).toBe(true);
			const over = await recordReturn(deps, gateway, {
				orderId: id,
				lines: [{ sku: sku(skuOf("ret-over")), quantity: 2, restock: false }],
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-over-2"),
			});
			expect(over).toEqual({ ok: false, reason: "RETURN_EXCEEDS_RETURNABLE" });
		});

		test("units marked restock go back into stock; units not marked do not", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-stock");
			const before = await onHand(h, "ret-stock");
			const gateway = new FakePaymentGateway({ refundable: true });
			const deps = {
				logger: NOOP_LOGGER,
				orderStore: h.orderStore,
				inventoryStore: h.inventoryStore,
			};
			const restocked = await recordReturn(deps, gateway, {
				orderId: id,
				lines: [{ sku: sku(skuOf("ret-stock")), quantity: 1, restock: true }],
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-stock-1"),
			});
			expect(restocked.ok).toBe(true);
			expect(await onHand(h, "ret-stock")).toBe(before + 1);

			const damaged = await recordReturn(deps, gateway, {
				orderId: id,
				lines: [{ sku: sku(skuOf("ret-stock")), quantity: 1, restock: false }],
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-stock-2"),
			});
			expect(damaged.ok).toBe(true);
			expect(await onHand(h, "ret-stock")).toBe(before + 1);
		});

		test("a full-value return refund moves the order to refunded; a partial one does not", async () => {
			const h = harness();
			const fullId = await seedShipped(h, "ret-full-ref");
			const partId = await seedShipped(h, "ret-part-ref");
			const gateway = new FakePaymentGateway({ refundable: true });
			const deps = {
				logger: NOOP_LOGGER,
				orderStore: h.orderStore,
				inventoryStore: h.inventoryStore,
			};
			const full = await recordReturn(deps, gateway, {
				orderId: fullId,
				lines: [{ sku: sku(skuOf("ret-full-ref")), quantity: QTY, restock: true }],
				refund: { amount: "computed" },
				returnedBy: "ops",
				reason: "changed mind",
				idempotencyKey: idempotencyKey("ret-full-ref-1"),
			});
			expect(full.ok).toBe(true);
			if (!full.ok) return;
			expect(full.fullyRefunded).toBe(true);
			expect(full.order.state).toBe("refunded");
			expect(full.refund?.amount).toBe(TOTAL);

			const part = await recordReturn(deps, gateway, {
				orderId: partId,
				lines: [{ sku: sku(skuOf("ret-part-ref")), quantity: 1, restock: false }],
				refund: { amount: "computed" },
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-part-ref-1"),
			});
			expect(part.ok).toBe(true);
			if (!part.ok) return;
			expect(part.fullyRefunded).toBe(false);
			expect(part.order.state).toBe("shipped");
			expect(part.refund?.amount).toBe(UNIT);
		});

		test("replaying the same idempotency key does not double-restock or double-refund", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-replay");
			const before = await onHand(h, "ret-replay");
			const gateway = new FakePaymentGateway({ refundable: true });
			const deps = {
				logger: NOOP_LOGGER,
				orderStore: h.orderStore,
				inventoryStore: h.inventoryStore,
			};
			const cmd = {
				orderId: id,
				lines: [{ sku: sku(skuOf("ret-replay")), quantity: 1, restock: true }],
				refund: { amount: "computed" as const },
				returnedBy: "ops",
				idempotencyKey: idempotencyKey("ret-replay-1"),
			};
			const first = await recordReturn(deps, gateway, cmd);
			expect(first.ok).toBe(true);
			const replay = await recordReturn(deps, gateway, cmd);
			expect(replay.ok).toBe(true);
			if (!replay.ok) return;
			expect(replay.duplicate).toBe(true);
			expect(await onHand(h, "ret-replay")).toBe(before + 1);
			const refunds = await h.orderStore.listRefunds(id);
			expect(refunds.filter((row) => row.status === "recorded")).toHaveLength(1);
			expect((await h.orderStore.getById(id))?.returns).toHaveLength(1);
		});

		test("a paid order that has not shipped is not returnable", async () => {
			const h = harness();
			const oid = toOrderId("ret-paid");
			await h.inventoryStore.seedOnHand(skuOf("ret-paid"), ON_HAND);
			await h.orderStore.createFromCart({
				orderId: oid,
				cartId: null,
				currency: USD,
				idempotencyKey: idempotencyKey("seed-ret-paid"),
				holdExpiresAt: "2099-01-01T00:00:00.000Z",
				buyerRef: "buyer@example.com",
				paymentMethod: "stripe",
				lines: [
					{
						productId: productId("p-ret"),
						sku: sku(skuOf("ret-paid")),
						title: "Widget",
						unitPrice: cents(UNIT),
						currency: USD,
						quantity: 1,
						fulfillmentKind: "physical",
						reservationId: null,
					},
				],
				totals: { subtotal: cents(UNIT), total: cents(UNIT), currency: USD },
			});
			await h.orderStore.markPaid(oid);
			const res = await recordReturn(
				{ logger: NOOP_LOGGER, orderStore: h.orderStore, inventoryStore: h.inventoryStore },
				new FakePaymentGateway({ refundable: true }),
				{
					orderId: oid,
					lines: [{ sku: sku(skuOf("ret-paid")), quantity: 1, restock: true }],
					returnedBy: "ops",
					idempotencyKey: idempotencyKey("ret-paid-1"),
				},
			);
			expect(res).toEqual({ ok: false, reason: "NOT_RETURNABLE" });
		});

		test("the timeline shows what was returned, when, by whom and why", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-time");
			await recordReturn(
				{ logger: NOOP_LOGGER, orderStore: h.orderStore, inventoryStore: h.inventoryStore },
				new FakePaymentGateway({ refundable: true }),
				{
					orderId: id,
					lines: [{ sku: sku(skuOf("ret-time")), quantity: 1, restock: true }],
					reason: "damaged box",
					returnedBy: "Ada",
					idempotencyKey: idempotencyKey("ret-time-1"),
				},
			);
			const timeline = await getOrderTimeline(
				{
					orderStore: h.orderStore,
					orderNotesStore: new InMemoryOrderNotesStore({
						idGen: new CountingIdGen("note"),
						clock: h.clock,
					}),
				},
				id,
			);
			const entry = timeline?.entries.find((row) => row.kind === "return");
			expect(entry).toMatchObject({
				kind: "return",
				returnedBy: "Ada",
				reason: "damaged box",
				lines: [{ sku: skuOf("ret-time"), quantity: 1, restock: true }],
			});
		});

		test("an explicit refund amount still goes through refundOrder's ceiling", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-ceil");
			const res = await recordReturn(
				{ logger: NOOP_LOGGER, orderStore: h.orderStore, inventoryStore: h.inventoryStore },
				new FakePaymentGateway({ refundable: true }),
				{
					orderId: id,
					lines: [{ sku: sku(skuOf("ret-ceil")), quantity: 1, restock: false }],
					refund: { amount: cents(TOTAL + 1) },
					returnedBy: "ops",
					idempotencyKey: idempotencyKey("ret-ceil-1"),
				},
			);
			expect(res, JSON.stringify(res)).toMatchObject({ ok: false, reason: "REFUND_FAILED" });
			if (res.ok) return;
			// The return is the commit point and is already on file; the refund
			// refused, so no ledger row was written. A same-key retry finishes
			// the refund once the amount is valid.
			expect((await h.orderStore.getById(id))?.returns ?? []).toHaveLength(1);
			expect(await h.orderStore.listRefunds(id)).toHaveLength(0);
		});

		test("a prior amount refund reduces the computed return refund to the remainder", async () => {
			const h = harness();
			const id = await seedShipped(h, "ret-remain");
			const gateway = new FakePaymentGateway({ refundable: true });
			await refundOrder({ logger: NOOP_LOGGER, orderStore: h.orderStore }, gateway, {
				orderId: id,
				amount: cents(UNIT),
				currency: USD,
				refundedBy: "ops",
				idempotencyKey: idempotencyKey("ret-remain-prior"),
			});
			const res = await recordReturn(
				{ logger: NOOP_LOGGER, orderStore: h.orderStore, inventoryStore: h.inventoryStore },
				gateway,
				{
					orderId: id,
					lines: [{ sku: sku(skuOf("ret-remain")), quantity: QTY, restock: false }],
					refund: { amount: "computed" },
					returnedBy: "ops",
					idempotencyKey: idempotencyKey("ret-remain-1"),
				},
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.refund?.amount).toBe(TOTAL - UNIT);
			expect(res.order.state).toBe("refunded");
		});
	});
}
