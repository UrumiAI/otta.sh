/**
 * `utcInstant`: an admin bound or cursor position as the millisecond it names. The
 * fraction is cut to milliseconds in the text, because `Date` misreads a fraction of
 * ten or more digits that starts with a zero: V8 answers .400 for `.0400000000`.
 */
import { describe, expect, test } from "vitest";
import { utcInstant } from "../src/commerce/commerce-input.js";

const SECOND = "2026-07-01T12:00:00";

describe("utcInstant", () => {
	test.each([
		// fraction, floor, ceil, exact (null: not a whole millisecond)
		["", ".000", ".000", ".000"],
		[".5", ".500", ".500", ".500"],
		[".123456789", ".123", ".124", null],
		[".0400000000", ".040", ".040", ".040"],
		[".0040000000", ".004", ".004", ".004"],
		[".0000000000", ".000", ".000", ".000"],
		[".5000000000", ".500", ".500", ".500"],
		[".0884058856306", ".088", ".089", null],
		[".0999999999999", ".099", ".100", null],
		[".0009999999999", ".000", ".001", null],
		[".0000000000001", ".000", ".001", null],
		[".0989999999999999999999", ".098", ".099", null],
		[".9999999999", ".999", null, null],
	] as const)("the fraction %j floors, ceils and reads exactly", (fraction, floor, ceil, exact) => {
		const value = `${SECOND}${fraction}Z`;
		expect(utcInstant(value, "floor")).toBe(`${SECOND}${floor}Z`);
		// `.9999999999` rounds up into the next second.
		expect(utcInstant(value, "ceil")).toBe(
			ceil === null ? "2026-07-01T12:00:01.000Z" : `${SECOND}${ceil}Z`,
		);
		expect(utcInstant(value)).toBe(exact === null ? null : `${SECOND}${exact}Z`);
	});

	test("every leading digit reads the same millisecond at any length", () => {
		for (const ms of ["000", "001", "010", "012", "099", "100", "987"]) {
			for (let zeros = 0; zeros <= 20; zeros++) {
				const value = `${SECOND}.${ms}${"0".repeat(zeros)}Z`;
				for (const precision of ["floor", "ceil", "exact"] as const) {
					expect(utcInstant(value, precision), value).toBe(`${SECOND}.${ms}Z`);
				}
			}
		}
	});

	test("a long fraction does not let an impossible date, or a time past year 9999, through", () => {
		for (const day of ["2026-02-29T12:00:00", "2026-02-28T24:00:00"]) {
			expect(utcInstant(`${day}.0400000000Z`, "floor")).toBeNull();
		}
		const last = "9999-12-31T23:59:59";
		expect(utcInstant(`${last}.0999999999999Z`, "ceil")).toBe(`${last}.100Z`);
		expect(utcInstant(`${last}.9999999999999Z`, "floor")).toBe(`${last}.999Z`);
		expect(utcInstant(`${last}.9999999999999Z`, "ceil")).toBeNull();
	});
});
