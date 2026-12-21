/**
 * The coupon store's `holdsUse` reads (issue #652) on **D1**, measured in rows read.
 *
 * The SQLite suite (`coupon-redemption-index-plan.test.ts`) pins the plan. This one
 * measures what it costs on the dialect Otta ships on: a D1 Free database has a
 * DAILY rows-read ceiling, and past it every query fails, checkout included.
 * `releaseByOrder` runs on every cancellation and expiry, and its scans (and
 * `release`'s lookup by id) read every redemption in the store while the host's
 * `created_at` order decided the plan. Ordered on `createdAt`, on the
 * `(field, holdsUse)` composites, the delete guard reads about the coupon's own
 * rows and an unknown order or id about none.
 *
 * The physical indexes are built the way the host builds them (see
 * `coupon-index-plan.ts`); each read is replayed straight on the `DB` binding,
 * statement and parameters exactly as Kysely sent them, because D1 reports
 * `rows_read` per statement and the host's dialect does not hand it back.
 */
import { createDialect } from "@emdash-cms/cloudflare/db/d1";
import { idempotencyKey, orderId } from "@urumi.ai/otta-domain";
import { env } from "cloudflare:workers";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	COUPON_COLLECTIONS,
	COUPON_REDEMPTIONS_COLLECTION,
	type CouponRedemptionDoc,
	type StorageAccess,
} from "../../src/index.js";
import { COUPON_LAYOUT } from "../coupon-collections.js";
import { makeCouponHarness, type CouponHarness } from "../coupon-harness.js";
import {
	createHostIndexes,
	readsOn,
	PLAN_PLUGIN_ID,
	type SentStatement,
	statementRecorder,
} from "../coupon-index-plan.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface D1Binding {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{ meta: { rows_read?: number } }>;
		};
	};
}

const AT = "2026-07-10T00:00:00.000Z";
/** The coupon the delete guard counts, and how many uses it holds. */
const OWN_USES = 5;
/** Holding redemptions of OTHER coupons and orders: what a bad plan reads through. */
const OTHER_HOLDING = 300;

const recorder = statementRecorder();
let db: HostDb;
let h: CouponHarness;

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

beforeAll(async () => {
	db = new Kysely({
		dialect: createDialect({ binding: "DB" }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	await runMigrations(db);
	await createHostIndexes(
		db,
		COUPON_REDEMPTIONS_COLLECTION,
		COUPON_COLLECTIONS[COUPON_REDEMPTIONS_COLLECTION]?.indexes ?? [],
	);
	const storage: StorageAccess = {};
	for (const [name, config] of Object.entries(COUPON_LAYOUT)) {
		const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
		storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
	}
	h = makeCouponHarness(storage);
	await h.seedCoupon({ id: "c1", code: "PLAN-C1", createdAt: AT });
	for (let i = 0; i < OWN_USES; i++) {
		const key = `own-${String(i)}`;
		const redeemed = await h.store.redeem({
			couponId: "c1",
			orderId: orderId(`o-${key}`),
			idempotencyKey: idempotencyKey(key),
			createdAt: AT,
		});
		expect(redeemed.ok).toBe(true);
	}
	// The rest of the store: holding redemptions of other coupons and orders,
	// written as the documents a redeem leaves.
	const template = await h.redemptions.query({ where: { couponId: "c1" }, limit: 1 });
	const doc = template.items[0]?.data;
	if (doc === undefined) throw new Error("no redemption to copy");
	expect(doc.holdsUse).toBe("yes");
	for (let i = 0; i < OTHER_HOLDING; i++) {
		const other: CouponRedemptionDoc = {
			...doc,
			couponId: `other-${String(i % 30)}`,
			orderId: `o-other-${String(i)}`,
			idempotencyKey: `other-${String(i)}`,
		};
		await h.redemptions.put(`other-${String(i)}`, other);
	}
}, 120_000);

afterAll(async () => {
	await db.destroy();
});

test("the delete guard reads about the coupon's own rows, not every holding redemption", async () => {
	recorder.take();
	expect(await h.store.delete("c1")).toEqual({ ok: false, reason: "in_use_by_redemptions" });
	const reads = readsOn(recorder.take(), "holdsUse");
	expect(reads).toHaveLength(1);
	for (const read of await rowsRead(reads)) expect(read).toBeLessThanOrEqual(OWN_USES + 2);
});

test("releaseByOrder's scans read about the order's own rows, not every redemption", async () => {
	recorder.take();
	const order = { id: orderId("o-none"), idempotencyKey: idempotencyKey("none") };
	expect(await h.store.releaseByOrder(order)).toBe(0);
	const reads = readsOn(recorder.take(), "holdsUse");
	expect(reads).toHaveLength(2);
	for (const read of await rowsRead(reads)) expect(read).toBeLessThanOrEqual(2);
});

test("release's lookup reads about the one redemption it names, not every redemption", async () => {
	recorder.take();
	await h.store.release("none");
	const reads = readsOn(recorder.take(), "redemptionId");
	expect(reads).toHaveLength(1);
	for (const read of await rowsRead(reads)) expect(read).toBeLessThanOrEqual(2);
});
