/**
 * The rollup refresh's self-healing (issue #572 review), through the real sweep over
 * real SQLite: the round-robin verifier repairs a clean month document and clean day
 * lines that disagree with what they cache, a day too big to build is skipped loudly
 * rather than heading every batch, and a month held by a claim is healed or backed off
 * without keeping the leg due every tick.
 */
import {
	collectionOf,
	ORDERS_COLLECTION,
	PRODUCTS_UNBUILDABLE,
	REPORTING_APPLIED_COLLECTION,
	REPORTING_DAILY_COLLECTION,
	REPORTING_MONTHLY_COLLECTION,
	type OrderDoc,
	type ReportingAppliedDoc,
	type ReportingDailyStoredDoc,
	type ReportingMonthlyDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { REPORTING_SETTLE_MS, SWEEP_TASK_NAME } from "../src/cron/index.js";
import { COMMERCE_STORAGE_COLLECTIONS } from "../src/commerce/commerce-storage.js";
import {
	declaredIndexLayout,
	INDEX_LAYOUT,
	INDEX_LAYOUT_WITH_MCP_AUDIT,
	indexLayoutOf,
	REPORTING_BACKFILL_DAYS_PER_DAY_FREE,
	REPORTING_LINES_HISTORY_DAYS,
	runCommerceSweeps,
	type CommerceSweepOptions,
	type CommerceSweepSummary,
	type SweepCursorStore,
} from "../src/cron/sweeps.js";
import {
	MCP_AUDIT_COLLECTION,
	MCP_AUDIT_STORAGE_COLLECTIONS,
} from "../src/mcp-audit-declaration.js";
import { DAY_MS, memoryCursors, placeOrder, sweepContext } from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

let storage: StorageAccess;
let close: () => void;
let errors: string[];

beforeEach(async () => {
	const db = await makeSqliteStorage(commerceStorageLayout());
	storage = db.storage;
	close = () => db.close();
	errors = [];
	vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
		errors.push(a.map(String).join(" "));
	});
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	close();
});

const daily = () => collectionOf<ReportingDailyStoredDoc>(storage, REPORTING_DAILY_COLLECTION);
const monthly = () => collectionOf<ReportingMonthlyDoc>(storage, REPORTING_MONTHLY_COLLECTION);

/** One sweep, every maintenance leg due (a fresh kv), past the settle window of
 *  anything written so far. */
async function sweep(
	cursors: SweepCursorStore,
	queryBudget = 100_000,
	legBodies?: CommerceSweepOptions["legBodies"],
): Promise<CommerceSweepSummary> {
	// reporting-heal's last run is forgotten each time, so the slow-cadence leg is always
	// due; every other leg keeps its cadence (so a Free-sized tick is not spent on them),
	// and the walk's and the verifier's cursors are kept.
	const due: SweepCursorStore = {
		read: async (name) => {
			const raw = await cursors.read(name);
			if (name !== "state" || raw === null) return raw;
			const state = JSON.parse(raw) as { lastRun?: Record<string, string> };
			delete state.lastRun?.["reporting-heal"];
			return JSON.stringify(state);
		},
		write: async (name, value) => await cursors.write(name, value),
	};
	return await runCommerceSweeps(sweepContext(storage), SWEEP_TASK_NAME, {
		queryBudget,
		cursors: due,
		now: new Date(Date.now() + REPORTING_SETTLE_MS + 60_000),
		...(legBodies === undefined ? {} : { legBodies }),
	});
}

/** Rewrite the tick's own state, as a release before this one (or the next UTC day)
 *  would have left it. */
async function editState(
	cursors: SweepCursorStore,
	edit: (state: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
	const raw = await cursors.read("state");
	await cursors.write(
		"state",
		JSON.stringify(edit(raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>))),
	);
}

function heal(summary: CommerceSweepSummary) {
	const leg = summary.legs.find((entry) => entry.leg === "reporting-heal");
	if (leg === undefined) throw new Error("reporting-heal did not run");
	return leg;
}

/** An order created `daysAgo` days back (well outside the heal walk's week). */
async function orderDaysAgo(tag: string, daysAgo: number): Promise<{ id: string; day: string }> {
	const at = new Date(Date.now() - daysAgo * DAY_MS);
	const placed = await placeOrder(storage, tag, new Date(Date.now() + DAY_MS), at);
	return { id: placed.id, day: at.toISOString().slice(0, 10) };
}

describe("the verifier", () => {
	test("repairs a clean month document and clean day lines that disagree with what they cache, and says so", async () => {
		const a = await orderDaysAgo("verify-a", 40);
		const b = await orderDaysAgo("verify-b", 80);
		const cursors = memoryCursors();
		await sweep(cursors);
		const months = [a.day.slice(0, 7), b.day.slice(0, 7)];
		for (const month of months) expect(await monthly().get(month)).toMatchObject({ dirty: 0 });

		// Corrupt both caches while they stay CLEAN: nothing about them says they are wrong.
		const doc = (await monthly().get(months[1]!))!;
		await monthly().put(months[1]!, {
			...doc,
			currencies: Object.fromEntries(
				Object.entries(doc.currencies!).map(([c, sums]) => [
					c,
					{ ...sums, stateCounts: { ...sums.stateCounts, pending: 999 } },
				]),
			),
		});
		const dayId = (await daily().query({ where: { date: a.day }, limit: 1 })).items[0]!.id;
		const dayDoc = (await daily().get(dayId))!;
		expect(dayDoc.productsDirty).toBe(0);
		await daily().put(dayId, {
			...dayDoc,
			products: [{ productId: "ghost", title: "Ghost", qty: 1, cents: 1 }],
		});

		// The walk comes round within a few runs; each repair is announced.
		for (let run = 0; run < 8; run++) await sweep(cursors);
		expect(errors.some((l) => l.includes(`reporting ${months[1]!}: the month document`))).toBe(
			true,
		);
		expect(errors.some((l) => l.includes(`reporting ${a.day}: top-products lines`))).toBe(true);
		const repaired = (await monthly().get(months[1]!))!;
		expect(Object.values(repaired.currencies!).every((c) => c.stateCounts.pending !== 999)).toBe(
			true,
		);
		expect((await daily().get(dayId))!.products).toEqual(dayDoc.products);
	}, 120_000);

	test("takes turns with the caught-up walk on a Free-sized tick, and wraps its cursor at the end", async () => {
		const a = await orderDaysAgo("wrap-a", 40);
		const cursors = memoryCursors();
		await sweep(cursors);
		const states: { month: string | null; day: string | null; verifyTurn: boolean }[] = [];
		for (let run = 0; run < 6; run++) {
			await sweep(cursors, 30);
			states.push(
				JSON.parse((await cursors.read("reporting-refresh"))!) as (typeof states)[number],
			);
		}
		// Turns alternate, and the verifier's walk reaches the one month and wraps.
		expect(states.some((st) => st.verifyTurn) && states.some((st) => !st.verifyTurn)).toBe(true);
		expect(states.some((st) => st.month === a.day.slice(0, 7))).toBe(true);
		expect(states.some((st) => st.day !== null)).toBe(true);
		// Days are re-checked newest first: the first one checked is the latest seen.
		const days = states.map((st) => st.day).filter((d): d is string => d !== null);
		expect(days[0]).toBe(days.toSorted().at(-1));
	}, 120_000);

	test("while an upgrade's backfill is pending, one run in four still goes to the walk or the verifier", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		// Thirty stale days: a Free tick's refresh builds a couple a run, so the backfill
		// stays pending across the runs below.
		for (let i = 0; i < 30; i++) await orderDaysAgo(`pending-${String(i)}`, 20 + i);
		let walks = 0;
		const watched: SweepCursorStore = {
			read: async (name) => await cursors.read(name),
			write: async (name, value) => {
				if (name === "reporting-heal") walks++;
				await cursors.write(name, value);
			},
		};
		const states: {
			pending: boolean;
			verifyTurn: boolean;
			turn: number;
			month: string | null;
		}[] = [];
		const before = JSON.parse((await cursors.read("reporting-refresh"))!) as {
			month: string | null;
		};
		for (let run = 0; run < 12; run++) {
			await sweep(watched, 30);
			states.push(
				JSON.parse((await cursors.read("reporting-refresh"))!) as (typeof states)[number],
			);
		}
		expect(states.every((st) => st.pending)).toBe(true);
		// Inside the backfill: a maintenance turn re-walked yesterday (and handed the next
		// one to the verifier), and the verifier's turn moved its walk on.
		expect(walks).toBeGreaterThan(1);
		expect(states.some((st) => st.verifyTurn && st.turn === 0)).toBe(true);
		const verified = states.findIndex(
			(st, i) => i > 0 && states[i - 1]!.verifyTurn && !st.verifyTurn,
		);
		expect(verified).toBeGreaterThan(0);
		expect(states[verified]!.month).not.toBe(before.month);
	}, 180_000);
});

describe("the backfill does not wedge", () => {
	test("a day too big to build in any tick is marked unbuildable and announced, and the days behind it are built", async () => {
		// A first, roomy run settles every other leg's cadence, so the Free-sized ticks
		// below are reporting-heal's.
		const cursors = memoryCursors();
		await sweep(cursors);
		const big = await orderDaysAgo("big", 20);
		const older = await orderDaysAgo("older", 30);
		// Clone the big day's order until reading it needs more pages than the Free
		// preset's reporting-heal share could ever pay for.
		const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
		const template = (await orders.get(big.id))!;
		for (let i = 0; i < 1000; i++) {
			await orders.put(`${big.id}-clone-${String(i)}`, {
				...template,
				id: `${big.id}-clone-${String(i)}`,
			} as OrderDoc);
		}
		for (let run = 0; run < 6; run++) await sweep(cursors, 30);

		const bigDocs = await daily().query({ where: { date: big.day }, limit: 10 });
		expect(bigDocs.items.every(({ data }) => data.productsDirty === PRODUCTS_UNBUILDABLE)).toBe(
			true,
		);
		expect(errors.filter((l) => l.includes(`reporting ${big.day}: too many orders`))).toHaveLength(
			1,
		);
		const olderDocs = await daily().query({ where: { date: older.day }, limit: 10 });
		expect(olderDocs.items.every(({ data }) => data.productsDirty === 0)).toBe(true);
	}, 180_000);
});

async function refreshState(cursors: SweepCursorStore) {
	return JSON.parse((await cursors.read("reporting-refresh"))!) as {
		pending: boolean;
		builtOn: string | null;
		builtToday: number;
	};
}

async function seedBuiltToday(cursors: SweepCursorStore, builtToday: number): Promise<void> {
	const raw = await cursors.read("reporting-refresh");
	const state = raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>);
	const today = new Date(Date.now() + REPORTING_SETTLE_MS + 60_000).toISOString().slice(0, 10);
	await cursors.write(
		"reporting-refresh",
		JSON.stringify({ ...state, builtOn: today, builtToday }),
	);
}

const productsDirtyOf = async (day: string) =>
	(await daily().query({ where: { date: day }, limit: 10 })).items.map(
		({ data }) => data.productsDirty,
	);

/** The UTC day `sweep` runs on. */
function sweepDay(): string {
	return new Date(Date.now() + REPORTING_SETTLE_MS + 60_000).toISOString().slice(0, 10);
}

/** The every-minute legs with nothing to do, so a tick's room is the heal's alone: the
 *  fixture's orders await payment, and `hold-intents` re-checks them every tick. */
const QUIET: CommerceSweepOptions["legBodies"] = { "hold-intents": async () => 0 };

describe("the backfill does not wedge on the Free preset (#660 review)", () => {
	/** Clone an order `copies` times onto its own day: the day's orders, not its counters. */
	async function cloneOrder(id: string, copies: number): Promise<void> {
		const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
		const template = (await orders.get(id))!;
		for (let i = 0; i < copies; i++) {
			await orders.put(`${id}-clone-${String(i)}`, {
				...template,
				id: `${id}-clone-${String(i)}`,
			} as OrderDoc);
		}
	}

	/** A day the sweep could build with a tick of its own, and one it never could, between
	 *  older days in other months: the big one is marked and announced, everything behind
	 *  it is built, its months are rebuilt, and the leg stops being due every tick. */
	async function expectUnwedged(
		shape: "current" | "legacy",
		orders = 600,
		claimsPerOrder = 0,
	): Promise<void> {
		const cursors = memoryCursors();
		await sweep(cursors);
		// 600 orders: seven pages (a page of its documents and six of orders), one more than
		// the six a Free tick can give one build, and fewer than the eight the leg's whole
		// share would buy — the gap the review found.
		const big = await orderDaysAgo(`big-${shape}`, 20);
		await cloneOrder(big.id, orders - 1);
		const older = await orderDaysAgo(`older-${shape}`, 50);
		const oldest = await orderDaysAgo(`oldest-${shape}`, 80);
		if (shape === "legacy") {
			// A document in the first rollup's shape (no guards, the nested state map): the
			// build hands it to the full reconcile, which also reads the day's claims.
			const id = `USD:${big.day}`;
			const doc = (await daily().get(id))!;
			await daily().put(id, {
				currency: doc.currency,
				date: doc.date,
				stateCounts: { pending: 1 },
				revenueOrders: doc.revenueOrders,
				revenueCents: doc.revenueCents,
				refundEntries: doc.refundEntries,
				refundedCents: doc.refundedCents,
				updatedAt: doc.updatedAt,
			});
		} // The claims the day's rollup events left: one per creation, transition and refund,
		// absorbed or not. Every page of them costs the legacy build a unit.
		const applied = collectionOf<ReportingAppliedDoc>(storage, REPORTING_APPLIED_COLLECTION);
		for (let i = 0; i < orders * claimsPerOrder; i++) {
			await applied.put(`legacy-claim-${String(i)}`, {
				orderId: `${big.id}-clone-${String(i % orders)}`,
				kind: "transition",
				date: big.day,
				currency: "USD",
				fromState: null,
				toState: "pending",
				refundId: null,
				amountCents: null,
				claimedAt: "2026-01-01T00:00:00.000Z",
				appliedAt: "2026-01-01T00:00:00.000Z",
				absorbedAt: "2026-01-01T00:00:00.000Z",
			});
		}

		let last: ReturnType<typeof heal> | undefined;
		for (let run = 0; run < 16; run++) last = heal(await sweep(cursors, 30));

		const bigDocs = await daily().query({ where: { date: big.day }, limit: 10 });
		expect(bigDocs.items.map(({ data }) => data.productsDirty)).toEqual([PRODUCTS_UNBUILDABLE]);
		expect(errors.filter((l) => l.includes(`reporting ${big.day}: too many orders`))).toHaveLength(
			1,
		);
		for (const day of [older.day, oldest.day]) {
			const docs = await daily().query({ where: { date: day }, limit: 10 });
			expect(docs.items.map(({ data }) => data.productsDirty)).toEqual([0]);
		}
		for (const month of new Set([older.day.slice(0, 7), oldest.day.slice(0, 7)])) {
			expect(await monthly().get(month)).toMatchObject({ dirty: 0 });
		}
		// Nothing left to do: back to the leg's cadence.
		expect((await refreshState(cursors)).pending).toBe(false);
		expect(last?.incomplete).toBeUndefined();
	}

	test("a 600-order day is marked unbuildable, and the older days and their months are built", async () => {
		await expectUnwedged("current");
	}, 300_000);

	test("so is a 600-order day still in the legacy shape", async () => {
		await expectUnwedged("legacy");
	}, 300_000);

	test("and a 150-order legacy day with its 450 claims: their pages count, not one per order page", async () => {
		// Sized as one claim page per order page (#660 round 2) it was 5 units, which fits,
		// while the build spends 8 (its documents, two of orders, five of claims) — so it ran
		// out on every run with the most a run can give it, and headed every batch.
		await expectUnwedged("legacy", 150, 3);
	}, 300_000);

	test("a 500-order day — six pages, the most a Free tick gives one build — is built", async () => {
		const cursors = memoryCursors();
		const edge = await orderDaysAgo("edge", 20);
		await cloneOrder(edge.id, 499);
		// A roomy run settles every other leg (the order's own sweeps included) and builds
		// the day; an order of it then moves, so a quiet Free tick must rebuild it.
		await sweep(cursors);
		const id = `USD:${edge.day}`;
		await daily().put(id, { ...(await daily().get(id))!, productsDirty: 1 });
		for (let run = 0; run < 8; run++) await sweep(cursors, 30, QUIET);
		const docs = await daily().query({ where: { date: edge.day }, limit: 10 });
		expect(docs.items.map(({ data }) => data.productsDirty)).toEqual([0]);
		expect(errors.filter((l) => l.includes("too many orders"))).toEqual([]);
	}, 300_000);

	test("on ticks other legs keep busy, a 500-order day waits for room without wedging, and is built once the leg ages to the head", async () => {
		const cursors = memoryCursors();
		const edge = await orderDaysAgo("busy-edge", 20);
		await cloneOrder(edge.id, 499);
		await sweep(cursors);
		const id = `USD:${edge.day}`;
		await daily().put(id, { ...(await daily().get(id))!, productsDirty: 1 });
		// An older day behind it, never built.
		const older = await orderDaysAgo("busy-older", 30);
		// Not QUIET: `hold-intents` re-checks the fixture's orders every tick, so the
		// refresh never has the six units the day needs from the leg's ordinary place.
		let deferred = 0;
		for (let run = 0; run < 24; run++) {
			if (heal(await sweep(cursors, 30)).deferred === true) deferred++;
		}
		// It passed the day over rather than spending each tick on it…
		expect(deferred).toBeGreaterThan(0);
		// …so the day behind it was built meanwhile, and the leg, deferred, aged to the head
		// of a tick and built the day itself, without marking it.
		expect(await productsDirtyOf(older.day)).toEqual([0]);
		expect(await productsDirtyOf(edge.day)).toEqual([0]);
		expect(errors.filter((l) => l.includes(edge.day))).toEqual([]);
	}, 300_000);

	// Guards #682's own `keep()` eviction (an unlisted entry makes room when the set is
	// full), not the bug #682 fixed: before it, entries the listing did not list were
	// dropped each run, so the set was never full of them and this passed all the same.
	test("keep(): a full set of unlisted entries makes room for a day that runs short (#682)", async () => {
		const cursors = memoryCursors();
		const edge = await orderDaysAgo("full-short", 20);
		await cloneOrder(edge.id, 499);
		await sweep(cursors);
		const id = `USD:${edge.day}`;
		await daily().put(id, { ...(await daily().get(id))!, productsDirty: 1 });
		// The allowance is spent, so only the dirty day is listed, and the entries a
		// cut-short listing keeps fill every slot: days it does not list.
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE);
		const raw = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		const kept = Array.from({ length: 10 }, (_, i) => ({
			day: `2001-01-${String(i + 1).padStart(2, "0")}`,
			need: 7,
		}));
		await cursors.write("reporting-refresh", JSON.stringify({ ...raw, short: kept }));
		// Not QUIET: other legs keep the ticks busy, so the day runs short of its six units.
		let recorded = false;
		for (let run = 0; run < 12 && !recorded; run++) {
			await sweep(cursors, 30);
			const state = JSON.parse((await cursors.read("reporting-refresh"))!) as {
				short: { day: string; need: number }[];
			};
			expect(state.short.length).toBeLessThanOrEqual(10);
			recorded = state.short.some(({ day }) => day === edge.day);
		}
		expect(recorded).toBe(true);
	}, 300_000);

	test("a legacy day still absorbing its claims a few a run is built, not struck out", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const day = await orderDaysAgo("absorbing", 20);
		await cloneOrder(day.id, 59);
		const doc = (await daily().get(`USD:${day.day}`))!;
		// The first rollup's shape, and no claims at all: the build absorbs one per event.
		await daily().put(`USD:${day.day}`, {
			currency: doc.currency,
			date: doc.date,
			stateCounts: { pending: 60 },
			revenueOrders: doc.revenueOrders,
			revenueCents: doc.revenueCents,
			refundEntries: doc.refundEntries,
			refundedCents: doc.refundedCents,
			updatedAt: doc.updatedAt,
		});
		for (let run = 0; run < 120 && (await productsDirtyOf(day.day))[0] !== 0; run++) {
			await sweep(cursors, 30, QUIET);
		}
		expect(await productsDirtyOf(day.day)).toEqual([0]);
		expect(errors.filter((l) => l.includes(day.day))).toEqual([]);
	}, 300_000);
});

describe("the backfill's write volume", () => {
	test("on Free, a day's allowance spent stops the backfill but not a dirty day, and the leg waits its cadence", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const dirty = await orderDaysAgo("cap-dirty", 30);
		const unbuilt = await orderDaysAgo("cap-unbuilt", 40);
		// The dirty day was built once; an order of it has moved since.
		const id = `USD:${dirty.day}`;
		const doc = (await daily().get(id))!;
		await daily().put(id, { ...doc, productsDirty: 1 });
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE);

		let last: ReturnType<typeof heal> | undefined;
		for (let run = 0; run < 6; run++) last = heal(await sweep(cursors, 30));
		expect(await productsDirtyOf(dirty.day)).toEqual([0]);
		expect(await productsDirtyOf(unbuilt.day)).toEqual([undefined]);
		expect(last?.incomplete).toBeUndefined();
	}, 300_000);

	test("the allowance is per UTC day, and a Paid budget has none", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const a = await orderDaysAgo("cap-reset", 40);
		// Yesterday's count does not hold today's backfill back.
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE);
		const raw = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		await cursors.write("reporting-refresh", JSON.stringify({ ...raw, builtOn: "2000-01-01" }));
		for (let run = 0; run < 6; run++) await sweep(cursors, 30);
		expect(await productsDirtyOf(a.day)).toEqual([0]);

		const b = await orderDaysAgo("cap-paid", 41);
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE * 10);
		await sweep(cursors, 600);
		expect(await productsDirtyOf(b.day)).toEqual([0]);
	}, 300_000);

	test("on Free, the deploy day of a new index layout builds no backfill; the next UTC day does", async () => {
		const cursors = memoryCursors();
		// A fresh store notes the layout and is not held: it has no Otta rows to index.
		await sweep(cursors, 30, QUIET);
		const a = await orderDaysAgo("deploy-day", 40);
		// The release before declared other indexes: this is its deploy day.
		await editState(cursors, (state) => ({ ...state, indexLayout: "an older layout" }));
		for (let run = 0; run < 6; run++) await sweep(cursors, 30, QUIET);
		expect(await productsDirtyOf(a.day)).toEqual([undefined]);
		const state = JSON.parse((await cursors.read("state"))!) as Record<string, unknown>;
		expect(state.indexLayout).toBe(INDEX_LAYOUT);
		expect(state.indexBuildDay).toBe(sweepDay());
		// The next UTC day.
		await editState(cursors, (st) => ({ ...st, indexBuildDay: "2000-01-01" }));
		for (let run = 0; run < 6; run++) await sweep(cursors, 30, QUIET);
		expect(await productsDirtyOf(a.day)).toEqual([0]);
	}, 300_000);

	test("on Free, the day a site turns on the MCP add-on (its audit index declared) builds no backfill", async () => {
		const cursors = memoryCursors();
		await sweep(cursors, 30, QUIET);
		const a = await orderDaysAgo("mcp-on-day", 40);
		// Built and settled under the commerce layout alone: nothing held.
		const before = JSON.parse((await cursors.read("state"))!) as Record<string, unknown>;
		expect(before.indexLayout).toBe(INDEX_LAYOUT);
		// The deploy that sets `mcp: true` declares the audit collection, which the
		// host then hands over in ctx.storage. EmDash builds its `at` index over
		// every plugin-storage row that day.
		const audit = await makeSqliteStorage({
			[MCP_AUDIT_COLLECTION]: { indexes: ["at"], uniqueIndexes: [] },
		});
		try {
			storage = { ...storage, [MCP_AUDIT_COLLECTION]: audit.storage[MCP_AUDIT_COLLECTION]! };
			for (let run = 0; run < 6; run++) await sweep(cursors, 30, QUIET);
			expect(await productsDirtyOf(a.day)).toEqual([undefined]);
			const state = JSON.parse((await cursors.read("state"))!) as Record<string, unknown>;
			expect(state.indexLayout).toBe(INDEX_LAYOUT_WITH_MCP_AUDIT);
			expect(state.indexBuildDay).toBe(sweepDay());
			// The next UTC day builds again.
			await editState(cursors, (st) => ({ ...st, indexBuildDay: "2000-01-01" }));
			for (let run = 0; run < 6; run++) await sweep(cursors, 30, QUIET);
			expect(await productsDirtyOf(a.day)).toEqual([0]);
		} finally {
			await audit.close();
		}
	}, 300_000);

	test("the layout fingerprint follows the declared collections: the audit index only where declared", () => {
		expect(INDEX_LAYOUT).toBe(indexLayoutOf(COMMERCE_STORAGE_COLLECTIONS));
		expect(INDEX_LAYOUT_WITH_MCP_AUDIT).toBe(
			indexLayoutOf({ ...COMMERCE_STORAGE_COLLECTIONS, ...MCP_AUDIT_STORAGE_COLLECTIONS }),
		);
		expect(INDEX_LAYOUT_WITH_MCP_AUDIT).not.toBe(INDEX_LAYOUT);
		expect(declaredIndexLayout(undefined)).toBe(INDEX_LAYOUT);
		expect(declaredIndexLayout({ orders: {} })).toBe(INDEX_LAYOUT);
		expect(declaredIndexLayout({ orders: {}, [MCP_AUDIT_COLLECTION]: {} })).toBe(
			INDEX_LAYOUT_WITH_MCP_AUDIT,
		);
	});

	test("days past the history floor are not backfilled", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const ancient = await orderDaysAgo("ancient", REPORTING_LINES_HISTORY_DAYS + 5);
		const recent = await orderDaysAgo("recent", REPORTING_LINES_HISTORY_DAYS - 5);
		await sweep(cursors);
		expect(await productsDirtyOf(ancient.day)).toEqual([undefined]);
		expect(await productsDirtyOf(recent.day)).toEqual([0]);
	}, 300_000);

	test("a spent allowance keeps the strikes and short needs of the unbuilt days it no longer lists (#668)", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const unbuilt = await orderDaysAgo("kept-strike", 40);
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE);
		const raw = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		const strikes = [{ day: unbuilt.day, n: 2 }];
		const short = [{ day: unbuilt.day, need: 6 }];
		await cursors.write("reporting-refresh", JSON.stringify({ ...raw, strikes, short }));
		for (let run = 0; run < 4; run++) await sweep(cursors, 30, QUIET);
		// Not listed while the allowance is spent, so not built — and not forgotten either.
		expect(await productsDirtyOf(unbuilt.day)).toEqual([undefined]);
		const state = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		expect(state.strikes).toEqual(strikes);
		expect(state.short).toEqual(short);
	}, 300_000);

	test("an allowance down to its last day keeps the strikes and short needs of the days its shorter listing leaves out (#668)", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const newer = await orderDaysAgo("last-allowed", 35);
		const older = await orderDaysAgo("kept-behind", 40);
		// One build left today: the listing holds the newer day alone, and builds it.
		await seedBuiltToday(cursors, REPORTING_BACKFILL_DAYS_PER_DAY_FREE - 1);
		const raw = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		const strikes = [{ day: older.day, n: 2 }];
		const short = [{ day: older.day, need: 6 }];
		await cursors.write("reporting-refresh", JSON.stringify({ ...raw, strikes, short }));
		for (let run = 0; run < 4; run++) await sweep(cursors, 30, QUIET);
		expect(await productsDirtyOf(newer.day)).toEqual([0]);
		expect(await productsDirtyOf(older.day)).toEqual([undefined]);
		const state = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		expect(state.strikes).toEqual(strikes);
		expect(state.short).toEqual(short);
	}, 300_000);
});

describe("a run that passes a short day over (#668)", () => {
	test("logs the days it built, and its deferral warning does not blame the tick's budget", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		const skipped = await orderDaysAgo("short-skipped", 20);
		const built = await orderDaysAgo("short-behind", 30);
		// A day no run here has room for (more than the six units a Free tick gives one
		// build): every run passes it over and reports the leg deferred.
		const raw = JSON.parse((await cursors.read("reporting-refresh"))!) as Record<string, unknown>;
		await cursors.write(
			"reporting-refresh",
			JSON.stringify({ ...raw, short: [{ day: skipped.day, need: 7 }] }),
		);
		const logs: string[] = [];
		const warns: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
			logs.push(a.map(String).join(" "));
		});
		vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
			warns.push(a.map(String).join(" "));
		});
		const outcomes: ReturnType<typeof heal>[] = [];
		// Eight runs: the refresh's three turns in four and the walk's, before the verifier's
		// turn (which re-checks, and so builds, the skipped day too).
		for (let run = 0; run < 8; run++) outcomes.push(heal(await sweep(cursors, 30, QUIET)));

		expect(await productsDirtyOf(built.day)).toEqual([0]);
		expect(await productsDirtyOf(skipped.day)).toEqual([undefined]);
		// The run that built the day behind it was a deferred one, and it still says so.
		const building = outcomes.filter((o) => o.deferred === true && o.count > 0);
		expect(building.length).toBeGreaterThan(0);
		for (const o of building) {
			expect(logs).toContain(
				`[otta] cron sweep reporting-heal ${String(o.count)} (more next tick)`,
			);
		}
		// A deferred run that built nothing says nothing.
		expect(logs.filter((l) => l.startsWith("[otta] cron sweep reporting-heal 0"))).toEqual([]);
		// It ran every time, so the streak's warning is about the day, not the budget.
		const streak = warns.filter((l) => l.includes("cron sweep reporting-heal"));
		expect(streak.length).toBeGreaterThan(0);
		for (const line of streak) {
			expect(line).not.toContain("the tick's budget is not reaching it");
			expect(line).toContain("the last because it ran and passed work over");
		}
	}, 300_000);

	test("a leg the budget never reaches still warns that the budget is not reaching it", async () => {
		const cursors = memoryCursors();
		await sweep(cursors);
		await orderDaysAgo("budget-deferred", 20);
		const warns: string[] = [];
		vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
			warns.push(a.map(String).join(" "));
		});
		// Too small a tick for the leg to start at all: deferred by the budget, every tick.
		for (let run = 0; run < 5; run++)
			expect(heal(await sweep(cursors, 3, QUIET)).deferred).toBe(true);
		expect(warns).toContain(
			"[otta] cron sweep reporting-heal has been deferred 5 ticks in a row" +
				" — the tick's budget is not reaching it; see DEPLOYMENT.md §5 (Cron)",
		);
	}, 300_000);
});

describe("a month held by a claim", () => {
	async function claim(id: string, date: string, claimedAt: string): Promise<void> {
		await collectionOf<ReportingAppliedDoc>(storage, REPORTING_APPLIED_COLLECTION).put(id, {
			orderId: "nobody",
			kind: "transition",
			date,
			currency: "USD",
			fromState: "paid",
			toState: "shipped",
			refundId: null,
			amountCents: null,
			claimedAt,
			appliedAt: null,
			absorbedAt: null,
		});
	}

	test("a settled claim no recompute can prove is stamped, and the month is built in the same run", async () => {
		const a = await orderDaysAgo("held-old", 40);
		const cursors = memoryCursors();
		await sweep(cursors);
		const month = a.day.slice(0, 7);
		await claim("orphan-old", a.day, new Date(Date.now() - 2 * REPORTING_SETTLE_MS).toISOString());
		await monthly().put(month, { ...(await monthly().get(month))!, dirty: 1 });

		const leg = heal(await sweep(cursors));
		expect(leg.incomplete).toBeUndefined();
		expect(await monthly().get(month)).toMatchObject({ dirty: 0 });
	}, 120_000);

	test("a young claim (an event in flight) leaves the month for a later run without keeping the leg due", async () => {
		const a = await orderDaysAgo("held-young", 40);
		const cursors = memoryCursors();
		await sweep(cursors);
		const month = a.day.slice(0, 7);
		// Young relative to the tick's clock, which `sweep` runs past the settle window.
		await claim("in-flight", a.day, new Date(Date.now() + REPORTING_SETTLE_MS * 2).toISOString());
		await monthly().put(month, { ...(await monthly().get(month))!, dirty: 1 });

		const leg = heal(await sweep(cursors));
		expect(leg.ok).toBe(true);
		expect(leg.incomplete).toBeUndefined();
		expect(await monthly().get(month)).toMatchObject({ dirty: 1 });
	}, 120_000);
});
