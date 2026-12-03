import {
	createOrderFromCart,
	dispatchOrderEmails,
	idempotencyKey,
	renderEmail,
	transitionOrderAsAdmin,
	type CreateOrderCommand,
	type PaymentGateway,
} from "@urumi.ai/otta-domain";
import { FakeEmailSender } from "@urumi.ai/otta-domain/testing";
import { beforeEach, describe, expect, test } from "vitest";
import { makeOrderHarness, type OrderHarness } from "./fake-harness.js";

/**
 * ADR-0044: a checkout with an OFFLINE method (cash on delivery).
 *
 *  - Placed: `awaiting_payment` (not pending: it never expires), no intent
 *    recorded, ONE "order received, pay on delivery" email however often the
 *    checkout replays.
 *  - Refused before anything is minted: not offered (the toggle, or no client
 *    key), a cart with nothing to deliver, no address, no phone, the open-order
 *    caps.
 *  - A same-key replay returns its order even after the toggle went off.
 *
 * The gateway is a stand-in with the COD adapter's answers; the adapter itself
 * runs `offlinePaymentGatewayContract`.
 */
const offlineGateway: PaymentGateway = {
	id: "cod",
	refundable: false,
	createIntent: async () => ({ gateway: "cod", intentId: "", clientAction: { kind: "offline" } }),
	verifyConfirmation: async () => ({ ok: false, reason: "UNKNOWN_EVENT" }),
	refund: async () => ({ ok: false, reason: "UNSUPPORTED" }),
	cancelIntent: async () => ({ ok: false, reason: "UNSUPPORTED" }),
};

const ADDRESS = {
	name: "Asha Rao",
	line1: "12 MG Road",
	city: "Pune",
	postalCode: "411001",
	country: "IN",
	phone: "+91 98765 43210",
};

const ON = { enabled: true, clientKey: "net-1", maxOpenPerBuyer: 3, maxOpenPerClient: 3 };

const money = (minor: number, code: string): string => `[${code} ${String(minor)}]`;

describe("createOrderFromCart — an offline (cash-on-delivery) checkout", () => {
	let h: OrderHarness;

	beforeEach(async () => {
		h = makeOrderHarness();
		await h.seedPhysical({
			productId: "p1",
			sku: "SKU-1",
			priceCents: 1250,
			title: "Clay Pot",
			onHand: 50,
		});
		await h.seedDigital({ productId: "d1", sku: "DIG-1", priceCents: 500, title: "Pattern PDF" });
	});

	function place(cartId: string, over: Partial<CreateOrderCommand> = {}) {
		return createOrderFromCart(
			{ ...h.createDeps, gateways: { ...h.createDeps.gateways, cod: offlineGateway } },
			{
				cartId,
				idempotencyKey: idempotencyKey(`checkout:${cartId}`),
				buyerRef: "cash-buyer@example.com",
				paymentMethod: "cod",
				shippingAddress: ADDRESS,
				offline: ON,
				...over,
			},
		);
	}

	const physicalCart = () =>
		h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 2, kind: "physical" }]);

	test("places an awaiting_payment order with no intent and no Stripe call", async () => {
		const res = await place(await physicalCart());
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.order.state).toBe("awaiting_payment");
		expect(res.order.paymentMethod).toBe("cod");
		expect(res.intent).toEqual({ gateway: "cod", intentId: "", clientAction: { kind: "offline" } });
		expect(await h.orderStore.listPaymentIntents(res.order.id)).toEqual([]);
		expect(h.stripeGw.intentCalls).toHaveLength(0);
		expect(await h.orderStore.listExpirable("2999-01-01T00:00:00.000Z")).toEqual([]);
	});

	test("one 'order received, pay on delivery' email, stating the amount due, however often it replays", async () => {
		const cartId = await physicalCart();
		const first = await place(cartId);
		const replay = await place(cartId);
		expect(first.ok && replay.ok).toBe(true);
		if (!first.ok || !replay.ok) return;
		expect(replay.order.id).toBe(first.order.id);

		const emailSender = new FakeEmailSender();
		expect(
			await dispatchOrderEmails({ orderStore: h.orderStore, emailSender, clock: h.clock }),
		).toBe(1);
		expect(emailSender.countByTemplate("order-placed-offline", first.order.id)).toBe(1);
		const data = emailSender.sends[0]?.data ?? {};
		expect(data["settlement"]).toBe("offline");
		const rendered = renderEmail("order-placed-offline", data, { formatMoney: money });
		expect(rendered.subject).toMatch(/^Order received /);
		expect(rendered.text).toContain("You'll pay in cash when it's delivered");
		expect(rendered.text).toContain("[USD 2500]");
		expect(rendered.text).not.toContain("Refunded");
	});

	test("a replay whose first reply was lost returns the order even after cash on delivery was switched off", async () => {
		const cartId = await physicalCart();
		const first = await place(cartId);
		expect(first.ok).toBe(true);
		const replay = await place(cartId, { offline: { enabled: false } });
		expect(replay).toMatchObject({ ok: true, order: { state: "awaiting_payment" } });
	});

	test.each([
		[
			"switched off",
			{ offline: { enabled: false, clientKey: "net-1" } },
			"PAYMENT_METHOD_UNAVAILABLE",
		],
		[
			"no client key (no per-IP limit)",
			{ offline: { enabled: true } },
			"PAYMENT_METHOD_UNAVAILABLE",
		],
		["no address", { shippingAddress: undefined }, "MISSING_SHIPPING_ADDRESS"],
		["no phone", { shippingAddress: { ...ADDRESS, phone: "  " } }, "SHIPPING_PHONE_REQUIRED"],
	] as const)("refused when %s, minting nothing", async (_name, over, reason) => {
		const cartId = await physicalCart();
		const res = await place(cartId, over as Partial<CreateOrderCommand>);
		expect(res).toEqual({ ok: false, reason });
		expect(await h.orderStore.getByIdempotencyKey(idempotencyKey(`checkout:${cartId}`))).toBeNull();
	});

	test("a download-only cart is refused: nothing to deliver, nothing to pay on delivery", async () => {
		const cartId = await h.cartWith([{ sku: "DIG-1", productId: "d1", qty: 1, kind: "digital" }]);
		expect(await place(cartId)).toEqual({ ok: false, reason: "OFFLINE_NEEDS_PHYSICAL" });
	});

	test("the unit cap: an order holding more physical units than the cap is refused, minting nothing; 0 means no cap", async () => {
		// One anonymous order must not hold a SKU's whole stock for the auto-cancel
		// window: the cap is on UNITS (a line may hold thousands), not just orders.
		const big = await h.cartWith([
			{ sku: "SKU-1", productId: "p1", qty: 11, kind: "physical" },
			{ sku: "DIG-1", productId: "d1", qty: 5, kind: "digital" },
		]);
		// Its own reason (#678), so the buyer is told to order fewer items.
		expect(await place(big, { offline: { ...ON, maxUnitsPerOrder: 10 } })).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_TOO_LARGE",
		});
		expect(await h.orderStore.getByIdempotencyKey(idempotencyKey(`checkout:${big}`))).toBeNull();
		// At the cap (digital lines hold no stock and are not counted): placed.
		const atCap = await h.cartWith([
			{ sku: "SKU-1", productId: "p1", qty: 10, kind: "physical" },
			{ sku: "DIG-1", productId: "d1", qty: 5, kind: "digital" },
		]);
		expect((await place(atCap, { offline: { ...ON, maxUnitsPerOrder: 10 } })).ok).toBe(true);
		const uncapped = await h.cartWith([
			{ sku: "SKU-1", productId: "p1", qty: 25, kind: "physical" },
		]);
		expect((await place(uncapped, { offline: { ...ON, maxUnitsPerOrder: 0 } })).ok).toBe(true);
	});

	/**
	 * #678 guard: the unit cap stays AHEAD of the open-order caps (as it already
	 * was), judged from the cart alone. With its own reason, moving it after them
	 * would let an oversized order, placing nothing, tell whether an email or a
	 * network is at its cap (`OFFLINE_ORDER_LIMIT` stays neutral: it never says
	 * orders are open). Nor does it read the store.
	 */
	test("keeps the unit cap ahead of the open-order caps: an oversized order is OFFLINE_ORDER_TOO_LARGE whether or not the buyer is at a cap, and counts nothing", async () => {
		const capped = { ...ON, maxOpenPerBuyer: 1, maxUnitsPerOrder: 10 };
		const big = () => h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 11, kind: "physical" }]);
		const tooLarge = { ok: false, reason: "OFFLINE_ORDER_TOO_LARGE" };
		let counted = 0;
		const count = h.orderStore.countOpenOfflineOrders.bind(h.orderStore);
		h.orderStore.countOpenOfflineOrders = (input) => {
			counted++;
			return count(input);
		};
		expect(await place(await big(), { offline: capped })).toEqual(tooLarge);
		expect(counted).toBe(0);
		expect((await place(await physicalCart(), { offline: capped })).ok).toBe(true);
		// Now at the buyer cap: the oversized order's answer does not change.
		expect(await place(await big(), { offline: capped })).toEqual(tooLarge);
		// A normal-sized one gets the neutral refusal.
		expect(await place(await physicalCart(), { offline: capped })).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_LIMIT",
		});
	});

	/**
	 * #678: a shipped, unpaid order is never auto-cancelled, so it no longer holds
	 * a slot of the per-NETWORK cap (carrier NAT: many honest buyers share it).
	 * It still counts toward its own buyer's cap.
	 */
	test("a shipped unpaid order frees its network's slot but still counts for its buyer", async () => {
		const netCap = { ...ON, maxOpenPerBuyer: 0, maxOpenPerClient: 1 };
		const first = await place(await physicalCart(), { offline: netCap });
		if (!first.ok) throw new Error(`placement refused: ${first.reason}`);
		const other = { buyerRef: "neighbour@example.com" };
		expect(await place(await physicalCart(), { ...other, offline: netCap })).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_LIMIT",
		});
		const shipped = await transitionOrderAsAdmin(
			{
				orderStore: h.orderStore,
				entitlementStore: h.entitlementStore,
				offlinePayment: {
					inventoryStore: h.inventory,
					paymentEventStore: h.paymentEventStore,
					clock: h.clock,
				},
			},
			{
				orderId: first.order.id,
				toState: "shipped_awaiting_payment",
				idempotencyKey: idempotencyKey(`ship:${first.order.id}`),
				actor: "Ops Person",
			},
		);
		expect(shipped).toMatchObject({ ok: true, transitioned: true });
		expect((await place(await physicalCart(), { ...other, offline: netCap })).ok).toBe(true);
		// The first buyer's shipped order is still theirs to pay: at a buyer cap of 1, refused.
		expect(
			await place(await physicalCart(), {
				offline: { ...netCap, clientKey: "net-2", maxOpenPerBuyer: 1, maxOpenPerClient: 0 },
			}),
		).toEqual({ ok: false, reason: "OFFLINE_ORDER_LIMIT" });
	});

	test("the caps: a buyer, or a network, with the maximum open cod orders is refused", async () => {
		for (let i = 0; i < 2; i++) {
			expect(
				(await place(await physicalCart(), { offline: { ...ON, maxOpenPerBuyer: 2 } })).ok,
			).toBe(true);
		}
		expect(await place(await physicalCart(), { offline: { ...ON, maxOpenPerBuyer: 2 } })).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_LIMIT",
		});
		// Another buyer on the same network: the network's cap.
		expect(
			await place(await physicalCart(), {
				buyerRef: "someone-else@example.com",
				offline: { ...ON, maxOpenPerClient: 2 },
			}),
		).toEqual({ ok: false, reason: "OFFLINE_ORDER_LIMIT" });
		// The same buyer elsewhere with no buyer cap: placed.
		expect(
			(
				await place(await physicalCart(), {
					offline: { ...ON, clientKey: "net-2", maxOpenPerBuyer: 0 },
				})
			).ok,
		).toBe(true);
	});

	/**
	 * #700: the buyer's reply stays neutral, but the merchant must be able to tell
	 * WHICH cap refused — a per-network cap tripped by a carrier's shared /48 turns
	 * honest buyers away, and the fix is to raise that cap, not the other. The
	 * refusal is logged naming the cap, with the counts and limits and nothing that
	 * identifies the buyer or the network, and the caller is told the cap(s).
	 */
	test("an open-order cap refusal names the cap that fired: logged without the buyer or the network, and told to the caller", async () => {
		const told: (readonly string[])[] = [];
		const placeTold = (cartId: string, over: Partial<CreateOrderCommand> = {}) =>
			createOrderFromCart(
				{
					...h.createDeps,
					gateways: { ...h.createDeps.gateways, cod: offlineGateway },
					onOfflineCapRefusal: (caps) => {
						told.push(caps);
					},
				},
				{
					cartId,
					idempotencyKey: idempotencyKey(`checkout:${cartId}`),
					buyerRef: "cash-buyer@example.com",
					paymentMethod: "cod",
					shippingAddress: ADDRESS,
					offline: ON,
					...over,
				},
			);
		const netCap = { ...ON, maxOpenPerBuyer: 0, maxOpenPerClient: 1 };
		expect((await placeTold(await physicalCart(), { offline: netCap })).ok).toBe(true);
		expect(told).toEqual([]);
		expect(
			await placeTold(await physicalCart(), {
				buyerRef: "neighbour@example.com",
				offline: netCap,
			}),
		).toEqual({ ok: false, reason: "OFFLINE_ORDER_LIMIT" });
		expect(told).toEqual([["network"]]);
		const warned = h.logger.entries.filter((e) => e.level === "warn");
		expect(warned).toEqual([
			{
				level: "warn",
				message: "[domain] cash on delivery refused OFFLINE_ORDER_LIMIT: the per-network cap fired",
				fields: { caps: ["network"], byBuyer: 0, perBuyer: 0, byNetwork: 1, perNetwork: 1 },
			},
		]);
		// Neither the buyer's email nor the network key reaches the log.
		const logged = JSON.stringify(h.logger.entries);
		expect(logged).not.toContain("neighbour@example.com");
		expect(logged).not.toContain("cash-buyer@example.com");
		expect(logged).not.toContain(ON.clientKey);

		// The buyer's own cap, and both at once.
		const buyerCap = { ...ON, maxOpenPerBuyer: 1, maxOpenPerClient: 0 };
		expect(await placeTold(await physicalCart(), { offline: buyerCap })).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_LIMIT",
		});
		expect(
			await placeTold(await physicalCart(), {
				offline: { ...ON, maxOpenPerBuyer: 1, maxOpenPerClient: 1 },
			}),
		).toEqual({
			ok: false,
			reason: "OFFLINE_ORDER_LIMIT",
		});
		expect(told).toEqual([["network"], ["buyer"], ["buyer", "network"]]);
		expect(h.logger.entries.filter((e) => e.level === "warn").map((e) => e.message)).toEqual([
			"[domain] cash on delivery refused OFFLINE_ORDER_LIMIT: the per-network cap fired",
			"[domain] cash on delivery refused OFFLINE_ORDER_LIMIT: the per-buyer cap fired",
			"[domain] cash on delivery refused OFFLINE_ORDER_LIMIT: the per-buyer and per-network caps fired",
		]);
	});

	test("#700 review: a cap-refusal hook that throws is logged, and the refusal stays the neutral OFFLINE_ORDER_LIMIT", async () => {
		const netCap = { ...ON, maxOpenPerBuyer: 0, maxOpenPerClient: 1 };
		expect((await place(await physicalCart(), { offline: netCap })).ok).toBe(true);
		const cartId = await physicalCart();
		const res = await createOrderFromCart(
			{
				...h.createDeps,
				gateways: { ...h.createDeps.gateways, cod: offlineGateway },
				onOfflineCapRefusal: () => {
					throw new Error("recorder down");
				},
			},
			{
				cartId,
				idempotencyKey: idempotencyKey(`checkout:${cartId}`),
				buyerRef: "neighbour@example.com",
				paymentMethod: "cod",
				shippingAddress: ADDRESS,
				offline: netCap,
			},
		);
		expect(res).toEqual({ ok: false, reason: "OFFLINE_ORDER_LIMIT" });
		expect(h.logger.entries.filter((e) => e.level === "error")).toEqual([
			{
				level: "error",
				message: "[domain] the cash-on-delivery cap refusal hook threw",
				fields: { error: "recorder down" },
			},
		]);
	});

	test("a card checkout in the same store enqueues no such email and is not parked unpaid", async () => {
		const cartId = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "physical" }]);
		const res = await createOrderFromCart(h.createDeps, {
			cartId,
			idempotencyKey: idempotencyKey(`checkout:${cartId}`),
			buyerRef: "card-buyer@example.com",
			paymentMethod: "stripe",
		});
		expect(res).toMatchObject({ ok: true, order: { state: "pending" } });
		const emailSender = new FakeEmailSender();
		expect(
			await dispatchOrderEmails({ orderStore: h.orderStore, emailSender, clock: h.clock }),
		).toBe(0);
	});
});
