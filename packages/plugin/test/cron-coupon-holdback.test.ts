/**
 * `coupon-orphans` hold-back under a budget-cut walk and in-hold claimed keys (#644).
 *
 * Previously, skipping a redemption whose pending order was still inside its hold
 * rewound the leg's cursor to `heldBack - 1 ms`. When a low query ceiling also cut the
 * walk short (`incomplete: true`), the leg was not stamped, so it ran every tick and
 * re-judged the same live rows behind the held-back one until the checkout hold lapsed,
 * starving later legs (`reporting-heal`, `product-orphans`). A non-durable claimed key
 * (`state: "claimed"`, still inside its hold) returned `"stop"`, blocking everything
 * behind it until the claim's hold lapsed.
 *
 * WHAT THIS PINS, over real documents and the real tick:
 *  - under a low query ceiling (Workers Free) where `incomplete` is true while a pending
 *    order is still inside its hold, the stored cursor NEVER passes `heldBack - 1 ms`,
 *    yet the walk advances from its saved forward position, drains live rows and frees
 *    orphans behind it before the hold lapses, and stops running every tick once caught up;
 *  - once the held-back order resolves (expired OR paid), the stored cursor jumps
 *    straight to the forward position without re-judging the already-walked live rows;
 *  - a non-durable claimed key still inside its hold does not stop the walk: it is set
 *    aside until `holdExpiresAt` without re-peeking on intermediate ticks, orphans behind
 *    it are freed immediately, and once its hold lapses (or it completes into a durable
 *    order) it is settled and the cursor jumps forward;
 *  - persisted state stays on the existing `couponsSetAside` shape (upgrade/rollback
 *    compatible), and losing it still frees every held-back redemption from the stored
 *    cursor;
 *  - hitting `COUPON_SET_ASIDE_MAX` stops safely without emitting a false stuck-order
 *    anomaly.
 *
 * On SQLite always, and on Postgres when `process.env.PG_CONNECTION_STRING` is set.
 */
import {
	cents,
	currency,
	idempotencyKey,
	orderId as toOrderId,
	UnitBackoff,
	type OrderState,
} from "@urumi.ai/otta-domain";
import {
	collectionOf,
	COUPON_REDEMPTIONS_COLLECTION,
	EmdashCouponStore,
	ORDER_KEYS_COLLECTION,
	ORDERS_COLLECTION,
	uuidIdGen,
	type CouponRedemptionDoc,
	type OrderKeyDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makePgStorage, makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	runCommerceSweeps,
	SWEEP_TASK_NAME,
	type CommerceSweepSummary,
	type SweepCursorStore,
	type SweepLeg,
} from "../src/cron/index.js";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import {
	COUPON_SET_ASIDE_MAX,
	MAINTENANCE_LEG_INTERVAL_MS,
	SWEEP_LEGS,
} from "../src/cron/sweeps.js";
import {
	adapters,
	DAY_MS,
	HOUR_MS,
	memoryKv,
	MINUTE_MS,
	placeOrder,
	recordingSender,
	sweepContext,
	type CallCounter,
} from "./cron-sweep-fixtures.js";
import type { KvAccess } from "../src/types.js";
import { CURSOR_KEY_PREFIX } from "../src/cron/sweep-cursor-store.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const NOW = new Date("2026-09-20T12:00:00.000Z");
const FREE = 30;
const PAID = 600;
const COUPON = "coupon-holdback";
const COUPON_CODE = "HOLD10";
const CADENCE = MAINTENANCE_LEG_INTERVAL_MS / MINUTE_MS;

const DIALECTS = [
	{ dialect: "sqlite", open: makeSqliteStorage, enabled: true },
	{
		dialect: "postgres",
		open: makePgStorage,
		enabled: process.env.PG_CONNECTION_STRING !== undefined,
	},
] as const;

const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const ahead = (ms: number): Date => new Date(NOW.getTime() + ms);

let storage: StorageAccess;
let errors: string[];

function coupons(): EmdashCouponStore {
	return new EmdashCouponStore({ storage, idGen: uuidIdGen, clock: adapters(storage, NOW).clock });
}

async function createCoupon(): Promise<void> {
	await coupons().create({
		id: COUPON,
		code: COUPON_CODE,
		type: "percentage",
		amountCents: null,
		rateBps: 1000,
		capCents: null,
		currency: currency("USD"),
		minSubtotalCents: cents(0),
		startsAt: ago(30 * DAY_MS).toISOString(),
		expiresAt: ahead(30 * DAY_MS).toISOString(),
		maxUses: 500,
		maxUsesPerCustomer: null,
	});
}

const usesCount = async (): Promise<number | undefined> =>
	(await coupons().findById(COUPON))?.usesCount;

async function held(): Promise<string[]> {
	const page = await collectionOf<CouponRedemptionDoc>(
		storage,
		COUPON_REDEMPTIONS_COLLECTION,
	).query({ where: { holdsUse: "yes" }, limit: 100 });
	return page.items.map((item) => item.data.idempotencyKey).toSorted();
}

async function redeem(key: string, orderId: string, createdAt: Date): Promise<void> {
	const claimed = await coupons().redeem({
		couponId: COUPON,
		orderId: toOrderId(orderId),
		idempotencyKey: idempotencyKey(key),
		createdAt: createdAt.toISOString(),
	});
	expect(claimed.ok).toBe(true);
}

const orphan = async (key: string, createdAt: Date): Promise<void> =>
	await redeem(key, `order-never-${key}`, createdAt);

/** A pending order still INSIDE its checkout hold, with a redemption older than the
 *  grace window (the same-key replay shape from #621). `appliedCouponCode` is omitted
 *  so `expire-orders` does not release it itself: `coupon-orphans` must heal it. */
async function inHoldOrder(
	tag: string,
	redemptionCreatedAt: Date,
	holdExpiresAt: Date,
): Promise<string> {
	const placed = await placeOrder(storage, tag, holdExpiresAt, ago(5 * MINUTE_MS));
	await redeem(`create-${tag}`, placed.id, redemptionCreatedAt);
	return placed.id;
}

/** A real `state: "claimed"` key in `order_keys` with NO durable document in `orders`,
 *  produced by interrupting `createFromCart` right before the order document write
 *  (the real claim-then-create crash window), plus its redemption older than the grace. */
async function claimedKeyInHold(
	tag: string,
	redemptionCreatedAt: Date,
	holdExpiresAt: Date,
): Promise<{ orderId: string; key: string }> {
	const orders = storage[ORDERS_COLLECTION];
	if (orders === undefined) throw new Error("no orders collection");
	const crashOnOrderWrite: StorageAccess = {
		...storage,
		[ORDERS_COLLECTION]: new Proxy(orders, {
			get(target, prop) {
				const value: unknown = Reflect.get(target, prop, target);
				if (typeof value !== "function") return value;
				if (prop === "compareAndSet") {
					return async () => {
						throw new Error("simulated crash before order document write");
					};
				}
				return (value as () => unknown).bind(target);
			},
		}),
	};
	await expect(
		placeOrder(crashOnOrderWrite, tag, holdExpiresAt, ago(5 * MINUTE_MS), {
			appliedCouponCode: COUPON_CODE,
		}),
	).rejects.toThrow("simulated crash before order document write");

	const key = `create-${tag}`;
	const orderId = `order-${tag}`;
	const keyDoc = await collectionOf<OrderKeyDoc>(storage, ORDER_KEYS_COLLECTION).get(key);
	expect(keyDoc?.state).toBe("claimed");
	expect(await adapters(storage, NOW).orderStore.getById(toOrderId(orderId))).toBeNull();
	// Redemption names an earlier attempt's order id, sharing the same idempotency key
	// (so `orderHoldingRedemption` misses by id and peeks the claimed key).
	await redeem(key, `${orderId}-attempt-1`, redemptionCreatedAt);
	return { orderId, key };
}

/** Seed `count` live (paid) orders and their redemptions starting at `firstAt`. */
async function seedPaidOrders(count: number, firstAt: Date, spacingMs: number): Promise<string[]> {
	const ids: string[] = [];
	for (let i = 0; i < count; i++) {
		const tag = `live-${String(i).padStart(2, "0")}`;
		const createdAt = new Date(firstAt.getTime() + i * spacingMs);
		const placed = await placeOrder(storage, tag, ago(3 * HOUR_MS), createdAt);
		await adapters(storage, createdAt).orderStore.markPaid(toOrderId(placed.id));
		await redeem(`create-${tag}`, placed.id, createdAt);
		ids.push(placed.id);
	}
	return ids;
}

function leg(summary: CommerceSweepSummary, name: SweepLeg = "coupon-orphans") {
	const found = summary.legs.find((entry) => entry.leg === name);
	if (found === undefined) throw new Error(`no ${name} leg`);
	return found;
}

const orderState = async (id: string): Promise<OrderState | undefined> =>
	(await adapters(storage, NOW).orderStore.getById(toOrderId(id)))?.state;

interface Bookmarks extends SweepCursorStore {
	readonly kv: KvAccess;
	readonly counter: CallCounter;
}

function bookmarks(): Bookmarks {
	const counter: CallCounter = { calls: 0 };
	const kv = memoryKv({}, () => {
		counter.calls++;
	});
	return {
		kv,
		counter,
		read: async (name) => await kv.get<string>(`${CURSOR_KEY_PREFIX}${name}`),
		write: async (name, value) => await kv.set(`${CURSOR_KEY_PREFIX}${name}`, value),
	};
}

/** Wrap `storage` to count `orders.get` and `order_keys.get` reads by document id. */
function observingStorage(
	base: StorageAccess,
	orderGets: Map<string, number>,
	keyGets: Map<string, number>,
): StorageAccess {
	const wrapGet = (collectionName: string, counts: Map<string, number>) => {
		const col = base[collectionName];
		if (col === undefined) throw new Error(`no ${collectionName} collection`);
		return new Proxy(col, {
			get(target, prop) {
				const value: unknown = Reflect.get(target, prop, target);
				if (typeof value !== "function") return value;
				if (prop !== "get") return (value as () => unknown).bind(target);
				return async (...args: unknown[]) => {
					const id = String(args[0]);
					counts.set(id, (counts.get(id) ?? 0) + 1);
					return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
				};
			},
		});
	};
	return {
		...base,
		[ORDERS_COLLECTION]: wrapGet(ORDERS_COLLECTION, orderGets),
		[ORDER_KEYS_COLLECTION]: wrapGet(ORDER_KEYS_COLLECTION, keyGets),
	};
}

function sweeper(source: StorageAccess, { kv, counter }: Bookmarks, budget: number) {
	const ctx = Object.assign(sweepContext(source, counter), { kv });
	const expiryBackoff = new UnitBackoff();
	return async (minutes: number): Promise<CommerceSweepSummary> => {
		await kv.set(BACKGROUND_WORK_KEY, budget);
		counter.calls = 0;
		const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
			emailSender: recordingSender([]),
			now: new Date(NOW.getTime() + minutes * MINUTE_MS),
			expiryBackoff,
		});
		expect(counter.calls, "calls inside the budget").toBeLessThanOrEqual(budget);
		return summary;
	};
}

/** Drain non-`coupon-orphans` side-effects from seeded orders (emails, hold intents, etc.)
 *  on Paid with `coupon-orphans` not due, then make `coupon-orphans` due alone. */
async function drainOtherLegs(cursors: Bookmarks): Promise<void> {
	const lastRun = Object.fromEntries(SWEEP_LEGS.map((name) => [name, NOW.toISOString()]));
	for (let i = 0; i < 3; i++) {
		await cursors.write("state", JSON.stringify({ lastRun }));
		await sweeper(storage, cursors, PAID)(0);
	}
	expect(await cursors.read("coupon-orphans")).toBeNull();
	delete lastRun["coupon-orphans"];
	await cursors.write("state", JSON.stringify({ lastRun }));
}

const storedCursor = async (cursors: SweepCursorStore): Promise<string | null> =>
	await cursors.read("coupon-orphans");

describe.each(DIALECTS.filter((entry) => entry.enabled))("on $dialect", ({ open }) => {
	let close: () => Promise<void>;

	beforeEach(async () => {
		const db = await open(commerceStorageLayout());
		storage = db.storage;
		close = async () => {
			await (db as { close?: () => Promise<void> }).close?.();
		};
		errors = [];
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		});
		await createCoupon();
	}, 120_000);

	afterEach(async () => {
		vi.restoreAllMocks();
		await close();
	});

	describe("pending order inside its hold under a low query ceiling (#644)", () => {
		test.each([{ resolution: "expires" as const }, { resolution: "paid" as const }])(
			"incomplete walk never passes heldBack - 1 ms, finishes behind it before the hold lapses, and jumps forward once the order $resolution",
			async ({ resolution }) => {
				const heldAt = ago(4 * HOUR_MS);
				const heldLimit = new Date(heldAt.getTime() - 1).toISOString();
				const holdOrder = await inHoldOrder("a-in-hold", heldAt, ahead(15 * MINUTE_MS));
				const liveIds = await seedPaidOrders(8, ago(4 * HOUR_MS - MINUTE_MS), MINUTE_MS);
				await orphan("z-lost", ago(4 * HOUR_MS - 9 * MINUTE_MS));
				expect(await usesCount()).toBe(10);

				const cursors = bookmarks();
				await drainOtherLegs(cursors);

				const orderGets = new Map<string, number>();
				const keyGets = new Map<string, number>();
				const sweep = sweeper(observingStorage(storage, orderGets, keyGets), cursors, FREE);

				let sawIncomplete = false;
				let finishedTick: number | null = null;
				const trail: string[] = [];
				// Must finish well before the 15-minute checkout hold lapses.
				for (let tick = 1; tick <= 12; tick++) {
					const outcome = leg(await sweep(tick));
					const cur = await storedCursor(cursors);
					trail.push(`tick ${String(tick)}: ${JSON.stringify(outcome)} cursor=${String(cur)}`);
					expect(outcome.ok, outcome.error).toBe(true);
					expect(outcome.anomalies, "in-hold order is not a stuck anomaly").toBeUndefined();
					if (cur !== null) {
						expect(
							cur <= heldLimit,
							`cursor ${cur} passed heldBack - 1 ms (${heldLimit})\n${trail.join("\n")}`,
						).toBe(true);
					}
					if (outcome.incomplete === true) sawIncomplete = true;
					if (outcome.incomplete !== true && outcome.notDue !== true) {
						finishedTick = tick;
						break;
					}
				}

				expect(
					sawIncomplete,
					`low ceiling should cut the walk at least once\n${trail.join("\n")}`,
				).toBe(true);
				expect(
					finishedTick,
					`leg kept re-judging instead of finishing before the hold lapsed\n${trail.join("\n")}`,
				).not.toBeNull();
				// Orphan behind the in-hold order is freed while the hold is still running.
				expect(await held()).not.toContain("z-lost");
				expect(await held()).toContain("create-a-in-hold");
				expect(await usesCount()).toBe(9);

				// On the very next tick (still inside the hold), the leg is stamped and idle
				// — not spending its share ahead of reporting-heal and product-orphans.
				const idle = leg(await sweep(finishedTick! + 1));
				expect(idle).toMatchObject({ ok: true, count: 0, notDue: true });
				expect(idle.queries).toBe(0);

				// Now resolve the held-back order and confirm the cursor jumps straight to
				// the forward position without re-judging the 8 live orders.
				orderGets.clear();
				let released = 0;
				let minute: number;
				if (resolution === "paid") {
					await adapters(storage, NOW).orderStore.markPaid(toOrderId(holdOrder));
					// Run Free ticks starting when coupon-orphans is due again (paying also
					// queues hold-intents & order-emails, and other maintenance legs become due
					// on the same cadence, so give Free enough ticks to reach coupon-orphans).
					minute = finishedTick! + CADENCE;
					for (let step = 0; step < CADENCE; step++, minute++) {
						const outcome = leg(await sweep(minute));
						expect(outcome.ok, outcome.error).toBe(true);
						released += outcome.count;
						if (!(await cursors.read("state"))?.includes("couponsSetAside")) break;
					}
					expect(released).toBe(0);
					expect(await usesCount()).toBe(9);
				} else {
					// Hold lapses at +15m: expire-orders flips it to expired, and coupon-orphans
					// frees the use once due (on Free, releasing may finish in one tick and jump
					// the cursor on the next).
					minute = 16;
					for (let step = 0; step < CADENCE + 4; step++, minute++) {
						const outcome = leg(await sweep(minute));
						expect(outcome.ok, outcome.error).toBe(true);
						released += outcome.count;
						if (!(await cursors.read("state"))?.includes("couponsSetAside")) break;
					}
					expect(await orderState(holdOrder)).toBe("expired");
					expect(released).toBe(1);
					expect(await usesCount()).toBe(8);
					expect(await held()).not.toContain("create-a-in-hold");
				}

				const liveRejudged = liveIds.reduce((sum, id) => sum + (orderGets.get(id) ?? 0), 0);
				expect(liveRejudged, "live rows were re-judged instead of jumping forward").toBe(0);
				const finalCursor = await storedCursor(cursors);
				expect(finalCursor).not.toBeNull();
				expect(
					finalCursor! > heldAt.toISOString(),
					`cursor did not jump forward: ${String(finalCursor)}`,
				).toBe(true);
				expect(await cursors.read("state")).not.toContain("couponsSetAside");

				// A follow-up run does nothing.
				const after = leg(await sweep(minute + CADENCE));
				expect(after).toMatchObject({ ok: true, count: 0 });
			},
			300_000,
		);

		test("same-instant burst with an in-hold pending order finishes on Free before the hold lapses", async () => {
			const at = ago(4 * HOUR_MS);
			const heldLimit = new Date(at.getTime() - 1).toISOString();
			// Keyed `create-a…` so it sorts before `create-live-…` and `z-lost` at the same instant.
			const holdOrder = await inHoldOrder("a-in-hold", at, ahead(15 * MINUTE_MS));
			await seedPaidOrders(12, at, 0);
			await orphan("z-lost", at);

			const cursors = bookmarks();
			await drainOtherLegs(cursors);
			const sweep = sweeper(storage, cursors, FREE);

			let finished = false;
			for (let tick = 1; tick <= 12; tick++) {
				const outcome = leg(await sweep(tick));
				expect(outcome.ok, outcome.error).toBe(true);
				const cur = await storedCursor(cursors);
				if (cur !== null) expect(cur <= heldLimit, `cursor passed ${heldLimit}: ${cur}`).toBe(true);
				if (outcome.incomplete !== true && outcome.notDue !== true) {
					finished = true;
					break;
				}
			}
			expect(finished, "same-instant walk finished inside the hold").toBe(true);
			expect(await held()).not.toContain("z-lost");
			expect(await held()).toContain("create-a-in-hold");

			let released = 0;
			for (let minute = 16; minute <= 16 + CADENCE + 4; minute++) {
				const outcome = leg(await sweep(minute));
				expect(outcome.ok, outcome.error).toBe(true);
				released += outcome.count;
				if (!(await cursors.read("state"))?.includes("couponsSetAside")) break;
			}
			expect(await orderState(holdOrder)).toBe("expired");
			expect(released).toBe(1);
			expect(await held()).not.toContain("create-a-in-hold");
			expect(await usesCount()).toBe(12);
			expect(await cursors.read("state")).not.toContain("couponsSetAside");
		}, 300_000);
	});

	describe("claimed key still inside its hold (#644)", () => {
		test("does not stop the walk on Free, skips re-peeking while inside hold, frees when lapsed, and jumps cursor forward", async () => {
			const heldAt = ago(4 * HOUR_MS);
			const heldLimit = new Date(heldAt.getTime() - 1).toISOString();
			const { key: claimKey } = await claimedKeyInHold("a-claimed", heldAt, ahead(15 * MINUTE_MS));
			const liveIds = await seedPaidOrders(8, ago(4 * HOUR_MS - MINUTE_MS), MINUTE_MS);
			await orphan("z-lost", ago(4 * HOUR_MS - 9 * MINUTE_MS));
			expect(await usesCount()).toBe(10);

			const cursors = bookmarks();
			await drainOtherLegs(cursors);

			const orderGets = new Map<string, number>();
			const keyGets = new Map<string, number>();
			const sweep = sweeper(observingStorage(storage, orderGets, keyGets), cursors, FREE);

			let sawIncomplete = false;
			let finishedTick: number | null = null;
			const trail: string[] = [];
			for (let tick = 1; tick <= 12; tick++) {
				const outcome = leg(await sweep(tick));
				const cur = await storedCursor(cursors);
				trail.push(`tick ${String(tick)}: ${JSON.stringify(outcome)} cursor=${String(cur)}`);
				expect(outcome.ok, outcome.error).toBe(true);
				expect(outcome.anomalies).toBeUndefined();
				if (cur !== null) {
					expect(cur <= heldLimit, `cursor ${cur} passed ${heldLimit}\n${trail.join("\n")}`).toBe(
						true,
					);
				}
				if (outcome.incomplete === true) sawIncomplete = true;
				if (outcome.incomplete !== true && outcome.notDue !== true) {
					finishedTick = tick;
					break;
				}
			}

			expect(sawIncomplete, `should hit low-ceiling incomplete\n${trail.join("\n")}`).toBe(true);
			expect(
				finishedTick,
				`claimed key should not block the walk\n${trail.join("\n")}`,
			).not.toBeNull();
			// The claimed key was peeked only ONCE (when first encountered), not on every tick.
			expect(keyGets.get(claimKey)).toBe(1);
			// Orphan behind it freed; claimed key's own redemption still held inside its hold.
			expect(await held()).not.toContain("z-lost");
			expect(await held()).toContain(claimKey);
			expect(await usesCount()).toBe(9);

			// Idle on the next tick while still inside the hold.
			const idle = leg(await sweep(finishedTick! + 1));
			expect(idle).toMatchObject({ ok: true, count: 0, notDue: true });

			// After the claim's hold lapses (+15m) with no durable order ever written,
			// the next runs release it and jump the cursor straight forward.
			orderGets.clear();
			let released = 0;
			const startAt = Math.max(16, finishedTick! + CADENCE);
			for (let minute = startAt; minute <= startAt + CADENCE; minute++) {
				const outcome = leg(await sweep(minute));
				expect(outcome.ok, outcome.error).toBe(true);
				released += outcome.count;
				if (!(await cursors.read("state"))?.includes("couponsSetAside")) break;
			}
			expect(released).toBe(1);
			expect(await held()).not.toContain(claimKey);
			expect(await usesCount()).toBe(8);
			const liveRejudged = liveIds.reduce((sum, id) => sum + (orderGets.get(id) ?? 0), 0);
			expect(liveRejudged, "live rows were not re-judged on jump forward").toBe(0);
			const finalCursor = await storedCursor(cursors);
			expect(finalCursor).not.toBeNull();
			expect(finalCursor! > heldAt.toISOString()).toBe(true);
			expect(await cursors.read("state")).not.toContain("couponsSetAside");
		}, 300_000);

		test("a claimed key that completes into a durable paid order keeps its use and jumps forward", async () => {
			const heldAt = ago(4 * HOUR_MS);
			const { orderId, key } = await claimedKeyInHold(
				"a-claimed-paid",
				heldAt,
				ahead(15 * MINUTE_MS),
			);
			await orphan("z-lost", ago(2 * HOUR_MS));

			const cursors = bookmarks();
			const sweep = sweeper(storage, cursors, PAID);
			const first = leg(await sweep(0));
			expect(first).toMatchObject({ ok: true, count: 1 });
			expect(first.incomplete).toBeUndefined();
			expect(await held()).toEqual([key]);

			// Replay resolves the claimed key into the real durable order, then pays it.
			const completed = await adapters(storage, NOW).orderStore.getByIdempotencyKey(
				idempotencyKey(key),
			);
			expect(completed?.id).toBe(orderId);
			await adapters(storage, NOW).orderStore.markPaid(toOrderId(orderId));

			const second = leg(await sweep(16 + CADENCE));
			expect(second).toMatchObject({ ok: true, count: 0 });
			expect(await held()).toEqual([key]);
			expect(await usesCount()).toBe(1);
			expect((await storedCursor(cursors))! > heldAt.toISOString()).toBe(true);
			expect(await cursors.read("state")).not.toContain("couponsSetAside");
		}, 120_000);

		test("a claimed key that completes into a durable pending order waits for expiry and frees once expired", async () => {
			const heldAt = ago(4 * HOUR_MS);
			const { orderId, key } = await claimedKeyInHold(
				"a-claimed-pending",
				heldAt,
				ahead(15 * MINUTE_MS),
			);
			await orphan("z-lost", ago(2 * HOUR_MS));

			const cursors = bookmarks();
			const sweep = sweeper(storage, cursors, PAID);
			expect(leg(await sweep(0))).toMatchObject({ ok: true, count: 1 });
			expect(await held()).toEqual([key]);

			// Replay resolves the claimed key into the real durable pending order.
			const completed = await adapters(storage, NOW).orderStore.getByIdempotencyKey(
				idempotencyKey(key),
			);
			expect(completed?.id).toBe(orderId);
			expect(completed?.state).toBe("pending");

			// Recheck at +15m with expiry disabled so the order stays pending: kept waiting,
			// never released while pending.
			const stillPending = await runCommerceSweeps(
				Object.assign(sweepContext(storage, cursors.counter), { kv: cursors.kv }),
				SWEEP_TASK_NAME,
				{
					emailSender: recordingSender([]),
					now: ahead(15 * MINUTE_MS),
					expiryBatchLimit: 0,
				},
			);
			expect(leg(stillPending)).toMatchObject({ ok: true, count: 0 });
			expect(await held()).toEqual([key]);

			// Order expires (simulating an expiry whose own coupon release was skipped/lost);
			// coupon-orphans frees the use once and jumps the cursor forward.
			expect(
				await adapters(storage, NOW).orderStore.expire(
					toOrderId(orderId),
					ahead(16 * MINUTE_MS).toISOString(),
				),
			).toBe(true);
			const afterExpire = leg(await sweep(16 + CADENCE));
			expect(afterExpire).toMatchObject({ ok: true, count: 1 });
			expect(await held()).toEqual([]);
			expect(await usesCount()).toBe(0);
			expect((await storedCursor(cursors))! > heldAt.toISOString()).toBe(true);
			expect(await cursors.read("state")).not.toContain("couponsSetAside");
		}, 120_000);
	});

	describe("persisted state compatibility and cap safety (#644)", () => {
		test("state uses the existing couponsSetAside shape, and dropping it (rollback/lost state) still frees held-back redemptions", async () => {
			const heldOrderAt = ago(5 * HOUR_MS);
			const heldClaimAt = ago(4 * HOUR_MS);
			const orderId = await inHoldOrder("in-hold", heldOrderAt, ahead(10 * MINUTE_MS));
			await claimedKeyInHold("claimed", heldClaimAt, ahead(10 * MINUTE_MS));
			await orphan("lost", ago(2 * HOUR_MS));

			const cursors = bookmarks();
			const sweep = sweeper(storage, cursors, PAID);
			expect(leg(await sweep(0))).toMatchObject({ ok: true, count: 1 });
			expect(await usesCount()).toBe(2);

			// Stored cursor stays before the oldest held-back row; state keeps only the
			// existing `couponsSetAside` fields (`ahead`, `rows`).
			expect(await storedCursor(cursors)).toBe(new Date(heldOrderAt.getTime() - 1).toISOString());
			const state = JSON.parse((await cursors.read("state")) ?? "{}") as Record<string, unknown>;
			expect(state).toHaveProperty("couponsSetAside");
			const setAside = state.couponsSetAside as {
				ahead: string;
				rows: { id: string; orderId: string; createdAt: string; retryAt?: string }[];
			};
			expect(Object.keys(setAside).toSorted()).toEqual(["ahead", "rows"]);
			expect(setAside.rows).toHaveLength(2);
			for (const row of setAside.rows) {
				expect(
					Object.keys(row).every((k) => ["id", "orderId", "createdAt", "retryAt"].includes(k)),
				).toBe(true);
			}

			// Simulate rollback to a pre-#643 release or lost cadence state.
			delete state.couponsSetAside;
			await cursors.write("state", JSON.stringify(state));

			// Holds lapse at +10m; expire-orders flips the pending order, and the next
			// coupon-orphans run starts at the stored cursor and frees BOTH.
			await sweep(11);
			expect(await orderState(orderId)).toBe("expired");
			expect(leg(await sweep(11 + CADENCE))).toMatchObject({ ok: true, count: 2 });
			expect(await held()).toEqual([]);
			expect(await usesCount()).toBe(0);
		}, 120_000);

		test("past COUPON_SET_ASIDE_MAX in-hold orders, the walk stops cleanly with no stuck anomaly and resumes once one resolves", async () => {
			const ids: string[] = [];
			for (let i = 0; i <= COUPON_SET_ASIDE_MAX; i++) {
				const tag = `h${String(i).padStart(3, "0")}`;
				ids.push(await inHoldOrder(tag, ago(10 * HOUR_MS - i * MINUTE_MS), ahead(20 * MINUTE_MS)));
			}
			await orphan("z-lost", ago(2 * HOUR_MS));

			const cursors = bookmarks();
			const sweep = sweeper(storage, cursors, PAID);
			const blocked = leg(await sweep(0));
			expect(blocked).toMatchObject({ ok: true, count: 0, incomplete: true });
			expect(blocked.anomalies).toBeUndefined();
			expect(errors.some((line) => line.includes("coupon-orphans ANOMALY"))).toBe(false);
			expect(await held()).toHaveLength(COUPON_SET_ASIDE_MAX + 2);

			// Once one of the 50 is paid, a slot opens up and the walk moves on to free the orphan.
			await adapters(storage, NOW).orderStore.markPaid(toOrderId(ids[5]!));
			const resumed = leg(await sweep(1));
			expect(resumed).toMatchObject({ ok: true, count: 1 });
			expect(resumed.incomplete).toBeUndefined();
			expect(await held()).not.toContain("z-lost");
			expect(await held()).toHaveLength(COUPON_SET_ASIDE_MAX + 1);
		}, 300_000);
	});
});
