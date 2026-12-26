import { RecordingLogger } from "../../src/testing/recording-logger.js";
import fc from "fast-check";
import { beforeEach, describe, expect, test } from "vitest";
import { cents, type Currency, currency } from "../../src/money/cents.js";
import type { ShippingRulesStore } from "../../src/ports/shipping-rules-store.js";
import { computeQuote, type QuoteCommand, type QuoteDeps } from "../../src/pricing/quote.js";
import { quoteShippingOptions } from "../../src/pricing/shipping-options.js";
import { CountingIdGen, FixedClock } from "../../src/testing/deterministic.js";
import { InMemoryCouponStore } from "../../src/testing/in-memory-coupon-store.js";
import { InMemoryShippingRulesStore } from "../../src/testing/in-memory-shipping-rules-store.js";
import { InMemoryTaxRulesStore } from "../../src/testing/in-memory-tax-rules-store.js";

/**
 * ADR-0021 at the quote: the zone comes from the destination, tax follows the
 * matched zone, and a chosen method must belong to it. Every cart is ONE line
 * of 2 × 1500 = 3000 unless stated.
 */
const USD = currency("USD");
const EUR = currency("EUR");
const ONE_LINE = [{ unitPriceCents: cents(1500), qty: 2, taxClassId: "standard" }];

let shippingRules: InMemoryShippingRulesStore;
let deps: QuoteDeps;

function quoteDeps() {
	const clock = new FixedClock(new Date("2026-07-10T00:00:00.000Z"));
	return {
		shippingRules: new InMemoryShippingRulesStore(),
		taxRules: new InMemoryTaxRulesStore(),
		couponStore: new InMemoryCouponStore({ idGen: new CountingIdGen("red"), clock }),
		clock,
		logger: new RecordingLogger(),
	};
}

beforeEach(() => {
	const fixture = quoteDeps();
	shippingRules = fixture.shippingRules;
	deps = fixture;
});

async function seedZone(
	spec: {
		id: string;
		regions: string[];
		taxBps?: number;
		methods?: Array<{
			id: string;
			amount: number | null;
			type?: "flat_rate" | "free_shipping";
			min?: number;
			currency?: Currency;
		}>;
	},
	rules = deps,
): Promise<void> {
	await rules.shippingRules.createZone({ id: spec.id, name: spec.id, regions: spec.regions });
	for (const m of spec.methods ?? []) {
		await rules.shippingRules.createMethod({
			id: m.id,
			zoneId: spec.id,
			name: `${m.id} name`,
			type: m.type ?? "flat_rate",
		});
		if (m.amount !== null) {
			await rules.shippingRules.createRate({
				methodId: m.id,
				currency: m.currency ?? USD,
				amountCents: cents(m.amount),
				minSubtotalCents: m.min === undefined ? null : cents(m.min),
			});
		}
	}
	if (spec.taxBps !== undefined) {
		await rules.taxRules.createRate({
			id: `${spec.id}-std`,
			taxClassId: "standard",
			zoneId: spec.id,
			rateBps: spec.taxBps,
			appliesToShipping: false,
		});
	}
}

const quote = (over: Partial<QuoteCommand> = {}) =>
	computeQuote(deps, { currency: USD, lines: ONE_LINE, requiresShipping: true, ...over });

describe("computeQuote derives the zone from the destination", () => {
	test("tax follows the MATCHED zone: US 10% → 300, DE 19% → 570", async () => {
		await seedZone({ id: "z-us", regions: ["US"], taxBps: 1000 });
		await seedZone({ id: "z-de", regions: ["DE"], taxBps: 1900 });
		const us = await quote({ destination: { country: "US", region: "NY" } });
		const de = await quote({ destination: { country: "de" } });
		expect(us).toMatchObject({ ok: true, breakdown: { taxCents: 300 } });
		expect(de).toMatchObject({ ok: true, breakdown: { taxCents: 570 } });
		expect(us.ok && us.destination).toEqual({
			status: "matched",
			zoneId: "z-us",
			matchedRegion: "US",
			ambiguousWith: [],
		});
	});

	test("Canary Islands: a Tenerife (ES-TF) address takes the ES-CN zone's 0%, not ES 21%", async () => {
		await seedZone({ id: "z-es", regions: ["ES"], taxBps: 2100 });
		await seedZone({ id: "z-es-cn", regions: ["ES-CN"], taxBps: 0 });
		const tenerife = await quote({ destination: { country: "ES", region: "TF" } });
		const madrid = await quote({ destination: { country: "ES", region: "M" } });
		expect(tenerife).toMatchObject({
			ok: true,
			destination: { status: "matched", zoneId: "z-es-cn", matchedRegion: "ES-CN" },
			breakdown: { taxCents: 0 },
		});
		expect(madrid).toMatchObject({ ok: true, breakdown: { taxCents: 630 } });
	});

	test("Canary Islands picked where only Tenerife is zoned → SHIPPING_REGION_CODE_REQUIRED, never ES 21%", async () => {
		await seedZone({ id: "z-es", regions: ["ES"], taxBps: 2100 });
		await seedZone({ id: "z-es-tf", regions: ["ES-TF"], taxBps: 0 });
		expect(await quote({ destination: { country: "ES", region: "CN" } })).toEqual({
			ok: false,
			reason: "SHIPPING_REGION_CODE_REQUIRED",
		});
	});

	test("the US-CA happy path: 3000 + 599 + 7.25% (217.5 → 218, half-up) = 3817", async () => {
		await seedZone({ id: "z-us", regions: ["US"], taxBps: 0 });
		await seedZone({
			id: "z-us-ca",
			regions: ["US-CA"],
			taxBps: 725,
			methods: [{ id: "m-ca", amount: 599 }],
		});
		const result = await quote({
			destination: { country: "US", region: "US-CA" },
			methodId: "m-ca",
		});
		expect(result).toMatchObject({
			ok: true,
			breakdown: { subtotalCents: 3000, shippingCents: 599, taxCents: 218, totalCents: 3817 },
			destination: { status: "matched", zoneId: "z-us-ca", matchedRegion: "US-CA" },
		});
	});

	test("a method from ANOTHER zone → SHIPPING_METHOD_NOT_IN_ZONE (the cross-pairing bug)", async () => {
		await seedZone({
			id: "z-us",
			regions: ["US"],
			taxBps: 0,
			methods: [{ id: "m-us", amount: 100 }],
		});
		await seedZone({
			id: "z-de",
			regions: ["DE"],
			taxBps: 1900,
			methods: [{ id: "m-de", amount: 900 }],
		});
		expect(await quote({ destination: { country: "DE" }, methodId: "m-us" })).toEqual({
			ok: false,
			reason: "SHIPPING_METHOD_NOT_IN_ZONE",
		});
	});

	test("a method with no destination (physical cart, zones exist) → MISSING_SHIPPING_ADDRESS", async () => {
		await seedZone({ id: "z-us", regions: ["US"], methods: [{ id: "m-us", amount: 100 }] });
		expect(await quote({ methodId: "m-us" })).toEqual({
			ok: false,
			reason: "MISSING_SHIPPING_ADDRESS",
		});
	});

	test("no destination and no method → ok, address_needed, nothing computed", async () => {
		await seedZone({ id: "z-us", regions: ["US"], taxBps: 1000 });
		const result = await quote();
		expect(result).toMatchObject({
			ok: true,
			breakdown: { shippingCents: 0, taxCents: 0 },
			destination: { status: "address_needed" },
		});
	});

	describe("a digital-only cart", () => {
		test("with a method → SHIPPING_METHOD_NOT_APPLICABLE", async () => {
			await seedZone({ id: "z-us", regions: ["US"], methods: [{ id: "m-us", amount: 100 }] });
			expect(await quote({ requiresShipping: false, methodId: "m-us" })).toEqual({
				ok: false,
				reason: "SHIPPING_METHOD_NOT_APPLICABLE",
			});
		});

		test("its destination is ignored entirely — even ZZ — and it is untaxed", async () => {
			await seedZone({ id: "z-us", regions: ["US"], taxBps: 1000 });
			const result = await quote({
				requiresShipping: false,
				destination: { country: "ZZ", region: "Nowhere" },
			});
			expect(result).toMatchObject({
				ok: true,
				breakdown: { taxCents: 0, totalCents: 3000 },
				destination: { status: "not_required" },
			});
		});
	});

	describe("destination refusals", () => {
		beforeEach(async () => {
			await seedZone({ id: "z-us", regions: ["US"] });
			await seedZone({ id: "z-us-ca", regions: ["US-CA"] });
			await seedZone({ id: "z-de", regions: ["DE"] });
		});

		test.each([
			[{ country: "DE", region: "Bavaria" }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "US", region: "XX" }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "US", region: null }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "US" }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "ZZ" }, "INVALID_SHIPPING_ADDRESS"],
			[{ country: "United States" }, "INVALID_SHIPPING_ADDRESS"],
			[{ country: "FR" }, "SHIPPING_ZONE_NOT_MATCHED"],
		])("%j → %s", async (destination, reason) => {
			expect(await quote({ destination })).toEqual({ ok: false, reason });
		});
	});

	describe("a store with NO zones", () => {
		test("a destination prices 0 shipping / 0 tax", async () => {
			expect(await quote({ destination: { country: "US", region: "CA" } })).toMatchObject({
				ok: true,
				breakdown: { shippingCents: 0, taxCents: 0, totalCents: 3000 },
				destination: { status: "no_zones" },
			});
		});

		test("an unknown method → SHIPPING_METHOD_NOT_FOUND", async () => {
			expect(await quote({ methodId: "m-nope" })).toEqual({
				ok: false,
				reason: "SHIPPING_METHOD_NOT_FOUND",
			});
		});

		test("an ORPHAN method (its zone is gone) is never priced → SHIPPING_METHOD_NOT_IN_ZONE", async () => {
			await shippingRules.createMethod({
				id: "m-orphan",
				zoneId: "z-gone",
				name: "x",
				type: "flat_rate",
			});
			await shippingRules.createRate({
				methodId: "m-orphan",
				currency: USD,
				amountCents: cents(100),
				minSubtotalCents: null,
			});
			expect(await quote({ methodId: "m-orphan" })).toEqual({
				ok: false,
				reason: "SHIPPING_METHOD_NOT_IN_ZONE",
			});
		});
	});

	test("precedence: destination → zone → method → rate → coupon", async () => {
		await seedZone({ id: "z-us", regions: ["US"], methods: [{ id: "m-norate", amount: null }] });
		await seedZone({ id: "z-de", regions: ["DE"], methods: [{ id: "m-de", amount: 1 }] });
		const bad = { couponCode: "NOPE" };
		expect(await quote({ ...bad, methodId: "m-nope", destination: { country: "ZZ" } })).toEqual({
			ok: false,
			reason: "INVALID_SHIPPING_ADDRESS",
		});
		expect(await quote({ ...bad, methodId: "m-nope", destination: { country: "FR" } })).toEqual({
			ok: false,
			reason: "SHIPPING_ZONE_NOT_MATCHED",
		});
		expect(await quote({ ...bad, methodId: "m-nope", destination: { country: "US" } })).toEqual({
			ok: false,
			reason: "SHIPPING_METHOD_NOT_FOUND",
		});
		expect(await quote({ ...bad, methodId: "m-de", destination: { country: "US" } })).toEqual({
			ok: false,
			reason: "SHIPPING_METHOD_NOT_IN_ZONE",
		});
		expect(await quote({ ...bad, methodId: "m-norate", destination: { country: "US" } })).toEqual({
			ok: false,
			reason: "SHIPPING_RATE_NOT_FOUND",
		});
		expect(await quote({ ...bad, destination: { country: "US" } })).toEqual({
			ok: false,
			reason: "COUPON_NOT_FOUND",
		});
	});

	test("a mixed cart: the zone's rate applies to EVERY line — 1500 + 1000 at DE 19% → 285 + 190 = 475", async () => {
		await seedZone({ id: "z-de", regions: ["DE"], taxBps: 1900 });
		const result = await quote({
			lines: [
				{ unitPriceCents: cents(1500), qty: 1, taxClassId: "standard" },
				{ unitPriceCents: cents(1000), qty: 1, taxClassId: "standard" },
			],
			destination: { country: "DE" },
		});
		expect(result).toMatchObject({ ok: true, breakdown: { taxCents: 475 } });
	});
});

describe("quoteShippingOptions", () => {
	test("shipping choices and selected fees agree across the post-coupon threshold", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					threshold: fc.integer({ min: 1, max: 1_000_000 }),
					discount: fc.integer({ min: 1, max: 50_000 }),
					fallback: fc.integer({ min: 1, max: 10_000 }),
					flat: fc.integer({ min: 0, max: 10_000 }),
					cartCurrency: fc.constantFrom(USD, EUR),
					country: fc.constantFrom("US", "DE"),
				}),
				async ({ threshold, discount, fallback, flat, cartCurrency, country }) => {
					const fixture = quoteDeps();
					await seedZone(
						{
							id: "home",
							regions: [country],
							methods: [
								{
									id: "m-free",
									amount: fallback,
									type: "free_shipping",
									min: threshold,
									currency: cartCurrency,
								},
								{ id: "m-norate", amount: flat, currency: cartCurrency === USD ? EUR : USD },
								{ id: "m-flat", amount: flat, currency: cartCurrency },
							],
						},
						fixture,
					);
					await seedZone(
						{
							id: "away",
							regions: [country === "US" ? "DE" : "US"],
							methods: [{ id: "m-away", amount: fallback, currency: cartCurrency }],
						},
						fixture,
					);
					await fixture.couponStore.create({
						id: "coupon",
						code: "FIXED",
						type: "fixed_amount",
						amountCents: cents(discount),
						currency: cartCurrency,
						rateBps: null,
						capCents: null,
						minSubtotalCents: null,
						startsAt: null,
						expiresAt: null,
						maxUses: null,
						maxUsesPerCustomer: null,
					});
					const command = {
						currency: cartCurrency,
						requiresShipping: true,
						couponCode: "FIXED",
						destination: { country },
					};
					for (const [offset, fee] of [
						[-1, fallback],
						[0, 0],
						[1, 0],
					] as const) {
						const net = threshold + offset;
						const options = await quoteShippingOptions(fixture, {
							zoneId: "home",
							currency: cartCurrency,
							discountedSubtotal: cents(net),
						});
						expect(options).toEqual([
							{ methodId: "m-flat", name: "m-flat name", type: "flat_rate", amountCents: flat },
							{ methodId: "m-free", name: "m-free name", type: "free_shipping", amountCents: fee },
							{ methodId: "m-norate", name: "m-norate name", type: "flat_rate", amountCents: null },
						]);
						const chosen = {
							...command,
							lines: [{ unitPriceCents: cents(net + discount), qty: 1, taxClassId: "standard" }],
							methodId: "m-free",
						};
						expect(await computeQuote(fixture, chosen)).toMatchObject({
							ok: true,
							breakdown: { discountCents: discount, shippingCents: fee, totalCents: net + fee },
						});
						expect(await computeQuote(fixture, { ...chosen, methodId: "m-norate" })).toEqual({
							ok: false,
							reason: "SHIPPING_RATE_NOT_FOUND",
						});
						expect(await computeQuote(fixture, { ...chosen, methodId: "m-away" })).toEqual({
							ok: false,
							reason: "SHIPPING_METHOD_NOT_IN_ZONE",
						});
					}
				},
			),
			{
				seed: 333_305,
				numRuns: 80,
				examples: [
					[{ threshold: 1, discount: 1, fallback: 1, flat: 0, cartCurrency: EUR, country: "DE" }],
				],
			},
		);
	});

	test("reads exactly 1 listMethods + N getRate (D12)", async () => {
		await seedZone({
			id: "z-us",
			regions: ["US"],
			methods: [
				{ id: "m-1", amount: 1 },
				{ id: "m-2", amount: 2 },
				{ id: "m-3", amount: null },
			],
		});
		const calls: string[] = [];
		const counting = new Proxy(shippingRules, {
			get(target, property, receiver) {
				const value = Reflect.get(target, property, receiver) as unknown;
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					calls.push(String(property));
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		}) as ShippingRulesStore;
		await quoteShippingOptions(
			{ shippingRules: counting },
			{ zoneId: "z-us", currency: USD, discountedSubtotal: cents(100) },
		);
		expect(calls).toEqual(["listMethods", "getRate", "getRate", "getRate"]);
	});

	test("an unknown zone → []", async () => {
		expect(
			await quoteShippingOptions(
				{ shippingRules },
				{ zoneId: "z-none", currency: USD, discountedSubtotal: cents(0) },
			),
		).toEqual([]);
	});
});
