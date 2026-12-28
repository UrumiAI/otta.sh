/**
 * `coupon-orphans` and an order that stays `pending` past its hold (#643).
 *
 * The leg walks every redemption in the store behind one cursor, and stops at one
 * whose order is still pending past its hold: the expiry is about to flip it. When
 * that flip fails every time, "about to" never comes, and every orphaned redemption
 * behind it kept its use for good.
 *
 * WHAT THIS PINS, over real documents and the real tick:
 *  - an order an hour past its hold is set aside and reported, and the orphans behind
 *    it are freed, on both presets and inside the Free budget;
 *  - its own redemption is never released while it is pending, whatever happens to it
 *    next: expired gives the use back once, paid keeps it;
 *  - nothing is lost with the record of it: the stored cursor stays before it, so an
 *    older release, or a tick that lost the cadence state, finds it again;
 *  - an order whose document cannot even be read does not block the store either.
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
	ORDERS_COLLECTION,
	uuidIdGen,
	type CouponRedemptionDoc,
	type OrderDoc,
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
	COUPON_STUCK_ORDER_MS,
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
const COUPON = "coupon-stuck";

const DIALECTS = [
	{ dialect: "sqlite", open: makeSqliteStorage, enabled: true },
	{
		dialect: "postgres",
		open: makePgStorage,
		enabled: process.env.PG_CONNECTION_STRING !== undefined,
	},
] as const;

const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

let storage: StorageAccess;
let errors: string[];

/** What the orders collection refuses, by order id. Mutable, so a case can heal it. */
interface Poison {
	/** The order's expiry flip is refused. Its reads, and every other write, are not. */
	readonly flips: Set<string>;
	/** The order cannot be read one at a time, so its flip throws too. */
	readonly reads: Set<string>;
	/** Nor in a batch: any batch that names it is refused whole. */
	readonly batches: Set<string>;
}

function poisoned(poison: Poison): StorageAccess {
	const orders = storage[ORDERS_COLLECTION];
	if (orders === undefined) throw new Error("no orders collection");
	const wrapped = new Proxy(orders, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				const id = String(args[0]);
				const refused =
					prop === "get" || prop === "getVersioned"
						? poison.reads.has(id)
						: prop === "getMany"
							? (args[0] as string[]).some((one) => poison.batches.has(one))
							: prop === "compareAndSet" &&
								poison.flips.has(id) &&
								(args[2] as OrderDoc).state === "expired";
				if (refused) throw new Error(`order ${id} refused ${String(prop)}`);
				return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
			};
		},
	});
	return { ...storage, [ORDERS_COLLECTION]: wrapped };
}

const healthy = (): Poison => ({ flips: new Set(), reads: new Set(), batches: new Set() });

function coupons(): EmdashCouponStore {
	return new EmdashCouponStore({ storage, idGen: uuidIdGen, clock: adapters(storage, NOW).clock });
}

async function createCoupon(): Promise<void> {
	await coupons().create({
		id: COUPON,
		code: "STUCK10",
		type: "percentage",
		amountCents: null,
		rateBps: 1000,
		capCents: null,
		currency: currency("USD"),
		minSubtotalCents: cents(0),
		startsAt: ago(30 * DAY_MS).toISOString(),
		expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
		maxUses: 500,
		maxUsesPerCustomer: null,
	});
}

const usesCount = async (): Promise<number | undefined> =>
	(await coupons().findById(COUPON))?.usesCount;

/** The keys of the redemptions still holding a use. */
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

/** A redemption no order holds. */
const orphan = async (key: string, createdAt: Date): Promise<void> =>
	await redeem(key, `order-never-${key}`, createdAt);

/**
 * A pending order whose hold lapsed `lapsedMs` ago, and its redemption. Its
 * `appliedCouponCode` is not stamped, so a flip that lands gives no coupon back
 * itself: this leg is all that stands between the use and a lost one, exactly as when
 * the expiry's own release is skipped for want of budget (#621) or crashes.
 */
async function lapsedOrder(tag: string, createdAt: Date, lapsedMs: number): Promise<string> {
	const placed = await placeOrder(storage, tag, ago(lapsedMs), createdAt);
	await redeem(`create-${tag}`, placed.id, createdAt);
	return placed.id;
}

function leg(summary: CommerceSweepSummary, name: SweepLeg = "coupon-orphans") {
	const found = summary.legs.find((entry) => entry.leg === name);
	if (found === undefined) throw new Error(`no ${name} leg`);
	return found;
}

const orderState = async (id: string): Promise<OrderState | undefined> =>
	(await adapters(storage, NOW).orderStore.getById(toOrderId(id)))?.state;

/** The store's `ctx.kv`, kept across a case's sweeps, with its bookmarks by name. The
 *  sweep reaches them as it does in production, so each call to them counts. */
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

/** Sweeps over `poison`, `minutes` after NOW. */
function sweeper(poison: Poison, { kv, counter }: Bookmarks, budget: number) {
	const ctx = Object.assign(sweepContext(poisoned(poison), counter), { kv });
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

const CADENCE = MAINTENANCE_LEG_INTERVAL_MS / MINUTE_MS;

/** The stored cursor, as a release from before #643 reads it: a plain instant. */
const storedCursor = async (cursors: SweepCursorStore): Promise<string> => {
	const raw = await cursors.read("coupon-orphans");
	if (raw === null) throw new Error("no coupon-orphans cursor");
	expect(Number.isNaN(Date.parse(raw)), raw).toBe(false);
	return raw;
};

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

	describe("an order whose expiry flip fails every time (#643)", () => {
		test.each([
			{ preset: "Workers Free", budget: FREE, within: 8 },
			{ preset: "Workers Paid", budget: PAID, within: 1 },
		])(
			"$preset: the orphans behind it are freed, it is reported, and its own use stays held",
			async ({ budget, within }) => {
				const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
				await orphan("lost-1", ago(3 * HOUR_MS));
				await orphan("lost-2", ago(2 * HOUR_MS));
				expect(await usesCount()).toBe(3);
				const cursors = bookmarks();
				const sweep = sweeper({ ...healthy(), flips: new Set([stuck]) }, cursors, budget);

				let reported: readonly string[] = [];
				for (let minute = 0; minute < within; minute++) {
					const outcome = leg(await sweep(minute));
					expect(outcome.ok, outcome.error).toBe(true);
					reported = [...reported, ...(outcome.anomalies ?? [])];
				}

				expect(await held()).toEqual(["create-stuck"]);
				expect(await usesCount()).toBe(1);
				expect(await orderState(stuck)).toBe("pending");
				expect(reported.join("\n")).toContain(stuck);
				expect(errors.some((l) => l.includes("coupon-orphans ANOMALY") && l.includes(stuck))).toBe(
					true,
				);
			},
			120_000,
		);

		test("the store keeps being swept while it stays stuck: an orphan made later is freed too", async () => {
			const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
			const cursors = bookmarks();
			const sweep = sweeper({ ...healthy(), flips: new Set([stuck]) }, cursors, PAID);
			await sweep(0);
			for (let run = 1; run <= 4; run++) {
				await orphan(`later-${String(run)}`, ago(HOUR_MS - run * CADENCE * MINUTE_MS));
				const outcome = leg(await sweep((run + 1) * CADENCE));
				expect(outcome, `run ${String(run)}`).toMatchObject({ ok: true, count: 1 });
				expect(outcome.incomplete, `run ${String(run)}`).toBeUndefined();
				expect(outcome.anomalies?.join("\n"), "still reported").toContain(stuck);
			}
			expect(await held()).toEqual(["create-stuck"]);
			// The stored cursor has gone as far as it may: up to the stuck order's redemption.
			expect(await storedCursor(cursors)).toBe(ago(5 * HOUR_MS + 1).toISOString());
		}, 120_000);

		test("once it does expire, its use is given back, once, and the stored cursor catches up", async () => {
			const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
			await orphan("lost", ago(3 * HOUR_MS));
			const cursors = bookmarks();
			const poison = { ...healthy(), flips: new Set([stuck]) };
			const sweep = sweeper(poison, cursors, PAID);
			await sweep(0);
			expect(await usesCount()).toBe(1);
			expect((await storedCursor(cursors)) < ago(5 * HOUR_MS).toISOString()).toBe(true);

			// Past the longest expiry back-off, so the flip is tried again and lands.
			poison.flips.clear();
			let released = 0;
			for (let minute = 61; minute <= 61 + 2 * CADENCE; minute += CADENCE) {
				released += leg(await sweep(minute)).count;
			}
			expect(await orderState(stuck)).toBe("expired");
			expect(released).toBe(1);
			expect(await usesCount()).toBe(0);
			expect(await held()).toEqual([]);
			expect((await storedCursor(cursors)) > ago(4 * HOUR_MS).toISOString()).toBe(true);
			expect(await cursors.read("state")).not.toContain("couponsSetAside");
		}, 120_000);

		test("a payment that lands after all keeps the use", async () => {
			const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
			const cursors = bookmarks();
			const sweep = sweeper({ ...healthy(), flips: new Set([stuck]) }, cursors, PAID);
			await sweep(0);
			await adapters(storage, NOW).orderStore.markPaid(toOrderId(stuck));
			for (let run = 1; run <= 3; run++) {
				const outcome = leg(await sweep(run * CADENCE));
				expect(outcome).toMatchObject({ ok: true, count: 0 });
				expect(outcome.anomalies).toBeUndefined();
			}
			expect(await usesCount()).toBe(1);
			expect(await held()).toEqual(["create-stuck"]);
		}, 120_000);

		test("the walk waits for the expiry until the order is an hour past its hold", async () => {
			const late = await lapsedOrder("late", ago(5 * HOUR_MS), COUPON_STUCK_ORDER_MS - MINUTE_MS);
			await orphan("lost", ago(3 * HOUR_MS));
			const cursors = bookmarks();
			const sweep = sweeper({ ...healthy(), flips: new Set([late]) }, cursors, PAID);
			const waiting = leg(await sweep(0));
			expect(waiting).toMatchObject({ ok: true, count: 0, incomplete: true });
			expect(waiting.anomalies).toBeUndefined();
			expect(await usesCount()).toBe(2);
			expect(leg(await sweep(1))).toMatchObject({ ok: true, count: 1 });
			expect(await held()).toEqual(["create-late"]);
		}, 120_000);
	});

	describe("the record of a stuck order is a shortcut, never the only trace of it", () => {
		test("with the cadence state lost, or dropped by an older release, its use is still given back", async () => {
			const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
			await orphan("lost", ago(3 * HOUR_MS));
			const cursors = bookmarks();
			const poison = { ...healthy(), flips: new Set([stuck]) };
			await sweeper(poison, cursors, PAID)(0);
			// What an older release does: it reads the plain cursor, and writes the state
			// back without the fields it does not know.
			const state = JSON.parse((await cursors.read("state")) ?? "{}") as Record<string, unknown>;
			expect(state).toHaveProperty("couponsSetAside");
			delete state.couponsSetAside;
			await cursors.write("state", JSON.stringify(state));

			poison.flips.clear();
			const sweep = sweeper(poison, cursors, PAID);
			await sweep(61);
			await sweep(61 + CADENCE);
			expect(await orderState(stuck)).toBe("expired");
			expect(await usesCount()).toBe(0);
		}, 120_000);

		test.each([
			["not an object", "nope"],
			["no place", { rows: [{ id: "a", orderId: "b", createdAt: ago(HOUR_MS).toISOString() }] }],
			["an unreadable place", { ahead: "soon", rows: [] }],
			["a row that says too little", { ahead: ago(HOUR_MS).toISOString(), rows: [{ id: "a" }] }],
			[
				"a row with an unreadable instant",
				{ ahead: ago(HOUR_MS).toISOString(), rows: [{ id: "a", orderId: "b", createdAt: "x" }] },
			],
		])(
			"an ill-formed record (%s) is dropped whole, and the walk starts at the stored cursor",
			async (_name, couponsSetAside) => {
				await orphan("lost", ago(3 * HOUR_MS));
				const cursors = bookmarks();
				await cursors.write("state", JSON.stringify({ couponsSetAside }));
				expect(leg(await sweeper(healthy(), cursors, PAID)(0))).toMatchObject({
					ok: true,
					count: 1,
				});
				expect(await usesCount()).toBe(0);
			},
			120_000,
		);
	});

	describe("more stuck orders than the leg sets aside", () => {
		test("it stops at the first one past the limit, says so, and goes on once one is settled", async () => {
			const ids: string[] = [];
			for (let i = 0; i <= COUPON_SET_ASIDE_MAX; i++) {
				const tag = `s${String(i).padStart(3, "0")}`;
				ids.push(await lapsedOrder(tag, ago(10 * HOUR_MS - i * MINUTE_MS), 4 * HOUR_MS));
			}
			await orphan("lost", ago(3 * HOUR_MS));
			const cursors = bookmarks();
			const sweep = sweeper({ ...healthy(), flips: new Set(ids) }, cursors, PAID);
			for (let minute = 0; minute < 3; minute++) {
				const outcome = leg(await sweep(minute));
				expect(outcome).toMatchObject({ ok: true, count: 0, incomplete: true });
				// However many are set aside, looking at them again is one call: the cursor,
				// that read, the page, and the order the walk waits at.
				if (minute > 0) expect(outcome.queries).toBe(4);
			}
			expect(errors.some((line) => line.includes("the walk waits"))).toBe(true);
			expect(await held()).toHaveLength(COUPON_SET_ASIDE_MAX + 2);

			await adapters(storage, NOW).orderStore.markPaid(toOrderId(ids[7]!));
			expect(leg(await sweep(3))).toMatchObject({ ok: true, count: 1 });
			expect(await held()).toHaveLength(COUPON_SET_ASIDE_MAX + 1);
			expect(await held()).not.toContain("lost");
		}, 300_000);
	});

	describe("an order whose document cannot be read", () => {
		test("fails the leg once, loudly, and does not hold up the orphans behind it; its use is freed once it can be read and has expired", async () => {
			const stuck = await lapsedOrder("unreadable", ago(5 * HOUR_MS), 4 * HOUR_MS);
			await orphan("lost", ago(3 * HOUR_MS));
			const cursors = bookmarks();
			const poison = { ...healthy(), reads: new Set([stuck]) };
			const sweep = sweeper(poison, cursors, PAID);

			const first = leg(await sweep(0));
			expect(first.ok).toBe(false);
			expect(first.error).toContain(stuck);
			expect(await usesCount()).toBe(2);

			const second = leg(await sweep(CADENCE));
			expect(second).toMatchObject({ ok: true, count: 1 });
			expect(second.anomalies?.join("\n")).toContain(stuck);
			expect(await held()).toEqual(["create-unreadable"]);

			poison.reads.clear();
			await sweep(75);
			await sweep(75 + CADENCE);
			expect(await orderState(stuck)).toBe("expired");
			expect(await usesCount()).toBe(0);
		}, 120_000);

		test("a settled one that still cannot be read is retried hourly, never taking the walk's turn", async () => {
			const stuck = await lapsedOrder("unreadable", ago(5 * HOUR_MS), 4 * HOUR_MS);
			const cursors = bookmarks();
			const poison = { ...healthy(), reads: new Set([stuck]) };
			const sweep = sweeper(poison, cursors, PAID);
			await sweep(0);
			expect(
				await adapters(storage, NOW).orderStore.expire(toOrderId(stuck), NOW.toISOString()),
			).toBe(true);
			const failures = (): number =>
				errors.filter((line) => line.includes("could not be judged again")).length;
			for (let run = 1; run <= 4; run++) {
				await orphan(`later-${String(run)}`, ago(HOUR_MS - run * CADENCE * MINUTE_MS));
				expect(leg(await sweep((run + 1) * CADENCE))).toMatchObject({ ok: true, count: 1 });
			}
			expect(failures(), "tried once in the hour").toBe(1);
			expect(await held()).toEqual(["create-unreadable"]);
			poison.reads.clear();
			await sweep(90 + CADENCE);
			expect(await usesCount()).toBe(0);
		}, 120_000);
	});

	describe("an order the host cannot read at all, one at a time or in a batch", () => {
		test.each([
			{ preset: "Workers Free", budget: FREE },
			{ preset: "Workers Paid", budget: PAID },
		])(
			"$preset: keeps only its own redemption back, not the others set aside",
			async ({ budget }) => {
				const bad = await lapsedOrder("bad", ago(6 * HOUR_MS), 5 * HOUR_MS);
				const stuck = await lapsedOrder("stuck", ago(5 * HOUR_MS), 4 * HOUR_MS);
				const poison: Poison = {
					flips: new Set([stuck]),
					reads: new Set([bad]),
					batches: new Set([bad]),
				};
				const cursors = bookmarks();
				const sweep = sweeper(poison, cursors, budget);
				// Both set aside, in two runs: the unreadable one ends the first.
				let minute = 0;
				for (; minute <= 2 * CADENCE; minute++) await sweep(minute);
				expect(await cursors.read("state")).toContain(bad);
				expect(await cursors.read("state")).toContain(stuck);

				// The other one expires, its coupon release lost to a crash.
				const at = NOW.toISOString();
				expect(await adapters(storage, NOW).orderStore.expire(toOrderId(stuck), at)).toBe(true);
				await orphan("lost", ago(3 * HOUR_MS));
				await orphan("later", NOW);
				// Every redemption set aside is looked at within the hour, and a run later.
				const until = minute + 60 + 2 * CADENCE;
				for (; minute <= until; minute++) await sweep(minute);
				expect(await held()).toEqual(["create-bad"]);
				expect(errors.some((l) => l.includes("could not be judged again") && l.includes(bad))).toBe(
					true,
				);
			},
			300_000,
		);
	});

	test("a claim made anew under the id of one set aside is not judged before its grace", async () => {
		// The one set aside was given back, and the save that dropped it from the list was
		// lost; then the shopper retried the same checkout, whose order is not written yet.
		const cursors = bookmarks();
		const createdAt = ago(3 * HOUR_MS).toISOString();
		const rows = [{ id: `${COUPON}:retry`, orderId: "order-never-retry", createdAt }];
		await cursors.write(
			"state",
			JSON.stringify({ couponsSetAside: { ahead: ago(2 * HOUR_MS).toISOString(), rows } }),
		);
		await redeem("retry", "order-never-retry", ago(2_000));
		const sweep = sweeper(healthy(), cursors, PAID);
		expect(leg(await sweep(0))).toMatchObject({ ok: true, count: 0 });
		expect(await held()).toEqual(["retry"]);
		expect(await cursors.read("state")).not.toContain("couponsSetAside");
		// Still no order once the grace is over: an orphan like any other.
		await sweep(2 * CADENCE);
		expect(await held()).toEqual([]);
	}, 120_000);

	test("a claim made anew under the id of one waiting out its hour is judged by the walk", async () => {
		// The storefront's checkout key: the same for every try of one cart, so each claim
		// has the document id of the one before it.
		const cart = "cart-5d1c";
		const key = `checkout:${cart}`;
		const claim = async (): Promise<CouponRedemptionDoc | null> =>
			await collectionOf<CouponRedemptionDoc>(storage, COUPON_REDEMPTIONS_COLLECTION).get(
				`${COUPON}:${key}`,
			);
		await redeem(key, "order-first", ago(3 * HOUR_MS));
		const cursors = bookmarks();
		const sweep = sweeper({ ...healthy(), reads: new Set(["order-first"]) }, cursors, PAID);
		// Its order cannot be read, twice: set aside, then left alone for an hour.
		expect(leg(await sweep(0)).ok).toBe(false);
		expect(leg(await sweep(CADENCE))).toMatchObject({ ok: true, count: 0 });
		const refused = errors.filter((line) => line.includes("could not be judged again"));
		expect(refused).toHaveLength(1);
		expect(refused[0]).toContain("order-first");
		// A cart id is a bearer secret: no line names the claim, whose id ends in it.
		expect(errors.join("\n")).not.toContain(cart);

		// Within that hour the shopper tries again. One try fails to create its order and
		// gives the use back; the next claims it again and dies before its order is written.
		const first = await claim();
		await coupons().release(first!.redemptionId);
		expect(await usesCount()).toBe(0);
		const minute = (n: number): Date => new Date(NOW.getTime() + n * MINUTE_MS);
		await redeem(key, "order-second", minute(CADENCE + 1));
		expect((await claim())?.createdAt).toBe(minute(CADENCE + 1).toISOString());
		// A newer one, which takes the cursor past it: the walk sees it only once.
		await orphan("newer", minute(2 * CADENCE - 1));

		// Not before its grace.
		expect(leg(await sweep(2 * CADENCE))).toMatchObject({ ok: true, count: 0 });
		expect(await held()).toEqual([key, "newer"]);
		// After it, while the first one's hour still runs; then on past that hour.
		const freed = leg(await sweep(3 * CADENCE)).count;
		const state = await cursors.read("state");
		for (let run = 4; run <= 8; run++) await sweep(run * CADENCE);
		expect(await held()).toEqual([]);
		expect(await usesCount()).toBe(0);
		expect(freed, "both in the first run that could").toBe(2);
		// The first one was gone, so nothing stayed set aside for it.
		expect(state).not.toContain("couponsSetAside");
	}, 120_000);

	describe("on Workers Free", () => {
		/** Twelve paid orders' redemptions, which stay in the leg's query, then an orphan;
		 *  before them, when `stuck`, an order that never leaves `pending`. How many ticks
		 *  the leg takes to free the orphan, with no other scan due. */
		async function ticksToOrphan(stuck: boolean, spacing: number): Promise<number> {
			const poison = healthy();
			// Keyed `create-a…`, so it is walked first when they all share one instant.
			if (stuck) {
				poison.flips.add(await lapsedOrder("a-stuck", ago(4 * HOUR_MS + spacing), 3 * HOUR_MS));
			}
			for (let i = 0; i < 12; i++) {
				const tag = `live-${String(i).padStart(2, "0")}`;
				const createdAt = ago(4 * HOUR_MS - i * spacing);
				const placed = await placeOrder(storage, tag, ago(3 * HOUR_MS), createdAt);
				await adapters(storage, createdAt).orderStore.markPaid(toOrderId(placed.id));
				await redeem(`create-${tag}`, placed.id, createdAt);
			}
			await orphan("lost", ago(4 * HOUR_MS - 12 * spacing));
			const cursors = bookmarks();
			const lastRun = Object.fromEntries(SWEEP_LEGS.map((name) => [name, NOW.toISOString()]));
			// What the paid orders owe the other legs is drained first, on Paid, with this
			// leg not due: what follows is this leg alone.
			for (let i = 0; i < 3; i++) {
				await cursors.write("state", JSON.stringify({ lastRun }));
				await sweeper(poison, cursors, PAID)(0);
			}
			expect(await cursors.read("coupon-orphans")).toBeNull();
			delete lastRun["coupon-orphans"];
			await cursors.write("state", JSON.stringify({ lastRun }));

			const sweep = sweeper(poison, cursors, FREE);
			const trail: string[] = [];
			for (let tick = 1; tick < CADENCE; tick++) {
				const outcome = leg(await sweep(tick));
				trail.push(`${String(tick)}: ${JSON.stringify(outcome)}`);
				expect(outcome.ok, outcome.error).toBe(true);
				const left = await held();
				if (left.includes("lost")) continue;
				expect(left).toHaveLength(stuck ? 13 : 12);
				return tick;
			}
			throw new Error(`the orphan was never freed\n${trail.join("\n")}`);
		}

		test.each([
			{ name: "a minute apart", spacing: MINUTE_MS },
			{ name: "all at one instant", spacing: 0 },
		])(
			"a stuck order slows the walk behind it by no more than a tick ($name)",
			async ({ spacing }) => {
				const { storage: other, ...rest } = await open(commerceStorageLayout());
				const mine = storage;
				const without = await ticksToOrphan(false, spacing);
				storage = other;
				await createCoupon();
				const withStuck = await ticksToOrphan(true, spacing);
				storage = mine;
				await (rest as { close?: () => Promise<void> }).close?.();
				expect(withStuck).toBeLessThanOrEqual(without + 1);
			},
			300_000,
		);

		test("several that expire at last with their releases lost are each given back, inside the budget, and the walk goes on", async () => {
			const poison = healthy();
			for (let i = 0; i < 6; i++) {
				poison.flips.add(
					await lapsedOrder(`s${String(i)}`, ago(6 * HOUR_MS - i * MINUTE_MS), 5 * HOUR_MS),
				);
			}
			const cursors = bookmarks();
			await sweeper(poison, cursors, PAID)(0);
			for (const id of poison.flips) {
				// Expired by someone else, the coupon release never made (a crash).
				const at = NOW.toISOString();
				expect(await adapters(storage, NOW).orderStore.expire(toOrderId(id), at)).toBe(true);
			}
			await orphan("lost", ago(2 * HOUR_MS));
			expect(await usesCount()).toBe(7);
			const sweep = sweeper(poison, cursors, FREE);
			const counts: number[] = [];
			for (let tick = 0; tick < 60 && (await held()).length > 0; tick++) {
				const outcome = leg(await sweep(CADENCE + tick));
				expect(outcome.ok, outcome.error).toBe(true);
				counts.push(outcome.count);
			}
			expect(await held(), counts.join()).toEqual([]);
			expect(await usesCount()).toBe(0);
			expect(counts.reduce((sum, n) => sum + n, 0)).toBe(7);
		}, 300_000);
	});
});
