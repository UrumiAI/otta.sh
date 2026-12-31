/**
 * The document model's own list / search / customer-union / locator cases, on both Node
 * dialects. The cases live in `order-list-cases.ts` so D1's spec runs the same ones —
 * see that module for what each of them pins and why.
 */
import { expect, test } from "vitest";
import { ORDERS_COLLECTION, type StorageAccess } from "../src/index.js";
import { describeEachDialect, hostShapedCollection } from "./describe-each-dialect.js";
import { makeOrderHarness } from "./order-harness.js";
import { orderListCases } from "./order-list-cases.js";
import { ORDER_LAYOUT } from "./order-collections.js";

describeEachDialect("EmdashOrderStore lists", (ctx) => {
	const bound = ctx.useStorage(ORDER_LAYOUT);
	orderListCases(() => bound.storage);

	test("host-shaped storage (no .db) preserves prefix search semantics on every dialect (#797)", async () => {
		const rawOrders = bound.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");
		let nulProbes = 0;
		const wrapped = hostShapedCollection(rawOrders);
		const orders = {
			...wrapped,
			get(id: string) {
				if (id === "\u0000") nulProbes++;
				return wrapped.get(id);
			},
		};
		const hostStorage: StorageAccess = { ...bound.storage, [ORDERS_COLLECTION]: orders };
		const h = makeOrderHarness(bound.storage, { storageForOrders: hostStorage });
		await h.seedOrder({
			id: "3f9a2b1c-0001",
			state: "paid",
			currency: "USD",
			buyerRef: "buzz@example.com",
			createdAt: "2026-07-10T00:00:01.000Z",
			totalCents: 1000,
		});
		await h.seedOrder({
			id: "ord-decoy",
			state: "paid",
			currency: "USD",
			buyerRef: "bu-y@example.com",
			createdAt: "2026-07-10T00:00:02.000Z",
			totalCents: 1000,
		});

		const [hexPage, hexCount] = await Promise.all([
			h.store.listOrders({ search: "3f9" }, { limit: 25 }),
			h.store.countOrders({ search: "3f9" }),
		]);
		expect(hexPage.orders.map((o) => o.id)).toEqual(["3f9a2b1c-0001"]);
		expect(hexCount).toBe(1);
		expect(nulProbes).toBe(1);

		// Second search reuses the cached dialect probe (still 1 probe total).
		expect(
			(await h.store.listOrders({ search: "buzz" }, { limit: 25 })).orders.map((o) => o.id),
		).toEqual(["3f9a2b1c-0001"]);
		expect((await h.store.listOrders({ search: "buy" }, { limit: 25 })).orders).toEqual([]);
		expect(await h.store.countOrders({ search: "buy" })).toBe(0);
		expect(nulProbes).toBe(1);
	});
});
