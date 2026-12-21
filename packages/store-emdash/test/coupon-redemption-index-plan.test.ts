/**
 * The query plans behind the coupon store's `holdsUse` reads (issue #652), on SQLite.
 *
 * The host never runs `ANALYZE`, so SQLite (and D1) plans without statistics.
 * `coupon_redemptions` declared `couponId`, `orderId`, `idempotencyKey` and
 * `holdsUse` as lone indexes, and three reads filter on one of the first three AND
 * `holdsUse = 'yes'`: the delete guard's `count({ couponId, holdsUse })` and the
 * two `releaseByOrder` scans (`{ orderId, holdsUse }`, `{ idempotencyKey,
 * holdsUse }`). Two traps were measured on those reads:
 *
 * - The scans passed no `orderBy`, so the host ordered them on its `created_at`
 *   column, and SQLite served that order from the host's own
 *   `idx_plugin_storage_list (plugin_id, collection, created_at)`: every
 *   redemption in the store, read and filtered row by row, whatever Otta declared.
 * - With that lifted, each lone index binds one JSON term, so the tie went to the
 *   index created last: `holdsUse`, every holding redemption in the store.
 *
 * The first trap also caught `release`'s lookup by `redemptionId` (no `holdsUse`
 * term): oldest first until the match, so every redemption for a recent id.
 *
 * The fix is both halves: the reads order on the declared `createdAt` field (no
 * host index serves that order, so the WHERE decides the plan), and the three
 * lone indexes are composites with `holdsUse` second, which bind both terms and so
 * win whatever the creation order. These cases pin that plan; the control shows
 * the earlier declaration plans the bad way here, or this suite could not tell the
 * two apart. The D1 tier measures the same thing in rows read
 * (`d1/coupon-redemption-index-plan.d1.spec.ts`).
 */
import { idempotencyKey, orderId } from "@urumi.ai/otta-domain";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, SqliteDialect } from "kysely";
import { expect, test } from "vitest";
import {
	COUPON_COLLECTIONS,
	COUPON_REDEMPTIONS_COLLECTION,
	type EmdashCouponStore,
	type StorageAccess,
} from "../src/index.js";
import { COUPON_LAYOUT } from "./coupon-collections.js";
import { makeCouponHarness } from "./coupon-harness.js";
import {
	createHostIndexes,
	readsOn,
	hostIndexName,
	PLAN_PLUGIN_ID,
	statementRecorder,
} from "./coupon-index-plan.js";

type HostDb = Parameters<typeof runMigrations>[0];

const AT = "2026-07-10T00:00:00.000Z";
const DECLARED = COUPON_COLLECTIONS[COUPON_REDEMPTIONS_COLLECTION]?.indexes ?? [];
/** `coupon_redemptions` as it was declared before #652. */
const LEGACY = [
	"couponId",
	"orderId",
	"idempotencyKey",
	"createdAt",
	"redemptionId",
	"holdsUse",
	["couponId", "state"],
];

/** Both JSON terms bound by the named index: no residual scan. */
function searchesBothTerms(plan: string, fields: readonly string[]): void {
	const index = hostIndexName(COUPON_REDEMPTIONS_COLLECTION, fields);
	expect(plan).toMatch(new RegExp(`USING (COVERING )?INDEX ${index} \\(`));
	expect(plan).toMatch(/<expr>=\? AND <expr>=\?\)/);
}

/**
 * Build `redemptionIndexes` as the host would, seed two coupons with three holding
 * redemptions each, run `call`, and return the plan SQLite chooses for each read
 * on `field` it sent, in order.
 */
async function plansOn(
	field: string,
	redemptionIndexes: readonly (string | readonly string[])[],
	call: (store: EmdashCouponStore) => Promise<unknown>,
): Promise<string[]> {
	const raw = new Database(":memory:");
	const recorder = statementRecorder();
	const db = new Kysely({
		dialect: new SqliteDialect({ database: raw }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	try {
		await runMigrations(db);
		await createHostIndexes(db, COUPON_REDEMPTIONS_COLLECTION, redemptionIndexes);
		const storage: StorageAccess = {};
		for (const [name, config] of Object.entries(COUPON_LAYOUT)) {
			const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
		}
		const h = makeCouponHarness(storage);
		for (const id of ["c1", "c2"]) {
			await h.seedCoupon({ id, code: `PLAN-${id}`, createdAt: AT });
			for (let i = 0; i < 3; i++) {
				const key = `${id}-${String(i)}`;
				const redeemed = await h.store.redeem({
					couponId: id,
					orderId: orderId(`o-${key}`),
					idempotencyKey: idempotencyKey(key),
					createdAt: AT,
				});
				expect(redeemed.ok).toBe(true);
			}
		}
		recorder.take();
		await call(h.store);
		return readsOn(recorder.take(), field).map((read) =>
			raw
				.prepare(`EXPLAIN QUERY PLAN ${read.sql}`)
				.all(...(read.parameters as unknown[]))
				.map((row) => (row as { detail: string }).detail)
				.join(" | "),
		);
	} finally {
		await db.destroy();
	}
}

test("the delete guard's count searches the (couponId, holdsUse) composite on both terms", async () => {
	const plans = await plansOn("holdsUse", DECLARED, async (store) => {
		expect(await store.delete("c1")).toEqual({ ok: false, reason: "in_use_by_redemptions" });
	});
	expect(plans).toHaveLength(1);
	searchesBothTerms(plans[0] ?? "", ["couponId", "holdsUse"]);
});

test("releaseByOrder's two scans search their (field, holdsUse) composites on both terms", async () => {
	const plans = await plansOn("holdsUse", DECLARED, async (store) => {
		const order = { id: orderId("o-c1-0"), idempotencyKey: idempotencyKey("c2-1") };
		expect(await store.releaseByOrder(order)).toBe(2);
	});
	// By order id, then by creation key.
	expect(plans).toHaveLength(2);
	searchesBothTerms(plans[0] ?? "", ["orderId", "holdsUse"]);
	searchesBothTerms(plans[1] ?? "", ["idempotencyKey", "holdsUse"]);
	// No host index serves the scans' order: the WHERE chose the index.
	for (const plan of plans) expect(plan).not.toContain("idx_plugin_storage_list");
});

test("release's lookup searches the redemptionId index, not the host's created_at order", async () => {
	const plans = await plansOn("redemptionId", DECLARED, (store) => store.release("none"));
	expect(plans).toHaveLength(1);
	const index = hostIndexName(COUPON_REDEMPTIONS_COLLECTION, ["redemptionId"]);
	expect(plans[0]).toMatch(new RegExp(`USING (COVERING )?INDEX ${index} \\(`));
	expect(plans[0]).not.toContain("idx_plugin_storage_list");
});

test("control: under the earlier lone indexes, the lone holdsUse index (created later) serves releaseByOrder", async () => {
	const plans = await plansOn("holdsUse", LEGACY, (store) =>
		store.releaseByOrder({ id: orderId("o-none"), idempotencyKey: idempotencyKey("none") }),
	);
	expect(plans).toHaveLength(2);
	for (const plan of plans) {
		expect(plan).toMatch(
			new RegExp(
				`USING (COVERING )?INDEX ${hostIndexName(COUPON_REDEMPTIONS_COLLECTION, ["holdsUse"])} \\(`,
			),
		);
	}
});
