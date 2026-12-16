/**
 * The second pass merges a leg's two runs into one outcome. `quiet` (#694) must
 * survive that merge only when BOTH runs were quiet: a first run its share stopped
 * before the lap's page gate (incomplete, nothing repaired, not quiet) is news, and
 * a quiet second run does not make the tick silent.
 *
 * `reconcileProductCommerce` is stubbed so the two runs are exactly those two
 * shapes; the commerce documents stay real SQLite, and the rest of the tick runs.
 */
import type { StorageAccess } from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import { runCommerceSweeps, SWEEP_TASK_NAME } from "../src/cron/index.js";
import { mergedStaysQuiet } from "../src/cron/leg-outcome-merge.js";
import { reconcileProductCommerce } from "../src/cron/product-reconcile.js";
import { fakeCms, memoryCursors, sweepContext } from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

vi.mock("../src/cron/product-reconcile.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/cron/product-reconcile.js")>();
	return { ...actual, reconcileProductCommerce: vi.fn(actual.reconcileProductCommerce) };
});

const NOW = new Date("2026-10-29T12:00:00.000Z");
const PAID = 600;

let storage: StorageAccess;
let errors: string[];

beforeEach(async () => {
	({ storage } = await makeSqliteStorage(commerceStorageLayout()));
	errors = [];
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "info").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	});
}, 120_000);

afterEach(() => {
	vi.mocked(reconcileProductCommerce).mockReset();
	vi.restoreAllMocks();
});

describe("the second pass merging a quiet run into a news run", () => {
	test("a share-stopped run then a quiet second go is still news: not quiet, and the tick logs its summary line", async () => {
		const stub = vi.mocked(reconcileProductCommerce);
		// First pass: its share stopped it before the lap's page gate — news.
		stub.mockImplementationOnce(async (_ctx, _rows, _content, _cursors, legBudget) => {
			legBudget.stopped = true;
			return { count: 0, incomplete: true as const };
		});
		// Second pass: on what the tick had left, it reached the page gate — quiet.
		stub.mockImplementationOnce(async () => ({
			count: 0,
			incomplete: true as const,
			quiet: true as const,
		}));

		const cms = fakeCms();
		cms.listEmpty = true;
		const ctx = sweepContext(storage, undefined, { [BACKGROUND_WORK_KEY]: PAID }, cms);
		const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
			cursors: memoryCursors(),
			now: NOW,
		});

		// Both runs happened: the first pass, then the second.
		expect(stub).toHaveBeenCalledTimes(2);
		expect(errors).toEqual([]);

		const merged = summary.legs.find((entry) => entry.leg === "product-reconcile");
		if (merged === undefined) throw new Error("no product-reconcile leg in the summary");
		expect(merged.count).toBe(0);
		expect(merged.incomplete).toBe(true);
		// The first run was news, so the merged leg is not quiet.
		expect(merged.quiet).toBeUndefined();

		const lines = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
		expect(lines.some((line) => line.includes("cron sweep used"))).toBe(true);
	});

	test("a share-stopped quiet run then a quiet second go stays quiet: the merged leg keeps quiet and the tick logs no summary line", async () => {
		const stub = vi.mocked(reconcileProductCommerce);
		// First pass: its share stopped it at the lap's page gate, nothing repaired — quiet.
		stub.mockImplementationOnce(async (_ctx, _rows, _content, _cursors, legBudget) => {
			legBudget.stopped = true;
			return { count: 0, incomplete: true as const, quiet: true as const };
		});
		// Second pass: on what the tick had left, it reached the page gate again — quiet.
		stub.mockImplementationOnce(async () => ({
			count: 0,
			incomplete: true as const,
			quiet: true as const,
		}));

		const cms = fakeCms();
		cms.listEmpty = true;
		const ctx = sweepContext(storage, undefined, { [BACKGROUND_WORK_KEY]: PAID }, cms);
		const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
			cursors: memoryCursors(),
			now: NOW,
		});

		expect(stub).toHaveBeenCalledTimes(2);
		expect(errors).toEqual([]);

		const merged = summary.legs.find((entry) => entry.leg === "product-reconcile");
		if (merged === undefined) throw new Error("no product-reconcile leg in the summary");
		expect(merged.count).toBe(0);
		expect(merged.incomplete).toBe(true);
		expect(merged.quiet).toBe(true);

		const lines = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
		expect(lines.some((line) => line.includes("cron sweep used"))).toBe(false);
	});
});

describe("mergedStaysQuiet", () => {
	const quiet = { incomplete: true, quiet: true } as const;
	const news = { incomplete: true } as const;
	test.each([
		["quiet then quiet", quiet, quiet, true],
		["news (incomplete, not quiet) then quiet", news, quiet, false],
		["quiet then news", quiet, news, false],
		["news then news", news, news, false],
		// A complete first run is never re-run, so this is unreachable today; pinned so
		// the rule stays total if a second pass ever follows one.
		["complete, not quiet, then quiet (unreachable today)", {}, quiet, true],
	])("%s", (_name, first, second, expected) => {
		expect(mergedStaysQuiet(first, second)).toBe(expected);
	});
});
