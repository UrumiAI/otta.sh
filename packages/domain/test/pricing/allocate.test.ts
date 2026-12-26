import { allocateCents, cents } from "@urumi.ai/otta-domain";
import fc from "fast-check";
import { describe, expect, test } from "vitest";

describe("allocateCents", () => {
	test("assigns remainder cents to largest-remainder buckets, ties broken by input order", () => {
		// 100 / 3: each floor(33.33) = 33, leftover 1 cent to the first bucket (tie → index 0).
		expect(allocateCents(cents(100), [1, 1, 1])).toEqual([34, 33, 33]);
		// Weighted: 10 across weights [1,3] → floor 2.5→2, 7.5→7, leftover 1 → larger frac (0.5 vs 0.5 tie → index 0).
		expect(allocateCents(cents(10), [1, 3])).toEqual([3, 7]);
		// Zero total is all zeros.
		expect(allocateCents(cents(0), [5, 3, 2])).toEqual([0, 0, 0]);
		// All-zero weights ⇒ equal split, round-robin by index.
		expect(allocateCents(cents(5), [0, 0])).toEqual([3, 2]);
	});

	test("sum of allocated buckets equals total, for arbitrary total and weights (property)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 100_000_00 }),
				fc.array(fc.integer({ min: 0, max: 50_000_00 }), { minLength: 1, maxLength: 20 }),
				(total, weights) => {
					const out = allocateCents(cents(total), weights);
					expect(out).toHaveLength(weights.length);
					// Exact reconciliation — the whole point.
					expect(out.reduce((a, b) => a + b, 0)).toBe(total);
					// Every share is a non-negative safe integer.
					for (const c of out) {
						expect(Number.isSafeInteger(c)).toBe(true);
						expect(c).toBeGreaterThanOrEqual(0);
					}
				},
			),
			{ numRuns: 2000 },
		);
	});

	test("large products exceed 2^53 and each bucket gets its exact quota, rounded down or up", () => {
		// The old bounds (10M × 5M) never reached 2^53. Here even the
		// smallest product exceeds it, and the weights' sum can too.
		const large = fc.integer({ min: 100_000_000, max: Number.MAX_SAFE_INTEGER });
		fc.assert(
			fc.property(large, fc.array(large, { minLength: 2, maxLength: 20 }), (total, weights) => {
				const out = allocateCents(cents(total), weights);
				expect(out.reduce((a, b) => a + b, 0)).toBe(total);
				const sum = weights.reduce((s, w) => s + BigInt(w), 0n);
				return weights.every((w, i) => {
					const error = BigInt(out[i]!) * sum - BigInt(w) * BigInt(total);
					return -sum < error && error < sum;
				});
			}),
			{ numRuns: 2000 },
		);
	});

	test("undiscounted lines receive their own amount, including zero-weight lines", () => {
		fc.assert(
			fc.property(fc.array(fc.nat()), (weights) => {
				const total = cents(weights.reduce((a, b) => a + b, 0));
				expect(allocateCents(total, weights)).toEqual(weights);
			}),
		);
		expect(allocateCents(cents(1), [-0, 1])).toEqual([0, 1]);
		expect(() => allocateCents(cents(0), [-1, 1])).toThrow(RangeError);
	});

	test("large allocations award the last remainder cent to the first tied bucket", () => {
		fc.assert(
			fc.property(
				fc.shuffledSubarray([1, 2, 3, 6], { minLength: 4, maxLength: 4 }),
				fc.integer({ min: 8, max: 15 }),
				fc.integer({ min: 100_000_000_000_000, max: 130_000_000_000_000 }),
				fc.integer({ min: 2 ** 52, max: Number.MAX_SAFE_INTEGER }),
				(shares, padding, scale, nearTotal) => {
					const units = shares.map((share) => share + 4 * padding);
					const period = units.reduce((sum, weight) => sum + weight, 0);
					// A quarter-period offset gives residuals .25, .50, .75 and .50.
					// Two cents remain, so exactly one of the tied buckets rounds up.
					const total = nearTotal - (nearTotal % period) - period + period / 4;
					const weights = units.map((weight) => weight * scale);
					const weightSum = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
					const numerators = weights.map((weight) => BigInt(total) * BigInt(weight));
					const residuals = numerators.map((numerator) => numerator % weightSum);
					const expected = residuals.map((residual, index) => {
						const rank = residuals.filter(
							(other, i) => other > residual || (other === residual && i < index),
						).length;
						return Number(numerators[index]! / weightSum) + (rank < 2 ? 1 : 0);
					});

					const actual = allocateCents(cents(total), weights);
					expect(actual).toEqual(expected);
					expect(actual.reduce((sum, share) => sum + BigInt(share), 0n)).toBe(BigInt(total));
					for (const [index, share] of actual.entries()) {
						const error = BigInt(share) * weightSum - numerators[index]!;
						expect(-weightSum < error && error < weightSum).toBe(true);
					}
				},
			),
			{ seed: 26008, numRuns: 200 },
		);
	});
});
