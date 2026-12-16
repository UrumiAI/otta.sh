import { describe, expect, test } from "vitest";
import { nextWatermark, nextWatermarkIso } from "../src/index.js";

// Issue #707: the edit watermark moves strictly forward, whatever the clock does.
const at = (iso: string): Date => new Date(iso);

describe("nextWatermark", () => {
	test("no prior stamp: the clock", () => {
		expect(nextWatermark(null, at("2026-07-10T00:00:00.000Z"))).toEqual(
			at("2026-07-10T00:00:00.000Z"),
		);
	});

	test("a clock later than the prior stamp: the clock", () => {
		expect(nextWatermark(at("2026-07-10T00:00:00.000Z"), at("2026-07-10T00:00:00.005Z"))).toEqual(
			at("2026-07-10T00:00:00.005Z"),
		);
	});

	test("the same millisecond: one past the prior stamp", () => {
		expect(nextWatermark(at("2026-07-10T00:00:00.000Z"), at("2026-07-10T00:00:00.000Z"))).toEqual(
			at("2026-07-10T00:00:00.001Z"),
		);
	});

	test("a clock that stepped backwards: one past the prior stamp, never behind it", () => {
		expect(nextWatermark(at("2026-07-10T00:00:05.000Z"), at("2026-07-10T00:00:00.000Z"))).toEqual(
			at("2026-07-10T00:00:05.001Z"),
		);
	});

	test("a burst of writes in one millisecond stays strictly increasing", () => {
		const now = at("2026-07-10T00:00:00.000Z");
		let stamp: Date | null = null;
		const seen: number[] = [];
		for (let i = 0; i < 5; i++) {
			stamp = nextWatermark(stamp, now);
			seen.push(stamp.getTime());
		}
		expect(seen).toEqual([0, 1, 2, 3, 4].map((ms) => now.getTime() + ms));
	});

	test("an unreadable prior stamp is treated as none, so the write repairs it instead of throwing", () => {
		const now = at("2026-07-10T00:00:00.000Z");
		expect(nextWatermark(new Date("garbage"), now)).toEqual(now);
		expect(nextWatermarkIso("garbage", now)).toBe("2026-07-10T00:00:00.000Z");
		expect(nextWatermarkIso("", now)).toBe("2026-07-10T00:00:00.000Z");
		expect(nextWatermarkIso(undefined, now)).toBe("2026-07-10T00:00:00.000Z");
		expect(nextWatermarkIso(null, now)).toBe("2026-07-10T00:00:00.000Z");
	});
});
