/**
 * The FORWARD cursors must get past a run of rows that share one `createdAt` (#651).
 *
 * `order-sku-index` and `coupon-orphans` walk `createdAt ASC` behind a cursor that
 * was a single instant. A walk the budget cut short could step back no further than
 * 1 ms before its newest handled row, so the rows at that instant were re-read from
 * the start every tick: with more of them than one Free tick handles, the leg
 * re-judged the same first few forever and never reached the rest. A bulk import,
 * or a burst of orders stamped in the same millisecond, is exactly that shape.
 *
 * Pinned over real documents on SQLite and the real tick, on the Workers Free
 * preset: such a run is worked through and the leg reports itself complete inside
 * a bounded number of ticks — from a fresh cursor, and from the plain-timestamp
 * cursor an older release left stored at the stalled instant.
 */
import { cents, currency, idempotencyKey, orderId as toOrderId } from "@urumi.ai/otta-domain";
import {
	collectionOf,
	EmdashCouponStore,
	ORDER_SKU_INDEX_COLLECTION,
	orderSkuIndexId,
	uuidIdGen,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
	runCommerceSweeps,
	SWEEP_TASK_NAME,
	type SweepCursorStore,
	type SweepLeg,
} from "../src/cron/index.js";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import {
	adapters,
	DAY_MS,
	HOUR_MS,
	memoryCursors,
	MINUTE_MS,
	placeOrder,
	recordingSender,
	sweepContext,
	type CallCounter,
} from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const FREE = 30;
const NOW = new Date("2026-09-20T12:00:00.000Z");
/** The scans that share the slow cadence; all but the one under test are stamped
 *  as just run, so it has the housekeeping share to itself. */
const SCANS: readonly SweepLeg[] = [
	"prune-challenges",
	"sku-transfers",
	"order-sku-index",
	"reporting-heal",
	"coupon-orphans",
];

let storage: StorageAccess;

beforeEach(async () => {
	({ storage } = await makeSqliteStorage(commerceStorageLayout()));
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	return () => {
		vi.restoreAllMocks();
	};
}, 120_000);

/**
 * Tick minute by minute on Free until a tick RUNS `leg` to completion: how many
 * ticks that took (`null` if it never did inside `within`), and a line a tick of
 * what the leg did and where its cursor stood, for the failure message.
 */
async function ticksToFinish(
	leg: SweepLeg,
	cursors: SweepCursorStore,
	within: number,
): Promise<{ ticks: number | null; trail: string }> {
	await cursors.write(
		"state",
		JSON.stringify({
			lastRun: Object.fromEntries(
				SCANS.filter((scan) => scan !== leg).map((scan) => [scan, NOW.toISOString()]),
			),
		}),
	);
	const counter: CallCounter = { calls: 0 };
	const ctx = sweepContext(storage, counter, { [BACKGROUND_WORK_KEY]: FREE });
	const trail: string[] = [];
	for (let tick = 0; tick < within; tick++) {
		counter.calls = 0;
		const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
			cursors,
			emailSender: recordingSender([]),
			now: new Date(NOW.getTime() + tick * MINUTE_MS),
		});
		expect(counter.calls, `tick ${String(tick)}`).toBeLessThanOrEqual(FREE);
		const outcome = summary.legs.find((entry) => entry.leg === leg);
		expect(outcome?.ok, outcome?.error).toBe(true);
		const ran = outcome !== undefined && outcome.notDue !== true && outcome.deferred !== true;
		const did = ran
			? `${String(outcome.count)}${outcome.incomplete === true ? ", more next tick" : ""}`
			: "not run";
		trail.push(`tick ${String(tick)}: ${did} (cursor ${(await cursors.read(leg)) ?? "none"})`);
		if (ran && outcome.incomplete !== true) return { ticks: tick + 1, trail: trail.join("\n") };
	}
	return { ticks: null, trail: trail.join("\n") };
}

describe("order-sku-index over orders sharing one createdAt (#651)", () => {
	/** The instant every order of the burst shares. */
	const BURST_AT = new Date(NOW.getTime() - 10 * MINUTE_MS);
	/** Five times what one Free tick heals (six). */
	const BURST = 30;
	/** Measured: 8 ticks from a fresh cursor (the first two re-read the burst's head
	 *  while the overlap and the 1 ms step still move the cursor, before it steps
	 *  inside the instant) and 5 from the stalled one. Before #651: never — six
	 *  healed, then the same six re-read forever. */
	const FINISH_WITHIN = 10;

	/** An order at `createdAt` whose derived sku pointer was lost; its pointer id. */
	async function unindexedOrder(tag: string, createdAt: Date): Promise<string> {
		const placed = await placeOrder(storage, tag, new Date(NOW.getTime() + DAY_MS), createdAt);
		const pointerId = orderSkuIndexId(placed.sku.toLowerCase(), placed.id);
		await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(pointerId);
		return pointerId;
	}

	async function burst(): Promise<string[]> {
		const ids: string[] = [];
		for (let i = 0; i < BURST; i++) {
			ids.push(await unindexedOrder(`burst-${String(i).padStart(2, "0")}`, BURST_AT));
		}
		return ids;
	}

	async function missing(pointerIds: readonly string[]): Promise<string[]> {
		const pointers = collectionOf(storage, ORDER_SKU_INDEX_COLLECTION);
		const found = await Promise.all(pointerIds.map((id) => pointers.get(id)));
		return pointerIds.filter((_, i) => found[i] === null);
	}

	test("a burst larger than one Free tick heals every pointer and the leg finishes", async () => {
		const pointerIds = await burst();
		const { ticks, trail } = await ticksToFinish("order-sku-index", memoryCursors(), FINISH_WITHIN);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(await missing(pointerIds)).toEqual([]);
	}, 120_000);

	test("a plain-timestamp cursor an older release stored at the stalled instant is still honoured", async () => {
		const pointerIds = await burst();
		// Behind the stored cursor (and inside the lookback): a cursor read as the bound
		// it is leaves this one alone; a cursor misread as garbage would restart at the
		// 48-hour floor and heal it.
		const behind = await unindexedOrder("behind", new Date(BURST_AT.getTime() - HOUR_MS));
		const cursors = memoryCursors();
		// What the old `nextCursorAfterWalk` parked on: 1 ms before the burst, re-reading
		// it from its first row every tick.
		await cursors.write("order-sku-index", new Date(BURST_AT.getTime() - 1).toISOString());
		const { ticks, trail } = await ticksToFinish("order-sku-index", cursors, FINISH_WITHIN);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(await missing(pointerIds)).toEqual([]);
		expect(await missing([behind])).toEqual([behind]);
	}, 120_000);
});

describe("coupon-orphans over redemptions sharing one createdAt (#651)", () => {
	/** Redemptions held by live (paid) orders: judged and kept, so they stay in the
	 *  leg's `holdsUse` query — the rows a cursor has to get past. Six times what one
	 *  Free tick judges (two). */
	const LIVE = 12;
	/** Measured: 9 ticks (two re-reading the run's head, as above, then two claims a
	 *  tick). Before #651: never — the same two judged forever, the orphan unfreed. */
	const FINISH_WITHIN = 12;

	test("an orphan among more same-instant claims than one Free tick judges is freed, and the leg finishes", async () => {
		const at = new Date(NOW.getTime() - 2 * HOUR_MS);
		const coupons = new EmdashCouponStore({
			storage,
			idGen: uuidIdGen,
			clock: adapters(storage, at).clock,
		});
		await coupons.create({
			id: "coupon-burst",
			code: "BURST10",
			type: "percentage",
			amountCents: null,
			rateBps: 1000,
			capCents: null,
			currency: currency("USD"),
			minSubtotalCents: cents(0),
			startsAt: new Date(NOW.getTime() - DAY_MS).toISOString(),
			expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
			maxUses: LIVE + 1,
			maxUsesPerCustomer: null,
		});
		for (let i = 0; i < LIVE; i++) {
			const placed = await placeOrder(
				storage,
				`live-${String(i)}`,
				new Date(at.getTime() + HOUR_MS),
				at,
				{
					appliedCouponCode: "BURST10",
				},
			);
			await adapters(storage, at).orderStore.markPaid(toOrderId(placed.id));
			const claimed = await coupons.redeem({
				couponId: "coupon-burst",
				orderId: toOrderId(placed.id),
				idempotencyKey: idempotencyKey(`create-live-${String(i)}`),
				createdAt: at.toISOString(),
			});
			expect(claimed.ok).toBe(true);
		}
		// At the same instant, a claim whose order never became durable — keyed after
		// every live one (`coupon-burst:create-never-…` > `…:create-live-…`), so it is
		// reached only by a walk that gets past all of them.
		const orphan = await coupons.redeem({
			couponId: "coupon-burst",
			orderId: toOrderId("order-never-persisted"),
			idempotencyKey: idempotencyKey("create-never-persisted"),
			createdAt: at.toISOString(),
		});
		expect(orphan.ok).toBe(true);
		expect((await coupons.findById("coupon-burst"))?.usesCount).toBe(LIVE + 1);

		// What those orders owe elsewhere (their stock commits, their confirmation
		// emails) is drained first on the Paid preset with this leg not due, so what
		// follows is the leg alone.
		const cursors = memoryCursors();
		for (let i = 0; i < 3; i++) {
			await cursors.write(
				"state",
				JSON.stringify({
					lastRun: Object.fromEntries(SCANS.map((scan) => [scan, NOW.toISOString()])),
				}),
			);
			await runCommerceSweeps(
				sweepContext(storage, undefined, { [BACKGROUND_WORK_KEY]: 600 }),
				SWEEP_TASK_NAME,
				{ cursors, emailSender: recordingSender([]), now: NOW },
			);
		}
		const { ticks, trail } = await ticksToFinish("coupon-orphans", cursors, FINISH_WITHIN);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect((await coupons.findById("coupon-burst"))?.usesCount).toBe(LIVE);
	}, 120_000);
});
