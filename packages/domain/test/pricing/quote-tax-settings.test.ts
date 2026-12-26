import { RecordingLogger } from "../../src/testing/recording-logger.js";
import fc from "fast-check";
import { beforeEach, describe, expect, test } from "vitest";
import { cents, currency } from "../../src/money/cents.js";
import { idempotencyKey } from "../../src/money/ids.js";
import { computeQuote, type QuoteCommand, type QuoteDeps } from "../../src/pricing/quote.js";
import type { TaxCalculator, TaxRequest } from "../../src/pricing/tax-calculator.js";
import {
	LEGACY_TAX_SETTINGS,
	NEW_STORE_TAX_SETTINGS,
	TAX_DISABLED_CALCULATOR_ID,
	type TaxSettings,
} from "../../src/pricing/tax-settings.js";
import { CountingIdGen, FixedClock } from "../../src/testing/deterministic.js";
import { InMemoryCouponStore } from "../../src/testing/in-memory-coupon-store.js";
import { InMemorySettingsStore } from "../../src/testing/in-memory-settings-store.js";
import { InMemoryShippingRulesStore } from "../../src/testing/in-memory-shipping-rules-store.js";
import { InMemoryTaxRulesStore } from "../../src/testing/in-memory-tax-rules-store.js";

/**
 * PR 2a: the `tax` settings block drives `computeQuote` (SPEC §4, DECISIONS 4–5).
 * Everything still flows through the ONE calculator call; these cases pin what
 * the settings change around it.
 */
const USD = currency("USD");
let deps: QuoteDeps;
let logger: RecordingLogger;
let taxRules: InMemoryTaxRulesStore;
let settings: InMemorySettingsStore;
let couponStore: InMemoryCouponStore;
let seq = 0;

beforeEach(async () => {
	const clock = new FixedClock(new Date("2026-07-10T00:00:00.000Z"));
	const shippingRules = new InMemoryShippingRulesStore();
	taxRules = new InMemoryTaxRulesStore();
	settings = new InMemorySettingsStore();
	couponStore = new InMemoryCouponStore({ idGen: new CountingIdGen("red"), clock });
	logger = new RecordingLogger();
	deps = { shippingRules, taxRules, couponStore, clock, logger, settings };
	// Two zones: the US (where the shop is) and the UK.
	await shippingRules.createZone({ id: "z-us", name: "US", regions: ["US"] });
	await shippingRules.createZone({ id: "z-gb", name: "UK", regions: ["GB"] });
	for (const z of ["z-us", "z-gb"]) {
		await shippingRules.createMethod({ id: `m-${z}`, zoneId: z, name: "Flat", type: "flat_rate" });
		await shippingRules.createRate({
			methodId: `m-${z}`,
			currency: USD,
			amountCents: cents(500),
			minSubtotalCents: null,
		});
	}
	await taxRules.createClass({ id: "standard", name: "Sales tax" });
	await taxRules.createRate({
		id: "t-us",
		taxClassId: "standard",
		zoneId: "z-us",
		rateBps: 1000,
		appliesToShipping: true,
	});
	await taxRules.createRate({
		id: "t-gb",
		taxClassId: "standard",
		zoneId: "z-gb",
		rateBps: 2000,
		appliesToShipping: true,
	});
});

async function save(tax: TaxSettings): Promise<void> {
	await settings.update({ tax }, idempotencyKey(`k-${seq++}`));
}

const physical: QuoteCommand = {
	currency: USD,
	lines: [{ unitPriceCents: cents(1200), qty: 1, taxClassId: "standard", requiresShipping: true }],
	requiresShipping: true,
	destination: { country: "GB", region: null },
	methodId: "m-z-gb",
};

const digital: QuoteCommand = {
	currency: USD,
	lines: [{ unitPriceCents: cents(1000), qty: 1, taxClassId: "standard", requiresShipping: false }],
	requiresShipping: false,
};

function spy(): TaxCalculator & { seen: TaxRequest[] } {
	const seen: TaxRequest[] = [];
	return {
		id: "acme.tax",
		seen,
		async calculate(req) {
			seen.push(req);
			return {
				ok: true,
				currency: req.currency,
				lines: req.lines.map((l) => ({
					lineId: l.lineId,
					rateBps: 0,
					label: "X",
					taxCents: cents(0),
				})),
				shipping: null,
			};
		},
	};
}

describe("the upgrade rule (no saved tax settings)", () => {
	test("rates exist ⇒ tax stays ON with the legacy shipping class (today's maths)", async () => {
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.taxSettings).toEqual(LEGACY_TAX_SETTINGS);
		expect(q.breakdown.taxCents).toBe(240 + 100);
	});

	test("no rates and no outside calculator ⇒ the new-store defaults: tax OFF", async () => {
		const empty = new InMemoryTaxRulesStore();
		const q = await computeQuote({ ...deps, taxRules: empty }, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.taxSettings).toEqual(NEW_STORE_TAX_SETTINGS);
		expect(q.breakdown.taxCents).toBe(0);
		expect(q.tax.calculatorId).toBe(TAX_DISABLED_CALCULATOR_ID);
	});

	test("no rates but an outside calculator registered ⇒ tax stays ON and the calculator is asked", async () => {
		// The calculator replaces the rate table, so such a store has no rates; it
		// charged tax before ADR-0032 and must keep charging it with nothing saved.
		const empty = new InMemoryTaxRulesStore();
		const seen: TaxRequest[] = [];
		const calc: TaxCalculator = {
			id: "acme.tax",
			async calculate(req) {
				seen.push(req);
				return {
					ok: true,
					currency: req.currency,
					lines: req.lines.map((l) => ({
						lineId: l.lineId,
						rateBps: 1000,
						label: "VAT",
						taxCents: cents(120),
					})),
					shipping: null,
				};
			},
		};
		const q = await computeQuote({ ...deps, taxRules: empty, taxCalculator: calc }, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.taxSettings).toEqual(LEGACY_TAX_SETTINGS);
		expect(seen.map((r) => r.purpose)).toEqual(["quote"]);
		expect(q.tax.calculatorId).toBe("acme.tax");
		expect(q.breakdown.taxCents).toBe(120);
	});

	test("an outside calculator does not override saved options that switch tax off", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS });
		const calc = spy();
		const q = await computeQuote({ ...deps, taxCalculator: calc }, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(calc.seen).toHaveLength(0);
		expect(q.tax.calculatorId).toBe(TAX_DISABLED_CALCULATOR_ID);
	});

	test("no settings store wired (pure callers) behaves as 'nothing saved'", async () => {
		const { settings: _omit, ...bare } = deps;
		const q = await computeQuote(bare, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(340);
	});
});

describe("tax on/off", () => {
	test("disabled ⇒ zero tax, the outside calculator is never asked, prices are never tax-inclusive", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, pricesIncludeTax: true });
		const calc = spy();
		const q = await computeQuote({ ...deps, taxCalculator: calc }, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(calc.seen).toHaveLength(0);
		expect(q.breakdown.taxCents).toBe(0);
		expect(q.breakdown.totalCents).toBe(1200 + 500);
		expect(q.tax.pricesIncludeTax).toBe(false);
		expect(q.tax.result.lines).toEqual([{ lineId: "0", rateBps: 0, label: "Tax", taxCents: 0 }]);
	});

	test("enabled with the new-store defaults taxes at the shipping address", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true });
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(240 + 100);
	});
});

describe("prices entered with tax", () => {
	test("inclusive 20%: the buyer pays the entered gross; shipping tax is added (example 5)", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, pricesIncludeTax: true });
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(200 + 100);
		expect(q.breakdown.totalCents).toBe(1200 + 500 + 100);
		expect(q.tax.pricesIncludeTax).toBe(true);
	});

	test("inclusive 20% with a 10% coupon: discounted gross 1080 → tax 180 (example 4)", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, pricesIncludeTax: true });
		await couponStore.create({
			id: "c-ten",
			code: "TEN",
			type: "percentage",
			rateBps: 1000,
			amountCents: null,
			capCents: null,
			currency: null,
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: null,
			maxUses: null,
			maxUsesPerCustomer: null,
		});
		const q = await computeQuote(deps, { ...physical, couponCode: "TEN" });
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.lineBreakdown[0]?.taxCents).toBe(180);
		expect(q.breakdown.totalCents).toBe(1080 + 500 + 100);
	});

	test("the calculator is told prices include tax", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, pricesIncludeTax: true });
		const calc = spy();
		await computeQuote({ ...deps, taxCalculator: calc }, physical);
		expect(calc.seen[0]?.pricesIncludeTax).toBe(true);
	});
});

describe("calculate tax based on", () => {
	test("'base' taxes at the shop's address, whatever the ship-to", async () => {
		await save({
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			basedOn: "base",
			baseAddress: { country: "US", region: "NY" },
		});
		const calc = spy();
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(120 + 50); // the US 10%, not the UK 20%
		await computeQuote({ ...deps, taxCalculator: calc }, physical);
		expect(calc.seen[0]?.zoneId).toBe("z-us");
		expect(calc.seen[0]?.destination).toEqual({
			country: "US",
			region: "NY",
			postalCode: null,
			city: null,
		});
		expect(calc.seen[0]?.origin).toEqual({
			country: "US",
			region: "NY",
			postalCode: null,
			city: null,
		});
	});

	test("'base' with no base address set falls back to the shipping address", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, basedOn: "base" });
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(240 + 100);
	});

	test("a base address no zone matches ⇒ no rate ⇒ 0% (never a refusal)", async () => {
		await save({
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			basedOn: "base",
			baseAddress: { country: "FR", region: null },
		});
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(0);
	});
});

describe("the base address is never asked for a more specific region (ADR-0021)", () => {
	// A buyer whose pick CONTAINS a zoned subdivision is asked to pick again; the
	// shop's saved base address cannot be asked, so it keeps the pre-containment
	// answer: its own zone, else an ancestor's, else the country's.
	beforeEach(async () => {
		// A City of London courier zone: methods, no tax rate of its own.
		await deps.shippingRules.createZone({ id: "z-lnd", name: "London", regions: ["GB-LND"] });
	});

	const ukBase = (basedOn: TaxSettings["basedOn"]) =>
		save({
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			basedOn,
			baseAddress: { country: "GB", region: "ENG" },
		});

	test("base address ENG with a GB-LND zone still taxes at GB's rate ('base')", async () => {
		await ukBase("base");
		const q = await computeQuote(deps, {
			...physical,
			destination: { country: "US", region: "NY" },
			methodId: "m-z-us",
		});
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(240 + 100); // the UK 20%, not 0%
		expect(q.taxLocated).toBe(true);
	});

	test("base address ENG with a GB-LND zone still taxes at GB's rate (digital-only cart)", async () => {
		await ukBase("shipping");
		const q = await computeQuote(deps, digital);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(200);
		expect(q.taxLocated).toBe(true);
	});

	test("a blank base region uses the country rate for items and applicable shipping (#594)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 1_000_000 }),
				fc.integer({ min: 1, max: 8 }),
				fc.integer({ min: 1, max: 10_000 }),
				async (unitPrice, qty, rateBps) => {
					const trialTaxRules = new InMemoryTaxRulesStore();
					for (const [zoneId, bps] of [
						["z-gb", rateBps],
						["z-lnd", rateBps - 1],
						["z-us", 0],
					] as const) {
						await trialTaxRules.createRate({
							id: zoneId,
							taxClassId: "standard",
							zoneId,
							rateBps: bps,
							appliesToShipping: true,
						});
					}
					const commands = [
						{ command: digital, basedOn: "shipping", fee: 0 },
						{
							command: {
								...physical,
								destination: { country: "US", region: "NY" },
								methodId: "m-z-us",
							},
							basedOn: "base",
							fee: 500,
						},
					] as const;
					const itemTax = Math.round((unitPrice * qty * rateBps) / 10_000);
					for (const { command, basedOn, fee } of commands) {
						await save({
							...NEW_STORE_TAX_SETTINGS,
							enabled: true,
							basedOn,
							baseAddress: { country: "GB", region: null },
						});
						const q = await computeQuote(
							{ ...deps, taxRules: trialTaxRules },
							{
								...command,
								lines: [
									{
										unitPriceCents: cents(unitPrice),
										qty,
										taxClassId: "standard",
										requiresShipping: command.requiresShipping,
									},
								],
							},
						);
						if (!q.ok) throw new Error(q.reason);
						const shippingTax = Math.round((fee * rateBps) / 10_000);
						expect(q.breakdown.lineBreakdown[0]?.taxCents).toBe(itemTax);
						expect(q.breakdown.shippingTaxCents).toBe(shippingTax);
						expect(q.breakdown.totalCents).toBe(unitPrice * qty + fee + itemTax + shippingTax);
						expect(q.taxLocated).toBe(true);
					}
				},
			),
			{
				seed: 611_594,
				numRuns: 80,
				examples: [
					[0, 1, 1],
					[5, 1, 1000],
				],
			},
		);
	});

	test("base address ES-CN with an ES-TF zone taxes at ES's rate", async () => {
		await deps.shippingRules.createZone({ id: "z-es", name: "Spain", regions: ["ES"] });
		await deps.shippingRules.createZone({ id: "z-tf", name: "Tenerife", regions: ["ES-TF"] });
		await taxRules.createRate({
			id: "t-es",
			taxClassId: "standard",
			zoneId: "z-es",
			rateBps: 2100,
			appliesToShipping: true,
		});
		await save({
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			baseAddress: { country: "ES", region: "CN" },
		});
		const q = await computeQuote(deps, digital);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(210);
		expect(q.taxLocated).toBe(true);
	});
});

describe("digital-only carts (DECISIONS 5)", () => {
	test("with a shop base address: taxed at the base address", async () => {
		await save({
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			baseAddress: { country: "GB", region: null },
		});
		const q = await computeQuote(deps, digital);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(200);
		expect(q.taxLocated).toBe(true);
	});

	test("NO SILENT CHANGE: no base address ⇒ untaxed, exactly as before", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true });
		const q = await computeQuote(deps, digital);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(0);
		expect(q.taxLocated).toBe(false);
	});

	test("NO SILENT CHANGE: an existing store (nothing saved) leaves digital carts untaxed", async () => {
		const q = await computeQuote(deps, digital);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(0);
	});
});

describe("shipping tax class and rounding settings reach the built-in", () => {
	beforeEach(async () => {
		await taxRules.createClass({ id: "reduced", name: "Reduced rate" });
		await taxRules.createRate({
			id: "t-gb-reduced",
			taxClassId: "reduced",
			zoneId: "z-gb",
			rateBps: 500,
			appliesToShipping: false,
		});
	});
	const mixed: QuoteCommand = {
		...physical,
		lines: [{ unitPriceCents: cents(1200), qty: 1, taxClassId: "reduced", requiresShipping: true }],
	};

	test("legacy: the last flagged rate's class (standard) taxes shipping at 20%", async () => {
		await save({ ...LEGACY_TAX_SETTINGS });
		const q = await computeQuote(deps, mixed);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.shippingTaxCents).toBe(100);
	});

	test("inherit: the cart's only class (reduced) is not flagged for shipping ⇒ untaxed", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true });
		const q = await computeQuote(deps, mixed);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.shippingTaxCents).toBe(0);
	});

	test("round at subtotal", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, roundAtSubtotal: true });
		const q = await computeQuote(deps, {
			...physical,
			lines: [
				{ unitPriceCents: cents(199), qty: 1, taxClassId: "standard", requiresShipping: true },
				{ unitPriceCents: cents(199), qty: 1, taxClassId: "standard", requiresShipping: true },
				{ unitPriceCents: cents(199), qty: 1, taxClassId: "standard", requiresShipping: true },
			],
		});
		if (!q.ok) throw new Error(q.reason);
		// per line 39.8 → 40 each (120); at subtotal 597 × 20% = 119.4 → 119, allocated 40/40/39
		expect(q.breakdown.lineBreakdown.map((l) => l.taxCents)).toEqual([40, 40, 39]);
	});
});

/** An outside calculator charging `taxCents` on every line (#436). */
function charging(taxCents: number): TaxCalculator {
	return {
		id: "acme.tax",
		async calculate(req) {
			return {
				ok: true,
				currency: req.currency,
				lines: req.lines.map((l) => ({
					lineId: l.lineId,
					rateBps: taxCents === 0 ? 0 : 1000,
					label: "VAT",
					taxCents: cents(taxCents),
				})),
				shipping: null,
			};
		},
	};
}

/**
 * Issue #436: `taxLocated` says "tax was calculated for a place", which the
 * checkout review and the order page read to show the tax rather than "Not
 * calculated". An outside calculator answers for the ship-to itself — it needs
 * no shipping zone — so a store with NO zones whose calculator charges tax is
 * located. The built-in still needs a zone (no zone ⇒ no rate ⇒ 0).
 */
describe("located: an outside calculator that charges tax needs no shipping zone (#436)", () => {
	const unzoned: QuoteCommand = {
		currency: USD,
		lines: [
			{ unitPriceCents: cents(1200), qty: 1, taxClassId: "standard", requiresShipping: true },
		],
		requiresShipping: true,
		destination: { country: "GB", region: null },
	};

	test("an unzoned quote is tax-located exactly when its calculator charges (#436)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.integer({ min: 1, max: 50_000 }), { minLength: 1, maxLength: 8 }),
				fc.integer({ min: 1, max: 5 }),
				fc.boolean(),
				async (prices, qty, pricesIncludeTax) => {
					await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true, pricesIncludeTax });
					const shippingRules = new InMemoryShippingRulesStore();
					const lines = prices.map((price) => ({
						unitPriceCents: cents(price * 2),
						qty,
						taxClassId: "standard",
						requiresShipping: true,
					}));
					const subtotal = prices.reduce((sum, price) => sum + price * 2 * qty, 0);
					for (const charge of [0, Math.min(...prices)]) {
						const q = await computeQuote(
							{ ...deps, shippingRules, taxCalculator: charging(charge) },
							{ ...unzoned, lines },
						);
						if (!q.ok) throw new Error(q.reason);
						const taxCents = lines.length * charge;
						expect(q.destination.status).toBe("no_zones");
						expect(q.breakdown.taxCents).toBe(taxCents);
						expect(q.breakdown.totalCents).toBe(subtotal + (pricesIncludeTax ? 0 : taxCents));
						expect(q.taxLocated).toBe(charge > 0);
					}
				},
			),
			{
				seed: 472_436,
				numRuns: 80,
				examples: [
					[[1], 1, true],
					[[1], 1, false],
				],
			},
		);
	});

	test("UNCHANGED: no zones + the built-in ⇒ no rate, not located", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true });
		const empty = new InMemoryShippingRulesStore();
		const q = await computeQuote({ ...deps, shippingRules: empty }, unzoned);
		if (!q.ok) throw new Error(q.reason);
		expect(q.breakdown.taxCents).toBe(0);
		expect(q.taxLocated).toBe(false);
	});

	test("UNCHANGED: a zone-matched ship-to is located", async () => {
		await save({ ...NEW_STORE_TAX_SETTINGS, enabled: true });
		const q = await computeQuote(deps, physical);
		if (!q.ok) throw new Error(q.reason);
		expect(q.taxLocated).toBe(true);
	});
});
