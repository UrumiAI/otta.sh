/**
 * The query plan behind `countByTaxClass` (`count({ lifecycle: "live", taxClass })`,
 * the "is this tax class still in use" check before a delete), on SQLite (#700).
 *
 * Two equality terms, each on its own single-field index — the shape #619 and #684
 * met. The host never runs `ANALYZE`, so SQLite (and D1) takes the index created
 * last among those that each bind one equality term. `product_commerce` declares
 * `lifecycle` before `taxClass`, so the count SEARCHes `taxClass` (a class's own
 * products) rather than `lifecycle` (every live product in the store). This pins
 * that: a reordered or added declaration that moved the plan onto `lifecycle`
 * fails here. The second case is the control: `lifecycle` with `productId`, a lone
 * index declared BEFORE it, must plan onto `lifecycle` here, or this suite could not
 * tell the two apart. The indexes are built as the host builds them
 * (`coupon-index-plan.ts`).
 */
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, SqliteDialect } from "kysely";
import { expect, test } from "vitest";
import {
	EmdashProductCommerceStore,
	PRODUCT_COMMERCE_COLLECTION,
	PRODUCT_COMMERCE_COLLECTIONS,
	type StorageAccess,
} from "../src/index.js";
import {
	createHostIndexes,
	hostIndexName,
	PLAN_PLUGIN_ID,
	statementRecorder,
} from "./coupon-index-plan.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";

type HostDb = Parameters<typeof runMigrations>[0];

const TAX_CLASS_INDEX = hostIndexName(PRODUCT_COMMERCE_COLLECTION, ["taxClass"]);
const LIFECYCLE_INDEX = hostIndexName(PRODUCT_COMMERCE_COLLECTION, ["lifecycle"]);

/**
 * Build the declared indexes as the host would, seed two live products, run `count`
 * and return the plan SQLite chooses for the one `count()` it sent.
 */
async function countPlan(
	count: (storage: StorageAccess, store: EmdashProductCommerceStore) => Promise<unknown>,
): Promise<string> {
	const raw = new Database(":memory:");
	const recorder = statementRecorder();
	const db = new Kysely({
		dialect: new SqliteDialect({ database: raw }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	try {
		await runMigrations(db);
		const declared = PRODUCT_COMMERCE_COLLECTIONS[PRODUCT_COMMERCE_COLLECTION]?.indexes ?? [];
		await createHostIndexes(db, PRODUCT_COMMERCE_COLLECTION, declared);
		const storage: StorageAccess = {};
		for (const [name, config] of Object.entries(PRODUCT_COMMERCE_LAYOUT)) {
			const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
		}
		const products = storage[PRODUCT_COMMERCE_COLLECTION];
		if (products === undefined) throw new Error("no product_commerce collection");
		for (const [id, taxClass] of [
			["p1", "reduced"],
			["p2", "standard"],
		] as const) {
			await products.put(id, { productId: id, lifecycle: "live", taxClass });
		}
		const store = new EmdashProductCommerceStore({
			storage,
			clock: new FixedClock(new Date("2026-12-02T00:00:00.000Z")),
		});
		recorder.take();
		await count(storage, store);
		const counts = recorder
			.take()
			.filter((s) => /count\(/i.test(s.sql) && s.sql.includes("_plugin_storage"));
		expect(counts).toHaveLength(1);
		const [sent] = counts;
		if (sent === undefined) throw new Error("no count was sent");
		return raw
			.prepare(`EXPLAIN QUERY PLAN ${sent.sql}`)
			.all(...(sent.parameters as unknown[]))
			.map((row) => (row as { detail: string }).detail)
			.join(" | ");
	} finally {
		await db.destroy();
	}
}

test("countByTaxClass searches the taxClass index, never the lifecycle index", async () => {
	const plan = await countPlan(async (_storage, store) => {
		expect(await store.countByTaxClass("reduced")).toBe(1);
	});
	expect(plan).toMatch(new RegExp(`USING (COVERING )?INDEX ${TAX_CLASS_INDEX} \\(`));
	expect(plan).not.toContain(LIFECYCLE_INDEX);
});

test("control: lifecycle AND productId (declared before it) plans onto lifecycle", async () => {
	const plan = await countPlan(async (storage) => {
		const products = storage[PRODUCT_COMMERCE_COLLECTION];
		if (products === undefined) throw new Error("no product_commerce collection");
		expect(await products.count({ lifecycle: "live", productId: "p1" })).toBe(1);
	});
	expect(plan).toMatch(new RegExp(`USING (COVERING )?INDEX ${LIFECYCLE_INDEX} \\(`));
});
