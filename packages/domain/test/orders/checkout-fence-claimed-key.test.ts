/**
 * The checkout's non-active-cart fence routes a key it PEEKS as `claimed` for this
 * cart through the healing `getByIdempotencyKey`, and replays what that answers
 * (issue #786). The in-memory store never reports a claim itself, so its peek is
 * made to here: this pins the routing; the document store's real claim, completed
 * and replayed, is pinned in store-emdash's checkout-fence-write-free suite.
 */
import { expect, test } from "vitest";
import {
	createOrderFromCart,
	type CreateOrderFromCartResult,
	idempotencyKey,
	type IdempotencyKey,
	type OrderStore,
} from "../../src/index.js";
import { makeOrderHarness } from "./fake-harness.js";

test("a key peeked CLAIMED for this cart at the fence is resolved through the healing read and replayed", async () => {
	const h = makeOrderHarness();
	await h.seedPhysical({
		productId: "p1",
		sku: "SKU-1",
		priceCents: 500,
		title: "Widget",
		onHand: 10,
	});
	const cartId = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "physical" }]);
	const command = {
		cartId,
		idempotencyKey: idempotencyKey("k-claimed"),
		buyerRef: "buyer@example.com",
		paymentMethod: "stripe",
	} as const;

	// The key's first call places the cart while this call waits after its
	// short-circuit read; the fence's peek then reports that order as a claim.
	let first: CreateOrderFromCartResult | undefined;
	let resolves = 0;
	// The pause fires on whichever key read comes first — since #793 the
	// short-circuit PEEKS, and resolves only a key that exists.
	const pause = async (): Promise<void> => {
		if (first === undefined) first = await createOrderFromCart(h.createDeps, command);
	};
	const orderStore = new Proxy(h.createDeps.orderStore, {
		get(target, prop) {
			if (prop === "getByIdempotencyKey") {
				return async (k: IdempotencyKey) => {
					resolves++;
					const seen = await target.getByIdempotencyKey(k);
					await pause();
					return seen;
				};
			}
			if (prop === "peekByIdempotencyKey") {
				return async (k: IdempotencyKey) => {
					const peeked = await target.peekByIdempotencyKey(k);
					await pause();
					return peeked === null ? null : { state: "claimed" as const, order: peeked.order };
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) satisfies OrderStore;
	const res = await createOrderFromCart({ ...h.createDeps, orderStore }, command);

	if (first === undefined || !first.ok) throw new Error(`first: ${JSON.stringify(first)}`);
	expect(res.ok, JSON.stringify(res)).toBe(true);
	if (!res.ok) return;
	expect(res.order.id).toBe(first.order.id);
	// Only the fence's healing read for the claim: the short-circuit peeked no key
	// and so resolved nothing (#793).
	expect(resolves).toBe(1);
});
