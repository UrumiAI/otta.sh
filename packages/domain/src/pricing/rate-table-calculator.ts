import { type Cents, cents } from "../money/cents.js";
import type { TaxRate, TaxRulesStore } from "../ports/tax-rules-store.js";
import { allocateCents } from "./allocate.js";
import { mulDivRoundHalfDownAny } from "./round.js";
import { computeLineTaxPpm, PPM_DENOMINATOR } from "./tax.js";
import { bpsOfPpm, isValidRateBps, PPM_PER_BPS, ratePpmOf } from "./tax-rate-precision.js";
import { effectiveTaxRates } from "./tax-rate-uniqueness.js";
import {
	isValidTaxLabel,
	TAX_RATE_BPS_MAX,
	TAX_RATE_PPM_MAX,
	type TaxCalculator,
	type TaxLine,
	type TaxRequest,
	type TaxResult,
} from "./tax-calculator.js";
import type { ShippingTaxClassSetting } from "./tax-settings.js";
import type { TaxClassId } from "./types.js";

/** The built-in calculator's id, recorded on every order it prices. */
export const RATE_TABLE_CALCULATOR_ID = "otta.rate-table";

/** One zone's rates, reduced to what the arithmetic reads. */
export interface RateTable {
	/** Each class's rate in whole basis points (a finer rate: rounded half up). */
	ratesByClass: ReadonlyMap<TaxClassId, number>;
	/** Each class's EXACT rate in millionths (#425) — what is charged. Absent, or a
	 *  class missing from it ⇒ its `ratesByClass` × 100 (a corrupt one throws when
	 *  a line or shipping is taxed at it, `ratePpmOf`). */
	ratesPpmByClass?: ReadonlyMap<TaxClassId, number>;
	/** Whether any rate in the zone applies to shipping. */
	shippingTaxable: boolean;
	/** The class whose rate taxes shipping (the LAST flagged rate's). */
	shippingTaxClassId: TaxClassId;
	/** Per class, whether ITS rate (the one in `ratesByClass`) applies to
	 *  shipping. Read only by the "inherit"/"fixed" rules; absent ⇒ none does. */
	shipsByClass?: ReadonlyMap<TaxClassId, boolean>;
}

/** The store's tax options the built-in applies (ADR-0032). Omitted ⇒ main's maths. */
export interface RateTableOptions {
	/** Default `legacy`: the class of the zone's last shipping-flagged rate. */
	shippingTaxClass?: ShippingTaxClassSetting;
	/** Round the sum across classes once, then allocate back. Default per line. */
	roundAtSubtotal?: boolean;
}

/**
 * The zone's rates as main has always read them: in the store's order (the
 * emdash store lists by id ascending), each rate sets its class, and the last
 * shipping-flagged rate names the shipping tax class (default `standard`).
 * Duplicate (class, zone) rates written before the store refused them are
 * reduced to the one that applies (`effectiveTaxRates`: the greatest id — the
 * rate the last-listed overwrite always charged) for each class's RATE and its
 * per-class shipping flag. The zone's legacy shipping fields (`shippingTaxable`,
 * `shippingTaxClassId`) are still read across EVERY rate, duplicates included,
 * exactly as before duplicates were refused (issue #447): a store holding an old
 * duplicate whose ignored copy was the one marked "applies to shipping" keeps
 * the shipping tax it charged. The tax is still at the class's applied rate.
 */
export function rateTableOf(zoneRates: readonly TaxRate[]): RateTable {
	const ratesByClass = new Map<TaxClassId, number>();
	const ratesPpmByClass = new Map<TaxClassId, number>();
	const shipsByClass = new Map<TaxClassId, boolean>();
	for (const r of effectiveTaxRates(zoneRates)) {
		ratesByClass.set(r.taxClassId, r.rateBps);
		// A corrupt rate is left out here and fails closed only when it is used
		// (`applyRateTable`'s `rateOf`), so it never fails a cart without its class (#478).
		if (isValidRateBps(r.rateBps)) ratesPpmByClass.set(r.taxClassId, ratePpmOf(r));
		shipsByClass.set(r.taxClassId, r.appliesToShipping);
	}
	let shippingTaxable = false;
	let shippingTaxClassId: TaxClassId = "standard";
	for (const r of zoneRates) {
		if (r.appliesToShipping) {
			shippingTaxable = true;
			shippingTaxClassId = r.taxClassId;
		}
	}
	return { ratesByClass, ratesPpmByClass, shippingTaxable, shippingTaxClassId, shipsByClass };
}

/**
 * The rate-table arithmetic. Each line at its class's EXACT rate, in millionths
 * (`ppm`, #425 — a whole-bps rate is `bps × 100`, the same rational, so the same
 * tax as main's `bps / 10000` maths). No rate ⇒ 0%, never a refusal — WooCommerce's rule:
 *  - prices WITHOUT tax: `round_half_up(amount × ppm / 1e6)` (main's maths);
 *  - prices WITH tax: the tax inside the gross, `round_half_down(G × ppm / (1e6 + ppm))`
 *    (WooCommerce's rounding for tax-inclusive stores — see {@link taxOn});
 *  - at subtotal: round once over all classes, then allocate to classes and
 *    lines by largest remainder.
 * Shipping is ALWAYS entered without tax (WooCommerce, woo-facts-verified Q1), at
 * the class the shipping-tax-class setting picks. `labels` maps a class to its
 * display name; a class without a usable one is labelled by its id.
 */
export function applyRateTable(
	request: TaxRequest,
	table: RateTable,
	labels: ReadonlyMap<TaxClassId, string>,
	options: RateTableOptions = {},
): TaxResult {
	// A class with no valid ppm reads its bps; a corrupt bps throws `RangeError` here,
	// on use only.
	const rateOf = (classId: TaxClassId) =>
		table.ratesPpmByClass?.get(classId) ??
		ratePpmOf({ rateBps: table.ratesByClass.get(classId) ?? 0 });
	// The tax is computed at the STORED rate; only the display rate is capped, so a
	// rate written outside the admin (> 1000%) still charges as before. A finer
	// rate shows its exact `ratePpm` too; a whole-bps one shows exactly as before.
	const lineOf = (classId: TaxClassId, taxCents: Cents): TaxLine => {
		const ppm = Math.min(rateOf(classId), TAX_RATE_PPM_MAX);
		return {
			rateBps: Math.min(bpsOfPpm(ppm), TAX_RATE_BPS_MAX),
			...(ppm % PPM_PER_BPS === 0 ? {} : { ratePpm: ppm }),
			label: labelOf(classId, labels),
			taxCents,
		};
	};
	const taxes = lineTaxes(request, rateOf, options.roundAtSubtotal === true);
	// An untaxed line (PR 2b) shows a 0% rate: it is charged none.
	const untaxed = (classId: TaxClassId): TaxLine => ({
		rateBps: 0,
		label: labelOf(classId, labels),
		taxCents: cents(0),
	});
	const shippingClass = shippingTaxClassOf(request, table, labels, options.shippingTaxClass);
	const shipping: TaxLine | null =
		shippingClass !== null && request.shipping !== null
			? lineOf(
					shippingClass,
					computeLineTaxPpm(request.shipping.amountCents, rateOf(shippingClass)),
				)
			: null;
	return {
		ok: true,
		currency: request.currency,
		lines: request.lines.map((l, i) => ({
			lineId: l.lineId,
			...(isTaxed(l) ? lineOf(l.taxClassId, taxes[i] as Cents) : untaxed(l.taxClassId)),
		})),
		shipping,
	};
}

/**
 * Only a `taxable` line carries tax (WooCommerce's product tax status, PR 2b):
 * a `shipping_only` or `none` line gets 0, and is left out of the at-subtotal
 * class groups so it never absorbs an allocated cent. With prices entered with
 * tax, its gross is simply its net.
 */
function isTaxed(line: TaxRequest["lines"][number]): boolean {
	return line.taxStatus === "taxable";
}

/**
 * A class name's sort key: lower-cased, with accents removed from Latin letters
 * only, then compared by code unit. A precomposed Latin letter (U+00C0-U+024F,
 * U+1E00-U+1EFF) folds to its ASCII base when it decomposes to an ASCII letter
 * plus combining diacritics, and combining diacritics that directly follow an
 * ASCII letter are dropped. Nothing else is normalised, so plain ASCII and every
 * other script (Cyrillic й, Greek tonos, Devanagari nukta letters, CJK) keep
 * exactly the order a lower-case code-unit compare gave before, with no
 * dependence on ICU or the host locale.
 */
function nameSortKey(name: string): string {
	return name
		.replace(/[\u00C0-\u024F\u1E00-\u1EFF]/g, (ch) => {
			const d = ch.normalize("NFD");
			return /^[A-Za-z][\u0300-\u036F]+$/.test(d) ? (d[0] as string) : ch;
		})
		.replace(/([A-Za-z])[\u0300-\u036F]+/g, "$1")
		.toLowerCase();
}

/**
 * One line's tax. Prices WITHOUT tax round half UP (main's maths). Prices WITH tax
 * round the tax inside the gross half DOWN — WooCommerce's `WC_TAX_ROUNDING_MODE`
 * for tax-inclusive stores (woo-oracle IN-02: 999 at 20% → 166), which is what
 * keeps `net + tax = gross` with the net rounded half up.
 */
function taxOn(amount: number, ratePpm: number, inclusive: boolean): Cents {
	return inclusive
		? cents(mulDivRoundHalfDownAny(amount, ratePpm, PPM_DENOMINATOR + ratePpm))
		: computeLineTaxPpm(cents(amount), ratePpm);
}

function lineTaxes(
	request: TaxRequest,
	rateOf: (classId: TaxClassId) => number,
	roundAtSubtotal: boolean,
): Cents[] {
	const inclusive = request.pricesIncludeTax;
	if (!roundAtSubtotal) {
		return request.lines.map((l) =>
			isTaxed(l) ? taxOn(l.amountCents, rateOf(l.taxClassId), inclusive) : cents(0),
		);
	}
	return taxRoundedAtSubtotal(request, rateOf, inclusive);
}

/**
 * WooCommerce's "round tax at subtotal level": the lines' EXACT taxes, across every
 * class, are summed and rounded ONCE (half up, or half down for prices with tax).
 * The rounded total is then split back so the per-line figures still add up: to
 * the classes by largest remainder of their exact tax (ties by first line), then
 * within a class by line amount. All in exact integer arithmetic.
 */
function taxRoundedAtSubtotal(
	request: TaxRequest,
	rateOf: (classId: TaxClassId) => number,
	inclusive: boolean,
): Cents[] {
	const classes = new Map<TaxClassId, number[]>();
	request.lines.forEach((l, i) => {
		if (!isTaxed(l)) return;
		const group = classes.get(l.taxClassId);
		if (group === undefined) classes.set(l.taxClassId, [i]);
		else group.push(i);
	});
	const groups = [...classes].map(([classId, indexes]) => {
		const amounts: number[] = indexes.map((i) => request.lines[i]?.amountCents ?? 0);
		const rate = BigInt(rateOf(classId));
		const num = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n) * rate;
		const den = inclusive ? BigInt(PPM_DENOMINATOR) + rate : BigInt(PPM_DENOMINATOR);
		return { indexes, amounts, num, den, floor: num / den, rem: num % den };
	});
	// Σ num/den over a common denominator, rounded once.
	const common = groups.reduce((l, g) => (l % g.den === 0n ? l : l * g.den), 1n);
	const sum = groups.reduce((n, g) => n + g.num * (common / g.den), 0n);
	const rounded = inclusive
		? (2n * sum + common - 1n) / (2n * common)
		: (2n * sum + common) / (2n * common);
	let extra = rounded - groups.reduce((n, g) => n + g.floor, 0n);
	const byRemainder = groups
		.map((g, order) => ({ g, order }))
		.toSorted((a, b) => {
			const diff = b.g.rem * a.g.den - a.g.rem * b.g.den;
			return diff > 0n ? 1 : diff < 0n ? -1 : a.order - b.order;
		});
	const classTax = new Map<(typeof groups)[number], bigint>();
	for (const { g } of byRemainder) {
		const bump = extra > 0n && g.rem > 0n ? 1n : 0n;
		extra -= bump;
		classTax.set(g, g.floor + bump);
	}
	const out: Cents[] = request.lines.map(() => cents(0));
	for (const g of groups) {
		allocateCents(cents(Number(classTax.get(g) ?? 0n)), g.amounts).forEach((t, k) => {
			out[g.indexes[k] as number] = t;
		});
	}
	return out;
}

/** The class whose rate taxes shipping, or null ⇒ shipping is untaxed. */
function shippingTaxClassOf(
	request: TaxRequest,
	table: RateTable,
	labels: ReadonlyMap<TaxClassId, string>,
	setting: ShippingTaxClassSetting = { kind: "legacy" },
): TaxClassId | null {
	if (setting.kind === "legacy") {
		return table.shippingTaxable ? table.shippingTaxClassId : null;
	}
	const classId =
		setting.kind === "fixed" ? setting.taxClassId : inheritShippingTaxClass(request.lines, labels);
	// WooCommerce finds only rates flagged "shipping" for the class (`find_shipping_rates`).
	return classId !== null && table.shipsByClass?.get(classId) === true ? classId : null;
}

/**
 * WooCommerce's "shipping tax class based on cart items"
 * (`WC_Tax::get_shipping_tax_class_from_cart_items`, woo-facts-verified Q2). Only
 * lines that ship AND are taxable or shipping-only count:
 *  - none ⇒ null (no shipping tax);
 *  - any in `standard` ⇒ `standard`;
 *  - one class ⇒ that class;
 *  - else the first by class NAME (WooCommerce's `ORDER BY name`) among the
 *    declared classes (`names`), falling back to `standard`. Names compare
 *    case- and accent-insensitively (approximately MySQL's default collation); names equal
 *    under that go to the lower id, so the pick never depends on listing order.
 */
export function inheritShippingTaxClass(
	lines: TaxRequest["lines"],
	names: ReadonlyMap<TaxClassId, string>,
): TaxClassId | null {
	const found = new Set<TaxClassId>();
	for (const l of lines) {
		if (l.requiresShipping && l.taxStatus !== "none") found.add(l.taxClassId);
	}
	if (found.size === 0) return null;
	if (found.has("standard")) return "standard";
	if (found.size === 1) return [...found][0] as TaxClassId;
	// The first eligible entry in name order is the minimum (sort key, id)
	// among the cart's declared classes. Fold each of those names just once.
	let best: { id: TaxClassId; key: string } | undefined;
	for (const id of found) {
		const name = names.get(id);
		if (name === undefined) continue;
		const key = nameSortKey(name);
		if (best === undefined || key < best.key || (key === best.key && id < best.id)) {
			best = { id, key };
		}
	}
	return best?.id ?? "standard";
}

function labelOf(classId: TaxClassId, labels: ReadonlyMap<TaxClassId, string>): string {
	const name = labels.get(classId);
	if (isValidTaxLabel(name)) return name;
	return isValidTaxLabel(classId) ? classId : "Tax";
}

/**
 * The built-in `otta.rate-table` calculator over the merchant's tax rules. It
 * reads the matched zone's rates and the class names (for labels) — nothing at
 * all when no zone matched (a digital-only cart, or no zones configured), which
 * is then untaxed, exactly as before.
 *
 * A FIXED shipping tax class that is not among the store's classes (never
 * existed, or deleted since) falls back to "based on cart items" rather than
 * silently untaxing shipping (ADR-0032 §6): the cart's own classes pick, so
 * shipping is taxed whenever a shipping line's class has a flagged rate.
 */
export function createRateTableCalculator(
	taxRules: TaxRulesStore,
	options: RateTableOptions = {},
): TaxCalculator {
	return {
		id: RATE_TABLE_CALCULATOR_ID,
		async calculate(request) {
			if (request.zoneId === null) {
				return applyRateTable(request, rateTableOf([]), new Map(), options);
			}
			const [zoneRates, classes] = await Promise.all([
				taxRules.listRatesForZone(request.zoneId),
				taxRules.listClasses(),
			]);
			const names = new Map(classes.map((c) => [c.id, c.name]));
			const setting = options.shippingTaxClass;
			const effective: RateTableOptions =
				setting?.kind === "fixed" && !names.has(setting.taxClassId)
					? { ...options, shippingTaxClass: { kind: "inherit" } }
					: options;
			return applyRateTable(request, rateTableOf(zoneRates), names, effective);
		},
	};
}
