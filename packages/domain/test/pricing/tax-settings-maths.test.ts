import fc from "fast-check";
import { shopDisplayPrices, validateTaxResult } from "@urumi.ai/otta-domain";
import { describe, expect, test } from "vitest";
import { cents, currency } from "../../src/money/cents.js";
import {
	applyRateTable,
	inheritShippingTaxClass,
	rateTableOf,
} from "../../src/pricing/rate-table-calculator.js";
import { mulDivRoundHalfDownAny, mulDivRoundHalfUpAny } from "../../src/pricing/round.js";
import type { TaxRequest, TaxRequestLine } from "../../src/pricing/tax-calculator.js";
import type { TaxRate } from "../../src/ports/tax-rules-store.js";

/**
 * PR 2a maths (SPEC §4, ADR-0032): prices entered with tax, rounding at
 * subtotal, and WooCommerce's "shipping tax class based on cart items" rule.
 * Shipping costs are ALWAYS entered without tax (woo-facts-verified Q1).
 */
const USD = currency("USD");

function line(
	lineId: string,
	amount: number,
	taxClassId = "standard",
	over: Partial<TaxRequestLine> = {},
): TaxRequestLine {
	return {
		lineId,
		quantity: 1,
		unitPriceCents: cents(amount),
		amountCents: cents(amount),
		taxClassId,
		taxStatus: "taxable",
		requiresShipping: true,
		...over,
	};
}

function request(over: Partial<TaxRequest> = {}): TaxRequest {
	return {
		purpose: "quote",
		currency: USD,
		pricesIncludeTax: false,
		lines: [line("0", 1000)],
		shipping: null,
		origin: null,
		destination: null,
		zoneId: "z",
		...over,
	};
}

function rate(taxClassId: string, rateBps: number, appliesToShipping = false, id = taxClassId) {
	return { id, taxClassId, zoneId: "z", rateBps, appliesToShipping } satisfies TaxRate;
}

const NO_LABELS = new Map<string, string>();

describe("mulDivRoundHalfUpAny — half-up with any positive denominator", () => {
	test("half down rounds an exact half down, and everything else to nearest", () => {
		expect(mulDivRoundHalfDownAny(999, 2000, 12_000)).toBe(166); // 166.5
		expect(mulDivRoundHalfDownAny(1, 1, 2)).toBe(0);
		expect(mulDivRoundHalfDownAny(2, 1, 3)).toBe(1);
		expect(mulDivRoundHalfDownAny(0, 1, 3)).toBe(0);
	});

	test("odd denominators round half up", () => {
		expect(mulDivRoundHalfUpAny(1200, 2000, 12_000)).toBe(200);
		expect(mulDivRoundHalfUpAny(999, 725, 10_725)).toBe(68); // 67.53
		expect(mulDivRoundHalfUpAny(1, 1, 2)).toBe(1); // exactly .5 → up
		expect(mulDivRoundHalfUpAny(1, 1, 3)).toBe(0); // .33 → down
		expect(mulDivRoundHalfUpAny(2, 1, 3)).toBe(1); // .67 → up
	});
	test("refuses negative or non-integer input", () => {
		expect(() => mulDivRoundHalfUpAny(-1, 1, 3)).toThrow(RangeError);
		expect(() => mulDivRoundHalfUpAny(1, 1.5, 3)).toThrow(RangeError);
		expect(() => mulDivRoundHalfUpAny(1, 1, 0)).toThrow(RangeError);
	});
});

// A line-by-line rational oracle, independent of the calculator's grouping,
// apportionment and common denominator. Include products above 2^53.
test("subtotal tax rounds the exact sum once and agrees with the cart display (#425, #478)", () => {
	const item = fc.record({
		amount: fc.integer({ min: 0, max: 5_000_000_000_000 }),
		taxClassId: fc.constantFrom("a", "b"),
		taxStatus: fc.constantFrom("taxable" as const, "none" as const, "shipping_only" as const),
	});
	const ppm = fc.integer({ min: 0, max: 10_000_000 });
	fc.assert(
		fc.property(
			fc.array(item, { minLength: 1, maxLength: 10 }),
			ppm,
			ppm,
			fc.boolean(),
			(items, a, b, inclusive) => {
				const rates = { a, b };
				const table = rateTableOf(
					Object.entries(rates).map(([id, value]) => ({
						...rate(id, Math.floor((value + 50) / 100)),
						ratePpm: value,
					})),
				);
				const lines = items.map(({ amount, taxClassId, taxStatus }, i) =>
					line(String(i), amount, taxClassId, { taxStatus }),
				);
				const req = request({ lines, pricesIncludeTax: inclusive });
				const answer = applyRateTable(req, table, NO_LABELS, { roundAtSubtotal: true });
				expect(
					validateTaxResult(
						req,
						{ ...answer, lines: answer.lines.toReversed() },
						{ boundTaxToAmount: false },
					),
				).toEqual(answer);
				let num = 0n,
					den = 1n;
				for (const { amount, taxClassId, taxStatus } of items) {
					if (taxStatus !== "taxable") continue;
					const r = BigInt(taxClassId === "a" ? a : b);
					const d = 1_000_000n + (inclusive ? r : 0n);
					num = num * d + den * BigInt(amount) * r;
					den *= d;
				}
				const total = answer.lines.reduce((sum, l) => sum + BigInt(l.taxCents), 0n);
				// Error in (−½, ½] for half-up, [−½, ½) for half-down.
				const twiceError = 2n * (total * den - num);
				expect(
					inclusive
						? -den <= twiceError && twiceError < den
						: -den < twiceError && twiceError <= den,
				).toBe(true);
				const display = shopDisplayPrices(
					{
						mode: inclusive ? "excl" : "incl",
						pricesIncludeTax: inclusive,
						roundAtSubtotal: true,
						ratesByClass: Object.fromEntries(table.ratesByClass),
						ratesPpmByClass: rates,
					},
					lines.map((l) => ({ ...l, currency: USD })),
				);
				expect(display).toEqual(
					answer.lines.map(
						({ taxCents }, i) => (lines[i]?.amountCents ?? 0) + (inclusive ? -taxCents : taxCents),
					),
				);
			},
		),
		{ numRuns: 300 },
	);
});

test("subtotal tax retains half cents when individually safe amounts sum past the safe limit", () => {
	const pivot = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
	const table = rateTableOf([rate("standard", 5000)]);
	fc.assert(
		fc.property(fc.bigInt({ min: 2n, max: pivot - 2n }), fc.boolean(), (first, reverse) => {
			const amounts = [Number(first), Number(pivot - first)];
			const lines = (reverse ? amounts.toReversed() : amounts).map((amount, i) =>
				line(String(i), amount),
			);
			const result = applyRateTable(request({ lines }), table, NO_LABELS, {
				roundAtSubtotal: true,
			});
			const charged = result.lines.reduce((sum, row) => sum + BigInt(row.taxCents), 0n);
			expect(charged).toBe((pivot + 1n) / 2n);
		}),
		{ numRuns: 200 },
	);
});

test("a corrupt effective rate only fails quotes that tax its class (#478)", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 500_000 }),
			fc.constantFrom(-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53),
			fc.boolean(),
			fc.boolean(),
			(amount, corruptBps, inclusive, roundAtSubtotal) => {
				const valid = rate("standard", 1250);
				const corrupt = rate("legacy", corruptBps, true);
				const req = request({
					pricesIncludeTax: inclusive,
					lines: [line("0", amount), line("1", amount, "legacy", { taxStatus: "shipping_only" })],
				});
				const options = { roundAtSubtotal };
				const table = rateTableOf([valid, corrupt]);
				expect(applyRateTable(req, table, NO_LABELS, options)).toEqual(
					applyRateTable(req, rateTableOf([valid]), NO_LABELS, options),
				);
				const taxable = { ...req, lines: [...req.lines, line("2", amount, "legacy")] };
				expect(() => applyRateTable(taxable, table, NO_LABELS, options)).toThrow(RangeError);
			},
		),
		{ numRuns: 200 },
	);
});

test("inherited shipping class is the minimum eligible name and id in any listing order", () => {
	// Pre-ranked names pin case and accent ties without reusing nameSortKey.
	const label = fc.constantFrom("Café", "CAFE", "Cafe\u0301", "Food", "wine", "Йога");
	fc.assert(
		fc.property(fc.array(label, { minLength: 2, maxLength: 20 }), (labels) => {
			const entries = labels.map((name, i) => [String(i), name] as const);
			const names = new Map([...entries, ["absent", "AAA"], ["digital", "BBB"], ["exempt", "CCC"]]);
			const lines = entries.map(([id]) => line(id, 1, id, { taxStatus: "shipping_only" }));
			lines.push(
				line("d", 1, "digital", { requiresShipping: false }),
				line("e", 1, "exempt", { taxStatus: "none" }),
			);
			const expected = entries
				.map(([id, name]) => [name.startsWith("C") ? "cafe" : name.toLowerCase(), id])
				.toSorted()[0]?.[1];
			expect(inheritShippingTaxClass(lines, names)).toBe(expected);
			expect(inheritShippingTaxClass(lines.toReversed(), new Map([...names].toReversed()))).toBe(
				expected,
			);
		}),
	);
});

describe("SPEC §4 worked examples", () => {
	test("1. inclusive 20%: G=1200 → tax 200, net 1000", () => {
		const r = applyRateTable(
			request({ pricesIncludeTax: true, lines: [line("0", 1200)] }),
			rateTableOf([rate("standard", 2000)]),
			NO_LABELS,
		);
		expect(r.lines[0]?.taxCents).toBe(200);
	});

	test("2. inclusive 7.25%: G=999 → 67.53 → tax 68, net 931", () => {
		const r = applyRateTable(
			request({ pricesIncludeTax: true, lines: [line("0", 999)] }),
			rateTableOf([rate("standard", 725)]),
			NO_LABELS,
		);
		expect(r.lines[0]?.taxCents).toBe(68);
	});

	test("3. exclusive 7.25%, three lines of 199: per line 42; at subtotal 43 allocated 15/14/14", () => {
		const lines = [line("0", 199), line("1", 199), line("2", 199)];
		const table = rateTableOf([rate("standard", 725)]);
		const perLine = applyRateTable(request({ lines }), table, NO_LABELS);
		expect(perLine.lines.map((l) => l.taxCents)).toEqual([14, 14, 14]);
		const atSubtotal = applyRateTable(request({ lines }), table, NO_LABELS, {
			roundAtSubtotal: true,
		});
		expect(atSubtotal.lines.map((l) => l.taxCents)).toEqual([15, 14, 14]);
	});

	test("rounding at subtotal also applies to inclusive prices, per class", () => {
		const lines = [line("0", 199), line("1", 199), line("2", 199)];
		const table = rateTableOf([rate("standard", 725)]);
		// per line: 199·725/10725 = 13.45 → 13 each = 39; at subtotal 597·725/10725 = 40.36 → 40
		const perLine = applyRateTable(request({ lines, pricesIncludeTax: true }), table, NO_LABELS);
		expect(perLine.lines.map((l) => l.taxCents)).toEqual([13, 13, 13]);
		const atSubtotal = applyRateTable(
			request({ lines, pricesIncludeTax: true }),
			table,
			NO_LABELS,
			{
				roundAtSubtotal: true,
			},
		);
		expect(atSubtotal.lines.map((l) => l.taxCents)).toEqual([14, 13, 13]);
	});

	test("rounding at subtotal groups by class: each class is rounded on its own sum", () => {
		const lines = [line("0", 199), line("1", 199, "reduced"), line("2", 199)];
		const table = rateTableOf([rate("standard", 725), rate("reduced", 500)]);
		const r = applyRateTable(request({ lines }), table, NO_LABELS, { roundAtSubtotal: true });
		// standard: 398·725/10000 = 28.855 → 29 → 15/14; reduced: 9.95 → 10
		expect(r.lines.map((l) => l.taxCents)).toEqual([15, 10, 14]);
	});

	test("at subtotal the classes are rounded ONCE together, as WooCommerce does (1.4 + 1.4 → 3, not 2)", () => {
		const lines = [line("0", 14, "a"), line("1", 28, "b")];
		const table = rateTableOf([rate("a", 1000), rate("b", 500)]);
		const r = applyRateTable(request({ lines }), table, NO_LABELS, { roundAtSubtotal: true });
		expect(r.lines.map((l) => l.taxCents)).toEqual([2, 1]);
	});

	test("prices with tax round an exact half DOWN (WooCommerce IN-02: 999 at 20% → 166, net 833)", () => {
		const r = applyRateTable(
			request({ pricesIncludeTax: true, lines: [line("0", 999)] }),
			rateTableOf([rate("standard", 2000)]),
			NO_LABELS,
		);
		expect(r.lines[0]?.taxCents).toBe(166);
	});

	test("4. inclusive 20% with a 10% coupon: discounted G=1080 → tax 180", () => {
		const r = applyRateTable(
			request({
				pricesIncludeTax: true,
				lines: [line("0", 1080, "standard", { unitPriceCents: cents(1200) })],
			}),
			rateTableOf([rate("standard", 2000)]),
			NO_LABELS,
		);
		expect(r.lines[0]?.taxCents).toBe(180);
	});

	test("5. inclusive 20%, shipping 500 taxable at 20%: shipping is EXCLUSIVE → +100", () => {
		const r = applyRateTable(
			request({
				pricesIncludeTax: true,
				lines: [line("0", 1200)],
				shipping: { amountCents: cents(500), methodId: "m" },
			}),
			rateTableOf([rate("standard", 2000, true)]),
			NO_LABELS,
		);
		expect(r.lines[0]?.taxCents).toBe(200);
		expect(r.shipping?.taxCents).toBe(100);
	});
});

describe("shipping tax class — WooCommerce 'based on cart items' (woo-facts-verified Q2)", () => {
	const names = new Map([
		["reduced", "Reduced rate"],
		["books", "Books"],
		["zero", "Zero rate"],
		["standard", "Standard"],
	]);

	test("no taxable line that ships → no shipping tax class (null)", () => {
		expect(inheritShippingTaxClass([], names)).toBeNull();
		expect(
			inheritShippingTaxClass([line("0", 1, "reduced", { requiresShipping: false })], names),
		).toBeNull();
		expect(inheritShippingTaxClass([line("0", 1, "reduced", { taxStatus: "none" })], names)).toBe(
			null,
		);
	});

	test("any line in the standard class → standard", () => {
		expect(
			inheritShippingTaxClass([line("0", 1, "reduced"), line("1", 1, "standard")], names),
		).toBe("standard");
	});

	test("exactly one class → that class", () => {
		expect(inheritShippingTaxClass([line("0", 1, "reduced"), line("1", 1, "reduced")], names)).toBe(
			"reduced",
		);
	});

	test("several classes → the first by class NAME (WooCommerce's ORDER BY name)", () => {
		// Names: "Books" < "Reduced rate" < "Zero rate" — not id order (books < reduced < zero
		// happens to agree, so use ids whose order differs from their names).
		const byName = new Map([
			["a-zero", "Zero rate"],
			["b-reduced", "Reduced rate"],
		]);
		expect(
			inheritShippingTaxClass([line("0", 1, "a-zero"), line("1", 1, "b-reduced")], byName),
		).toBe("b-reduced");
	});

	test("a class the store does not declare is skipped; with none declared → standard", () => {
		const lines = [line("0", 1, "deleted"), line("1", 1, "zero"), line("2", 1, "gone")];
		const declared = new Map([["zero", "Zero rate"]]);
		expect(inheritShippingTaxClass(lines, declared)).toBe("zero");
		expect(inheritShippingTaxClass(lines, new Map())).toBe("standard");
	});

	// Review 2a A m1: WooCommerce's `ORDER BY name` runs under MySQL's default
	// collation, which compares case-insensitively — so "beer" sorts before "Wine",
	// where a code-unit compare puts every capital first.
	test("several classes → the first by name, compared case-insensitively", () => {
		const mixed = new Map([
			["c-wine", "Wine"],
			["c-beer", "beer"],
		]);
		expect(inheritShippingTaxClass([line("0", 1, "c-wine"), line("1", 1, "c-beer")], mixed)).toBe(
			"c-beer",
		);
	});

	test("names equal but for case → the lower id, whatever the insertion order", () => {
		const tie = new Map([
			["z-two", "BOOKS"],
			["a-one", "books"],
		]);
		const lines = [line("0", 1, "z-two"), line("1", 1, "a-one")];
		expect(inheritShippingTaxClass(lines, tie)).toBe("a-one");
		expect(inheritShippingTaxClass(lines, new Map([...tie].toReversed()))).toBe("a-one");
	});

	test('names compare accent-insensitively: "Éco" sorts with "Eco", before "Food"', () => {
		const accented = new Map([
			["z-food", "Food"],
			["a-eco", "Éco"],
		]);
		const lines = [line("0", 1, "z-food"), line("1", 1, "a-eco")];
		expect(inheritShippingTaxClass(lines, accented)).toBe("a-eco");
		// "Éclair" vs "Eclat": base letters decide (i < t), not the accent code point.
		const second = new Map([
			["z-eclat", "Eclat"],
			["a-eclair", "Éclair"],
		]);
		expect(
			inheritShippingTaxClass([line("0", 1, "z-eclat"), line("1", 1, "a-eclair")], second),
		).toBe("a-eclair");
	});

	test("names equal ignoring accent and case → deterministic whatever the insertion order", () => {
		const tie = new Map([
			["z-two", "Cafe"],
			["a-one", "Café"],
		]);
		const lines = [line("0", 1, "z-two"), line("1", 1, "a-one")];
		const first = inheritShippingTaxClass(lines, tie);
		expect(inheritShippingTaxClass(lines, new Map([...tie].toReversed()))).toBe(first);
		// The lower id breaks the tie (as for names equal but for case).
		expect(first).toBe("a-one");
	});

	test("plain ASCII order is unchanged: punctuation, digits and letters compare by code unit", () => {
		// Old comparator: lower-case, then code unit. "-" (0x2d) < "_" (0x5f); "1" (0x31) < "_".
		const pick = (x: string, y: string): string =>
			inheritShippingTaxClass(
				[line("0", 1, "z-x"), line("1", 1, "a-y")],
				new Map([
					["z-x", x],
					["a-y", y],
				]),
			) as string;
		expect(pick("Reduced_rate", "Reduced-rate")).toBe("a-y");
		expect(pick("Reduced-rate", "Reduced_rate")).toBe("z-x");
		expect(pick("Tax_A", "Tax1")).toBe("a-y");
		expect(pick("Tax1", "Tax_A")).toBe("z-x");
		expect(pick("a~", "a0")).toBe("a-y");
	});

	test("non-Latin scripts keep their code-unit order: Devanagari vowel signs are not stripped", () => {
		// U+0915 U+0930 "कर" vs U+0915 U+093E U+0930 "कार": the vowel sign U+093E is a
		// mark (\p{M}) but not a Latin accent, so "कर" (0930 < 093E) still sorts first.
		const pick = (x: string, y: string): string =>
			inheritShippingTaxClass(
				[line("0", 1, "z-x"), line("1", 1, "a-y")],
				new Map([
					["z-x", x],
					["a-y", y],
				]),
			) as string;
		expect(pick("\u0915\u093E\u0930", "\u0915\u0930")).toBe("a-y");
		expect(pick("\u0915\u0930", "\u0915\u093E\u0930")).toBe("z-x");
	});

	test("non-Latin letters that share Latin's combining range keep their order: Cyrillic й, Greek tonos, Devanagari nukta", () => {
		const pick = (x: string, y: string): string =>
			inheritShippingTaxClass(
				[line("0", 1, "z-x"), line("1", 1, "a-y")],
				new Map([
					["z-x", x],
					["a-y", y],
				]),
			) as string;
		// "й" (U+0439) sorts after "и" (U+0438), as before; it is not folded into "и".
		expect(pick("\u0439", "\u0438")).toBe("a-y");
		expect(pick("\u0438", "\u0439")).toBe("z-x");
		// Greek "ά" (U+03AC) sorts before "α" (U+03B1), as before; tonos is not stripped.
		expect(pick("\u03B1", "\u03AC")).toBe("a-y");
		expect(pick("\u03AC", "\u03B1")).toBe("z-x");
		// Devanagari "ख़" (U+0959) sorts after "ख" + nukta (U+0916 U+093C), as before;
		// it is not decomposed.
		expect(pick("\u0959", "\u0916\u093C")).toBe("a-y");
		expect(pick("\u0916\u093C", "\u0959")).toBe("z-x");
	});

	test("several classes none of which is declared → standard (WooCommerce's fallback)", () => {
		expect(inheritShippingTaxClass([line("0", 1, "x"), line("1", 1, "y")], new Map())).toBe(
			"standard",
		);
	});

	test("a shipping-only line still counts; a digital line does not", () => {
		expect(
			inheritShippingTaxClass(
				[
					line("0", 1, "standard", { requiresShipping: false }),
					line("1", 1, "reduced", { taxStatus: "shipping_only" }),
				],
				names,
			),
		).toBe("reduced");
	});
});

describe("shipping tax under each shipping-class setting", () => {
	// The INR golden's rates, but with BOTH lines physical (in the golden the standard
	// line is digital, so "based on cart items" also picks gst18 there): gst18 at 18%
	// applies to shipping, standard at 5% does not.
	const table = rateTableOf([rate("gst18", 1800, true), rate("standard", 500, false, "std")]);
	const lines = [line("0", 49_900, "gst18"), line("1", 39_800, "standard")];
	const req = request({ lines, shipping: { amountCents: cents(4900), methodId: "m" } });

	test("legacy (today): the last shipping-flagged rate's class → 882", () => {
		expect(applyRateTable(req, table, NO_LABELS).shipping?.taxCents).toBe(882);
		expect(
			applyRateTable(req, table, NO_LABELS, { shippingTaxClass: { kind: "legacy" } }).shipping
				?.taxCents,
		).toBe(882);
	});

	test("inherit: a standard line picks standard, whose rate does not apply to shipping → untaxed", () => {
		const r = applyRateTable(req, table, NO_LABELS, { shippingTaxClass: { kind: "inherit" } });
		expect(r.shipping).toBeNull();
	});

	test("inherit: a single-class cart taxes shipping at that class's flagged rate", () => {
		const r = applyRateTable(
			request({ ...req, lines: [lines[0] as TaxRequestLine] }),
			table,
			NO_LABELS,
			{
				shippingTaxClass: { kind: "inherit" },
			},
		);
		expect(r.shipping?.taxCents).toBe(882);
	});

	test("inherit: nothing ships → no shipping tax", () => {
		const r = applyRateTable(
			request({
				...req,
				lines: [line("0", 49_900, "gst18", { requiresShipping: false })],
			}),
			table,
			NO_LABELS,
			{ shippingTaxClass: { kind: "inherit" } },
		);
		expect(r.shipping).toBeNull();
	});

	test("fixed class: that class's flagged rate, or untaxed when its rate is not flagged", () => {
		expect(
			applyRateTable(req, table, NO_LABELS, {
				shippingTaxClass: { kind: "fixed", taxClassId: "gst18" },
			}).shipping?.taxCents,
		).toBe(882);
		expect(
			applyRateTable(req, table, NO_LABELS, {
				shippingTaxClass: { kind: "fixed", taxClassId: "standard" },
			}).shipping,
		).toBeNull();
	});

	test("the shipping tax is computed on the cost as entered, never as tax-inclusive", () => {
		const r = applyRateTable({ ...req, pricesIncludeTax: true }, table, NO_LABELS);
		expect(r.shipping?.taxCents).toBe(882);
	});
});
