import {
	cents,
	createOrderFromCart,
	currency,
	expireOrders,
	idempotencyKey,
	type Order,
	orderId as brandOrderId,
	type OrderStore,
	productId as brandProductId,
	reservationId as brandReservationId,
	settleOrder,
	sku as brandSku,
} from "@urumi.ai/otta-domain";
import { FakePaymentGateway } from "@urumi.ai/otta-domain/testing";
import { beforeEach, describe, expect, test } from "vitest";
import { makeOrderHarness, type OrderHarness } from "./fake-harness.js";

describe("settleOrder", () => {
	let h: OrderHarness;
	beforeEach(() => {
		h = makeOrderHarness();
	});

	async function pendingPhysical(key = "k1"): Promise<Order> {
		await h.seedPhysical({
			productId: "p1",
			sku: "SKU-1",
			priceCents: 1500,
			title: "Widget",
			onHand: 5,
		});
		const cartId = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "physical" }]);
		const res = await createOrderFromCart(h.createDeps, {
			cartId,
			idempotencyKey: idempotencyKey(key),
			buyerRef: "buyer@example.com",
			paymentMethod: "stripe",
		});
		if (!res.ok) throw new Error(`seed order failed: ${res.reason}`);
		return res.order;
	}

	async function pendingDigital(key = "kd"): Promise<Order> {
		await h.seedDigital({ productId: "d1", sku: "DIG-1", priceCents: 900, title: "Ebook" });
		const cartId = await h.cartWith([{ sku: "DIG-1", productId: "d1", qty: 1, kind: "digital" }]);
		const res = await createOrderFromCart(h.createDeps, {
			cartId,
			idempotencyKey: idempotencyKey(key),
			buyerRef: "buyer@example.com",
			paymentMethod: "stripe",
		});
		if (!res.ok) throw new Error(`seed digital order failed: ${res.reason}`);
		return res.order;
	}

	function evt(
		order: Order,
		over: Partial<{ dedupeKey: string; amount: number; outcome: "succeeded" | "failed" }> = {},
	) {
		return h.stripeGw.webhook({
			outcome: over.outcome ?? "succeeded",
			orderId: order.id,
			providerRef: "pi_1",
			amount: over.amount ?? order.totals.total,
			currency: "USD",
			dedupeKey: over.dedupeKey ?? "evt-1",
		});
	}

	test("verified confirmation flips pending→paid and commits the reservation (physical)", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		const res = await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		expect(res.ok).toBe(true);
		expect((await h.orderStore.getById(order.id))?.state).toBe("paid");
		expect(h.inventory.reservationState(reservationId)).toBe("committed");
		expect(h.orderStore.payments(order.id)).toHaveLength(1);
	});

	test("verified confirmation on a digital line grants an entitlement", async () => {
		const order = await pendingDigital();
		const raw = h.stripeGw.webhook({
			outcome: "succeeded",
			orderId: order.id,
			providerRef: "rcpt_1",
			amount: order.totals.total,
			currency: "USD",
			dedupeKey: "rcpt-1",
		});
		const res = await settleOrder(h.settleDeps, h.stripeGw, raw);
		expect(res.ok).toBe(true);
		expect((await h.orderStore.getById(order.id))?.state).toBe("paid");
		expect(await h.entitlementStore.check({ orderId: order.id, sku: brandSku("DIG-1") })).toBe(
			true,
		);
	});

	test("replayed confirmation with same dedupeKey settles once (no-op on redelivery)", async () => {
		const order = await pendingPhysical();
		await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		const replay = await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		expect(replay.ok).toBe(true);
		if (replay.ok) expect(replay.noop).toBe(true);
		expect(h.orderStore.payments(order.id)).toHaveLength(1); // recorded once
		expect(h.paymentEventStore.anomalies()).toHaveLength(0);
	});

	test("already-paid order + late confirmation is a no-op (webhook-before-redirect)", async () => {
		const order = await pendingPhysical();
		await settleOrder(h.settleDeps, h.stripeGw, evt(order, { dedupeKey: "evt-A" }));
		// A DIFFERENT event id (passes dedupe) arriving after paid → no-op success.
		const late = await settleOrder(h.settleDeps, h.stripeGw, evt(order, { dedupeKey: "evt-B" }));
		expect(late.ok).toBe(true);
		if (late.ok) expect(late.noop).toBe(true);
		expect((await h.orderStore.getById(order.id))?.state).toBe("paid");
	});

	test("amount/currency mismatch is rejected and recorded as anomaly", async () => {
		const order = await pendingPhysical();
		const res = await settleOrder(h.settleDeps, h.stripeGw, evt(order, { amount: 999 }));
		expect(res).toEqual({ ok: false, reason: "AMOUNT_MISMATCH" });
		expect((await h.orderStore.getById(order.id))?.state).toBe("pending");
		expect(h.paymentEventStore.anomalies().some((a) => a.kind === "AMOUNT_MISMATCH")).toBe(true);
	});

	test("invalid signature confirmation is rejected", async () => {
		const order = await pendingPhysical();
		const raw = h.stripeGw.webhook(
			{
				outcome: "succeeded",
				orderId: order.id,
				providerRef: "pi_1",
				amount: order.totals.total,
				currency: "USD",
				dedupeKey: "evt-1",
			},
			{ badSignature: true },
		);
		const res = await settleOrder(h.settleDeps, h.stripeGw, raw);
		expect(res).toEqual({ ok: false, reason: "INVALID_SIGNATURE" });
		expect((await h.orderStore.getById(order.id))?.state).toBe("pending");
	});

	test("payment_failed keeps the order pending and its reservation adopted (ADR-0022)", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		expect(h.inventory.onHand("SKU-1")).toBe(4); // 5 - 1 reserved
		const res = await settleOrder(h.settleDeps, h.stripeGw, evt(order, { outcome: "failed" }));
		expect(res).toMatchObject({ ok: true, noop: true });
		expect((await h.orderStore.getById(order.id))?.state).toBe("pending");
		expect(h.inventory.reservationState(reservationId)).toBe("adopted");
		expect(h.inventory.onHand("SKU-1")).toBe(4); // still held for the retry
		expect(h.paymentEventStore.anomalies()).toHaveLength(0);
	});

	test("order-expiry guarded transition (pending→expired) releases the adopted reservation exactly once", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		h.clock.advance(16 * 60 * 1000);
		const first = await expireOrders(h.expireDeps);
		const second = await expireOrders(h.expireDeps); // double-sweep race
		expect(first).toBe(1);
		expect(second).toBe(0);
		expect((await h.orderStore.getById(order.id))?.state).toBe("expired");
		expect(h.inventory.reservationState(reservationId)).toBe("released");
		expect(h.inventory.onHand("SKU-1")).toBe(5); // returned exactly once
	});

	test("a mismatched-amount verified duplicate on an ALREADY-PAID order is a no-op success — no false AMOUNT_MISMATCH, only the low-severity PAID_AMOUNT_MISMATCH, no wrong-amount side-effects", async () => {
		const order = await pendingPhysical();
		const paid = await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		expect(paid.ok).toBe(true);
		expect((await h.orderStore.getById(order.id))?.state).toBe("paid");

		// Review G6: a stray verified duplicate (fresh dedupe key) carrying a WRONG
		// amount lands on the already-settled order. The order settled correctly —
		// this must be the terminal-state no-op, never a false AMOUNT_MISMATCH.
		const dup = await settleOrder(
			h.settleDeps,
			h.stripeGw,
			evt(order, { amount: 1, dedupeKey: "evt-stray" }),
		);
		expect(dup.ok).toBe(true);
		if (dup.ok) expect(dup.noop).toBe(true);
		// Never AMOUNT_MISMATCH; the stray is kept as the informational kind (#35).
		expect(h.paymentEventStore.anomalies().map((a) => a.kind)).toEqual(["PAID_AMOUNT_MISMATCH"]);
		expect((await h.orderStore.getById(order.id))?.reconciliationFlag).toBeNull();
		// And the wrong-amount confirmation re-drove nothing: one payment record.
		expect(h.orderStore.payments(order.id)).toHaveLength(1);
	});

	/** A stale order (the pre-guard two-tab artifact) whose single line points at
	 *  a reservation ANOTHER order owns — the shape the scoped release must
	 *  tolerate forever, even though the cart fence now prevents minting new ones. */
	async function staleOrderPointingAt(reservationId: string, suffix: string): Promise<void> {
		await h.orderStore.createFromCart({
			orderId: brandOrderId(`o-stale-${suffix}`),
			cartId: `cart-stale-${suffix}`,
			currency: currency("USD"),
			idempotencyKey: idempotencyKey(`k-stale-${suffix}`),
			holdExpiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
			buyerRef: "stale@example.com",
			paymentMethod: "stripe",
			lines: [
				{
					productId: brandProductId("p1"),
					sku: brandSku("SKU-1"),
					title: "Widget",
					unitPrice: cents(1500),
					currency: currency("USD"),
					quantity: 1,
					fulfillmentKind: "physical",
					reservationId: brandReservationId(reservationId),
				},
			],
			totals: { subtotal: cents(1500), total: cents(1500), currency: currency("USD") },
		});
	}

	test("expireOrders releases ONLY reservations adopted by the expiring order — a foreign order's adopted hold is untouched (scoped release)", async () => {
		const owner = await pendingPhysical("k-owner");
		const r1 = owner.lines[0]!.reservationId!;
		expect(h.inventory.reservationState(r1)).toBe("adopted");

		await staleOrderPointingAt(r1, "a");
		h.clock.advance(2 * 60_000); // the stale TTL passes; the owner's 15-min hold is live

		const expired = await expireOrders(h.expireDeps);
		expect(expired).toBe(1); // the stale order expires…
		// …but the OWNER's adopted hold is not released and stock does not return —
		// otherwise the live checkout's stock is resold and its later commit is a
		// false COMMIT_LOST.
		expect(h.inventory.reservationState(r1)).toBe("adopted");
		expect(h.inventory.onHand("SKU-1")).toBe(4);
	});

	test("expireOrders survives a stale order pointing at a COMMITTED foreign reservation — no throw, the commit stands", async () => {
		const owner = await pendingPhysical("k-owner2");
		const r1 = owner.lines[0]!.reservationId!;
		await settleOrder(h.settleDeps, h.stripeGw, evt(owner)); // paid → committed
		expect(h.inventory.reservationState(r1)).toBe("committed");

		await staleOrderPointingAt(r1, "b");
		h.clock.advance(2 * 60_000);

		// An unscoped release would throw on the committed state and crash EVERY
		// subsequent sweep run; the scoped release is a silent skip.
		await expect(expireOrders(h.expireDeps)).resolves.toBe(1);
		expect(h.inventory.reservationState(r1)).toBe("committed");
	});

	test("commit that matches 0 rows because the adopted hold was lost (released) records a payment_events anomaly + flags manual reconciliation — never a silent no-op", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		// Simulate a stray release of the adopted hold (invariant violation).
		await h.inventory.release(reservationId);
		const res = await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		expect(res.ok).toBe(true); // money received; the order is paid
		const settled = await h.orderStore.getById(order.id);
		expect(settled?.state).toBe("paid");
		expect(settled?.reconciliationFlag).not.toBeNull();
		expect(h.paymentEventStore.anomalies().some((a) => a.kind === "COMMIT_LOST")).toBe(true);
	});

	test("a lost commit never overwrites a flag written on the order DURING the commit (issue #364)", async () => {
		const order = await pendingPhysical();
		await h.inventory.release(order.lines[0]!.reservationId!);
		const inventoryStore = h.settleDeps.inventoryStore;
		const racing = Object.assign(Object.create(inventoryStore) as typeof inventoryStore, {
			async commitMany(ids: Parameters<typeof inventoryStore.commitMany>[0]) {
				await h.orderStore.flagReconciliation(order.id, "an anomaly raised meanwhile");
				return inventoryStore.commitMany(ids);
			},
		});
		const res = await settleOrder(
			{ ...h.settleDeps, inventoryStore: racing },
			h.stripeGw,
			evt(order),
		);
		expect(res.ok).toBe(true);
		expect((await h.orderStore.getById(order.id))?.reconciliationFlag).toBe(
			"an anomaly raised meanwhile",
		);
	});

	test("a paid order with TWO physical lines both concurrently lost records EXACTLY 2 COMMIT_LOST anomalies + flags reconciliation (batched commitMany must not collapse N→1)", async () => {
		// PR B fidelity: commitMany returns BOTH lost ids, and settle records one
		// anomaly + one flag write per lost line off the SAME stale null flag — a
		// 1-lost test cannot catch a regression that collapses N lost lines to one.
		await h.seedPhysical({ productId: "p1", sku: "SKU-1", priceCents: 500, title: "A", onHand: 5 });
		await h.seedPhysical({ productId: "p2", sku: "SKU-2", priceCents: 700, title: "B", onHand: 5 });
		const cartId = await h.cartWith([
			{ sku: "SKU-1", productId: "p1", qty: 1, kind: "physical" },
			{ sku: "SKU-2", productId: "p2", qty: 1, kind: "physical" },
		]);
		const created = await createOrderFromCart(h.createDeps, {
			cartId,
			idempotencyKey: idempotencyKey("k-2lost"),
			buyerRef: "buyer@example.com",
			paymentMethod: "stripe",
		});
		if (!created.ok) throw new Error(`seed order failed: ${created.reason}`);
		const order = created.order;
		// Stray-release BOTH adopted holds (the resold-under-paid invariant break).
		for (const line of order.lines) {
			await h.inventory.release(line.reservationId!);
		}

		const res = await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		expect(res.ok).toBe(true); // money received; the order is paid
		const settled = await h.orderStore.getById(order.id);
		expect(settled?.state).toBe("paid");
		// The flag write is compare-and-set on "unflagged": the FIRST lost line's flag
		// lands, the second's is refused; both lines are in the anomalies.
		expect(settled?.reconciliationFlag).toMatch(/^commit lost for reservation /);
		const commitLost = h.paymentEventStore.anomalies().filter((a) => a.kind === "COMMIT_LOST");
		expect(commitLost).toHaveLength(2);
		expect(settled?.reconciliationFlag).toBe(
			`commit lost for reservation ${commitLost[0]!.detail.split(" ").at(-1)!}`,
		);
	});

	test("commit on an already-committed reservation (idempotent replay) is a benign no-op, not an anomaly", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		await settleOrder(h.settleDeps, h.stripeGw, evt(order));
		// A direct re-commit of the now-committed reservation is a benign no-op.
		await expect(h.inventory.commit(reservationId)).resolves.toBeUndefined();
		expect(h.inventory.reservationState(reservationId)).toBe("committed");
		expect(h.paymentEventStore.anomalies()).toHaveLength(0);
	});

	// -- review round: mid-flight flip loss (F1) + crash-window resumption (F2) --

	/** An OrderStore wrapper whose markPaid first lets the expiry sweep win —
	 *  forcing the exact load→(expire)→flip interleave of F1. */
	function raceExpiryIntoMarkPaid(): OrderStore {
		return {
			createFromCart: (i) => h.orderStore.createFromCart(i),
			getById: (id) => h.orderStore.getById(id),
			getByIdempotencyKey: (k) => h.orderStore.getByIdempotencyKey(k),
			peekByIdempotencyKey: (k) => h.orderStore.peekByIdempotencyKey(k),
			markPaid: async (id) => {
				await expireOrders(h.expireDeps);
				return h.orderStore.markPaid(id);
			},
			expire: (id, at) => h.orderStore.expire(id, at),
			expireWithOrder: (id, at) => h.orderStore.expireWithOrder(id, at),
			listExpirable: (at) => h.orderStore.listExpirable(at),
			countOpenOfflineOrders: (i) => h.orderStore.countOpenOfflineOrders(i),
			listAwaitingPaymentBefore: (b, l) => h.orderStore.listAwaitingPaymentBefore(b, l),
			recordPayment: (i) => h.orderStore.recordPayment(i),
			recordPaymentIntent: (i) => h.orderStore.recordPaymentIntent(i),
			listPaymentIntents: (id) => h.orderStore.listPaymentIntents(id),
			listIntentCancelsDue: (now, limit) => h.orderStore.listIntentCancelsDue(now, limit),
			updatePaymentIntentCancel: (id, intent, u) =>
				h.orderStore.updatePaymentIntentCancel(id, intent, u),
			readOrderLedger: (id) => h.orderStore.readOrderLedger(id),
			scheduleRefundRetry: (id, key, retry) => h.orderStore.scheduleRefundRetry(id, key, retry),
			listRefundRetriesDue: (now, limit) => h.orderStore.listRefundRetriesDue(now, limit),
			listRefundRetriesStale: (cutoff, limit) => h.orderStore.listRefundRetriesStale(cutoff, limit),
			getCapturedPayments: (id) => h.orderStore.getCapturedPayments(id),
			listRefunds: (id) => h.orderStore.listRefunds(id),
			getRefundByIdempotencyKey: (k) => h.orderStore.getRefundByIdempotencyKey(k),
			recordRefund: (i) => h.orderStore.recordRefund(i),
			reserveRefund: (i) => h.orderStore.reserveRefund(i),
			finalizeRefund: (i) => h.orderStore.finalizeRefund(i),
			voidRefund: (k) => h.orderStore.voidRefund(k),
			markRefundUnverified: (k) => h.orderStore.markRefundUnverified(k),
			voidUnverifiedRefund: (i) => h.orderStore.voidUnverifiedRefund(i),
			flagReconciliation: (id, d, g) => h.orderStore.flagReconciliation(id, d, g),
			resolveReconciliation: (i) => h.orderStore.resolveReconciliation(i),
			recordFulfillment: (i) => h.orderStore.recordFulfillment(i),
			cancelOrder: (i) => h.orderStore.cancelOrder(i),
			completeCancellationRestock: (i) => h.orderStore.completeCancellationRestock(i),
			recordCancellationRestockFailure: (id, key, opts) =>
				h.orderStore.recordCancellationRestockFailure(id, key, opts),
			getReturnByIdempotencyKey: (k) => h.orderStore.getReturnByIdempotencyKey(k),
			recordReturn: (i) => h.orderStore.recordReturn(i),
			completeReturnRestock: (i) => h.orderStore.completeReturnRestock(i),
			attachReturnRefund: (i) => h.orderStore.attachReturnRefund(i),
			transition: (i) => h.orderStore.transition(i),
			listForCustomer: (c) => h.orderStore.listForCustomer(c),
			listEventsForOrder: (id) => h.orderStore.listEventsForOrder(id),
			listOrders: (f, p) => h.orderStore.listOrders(f, p),
			countOrders: (f) => h.orderStore.countOrders(f),
			linkGuestOrders: (c, ref) => h.orderStore.linkGuestOrders(c, ref),
			claimNextEmail: (now, lease) => h.orderStore.claimNextEmail(now, lease),
			enqueueNotice: (id, notice) => h.orderStore.enqueueNotice(id, notice),
			claimNextEmailForOrder: (id, now, lease, o) =>
				h.orderStore.claimNextEmailForOrder(id, now, lease, o),
			markEmailSent: (id, now) => h.orderStore.markEmailSent(id, now),
			markEmailSkipped: (id, now) => h.orderStore.markEmailSkipped(id, now),
			rescheduleEmail: (id, at) => h.orderStore.rescheduleEmail(id, at),
			releaseEmailClaim: (id) => h.orderStore.releaseEmailClaim(id),
		};
	}

	test("a settle losing the paid flip to a mid-flight expiry records the paid-but-released anomaly and flags reconciliation — never a silent no-op", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		// Past the checkout TTL, but the sweep has not run yet: settle loads the
		// order still `pending`, then the sweep wins between load and flip.
		h.clock.advance(16 * 60 * 1000);
		// A gateway that CANNOT refund (Stripe with no secret key): the
		// late payment cannot be returned automatically, so the flag must stand for
		// a human. The refundable case — refunded, flag resolved — is pinned in
		// `late-payment.test.ts` and the shared `latePaymentContract`.
		const cannotRefund = new FakePaymentGateway({ id: "stripe", refundable: false });
		const res = await settleOrder(
			{ ...h.settleDeps, orderStore: raceExpiryIntoMarkPaid() },
			cannotRefund,
			evt(order),
		);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.noop).toBe(true);
		const fresh = await h.orderStore.getById(order.id);
		expect(fresh?.state).toBe("expired");
		expect(fresh?.reconciliationFlag).not.toBeNull(); // flagged for manual reconciliation
		expect(h.paymentEventStore.anomalies().some((a) => a.kind === "PAID_FLIP_LOST")).toBe(true);
		// The expiry released the stock — which is exactly why this must be loud.
		expect(h.inventory.reservationState(reservationId)).toBe("released");
	});

	test("a settle retry after a crash between dedupe and markPaid completes the settlement", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		// Simulate the crash: the payment_events dedupe row landed, nothing else.
		await h.paymentEventStore.dedupe(
			"evt-crash-a",
			order.id,
			"stripe",
			h.clock.now().toISOString(),
		);
		// The gateway retry re-delivers the SAME event: it must RESUME, not no-op.
		const res = await settleOrder(
			h.settleDeps,
			h.stripeGw,
			evt(order, { dedupeKey: "evt-crash-a" }),
		);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.noop).toBe(false); // it genuinely settled on this drive
		expect((await h.orderStore.getById(order.id))?.state).toBe("paid");
		expect(h.inventory.reservationState(reservationId)).toBe("committed");
		expect(h.orderStore.payments(order.id)).toHaveLength(1);
	});

	test("a settle retry after a crash between markPaid and commit completes the side-effects exactly once", async () => {
		const order = await pendingPhysical();
		const reservationId = order.lines[0]!.reservationId!;
		// Simulate the crash: dedupe row + the paid flip landed; commit/record did not.
		await h.paymentEventStore.dedupe(
			"evt-crash-b",
			order.id,
			"stripe",
			h.clock.now().toISOString(),
		);
		await h.orderStore.markPaid(order.id);
		expect(h.inventory.reservationState(reservationId)).toBe("adopted"); // not yet committed

		const res = await settleOrder(
			h.settleDeps,
			h.stripeGw,
			evt(order, { dedupeKey: "evt-crash-b" }),
		);
		expect(res.ok).toBe(true);
		expect(h.inventory.reservationState(reservationId)).toBe("committed");
		expect(h.orderStore.payments(order.id)).toHaveLength(1);

		// A further retry moves nothing more (exactly once).
		await settleOrder(h.settleDeps, h.stripeGw, evt(order, { dedupeKey: "evt-crash-b" }));
		expect(h.orderStore.payments(order.id)).toHaveLength(1);
		expect(h.paymentEventStore.anomalies()).toHaveLength(0);
	});

	test("a settle retry after a crash between markPaid and grant heals the missing entitlement exactly once", async () => {
		const order = await pendingDigital();
		// Simulate the crash: dedupe + paid flip landed; the grant did not.
		await h.paymentEventStore.dedupe("rcpt-crash", order.id, "stripe", h.clock.now().toISOString());
		await h.orderStore.markPaid(order.id);
		expect(await h.entitlementStore.check({ orderId: order.id, sku: brandSku("DIG-1") })).toBe(
			false,
		);

		const raw = h.stripeGw.webhook({
			outcome: "succeeded",
			orderId: order.id,
			providerRef: "rcpt_crash",
			amount: order.totals.total,
			currency: "USD",
			dedupeKey: "rcpt-crash",
		});
		const res = await settleOrder(h.settleDeps, h.stripeGw, raw);
		expect(res.ok).toBe(true);
		expect(await h.entitlementStore.check({ orderId: order.id, sku: brandSku("DIG-1") })).toBe(
			true,
		);
		// A further retry grants nothing more.
		await settleOrder(h.settleDeps, h.stripeGw, raw);
		expect(h.entitlementStore.all()).toHaveLength(1);
	});

	test("ONE receipt settles ONE order: the same dedupe key aimed at a second order is refused", async () => {
		// The cross-order replay. The dedupe key names one payment and the order id
		// a confirmation carries is only the caller's claim, so the amount equality
		// alone would let a receipt already spent on order A settle a second,
		// same-priced order B off one payment — and `recordPayment`'s
		// globally-unique `provider_ref` would swallow the second ledger row, so it
		// would not even show up as a double-spend.
		const first = await pendingDigital("kd-a");
		const second = await pendingDigital("kd-b");
		const receipt = (order: Order) =>
			h.stripeGw.webhook({
				outcome: "succeeded" as const,
				orderId: order.id,
				providerRef: "0xtx-shared",
				amount: order.totals.total,
				currency: "USD",
				dedupeKey: "0xtx-shared",
			});

		expect((await settleOrder(h.settleDeps, h.stripeGw, receipt(first))).ok).toBe(true);
		expect((await h.orderStore.getById(first.id))?.state).toBe("paid");

		const replay = await settleOrder(h.settleDeps, h.stripeGw, receipt(second));
		expect(replay).toEqual({ ok: false, reason: "RECEIPT_REBOUND" });
		// NOTHING moved on the second order — not the state, not the entitlement.
		expect((await h.orderStore.getById(second.id))?.state).toBe("pending");
		expect(await h.entitlementStore.check({ orderId: second.id, sku: brandSku("DIG-1") })).toBe(
			false,
		);
		// The ATTEMPT is recorded against the order it was aimed at.
		const anomaly = h.paymentEventStore.anomalies().find((a) => a.kind === "RECEIPT_REBOUND");
		expect(anomaly?.orderId).toBe(second.id);
		expect(anomaly?.detail).toContain(first.id);
	});

	test("FAILS CLOSED when a duplicate dedupe key's bound order cannot be read back (#448)", async () => {
		// `dedupe` said "already recorded" but the read-back of WHOSE row it is came
		// back empty. The binding is then unproven — and an unproven binding must not
		// be treated as "same order": the receipt is refused, loudly, before anything
		// moves.
		const order = await pendingDigital();
		const raw = h.stripeGw.webhook({
			outcome: "succeeded" as const,
			orderId: order.id,
			providerRef: "pi_unbound",
			amount: order.totals.total,
			currency: "USD",
			dedupeKey: "evt-unbound",
		});
		// Record the key against this very order, then lose the read-back.
		await h.paymentEventStore.dedupe("evt-unbound", order.id, "stripe", "2026-01-01T00:00:00Z");
		const store = h.paymentEventStore;
		const deps = {
			...h.settleDeps,
			paymentEventStore: {
				dedupe: store.dedupe.bind(store),
				recordAnomaly: store.recordAnomaly.bind(store),
				orderForDedupeKey: async () => null,
			},
		};

		const res = await settleOrder(deps, h.stripeGw, raw);
		expect(res).toEqual({ ok: false, reason: "RECEIPT_REBOUND" });
		expect((await h.orderStore.getById(order.id))?.state).toBe("pending");
		expect(await h.entitlementStore.check({ orderId: order.id, sku: brandSku("DIG-1") })).toBe(
			false,
		);
		const anomaly = h.paymentEventStore.anomalies().find((a) => a.kind === "RECEIPT_REBOUND");
		expect(anomaly?.orderId).toBe(order.id);
		expect(anomaly?.detail).toContain("could not be read back");
	});

	test.each(["succeeded", "failed"] as const)(
		"a verified %s event naming an order this store does not have is ORDER_NOT_FOUND and records NO payment_events row (#616)",
		async (outcome) => {
			// Another tenant on a shared Stripe account (WooCommerce's Stripe plugin
			// also sets `metadata.order_id`). The event verified, but there is no order
			// to bind it to, so nothing may be written: an orphan dedupe row could never
			// be pruned (a purge would open the fail-closed RECEIPT_REBOUND arm).
			const res = await settleOrder(
				h.settleDeps,
				h.stripeGw,
				h.stripeGw.webhook({
					outcome,
					orderId: "wc_123",
					providerRef: "pi_foreign",
					amount: 1500,
					currency: "USD",
					dedupeKey: "evt_foreign",
				}),
			);

			// No row: the key is still unclaimed, and nothing is bound to it.
			expect(await h.paymentEventStore.orderForDedupeKey("evt_foreign")).toBeNull();
			// The result names the event and the order, so the caller can log them.
			expect(res).toEqual({
				ok: false,
				reason: "ORDER_NOT_FOUND",
				orderId: "wc_123",
				dedupeKey: "evt_foreign",
			});
			expect(
				await h.paymentEventStore.dedupe(
					"evt_foreign",
					brandOrderId("wc_123"),
					"stripe",
					"2026-01-01T00:00:00Z",
				),
			).toBe(true);
			expect(h.paymentEventStore.anomalies()).toHaveLength(0);
		},
	);

	test("a receipt already bound to order A, resubmitted naming an order that does not exist, moves nothing and keeps A's binding (#616)", async () => {
		// The order read now runs BEFORE the claim, so a rebind aimed at a missing
		// order answers ORDER_NOT_FOUND rather than RECEIPT_REBOUND. Either way
		// nothing can settle — there is no order — and the binding to A is untouched,
		// so a later rebind at a REAL order is still refused.
		const first = await pendingDigital("kd-a");
		const second = await pendingDigital("kd-b");
		const receipt = (orderId: string, amount: number) =>
			h.stripeGw.webhook({
				outcome: "succeeded" as const,
				orderId,
				providerRef: "pi_bound",
				amount,
				currency: "USD",
				dedupeKey: "evt_bound",
			});
		expect((await settleOrder(h.settleDeps, h.stripeGw, receipt(first.id, 900))).ok).toBe(true);

		expect(await settleOrder(h.settleDeps, h.stripeGw, receipt("ord-missing", 900))).toEqual({
			ok: false,
			reason: "ORDER_NOT_FOUND",
			orderId: "ord-missing",
			dedupeKey: "evt_bound",
		});
		expect(await h.paymentEventStore.orderForDedupeKey("evt_bound")).toBe(first.id);

		expect(await settleOrder(h.settleDeps, h.stripeGw, receipt(second.id, 900))).toEqual({
			ok: false,
			reason: "RECEIPT_REBOUND",
		});
		expect((await h.orderStore.getById(second.id))?.state).toBe("pending");
	});

	test("a REDELIVERY of the same receipt to the SAME order still re-drives (not a rebind)", async () => {
		// The refusal above must not catch the legitimate replay the whole
		// claim/resume idiom depends on.
		const order = await pendingDigital();
		const raw = h.stripeGw.webhook({
			outcome: "succeeded" as const,
			orderId: order.id,
			providerRef: "0xtx-same",
			amount: order.totals.total,
			currency: "USD",
			dedupeKey: "0xtx-same",
		});
		expect((await settleOrder(h.settleDeps, h.stripeGw, raw)).ok).toBe(true);
		expect((await settleOrder(h.settleDeps, h.stripeGw, raw)).ok).toBe(true);
		expect(h.paymentEventStore.anomalies()).toHaveLength(0);
		expect(h.entitlementStore.all()).toHaveLength(1);
	});
});
