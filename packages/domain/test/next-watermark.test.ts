import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { matchesEditWatermark, nextWatermark, nextWatermarkIso } from "../src/index.js";

// Issue #707: the edit watermark moves strictly forward, whatever the clock does.
const at = (iso: string): Date => new Date(iso);

describe("nextWatermark", () => {
	test("#707: each clock history yields the earliest strictly increasing ISO stamps", () => {
		const edge = Date.parse("2024-02-29T23:59:59.999Z");
		const ticks = [edge - 5_000, edge, edge + 1, edge + 10];
		const histories = ticks.flatMap((a) => ticks.flatMap((b) => ticks.map((c) => [a, b, c])));
		const stored = ticks.map((ms) => new Date(ms).toISOString());

		for (const prior of [null, undefined, "", "unreadable", ...stored]) {
			const seed = Date.parse(prior ?? "");
			for (const history of histories) {
				let stamp = prior;
				const readings = Number.isFinite(seed) ? [seed] : [];
				for (const tick of history) {
					readings.push(tick);
					// Each earlier reading imposes a lower bound of its own value
					// plus one millisecond per intervening write. Take their maximum
					// independently of any stamp returned by the implementation.
					const earliest = Math.max(...readings.map((ms, i) => ms + (readings.length - 1 - i)));
					const next = nextWatermarkIso(stamp, new Date(tick));
					expect(next, JSON.stringify({ prior, readings })).toBe(new Date(earliest).toISOString());
					if (readings.length > 1) expect(next > (stamp ?? "")).toBe(true);
					stamp = next;
				}
			}
		}
	});

	test("uses the earliest valid Date across both expanded-year boundaries", () => {
		for (const boundary of ["0000-01-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
			const tick = Date.parse(boundary);
			for (const priorMs of [tick - 2, tick - 1, tick, tick + 1]) {
				for (const nowMs of [tick - 2, tick - 1, tick, tick + 1]) {
					const prior = new Date(priorMs);
					const now = new Date(nowMs);
					const expected = new Date(Math.max(priorMs + 1, nowMs));
					expect(nextWatermark(prior, now)).toEqual(expected);
					expect(nextWatermarkIso(prior.toISOString(), now)).toBe(expected.toISOString());
				}
			}
		}
	});

	test("canonical tokens match legacy UTC offsets and become stale after the next write", () => {
		const milliseconds = fc.integer({
			min: Date.parse("0000-01-01T00:00:00.000Z"),
			max: Date.parse("9999-12-31T23:59:59.999Z"),
		});
		fc.assert(
			fc.property(milliseconds, fc.integer({ min: -100, max: 100 }), (ms, clockDelta) => {
				const token = new Date(ms).toISOString();
				const legacy = token.replace(/Z$/, "+00:00");
				const next = nextWatermarkIso(legacy, new Date(ms + clockDelta));
				expect(matchesEditWatermark(legacy, token)).toBe(true);
				expect(matchesEditWatermark(next, token)).toBe(false);
				expect(Date.parse(next)).toBe(ms + Math.max(1, clockDelta));
			}),
			{ numRuns: 200 },
		);
	});

	test("fails explicitly when the Date range is exhausted", () => {
		const max = at("+275760-09-13T00:00:00.000Z");
		const previous = new Date(max.getTime() - 1);
		expect(nextWatermark(previous, previous)).toEqual(max);
		expect(nextWatermarkIso(previous.toISOString(), previous)).toBe(max.toISOString());
		expect(() => nextWatermark(max, previous)).toThrow("Edit timestamp range exhausted");
		expect(() => nextWatermarkIso(max.toISOString(), previous)).toThrow(
			"Edit timestamp range exhausted",
		);
	});

	test("refuses an invalid clock even when an old stamp could be incremented", () => {
		const invalidClock = at("invalid");
		for (const prior of [null, at("2026-07-10T00:00:00.000Z"), at("unreadable")]) {
			expect(() => nextWatermark(prior, invalidClock)).toThrow("Invalid commerce clock");
		}
		for (const prior of [null, "2026-07-10T00:00:00.000Z", "unreadable"]) {
			expect(() => nextWatermarkIso(prior, invalidClock)).toThrow("Invalid commerce clock");
		}
	});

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
