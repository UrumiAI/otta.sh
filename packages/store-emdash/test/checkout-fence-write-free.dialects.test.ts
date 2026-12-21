/**
 * The checkout's non-active-cart fence REFUSES without writing (issue #786).
 *
 * A placed cart reached again is refused at the fence: `CART_CHECKED_OUT` when no
 * order carries the call's key, `IDEMPOTENCY_KEY_REUSED` when the key's order is
 * another cart's. Both are refusals, so neither may write — but the fence used to
 * read the key through `getByIdempotencyKey`, whose `#resolveKey` completes a
 * claimed key and re-asserts a terminal key's by-sku pointers (writes, and a
 * possible `DerivedPointerConflictError`). The fence now PEEKS, and only the path
 * that actually replays this cart's own order takes the healing read.
 *
 * The replay path keeps the healing read, and must: a key still CLAIMED for this
 * cart has to be completed before its order is replayed (last case).
 *
 * Every storage-port call is metered — on the host each one is a query — so the
 * cases pin both "no write" and the read budget of each refusal.
 */
import {
	createOrderFromCart,
	type CreateOrderFromCartResult,
	idempotencyKey,
	type IdempotencyKey,
	type OrderStore,
} from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	collectionOf,
	ORDER_KEYS_COLLECTION,
	ORDERS_COLLECTION,
	type OrderDoc,
	type OrderKeyDoc,
	type StorageAccess,
} from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness, type OrderHarness } from "./order-harness.js";

const READS = new Set(["get", "getVersioned", "query", "count"]);

/** Every storage call metered once `start()` is called: reads, and the writes by name. */
function meteredStorage(storage: StorageAccess) {
	let on = false;
	let reads = 0;
	const writes: string[] = [];
	const wrapped: StorageAccess = {};
	for (const [name, collection] of Object.entries(storage)) {
		wrapped[name] = new Proxy(collection, {
			get(target, prop, receiver) {
				const value: unknown = Reflect.get(target, prop, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (on) {
						if (READS.has(String(prop))) reads++;
						else writes.push(`${name}.${String(prop)}`);
					}
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}
	return {
		storage: wrapped,
		start: () => {
			on = true;
		},
		reads: () => reads,
		writes: () => [...writes],
	};
}

function cmd(cartId: string, key: string) {
	return {
		cartId,
		idempotencyKey: idempotencyKey(key),
		buyerRef: "buyer@example.com",
		paymentMethod: "stripe",
	} as const;
}

async function widgetCart(h: OrderHarness, qty = 1): Promise<string> {
	await h.seedPhysical({
		productId: "p1",
		sku: "SKU-1",
		priceCents: 500,
		title: "Widget",
		onHand: 10,
	});
	return h.cartWith([{ sku: "SKU-1", productId: "p1", qty, kind: "physical" }]);
}

describeEachDialect("checkout fence is write-free", (ctx) => {
	const bound = ctx.useStorage(ORDER_LAYOUT);

	test("a DISTINCT-key second checkout of a placed cart is refused CART_CHECKED_OUT with no write", async () => {
		const meter = meteredStorage(bound.storage);
		const h = makeOrderHarness(meter.storage);
		const cartId = await widgetCart(h);
		const first = await createOrderFromCart(h.createDeps, cmd(cartId, "k-tab-1"));
		if (!first.ok) throw new Error(first.reason);

		meter.start();
		const second = await createOrderFromCart(h.createDeps, cmd(cartId, "k-tab-2"));

		expect(second).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });
		expect(meter.writes()).toEqual([]);
		// The short-circuit's key read, the cart (and its line's inventory), the
		// fence's key read — the same four the healing read cost: an absent key
		// writes nothing either way.
		expect(meter.reads()).toBe(4);
	});

	test("a key whose order is ANOTHER cart's, first seen at the fence, is refused IDEMPOTENCY_KEY_REUSED with no write", async () => {
		const meter = meteredStorage(bound.storage);
		const h = makeOrderHarness(meter.storage);
		const cartA = await widgetCart(h);
		const cartB = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 2, kind: "physical" }]);
		const placedA = await createOrderFromCart(h.createDeps, cmd(cartA, "k-a"));
		if (!placedA.ok) throw new Error(placedA.reason);

		// "k-b" reads nothing at the short-circuit, then places cart B before this
		// call reads cart A: the key's order is first seen at the fence. The meter
		// starts once cart B is placed, so it counts this call's fence alone.
		let placedB: CreateOrderFromCartResult | undefined;
		let paused = false;
		const orderStore = new Proxy(h.createDeps.orderStore, {
			get(target, prop) {
				// The pause fires on whichever key read comes first: since #793 the
				// short-circuit PEEKS, and resolves only a key that exists.
				const pause = async (): Promise<void> => {
					if (paused) return;
					paused = true;
					placedB = await createOrderFromCart(h.createDeps, cmd(cartB, "k-b"));
					meter.start();
				};
				if (prop === "getByIdempotencyKey" || prop === "peekByIdempotencyKey") {
					return async (key: IdempotencyKey) => {
						const seen =
							prop === "getByIdempotencyKey"
								? await target.getByIdempotencyKey(key)
								: await target.peekByIdempotencyKey(key);
						await pause();
						return seen;
					};
				}
				const value: unknown = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) satisfies OrderStore;
		const res = await createOrderFromCart({ ...h.createDeps, orderStore }, cmd(cartA, "k-b"));

		if (placedB === undefined || !placedB.ok) throw new Error(`cart B: ${JSON.stringify(placedB)}`);
		expect(res).toEqual({ ok: false, reason: "IDEMPOTENCY_KEY_REUSED" });
		expect(meter.writes()).toEqual([]);
		// The cart (and its line's inventory), then the peek: the key and its order.
		// The healing read cost five reads and a by-sku pointer write here.
		expect(meter.reads()).toBe(4);
	});

	test("a key still CLAIMED for THIS cart, first seen at the fence, is completed and its order replayed", async () => {
		const h = makeOrderHarness(bound.storage);
		const cartId = await widgetCart(h);
		const orders = collectionOf<OrderDoc>(bound.storage, ORDERS_COLLECTION);
		const keys = collectionOf<OrderKeyDoc>(bound.storage, ORDER_KEYS_COLLECTION);
		const key = idempotencyKey("k-claimed");

		// While this call waits after its short-circuit read, the key's first call
		// places the cart; storage is then put back to the claim-then-create seam
		// "claim written, order document not created": the key CLAIMED and carrying
		// the prepared order, no order document. The cart's stamp names the claim's
		// order id — the order a completion writes. So the fence peeks `claimed`
		// for this cart, and only the healing read can give it an order to replay.
		let first: CreateOrderFromCartResult | undefined;
		let paused = false;
		const peeks: (string | null)[] = [];
		const orderStore = new Proxy(h.createDeps.orderStore, {
			get(target, prop) {
				// The pause fires on whichever key read comes first: since #793 the
				// short-circuit PEEKS, and resolves only a key that exists.
				const pause = async (): Promise<void> => {
					if (paused) return;
					paused = true;
					first = await createOrderFromCart(h.createDeps, cmd(cartId, "k-claimed"));
					if (!first.ok) throw new Error(first.reason);
					const doc = await orders.get(first.order.id);
					if (doc === null) throw new Error("the first call's order must exist");
					await keys.put(key, {
						state: "claimed",
						orderId: doc.orderId,
						doc,
						claimedAt: doc.createdAt,
					});
					await orders.delete(doc.orderId);
				};
				if (prop === "getByIdempotencyKey") {
					return async (k: IdempotencyKey) => {
						const seen = await target.getByIdempotencyKey(k);
						await pause();
						return seen;
					};
				}
				if (prop === "peekByIdempotencyKey") {
					return async (k: IdempotencyKey) => {
						const peeked = await target.peekByIdempotencyKey(k);
						peeks.push(peeked?.state ?? null);
						await pause();
						return peeked;
					};
				}
				const value: unknown = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) satisfies OrderStore;
		const res = await createOrderFromCart(
			{ ...h.createDeps, orderStore },
			cmd(cartId, "k-claimed"),
		);

		if (first === undefined || !first.ok) throw new Error(`first: ${JSON.stringify(first)}`);
		// The short-circuit's peek (nothing yet), then the fence's (#793).
		expect(peeks).toEqual([null, "claimed"]);
		expect(res.ok, JSON.stringify(res)).toBe(true);
		if (!res.ok) return;
		expect(res.order.id).toBe(first.order.id);
		expect(res.order.cartId).toBe(cartId);
		// Completed, not merely read: the order document exists again and the key is
		// terminal.
		expect((await orders.get(first.order.id))?.orderId).toBe(first.order.id);
		expect((await keys.get(key))?.state).toBe("terminal");
	});
});
