import {
	cents,
	computeCouponDiscount,
	CouponCurrencyMismatchError,
	currency,
	type Coupon,
} from "@urumi.ai/otta-domain";
import fc from "fast-check";
import { describe, expect, test } from "vitest";

const USD = currency("USD");
const EUR = currency("EUR");

describe("computeCouponDiscount", () => {
	test("fixed_amount clamps at subtotal", () => {
		const c: Coupon = {
			type: "fixed_amount",
			code: "SAVE5",
			amountCents: cents(500),
			currency: USD,
		};
		expect(computeCouponDiscount(cents(1299), USD, c)).toBe(500);
		// Clamp: subtotal 300 < 500 ⇒ discount 300, not 500 (never past zero).
		expect(computeCouponDiscount(cents(300), USD, c)).toBe(300);
	});

	test("fixed_amount rejects a currency mismatch", () => {
		const c: Coupon = {
			type: "fixed_amount",
			code: "EURO",
			amountCents: cents(500),
			currency: EUR,
		};
		expect(() => computeCouponDiscount(cents(1000), USD, c)).toThrow(CouponCurrencyMismatchError);
	});

	test("a percentage coupon bound to a currency rejects another cart currency (the same error a fixed one throws); unbound applies anywhere", () => {
		const bound: Coupon = {
			type: "percentage",
			code: "TEN",
			bps: 1000,
			capCents: cents(500),
			currency: currency("JPY"),
		};
		expect(() => computeCouponDiscount(cents(10_000), USD, bound)).toThrow(
			CouponCurrencyMismatchError,
		);
		expect(computeCouponDiscount(cents(10_000), currency("JPY"), bound)).toBe(500);
		const unbound: Coupon = { type: "percentage", code: "TEN", bps: 1000, capCents: cents(500) };
		expect(computeCouponDiscount(cents(10_000), USD, unbound)).toBe(500);
	});

	test("percentage applies bps to subtotal, capped by maxDiscountCents", () => {
		// 10% (1000 bps) of $500.00 = $50.00, capped at $20.00 ⇒ 2000, not 5000.
		const capped: Coupon = { type: "percentage", code: "TEN", bps: 1000, capCents: cents(2000) };
		expect(computeCouponDiscount(cents(500_00), USD, capped)).toBe(2000);
		// Uncapped 10% of $500 = 5000.
		const uncapped: Coupon = { type: "percentage", code: "TEN", bps: 1000, capCents: null };
		expect(computeCouponDiscount(cents(500_00), USD, uncapped)).toBe(5000);
	});

	test("percentage discounts round half-up even when subtotal × bps exceeds 2^53", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2 ** 52, max: Number.MAX_SAFE_INTEGER }),
				fc.integer({ min: 2, max: 10_000 }),
				(subtotal, bps) => {
					const discount = computeCouponDiscount(cents(subtotal), USD, {
						type: "percentage",
						code: "P",
						bps,
						capCents: null,
					});
					const error = BigInt(discount) * 10_000n - BigInt(subtotal) * BigInt(bps);
					return -5000n < error && error <= 5000n;
				},
			),
		);
	});

	test("discount is always within [0, subtotal] (property)", () => {
		const couponArb: fc.Arbitrary<Coupon> = fc.oneof(
			fc.record({
				type: fc.constant("fixed_amount" as const),
				code: fc.constant("F"),
				amountCents: fc.integer({ min: 0, max: 100_000_00 }).map((n) => cents(n)),
				currency: fc.constant(USD),
			}),
			fc.record({
				type: fc.constant("percentage" as const),
				code: fc.constant("P"),
				bps: fc.integer({ min: 0, max: 10_000 }),
				capCents: fc.option(
					fc.integer({ min: 0, max: 100_000_00 }).map((n) => cents(n)),
					{
						nil: null,
					},
				),
			}),
		);
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 100_000_00 }), couponArb, (subtotal, coupon) => {
				const d = computeCouponDiscount(cents(subtotal), USD, coupon);
				expect(Number.isSafeInteger(d)).toBe(true);
				expect(d).toBeGreaterThanOrEqual(0);
				expect(d).toBeLessThanOrEqual(subtotal);
			}),
			{ numRuns: 2000 },
		);
	});
});
