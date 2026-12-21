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
	COUPON_REDEMPTIONS_COLLECTION,
	EmdashCouponStore,
	ORDER_SKU_INDEX_COLLECTION,
	ORDERS_COLLECTION,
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
import { MAINTENANCE_LEG_INTERVAL_MS } from "../src/cron/sweeps.js";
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

/** Two of the scans' fifteen-minute cadences, and a tick: how long the tests keep
 *  ticking after the leg first finishes, to see it run again (#787 review). */
const SETTLE_TICKS = 2 * (MAINTENANCE_LEG_INTERVAL_MS / MINUTE_MS) + 1;

/**
 * Tick minute by minute on Free until a tick RUNS `leg` to completion, then on for
 * `SETTLE_TICKS` more: how many ticks the first completion took (`null` if it never
 * came inside `within`), every LATER run of the leg that came back incomplete (a
 * cursor that rewinds behind work it already finished re-walks it every cadence),
 * and a line a tick of what the leg did and where its cursor stood. `onTick` sees
 * the stored cursor after every tick.
 */
async function ticksToFinish(
	leg: SweepLeg,
	cursors: SweepCursorStore,
	within: number,
	onTick?: (cursor: string | null, tick: number) => Promise<void>,
): Promise<{ ticks: number | null; relapses: number[]; trail: string }> {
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
	const relapses: number[] = [];
	let ticks: number | null = null;
	for (let tick = 0; ticks === null ? tick < within : tick < ticks + SETTLE_TICKS; tick++) {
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
		const cursor = await cursors.read(leg);
		trail.push(`tick ${String(tick)}: ${did} (cursor ${cursor ?? "none"})`);
		await onTick?.(cursor, tick);
		if (!ran) continue;
		if (ticks === null && outcome.incomplete !== true) ticks = tick + 1;
		else if (ticks !== null && outcome.incomplete === true) relapses.push(tick);
	}
	return { ticks, relapses, trail: trail.join("\n") };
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
		const { ticks, relapses, trail } = await ticksToFinish(
			"order-sku-index",
			memoryCursors(),
			FINISH_WITHIN,
		);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(relapses, `ran incomplete again after finishing\n${trail}`).toEqual([]);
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
		const { ticks, relapses, trail } = await ticksToFinish(
			"order-sku-index",
			cursors,
			FINISH_WITHIN,
		);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(relapses, `ran incomplete again after finishing\n${trail}`).toEqual([]);
		expect(await missing(pointerIds)).toEqual([]);
		expect(await missing([behind])).toEqual([behind]);
	}, 120_000);

	test("a cursor inside an instant still reads, to a release before #651, as a bound just before it (#787 review)", async () => {
		await burst();
		// Tick until the leg has parked its cursor INSIDE the burst's instant.
		let inside: string | null = null;
		await ticksToFinish("order-sku-index", memoryCursors(), FINISH_WITHIN, async (cursor) => {
			// Not a plain timestamp: a place inside an instant.
			if (inside === null && cursor !== null && Number.isNaN(Date.parse(cursor))) inside = cursor;
		});
		expect(inside, "the leg never stood inside the instant").not.toBeNull();
		const stored = inside!;
		// What a release before #651 does with it, line for line: `saved > floor` keeps
		// it, and the window is `createdAt > saved` — compared as the string it is. That
		// must read the whole instant again (as that release did on its own 1 ms step),
		// not nothing, which would leave the leg idle and the cursor never rewritten.
		const floor = new Date(NOW.getTime() - 48 * HOUR_MS).toISOString();
		expect(stored > floor).toBe(true);
		const window = await collectionOf<{ createdAt: string }>(storage, ORDERS_COLLECTION).query({
			where: { createdAt: { gt: stored } },
			orderBy: { createdAt: "asc" },
			limit: 100,
		});
		expect(
			window.items.filter((item) => item.data.createdAt === BURST_AT.toISOString()),
		).toHaveLength(BURST);
	}, 120_000);

	test("a cursor past what one tick can read inside the instant is reported, never a silent finish (#787 review)", async () => {
		await burst();
		const cursors = memoryCursors();
		// Inside the instant past order 20: with pages of two, at most three of them, a
		// tick reads only rows the cursor already passed.
		await cursors.write(
			"order-sku-index",
			`${new Date(BURST_AT.getTime() - 1).toISOString()}#order-burst-20`,
		);
		const summary = await runCommerceSweeps(
			sweepContext(storage, undefined, { [BACKGROUND_WORK_KEY]: 600 }),
			SWEEP_TASK_NAME,
			{ cursors, emailSender: recordingSender([]), now: NOW, pageSize: 2, maxPages: 3 },
		);
		const leg = summary.legs.find((entry) => entry.leg === "order-sku-index");
		expect(leg?.ok, leg?.error).toBe(true);
		expect(leg?.incomplete).toBe(true);
	}, 120_000);
});

/** The order a stored in-instant cursor names, read the way #787 reads it. */
function namedOrder(cursor: string | null): { at: string; id: string } | null {
	const hash = cursor?.indexOf("#") ?? -1;
	if (cursor === null || hash < 0) return null;
	return {
		at: new Date(Date.parse(cursor.slice(0, hash)) + 1).toISOString(),
		id: cursor.slice(hash + 1),
	};
}

describe("order-sku-index over an instant far larger than one Free tick reads (#790)", () => {
	const BURST_AT = new Date(NOW.getTime() - 10 * MINUTE_MS);
	/** Well past the ~600 rows at which re-reading the instant up to the cursor (a
	 *  page read per 100 rows already passed) left a Free tick no calls to heal with. */
	const LARGE = 800;
	/** Measured: 261 ticks — about three rows a tick, the same deep in the instant as
	 *  at its start (the leg shares Free with `hold-intents`, working through the same
	 *  orders). Before #790: never — none healed from a fresh cursor (the read took the
	 *  leg's calls), and from inside the instant about one a tick at 500 rows, none
	 *  past 600. */
	const LARGE_WITHIN = 320;

	async function unindexedOrder(tag: string, createdAt: Date): Promise<string> {
		const placed = await placeOrder(storage, tag, new Date(NOW.getTime() + DAY_MS), createdAt);
		const pointerId = orderSkuIndexId(placed.sku.toLowerCase(), placed.id);
		await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(pointerId);
		return pointerId;
	}

	async function burst(size: number): Promise<string[]> {
		const ids: string[] = [];
		for (let i = 0; i < size; i++) {
			ids.push(await unindexedOrder(`big-${String(i).padStart(3, "0")}`, BURST_AT));
		}
		return ids;
	}

	async function missing(pointerIds: readonly string[]): Promise<string[]> {
		const pointers = collectionOf(storage, ORDER_SKU_INDEX_COLLECTION);
		const found = await Promise.all(pointerIds.map((id) => pointers.get(id)));
		return pointerIds.filter((_, i) => found[i] === null);
	}

	test("a one-millisecond run well past 600 rows finishes in a bounded number of Free ticks", async () => {
		const pointerIds = await burst(LARGE);
		// An order placed after the run: indexed once the walk is through it.
		const later = await unindexedOrder("big-later", new Date(BURST_AT.getTime() + MINUTE_MS));
		const orders = collectionOf<{ createdAt: string }>(storage, ORDERS_COLLECTION);
		const unreadable: string[] = [];
		const { ticks, relapses, trail } = await ticksToFinish(
			"order-sku-index",
			memoryCursors(),
			LARGE_WITHIN,
			async (cursor) => {
				// Every stored value stays one a #787 release reads as a safe bound: a plain
				// timestamp, or `<at − 1 ms>#<id>` naming an order at that instant.
				const named = namedOrder(cursor);
				if (cursor === null || (named === null && !Number.isNaN(Date.parse(cursor)))) return;
				const doc = named === null ? null : await orders.get(named.id);
				if (doc?.createdAt !== named?.at) unreadable.push(cursor);
			},
		);
		expect(
			ticks,
			`not finished inside ${String(LARGE_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(relapses, `ran incomplete again after finishing\n${trail}`).toEqual([]);
		expect(unreadable).toEqual([]);
		expect(await missing(pointerIds)).toEqual([]);
		expect(await missing([later])).toEqual([]);
	}, 600_000);

	test("the cursor's own order removed deep inside a large instant does not stall the leg", async () => {
		const pointerIds = await burst(LARGE);
		const orders = collectionOf(storage, ORDERS_COLLECTION);
		let removed: string | null = null;
		let last: string | null = null;
		let still = 0;
		let longestStill = 0;
		const { ticks, trail } = await ticksToFinish(
			"order-sku-index",
			memoryCursors(),
			LARGE_WITHIN,
			async (cursor) => {
				// Until the walk is through the instant (its cursor then rests on the last row).
				if (removed !== null && namedOrder(cursor)?.id !== `order-big-${String(LARGE - 1)}`) {
					still = cursor === last ? still + 1 : 0;
					longestStill = Math.max(longestStill, still);
				}
				last = cursor;
				const named = namedOrder(cursor);
				// Once the cursor stands 300 rows into the instant — further from its end
				// than one Free tick reads — another writer takes its order away.
				if (removed !== null || named === null || named.id < "order-big-300") return;
				removed = named.id;
				await orders.delete(named.id);
			},
		);
		expect(removed, "the cursor never got 300 rows into the instant").not.toBeNull();
		expect(
			ticks,
			`not finished inside ${String(LARGE_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		// A tick the leg is not run, or one more spent finding the row gone — never a
		// wait for a tick that can read to the instant's end.
		expect(longestStill, trail).toBeLessThanOrEqual(2);
		const removedPointer = pointerIds.find((id) => id.endsWith(removed!.slice("order-".length)));
		expect(await missing(pointerIds.filter((id) => id !== removedPointer))).toEqual([]);
	}, 600_000);

	test("a page cursor stored for another place is never used (a release in between moved the cursor)", async () => {
		const pointerIds = await burst(300);
		const cursors = memoryCursors();
		// Walk until the cursor stands well inside the instant, and keep what it stored.
		const stored = new Map<string, string>();
		await ticksToFinish("order-sku-index", cursors, LARGE_WITHIN, async (cursor) => {
			const named = namedOrder(cursor);
			if (named !== null && named.id >= "order-big-250" && !stored.has("ahead")) {
				stored.set("ahead", cursor!);
				stored.set("page", (await cursors.read("order-sku-index:page")) ?? "");
			}
		});
		expect(stored.get("page"), "no page cursor was stored").not.toBe("");
		// Holes behind that place again, then the cursor put back before them — as a
		// release that reads only the plain cursor might leave it — with the page cursor
		// still naming the place ahead. Read from there, the holes would be stepped over.
		const holes = pointerIds.slice(20, 90);
		for (const id of holes) await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(id);
		await cursors.write(
			"order-sku-index",
			`${new Date(BURST_AT.getTime() - 1).toISOString()}#order-big-010`,
		);
		await cursors.write("order-sku-index:page", stored.get("page")!);
		const { ticks, trail } = await ticksToFinish("order-sku-index", cursors, LARGE_WITHIN);
		expect(ticks, `not finished\n${trail}`).not.toBeNull();
		expect(await missing(holes)).toEqual([]);
	}, 600_000);
});

describe("coupon-orphans over redemptions sharing one createdAt (#651)", () => {
	/** The instant every claim shares: old enough to judge. */
	const AT = new Date(NOW.getTime() - 2 * HOUR_MS);
	/** Redemptions held by live (paid) orders: judged and kept, so they stay in the
	 *  leg's `holdsUse` query — the rows a cursor has to get past. Six times what one
	 *  Free tick judges (two). */
	const LIVE = 12;
	/** Measured: 9 ticks (two re-reading the run's head, as above, then two claims a
	 *  tick). Before #651: never — the same two judged forever, the orphan unfreed. */
	const FINISH_WITHIN = 12;

	function couponStore(): EmdashCouponStore {
		return new EmdashCouponStore({ storage, idGen: uuidIdGen, clock: adapters(storage, AT).clock });
	}

	/**
	 * `keys` claims of one coupon at `AT`, in that order of key (so of document id,
	 * `coupon-burst:<key>`): a key in `orphans` names an order that never became
	 * durable, every other key a paid order that applied the coupon. Then what those
	 * orders owe elsewhere (stock commits, confirmation emails) is drained on the Paid
	 * preset with this leg not due, so what follows is the leg alone.
	 */
	async function seedClaims(
		keys: readonly string[],
		orphans: ReadonlySet<string>,
	): Promise<SweepCursorStore> {
		const coupons = couponStore();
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
			maxUses: keys.length,
			maxUsesPerCustomer: null,
		});
		for (const key of keys) {
			let orderId = `order-never-${key}`;
			if (!orphans.has(key)) {
				const placed = await placeOrder(storage, key, new Date(AT.getTime() + HOUR_MS), AT, {
					appliedCouponCode: "BURST10",
				});
				await adapters(storage, AT).orderStore.markPaid(toOrderId(placed.id));
				orderId = placed.id;
			}
			const claimed = await coupons.redeem({
				couponId: "coupon-burst",
				orderId: toOrderId(orderId),
				idempotencyKey: idempotencyKey(key),
				createdAt: AT.toISOString(),
			});
			expect(claimed.ok).toBe(true);
		}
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
		return cursors;
	}

	const usesCount = async (): Promise<number | undefined> =>
		(await couponStore().findById("coupon-burst"))?.usesCount;

	test("an orphan among more same-instant claims than one Free tick judges is freed, and the leg finishes", async () => {
		// The orphan is keyed after every live claim (`create-never…` > `create-live-…`),
		// so it is reached only by a walk that gets past all of them.
		const live = Array.from({ length: LIVE }, (_, i) => `create-live-${String(i)}`);
		const cursors = await seedClaims([...live, "create-never"], new Set(["create-never"]));
		expect(await usesCount()).toBe(LIVE + 1);
		const { ticks, relapses, trail } = await ticksToFinish(
			"coupon-orphans",
			cursors,
			FINISH_WITHIN,
		);
		expect(
			ticks,
			`not finished inside ${String(FINISH_WITHIN)} Free ticks\n${trail}`,
		).not.toBeNull();
		expect(relapses, `ran incomplete again after finishing\n${trail}`).toEqual([]);
		expect(await usesCount()).toBe(LIVE);
	}, 120_000);

	test("the cursor inside an instant always names a claim the query still returns (#787 review)", async () => {
		// Live and orphaned claims alternate, so a tick's walk often ENDS on an orphan it
		// just released — a row the next query no longer returns. A cursor parked on it
		// could only be found again by comparing ids, which a database collation may
		// order differently from JavaScript.
		const keys = Array.from({ length: 2 * LIVE }, (_, i) => `k-${String(i).padStart(2, "0")}`);
		const orphans = new Set(keys.filter((_, i) => i % 2 === 1));
		const cursors = await seedClaims(keys, orphans);
		const parked: string[] = [];
		const { ticks, trail } = await ticksToFinish(
			"coupon-orphans",
			cursors,
			2 * FINISH_WITHIN,
			async (cursor) => {
				const hash = cursor?.indexOf("#") ?? -1;
				if (cursor === null || hash < 0) return;
				const doc = await collectionOf<{ holdsUse: string }>(
					storage,
					COUPON_REDEMPTIONS_COLLECTION,
				).get(cursor.slice(hash + 1));
				if (doc?.holdsUse !== "yes") parked.push(cursor);
			},
		);
		expect(ticks, `not finished\n${trail}`).not.toBeNull();
		expect(parked, trail).toEqual([]);
		expect(await usesCount()).toBe(LIVE);
	}, 120_000);

	test("a cursor whose claim was released by someone else since is still worked past (#787 review)", async () => {
		const keys = Array.from({ length: LIVE }, (_, i) => `k-${String(i).padStart(2, "0")}`);
		const cursors = await seedClaims([...keys, "z-orphan"], new Set(["z-orphan"]));
		// The cursor stands inside the instant at k-05; then k-05's use is given back
		// elsewhere, so the query no longer returns the row it names.
		await cursors.write(
			"coupon-orphans",
			`${new Date(AT.getTime() - 1).toISOString()}#coupon-burst:k-05`,
		);
		const claim = await collectionOf<{ redemptionId: string }>(
			storage,
			COUPON_REDEMPTIONS_COLLECTION,
		).get("coupon-burst:k-05");
		if (claim === null) throw new Error("no claim k-05");
		await couponStore().release(claim.redemptionId);
		const { ticks, relapses, trail } = await ticksToFinish(
			"coupon-orphans",
			cursors,
			FINISH_WITHIN,
		);
		expect(ticks, `not finished\n${trail}`).not.toBeNull();
		expect(relapses, trail).toEqual([]);
		// k-05 given back, and the orphan after it freed: LIVE - 1 uses left.
		expect(await usesCount()).toBe(LIVE - 1);
	}, 120_000);
});
