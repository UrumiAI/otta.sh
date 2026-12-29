/**
 * The commit window against the configured budget (review of QA3 N2). A provider
 * call's record runs inside a window the ceiling does not refuse; above the Workers
 * Free preset that window is kept OUT of the ceiling the units see, so even a
 * record that runs the whole window lands inside the budget. On the Free preset the
 * window is not reserved (it would cost a quarter of the Free expiry pace) and a
 * tick may pass its 30 by at most the window — inside the 20 the preset leaves the
 * host under Workers Free's 50. From 31 to 33 it is kept back a call at a time: the
 * legs keep the Free preset's 30, and the record may still use the whole window.
 */
import { describe, expect, test } from "vitest";
import {
	COMMIT_WINDOW_EXEMPT_BUDGET,
	commitReserveFor,
	MAX_COMMIT_WINDOW,
	SweepQueryCeilingError,
	TickBudget,
	unitQueriesFor,
	WHOLE_TICK,
} from "../src/cron/tick-budget.js";

const tickOf = (queries: number) =>
	new TickBudget(() => 0, 0, { ms: 9_500, queries, reserveMs: 250, reserveQueries: 2 });

/** Count calls until the ceiling refuses one, and say how many it admitted. */
function spendToCeiling(budget: TickBudget): number {
	for (;;) {
		try {
			budget.countQuery();
		} catch {
			return budget.queriesUsed();
		}
	}
}

/** Whether `requireCalls` promises the next `calls` calls. */
function admits(budget: TickBudget, calls: number): boolean {
	try {
		budget.requireCalls(calls);
		return true;
	} catch (err) {
		expect(err).toBeInstanceOf(SweepQueryCeilingError);
		return false;
	}
}

/** Reach the ceiling, then open the largest window and spend all of it; then finish the
 *  legs and make the state write. Every one of those calls must be admitted. */
function worstCase(queries: number): number {
	const budget = tickOf(queries);
	spendToCeiling(budget);
	budget.allowCommit(MAX_COMMIT_WINDOW);
	for (let i = 0; i < MAX_COMMIT_WINDOW; i++) budget.countQuery();
	expect(() => budget.countQuery(), "the window is spent").toThrow(SweepQueryCeilingError);
	budget.endCommit();
	budget.finishLegs();
	budget.countQuery(); // the cadence-state write
	expect(() => budget.countQuery(), "nothing after it").toThrow(SweepQueryCeilingError);
	return budget.queriesUsed();
}

describe("a tick's worst case against its configured budget", () => {
	test.each([34, 35, 40, 600, 900])(
		"budget %i: never more than the budget, record included",
		(queries) => {
			expect(worstCase(queries)).toBe(queries);
		},
	);

	test.each([30, 31, 32, 33])(
		"budget %i: a whole record is admitted, and the tick stops at 34",
		(queries) => {
			expect(COMMIT_WINDOW_EXEMPT_BUDGET).toBe(30);
			expect(worstCase(queries)).toBe(30 + MAX_COMMIT_WINDOW);
			expect(30 + MAX_COMMIT_WINDOW).toBeLessThanOrEqual(50 - 16);
		},
	);
});

describe("asking for calls that must not be cut (#642)", () => {
	test.each([8, 30, 31, 33, 34, 40])(
		"budget %i: it promises exactly the calls the counter then admits, window open or not",
		(queries) => {
			for (const window of [0, 1, MAX_COMMIT_WINDOW]) {
				for (let spent = 0; spent <= queries + MAX_COMMIT_WINDOW; spent++) {
					// Spent inside the window too, so a part-used one is asked as well.
					const spend = (): TickBudget | undefined => {
						const budget = tickOf(queries);
						budget.allowCommit(window);
						try {
							for (let i = 0; i < spent; i++) budget.countQuery();
						} catch {
							return undefined;
						}
						return budget;
					};
					const asked = spend();
					const counted = spend();
					if (asked === undefined || counted === undefined) break;
					const left = spendToCeiling(counted) - spent;
					const label = `window ${String(window)}, ${String(spent)} spent`;
					expect(admits(asked, left), label).toBe(true);
					expect(admits(asked, left + 1), label).toBe(false);
					expect(asked.queriesUsed(), "asking makes no call").toBe(spent);
				}
			}
		},
	);
});

describe("what a budget leaves the legs", () => {
	test.each([
		{ queries: 30, reserve: 0, units: 30 },
		{ queries: 31, reserve: 1, units: 30 },
		{ queries: 32, reserve: 2, units: 30 },
		{ queries: 33, reserve: 3, units: 30 },
		{ queries: 34, reserve: 4, units: 30 },
		{ queries: 35, reserve: 4, units: 31 },
		{ queries: 600, reserve: 4, units: 596 },
	])("$queries: $reserve kept back, $units to plan against", ({ queries, reserve, units }) => {
		expect(commitReserveFor(queries)).toBe(reserve);
		expect(unitQueriesFor(queries)).toBe(units);
		const budget = tickOf(queries);
		expect(budget.unitQueries()).toBe(units);
		expect(budget.leg(WHOLE_TICK, 0, 1).remainingQueries()).toBe(units - 1);
		expect(spendToCeiling(budget)).toBe(units - 1);
	});

	test("a larger budget never leaves the legs less than a smaller one", () => {
		for (let queries = 1; queries <= 900; queries++) {
			expect(unitQueriesFor(queries), String(queries)).toBeGreaterThanOrEqual(
				unitQueriesFor(queries - 1),
			);
		}
	});
});
