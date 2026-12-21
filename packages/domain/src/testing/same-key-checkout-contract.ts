import { describe, expect, test } from "vitest";
import { idempotencyKey } from "../money/ids.js";
import type { IdempotencyKey } from "../money/ids.js";
import type { Order } from "../orders/model.js";
import {
	type CreateOrderDeps,
	createOrderFromCart,
	type CreateOrderFromCartResult,
} from "../orders/create-order-from-cart.js";
import type { OrderStore } from "../ports/order-store.js";

/**
 * What the same-key checkout spec needs of an adapter family: the checkout's
 * dependencies (their stores and clock shared), and the two seeds that build a
 * cart through the family's own production paths.
 */
export interface SameKeyCheckoutHarness {
	createDeps: CreateOrderDeps;
	seedPhysical(input: {
		productId: string;
		sku: string;
		priceCents: number;
		title: string;
		onHand: number;
	}): Promise<void>;
	/** A cart with the given lines, built through the real add-to-cart use-case. */
	cartWith(
		specs: { sku: string; productId: string; qty: number; kind: "physical" | "digital" }[],
	): Promise<string>;
}

export interface SameKeyCheckoutContractOptions {
	dialect: string;
}

function cmd(cartId: string, key: string) {
	return {
		cartId,
		idempotencyKey: idempotencyKey(key),
		buyerRef: "buyer@example.com",
		paymentMethod: "stripe",
	} as const;
}

/** A cart of one held Widget, through the family's own seed and add-to-cart paths. */
async function widgetCart(h: SameKeyCheckoutHarness): Promise<string> {
	await h.seedPhysical({
		productId: "p1",
		sku: "SKU-1",
		priceCents: 500,
		title: "Widget",
		onHand: 10,
	});
	return h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "physical" }]);
}

/**
 * An order store whose FIRST `getByIdempotencyKey` reads the real store, then runs
 * `meanwhile` to completion before answering what it read. That is the race the
 * spec is about, made deterministic: the caller's short-circuit saw the store as it
 * was, and everything `meanwhile` does lands before the caller's next read. Later
 * reads pass straight through.
 */
function pausedAfterFirstKeyRead(
	store: OrderStore,
	meanwhile: () => Promise<unknown>,
): { store: OrderStore; firstRead: () => Order | null | undefined } {
	let firstRead: Order | null | undefined;
	let paused = false;
	const wrapped = new Proxy(store, {
		get(target, prop) {
			if (prop === "getByIdempotencyKey") {
				return async (key: IdempotencyKey) => {
					const seen = await target.getByIdempotencyKey(key);
					if (!paused) {
						paused = true;
						firstRead = seen;
						await meanwhile();
					}
					return seen;
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: wrapped, firstRead: () => firstRead };
}

/**
 * THE SAME-KEY CHECKOUT SPEC (issue #649). A checkout's idempotency key names ONE
 * attempt to place ONE cart, so every call carrying it — the double-clicked Place,
 * the client's retry — must answer that attempt's order. The race this pins: a
 * duplicate reads its key before the first call's order lands and finds nothing,
 * then reads the cart after the first call flipped it. The flipped cart is not a
 * second checkout; it is this key's own, and the duplicate replays its order.
 *
 * Only the key decides that. A call under ANOTHER key on a checked-out cart is
 * still refused `CART_CHECKED_OUT`. A call whose key has meanwhile placed a
 * DIFFERENT cart is refused `IDEMPOTENCY_KEY_REUSED` — the answer that key gets
 * when its order is already visible at the first read, so the refusal never
 * depends on timing (#786) — and the other cart's order is never this cart's
 * answer.
 *
 * Every observation is made through the ports, so the same cases run on the
 * in-memory fakes and on every document-store dialect.
 */
export function sameKeyCheckoutContract(
	makeHarness: () => Promise<SameKeyCheckoutHarness>,
	opts: SameKeyCheckoutContractOptions,
): void {
	describe(`sameKeyCheckoutContract [${opts.dialect}]`, () => {
		test("a same-key duplicate that read no order before the first call flipped the cart replays the first call's order — never CART_CHECKED_OUT", async () => {
			const h = await makeHarness();
			const cartId = await widgetCart(h);
			const command = cmd(cartId, "k-double-click");

			let first: CreateOrderFromCartResult | undefined;
			const paused = pausedAfterFirstKeyRead(h.createDeps.orderStore, async () => {
				first = await createOrderFromCart(h.createDeps, command);
			});
			const duplicate = await createOrderFromCart(
				{ ...h.createDeps, orderStore: paused.store },
				command,
			);

			// The race really happened: the duplicate's short-circuit saw no order, and
			// the first call placed the cart before the duplicate read it.
			expect(paused.firstRead()).toBeNull();
			if (first === undefined || !first.ok) {
				throw new Error(`the first call did not place: ${JSON.stringify(first)}`);
			}
			const cart = await h.createDeps.cartStore.get(cartId);
			expect({ state: cart?.state, orderId: cart?.orderId }).toEqual({
				state: "checked_out",
				orderId: first.order.id,
			});

			expect(duplicate.ok, JSON.stringify(duplicate)).toBe(true);
			if (!duplicate.ok) return;
			expect(duplicate.order.id).toBe(first.order.id);
			expect(duplicate.order.cartId).toBe(cartId);
		});

		test("a DISTINCT-key call on a checked-out cart is still refused CART_CHECKED_OUT", async () => {
			const h = await makeHarness();
			const cartId = await widgetCart(h);
			const first = await createOrderFromCart(h.createDeps, cmd(cartId, "k-tab-1"));
			if (!first.ok) throw new Error(first.reason);

			const second = await createOrderFromCart(h.createDeps, cmd(cartId, "k-tab-2"));
			expect(second).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });
			expect(
				await h.createDeps.orderStore.getByIdempotencyKey(idempotencyKey("k-tab-2")),
			).toBeNull();
			expect((await h.createDeps.cartStore.get(cartId))?.orderId).toBe(first.order.id);
		});

		test("a call whose key placed ANOTHER cart while it waited is refused IDEMPOTENCY_KEY_REUSED, as when that order was visible at the first read — never answered the other cart's order", async () => {
			const h = await makeHarness();
			const cartA = await widgetCart(h);
			const cartB = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 2, kind: "physical" }]);
			const placedA = await createOrderFromCart(h.createDeps, cmd(cartA, "k-a"));
			if (!placedA.ok) throw new Error(placedA.reason);

			// The key "k-b" reads nothing, then places cart B before this call reads
			// cart A — already checked out, under "k-a".
			let placedB: CreateOrderFromCartResult | undefined;
			const paused = pausedAfterFirstKeyRead(h.createDeps.orderStore, async () => {
				placedB = await createOrderFromCart(h.createDeps, cmd(cartB, "k-b"));
			});
			const res = await createOrderFromCart(
				{ ...h.createDeps, orderStore: paused.store },
				cmd(cartA, "k-b"),
			);

			expect(paused.firstRead()).toBeNull();
			if (placedB === undefined || !placedB.ok) {
				throw new Error(`cart B did not place: ${JSON.stringify(placedB)}`);
			}
			// The same refusal the key gets when "k-b"'s order is already visible at
			// the first read (#786): not a timing-dependent CART_CHECKED_OUT.
			expect(res).toEqual({ ok: false, reason: "IDEMPOTENCY_KEY_REUSED" });
			const settled = await createOrderFromCart(h.createDeps, cmd(cartA, "k-b"));
			expect(settled).toEqual(res);
			expect((await h.createDeps.cartStore.get(cartA))?.orderId).toBe(placedA.order.id);
			expect((await h.createDeps.cartStore.get(cartB))?.orderId).toBe(placedB.order.id);
		});
	});
}
