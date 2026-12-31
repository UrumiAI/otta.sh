/**
 * Query plans and dialect/collation guards for the admin order search's two
 * prefix arms (`searchKey` and `buyerRefLower`, issue #797) on SQLite.
 *
 * EmDash compiles `{ startsWith: p }` to `json_extract(data, '$.field') LIKE ? ESCAPE '\'`.
 * No declared expression index serves that `LIKE` on SQLite/D1, so every admin
 * search read every order in the store (on both `listOrders` and `countOrders`).
 *
 * On SQLite/D1, `json_extract` compares TEXT in `BINARY` (UTF-8 byte = Unicode
 * code-point) order, so `[p, nextCodePointPrefix(p))` is semantically identical
 * to `startsWith(p)` and is served by `idx_plugin_otta_orders_searchKey` and
 * `idx_plugin_otta_orders_buyerRefLower` with no index addition or rename.
 *
 * The D1 tier (`d1/order-search-index-plan.d1.spec.ts`) measures actual rows
 * read over 2,000 orders; the dialect suites (`order-lists.dialects.test.ts`,
 * `order-store-contract.dialects.test.ts`) verify SQLite and Postgres parity.
 */
import {
	cents,
	currency,
	idempotencyKey,
	orderId,
	productId,
	reservationId,
	sku as brandSku,
} from "@urumi.ai/otta-domain";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, SqliteDialect } from "kysely";
import { afterEach, expect, test, vi } from "vitest";
import {
	EmdashOrderStore,
	ORDERS_COLLECTION,
	UNMETERED_COLLECTION,
	uuidIdGen,
	type StorageAccess,
	type StorageCollection,
	type WhereClause,
} from "../src/index.js";
import { guardWellFormed } from "../src/well-formed-storage.js";
import {
	createHostIndexes,
	PLAN_PLUGIN_ID,
	statementRecorder,
	type SentStatement,
} from "./coupon-index-plan.js";
import { hostShapedCollection } from "./describe-each-dialect.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness } from "./order-harness.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface OrderPlanDb {
	readonly storage: StorageAccess;
	/** Every SELECT on `orders` whose SQL names `field` (filtered by `only` if given). */
	selectsOn(
		field: "searchKey" | "buyerRefLower",
		call: () => Promise<unknown>,
		only?: RegExp,
	): Promise<{ statement: SentStatement; plan: string }[]>;
	/** Plan for a bare `startsWith` query (the pre-#797 shape). */
	startsWithPlan(where: WhereClause, count?: boolean): Promise<string>;
}

async function withOrderPlanDb(body: (db: OrderPlanDb) => Promise<void>): Promise<void> {
	const raw = new Database(":memory:");
	const recorder = statementRecorder();
	const db = new Kysely({
		dialect: new SqliteDialect({ database: raw }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	const explain = (s: SentStatement): string =>
		raw
			.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
			.all(...(s.parameters as unknown[]))
			.map((row) => (row as { detail: string }).detail)
			.join(" | ");
	try {
		await runMigrations(db);
		const storage: StorageAccess = {};
		for (const [name, config] of Object.entries(ORDER_LAYOUT)) {
			await createHostIndexes(db, name, config.indexes ?? []);
			const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
		}
		await body({
			storage,
			async selectsOn(field, call, only) {
				recorder.take();
				await call();
				return recorder
					.take()
					.filter(
						(s) =>
							/^\s*select/i.test(s.sql) &&
							s.sql.includes("_plugin_storage") &&
							s.sql.includes(`'$.${field}'`) &&
							s.parameters.includes(ORDERS_COLLECTION) &&
							(only === undefined || only.test(s.sql)),
					)
					.map((statement) => ({ statement, plan: explain(statement) }));
			},
			async startsWithPlan(where, count = false) {
				recorder.take();
				const orders = storage[ORDERS_COLLECTION];
				if (orders === undefined) throw new Error("orders missing");
				if (count) {
					await orders.count(where);
				} else {
					await orders.query({ where, orderBy: { createdAt: "desc" }, limit: 100 });
				}
				const [sent] = recorder
					.take()
					.filter(
						(s) =>
							/^\s*select/i.test(s.sql) &&
							s.sql.includes("_plugin_storage") &&
							s.parameters.includes(ORDERS_COLLECTION),
					);
				if (sent === undefined) throw new Error("no read on orders");
				return explain(sent);
			},
		});
	} finally {
		await db.destroy();
	}
}

/** The read performs a bounded index range search on `field`'s expression index. */
function searchesRangeOn(plan: string, field: "searchKey" | "buyerRefLower"): void {
	expect(plan).toMatch(
		new RegExp(`USING (COVERING )?INDEX idx_plugin_${PLAN_PLUGIN_ID}_orders_${field} \\(`),
	);
	expect(plan).toContain("<expr>>?");
	expect(plan).toContain("<expr><?");
	expect(plan).not.toContain("idx_plugin_storage_list");
}

/** Control: a `LIKE` prefix cannot use an expression range bound. */
function scansWithoutRange(plan: string): void {
	expect(plan).not.toContain("<expr>>?");
	expect(plan).not.toContain("<expr><?");
}

afterEach(() => {
	vi.restoreAllMocks();
});

test("listOrders prefix arms search the searchKey and buyerRefLower indexes with range bounds (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const h = makeOrderHarness(db.storage);
		await h.seedOrder({
			id: "ord-target-1",
			state: "paid",
			currency: "USD",
			buyerRef: "alice@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const searchKeyPlans = await db.selectsOn(
			"searchKey",
			async () => {
				const page = await h.store.listOrders({ search: "ord-target" }, { limit: 25 });
				expect(page.orders.map((o) => o.id)).toEqual(["ord-target-1"]);
			},
			/^(?!.*'\$\.searchKey'\s+in\s+\()/i,
		);
		expect(searchKeyPlans).toHaveLength(1);
		searchesRangeOn(searchKeyPlans[0]?.plan ?? "", "searchKey");

		const buyerPlans = await db.selectsOn("buyerRefLower", async () => {
			const page = await h.store.listOrders({ search: "alice@" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-target-1"]);
		});
		expect(buyerPlans).toHaveLength(1);
		searchesRangeOn(buyerPlans[0]?.plan ?? "", "buyerRefLower");

		// Control: bare startsWith compiles to LIKE and scans without any <expr> range.
		scansWithoutRange(await db.startsWithPlan({ searchKey: { startsWith: "ord-target" } }));
		scansWithoutRange(await db.startsWithPlan({ buyerRefLower: { startsWith: "alice@" } }));
	});
});

test("countOrders prefix arms search the searchKey and buyerRefLower indexes with range bounds (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const h = makeOrderHarness(db.storage);
		await h.seedOrder({
			id: "ord-count-1",
			state: "paid",
			currency: "USD",
			buyerRef: "bob@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const searchKeyCounts = await db.selectsOn(
			"searchKey",
			async () => {
				expect(await h.store.countOrders({ search: "ord-count" })).toBe(1);
			},
			/count\(/i,
		);
		// Single-field searchKey term AND the intersection term (searchKey AND buyerRefLower).
		expect(searchKeyCounts).toHaveLength(2);
		for (const { plan } of searchKeyCounts) searchesRangeOn(plan, "searchKey");

		const buyerCounts = await db.selectsOn(
			"buyerRefLower",
			async () => {
				expect(await h.store.countOrders({ search: "bob@" })).toBe(1);
			},
			/count\(/i,
		);
		// Single-field buyerRefLower term uses covering buyerRefLower range; intersection uses searchKey range.
		expect(buyerCounts).toHaveLength(2);
		expect(
			buyerCounts.some(
				({ plan }) =>
					plan.includes("_buyerRefLower (") &&
					plan.includes("<expr>>?") &&
					plan.includes("<expr><"),
			),
		).toBe(true);
		for (const { plan } of buyerCounts) {
			expect(plan).toContain("<expr>>?");
			expect(plan).toContain("<expr><?");
		}

		// Control: bare startsWith count has no <expr> range bounds.
		scansWithoutRange(await db.startsWithPlan({ searchKey: { startsWith: "ord-count" } }, true));
		scansWithoutRange(await db.startsWithPlan({ buyerRefLower: { startsWith: "bob@" } }, true));
	});
});

test("combined filters (states, date window, cursor, order number) keep using the prefix index (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const h = makeOrderHarness(db.storage);
		await h.store.createFromCart({
			orderId: orderId("3f9a2b1c-0001"),
			cartId: "cart-1",
			currency: currency("USD"),
			idempotencyKey: idempotencyKey("key-1"),
			holdExpiresAt: "2026-07-10T00:15:00.000Z",
			buyerRef: "carol@example.com",
			paymentMethod: "stripe",
			lines: [
				{
					productId: productId("p-1"),
					sku: brandSku("SKU-1"),
					title: "Widget",
					unitPrice: cents(500),
					currency: currency("USD"),
					quantity: 1,
					fulfillmentKind: "physical",
					reservationId: reservationId("res-1"),
				},
			],
			totals: { subtotal: cents(500), total: cents(500), currency: currency("USD") },
		});

		// search + states + cursor (single-sided createdAt) uses the prefix index.
		const withStateAndCursor = {
			search: "#3F9A2",
			states: ["pending" as const],
		};
		const idPlans = await db.selectsOn(
			"searchKey",
			async () => {
				const page = await h.store.listOrders(withStateAndCursor, {
					limit: 25,
					cursor: { createdAt: "2026-07-11T00:00:00.000Z", id: orderId("zzzz") },
				});
				expect(page.orders.map((o) => o.id)).toEqual(["3f9a2b1c-0001"]);
			},
			/^(?!.*'\$\.searchKey'\s+in\s+\()/i,
		);
		expect(idPlans).toHaveLength(1);
		searchesRangeOn(idPlans[0]?.plan ?? "", "searchKey");

		const buyerPlans = await db.selectsOn("buyerRefLower", () =>
			h.store.listOrders(withStateAndCursor, { limit: 25 }),
		);
		expect(buyerPlans).toHaveLength(1);
		searchesRangeOn(buyerPlans[0]?.plan ?? "", "buyerRefLower");

		// search + date window [from, to) (without states) also uses the prefix index.
		const withWindow = {
			search: "#3F9A2",
			from: "2026-07-01T00:00:00.000Z",
			to: "2026-08-01T00:00:00.000Z",
		};
		const windowIdPlans = await db.selectsOn(
			"searchKey",
			async () => {
				const page = await h.store.listOrders(withWindow, { limit: 25 });
				expect(page.orders.map((o) => o.id)).toEqual(["3f9a2b1c-0001"]);
			},
			/^(?!.*'\$\.searchKey'\s+in\s+\()/i,
		);
		expect(windowIdPlans).toHaveLength(1);
		searchesRangeOn(windowIdPlans[0]?.plan ?? "", "searchKey");

		// search + states + date window [from, to) uses either the prefix range or
		// the bounded [state, createdAt] composite — never an unbounded scan.
		const allFilters = await db.selectsOn(
			"searchKey",
			async () => {
				const page = await h.store.listOrders(
					{ ...withStateAndCursor, ...withWindow },
					{ limit: 25 },
				);
				expect(page.orders.map((o) => o.id)).toEqual(["3f9a2b1c-0001"]);
			},
			/^(?!.*'\$\.searchKey'\s+in\s+\()/i,
		);
		expect(allFilters).toHaveLength(1);
		expect(allFilters[0]?.plan ?? "").toContain("<expr>>?");
		expect(allFilters[0]?.plan ?? "").toContain("<expr><?");
		expect(allFilters[0]?.plan ?? "").not.toContain("idx_plugin_storage_list");
	});
});

test("host-shaped storage (no .db, as in production Workers) probes once, caches, and uses the prefix index (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const rawOrders = db.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");
		let nulProbes = 0;
		const wrappedOrders = hostShapedCollection(rawOrders);
		const countedOrders = {
			...wrappedOrders,
			get(id: string) {
				if (id === "\u0000") nulProbes++;
				return wrappedOrders.get(id);
			},
		};
		const hostStorage: StorageAccess = {
			...db.storage,
			[ORDERS_COLLECTION]: countedOrders,
		};
		const h = makeOrderHarness(db.storage, { storageForOrders: hostStorage });
		await h.seedOrder({
			id: "ord-host-1",
			state: "paid",
			currency: "USD",
			buyerRef: "host@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const first = await db.selectsOn("searchKey", async () => {
			const [page, total] = await Promise.all([
				h.store.listOrders({ search: "ord-host" }, { limit: 25 }),
				h.store.countOrders({ search: "ord-host" }),
			]);
			expect(page.orders.map((o) => o.id)).toEqual(["ord-host-1"]);
			expect(total).toBe(1);
		});
		// Concurrent listOrders + countOrders share ONE cold-start probe.
		expect(nulProbes).toBe(1);
		expect(first.length).toBeGreaterThanOrEqual(3);
		for (const { plan } of first) searchesRangeOn(plan, "searchKey");

		// A fresh store instance over a fresh host-shaped wrapper (next request in same isolate)
		// reuses the cached dialect result with zero extra probes.
		const nextWrapped = hostShapedCollection(rawOrders);
		let nextProbes = 0;
		const nextCounted = {
			...nextWrapped,
			get(id: string) {
				if (id === "\u0000") nextProbes++;
				return nextWrapped.get(id);
			},
		};
		const nextStore = new EmdashOrderStore({
			storage: { ...db.storage, [ORDERS_COLLECTION]: nextCounted },
			inventory: h.inventory,
			idGen: uuidIdGen,
			clock: h.clock,
		});
		const second = await db.selectsOn("buyerRefLower", async () => {
			const page = await nextStore.listOrders({ search: "host@" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-host-1"]);
		});
		expect(nulProbes).toBe(1);
		expect(nextProbes).toBe(0);
		expect(second).toHaveLength(1);
		searchesRangeOn(second[0]?.plan ?? "", "buyerRefLower");
	});
});

test("a cancelled cold-start probe on one host-shaped collection never deadlocks subsequent requests (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const rawOrders = db.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");

		// Request A: simulates a Cloudflare Workers (workerd) request cancelled mid-probe,
		// where the runtime abandons the pending I/O promise without settling it.
		let requestAProbes = 0;
		const wrappedA = hostShapedCollection(rawOrders);
		const cancelledOrders: StorageCollection<unknown> = {
			...wrappedA,
			get(id: string) {
				if (id === "\u0000") {
					requestAProbes++;
					return new Promise(() => {});
				}
				return wrappedA.get(id);
			},
		};
		const h = makeOrderHarness(db.storage, {
			storageForOrders: { ...db.storage, [ORDERS_COLLECTION]: cancelledOrders },
		});
		await h.seedOrder({
			id: "ord-cancel-1",
			state: "paid",
			currency: "USD",
			buyerRef: "cancel@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		// Start Request A and let its probe enter flight; never settles.
		void h.store.listOrders({ search: "ord-cancel" }, { limit: 25 });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(requestAProbes).toBe(1);

		// Request B arrives on a fresh host-shaped collection handle (its own IoContext).
		let requestBProbes = 0;
		const wrappedB = hostShapedCollection(rawOrders);
		const ordersB: StorageCollection<unknown> = {
			...wrappedB,
			get(id: string) {
				if (id === "\u0000") requestBProbes++;
				return wrappedB.get(id);
			},
		};
		const storeB = new EmdashOrderStore({
			storage: { ...db.storage, [ORDERS_COLLECTION]: ordersB },
			inventory: h.inventory,
			idGen: uuidIdGen,
			clock: h.clock,
		});

		let timer: ReturnType<typeof setTimeout> | undefined;
		const plansB = await Promise.race([
			db.selectsOn("searchKey", async () => {
				const [page, total] = await Promise.all([
					storeB.listOrders({ search: "ord-cancel" }, { limit: 25 }),
					storeB.countOrders({ search: "ord-cancel" }),
				]);
				expect(page.orders.map((o) => o.id)).toEqual(["ord-cancel-1"]);
				expect(total).toBe(1);
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Request B deadlocked waiting on cancelled Request A probe")),
					2_000,
				);
			}),
		]).finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});

		// Concurrent listOrders + countOrders on Request B coalesce to 1 probe on B's own handle.
		expect(requestBProbes).toBe(1);
		expect(plansB.length).toBeGreaterThanOrEqual(3);
		for (const { plan } of plansB) searchesRangeOn(plan, "searchKey");

		// Request C (warm isolate, fresh handle) reuses the cached boolean with zero extra probes.
		let requestCProbes = 0;
		const wrappedC = hostShapedCollection(rawOrders);
		const ordersC: StorageCollection<unknown> = {
			...wrappedC,
			get(id: string) {
				if (id === "\u0000") requestCProbes++;
				return wrappedC.get(id);
			},
		};
		const storeC = new EmdashOrderStore({
			storage: { ...db.storage, [ORDERS_COLLECTION]: ordersC },
			inventory: h.inventory,
			idGen: uuidIdGen,
			clock: h.clock,
		});
		const plansC = await db.selectsOn("buyerRefLower", async () => {
			const page = await storeC.listOrders({ search: "cancel@" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-cancel-1"]);
		});
		expect(requestCProbes).toBe(0);
		expect(plansC).toHaveLength(1);
		searchesRangeOn(plansC[0]?.plan ?? "", "buyerRefLower");
	});
});

test("host-shaped storage refusing NUL (Postgres 22021) caches false and stays on LIKE, even if pre-guarded (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const rawOrders = db.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");
		let nulProbes = 0;
		const makePgShaped = (): StorageCollection<unknown> => {
			const wrapped = hostShapedCollection(rawOrders);
			return {
				...wrapped,
				get(id: string) {
					if (id === "\u0000") {
						nulProbes++;
						const err = Object.assign(
							new Error('invalid byte sequence for encoding "UTF8": 0x00'),
							{ code: "22021" },
						);
						return Promise.reject(err);
					}
					return wrapped.get(id);
				},
			};
		};
		// Even if a caller passes an already-guardWellFormed collection, unwrapping
		// structurally exposes the underlying 22021 refusal instead of swallowing it.
		const preGuarded = guardWellFormed(makePgShaped(), ORDERS_COLLECTION);
		const h = makeOrderHarness(db.storage, {
			storageForOrders: { ...db.storage, [ORDERS_COLLECTION]: preGuarded },
		});
		await h.seedOrder({
			id: "ord-pgsim-1",
			state: "paid",
			currency: "USD",
			buyerRef: "pgsim@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const first = await db.selectsOn("searchKey", async () => {
			const [page, total] = await Promise.all([
				h.store.listOrders({ search: "ord-pgsim" }, { limit: 25 }),
				h.store.countOrders({ search: "ord-pgsim" }),
			]);
			expect(page.orders.map((o) => o.id)).toEqual(["ord-pgsim-1"]);
			expect(total).toBe(1);
		});
		expect(nulProbes).toBe(1);
		expect(first.length).toBeGreaterThanOrEqual(3);
		for (const { statement } of first) expect(statement.sql).toMatch(/\blike\b/i);

		// Subsequent request on a fresh host-shaped wrapper reuses cached `false` (0 extra probes).
		const nextStore = new EmdashOrderStore({
			storage: { ...db.storage, [ORDERS_COLLECTION]: makePgShaped() },
			inventory: h.inventory,
			idGen: uuidIdGen,
			clock: h.clock,
		});
		const second = await db.selectsOn("buyerRefLower", async () => {
			const page = await nextStore.listOrders({ search: "pgsim@" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-pgsim-1"]);
		});
		expect(nulProbes).toBe(1);
		expect(second).toHaveLength(1);
		expect(second[0]?.statement.sql).toMatch(/\blike\b/i);
	});
});

test("host dialect probe meters on a metered proxy and syncs repairsWrites so ill-formed writes do not re-probe (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const rawOrders = db.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");
		const wrapped = hostShapedCollection(rawOrders);
		let meteredNulGets = 0;
		let totalNulGets = 0;
		const countedInner: StorageCollection<unknown> = {
			...wrapped,
			get(id: string) {
				if (id === "\u0000") totalNulGets++;
				return wrapped.get(id);
			},
		};
		const metered = new Proxy(countedInner, {
			get(inner, prop, receiver) {
				if (prop === UNMETERED_COLLECTION) return inner;
				const value: unknown = Reflect.get(inner, prop, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (prop === "get" && args[0] === "\u0000") meteredNulGets++;
					return (value as (...a: unknown[]) => unknown).apply(inner, args);
				};
			},
		});
		const h = makeOrderHarness(db.storage, {
			storageForOrders: { ...db.storage, [ORDERS_COLLECTION]: metered },
		});
		await h.seedOrder({
			id: "ord-meter-1",
			state: "paid",
			currency: "USD",
			buyerRef: "meter@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const page = await h.store.listOrders({ search: "ord-meter" }, { limit: 25 });
		expect(page.orders.map((o) => o.id)).toEqual(["ord-meter-1"]);
		expect(totalNulGets).toBe(1);
		expect(meteredNulGets).toBe(1);

		// A subsequent ill-formed write on the same collection reuses the synced
		// `repairsWrites` flag without sending a redundant second `get("\u0000")`.
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const guarded = guardWellFormed(countedInner, ORDERS_COLLECTION);
		await guarded.put("ord-ill-probe-reuse", { note: "a\uD800b" });
		expect(totalNulGets).toBe(1);
	});
});

test("very long search prefixes compute code-point bounds without call-stack overflow (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const h = makeOrderHarness(db.storage);
		const longPrefix = "a".repeat(150_000);
		const plans = await db.selectsOn("buyerRefLower", async () => {
			const page = await h.store.listOrders({ search: longPrefix }, { limit: 25 });
			expect(page.orders).toEqual([]);
		});
		expect(plans).toHaveLength(1);
		searchesRangeOn(plans[0]?.plan ?? "", "buyerRefLower");
	});
});

test("an inconclusive host dialect probe falls back to startsWith without caching or failing (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const rawOrders = db.storage[ORDERS_COLLECTION];
		if (rawOrders === undefined) throw new Error("arrange");
		let failProbe = true;
		let nulProbes = 0;
		const wrappedOrders = hostShapedCollection(rawOrders);
		const flakyOrders = {
			...wrappedOrders,
			get(id: string) {
				if (id === "\u0000") {
					nulProbes++;
					if (failProbe) return Promise.reject(new Error("transient network glitch"));
				}
				return wrappedOrders.get(id);
			},
		};
		const hostStorage: StorageAccess = {
			...db.storage,
			[ORDERS_COLLECTION]: flakyOrders,
		};
		const h = makeOrderHarness(db.storage, { storageForOrders: hostStorage });
		await h.seedOrder({
			id: "ord-flaky-1",
			state: "paid",
			currency: "USD",
			buyerRef: "flaky@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});

		const fallback = await db.selectsOn("searchKey", async () => {
			const page = await h.store.listOrders({ search: "ord-flaky" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-flaky-1"]);
		});
		expect(nulProbes).toBe(1);
		expect(fallback).toHaveLength(1);
		expect(fallback[0]?.statement.sql).toMatch(/\blike\b/i);

		// A second inconclusive failure does not duplicate the one-time warning.
		await h.store.countOrders({ search: "ord-flaky" });
		expect(nulProbes).toBe(2);
		const warnings = warn.mock.calls
			.map((c) => String(c[0]))
			.filter((l) => l.includes("could not tell"));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).not.toContain("transient network glitch");

		// Once the transient error clears, the next call probes again and upgrades to range.
		failProbe = false;
		const upgraded = await db.selectsOn("searchKey", async () => {
			const page = await h.store.listOrders({ search: "ord-flaky" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-flaky-1"]);
		});
		expect(nulProbes).toBe(3);
		expect(upgraded).toHaveLength(1);
		searchesRangeOn(upgraded[0]?.plan ?? "", "searchKey");
	});
});

test("ill-formed search prefixes repair before computing the upper bound, matching U+FFFD rows (#797)", async () => {
	await withOrderPlanDb(async (db) => {
		const h = makeOrderHarness(db.storage);
		await h.seedOrder({
			id: "ord-rep-1",
			state: "paid",
			currency: "USD",
			buyerRef: "a\uFFFDx@example.com",
			createdAt: "2026-07-10T00:00:00.000Z",
			totalCents: 1000,
		});
		await h.seedOrder({
			id: "ord-rep-2",
			state: "paid",
			currency: "USD",
			buyerRef: "a\uFFFEx@example.com",
			createdAt: "2026-07-10T00:00:01.000Z",
			totalCents: 1000,
		});

		for (const search of ["a\uD800", "a\uDC00", "a\u0000", "a\uFFFD"]) {
			const plans = await db.selectsOn("buyerRefLower", async () => {
				const page = await h.store.listOrders({ search }, { limit: 25 });
				expect(
					page.orders.map((o) => o.id),
					search,
				).toEqual(["ord-rep-1"]);
			});
			expect(plans).toHaveLength(1);
			searchesRangeOn(plans[0]?.plan ?? "", "buyerRefLower");
			expect(await h.store.countOrders({ search }), search).toBe(1);
		}
	});
});
