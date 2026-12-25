/**
 * What the gate prices a unit's calls at, before its loop has timed one. A storage
 * loop's calls cost what storage has cost this tick. The time an earlier leg spent
 * waiting on a provider is not the database's, and one cold read is not its pace.
 */
import { describe, expect, test } from "vitest";
import { TickBudget } from "../src/cron/tick-budget.js";

const HOLD_CALLS = 17;

function tick() {
	let now = 0;
	const wait = (ms: number) => {
		now += ms;
	};
	const budget = new TickBudget(() => now, 0, {
		ms: 9_500,
		queries: 600,
		reserveMs: 250,
		reserveQueries: 2,
	});
	const read = async (ms: number, queries = 1) => {
		for (let n = 0; n < queries; n++) budget.countQuery();
		await budget.timeStoreCall(() => wait(ms), queries);
	};
	const leg = () => budget.leg({ time: 0.5, queries: 0.5 });
	return { budget, wait, read, leg };
}

describe("the price of a call the loop has not timed", () => {
	test("a provider's wait is not charged to storage", async () => {
		const { budget, wait, read, leg } = tick();
		for (let n = 0; n < 10; n++) await read(20);
		wait(5_000);
		expect(budget.storeQueryMs()).toBe(20);
		expect(leg().gate(0, HOLD_CALLS)()).toBe(true);
	});

	test("a loop that waits on a provider in every unit keeps the tick's average, waits included", async () => {
		const { wait, read, leg } = tick();
		for (let n = 0; n < 10; n++) await read(20);
		wait(5_000);
		// 5.2 s over ten calls: seventeen more at that price do not fit half a tick.
		expect(leg().gate(500, HOLD_CALLS)()).toBe(false);
	});

	test("the slowest call is left out, and a call counts for the queries it was charged", async () => {
		const { budget, read } = tick();
		await read(3_000, 2);
		expect(budget.storeQueryMs()).toBe(1_500); // nothing else to go by yet
		await read(90, 3);
		await read(30);
		expect(budget.storeQueryMs()).toBe(30);
	});

	test("a store that is slow on every call still stops the unit", async () => {
		const { read, leg } = tick();
		for (let n = 0; n < 6; n++) await read(400);
		expect(leg().gate(0, HOLD_CALLS)()).toBe(false);
	});

	test("a failed call is timed like any other, and its error reaches the caller", async () => {
		const { budget, wait, read } = tick();
		await read(50);
		const failed = budget.timeStoreCall(async () => {
			wait(40);
			throw new Error("storage unavailable");
		});
		await expect(failed).rejects.toThrow("storage unavailable");
		expect(budget.storeQueryMs()).toBe(40);
	});
});
