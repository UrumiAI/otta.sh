/**
 * The `product-reconcile` leg over an EMPTY products collection: a pass that listed
 * no product is not a completed pass. Products the setup wizard adds minutes later
 * get their commerce rows on the next due tick, not after the 24 h Free interval.
 */
import {
	collectionOf,
	PRODUCT_COMMERCE_COLLECTION,
	type ProductCommerceDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import {
	runCommerceSweeps,
	SWEEP_TASK_NAME,
	type CommerceSweepSummary,
	type SweepCursorStore,
} from "../src/cron/index.js";
import {
	RECONCILE_PAGE_SIZE,
	RECONCILE_PASS_INTERVAL_FREE_MS,
} from "../src/cron/product-reconcile.js";
import {
	CONTENT_LIST_QUERIES,
	CONTENT_MISS_QUERIES,
	CONTENT_READ_QUERIES,
	MAINTENANCE_LEG_INTERVAL_MS,
} from "../src/cron/sweeps.js";
import type { ContentReadAccess } from "../src/types.js";
import { memoryCursors, MINUTE_MS, sweepContext } from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const NOW = new Date("2026-10-29T12:00:00.000Z");
const T1 = "2026-10-29T09:00:00.000Z";
const T2 = "2026-10-29T10:00:00.000Z";
const FREE = 30;

let storage: StorageAccess;

beforeEach(async () => {
	({ storage } = await makeSqliteStorage(commerceStorageLayout()));
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "info").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
}, 120_000);

afterEach(() => {
	vi.restoreAllMocks();
});

interface Doc {
	id: string;
	status: string;
	updatedAt: string;
	version: number;
	createdAt: string;
	data: Record<string, unknown>;
	liveRevisionId?: string | null;
	draftRevisionId?: string | null;
}

/** The host's CMS as EmDash's `ctx.content` answers it (newest-first keyset pages). */
class Cms {
	readonly docs = new Map<string, Doc>();
	pageLists = 0;
	put(doc: Partial<Doc> & { id: string; title?: string }): Doc {
		const { title, ...rest } = doc;
		const full: Doc = {
			status: "published",
			updatedAt: T1,
			version: 1,
			createdAt: T1,
			data: title === undefined ? {} : { title },
			liveRevisionId: null,
			draftRevisionId: null,
			...rest,
		};
		this.docs.set(full.id, full);
		return full;
	}
	access(count: () => void): ContentReadAccess {
		const charge = (n: number): void => {
			for (let i = 0; i < n; i++) count();
		};
		const ordered = (): Doc[] =>
			[...this.docs.values()].toSorted(
				(a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
			);
		return {
			get: async (_collection, id) => {
				charge(CONTENT_MISS_QUERIES);
				const doc = this.docs.get(id);
				if (doc === undefined) return null;
				charge(CONTENT_READ_QUERIES - CONTENT_MISS_QUERIES);
				return structuredClone(doc) as unknown as Record<string, unknown>;
			},
			list: async (_collection, options) => {
				charge(CONTENT_LIST_QUERIES);
				const limit = Math.min(options?.limit ?? 50, 100);
				const all = ordered();
				const start = options?.cursor === undefined ? 0 : Number(options.cursor);
				const items = all.slice(start, start + limit);
				const next = start + limit;
				if (limit === RECONCILE_PAGE_SIZE) this.pageLists++;
				return {
					items: items.map((doc) => structuredClone(doc) as unknown as Record<string, unknown>),
					hasMore: next < all.length,
					...(next < all.length ? { cursor: String(next) } : {}),
				};
			},
		};
	}
}

async function tick(
	cms: Cms,
	cursors: SweepCursorStore,
	{ offsetMs = 0, budget = FREE }: { offsetMs?: number; budget?: number } = {},
): Promise<CommerceSweepSummary> {
	const ctx = sweepContext(storage, undefined, { [BACKGROUND_WORK_KEY]: budget });
	const withCms = Object.assign(Object.create(ctx) as typeof ctx, {
		content: cms.access(() => undefined),
	});
	return await runCommerceSweeps(withCms, SWEEP_TASK_NAME, {
		cursors,
		now: new Date(NOW.getTime() + offsetMs),
	});
}

function leg(summary: CommerceSweepSummary) {
	const found = summary.legs.find((entry) => entry.leg === "product-reconcile");
	if (found === undefined) throw new Error("no product-reconcile leg in the summary");
	return found;
}

async function row(id: string): Promise<ProductCommerceDoc | null> {
	return await collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION).get(id);
}

describe("the pass interval over an empty catalogue", () => {
	test("a pass over an EMPTY catalogue is not stamped: products added after it are reconciled on the next due tick, not a day later", async () => {
		const cms = new Cms();
		const cursors = memoryCursors();

		// 1) The first pass, over no products at all (looping past a Free deferral).
		let firstRunAt: number | undefined;
		for (let t = 0; t < 60 && firstRunAt === undefined; t++) {
			const outcome = leg(await tick(cms, cursors, { offsetMs: t * MINUTE_MS }));
			if (outcome.deferred !== true) {
				expect(outcome.incomplete).toBeUndefined();
				firstRunAt = t * MINUTE_MS;
			}
		}
		expect(firstRunAt).toBeDefined();
		const ranAt = firstRunAt ?? 0;
		expect(cms.pageLists).toBeGreaterThan(0);

		// 2) The setup wizard adds a sample product a few minutes later.
		cms.put({ id: "p1", title: "Shirt", updatedAt: T2 });
		expect(await row("p1")).toBeNull();

		// 3) The next tick at the leg's cadence, well inside the Free pass interval.
		const nextAt = ranAt + MAINTENANCE_LEG_INTERVAL_MS;
		expect(nextAt).toBeLessThan(RECONCILE_PASS_INTERVAL_FREE_MS);
		let outcome = leg(await tick(cms, cursors, { offsetMs: nextAt }));
		for (let k = 1; k < 60 && outcome.deferred === true; k++) {
			outcome = leg(await tick(cms, cursors, { offsetMs: nextAt + k * MINUTE_MS }));
		}

		// 4) The empty pass did not count: a new pass runs and repairs the product.
		expect(outcome.notDue, JSON.stringify(outcome)).toBeUndefined();
		expect(outcome).toMatchObject({ count: 1 });
		expect(await row("p1")).toMatchObject({ active: true });
	});
});
