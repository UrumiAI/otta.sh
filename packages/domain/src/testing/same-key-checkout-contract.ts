import { describe, expect, test } from "vitest";
import { idempotencyKey } from "../money/ids.js";
import type { IdempotencyKey } from "../money/ids.js";
import type { Order } from "../orders/model.js";
import {
	type CreateOrderDeps,
	createOrderFromCart,
	type CreateOrderFromCartResult,
} from "../orders/create-order-from-cart.js";
import type { CartStore } from "../ports/cart-store.js";
import type { InventoryStore } from "../ports/inventory-store.js";
import type { OrderStore } from "../ports/order-store.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";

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
	seedDigital(input: {
		productId: string;
		sku: string;
		priceCents: number;
		title: string;
	}): Promise<void>;
	/** A cart with the given lines, built through the real add-to-cart use-case. */
	cartWith(
		specs: { sku: string; productId: string; qty: number; kind: "physical" | "digital" }[],
	): Promise<string>;
	/**
	 * Checkout deps whose order store DIES after writing the key claim and before
	 * the order document (#793) — over the same storage as `createDeps`. Only a
	 * store with a claim step has that window; required when
	 * {@link SameKeyCheckoutContractOptions.claimStep} is set.
	 */
	crashedClaimDeps?(): CreateOrderDeps;
}

export interface SameKeyCheckoutContractOptions {
	dialect: string;
	/**
	 * The order store creates in two writes, a key claim and then the order
	 * document, so a crash can leave a claimed key with no order (#793). A store
	 * that creates in one write (the in-memory fake) has no such window.
	 */
	claimStep?: boolean;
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
 * An order store whose FIRST key read — `getByIdempotencyKey` or
 * `peekByIdempotencyKey`, whichever the caller makes first — reads the real store,
 * then runs `meanwhile` to completion before answering what it read. That is the
 * race the spec is about, made deterministic: the caller's short-circuit saw the
 * store as it was, and everything `meanwhile` does lands before the caller's next
 * read. Later reads pass straight through.
 */
function pausedAfterFirstKeyRead(
	store: OrderStore,
	meanwhile: () => Promise<unknown>,
): { store: OrderStore; firstRead: () => Order | null | undefined } {
	let firstRead: Order | null | undefined;
	let paused = false;
	const pause = async (seen: Order | null): Promise<void> => {
		if (paused) return;
		paused = true;
		firstRead = seen;
		await meanwhile();
	};
	const wrapped = new Proxy(store, {
		get(target, prop) {
			if (prop === "getByIdempotencyKey") {
				return async (key: IdempotencyKey) => {
					const seen = await target.getByIdempotencyKey(key);
					await pause(seen);
					return seen;
				};
			}
			if (prop === "peekByIdempotencyKey") {
				return async (key: IdempotencyKey) => {
					const seen = await target.peekByIdempotencyKey(key);
					await pause(seen?.order ?? null);
					return seen;
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { store: wrapped, firstRead: () => firstRead };
}

/** Thrown by the fault-injected ports below: the call "died" there. */
class CheckoutDiedError extends Error {}

/** An inventory store whose first `adoptMany` dies before adopting anything. */
function inventoryDyingAtAdopt(store: InventoryStore): InventoryStore {
	let died = false;
	return new Proxy(store, {
		get(target, prop) {
			if (prop === "adoptMany" && !died) {
				return async () => {
					died = true;
					throw new CheckoutDiedError("died before adopting");
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Counts the intents a gateway is asked for, passing every call through. */
function countingIntents(gateway: PaymentGateway): {
	gateway: PaymentGateway;
	count: () => number;
} {
	let n = 0;
	const wrapped = new Proxy(gateway, {
		get(target, prop) {
			if (prop === "createIntent") {
				return async (...args: Parameters<PaymentGateway["createIntent"]>) => {
					n++;
					return target.createIntent(...args);
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { gateway: wrapped, count: () => n };
}

/** The deps with a counting stripe gateway, and the count. */
function withIntentCount(deps: CreateOrderDeps): { deps: CreateOrderDeps; intents: () => number } {
	const stripe = deps.gateways.stripe;
	if (stripe === undefined) throw new Error("the harness must configure a stripe gateway");
	const counted = countingIntents(stripe);
	return {
		deps: { ...deps, gateways: { ...deps.gateways, stripe: counted.gateway } },
		intents: counted.count,
	};
}

/** One unit of a physical or a digital product, in a fresh cart. */
async function oneUnitCart(
	h: SameKeyCheckoutHarness,
	kind: "physical" | "digital",
): Promise<string> {
	if (kind === "physical") return widgetCart(h);
	await h.seedDigital({ productId: "p1", sku: "SKU-1", priceCents: 500, title: "Ebook" });
	return h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind: "digital" }]);
}

/** The cart store, read for the order it handed off to. */
async function cartOrderOf(cartStore: CartStore, cartId: string): Promise<string | null> {
	return (await cartStore.get(cartId))?.orderId ?? null;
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

		// Issue #793. A key whose checkout died part-way is still owed its own order
		// on a same-key retry — but not once ANOTHER key has placed the cart: then the
		// retry is a second checkout of a placed cart, and must be refused like one.
		for (const kind of ["physical", "digital"] as const) {
			test(`a ${kind} checkout that died before adopting is not finished into a second payable order once another key placed the cart`, async () => {
				const h = await makeHarness();
				const cartId = await oneUnitCart(h, kind);
				const cartStore = h.createDeps.cartStore;

				// 1. Key A's order lands; the call dies before adopting or flipping.
				await expect(
					createOrderFromCart(
						{
							...h.createDeps,
							inventoryStore: inventoryDyingAtAdopt(h.createDeps.inventoryStore),
						},
						cmd(cartId, "k-died"),
					),
				).rejects.toThrow(CheckoutDiedError);
				const orphan = await h.createDeps.orderStore.getByIdempotencyKey(idempotencyKey("k-died"));
				if (orphan === null) throw new Error("premise: key A's order is durable");
				expect(await cartOrderOf(cartStore, cartId)).toBeNull();

				// 2. Key B places the cart.
				const placed = await createOrderFromCart(h.createDeps, cmd(cartId, "k-placed"));
				if (!placed.ok) throw new Error(`key B did not place: ${placed.reason}`);
				expect(await cartOrderOf(cartStore, cartId)).toBe(placed.order.id);

				// 3. Key A retries: refused, and its order can never be paid.
				const counted = withIntentCount(h.createDeps);
				const retry = await createOrderFromCart(counted.deps, cmd(cartId, "k-died"));
				// A physical retry loses its holds to B first; a digital one has none
				// to lose, and it is the cart that says it was placed.
				expect(retry).toEqual({
					ok: false,
					reason: kind === "physical" ? "RESERVATION_LOST" : "CART_CHECKED_OUT",
				});
				expect(counted.intents()).toBe(0);
				expect((await h.createDeps.orderStore.getById(orphan.id))?.state).toBe("expired");
				// B is untouched: still pending, still the cart's order.
				expect((await h.createDeps.orderStore.getById(placed.order.id))?.state).toBe("pending");
				expect(await cartOrderOf(cartStore, cartId)).toBe(placed.order.id);
			});

			test.runIf(opts.claimStep === true)(
				`a ${kind} checkout whose key claim landed without its order is NOT completed into a second order once another key placed the cart`,
				async () => {
					const h = await makeHarness();
					if (h.crashedClaimDeps === undefined) {
						throw new Error("a claim-step harness must provide crashedClaimDeps");
					}
					const cartId = await oneUnitCart(h, kind);
					const cartStore = h.createDeps.cartStore;
					const store = h.createDeps.orderStore;

					// 1. Key A claims, then dies before its order document lands.
					await expect(
						createOrderFromCart(h.crashedClaimDeps(), cmd(cartId, "k-claimed")),
					).rejects.toThrow();
					const claim = await store.peekByIdempotencyKey(idempotencyKey("k-claimed"));
					if (claim?.state !== "claimed") throw new Error("premise: key A is only claimed");
					expect(await store.getById(claim.order.id)).toBeNull();

					// 2. Key B places the cart.
					const placed = await createOrderFromCart(h.createDeps, cmd(cartId, "k-placed"));
					if (!placed.ok) throw new Error(`key B did not place: ${placed.reason}`);

					// 3. Key A retries: refused WITHOUT completing its claim.
					const counted = withIntentCount(h.createDeps);
					const retry = await createOrderFromCart(counted.deps, cmd(cartId, "k-claimed"));
					expect(retry).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });
					expect(counted.intents()).toBe(0);
					expect(await store.getById(claim.order.id)).toBeNull();
					expect((await store.getById(placed.order.id))?.state).toBe("pending");
					expect(await cartOrderOf(cartStore, cartId)).toBe(placed.order.id);
				},
			);
		}
	});
}
