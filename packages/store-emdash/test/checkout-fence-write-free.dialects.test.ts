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
import type { StorageAccess } from "../src/index.js";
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
				if (prop === "getByIdempotencyKey") {
					return async (key: IdempotencyKey) => {
						const seen = await target.getByIdempotencyKey(key);
						if (!paused) {
							paused = true;
							placedB = await createOrderFromCart(h.createDeps, cmd(cartB, "k-b"));
							meter.start();
						}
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
});
