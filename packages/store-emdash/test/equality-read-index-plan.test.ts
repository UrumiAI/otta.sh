/**
 * The query plans behind the equality and `IN` reads #788's audit listed (issue #789),
 * on SQLite.
 *
 * The cause is #788's: a `query` with no `orderBy` is ordered by the host on its own
 * `created_at` column, and SQLite (no `ANALYZE`, so no statistics) serves that order
 * from the host's `idx_plugin_storage_list (plugin_id, collection, created_at)`
 * rather than search the declared field index. It then reads the WHOLE collection,
 * oldest first, and filters row by row. Each read below now orders on the field it
 * filters on. No index serves that order (the host puts a `CASE` null rank first, see
 * `coupon-redemption-index-plan.test.ts`), so the WHERE chooses the index. For an
 * equality filter the order is then `id`; for an `IN`, the field, then `id`. None of
 * the callers depends on the order (each collects, keys by id, or sorts in code).
 *
 * The entitlement fallback lookup was a second trap: `{ sku, state, orderId |
 * buyerRefLower }` names four lone indexes and the tie goes to `state`, created last,
 * which is every active grant. It now filters on the scope alone and checks the sku
 * and state in code.
 *
 * The product and sku-owner batches read by document id through the host's `getMany`,
 * so the primary key serves them. Their field query remains for a host without
 * `getMany` and for a legacy id, and must keep its order: both paths are pinned.
 *
 * Each case drives the store method and pins the plan of the read it sends; each
 * control replays the earlier shape (same `where`, no `orderBy`) and shows it plans
 * onto the list index here, or this suite could not tell the two apart. The indexes
 * are built as the host builds them (`coupon-index-plan.ts`), for every collection in
 * the area's layout. The D1 tier measures rows read
 * (`d1/equality-read-index-plan.d1.spec.ts`).
 */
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
	type CreateOrderInput,
} from "@urumi.ai/otta-domain";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, SqliteDialect } from "kysely";
import { expect, test } from "vitest";
import type { StorageAccess, WhereClause } from "../src/index.js";
import {
	createHostIndexes,
	keyReadsOn,
	PLAN_PLUGIN_ID,
	statementRecorder,
	type SentStatement,
} from "./coupon-index-plan.js";
import type { StorageLayout } from "./describe-each-dialect.js";
import { withoutGetMany } from "./helpers/fault-injection.js";
import { makeIdentityHarness } from "./identity-harness.js";
import { IDENTITY_LAYOUT } from "./identity-collections.js";
import { MISC_LAYOUT } from "./misc-collections.js";
import { makeMiscHarness } from "./misc-harness.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness } from "./order-harness.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { makeProductCommerceHarness } from "./product-commerce-harness.js";
import { REPORTING_LAYOUT } from "./reporting-collections.js";
import { makeReportingHarness } from "./reporting-harness.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface PlanDb {
	readonly storage: StorageAccess;
	/**
	 * The plan of every SELECT on `collection` whose filter names `field`, sent by
	 * `call` (only those whose SQL matches `only`, when given).
	 */
	plansOf(
		collection: string,
		field: string,
		call: () => Promise<unknown>,
		only?: RegExp,
	): Promise<string[]>;
	/** The plan of every SELECT on `collection` by document id, sent by `call`. */
	keyPlansOf(collection: string, call: () => Promise<unknown>): Promise<string[]>;
	/** The plan of a bare `query({ where, limit })` on `collection`: the earlier shape. */
	unsortedPlan(collection: string, where: WhereClause): Promise<string>;
}

/** The SELECTs over `_plugin_storage` on `collection` whose filter names `field`. */
function selectsOn(
	statements: readonly SentStatement[],
	collection: string,
	field: string,
): SentStatement[] {
	return statements.filter(
		(s) =>
			/^\s*select/i.test(s.sql) &&
			s.sql.includes("_plugin_storage") &&
			s.sql.includes(`'$.${field}'`) &&
			s.parameters.includes(collection),
	);
}

/** Build `layout` as the host would (every declared index), run `body`, tear down. */
async function withPlanDb(layout: StorageLayout, body: (db: PlanDb) => Promise<void>) {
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
		for (const [name, config] of Object.entries(layout)) {
			await createHostIndexes(db, name, config.indexes ?? []);
			const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
		}
		await body({
			storage,
			async plansOf(collection, field, call, only) {
				recorder.take();
				await call();
				return selectsOn(recorder.take(), collection, field)
					.filter((s) => only === undefined || only.test(s.sql))
					.map(explain);
			},
			async keyPlansOf(collection, call) {
				recorder.take();
				await call();
				return keyReadsOn(recorder.take(), collection).map(explain);
			},
			async unsortedPlan(collection, where) {
				recorder.take();
				await storage[collection]?.query({ where, limit: 50 });
				const [sent] = selectsOn(recorder.take(), collection, Object.keys(where)[0] ?? "");
				if (sent === undefined) throw new Error(`no read on ${collection}`);
				return explain(sent);
			},
		});
	} finally {
		await db.destroy();
	}
}

/** The read SEARCHes an index on `field` (any collection's: they are not partial). */
function searchesField(plan: string, field: string): void {
	expect(plan).toMatch(
		new RegExp(`USING (COVERING )?INDEX idx_plugin_${PLAN_PLUGIN_ID}_\\w+_${field} \\(`),
	);
	expect(plan).toContain("<expr>=?");
	expect(plan).not.toContain("idx_plugin_storage_list");
}

/** The read SEARCHes the host's primary key down to the document id. */
function searchesThePrimaryKey(plan: string): void {
	expect(plan).toMatch(
		/SEARCH _plugin_storage USING INDEX sqlite_autoindex__plugin_storage_1 \(plugin_id=\? AND collection=\? AND id=\?\)/,
	);
	expect(plan).not.toContain("idx_plugin_storage_list");
}

/** The earlier shape walks the host's list index: every row of the collection. */
function walksTheList(plan: string): void {
	expect(plan).toContain("idx_plugin_storage_list");
	expect(plan).not.toContain("<expr>");
}

test("the login path's email lookup (no claim yet) searches the emailLower index", async () => {
	await withPlanDb(IDENTITY_LAYOUT, async (db) => {
		const h = makeIdentityHarness(db.storage);
		const plans = await db.plansOf("customers", "emailLower", () =>
			h.customerStore.getByEmail(email("nobody@example.com")),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "emailLower");
		walksTheList(await db.unsortedPlan("customers", { emailLower: "nobody@example.com" }));
	});
});

test("a customer's session history searches the customerId index", async () => {
	await withPlanDb(IDENTITY_LAYOUT, async (db) => {
		const h = makeIdentityHarness(db.storage);
		const plans = await db.plansOf("sessions", "customerId", () =>
			h.sessionStore.listForCustomer(customerId("c-none")),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "customerId");
		walksTheList(await db.unsortedPlan("sessions", { customerId: "c-none" }));
	});
});

test("the challenge prune's consumed arm searches the consumed index", async () => {
	await withPlanDb(IDENTITY_LAYOUT, async (db) => {
		const h = makeIdentityHarness(db.storage);
		const plans = await db.plansOf("login_challenges", "consumed", () =>
			h.verifier.pruneChallenges(h.now()),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "consumed");
		walksTheList(await db.unsortedPlan("login_challenges", { consumed: "yes" }));
	});
});

test("revokeByOrder searches the orderId index", async () => {
	await withPlanDb(MISC_LAYOUT, async (db) => {
		const h = makeMiscHarness(db.storage);
		const plans = await db.plansOf("entitlements", "orderId", () =>
			h.entitlementStore.revokeByOrder(orderId("o-none")),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "orderId");
		walksTheList(await db.unsortedPlan("entitlements", { orderId: "o-none" }));
	});
});

test("the entitlement check's fallback searches its scope's index, never the state tie", async () => {
	await withPlanDb(MISC_LAYOUT, async (db) => {
		const h = makeMiscHarness(db.storage);
		const byOrder = await db.plansOf("entitlements", "orderId", () =>
			h.entitlementStore.check({ sku: brandSku("S-1"), orderId: orderId("o-none") }),
		);
		expect(byOrder).toHaveLength(1);
		searchesField(byOrder[0] ?? "", "orderId");
		const byBuyer = await db.plansOf("entitlements", "buyerRefLower", () =>
			h.entitlementStore.check({ sku: brandSku("S-1"), buyerRef: "Nobody@Example.com" }),
		);
		expect(byBuyer).toHaveLength(1);
		searchesField(byBuyer[0] ?? "", "buyerRefLower");
		const both = await db.plansOf("entitlements", "orderId", () =>
			h.entitlementStore.check({
				sku: brandSku("S-1"),
				orderId: orderId("o-none"),
				buyerRef: "nobody@example.com",
			}),
		);
		expect(both).toHaveLength(1);
		searchesField(both[0] ?? "", "orderId");
		for (const plan of [...byOrder, ...byBuyer, ...both]) expect(plan).not.toContain("_state");

		// Control: the earlier where, with or without an order, never searches a scope.
		const where = { sku: "S-1", state: "active", orderId: "o-none" };
		walksTheList(await db.unsortedPlan("entitlements", where));
		const sorted = await db.plansOf("entitlements", "state", () =>
			// oxlint-disable-next-line typescript/no-non-null-assertion -- built above
			db.storage["entitlements"]!.query({ where, orderBy: { orderId: "asc" }, limit: 1 }),
		);
		expect(sorted[0]).toMatch(/INDEX idx_plugin_otta_entitlements_state \(/);
	});
});

test("an order's notes search the orderId index", async () => {
	await withPlanDb(MISC_LAYOUT, async (db) => {
		const h = makeMiscHarness(db.storage);
		const plans = await db.plansOf("order_notes", "orderId", () =>
			h.orderNotesStore.listForOrder(orderId("o-none")),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "orderId");
		walksTheList(await db.unsortedPlan("order_notes", { orderId: "o-none" }));
	});
});

test("the order search's batch read searches the searchKey index", async () => {
	await withPlanDb(ORDER_LAYOUT, async (db) => {
		const h = makeOrderHarness(db.storage);
		const lines: CreateOrderInput["lines"] = [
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
		];
		await h.store.createFromCart({
			orderId: orderId("o-plan"),
			cartId: "cart-1",
			currency: currency("USD"),
			idempotencyKey: idempotencyKey("key-o-plan"),
			holdExpiresAt: "2026-07-10T00:15:00.000Z",
			buyerRef: "buyer@example.com",
			paymentMethod: "stripe",
			lines,
			totals: { subtotal: cents(500), total: cents(500), currency: currency("USD") },
		});
		// The search's own id arm reads `searchKey` too, as a `LIKE` prefix no index
		// serves; the batch read is the `IN`.
		const plans = await db.plansOf(
			"orders",
			"searchKey",
			async () => {
				const page = await h.store.listOrders({ search: "PLAN-SKU" }, { cursor: null, limit: 25 });
				expect(page.orders.map((o) => o.id)).toEqual(["o-plan"]);
			},
			/ in \(/i,
		);
		expect(plans.length).toBeGreaterThan(0);
		for (const plan of plans) searchesField(plan, "searchKey");
		walksTheList(await db.unsortedPlan("orders", { searchKey: { in: ["o-plan", "o-x"] } }));
	});
});

test("the product batch read searches the primary key, and its fallback the productId index", async () => {
	await withPlanDb(PRODUCT_COMMERCE_LAYOUT, async (db) => {
		const h = makeProductCommerceHarness(db.storage);
		const read = () => h.store.listCommerceByIds([productId("p-1"), productId("p-2")]);
		const byKey = await db.keyPlansOf("product_commerce", read);
		expect(byKey).toHaveLength(1);
		searchesThePrimaryKey(byKey[0] ?? "");
		expect(await db.plansOf("product_commerce", "productId", read)).toEqual([]);

		const older = makeProductCommerceHarness(withoutGetMany(db.storage));
		const plans = await db.plansOf("product_commerce", "productId", () =>
			older.store.listCommerceByIds([productId("p-1"), productId("p-2")]),
		);
		expect(plans).toHaveLength(1);
		searchesField(plans[0] ?? "", "productId");
		walksTheList(await db.unsortedPlan("product_commerce", { productId: { in: ["p-1", "p-2"] } }));
	});
});

test("the reporting reads search their indexes: owners, products and day documents", async () => {
	await withPlanDb(REPORTING_LAYOUT, async (db) => {
		const h = makeReportingHarness(db.storage);
		await h.seedProduct({ sku: "LOW-1", title: "Low" });
		await h.seedInventory({ sku: "LOW-1", onHand: 1 });
		for (const [collection, field] of [
			["sku_owners", "sku"],
			["product_commerce", "productId"],
		] as const) {
			const byKey = await db.keyPlansOf(collection, () => h.store.lowStock(5));
			expect(byKey).toHaveLength(1);
			searchesThePrimaryKey(byKey[0] ?? "");
			expect(await db.plansOf(collection, field, () => h.store.lowStock(5))).toEqual([]);
		}

		const older = makeReportingHarness(withoutGetMany(db.storage));
		const owners = await db.plansOf("sku_owners", "sku", () => older.store.lowStock(5));
		expect(owners).toHaveLength(1);
		searchesField(owners[0] ?? "", "sku");
		walksTheList(await db.unsortedPlan("sku_owners", { sku: { in: ["LOW-1", "LOW-2"] } }));
		const products = await db.plansOf("product_commerce", "productId", () =>
			older.store.lowStock(5),
		);
		expect(products).toHaveLength(1);
		searchesField(products[0] ?? "", "productId");

		const day = "2026-07-09";
		const pages = await db.plansOf("reporting_daily", "date", () => h.store.dayBuildPages(day));
		expect(pages).toHaveLength(1);
		searchesField(pages[0] ?? "", "date");
		walksTheList(await db.unsortedPlan("reporting_daily", { date: day }));

		const range = { from: `${day}T00:00:00.000Z`, to: `${day}T23:59:59.999Z` };
		const currencies = await db.plansOf("reporting_daily", "date", () => h.store.reconcile(range));
		const claims = await db.plansOf("reporting_applied", "date", () => h.store.reconcile(range));
		expect(currencies.length).toBeGreaterThan(0);
		expect(claims.length).toBeGreaterThan(0);
		for (const plan of currencies) searchesField(plan, "date");
		// Deliberately NOT ordered on `date`: a day holds one claim per order event, so
		// it can run to many pages, and a sorted page re-reads and re-sorts the whole
		// day each time (the host's null-rank sort cannot seek). The `created_at` walk
		// resumes from its cursor and reads the collection once (see the D1 spec).
		for (const plan of claims) walksTheList(plan);
	});
});
