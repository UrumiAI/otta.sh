/**
 * UPGRADING.md's route (b) for the `0.3.0` coupon index rename (#652), run BEFORE
 * the bump is pushed: the `0.2.0` store's own coupon reads still work, and none
 * plans worse, against the renamed indexes.
 *
 * Why this can be measured here: `0.2.0` runs EmDash 1.3.1, whose
 * `PluginStorageRepository` and `storage-query.ts` are byte-identical to 1.5.0's
 * (checked when this suite was written), so the statements 1.5.0's repository
 * compiles are the ones a `0.2.0` Worker sends. The repository is given `0.2.0`'s
 * own declaration as its queryable-field allow-list (EmDash builds the allow-list
 * from the declaration, never from the physical indexes), and each call below is
 * `0.2.0`'s `EmdashCouponStore` call verbatim (`git show
 * v0.2.0:packages/store-emdash/src/emdash-coupon-store.ts`), including the
 * `releaseByOrder` scans and `release` lookup with no `orderBy`.
 *
 * EmDash 1.3.1 has no request-time index gate (its only index work is a sync once
 * per process at the end of a scheduled tick, which on Workers Free is cut off
 * long before `coupon_redemptions`; `storage-index-sync-cost.test.ts`), so nothing
 * else in a `0.2.0` Worker reads `_plugin_indexes`.
 */
import { idempotencyKey, orderId } from "@urumi.ai/otta-domain";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, sql, SqliteDialect } from "kysely";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { COUPON_REDEMPTIONS_COLLECTION, type StorageAccess } from "../src/index.js";
import { COUPON_LAYOUT } from "./coupon-collections.js";
import { makeCouponHarness } from "./coupon-harness.js";
import { createHostIndexes, PLAN_PLUGIN_ID, statementRecorder } from "./coupon-index-plan.js";

type HostDb = Parameters<typeof runMigrations>[0];

const AT = "2026-07-10T00:00:00.000Z";
const LATER = "2026-07-11T00:00:00.000Z";
/** `coupon_redemptions` as Otta `0.2.0` declared it. */
const V020 = [
	"couponId",
	"orderId",
	"idempotencyKey",
	"createdAt",
	"redemptionId",
	"holdsUse",
	["couponId", "state"],
];
const DROPPED = ["couponId", "orderId", "idempotencyKey"].map(
	(field) => `idx_plugin_otta_coupon_redemptions_${field}`,
);

/** UPGRADING.md's route (b) SQL block, as statements. */
function upgradingRenameStatements(): string[] {
	const upgrading = readFileSync(new URL("../../../UPGRADING.md", import.meta.url), "utf8");
	const blocks = [...upgrading.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
	const rename = blocks.filter((block) => block.includes("INSERT INTO _plugin_indexes"));
	expect(rename).toHaveLength(1);
	return (rename[0] ?? "")
		.split(/;\s*\n/)
		.map((statement) => statement.trim().replace(/;$/, ""))
		.filter((statement) => statement.length > 0);
}

/** A page's document ids, sorted: what a read answered. */
function ids(page: { items: { id: string }[] }): string[] {
	return page.items.map((item) => item.id).toSorted();
}

interface Observed {
	readonly result: unknown;
	readonly plans: string[];
}

test("route (b) run before the push: 0.2.0's coupon reads answer the same and plan no worse", async () => {
	const raw = new Database(":memory:");
	const recorder = statementRecorder();
	const db = new Kysely({
		dialect: new SqliteDialect({ database: raw }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	try {
		await runMigrations(db);
		await createHostIndexes(db, COUPON_REDEMPTIONS_COLLECTION, V020);
		const storage: StorageAccess = {};
		for (const [name, config] of Object.entries(COUPON_LAYOUT)) {
			const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
		}
		const h = makeCouponHarness(storage);
		for (const id of ["c1", "c2"]) {
			await h.seedCoupon({ id, code: `PRE-${id}`, createdAt: AT });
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
		const sample = await h.redemptions.query({ where: { couponId: "c1" }, limit: 1 });
		const redemptionId = sample.items[0]?.data.redemptionId ?? "";
		expect(redemptionId).not.toBe("");

		// The collection exactly as a 0.2.0 Worker holds it: 0.2.0's allow-list.
		const v020 = new PluginStorageRepository(
			db,
			PLAN_PLUGIN_ID,
			COUPON_REDEMPTIONS_COLLECTION,
			V020,
		);
		const calls: Record<string, () => Promise<unknown>> = {
			deleteGuard: () => v020.count({ couponId: "c1", holdsUse: "yes" }),
			releaseByOrderById: async () =>
				ids(
					await v020.query({
						where: { orderId: "o-c1-0", holdsUse: "yes" },
						orderBy: {},
						limit: 50,
					}),
				),
			releaseByOrderByKey: async () =>
				ids(
					await v020.query({
						where: { idempotencyKey: "c2-1", holdsUse: "yes" },
						orderBy: {},
						limit: 50,
					}),
				),
			release: async () => ids(await v020.query({ where: { redemptionId }, limit: 1 })),
			listRedemptionsCreatedBefore: async () =>
				ids(
					await v020.query({
						where: { createdAt: { lt: LATER }, holdsUse: "yes" },
						orderBy: { createdAt: "asc" },
						limit: 50,
					}),
				),
			recountBumping: () => v020.count({ couponId: "c1", state: "bumping" }),
			recountApplied: () => v020.count({ couponId: "c1", state: "applied" }),
		};
		const observe = async (): Promise<Record<string, Observed>> => {
			const seen: Record<string, Observed> = {};
			for (const [name, call] of Object.entries(calls)) {
				recorder.take();
				const result = await call();
				const plans = recorder
					.take()
					.filter((s) => /^select/i.test(s.sql) && s.sql.includes("_plugin_storage"))
					.map((s) =>
						raw
							.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
							.all(...(s.parameters as unknown[]))
							.map((row) => (row as { detail: string }).detail)
							.join(" | "),
					);
				seen[name] = { result, plans };
			}
			return seen;
		};

		const before = await observe();
		for (const statement of upgradingRenameStatements()) await sql.raw(statement).execute(db);
		const indexNames = raw
			.prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
			.all()
			.map((row) => (row as { name: string }).name);
		for (const dropped of DROPPED) expect(indexNames).not.toContain(dropped);
		const after = await observe();

		for (const name of Object.keys(calls)) {
			// Same answer from every 0.2.0 read.
			expect(after[name]?.result, name).toEqual(before[name]?.result);
			for (const plan of after[name]?.plans ?? []) {
				// Never a full table scan, never a dropped index.
				expect(plan, name).toMatch(/^SEARCH _plugin_storage USING /);
				for (const dropped of DROPPED) expect(plan, name).not.toContain(`${dropped} `);
			}
		}
		// Only the delete guard changes plan, onto the new composite's two terms; the
		// rest plan exactly as before (the scans already read the host's list index).
		expect(after.deleteGuard?.plans[0]).toMatch(
			/INDEX idx_plugin_otta_coupon_redemptions_couponId_holdsUse \(.*<expr>=\? AND <expr>=\?\)/,
		);
		for (const name of Object.keys(calls).filter((n) => n !== "deleteGuard")) {
			expect(after[name]?.plans, name).toEqual(before[name]?.plans);
		}
		expect(before.releaseByOrderById?.plans[0]).toContain("idx_plugin_storage_list");

		// 0.2.0's writes are index-agnostic: a write and a delete still land.
		const doc = sample.items[0]?.data;
		if (doc === undefined) throw new Error("no redemption to copy");
		await v020.put("pre-written", { ...doc, couponId: "c9" });
		expect(await v020.count({ couponId: "c9", holdsUse: "yes" })).toBe(1);
		expect(await v020.delete("pre-written")).toBe(true);
	} finally {
		await db.destroy();
	}
});
