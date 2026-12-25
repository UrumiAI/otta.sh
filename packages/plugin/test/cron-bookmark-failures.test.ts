/**
 * What a tick does when its bookmarks in `ctx.kv` cannot be read, cannot be saved, or
 * are saved by another tick first — over real documents AND real `options` rows on
 * SQLite, driving whole ticks.
 *
 * The rule: a bookmark that could not be READ is never taken for "none stored". That
 * reading made every scan due at once, handed a capped leg a fresh daily allowance,
 * and let the next save erase what was stored.
 */
import { currency, sku as toSku } from "@urumi.ai/otta-domain";
import {
	CARTS_COLLECTION,
	collectionOf,
	ORDER_SKU_INDEX_COLLECTION,
	ORDERS_COLLECTION,
	type OrderDoc,
	orderSkuIndexId,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	runCommerceSweeps,
	SWEEP_TASK_NAME,
	type CommerceSweepOptions,
	type CommerceSweepSummary,
	type SweepLeg,
	type SweepLegOutcome,
} from "../src/cron/index.js";
import { kvCursors } from "../src/cron/sweep-cursor-store.js";
import {
	ABANDONED_CART_TTL_MS,
	ABANDONED_CARTS_PER_DAY_FREE,
	INDEX_LAYOUT,
	MAINTENANCE_LEGS,
	SWEEP_LEGS,
} from "../src/cron/sweeps.js";
import type { KvAccess, PluginContext } from "../src/types.js";
import {
	adapters,
	type CallCounter,
	DAY_MS,
	fakeCms,
	MINUTE_MS,
	placeLapsedOrder,
	placeOrder,
	recordingSender,
	sweepContext,
} from "./cron-sweep-fixtures.js";
import {
	BOOKMARK_PREFIX,
	bookmarkRow,
	type KvMethod,
	optionsKv,
	type OptionsDb,
	type OptionsKv,
} from "./helpers/options-kv.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const FREE = 30;
const PAID = 600;
const NOW = new Date("2026-10-01T12:00:00.000Z");
const at = (minutes: number): Date => new Date(NOW.getTime() + minutes * MINUTE_MS);
const OLD = new Date(NOW.getTime() - ABANDONED_CART_TTL_MS - DAY_MS);

let db: OptionsDb;
let storage: StorageAccess;
let kv: OptionsKv;
let lines: string[];

beforeEach(async () => {
	({ db, storage } = await makeSqliteStorage(commerceStorageLayout()));
	kv = optionsKv(db);
	lines = [];
	for (const level of ["log", "info", "warn", "error"] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
	}
}, 120_000);

afterEach(() => {
	vi.restoreAllMocks();
});

function contextWith(
	kvAccess: KvAccess,
	counter?: CallCounter,
	content: Parameters<typeof sweepContext>[3] = fakeCms(),
): PluginContext {
	return { ...sweepContext(storage, counter, {}, content), kv: kvAccess } as PluginContext;
}

async function tick(
	minutes: number,
	queryBudget: number,
	options: CommerceSweepOptions = {},
	ctx = contextWith(kv),
): Promise<CommerceSweepSummary> {
	return await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
		emailSender: recordingSender([]),
		now: at(minutes),
		queryBudget,
		...options,
	});
}

function leg(summary: CommerceSweepSummary, name: SweepLeg): SweepLegOutcome {
	const found = summary.legs.find((entry) => entry.leg === name);
	if (found === undefined) throw new Error(`no ${name} leg in the summary`);
	return found;
}

/** Fail every `method` call on bookmark `name`, before or after it reaches the row. */
function fail(when: "before" | "after", methods: readonly KvMethod[], name: string): void {
	kv[when] = (method, key) => {
		if (methods.includes(method) && key === `${BOOKMARK_PREFIX}${name}`) {
			throw new Error("D1_ERROR: network connection lost");
		}
	};
}
const READS: readonly KvMethod[] = ["get", "getVersioned"];
const SAVES: readonly KvMethod[] = ["set", "compareAndSet"];

function recover(): void {
	kv.before = undefined;
	kv.after = undefined;
}

const savesOf = (name: string): string[] =>
	kv.calls.filter((call) => SAVES.some((method) => call === `${method} ${BOOKMARK_PREFIX}${name}`));

async function stored<T>(name: string): Promise<T> {
	const row = await bookmarkRow(db, name);
	if (row === undefined) throw new Error(`no bookmark ${name}`);
	return JSON.parse(JSON.parse(row.value) as string) as T;
}

async function seedBookmark(name: string, value: unknown): Promise<void> {
	await kv.set(`${BOOKMARK_PREFIX}${name}`, JSON.stringify(value));
}

/** The cadence state with every maintenance leg but `due` just run. */
async function onlyDue(...due: SweepLeg[]): Promise<void> {
	await seedBookmark("state", {
		indexLayout: INDEX_LAYOUT,
		lastRun: Object.fromEntries(
			MAINTENANCE_LEGS.filter((name) => !due.includes(name)).map((name) => [
				name,
				NOW.toISOString(),
			]),
		),
	});
}

async function abandonedCarts(n: number): Promise<void> {
	const { cartStore } = adapters(storage, OLD);
	for (let i = 0; i < n; i++) await cartStore.create(currency("USD"));
}

const cartsLeft = async (): Promise<number> =>
	await collectionOf(storage, CARTS_COLLECTION).count();

describe("the cadence state cannot be read", () => {
	test.each([
		["with a CMS", true],
		["without one", false],
	])(
		"every maintenance leg waits, the every-minute legs run, and what is stored stays, %s",
		async (_what, cms) => {
			await abandonedCarts(2);
			await placeLapsedOrder(storage, "due", NOW);
			// A layout from an earlier build: stamping it now would lose the held day.
			await seedBookmark("state", { indexLayout: "earlier", waits: { "sku-transfers": 99 } });
			const before = await bookmarkRow(db, "state");
			fail("before", READS, "state");
			kv.calls.length = 0;

			const summary = await tick(
				0,
				PAID,
				{},
				cms ? contextWith(kv) : contextWith(kv, undefined, undefined),
			);

			for (const name of MAINTENANCE_LEGS) {
				expect(leg(summary, name), name).toEqual({
					leg: name,
					ok: true,
					count: 0,
					deferred: true,
					queries: 0,
				});
			}
			expect(summary.legs.map((entry) => entry.leg).toSorted()).toEqual([...SWEEP_LEGS].toSorted());
			expect(leg(summary, "expire-orders")).toMatchObject({ ok: true, count: 1 });
			expect(await cartsLeft()).toBe(2);
			expect(savesOf("state")).toEqual([]);
			expect(await bookmarkRow(db, "state")).toEqual(before);
			expect(lines.filter((line) => /maintenance/i.test(line))).toHaveLength(1);

			// Readable again: the scans go on from the state as it was left.
			recover();
			const next = await tick(1, PAID);
			expect(leg(next, "prune-carts")).toMatchObject({ ok: true, count: 2 });
			expect(await stored("state")).toMatchObject({
				indexLayout: INDEX_LAYOUT,
				indexBuildDay: "2026-10-01",
			});
		},
	);

	test("thirty unreadable ticks on the Free preset stay inside the budget and lose nothing", async () => {
		await abandonedCarts(1);
		await onlyDue("prune-carts");
		await seedBookmark("prune-carts", {
			cursor: null,
			after: null,
			passDoneAt: null,
			day: "2026-10-01",
			deletedToday: ABANDONED_CARTS_PER_DAY_FREE,
			deletedSinceStamp: 0,
		});
		const before = [await bookmarkRow(db, "state"), await bookmarkRow(db, "prune-carts")];
		fail("before", READS, "state");
		for (let i = 0; i < 30; i++) {
			await placeLapsedOrder(storage, `o${String(i)}`, at(i));
			const counter: CallCounter = { calls: 0 };
			kv.calls.length = 0;
			const summary = await tick(i, FREE, {}, contextWith(kv, counter));
			expect(counter.calls + kv.calls.length).toBeLessThanOrEqual(FREE);
			expect(summary.budget.queriesUsed).toBe(counter.calls + kv.calls.length);
			expect(leg(summary, "expire-orders")).toMatchObject({ ok: true, count: 1 });
		}
		expect([await bookmarkRow(db, "state"), await bookmarkRow(db, "prune-carts")]).toEqual(before);
		recover();
		// The day's allowance is still the spent one.
		await tick(30, FREE);
		expect(await cartsLeft()).toBe(1);
	}, 120_000);
});

describe("one scan's bookmark cannot be read", () => {
	const spentDay = {
		cursor: null,
		after: null,
		passDoneAt: null,
		day: "2026-10-01",
		deletedToday: ABANDONED_CARTS_PER_DAY_FREE,
		deletedSinceStamp: 0,
	};

	test("the leg fails visibly, keeps its spent daily allowance, and is retried at its cadence", async () => {
		await abandonedCarts(3);
		await onlyDue("prune-carts");
		await seedBookmark("prune-carts", spentDay);
		const before = await bookmarkRow(db, "prune-carts");
		fail("before", READS, "prune-carts");

		const failed = leg(await tick(0, FREE), "prune-carts");
		expect(await cartsLeft()).toBe(3);
		expect(failed).toMatchObject({ ok: false, count: 0 });
		expect(failed.error).toMatch(/prune-carts.*network connection lost/);
		expect(lines.some((line) => /prune-carts FAILED/.test(line))).toBe(true);

		recover();
		expect(leg(await tick(1, FREE), "prune-carts")).toMatchObject({ notDue: true });
		expect(leg(await tick(14, FREE), "prune-carts")).toMatchObject({ notDue: true });
		expect(leg(await tick(15, FREE), "prune-carts")).toMatchObject({ ok: true, count: 0 });
		expect(await cartsLeft()).toBe(3);
		expect(await bookmarkRow(db, "prune-carts")).toEqual(before);
	});

	test("a failed read in the second pass waits for the cadence too, and keeps the first pass's work", async () => {
		await abandonedCarts(20);
		await onlyDue("prune-carts");
		let reads = 0;
		kv.before = (method, key) => {
			if (!READS.includes(method) || key !== `${BOOKMARK_PREFIX}prune-carts`) return;
			if (++reads === 2) throw new Error("D1_ERROR: network connection lost");
		};
		const summary = await tick(0, 80);
		expect(reads, "the leg never went again in this tick").toBe(2);
		const pruned = 20 - (await cartsLeft());
		expect(pruned).toBeGreaterThan(0);
		expect(leg(summary, "prune-carts")).toMatchObject({ ok: false, count: pruned });
		recover();
		expect(leg(await tick(1, 80), "prune-carts")).toMatchObject({ notDue: true });
		expect(leg(await tick(15, 80), "prune-carts").count).toBeGreaterThan(0);
	});

	test("a read the tick's query ceiling refuses is a leg stopped at the ceiling, not a failed one", async () => {
		await onlyDue("sku-transfers");
		const summary = await tick(0, FREE, {
			legBodies: {
				"sku-transfers": async (ctx) => {
					for (let i = 0; i < FREE; i++) await kvCursors(ctx.kv).read("sku-transfers");
					throw new Error("the ceiling never refused a read");
				},
			},
		});
		expect(leg(summary, "sku-transfers")).toMatchObject({ ok: true, incomplete: true });
		expect(summary.budget.queriesUsed).toBeLessThanOrEqual(FREE);
	});
});

describe("a bookmark cannot be saved", () => {
	test.each([
		["before it commits", "before"],
		["after it committed", "after"],
	] as const)(
		"the state save throws %s: the tick still reports its work, and the next one recovers",
		async (_what, when) => {
			await abandonedCarts(2);
			await onlyDue("prune-carts");
			fail(when, SAVES, "state");
			expect(leg(await tick(0, PAID), "prune-carts")).toMatchObject({ ok: true, count: 2 });
			expect(lines.some((line) => /cursor write failed \(state\)/.test(line))).toBe(true);
			recover();
			const next = await tick(1, PAID);
			// Committed: the stamp stands. Not committed: the leg is asked again, and its
			// own bookmark says this pass is done.
			expect(leg(next, "prune-carts")).toMatchObject(
				when === "after" ? { notDue: true } : { ok: true, count: 0 },
			);
			expect((await stored<{ lastRun: object }>("state")).lastRun).toHaveProperty("prune-carts");
		},
	);

	test.each([
		["before it commits", "before", 0],
		["after it committed", "after", 2],
	] as const)(
		"a capped scan's save throws %s: its work is reported, and the stored count is never reset",
		async (_what, when, counted) => {
			await abandonedCarts(2);
			await onlyDue("prune-carts");
			const day = { cursor: null, after: null, passDoneAt: null, day: "2026-10-01" };
			await seedBookmark("prune-carts", { ...day, deletedToday: 40, deletedSinceStamp: 0 });
			fail(when, SAVES, "prune-carts");
			expect(leg(await tick(0, FREE), "prune-carts").count).toBeGreaterThan(0);
			const done = 2 - (await cartsLeft());
			const after = await stored<{ deletedToday: number }>("prune-carts");
			expect(after.deletedToday).toBe(40 + (counted === 0 ? 0 : done));
			recover();
			// The rest of the work, and a count that carries on from what is stored.
			for (let i = 1; i <= 16; i++) await tick(i, FREE);
			expect(await cartsLeft()).toBe(0);
			expect((await stored<{ deletedToday: number }>("prune-carts")).deletedToday).toBe(
				after.deletedToday + (2 - done),
			);
		},
	);

	test("another tick saved the state first: its stamps stay, and this tick's are dropped with one warning", async () => {
		await onlyDue("prune-carts");
		const theirs = {
			indexLayout: INDEX_LAYOUT,
			lastRun: { "coupon-orphans": at(1).toISOString() },
		};
		let once = true;
		kv.before = async (method, key) => {
			if (!SAVES.includes(method) || key !== `${BOOKMARK_PREFIX}state` || !once) return;
			once = false;
			await seedBookmark("state", theirs);
		};
		await tick(0, PAID);
		expect(once).toBe(false);
		expect(await stored("state")).toEqual(theirs);
		expect(lines.filter((line) => /another tick/i.test(line) && /state/.test(line))).toHaveLength(
			1,
		);
	});
});

describe("an order healed in parts keeps its place in the cadence state (#798)", () => {
	/** Several Free ticks' worth: a tick heals about three pointers. */
	const SKUS = 20;
	let pointerIds: string[];

	interface Part {
		readonly orderId: string;
		readonly from: number;
	}
	const place = async (): Promise<Part> => {
		const { skuIndexPart } = await stored<{ skuIndexPart?: Part }>("state");
		if (skuIndexPart === undefined) throw new Error("no place among the order's skus is stored");
		return skuIndexPart;
	};
	const pointersMissing = async (): Promise<string[]> => {
		const pointers = collectionOf(storage, ORDER_SKU_INDEX_COLLECTION);
		const missing: string[] = [];
		for (const id of pointerIds) if ((await pointers.get(id)) === null) missing.push(id);
		return missing;
	};
	/** Free ticks from minute `from` until the leg reports itself complete. */
	const finish = async (from: number): Promise<void> => {
		for (let minute = from; minute < from + SKUS; minute++) {
			const outcome = leg(await tick(minute, FREE), "order-sku-index");
			expect(outcome.ok, outcome.error).toBe(true);
			if (outcome.deferred !== true && outcome.incomplete !== true) return;
		}
		throw new Error("the order was never healed whole");
	};

	beforeEach(async () => {
		const placed = await placeOrder(storage, "parts", at(1440), at(-10));
		const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
		const doc = await orders.get(placed.id);
		const line = doc?.items[0];
		if (doc === null || line === undefined) throw new Error(`no order ${placed.id}`);
		const skus = Array.from({ length: SKUS }, (_, n) =>
			n === 0 ? placed.sku : `${placed.sku}-${String(n)}`,
		);
		await orders.put(placed.id, {
			...doc,
			items: skus.map((sku) => ({ ...line, sku: toSku(sku) })),
		});
		pointerIds = skus.map((sku) => orderSkuIndexId(sku.toLowerCase(), placed.id));
		await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(pointerIds[0]!);
		await onlyDue("order-sku-index");
	});

	test("a late tick does not put an older place back over the one newer ticks reached", async () => {
		await tick(0, FREE);
		const start = await place();
		let newest: Part | undefined;
		kv.before = async (method, key) => {
			if (!SAVES.includes(method) || key !== `${BOOKMARK_PREFIX}state`) return;
			// This tick has healed its part and is about to save it. Two whole ticks pass.
			kv.before = undefined;
			await tick(2, FREE);
			const once = await place();
			await tick(3, FREE);
			newest = await place();
			expect(once.from).toBeGreaterThan(start.from);
			expect(newest.from).toBeGreaterThan(once.from);
		};
		await tick(1, FREE);
		expect(newest, "the late tick never saved the state").toBeDefined();
		expect(await place()).toEqual(newest);
		expect(lines.filter((line) => /not saved \(state\): another tick/.test(line))).toHaveLength(1);

		await finish(4);
		expect(await pointersMissing()).toEqual([]);
	});

	test("while the state cannot be read the order waits, then goes on from its stored place", async () => {
		await tick(0, FREE);
		const start = await place();
		const missing = await pointersMissing();
		expect(missing).toHaveLength(SKUS - start.from);
		fail("before", READS, "state");
		for (const minute of [1, 2]) {
			expect(leg(await tick(minute, FREE), "order-sku-index")).toMatchObject({ deferred: true });
		}
		expect(await place()).toEqual(start);
		expect(await pointersMissing()).toEqual(missing);

		recover();
		// Every pointer it writes now is one that was missing: none is checked again.
		const { count } = leg(await tick(3, FREE), "order-sku-index");
		expect(count).toBeGreaterThan(0);
		expect(await place()).toEqual({ orderId: start.orderId, from: start.from + count });
		await finish(4);
		expect(await pointersMissing()).toEqual([]);
	});

	test("a place that could not be saved costs a repeat of that part, not the order", async () => {
		await tick(0, FREE);
		const start = await place();
		fail("before", SAVES, "state");
		expect(leg(await tick(1, FREE), "order-sku-index").count).toBeGreaterThan(0);
		expect(await place()).toEqual(start);

		recover();
		await finish(2);
		expect((await place()).from).toBe(SKUS);
		expect(await pointersMissing()).toEqual([]);
	});
});

describe("the page hint beside a forward cursor", () => {
	const HINT = "order-sku-index:page";
	const BURST_AT = at(-10);
	/** A hint names a host page after the first, so pages far smaller than the burst. */
	const PAGES = { pageSize: 5 };

	/** Free ticks from minute `from` until one saves the hint; the minute after it. */
	async function untilHintSaved(from: number): Promise<number> {
		for (let minute = from; minute < from + 20; minute++) {
			kv.calls.length = 0;
			await tick(minute, FREE, PAGES);
			if (savesOf(HINT).length > 0) return minute + 1;
		}
		throw new Error("no page hint was ever saved");
	}

	beforeEach(async () => {
		// More orders at one instant than a Free tick heals, each missing its pointer.
		for (let i = 0; i < 40; i++) {
			const placed = await placeOrder(
				storage,
				`h${String(i).padStart(2, "0")}`,
				at(1440),
				BURST_AT,
			);
			await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(
				orderSkuIndexId(placed.sku.toLowerCase(), placed.id),
			);
		}
		await onlyDue("order-sku-index");
	});

	test("a cursor another tick saved first leaves the hint alone too", async () => {
		const minute = await untilHintSaved(0);
		const theirs = `${new Date(BURST_AT.getTime() - 1).toISOString()}#order-h39`;
		let once = true;
		kv.before = async (method, key) => {
			if (!SAVES.includes(method) || key !== `${BOOKMARK_PREFIX}order-sku-index` || !once) return;
			once = false;
			await kv.set(`${BOOKMARK_PREFIX}order-sku-index`, theirs);
		};
		for (let i = minute; i < minute + 6; i++) {
			kv.calls.length = 0;
			await tick(i, FREE, PAGES);
			if (!once) break;
		}
		expect(once, "the leg never saved its cursor again").toBe(false);
		expect(savesOf(HINT)).toEqual([]);
		expect(JSON.parse((await bookmarkRow(db, "order-sku-index"))!.value)).toBe(theirs);
	}, 60_000);

	test("an unreadable hint: the leg goes on without it, and saves none", async () => {
		const minute = await untilHintSaved(0);
		const before = await bookmarkRow(db, HINT);
		fail("before", READS, HINT);
		let ran = 0;
		for (let i = minute; i < minute + 3; i++) {
			kv.calls.length = 0;
			const outcome = leg(await tick(i, FREE, PAGES), "order-sku-index");
			expect(outcome.ok, outcome.error).toBe(true);
			ran += outcome.count;
			expect(savesOf(HINT)).toEqual([]);
		}
		expect(ran).toBeGreaterThan(0);
		expect(await bookmarkRow(db, HINT)).toEqual(before);
	}, 60_000);
});

describe("cold starts and older hosts", () => {
	test("a new store, with a fresh module load every tick: one state save a tick at most, and the cadence holds", async () => {
		await abandonedCarts(2);
		const ran: string[] = [];
		for (const minute of [0, 1, 2, 15]) {
			vi.resetModules();
			const fresh = await import("../src/cron/index.js");
			const own = optionsKv(db);
			const summary = await fresh.runCommerceSweeps(contextWith(own), SWEEP_TASK_NAME, {
				emailSender: recordingSender([]),
				now: at(minute),
				queryBudget: PAID,
			});
			expect(summary.legs.filter((entry) => !entry.ok)).toEqual([]);
			expect(own.calls.filter((call) => /^(set|compareAndSet) .*:state$/.test(call)).length).toBe(
				minute === 0 || minute === 15 ? 1 : 0,
			);
			// A bookmark never goes through the unconditional pair.
			expect(own.calls.filter((call) => /^(get|set) cron:sweep:cursor:/.test(call))).toEqual([]);
			ran.push(leg(summary, "prune-carts").notDue === true ? "not due" : "ran");
		}
		expect(ran).toEqual(["ran", "not due", "not due", "ran"]);
		expect(await cartsLeft()).toBe(0);
		expect(lines.filter((line) => /cursor|bookmark/i.test(line))).toEqual([]);
	}, 120_000);

	test("a host without the conditional pair: the sweep works, its calls count, and it says so once", async () => {
		vi.resetModules();
		const fresh = await import("../src/cron/index.js");
		await abandonedCarts(2);
		const partial: KvAccess = { ...kv };
		delete partial.getVersioned;
		delete partial.compareAndSet;
		for (const minute of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
			const counter: CallCounter = { calls: 0 };
			kv.calls.length = 0;
			const summary = await fresh.runCommerceSweeps(
				contextWith(partial, counter),
				SWEEP_TASK_NAME,
				{ emailSender: recordingSender([]), now: at(minute), queryBudget: FREE },
			);
			expect(kv.calls.length).toBeGreaterThan(0);
			expect(summary.budget.queriesUsed).toBe(counter.calls + kv.calls.length);
			expect(summary.budget.queriesUsed).toBeLessThanOrEqual(FREE);
		}
		expect(await cartsLeft()).toBe(0);
		expect(lines.filter((line) => /overlapping/i.test(line))).toHaveLength(1);
	});
});
