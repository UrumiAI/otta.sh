/**
 * The equality and `IN` reads #788's audit listed (issue #789) on **D1**, measured
 * in rows read.
 *
 * The SQLite suite (`equality-read-index-plan.test.ts`) pins the plans. This one
 * measures what they cost on the dialect Otta ships on, where a Free database has a
 * DAILY rows-read ceiling and past it every query fails, checkout included. Each read
 * passed no `orderBy`, so the host ordered it on `created_at` and SQLite served that
 * from its own list index: every row of the collection, for one customer's lookup.
 * Ordered on the field it filters on, each reads about its own rows.
 *
 * The product and sku-owner batches read by primary key through the host's `getMany`;
 * their ordered field query is measured on a host without it.
 *
 * Every collection holds {@link OTHER} rows that are NOT the read's: what a bad plan
 * reads through. The physical indexes are built the way the host builds them (see
 * `coupon-index-plan.ts`), for every collection in the layout; each read is replayed
 * on the `DB` binding exactly as Kysely sent it, because D1 reports `rows_read` per
 * statement and the host's dialect does not hand it back.
 */
import { createDialect } from "@emdash-cms/cloudflare/db/d1";
import {
	cents,
	currency,
	customerId,
	email,
	idempotencyKey,
	orderId,
	productId,
	reservationId,
	sku as brandSku,
} from "@urumi.ai/otta-domain";
import { env } from "cloudflare:workers";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { StorageAccess } from "../../src/index.js";
import {
	createHostIndexes,
	keyReadsOn,
	PLAN_PLUGIN_ID,
	type SentStatement,
	statementRecorder,
} from "../coupon-index-plan.js";
import { withoutGetMany } from "../helpers/fault-injection.js";
import { IDENTITY_LAYOUT } from "../identity-collections.js";
import { makeIdentityHarness, type IdentityHarness } from "../identity-harness.js";
import { MISC_LAYOUT } from "../misc-collections.js";
import { makeMiscHarness, type MiscHarness } from "../misc-harness.js";
import { ORDER_LAYOUT } from "../order-collections.js";
import { makeOrderHarness, type OrderHarness } from "../order-harness.js";
import { PRODUCT_COMMERCE_LAYOUT } from "../product-commerce-collections.js";
import {
	makeProductCommerceHarness,
	type ProductCommerceHarness,
} from "../product-commerce-harness.js";
import { REPORTING_LAYOUT } from "../reporting-collections.js";
import { makeReportingHarness, type ReportingHarness } from "../reporting-harness.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface D1Binding {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{ meta: { rows_read?: number } }>;
		};
	};
}

/** Rows in each collection that no read below asks for. */
const OTHER = 300;
/** Claims on one day: several pages of them. */
const DAY_CLAIMS = 450;

const LAYOUT = {
	...IDENTITY_LAYOUT,
	...MISC_LAYOUT,
	...ORDER_LAYOUT,
	...PRODUCT_COMMERCE_LAYOUT,
	...REPORTING_LAYOUT,
};

/** The other rows: each names its own value of the field the reads filter on. */
const OTHERS: Record<string, (i: number) => Record<string, unknown>> = {
	customers: (i) => ({ customerId: `c-other-${String(i)}`, emailLower: `other-${String(i)}@x.io` }),
	sessions: (i) => ({ customerId: `c-other-${String(i)}` }),
	login_challenges: (i) => ({ consumed: "no", expiresAt: "2099-01-01T00:00:00.000Z", n: i }),
	entitlements: (i) => ({
		orderId: `o-other-${String(i)}`,
		buyerRefLower: `other-${String(i)}@x.io`,
		sku: "OTHER-SKU",
		state: "active",
	}),
	order_notes: (i) => ({ orderId: `o-other-${String(i)}` }),
	orders: (i) => ({ searchKey: `o-other-${String(i)}`, state: "paid" }),
	product_commerce: (i) => ({ productId: `p-other-${String(i)}`, lifecycle: "live" }),
	sku_owners: (i) => ({ sku: `OTHER-${String(i)}` }),
	reporting_daily: (i) => ({ date: `2025-01-${String((i % 28) + 1).padStart(2, "0")}` }),
	reporting_applied: (i) => ({ date: `2025-01-${String((i % 28) + 1).padStart(2, "0")}` }),
};

const recorder = statementRecorder();
let db: HostDb;
let identity: IdentityHarness;
let misc: MiscHarness;
let orders: OrderHarness;
let products: ProductCommerceHarness;
let reporting: ReportingHarness;
/** The same stores on a host without `getMany`: the ordered field query. */
let olderProducts: ProductCommerceHarness;
let olderReporting: ReportingHarness;

/** Rows D1 reads to answer each statement, replayed as sent. */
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

/**
 * Rows read by each SELECT on `collection` filtering on `field` that `call` sent
 * (only those whose SQL matches `only`, when given).
 */
async function measure(
	collection: string,
	field: string,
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
				s.parameters.includes(collection) &&
				(only === undefined || only.test(s.sql)),
		);
	expect(reads.length).toBeGreaterThan(0);
	const read = await rowsRead(reads);
	// The number the PR's before/after table records.
	console.log(`rows read: ${collection} by ${field}: ${read.join(", ")}`);
	return read;
}

/** Rows read by the one primary-key batch `call` sent to `collection`. */
async function measureKeyBatch(collection: string, call: () => Promise<unknown>): Promise<number> {
	recorder.take();
	await call();
	const reads = keyReadsOn(recorder.take(), collection);
	expect(reads).toHaveLength(1);
	const [read = Number.POSITIVE_INFINITY] = await rowsRead(reads);
	console.log(`rows read: ${collection} by primary key: ${String(read)}`);
	return read;
}

/** Rows inserted so far: each row's `created_at` is a second after the last one's. */
let inserted = 0;

/**
 * Insert documents straight into the host's table, several rows a statement (D1 binds
 * at most 100 parameters), or seeding alone would outlast the hook. Each row gets its
 * own, later `created_at`, as a real write would: the host's cursor seeks on it.
 */
async function insertRows(
	collection: string,
	docs: readonly Record<string, unknown>[],
	prefix: string,
): Promise<void> {
	const rows = docs.map((doc, i) => {
		const at = new Date(Date.UTC(2026, 0, 1) + (inserted + i) * 1000).toISOString();
		return {
			plugin_id: PLAN_PLUGIN_ID,
			collection,
			id: `${prefix}-${String(i)}`,
			data: JSON.stringify(doc),
			revision: `rev-${prefix}-${String(i)}`,
			created_at: at,
			updated_at: at,
		};
	});
	inserted += rows.length;
	for (let start = 0; start < rows.length; start += 14) {
		await db
			.insertInto("_plugin_storage")
			.values(rows.slice(start, start + 14))
			.execute();
	}
}

beforeAll(async () => {
	db = new Kysely({
		dialect: createDialect({ binding: "DB" }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	await runMigrations(db);
	const storage: StorageAccess = {};
	for (const [name, config] of Object.entries(LAYOUT)) {
		await createHostIndexes(db, name, config.indexes ?? []);
		const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
		storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
	}
	for (const [name, other] of Object.entries(OTHERS)) {
		await insertRows(
			name,
			Array.from({ length: OTHER }, (_, i) => other(i)),
			"other",
		);
	}
	identity = makeIdentityHarness(storage);
	misc = makeMiscHarness(storage);
	orders = makeOrderHarness(storage);
	products = makeProductCommerceHarness(storage);
	reporting = makeReportingHarness(storage);
	olderProducts = makeProductCommerceHarness(withoutGetMany(storage));
	olderReporting = makeReportingHarness(withoutGetMany(storage));
}, 300_000);

afterAll(async () => {
	await db.destroy();
});

test("the login path's lookup of an unclaimed address reads about no customers", async () => {
	const read = await measure("customers", "emailLower", () =>
		identity.customerStore.getByEmail(email("nobody@example.com")),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(2);
});

test("a customer's session history reads about that customer's sessions", async () => {
	const read = await measure("sessions", "customerId", () =>
		identity.sessionStore.listForCustomer(customerId("c-none")),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(2);
});

test("the challenge prune's consumed arm reads about the consumed challenges", async () => {
	const read = await measure("login_challenges", "consumed", () =>
		identity.verifier.pruneChallenges(identity.now()),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(2);
});

test("revokeByOrder reads about the order's grants", async () => {
	const read = await measure("entitlements", "orderId", () =>
		misc.entitlementStore.revokeByOrder(orderId("o-none")),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(2);
});

test("the entitlement check's fallback reads about its scope's grants", async () => {
	const sku = brandSku("OTHER-SKU");
	const byOrder = await measure("entitlements", "orderId", async () => {
		expect(await misc.entitlementStore.check({ sku, orderId: orderId("o-none") })).toBe(false);
	});
	const byBuyer = await measure("entitlements", "buyerRefLower", async () => {
		expect(await misc.entitlementStore.check({ sku, buyerRef: "nobody@example.com" })).toBe(false);
	});
	for (const rows of [...byOrder, ...byBuyer]) expect(rows).toBeLessThanOrEqual(2);
});

test("an order's notes read about that order's notes", async () => {
	const read = await measure("order_notes", "orderId", () =>
		misc.orderNotesStore.listForOrder(orderId("o-none")),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(2);
});

test("the order search's batch read reads about the orders it names", async () => {
	await orders.store.createFromCart({
		orderId: orderId("o-plan"),
		cartId: "cart-1",
		currency: currency("USD"),
		idempotencyKey: idempotencyKey("key-o-plan"),
		holdExpiresAt: "2026-07-10T00:15:00.000Z",
		buyerRef: "buyer@example.com",
		paymentMethod: "stripe",
		lines: [
			{
				productId: productId("p-1"),
				sku: brandSku("PLAN-SKU"),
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
	const read = await measure(
		"orders",
		"searchKey",
		async () => {
			const page = await orders.store.listOrders(
				{ search: "PLAN-SKU" },
				{ cursor: null, limit: 25 },
			);
			expect(page.orders.map((o) => o.id)).toEqual(["o-plan"]);
		},
		/ in \(/i,
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(3);
});

test("the product batch read reads about the products it names", async () => {
	const ids = [productId("p-none-1"), productId("p-none-2")];
	const byKey = await measureKeyBatch("product_commerce", () =>
		products.store.listCommerceByIds(ids),
	);
	expect(byKey).toBeLessThanOrEqual(2);
	const read = await measure("product_commerce", "productId", () =>
		olderProducts.store.listCommerceByIds(ids),
	);
	for (const rows of read) expect(rows).toBeLessThanOrEqual(3);
});

test("the reporting reads read about their own rows", async () => {
	await reporting.seedProduct({ sku: "LOW-1", title: "Low" });
	await reporting.seedInventory({ sku: "LOW-1", onHand: 1 });
	for (const collection of ["sku_owners", "product_commerce"]) {
		const byKey = await measureKeyBatch(collection, () => reporting.store.lowStock(5));
		expect(byKey).toBeLessThanOrEqual(2);
	}
	const owners = await measure("sku_owners", "sku", () => olderReporting.store.lowStock(5));
	const owned = await measure("product_commerce", "productId", () =>
		olderReporting.store.lowStock(5),
	);
	const day = "2026-07-09";
	const pages = await measure("reporting_daily", "date", () => reporting.store.dayBuildPages(day));
	const range = { from: `${day}T00:00:00.000Z`, to: `${day}T23:59:59.999Z` };
	const currencies = await measure("reporting_daily", "date", () =>
		reporting.store.reconcile(range),
	);
	for (const rows of [...owners, ...owned, ...pages, ...currencies]) {
		expect(rows).toBeLessThanOrEqual(3);
	}
});

test("a day with several pages of claims is absorbed in one pass over the claims, never a sort per page", async () => {
	// One claim per order event, so a launch day can hold thousands. Ordered on `date`,
	// every page re-read and re-sorted the whole day (the host's null-rank sort cannot
	// seek): about `pages × claims` rows. The `created_at` walk resumes from its cursor.
	const day = "2026-07-08";
	await insertRows(
		"reporting_applied",
		Array.from({ length: DAY_CLAIMS }, (_, i) => ({ date: day, orderId: `o-day-${String(i)}` })),
		"claim",
	);
	const range = { from: `${day}T00:00:00.000Z`, to: `${day}T23:59:59.999Z` };
	const read = await measure("reporting_applied", "date", () => reporting.store.reconcile(range));
	const pages = Math.ceil(DAY_CLAIMS / 100);
	expect(read).toHaveLength(pages);
	// D1 counts an index entry and its table row each, so a row walked costs about 2.
	// Linear: after the first page (which walks the other days' rows to reach this
	// day's), each page reads about its own 101 rows, never the day again; the whole
	// pass reads the collection about once. The sorted shape read 901, 801, 701, 601
	// and 501 here: every page re-read the rest of the day.
	for (const rows of read.slice(1)) expect(rows).toBeLessThanOrEqual(2 * 101 + 2);
	const total = read.reduce((a, b) => a + b, 0);
	expect(total).toBeLessThanOrEqual(2 * (OTHER + DAY_CLAIMS) + 2 * pages);
});
