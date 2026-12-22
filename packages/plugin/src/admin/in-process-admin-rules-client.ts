/**
 * `InProcessAdminRulesClient` — the admin RULES console surface (shipping zones
 * → methods → rates, tax classes → rates, coupons) with commerce truth held on
 * the plugin's own document store (work order 02, INC-B10c-i).
 *
 * WHAT THIS CLASS IS. The sole implementation of `AdminRulesSurface`: the same
 * twenty-five methods, the same argument shapes, the same RETURN VALUES — every
 * field the `*Wire` types carry — with the `@urumi.ai/otta-domain` ports composed over
 * the `@urumi.ai/otta-store-emdash` adapters bound to `ctx.storage` instead of a
 * commerce service. Nothing here reaches for egress; `ctx.http` is never
 * touched.
 *
 * NO FIELD IS NARROWED, and two shapes in particular are NOT unified because
 * the wire deliberately keeps them apart:
 *  - `CouponWire` (the detail read) omits `startsAt`/`expiresAt`, exactly as the
 *    service's `serializeCoupon` does, while `CouponSummaryWire` (the list row)
 *    carries them PLUS `createdAt`, because the console renders the validity
 *    window straight off the list and must not N+1 into a detail read per row;
 *  - `CouponsListResult.total` is present on every page this tier serves and an
 *    ABSENT total is never spelled `0` — the field is optional only so a service
 *    older than it can omit it.
 *
 * LWW VERSUS CAS IS PER-ENTITY, and homogenizing it would be a silent data-loss
 * bug rather than a tidy-up. Zones, shipping methods, tax classes and coupons are
 * LAST-WRITER-WINS (`RulesUpdateResult`, no `stale` arm) because they carry no
 * money. Shipping RATES and tax RATES are compare-and-set (`RulesCasUpdateResult`,
 * which has one) and THE CAS TOKEN IS THE MONEY/RATE FIELD ITSELF —
 * `expectedAmountCents`, `expectedRateBps` — not a version counter. A losing edit
 * comes back `stale` carrying `current`, the fresh row, so the console reloads
 * rather than blind-retrying; `current` may legitimately be `null` on the wire
 * type and is passed through as the store spells it.
 *
 * FULL-REPLACE EDITS HAVE REQUIRED-NULLABLE KEYS, and this tier enforces them
 * even though no zod schema stands in front of it. `ShippingZoneEdit.regions`,
 * `ShippingRateEdit.minSubtotalCents` and `TaxRateEdit.appliesToShipping` are
 * REQUIRED on the wire precisely so an omitted key is a 400 rather than a silent
 * wipe of the zone's match list / the free-shipping threshold / the shipping-tax
 * behaviour. `undefined` therefore never means "leave unchanged" here: a missing
 * key is refused, and only an explicit `null` clears.
 *
 * COUPON IDENTITY IS IMMUTABLE and its economics cannot be blanked. `CouponEdit`
 * omits id/code/type; its optional `currency` is the currency the edit's
 * amounts were parsed in (checked against the stored one, inside the store's
 * compare-and-set) and, on an unbound percentage coupon, the one it binds. The "a `fixed_amount` coupon cannot lose its
 * `amountCents`, a `percentage` coupon cannot lose its `rateBps`" rule lived ONLY
 * in the service route (issue #75 — before that it lived only in the plugin's own
 * form parser, so a direct API caller could blank a live coupon), so
 * `updateCoupon` mirrors the route's FETCH-THEN-VALIDATE: read the coupon to
 * learn its immutable `type`, then refuse before any write. A coupon deleted
 * between the read and the update still surfaces as the pre-existing `not_found`,
 * so the extra read adds no new race.
 *
 * NO ADMIN AUTH HERE, deliberately (ADR-0014 D3). EmDash's own admin auth and
 * CSRF gate the console routes that construct this; there is no service to
 * authenticate to, so there is nothing to authenticate WITH. The HTTP tier's
 * `X-Internal-Token` / `X-Service-Token` are transport concerns and stay on the
 * transport, and its auth-rejection cases stay in its own file.
 *
 * HOW A REFUSED INPUT SURFACES. The request schemas that used to stand in front of every call are
 * mirrored below through `commerce-input.ts`, and a refused input REJECTS — it
 * never resolves to a synthesized status. That is a departure from the orders
 * client, and it is forced by the shape of `RulesCreateResult`: its only failure
 * arm is `{ ok: false, status }`, with no typed reason at all, so "fill it in
 * in-process" would mean inventing a wire status for a wire that does not exist.
 * A malformed input therefore still REJECTS here.
 *
 * A COLLISION IS THE EXCEPTION, and it answers the create's `{ ok: false,
 * status }` arm after all (`409`; a missing parent zone/method is `404`). The
 * stores raise a duplicate id or code as a thrown, structurally-coded error
 * BEFORE anything is written (`rules-errors.ts`, `coupon-errors.ts`), so it is
 * the one create failure that is known to have changed nothing — and a
 * rejection reaching the console's custom-action net can only be described as
 * "Action outcome unknown — the action may already have been applied", which
 * QA found on every duplicate zone, tax rate and coupon id an operator typed.
 * The status is a code the screens key their own "that ID is already in use"
 * copy off, never rendered raw. Anything else a store throws still rejects:
 * only a failure known to have written nothing may be answered as a refusal.
 *
 * The update/delete results' `reason: "error"` arms are left to the transport,
 * with ONE exception that is a
 * ported ROUTE behaviour rather than a boundary shape check: the coupon-economics
 * refusal above answers `{ ok: false, reason: "error" }` on both tiers, so the
 * rule that closed #75 is provable by a SHARED contract case instead of by prose.
 *
 * SANDBOX-CLEAN. No `fetch`, no `node:` builtin, no host import.
 */

import {
	cents as toCents,
	currency as toCurrency,
	deleteTaxClass as deleteTaxClassUseCase,
	effectiveStoreCurrency,
	effectiveTaxSettings,
	idempotencyKey as toIdempotencyKey,
	InvalidSettingsError,
	isSettingsPreconditionFailedError,
	parseTaxSettings,
	updateSettings,
	isCouponCodeConflictError,
	isCouponIdCollisionError,
	isTaxRateClassNotDeclaredError,
	isTaxRateDuplicateError,
	bpsOfPpm,
	PPM_PER_BPS,
	parseCouponInstant,
	parseZoneRegions,
	type CouponListCursor,
	type CouponListFilter,
	type CouponRecord,
	type CouponSummary,
	type CouponType,
	type ShippingMethod,
	type ShippingMethodType,
	type ShippingRate,
	type ShippingZone,
	type TaxClass,
	type TaxRate,
	type TaxSettings,
} from "@urumi.ai/otta-domain";
import { COUPON_CURRENCY_REFUSAL } from "./coupon-currency-rules.js";
import {
	CommerceInputError,
	isIdToken,
	requireBoundedText,
	requireCurrencyCode,
	requireIdToken,
	requireNonNegativeInteger,
	requireSupportedCurrency,
} from "../commerce/commerce-input.js";
import {
	isShippingMethodIdCollisionError,
	isShippingMethodNotFoundError,
	isShippingRateExistsError,
	isShippingZoneIdCollisionError,
	isShippingZoneNotFoundError,
	isTaxClassIdCollisionError,
	isTaxRateIdCollisionError,
	isTaxRateReferenceError,
} from "@urumi.ai/otta-store-emdash";
import {
	createInProcessCommerceStores,
	type InProcessCommerceStores,
	type InProcessCommerceStoresOptions,
} from "../commerce/in-process-commerce-stores.js";
import type { PluginContext } from "../types.js";
import type {
	AdminRulesSurface,
	ClassTaxRateWire,
	CouponEdit,
	CouponInput,
	CouponRetireResult,
	CouponSummaryWire,
	CouponsListFilter,
	CouponsListResult,
	CouponWire,
	RulesCasUpdateResult,
	RulesCreateResult,
	RulesDeleteResult,
	RulesUpdateResult,
	ShippingMethodEdit,
	ShippingMethodInput,
	ShippingMethodWire,
	ShippingRateEdit,
	ShippingRateInput,
	ShippingRateWire,
	ShippingZoneEdit,
	ShippingZoneInput,
	ShippingZoneWire,
	TaxClassDeleteResult,
	TaxClassEdit,
	TaxClassInput,
	TaxClassWire,
	TaxRateEdit,
	TaxRateInput,
	TaxSettingsRead,
	TaxSettingsUpdateResult,
	TaxRateWire,
} from "./admin-rules-surface.js";
import { taxSettingsDigest } from "./admin-rules-surface.js";

/** The coupon-list page bounds (`couponsListQuery`: `min(1).max(100)`, default
 *  25). Mirrored, not imported — the service package goes away. */
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;

/** The basis-point ceiling the rules bodies carried (`z.number().int().min(0)
 *  .max(100_000)`). Deliberately the WIRE bound, not the port's 0–10000 doc
 *  comment: refusing more than the other transport refuses is still a divergence. */
const MAX_BPS = 100_000;

/**
 * A TAX rate's ceiling: 100%, the port's own documented range (`TaxRate.rateBps`,
 * "0–10000 (0%–100%)"). The wire-parity argument for `MAX_BPS` above was about a
 * second transport refusing the same inputs, and that transport is gone; what
 * remained was a console that saved a 150% sales tax when QA typed one. No sales
 * tax, VAT or GST is levied above the price it is levied on, so the domain's
 * range is enforced here for tax rates. Coupons keep `MAX_BPS`: a percentage
 * discount is already clamped to the subtotal by the pricing math.
 */
const MAX_TAX_RATE_BPS = 10_000;

/** `z.string().min(1).max(200)` — the name/label bound every rules body shares. */
const NAME_MAX = 200;

/** `couponBody.startsAt` / `.expiresAt`: `z.string().min(1).max(64)`. */
const INSTANT_TEXT_MAX = 64;

const SHIPPING_METHOD_TYPES = [
	"flat_rate",
	"free_shipping",
] as const satisfies readonly ShippingMethodType[];

const COUPON_TYPES = ["fixed_amount", "percentage"] as const satisfies readonly CouponType[];

export interface InProcessAdminRulesClientOptions extends InProcessCommerceStoresOptions {
	/**
	 * A site registered an outside tax calculator (`createOttaPlugin({ taxCalculator })`,
	 * ADR-0030). With nothing saved, such a store already charges tax — the
	 * calculator replaces the rate table, so it has no rates — and the upgrade rule
	 * reads it like a store with rates (ADR-0032): tax on. Default `false`.
	 */
	hasOutsideTaxCalculator?: boolean;
}

export class InProcessAdminRulesClient implements AdminRulesSurface {
	readonly #stores: InProcessCommerceStores;
	readonly #hasOutsideTaxCalculator: boolean;

	/**
	 * Takes the whole context and constructs the adapters once per client, the
	 * same request-scoped lifecycle the console pages already had. A context with
	 * no document store fails HERE, at construction, naming what is missing.
	 */
	constructor(ctx: PluginContext, options: InProcessAdminRulesClientOptions = {}) {
		const { hasOutsideTaxCalculator = false, ...storeOptions } = options;
		this.#stores = createInProcessCommerceStores(ctx, storeOptions);
		this.#hasOutsideTaxCalculator = hasOutsideTaxCalculator;
	}

	// -- Shipping: zones -------------------------------------------------------

	/** Every zone, unfiltered, in store order — the registry read the console's
	 *  zone level and the tax screen's zone picker both source from. */
	async listZones(): Promise<ShippingZoneWire[]> {
		const zones = await this.#stores.shippingRules.listZones();
		return zones.map(toZoneWire);
	}

	async createZone(input: ShippingZoneInput): Promise<RulesCreateResult<ShippingZoneWire>> {
		requireIdToken("id", input.id);
		requireBoundedText("name", input.name, 1, NAME_MAX);
		const regions = requireZoneRegions(input.regions ?? null);
		return createOrRefuse(async () =>
			toZoneWire(
				await this.#stores.shippingRules.createZone({ id: input.id, name: input.name, regions }),
			),
		);
	}

	/** LWW rename + full-replace of the match list. `regions` is REQUIRED (see the
	 *  class doc): an omitted key is refused, an explicit `null` clears. */
	async updateZone(
		zoneId: string,
		edit: ShippingZoneEdit,
	): Promise<RulesUpdateResult<ShippingZoneWire>> {
		requireIdToken("zoneId", zoneId);
		requireBoundedText("name", edit.name, 1, NAME_MAX);
		requireFullReplaceKey("regions", edit);
		const res = await this.#stores.shippingRules.updateZone(zoneId, {
			name: edit.name,
			regions: requireZoneRegions(edit.regions ?? null),
		});
		return res.ok ? { ok: true, value: toZoneWire(res.zone) } : { ok: false, reason: "not_found" };
	}

	/** Idempotent delete, guarded by the zone's methods AND the tax rates that name
	 *  it (#741). The shipping store scans the rates inside its guarded delete attempt. */
	async deleteZone(zoneId: string): Promise<RulesDeleteResult> {
		requireIdToken("zoneId", zoneId);
		const res = await this.#stores.shippingRules.deleteZone(zoneId, this.#stores.taxRules);
		// Which guard refused, and how many (#744), so a caller can say what has to
		// go first. The tax rates are checked first, so a zone with both is refused
		// for its rates. The methods count is a read after the refusal (the store's
		// atomic guard answers only "has methods"): when it fails, or a concurrent
		// delete has emptied the zone since, the refusal goes without a count.
		if (!res.ok && res.reason === "in_use_by_tax_rates") {
			return { ok: false, reason: "in_use", usedBy: "tax_rates", count: res.count };
		}
		if (!res.ok && res.reason === "in_use_by_methods") {
			const count = await this.#stores.shippingRules.listMethods(zoneId).then(
				(methods) => methods.length,
				() => 0,
			);
			return count > 0
				? { ok: false, reason: "in_use", usedBy: "methods", count }
				: { ok: false, reason: "in_use", usedBy: "methods" };
		}
		return toDeleteResult(res);
	}

	// -- Shipping: methods -----------------------------------------------------

	async listMethods(zoneId: string): Promise<ShippingMethodWire[]> {
		requireIdToken("zoneId", zoneId);
		const methods = await this.#stores.shippingRules.listMethods(zoneId);
		return methods.map(toMethodWire);
	}

	async createMethod(
		zoneId: string,
		input: ShippingMethodInput,
	): Promise<RulesCreateResult<ShippingMethodWire>> {
		requireIdToken("zoneId", zoneId);
		requireIdToken("id", input.id);
		requireBoundedText("name", input.name, 1, NAME_MAX);
		const type = requireShippingMethodType(input.type);
		const taxable = optionalTaxable(input.taxable);
		return createOrRefuse(async () =>
			toMethodWire(
				await this.#stores.shippingRules.createMethod({
					id: input.id,
					// The ZONE IS THE PATH, never the body — a method's parent is identity.
					zoneId,
					name: input.name,
					type,
					...(taxable !== undefined ? { taxable } : {}),
				}),
			),
		);
	}

	/** LWW edit. `zoneId` is immutable identity and is not editable here. */
	async updateMethod(
		methodId: string,
		edit: ShippingMethodEdit,
	): Promise<RulesUpdateResult<ShippingMethodWire>> {
		requireIdToken("methodId", methodId);
		requireBoundedText("name", edit.name, 1, NAME_MAX);
		const type = requireShippingMethodType(edit.type);
		const taxable = optionalTaxable(edit.taxable);
		const res = await this.#stores.shippingRules.updateMethod(methodId, {
			name: edit.name,
			type,
			...(taxable !== undefined ? { taxable } : {}),
		});
		return res.ok
			? { ok: true, value: toMethodWire(res.method) }
			: { ok: false, reason: "not_found" };
	}

	/** Idempotent delete, guarded by the method's rates (`in_use_by_rates`). */
	async deleteMethod(methodId: string): Promise<RulesDeleteResult> {
		requireIdToken("methodId", methodId);
		return toDeleteResult(await this.#stores.shippingRules.deleteMethod(methodId));
	}

	// -- Shipping: rates -------------------------------------------------------

	/** One method's rate in one currency, or `null` when there is none. The
	 *  ASYMMETRY of the HTTP twin is preserved: "no such rate" is `null` (the
	 *  route's 404), and nothing else about this read is an absence. */
	async getRate(methodId: string, currency: string): Promise<ShippingRateWire | null> {
		requireIdToken("methodId", methodId);
		requireCurrencyCode("currency", currency);
		const rate = await this.#stores.shippingRules.getRate(methodId, toCurrency(currency));
		return rate === null ? null : toRateWire(rate);
	}

	async createRate(
		methodId: string,
		input: ShippingRateInput,
	): Promise<RulesCreateResult<ShippingRateWire>> {
		requireIdToken("methodId", methodId);
		requireSupportedCurrency("currency", input.currency);
		requireNonNegativeInteger("amountCents", input.amountCents);
		const min = input.minSubtotalCents;
		if (min !== undefined && min !== null) {
			requireNonNegativeInteger("minSubtotalCents", min);
			await this.#refuseFlatRateThreshold(methodId);
		}
		return createOrRefuse(async () =>
			toRateWire(
				await this.#stores.shippingRules.createRate({
					methodId,
					currency: toCurrency(input.currency),
					amountCents: toCents(input.amountCents),
					// Money stays an integer minor unit, branded at this boundary.
					minSubtotalCents: min === undefined || min === null ? null : toCents(min),
				}),
			),
		);
	}

	/**
	 * CAS edit on the money-bearing `amountCents`. `expectedAmountCents` IS the
	 * amount the admin read — the token is the value, not a version — so a
	 * concurrent edit answers `stale` carrying the fresh row instead of clobbering
	 * it. `minSubtotalCents` is the required-nullable full-replace key.
	 */
	async updateRate(
		methodId: string,
		currency: string,
		edit: ShippingRateEdit,
	): Promise<RulesCasUpdateResult<ShippingRateWire>> {
		requireIdToken("methodId", methodId);
		requireCurrencyCode("currency", currency);
		requireNonNegativeInteger("amountCents", edit.amountCents);
		requireNonNegativeInteger("expectedAmountCents", edit.expectedAmountCents);
		requireFullReplaceKey("minSubtotalCents", edit);
		if (edit.minSubtotalCents !== null) {
			requireNonNegativeInteger("minSubtotalCents", edit.minSubtotalCents);
			await this.#refuseFlatRateThreshold(methodId);
		}
		const res = await this.#stores.shippingRules.updateRate(
			methodId,
			toCurrency(currency),
			{
				amountCents: toCents(edit.amountCents),
				minSubtotalCents: edit.minSubtotalCents === null ? null : toCents(edit.minSubtotalCents),
			},
			toCents(edit.expectedAmountCents),
		);
		if (res.ok) return { ok: true, value: toRateWire(res.rate) };
		if (res.reason === "not_found") return { ok: false, reason: "not_found" };
		return { ok: false, reason: "stale", current: toRateWire(res.current) };
	}

	/**
	 * A free-shipping threshold only means something on a `free_shipping` method:
	 * the domain's `shippingCost` charges a flat rate's amount whatever the
	 * subtotal. Storing one on a flat-rate method's rate is a promise of free
	 * shipping checkout never keeps, so it is refused — the console says why
	 * first. One method read, and only when a threshold was actually sent; a
	 * missing method is left to the store's own `not_found`/404 answer.
	 */
	async #refuseFlatRateThreshold(methodId: string): Promise<void> {
		const method = await this.#stores.shippingRules.getMethod(methodId);
		if (method?.type === "flat_rate") {
			throw new CommerceInputError(
				"minSubtotalCents",
				"only applies to a free_shipping method (a flat rate always charges its amount)",
			);
		}
	}

	/** A LEAF delete: idempotent, and it NEVER answers `in_use` — nothing
	 *  references a rate row, and an order's totals were snapshotted at creation,
	 *  so removing a rate never rewrites an existing order. */
	async deleteRate(methodId: string, currency: string): Promise<RulesDeleteResult> {
		requireIdToken("methodId", methodId);
		requireCurrencyCode("currency", currency);
		const res = await this.#stores.shippingRules.deleteRate(methodId, toCurrency(currency));
		return res.ok ? { ok: true } : { ok: false, reason: "not_found" };
	}

	// -- Tax: classes ----------------------------------------------------------

	async listTaxClasses(): Promise<TaxClassWire[]> {
		const classes = await this.#stores.taxRules.listClasses();
		return classes.map(toTaxClassWire);
	}

	async createTaxClass(input: TaxClassInput): Promise<RulesCreateResult<TaxClassWire>> {
		requireIdToken("id", input.id);
		requireBoundedText("name", input.name, 1, NAME_MAX);
		return createOrRefuse(async () =>
			toTaxClassWire(await this.#stores.taxRules.createClass({ id: input.id, name: input.name })),
		);
	}

	/** LWW rename. A class id is the referent rates and products point at, so a
	 *  rename orphans nothing and needs no CAS (the row carries no money). */
	async updateTaxClass(
		classId: string,
		edit: TaxClassEdit,
	): Promise<RulesUpdateResult<TaxClassWire>> {
		requireIdToken("classId", classId);
		requireBoundedText("name", edit.name, 1, NAME_MAX);
		const res = await this.#stores.taxRules.updateClass(classId, { name: edit.name });
		return res.ok
			? { ok: true, value: toTaxClassWire(res.class) }
			: { ok: false, reason: "not_found" };
	}

	/**
	 * Delete a tax class — the ONE delete on this surface composed over TWO
	 * aggregates, and the reason it has a result type of its own.
	 *
	 * The `deleteTaxClass` use-case spans the PRODUCT aggregate (`productCommerce.
	 * countByTaxClass`, checked first) and the TAX aggregate (`taxRules.
	 * deleteClass`, whose own atomic guard knows only "≥1 rate" and is followed by
	 * `countRatesByClass` for the honest number). Each refusal therefore carries a
	 * `count`, so the console can say "3 products reference this class" rather than
	 * the generic screens' "in use, delete the children first".
	 */
	async deleteTaxClass(classId: string): Promise<TaxClassDeleteResult> {
		requireIdToken("classId", classId);
		const res = await deleteTaxClassUseCase(
			{
				taxRules: this.#stores.taxRules,
				productCommerce: this.#stores.productCommerce,
				settings: this.#stores.settingsStore,
			},
			classId,
		);
		if (res.ok) return { ok: true };
		if (res.reason === "not_found") return { ok: false, reason: "not_found" };
		if (res.reason === "in_use_by_settings") return { ok: false, reason: "in_use_by_settings" };
		if (res.reason === "in_use_by_products") {
			return { ok: false, reason: "in_use_by_products", count: res.count };
		}
		return { ok: false, reason: "in_use_by_rates", count: res.count };
	}

	// -- Tax: rates ------------------------------------------------------------

	async listTaxRates(zoneId: string): Promise<TaxRateWire[]> {
		requireIdToken("zoneId", zoneId);
		const rates = await this.#stores.taxRules.listRatesForZone(zoneId);
		return rates.map(toTaxRateWire);
	}

	async listTaxRatesForClass(classId: string): Promise<ClassTaxRateWire[]> {
		requireIdToken("taxClassId", classId);
		const [rates, zones] = await Promise.all([
			this.#stores.taxRules.listRatesForClass(classId),
			this.#stores.shippingRules.listZones(),
		]);
		const zoneIds = new Set(zones.map((z) => z.id));
		return rates.map((rate) => ({ ...toTaxRateWire(rate), zoneExists: zoneIds.has(rate.zoneId) }));
	}

	async createTaxRate(input: TaxRateInput): Promise<RulesCreateResult<TaxRateWire>> {
		requireIdToken("id", input.id);
		requireIdToken("taxClassId", input.taxClassId);
		requireIdToken("zoneId", input.zoneId);
		requireBps("rateBps", input.rateBps, MAX_TAX_RATE_BPS);
		const ratePpm = optionalRatePpm("ratePpm", input.ratePpm, input.rateBps, MAX_TAX_RATE_BPS);
		// The rate must name a declared class (#740), checked BEFORE anything is
		// written — the settings pin below included. The port still stores a rate
		// for an undeclared class (the SQL had no foreign key) by minting a nameless
		// class document `listClasses` hides, so without this a typo'd class id
		// answered `created`, parked an invisible rate and flipped "has rates".
		// Same rule, same answer as the tax options' fixed shipping class. This read
		// refuses the common case (a typo, a stale form) before the pin writes
		// anything; it is not atomic with the create, so the create ALSO passes
		// `requireDeclaredClass` (#742): a class a peer deletes between this read and
		// the write is refused inside the store's compare-and-set, with the same
		// answer, instead of leaving the rate on a nameless document.
		await this.#requireDeclaredTaxClass("taxClassId", input.taxClassId);
		// …and an existing shipping zone (#743), by the same rule and with the same
		// answer: a rate on a zone that does not exist is one no checkout can ever
		// resolve, that no list shows, and that holds its class against delete. The
		// create passes the shipping store for the same reason it passes the flag: a
		// zone a peer deletes after this read is refused inside the store's write.
		await this.#requireExistingZone("zoneId", input.zoneId);
		await this.#pinTaxSettings();
		return createOrRefuse(async () => {
			try {
				return toTaxRateWire(
					await this.#stores.taxRules.createRate(
						{
							id: input.id,
							taxClassId: input.taxClassId,
							zoneId: input.zoneId,
							rateBps: input.rateBps,
							...ratePpm,
							// The CREATE's optional-default-false is deliberate and unlike the edit's
							// required key: there is no prior value to clobber at creation.
							appliesToShipping: input.appliesToShipping ?? false,
							requireDeclaredClass: true,
						},
						this.#stores.shippingRules,
					),
				);
			} catch (err) {
				if (isTaxRateClassNotDeclaredError(err)) {
					throw undeclaredTaxClass("taxClassId", input.taxClassId);
				}
				if (isTaxRateReferenceError(err)) throw missingShippingZone("zoneId", input.zoneId);
				throw err;
			}
		});
	}

	/** CAS edit on the money-bearing `rateBps` (`expectedRateBps` is the rate the
	 *  admin read) AND on the flag (`expectedAppliesToShipping`, the flag it loaded),
	 *  so a stale tab gets `stale` instead of reverting either. `appliesToShipping`
	 *  is the required full-replace key. */
	async updateTaxRate(
		rateId: string,
		edit: TaxRateEdit,
	): Promise<RulesCasUpdateResult<TaxRateWire>> {
		requireIdToken("rateId", rateId);
		requireBps("rateBps", edit.rateBps, MAX_TAX_RATE_BPS);
		const ratePpm = optionalRatePpm("ratePpm", edit.ratePpm, edit.rateBps, MAX_TAX_RATE_BPS);
		requireBps("expectedRateBps", edit.expectedRateBps);
		const expectedRatePpm = optionalRatePpm(
			"expectedRatePpm",
			edit.expectedRatePpm,
			edit.expectedRateBps,
		);
		requireFullReplaceKey("appliesToShipping", edit);
		if (typeof edit.appliesToShipping !== "boolean") {
			throw new CommerceInputError("appliesToShipping", "must be a boolean");
		}
		requireFullReplaceKey("expectedAppliesToShipping", edit);
		if (typeof edit.expectedAppliesToShipping !== "boolean") {
			throw new CommerceInputError("expectedAppliesToShipping", "must be a boolean");
		}
		const res = await this.#stores.taxRules.updateRate(
			rateId,
			{ rateBps: edit.rateBps, ...ratePpm, appliesToShipping: edit.appliesToShipping },
			{
				rateBps: edit.expectedRateBps,
				...expectedRatePpm,
				appliesToShipping: edit.expectedAppliesToShipping,
			},
		);
		if (res.ok) return { ok: true, value: toTaxRateWire(res.rate) };
		if (res.reason === "not_found") return { ok: false, reason: "not_found" };
		return { ok: false, reason: "stale", current: toTaxRateWire(res.current) };
	}

	/** A LEAF delete: idempotent, never `in_use` — same snapshot invariant as the
	 *  shipping rate's. */
	async deleteTaxRate(rateId: string): Promise<RulesDeleteResult> {
		requireIdToken("rateId", rateId);
		await this.#pinTaxSettings();
		const res = await this.#stores.taxRules.deleteRate(rateId);
		return res.ok ? { ok: true } : { ok: false, reason: "not_found" };
	}

	// -- Store currency ------------------------------------------------------------

	/** One keyed settings read; never-saved is USD (`effectiveStoreCurrency`). */
	async getStoreCurrency(): Promise<string> {
		return effectiveStoreCurrency(await this.#stores.settingsStore.get());
	}

	// -- Tax: options (ADR-0032) -------------------------------------------------

	async getTaxSettings(): Promise<TaxSettingsRead> {
		const [saved, hasRates] = await Promise.all([
			this.#stores.settingsStore.get().then((s) => s.tax),
			this.#stores.taxRules.hasAnyRate(),
		]);
		return {
			settings: effectiveTaxSettings(saved, hasRates || this.#hasOutsideTaxCalculator),
			saved: saved !== undefined,
			hasRates,
		};
	}

	/**
	 * Replace the options whole, guarded on the VALUE the form loaded (`expected`,
	 * the same compare-on-value as a tax rate's `expectedRateBps`, ABA accepted
	 * for the same reason). Options already equal to `next` are answered `ok`
	 * without a write, so a double submit is not reported stale.
	 *
	 * The guard is atomic: the write itself is conditional on the stored block
	 * still being the one read here (`ifTax`, re-checked by the store on every
	 * compare-and-set attempt), so a peer save — or a first-rate pin — landing
	 * between this read and the write makes this save `stale`, never a clobber.
	 * With nothing saved, the effective options come from "are there rates?";
	 * every change to that (the first rate, the last rate deleted) writes a block
	 * first, which fails the `ifTax: null` condition the same way.
	 */
	async updateTaxSettings(
		next: unknown,
		opts: { expected: string; idempotencyKey: string },
	): Promise<TaxSettingsUpdateResult> {
		requireBoundedText("idempotencyKey", opts.idempotencyKey, 1, 200);
		const stored = (await this.#stores.settingsStore.get()).tax;
		const current = stored ?? effectiveTaxSettings(undefined, await this.#chargesTaxAlready());
		const currentDigest = taxSettingsDigest(current);
		const parsed = parseTaxSettings(next);
		if (!("field" in parsed) && taxSettingsDigest(parsed) === currentDigest) {
			return { ok: true, settings: current };
		}
		if (currentDigest !== opts.expected) return { ok: false, reason: "stale", current };
		// A fixed shipping tax class must name a class that exists: an unknown id
		// would silently price shipping "based on cart items" instead.
		if (!("field" in parsed) && parsed.shippingTaxClass.kind === "fixed") {
			const { taxClassId } = parsed.shippingTaxClass;
			if (!(await this.#isDeclaredTaxClass(taxClassId))) {
				return {
					ok: false,
					reason: "invalid",
					field: "tax.shippingTaxClass",
					message: `no tax class "${taxClassId}" exists`,
				};
			}
		}
		try {
			const result = await updateSettings(
				this.#stores.settingsStore,
				{ tax: next as TaxSettings },
				toIdempotencyKey(opts.idempotencyKey),
				{ ifTax: stored ?? null },
			);
			return { ok: true, settings: result.tax ?? current };
		} catch (err) {
			if (err instanceof InvalidSettingsError) {
				return { ok: false, reason: "invalid", field: err.field, message: err.message };
			}
			if (isSettingsPreconditionFailedError(err)) {
				return { ok: false, reason: "stale", current: (await this.getTaxSettings()).settings };
			}
			throw err;
		}
	}

	/** Whether `classId` is a class the merchant declared — one `listClasses`
	 *  reports. A class document that only holds rates (`name: null`) is not. */
	async #isDeclaredTaxClass(classId: string): Promise<boolean> {
		const classes = await this.#stores.taxRules.listClasses();
		return classes.some((c) => c.id === classId);
	}

	/** {@link #isDeclaredTaxClass}, or the surface's input refusal naming `field`. */
	async #requireDeclaredTaxClass(field: string, classId: string): Promise<void> {
		if (!(await this.#isDeclaredTaxClass(classId))) throw undeclaredTaxClass(field, classId);
	}

	/** The input refusal naming `field` unless `zoneId` names a shipping zone
	 *  that exists. */
	async #requireExistingZone(field: string, zoneId: string): Promise<void> {
		if ((await this.#stores.shippingRules.getZone(zoneId)) === null) {
			throw missingShippingZone(field, zoneId);
		}
	}

	/** The upgrade rule's input with nothing saved: rates exist, or an outside
	 *  calculator is registered (it replaces the rates). Same rule as the quote's. */
	async #chargesTaxAlready(): Promise<boolean> {
		return this.#hasOutsideTaxCalculator || (await this.#stores.taxRules.hasAnyRate());
	}

	/**
	 * The upgrade rule is decided by whether rates exist, so the first rate created
	 * (or the last deleted) would flip a store with nothing saved between "new" and
	 * "existing". Before either, a store with nothing saved has what it has NOW
	 * written down — a new store stays a new store (tax off), an existing one keeps
	 * its legacy behaviour.
	 *
	 * The write is conditional on nothing being saved (`ifTax: null`), checked by
	 * the store atomically with the write: an admin save that lands first wins and
	 * the pin writes nothing. Two racing pins write the same value, so each takes a
	 * key of its own (a fixed key could be pinned forever to a revision that has
	 * since moved, and refuse every later rate edit).
	 */
	async #pinTaxSettings(): Promise<void> {
		if ((await this.#stores.settingsStore.get()).tax !== undefined) return;
		const chargesTax = await this.#chargesTaxAlready();
		try {
			await this.#stores.settingsStore.update(
				{ tax: effectiveTaxSettings(undefined, chargesTax) },
				toIdempotencyKey(
					`tax-settings-pin-${this.#stores.clock.now().toISOString()}-${String(++pinSeq)}`,
				),
				{ ifTax: null },
			);
		} catch (err) {
			// Something was saved since the read above — the saved block decides now.
			if (isSettingsPreconditionFailedError(err)) return;
			throw err;
		}
	}

	// -- Coupons ---------------------------------------------------------------

	/**
	 * The admin Coupons page, its EXACT total, and the cursor for the next one.
	 *
	 * EITHER a fresh `filter` OR a previous page's `opts.cursor`, never both — the
	 * token already embeds the active filter, and this surface takes the predicate
	 * SOLELY from the token when one is present, exactly as the route does. (That
	 * is narrower than the orders/products lists, which additionally fail closed on
	 * a token whose filter disagrees with the caller's; the divergence is the
	 * route's and is ported rather than quietly fixed on one tier only.)
	 *
	 * A malformed/tampered token REJECTS, because the route answers 400 and the
	 * HTTP client throws on it.
	 */
	async listCoupons(
		filter: CouponsListFilter,
		opts: { cursor?: string; limit?: number } = {},
	): Promise<CouponsListResult> {
		const askedLimit = requireLimit(opts.limit);
		const token = opts.cursor !== undefined && opts.cursor.length > 0 ? opts.cursor : null;

		let active: CouponListFilter;
		let pos: CouponListCursor | null;
		let limit: number;
		if (token === null) {
			active = toDomainFilter(filter);
			pos = null;
			limit = askedLimit;
		} else {
			const decoded = decodeCouponCursor(token);
			const decodedPos = decoded === null ? null : couponCursorPosOf(decoded.pos);
			const decodedFilter = decoded === null ? null : revalidateFilter(decoded.filter);
			if (decoded === null || decodedPos === null || decodedFilter === null) {
				throw new CommerceInputError("cursor", "must be a cursor this surface issued");
			}
			active = decodedFilter;
			pos = decodedPos;
			limit = clampLimit(decoded.limit, askedLimit);
		}

		// The page and its EXACT count, under ONE filter, in parallel — sharing the
		// filter is what lets the count describe the page it captions.
		const [result, total] = await Promise.all([
			this.#stores.couponStore.listCoupons(active, { cursor: pos, limit }),
			this.#stores.couponStore.countCoupons(active),
		]);
		return {
			coupons: result.coupons.map(toCouponSummaryWire),
			nextCursor:
				result.nextCursor === null ? null : encodeCouponCursor(result.nextCursor, active, limit),
			total,
		};
	}

	/** One coupon by CODE, or `null` when there is none — the same 404-is-an-
	 *  absence asymmetry `getRate` keeps. The detail projection deliberately omits
	 *  the validity window (the list row carries it). */
	async getCoupon(code: string): Promise<CouponWire | null> {
		requireBoundedText("code", code, 1, NAME_MAX);
		const coupon = await this.#stores.couponStore.findByCode(code);
		return coupon === null ? null : toCouponWire(coupon);
	}

	async createCoupon(input: CouponInput): Promise<RulesCreateResult<CouponWire>> {
		requireIdToken("id", input.id);
		requireBoundedText("code", input.code, 1, NAME_MAX);
		// A CODE IS SOMETHING A SHOPPER TYPES. Whitespace inside one is invisible on
		// a receipt or a poster, the storefront trims only its ends, and nothing
		// downstream could tell `QA ADMIN` from `QA  ADMIN`. Refused at CREATE only:
		// a code is immutable, so an existing coupon minted before this rule keeps
		// being readable and redeemable exactly as it was issued.
		//
		// AND PRINTABLE ASCII ONLY — the ID charset (`isIdToken`). Codes match
		// case-insensitively (ADR-0025) and `toLowerCase` is an exact fold only on
		// ASCII; on other scripts "the same code" would hinge on Unicode
		// normalisation that a shopper's keyboard need not share with the merchant's.
		if (/\s/.test(input.code)) {
			throw new CommerceInputError("code", "must not contain spaces");
		}
		if (!isIdToken(input.code)) {
			throw new CommerceInputError("code", "must be printable ASCII");
		}
		const type = requireCouponType(input.type);
		const amountCents = optionalNonNegative("amountCents", input.amountCents);
		const rateBps = optionalBps("rateBps", input.rateBps);
		const capCents = optionalNonNegative("capCents", input.capCents);
		const minSubtotalCents = optionalNonNegative("minSubtotalCents", input.minSubtotalCents);
		const maxUses = optionalNonNegative("maxUses", input.maxUses);
		const maxUsesPerCustomer = optionalNonNegative("maxUsesPerCustomer", input.maxUsesPerCustomer);
		const startsAt = optionalInstantText("startsAt", input.startsAt);
		const expiresAt = optionalInstantText("expiresAt", input.expiresAt);
		if (input.currency !== undefined && input.currency !== null) {
			requireSupportedCurrency("currency", input.currency);
		}
		// A percentage coupon's cap and minimum spend are AMOUNTS: in the coupon's
		// currency's minor unit, so one is required with either (the coupon then
		// applies only to carts in it). One with neither needs none.
		if (
			type === "percentage" &&
			(capCents !== null || minSubtotalCents !== null) &&
			(input.currency === undefined || input.currency === null)
		) {
			throw new CommerceInputError("currency", COUPON_CURRENCY_REFUSAL.boundsNeedCurrency);
		}
		// …and only then: a currency on one with neither would restrict it to
		// that currency's carts for nothing (it can never be unbound).
		if (
			type === "percentage" &&
			capCents === null &&
			minSubtotalCents === null &&
			input.currency !== undefined &&
			input.currency !== null
		) {
			throw new CommerceInputError("currency", COUPON_CURRENCY_REFUSAL.currencyNeedsBounds);
		}
		return createOrRefuse(async () => {
			const coupon = await this.#stores.couponStore.create({
				id: input.id,
				code: input.code,
				type,
				amountCents: amountCents === null ? null : toCents(amountCents),
				rateBps,
				capCents: capCents === null ? null : toCents(capCents),
				currency:
					input.currency === undefined || input.currency === null
						? null
						: toCurrency(input.currency),
				minSubtotalCents: minSubtotalCents === null ? null : toCents(minSubtotalCents),
				startsAt,
				expiresAt,
				maxUses,
				maxUsesPerCustomer,
			});
			return toCouponWire(coupon);
		});
	}

	/**
	 * LWW edit of the economics and the validity window. This is the ONE
	 * intentional omit-⇒-null partial on this surface: every editable field is
	 * nullable in the port, so "absent" and "null" both mean "this axis is unset"
	 * — unlike the zone/rate edits, where an omitted required key would destroy
	 * meaningful config and is refused.
	 *
	 * FETCH-THEN-VALIDATE, ported from the route (issue #75): `type` is the
	 * coupon's immutable kind and is NOT on the edit body, so the only way to know
	 * which economic axis is mandatory is to read the coupon first. A blanked axis
	 * is refused BEFORE any write, with the same typed refusal the wire produces.
	 */
	async updateCoupon(couponId: string, edit: CouponEdit): Promise<RulesUpdateResult<CouponWire>> {
		requireIdToken("couponId", couponId);
		const amountCents = optionalNonNegative("amountCents", edit.amountCents);
		const rateBps = optionalBps("rateBps", edit.rateBps);
		const capCents = optionalNonNegative("capCents", edit.capCents);
		const minSubtotalCents = optionalNonNegative("minSubtotalCents", edit.minSubtotalCents);
		const maxUses = optionalNonNegative("maxUses", edit.maxUses);
		const maxUsesPerCustomer = optionalNonNegative("maxUsesPerCustomer", edit.maxUsesPerCustomer);
		const startsAt = optionalInstantText("startsAt", edit.startsAt);
		const expiresAt = optionalInstantText("expiresAt", edit.expiresAt);

		const existing = await this.#stores.couponStore.findById(couponId);
		if (existing === null) return { ok: false, reason: "not_found" };
		if (
			(existing.type === "fixed_amount" && amountCents === null) ||
			(existing.type === "percentage" && rateBps === null)
		) {
			// The route's 400, as the HTTP client renders it. NOT a rejection: this is
			// ported route behaviour rather than a boundary shape check, so both tiers
			// answer it identically and a shared case can pin it.
			return { ok: false, reason: "error", status: 400 };
		}
		// `currency`, when sent, is the currency the edit's amounts were PARSED in
		// (null: an unbound coupon's, in hundredths). It is compared with the
		// stored one so an edit read against a coupon whose currency has moved
		// since — another admin bound one — is refused (409) rather than its
		// amounts re-read in a different exponent. On an unbound coupon a
		// currency BINDS it; a set currency never changes.
		const sent = edit.currency;
		const hadBounds = existing.capCents !== null || existing.minSubtotalCents !== null;
		let bind: string | null = null;
		if (sent !== undefined) {
			if (existing.currency !== null) {
				if (sent !== existing.currency) return { ok: false, reason: "error", status: 409 };
			} else if (sent !== null) {
				requireSupportedCurrency("currency", sent);
				if (hadBounds) {
					// Binding would re-read a cap / minimum written in hundredths.
					throw new CommerceInputError("currency", COUPON_CURRENCY_REFUSAL.legacyBounds);
				}
				if (capCents === null && minSubtotalCents === null) {
					// It would restrict the coupon to one currency for nothing.
					throw new CommerceInputError("currency", COUPON_CURRENCY_REFUSAL.currencyNeedsBounds);
				}
				bind = sent;
			}
		}
		if (
			existing.type === "percentage" &&
			existing.currency === null &&
			bind === null &&
			!hadBounds &&
			(capCents !== null || minSubtotalCents !== null)
		) {
			// A NEW cap / minimum needs its currency — the same typed refusal create
			// gives. A coupon whose bounds predate that rule keeps working as it did.
			throw new CommerceInputError("currency", COUPON_CURRENCY_REFUSAL.boundsNeedCurrency);
		}

		const res = await this.#stores.couponStore.update(couponId, {
			...(bind !== null ? { bindCurrency: toCurrency(bind) } : {}),
			// The check above read the coupon OUTSIDE the store's compare-and-set; this
			// precondition repeats it INSIDE, against the revision actually replaced,
			// so a bind landing between that read and this write is refused too.
			...(sent !== undefined ? { expectCurrency: existing.currency } : {}),
			amountCents: amountCents === null ? null : toCents(amountCents),
			rateBps,
			capCents: capCents === null ? null : toCents(capCents),
			minSubtotalCents: minSubtotalCents === null ? null : toCents(minSubtotalCents),
			startsAt,
			expiresAt,
			maxUses,
			maxUsesPerCustomer,
		});
		if (res.ok) return { ok: true, value: toCouponWire(res.coupon) };
		return res.reason === "currency_moved"
			? { ok: false, reason: "error", status: 409 }
			: { ok: false, reason: "not_found" };
	}

	/**
	 * End a coupon NOW — `expiresAt` := the stores' own clock (the one checkout's
	 * `validateCoupon` is handed), never the caller's wall time.
	 *
	 * Instants are compared PARSED, never as strings: the window fields are free
	 * text up to 64 chars, and `…12:00:00Z` sorts after `…12:00:00.500Z` as a string
	 * while being the earlier instant. Parsed by `parseCouponInstant`, the reader
	 * checkout uses (issue #364) — not `Date.parse`, which rolls an impossible date
	 * over (`2026-09-31` → 1 October) and reads a zoneless one as host-local time,
	 * so retire could disagree with checkout about whether a coupon had ended.
	 *
	 * A start still in the future is DROPPED — `[future, now)` is an inverted window
	 * that would read `scheduled` for a coupon the operator just ended. Every other
	 * field is written back as READ, because the port's edit is a last-writer-wins
	 * full replace: the read narrows the window in which a concurrent edit is lost
	 * to the read-to-write gap, and does not close it (`CouponStore.update`'s doc;
	 * pinned by `coupon-retire.test.ts`).
	 */
	async retireCoupon(couponId: string): Promise<CouponRetireResult> {
		requireIdToken("couponId", couponId);
		// The write replaces the economics with the values just READ, so it is
		// conditioned on the coupon's currency still being the one read. A bind that
		// lands in between (a percentage coupon gaining a currency WITH a new cap)
		// would otherwise be a LOST UPDATE: retire would overwrite that new cap with
		// the stale null it read. The store refuses such a write (`currency_moved`)
		// and retire re-reads and retries, keeping the bind's cap.
		for (let attempt = 0; attempt < RETIRE_ATTEMPTS; attempt++) {
			const current = await this.#stores.couponStore.findById(couponId);
			if (current === null) return { ok: false, reason: "not_found" };
			const now = this.#stores.clock.now();
			const at = now.getTime();
			// An UNREADABLE bound is handled by design. The window fields are free text
			// (≤64 chars; older rows predate the write check), so a stored bound may not
			// parse. An unreadable EXPIRY reads as not-yet-ended, so retire replaces it
			// with a real instant (which is what the operator asked for); an unreadable
			// START is not "in the future", so it is kept as stored — retire changes only
			// the bound it must. Checkout already treats either as "not active".
			const expires = current.expiresAt === null ? null : parseCouponInstant(current.expiresAt);
			if (expires !== null && expires <= at) {
				return { ok: false, reason: "already_ended" };
			}
			const starts = current.startsAt === null ? null : parseCouponInstant(current.startsAt);
			const futureStart = starts !== null && starts > at;
			const retiredAt = now.toISOString();
			const res = await this.#stores.couponStore.update(couponId, {
				expectCurrency: current.currency,
				amountCents: current.amountCents,
				rateBps: current.rateBps,
				capCents: current.capCents,
				minSubtotalCents: current.minSubtotalCents,
				startsAt: futureStart ? null : current.startsAt,
				expiresAt: retiredAt,
				maxUses: current.maxUses,
				maxUsesPerCustomer: current.maxUsesPerCustomer,
			});
			if (!res.ok && res.reason === "currency_moved") continue;
			if (!res.ok) return { ok: false, reason: "not_found" };
			return {
				ok: true,
				value: {
					coupon: toCouponWire(res.coupon),
					retiredAt,
					previous: { startsAt: current.startsAt, expiresAt: current.expiresAt },
				},
			};
		}
		// A currency can be bound once and never changes, so a second read already
		// sees the final one; running out of attempts means something else is wrong.
		throw new Error(`retireCoupon(${couponId}): the coupon's currency kept moving`);
	}

	/** Idempotent delete, guarded by live redemptions (`in_use_by_redemptions`) —
	 *  a redeemed coupon is history an order's totals point at. */
	async deleteCoupon(couponId: string): Promise<RulesDeleteResult> {
		requireIdToken("couponId", couponId);
		return toDeleteResult(await this.#stores.couponStore.delete(couponId));
	}
}

// ── the wire projections, field for field ─────────────────────────────────

function toZoneWire(zone: ShippingZone): ShippingZoneWire {
	return { id: zone.id, name: zone.name, regions: zone.regions };
}

function toMethodWire(method: ShippingMethod): ShippingMethodWire {
	return {
		id: method.id,
		zoneId: method.zoneId,
		name: method.name,
		type: method.type,
		taxable: method.taxable,
	};
}

/** A method's `taxable` flag (PR 2b): absent, or a real boolean — never coerced. */
function optionalTaxable(value: unknown): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new CommerceInputError("taxable", "must be true or false");
	return value;
}

/** Money on the wire is an integer minor `amountCents` plus its ISO-4217
 *  currency — never a float, and `minSubtotalCents: null` means "no free-shipping
 *  threshold", never zero. */
function toRateWire(rate: ShippingRate): ShippingRateWire {
	return {
		methodId: rate.methodId,
		currency: rate.currency,
		amountCents: rate.amountCents,
		minSubtotalCents: rate.minSubtotalCents,
	};
}

function toTaxClassWire(cls: TaxClass): TaxClassWire {
	return { id: cls.id, name: cls.name };
}

/** Disambiguates two pins in one isolate within one clock tick. */
let pinSeq = 0;

function toTaxRateWire(rate: TaxRate): TaxRateWire {
	return {
		id: rate.id,
		taxClassId: rate.taxClassId,
		zoneId: rate.zoneId,
		rateBps: rate.rateBps,
		...(rate.ratePpm === undefined ? {} : { ratePpm: rate.ratePpm }),
		appliesToShipping: rate.appliesToShipping,
	};
}

/** `serializeCoupon`'s twin — and it OMITS `startsAt`/`expiresAt` on purpose, as
 *  that serializer does. The list row carries the window; unifying the two shapes
 *  would change what the detail read means. */
function toCouponWire(coupon: CouponRecord): CouponWire {
	return {
		id: coupon.id,
		code: coupon.code,
		type: coupon.type,
		amountCents: coupon.amountCents,
		rateBps: coupon.rateBps,
		capCents: coupon.capCents,
		currency: coupon.currency,
		minSubtotalCents: coupon.minSubtotalCents,
		maxUses: coupon.maxUses,
		maxUsesPerCustomer: coupon.maxUsesPerCustomer,
		usesCount: coupon.usesCount,
	};
}

/** `serializeCouponSummary`'s twin — every detail field PLUS the validity window
 *  and `createdAt`, because the console list renders expiry straight off the row
 *  rather than fetching each coupon's detail. */
function toCouponSummaryWire(summary: CouponSummary): CouponSummaryWire {
	return {
		id: summary.id,
		code: summary.code,
		type: summary.type,
		amountCents: summary.amountCents,
		rateBps: summary.rateBps,
		capCents: summary.capCents,
		currency: summary.currency,
		minSubtotalCents: summary.minSubtotalCents,
		startsAt: summary.startsAt,
		expiresAt: summary.expiresAt,
		maxUses: summary.maxUses,
		maxUsesPerCustomer: summary.maxUsesPerCustomer,
		usesCount: summary.usesCount,
		createdAt: summary.createdAt,
	};
}

/** The three PARENT deletes share one mapping: the port's own `in_use_by_*`
 *  reason collapses to the wire's single `in_use`, and `not_found` stays the
 *  idempotent no-op. The leaf deletes do NOT go through here — they have no
 *  referential arm at all. */
function toDeleteResult(res: { ok: true } | { ok: false; reason: string }): RulesDeleteResult {
	if (res.ok) return { ok: true };
	return res.reason === "not_found"
		? { ok: false, reason: "not_found" }
		: { ok: false, reason: "in_use" };
}

// ── a create's KNOWN-NOTHING-WRITTEN refusals ──────────────────────────────

/** The HTTP status a refused create answers with — a code the screens key copy
 *  off, never rendered. */
const CREATE_CONFLICT = 409;
const CREATE_PARENT_MISSING = 404;

/**
 * Run one create and answer its store's KNOWN refusals as the create result's
 * own `{ ok: false, status }` arm (see the class doc's "A COLLISION IS THE
 * EXCEPTION"). Matched STRUCTURALLY, by the error's `code`, so the mapping
 * survives a bundle boundary. The coupon refusals are the PORT's
 * (`@urumi.ai/otta-domain`, ADR-0025) and hold for every adapter; the shipping/tax
 * collisions are still the document store's own, since their ports declare none. Every one of these is raised before the store
 * writes anything (or after it has given its claim back), which is the whole
 * licence for answering rather than rejecting; any other throw propagates.
 */
/** @internal Exported for its unit test only. */
export async function createOrRefuse<T>(write: () => Promise<T>): Promise<RulesCreateResult<T>> {
	try {
		return { ok: true, value: await write() };
	} catch (err) {
		// One tax rate per (class, zone): a 409 that NAMES the rate already there. No
		// rate was written (the store may keep an orphan id claim, adopted by the next
		// create of that id). The store runs in this isolate — no bridge — so the
		// error always carries the fields that name the rate.
		if (isTaxRateDuplicateError(err)) {
			return {
				ok: false,
				status: CREATE_CONFLICT,
				duplicateTaxRate: {
					id: err.existingRateId,
					rateBps: err.existingRateBps,
					// The exact rate only when finer than a basis point (#425); an error
					// from across a bridge may not carry it.
					...(typeof err.existingRatePpm === "number" && err.existingRatePpm % PPM_PER_BPS !== 0
						? { ratePpm: err.existingRatePpm }
						: {}),
				},
			};
		}
		if (
			isShippingZoneIdCollisionError(err) ||
			isShippingMethodIdCollisionError(err) ||
			isShippingRateExistsError(err) ||
			isTaxClassIdCollisionError(err) ||
			isTaxRateIdCollisionError(err) ||
			isCouponIdCollisionError(err) ||
			isCouponCodeConflictError(err)
		) {
			return { ok: false, status: CREATE_CONFLICT };
		}
		if (isShippingZoneNotFoundError(err) || isShippingMethodNotFoundError(err)) {
			return { ok: false, status: CREATE_PARENT_MISSING };
		}
		throw err;
	}
}

/** The input refusal for a tax class that is not declared — one answer whether the
 *  surface's read or the store's guarded write (#742) found it missing. */
function undeclaredTaxClass(field: string, classId: string): CommerceInputError {
	return new CommerceInputError(field, `"${classId}" names no tax class that exists`);
}

/** As {@link undeclaredTaxClass}, for a shipping zone that does not exist. */
function missingShippingZone(field: string, zoneId: string): CommerceInputError {
	return new CommerceInputError(field, `"${zoneId}" names no shipping zone that exists`);
}

/** Retire re-reads after a refused write; a currency moves at most once. */
const RETIRE_ATTEMPTS = 3;

// ── the input bounds the request schemas used to hold ─────────────────────

/**
 * A full-replace key that must be SPELLED OUT.
 *
 * The wire schemas make `regions` / `minSubtotalCents` / `appliesToShipping`
 * required precisely so an omitted key is a refusal rather than a silent wipe of
 * the zone's match list, the free-shipping threshold or the shipping-tax
 * behaviour. There is no zod here to enforce it, so this does — `undefined` NEVER
 * means "leave unchanged" on these edits; an explicit `null`/`false` clears.
 */
function requireFullReplaceKey(field: string, edit: object): void {
	if (!Object.hasOwn(edit, field) || (edit as Record<string, unknown>)[field] === undefined) {
		throw new CommerceInputError(field, "is required (send an explicit value to replace it)");
	}
}

function requireShippingMethodType(value: string): ShippingMethodType {
	if (!SHIPPING_METHOD_TYPES.includes(value as ShippingMethodType)) {
		throw new CommerceInputError("type", "must be flat_rate or free_shipping");
	}
	return value as ShippingMethodType;
}

function requireCouponType(value: string): CouponType {
	if (!COUPON_TYPES.includes(value as CouponType)) {
		throw new CommerceInputError("type", "must be fixed_amount or percentage");
	}
	return value as CouponType;
}

/** Integer basis points within `max` (the WIRE bound unless a caller narrows it). */
function requireBps(field: string, value: number, max: number = MAX_BPS): number {
	if (!Number.isSafeInteger(value) || value < 0 || value > max) {
		throw new CommerceInputError(field, `must be an integer between 0 and ${String(max)}`);
	}
	return value;
}

/** An `int().nonnegative().nullable().optional()` field: absent and null are the
 *  same "unset", and anything present must be a non-negative integer. */
function optionalNonNegative(field: string, value: number | null | undefined): number | null {
	if (value === undefined || value === null) return null;
	return requireNonNegativeInteger(field, value);
}

/**
 * A tax rate's optional exact value in millionths (#425): absent ⇒ `{}` (the rate
 * is exactly `rateBps`); present ⇒ an integer whose half-up rounding IS `rateBps`
 * and within `maxBps` (in millionths), spread into the store
 * call as `{ ratePpm }`.
 */
function optionalRatePpm(
	field: string,
	value: number | undefined,
	rateBps: number,
	maxBps: number = MAX_BPS,
): { ratePpm?: number } {
	if (value === undefined) return {};
	if (
		!Number.isSafeInteger(value) ||
		value < 0 ||
		value > maxBps * PPM_PER_BPS ||
		bpsOfPpm(value) !== rateBps
	) {
		throw new CommerceInputError(
			field,
			`must be an integer between 0 and ${String(maxBps * PPM_PER_BPS)} that rounds half up to the rate in basis points`,
		);
	}
	return { ratePpm: value };
}

function optionalBps(field: string, value: number | null | undefined): number | null {
	if (value === undefined || value === null) return null;
	return requireBps(field, value);
}

/**
 * A coupon window bound: the wire's `min(1).max(64)`, AND a zoned ISO-8601
 * instant (`parseCouponInstant`, the domain's one reader). This used to be
 * length-only, for parity with a wire that never parsed one — but checkout now
 * FAILS CLOSED on a bound it cannot read, so an unreadable value stored here
 * would be a coupon that silently can never be redeemed. Refusing it at the
 * write is the honest end of the same rule. What is stored is the CANONICAL
 * `toISOString()` form of the instant, not the text as sent.
 */
function optionalInstantText(field: string, value: string | null | undefined): string | null {
	if (value === undefined || value === null) return null;
	requireBoundedText(field, value, 1, INSTANT_TEXT_MAX);
	const instant = parseCouponInstant(value);
	if (instant === null) {
		throw new CommerceInputError(field, "must be an ISO-8601 instant with Z or an offset");
	}
	// STORED CANONICAL (`toISOString()`): the console's edit form round-trips the
	// stored bound, so a stored `+01:00` or `24:00` spelling would be re-rendered
	// and re-saved in another form — the canonical text is the one an untouched
	// save cannot move.
	return new Date(instant).toISOString();
}

/** The page size the caller asked for, bounded as the query schema bounded it.
 *  Absent ⇒ the schema's own default. */
function requireLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		throw new CommerceInputError("limit", `must be an integer between 1 and ${String(MAX_LIMIT)}`);
	}
	return limit;
}

/** The caller's filter as a domain `CouponListFilter`. An EMPTY value is an
 *  ABSENT axis, not an empty one — the HTTP client omits a zero-length `search`
 *  from its query string entirely. */
function toDomainFilter(filter: CouponsListFilter): CouponListFilter {
	const out: CouponListFilter = {};
	if (filter.search !== undefined && filter.search.length > 0) {
		out.search = requireBoundedText("search", filter.search, 1, NAME_MAX);
	}
	return out;
}

// ── the opaque cursor, ported from the route ──────────────────────────────

interface DecodedCouponCursor {
	pos: unknown;
	filter: unknown;
	limit: unknown;
}

function encodeCouponCursor(
	pos: CouponListCursor,
	filter: CouponListFilter,
	limit: number,
): string {
	const payload = { pos: { createdAt: pos.createdAt, couponId: pos.couponId }, filter, limit };
	return toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

/** Decode a token; `null` on ANY malformed/tampered/garbage input, so a bad token
 *  is a refusal rather than a throw from inside `atob`. */
function decodeCouponCursor(token: string): DecodedCouponCursor | null {
	try {
		const json = new TextDecoder().decode(fromBase64Url(token));
		const parsed = JSON.parse(json) as unknown;
		if (parsed === null || typeof parsed !== "object") return null;
		const p = parsed as DecodedCouponCursor;
		return { pos: p.pos, filter: p.filter, limit: p.limit };
	} catch {
		return null;
	}
}

/** Exactly what `z.string().datetime()` accepts — the validator the route's own
 *  cursor schema puts in front of the position's instant. Mirrored rather than
 *  approximated: the value is compared LEXICOGRAPHICALLY by the store's keyset
 *  predicate, so a real instant that is not `toISOString()`-shaped would page
 *  from somewhere the operator never asked for. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** `couponCursorPosOf`'s twin: `{ createdAt: <ISO instant>, couponId: <opaque,
 *  bounded> }`, or null when malformed. */
function couponCursorPosOf(pos: unknown): CouponListCursor | null {
	if (pos === null || typeof pos !== "object") return null;
	const p = pos as { createdAt?: unknown; couponId?: unknown };
	if (typeof p.createdAt !== "string" || !ISO_INSTANT.test(p.createdAt)) return null;
	if (Number.isNaN(Date.parse(p.createdAt))) return null;
	if (typeof p.couponId !== "string" || p.couponId.length === 0 || p.couponId.length > 200) {
		return null;
	}
	return { createdAt: p.createdAt, couponId: p.couponId };
}

/** RE-VALIDATE the decoded filter before trusting it — the token is
 *  operator-round-trippable input like any other. An unknown axis is a refusal
 *  here (the same narrower-on-purpose stance the products/orders clients take),
 *  because a non-strict re-parse would silently drop it and serve a page under a
 *  predicate that is not the one the token claimed. */
function revalidateFilter(filter: unknown): CouponListFilter | null {
	if (filter === null || typeof filter !== "object") return null;
	const f = filter as Record<string, unknown>;
	for (const key of Object.keys(f)) {
		if (key !== "search") return null;
	}
	const out: CouponListFilter = {};
	if (f["search"] !== undefined) {
		const search = f["search"];
		if (typeof search !== "string" || search.length === 0 || search.length > NAME_MAX) return null;
		out.search = search;
	}
	return out;
}

/** Clamp a decoded limit into [1, 100] — a token's limit is RE-CLAMPED, never
 *  honoured past the max. Falls back to the caller's own bounded limit. */
function clampLimit(decoded: unknown, askedLimit: number): number {
	const raw = typeof decoded === "number" && Number.isFinite(decoded) ? decoded : askedLimit;
	return Math.min(Math.max(Math.trunc(raw), 1), MAX_LIMIT);
}

// Portable base64url (Node + workerd both provide btoa/atob + TextEncoder).
function toBase64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(token: string): Uint8Array {
	const b64 = token.replace(/-/g, "+").replace(/_/g, "/");
	const bin = atob(b64); // throws on invalid base64 ⇒ caught by decodeCouponCursor
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/**
 * ADR-0021: a zone's regions are the ISO codes checkout matches a buyer's
 * address against — `null`, or an array of ISO 3166-1 countries and ISO 3166-2
 * `CC-SUB` subdivisions, stored uppercased. The console validates first (and
 * explains); this is the second line, so no caller of the surface can store a
 * region that could never match. Overlaps between zones are the console's
 * check: they need the whole registry, and a refusal here could not name the
 * other zone any better.
 */
function requireZoneRegions(regions: unknown): string[] | null {
	if (regions === null) return null;
	if (!Array.isArray(regions)) {
		throw new CommerceInputError("regions", "must be null or an array of ISO region codes");
	}
	const { codes, invalid } = parseZoneRegions(regions);
	if (invalid.length > 0) {
		throw new CommerceInputError("regions", `not ISO region codes: ${invalid.join(", ")}`);
	}
	return codes;
}
