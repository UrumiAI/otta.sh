/**
 * A coupon release that turns out to cost more than it was begun with (#642).
 *
 * WHY. The sweep checks the tick's room once, before a release starts (#621,
 * `cron-expire-coupon-release.test.ts`), and lets it run a few calls past the
 * ceiling. A release can cost more than both: a per-customer slot write lost twice
 * or more, a redemption still `bumping` that has to be settled first, an order
 * holding two redemptions, a legacy coupon document Postgres makes the store repair in
 * the middle of the decrement. The ceiling then fell between the redemption's guarded
 * delete and the decrement, and `usesCount` stayed one high with nothing left for a
 * sweep to find. `coupon-orphans` releases through the same store, and checked no room
 * of its own.
 *
 * So the store asks right before the delete, and a release that cannot finish stops
 * there, with the redemption still holding its use. Which call the ceiling lands on
 * depends on what the tick spent before, so each shape runs under every budget around
 * its cost. After any of them `usesCount` is never above the redemptions that are left,
 * and the next coupon sweep brings both to zero.
 */
import {
	cents,
	currency,
	customerId,
	idempotencyKey,
	orderId as toOrderId,
} from "@urumi.ai/otta-domain";
import {
	collectionOf,
	COUPON_CUSTOMER_CAPS_COLLECTION,
	COUPON_REDEMPTIONS_COLLECTION,
	COUPONS_COLLECTION,
	EmdashCouponStore,
	uuidIdGen,
	type CouponDoc,
	type CouponRedemptionDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	runCommerceSweeps,
	SWEEP_TASK_NAME,
	type CommerceSweepSummary,
	type SweepLeg,
} from "../src/cron/index.js";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import { CURSOR_KEY_PREFIX } from "../src/cron/sweep-cursor-store.js";
import { MAINTENANCE_LEG_INTERVAL_MS } from "../src/cron/sweeps.js";
import { commitReserveFor, MAX_COMMIT_WINDOW } from "../src/cron/tick-budget.js";
import {
	adapters,
	DAY_MS,
	HOUR_MS,
	memoryCursors,
	MINUTE_MS,
	placeOrder,
	racingSlots,
	recordingSender,
	sweepContext,
} from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const NOW = new Date("2026-09-20T12:00:00.000Z");
const PAID = 600;
const COUPON = "coupon-room";
const CUSTOMER = "cust-room";

beforeEach(() => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

interface Shape {
	readonly name: string;
	/** Compare-and-sets on the per-customer slot a peer wins first. */
	readonly slotRaces?: number;
	/** The redemption's owner died in the bump step: after its `+1`, or before it. */
	readonly bumping?: "counted" | "uncounted";
	/** A same-key replay claimed twice: one redemption by order id, one by key. */
	readonly twice?: true;
	/** The first decrement fails as Postgres fails on a legacy document, so the store
	 *  repairs the document and sends the decrement again: one call more. */
	readonly repaired?: true;
	/** The order is expired already, its release lost: `coupon-orphans` owes it. */
	readonly orphaned?: true;
	/** The redemption names the order of a first try that never landed (#598). */
	readonly byKey?: true;
}

function leg(summary: CommerceSweepSummary, name: SweepLeg) {
	const found = summary.legs.find((entry) => entry.leg === name);
	if (found === undefined) throw new Error(`no ${name} leg`);
	return found;
}

/** `storage`, noting in `seen` whether a release got as far as the customer's slot, the
 *  first thing it touches. */
function watchingSlots(storage: StorageAccess, seen: { begun: boolean }): StorageAccess {
	const caps = storage[COUPON_CUSTOMER_CAPS_COLLECTION];
	if (caps === undefined) throw new Error(`no ${COUPON_CUSTOMER_CAPS_COLLECTION} collection`);
	const wrapped = new Proxy(caps, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				seen.begun = true;
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	});
	return { ...storage, [COUPON_CUSTOMER_CAPS_COLLECTION]: wrapped };
}

/** `storage` whose next coupon decrement Postgres cannot read the row for, once. */
function unreadableOnce(storage: StorageAccess): StorageAccess {
	const coupons = storage[COUPONS_COLLECTION];
	if (coupons === undefined) throw new Error(`no ${COUPONS_COLLECTION} collection`);
	let left = 1;
	const wrapped = new Proxy(coupons, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				if (prop === "updateIf" && left > 0) {
					left--;
					throw Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" });
				}
				return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
			};
		},
	});
	return { ...storage, [COUPONS_COLLECTION]: wrapped };
}

/** A lapsed one-line order that applied `ROOM10`, and its redemption(s) as `shape` says. */
async function stage(storage: StorageAccess, shape: Shape) {
	const placed = await placeOrder(
		storage,
		"room",
		new Date(NOW.getTime() - 30 * MINUTE_MS),
		new Date(NOW.getTime() - 2 * HOUR_MS),
		{ appliedCouponCode: "ROOM10", customerId: CUSTOMER },
	);
	const coupons = new EmdashCouponStore({
		storage,
		idGen: uuidIdGen,
		clock: adapters(storage).clock,
	});
	await coupons.create({
		id: COUPON,
		code: "ROOM10",
		type: "percentage",
		amountCents: null,
		rateBps: 1000,
		capCents: null,
		currency: currency("USD"),
		minSubtotalCents: cents(0),
		startsAt: new Date(NOW.getTime() - DAY_MS).toISOString(),
		expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
		maxUses: 10,
		maxUsesPerCustomer: 2,
	});
	const redeem = async (order: string, key: string) => {
		const redeemed = await coupons.redeem({
			couponId: COUPON,
			orderId: toOrderId(order),
			idempotencyKey: idempotencyKey(key),
			customerId: customerId(CUSTOMER),
			createdAt: new Date(NOW.getTime() - 2 * HOUR_MS).toISOString(),
		});
		if (!redeemed.ok) throw new Error(`could not redeem: ${redeemed.reason}`);
	};
	await redeem(shape.byKey === true ? "order-never-landed" : placed.id, "create-room");
	if (shape.twice === true) await redeem(placed.id, "create-room-first-try");

	const redemptions = collectionOf<CouponRedemptionDoc>(storage, COUPON_REDEMPTIONS_COLLECTION);
	/** Every redemption still `bumping`, its owner's lease long over. */
	const ownersGone = async (from: CouponRedemptionDoc["state"]): Promise<void> => {
		for (const { id, data } of (await redemptions.query({ limit: 10 })).items) {
			if (data.state !== from) continue;
			await redemptions.put(id, {
				...data,
				state: "bumping",
				outcome: null,
				bumpLeaseUntil: new Date(0).toISOString(),
			});
		}
	};
	if (shape.bumping !== undefined) await ownersGone("applied");
	if (shape.bumping === "uncounted") {
		const docs = collectionOf<CouponDoc>(storage, COUPONS_COLLECTION);
		const doc = await docs.get(COUPON);
		if (doc === null) throw new Error("no coupon");
		await docs.put(COUPON, {
			...doc,
			usesCount: 0,
			lastRedeemedKey: null,
			lastRedemptionId: null,
		});
	}
	if (shape.orphaned === true) {
		const expired = await adapters(storage).orderStore.expire(
			toOrderId(placed.id),
			NOW.toISOString(),
		);
		if (!expired) throw new Error("could not expire the order");
	}
	return {
		orderId: toOrderId(placed.id),
		ownersGone: async () => await ownersGone("bumping"),
		usesCount: async () => (await coupons.findById(COUPON))?.usesCount,
		held: async () => (await redemptions.query({ limit: 10 })).items.length,
	};
}

const SHAPES: readonly Shape[] = [
	{ name: "three lost slot writes", slotRaces: 3 },
	{ name: "five lost slot writes", slotRaces: 5 },
	{ name: "a bumping redemption, already counted", bumping: "counted" },
	{ name: "a bumping redemption, not counted yet", bumping: "uncounted" },
	{ name: "two redemptions for one order", twice: true },
	{ name: "two lost slot writes, a decrement resent", slotRaces: 2, repaired: true },
	// That leg opens no commit window, but starts with two calls to spare for its reads.
	{ name: "coupon-orphans, four lost slot writes", slotRaces: 4, orphaned: true },
];

describe("a coupon release that outgrows the room it was begun with (#642)", () => {
	test.each(SHAPES)(
		"$name: no budget leaves usesCount above the redemptions left, and the next sweep frees them once",
		async (shape) => {
			const stopped: number[] = [];
			const whole: number[] = [];
			for (let budget = 14; budget <= 50; budget++) {
				const label = `budget ${String(budget)}`;
				const { storage, close } = await makeSqliteStorage(commerceStorageLayout());
				const { orderId, ownersGone, usesCount, held } = await stage(storage, shape);
				const races = { left: shape.slotRaces ?? 0, lost: 0 };
				const seen = { begun: false };
				const slots = watchingSlots(racingSlots(storage, races), seen);
				const seed = { [BACKGROUND_WORK_KEY]: PAID };
				const cut = sweepContext(
					shape.repaired === true ? unreadableOnce(slots) : slots,
					undefined,
					seed,
				);
				const ctx = sweepContext(storage, undefined, seed);
				const cursors = memoryCursors();
				const sweep = async (on: typeof ctx, at: Date, queryBudget: number) =>
					await runCommerceSweeps(on, SWEEP_TASK_NAME, {
						cursors,
						emailSender: recordingSender([]),
						now: at,
						queryBudget,
					});

				const first = await sweep(cut, NOW, budget);
				expect(
					first.budget.queriesUsed,
					`${label}: within the overrun contract`,
				).toBeLessThanOrEqual(budget + MAX_COMMIT_WINDOW - commitReserveFor(budget));
				expect(leg(first, "expire-orders").ok, label).toBe(true);
				expect(leg(first, "coupon-orphans").ok, label).toBe(true);
				// THE INVARIANT. A use counted with no redemption behind it is lost for good.
				const left = await held();
				expect(await usesCount(), `${label}: no use without its redemption`).toBeLessThanOrEqual(
					left,
				);
				if (left === 0) {
					whole.push(budget);
					expect(races.lost, `${label}: the slot writes lost`).toBe(shape.slotRaces ?? 0);
				} else if (seen.begun) {
					stopped.push(budget);
				}

				// A full cadence on, any lease the first sweep took is over, and nothing is cut.
				await ownersGone();
				const second = await sweep(
					ctx,
					new Date(NOW.getTime() + MAINTENANCE_LEG_INTERVAL_MS),
					PAID,
				);
				expect(leg(second, "coupon-orphans").ok).toBe(true);
				expect((await adapters(storage).orderStore.getById(orderId))?.state).toBe("expired");
				expect(await usesCount(), `${label}: healed`).toBe(0);
				expect(await held(), `${label}: no redemption left`).toBe(0);

				const third = await sweep(
					ctx,
					new Date(NOW.getTime() + 2 * MAINTENANCE_LEG_INTERVAL_MS),
					PAID,
				);
				expect(await usesCount(), `${label}: not released twice`).toBe(0);
				expect(leg(third, "coupon-orphans")).toMatchObject({ ok: true, count: 0 });
				await close();
			}
			// Both sides were staged: a release stopped part-way, and one that ran to the end.
			expect(stopped.length).toBeGreaterThan(0);
			expect(whole.length).toBeGreaterThan(0);
		},
		600_000,
	);
});

describe("coupon-orphans' own room for a release (#642)", () => {
	test("whenever the leg starts on its dearest redemption, there is room to free it whole", async () => {
		// The store asks for one call more than SQLite and D1 spend. The leg opens no commit
		// window, so that call has to be inside what it is started with, or a tick that
		// spends the same every minute would stop before the same delete every time. Dearest:
		// the cursor stands inside an instant, so the leg makes all three of its entry
		// reads, and the redemption names an order that never landed, so its holder is found
		// by the checkout key (`COUPON_ORPHAN_WORST_UNIT`, ten calls). No contention.
		const ran: number[] = [];
		for (let budget = 14; budget <= 50; budget++) {
			const label = `budget ${String(budget)}`;
			const { storage, close } = await makeSqliteStorage(commerceStorageLayout());
			const { usesCount, held } = await stage(storage, {
				name: "by key",
				orphaned: true,
				byKey: true,
			});
			const at = new Date(NOW.getTime() - 3 * HOUR_MS).toISOString();
			// The sweep's own cursors, over a kv whose reads are on the budget.
			const ctx = sweepContext(storage, undefined, {
				[BACKGROUND_WORK_KEY]: PAID,
				[`${CURSOR_KEY_PREFIX}coupon-orphans`]: `${at}#coupon-gone:key`,
			});
			const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
				emailSender: recordingSender([]),
				now: NOW,
				queryBudget: budget,
			});
			const outcome = leg(summary, "coupon-orphans");
			if (outcome.deferred === true) {
				expect(await held(), label).toBe(1);
			} else {
				ran.push(outcome.queries);
				expect(outcome, label).toMatchObject({ ok: true, count: 1 });
				expect([await usesCount(), await held()], label).toEqual([0, 0]);
			}
			await close();
		}
		expect(ran.length).toBeGreaterThan(0);
		// The three entry reads and the ten-call unit: the shape is the dearest one.
		expect(Math.min(...ran)).toBeGreaterThanOrEqual(13);
	}, 120_000);
});
