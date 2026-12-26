import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { cents, currency } from "../../src/money/cents.js";
import type { TaxClass, TaxRate, TaxRulesStore } from "../../src/ports/tax-rules-store.js";
import {
	createRateTableCalculator,
	RATE_TABLE_CALCULATOR_ID,
} from "../../src/pricing/rate-table-calculator.js";
import type { TaxRequest, TaxResult } from "../../src/pricing/tax-calculator.js";

/**
 * The built-in `otta.rate-table` calculator over a store that lists rates in
 * the order given — the emdash store lists by id ascending (S/emdash-tax-rules-
 * store.ts), so "the last listed" is "the highest id". It pins main's
 * behaviour, including the duplicate-rate rule, rather than fixing it.
 */
function storeWith(rates: Array<Omit<TaxRate, "zoneId">>, classes: TaxClass[] = []) {
	const reads: string[] = [];
	const store = {
		async listRatesForZone(zoneId: string) {
			reads.push(`rates:${zoneId}`);
			return rates.map((r) => ({ ...r, zoneId }));
		},
		async listClasses() {
			reads.push("classes");
			return classes;
		},
	} as unknown as TaxRulesStore;
	return { store, reads };
}

function request(over: Partial<TaxRequest> = {}): TaxRequest {
	return {
		purpose: "quote",
		currency: currency("USD"),
		pricesIncludeTax: false,
		lines: [
			{
				lineId: "0",
				quantity: 2,
				unitPriceCents: cents(5000),
				amountCents: cents(10_000),
				taxClassId: "standard",
				taxStatus: "taxable",
				requiresShipping: true,
			},
			{
				lineId: "1",
				quantity: 1,
				unitPriceCents: cents(999),
				amountCents: cents(999),
				taxClassId: "reduced",
				taxStatus: "taxable",
				requiresShipping: true,
			},
		],
		shipping: { amountCents: cents(500), methodId: "m-1" },
		origin: null,
		destination: { country: "US", region: "CA", postalCode: "90001", city: "LA" },
		zoneId: "z",
		...over,
	};
}

async function calc(store: TaxRulesStore, req: TaxRequest = request()): Promise<TaxResult> {
	const res = await createRateTableCalculator(store).calculate(req);
	if (!res.ok) throw new Error("the built-in never refuses");
	return res;
}

describe("createRateTableCalculator (otta.rate-table)", () => {
	test("its id is otta.rate-table; labels are class names, rates whole bps", async () => {
		const { store } = storeWith(
			[
				{ id: "a", taxClassId: "standard", rateBps: 725, appliesToShipping: true },
				{ id: "b", taxClassId: "reduced", rateBps: 300, appliesToShipping: false },
			],
			[
				{ id: "standard", name: "Standard rate" },
				{ id: "reduced", name: "Reduced rate" },
			],
		);
		expect(createRateTableCalculator(store).id).toBe(RATE_TABLE_CALCULATOR_ID);
		expect(RATE_TABLE_CALCULATOR_ID).toBe("otta.rate-table");
		expect(await calc(store)).toEqual({
			ok: true,
			currency: "USD",
			lines: [
				{ lineId: "0", rateBps: 725, label: "Standard rate", taxCents: 725 },
				{ lineId: "1", rateBps: 300, label: "Reduced rate", taxCents: 30 },
			],
			// 500 × 7.25% = 36.25 → 36
			shipping: { rateBps: 725, label: "Standard rate", taxCents: 36 },
		});
	});

	test("a class with no rate in the zone is 0% — never a refusal", async () => {
		const { store } = storeWith([
			{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: false },
		]);
		const res = await calc(store);
		expect(res.lines[1]).toEqual({ lineId: "1", rateBps: 0, label: "reduced", taxCents: 0 });
		expect(res.shipping).toBeNull();
	});

	test("duplicate (class, zone) rates: the LAST listed wins (= highest id on emdash)", async () => {
		const { store } = storeWith([
			{ id: "a", taxClassId: "standard", rateBps: 500, appliesToShipping: false },
			{ id: "b", taxClassId: "standard", rateBps: 2000, appliesToShipping: false },
		]);
		expect((await calc(store)).lines[0]).toMatchObject({ rateBps: 2000, taxCents: 2000 });
	});

	test("two shipping-flagged rates: the last listed one's class taxes shipping", async () => {
		const { store } = storeWith([
			{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: true },
			{ id: "b", taxClassId: "reduced", rateBps: 2000, appliesToShipping: true },
		]);
		expect((await calc(store)).shipping).toEqual({
			rateBps: 2000,
			label: "reduced",
			taxCents: 100,
		});
	});

	test("no matched zone (digital-only, or no zones): no tax and no store read", async () => {
		const { store, reads } = storeWith([
			{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: true },
		]);
		const res = await calc(store, request({ zoneId: null, shipping: null, destination: null }));
		expect(res.lines.map((l) => l.taxCents)).toEqual([0, 0]);
		expect(res.shipping).toBeNull();
		expect(reads).toEqual([]);
	});

	test("no shipping line requested ⇒ no shipping tax line, even when flagged", async () => {
		const { store } = storeWith([
			{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: true },
		]);
		expect((await calc(store, request({ shipping: null }))).shipping).toBeNull();
	});

	test("a class name that is not a valid label falls back to the class id", async () => {
		const { store } = storeWith(
			[{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: false }],
			[
				{ id: "standard", name: "Bad\u0007name" },
				{ id: "reduced", name: "x".repeat(201) },
			],
		);
		expect((await calc(store)).lines.map((l) => l.label)).toEqual(["standard", "reduced"]);
	});

	describe("#478: a corrupt rateBps fails only the quotes that use its class", () => {
		const zone = [
			{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: true },
			{ id: "b", taxClassId: "zero", rateBps: 7.5, appliesToShipping: false },
		];
		const standardOnly = request().lines.slice(0, 1);

		for (const roundAtSubtotal of [false, true]) {
			for (const pricesIncludeTax of [false, true]) {
				test(`a corrupt class not in the cart does not fail the quote (roundAtSubtotal ${roundAtSubtotal}, incl ${pricesIncludeTax})`, async () => {
					const { store } = storeWith(zone);
					const res = await createRateTableCalculator(store, { roundAtSubtotal }).calculate(
						request({ lines: standardOnly, pricesIncludeTax }),
					);
					if (!res.ok) throw new Error("the built-in never refuses");
					expect(res.lines.map((l) => l.taxCents)).toEqual([pricesIncludeTax ? 909 : 1000]);
					expect(res.shipping?.taxCents).toBe(50);
				});

				test(`a line in that class still fails closed (roundAtSubtotal ${roundAtSubtotal}, incl ${pricesIncludeTax})`, async () => {
					const { store } = storeWith(zone);
					const zeroLine = { ...standardOnly[0]!, lineId: "1", taxClassId: "zero" };
					await expect(
						createRateTableCalculator(store, { roundAtSubtotal }).calculate(
							request({ lines: [...standardOnly, zeroLine], pricesIncludeTax }),
						),
					).rejects.toThrow(RangeError);
				});
			}
		}

		test("shipping taxed at that class fails closed too", async () => {
			const { store } = storeWith([
				{ id: "a", taxClassId: "standard", rateBps: 1000, appliesToShipping: false },
				{ id: "b", taxClassId: "zero", rateBps: -1, appliesToShipping: true },
			]);
			await expect(calc(store, request({ lines: standardOnly }))).rejects.toThrow(RangeError);
		});
	});
});

/**
 * Review 2a B4: a fixed shipping tax class that does not exist (never did, or was
 * deleted since) must not silently stop shipping tax. The built-in falls back to
 * "based on cart items" — the class the cart's own lines pick — which taxes
 * shipping whenever a shipping line's class has a flagged rate (ADR-0032).
 */
describe("a fixed shipping tax class that no longer exists", () => {
	test("shipping inherits the cart rate only when the fixed class is absent", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 1_000_000 }),
				fc.integer({ min: 1, max: 10_000 }),
				fc.boolean(),
				async (amount, cartBps, fixedShips) => {
					const fixedBps = 10_000 - cartBps;
					const { store } = storeWith(
						[
							{ id: "a", taxClassId: "standard", rateBps: cartBps, appliesToShipping: true },
							{ id: "b", taxClassId: "reduced", rateBps: fixedBps, appliesToShipping: fixedShips },
						],
						[
							{ id: "standard", name: "Standard" },
							{ id: "reduced", name: "Reduced" },
						],
					);
					const req = request({
						shipping: { amountCents: cents(amount), methodId: "m-1" },
					});
					for (const [taxClassId, ships, bps] of [
						["gone", true, cartBps],
						["reduced", fixedShips, fixedBps],
					] as const) {
						const res = await createRateTableCalculator(store, {
							shippingTaxClass: { kind: "fixed", taxClassId },
						}).calculate(req);
						if (!res.ok) throw new Error("the built-in never refuses");
						if (ships) {
							expect(res.shipping).toMatchObject({
								rateBps: bps,
								taxCents: Math.round((amount * bps) / 10_000),
							});
						} else {
							expect(res.shipping).toBeNull();
						}
					}
				},
			),
			{
				seed: 416_032,
				numRuns: 80,
				examples: [
					[5, 1000, false],
					[0, 10_000, true],
				],
			},
		);
	});
});
