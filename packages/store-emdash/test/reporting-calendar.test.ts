/**
 * The reporting calendar at the edges of four-digit years. Day and month keys are
 * compared as text, so a step past 9999-12-31 (`+010000-…`) sorts before every key,
 * and `Date.UTC` reads years 0-99 as 1900-1999.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dayKeysBetween, monthDays } from "../src/index.js";

describe("dayKeysBetween", () => {
	// Bounded, so a walk that misses its end fails here instead of filling memory.
	beforeEach(() => {
		const real = Date.prototype.toISOString;
		let calls = 0;
		vi.spyOn(Date.prototype, "toISOString").mockImplementation(function (this: Date) {
			if (++calls > 20) throw new Error("walked past the end");
			return real.call(this);
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each([
		["9999-12-30", "9999-12-31", ["9999-12-30", "9999-12-31"]],
		["9999-12-31", "9999-12-31", ["9999-12-31"]],
		["0000-01-01", "0000-01-02", ["0000-01-01", "0000-01-02"]],
		["0099-12-31", "0100-01-01", ["0099-12-31", "0100-01-01"]],
		["2026-04-30", "2026-05-01", ["2026-04-30", "2026-05-01"]],
		["2026-05-02", "2026-05-01", []],
	])("%s to %s", (from, to, days) => {
		expect(dayKeysBetween(from, to)).toEqual(days);
	});

	test.each([
		["2026-13-01", "2026-13-02"],
		["2026-04-30", "2026-13-01"],
		["2026-02-28", "2026-02-30"],
		["2026-04-30", "yesterday"],
		["+010000-01", "9999-12-31"],
	])("%s to %s is refused: not UTC days", (from, to) => {
		expect(() => dayKeysBetween(from, to)).toThrow(RangeError);
	});
});

test.each([
	["0000-02", "0000-02-29"],
	["0004-02", "0004-02-29"],
	["0099-12", "0099-12-31"],
	["0100-02", "0100-02-28"],
	["1900-02", "1900-02-28"],
	["2024-02", "2024-02-29"],
	["2026-04", "2026-04-30"],
	["9999-12", "9999-12-31"],
])("monthDays: %s ends on %s", (month, last) => {
	expect(monthDays(month)).toEqual({ first: `${month}-01`, last });
});

test.each(["2026-13", "+010000", "-000001"])("monthDays refuses %s: not a month", (month) => {
	expect(() => monthDays(month)).toThrow(RangeError);
});
