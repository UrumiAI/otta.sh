/**
 * Issue #793: the "cart taken by another order" abandonment frees the abandoned
 * order's coupon use, and ONLY that one. An all-digital cart has no hold for the
 * adoption to arbitrate, so the cart flip is its only fence: a key whose checkout
 * died before the flip, retried after ANOTHER key placed the cart, is abandoned
 * there — expired, its redemption released — while the placing key's discounted
 * order keeps its use.
 */
import {
	cents,
	createOrderFromCart,
	currency,
	idempotencyKey,
	type InventoryStore,
} from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import { makeOrderHarness } from "./fake-harness.js";

class DiedAtAdopt extends Error {}

test("a digital checkout abandoned because another key placed its cart frees its own coupon use, never the placing order's", async () => {
	const h = makeOrderHarness();
	await h.seedDigital({ productId: "p1", sku: "SKU-1", priceCents: 1000, title: "Ebook" });
	await h.couponStore.create({
		id: "cpn",
		code: "SAVE5",
		type: "fixed_amount",
		amountCents: cents(500),
		rateBps: null,
		capCents: null,
		currency: currency("USD"),
		minSubtotalCents: null,
		startsAt: null,
		expiresAt: null,
		maxUses: 2,
		maxUsesPerCustomer: null,
	});
	const cartId = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "digital" }]);
	const kA = idempotencyKey("k-died");
	const kB = idempotencyKey("k-placed");
	const cmd = (key: typeof kA) => ({
		cartId,
		idempotencyKey: key,
		buyerRef: "b@example.com",
		paymentMethod: "stripe" as const,
		couponCode: "SAVE5",
	});

	// 1. Key A redeems, mints its discounted order, then dies before the flip.
	let died = false;
	const dying = new Proxy(h.createDeps.inventoryStore, {
		get(target, prop) {
			if (prop === "adoptMany" && !died) {
				return async () => {
					died = true;
					throw new DiedAtAdopt();
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) satisfies InventoryStore;
	await expect(
		createOrderFromCart({ ...h.createDeps, inventoryStore: dying }, cmd(kA)),
	).rejects.toThrow(DiedAtAdopt);
	const orphan = await h.orderStore.getByIdempotencyKey(kA);
	if (orphan === null) throw new Error("premise: key A's order is durable");
	expect(orphan.totals.discount).toBe(500);

	// 2. Key B places the cart with the coupon.
	const placed = await createOrderFromCart(h.createDeps, cmd(kB));
	if (!placed.ok) throw new Error(`key B did not place: ${placed.reason}`);
	expect(placed.order.totals.discount).toBe(500);
	expect((await h.couponStore.findById("cpn"))?.usesCount).toBe(2);

	// 3. Key A retries: the cart is B's, so A is abandoned at the flip.
	const retry = await createOrderFromCart(h.createDeps, cmd(kA));
	expect(retry).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });
	expect((await h.orderStore.getById(orphan.id))?.state).toBe("expired");

	// A's use is freed; B's is untouched.
	expect(await h.couponStore.holdsUseUnderKey("cpn", kA)).toBe(false);
	expect(await h.couponStore.holdsUseUnderKey("cpn", kB)).toBe(true);
	expect((await h.couponStore.findById("cpn"))?.usesCount).toBe(1);
	expect((await h.orderStore.getById(placed.order.id))?.state).toBe("pending");
	expect((await h.cartStore.get(cartId))?.orderId).toBe(placed.order.id);
});
