/**
 * The admin order search's two prefix arms (`searchKey` and `buyerRefLower`,
 * issue #797) on **D1**, measured in rows read over {@link OTHER} non-matching
 * orders.
 *
 * Before #797, both arms compiled to `LIKE 'prefix%' ESCAPE '\'` over
 * `json_extract(...)`, which no declared expression index serves, so every
 * search read every order in the store on both `listOrders` and `countOrders`.
 * Rewritten as a UTF-8 code-point range `[prefix, nextCodePointPrefix(prefix))`,
 * D1 serves both arms from `idx_plugin_otta_orders_searchKey` and
 * `idx_plugin_otta_orders_buyerRefLower` with no index addition or rename.
 */
import { createDialect } from "@emdash-cms/cloudflare/db/d1";
import { env } from "cloudflare:workers";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	EmdashOrderStore,
	ORDERS_COLLECTION,
	uuidIdGen,
	type StorageAccess,
	type StorageCollection,
} from "../../src/index.js";
import {
	createHostIndexes,
	PLAN_PLUGIN_ID,
	statementRecorder,
	type SentStatement,
} from "../coupon-index-plan.js";
import { ORDER_LAYOUT } from "../order-collections.js";
import { makeOrderHarness, type OrderHarness } from "../order-harness.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface D1Binding {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{ meta: { rows_read?: number } }>;
		};
	};
}

/** Non-matching orders in the store: what a full scan reads through. */
const OTHER = 2_000;

const recorder = statementRecorder();
let db: HostDb;
let storage: StorageAccess;
let orders: OrderHarness;

async function rowsRead(statements: readonly SentStatement[]): Promise<number[]> {
	const binding = env.DB as D1Binding;
	const read: number[] = [];
	for (const statement of statements) {
		const replay = await binding
			.prepare(statement.sql)
			.bind(...statement.parameters)
			.all();
		read.push(replay.meta.rows_read ?? Number.POSITIVE_INFINITY);
	}
	return read;
}

async function measure(
	label: string,
	field: "searchKey" | "buyerRefLower",
	call: () => Promise<unknown>,
	only?: RegExp,
): Promise<number[]> {
	recorder.take();
	await call();
	const reads = recorder
		.take()
		.filter(
			(s) =>
				/^\s*select/i.test(s.sql) &&
				s.sql.includes("_plugin_storage") &&
				s.sql.includes(`'$.${field}'`) &&
				s.parameters.includes(ORDERS_COLLECTION) &&
				(only === undefined || only.test(s.sql)),
		);
	expect(reads.length).toBeGreaterThan(0);
	const read = await rowsRead(reads);
	console.log(`rows read (${label}): ${read.join(", ")}`);
	return read;
}

beforeAll(async () => {
	db = new Kysely({
		dialect: createDialect({ binding: "DB" }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	await runMigrations(db);
	storage = {};
	for (const [name, config] of Object.entries(ORDER_LAYOUT)) {
		await createHostIndexes(db, name, config.indexes ?? []);
		const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
		storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
	}

	// Insert 2,000 non-matching orders in batches (D1 binds at most 100 params/query).
	const base = Date.UTC(2026, 0, 1);
	for (let start = 0; start < OTHER; start += 14) {
		const batch = [];
		for (let i = start; i < Math.min(start + 14, OTHER); i++) {
			const at = new Date(base + i * 1000).toISOString();
			const id = `o-other-${String(i).padStart(5, "0")}`;
			batch.push({
				plugin_id: PLAN_PLUGIN_ID,
				collection: ORDERS_COLLECTION,
				id,
				data: JSON.stringify({
					orderId: id,
					cartId: null,
					currency: "USD",
					state: i % 5 === 0 ? "pending" : "paid",
					idempotencyKey: `key-${id}`,
					holdExpiresAt: "2026-07-10T00:15:00.000Z",
					paymentMethod: "stripe",
					buyerRef: `other-${String(i).padStart(5, "0")}@x.io`,
					customerId: null,
					customerKey: `other-${String(i).padStart(5, "0")}@x.io`,
					buyerRefLower: `other-${String(i).padStart(5, "0")}@x.io`,
					searchKey: id,
					emailDueAt: null,
					holdsPendingAt: null,
					offlineClientKey: null,
					refundRetryAt: null,
					refundRetrySince: null,
					intentCancelDueAt: null,
					createdAt: at,
					updatedAt: at,
					items: [],
					totals: {
						currency: "USD",
						subtotal: 1000,
						discount: 0,
						shipping: 0,
						tax: 0,
						total: 1000,
						appliedCouponCode: null,
						shippingMethodSnapshot: null,
						taxBreakdown: null,
					},
					events: [],
					emailOutbox: [],
					payments: [],
					refunds: [],
					refundRetries: {},
					paymentIntents: [],
					reconciliationFlag: false,
				}),
				revision: `rev-${String(i)}`,
				created_at: at,
				updated_at: at,
			});
		}
		await db.insertInto("_plugin_storage").values(batch).execute();
	}

	orders = makeOrderHarness(storage);
	await orders.seedOrder({
		id: "ord-target-1",
		state: "paid",
		currency: "USD",
		buyerRef: "target-buyer@example.com",
		createdAt: "2026-07-10T00:00:01.000Z",
		totalCents: 1000,
	});
	await orders.seedOrder({
		id: "ord-target-😀",
		state: "paid",
		currency: "USD",
		buyerRef: "50%off@example.com",
		createdAt: "2026-07-10T00:00:02.000Z",
		totalCents: 1000,
	});
}, 300_000);

afterAll(async () => {
	await db.destroy();
});

test("control: raw startsWith (LIKE) reads through every order in D1", async () => {
	const rawOrders = storage[ORDERS_COLLECTION];
	if (rawOrders === undefined) throw new Error("arrange");
	const likeList = await measure("control startsWith list", "searchKey", () =>
		rawOrders.query({
			where: { searchKey: { startsWith: "ord-target" } },
			orderBy: { createdAt: "desc" },
			limit: 100,
		}),
	);
	const likeCount = await measure("control startsWith count", "searchKey", () =>
		rawOrders.count({ searchKey: { startsWith: "ord-target" } }),
	);
	// Every one of the 2,000+ orders is scanned.
	expect(likeList[0]).toBeGreaterThanOrEqual(OTHER);
	expect(likeCount[0]).toBeGreaterThanOrEqual(OTHER);
});

test("listOrders prefix arms read only matching orders on D1, not all 2,000 (#797)", async () => {
	const idReads = await measure(
		"listOrders searchKey arm",
		"searchKey",
		async () => {
			const page = await orders.store.listOrders({ search: "ord-target" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-target-😀", "ord-target-1"]);
		},
		/^(?!.* in \()/i,
	);
	const buyerReads = await measure("listOrders buyerRefLower arm", "buyerRefLower", async () => {
		const page = await orders.store.listOrders({ search: "target-buyer" }, { limit: 25 });
		expect(page.orders.map((o) => o.id)).toEqual(["ord-target-1"]);
	});
	// D1 counts index entry + table row (~2 per match) plus cursor boundary; tiny vs 2,000+.
	for (const rows of [...idReads, ...buyerReads]) {
		expect(rows).toBeLessThanOrEqual(20);
	}
});

test("countOrders prefix arms read only matching orders on D1, not all 2,000 (#797)", async () => {
	const idCounts = await measure(
		"countOrders searchKey",
		"searchKey",
		async () => {
			expect(await orders.store.countOrders({ search: "ord-target" })).toBe(2);
		},
		/count\(/i,
	);
	const buyerCounts = await measure(
		"countOrders buyerRefLower",
		"buyerRefLower",
		async () => {
			expect(await orders.store.countOrders({ search: "50%off" })).toBe(1);
		},
		/count\(/i,
	);
	for (const rows of [...idCounts, ...buyerCounts]) {
		expect(rows).toBeLessThanOrEqual(20);
	}
});

/** Plain closure wrapper matching production `ctx.storage` (no `.db` handle). */
function hostShaped<T>(repo: StorageCollection<T>, onNulProbe: () => void): StorageCollection<T> {
	return {
		get: (id) => {
			if (id === "\u0000") onNulProbe();
			return repo.get(id);
		},
		...(repo.getMany && { getMany: repo.getMany.bind(repo) }),
		put: (id, data) => repo.put(id, data),
		delete: (id) => repo.delete(id),
		query: (options) => repo.query(options),
		count: (where) => repo.count(where),
		updateIf: (id, args) => repo.updateIf(id, args),
		getVersioned: (id) => repo.getVersioned(id),
		compareAndSet: (id, expectedRevision, data) => repo.compareAndSet(id, expectedRevision, data),
		compareAndDelete: (id, expectedRevision) => repo.compareAndDelete(id, expectedRevision),
	};
}

test("host-shaped storage (no .db) probes once on D1, caches, and reads only matching rows (#797)", async () => {
	const rawOrders = storage[ORDERS_COLLECTION];
	if (rawOrders === undefined) throw new Error("arrange");

	let firstProbes = 0;
	const firstStore = new EmdashOrderStore({
		storage: { ...storage, [ORDERS_COLLECTION]: hostShaped(rawOrders, () => firstProbes++) },
		inventory: orders.inventory,
		idGen: uuidIdGen,
		clock: orders.clock,
	});
	const coldReads = await measure("host-shaped D1 cold searchKey", "searchKey", async () => {
		const [page, total] = await Promise.all([
			firstStore.listOrders({ search: "ord-target" }, { limit: 25 }),
			firstStore.countOrders({ search: "ord-target" }),
		]);
		expect(page.orders.map((o) => o.id)).toEqual(["ord-target-😀", "ord-target-1"]);
		expect(total).toBe(2);
	});
	expect(firstProbes).toBe(1);
	for (const rows of coldReads) expect(rows).toBeLessThanOrEqual(20);

	// Next request in the same isolate gets a fresh host-shaped handle and reuses the cache.
	let secondProbes = 0;
	const secondStore = new EmdashOrderStore({
		storage: { ...storage, [ORDERS_COLLECTION]: hostShaped(rawOrders, () => secondProbes++) },
		inventory: orders.inventory,
		idGen: uuidIdGen,
		clock: orders.clock,
	});
	const warmReads = await measure(
		"host-shaped D1 warm buyerRefLower",
		"buyerRefLower",
		async () => {
			const page = await secondStore.listOrders({ search: "target-buyer" }, { limit: 25 });
			expect(page.orders.map((o) => o.id)).toEqual(["ord-target-1"]);
		},
	);
	expect(secondProbes).toBe(0);
	for (const rows of warmReads) expect(rows).toBeLessThanOrEqual(20);
});
