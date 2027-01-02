/**
 * `commerceClientContract` — the transport-agnostic client contract (work order
 * 02, INC-A7 / D6 / D7 tier T5).
 *
 * WHAT THIS IS. The behavioural spec of the commerce client surface. Every case
 * here is shaped as *arrange backend state* → *call a client method* → *assert
 * the returned value or the typed rejection*. Nothing in this file knows how the
 * call travels: no URLs, no headers, no status codes, no request recording.
 *
 * WHY IT EXISTS, AND WHY IT OUTLIVED ITS OCCASION. It was lifted out of the HTTP
 * client's own test files so the in-process client could be proved behaviourally
 * identical BEFORE the HTTP one was deleted — a spec only one transport can
 * execute cannot do that. INC-D3b has now deleted the HTTP tier, so the
 * in-process tier is the only one left and
 * `commerce-client-contract.in-process.test.ts` is the only file that runs this.
 * The spec stays separate from that runner anyway: it is the port's behavioural
 * contract, and keeping it free of any one implementation's construction detail
 * is what would let a second implementation be held to it again.
 *
 * THREE SLICES, one per increment that consumed it:
 *   - `storefrontCommerceClientContract`       → INC-B10a (`CommerceClient`)
 *   - `adminOrdersProductsClientContract`      → INC-B10b (orders + products)
 *   - `adminRulesReportingClientContract`      → INC-B10c (rules + reporting)
 *
 * ASYNC REJECTIONS ONLY. Most failures here are typed RESULT VALUES
 * (`{ ok: false, reason }`) and are asserted as values. Where the port declares no
 * typed result — a malformed input — the failure is asserted as an AWAITED
 * REJECTION and never as a synchronous `throw`, so an implementation that refuses
 * before it does any work and one that cannot refuse before a round trip behave
 * alike under the same case. No case anywhere in this file asserts a status code,
 * in either direction; see `expectRejectedInput` for the one asymmetry that
 * follows from that and how it is handled.
 *
 * MONEY. Every amount in this file is an integer in minor units with an
 * explicit ISO-4217 currency, as the port requires.
 */

import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { AdminOrdersSurface } from "../../src/admin/admin-orders-surface.js";
import type { AdminProductsSurface } from "../../src/admin/admin-products-surface.js";
import type { AdminRulesSurface } from "../../src/admin/admin-rules-surface.js";
import type { ReportingSettingsSurface } from "../../src/admin/reporting-settings-surface.js";
import {
	RESUME_EMAIL_MAX_ATTEMPTS,
	RESUME_EMAIL_ORDER_MAX_ATTEMPTS,
} from "../../src/commerce/resume-proof.js";
import type { CommerceClient, CommerceMoney } from "../../src/product-commerce/commerce-client.js";

// ── The tier interface ────────────────────────────────────────────────────
//
// A "tier" is one implementation plus the means to seed state behind it. The
// four admin surfaces are named by `Pick<…>` of the PORTS in `src/admin/*-
// surface.ts` purely to borrow their method signatures — this file never
// constructs one. Restating each method here rather than aliasing the port whole
// is what keeps the cases below and the port from drifting apart silently: a
// method added to a port is not exercised until it is named here too.

/** The admin orders surface the contract exercises — the port's WHOLE surface,
 *  named method by method, for the same reason products is: all twelve are
 *  implemented in-process, and a surface that listed fewer would let one be
 *  forgotten silently. */
export type OrdersClientSurface = Pick<
	AdminOrdersSurface,
	| "listOrders"
	| "getOrder"
	| "transitionOrder"
	| "resolveReconciliation"
	| "recordFulfillment"
	| "cancelOrder"
	| "getCustomerContext"
	| "getTimeline"
	| "getRefunds"
	| "refundOrder"
	| "listNotes"
	| "addNote"
>;
/** The admin products surface the contract exercises — the port's WHOLE
 *  surface, named method by method, because all seven are implemented in-process
 *  and a surface that listed fewer would let one be forgotten silently. */
export type ProductsClientSurface = Pick<
	AdminProductsSurface,
	| "updateProduct"
	| "restock"
	| "removeStock"
	| "listProducts"
	| "getProduct"
	| "getProductSummaries"
	| "getTaxClasses"
>;
/** The rules surface the contract exercises (shipping, tax, coupons) — the
 *  port's WHOLE surface, all twenty-five methods named one by one, because all
 *  twenty-five are implemented in-process and a surface that listed fewer would
 *  let one be forgotten silently. */
export type RulesClientSurface = Pick<
	AdminRulesSurface,
	| "listZones"
	| "createZone"
	| "updateZone"
	| "deleteZone"
	| "listMethods"
	| "createMethod"
	| "updateMethod"
	| "deleteMethod"
	| "getRate"
	| "createRate"
	| "updateRate"
	| "deleteRate"
	| "listTaxClasses"
	| "createTaxClass"
	| "updateTaxClass"
	| "deleteTaxClass"
	| "listTaxRates"
	| "listTaxRatesForClass"
	| "createTaxRate"
	| "updateTaxRate"
	| "deleteTaxRate"
	| "listCoupons"
	| "getCoupon"
	| "createCoupon"
	| "updateCoupon"
	| "deleteCoupon"
	| "retireCoupon"
>;
/**
 * The reporting + settings surface, in full (work order 02, INC-B10c-ii).
 *
 * EVERY METHOD IS LISTED, for the same reason `RulesClientSurface` lists all
 * twenty-five: adding a method to `ReportingSettingsSurface` without deciding
 * what the implementation does about it has to be a COMPILE error here, not a
 * gap discovered when a console screen is bound to a client that cannot serve
 * it.
 */
export type ReportingClientSurface = Pick<
	ReportingSettingsSurface,
	| "getRevenue"
	| "getOrdersByStatus"
	| "getTopProducts"
	| "getLowStock"
	| "getSettings"
	| "updateSettings"
>;

/**
 * What a tier's admin composition hands back.
 *
 * EVERY SURFACE EXCEPT `products` IS OPTIONAL, and that is a statement about the
 * world rather than a convenience: a tier is entitled to bind fewer surfaces than
 * the contract knows about, and the optionality is how it says so out loud.
 *
 * `orders` (INC-B10b-ii), `rules` (INC-B10c-i) and `reporting` (INC-B10c-ii) ARE
 * ALL FOLDED IN NOW and are still typed optional, which is
 * deliberate: each is read through `requireSurface` — the `rules` idiom — so a tier
 * that binds the slice without an orders surface fails LOUDLY at bind time,
 * naming itself and the surface, rather than being unable to express the gap at
 * all. `products` is the one non-optional member because the slice reads it in
 * its own `beforeAll` before any case runs.
 *
 * THE ALTERNATIVE WAS A STUB — an empty `listOrders`, an empty `listCoupons`, a
 * zeroed `getRevenue` — and a stub would make those slices PASS against an
 * implementation that does nothing. A green suite asserting the absence of
 * behaviour is worse than a missing one, because it is indistinguishable from
 * evidence. An absent surface makes its slice fail loudly instead
 * (`requireSurface`), so the gap shows up in a test report and closes by wiring,
 * never by softening a case.
 */
export interface AdminClientSurfaces {
	orders?: OrdersClientSurface;
	products: ProductsClientSurface;
	rules?: RulesClientSurface;
	reporting?: ReportingClientSurface;
}

/** One `product_commerce` row — the only backend state the lifted cases seed
 *  other than carts. Derived from what the eight source files actually arrange:
 *  a sku, an optional price, an optional snapshot title, an optional initial
 *  on-hand count. Nothing else is seeded anywhere in them. */
export interface ArrangedProduct {
	productId: string;
	sku: string;
	price?: CommerceMoney;
	/** The snapshot title. Absent ⇒ the tier seeds one (`Product <productId>`): a
	 *  seeded product is a sellable one, and every sell path refuses an untitled
	 *  row (#109). `null` ⇒ the tier seeds NO title, for a case about that refusal. */
	title?: string | null;
	onHand?: number;
	/** Whether the seeded product is PUBLISHED (its publish gate open), the state
	 *  `content:afterPublish` leaves it in. Defaults to `true`: a seeded product is a
	 *  sellable one, because every sell path refuses an unpublished row. A case about
	 *  the gate itself passes `false` and drives the flips it asserts on. */
	published?: boolean;
	/** Physical by default. A digital product ships nothing (ADR-0021). */
	productKind?: "physical" | "digital";
	idempotencyKey: string;
}

/**
 * One minted customer session — the ONLY credential any identity-bearing method
 * takes. `customerId` is what the tier's session store resolved the bearer to.
 *
 * It is typed optional because a bearer that resolves to nothing is a real outcome
 * the hook must be able to report, but the isolation case REQUIRES it and asserts
 * it present: a tier that minted a session whose bearer it cannot resolve has not
 * minted a session, and failing there is better than silently skipping the
 * cross-customer comparison that follows.
 */
export interface ArrangedSession {
	readonly bearer: string;
	readonly customerId?: string;
}

/** One GUEST order — an order under an email that has not been proven yet, which
 *  is the real state an order is in before its buyer logs in and claims it. Every
 *  optional field has a default, so a case names only what it asserts on. */
export interface ArrangedOrder {
	orderId: string;
	/** The email the order was placed under. Logging in as it claims the order. */
	buyerRef: string;
	sku?: string;
	productId?: string;
	title?: string;
	unitPrice?: CommerceMoney;
	quantity?: number;
	/** The method the order was placed with. Defaults to `stripe`. */
	paymentMethod?: "stripe" | "cod";
	/**
	 * A SETTLED payment for the order, in the order's currency: the order is
	 * flipped `pending → paid` and one `succeeded` payment row is recorded under
	 * the order's method, carrying `providerRef` (the PaymentIntent / transaction
	 * id a gateway refund targets). This is what gives the refund ceiling —
	 * `min(Σ captured, frozen total)` — a non-zero value. Absent ⇒ a pending order
	 * with nothing captured, the state every order is born in.
	 */
	captured?: { amountCents: number; providerRef: string };
	/** The shipping snapshot the order was priced with — absent ⇒ none, which is
	 *  every order placed without a method. */
	shippingMethod?: { zoneId: string | null; methodId: string };
}

/** A complete ship-to for the destination-refusal cases (ADR-0021). */
function refusalAddress(country: string, region?: string) {
	return {
		name: "Ada",
		line1: "1 Main St",
		city: "Town",
		postalCode: "00001",
		country,
		...(region !== undefined ? { region } : {}),
	};
}

/** One shipping zone, one flat-rate method in it, and optionally the rate. A spec
 *  with NO rate is how a case arranges the rate-missing refusal: the method
 *  resolves and its rate does not. */
export interface ArrangedShippingMethod {
	zoneId: string;
	methodId: string;
	rate?: CommerceMoney;
	/** A `standard`-class tax rate in the zone, applied to shipping too — so a
	 *  case can show when a zone's tax does and does not reach a quote. */
	taxRateBps?: number;
	/** The zone's ISO region codes (ADR-0021) — what a destination matches.
	 *  Absent ⇒ `null`, a zone that matches no address. A second spec naming
	 *  an existing zone adds a method to it (the zone is not re-created). */
	regions?: string[];
}

/**
 * One fixed-amount coupon, in the shape the quote path validates. Every refusal
 * the quote can return is arranged by a field here, and NONE of them by waiting:
 * the window bounds are absolute instants far outside any tier's clock, and
 * exhaustion is `maxUses: 0` (uses start at zero, and zero uses of zero permitted
 * is already exhausted). A tier's clock therefore never enters these cases.
 */
export interface ArrangedCoupon {
	id: string;
	code: string;
	/** The discount, in integer minor units with its own currency — which is what
	 *  the currency-mismatch refusal compares against the cart's. */
	amount: CommerceMoney;
	minSubtotalCents?: number | null;
	maxUses?: number | null;
	/** Absent ⇒ no per-customer cap. */
	maxUsesPerCustomer?: number | null;
	startsAt?: string | null;
	expiresAt?: string | null;
}

export interface CommerceClientTierArrange {
	/** Seed (or re-seed) one commerce row; resolves to its productId. */
	product(spec: ArrangedProduct): Promise<string>;
	/** Seed an empty cart; resolves to its cartId. */
	cart(currency?: string): Promise<string>;
	/**
	 * Mint a real session for `email`, through whatever login this transport
	 * genuinely has — never by writing a session row behind the port's back. That
	 * is the point of the hook: the identity cases below are worth nothing if the
	 * bearer they hold was not issued the way a shopper's is.
	 */
	session(email: string): Promise<ArrangedSession>;
	/** Seed one guest order; resolves to its orderId. */
	order(spec: ArrangedOrder): Promise<string>;
	/**
	 * Settle a seeded order `pending → paid` the way the payment provider's
	 * confirmation does (the settle path's `markPaid`), with no capture recorded. The
	 * admin surface cannot do it (ADR-0026: no manual mark-paid), so a case that
	 * needs a paid order arranges one here.
	 */
	settle(orderId: string): Promise<void>;
	/** Seed one address belonging to `session`'s customer. */
	address(session: ArrangedSession, spec: { name: string }): Promise<void>;
	/** Seed a shipping zone + method (+ rate, when the spec carries one). */
	shippingMethod(spec: ArrangedShippingMethod): Promise<void>;
	/** Seed one coupon. */
	coupon(spec: ArrangedCoupon): Promise<void>;
	/** Seed one tax-class registry entry. Seeded through the port on both tiers —
	 *  the admin rules client that would otherwise create one is a surface the
	 *  products slice must not depend on. */
	taxClass(spec: { id: string; name: string }): Promise<void>;
}

/**
 * OPTIONAL. A tier that can move its own clock forward implements this, and the
 * cases whose subject is an elapsed deadline run on it; a tier without one SKIPS
 * those cases, with the reason in the case name rather than in a comment nobody
 * reads from a test report.
 *
 * It is optional because a shared, long-lived backend cannot honour it: winding
 * one clock forward expires every OTHER case's holds too, and a tier whose
 * `reset()` is a documented no-op has no way to put that back.
 */
export interface CommerceClientTierClock {
	advance(ms: number): Promise<void>;
}

/** Place an order at exactly `.500` of a second, and answer that second. */
async function arrangeAtHalfSecond(
	tier: CommerceClientTier,
	orders: Pick<AdminOrdersSurface, "getOrder">,
	orderId: string,
): Promise<string> {
	const createdAt = async (id: string) => {
		const found = await orders.getOrder(id);
		if (found === null) throw new Error("arranged order did not read back");
		return found.order.createdAt;
	};
	// The tier's clock can only be moved, so read it off an order first.
	await tier.arrange.order({ orderId: `clock-${orderId}`, buyerRef: "clock@example.test" });
	const ms = new Date(await createdAt(`clock-${orderId}`)).getUTCMilliseconds();
	await tier.clock!.advance(1500 - ms);
	await tier.arrange.order({ orderId, buyerRef: "half@example.test" });
	const at = await createdAt(orderId);
	if (!at.endsWith(".500Z")) throw new Error(`arranged at ${at}, not at half past a second`);
	return at.slice(0, 19);
}

/**
 * OPTIONAL. Whether this tier composes a payment gateway at all, i.e. whether a
 * checkout can SUCCEED on it and a refund can reach a provider. Absent ⇒ neither
 * can, and the cases whose subject is a minted order or a gateway refund skip
 * with the reason in the case name.
 */
export interface CommerceClientTierPayments {
	/** The method whose gateway this tier composes. */
	readonly method: "stripe";
	/**
	 * OPTIONAL: flips the composed gateway's `refundable` capability. The
	 * manual-refund case sets it `false` for its own duration, so a refund is
	 * RECORDED as a manual, off-platform refund and never sent to a provider (what
	 * Stripe with no secret key does), then restores `true`. Absent ⇒ the
	 * manual-refund case skips, saying so in its name.
	 */
	readonly setRefundable?: (refundable: boolean) => void;
	/**
	 * Every refund call the tier's composed gateways have received, oldest first
	 * and across cases (a case filters by its own idempotency key, which is
	 * disjoint by rule). This is the PROVIDER's view: what money a refund actually
	 * asked a payment provider to move, which the ledger alone cannot show.
	 */
	providerRefundCalls(): readonly ProviderRefundCall[];
	/**
	 * OPTIONAL: every `createIntent` call the tier's composed gateways have
	 * received, oldest first and across cases (filter by order id). It is how a
	 * case proves a resumed payment asked the provider for the SAME intent — the
	 * same idempotency key, the same amount — rather than a second one. Absent ⇒
	 * that half of the resume case is skipped, saying so in its name.
	 */
	providerIntentCalls?(): readonly ProviderIntentCall[];
}

/** One `createIntent` request as a payment gateway received it. */
export interface ProviderIntentCall {
	readonly gateway: string;
	readonly orderId: string;
	readonly amountCents: number;
	readonly currency: string;
	readonly idempotencyKey: string;
}

/** One refund request as a payment gateway received it. Money in integer minor
 *  units, as the port carries it. */
export interface ProviderRefundCall {
	readonly gateway: string;
	readonly orderId: string;
	readonly providerRef: string;
	readonly amountCents: number;
	readonly currency: string;
	readonly idempotencyKey: string;
}

export interface CommerceClientTier {
	/** Names the tier in every `describe` this contract registers. */
	readonly name: string;
	/** Stand the backend up. Called once per slice, in `beforeAll`. */
	setup(): Promise<void>;
	/** Tear it down. The caller wires this to its own `afterAll`. */
	teardown(): Promise<void>;
	/** Per-case state reset, called in `beforeEach`. A tier whose cases are
	 *  already disjoint by id may implement this as a documented no-op. */
	reset(): Promise<void>;
	makeClient(): Promise<CommerceClient>;
	/** OPTIONAL: a tier that binds only the storefront surface omits it. The
	 *  storefront slice never asks for it; the two admin slices fail loudly
	 *  rather than skipping silently (`assertAdminClients`). */
	makeAdminClients?(): Promise<AdminClientSurfaces>;
	/** OPTIONAL: see {@link CommerceClientTierClock}. Absent ⇒ the cases whose
	 *  subject is an elapsed deadline skip, saying so in their own names. */
	readonly clock?: CommerceClientTierClock;
	/** OPTIONAL: see {@link CommerceClientTierPayments}. Absent ⇒ the cases whose
	 *  subject is a minted order or a gateway refund skip, saying so in their own
	 *  names. The in-process tier declares it (it composes a fake Stripe gateway),
	 *  so the checkout-replay, lapsed-hold and refund cases run there. */
	readonly payments?: CommerceClientTierPayments;
	/** How many attempt-throttle documents the tier's store holds — so a case can
	 *  show a refused guess wrote nothing. Optional: the cases that need it skip. */
	readonly throttleDocuments?: () => Promise<number>;
	arrange: CommerceClientTierArrange;
}

/**
 * A refused input, asserted the ONE way both transports can honour.
 *
 * AWAITED, ALWAYS. The rejection must arrive from the returned promise and never
 * from a synchronous `throw`, so an in-process method that checks its inputs
 * immediately and a client that cannot refuse anything before its round trip
 * behave alike under one case.
 *
 * THE CODE WHERE THERE IS ONE, AND NEVER A STATUS. One transport refuses at its
 * own boundary with a structural `INVALID_INPUT` naming the field; the other
 * refuses at a wire, and its client error carries that wire's status and body and
 * no code at all. Asserting the code unconditionally would fail a tier over the
 * SHAPE of its error rather than over its behaviour, and asserting the status
 * would smuggle the wire back into the one contract that exists to be free of it.
 * So: both must reject, and a tier that does name a code must name the right one.
 */
async function expectRejectedInput(call: Promise<unknown>, field: string): Promise<void> {
	let raised: unknown;
	let resolved = false;
	await call.then(
		() => {
			resolved = true;
		},
		(err: unknown) => {
			raised = err;
		},
	);
	if (resolved) throw new Error(`expected a rejection for ${field}; the call resolved instead`);
	expect(raised, `${field}: rejected with an error`).toBeInstanceOf(Error);
	const code = (raised as { code?: unknown }).code;
	if (code !== undefined) {
		expect(code, `${field}: structural code`).toBe("INVALID_INPUT");
		expect((raised as { field?: unknown }).field, `${field}: the field it names`).toBe(field);
	}
}

/** Fails at collection time, so a tier wired to an admin slice without admin
 *  clients is a loud error and never a quietly empty run. */
function assertAdminClients(
	tier: CommerceClientTier,
): NonNullable<CommerceClientTier["makeAdminClients"]> {
	if (tier.makeAdminClients === undefined) {
		throw new Error(
			`commerceClientContract: tier "${tier.name}" provides no admin clients, so it cannot run an admin slice`,
		);
	}
	return tier.makeAdminClients.bind(tier);
}

/** One admin surface, or a loud failure naming the tier and the surface it does
 *  not have. The counterpart to `AdminClientSurfaces`' optional members: a slice
 *  bound to a tier that lacks its surface FAILS rather than running against a
 *  stub that would agree with anything. */
function requireSurface<K extends keyof AdminClientSurfaces>(
	tier: CommerceClientTier,
	surfaces: AdminClientSurfaces,
	key: K,
): NonNullable<AdminClientSurfaces[K]> {
	const surface = surfaces[key];
	if (surface === undefined) {
		throw new Error(
			`commerceClientContract: tier "${tier.name}" provides no admin ${key} surface, so it cannot run the slice that exercises it`,
		);
	}
	return surface as NonNullable<AdminClientSurfaces[K]>;
}

// WHICH SEEDING PATH. A case whose SUBJECT is a write method calls that method
// directly — `upsertProductCommerce`, `createCart` and `addCartLine` are under
// test in their own cases and must not be hidden behind `arrange`. A case that
// merely NEEDS a product or a cart to exist uses `tier.arrange.*`, so a tier
// with a cheaper way to seed state can take it.
//
// ORDERING AND `reset()`. Every case below addresses disjoint product ids, skus,
// cart ids, rule ids and idempotency keys, which is the only reason a tier may
// implement `reset()` as a no-op. No case may depend on state another case left
// behind. The first real `reset()` lands with the in-process tier at INC-B10a.
//
// TIME. The lifted cases control it only by passing explicit `contentUpdatedAt` /
// `expectedUpdatedAt` watermark ARGUMENTS, which are inputs to the port and
// travel with the cases. Exactly ONE case needs more than that — the elapsed
// hold — and it takes it through the OPTIONAL `clock` hook rather than by
// sleeping, so a tier that cannot move its clock skips that one case and runs
// every other. No case asserts a generated id.
//
// TWO OPTIONAL HOOKS, AND WHY OPTIONAL IS NOT A LOOPHOLE. `clock` and `payments`
// gate only the cases whose subject needs them — a movable clock, a composed
// payment gateway — and the in-process tier offers both, so nothing it runs is
// excused from the shared spec. A gated
// case states its gate in its own NAME, so a test report says which tier skipped
// what and why without anyone reading this file. Every other case runs on every
// tier, unchanged: the moment a tier is allowed to narrow, reorder or soften one,
// the equivalence this contract exists to prove is gone.

// ── Slice 1: the storefront `CommerceClient` ──────────────────────────────

export function storefrontCommerceClientContract(tier: CommerceClientTier): void {
	describe(`commerceClientContract — storefront [${tier.name}]`, () => {
		let client: CommerceClient;

		beforeAll(async () => {
			await tier.setup();
			client = await tier.makeClient();
		});
		beforeEach(async () => {
			await tier.reset();
		});

		// ── product_commerce ──────────────────────────────────────────────

		test("upsertProductCommerce creates the commerce row from exactly the fields it was given", async () => {
			const row = await client.upsertProductCommerce(
				"prod-c1",
				{ sku: "SKU-C1", price: { amount: 1500, currency: "USD" }, productKind: "physical" },
				"k1",
			);
			expect(row).toMatchObject({
				productId: "prod-c1",
				sku: "SKU-C1",
				price: { amount: 1500, currency: "USD" },
				active: false,
				deletedAt: null,
			});
		});

		test("replay with the same Idempotency-Key is a no-op returning the existing row unchanged", async () => {
			const first = await client.upsertProductCommerce(
				"prod-c2",
				{ sku: "SKU-C2", price: { amount: 100, currency: "USD" } },
				"k2",
			);
			const replay = await client.upsertProductCommerce(
				"prod-c2",
				{ sku: "SKU-C2-CHANGED", price: { amount: 999, currency: "USD" } },
				"k2",
			);
			expect(replay).toEqual(first);
		});

		test("#112 a titleRejection clears the stored title, so the product is no longer ordered under its previous name", async () => {
			await client.upsertProductCommerce(
				"prod-c-tr",
				{ sku: "SKU-C-TR", price: { amount: 100, currency: "USD" }, title: "Old name" },
				"k-tr-1",
			);
			const before = await client.getCommerceBatch(["prod-c-tr"]);
			expect(before[0]?.title).toBe("Old name");
			await client.upsertProductCommerce(
				"prod-c-tr",
				{ titleRejection: "The title is blank." },
				"k-tr-2",
			);
			// The batch read is what checkout and the review name a line from.
			const [after] = await client.getCommerceBatch(["prod-c-tr"]);
			expect(after?.productId).toBe("prod-c-tr");
			expect(after?.title).toBeNull();
		});

		test("#112 a titleRejection is refused alongside a title, empty, or over 500 characters", async () => {
			for (const input of [
				{ title: "Mug", titleRejection: "The title is blank." },
				{ titleRejection: "" },
				{ titleRejection: "R".repeat(501) },
			]) {
				await expect(
					client.upsertProductCommerce("prod-c-tr-bad", input, "k-tr-bad"),
					JSON.stringify(input).slice(0, 80),
				).rejects.toThrow(/titleRejection/);
			}
		});

		test("getProductCommerce reads the row back; an unknown productId resolves to null (not a thrown error)", async () => {
			await client.upsertProductCommerce("prod-c3", { sku: "SKU-C3" }, "k3");
			const found = await client.getProductCommerce("prod-c3");
			expect(found).toMatchObject({ productId: "prod-c3", sku: "SKU-C3" });

			const missing = await client.getProductCommerce("does-not-exist");
			expect(missing).toBeNull();
		});

		test("softDeleteProductCommerce soft-deletes: retained, active=false, deletedAt set", async () => {
			await client.upsertProductCommerce("prod-c4", { sku: "SKU-C4" }, "k4");
			await client.softDeleteProductCommerce("prod-c4", "del-1");
			const row = await client.getProductCommerce("prod-c4");
			expect(row?.active).toBe(false);
			expect(row?.deletedAt).not.toBeNull();
			expect(row?.sku).toBe("SKU-C4"); // commercial data preserved, not wiped
		});

		test("restoreProductCommerce clears the tombstone (issue #447): live again, still inactive, sku kept", async () => {
			await client.upsertProductCommerce("prod-c4r", { sku: "SKU-C4R" }, "k4r");
			await client.softDeleteProductCommerce("prod-c4r", "del-1");
			await client.restoreProductCommerce("prod-c4r", "restore-1", "2999-01-01T00:00:00.000Z");
			const row = await client.getProductCommerce("prod-c4r");
			expect(row).toMatchObject({ deletedAt: null, active: false, sku: "SKU-C4R" });
		});

		test("getCommerceBatch returns only the known items, each carrying inStock", async () => {
			await client.upsertProductCommerce(
				"prod-cb1",
				{ sku: "SKU-CB1", price: { amount: 1999, currency: "USD" }, initialOnHand: 3 },
				"kcb1",
			);
			await client.upsertProductCommerce(
				"prod-cb2",
				{ sku: "SKU-CB2", price: { amount: 500, currency: "EUR" } },
				"kcb2",
			);

			const items = await client.getCommerceBatch(["prod-cb1", "prod-cb2", "prod-cb-unknown"]);

			expect(items).toHaveLength(2);
			const byId = new Map(items.map((item) => [item.productId, item]));
			expect(byId.get("prod-cb1")).toEqual({
				productId: "prod-cb1",
				sku: "SKU-CB1",
				price: { amount: 1999, currency: "USD" },
				title: null,
				compareAtPrice: null,
				inStock: true,
				active: false, // unpublished until the deferred afterPublish wiring lands
				// What checkout taxes it by (#423): no class named, taxable by default.
				taxClass: null,
				taxStatus: "taxable",
			});
			expect(byId.get("prod-cb2")).toEqual({
				productId: "prod-cb2",
				sku: "SKU-CB2",
				price: { amount: 500, currency: "EUR" },
				title: null,
				compareAtPrice: null,
				inStock: false, // never seeded — coarse out-of-stock, still listed
				active: false,
				taxClass: null,
				taxStatus: "taxable",
			});
			// The unknown id is OMITTED — absence, not an error entry.
			expect(byId.has("prod-cb-unknown")).toBe(false);
		});

		// ── Variants: the client-side contract ────────────────────────────
		// The two disjoint write bodies and the refusal normalization: the
		// caller is handed `reason` for every documented refusal, like every
		// other typed failure the port returns.

		const VWM = "2026-08-08T00:00:00.000Z";

		async function parentProduct(id: string, skuValue: string): Promise<void> {
			await tier.arrange.product({
				productId: id,
				sku: skuValue,
				price: { amount: 1000, currency: "USD" },
				title: id,
				idempotencyKey: `vparent-${id}`,
			});
		}

		test("declare → price → list: the two writers each write only their own half", async () => {
			await parentProduct("prod-cv1", "SKU-CV1");
			const declared = await client.upsertProductVariant(
				"prod-cv1",
				"large",
				{ title: "Large", contentUpdatedAt: VWM },
				"cv1-declare",
			);
			expect(declared).toMatchObject({
				productId: "prod-cv1",
				variantKey: "large",
				title: "Large",
				sku: null,
				price: null, // absent is absent — never 0
				orphanedAt: null,
			});

			const priced = await client.updateProductVariantFields(
				"prod-cv1",
				"large",
				{ sku: "SKU-CV1-L", price: { amount: 2599, currency: "USD" } },
				declared.updatedAt,
				"cv1-price",
			);
			expect(priced).toMatchObject({
				ok: true,
				variant: {
					sku: "SKU-CV1-L",
					price: { amount: 2599, currency: "USD" },
					title: "Large", // the commerce edit cannot touch the name
				},
			});

			const listed = await client.listProductVariants("prod-cv1");
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({ variantKey: "large", sku: "SKU-CV1-L", inStock: false });
		});

		test("listProductVariants on a product with no variants is an empty array, never a throw", async () => {
			expect(await client.listProductVariants("prod-cv-none")).toEqual([]);
		});

		test("every documented edit refusal arrives as a typed VALUE on `reason`, never a thrown error", async () => {
			await parentProduct("prod-cv2", "SKU-CV2");
			await parentProduct("prod-cv2-other", "SKU-CV2-TAKEN");
			const declared = await client.upsertProductVariant(
				"prod-cv2",
				"large",
				{ title: "Large", contentUpdatedAt: VWM },
				"cv2-declare",
			);

			// Unknown key.
			expect(
				await client.updateProductVariantFields(
					"prod-cv2",
					"never-declared",
					{ price: { amount: 100, currency: "USD" } },
					declared.updatedAt,
					"cv2-unknown",
				),
			).toEqual({ ok: false, reason: "VARIANT_NOT_FOUND" });

			// Lost update — the fresh watermark travels with the refusal.
			expect(
				await client.updateProductVariantFields(
					"prod-cv2",
					"large",
					{ price: { amount: 100, currency: "USD" } },
					"2020-01-01T00:00:00.000Z",
					"cv2-stale",
				),
			).toEqual({ ok: false, reason: "STALE_EDIT", currentUpdatedAt: declared.updatedAt });

			// A currency the product cannot honour.
			expect(
				await client.updateProductVariantFields(
					"prod-cv2",
					"large",
					{ price: { amount: 100, currency: "EUR" } },
					declared.updatedAt,
					"cv2-currency",
				),
			).toMatchObject({ ok: false, reason: "CURRENCY_MISMATCH" });

			// A sku another live sellable unit holds.
			expect(
				await client.updateProductVariantFields(
					"prod-cv2",
					"large",
					{ sku: "SKU-CV2-TAKEN", price: { amount: 100, currency: "USD" } },
					declared.updatedAt,
					"cv2-taken",
				),
			).toEqual({ ok: false, reason: "SKU_TAKEN", sku: "SKU-CV2-TAKEN" });
		});

		test("deactivate orphans the row without deleting it — gone from the public read, brought back intact by a re-declare", async () => {
			await parentProduct("prod-cv3", "SKU-CV3");
			const declared = await client.upsertProductVariant(
				"prod-cv3",
				"large",
				{ title: "Large", contentUpdatedAt: VWM },
				"cv3-declare",
			);
			const priced = await client.updateProductVariantFields(
				"prod-cv3",
				"large",
				{ sku: "SKU-CV3-L", price: { amount: 4200, currency: "USD" } },
				declared.updatedAt,
				"cv3-price",
			);
			if (!priced.ok) throw new Error("unreachable");

			await client.deactivateProductVariant(
				"prod-cv3",
				"large",
				"cv3-drop",
				"2026-08-09T00:00:00.000Z",
			);
			// The public read carries live sizes only, so a discontinued one — and its
			// last price — simply is not there.
			expect(await client.listProductVariants("prod-cv3")).toEqual([]);

			// Retained, not deleted: the CMS declaring the key again brings back the
			// same row with its sku and price intact, which is only possible because
			// the tombstone kept them.
			const back = await client.upsertProductVariant(
				"prod-cv3",
				"large",
				{ title: "Large", contentUpdatedAt: "2026-08-10T00:00:00.000Z" },
				"cv3-resurrect",
			);
			expect(back).toMatchObject({
				sku: "SKU-CV3-L",
				price: { amount: 4200, currency: "USD" },
				orphanedAt: null,
			});
			const listed = await client.listProductVariants("prod-cv3");
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({ variantKey: "large", sku: "SKU-CV3-L" });

			// An unknown key is a no-op, not an error — the sync fires and forgets.
			await expect(
				client.deactivateProductVariant(
					"prod-cv3",
					"never-declared",
					"cv3-drop-unknown",
					"2026-08-09T00:00:00.000Z",
				),
			).resolves.toBeUndefined();
		});

		test("a variant key carrying URL-significant characters addresses its own row", async () => {
			await parentProduct("prod-cv4", "SKU-CV4");
			const key = "size/extra large";
			const declared = await client.upsertProductVariant(
				"prod-cv4",
				key,
				{ title: "Extra Large", contentUpdatedAt: VWM },
				"cv4-declare",
			);
			expect(declared.variantKey).toBe(key);
			const listed = await client.listProductVariants("prod-cv4");
			expect(listed.map((row) => row.variantKey)).toEqual([key]);
		});

		test("applyProductVariantSync (#602) declares, renames and orphans one save in one call — sku and price carried through", async () => {
			await parentProduct("prod-cv5", "SKU-CV5");
			await client.applyProductVariantSync("prod-cv5", {
				contentUpdatedAt: VWM,
				declares: [
					{ variantKey: "small", title: "Small", idempotencyKey: "cv5-d-small-1" },
					{ variantKey: "large", title: "Large", idempotencyKey: "cv5-d-large-1" },
				],
				orphanIdempotencyKey: (key) => `cv5-o-${key}-1`,
			});
			const [large] = (await client.listProductVariants("prod-cv5")).filter(
				(row) => row.variantKey === "large",
			);
			if (large === undefined) throw new Error("unreachable");
			const priced = await client.updateProductVariantFields(
				"prod-cv5",
				"large",
				{ sku: "SKU-CV5-L", price: { amount: 4200, currency: "USD" } },
				large.updatedAt,
				"cv5-price",
			);
			expect(priced.ok).toBe(true);

			// The next save renames "large" and drops "small".
			await client.applyProductVariantSync("prod-cv5", {
				contentUpdatedAt: "2026-08-09T00:00:00.000Z",
				declares: [{ variantKey: "large", title: "Large (L)", idempotencyKey: "cv5-d-large-2" }],
				orphanIdempotencyKey: (key) => `cv5-o-${key}-2`,
			});

			const listed = await client.listProductVariants("prod-cv5");
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({
				variantKey: "large",
				title: "Large (L)",
				sku: "SKU-CV5-L",
				price: { amount: 4200, currency: "USD" },
			});
		});

		test("applyProductVariantSync takes back at most `skuClaimBudget` skus, names the sizes it left, and resumes when sent again (#637)", async () => {
			const pid = "prod-cv7";
			await parentProduct(pid, "SKU-CV7");
			const keys = ["a", "b", "c"];
			const save = (declared: readonly string[], day: number, skuClaimBudget?: number) =>
				client.applyProductVariantSync(pid, {
					contentUpdatedAt: `2026-08-1${String(day)}T00:00:00.000Z`,
					declares: declared.map((variantKey) => ({
						variantKey,
						idempotencyKey: `cv7-d-${variantKey}-${String(day)}`,
					})),
					orphanIdempotencyKey: (key) => `cv7-o-${key}-${String(day)}`,
					...(skuClaimBudget !== undefined ? { skuClaimBudget } : {}),
				});
			expect(await save(keys, 1)).toEqual({ deferred: [] });
			for (const row of await client.listProductVariants(pid)) {
				const edited = await client.updateProductVariantFields(
					pid,
					row.variantKey,
					{ sku: `SKU-CV7-${row.variantKey}` },
					row.updatedAt,
					`cv7-sku-${row.variantKey}`,
				);
				expect(edited.ok).toBe(true);
			}
			await save([], 2);

			expect(await save(keys, 3, 2)).toEqual({ deferred: ["c"] });
			expect(await save(keys, 3, 2)).toEqual({ deferred: [] });
			const back = await client.listProductVariants(pid);
			expect(back.map((row) => [row.variantKey, row.orphanedAt, row.sku])).toEqual(
				keys.map((key) => [key, null, `SKU-CV7-${key}`]),
			);
		});

		test("applyProductVariantSync refuses an invalid row before writing anything", async () => {
			await expect(
				client.applyProductVariantSync("prod-cv6", {
					contentUpdatedAt: VWM,
					declares: [
						{ variantKey: "small", idempotencyKey: "cv6-d-small" },
						{ variantKey: "", idempotencyKey: "cv6-d-blank" },
					],
					orphanIdempotencyKey: null,
				}),
			).rejects.toThrow();
			for (const skuClaimBudget of [Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
				await expect(
					client.applyProductVariantSync("prod-cv6", {
						contentUpdatedAt: VWM,
						declares: [{ variantKey: "small", idempotencyKey: "cv6-d-small" }],
						orphanIdempotencyKey: null,
						skuClaimBudget,
					}),
				).rejects.toMatchObject({ code: "INVALID_INPUT", field: "skuClaimBudget" });
			}
			expect(await client.listProductVariants("prod-cv6")).toEqual([]);
		});
		// ── end variants ──────────────────────────────────────────────────

		// ── cart ──────────────────────────────────────────────────────────

		/** Seed a `product_commerce` row keyed by its CMS content id (the productId
		 *  join key), optionally priced. Returns the productId so a cart add can
		 *  thread it, exactly as the storefront now does (issue #80). */
		async function seedProduct(opts: {
			sku: string;
			onHand: number;
			price?: CommerceMoney;
		}): Promise<string> {
			return tier.arrange.product({
				productId: `prod-for-${opts.sku}`,
				sku: opts.sku,
				...(opts.price !== undefined ? { price: opts.price } : {}),
				onHand: opts.onHand,
				idempotencyKey: `seed-${opts.sku}`,
			});
		}

		test("createCart mints a cartId with no ok-envelope (a bare success shape)", async () => {
			const { cartId } = await client.createCart();
			expect(typeof cartId).toBe("string");
			expect(cartId.length).toBeGreaterThan(0);
		});

		test("createCart accepts an explicit currency, defaulting server-side otherwise", async () => {
			const { cartId } = await client.createCart("EUR");
			const result = await client.getCart(cartId);
			expect(result).toMatchObject({
				ok: true,
				// `orderId: null` (#132): a fresh cart names no order.
				cart: { currency: "EUR", state: "active", orderId: null, lines: [] },
			});
		});

		// Issue #39: a plain create may carry the caller's idempotency key — the
		// storefront's per-submission add-to-cart key — so a double-submitted first
		// add lands in ONE cart instead of minting an orphan per request.
		test("createCart replayed under the same idempotency key answers the same cart and mints nothing", async () => {
			const productId = await seedProduct({
				sku: "SKU-CREATE-KEY",
				onHand: 5,
				price: { amount: 900, currency: "USD" },
			});
			const { cartId } = await client.createCart(undefined, "create-key-1");
			const added = await client.addCartLine(
				cartId,
				"SKU-CREATE-KEY",
				productId,
				1,
				"create-key-1",
			);
			if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);

			// The replay names a different currency on purpose: the first create
			// decided the cart, and a replay neither rewrites nor replaces it.
			const replay = await client.createCart("EUR", "create-key-1");
			expect(replay).toEqual({ cartId });
			expect(await client.getCart(cartId)).toMatchObject({
				ok: true,
				cart: { currency: "USD", state: "active", lines: [{ sku: "SKU-CREATE-KEY", qty: 1 }] },
			});
		});

		test("createCart under two different idempotency keys mints two carts, and a keyless create always mints its own", async () => {
			const a = await client.createCart(undefined, "create-key-a");
			const b = await client.createCart(undefined, "create-key-b");
			const bare = await client.createCart();
			expect(new Set([a.cartId, b.cartId, bare.cartId]).size).toBe(3);
		});

		// What scopes a create key to ONE visitor is that only that visitor holds it:
		// the key is a bearer secret, as the cart id it answers is. The client cannot
		// see visitors (the routes are cookie-blind), so it guarantees the rest — a
		// key reaches only the cart minted under that exact key, never one the server
		// keyed itself, and never one minted without a key.
		test("a different visitor's create — under its own key, or none — never answers the first visitor's cart", async () => {
			const first = await client.createCart(undefined, "create-key-visitor-1");
			const otherKey = await client.createCart(undefined, "create-key-visitor-2");
			const keyless = await client.createCart();
			// A caller that names the first cart's id AS a key gets a cart of its own.
			const byId = await client.createCart(undefined, first.cartId);
			expect(new Set([first.cartId, otherKey.cartId, keyless.cartId, byId.cartId]).size).toBe(4);
		});

		test("createCart refuses a malformed idempotency key rather than minting an unkeyed cart", async () => {
			const refused = { code: "INVALID_INPUT", field: "idempotencyKey" };
			await expect(client.createCart(undefined, "")).rejects.toMatchObject(refused);
			await expect(client.createCart(undefined, "k\u0000nul")).rejects.toMatchObject(refused);
			await expect(client.createCart(undefined, "k".repeat(513))).rejects.toMatchObject(refused);
		});

		test("a currency-shaped code outside the currency table (XYZ) is refused on every non-admin write that names one", async () => {
			// Three letters passes the shape check; the table is what every money
			// boundary (checkout rounding, Stripe's exponent) knows. Issue #457.
			const refused = { code: "INVALID_INPUT", field: "currency" };
			await expect(client.createCart("XYZ")).rejects.toMatchObject(refused);
			await expect(client.replaceCart("cart-any", "XYZ")).rejects.toMatchObject(refused);
			await expect(
				client.upsertProductCommerce(
					"prod-xyz",
					{ sku: "SKU-XYZ", price: { amount: 1000, currency: "XYZ" } },
					"xyz-upsert",
				),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "price.currency" });
			expect(await client.getProductCommerce("prod-xyz")).toBeNull();
			await tier.arrange.product({
				productId: "prod-xyz-v",
				sku: "SKU-XYZ-V",
				price: { amount: 1000, currency: "USD" },
				title: "prod-xyz-v",
				idempotencyKey: "xyz-parent",
			});
			const declared = await client.upsertProductVariant(
				"prod-xyz-v",
				"large",
				{ title: "Large", contentUpdatedAt: "2026-08-08T00:00:00.000Z" },
				"xyz-declare",
			);
			await expect(
				client.updateProductVariantFields(
					"prod-xyz-v",
					"large",
					{ price: { amount: 2000, currency: "XYZ" } },
					declared.updatedAt,
					"xyz-variant",
				),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "price.currency" });
		});

		// The storefront replaces a spent cart under a key derived from it, so two
		// racing requests land in ONE new cart (cart-rotation.ts on the site).
		// The storefront replaces a SPENT cart under a key the server derives from it,
		// so two racing requests land in ONE new cart (cart-rotation.ts on the site).
		// The caller names only the spent cart; it can never choose a key.
		test("replaceCart refuses an unknown cart and an active one", async () => {
			expect(await client.replaceCart("cart-never-minted")).toEqual({
				ok: false,
				reason: "CART_NOT_FOUND",
			});
			const active = await tier.arrange.cart("USD");
			expect(await client.replaceCart(active)).toEqual({
				ok: false,
				reason: "CART_NOT_CHECKED_OUT",
			});
		});

		test.skipIf(tier.payments === undefined)(
			"replaceCart refuses a checked-out cart whose order is still PENDING — its payment may still happen (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const productId = await tier.arrange.product({
					productId: "prod-replace",
					sku: "SKU-REPLACE",
					title: "Replace Product",
					price: { amount: 700, currency: "USD" },
					onHand: 2,
					idempotencyKey: "replace-seed",
				});
				const spent = await tier.arrange.cart("USD");
				const added = await client.addCartLine(spent, "SKU-REPLACE", productId, 1, "replace-add");
				if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
				const placed = await client.createOrder(
					{ cartId: spent, paymentMethod, buyerRef: "replace@example.test" },
					"replace-key",
				);
				if (!placed.ok) throw new Error(`checkout failed: ${placed.reason}`);
				// The order was just minted, so it is pending: the cart is not yet spent.
				expect(await client.replaceCart(spent)).toEqual({
					ok: false,
					reason: "ORDER_NOT_FINISHED",
				});
			},
		);

		test("getCart on an unknown cartId returns the typed CART_NOT_FOUND token, not a thrown error", async () => {
			const result = await client.getCart("does-not-exist");
			expect(result).toEqual({ ok: false, reason: "CART_NOT_FOUND" });
		});

		test("getCartWithSettings is getCart plus getStorefrontSettings, from one read", async () => {
			const cartId = await tier.arrange.cart();
			const both = await client.getCartWithSettings(cartId);
			expect(both.cart).toEqual(await client.getCart(cartId));
			expect(both.settings).toEqual(await client.getStorefrontSettings());
			expect(await client.getCartWithSettings("does-not-exist")).toMatchObject({
				cart: { ok: false, reason: "CART_NOT_FOUND" },
			});
		});

		// ── issue #80: the storefront now threads productId end-to-end ─────
		test("addCartLine threads productId; the persisted line carries it (non-null) and the cart read reflects it", async () => {
			const productId = await seedProduct({
				sku: "SKU-PID-1",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();

			const added = await client.addCartLine(cartId, "SKU-PID-1", productId, 2, "pid-add-1");
			expect(added.ok).toBe(true);
			if (!added.ok) throw new Error("unreachable");
			expect(added.line).toMatchObject({ sku: "SKU-PID-1", qty: 2, productId });
			expect(added.line.productId).not.toBeNull();

			const read = await client.getCart(cartId);
			expect(read).toMatchObject({
				ok: true,
				cart: { lines: [{ sku: "SKU-PID-1", qty: 2, productId }] },
			});
		});

		test("a priced cart QUOTES computed totals: 2 × 1500 minor units is a 3000 subtotal and, nothing else selected, a 3000 total", async () => {
			const productId = await seedProduct({
				sku: "SKU-QUOTE-OK",
				onHand: 10,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-QUOTE-OK", productId, 2, "quote-ok-1");
			if (!added.ok) throw new Error("unreachable");

			const quoted = await client.quoteCheckout({ cartId });
			expect(quoted.ok).toBe(true);
			if (!quoted.ok) throw new Error("unreachable");
			// Integer minor units all the way through — 2 × $15.00, no shipping,
			// tax or coupon selected, so subtotal IS the total. No float anywhere.
			expect(quoted.breakdown.subtotalCents).toBe(3000);
			expect(quoted.breakdown.totalCents).toBe(3000);
		});

		test("a KWD cart quotes its total ROUNDED to 0.010 with a signed roundingCents; the order and its public read carry the same (ADR-0035 amendment)", async () => {
			// A title too: an order snapshots it, so a product without one is unpriced.
			const productId = await tier.arrange.product({
				productId: "prod-for-SKU-KWD-ROUND",
				sku: "SKU-KWD-ROUND",
				title: "Dinar Widget",
				price: { amount: 1234, currency: "KWD" },
				onHand: 10,
				idempotencyKey: "seed-SKU-KWD-ROUND",
			});
			const cartId = await tier.arrange.cart("KWD");
			const added = await client.addCartLine(cartId, "SKU-KWD-ROUND", productId, 1, "kwd-round-1");
			if (!added.ok) throw new Error("unreachable");

			const quoted = await client.quoteCheckout({ cartId });
			if (!quoted.ok) throw new Error(`quote failed: ${quoted.reason}`);
			expect(quoted.breakdown.subtotalCents).toBe(1234);
			expect(quoted.breakdown.roundingCents).toBe(-4);
			expect(quoted.breakdown.totalCents).toBe(1230);

			if (tier.payments === undefined) return;
			const placed = await client.createOrder(
				{ cartId, paymentMethod: tier.payments.method, buyerRef: "kwd@example.test" },
				"kwd-round-order",
			);
			if (!placed.ok) throw new Error(`checkout failed: ${placed.reason}`);
			expect(placed.order.totals.roundingCents).toBe(-4);
			const read = await client.getPublicOrder(placed.order.id);
			if (!read.ok) throw new Error("order vanished");
			expect(read.order.totals.totalCents).toBe(1230);
			expect(read.order.totals.roundingCents).toBe(-4);
		});

		test("a USD quote carries no roundingCents key at all", async () => {
			const productId = await seedProduct({
				sku: "SKU-USD-NOROUND",
				onHand: 10,
				price: { amount: 1234, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(
				cartId,
				"SKU-USD-NOROUND",
				productId,
				1,
				"usd-noround-1",
			);
			if (!added.ok) throw new Error("unreachable");
			const quoted = await client.quoteCheckout({ cartId });
			if (!quoted.ok) throw new Error(`quote failed: ${quoted.reason}`);
			expect(quoted.breakdown.totalCents).toBe(1234);
			expect(Object.hasOwn(quoted.breakdown, "roundingCents")).toBe(false);
		});

		// The guarantee this test has always made is unchanged — threading a
		// productId must never make an unpriced row look purchasable — but the
		// service now makes it EARLIER. Since the add endpoint's SKU guard, an
		// unpriced sellable unit is refused at the Add button rather than accepted
		// and then refused at the quote, so the shopper is told while they can
		// still do something about it and no stock is held for a line that could
		// never have been bought.
		test("no false positive: an UNPRICED product (row exists, no price) is refused PRODUCT_NOT_PRICED at the ADD, with the productId threaded", async () => {
			const productId = await seedProduct({ sku: "SKU-UNPRICED", onHand: 5 }); // no price
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-UNPRICED", productId, 1, "unpriced-1");
			expect(added).toEqual({ ok: false, reason: "PRODUCT_NOT_PRICED" });

			// Nothing persisted, nothing held, and the cart is still empty — so the
			// downstream quote cannot see a priced line either.
			const read = await client.getCart(cartId);
			expect(read).toMatchObject({ ok: true, cart: { lines: [] } });
			expect(await client.quoteCheckout({ cartId })).toEqual({
				ok: false,
				reason: "CART_EMPTY",
			});
		});

		// ── the publish gate is a SELL rule, not only a listing one ────────
		// An unpublished (`active=false`) or deleted product keeps its sku, price and
		// stock row, so nothing but the gate stops it being bought: the add refuses
		// it up front and the quote refuses a cart that held it before the lifecycle
		// event landed. Both answer with a token the storefront already renders.

		test("an UNPUBLISHED product is refused PRODUCT_NOT_PRICED at the ADD — nothing held, nothing persisted", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-draft",
				sku: "SKU-DRAFT",
				price: { amount: 1400, currency: "USD" },
				onHand: 5,
				published: false,
				idempotencyKey: "seed-draft",
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-DRAFT", productId, 1, "draft-add-1");
			expect(added).toEqual({ ok: false, reason: "PRODUCT_NOT_PRICED" });
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a product UNPUBLISHED after being sold is refused at the add — and publishing it again restores the add", async () => {
			const productId = await seedProduct({
				sku: "SKU-UNPUB",
				onHand: 5,
				price: { amount: 1400, currency: "USD" },
			});
			await client.deactivateProductCommerce(productId, "unpub-1", "2026-08-01T00:00:00.000Z");
			const cartId = await tier.arrange.cart("USD");
			expect(await client.addCartLine(cartId, "SKU-UNPUB", productId, 1, "unpub-add-1")).toEqual({
				ok: false,
				reason: "PRODUCT_NOT_PRICED",
			});
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });

			await client.activateProductCommerce(productId, "repub-1", "2026-08-02T00:00:00.000Z");
			const again = await client.addCartLine(cartId, "SKU-UNPUB", productId, 1, "unpub-add-2");
			expect(again.ok).toBe(true);
		});

		test("a DELETED product is refused at the add (SKU_MISMATCH — it names no live sellable unit)", async () => {
			const productId = await seedProduct({
				sku: "SKU-DELETED",
				onHand: 5,
				price: { amount: 1400, currency: "USD" },
			});
			await client.softDeleteProductCommerce(productId, "del-1");
			const cartId = await tier.arrange.cart("USD");
			expect(await client.addCartLine(cartId, "SKU-DELETED", productId, 1, "del-add-1")).toEqual({
				ok: false,
				reason: "SKU_MISMATCH",
			});
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test.each([["UNPUBLISHED"], ["DELETED"]] as const)(
			"a cart holding a line whose product was %s after the add no longer QUOTES (PRODUCT_NOT_PRICED), and its hold is left intact",
			async (lifecycle) => {
				const tag = lifecycle === "UNPUBLISHED" ? "UNPUBQ" : "DELQ";
				const productId = await seedProduct({
					sku: `SKU-${tag}`,
					onHand: 5,
					price: { amount: 1400, currency: "USD" },
				});
				const cartId = await tier.arrange.cart("USD");
				const added = await client.addCartLine(cartId, `SKU-${tag}`, productId, 1, `${tag}-add`);
				if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
				expect((await client.quoteCheckout({ cartId })).ok).toBe(true);

				if (lifecycle === "UNPUBLISHED") {
					await client.deactivateProductCommerce(
						productId,
						`${tag}-flip`,
						"2026-08-01T00:00:00.000Z",
					);
				} else {
					await client.softDeleteProductCommerce(productId, `${tag}-flip`);
				}

				expect(await client.quoteCheckout({ cartId })).toEqual({
					ok: false,
					reason: "PRODUCT_NOT_PRICED",
				});
				// The refusal is read-only: the line and its reservation are still there
				// for the shopper to remove (which releases the unit) or the sweep to reap.
				expect(await client.getCart(cartId)).toMatchObject({
					ok: true,
					cart: {
						state: "active",
						lines: [{ sku: `SKU-${tag}`, reservationId: added.line.reservationId }],
					},
				});
			},
		);

		// ── the title is a SELL rule too (#109 / #156 / #166) ───────────────
		// `createOrderFromCart` refuses a line whose product has a null title (an
		// order line snapshots it), so the add and the quote refuse the same product
		// with the same token. Otherwise a buyer adds it, sees a priced review, enters
		// their address and fails at the last step. The tier seeds a title by
		// default, so these cases ask for an untitled row explicitly.

		test("an UNTITLED product is refused PRODUCT_NOT_PRICED at the ADD — nothing held, nothing persisted", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-untitled",
				sku: "SKU-UNTITLED",
				title: null,
				price: { amount: 1400, currency: "USD" },
				onHand: 5,
				productKind: "digital",
				idempotencyKey: "seed-untitled",
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-UNTITLED", productId, 1, "untitled-1");
			expect(added).toEqual({ ok: false, reason: "PRODUCT_NOT_PRICED" });
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a BARE add (no productId) of an UNTITLED physical product's sku is refused PRODUCT_NOT_PRICED too — nothing held (#540)", async () => {
			await tier.arrange.product({
				productId: "prod-bare-untitled",
				sku: "SKU-BARE-UNTITLED",
				title: null,
				price: { amount: 1400, currency: "USD" },
				onHand: 5,
				productKind: "physical",
				idempotencyKey: "seed-bare-untitled",
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(
				cartId,
				"SKU-BARE-UNTITLED",
				null,
				1,
				"bare-untitled-1",
			);
			expect(added).toEqual({ ok: false, reason: "PRODUCT_NOT_PRICED" });
			// Refused before the reserve: no line, so no hold.
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a cart whose product LOST its title after the add no longer QUOTES (PRODUCT_NOT_PRICED) — the same answer the order gives", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-untitledq",
				sku: "SKU-UNTITLEDQ",
				title: "Otta Tee",
				price: { amount: 1400, currency: "USD" },
				onHand: 5,
				productKind: "digital",
				idempotencyKey: "seed-untitledq",
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-UNTITLEDQ", productId, 1, "untitledq-1");
			if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
			expect((await client.quoteCheckout({ cartId })).ok).toBe(true);

			// The CMS sync's only way to clear a stored title (#112).
			await client.upsertProductCommerce(
				productId,
				{ titleRejection: "The title is blank." },
				"untitledq-clear",
			);

			expect(await client.quoteCheckout({ cartId })).toEqual({
				ok: false,
				reason: "PRODUCT_NOT_PRICED",
			});
			if (tier.payments === undefined) return;
			const placed = await client.createOrder(
				{ cartId, paymentMethod: tier.payments.method, buyerRef: "untitled@example.test" },
				"untitledq-order",
			);
			expect(placed).toMatchObject({ ok: false, reason: "PRODUCT_NOT_PRICED" });
		});

		// Issue #111: a line added without a productId (a bare add, or a cart from
		// before the storefront threaded one) still carries its sku, and a sku names
		// exactly one live product row. The cart read and both checkout paths fall
		// back to that row, so such a cart prices and checks out instead of failing
		// at the last step with PRODUCT_NOT_PRICED.
		test("a legacy add with NO productId stores the product its sku names (#540), and the cart read, the quote and the order price it (#111)", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-for-SKU-LEGACY",
				sku: "SKU-LEGACY",
				title: "Legacy Widget",
				price: { amount: 1500, currency: "USD" },
				onHand: 5,
				idempotencyKey: "seed-SKU-LEGACY",
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-LEGACY", null, 1, "legacy-1");
			if (!added.ok) throw new Error("unreachable");
			// #540: the add resolves the sku itself and stores the product it names.
			expect(added.line.productId).toBe(productId);

			// The cart read names the product the sku belongs to, so the cart page
			// can price the line.
			expect(await client.getCart(cartId)).toMatchObject({
				ok: true,
				cart: { lines: [{ sku: "SKU-LEGACY", productId }] },
			});

			const quoted = await client.quoteCheckout({ cartId });
			if (!quoted.ok) throw new Error(`quote failed: ${quoted.reason}`);
			expect(quoted.breakdown.subtotalCents).toBe(1500);

			if (tier.payments === undefined) return;
			const placed = await client.createOrder(
				{ cartId, paymentMethod: tier.payments.method, buyerRef: "legacy@example.test" },
				"legacy-order",
			);
			if (!placed.ok) throw new Error(`checkout failed: ${placed.reason}`);
			expect(placed.order.totals.subtotalCents).toBe(1500);
		});

		// #540: a BARE add (no productId) resolves its sku at the add, to the one
		// live product row whose own sku it is, and runs the sellable gate a
		// threaded add runs. So a variant's, an unpriced or an unpublished sku is
		// refused at the Add button with the threaded add's answer, and no stock is
		// held for a line checkout would refuse.
		test("a BARE add of a sellable sku stores the product it resolves to (#540)", async () => {
			const productId = await seedProduct({
				sku: "SKU-BARE-OK",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-BARE-OK", null, 2, "bare-ok-1");
			expect(added).toMatchObject({ ok: true, line: { sku: "SKU-BARE-OK", productId, qty: 2 } });
			expect(await client.getCart(cartId)).toMatchObject({
				ok: true,
				cart: { lines: [{ sku: "SKU-BARE-OK", productId, qty: 2 }] },
			});
		});

		test("a BARE add of an UNPRICED or UNPUBLISHED sku is refused PRODUCT_NOT_PRICED, holding nothing (#540)", async () => {
			await seedProduct({ sku: "SKU-BARE-UNPRICED", onHand: 5 });
			await tier.arrange.product({
				productId: "prod-bare-draft",
				sku: "SKU-BARE-DRAFT",
				price: { amount: 1400, currency: "USD" },
				onHand: 5,
				published: false,
				idempotencyKey: "seed-bare-draft",
			});
			const cartId = await tier.arrange.cart("USD");
			for (const sku of ["SKU-BARE-UNPRICED", "SKU-BARE-DRAFT"]) {
				expect(await client.addCartLine(cartId, sku, null, 1, `bare-${sku}`), sku).toEqual({
					ok: false,
					reason: "PRODUCT_NOT_PRICED",
				});
			}
			// Refused before the reserve: no line, so no hold.
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a BARE add of a VARIANT's sku, or of a sku no product holds, is refused SKU_MISMATCH, holding nothing (#540)", async () => {
			const productId = await seedProduct({
				sku: "SKU-BARE-VAR",
				onHand: 5,
				price: { amount: 2000, currency: "USD" },
			});
			// Stock the size as the variant test above does: free a donor's sku.
			const donor = await seedProduct({
				sku: "SKU-BARE-VAR-L",
				onHand: 4,
				price: { amount: 2500, currency: "USD" },
			});
			await client.softDeleteProductCommerce(donor, "bare-var-free-sku");
			const declared = await client.upsertProductVariant(
				productId,
				"large",
				{ title: "Large", contentUpdatedAt: "2026-08-08T00:00:00.000Z" },
				"bare-var-declare",
			);
			const priced = await client.updateProductVariantFields(
				productId,
				"large",
				{ sku: "SKU-BARE-VAR-L", price: { amount: 2500, currency: "USD" } },
				declared.updatedAt,
				"bare-var-price",
			);
			if (!priced.ok) throw new Error("unreachable");

			const cartId = await tier.arrange.cart("USD");
			expect(await client.addCartLine(cartId, "SKU-BARE-VAR-L", null, 1, "bare-var-add")).toEqual({
				ok: false,
				reason: "SKU_MISMATCH",
			});
			expect(await client.addCartLine(cartId, "SKU-BARE-NOBODY", null, 1, "bare-none")).toEqual({
				ok: false,
				reason: "SKU_MISMATCH",
			});
			// Refused before the reserve: no line, so no hold.
			expect(await client.getCart(cartId)).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a bare-added line whose product is deleted afterwards still quotes PRODUCT_NOT_PRICED (#111, #540)", async () => {
			const productId = await seedProduct({
				sku: "SKU-LEGACY-GONE",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-LEGACY-GONE", null, 1, "legacy-gone-1");
			if (!added.ok) throw new Error("unreachable");
			await client.softDeleteProductCommerce(productId, "legacy-gone-delete");

			// The add stored the product it resolved to (#540); that row is deleted
			// now, so the line names a product nobody sells and is unpriceable.
			expect(await client.getCart(cartId)).toMatchObject({
				ok: true,
				cart: { lines: [{ sku: "SKU-LEGACY-GONE", productId }] },
			});
			expect(await client.quoteCheckout({ cartId })).toEqual({
				ok: false,
				reason: "PRODUCT_NOT_PRICED",
			});
		});

		test("SECURITY (issue #80 review): a mismatched sku/productId pair (sku of product B, productId of product A) is rejected SKU_MISMATCH and never reaches checkout", async () => {
			const cheapId = await seedProduct({
				sku: "SKU-CHEAP",
				onHand: 10,
				price: { amount: 100, currency: "USD" },
			});
			await seedProduct({
				sku: "SKU-PRICEY",
				onHand: 10,
				price: { amount: 100000, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");

			// Attack: pair the cheap product's productId with the pricey product's sku.
			const added = await client.addCartLine(cartId, "SKU-PRICEY", cheapId, 1, "mismatch-1");
			expect(added).toEqual({ ok: false, reason: "SKU_MISMATCH" });

			// Nothing was persisted ⇒ the cart is empty ⇒ no priced checkout.
			const read = await client.getCart(cartId);
			expect(read).toMatchObject({ ok: true, cart: { lines: [] } });
			expect(await client.quoteCheckout({ cartId })).toEqual({
				ok: false,
				reason: "CART_EMPTY",
			});
		});

		test("currency mismatch: a product priced in EUR in a USD cart quotes CURRENCY_MISMATCH (not PRODUCT_NOT_PRICED)", async () => {
			const productId = await seedProduct({
				sku: "SKU-EUR",
				onHand: 5,
				price: { amount: 1500, currency: "EUR" },
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-EUR", productId, 1, "eur-1");
			if (!added.ok) throw new Error("unreachable");

			expect(await client.quoteCheckout({ cartId })).toEqual({
				ok: false,
				reason: "CURRENCY_MISMATCH",
			});
		});

		test("idempotency: replaying the add with the same key threads productId once and does NOT duplicate the line", async () => {
			const productId = await seedProduct({
				sku: "SKU-PID-IDEM",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart("USD");

			const first = await client.addCartLine(cartId, "SKU-PID-IDEM", productId, 2, "pid-replay-1");
			const replay = await client.addCartLine(cartId, "SKU-PID-IDEM", productId, 2, "pid-replay-1");
			expect(replay).toEqual(first);

			const read = await client.getCart(cartId);
			expect(read.ok).toBe(true);
			if (!read.ok) throw new Error("unreachable");
			expect(read.cart.lines).toHaveLength(1);
			expect(read.cart.lines[0]).toMatchObject({ productId, qty: 2 });
		});

		test("addCartLine beyond on_hand returns the typed OUT_OF_STOCK token as a normal (non-throwing) result", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-2",
				onHand: 1,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();

			const result = await client.addCartLine(cartId, "SKU-CART-2", productId, 5, "add-key-2");
			expect(result).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
		});

		// Issue #608: the 10,000 cap is per LINE. A re-add within the cap on its own
		// that would merge the line past it is the typed QTY_TOO_LARGE, and the line
		// keeps its qty.
		test("addCartLine onto a line already at the cap returns the typed QTY_TOO_LARGE", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-CAP",
				onHand: 20_000,
				price: { amount: 100, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();
			const first = await client.addCartLine(cartId, "SKU-CART-CAP", productId, 10_000, "cap-1");
			expect(first).toMatchObject({ ok: true, line: { qty: 10_000 } });

			const again = await client.addCartLine(cartId, "SKU-CART-CAP", productId, 1, "cap-2");
			expect(again).toEqual({ ok: false, reason: "QTY_TOO_LARGE" });
			const read = await client.getCart(cartId);
			if (!read.ok) throw new Error("cart read must succeed");
			expect(read.cart.lines.map((l) => l.qty)).toEqual([10_000]);
		});

		test("adjustCartLine takes the TARGET qty, not a delta, and the line reflects it", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-4",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();
			const added = await client.addCartLine(cartId, "SKU-CART-4", productId, 2, "add-key-4");
			if (!added.ok) throw new Error("unreachable");

			const adjusted = await client.adjustCartLine(cartId, added.line.lineId, 4, "adjust-key-4");
			expect(adjusted).toMatchObject({ ok: true, line: { qty: 4 } });
		});

		test("adjustCartLine increasing beyond available stock returns OUT_OF_STOCK, line unchanged", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-5",
				onHand: 3,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();
			const added = await client.addCartLine(cartId, "SKU-CART-5", productId, 2, "add-key-5");
			if (!added.ok) throw new Error("unreachable");

			const adjusted = await client.adjustCartLine(cartId, added.line.lineId, 10, "adjust-key-5");
			expect(adjusted).toEqual({ ok: false, reason: "OUT_OF_STOCK" });

			const read = await client.getCart(cartId);
			expect(read).toMatchObject({ ok: true, cart: { lines: [{ qty: 2 }] } });
		});

		test("removeCartLine releases the reservation and drops the line; the typed CartResult carries ok:true only", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-6",
				onHand: 5,
				price: { amount: 1500, currency: "USD" },
			});
			const cartId = await tier.arrange.cart();
			const added = await client.addCartLine(cartId, "SKU-CART-6", productId, 2, "add-key-6");
			if (!added.ok) throw new Error("unreachable");

			const removed = await client.removeCartLine(cartId, added.line.lineId, "remove-key-6");
			expect(removed).toEqual({ ok: true });

			const read = await client.getCart(cartId);
			expect(read).toMatchObject({ ok: true, cart: { lines: [] } });
		});

		test("a mutation against an unknown lineId returns the typed LINE_NOT_FOUND token (a 404 normalized, not thrown)", async () => {
			const cartId = await tier.arrange.cart();
			const result = await client.adjustCartLine(cartId, "does-not-exist", 1, "adjust-key-missing");
			expect(result).toEqual({ ok: false, reason: "LINE_NOT_FOUND" });
		});

		// The add endpoint's SKU guard. A size is a row of its own and resolves
		// against its product — and is REFUSED anyway, with the same typed token a
		// spoof gets, because order pricing still reads the snapshot price and
		// title from the product row and cannot reach a variant.
		//
		// THIS TEST FLIPS when order pricing resolves the sellable unit rather than
		// the product row: the first expectation becomes the accepted line the
		// comment below spells out. The orphaned half does not flip — a
		// discontinued size stays unaddable either way — so it is asserted here
		// against a distinct sku, keeping the two halves independent.
		test("a LIVE variant's sku is REFUSED at the add for now, and an ORPHANED one is refused permanently", async () => {
			const productId = await seedProduct({
				sku: "SKU-CART-VAR",
				onHand: 5,
				price: { amount: 2000, currency: "USD" },
			});
			// The size's units. A variant's first sku ADOPTS whatever inventory row
			// already stands under it (units and all), so stocking one means
			// creating that row and then freeing the sku: a soft-deleted product is
			// no longer a LIVE sellable unit, so its sku is available again while
			// its stock stays exactly where it is.
			const donor = await seedProduct({
				sku: "SKU-CART-VAR-L",
				onHand: 4,
				price: { amount: 2500, currency: "USD" },
			});
			await client.softDeleteProductCommerce(donor, "cartvar-free-sku");

			const declared = await client.upsertProductVariant(
				productId,
				"large",
				{ title: "Large", contentUpdatedAt: "2026-08-08T00:00:00.000Z" },
				"cartvar-declare",
			);
			const priced = await client.updateProductVariantFields(
				productId,
				"large",
				{ sku: "SKU-CART-VAR-L", price: { amount: 2500, currency: "USD" } },
				declared.updatedAt,
				"cartvar-price",
			);
			if (!priced.ok) throw new Error("unreachable");

			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, "SKU-CART-VAR-L", productId, 1, "cartvar-add");
			expect(added).toEqual({ ok: false, reason: "SKU_MISMATCH" });
			// Nothing held: the size still has every unit it adopted.
			const read = await client.getCart(cartId);
			expect(read).toMatchObject({ ok: true, cart: { lines: [] } });
			// On the flip, this is the assertion:
			//   expect(added).toMatchObject({ ok: true, line: { sku: "SKU-CART-VAR-L", productId } });

			await client.deactivateProductVariant(
				productId,
				"large",
				"cartvar-drop",
				"2026-08-09T00:00:00.000Z",
			);
			const secondCart = await tier.arrange.cart("USD");
			const afterDrop = await client.addCartLine(
				secondCart,
				"SKU-CART-VAR-L",
				productId,
				1,
				"cartvar-add-2",
			);
			expect(afterDrop).toEqual({ ok: false, reason: "SKU_MISMATCH" });
		});

		// ── the gap cases ─────────────────────────────────────────────────
		//
		// Everything above was LIFTED from the HTTP client's own suites, so it
		// was already proven on one transport before it was shared. Everything
		// below was proven on ONE transport only — or on neither — and is moved
		// here so both run it. That is the whole of the equivalence proof: a
		// surface that only one implementation's suite ever touched is a surface
		// where the two may already disagree and nobody would know.
		//
		// TWO CASES ARE GATED, in opposite directions, and each names its reason
		// in its own title so a test report says why rather than a comment:
		//  - the elapsed-deadline case needs `tier.clock`, which a shared,
		//    long-lived backend could not offer;
		//  - the minted-order case needs `tier.payments`, which a tier that
		//    composes no payment gateway cannot offer.
		// Neither is a weakened case. Each runs in full on any tier that has the
		// hook — the in-process tier has both.

		// ── identity: the session is the only credential ───────────────────
		//
		// No method on this port takes a customer id, so the isolation below is
		// STRUCTURAL rather than a filter someone could forget to apply. Each
		// case uses its own email: `reset()` is a documented no-op on a tier whose
		// backend is expensive to rebuild, so a shared address would let one
		// case's claimed order show up in another's list.

		test("a login mints a session that resolves, and logout invalidates it", async () => {
			const { bearer } = await tier.arrange.session("id-logout@example.test");
			expect(await client.listMyOrders(bearer)).toEqual({ ok: true, orders: [] });

			await client.logout(bearer);
			// Every `my` method, because one of them remembering a revoked session is
			// the whole failure mode worth testing.
			expect(await client.listMyOrders(bearer)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			expect(await client.listMyAddresses(bearer)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			expect(await client.getMyOrder(bearer, "id-logout-any-order")).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
		});

		test("logoutEverywhere ends every session of that customer, including a copied cookie", async () => {
			const first = await tier.arrange.session("id-logout-all@example.test");
			const second = await tier.arrange.session("id-logout-all@example.test");
			expect(await client.listMyOrders(first.bearer)).toEqual({ ok: true, orders: [] });
			expect(await client.listMyOrders(second.bearer)).toEqual({ ok: true, orders: [] });

			await client.logoutEverywhere(first.bearer);
			expect(await client.listMyOrders(first.bearer)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			expect(await client.listMyOrders(second.bearer)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
		});

		test("an unknown bearer is UNAUTHENTICATED on every method that takes one", async () => {
			const forged = "not-a-session-token";
			expect(await client.listMyOrders(forged)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			expect(await client.listMyAddresses(forged)).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			expect(await client.getMyOrder(forged, "id-forged-any-order")).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			// The session arm of the delivery check too: an unusable bearer is not a
			// downgrade to "no scope", it is unauthenticated.
			expect(await client.checkEntitlement({}, "SKU-ID-FORGED", { sessionToken: forged })).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
		});

		test("with no credential at all, the delivery check is CLOSED rather than open", async () => {
			expect(await client.checkEntitlement({}, "SKU-ID-NONE")).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
		});

		test("the order-id scope is an OPEN capability and IGNORES any bearer that came along", async () => {
			// The order id IS the credential and there is no email in the question, so
			// there is nothing to probe: an unknown id answers "not active", never a
			// refusal and never an existence signal.
			expect(await client.checkEntitlement({ orderId: "id-cap-unknown" }, "SKU-ID-CAP")).toEqual({
				ok: true,
				active: false,
			});
			// A bearer alongside it changes NOTHING — the scope is chosen by what the
			// request contains, not by whichever credential looks best, which is what
			// keeps a "does order X belong to email Y" oracle out of this surface. An
			// UNUSABLE bearer proves it: were the session consulted at all, this would
			// have to be unauthenticated instead.
			expect(
				await client.checkEntitlement({ orderId: "id-cap-unknown" }, "SKU-ID-CAP", {
					sessionToken: "not-a-session-token",
				}),
			).toEqual({ ok: true, active: false });
			// And with a VALID one, the answer is still the order-id scope's.
			const { bearer } = await tier.arrange.session("id-capability@example.test");
			expect(
				await client.checkEntitlement({ orderId: "id-cap-unknown" }, "SKU-ID-CAP", {
					sessionToken: bearer,
				}),
			).toEqual({ ok: true, active: false });
		});

		test("the session arm derives the buyer's email server-side — the port carries NO field for one", async () => {
			const { bearer } = await tier.arrange.session("id-derived@example.test");
			// It answers, and it answers about THIS session's own customer: nothing in
			// the call named an email or a customer id, because nothing in the call
			// could. That the scope cannot express one is a property of the TYPE rather
			// than of any value, so it is asserted by the compiler at the bottom of this
			// file — a runtime `Object.keys` on a literal written here would assert only
			// that this file wrote it.
			expect(await client.checkEntitlement({}, "SKU-ID-DERIVED", { sessionToken: bearer })).toEqual(
				{ ok: true, active: false },
			);
		});

		test("two sessions see only their own data — the isolation is derived, not filtered", async () => {
			const mine = await tier.arrange.session("id-mine@example.test");
			const theirs = await tier.arrange.session("id-theirs@example.test");
			expect(mine.bearer).not.toBe(theirs.bearer);
			// Two different customers, not merely two different tokens — which is the half a
			// filter-based implementation can fake and a derivation-based one cannot. Both
			// ids are asserted PRESENT first, so a tier that stopped resolving them fails
			// here instead of quietly skipping the comparison that follows.
			expect(mine.customerId, "the tier must resolve the bearer it minted").toBeDefined();
			expect(theirs.customerId, "the tier must resolve the bearer it minted").toBeDefined();
			expect(mine.customerId).not.toBe(theirs.customerId);

			// Addresses are the cheapest per-customer state there is, and they exercise
			// the same derivation every `my` read uses.
			await tier.arrange.address(mine, { name: "Mine" });

			const minesView = await client.listMyAddresses(mine.bearer);
			expect(minesView.ok && minesView.addresses.map((address) => address.name)).toEqual(["Mine"]);
			// The other session shares the whole backend and sees none of it.
			expect(await client.listMyAddresses(theirs.bearer)).toEqual({ ok: true, addresses: [] });
		});

		test("the owner sees their claimed order; a FOREIGN one is NOT_FOUND, indistinguishable from an id nobody minted", async () => {
			// The order exists as a GUEST order under the owner's address first, because
			// that is the state every order is in before its buyer proves the inbox.
			const orderId = await tier.arrange.order({
				orderId: "id-owned-order-1",
				buyerRef: "id-owner@example.test",
			});
			// Logging in proves the inbox and CLAIMS it — the real path to ownership.
			const mine = await tier.arrange.session("id-owner@example.test");
			const theirs = await tier.arrange.session("id-stranger@example.test");

			const ownerView = await client.getMyOrder(mine.bearer, orderId);
			expect(ownerView.ok && ownerView.order.id).toBe(orderId);
			const ownerList = await client.listMyOrders(mine.bearer);
			expect(ownerList.ok && ownerList.orders.map((order) => order.id)).toEqual([orderId]);

			// The other session: the order genuinely exists and genuinely is not theirs.
			expect(await client.getMyOrder(theirs.bearer, orderId)).toEqual({
				ok: false,
				reason: "NOT_FOUND",
			});
			// An id nobody ever minted answers IDENTICALLY, which is the entire point —
			// the two must be indistinguishable to a caller probing ids.
			expect(await client.getMyOrder(theirs.bearer, "id-never-existed")).toEqual({
				ok: false,
				reason: "NOT_FOUND",
			});
			// And their own list stays empty: no cross-customer leak by another route.
			expect(await client.listMyOrders(theirs.bearer)).toEqual({ ok: true, orders: [] });
		});

		// A session proves its customer's inbox exactly as the sign-in did, so a guest
		// order placed under that email (signed out, in another browser, before the
		// account existed) is claimed when the signed-in shopper looks at their list —
		// not only at their NEXT sign-in, which they have no reason to make.
		test("a guest order under a signed-in customer's own email joins their list without another sign-in", async () => {
			const mine = await tier.arrange.session("id-late-guest@example.test");
			const theirs = await tier.arrange.session("id-late-other@example.test");
			// Placed AFTER the session was minted, in another case of the address: the
			// sign-in's claim has already run and cannot have caught it.
			const orderId = await tier.arrange.order({
				orderId: "id-late-guest-order",
				buyerRef: "ID-Late-Guest@example.test",
			});

			const listed = await client.listMyOrders(mine.bearer);
			expect(listed.ok && listed.orders.map((order) => order.id)).toEqual([orderId]);
			// Claimed, not merely listed: the single-order read agrees.
			const read = await client.getMyOrder(mine.bearer, orderId);
			expect(read.ok && read.order.id).toBe(orderId);
			// Another inbox's session claims nothing of it.
			expect(await client.listMyOrders(theirs.bearer)).toEqual({ ok: true, orders: [] });
			expect(await client.getMyOrder(theirs.bearer, orderId)).toEqual({
				ok: false,
				reason: "NOT_FOUND",
			});
		});

		// QA U-5: the account pages showed every unpaid order the same, with no date,
		// and "Shipping $0.00 / Tax $0.00" where the public order page says "Not
		// calculated". They can only say what the public page says if the account
		// wire carries the same evidence: when the order was placed, what its totals
		// were priced WITH (the snapshot ids `orderTotalsFlags` reads), the coupon,
		// and — on the single-order read, which is what the order page also is — the
		// late-payment status its "was anything charged?" sentence follows.
		test("the account reads carry the order page's evidence: placed-at, the totals' snapshot ids and coupon, and (one order) the late-payment status", async () => {
			const priced = await tier.arrange.order({
				orderId: "id-acct-evidence-priced",
				buyerRef: "id-acct-evidence@example.test",
				shippingMethod: { zoneId: "zone-acct-1", methodId: "method-acct-1" },
			});
			const unpriced = await tier.arrange.order({
				orderId: "id-acct-evidence-unpriced",
				buyerRef: "id-acct-evidence@example.test",
			});
			const mine = await tier.arrange.session("id-acct-evidence@example.test");

			const listed = await client.listMyOrders(mine.bearer);
			if (!listed.ok) throw new Error("unreachable: the session is live");
			const byId = new Map(listed.orders.map((order) => [order.id, order]));
			for (const id of [priced, unpriced]) {
				const createdAt = byId.get(id)?.createdAt;
				expect(typeof createdAt, `${id} carries when it was placed`).toBe("string");
				expect(Number.isNaN(Date.parse(createdAt ?? ""))).toBe(false);
			}
			expect(byId.get(priced)?.totals).toMatchObject({
				appliedCouponCode: null,
				shippingZoneId: "zone-acct-1",
				shippingMethodId: "method-acct-1",
			});
			expect(byId.get(unpriced)?.totals).toMatchObject({
				appliedCouponCode: null,
				shippingZoneId: null,
				shippingMethodId: null,
			});

			const read = await client.getMyOrder(mine.bearer, unpriced);
			if (!read.ok) throw new Error(`unreachable: ${read.reason}`);
			expect(read.order).toMatchObject({
				id: unpriced,
				createdAt: byId.get(unpriced)?.createdAt,
				// A live order: nothing late, exactly what the public read says of it.
				latePayment: "none",
				// Nothing refunded on the ledger; the account page shows a refunded
				// figure only when this is above zero.
				refundedCents: 0,
				totals: { shippingZoneId: null, shippingMethodId: null },
			});
			const publicRead = await client.getPublicOrder(unpriced);
			if (!publicRead.ok) throw new Error("unreachable: the order exists");
			expect(read.order.latePayment).toBe(publicRead.order.latePayment);
			expect(read.order.createdAt).toBe(publicRead.order.createdAt);
		});

		// The storefront header's two facts (QA U-12, U-14): the cart's units and a
		// yes/no for the session — never who, and nothing at all for unusable input.
		test("getShopperState: the cart's state and units, and whether the session is live — never who", async () => {
			const cartId = await tier.arrange.cart("USD");
			const { bearer } = await tier.arrange.session("id-shopper-state@example.test");
			const state = await client.getShopperState({ cartId, sessionToken: bearer });
			expect(state).toEqual({ cart: { state: "active", count: 0 }, signedIn: true });
			expect(JSON.stringify(state)).not.toContain("example.test");
			expect(await client.getShopperState({})).toEqual({ cart: null, signedIn: false });
			expect(
				await client.getShopperState({ cartId: "id-cart-never-minted", sessionToken: "forged" }),
			).toEqual({ cart: null, signedIn: false });
		});

		test("getMyAccount names the session's own email, and nothing for an unusable bearer", async () => {
			const { bearer } = await tier.arrange.session("id-whoami@example.test");
			expect(await client.getMyAccount(bearer)).toEqual({
				ok: true,
				email: "id-whoami@example.test",
			});
			expect(await client.getMyAccount("not-a-session-token")).toEqual({
				ok: false,
				reason: "UNAUTHENTICATED",
			});
			await client.logout(bearer);
			expect(await client.getMyAccount(bearer)).toEqual({ ok: false, reason: "UNAUTHENTICATED" });
		});

		test.skipIf(tier.payments === undefined)(
			"a signed-in checkout under the session's own email is the customer's order at once; another email, or an unusable session, is a guest order (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const productId = await tier.arrange.product({
					productId: "prod-co-session",
					sku: "SKU-CO-SESSION",
					title: "Session Product",
					price: { amount: 1200, currency: "USD" },
					onHand: 5,
					idempotencyKey: "co-session-seed",
				});
				const placeOne = async (
					tag: string,
					buyerRef: string,
					sessionToken: string,
				): Promise<string> => {
					const cartId = await tier.arrange.cart("USD");
					const added = await client.addCartLine(
						cartId,
						"SKU-CO-SESSION",
						productId,
						1,
						`co-session-add-${tag}`,
					);
					if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
					const placed = await client.createOrder(
						{ cartId, paymentMethod, buyerRef },
						`co-session-key-${tag}`,
						{ sessionToken },
					);
					if (!placed.ok) throw new Error(`checkout failed: ${placed.reason}`);
					return placed.order.id;
				};
				const mine = await tier.arrange.session("co-session@example.test");

				// The buyer's own email, in another case: owned at birth. Read through
				// getMyOrder, which claims nothing, so this is the checkout's doing and not
				// the list's claim.
				const own = await placeOne("own", "CO-Session@example.test", mine.bearer);
				const ownRead = await client.getMyOrder(mine.bearer, own);
				expect(ownRead.ok && ownRead.order.id).toBe(own);

				// Someone else's email (a gift): never filed under this account.
				const gift = await placeOne("gift", "co-gift@example.test", mine.bearer);
				expect(await client.getMyOrder(mine.bearer, gift)).toEqual({
					ok: false,
					reason: "NOT_FOUND",
				});
				const listed = await client.listMyOrders(mine.bearer);
				expect(listed.ok && listed.orders.map((order) => order.id)).toEqual([own]);

				// An unusable session never blocks a checkout: the order is simply a guest
				// order, owned by nobody yet.
				const forged = await placeOne("forged", "co-forged@example.test", "not-a-session-token");
				const stranger = await tier.arrange.session("co-forged-other@example.test");
				expect(await client.getMyOrder(stranger.bearer, forged)).toEqual({
					ok: false,
					reason: "NOT_FOUND",
				});
			},
		);

		// A signed-in, same-email checkout now carries its customer, so a coupon's
		// per-customer cap applies to it (ADR-0004 amendment, item 5). A guest email
		// is not counted per customer, exactly as before.
		test.skipIf(tier.payments === undefined)(
			"a coupon's per-customer cap now binds a signed-in same-email checkout; a guest email is not counted (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const productId = await tier.arrange.product({
					productId: "prod-co-percust",
					sku: "SKU-CO-PERCUST",
					title: "Per Customer Product",
					price: { amount: 2000, currency: "USD" },
					onHand: 5,
					idempotencyKey: "co-percust-seed",
				});
				await tier.arrange.coupon({
					id: "coupon-percust",
					code: "ONCEEACH",
					amount: { amount: 500, currency: "USD" },
					maxUsesPerCustomer: 1,
				});
				const placeOne = async (tag: string, buyerRef: string, sessionToken?: string) => {
					const cartId = await tier.arrange.cart("USD");
					const added = await client.addCartLine(
						cartId,
						"SKU-CO-PERCUST",
						productId,
						1,
						`co-percust-add-${tag}`,
					);
					if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
					return client.createOrder(
						{ cartId, paymentMethod, buyerRef, couponCode: "ONCEEACH" },
						`co-percust-key-${tag}`,
						sessionToken !== undefined ? { sessionToken } : {},
					);
				};
				const mine = await tier.arrange.session("co-percust@example.test");

				const first = await placeOne("first", "co-percust@example.test", mine.bearer);
				expect(first.ok && first.order.totals.totalCents).toBe(1500);
				// The same customer again, signed in under the same email: at the cap.
				expect(await placeOne("second", "co-percust@example.test", mine.bearer)).toEqual({
					ok: false,
					reason: "COUPON_MAX_PER_CUSTOMER",
				});
				// A guest checkout (no session) is not counted per customer.
				const guest = await placeOne("guest", "co-percust-guest@example.test");
				expect(guest.ok).toBe(true);
			},
		);

		// ── the publish gate and its watermark ─────────────────────────────

		test("activate/deactivate are watermark-ordered: a newer watermark wins and an older one is a stale no-op", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-wmgate",
				sku: "SKU-WMGATE",
				price: { amount: 1000, currency: "USD" },
				published: false,
				idempotencyKey: "wmgate-seed",
			});
			async function active(): Promise<boolean | undefined> {
				return (await client.getProductCommerce(productId))?.active;
			}

			await client.activateProductCommerce(productId, "wmgate-act", "2026-08-01T00:00:00.000Z");
			expect(await active()).toBe(true);

			// An OLDER watermark is a no-op rather than an error: the sync fires and
			// forgets, and out-of-order delivery is normal rather than exceptional.
			await client.deactivateProductCommerce(
				productId,
				"wmgate-stale-deact",
				"2026-07-01T00:00:00.000Z",
			);
			expect(await active()).toBe(true);

			// A NEWER one wins.
			await client.deactivateProductCommerce(productId, "wmgate-deact", "2026-08-02T00:00:00.000Z");
			expect(await active()).toBe(false);

			// And an older activate cannot bring it back, which is the direction that
			// matters: a late-arriving publish must not republish a withdrawn product.
			await client.activateProductCommerce(
				productId,
				"wmgate-stale-act",
				"2026-07-15T00:00:00.000Z",
			);
			expect(await active()).toBe(false);
		});

		// ── quote: shipping selection and the coupon refusals ──────────────

		/** A cart holding 2 × $15.00 of one product — a 3000-minor-unit subtotal
		 *  every quote case below reasons against. */
		async function pricedCart(tag: string, cartCurrency = "USD"): Promise<string> {
			const productId = await tier.arrange.product({
				productId: `prod-q-${tag}`,
				sku: `SKU-Q-${tag.toUpperCase()}`,
				// Every sell path refuses an untitled product, so a fixture the quote and
				// order cases share must carry one.
				title: `Quote product ${tag}`,
				price: { amount: 1500, currency: "USD" },
				onHand: 10,
				idempotencyKey: `q-seed-${tag}`,
			});
			const cartId = await tier.arrange.cart(cartCurrency);
			const added = await client.addCartLine(
				cartId,
				`SKU-Q-${tag.toUpperCase()}`,
				productId,
				2,
				`q-add-${tag}`,
			);
			if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
			return cartId;
		}

		// ADR-0021 (#305 part 2): the zone is DERIVED from the destination, never
		// passed. Tax follows the matched zone; a chosen method must belong to it.

		test("a quote with a destination and a method of the zone it matches adds the method's rate to the total", async () => {
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-ship",
				methodId: "method-q-ship",
				regions: ["US"],
				rate: { amount: 599, currency: "USD" },
			});
			const cartId = await pricedCart("ship");

			const quoted = await client.quoteCheckout({
				cartId,
				destination: { country: "US", region: "NY" },
				shippingMethodId: "method-q-ship",
			});
			expect(quoted.ok).toBe(true);
			if (!quoted.ok) throw new Error("unreachable");
			// Integer minor units end to end: 3000 + 599, no tax rate seeded so no tax,
			// no coupon so no discount. No float anywhere in the sum.
			expect(quoted.breakdown).toMatchObject({
				currency: "USD",
				subtotalCents: 3000,
				shippingCents: 599,
				discountCents: 0,
				taxCents: 0,
				totalCents: 3599,
				appliedCouponCode: null,
			});
			expect(quoted.requiresShipping).toBe(true);
			expect(quoted.discountedSubtotalCents).toBe(3000);
			expect(quoted.destination).toEqual({
				status: "matched",
				zoneId: "zone-q-ship",
				matchedRegion: "US",
			});
		});

		// INVERTS PR 1's transitional "a method with NO zone charges the method's
		// rate and applies no tax": in a zoned store a method with no destination is
		// refused, and with one the matched zone's tax applies.
		test("in a zoned store a method with no destination refuses MISSING_SHIPPING_ADDRESS; with a destination the zone's tax applies", async () => {
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-nozone",
				methodId: "method-q-nozone",
				regions: ["US"],
				rate: { amount: 599, currency: "USD" },
				taxRateBps: 1000,
			});
			const cartId = await pricedCart("nozone");

			expect(await client.quoteCheckout({ cartId, shippingMethodId: "method-q-nozone" })).toEqual({
				ok: false,
				reason: "MISSING_SHIPPING_ADDRESS",
			});
			const quoted = await client.quoteCheckout({
				cartId,
				destination: { country: "us" },
				shippingMethodId: "method-q-nozone",
			});
			expect(quoted.ok).toBe(true);
			if (!quoted.ok) throw new Error("unreachable");
			// 10% of 3000 = 300, plus 10% of the 599 shipping (applies to shipping)
			// = 59.9 → 60 half-up.
			expect(quoted.breakdown).toMatchObject({
				subtotalCents: 3000,
				shippingCents: 599,
				taxCents: 360,
				totalCents: 3959,
			});
		});

		test("a shipping method nobody declared refuses SHIPPING_METHOD_NOT_FOUND", async () => {
			const cartId = await pricedCart("nomethod");
			expect(
				await client.quoteCheckout({ cartId, shippingMethodId: "method-q-never-declared" }),
			).toEqual({ ok: false, reason: "SHIPPING_METHOD_NOT_FOUND" });
		});

		test("a declared method with no rate in the cart's currency refuses SHIPPING_RATE_NOT_FOUND", async () => {
			// The method resolves and its rate does not, which is the only way to reach
			// this refusal and a real merchant state: a method added and never priced.
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-norate",
				methodId: "method-q-norate",
				regions: ["US"],
			});
			const cartId = await pricedCart("norate");
			expect(
				await client.quoteCheckout({
					cartId,
					destination: { country: "US" },
					shippingMethodId: "method-q-norate",
				}),
			).toEqual({ ok: false, reason: "SHIPPING_RATE_NOT_FOUND" });
		});

		test("destination.status: no_zones, address_needed, matched — and not_required for a digital-only cart", async () => {
			const cartId = await pricedCart("status");
			const bare = await client.quoteCheckout({ cartId, destination: { country: "US" } });
			expect(bare.ok && bare.destination).toEqual({
				status: "no_zones",
				zoneId: null,
				matchedRegion: null,
			});

			await tier.arrange.shippingMethod({
				zoneId: "zone-q-status",
				methodId: "method-q-status",
				regions: ["US-CA", "US"],
				rate: { amount: 100, currency: "USD" },
			});
			const needed = await client.quoteCheckout({ cartId });
			expect(needed.ok && needed.destination.status).toBe("address_needed");
			const matched = await client.quoteCheckout({
				cartId,
				destination: { country: "US", region: "US-CA" },
			});
			expect(matched.ok && matched.destination).toEqual({
				status: "matched",
				zoneId: "zone-q-status",
				matchedRegion: "US-CA",
			});

			const digitalId = await tier.arrange.product({
				productId: "prod-q-digital",
				sku: "SKU-Q-DIGITAL",
				price: { amount: 1500, currency: "USD" },
				productKind: "digital",
				idempotencyKey: "q-seed-digital",
			});
			const digitalCart = await tier.arrange.cart("USD");
			const added = await client.addCartLine(
				digitalCart,
				"SKU-Q-DIGITAL",
				digitalId,
				1,
				"q-add-dig",
			);
			if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
			const digital = await client.quoteCheckout({
				cartId: digitalCart,
				destination: { country: "FR" },
			});
			expect(digital.ok && digital.requiresShipping).toBe(false);
			expect(digital.ok && digital.destination.status).toBe("not_required");
			expect(
				await client.quoteCheckout({ cartId: digitalCart, shippingMethodId: "method-q-status" }),
			).toEqual({ ok: false, reason: "SHIPPING_METHOD_NOT_APPLICABLE" });
		});

		/** Zones {US, US-CA}, each with one priced method, and a priced cart. */
		async function refusalFixture(tag: string): Promise<string> {
			await tier.arrange.shippingMethod({
				zoneId: `zone-${tag}-us`,
				methodId: `method-${tag}-us`,
				regions: ["US"],
				rate: { amount: 100, currency: "USD" },
			});
			await tier.arrange.shippingMethod({
				zoneId: `zone-${tag}-ca`,
				methodId: `method-${tag}-ca`,
				regions: ["US-CA"],
				rate: { amount: 200, currency: "USD" },
			});
			return pricedCart(tag);
		}

		const REFUSED_DESTINATIONS: ReadonlyArray<[{ country: string; region?: string }, string]> = [
			[{ country: "FR" }, "SHIPPING_ZONE_NOT_MATCHED"],
			[{ country: "US" }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "US", region: "XX" }, "SHIPPING_REGION_CODE_REQUIRED"],
			[{ country: "ZZ" }, "INVALID_SHIPPING_ADDRESS"],
		];

		test("every destination refusal on the quote, and a method outside the matched zone", async () => {
			const cartId = await refusalFixture("qrf");
			for (const [destination, reason] of REFUSED_DESTINATIONS) {
				expect(
					await client.quoteCheckout({ cartId, destination, shippingMethodId: "method-qrf-us" }),
				).toEqual({ ok: false, reason });
			}
			expect(
				await client.quoteCheckout({
					cartId,
					destination: { country: "US", region: "CA" },
					shippingMethodId: "method-qrf-us",
				}),
			).toEqual({ ok: false, reason: "SHIPPING_METHOD_NOT_IN_ZONE" });
		});

		test.skipIf(tier.payments === undefined)(
			"every destination refusal on createOrder, plus MISSING_SHIPPING_ADDRESS / SHIPPING_METHOD_REQUIRED / SHIPPING_METHOD_NOT_IN_ZONE (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const cartId = await refusalFixture("orf");
				const inputs: Array<[Record<string, unknown>, string]> = [
					...REFUSED_DESTINATIONS.map(([d, reason]): [Record<string, unknown>, string] => [
						{
							shippingAddress: refusalAddress(d.country, d.region),
							shippingMethodId: "method-orf-us",
						},
						reason,
					]),
					[{ shippingMethodId: "method-orf-us" }, "MISSING_SHIPPING_ADDRESS"],
					[{ shippingAddress: refusalAddress("US", "TX") }, "SHIPPING_METHOD_REQUIRED"],
					[
						{ shippingAddress: refusalAddress("US", "CA"), shippingMethodId: "method-orf-us" },
						"SHIPPING_METHOD_NOT_IN_ZONE",
					],
				];
				for (const [i, [input, reason]] of inputs.entries()) {
					expect(
						await client.createOrder(
							{ cartId, paymentMethod, buyerRef: "refuse@example.test", ...input },
							`refuse-${String(i)}`,
						),
					).toEqual({ ok: false, reason });
				}
			},
		);

		test("listShippingOptions: the zone's methods only, priced, a method with no rate as null; an unknown zone is []", async () => {
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-opts",
				methodId: "method-q-opts-a",
				regions: ["DE"],
				rate: { amount: 450, currency: "USD" },
			});
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-opts",
				methodId: "method-q-opts-b",
				regions: ["DE"],
			});
			await tier.arrange.shippingMethod({
				zoneId: "zone-q-other",
				methodId: "method-q-other",
				regions: ["FR"],
				rate: { amount: 1, currency: "USD" },
			});
			const options = await client.listShippingOptions({
				zoneId: "zone-q-opts",
				currency: "USD",
				discountedSubtotalCents: 3000,
			});
			expect(options).toEqual([
				{
					methodId: "method-q-opts-a",
					name: "method-q-opts-a",
					type: "flat_rate",
					amountCents: 450,
				},
				{
					methodId: "method-q-opts-b",
					name: "method-q-opts-b",
					type: "flat_rate",
					amountCents: null,
				},
			]);
			expect(
				await client.listShippingOptions({
					zoneId: "zone-q-unknown",
					currency: "USD",
					discountedSubtotalCents: 0,
				}),
			).toEqual([]);
		});

		test("listShippingOptions refuses malformed input as a programmer error, never a silent []", async () => {
			for (const input of [
				{ zoneId: "", currency: "USD", discountedSubtotalCents: 0 },
				{ zoneId: "zone x", currency: "USD", discountedSubtotalCents: 0 },
				{ zoneId: "z", currency: "usd", discountedSubtotalCents: 0 },
				{ zoneId: "z", currency: "USD", discountedSubtotalCents: -1 },
				{ zoneId: "z", currency: "USD", discountedSubtotalCents: 1.5 },
			]) {
				await expect(client.listShippingOptions(input), JSON.stringify(input)).rejects.toThrow();
			}
		});

		test("a zone smuggled onto the quote or the order (a cast past the type) is refused, never priced", async () => {
			const cartId = await pricedCart("smuggle");
			const quoteInput = { cartId, shippingZoneId: "zone-anything" } as unknown as Parameters<
				typeof client.quoteCheckout
			>[0];
			await expect(client.quoteCheckout(quoteInput)).rejects.toThrow(/shippingZoneId/);
			const orderInput = {
				cartId,
				paymentMethod: "stripe",
				buyerRef: "smuggle@example.test",
				shippingZoneId: "zone-anything",
			} as unknown as Parameters<typeof client.createOrder>[0];
			await expect(client.createOrder(orderInput, "smuggle-1")).rejects.toThrow(/shippingZoneId/);
		});

		// EVERY quote-time coupon refusal the port declares, one case each, each with
		// a coupon seeded into exactly the state that produces it. `COUPON_EXHAUSTED`
		// is seeded as a cap of zero rather than by redeeming anything: uses start at
		// zero, and zero uses of zero permitted is already exhausted — so the case
		// needs no second checkout and no clock.
		//
		// `COUPON_MAX_PER_CUSTOMER` is deliberately ABSENT and that is not an omission:
		// it is a CHECKOUT-only refusal. The quote path validates and never redeems, so
		// a per-customer cap cannot surface from it; the port says as much by leaving it
		// out of the quote's reason union and carrying it in the checkout's.

		test("a valid coupon discounts the total — the positive control the refusals below are measured against", async () => {
			await tier.arrange.coupon({
				id: "cpn-q-ok",
				code: "Q-OK-500",
				amount: { amount: 500, currency: "USD" },
			});
			const cartId = await pricedCart("cpnok");
			const quoted = await client.quoteCheckout({ cartId, couponCode: "Q-OK-500" });
			expect(quoted.ok).toBe(true);
			if (!quoted.ok) throw new Error("unreachable");
			expect(quoted.breakdown).toMatchObject({
				subtotalCents: 3000,
				discountCents: 500,
				totalCents: 2500,
				appliedCouponCode: "Q-OK-500",
			});
		});

		test("a coupon code nobody seeded refuses COUPON_NOT_FOUND", async () => {
			const cartId = await pricedCart("cpnmissing");
			expect(await client.quoteCheckout({ cartId, couponCode: "Q-NEVER-SEEDED" })).toEqual({
				ok: false,
				reason: "COUPON_NOT_FOUND",
			});
		});

		test("a coupon outside its validity window refuses COUPON_NOT_ACTIVE, in both directions", async () => {
			// Absolute instants far either side of any tier's clock, so the case turns on
			// the window and never on what time it is where it runs.
			await tier.arrange.coupon({
				id: "cpn-q-early",
				code: "Q-NOT-YET",
				amount: { amount: 500, currency: "USD" },
				startsAt: "2999-01-01T00:00:00.000Z",
			});
			await tier.arrange.coupon({
				id: "cpn-q-late",
				code: "Q-EXPIRED",
				amount: { amount: 500, currency: "USD" },
				expiresAt: "2000-01-01T00:00:00.000Z",
			});
			const cartId = await pricedCart("cpnwindow");

			expect(await client.quoteCheckout({ cartId, couponCode: "Q-NOT-YET" })).toEqual({
				ok: false,
				reason: "COUPON_NOT_ACTIVE",
			});
			expect(await client.quoteCheckout({ cartId, couponCode: "Q-EXPIRED" })).toEqual({
				ok: false,
				reason: "COUPON_NOT_ACTIVE",
			});
		});

		test("a coupon whose minimum the cart does not reach refuses COUPON_MIN_SUBTOTAL", async () => {
			await tier.arrange.coupon({
				id: "cpn-q-min",
				code: "Q-MIN-5000",
				amount: { amount: 500, currency: "USD" },
				minSubtotalCents: 5000, // the cart subtotals 3000
			});
			const cartId = await pricedCart("cpnmin");
			expect(await client.quoteCheckout({ cartId, couponCode: "Q-MIN-5000" })).toEqual({
				ok: false,
				reason: "COUPON_MIN_SUBTOTAL",
			});
		});

		test("a coupon with no uses left refuses COUPON_EXHAUSTED", async () => {
			await tier.arrange.coupon({
				id: "cpn-q-used",
				code: "Q-EXHAUSTED",
				amount: { amount: 500, currency: "USD" },
				maxUses: 0,
			});
			const cartId = await pricedCart("cpnused");
			expect(await client.quoteCheckout({ cartId, couponCode: "Q-EXHAUSTED" })).toEqual({
				ok: false,
				reason: "COUPON_EXHAUSTED",
			});
		});

		test("a coupon denominated in another currency refuses COUPON_CURRENCY_MISMATCH", async () => {
			await tier.arrange.coupon({
				id: "cpn-q-eur",
				code: "Q-EUR-500",
				amount: { amount: 500, currency: "EUR" },
			});
			const cartId = await pricedCart("cpneur"); // a USD cart
			expect(await client.quoteCheckout({ cartId, couponCode: "Q-EUR-500" })).toEqual({
				ok: false,
				reason: "COUPON_CURRENCY_MISMATCH",
			});
		});

		// ── the public order read ──────────────────────────────────────────

		test("getPublicOrder returns the guest whitelist and omits every private field; an unknown id is ORDER_NOT_FOUND", async () => {
			const orderId = await tier.arrange.order({
				orderId: "order-public-1",
				buyerRef: "public-order@example.test",
				sku: "SKU-PUBLIC-1",
				productId: "prod-public-1",
				title: "Public One",
				unitPrice: { amount: 2500, currency: "USD" },
				quantity: 2,
			});

			const read = await client.getPublicOrder(orderId);
			expect(read.ok).toBe(true);
			if (!read.ok) throw new Error("unreachable");
			expect(read.order).toMatchObject({
				id: orderId,
				currency: "USD",
				// A live order carries no late payment — the confirmation page's
				// "was anything charged?" sentence reads this, never the private ledger.
				latePayment: "none",
				totals: { currency: "USD", subtotalCents: 5000, totalCents: 5000 },
				lines: [
					{
						sku: "SKU-PUBLIC-1",
						title: "Public One",
						unitPriceCents: 2500,
						currency: "USD",
						quantity: 2,
					},
				],
			});
			// A WHITELIST, so the private fields are ABSENT rather than nulled: a caller
			// must not be able to tell "redacted" from "never there" and probe the shape.
			for (const field of ["buyerRef", "customerId", "shippingAddress"]) {
				expect(read.order, `${field} must not reach a guest`).not.toHaveProperty(field);
			}

			expect(await client.getPublicOrder("order-public-never-minted")).toEqual({
				ok: false,
				reason: "ORDER_NOT_FOUND",
			});
		});

		test("getPublicOrder exposes totals.shippingMethodId beside shippingZoneId — the method id when one was chosen, null when not", async () => {
			const withMethod = await tier.arrange.order({
				orderId: "order-public-method",
				buyerRef: "public-method@example.test",
				shippingMethod: { zoneId: null, methodId: "method-public-1" },
			});
			const withBoth = await tier.arrange.order({
				orderId: "order-public-zone",
				buyerRef: "public-zone@example.test",
				shippingMethod: { zoneId: "zone-public-1", methodId: "method-public-2" },
			});
			const withNeither = await tier.arrange.order({
				orderId: "order-public-none",
				buyerRef: "public-none@example.test",
			});

			const totalsOf = async (orderId: string) => {
				const read = await client.getPublicOrder(orderId);
				if (!read.ok) throw new Error(`unreachable: ${read.reason}`);
				return read.order.totals;
			};
			expect(await totalsOf(withMethod)).toMatchObject({
				shippingZoneId: null,
				shippingMethodId: "method-public-1",
			});
			expect(await totalsOf(withBoth)).toMatchObject({
				shippingZoneId: "zone-public-1",
				shippingMethodId: "method-public-2",
			});
			expect(await totalsOf(withNeither)).toMatchObject({
				shippingZoneId: null,
				shippingMethodId: null,
			});
		});

		// ── checkout: the replay, where a checkout can succeed at all ──────

		test.skipIf(tier.payments === undefined)(
			"checkout replays on its idempotency key: the same order, no second order, and stock consumed exactly once (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				// THE TITLE IS LOAD-BEARING, not decoration: order pricing snapshots the
				// price AND the title onto the line at purchase time, so a row nobody has
				// titled cannot be ordered at all — it is refused PRODUCT_NOT_PRICED, the
				// same token an unpriced row gets. Every case that mints an order therefore
				// arranges a titled product, and it says so here because the refusal names
				// the price and points at the title.
				const productId = await tier.arrange.product({
					productId: "prod-co-replay",
					sku: "SKU-CO-REPLAY",
					title: "Replay Product",
					price: { amount: 2500, currency: "USD" },
					onHand: 3,
					idempotencyKey: "co-replay-seed",
				});
				const cartId = await tier.arrange.cart("USD");
				const added = await client.addCartLine(
					cartId,
					"SKU-CO-REPLAY",
					productId,
					2,
					"co-replay-add",
				);
				if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);

				const first = await client.createOrder(
					{ cartId, paymentMethod, buyerRef: "co-replay@example.test" },
					"co-replay-key",
				);
				if (!first.ok) throw new Error(`checkout failed: ${first.reason}`);

				// THE SAME KEY: the same order, not a second one beside it.
				const replay = await client.createOrder(
					{ cartId, paymentMethod, buyerRef: "co-replay@example.test" },
					"co-replay-key",
				);
				if (!replay.ok) throw new Error(`replay failed: ${replay.reason}`);
				expect(replay.order.id).toBe(first.order.id);
				expect(replay.order.totals.totalCents).toBe(first.order.totals.totalCents);

				// A DISTINCT key against the same cart is refused, which is what proves the
				// replay above was honoured as a replay and not as a second checkout that
				// happened to look alike.
				const second = await client.createOrder(
					{ cartId, paymentMethod, buyerRef: "co-replay@example.test" },
					"co-replay-other-key",
				);
				expect(second).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });

				// And stock moved ONCE: three units existed, two were bought, so exactly one
				// is addable and two are not. A double-consumed hold fails the first half.
				const probe = await tier.arrange.cart("USD");
				expect(
					await client.addCartLine(probe, "SKU-CO-REPLAY", productId, 2, "co-replay-probe-2"),
				).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
				const one = await client.addCartLine(
					probe,
					"SKU-CO-REPLAY",
					productId,
					1,
					"co-replay-probe-1",
				);
				expect(one.ok).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined)(
			"a checkout key already spent on ANOTHER cart is refused IDEMPOTENCY_KEY_REUSED and leaves this cart open (issue #133; SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const productId = await tier.arrange.product({
					productId: "prod-co-reuse",
					sku: "SKU-CO-REUSE",
					title: "Reuse Product",
					price: { amount: 2500, currency: "USD" },
					onHand: 5,
					idempotencyKey: "co-reuse-seed",
				});
				const oldCart = await tier.arrange.cart("USD");
				const addedOld = await client.addCartLine(
					oldCart,
					"SKU-CO-REUSE",
					productId,
					1,
					"co-reuse-add-old",
				);
				if (!addedOld.ok) throw new Error(`arrange failed: ${addedOld.reason}`);
				const first = await client.createOrder(
					{ cartId: oldCart, paymentMethod, buyerRef: "co-reuse@example.test" },
					`checkout:${oldCart}`,
				);
				if (!first.ok) throw new Error(`checkout failed: ${first.reason}`);

				// A stale tab: the OLD cart's key, submitted against a NEW cart.
				const newCart = await tier.arrange.cart("USD");
				const addedNew = await client.addCartLine(
					newCart,
					"SKU-CO-REUSE",
					productId,
					1,
					"co-reuse-add-new",
				);
				if (!addedNew.ok) throw new Error(`arrange failed: ${addedNew.reason}`);
				expect(
					await client.createOrder(
						{ cartId: newCart, paymentMethod, buyerRef: "co-reuse@example.test" },
						`checkout:${oldCart}`,
					),
				).toEqual({ ok: false, reason: "IDEMPOTENCY_KEY_REUSED" });

				// The new cart was never checked out: it still takes a line, and it
				// places under its own key as a DIFFERENT order.
				const stillOpen = await client.addCartLine(
					newCart,
					"SKU-CO-REUSE",
					productId,
					1,
					"co-reuse-add-again",
				);
				expect(stillOpen.ok).toBe(true);
				const own = await client.createOrder(
					{ cartId: newCart, paymentMethod, buyerRef: "co-reuse@example.test" },
					`checkout:${newCart}`,
				);
				if (!own.ok) throw new Error(`checkout failed: ${own.reason}`);
				expect(own.order.id).not.toBe(first.order.id);
			},
		);

		test.skipIf(tier.clock === undefined)(
			"once a cart's hold lapses the cart holds nothing, cannot be quoted, and its units are free again (SKIPPED where the tier cannot move its own clock)",
			async () => {
				const clock = tier.clock;
				if (clock === undefined) throw new Error("unreachable");
				const productId = await tier.arrange.product({
					productId: "prod-co-expired",
					sku: "SKU-CO-EXPIRED",
					price: { amount: 2500, currency: "USD" },
					onHand: 3,
					idempotencyKey: "co-expired-seed",
				});
				const cartId = await tier.arrange.cart("USD");
				const added = await client.addCartLine(
					cartId,
					"SKU-CO-EXPIRED",
					productId,
					2,
					"co-expired-add",
				);
				if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
				expect(added.line.reservationId).not.toBeNull();
				// It quotes NOW, so everything asserted after the wind-forward is about the
				// deadline and nothing else about the cart.
				expect((await client.quoteCheckout({ cartId })).ok).toBe(true);

				// Past the hold window. NOTHING SWEEPS: the expiry is lazy and belongs to the
				// cart read, which is the behaviour worth pinning — a lapsed hold must stop
				// being spendable the moment it lapses, not whenever a sweeper next runs.
				await clock.advance(31 * 60 * 1000);

				// The line is GONE rather than shown without its hold, which is the honest
				// projection: a line whose stock is no longer held is not a line a shopper can
				// buy, and showing it with a null reservation would invite exactly that.
				const read = await client.getCart(cartId);
				expect(read).toMatchObject({ ok: true, cart: { state: "active", lines: [] } });
				// So there is nothing left to check out: an empty cart cannot be quoted, and a
				// cart that cannot be quoted cannot be bought.
				expect(await client.quoteCheckout({ cartId })).toEqual({
					ok: false,
					reason: "CART_EMPTY",
				});
				// And the old line id resolves to nothing, so a stale page cannot adjust it
				// back into existence.
				expect(await client.adjustCartLine(cartId, added.line.lineId, 1, "co-expired-adj")).toEqual(
					{ ok: false, reason: "LINE_NOT_FOUND" },
				);

				// The units were RELEASED, not merely hidden: all three are addable again.
				// Without this, a hold that lapsed without releasing its stock would pass
				// every assertion above while quietly making the product unsellable.
				const fresh = await tier.arrange.cart("USD");
				const reclaimed = await client.addCartLine(
					fresh,
					"SKU-CO-EXPIRED",
					productId,
					3,
					"co-expired-reclaim",
				);
				expect(reclaimed.ok).toBe(true);
			},
		);

		// BOTH HOOKS. Checkout resolves its gateway BEFORE it reads the cart, so on a
		// tier with no gateway every cart-level checkout refusal is unreachable, and on
		// a tier with no movable clock there is no way to reach the deadline. The
		// in-process tier has both, so this is where the refusal a lapsed hold must
		// produce at the checkout itself is asserted.
		test.skipIf(tier.clock === undefined || tier.payments === undefined)(
			"a checkout against a lapsed hold is refused RESERVATION_LOST (SKIPPED where the tier lacks a movable clock or a payment gateway)",
			async () => {
				const clock = tier.clock;
				const paymentMethod = tier.payments?.method;
				if (clock === undefined || paymentMethod === undefined) throw new Error("unreachable");
				// THE TITLE IS LOAD-BEARING here too, for the same reason the checkout-
				// replay case above documents: order pricing snapshots price AND title,
				// and a row nobody has titled is refused PRODUCT_NOT_PRICED before this
				// case's own subject — the lapsed hold — is ever reached.
				const productId = await tier.arrange.product({
					productId: "prod-co-lost",
					sku: "SKU-CO-LOST",
					title: "Lapsed Hold Product",
					price: { amount: 2500, currency: "USD" },
					onHand: 3,
					idempotencyKey: "co-lost-seed",
				});
				const cartId = await tier.arrange.cart("USD");
				const added = await client.addCartLine(cartId, "SKU-CO-LOST", productId, 2, "co-lost-add");
				if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);

				// Past the window, and WITHOUT reading the cart first: the checkout must
				// re-check the deadline itself rather than trusting that some earlier read
				// already swept the hold away.
				await clock.advance(31 * 60 * 1000);

				expect(
					await client.createOrder(
						{ cartId, paymentMethod, buyerRef: "co-lost@example.test" },
						"co-lost-key",
					),
				).toEqual({ ok: false, reason: "RESERVATION_LOST" });
			},
		);

		// ── resuming a pending order's payment (QA U-2) ────────────────────
		//
		// The order page is the buyer's way back to an unpaid order on ANY device.
		// `resumeOrderPayment` answers with the order's OWN intent — the original
		// checkout replayed on its own key, never a second order or intent — but only
		// to a caller holding a SECOND factor beside the order id: the cart the order
		// was made from, a session whose customer owns the order, or the order's
		// email. The order id alone is a link that sits in mailboxes and histories,
		// and the intent's client secret reads its ship-to back from Stripe.

		/** One pending order, placed under `checkout:<cartId>`; `session` places it
		 *  signed in (owned from birth when the email is the account's). */
		async function placeResumable(
			slug: string,
			buyerRef: string,
			opts: { sessionToken?: string; amount?: number } = {},
		): Promise<{ cartId: string; orderId: string; intent: unknown; totalCents: number }> {
			const payments = tier.payments;
			if (payments === undefined) throw new Error("unreachable");
			const sku = `SKU-CO-RES-${slug.toUpperCase()}`;
			const productId = await tier.arrange.product({
				productId: `prod-co-res-${slug}`,
				sku,
				title: `Resume ${slug}`,
				price: { amount: opts.amount ?? 2500, currency: "USD" },
				onHand: 3,
				idempotencyKey: `co-res-${slug}-seed`,
			});
			const cartId = await tier.arrange.cart("USD");
			const added = await client.addCartLine(cartId, sku, productId, 1, `co-res-${slug}-add`);
			if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
			const placed = await client.createOrder(
				{ cartId, paymentMethod: payments.method, buyerRef },
				`checkout:${cartId}`,
				opts.sessionToken !== undefined ? { sessionToken: opts.sessionToken } : {},
			);
			if (!placed.ok) throw new Error(`checkout failed: ${placed.reason}`);
			return {
				cartId,
				orderId: placed.order.id,
				intent: placed.intent,
				totalCents: placed.order.totals.totalCents,
			};
		}

		test.skipIf(tier.payments === undefined)(
			"resumeOrderPayment with the order's own CART hands back the SAME intent: same order, no second order (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const payments = tier.payments!;
				const placed = await placeResumable("cart", "Resume.Buyer@Example.test");

				const resumed = await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId });
				if (!resumed.ok) throw new Error(`resume failed: ${resumed.reason}`);
				expect(resumed.order.id).toBe(placed.orderId);
				expect(resumed.order.state).toBe("pending");
				expect(resumed.order.totals.totalCents).toBe(placed.totalCents);
				expect(resumed.intent).toEqual(placed.intent);
				// The order's email as a HINT, never the address.
				expect(resumed.buyerRefHint).toBe("R\u2022\u2022\u2022@E\u2022\u2022\u2022.test");
				expect(JSON.stringify(resumed)).not.toContain("Resume.Buyer");

				expect(
					await client.createOrder(
						{
							cartId: placed.cartId,
							paymentMethod: payments.method,
							buyerRef: "other@example.test",
						},
						"co-res-cart-other-key",
					),
				).toEqual({ ok: false, reason: "CART_CHECKED_OUT" });
			},
		);

		test.skipIf(tier.payments === undefined)(
			"the order id ALONE is not enough: PROOF_REQUIRED, and the provider is asked nothing (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const placed = await placeResumable("alone", "alone@example.test");
				const before = tier.payments?.providerIntentCalls?.().length ?? 0;
				expect(await client.resumeOrderPayment(placed.orderId)).toEqual({
					ok: false,
					reason: "PROOF_REQUIRED",
				});
				// Some OTHER cart, or a session that does not own the order, is no proof.
				const otherCart = await tier.arrange.cart("USD");
				const { bearer } = await tier.arrange.session("stranger@example.test");
				expect(
					await client.resumeOrderPayment(placed.orderId, {
						cartId: otherCart,
						sessionToken: bearer,
					}),
				).toEqual({ ok: false, reason: "PROOF_REQUIRED" });
				expect(tier.payments?.providerIntentCalls?.().length ?? 0).toBe(before);
			},
		);

		test.skipIf(tier.payments === undefined)(
			"a signed-in session whose customer OWNS the order resumes it (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const { bearer } = await tier.arrange.session("owner@example.test");
				const placed = await placeResumable("owner", "owner@example.test", {
					sessionToken: bearer,
				});
				const resumed = await client.resumeOrderPayment(placed.orderId, { sessionToken: bearer });
				expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined)(
			"the order's EMAIL resumes it — trimmed and case-folded; a wrong one is EMAIL_MISMATCH and asks the provider nothing (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const placed = await placeResumable("email", "Jane.Doe@Example.test");
				const before = tier.payments?.providerIntentCalls?.().length ?? 0;
				expect(
					await client.resumeOrderPayment(placed.orderId, { email: "jane.doe@example.tes" }),
				).toEqual({ ok: false, reason: "EMAIL_MISMATCH" });
				expect(tier.payments?.providerIntentCalls?.().length ?? 0).toBe(before);

				const resumed = await client.resumeOrderPayment(placed.orderId, {
					email: "  jane.doe@EXAMPLE.test ",
				});
				expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined)(
			"an order whose buyerRef is NOT an email cannot be resumed by typing the buyerRef back — it is public (a wallet id), so it proves nothing (issue #405 item 2; SKIPPED where the tier composes no payment gateway)",
			async () => {
				const wallet = "wallet:0x52908400098527886E0F7030069857D2E4169EE7";
				const placed = await placeResumable("wallet", wallet);
				const before = tier.payments?.providerIntentCalls?.().length ?? 0;
				expect(await client.resumeOrderPayment(placed.orderId, { email: wallet })).toEqual({
					ok: false,
					reason: "EMAIL_MISMATCH",
				});
				expect(tier.payments?.providerIntentCalls?.().length ?? 0).toBe(before);
				// The cart is still a proof for it.
				const byCart = await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId });
				expect(byCart.ok, JSON.stringify(byCart)).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined)(
			`email attempts are THROTTLED per DEVICE after ${RESUME_EMAIL_MAX_ATTEMPTS} — even the right one — while the real buyer's device still resumes (SKIPPED where the tier composes no payment gateway)`,
			async () => {
				const placed = await placeResumable("throttle", "t@example.test");
				const other = await placeResumable("throttle2", "t2@example.test");
				for (let i = 0; i < RESUME_EMAIL_MAX_ATTEMPTS; i++) {
					expect(
						await client.resumeOrderPayment(placed.orderId, {
							email: `guess${i}@example.test`,
							clientKey: "device-guesser",
						}),
					).toEqual({ ok: false, reason: "EMAIL_MISMATCH" });
				}
				expect(
					await client.resumeOrderPayment(placed.orderId, {
						email: "t@example.test",
						clientKey: "device-guesser",
					}),
				).toEqual({ ok: false, reason: "THROTTLED" });
				// Issue #364: five wrong guesses no longer lock the real buyer out.
				const buyer = await client.resumeOrderPayment(placed.orderId, {
					email: "t@example.test",
					clientKey: "device-buyer",
				});
				expect(buyer.ok, JSON.stringify(buyer)).toBe(true);
				// Requests that name no device share ONE window per order.
				for (let i = 0; i < RESUME_EMAIL_MAX_ATTEMPTS; i++) {
					await client.resumeOrderPayment(placed.orderId, { email: `anon${i}@example.test` });
				}
				expect(
					await client.resumeOrderPayment(placed.orderId, { email: "t@example.test" }),
				).toEqual({ ok: false, reason: "THROTTLED" });
				// Per ORDER: another order's windows are untouched.
				const elsewhere = await client.resumeOrderPayment(other.orderId, {
					email: "t2@example.test",
					clientKey: "device-guesser",
				});
				expect(elsewhere.ok).toBe(true);
				// The cart is still proof: the throttle is on email guesses only.
				const byCart = await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId });
				expect(byCart.ok).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined)(
			`guessing from many devices is still stopped: ${RESUME_EMAIL_ORDER_MAX_ATTEMPTS} email attempts per order, from any devices, close the email route for every device (SKIPPED where the tier composes no payment gateway)`,
			async () => {
				const placed = await placeResumable("throttle3", "t3@example.test");
				for (let i = 0; i < RESUME_EMAIL_ORDER_MAX_ATTEMPTS; i++) {
					expect(
						await client.resumeOrderPayment(placed.orderId, {
							email: `guess${i}@example.test`,
							clientKey: `device-${i}`,
						}),
					).toEqual({ ok: false, reason: "EMAIL_MISMATCH" });
				}
				expect(
					await client.resumeOrderPayment(placed.orderId, {
						email: "t3@example.test",
						clientKey: "device-fresh",
					}),
				).toEqual({ ok: false, reason: "THROTTLED" });
				// The cart and the owning session are possession proofs, never throttled.
				const byCart = await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId });
				expect(byCart.ok).toBe(true);
			},
		);

		test.skipIf(tier.payments === undefined || tier.throttleDocuments === undefined)(
			"once the order's cap is spent, a guess under a NEW device key is refused and writes nothing — device windows stay bounded per order (SKIPPED where the tier cannot count throttle documents)",
			async () => {
				const placed = await placeResumable("throttle4", "t4@example.test");
				for (let i = 0; i < RESUME_EMAIL_ORDER_MAX_ATTEMPTS; i++) {
					await client.resumeOrderPayment(placed.orderId, {
						email: `guess${i}@example.test`,
						clientKey: `spent-${i}`,
					});
				}
				const before = await tier.throttleDocuments!();
				for (let i = 0; i < 5; i++) {
					expect(
						await client.resumeOrderPayment(placed.orderId, {
							email: "t4@example.test",
							clientKey: `fresh-${i}`,
						}),
					).toEqual({ ok: false, reason: "THROTTLED" });
				}
				expect(await tier.throttleDocuments!()).toBe(before);
			},
		);

		test.skipIf(tier.payments?.providerIntentCalls === undefined)(
			"a resumed payment asks the provider under the order's own checkout key with the same amount (SKIPPED where the tier cannot show its gateway's intent calls)",
			async () => {
				const payments = tier.payments!;
				const placed = await placeResumable("key", "key@example.test", { amount: 1800 });
				await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId });
				await client.resumeOrderPayment(placed.orderId, { email: "key@example.test" });

				const calls = payments.providerIntentCalls!().filter(
					(call) => call.orderId === placed.orderId,
				);
				expect(calls).toHaveLength(3);
				for (const call of calls) {
					expect(call).toEqual({
						gateway: payments.method,
						orderId: placed.orderId,
						amountCents: 1800,
						currency: "USD",
						idempotencyKey: `checkout:${placed.cartId}`,
					});
				}
			},
		);

		test("resumeOrderPayment of an unknown or malformed order id is ORDER_NOT_FOUND", async () => {
			expect(await client.resumeOrderPayment("00000000-0000-4000-8000-000000000000")).toEqual({
				ok: false,
				reason: "ORDER_NOT_FOUND",
			});
			await expectRejectedInput(client.resumeOrderPayment("not an id"), "orderId");
		});

		test.skipIf(tier.clock === undefined || tier.payments === undefined)(
			"resumeOrderPayment refuses a pending order past its hold, and mints nothing (SKIPPED where the tier lacks a movable clock or a payment gateway)",
			async () => {
				const clock = tier.clock!;
				const placed = await placeResumable("lapsed", "lapsed@example.test", { amount: 900 });
				const before = tier.payments?.providerIntentCalls?.().length ?? 0;
				await clock.advance(31 * 60 * 1000);
				expect(await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId })).toEqual({
					ok: false,
					reason: "ORDER_NOT_PAYABLE",
				});
				expect(tier.payments?.providerIntentCalls?.().length ?? 0).toBe(before);
			},
		);

		test.skipIf(tier.payments === undefined)(
			"resumeOrderPayment refuses an order that has left pending — a paid order is not paid twice (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const placed = await placeResumable("paid", "paid@example.test", { amount: 700 });
				await tier.arrange.settle(placed.orderId);
				expect(await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId })).toEqual({
					ok: false,
					reason: "ORDER_NOT_PAYABLE",
				});
			},
		);

		// ── "Start a new cart" cancels the cart's unpaid order (QA2 X4) ────
		//
		// The cart page's "Start a new cart" says it clears any payment still in
		// progress. It only cleared cookies: the old order stayed pending, its
		// stock held and its PaymentIntent payable from another tab. Now the cart
		// (the cookie — the same possession proof `resumeOrderPayment` accepts)
		// cancels the order it became, if that order is still unpaid: the plain
		// cancel, which releases the held stock and makes the intent due for
		// withdrawal at once. Anything else is a no-op success: nothing is in
		// progress to clear.

		test.skipIf(tier.payments === undefined)(
			"abandonCartOrder cancels the cart's PENDING order — once; a replay changes nothing (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const placed = await placeResumable("abandon", "abandon@example.test", { amount: 1100 });

				expect(await client.abandonCartOrder(placed.cartId)).toEqual({
					ok: true,
					cancelled: true,
					orderId: placed.orderId,
				});
				const read = await client.getPublicOrder(placed.orderId);
				if (!read.ok) throw new Error("order vanished");
				expect(read.order.state).toBe("cancelled");
				// It can no longer be resumed — the cart's way back to paying is gone.
				expect(await client.resumeOrderPayment(placed.orderId, { cartId: placed.cartId })).toEqual({
					ok: false,
					reason: "ORDER_NOT_PAYABLE",
				});

				expect(await client.abandonCartOrder(placed.cartId)).toEqual({
					ok: true,
					cancelled: false,
					orderId: placed.orderId,
				});
			},
		);

		test.skipIf(tier.payments === undefined)(
			"abandonCartOrder never touches a PAID order — nothing is in progress to clear (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const placed = await placeResumable("abandon-paid", "abandon-paid@example.test", {
					amount: 1200,
				});
				await tier.arrange.settle(placed.orderId);

				expect(await client.abandonCartOrder(placed.cartId)).toEqual({
					ok: true,
					cancelled: false,
					orderId: placed.orderId,
				});
				const read = await client.getPublicOrder(placed.orderId);
				if (!read.ok) throw new Error("order vanished");
				expect(read.order.state).toBe("paid");
			},
		);

		// Issue #596: the abandoned order's coupon use goes back with it. Nothing
		// else would free it — the expiry sweep lists only pending orders and the
		// orphan sweep only redemptions whose order is gone — so a one-use coupon
		// stayed spent on an order that was never paid, while a shopper who merely
		// waited for the hold to lapse got it back.
		test.skipIf(tier.payments === undefined)(
			"abandonCartOrder gives the abandoned order's coupon use back, so the replacement cart can redeem it; a replay frees nothing else (SKIPPED where the tier composes no payment gateway)",
			async () => {
				const paymentMethod = tier.payments?.method ?? "stripe";
				const productId = await tier.arrange.product({
					productId: "prod-co-abandon-coupon",
					sku: "SKU-CO-ABANDON-COUPON",
					title: "Abandon Coupon Product",
					price: { amount: 2000, currency: "USD" },
					onHand: 5,
					idempotencyKey: "co-abandon-coupon-seed",
				});
				await tier.arrange.coupon({
					id: "coupon-abandon-once",
					code: "ABANDONONCE",
					amount: { amount: 500, currency: "USD" },
					maxUses: 1,
				});
				const placeOne = async (tag: string) => {
					const cartId = await tier.arrange.cart("USD");
					const added = await client.addCartLine(
						cartId,
						"SKU-CO-ABANDON-COUPON",
						productId,
						1,
						`co-abandon-coupon-add-${tag}`,
					);
					if (!added.ok) throw new Error(`arrange failed: ${added.reason}`);
					const placed = await client.createOrder(
						{
							cartId,
							paymentMethod,
							buyerRef: "abandon-coupon@example.test",
							couponCode: "ABANDONONCE",
						},
						`checkout:${cartId}`,
					);
					return { cartId, placed };
				};

				const first = await placeOne("first");
				expect(first.placed.ok && first.placed.order.totals.totalCents).toBe(1500);
				// The control: while the first order holds the one use, it is spent.
				expect((await placeOne("while-held")).placed).toEqual({
					ok: false,
					reason: "COUPON_EXHAUSTED",
				});

				expect(await client.abandonCartOrder(first.cartId)).toMatchObject({
					ok: true,
					cancelled: true,
				});
				const replacement = await placeOne("replacement");
				expect(replacement.placed.ok && replacement.placed.order.totals.totalCents).toBe(1500);

				// A replay of the abandon releases only ITS order's use — never the
				// replacement's, which still holds the one use.
				expect(await client.abandonCartOrder(first.cartId)).toMatchObject({
					ok: true,
					cancelled: false,
				});
				expect((await placeOne("after-replay")).placed).toEqual({
					ok: false,
					reason: "COUPON_EXHAUSTED",
				});
			},
		);

		test("abandonCartOrder of a cart with no order, or no such cart, is a no-op success; a malformed id is rejected", async () => {
			const active = await tier.arrange.cart("USD");
			expect(await client.abandonCartOrder(active)).toEqual({
				ok: true,
				cancelled: false,
				orderId: null,
			});
			expect(await client.abandonCartOrder("00000000-0000-4000-8000-000000000000")).toEqual({
				ok: true,
				cancelled: false,
				orderId: null,
			});
			await expectRejectedInput(client.abandonCartOrder("not an id"), "cartId");
		});

		// ── the input bounds, on both transports ───────────────────────────
		//
		// These were proven on the in-process transport alone, where they were
		// written as the restoration of what the wire used to refuse. That is
		// exactly the claim that needs the OTHER transport to be worth anything:
		// "the refusal survived removing the wire" is only demonstrated by
		// running the same input through both and seeing both refuse.
		//
		// WHAT IS ASSERTED, AND THE ONE ASYMMETRY. Both transports REJECT — an
		// awaited rejection, never a synchronous throw and never a resolved value.
		// Only one of them carries a structural code with it: the in-process
		// refusal names `INVALID_INPUT` and the field, while the other transport's
		// client error carries the wire's status and body and no code at all. So
		// the shared assertion is the rejection plus the code WHERE THERE IS ONE,
		// and never a status — asserting a status here would put the wire back
		// into the contract that exists to be free of it.

		test("a garbage watermark is refused on the product upsert, and nothing is written", async () => {
			// A shape-valid date that never existed would also poison lexical ordering.
			for (const year of [1900, 2000, 2026, 2100, 9999]) {
				for (const month of [2, 4, 6, 9, 11]) {
					const day = new Date(Date.UTC(year, month, 0)).getUTCDate() + 1;
					const contentUpdatedAt = `${year}-${String(month).padStart(2, "0")}-${day}T00:00:00.000Z`;
					await expectRejectedInput(
						client.upsertProductCommerce(
							"prod-bnd-wm",
							{ contentUpdatedAt },
							`wm-${year}-${month}`,
						),
						"contentUpdatedAt",
					);
				}
			}
			await expectRejectedInput(
				client.upsertProductCommerce(
					"prod-bnd-wm",
					{ sku: "SKU-BND-WM", price: { amount: 100, currency: "USD" }, contentUpdatedAt: "ZZZZ" },
					"bnd-wm-1",
				),
				"contentUpdatedAt",
			);
			// Refused BEFORE anything was written, so there is nothing to have wedged.
			// The stored watermark is compared as raw text, so ONE high-sorting garbage
			// value accepted once would make every later legitimate sync a stale no-op
			// forever, and the ordinary write path preserves it rather than healing it.
			expect(await client.getProductCommerce("prod-bnd-wm")).toBeNull();
		});

		test("a garbage watermark is refused on every lifecycle and variant transition that carries one", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-bnd-wm2",
				sku: "SKU-BND-WM2",
				price: { amount: 100, currency: "USD" },
				published: false,
				idempotencyKey: "bnd-wm2-seed",
			});
			await expectRejectedInput(
				client.activateProductCommerce(productId, "bnd-wm2-act", "2026-09-14"),
				"contentUpdatedAt",
			);
			await expectRejectedInput(
				client.deactivateProductCommerce(productId, "bnd-wm2-deact", "not-a-date"),
				"contentUpdatedAt",
			);
			await expectRejectedInput(
				client.upsertProductVariant(
					productId,
					"large",
					{ contentUpdatedAt: "9999" },
					"bnd-wm2-decl",
				),
				"contentUpdatedAt",
			);
			await expectRejectedInput(
				client.deactivateProductVariant(productId, "large", "bnd-wm2-drop", "2026-09-14T00:00:00Z"),
				"contentUpdatedAt",
			);
			await expectRejectedInput(
				client.updateProductVariantFields(
					productId,
					"large",
					{ price: { amount: 100, currency: "USD" } },
					"whenever",
					"bnd-wm2-edit",
				),
				"expectedUpdatedAt",
			);
			// The publish gate is still closed and still honest — no transition landed.
			expect((await client.getProductCommerce(productId))?.active).toBe(false);
		});

		test("a whitespace-only variant key is refused on all three variant writers", async () => {
			const watermark = "2026-09-14T00:00:00.000Z";
			await expectRejectedInput(
				client.upsertProductVariant(
					"prod-bnd-vk",
					"   ",
					{ contentUpdatedAt: watermark },
					"bnd-vk-1",
				),
				"variantKey",
			);
			await expectRejectedInput(
				client.updateProductVariantFields(
					"prod-bnd-vk",
					"\t",
					{ price: { amount: 100, currency: "USD" } },
					watermark,
					"bnd-vk-2",
				),
				"variantKey",
			);
			// A SPACE rather than an empty string, deliberately: an empty key makes the
			// other transport build a path with an empty segment, which misses its route
			// entirely — so an empty-key case would be asserting a route miss on one tier
			// and the bound on the other. The empty-string arm is asserted where the
			// refusal is structural, on the tier that checks the bound before any call.
			await expectRejectedInput(
				client.deactivateProductVariant("prod-bnd-vk", " ", "bnd-vk-3", watermark),
				"variantKey",
			);
			// NOTHING WAS DECLARED: a refused key must not leave a row behind under some
			// trimmed or coerced name, which is the failure a rejection alone would hide.
			expect(await client.listProductVariants("prod-bnd-vk")).toEqual([]);
		});

		test("an empty title is refused — the field is omitted to preserve, nulled to clear, never blanked", async () => {
			await expectRejectedInput(
				client.upsertProductCommerce(
					"prod-bnd-title",
					{ sku: "SKU-BND-TITLE", title: "" },
					"bnd-t-1",
				),
				"title",
			);
			await expectRejectedInput(
				client.upsertProductVariant(
					"prod-bnd-title",
					"large",
					{ title: "", contentUpdatedAt: "2026-09-14T00:00:00.000Z" },
					"bnd-t-2",
				),
				"title",
			);
			// Neither write landed. A blank title that was refused and then written anyway
			// would be worse than one accepted openly: the row would claim a name it does
			// not have, and the refusal would say it could not happen.
			expect(await client.getProductCommerce("prod-bnd-title")).toBeNull();
			expect(await client.listProductVariants("prod-bnd-title")).toEqual([]);
		});

		test("a zero variant price is refused, and the row stays UNPRICED rather than priced at zero", async () => {
			const productId = await tier.arrange.product({
				productId: "prod-bnd-zero",
				sku: "SKU-BND-ZERO",
				price: { amount: 1000, currency: "USD" },
				idempotencyKey: "bnd-zero-seed",
			});
			const declared = await client.upsertProductVariant(
				productId,
				"large",
				{ title: "Large", contentUpdatedAt: "2026-09-14T00:00:00.000Z" },
				"bnd-zero-declare",
			);
			// An absent price is expressed by OMITTING the field, so a zero is a mistake
			// rather than a clearing — and rendering "nobody has priced this" as free is
			// the failure this refusal exists to prevent.
			await expectRejectedInput(
				client.updateProductVariantFields(
					productId,
					"large",
					{ price: { amount: 0, currency: "USD" } },
					declared.updatedAt,
					"bnd-zero-edit",
				),
				"price.amount",
			);
			expect((await client.listProductVariants(productId))[0]?.price).toBeNull();
		});

		// Review R3-B X1: text Postgres cannot store — a lone UTF-16 surrogate or
		// U+0000 — is refused at the boundary, field by field, before anything is
		// read or written. One such string stored once used to make every query over
		// its collection fail on Postgres (the admin order list, the expiry sweep).
		test("a lone surrogate or NUL in any storefront text input is refused, and nothing is placed", async () => {
			const cartId = await tier.arrange.cart("USD");
			const address = {
				name: "Asha Rao",
				line1: "12 Park Street",
				city: "Kolkata",
				postalCode: "700016",
				country: "IN",
			};
			const place = (input: Record<string, unknown>) =>
				client.createOrder(
					{ cartId, paymentMethod: "stripe", buyerRef: "asha@example.test", ...input },
					`checkout:${cartId}`,
				);
			for (const [i, poison] of ["\uD800", "\uDC00", "\u0000"].entries()) {
				await expectRejectedInput(place({ buyerRef: `asha${poison}@example.test` }), "buyerRef");
				await expectRejectedInput(place({ couponCode: `SAVE${poison}` }), "couponCode");
				for (const field of ["name", "line1", "city", "postalCode"] as const) {
					await expectRejectedInput(
						place({ shippingAddress: { ...address, [field]: `x${poison}` } }),
						`shippingAddress.${field}`,
					);
				}
				await expectRejectedInput(
					client.addCartLine(cartId, `SKU${poison}`, null, 1, `bnd-wf-add-${String(i)}`),
					"sku",
				);
				await expectRejectedInput(
					client.upsertProductCommerce(
						"prod-bnd-wf",
						{ sku: "SKU-BND-WF", title: `Mug${poison}` },
						"bnd-wf-t",
					),
					"title",
				);
			}
			// Nothing was placed or written: the cart is still open and empty, and the
			// refused product does not exist.
			const cart = await client.getCart(cartId);
			expect(cart.ok && cart.cart.orderId).toBeNull();
			expect(cart.ok && cart.cart.lines).toEqual([]);
			expect(await client.getProductCommerce("prod-bnd-wf")).toBeNull();
		});

		test("well-formed text that LOOKS unusual — an emoji, a flag, Devanagari — is not refused", async () => {
			const productId = "prod-bnd-wf-ok";
			await client.upsertProductCommerce(
				productId,
				{
					sku: "SKU-BND-WF-OK",
					title: "Mug \uD83D\uDE00 \uD83C\uDDEE\uD83C\uDDF3 \u0915\u094D\u0937",
				},
				"bnd-wf-ok",
			);
			// Accepted and written (the wire read carries no title — it is CMS-owned).
			expect(await client.getProductCommerce(productId)).not.toBeNull();
		});

		test("a batch read over the cap is refused as a whole, never silently truncated", async () => {
			const overCap = Array.from({ length: 101 }, (_, i) => `prod-bnd-batch-${String(i)}`);
			await expectRejectedInput(client.getCommerceBatch(overCap), "productIds");
			// REFUSED, not trimmed to the cap and answered: a truncated read looks like a
			// complete one to its caller, so the assertion is that no items came back at
			// all rather than merely that something was raised.
			let items: unknown = "the call resolved";
			await client.getCommerceBatch(overCap).then(
				(value) => {
					items = value;
				},
				() => {
					items = undefined;
				},
			);
			expect(items).toBeUndefined();
			// And the cap is the ONLY reason: the same ids one under the cap read cleanly,
			// so the refusal is about the request's size and not about the ids in it.
			expect(await client.getCommerceBatch(overCap.slice(0, 100))).toEqual([]);
		});
	});
}

// ── Slice 2: admin orders + products (INC-B10b) ───────────────────────────

/** The stock-movement quantity ceiling (`stockMovementBody`: a positive integer
 *  no greater than this). Far above the cart cap on purpose — this is the
 *  merchant's own surface — but a ceiling all the same (#289). */
const MAX_STOCK_MOVEMENT_QTY = 1_000_000_000;

/**
 * NO CASE HERE WAS LIFTED, and that is the finding rather than an oversight: no
 * test file in `packages/plugin/test/` ever exercised the old HTTP admin orders
 * or products client. There was nothing to move, so the cases below were written
 * against the tier interface from the start — which is why they cost nothing
 * when the HTTP tier was deleted.
 *
 * PRODUCTS IS COVERED (INC-B10b-i) — all six methods: `listProducts`,
 * `getProduct`, `updateProduct`, `restock`, `removeStock`, `getTaxClasses`.
 *
 * ORDERS IS COVERED TOO (INC-B10b-ii) — all twelve: `listOrders`, `getOrder`,
 * `transitionOrder`, `resolveReconciliation`, `recordFulfillment`,
 * `cancelOrder`, `getCustomerContext`, `getTimeline`, `getRefunds`,
 * `refundOrder`, `listNotes`, `addNote`. The orders surface is read through
 * `requireSurface`, so a tier that binds this slice without one fails by name
 * rather than by running its half of the cases against nothing.
 *
 * WHAT THE ORDERS CASES CANNOT ARRANGE, recorded for the same reason the
 * products gaps are: `arrange.order` seeds a PENDING guest order with one
 * digital line, no shipping-address snapshot and no reconciliation flag — which
 * is the state every order is born in — or, with `captured`, a PAID one carrying
 * a settled payment (which is what gives the refund ceiling a non-zero value, so
 * the gateway refund cases can reach the provider). A flagged reconciliation and
 * a `processing` order that can legally be fulfilled are still out of reach from
 * here, so each is asserted in the direction this surface CAN reach — the
 * refusal — and the refusals are the load-bearing half anyway: `NOT_FULFILLABLE`
 * and `NOT_IN_RECONCILIATION`.
 *
 * SEARCH IS ASSERTED AT ITS FLOOR, NEVER AT A TIER'S CEILING (ADR-0019 §6). The
 * shared case pins the three matches every dialect owes — an order-id PREFIX, a
 * folded buyer-ref PREFIX, an EXACT folded line sku — and asserts NO negative on
 * a wider one. A SQL adapter's unanchored buyer-ref SUBSTRING is a sanctioned
 * superset, not a divergence to fix and not a behaviour the document store owes;
 * each tier pins its own side of it in its own file, where the difference is
 * visible as a difference.
 *
 * THE ONE REFUSAL WHOSE REASON DEPENDS ON THE COMPOSITION is a refund against an
 * order that captured nothing. Every tier refuses it with a 409 and leaves the
 * ledger empty — that much is shared — but the REASON differs: a tier with a
 * gateway composed for the order's method is refused because there is no
 * captured payment to refund against (`NO_CAPTURED_PAYMENT`, checked before the
 * ceiling is ever arbitrated), and a tier with none is refused for want of a
 * gateway (`REFUND_GATEWAY_UNAVAILABLE`). Rather than soften the shared case
 * into accepting either, the shared case asserts what both owe and a GATED PAIR
 * — keyed off the `payments` hook, each naming its gate in its own name — pins
 * the reason on each side.
 *
 * WHAT THE SHARED ARRANGE SURFACE CANNOT REACH, recorded so it is not mistaken
 * for a decision: `arrange.product` goes through `upsertProductCommerce`, which
 * holds the invariant "a product with a sku has an inventory row" by seeding one
 * at `0`. So a product with NO sku, a sku with NO inventory row, and therefore
 * the `onHand: null` ("unknown") reading, the `no_sku` refusal and the
 * `no_inventory_row` refusal are all unreachable from here. The `null`/`0`
 * distinction is still asserted in the direction this surface can reach — a
 * seeded zero stays `0` and never becomes `null` — and the unreachable half is
 * held by the in-process client's own unit coverage.
 *
 * TWO STATES THE ADMIN SURFACE READS AND CANNOT WRITE are arranged through the
 * tier's STOREFRONT client instead, because they have exactly one writer each: a
 * soft-deleted row (`softDeleteProductCommerce`) and a sku under a live cart hold
 * (`addCartLine`). Both are load-bearing — `deletedAt` is what the console draws
 * the archived badge from and what the stock-movement tombstone guard turns on,
 * and `sku_held_stock` is a rename refusal with its own copy and its own
 * `liveHolds` operand — so neither may be left to a hand-written stub on one
 * tier.
 *
 * THE ONE `getTaxClasses` READING NOT ASSERTED HERE is the empty registry, and
 * deliberately: the registry is STORE-WIDE and one tier's `reset()` is a
 * documented no-op, so "no classes exist" is a claim no case in a shared file can
 * make without depending on every other case's ordering — the exact coupling this
 * contract's disjoint-ids rule exists to forbid. The branch that reads an empty
 * registry is the console's `readTaxClasses` backstop, and it is pinned where it
 * lives, in `products-console-route.sandbox.test.ts`.
 */
export function adminOrdersProductsClientContract(tier: CommerceClientTier): void {
	describe(`commerceClientContract — admin orders + products [${tier.name}]`, () => {
		let client: ProductsClientSurface;
		/** The orders half of the slice, taken through `requireSurface` so a tier
		 *  that has no orders surface fails by name here rather than running the
		 *  twelve methods' cases against a stub that would agree with anything. */
		let orders: OrdersClientSurface;
		/** THE STOREFRONT CLIENT, for the states one surface can reach and the other
		 *  cannot: a soft-deleted row (`softDeleteProductCommerce`) and a sku under a
		 *  live cart hold (`addCartLine`) are admin-facing outcomes reached only
		 *  through a shopper-facing write; and `getPublicOrder` is the guest read of
		 *  an order only the console can have fulfilled or cancelled. */
		let storefront: CommerceClient;

		const makeAdminClients = assertAdminClients(tier);
		beforeAll(async () => {
			await tier.setup();
			const surfaces = await makeAdminClients();
			client = surfaces.products;
			orders = requireSurface(tier, surfaces, "orders");
			storefront = await tier.makeClient();
		});
		beforeEach(async () => {
			await tier.reset();
		});

		/** Seed one product and hand back the watermark an edit has to present.
		 *  Read through `getProduct` rather than taken from the seed, because the
		 *  watermark a console holds is the one the READ gave it. */
		async function seed(spec: {
			productId: string;
			sku: string;
			price?: CommerceMoney;
			title?: string;
			onHand?: number;
			productKind?: "physical" | "digital";
		}): Promise<string> {
			await tier.arrange.product({ ...spec, idempotencyKey: `seed-${spec.productId}` });
			const read = await client.getProduct(spec.productId);
			if (read === null) throw new Error(`arrange: ${spec.productId} did not read back`);
			return read.updatedAt;
		}

		// ══ ORDERS ════════════════════════════════════════════════════════
		//
		// Every order below is seeded through `tier.arrange.order`, which mints the
		// one order state a shared seeder can honestly mint: a PENDING guest order
		// with a single digital line, priced in USD, holding far past any tier's
		// clock. Ids and buyer refs are disjoint per case, like everywhere else in
		// this file, because one tier's `reset()` is a documented no-op.

		// ── listOrders ────────────────────────────────────────────────────

		test("a listed order carries EVERY summary field, and `total` counts the filtered set", async () => {
			await tier.arrange.order({ orderId: "adm-o-shape-1", buyerRef: "shape@example.test" });
			await tier.arrange.order({ orderId: "adm-o-shape-2", buyerRef: "shape@example.test" });

			// An id PREFIX that only the first order answers to (ADR-0019 §6 floor).
			const page = await orders.listOrders({ search: "adm-o-shape-1" });
			// THE EXACT COUNT OF THE FILTERED SET, not of the page — the caption a
			// console prints. An absent total is a different claim entirely and is
			// never spelled `0`.
			expect(page.total).toBe(1);
			expect(page.nextCursor).toBeNull();
			// `toEqual` against a written-out object: it fails on a MISSING key as
			// loudly as on a wrong value, which is the only way a narrowed projection
			// is caught here.
			expect(page.orders).toEqual([
				{
					id: "adm-o-shape-1",
					// The shopper-facing number (ADR-0033): "#" + the id's first five
					// characters, upper-cased — a display label, never a key.
					orderNumber: "#ADM-O",
					state: "pending",
					currency: "USD",
					buyerRef: "shape@example.test",
					customerId: null,
					paymentMethod: "stripe",
					// ADR-0044: the method's settlement, read off the domain's one table.
					settlement: "gateway",
					createdAt: expect.any(String) as unknown as string,
					totalCents: 1500,
					// The list carries the BADGE, never the free-text detail (which the
					// order detail carries as a nullable string).
					reconciliationFlag: false,
				},
			]);
			// AN ORDINARY PAGE CARRIES NO `cursorRejected` KEY AT ALL. The flag means
			// "you asked for a page you did not get"; present-and-false would be a
			// claim about a question nobody asked.
			expect("cursorRejected" in page).toBe(false);
		});

		test("equivalent UTC spellings give the same half-open order window", async () => {
			const search = "adm-o-window-edge";
			await tier.arrange.order({ orderId: search, buyerRef: "edge@example.test" });
			const [order] = (await orders.listOrders({ search })).orders;
			if (order === undefined) throw new Error("arranged order did not read back");
			const second = order.createdAt.slice(0, 19);
			for (const fraction of ["", ".0", ".000", ".000000"]) {
				const edge = `${second}${fraction}Z`;
				expect((await orders.listOrders({ search, from: edge })).orders).toEqual([order]);
				expect((await orders.listOrders({ search, to: edge })).orders).toEqual([]);
			}
			for (const extra of ["1", "000001", "9999"]) {
				const later = order.createdAt.replace("Z", `${extra}Z`);
				expect((await orders.listOrders({ search, from: later })).orders).toEqual([]);
				expect((await orders.listOrders({ search, to: later })).orders).toEqual([order]);
			}
		});

		test.skipIf(tier.clock === undefined)(
			"a bound with ten or more fraction digits is read to its own millisecond (needs a movable clock)",
			async () => {
				const search = "adm-o-long-fraction";
				const second = await arrangeAtHalfSecond(tier, orders, search);
				const ids = async (window: { from?: string; to?: string }) =>
					(await orders.listOrders({ search, ...window })).orders.map((o) => o.id);
				// Each names a time before .500, so the order is after it.
				for (const fraction of [".0400000000", ".0884058856306", ".0999999999999"]) {
					const bound = `${second}${fraction}Z`;
					expect(await ids({ from: bound }), bound).toEqual([search]);
					expect(await ids({ to: bound }), bound).toEqual([]);
				}
				expect(await ids({ from: `${second}.5000000000Z` })).toEqual([search]);
				expect(await ids({ from: `${second}.5000000001Z` })).toEqual([]);
				expect(await ids({ to: `${second}.5000000001Z` })).toEqual([search]);
			},
		);

		test("paging walks the filtered set by cursor, repeats no row, and keeps the same total", async () => {
			for (const n of [1, 2, 3]) {
				await tier.arrange.order({ orderId: `adm-o-page-${n}`, buyerRef: "page@example.test" });
			}
			const filter = { search: "adm-o-page-" };

			const first = await orders.listOrders(filter, { limit: 2 });
			expect(first.total).toBe(3);
			expect(first.orders).toHaveLength(2);
			expect(first.nextCursor).not.toBeNull();

			// THE FILTER TRAVELS BESIDE THE CURSOR and agrees with it, which is the
			// ordinary paging request both transports make.
			const second = await orders.listOrders(filter, {
				cursor: first.nextCursor ?? "",
				limit: 2,
			});
			expect(second.total).toBe(3);
			expect(second.orders).toHaveLength(1);
			expect(second.nextCursor).toBeNull();
			expect("cursorRejected" in second).toBe(false);

			const walked = [...first.orders, ...second.orders].map((o) => o.id);
			expect(new Set(walked).size).toBe(3);
			expect([...walked].toSorted()).toEqual(["adm-o-page-1", "adm-o-page-2", "adm-o-page-3"]);
		});

		test("a cursor presented beside a DIFFERENT filter is refused, and the answer is page one, flagged", async () => {
			for (const n of [1, 2]) {
				await tier.arrange.order({ orderId: `adm-o-rej-${n}`, buyerRef: "rej@example.test" });
			}
			const first = await orders.listOrders({ search: "adm-o-rej-" }, { limit: 1 });
			expect(first.nextCursor).not.toBeNull();

			// The same token, now beside a filter that names an axis it never carried.
			// Honouring it would answer one predicate while the request claims another,
			// with nothing in the reply admitting the substitution — so it fails closed
			// and the prescribed recovery (page one, same parameters, once) runs.
			const rejected = await orders.listOrders(
				{ search: "adm-o-rej-", states: ["pending"] },
				{ cursor: first.nextCursor ?? "", limit: 1 },
			);
			expect(rejected.cursorRejected).toBe(true);
			expect(rejected.orders.map((o) => o.id)).toEqual(first.orders.map((o) => o.id));

			// An undecodable token is the same refusal by a different route.
			const garbage = await orders.listOrders({ search: "adm-o-rej-" }, { cursor: "not-a-token" });
			expect(garbage.cursorRejected).toBe(true);
			expect(garbage.orders).toHaveLength(2);
		});

		test("a filter value the port does not know is REFUSED rather than quietly ignored", async () => {
			await expectRejectedInput(orders.listOrders({ states: ["not-a-state"] }), "states");
			await expectRejectedInput(orders.listOrders({ from: "yesterday" }), "from");
			await expectRejectedInput(orders.listOrders({}, { limit: 0 }), "limit");
		});

		test("search matches the ADR-0019 §6 FLOOR: an id prefix, a buyer-ref prefix, an exact line sku", async () => {
			await tier.arrange.order({
				orderId: "adm-o-find-42",
				buyerRef: "Findme@example.test",
				sku: "ZZ-FIND-SKU",
			});

			// All three folded on both sides — the operator types what they remember,
			// in whatever case they remember it.
			for (const term of ["adm-o-find-", "ADM-O-FIND-42", "findme@", "Findme@example.test"]) {
				const hit = await orders.listOrders({ search: term });
				expect(
					hit.orders.map((o) => o.id),
					`search ${term}`,
				).toContain("adm-o-find-42");
			}
			// The sku half is an EXACT match on a purchase-time line, not a prefix.
			const bySku = await orders.listOrders({ search: "zz-find-sku" });
			expect(bySku.orders.map((o) => o.id)).toContain("adm-o-find-42");
			// NO NEGATIVE IS ASSERTED on a wider match: a SQL dialect's unanchored
			// buyer-ref substring is a sanctioned superset of this floor, and each tier
			// pins its own side of that in its own file.
		});

		test("the states filter and the half-open window select, and the count follows them", async () => {
			await tier.arrange.order({ orderId: "adm-o-filt-1", buyerRef: "filt@example.test" });
			expect((await orders.listOrders({ search: "adm-o-filt-", states: ["pending"] })).total).toBe(
				1,
			);
			// A state the order is not in selects nothing — and `total` agrees, rather
			// than counting a set the page does not describe.
			const none = await orders.listOrders({ search: "adm-o-filt-", states: ["refunded"] });
			expect(none.orders).toEqual([]);
			expect(none.total).toBe(0);
			// The window is half-open `[from, to)`, and a window that closed before the
			// order was created excludes it.
			const past = await orders.listOrders({
				search: "adm-o-filt-",
				from: "2000-01-01T00:00:00.000Z",
				to: "2001-01-01T00:00:00.000Z",
			});
			expect(past.orders).toEqual([]);
			expect(past.total).toBe(0);
		});

		// ── getOrder ──────────────────────────────────────────────────────

		test("the order detail leaf carries EVERY field, with the transitions taken from the state machine", async () => {
			await tier.arrange.order({
				orderId: "adm-o-detail",
				buyerRef: "detail@example.test",
				sku: "ADM-O-DETAIL",
				title: "Detail",
				unitPrice: { amount: 2500, currency: "USD" },
				quantity: 2,
			});

			const read = await orders.getOrder("adm-o-detail");
			expect(read).toEqual({
				order: {
					id: "adm-o-detail",
					orderNumber: "#ADM-O",
					state: "pending",
					currency: "USD",
					paymentMethod: "stripe",
					// ADR-0044: the method's settlement, read off the domain's one table.
					settlement: "gateway",
					buyerRef: "detail@example.test",
					customerId: null,
					holdExpiresAt: "2099-01-01T00:00:00.000Z",
					createdAt: expect.any(String) as unknown as string,
					// ADR-0044 §6 (B-N6): only an awaiting-payment COD order auto-cancels.
					autoCancelAt: null,
					reconciliationFlag: null,
					reconciliationResolution: null,
					fulfillment: null,
					cancellation: null,
					// ADR-0009: the immutable checkout SNAPSHOT, null for this digital
					// order — and never the customer's mutable profile book, which lives
					// on the customer-context panel.
					shippingAddress: null,
					totals: {
						currency: "USD",
						subtotalCents: 5000,
						discountCents: 0,
						shippingCents: 0,
						taxCents: 0,
						totalCents: 5000,
						appliedCouponCode: null,
						shippingZoneId: null,
					},
					// The line is the PURCHASE-TIME snapshot: price and title frozen.
					lines: [
						{
							sku: "ADM-O-DETAIL",
							title: "Detail",
							unitPriceCents: 2500,
							currency: "USD",
							quantity: 2,
							fulfillmentKind: "digital",
						},
					],
					returns: [],
					returnable: [
						{
							sku: "ADM-O-DETAIL",
							title: "Detail",
							quantity: 2,
							returnable: 2,
							fulfillmentKind: "digital",
							refundCents: 5000,
						},
					],
				},
				// DERIVED, never re-listed: the domain's `adminNextStates` — the state
				// machine's row for `pending` MINUS `paid` (only the payment provider's
				// confirmation settles an order, QA T1-3) and MINUS a bare `cancelled`
				// (Cancel order is the one way to cancel, QA T1-4).
				allowedTransitions: ["expired"],
			});

			// An id that never existed is a "not found" state, not an error banner.
			expect(await orders.getOrder("adm-o-missing")).toBeNull();
		});

		// ── transitionOrder ───────────────────────────────────────────────

		test("a legal transition moves the order, its replay is a no-op, and an illegal one conflicts", async () => {
			await tier.arrange.order({ orderId: "adm-o-trans", buyerRef: "trans@example.test" });
			await tier.arrange.settle("adm-o-trans");

			expect(
				await orders.transitionOrder("adm-o-trans", "processing", {
					idempotencyKey: "adm-o-trans-1",
				}),
			).toEqual({ ok: true, transitioned: true, email: NO_EMAIL_PROVIDER });
			// THE REPLAY, under the same key: already there, so nothing moved — and the
			// surface says so rather than reporting a second transition.
			expect(
				await orders.transitionOrder("adm-o-trans", "processing", {
					idempotencyKey: "adm-o-trans-1",
				}),
			).toEqual({ ok: true, transitioned: false });

			// `processing → pending` is not a row in the machine.
			expect(
				await orders.transitionOrder("adm-o-trans", "pending", { idempotencyKey: "adm-o-trans-2" }),
			).toEqual({ ok: false, status: 409, reason: "INVALID_TRANSITION" });
			expect(
				await orders.transitionOrder("adm-o-missing", "paid", { idempotencyKey: "adm-o-trans-3" }),
			).toEqual({ ok: false, status: 404 });
			// A state that is not a state at all is refused as a typed result, never a
			// throw — this surface renders a banner, it does not unwind into the host.
			expect(
				await orders.transitionOrder("adm-o-trans", "nonsense", {
					idempotencyKey: "adm-o-trans-4",
				}),
			).toEqual({ ok: false, status: 400 });
			// A bare cancel is refused from any state (QA T1-4): Cancel order, which
			// records why, is the one way to cancel.
			expect(
				await orders.transitionOrder("adm-o-trans", "cancelled", {
					idempotencyKey: "adm-o-trans-5",
				}),
			).toEqual({ ok: false, status: 409, reason: "USE_CANCEL" });

			// No order is marked paid by hand (QA T1-3, ADR-0026): not a card order.
			// (The no-method case — the refusal failing CLOSED — cannot be
			// arranged on this surface; the domain's orderTransitionContract pins it.)
			for (const [id, paymentMethod] of [["adm-o-trans-card", "stripe"]] as const) {
				await tier.arrange.order({ orderId: id, buyerRef: `${id}@example.test`, paymentMethod });
				expect(await orders.transitionOrder(id, "paid", { idempotencyKey: `${id}-1` })).toEqual({
					ok: false,
					status: 409,
					reason: "MANUAL_PAYMENT_NOT_ALLOWED",
				});
				expect((await orders.getOrder(id))?.order.state).toBe("pending");
			}

			const read = await orders.getOrder("adm-o-trans");
			expect(read?.order.state).toBe("processing");
			// STEERED in the domain: no bare `cancelled` from any state.
			expect(read?.allowedTransitions).toEqual(["shipped", "refunded"]);
		});

		// ── resolveReconciliation ─────────────────────────────────────────

		test("resolving a reconciliation flag that was never raised conflicts rather than clearing blind", async () => {
			await tier.arrange.order({ orderId: "adm-o-rec", buyerRef: "rec@example.test" });
			const disposition = {
				expectedFlag: "short capture",
				outcome: "written_off",
				reason: "reviewed against the provider",
				resolvedBy: "ops@example.test",
			};

			// NOT_IN_RECONCILIATION — the compare-and-clear found nothing to clear. A
			// 409 like an illegal transition, with the typed reason forwarded so the
			// console can pick its GENERIC copy.
			expect(
				await orders.resolveReconciliation("adm-o-rec", disposition, {
					idempotencyKey: "adm-o-rec-1",
				}),
			).toEqual({ ok: false, status: 409, reason: "NOT_IN_RECONCILIATION" });
			expect(
				await orders.resolveReconciliation("adm-o-missing", disposition, {
					idempotencyKey: "adm-o-rec-2",
				}),
			).toEqual({ ok: false, status: 404, reason: "ORDER_NOT_FOUND" });
			// An outcome outside the taxonomy is refused at the boundary, as a result.
			expect(
				await orders.resolveReconciliation(
					"adm-o-rec",
					{ ...disposition, outcome: "shrugged" },
					{ idempotencyKey: "adm-o-rec-3" },
				),
			).toMatchObject({ ok: false, status: 400 });
			// Nothing was recorded on the order by any of it.
			expect((await orders.getOrder("adm-o-rec"))?.order.reconciliationResolution).toBeNull();
		});

		// ── recordFulfillment ─────────────────────────────────────────────

		test("fulfillment cannot be recorded against an order that is not processing", async () => {
			await tier.arrange.order({ orderId: "adm-o-ful", buyerRef: "ful@example.test" });
			const shipment = {
				carrier: "UPS",
				trackingNumber: "1Z-ADM-O-FUL",
				trackingUrl: "https://tracking.example.test/1Z-ADM-O-FUL",
				recordedBy: "ops@example.test",
			};

			// Recording fulfillment IS shipping the order (`processing → shipped`), so a
			// pending one is NOT_FULFILLABLE — a 409, never a silently recorded envelope
			// on an order that never shipped.
			expect(
				await orders.recordFulfillment("adm-o-ful", shipment, { idempotencyKey: "adm-o-ful-1" }),
			).toEqual({ ok: false, status: 409, reason: "NOT_FULFILLABLE" });
			expect(
				await orders.recordFulfillment("adm-o-missing", shipment, {
					idempotencyKey: "adm-o-ful-2",
				}),
			).toEqual({ ok: false, status: 404, reason: "ORDER_NOT_FOUND" });
			// A tracking "URL" that is not one is refused as a typed result.
			expect(
				await orders.recordFulfillment(
					"adm-o-ful",
					{ ...shipment, trackingUrl: "ask the driver" },
					{ idempotencyKey: "adm-o-ful-3" },
				),
			).toMatchObject({ ok: false, status: 400 });
			expect((await orders.getOrder("adm-o-ful"))?.order.fulfillment).toBeNull();
		});

		// ── cancelOrder ───────────────────────────────────────────────────

		test("cancelling records the reason envelope AND drives the state flip, and cancelling again is a no-op", async () => {
			await tier.arrange.order({ orderId: "adm-o-cancel", buyerRef: "cancel@example.test" });
			const cancellation = {
				reason: "customer_request",
				detail: "changed their mind",
				cancelledBy: "ops@example.test",
			};

			expect(
				await orders.cancelOrder("adm-o-cancel", cancellation, {
					idempotencyKey: "adm-o-cancel-1",
				}),
			).toEqual({
				ok: true,
				cancelled: true,
				refund: null,
				restockedUnits: 0,
				restockSkipped: [],
				email: NO_EMAIL_PROVIDER,
			});

			const read = await orders.getOrder("adm-o-cancel");
			expect(read?.order.state).toBe("cancelled");
			expect(read?.order.cancellation).toEqual({
				reason: "customer_request",
				detail: "changed their mind",
				cancelledBy: "ops@example.test",
				cancelledAt: expect.any(String) as unknown as string,
				// A PENDING order: nothing captured, so nothing refunded, and its held
				// stock is released by the cancel itself rather than restocked.
				refund: null,
				restocked: false,
			});
			// `cancelled` is terminal: the console renders no transition buttons.
			expect(read?.allowedTransitions).toEqual([]);

			// A SECOND cancel under a FRESH key is the benign no-op, not a failure: the
			// order is already cancelled with a reason on file.
			expect(
				await orders.cancelOrder("adm-o-cancel", cancellation, {
					idempotencyKey: "adm-o-cancel-2",
				}),
			).toEqual({
				ok: true,
				cancelled: false,
				refund: null,
				restockedUnits: 0,
				restockSkipped: [],
			});

			expect(
				await orders.cancelOrder("adm-o-missing", cancellation, {
					idempotencyKey: "adm-o-cancel-3",
				}),
			).toEqual({ ok: false, status: 404, reason: "ORDER_NOT_FOUND" });
			// A reason outside the taxonomy is refused at the boundary.
			expect(
				await orders.cancelOrder(
					"adm-o-cancel",
					{ ...cancellation, reason: "because" },
					{ idempotencyKey: "adm-o-cancel-4" },
				),
			).toMatchObject({ ok: false, status: 400 });
		});

		test("cancelling a PAID order refunds what was captured through its gateway before it cancels (T1-4)", async () => {
			await tier.arrange.order({
				orderId: "adm-o-cancel-paid",
				buyerRef: "cancel-paid@example.test",
				captured: { providerRef: "pi_cancel_paid", amountCents: 1500 },
			});
			const res = await orders.cancelOrder(
				"adm-o-cancel-paid",
				{ reason: "customer_request", cancelledBy: "ops@example.test", restock: true },
				{ idempotencyKey: "adm-o-cancel-paid-1" },
			);
			// The arranged line is digital, so there is nothing to restock.
			expect(res).toEqual({
				ok: true,
				cancelled: true,
				refund: { amountCents: 1500, currency: "USD" },
				restockedUnits: 0,
				restockSkipped: [],
				email: NO_EMAIL_PROVIDER,
			});
			const read = await orders.getOrder("adm-o-cancel-paid");
			expect(read?.order.state).toBe("cancelled");
			expect(read?.order.cancellation).toMatchObject({
				refund: { amount: 1500, currency: "USD" },
			});
			// The refund is on the ledger like any other, under the cancellation's key.
			const refunds = await orders.getRefunds("adm-o-cancel-paid");
			expect(refunds?.refunds).toHaveLength(1);
			expect(refunds?.refunds[0]).toMatchObject({
				amountCents: 1500,
				status: "recorded",
				idempotencyKey: "adm-o-cancel-paid-1:refund",
			});
			expect(refunds?.remainingCents).toBe(0);
		});

		// ── the guest's read of an order the console has acted on ─────────
		//
		// THE STAFF SIDE OF THE PUBLIC WHITELIST. The storefront slice pins the
		// TOP-LEVEL redaction on a pending order (`getPublicOrder` omits
		// `buyerRef`/`customerId`/`shippingAddress`); what it cannot reach is the
		// two sub-objects only an admin write can create. Both are TRIMMED, not
		// passed through: a guest reading their own order may see where the parcel
		// is and why it was cancelled, never who in the shop touched it, when they
		// did, or what free text they typed. The fields are ABSENT rather than
		// nulled, so a caller cannot tell "redacted" from "never there". These two
		// cases stand where the deleted service suite's public-order redaction test
		// stood; the type guards them, and this proves the composition honours it.

		test("a guest's read of a SHIPPED order trims fulfillment to carrier and tracking, never the staff witness", async () => {
			await tier.arrange.order({
				orderId: "adm-o-pubful",
				buyerRef: "pubful@example.test",
			});
			// Fulfillment IS the `processing → shipped` flip, so the order has to be
			// walked there first — a pending one is NOT_FULFILLABLE.
			await tier.arrange.settle("adm-o-pubful");
			expect(
				await orders.transitionOrder("adm-o-pubful", "processing", {
					idempotencyKey: "adm-o-pubful-t2",
				}),
			).toEqual({ ok: true, transitioned: true, email: NO_EMAIL_PROVIDER });
			expect(
				await orders.recordFulfillment(
					"adm-o-pubful",
					{
						carrier: "UPS",
						trackingNumber: "1Z-ADM-O-PUBFUL",
						trackingUrl: "https://tracking.example.test/1Z-ADM-O-PUBFUL",
						recordedBy: "ops@example.test",
					},
					{ idempotencyKey: "adm-o-pubful-f1" },
				),
			).toMatchObject({ ok: true });

			const read = await storefront.getPublicOrder("adm-o-pubful");
			expect(read.ok).toBe(true);
			if (!read.ok) throw new Error("unreachable");
			const fulfillment = read.order.fulfillment;
			expect(fulfillment).toMatchObject({
				carrier: "UPS",
				trackingNumber: "1Z-ADM-O-PUBFUL",
				trackingUrl: "https://tracking.example.test/1Z-ADM-O-PUBFUL",
			});
			expect(typeof fulfillment?.shippedAt).toBe("string");
			for (const field of ["recordedBy", "recordedAt"]) {
				expect(fulfillment, `${field} must not reach a guest`).not.toHaveProperty(field);
			}
			// And the top-level whitelist still holds on an order that has moved.
			for (const field of [
				"buyerRef",
				"customerId",
				"shippingAddress",
				"reconciliationFlag",
				"reconciliationResolution",
			]) {
				expect(read.order, `${field} must not reach a guest`).not.toHaveProperty(field);
			}
			// The console's own read is the UNTRIMMED one — the trim is the public
			// projection's, not a field the write failed to record.
			expect((await orders.getOrder("adm-o-pubful"))?.order.fulfillment).toMatchObject({
				recordedBy: "ops@example.test",
			});
		});

		test("a guest's read of a CANCELLED order keeps the reason and drops the detail and the canceller", async () => {
			await tier.arrange.order({ orderId: "adm-o-pubcan", buyerRef: "pubcan@example.test" });
			expect(
				await orders.cancelOrder(
					"adm-o-pubcan",
					{
						reason: "customer_request",
						detail: "buyer called to cancel",
						cancelledBy: "ops@example.test",
					},
					{ idempotencyKey: "adm-o-pubcan-1" },
				),
			).toEqual({
				ok: true,
				cancelled: true,
				refund: null,
				restockedUnits: 0,
				restockSkipped: [],
				email: NO_EMAIL_PROVIDER,
			});

			const read = await storefront.getPublicOrder("adm-o-pubcan");
			expect(read.ok).toBe(true);
			if (!read.ok) throw new Error("unreachable");
			const cancellation = read.order.cancellation;
			expect(cancellation).toMatchObject({ reason: "customer_request" });
			expect(typeof cancellation?.cancelledAt).toBe("string");
			for (const field of ["detail", "cancelledBy"]) {
				expect(cancellation, `${field} must not reach a guest`).not.toHaveProperty(field);
			}
			// Recorded in full on the console side, so the absence above is the trim.
			expect((await orders.getOrder("adm-o-pubcan"))?.order.cancellation).toMatchObject({
				detail: "buyer called to cancel",
				cancelledBy: "ops@example.test",
			});
		});

		// ── getCustomerContext ────────────────────────────────────────────

		test("the customer-context panel reads a GUEST order honestly: no account, no book, no sessions", async () => {
			await tier.arrange.order({ orderId: "adm-o-ctx-1", buyerRef: "ctx@example.test" });
			await tier.arrange.order({ orderId: "adm-o-ctx-2", buyerRef: "ctx@example.test" });

			const context = await orders.getCustomerContext("adm-o-ctx-1");
			expect(context?.identity).toEqual({
				customerId: null,
				buyerRef: "ctx@example.test",
				email: null,
				displayName: null,
				emailVerifiedAt: null,
				// No account exists for this email yet — a login would claim both orders.
				linkage: "guest",
			});
			expect(context?.addresses).toEqual([]);
			// TOKEN-FREE, always: no session was ever minted for this buyer, and this
			// surface would not carry a token or a hash if one had been.
			expect(context?.sessions).toEqual([]);
			// The aggregates run on the UNION customer key, so they are the same from
			// either of this person's orders — and `recentOrders` excludes the one being
			// viewed.
			expect(context?.orderCount).toBe(2);
			expect(context?.recentOrders.map((o) => o.id)).toEqual(["adm-o-ctx-2"]);

			expect(await orders.getCustomerContext("adm-o-missing")).toBeNull();
		});

		// ── getTimeline + notes ───────────────────────────────────────────

		test("the timeline starts at `created`, says its state history is unaudited, and then merges both", async () => {
			await tier.arrange.order({
				orderId: "adm-o-tl",
				buyerRef: "tl@example.test",
			});

			expect(await orders.getTimeline("adm-o-tl")).toEqual({
				orderId: "adm-o-tl",
				// A fresh order has transitioned zero times, so there is no audited
				// state-change history to speak of — said out loud rather than implied by
				// an empty list.
				stateChangesAudited: false,
				entries: [{ kind: "created", at: expect.any(String) as unknown as string }],
			});

			expect(
				await orders.addNote(
					"adm-o-tl",
					{ author: "ops@example.test", body: "called the buyer" },
					{ idempotencyKey: "adm-o-tl-note" },
				),
			).toMatchObject({ ok: true, appended: true });
			await tier.arrange.settle("adm-o-tl");

			const after = await orders.getTimeline("adm-o-tl");
			expect(after?.stateChangesAudited).toBe(true);
			expect(after?.entries.map((e) => e.kind)).toEqual(
				expect.arrayContaining(["created", "note", "state_change"]),
			);
			expect(after?.entries.find((e) => e.kind === "note")).toMatchObject({
				author: "ops@example.test",
				body: "called the buyer",
			});
			expect(after?.entries.find((e) => e.kind === "state_change")).toMatchObject({
				fromState: "pending",
				toState: "paid",
			});

			expect(await orders.getTimeline("adm-o-missing")).toBeNull();
		});

		test("a note, refund reason or fulfilment carrier holding a lone surrogate or NUL is refused (review R3-B X1)", async () => {
			await tier.arrange.order({ orderId: "adm-o-wf", buyerRef: "wf@example.test" });
			for (const [i, poison] of ["\uD800", "\uDC00", "\u0000"].entries()) {
				expect(
					await orders.addNote(
						"adm-o-wf",
						{ author: "ops@example.test", body: `called${poison}` },
						{ idempotencyKey: `adm-o-wf-note-${String(i)}` },
					),
				).toMatchObject({ ok: false, status: 400 });
				expect(
					await orders.recordFulfillment(
						"adm-o-wf",
						{ carrier: `DHL${poison}`, trackingNumber: "1Z", recordedBy: "ops@example.test" },
						{ idempotencyKey: `adm-o-wf-ful-${String(i)}` },
					),
				).toMatchObject({ ok: false, status: 400 });
			}
			expect(await orders.listNotes("adm-o-wf")).toEqual([]);
		});

		test("notes are append-only, dedupe on their key, and must hang off a real order", async () => {
			await tier.arrange.order({ orderId: "adm-o-note", buyerRef: "note@example.test" });
			expect(await orders.listNotes("adm-o-note")).toEqual([]);

			const first = await orders.addNote(
				"adm-o-note",
				{ author: "ops@example.test", body: "first" },
				{ idempotencyKey: "adm-o-note-1" },
			);
			if (!first.ok) throw new Error("the first note was refused");
			expect(first.appended).toBe(true);
			expect(first.note).toEqual({
				id: expect.any(String) as unknown as string,
				orderId: "adm-o-note",
				author: "ops@example.test",
				body: "first",
				createdAt: expect.any(String) as unknown as string,
			});

			// THE REPLAY hands back the stored note rather than appending a second one —
			// a double-submit must not double the record.
			const replay = await orders.addNote(
				"adm-o-note",
				{ author: "ops@example.test", body: "first" },
				{ idempotencyKey: "adm-o-note-1" },
			);
			expect(replay).toMatchObject({ ok: true, appended: false });
			expect(await orders.listNotes("adm-o-note")).toHaveLength(1);

			expect(
				await orders.addNote(
					"adm-o-missing",
					{ author: "ops@example.test", body: "orphan" },
					{ idempotencyKey: "adm-o-note-2" },
				),
			).toEqual({ ok: false, status: 404 });
			// A blank body is refused: an empty annotation is not an annotation.
			expect(
				await orders.addNote(
					"adm-o-note",
					{ author: "ops@example.test", body: "   " },
					{ idempotencyKey: "adm-o-note-3" },
				),
			).toEqual({ ok: false, status: 400 });
			expect(await orders.listNotes("adm-o-note")).toHaveLength(1);
			// An order with no notes — including one that does not exist — is an empty
			// list, never a failure.
			expect(await orders.listNotes("adm-o-missing")).toEqual([]);
		});

		// ── getRefunds + refundOrder (ADR-0008) ───────────────────────────

		test("the refunds summary is zeroed and HONEST on an order that captured nothing", async () => {
			await tier.arrange.order({ orderId: "adm-o-ref", buyerRef: "ref@example.test" });

			// The ceiling is `min(Σ captured, frozen total)` and nothing was captured,
			// so it is zero even though the order's frozen total is not — the watermark
			// the refund action reads must never be the total by default.
			expect(await orders.getRefunds("adm-o-ref")).toEqual({
				refunds: [],
				currency: "USD",
				capturedTotalCents: 0,
				refundedTotalCents: 0,
				finalizedTotalCents: 0,
				ceilingCents: 0,
				remainingCents: 0,
				paymentMethod: "stripe",
				// ADR-0044: the method's settlement, read off the domain's one table.
				settlement: "gateway",
				// The gateway's HONEST capability: a tier that composes a Stripe gateway
				// answers `true`, because Stripe genuinely supports refunds; a tier with
				// no gateway composed answers `false`. The panel reads this to decide
				// between a provider button and "record a manual refund" (ADR-0008), and
				// neither state is faked here.
				refundable: tier.payments !== undefined,
				// Nothing was captured, so no provider can be asked for the rest later.
				providerCaptured: false,
			});

			expect(await orders.getRefunds("adm-o-missing")).toBeNull();
		});

		test("a refund carries a REQUIRED idempotency key and cannot name an order that does not exist", async () => {
			await tier.arrange.order({ orderId: "adm-o-refx", buyerRef: "refx@example.test" });
			const refund = { amountCents: 500, currency: "USD", refundedBy: "ops@example.test" };

			// A refund is ADDITIVE, so there is no safe content-derived fallback key:
			// two deliberate refunds must not collapse into one.
			expect(await orders.refundOrder("adm-o-refx", refund, { idempotencyKey: "" })).toEqual({
				ok: false,
				status: 400,
				reason: "MISSING_IDEMPOTENCY_KEY",
			});
			expect(
				await orders.refundOrder("adm-o-missing", refund, { idempotencyKey: "adm-o-refx-1" }),
			).toEqual({ ok: false, status: 404, reason: "ORDER_NOT_FOUND" });
			// Money is an integer minor amount; zero is not a refund.
			expect(
				await orders.refundOrder(
					"adm-o-refx",
					{ ...refund, amountCents: 0 },
					{ idempotencyKey: "adm-o-refx-2" },
				),
			).toMatchObject({ ok: false, status: 400 });
			expect((await orders.getRefunds("adm-o-refx"))?.refunds).toEqual([]);
		});

		test("a refund against an order that captured nothing is refused, and the ledger stays empty", async () => {
			await tier.arrange.order({ orderId: "adm-o-ref409", buyerRef: "ref409@example.test" });

			const res = await orders.refundOrder(
				"adm-o-ref409",
				{ amountCents: 500, currency: "USD", refundedBy: "ops@example.test" },
				{ idempotencyKey: "adm-o-ref409-1" },
			);
			// A CONFLICT on both tiers — the request is well-formed and the order is
			// real; what is missing is the money. The two tiers name a different reason
			// for it, and the gated pair below pins each; what they OWE alike is the
			// status and an untouched ledger.
			expect(res).toMatchObject({ ok: false, status: 409 });
			expect(await orders.getRefunds("adm-o-ref409")).toMatchObject({
				refunds: [],
				refundedTotalCents: 0,
				remainingCents: 0,
			});
		});

		test.skipIf(tier.payments === undefined)(
			"(gateways composed) that refusal is NO_CAPTURED_PAYMENT: there is nothing captured to refund against",
			async () => {
				await tier.arrange.order({ orderId: "adm-o-refc", buyerRef: "refc@example.test" });
				expect(
					await orders.refundOrder(
						"adm-o-refc",
						{ amountCents: 500, currency: "USD", refundedBy: "ops@example.test" },
						{ idempotencyKey: "adm-o-refc-1" },
					),
				).toEqual({ ok: false, status: 409, reason: "NO_CAPTURED_PAYMENT" });
			},
		);

		test.skipIf(tier.payments !== undefined)(
			"(no gateway composed) that refusal names the missing GATEWAY, not the ceiling",
			async () => {
				await tier.arrange.order({ orderId: "adm-o-refg", buyerRef: "refg@example.test" });
				expect(
					await orders.refundOrder(
						"adm-o-refg",
						{ amountCents: 500, currency: "USD", refundedBy: "ops@example.test" },
						{ idempotencyKey: "adm-o-refg-1" },
					),
				).toEqual({ ok: false, status: 409, reason: "REFUND_GATEWAY_UNAVAILABLE" });
			},
		);

		/** The refund calls a provider received under ONE idempotency key. */
		function providerCallsFor(idempotencyKey: string): readonly ProviderRefundCall[] {
			const payments = tier.payments;
			if (payments === undefined) throw new Error("unreachable: gated on tier.payments");
			return payments.providerRefundCalls().filter((c) => c.idempotencyKey === idempotencyKey);
		}

		test.skipIf(tier.payments === undefined)(
			"(gateways composed) a refund past a SHORT capture is refused REFUND_EXCEEDS_CAPTURED before any provider call",
			async () => {
				// $10.00 captured against a $15.00 total: the ceiling is min(1000, 1500),
				// so it binds at what was CAPTURED, not at the order total.
				await tier.arrange.order({
					orderId: "adm-o-refshort",
					buyerRef: "refshort@example.test",
					captured: { amountCents: 1000, providerRef: "pi_adm_o_refshort" },
				});
				expect(await orders.getRefunds("adm-o-refshort")).toMatchObject({
					capturedTotalCents: 1000,
					ceilingCents: 1000,
					remainingCents: 1000,
					refundable: true,
				});

				expect(
					await orders.refundOrder(
						"adm-o-refshort",
						{ amountCents: 1200, currency: "USD", refundedBy: "ops@example.test" },
						{ idempotencyKey: "adm-o-refshort-1" },
					),
				).toEqual({ ok: false, status: 409, reason: "REFUND_EXCEEDS_CAPTURED" });
				// Refused at RESERVATION, so no money was ever asked of the provider and
				// no row — not even a voided one — is on the ledger.
				expect(providerCallsFor("adm-o-refshort-1")).toEqual([]);
				expect(await orders.getRefunds("adm-o-refshort")).toMatchObject({
					refunds: [],
					refundedTotalCents: 0,
					remainingCents: 1000,
				});
			},
		);

		test.skipIf(tier.payments === undefined)(
			"(gateways composed) a refund within the ceiling calls the provider EXACTLY ONCE with its key, and the ledger records it",
			async () => {
				const method = tier.payments?.method ?? "stripe";
				await tier.arrange.order({
					orderId: "adm-o-refok",
					buyerRef: "refok@example.test",
					paymentMethod: method,
					captured: { amountCents: 1500, providerRef: "pi_adm_o_refok" },
				});

				expect(
					await orders.refundOrder(
						"adm-o-refok",
						{
							amountCents: 500,
							currency: "USD",
							reason: "damaged",
							refundedBy: "ops@example.test",
						},
						{ idempotencyKey: "adm-o-refok-1" },
					),
				).toEqual({
					ok: true,
					recorded: true,
					duplicate: false,
					fullyRefunded: false,
					email: NO_EMAIL_PROVIDER,
				});
				// The PROVIDER's view: one call, against the captured PaymentIntent, for
				// the amount asked, carrying the command's key as its own idempotency key.
				expect(providerCallsFor("adm-o-refok-1")).toEqual([
					{
						gateway: method,
						orderId: "adm-o-refok",
						providerRef: "pi_adm_o_refok",
						amountCents: 500,
						currency: "USD",
						idempotencyKey: "adm-o-refok-1",
					},
				]);
				const after = await orders.getRefunds("adm-o-refok");
				expect(after).toMatchObject({ refundedTotalCents: 500, remainingCents: 1000 });
				expect(after?.refunds).toHaveLength(1);
				expect(after?.refunds[0]).toMatchObject({
					orderId: "adm-o-refok",
					amountCents: 500,
					currency: "USD",
					kind: "gateway",
					gateway: method,
					status: "recorded",
					reason: "damaged",
					refundedBy: "ops@example.test",
				});
				// A gateway refund carries the provider's own refund id — the proof money
				// moved, which a manual row never has.
				expect(typeof after?.refunds[0]?.refundRef).toBe("string");

				// The REST of the ceiling, under a new key, refunds the order fully.
				expect(
					await orders.refundOrder(
						"adm-o-refok",
						{ amountCents: 1000, currency: "USD", refundedBy: "ops@example.test" },
						{ idempotencyKey: "adm-o-refok-2" },
					),
				).toEqual({
					ok: true,
					recorded: true,
					duplicate: false,
					fullyRefunded: true,
					email: NO_EMAIL_PROVIDER,
				});
				expect(providerCallsFor("adm-o-refok-2")).toHaveLength(1);
				expect(await orders.getRefunds("adm-o-refok")).toMatchObject({
					refundedTotalCents: 1500,
					remainingCents: 0,
				});
				expect((await orders.getOrder("adm-o-refok"))?.order.state).toBe("refunded");
			},
		);

		test.skipIf(tier.payments === undefined)(
			"(gateways composed) a replayed refund key records nothing new and makes NO second provider call",
			async () => {
				await tier.arrange.order({
					orderId: "adm-o-refrep",
					buyerRef: "refrep@example.test",
					paymentMethod: tier.payments?.method ?? "stripe",
					captured: { amountCents: 1500, providerRef: "pi_adm_o_refrep" },
				});
				const refund = { amountCents: 700, currency: "USD", refundedBy: "ops@example.test" };
				expect(
					await orders.refundOrder("adm-o-refrep", refund, { idempotencyKey: "adm-o-refrep-1" }),
				).toEqual({
					ok: true,
					recorded: true,
					duplicate: false,
					fullyRefunded: false,
					email: NO_EMAIL_PROVIDER,
				});

				// THE DOUBLE-SUBMIT: same key, same refund. The ledger answers it — the
				// provider is never asked twice, so money cannot move twice.
				expect(
					await orders.refundOrder("adm-o-refrep", refund, { idempotencyKey: "adm-o-refrep-1" }),
				).toEqual({ ok: true, recorded: false, duplicate: true, fullyRefunded: false });
				expect(providerCallsFor("adm-o-refrep-1")).toHaveLength(1);
				expect(await orders.getRefunds("adm-o-refrep")).toMatchObject({
					refundedTotalCents: 700,
					remainingCents: 800,
				});
				expect((await orders.getRefunds("adm-o-refrep"))?.refunds).toHaveLength(1);
			},
		);

		test.skipIf(tier.payments?.setRefundable === undefined)(
			"(non-refundable gateway composed) a MANUAL refund is recorded without any provider call (SKIPPED where the tier composes no such gateway)",
			async () => {
				const method = tier.payments?.method ?? "stripe";
				// Stripe with no secret key declares `refundable: false`: the same gateway,
				// flipped for this case only.
				tier.payments?.setRefundable?.(false);
				try {
					await tier.arrange.order({
						orderId: "adm-o-refman",
						buyerRef: "refman@example.test",
						paymentMethod: method,
						captured: { amountCents: 1500, providerRef: "pi_adm_o_refman" },
					});
					// The gateway's HONEST capability: it cannot move money back, so the panel
					// offers "record a manual refund" — and recording one must still work.
					expect(await orders.getRefunds("adm-o-refman")).toMatchObject({
						paymentMethod: method,
						refundable: false,
						remainingCents: 1500,
					});

					expect(
						await orders.refundOrder(
							"adm-o-refman",
							{ amountCents: 1500, currency: "USD", refundedBy: "ops@example.test" },
							{ idempotencyKey: "adm-o-refman-1" },
						),
					).toEqual({
						ok: true,
						recorded: true,
						duplicate: false,
						fullyRefunded: true,
						email: NO_EMAIL_PROVIDER,
					});
					expect(providerCallsFor("adm-o-refman-1")).toEqual([]);
					const after = await orders.getRefunds("adm-o-refman");
					expect(after?.refunds).toHaveLength(1);
					expect(after?.refunds[0]).toMatchObject({
						kind: "manual",
						gateway: method,
						status: "recorded",
						refundRef: null,
						amountCents: 1500,
					});
					expect(after).toMatchObject({ refundedTotalCents: 1500, remainingCents: 0 });
				} finally {
					tier.payments?.setRefundable?.(true);
				}
			},
		);

		// ── listProducts + getProduct ─────────────────────────────────────

		test("a listed row and the detail leaf carry EVERY field, with on-hand never folded", async () => {
			await seed({
				productId: "adm-p-shape",
				sku: "ADM-SHAPE",
				title: "Shape",
				price: { amount: 2599, currency: "USD" },
				onHand: 7,
			});
			// A SECOND product with no stock figure of its own — which seeds a row at
			// zero, so this is the `0` half of the pair `onHand` must keep apart.
			await seed({ productId: "adm-p-zero", sku: "ADM-ZERO", title: "Zero" });

			const page = await client.listProducts({ search: "ADM-SHAPE" });
			expect(page.total).toBe(1);
			expect(page.nextCursor).toBeNull();
			// `toEqual` against a written-out object, deliberately: it fails on a
			// MISSING key as loudly as on a wrong value, which is the only way a
			// narrowed projection is caught here — the console's own types are
			// structural mirrors and would not notice.
			expect(page.products[0]).toEqual({
				productId: "adm-p-shape",
				sku: "ADM-SHAPE",
				title: "Shape",
				priceCents: 2599,
				currency: "USD",
				productKind: expect.any(String) as unknown as string,
				active: expect.any(Boolean) as unknown as boolean,
				onHand: 7,
				deletedAt: null,
				createdAt: expect.any(String) as unknown as string,
			});

			const detail = await client.getProduct("adm-p-shape");
			expect(detail).toEqual({
				productId: "adm-p-shape",
				sku: "ADM-SHAPE",
				title: "Shape",
				titleRejection: null,
				priceCents: 2599,
				currency: "USD",
				taxClass: null,
				taxStatus: "taxable",
				compareAtCents: null,
				compareAtCurrency: null,
				unitCostCents: null,
				unitCostCurrency: null,
				inventoryPolicy: expect.any(String) as unknown as string,
				weightGrams: null,
				lengthMm: null,
				widthMm: null,
				heightMm: null,
				productKind: expect.any(String) as unknown as string,
				downloadAsset: null,
				active: expect.any(Boolean) as unknown as boolean,
				deletedAt: null,
				onHand: 7,
				createdAt: expect.any(String) as unknown as string,
				updatedAt: expect.any(String) as unknown as string,
			});

			// A KNOWN ZERO IS A ZERO. `null` here would say "unknown" about a sku that
			// has an inventory row, which is the fold this field exists to prevent.
			const zero = await client.getProduct("adm-p-zero");
			expect(zero?.onHand).toBe(0);
		});

		test("getProduct: an id that never existed is null, not an error", async () => {
			expect(await client.getProduct("adm-p-missing")).toBeNull();
		});

		test("getProductSummaries: the asked ids in the asked order, unknown ids left out, zero kept as zero", async () => {
			await seed({
				productId: "adm-sum-priced",
				sku: "ADM-SUM-PRICED",
				title: "Priced",
				price: { amount: 2599, currency: "USD" },
				onHand: 7,
			});
			await seed({ productId: "adm-sum-zero", sku: "ADM-SUM-ZERO", title: "Zero" });
			// Written out in full for the same reason as the detail above: a
			// narrowed projection must fail on the missing key.
			const summaries = await client.getProductSummaries([
				"adm-sum-zero",
				"adm-sum-missing",
				"adm-sum-priced",
			]);
			expect(summaries).toEqual([
				expect.objectContaining({ productId: "adm-sum-zero", onHand: 0 }),
				{
					productId: "adm-sum-priced",
					sku: "ADM-SUM-PRICED",
					priceCents: 2599,
					currency: "USD",
					compareAtCents: null,
					onHand: 7,
					deletedAt: null,
				},
			]);
		});

		test("a soft-deleted product reads back as a tombstone, lists only under deleted, and takes no stock movement", async () => {
			await seed({
				productId: "adm-del-1",
				sku: "ADM-DEL-1",
				title: "adm-del-fixture",
				onHand: 9,
			});
			// Soft-deleted through the STOREFRONT surface, the only writer of this
			// state — the admin surface can read a tombstone and never mint one.
			await storefront.softDeleteProductCommerce("adm-del-1", "adm-del-1-delete");

			// A TOMBSTONE IS A READ, NOT A 404. `deletedAt` is the field the console
			// renders the archived badge from, so a tier that folded it to `null` — or
			// answered `null` for the whole row — would take the badge with it.
			const detail = await client.getProduct("adm-del-1");
			expect(detail).not.toBeNull();
			expect(detail?.deletedAt).not.toBeNull();
			expect(detail?.active).toBe(false);
			expect(detail?.sku).toBe("ADM-DEL-1"); // commercial data preserved, not wiped

			// THE TOMBSTONE AXIS IS EITHER/OR. The default page is the live catalog
			// and excludes it; `deleted: true` is the archive view and is the only
			// place it appears.
			const live = await client.listProducts({ search: "adm-del-fixture" });
			expect(live.products.map((p) => p.productId)).toEqual([]);
			const archived = await client.listProducts({ search: "adm-del-fixture", deleted: true });
			expect(archived.products.map((p) => p.productId)).toEqual(["adm-del-1"]);
			expect(archived.products[0]?.deletedAt).not.toBeNull();

			// AND A DELETED ROW TAKES NO MOVEMENT, either way. The sku still exists and
			// its inventory row still holds nine units, so nothing but an explicit
			// tombstone check stands between an operator and a restock against a
			// product that is not for sale. `not_found` rather than a typed refusal of
			// its own: to this surface an archived product is not there.
			expect(await client.restock("adm-del-1", 1, "adm-del-1-restock")).toEqual({
				ok: false,
				reason: "not_found",
			});
			expect(await client.removeStock("adm-del-1", 1, "adm-del-1-remove")).toEqual({
				ok: false,
				reason: "not_found",
			});
			// The refusals moved nothing.
			const after = await client.listProducts({ search: "adm-del-fixture", deleted: true });
			expect(after.products[0]).toMatchObject({ onHand: 9 });
		});

		test("search matches a sku exactly and a title by substring, case-insensitively", async () => {
			await seed({ productId: "adm-s-1", sku: "ADM-SEARCH-ALPHA", title: "Winter Parka" });
			await seed({ productId: "adm-s-2", sku: "ADM-SEARCH-BETA", title: "Summer Hat" });

			// THE SKU ARM IS EXACT, and lower-cased on the way in to prove the match
			// is case-insensitive rather than literal.
			const bySku = await client.listProducts({ search: "adm-search-alpha" });
			expect(bySku.products.map((p) => p.productId)).toEqual(["adm-s-1"]);

			// THE TITLE ARM IS A SUBSTRING — an interior fragment, not a prefix, so a
			// tier that could only match prefixes would fail here rather than pass by
			// accident. Both adapters implement the same predicate; there is no
			// prefix/substring divergence on this surface.
			const byTitle = await client.listProducts({ search: "arka" });
			expect(byTitle.products.map((p) => p.productId)).toEqual(["adm-s-1"]);

			// A partial sku is NOT a sku match, and matches no title either.
			expect((await client.listProducts({ search: "adm-search" })).products).toEqual([]);
		});

		test("lowStockThreshold keeps only the rows at or under it, and counts only those", async () => {
			await seed({ productId: "adm-l-low", sku: "ADM-LOW", title: "adm-low-fixture", onHand: 1 });
			await seed({ productId: "adm-l-ok", sku: "ADM-OK", title: "adm-low-fixture", onHand: 50 });

			const page = await client.listProducts({ search: "adm-low-fixture", lowStockThreshold: 5 });
			expect(page.products.map((p) => p.productId)).toEqual(["adm-l-low"]);
			// The count describes the SAME predicate as the page — a total that
			// counted the unfiltered catalog would caption one row as two.
			expect(page.total).toBe(1);
		});

		test("paging walks the whole filtered set once, and the last page names no cursor", async () => {
			for (const n of [1, 2, 3]) {
				await seed({
					productId: `adm-pg-${String(n)}`,
					sku: `ADM-PG-${String(n)}`,
					title: "adm-pg",
				});
			}

			const seen: string[] = [];
			let cursor: string | null = null;
			for (let page = 0; page < 5; page++) {
				const result: ProductsListResultShape = await client.listProducts(
					{ search: "adm-pg" },
					{ limit: 2, ...(cursor === null ? {} : { cursor }) },
				);
				expect(result.cursorRejected).toBeUndefined();
				expect(result.total).toBe(3);
				seen.push(...result.products.map((p) => p.productId));
				cursor = result.nextCursor;
				if (cursor === null) break;
			}
			expect(cursor).toBeNull();
			// EVERY ROW ONCE: sorted because the page order is the store's, and what
			// is under test here is that paging neither repeats nor drops a row.
			expect(seen.toSorted()).toEqual(["adm-pg-1", "adm-pg-2", "adm-pg-3"]);
		});

		test("an undecodable cursor yields page one, flagged — never an error and never a silent reset", async () => {
			await seed({ productId: "adm-c-1", sku: "ADM-C-1", title: "adm-cursor" });

			const result = await client.listProducts(
				{ search: "adm-cursor" },
				{ cursor: "not-a-real-cursor" },
			);
			// THE FLAG IS THE POINT. The rows come back so a console that wants a page
			// has one, and the flag is what lets it say the page is not the one asked
			// for. A tier that returned the rows without the flag would look identical
			// to a successful page.
			expect(result.cursorRejected).toBe(true);
			expect(result.products.map((p) => p.productId)).toEqual(["adm-c-1"]);
		});

		test("a cursor whose filter disagrees with the request is refused, and the REQUEST's filter wins the retry", async () => {
			await seed({ productId: "adm-d-1", sku: "ADM-D-1", title: "adm-dis-one" });
			await seed({ productId: "adm-d-2", sku: "ADM-D-2", title: "adm-dis-two" });

			// A cursor minted under one predicate…
			const first = await client.listProducts({ search: "adm-dis" }, { limit: 1 });
			expect(first.nextCursor).not.toBeNull();
			const cursor = first.nextCursor;
			if (cursor === null) throw new Error("arrange: the first page named no cursor");

			// …presented beside a DIFFERENT one. Honouring the token would answer with
			// rows from the old predicate under the new caption, which is the failure
			// this fail-closed check exists to prevent.
			const mismatched = await client.listProducts({ search: "adm-dis-two" }, { limit: 1, cursor });
			expect(mismatched.cursorRejected).toBe(true);
			expect(mismatched.products.map((p) => p.productId)).toEqual(["adm-d-2"]);
			expect(mismatched.total).toBe(1);
		});

		test("listProducts rejects a page size outside the port's bounds", async () => {
			await expectRejectedInput(client.listProducts({}, { limit: 0 }), "limit");
			await expectRejectedInput(client.listProducts({}, { limit: 1000 }), "limit");
		});

		// ── updateProduct ─────────────────────────────────────────────────

		test("an edit applies on the watermark it was loaded with, and reports the row's own", async () => {
			const watermark = await seed({
				productId: "adm-e-ok",
				sku: "ADM-E-OK",
				price: { amount: 1000, currency: "USD" },
			});

			const applied = await client.updateProduct(
				"adm-e-ok",
				{
					expectedUpdatedAt: watermark,
					price: { amount: 1250, currency: "USD" },
					compareAtPrice: { amount: 1800, currency: "USD" },
					unitCost: { amount: 400, currency: "USD" },
					weightGrams: 250,
				},
				"adm-e-ok-1",
			);
			expect(applied.ok).toBe(true);

			const read = await client.getProduct("adm-e-ok");
			// THE WATERMARK COMES BACK, and it is the row's own — the value the next
			// read reports — so a console can hold it and edit again without a reload.
			// Whether it MOVED is deliberately not asserted: the tiers stamp `updatedAt`
			// from different clocks (one frozen for the whole suite), so "it advanced"
			// is a property of the harness rather than of the port.
			expect(applied.ok && applied.updatedAt).toBe(read?.updatedAt);
			expect(read).toMatchObject({
				priceCents: 1250,
				currency: "USD",
				compareAtCents: 1800,
				compareAtCurrency: "USD",
				unitCostCents: 400,
				unitCostCurrency: "USD",
				weightGrams: 250,
			});
		});

		// ── the download file (issue #376) ─────────────────────────────────
		//
		// The descriptor rides the ordinary edit. Its SHAPE (an object of the five
		// known keys, with the right types) is this boundary's to refuse, as the
		// edit's strict body schema refuses any unknown key — a refusal with no
		// field. Its VALUE rules are the domain's, which name the sub-field.

		const DL_ULID = "01J9ZQ3V8K4M2N6P7R8S9T0VWX";

		test("an edit attaches a download file to a digital product, the detail carries it, and null is REFUSED (replace only)", async () => {
			const watermark = await seed({
				productId: "adm-dl-ok",
				sku: "ADM-DL-OK",
				price: { amount: 900, currency: "USD" },
				productKind: "digital",
			});
			const asset = {
				key: `dl/adm-dl-ok/${DL_ULID}`,
				filename: "Field Guide.pdf",
				contentType: "application/pdf",
				size: 2048,
				sha256: "ab".repeat(32),
			};
			const applied = await client.updateProduct(
				"adm-dl-ok",
				{ expectedUpdatedAt: watermark, downloadAsset: asset },
				"adm-dl-ok-1",
			);
			expect(applied.ok).toBe(true);
			const read = await client.getProduct("adm-dl-ok");
			expect(read?.downloadAsset).toEqual(asset);

			const detached = await client.updateProduct(
				"adm-dl-ok",
				{ expectedUpdatedAt: read?.updatedAt ?? "", downloadAsset: null },
				"adm-dl-ok-2",
			);
			// A file is replaced, never removed (ADR-0029 Decision 6): past buyers keep
			// what they bought.
			expect(detached).toEqual({ ok: false, reason: "invalid", field: "downloadAsset" });
			expect((await client.getProduct("adm-dl-ok"))?.downloadAsset).toEqual(asset);
		});

		test("a download file on a physical product is refused, naming the field", async () => {
			const watermark = await seed({ productId: "adm-dl-phys", sku: "ADM-DL-PHYS" });
			const result = await client.updateProduct(
				"adm-dl-phys",
				{
					expectedUpdatedAt: watermark,
					downloadAsset: {
						key: `dl/adm-dl-phys/${DL_ULID}`,
						filename: "guide.pdf",
						contentType: "application/pdf",
						size: 1,
					},
				},
				"adm-dl-phys-1",
			);
			expect(result).toEqual({ ok: false, reason: "invalid", field: "downloadAsset" });
			expect((await client.getProduct("adm-dl-phys"))?.downloadAsset).toBeNull();
		});

		test("a download file that breaks a value rule is refused, naming the sub-field", async () => {
			const watermark = await seed({
				productId: "adm-dl-rule",
				sku: "ADM-DL-RULE",
				productKind: "digital",
			});
			const good = {
				key: `dl/adm-dl-rule/${DL_ULID}`,
				filename: "guide.pdf",
				contentType: "application/pdf",
				size: 1,
			};
			const cases = [
				[{ ...good, key: `dl/another-product/${DL_ULID}` }, "downloadAsset.key"],
				[{ ...good, filename: 'guide.pdf"\r\nSet-Cookie: a=b' }, "downloadAsset.filename"],
				[{ ...good, contentType: "text/html" }, "downloadAsset.contentType"],
				[{ ...good, contentType: "image/svg+xml" }, "downloadAsset.contentType"],
				[{ ...good, size: -1 }, "downloadAsset.size"],
				[{ ...good, sha256: "XYZ" }, "downloadAsset.sha256"],
			] as const;
			for (const [downloadAsset, field] of cases) {
				expect(
					await client.updateProduct(
						"adm-dl-rule",
						{ expectedUpdatedAt: watermark, downloadAsset },
						`adm-dl-rule-${field}-${downloadAsset.contentType}`,
					),
					field,
				).toEqual({ ok: false, reason: "invalid", field });
			}
			expect((await client.getProduct("adm-dl-rule"))?.downloadAsset).toBeNull();
		});

		test("a download file of the wrong SHAPE is refused at the boundary, with no field", async () => {
			const watermark = await seed({
				productId: "adm-dl-shape",
				sku: "ADM-DL-SHAPE",
				productKind: "digital",
			});
			const good = {
				key: `dl/adm-dl-shape/${DL_ULID}`,
				filename: "guide.pdf",
				contentType: "application/pdf",
				size: 1,
			};
			// Only an UNTYPED caller can send these; the wire type stops a typed one.
			const shapes: unknown[] = [
				"dl/adm-dl-shape/x",
				[good],
				{ ...good, url: "https://elsewhere.example/file" },
				{ ...good, size: "1" },
				{ key: good.key, filename: good.filename, size: 1 },
				{ ...good, sha256: null },
			];
			for (const [i, downloadAsset] of shapes.entries()) {
				expect(
					await client.updateProduct(
						"adm-dl-shape",
						{ expectedUpdatedAt: watermark, downloadAsset } as unknown as Parameters<
							typeof client.updateProduct
						>[1],
						`adm-dl-shape-${String(i)}`,
					),
					`shape ${String(i)}`,
				).toEqual({ ok: false, reason: "invalid", field: null });
			}
			expect((await client.getProduct("adm-dl-shape"))?.downloadAsset).toBeNull();
		});

		test("a stale watermark is refused and hands back the current one", async () => {
			const watermark = await seed({
				productId: "adm-e-stale",
				sku: "ADM-E-STALE",
				price: { amount: 1000, currency: "USD" },
			});
			// A WATERMARK FROM BEFORE THE ROW EXISTED, which is what an admin who
			// loaded the form long ago is holding. Stated as a literal rather than
			// produced by editing twice, because the two tiers stamp `updatedAt` from
			// different clocks — one frozen for the whole suite — so "edit, then reuse
			// the old watermark" is only stale on a tier whose clock moves.
			const stale = await client.updateProduct(
				"adm-e-stale",
				{ expectedUpdatedAt: "2020-01-01T00:00:00.000Z", weightGrams: 20 },
				"adm-e-stale-1",
			);
			expect(stale).toMatchObject({ ok: false, reason: "stale" });
			// The CURRENT watermark travels with the refusal, so the console can offer
			// a reload that actually succeeds rather than a second guess.
			expect(stale.ok === false && stale.reason === "stale" && stale.currentUpdatedAt).toBe(
				watermark,
			);
			// And nothing was applied.
			expect((await client.getProduct("adm-e-stale"))?.weightGrams).toBeNull();
		});

		test("editing a product that does not exist is not_found, not an error", async () => {
			const result = await client.updateProduct(
				"adm-e-missing",
				{ expectedUpdatedAt: "2026-01-01T00:00:00.000Z", weightGrams: 1 },
				"adm-e-missing-1",
			);
			expect(result).toEqual({ ok: false, reason: "not_found" });
		});

		test("a price in another currency is refused as a currency mismatch, naming the one in force", async () => {
			const watermark = await seed({
				productId: "adm-e-cur",
				sku: "ADM-E-CUR",
				price: { amount: 1000, currency: "USD" },
			});
			const result = await client.updateProduct(
				"adm-e-cur",
				{ expectedUpdatedAt: watermark, price: { amount: 900, currency: "EUR" } },
				"adm-e-cur-1",
			);
			expect(result).toEqual({ ok: false, reason: "currency_mismatch", currency: "USD" });
			// The refusal changed nothing — a half-applied currency switch is the
			// outcome this refusal exists to prevent.
			expect(await client.getProduct("adm-e-cur")).toMatchObject({
				priceCents: 1000,
				currency: "USD",
			});
		});

		test("renaming a sku onto one another live product holds is refused, naming it", async () => {
			const watermark = await seed({ productId: "adm-e-sku-a", sku: "ADM-E-SKU-A" });
			await seed({ productId: "adm-e-sku-b", sku: "ADM-E-SKU-B" });

			const result = await client.updateProduct(
				"adm-e-sku-a",
				{ expectedUpdatedAt: watermark, sku: "ADM-E-SKU-B" },
				"adm-e-sku-1",
			);
			expect(result).toMatchObject({ ok: false });
			// EITHER refusal is correct and both are honest: the target sku belongs to
			// a live product AND has its own inventory row, and which guard fires first
			// is the store's business rather than the port's. What the contract pins is
			// that the rename is refused whole and names the sku involved.
			expect(result.ok === false && result.reason).toMatch(/^sku_(taken|stock_conflict)$/);
			expect(await client.getProduct("adm-e-sku-a")).toMatchObject({ sku: "ADM-E-SKU-A" });
		});

		test("renaming a sku a live cart hold is against is refused, carrying the hold count", async () => {
			const watermark = await seed({
				productId: "adm-e-held",
				sku: "ADM-E-HELD",
				title: "Held",
				price: { amount: 1500, currency: "USD" },
				onHand: 10,
			});
			// THE HOLD IS A REAL RESERVATION, taken through the storefront's own add —
			// the only writer of one. A seeded row would prove nothing about the state
			// the refusal is actually guarding.
			const cartId = await tier.arrange.cart();
			const added = await storefront.addCartLine(
				cartId,
				"ADM-E-HELD",
				"adm-e-held",
				2,
				"adm-e-held-add",
			);
			expect(added.ok).toBe(true);

			const result = await client.updateProduct(
				"adm-e-held",
				{ expectedUpdatedAt: watermark, sku: "ADM-E-HELD-NEW" },
				"adm-e-held-1",
			);
			// ITS OWN MEMBER, not `sku_taken`: the target sku is free and the operator
			// is being asked to WAIT rather than to pick another name, which is a
			// different sentence and a different next action.
			expect(result).toMatchObject({ ok: false, reason: "sku_held_stock", sku: "ADM-E-HELD" });
			// THE COUNT IS A POSITIVE INTEGER OR `null`, never `0`. It is the operand
			// the copy is composed from — "held by 1 cart" — and a `0` beside a
			// refusal caused by holds reads as "no holds", so a non-integer is
			// normalised to "some, number unknown" instead. One live hold here.
			expect(result.ok === false && result.reason === "sku_held_stock" && result.liveHolds).toBe(1);
			// Refused whole: the sku did not move, and neither did the stock.
			const after = await client.getProduct("adm-e-held");
			expect(after).toMatchObject({ sku: "ADM-E-HELD" });
			expect(after?.onHand).toBe(8);
		});

		test("a malformed edit field is refused as a typed result, never a throw", async () => {
			const watermark = await seed({ productId: "adm-e-bad", sku: "ADM-E-BAD" });

			// An empty sku and a negative dimension: both outside the edit body's
			// declared bounds. `field` is NOT asserted — one transport refuses at a
			// schema that names no field, so pinning it would fail a tier over the
			// shape of its refusal rather than over the refusal.
			for (const [n, body] of [
				{ expectedUpdatedAt: watermark, sku: "" },
				{ expectedUpdatedAt: watermark, weightGrams: -1 },
			].entries()) {
				const result = await client.updateProduct("adm-e-bad", body, `adm-e-bad-${String(n)}`);
				expect(result).toMatchObject({ ok: false, reason: "invalid" });
			}
			// A refusal at the boundary wrote nothing.
			expect(await client.getProduct("adm-e-bad")).toMatchObject({
				sku: "ADM-E-BAD",
				weightGrams: null,
			});
		});

		// ── restock / removeStock ─────────────────────────────────────────

		test("a restock adds units and reports the new count", async () => {
			await seed({ productId: "adm-r-ok", sku: "ADM-R-OK", onHand: 4 });

			expect(await client.restock("adm-r-ok", 6, "adm-r-ok-1")).toEqual({ ok: true, onHand: 10 });
			// The count the movement reported is the count the read agrees with.
			expect((await client.getProduct("adm-r-ok"))?.onHand).toBe(10);
		});

		test("a restock replays under the same key instead of adding twice", async () => {
			await seed({ productId: "adm-r-replay", sku: "ADM-R-REPLAY", onHand: 0 });

			// ADDITIVE AND THEREFORE NOT IDEMPOTENT BY NATURE: only the key makes the
			// second call a replay, which is why the key is required on this surface.
			expect(await client.restock("adm-r-replay", 5, "adm-r-replay-1")).toEqual({
				ok: true,
				onHand: 5,
			});
			// The replay SAYS it is one, so the screen never reports it as a fresh add.
			expect(await client.restock("adm-r-replay", 5, "adm-r-replay-1")).toEqual({
				ok: true,
				onHand: 5,
				replayed: true,
			});
			expect((await client.getProduct("adm-r-replay"))?.onHand).toBe(5);
		});

		test("a removal takes units off, and one larger than the stock is refused with the count", async () => {
			await seed({ productId: "adm-rm", sku: "ADM-RM", onHand: 3 });

			expect(await client.removeStock("adm-rm", 1, "adm-rm-1")).toEqual({ ok: true, onHand: 2 });
			// THE GUARDED FLOOR: the refusal carries the current count, so the operator
			// is told what is actually there rather than only that they asked for too
			// much — and stock never goes negative.
			expect(await client.removeStock("adm-rm", 99, "adm-rm-2")).toEqual({
				ok: false,
				reason: "insufficient_stock",
				onHand: 2,
			});
			expect((await client.getProduct("adm-rm"))?.onHand).toBe(2);
		});

		test("a stock movement against a product that does not exist is not_found", async () => {
			expect(await client.restock("adm-sm-missing", 1, "adm-sm-missing-1")).toEqual({
				ok: false,
				reason: "not_found",
			});
			expect(await client.removeStock("adm-sm-missing", 1, "adm-sm-missing-2")).toEqual({
				ok: false,
				reason: "not_found",
			});
		});

		test("a malformed quantity or a missing key is refused as a typed result", async () => {
			await seed({ productId: "adm-sm-bad", sku: "ADM-SM-BAD", onHand: 5 });

			for (const qty of [0, -1, 1.5, MAX_STOCK_MOVEMENT_QTY + 1]) {
				expect(await client.restock("adm-sm-bad", qty, "adm-sm-bad-q")).toMatchObject({
					ok: false,
					reason: "invalid",
				});
			}
			// AN EMPTY KEY IS REFUSED rather than defaulted: a movement this surface
			// cannot dedupe is one a double-submit would apply twice.
			expect(await client.restock("adm-sm-bad", 1, "")).toMatchObject({
				ok: false,
				reason: "invalid",
			});
			expect(await client.removeStock("adm-sm-bad", 0, "adm-sm-bad-r")).toMatchObject({
				ok: false,
				reason: "invalid",
			});
			// THE CEILING HOLDS ON THE REMOVAL TOO — refused as `invalid` at the
			// boundary, not as `insufficient_stock` from the store, which is what an
			// unbounded quantity would have fallen through to.
			expect(
				await client.removeStock("adm-sm-bad", MAX_STOCK_MOVEMENT_QTY + 1, "adm-sm-bad-rc"),
			).toMatchObject({ ok: false, reason: "invalid" });
			// Nothing moved.
			expect((await client.getProduct("adm-sm-bad"))?.onHand).toBe(5);
		});

		test("a movement of exactly the ceiling applies — the bound is inclusive", async () => {
			await seed({ productId: "adm-sm-cap", sku: "ADM-SM-CAP", onHand: 0 });

			expect(await client.restock("adm-sm-cap", MAX_STOCK_MOVEMENT_QTY, "adm-sm-cap-1")).toEqual({
				ok: true,
				onHand: MAX_STOCK_MOVEMENT_QTY,
			});
			expect(
				await client.removeStock("adm-sm-cap", MAX_STOCK_MOVEMENT_QTY, "adm-sm-cap-2"),
			).toEqual({ ok: true, onHand: 0 });
		});

		test("a removal pinned to a count that has moved is stale_on_hand with the live count; a current one applies", async () => {
			await seed({ productId: "adm-sm-wm", sku: "ADM-SM-WM", onHand: 7 });

			expect(await client.removeStock("adm-sm-wm", 3, "adm-sm-wm-1", 10)).toEqual({
				ok: false,
				reason: "stale_on_hand",
				onHand: 7,
			});
			expect(await client.removeStock("adm-sm-wm", 3, "adm-sm-wm-2", 7)).toEqual({
				ok: true,
				onHand: 4,
			});
			// A retry of the applied removal answers its success, although the count
			// it was pinned to (7) is no longer the count — and says it is a replay.
			expect(await client.removeStock("adm-sm-wm", 3, "adm-sm-wm-2", 7)).toEqual({
				ok: true,
				onHand: 4,
				replayed: true,
			});
			for (const bad of [-1, 1.5]) {
				expect(await client.removeStock("adm-sm-wm", 1, "adm-sm-wm-bad", bad)).toMatchObject({
					ok: false,
					reason: "invalid",
				});
			}
			// A restock is never pinned: it applies whatever the count is.
			expect(await client.restock("adm-sm-wm", 6, "adm-sm-wm-3")).toEqual({ ok: true, onHand: 10 });
			expect((await client.getProduct("adm-sm-wm"))?.onHand).toBe(10);
		});

		// ── getTaxClasses ─────────────────────────────────────────────────

		test("the tax-class registry comes back whole, id and name", async () => {
			await tier.arrange.taxClass({ id: "adm-tc-standard", name: "Standard" });
			await tier.arrange.taxClass({ id: "adm-tc-reduced", name: "Reduced" });

			const classes = await client.getTaxClasses();
			// A CONTAINS rather than an equality: the registry is store-wide and a tier
			// whose `reset()` is a documented no-op carries other slices' classes too.
			// What is under test is that the entries arrive unfiltered and unprojected.
			expect(classes).toEqual(
				expect.arrayContaining([
					{ id: "adm-tc-standard", name: "Standard" },
					{ id: "adm-tc-reduced", name: "Reduced" },
				]),
			);
		});
	});
}

/** The list result's shape, borrowed from the client the surface is `Pick`ed
 *  from — the paging loop above needs to name it to annotate its accumulator. */
type ProductsListResultShape = Awaited<ReturnType<ProductsClientSurface["listProducts"]>>;

// ── Slice 3: admin rules + reporting (INC-B10c) ───────────────────────────

/**
 * What an admin write reports about the buyer's email on this tier (QA T1-6): it is
 * built with no email API URL, so a write that enqueues the email says nothing will
 * be sent — never "emailed". The inline send itself is pinned, with a sender, in
 * `admin-order-emails-inline.test.ts`.
 */
const NO_EMAIL_PROVIDER = "unconfigured";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The top-products page bound both transports enforce (`limit` is
 *  `int().positive().max(1000)` on the wire and mirrored in-process). */
const TOP_PRODUCTS_MAX_LIMIT = 1000;

/** `MAX_HOLD_TTL_MINUTES` — one week, the domain's own ceiling. */
const MAX_HOLD_TTL_MINUTES = 10_080;

/** `int4`'s maximum: the threshold is compared against an `integer` on-hand
 *  column, so a larger one could never match anything and is refused instead. */
const MAX_LOW_STOCK_THRESHOLD = 2_147_483_647;

/** Large enough that a dialect whose `SUM(quantity)` is a BIGINT cannot be
 *  mistaken for one whose sum is a plain integer, and small enough that
 *  `quantity × 1` still fits the 32-bit money column beside it. */
const BIG_QTY = 2_000_000_000;

/**
 * A four-day window centred on `instant`.
 *
 * THE INSTANT COMES FROM THE DATA, NEVER FROM `Date.now()`, and that is the whole
 * design of these cases. Each tier stamps `created_at` from its OWN clock — one
 * is anchored at the suite's start, the other at a fixed literal in the service
 * harness — and only one tier has a clock hook at all, so there is no wall-clock
 * window both can be held to. A case therefore SEEDS first, reads back the
 * instant its own order was stamped with, and asks for the window around THAT.
 * It is self-calibrating: a harness that re-anchors its clock moves these cases
 * with it instead of silently reporting an empty window.
 *
 * Four days wide, so it is well inside the 400-day cap and no case depends on
 * which side of a bucket boundary the anchor fell.
 */
function windowAround(instant: string): { from: string; to: string } {
	const at = Date.parse(instant);
	if (Number.isNaN(at)) throw new Error(`reporting window: "${instant}" is not an instant`);
	return {
		from: new Date(at - 2 * DAY_MS).toISOString(),
		to: new Date(at + 2 * DAY_MS).toISOString(),
	};
}

/** A window BEFORE either tier's data begins, for the cases whose subject is an
 *  empty report. Both tiers' clocks are in the 2020s; nothing is seeded here. */
const EMPTY_WINDOW = { from: "2000-01-01T00:00:00.000Z", to: "2000-01-31T00:00:00.000Z" };

/** One state's count, or ZERO for a state the report omitted — an absent bucket
 *  and a zero bucket mean the same thing to a DELTA, and the report emits only
 *  the former. */
function countOf(rows: readonly { status: string; orderCount: number }[], status: string): number {
	return rows.find((row) => row.status === status)?.orderCount ?? 0;
}

export function adminRulesReportingClientContract(tier: CommerceClientTier): void {
	describe(`commerceClientContract — admin rules + reporting [${tier.name}]`, () => {
		let client: RulesClientSurface;
		// The PRODUCTS surface, held only so the tax-class delete case can point a
		// product at a class — the `in_use_by_products` refusal is the one arm on
		// this whole surface that spans two aggregates, and there is no honest way
		// to arrange it from inside the rules surface alone.
		let products: ProductsClientSurface;
		// The REPORTING + SETTINGS surface (INC-B10c-ii).
		let reporting: ReportingClientSurface;
		// The ORDERS surface, held for one reason only: `pending` is not in
		// `REVENUE_COUNTING_STATES`, so an order that `arrange.order` seeds counts
		// towards no revenue until something moves it to `paid`, and the only honest
		// way to move it is the transition the console itself performs. Writing a
		// `paid` order straight into the store behind the port's back would seed a
		// state the machine never produced.
		let orders: OrdersClientSurface;

		const makeAdminClients = assertAdminClients(tier);
		beforeAll(async () => {
			await tier.setup();
			const clients = await makeAdminClients();
			client = requireSurface(tier, clients, "rules");
			reporting = requireSurface(tier, clients, "reporting");
			orders = requireSurface(tier, clients, "orders");
			products = clients.products;
		});
		beforeEach(async () => {
			await tier.reset();
		});

		/** The window this case's own orders actually fall in — see `windowAround`
		 *  for why the anchor is read back from the data rather than computed from
		 *  the wall clock. */
		async function windowAroundOrder(orderId: string): Promise<{ from: string; to: string }> {
			const detail = await orders.getOrder(orderId);
			if (detail === null) {
				throw new Error(`reporting window: order ${orderId} is not there to anchor it`);
			}
			return windowAround(detail.order.createdAt);
		}

		// ── reporting: getRevenue ─────────────────────────────────────────
		//
		// HOW THESE CASES ISOLATE THEMSELVES, and why it is not `reset()`. One tier
		// resets its rows per case and the other's `reset()` is a documented no-op
		// over a long-lived database, so a reporting case that asserted an ABSOLUTE
		// total over the whole window would pass on one tier and drift on the other
		// as neighbouring cases seeded into it. Each case therefore carves out a
		// dimension the report already groups or keys by — its OWN CURRENCY for
		// revenue, its OWN product ids for top-products, its OWN sku prefix for
		// low-stock — or measures a DELTA across its own writes. Nothing here
		// depends on starting from an empty database.
		//
		// AND WHY THE WINDOW IS READ BACK RATHER THAN PINNED: the two tiers stamp
		// `createdAt` from different clocks and only one of them has a hook, so a
		// case seeds first and asks for the window around the instant its OWN order
		// came back with (`windowAroundOrder`). No case asserts a `bucketStart`
		// either — the bucket BOUNDARY is the store's business, and pinning it here
		// would only assert which side of UTC midnight the suite happened to run on.

		test("revenue counts only the revenue-bearing states, groups by currency, and always STATES refunds", async () => {
			// CAD is this case's isolation: every other case in both admin slices
			// seeds USD, and the report groups by currency, so the CAD rows are this
			// case's rows whatever else is in the database.
			await tier.arrange.order({
				orderId: "rep-rev-1",
				buyerRef: "rev1@example.test",
				unitPrice: { amount: 1500, currency: "CAD" },
			});
			await tier.arrange.order({
				orderId: "rep-rev-2",
				buyerRef: "rev2@example.test",
				unitPrice: { amount: 2500, currency: "CAD" },
				quantity: 2,
			});
			// LEFT PENDING ON PURPOSE. `pending` is not in the allow-list, so this
			// order's 9900 must appear in no bucket — an allow-list that had drifted
			// into a deny-list would show up here as 9900 of revenue nobody earned.
			await tier.arrange.order({
				orderId: "rep-rev-3",
				buyerRef: "rev3@example.test",
				unitPrice: { amount: 9900, currency: "CAD" },
			});
			await tier.arrange.settle("rep-rev-1");
			await tier.arrange.settle("rep-rev-2");

			const window = await windowAroundOrder("rep-rev-1");
			const buckets = (await reporting.getRevenue(window, "day")).filter(
				(bucket) => bucket.currency === "CAD",
			);
			expect(buckets.length).toBeGreaterThan(0);
			expect(buckets.reduce((sum, bucket) => sum + bucket.revenueCents, 0)).toBe(1500 + 2500 * 2);
			// The orders BEHIND that revenue — the two settled ones, never the
			// pending third — which is what an "orders over time" series draws.
			expect(buckets.reduce((sum, bucket) => sum + (bucket.revenueOrderCount ?? -1), 0)).toBe(2);

			for (const bucket of buckets) {
				// PRESENCE, NEVER TRUTHINESS. `refundedCents: 0` is the fact "nothing
				// came back in this bucket"; the KEY's absence would be the different
				// fact "this transport cannot report refunds at all". A renderer that
				// wrote `?? 0` would collapse the two, so the contract asserts the key
				// is there before it asserts what it says.
				expect(Object.hasOwn(bucket, "refundedCents"), "refundedCents is emitted").toBe(true);
				expect(bucket.refundedCents).toBe(0);
			}
			// Integer minor units on the wire, never a float — on both transports.
			for (const bucket of buckets) {
				expect(Number.isSafeInteger(bucket.revenueCents)).toBe(true);
			}
		});

		test("an empty period is OMITTED from the revenue report, never zero-filled", async () => {
			// NOT "thirty buckets of zero". Zero-filling is a RENDERER's job, and it
			// needs the report's own silence to know which days it is filling.
			expect(await reporting.getRevenue(EMPTY_WINDOW, "day")).toEqual([]);
			// The same silence from the other period report, for the same reason.
			expect(await reporting.getOrdersByStatus(EMPTY_WINDOW)).toEqual([]);
		});

		test("a report window wider than the cap is REFUSED, on both transports", async () => {
			const now = Date.now();
			// `"from"` IS A LABEL HERE, NOT AN ASSERTION. The width cap is enforced by
			// the use-case, which raises `ReportRangeTooWideError` — an error carrying
			// no `code`, so `expectRejectedInput` stops at "both transports rejected"
			// and never reaches the field check. Only the malformed-instant call below,
			// refused at the input boundary with a structural `INVALID_INPUT`, is held
			// to the field. Both live in one case because what is contracted is that
			// neither window reaches the store.
			await expectRejectedInput(
				reporting.getRevenue(
					{
						from: new Date(now - 401 * DAY_MS).toISOString(),
						to: new Date(now + 1 * DAY_MS).toISOString(),
					},
					"day",
				),
				"from",
			);
			// And a window that is not a window at all.
			await expectRejectedInput(
				reporting.getRevenue({ from: "yesterday", to: "today" }, "day"),
				"from",
			);
		});

		// ── reporting: getOrdersByStatus ──────────────────────────────────

		test("reports include both endpoints, even when the input is finer than milliseconds", async () => {
			const orderId = "rep-time-edge";
			await tier.arrange.order({ orderId, buyerRef: "edge@example.test" });
			const order = await orders.getOrder(orderId);
			if (order === null) throw new Error("arranged order did not read back");
			const at = order.order.createdAt;
			const later = at.replace("Z", "1Z");
			const pending = async (from: string, to: string) =>
				countOf(await reporting.getOrdersByStatus({ from, to }), "pending");
			expect(await pending(at, at)).toBeGreaterThan(0);
			expect(await pending(at, later)).toBe(await pending(at, at));
			expect(await pending(later, later)).toBe(0);
		});

		test.skipIf(tier.clock === undefined)(
			"a report end with ten or more fraction digits is read to its own millisecond (needs a movable clock)",
			async () => {
				const second = await arrangeAtHalfSecond(tier, orders, "rep-long-fraction");
				const pending = async (from: string, to: string) =>
					countOf(await reporting.getOrdersByStatus({ from, to }), "pending");
				// Each names a time before .500, so the order is after it.
				for (const fraction of [".0400000000", ".0884058856306", ".0999999999999"]) {
					const bound = `${second}${fraction}Z`;
					expect(await pending(bound, `${second}.999Z`), bound).toBe(1);
					expect(await pending(`${second}.000Z`, bound), bound).toBe(0);
				}
				expect(await pending(`${second}.5000000000Z`, `${second}.5000000001Z`)).toBe(1);
				expect(await pending(`${second}.5000000001Z`, `${second}.999Z`)).toBe(0);
			},
		);

		test("orders-by-status counts EVERY state, with no allow-list, and omits the empty ones", async () => {
			await tier.arrange.order({
				orderId: "rep-obs-1",
				buyerRef: "obs1@example.test",
			});
			await tier.arrange.order({
				orderId: "rep-obs-2",
				buyerRef: "obs2@example.test",
			});
			await tier.arrange.order({ orderId: "rep-obs-3", buyerRef: "obs3@example.test" });
			const window = await windowAroundOrder("rep-obs-1");
			// A DELTA, not an absolute: the other slice's orders share this window on a
			// tier whose `reset()` is a no-op, and what this case is about is what its
			// OWN three orders did to the counts. Taken while all three are still
			// PENDING, so the deltas below say the states MOVED rather than merely that
			// a count went up.
			const before = await reporting.getOrdersByStatus(window);
			await tier.arrange.settle("rep-obs-1");
			expect(
				await orders.cancelOrder(
					"rep-obs-2",
					{ reason: "customer_request", cancelledBy: "ops@example.test" },
					{ idempotencyKey: "rep-obs-2-cancel" },
				),
			).toEqual({
				ok: true,
				cancelled: true,
				refund: null,
				restockedUnits: 0,
				restockSkipped: [],
				email: NO_EMAIL_PROVIDER,
			});

			const after = await reporting.getOrdersByStatus(window);
			expect(countOf(after, "paid") - countOf(before, "paid")).toBe(1);
			// `cancelled` is NOT revenue-bearing and is counted all the same: this
			// report has no allow-list, because a merchant needs the states that lost
			// money as much as the ones that made it.
			expect(countOf(after, "cancelled") - countOf(before, "cancelled")).toBe(1);
			// And the two that LEFT `pending` are gone from it: a state count is a
			// snapshot of where the orders are NOW, not a tally of where they have been.
			expect(countOf(after, "pending") - countOf(before, "pending")).toBe(-2);

			// EMPTY BUCKETS ARE ABSENT rather than zero: every row carried a count.
			for (const row of await reporting.getOrdersByStatus(window)) {
				expect(row.orderCount).toBeGreaterThan(0);
			}
		});

		// ── reporting: getTopProducts ─────────────────────────────────────

		test("top products rank the FROZEN line snapshot, and a re-titled product is two rows", async () => {
			// ASCII ONLY, and deliberately so: the two rows below are separated by a
			// title comparison the two tiers perform in different collations, so a
			// title outside plain ASCII would make this case about collation.
			await tier.arrange.order({
				orderId: "rep-top-a1",
				buyerRef: "top1@example.test",
				productId: "rep-top-prod",
				sku: "SKU-REP-TOP",
				title: "Widget",
				unitPrice: { amount: 1000, currency: "USD" },
				quantity: 3,
			});
			// THE SAME PRODUCT, SOLD UNDER A DIFFERENT TITLE. The group is
			// `(productId, title)`, not the product alone, because the title is a fact
			// about the SALE and the line snapshot froze it: merging these would
			// rewrite history to whatever the product is called today.
			await tier.arrange.order({
				orderId: "rep-top-a2",
				buyerRef: "top2@example.test",
				productId: "rep-top-prod",
				sku: "SKU-REP-TOP",
				title: "Widget Mk II",
				unitPrice: { amount: 2000, currency: "USD" },
				quantity: 1,
			});
			for (const orderId of ["rep-top-a1", "rep-top-a2"]) await tier.arrange.settle(orderId);

			const window = await windowAroundOrder("rep-top-a1");
			const rows = (
				await reporting.getTopProducts(window, "revenue", TOP_PRODUCTS_MAX_LIMIT)
			).filter((row) => row.productId === "rep-top-prod");
			expect(rows.map((row) => row.titleSnapshot).toSorted()).toEqual(["Widget", "Widget Mk II"]);
			expect(rows.find((row) => row.titleSnapshot === "Widget")).toMatchObject({
				qtySold: 3,
				revenueCents: 3000,
			});
			expect(rows.find((row) => row.titleSnapshot === "Widget Mk II")).toMatchObject({
				qtySold: 1,
				revenueCents: 2000,
			});
		});

		test("a quantity near the 32-bit ceiling survives the sum as a SAFE integer", async () => {
			// The dialect SUMs quantity; one dialect's SUM of an integer column is a
			// BIGINT, which arrives as a string or a `bigint` unless the adapter casts
			// it. A quantity this large is the only way to tell a correct cast from a
			// `parseInt` that has never been given anything to fail on. Unit price is
			// 1 so the money stays inside the same 32-bit column the quantity is near.
			await tier.arrange.order({
				orderId: "rep-top-big",
				buyerRef: "topbig@example.test",
				productId: "rep-top-bigprod",
				sku: "SKU-REP-BIG",
				title: "Bulk Unit",
				unitPrice: { amount: 1, currency: "USD" },
				quantity: BIG_QTY,
			});
			await tier.arrange.settle("rep-top-big");

			const window = await windowAroundOrder("rep-top-big");
			const row = (await reporting.getTopProducts(window, "quantity", TOP_PRODUCTS_MAX_LIMIT)).find(
				(candidate) => candidate.productId === "rep-top-bigprod",
			);
			expect(row).toBeDefined();
			expect(typeof row?.qtySold).toBe("number");
			expect(row?.qtySold).toBe(BIG_QTY);
			expect(row?.revenueCents).toBe(BIG_QTY);
		});

		test("the top-products limit is bounded, and a limit that is not one is REFUSED", async () => {
			// The window is beside the point here: what is under test is the LIMIT, and
			// an empty one keeps the refusals from depending on any seeded row.
			const window = EMPTY_WINDOW;
			await expectRejectedInput(reporting.getTopProducts(window, "revenue", 0), "limit");
			await expectRejectedInput(reporting.getTopProducts(window, "revenue", -1), "limit");
			await expectRejectedInput(reporting.getTopProducts(window, "revenue", 1.5), "limit");
			await expectRejectedInput(
				reporting.getTopProducts(window, "revenue", TOP_PRODUCTS_MAX_LIMIT + 1),
				"limit",
			);
			// And the bound itself holds: a limit of 1 returns at most one row.
			expect((await reporting.getTopProducts(window, "revenue", 1)).length).toBeLessThanOrEqual(1);
		});

		// ── reporting: getLowStock ────────────────────────────────────────

		test("low stock is inventory-first, ordered by on-hand, and NEVER titles a row with its sku", async () => {
			// Plain-ASCII skus, pinned: the tie-break between two rows at the same
			// on-hand count is a sku comparison, and the two tiers collate in
			// different libraries.
			await tier.arrange.product({
				productId: "rep-low-a",
				sku: "SKU-REP-LOW-A",
				title: "Low Stock Widget A",
				onHand: 0,
				idempotencyKey: "rep-low-a-1",
			});
			await tier.arrange.product({
				productId: "rep-low-b",
				sku: "SKU-REP-LOW-B",
				title: "Low Stock Widget B",
				onHand: 2,
				idempotencyKey: "rep-low-b-1",
			});
			// ABOVE the threshold this case asks for, so it must not be listed.
			await tier.arrange.product({
				productId: "rep-low-c",
				sku: "SKU-REP-LOW-C",
				title: "Stocked Widget C",
				onHand: 9,
				idempotencyKey: "rep-low-c-1",
			});

			const rows = (await reporting.getLowStock(2)).filter((row) =>
				row.sku.startsWith("SKU-REP-LOW-"),
			);
			// Ascending by on-hand — the operator reads the worst first.
			expect(rows.map((row) => row.sku)).toEqual(["SKU-REP-LOW-A", "SKU-REP-LOW-B"]);
			expect(rows.map((row) => row.onHand)).toEqual([0, 2]);
			for (const row of rows) {
				// `title` is the LIVE product's title or NULL, and null is the only
				// fallback — a row is never titled with the sku it already carries in
				// its own field, or "the product is called SKU-42" would be
				// indistinguishable from "we do not know its name" and a renderer's
				// `(untitled)` affordance would never fire. Four distinct causes yield
				// null (no claim, a claim released by a rename or a removed variant —
				// a deleted product's sku is omitted instead, #713 — a claim held by a
				// variant, a live product whose own title is null), which is why the
				// assertion admits null rather than demanding the seeded title on both
				// tiers.
				expect(row.title === null || typeof row.title === "string").toBe(true);
				expect(row.title).not.toBe(row.sku);
			}
			// The boundary is INCLUSIVE and the cut is real.
			expect(rows.some((row) => row.sku === "SKU-REP-LOW-C")).toBe(false);
		});

		test("an omitted threshold DEFAULTS from the operational settings", async () => {
			// This case sets the threshold it then relies on, rather than trusting the
			// stored default: settings are a singleton, one tier does not reset it
			// between cases, and a case that assumed `5` would be asserting the order
			// the suite happened to run in.
			expect(
				await reporting.updateSettings(
					{ lowStockThreshold: 3 },
					{ idempotencyKey: "rep-low-default-threshold" },
				),
			).toMatchObject({ ok: true, settings: { lowStockThreshold: 3 } });

			await tier.arrange.product({
				productId: "rep-lowd-in",
				sku: "SKU-REP-LOWD-IN",
				title: "Under The Default",
				onHand: 3,
				idempotencyKey: "rep-lowd-in-1",
			});
			await tier.arrange.product({
				productId: "rep-lowd-out",
				sku: "SKU-REP-LOWD-OUT",
				title: "Over The Default",
				onHand: 4,
				idempotencyKey: "rep-lowd-out-1",
			});

			const skus = (await reporting.getLowStock())
				.map((row) => row.sku)
				.filter((sku) => sku.startsWith("SKU-REP-LOWD-"));
			expect(skus).toEqual(["SKU-REP-LOWD-IN"]);
		});

		test("a threshold that is not a non-negative integer is REFUSED", async () => {
			await expectRejectedInput(reporting.getLowStock(-1), "threshold");
			await expectRejectedInput(reporting.getLowStock(2.5), "threshold");
			// THE CEILING, on the READ path as well as the settings write (#289): a
			// threshold past `int4` could never be compared against the on-hand
			// column, so it is refused rather than passed through to the report.
			await expectRejectedInput(reporting.getLowStock(MAX_LOW_STOCK_THRESHOLD + 1), "threshold");
			// …and the ceiling itself is a legal threshold: the bound is inclusive.
			expect(Array.isArray(await reporting.getLowStock(MAX_LOW_STOCK_THRESHOLD))).toBe(true);
		});

		// ── settings: getSettings + updateSettings ────────────────────────

		test("a settings patch round-trips, is PARTIAL, and replays under its key", async () => {
			const before = await reporting.getSettings();
			expect(Number.isSafeInteger(before.holdTtlMinutes)).toBe(true);
			expect(Number.isSafeInteger(before.lowStockThreshold)).toBe(true);

			const saved = await reporting.updateSettings(
				{ holdTtlMinutes: 42 },
				{ idempotencyKey: "rep-set-1" },
			);
			expect(saved).toMatchObject({ ok: true, settings: { holdTtlMinutes: 42 } });
			// PARTIAL: the key the patch did not name is untouched, not defaulted.
			expect(saved.ok && saved.settings.lowStockThreshold).toBe(before.lowStockThreshold);
			expect(await reporting.getSettings()).toMatchObject({ holdTtlMinutes: 42 });

			// THE KEY DECIDES, NOT THE PAYLOAD: a replay under the same key answers
			// with what that key already decided, and the second payload is never
			// applied. This is the one case that would let a double-submitted form
			// silently move a live setting.
			const replay = await reporting.updateSettings(
				{ holdTtlMinutes: 99 },
				{ idempotencyKey: "rep-set-1" },
			);
			expect(replay).toMatchObject({ ok: true, settings: { holdTtlMinutes: 42 } });
			expect(await reporting.getSettings()).toMatchObject({ holdTtlMinutes: 42 });
		});

		test("an out-of-range settings value is a REFUSAL, never a clamp", async () => {
			const before = await reporting.getSettings();
			// ONLY `ok === false` IS ASSERTED, deliberately. One transport validates
			// with a request schema and then again in the domain, the other has the
			// domain path alone, so the two produce different MESSAGES for the same
			// input — and a shared case that pinned the text would be asserting which
			// validator ran rather than that the value was refused.
			for (const patch of [
				{ holdTtlMinutes: 0 },
				{ holdTtlMinutes: -1 },
				{ holdTtlMinutes: 1.5 },
				{ holdTtlMinutes: MAX_HOLD_TTL_MINUTES + 1 },
				{ lowStockThreshold: -1 },
				{ lowStockThreshold: 2.5 },
				{ lowStockThreshold: MAX_LOW_STOCK_THRESHOLD + 1 },
			]) {
				const result = await reporting.updateSettings(patch, {
					idempotencyKey: `rep-set-bad-${JSON.stringify(patch)}`,
				});
				expect(result.ok, `${JSON.stringify(patch)} is refused`).toBe(false);
			}
			// AND NOTHING WAS CLAMPED on the way: a refused value leaves the stored
			// settings exactly as they were, rather than saving the nearest legal one.
			expect(await reporting.getSettings()).toEqual(before);
		});

		test("shipping: create zone→method→rate, edit them, and enforce referential deletes", async () => {
			expect((await client.createZone({ id: "z1", name: "US" })).ok).toBe(true);
			expect(
				(await client.createMethod("z1", { id: "m1", name: "Flat", type: "flat_rate" })).ok,
			).toBe(true);
			expect((await client.createRate("m1", { currency: "USD", amountCents: 599 })).ok).toBe(true);

			// LWW zone edit round-trips (`regions` is a required full-replace field).
			const zoneEdit = await client.updateZone("z1", { name: "United States", regions: ["US"] });
			expect(zoneEdit.ok && zoneEdit.value.name).toBe("United States");

			// A zone with a method cannot be deleted, and the refusal says why (#744).
			expect(await client.deleteZone("z1")).toEqual({
				ok: false,
				reason: "in_use",
				usedBy: "methods",
				count: 1,
			});

			// CAS rate edit: correct expected wins; a stale expected returns the fresh row.
			const ok = await client.updateRate("m1", "USD", {
				amountCents: 699,
				minSubtotalCents: null,
				expectedAmountCents: 599,
			});
			expect(ok.ok && ok.value.amountCents).toBe(699);
			const stale = await client.updateRate("m1", "USD", {
				amountCents: 799,
				minSubtotalCents: null,
				expectedAmountCents: 599,
			});
			expect(stale.ok).toBe(false);
			if (!stale.ok && stale.reason === "stale") {
				expect(stale.current?.amountCents).toBe(699);
			} else {
				throw new Error("expected a stale result carrying the current row");
			}

			// Leaf rate delete is idempotent; then the chain deletes cleanly.
			expect(await client.deleteRate("m1", "USD")).toEqual({ ok: true });
			expect(await client.deleteRate("m1", "USD")).toEqual({ ok: false, reason: "not_found" });
			expect(await client.deleteMethod("m1")).toEqual({ ok: true });
			expect(await client.deleteZone("z1")).toEqual({ ok: true });
		});

		// #741: tax rates name a zone from the TAX aggregate, so the shipping store's
		// own guard cannot see them; deleting the zone used to succeed and leave the
		// rate behind with no zone.
		test("a zone a tax rate still names cannot be deleted, and the refusal writes nothing", async () => {
			expect((await client.createZone({ id: "zt", name: "Taxed" })).ok).toBe(true);
			expect((await client.createTaxClass({ id: "tc-zone", name: "Standard" })).ok).toBe(true);
			expect(
				(
					await client.createTaxRate({
						id: "tr-zone",
						taxClassId: "tc-zone",
						zoneId: "zt",
						rateBps: 725,
					})
				).ok,
			).toBe(true);

			expect(await client.deleteZone("zt")).toEqual({
				ok: false,
				reason: "in_use",
				usedBy: "tax_rates",
				count: 1,
			});
			// Nothing was written: the zone and its rate both survive.
			expect((await client.listZones()).map((z) => z.id)).toContain("zt");
			expect((await client.listTaxRates("zt")).map((r) => r.id)).toEqual(["tr-zone"]);

			// Clearing the rate first is the way through.
			expect(await client.deleteTaxRate("tr-zone")).toEqual({ ok: true });
			expect(await client.deleteZone("zt")).toEqual({ ok: true });
		});

		test("a create that collides with an existing id or code ANSWERS 409 — never a rejection — and writes nothing", async () => {
			// THE OPERATOR'S MOST COMMON TYPO is a duplicate id, and it used to reach the
			// console as a thrown store collision, which the scaffold's last-resort net
			// can only describe as "Action outcome unknown — may already have been
			// applied". A collision is the one failure that is KNOWN to have written
			// nothing, so it must arrive as the typed refusal the create result already
			// has an arm for, and the screen's own "already in use" copy can say so.
			expect((await client.createZone({ id: "dup-z", name: "Zone" })).ok).toBe(true);
			expect(await client.createZone({ id: "dup-z", name: "Again" })).toEqual({
				ok: false,
				status: 409,
			});
			expect((await client.listZones()).filter((z) => z.id === "dup-z")).toEqual([
				{ id: "dup-z", name: "Zone", regions: null },
			]);

			expect(
				(await client.createMethod("dup-z", { id: "dup-m", name: "Flat", type: "flat_rate" })).ok,
			).toBe(true);
			expect(
				await client.createMethod("dup-z", { id: "dup-m", name: "Again", type: "flat_rate" }),
			).toEqual({ ok: false, status: 409 });

			expect((await client.createRate("dup-m", { currency: "USD", amountCents: 500 })).ok).toBe(
				true,
			);
			expect(await client.createRate("dup-m", { currency: "USD", amountCents: 900 })).toEqual({
				ok: false,
				status: 409,
			});
			expect((await client.getRate("dup-m", "USD"))?.amountCents).toBe(500);

			expect((await client.createTaxClass({ id: "dup-c", name: "Class" })).ok).toBe(true);
			expect(await client.createTaxClass({ id: "dup-c", name: "Again" })).toEqual({
				ok: false,
				status: 409,
			});

			const rate = { id: "dup-t", taxClassId: "dup-c", zoneId: "dup-z", rateBps: 725 };
			expect((await client.createTaxRate(rate)).ok).toBe(true);
			expect(await client.createTaxRate({ ...rate, rateBps: 900 })).toEqual({
				ok: false,
				status: 409,
			});
			expect((await client.listTaxRates("dup-z")).map((r) => r.rateBps)).toEqual([725]);

			const coupon = {
				id: "dup-cpn",
				code: "DUPCODE",
				type: "fixed_amount",
				amountCents: 500,
				currency: "USD",
			};
			expect((await client.createCoupon(coupon)).ok).toBe(true);
			// Same id, and — separately — the same code under a new id, case-folded.
			expect(await client.createCoupon({ ...coupon, code: "OTHER" })).toEqual({
				ok: false,
				status: 409,
			});
			expect(await client.createCoupon({ ...coupon, id: "dup-cpn-2", code: "dupcode" })).toEqual({
				ok: false,
				status: 409,
			});
			expect(await client.getCoupon("OTHER")).toBeNull();
			expect((await client.getCoupon("DUPCODE"))?.id).toBe("dup-cpn");
		});

		test("a create under a parent that does not exist ANSWERS 404 and writes nothing", async () => {
			// The stores raise a missing zone/method only after giving back the id
			// they claimed, so — like a collision — it is known to have written nothing.
			expect(
				await client.createMethod("no-such-zone", { id: "orphan-m", name: "M", type: "flat_rate" }),
			).toEqual({ ok: false, status: 404 });
			expect(
				await client.createRate("no-such-method", { currency: "USD", amountCents: 1 }),
			).toEqual({ ok: false, status: 404 });
			expect(await client.getRate("no-such-method", "USD")).toBeNull();
			// The claimed method id was given back: it can be used under a real zone.
			await client.createZone({ id: "real-z", name: "Real" });
			expect(
				(await client.createMethod("real-z", { id: "orphan-m", name: "M", type: "flat_rate" })).ok,
			).toBe(true);
		});

		test("a lone surrogate or NUL in an admin name is refused, and nothing is written (review R3-B X1)", async () => {
			for (const [i, poison] of ["\uD800", "\uDC00", "\u0000"].entries()) {
				const n = String(i);
				await expect(
					client.createZone({ id: `wf-z-${n}`, name: `EU${poison}` }),
				).rejects.toMatchObject({
					code: "INVALID_INPUT",
					field: "name",
				});
				await expect(
					client.createTaxClass({ id: `wf-c-${n}`, name: `Books${poison}` }),
				).rejects.toMatchObject({ code: "INVALID_INPUT", field: "name" });
			}
			const zones = await client.listZones();
			expect(zones.some((z) => z.id.startsWith("wf-z-"))).toBe(false);
			const classes = await client.listTaxClasses();
			expect(classes.some((c) => c.id.startsWith("wf-c-"))).toBe(false);

			// An edit is refused the same way, and leaves the stored name as it was.
			await client.createZone({ id: "wf-z-edit", name: "Kept" });
			await expect(
				client.updateZone("wf-z-edit", { name: "Bad\uD800", regions: null }),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "name" });
			expect((await client.listZones()).find((z) => z.id === "wf-z-edit")?.name).toBe("Kept");
		});

		test("a coupon code with whitespace inside it is refused before anything is written", async () => {
			await expect(
				client.createCoupon({
					id: "ws-cpn",
					code: "QA ADMIN",
					type: "fixed_amount",
					amountCents: 500,
					currency: "USD",
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "code" });
			expect(await client.getCoupon("QA ADMIN")).toBeNull();
		});

		test("a coupon code outside printable ASCII is refused, so case folding is exact for every new code", async () => {
			// `toLowerCase` is an exact fold on ASCII; on other scripts "the same code"
			// would depend on Unicode normalisation a shopper's keyboard does not share.
			await expect(
				client.createCoupon({
					id: "uni-cpn",
					code: "ÉTÉ10",
					type: "fixed_amount",
					amountCents: 500,
					currency: "USD",
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "code" });
		});

		test("one tax rate per (class, zone): a second create is a 409 NAMING the existing rate, and writes nothing", async () => {
			await client.createZone({ id: "uniq-z", name: "Uniq" });
			await client.createZone({ id: "uniq-z2", name: "Uniq 2" });
			await client.createTaxClass({ id: "uniq-c", name: "Uniq" });
			const first = { id: "uniq-t1", taxClassId: "uniq-c", zoneId: "uniq-z", rateBps: 725 };
			expect((await client.createTaxRate(first)).ok).toBe(true);
			expect(
				await client.createTaxRate({
					...first,
					id: "uniq-t2",
					rateBps: 900,
					appliesToShipping: true,
				}),
			).toEqual({ ok: false, status: 409, duplicateTaxRate: { id: "uniq-t1", rateBps: 725 } });
			expect((await client.listTaxRates("uniq-z")).map((r) => r.id)).toEqual(["uniq-t1"]);
			// Another zone, or another class, is not a duplicate — and the refused id is free.
			expect((await client.createTaxRate({ ...first, id: "uniq-t2", zoneId: "uniq-z2" })).ok).toBe(
				true,
			);
			// An edit cannot move a rate into another slot, so it is never refused as one.
			const edited = await client.updateTaxRate("uniq-t2", {
				rateBps: 725,
				appliesToShipping: true,
				expectedRateBps: 725,
				expectedAppliesToShipping: false,
			});
			expect(edited.ok && edited.value.zoneId).toBe("uniq-z2");
		});

		test("a tax rate edit is CAS-guarded on the shipping flag too: a mismatch is stale, a non-boolean is refused, a replay is ok", async () => {
			await client.createZone({ id: "flag-z", name: "Flag" });
			await client.createTaxClass({ id: "flag-c", name: "Flag" });
			expect(
				(
					await client.createTaxRate({
						id: "flag-t",
						taxClassId: "flag-c",
						zoneId: "flag-z",
						rateBps: 725,
					})
				).ok,
			).toBe(true);
			// The flag is OFF; an editor that loaded it ON is stale, and nothing changes.
			const stale = await client.updateTaxRate("flag-t", {
				rateBps: 800,
				appliesToShipping: true,
				expectedRateBps: 725,
				expectedAppliesToShipping: true,
			});
			expect(stale).toMatchObject({
				ok: false,
				reason: "stale",
				current: { appliesToShipping: false },
			});
			expect((await client.listTaxRates("flag-z"))[0]).toMatchObject({
				rateBps: 725,
				appliesToShipping: false,
			});
			// A non-boolean (or missing) expectation is refused before anything is read.
			await expect(
				client.updateTaxRate("flag-t", {
					rateBps: 800,
					appliesToShipping: true,
					expectedRateBps: 725,
					expectedAppliesToShipping: "false" as unknown as boolean,
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "expectedAppliesToShipping" });
			// Applied once, then replayed verbatim (a double submit): both ok, applied once.
			const edit = {
				rateBps: 725,
				appliesToShipping: true,
				expectedRateBps: 725,
				expectedAppliesToShipping: false,
			};
			expect((await client.updateTaxRate("flag-t", edit)).ok).toBe(true);
			const replay = await client.updateTaxRate("flag-t", edit);
			expect(replay.ok && replay.value).toMatchObject({ rateBps: 725, appliesToShipping: true });
		});

		test("a tax rate above 100% (10000 bps) is refused on create and on edit", async () => {
			await client.createZone({ id: "cap-z", name: "Cap" });
			await client.createTaxClass({ id: "cap-c", name: "Cap" });
			const rate = { id: "cap-t", taxClassId: "cap-c", zoneId: "cap-z", rateBps: 10_001 };
			await expect(client.createTaxRate(rate)).rejects.toMatchObject({
				code: "INVALID_INPUT",
				field: "rateBps",
			});
			expect((await client.createTaxRate({ ...rate, rateBps: 10_000 })).ok).toBe(true);
			await expect(
				client.updateTaxRate("cap-t", {
					rateBps: 15_000,
					appliesToShipping: false,
					expectedRateBps: 10_000,
					expectedAppliesToShipping: false,
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "rateBps" });
		});

		test("listTaxRatesForClass lists a class's rates across every zone, by id, each with zoneExists (#744)", async () => {
			await client.createZone({ id: "forc-z1", name: "One" });
			await client.createZone({ id: "forc-z2", name: "Two" });
			await client.createTaxClass({ id: "forc-c", name: "For class" });
			await client.createTaxClass({ id: "forc-other", name: "Other" });
			for (const [id, zoneId, taxClassId] of [
				["forc-t2", "forc-z1", "forc-c"],
				["forc-t1", "forc-z2", "forc-c"],
				["forc-t3", "forc-z1", "forc-other"],
			] as const) {
				expect((await client.createTaxRate({ id, taxClassId, zoneId, rateBps: 500 })).ok).toBe(
					true,
				);
			}
			expect(await client.listTaxRatesForClass("forc-c")).toEqual([
				{
					id: "forc-t1",
					taxClassId: "forc-c",
					zoneId: "forc-z2",
					rateBps: 500,
					appliesToShipping: false,
					zoneExists: true,
				},
				{
					id: "forc-t2",
					taxClassId: "forc-c",
					zoneId: "forc-z1",
					rateBps: 500,
					appliesToShipping: false,
					zoneExists: true,
				},
			]);
			expect(await client.listTaxRatesForClass("forc-none")).toEqual([]);
		});

		test("a tax rate naming a tax class that does not exist is refused, and writes nothing (#740)", async () => {
			await client.createZone({ id: "ghost-z", name: "Ghost" });
			await client.createTaxClass({ id: "ghost-real", name: "Real" });
			const rate = { id: "ghost-t", taxClassId: "nope-class", zoneId: "ghost-z", rateBps: 100 };
			await expect(client.createTaxRate(rate)).rejects.toMatchObject({
				code: "INVALID_INPUT",
				field: "taxClassId",
			});
			expect(await client.listTaxRates("ghost-z")).toEqual([]);
			expect((await client.listTaxClasses()).map((c) => c.id)).toEqual(["ghost-real"]);
			// Declaring the class afterwards surfaces no rate: none was stored under it
			// (a rate parked on an undeclared class would show up here once it is named)…
			expect((await client.createTaxClass({ id: "nope-class", name: "Now real" })).ok).toBe(true);
			expect(await client.listTaxRates("ghost-z")).toEqual([]);
			// …and the refused rate's id was never claimed: it is free for a real class.
			expect((await client.createTaxRate({ ...rate, taxClassId: "ghost-real" })).ok).toBe(true);
		});

		test("a tax rate naming a shipping zone that does not exist is refused, and writes nothing (#743)", async () => {
			await client.createTaxClass({ id: "nozone-c", name: "No zone" });
			const rate = { id: "nozone-t", taxClassId: "nozone-c", zoneId: "nozone-z", rateBps: 100 };
			await expect(client.createTaxRate(rate)).rejects.toMatchObject({
				code: "INVALID_INPUT",
				field: "zoneId",
			});
			expect(await client.listTaxRates("nozone-z")).toEqual([]);
			// A zone created afterwards with that id picks up no rate: none was stored
			// for it (a rate parked on a missing zone would show up here once it exists)…
			expect((await client.createZone({ id: "nozone-z", name: "Now real" })).ok).toBe(true);
			expect(await client.listTaxRates("nozone-z")).toEqual([]);
			// …and the refused rate's id was never claimed: it is free for the real zone.
			expect((await client.createTaxRate(rate)).ok).toBe(true);
		});

		test("a currency-shaped code that is not ISO-4217 (XYZ) is refused on a rate and a coupon create", async () => {
			// The console checks this first; the client is the second line, so no
			// caller of the surface can store a price nobody is quoted in.
			await client.createZone({ id: "cur-z", name: "Cur" });
			await client.createMethod("cur-z", { id: "cur-m", name: "M", type: "flat_rate" });
			await expect(
				client.createRate("cur-m", { currency: "XYZ", amountCents: 500 }),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "currency" });
			await expect(
				client.createCoupon({
					id: "cur-c",
					code: "CURXYZ",
					type: "fixed_amount",
					amountCents: 500,
					currency: "XYZ",
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "currency" });
			expect(await client.getCoupon("CURXYZ")).toBeNull();
		});

		test("a free-shipping threshold on a FLAT-RATE method's rate is refused on create and edit; a blank one is fine", async () => {
			await client.createZone({ id: "thr-z", name: "Thr" });
			await client.createMethod("thr-z", { id: "thr-flat", name: "Flat", type: "flat_rate" });
			await expect(
				client.createRate("thr-flat", {
					currency: "USD",
					amountCents: 500,
					minSubtotalCents: 3500,
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "minSubtotalCents" });
			expect((await client.createRate("thr-flat", { currency: "USD", amountCents: 500 })).ok).toBe(
				true,
			);
			await expect(
				client.updateRate("thr-flat", "USD", {
					amountCents: 500,
					minSubtotalCents: 3500,
					expectedAmountCents: 500,
				}),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "minSubtotalCents" });
			await client.createMethod("thr-z", { id: "thr-free", name: "Free", type: "free_shipping" });
			expect(
				(
					await client.createRate("thr-free", {
						currency: "USD",
						amountCents: 500,
						minSubtotalCents: 3500,
					})
				).ok,
			).toBe(true);
		});

		test("a coupon window bound is STORED canonically, so an untouched save can never move it", async () => {
			const storedWindowOf = async (code: string) =>
				(await client.listCoupons({ search: code })).coupons[0];
			const base = { type: "fixed_amount", amountCents: 500, currency: "USD" };
			expect(
				(
					await client.createCoupon({
						...base,
						id: "canon-z",
						code: "CANONZ",
						startsAt: "2026-10-02T12:00:00Z",
					})
				).ok,
			).toBe(true);
			expect(
				(
					await client.createCoupon({
						...base,
						id: "canon-off",
						code: "CANONOFF",
						expiresAt: "2026-10-02T13:00:00+01:00",
					})
				).ok,
			).toBe(true);
			expect((await storedWindowOf("CANONZ"))?.startsAt).toBe("2026-10-02T12:00:00.000Z");
			expect((await storedWindowOf("CANONOFF"))?.expiresAt).toBe("2026-10-02T12:00:00.000Z");
			// ISO's end-of-day `24:00` is accepted and stored as the next midnight it denotes.
			expect(
				(
					await client.updateCoupon("canon-z", {
						amountCents: 500,
						expiresAt: "2026-10-02T24:00:00Z",
					})
				).ok,
			).toBe(true);
			expect((await storedWindowOf("CANONZ"))?.expiresAt).toBe("2026-10-03T00:00:00.000Z");
		});

		test("a coupon window bound that is not a zoned ISO instant is refused on create and edit", async () => {
			// Checkout fails closed on an unreadable bound; the write side refuses
			// one in the first place, so an API writer cannot store a coupon that
			// can never be redeemed by accident. The wire's 64-char bound still holds.
			const base = {
				id: "win-c",
				code: "WINC",
				type: "fixed_amount",
				amountCents: 500,
				currency: "USD",
			};
			for (const bad of ["2026-13-01", "2026-10-02T12:00:00", "soon"]) {
				await expect(client.createCoupon({ ...base, startsAt: bad })).rejects.toMatchObject({
					code: "INVALID_INPUT",
					field: "startsAt",
				});
			}
			await expect(
				client.createCoupon({ ...base, expiresAt: `2026-10-02T12:00:00Z${" ".repeat(60)}` }),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "expiresAt" });
			expect(
				(await client.createCoupon({ ...base, expiresAt: "2026-10-02T13:00:00+01:00" })).ok,
			).toBe(true);
			await expect(
				client.updateCoupon("win-c", { amountCents: 500, expiresAt: "2026-13-01" }),
			).rejects.toMatchObject({ code: "INVALID_INPUT", field: "expiresAt" });
		});

		test("a coupon window bound with a two-digit year is refused on create and edit, and the stored window is kept", async () => {
			// 0027-02-03 is what a browser's date field makes of "02/03/27". Stored as
			// a start, it would open a coupon scheduled for 2027 at once; as an expiry,
			// it would end a live one.
			const mistyped = "0027-02-03T00:00:00.000Z";
			const window = {
				startsAt: "2027-02-03T00:00:00.000Z",
				expiresAt: "2027-03-03T23:59:59.999Z",
			};
			const base = {
				id: "two-digit",
				code: "TWODIGIT",
				type: "fixed_amount",
				amountCents: 500,
				currency: "USD",
			};
			for (const field of ["startsAt", "expiresAt"]) {
				await expect(
					client.createCoupon({ ...base, ...window, [field]: mistyped }),
				).rejects.toMatchObject({ code: "INVALID_INPUT", field });
			}
			expect((await client.createCoupon({ ...base, ...window })).ok).toBe(true);
			for (const field of ["startsAt", "expiresAt"]) {
				await expect(
					client.updateCoupon("two-digit", { amountCents: 500, ...window, [field]: mistyped }),
				).rejects.toMatchObject({ code: "INVALID_INPUT", field });
			}
			expect((await client.listCoupons({ search: "TWODIGIT" })).coupons[0]).toMatchObject(window);
		});

		test("tax: create class+rate, CAS-edit, delete", async () => {
			// ARRANGEMENT, not an assertion: a zone of this case's OWN. It used to
			// name `z1` — the zone the shipping case above creates AND deletes — so
			// it read as a cross-case dependency, and a rate create now refuses a
			// zone that does not exist (#743), so a borrowed id would fail once the
			// other case deleted it; this one makes the independence real. Unasserted on purpose,
			// so the case's assertions stay the tax-rate ones it always had.
			await client.createZone({ id: "z-tax", name: "Tax" });

			expect((await client.createTaxClass({ id: "standard", name: "Standard" })).ok).toBe(true);
			expect(
				(
					await client.createTaxRate({
						id: "t1",
						taxClassId: "standard",
						zoneId: "z-tax",
						rateBps: 725,
					})
				).ok,
			).toBe(true);

			const rates = await client.listTaxRates("z-tax");
			expect(rates.map((r) => r.id)).toContain("t1");

			const ok = await client.updateTaxRate("t1", {
				rateBps: 825,
				appliesToShipping: false,
				expectedRateBps: 725,
				expectedAppliesToShipping: false,
			});
			expect(ok.ok && ok.value.rateBps).toBe(825);
			const stale = await client.updateTaxRate("t1", {
				rateBps: 900,
				appliesToShipping: false,
				expectedRateBps: 725,
				expectedAppliesToShipping: false,
			});
			expect(stale.ok === false && stale.reason).toBe("stale");
			expect(
				await client.updateTaxRate("nope", {
					rateBps: 1,
					appliesToShipping: false,
					expectedRateBps: 0,
					expectedAppliesToShipping: false,
				}),
			).toEqual({
				ok: false,
				reason: "not_found",
			});

			expect(await client.deleteTaxRate("t1")).toEqual({ ok: true });
			expect(await client.deleteTaxRate("t1")).toEqual({ ok: false, reason: "not_found" });
		});

		/** A live coupon for the retire cases, with a window chosen by the case. */
		async function retirable(id: string, window: { startsAt?: string; expiresAt?: string } = {}) {
			const created = await client.createCoupon({
				id,
				code: id.toUpperCase(),
				type: "fixed_amount",
				amountCents: 1000,
				currency: "USD",
				minSubtotalCents: 2000,
				maxUses: 50,
				maxUsesPerCustomer: 2,
				...window,
			});
			expect(created.ok).toBe(true);
		}
		async function windowOf(code: string) {
			const page = await client.listCoupons({ search: code });
			return page.coupons[0];
		}

		test.skipIf(tier.clock === undefined)(
			"retireCoupon stamps the expiry from the tier's OWN clock, keeps every other field, and returns the window it replaced (SKIPPED where the tier cannot move its clock)",
			async () => {
				const clock = tier.clock;
				if (clock === undefined) throw new Error("unreachable");
				await retirable("ret-a", { startsAt: "2000-01-01T00:00:00.000Z" });
				await retirable("ret-b");
				const first = await client.retireCoupon("ret-a");
				// Moving the TIER's clock moves the stamp — wall time would not jump an hour.
				await clock.advance(60 * 60 * 1000);
				const second = await client.retireCoupon("ret-b");
				if (!first.ok || !second.ok) throw new Error("expected both retires to succeed");
				const gap = Date.parse(second.value.retiredAt) - Date.parse(first.value.retiredAt);
				expect(gap).toBeGreaterThanOrEqual(60 * 60 * 1000);
				expect(gap).toBeLessThan(60 * 60 * 1000 + 60_000);
				expect(first.value.previous).toEqual({
					startsAt: "2000-01-01T00:00:00.000Z",
					expiresAt: null,
				});
				expect(await windowOf("RET-A")).toMatchObject({
					expiresAt: first.value.retiredAt,
					startsAt: "2000-01-01T00:00:00.000Z",
					amountCents: 1000,
					minSubtotalCents: 2000,
					maxUses: 50,
					maxUsesPerCustomer: 2,
				});
			},
		);

		test("retireCoupon drops a start still in the future, so the window is not left inverted", async () => {
			await retirable("ret-later", { startsAt: "2999-01-01T00:00:00.000Z" });
			const result = await client.retireCoupon("ret-later");
			expect(result.ok && result.value.previous.startsAt).toBe("2999-01-01T00:00:00.000Z");
			expect((await windowOf("RET-LATER"))?.startsAt).toBeNull();
		});

		test("retireCoupon on a coupon that already ended answers already_ended and writes nothing", async () => {
			await retirable("ret-old", { expiresAt: "2000-01-01T00:00:00Z" });
			expect(await client.retireCoupon("ret-old")).toEqual({ ok: false, reason: "already_ended" });
			// Unchanged since its create, which stores the bound canonically
			// (fix/coupon-window-compare): "…00Z" is kept as "…00.000Z".
			expect((await windowOf("RET-OLD"))?.expiresAt).toBe("2000-01-01T00:00:00.000Z");
		});

		test("retireCoupon on an unknown coupon is not_found", async () => {
			expect(await client.retireCoupon("ret-missing")).toEqual({ ok: false, reason: "not_found" });
		});

		test("coupons: create, LWW-edit, read, delete", async () => {
			expect(
				(
					await client.createCoupon({
						id: "cpn1",
						code: "SAVE5",
						type: "fixed_amount",
						amountCents: 500,
						currency: "USD",
						maxUses: 10,
					})
				).ok,
			).toBe(true);

			const edit = await client.updateCoupon("cpn1", { amountCents: 750, maxUses: 20 });
			expect(edit.ok && edit.value.amountCents).toBe(750);
			expect(edit.ok && edit.value.code).toBe("SAVE5"); // identity preserved

			const read = await client.getCoupon("SAVE5");
			expect(read?.amountCents).toBe(750);
			expect(await client.getCoupon("MISSING")).toBeNull();

			expect(await client.deleteCoupon("cpn1")).toEqual({ ok: true });
			expect(await client.deleteCoupon("cpn1")).toEqual({ ok: false, reason: "not_found" });
		});

		test("coupons: listCoupons enumerates newest-first, the search filter matches an EXACT code, and the cursor round-trips", async () => {
			expect(
				(
					await client.createCoupon({
						id: "list-1",
						code: "LIST-ALPHA",
						type: "fixed_amount",
						amountCents: 100,
						currency: "USD",
						// Validity window — the LIST read must carry it back (PR #74
						// review); pinned below.
						startsAt: "2026-07-01T00:00:00.000Z",
						expiresAt: "2026-08-01T00:00:00.000Z",
					})
				).ok,
			).toBe(true);
			expect(
				(
					await client.createCoupon({
						id: "list-2",
						code: "LIST-BETA",
						type: "fixed_amount",
						amountCents: 200,
						currency: "USD",
					})
				).ok,
			).toBe(true);

			const page1 = await client.listCoupons({}, { limit: 1 });
			expect(page1.coupons).toHaveLength(1);
			expect(typeof page1.nextCursor === "string" || page1.nextCursor === null).toBe(true);
			if (page1.nextCursor !== null) {
				const page2 = await client.listCoupons({}, { cursor: page1.nextCursor });
				expect([...page1.coupons, ...page2.coupons].map((c) => c.id).toSorted()).toEqual(
					["list-1", "list-2"].toSorted(),
				);
			}

			const bySearch = await client.listCoupons({ search: "list-alpha" });
			expect(bySearch.coupons.map((c) => c.id)).toEqual(["list-1"]);
			// The validity window rides the LIST read (PR #74 review): the console
			// renders expiry straight off the summary row — no per-row detail read.
			const windowed = bySearch.coupons[0]!;
			expect(windowed.startsAt).toBe("2026-07-01T00:00:00.000Z");
			expect(windowed.expiresAt).toBe("2026-08-01T00:00:00.000Z");
			// And a windowless coupon carries EXPLICIT nulls, never absent fields.
			const bare = await client.listCoupons({ search: "list-beta" });
			expect(bare.coupons[0]?.startsAt).toBeNull();
			expect(bare.coupons[0]?.expiresAt).toBeNull();
			const noMatch = await client.listCoupons({ search: "list-alph" }); // substring must NOT match
			expect(noMatch.coupons).toEqual([]);
		});

		test("coupons: a cursor this surface did not issue is REFUSED, never a silent restart from page one", async () => {
			// NARROWER THAN THE ORDERS AND PRODUCTS LISTS ON PURPOSE: those answer a bad
			// token with page one, flagged; the coupon list rejects it, as its route
			// answered 400 (#289). What must never happen is an ordinary page — the
			// operator would read the first page as the one they asked for.
			await expectRejectedInput(client.listCoupons({}, { cursor: "not-a-real-cursor" }), "cursor");
		});

		// ── the registry reads, and the LWW edits that carry no money ──────

		test("shipping: listZones enumerates the registry, listMethods is scoped to ONE zone, and updateMethod is LWW", async () => {
			await client.createZone({ id: "reg-z-a", name: "Zone A" });
			await client.createZone({ id: "reg-z-b", name: "Zone B" });
			await client.createMethod("reg-z-a", { id: "reg-m-a1", name: "Ground", type: "flat_rate" });
			await client.createMethod("reg-z-a", { id: "reg-m-a2", name: "Free", type: "free_shipping" });
			await client.createMethod("reg-z-b", { id: "reg-m-b1", name: "Ground", type: "flat_rate" });

			// A CONTAINS, not an equality: the zone registry is store-wide and a tier
			// whose `reset()` is a documented no-op carries other slices' zones too.
			// What is under test is that the rows arrive unfiltered and unprojected.
			const zones = await client.listZones();
			expect(zones).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "reg-z-a", name: "Zone A" }),
					expect.objectContaining({ id: "reg-z-b", name: "Zone B" }),
				]),
			);

			// `listMethods` IS scoped, so this one CAN be exact — and the exactness is
			// the point: zone B's method must not leak into zone A's list, because the
			// console renders this list as "the methods of this zone".
			const methodsA = await client.listMethods("reg-z-a");
			expect(methodsA.map((m) => m.id).toSorted()).toEqual(["reg-m-a1", "reg-m-a2"]);
			expect(methodsA.every((m) => m.zoneId === "reg-z-a")).toBe(true);
			expect(methodsA.find((m) => m.id === "reg-m-a2")?.type).toBe("free_shipping");
			expect((await client.listMethods("reg-z-b")).map((m) => m.id)).toEqual(["reg-m-b1"]);

			// LWW: a method carries no money, so the edit takes no expected-value
			// token and the last writer simply wins. Both editable fields replace.
			const edited = await client.updateMethod("reg-m-a1", {
				name: "Ground (3-5 days)",
				type: "free_shipping",
			});
			expect(edited.ok && edited.value.name).toBe("Ground (3-5 days)");
			expect(edited.ok && edited.value.type).toBe("free_shipping");
			// Identity is NOT editable: the parent zone is where the method lives.
			expect(edited.ok && edited.value.zoneId).toBe("reg-z-a");

			expect(await client.updateMethod("reg-m-missing", { name: "X", type: "flat_rate" })).toEqual({
				ok: false,
				reason: "not_found",
			});
		});

		test("shipping: getRate reads one method's rate in one currency, and absence is null rather than an error", async () => {
			await client.createZone({ id: "gr-zone", name: "Get Rate" });
			// FREE SHIPPING, because the row below carries a threshold — and a
			// threshold is refused on a flat-rate method's rate.
			await client.createMethod("gr-zone", {
				id: "gr-method",
				name: "Free",
				type: "free_shipping",
			});

			// A method with no rate yet: the read is an ABSENCE, not a failure.
			expect(await client.getRate("gr-method", "USD")).toBeNull();

			await client.createRate("gr-method", {
				currency: "USD",
				amountCents: 1250,
				minSubtotalCents: 5000,
			});
			expect(await client.getRate("gr-method", "USD")).toEqual({
				methodId: "gr-method",
				currency: "USD",
				amountCents: 1250,
				// The free-shipping threshold rides the row and is NOT flattened to
				// zero — "no threshold" and "a threshold of nothing" are different.
				minSubtotalCents: 5000,
			});

			// A rate is per CURRENCY: the same method in another currency is absent.
			expect(await client.getRate("gr-method", "EUR")).toBeNull();
			// And so is a rate on a method that does not exist at all.
			expect(await client.getRate("gr-missing", "USD")).toBeNull();

			await client.deleteRate("gr-method", "USD");
			expect(await client.getRate("gr-method", "USD")).toBeNull();
		});

		test("tax: listTaxClasses enumerates the registry and updateTaxClass renames without orphaning its rates", async () => {
			await client.createZone({ id: "tcx-zone", name: "TC Zone" });
			await client.createTaxClass({ id: "tcx-standard", name: "Standard" });
			await client.createTaxClass({ id: "tcx-reduced", name: "Reduced" });

			// CONTAINS, for the store-wide reason the zone list gives above.
			expect(await client.listTaxClasses()).toEqual(
				expect.arrayContaining([
					{ id: "tcx-standard", name: "Standard" },
					{ id: "tcx-reduced", name: "Reduced" },
				]),
			);

			await client.createTaxRate({
				id: "tcx-rate",
				taxClassId: "tcx-standard",
				zoneId: "tcx-zone",
				rateBps: 2000,
			});

			// LWW rename — a class carries no money, so no CAS token.
			const renamed = await client.updateTaxClass("tcx-standard", { name: "Standard VAT" });
			expect(renamed.ok && renamed.value).toEqual({ id: "tcx-standard", name: "Standard VAT" });
			// THE ID IS THE REFERENT: a rename must not orphan the rates pointing at
			// it, which is the whole reason the id is not editable here.
			expect(
				(await client.listTaxRates("tcx-zone")).find((r) => r.id === "tcx-rate")?.taxClassId,
			).toBe("tcx-standard");
			expect(await client.listTaxClasses()).toEqual(
				expect.arrayContaining([{ id: "tcx-standard", name: "Standard VAT" }]),
			);

			expect(await client.updateTaxClass("tcx-missing", { name: "X" })).toEqual({
				ok: false,
				reason: "not_found",
			});
		});

		test("tax: deleteTaxClass counts BOTH kinds of referent before it will delete", async () => {
			expect(await client.deleteTaxClass("tcd-never-existed")).toEqual({
				ok: false,
				reason: "not_found",
			});

			// (a) A class a RATE points at.
			await client.createZone({ id: "tcd-zone", name: "TCD Zone" });
			await client.createTaxClass({ id: "tcd-rated", name: "Rated" });
			await client.createTaxRate({
				id: "tcd-rate",
				taxClassId: "tcd-rated",
				zoneId: "tcd-zone",
				rateBps: 1000,
			});
			// The REASON and the COUNT both matter: this delete is the one on the
			// surface that reports HOW MANY referents block it, so the console can
			// say what is in the way instead of the generic "delete the children
			// first".
			expect(await client.deleteTaxClass("tcd-rated")).toEqual({
				ok: false,
				reason: "in_use_by_rates",
				count: 1,
			});
			expect(await client.deleteTaxRate("tcd-rate")).toEqual({ ok: true });
			expect(await client.deleteTaxClass("tcd-rated")).toEqual({ ok: true });

			// (b) A class a PRODUCT points at — the other aggregate entirely, which
			// is why this delete has a result type of its own.
			await client.createTaxClass({ id: "tcd-priced", name: "Priced" });
			const productId = await tier.arrange.product({
				productId: "tcd-product",
				sku: "TCD-SKU-1",
				price: { amount: 1000, currency: "USD" },
				idempotencyKey: "tcd-seed-1",
			});
			const before = await products.getProduct(productId);
			expect(before).not.toBeNull();
			const assigned = await products.updateProduct(
				productId,
				{ expectedUpdatedAt: before!.updatedAt, taxClass: "tcd-priced" },
				"tcd-assign-1",
			);
			expect(assigned.ok).toBe(true);

			expect(await client.deleteTaxClass("tcd-priced")).toEqual({
				ok: false,
				reason: "in_use_by_products",
				count: 1,
			});

			// Clear the reference and the same delete goes through — the guard is
			// referential, never a tombstone.
			const assignedRow = await products.getProduct(productId);
			const cleared = await products.updateProduct(
				productId,
				{ expectedUpdatedAt: assignedRow!.updatedAt, taxClass: null },
				"tcd-clear-1",
			);
			expect(cleared.ok).toBe(true);
			expect(await client.deleteTaxClass("tcd-priced")).toEqual({ ok: true });
		});

		test("coupons: an edit may not blank the economic axis the coupon's immutable type requires", async () => {
			// Issue #75: this rule lived ONLY in the console's form parser, so a
			// direct caller could blank a live coupon's discount and leave a coupon
			// that discounts nothing. It is a rule of the SURFACE, so both tiers owe
			// it — which is why this case is shared rather than transport-local.
			expect(
				(
					await client.createCoupon({
						id: "econ-fixed",
						code: "ECON-FIXED",
						type: "fixed_amount",
						amountCents: 500,
						currency: "USD",
					})
				).ok,
			).toBe(true);
			expect(
				(
					await client.createCoupon({
						id: "econ-pct",
						code: "ECON-PCT",
						type: "percentage",
						rateBps: 1500,
					})
				).ok,
			).toBe(true);

			// The edit body is all-optional and an OMITTED field means null, which is
			// exactly how the blanking happened: omitting `amountCents` on a
			// fixed-amount coupon is a request to clear it.
			const blankedAmount = await client.updateCoupon("econ-fixed", { maxUses: 5 });
			expect(blankedAmount.ok).toBe(false);
			// The REASON only — never the status. A refusal the caller renders as
			// generic copy is the contract; which code carried it is transport.
			expect(!blankedAmount.ok && blankedAmount.reason).toBe("error");

			const blankedRate = await client.updateCoupon("econ-pct", { maxUses: 5 });
			expect(blankedRate.ok).toBe(false);
			expect(!blankedRate.ok && blankedRate.reason).toBe("error");

			// The refusal happens BEFORE any write: the coupons are untouched.
			expect((await client.getCoupon("ECON-FIXED"))?.amountCents).toBe(500);
			expect((await client.getCoupon("ECON-FIXED"))?.maxUses).toBeNull();
			expect((await client.getCoupon("ECON-PCT"))?.rateBps).toBe(1500);

			// Restating the required axis is what an honest edit looks like, and it
			// goes through.
			const honest = await client.updateCoupon("econ-fixed", { amountCents: 600, maxUses: 5 });
			expect(honest.ok && honest.value.amountCents).toBe(600);
			expect(honest.ok && honest.value.maxUses).toBe(5);

			// A coupon that is not there is `not_found`, not the economics refusal —
			// the fetch-then-validate read must not turn a missing row into a 400.
			expect(await client.updateCoupon("econ-missing", { amountCents: 100 })).toEqual({
				ok: false,
				reason: "not_found",
			});
		});
	});
}

// ── the delivery check's scope, asserted by the COMPILER ──────────────────
//
// TRANSPORT-AGNOSTIC because it is a property of the PORT rather than of either
// implementation, which is why it belongs here and not beside one of them.
//
// The scope must stay exactly `{ orderId?: string }`. The operator-only raw-email
// scope is not "refused" by this port, it is UNREPRESENTABLE — and the only honest
// way to assert that is to ask the compiler, because a test cannot call a
// signature that does not exist. Both directions are pinned: the one key must
// typecheck, and no other key may.

type EntitlementScope = Parameters<CommerceClient["checkEntitlement"]>[0];

/** Exhaustiveness: a scope with only `orderId` is a COMPLETE `EntitlementScope`,
 *  so no other key is required, and this assignment is what proves it. */
const completeScope: Required<EntitlementScope> = { orderId: "order-1" };
void completeScope;

// The raw-email scope: the field the other surface had and this port must never
// grow.
// @ts-expect-error — `buyerRef` is not part of the scope this port accepts.
const withBuyerRef: EntitlementScope = { orderId: "order-1", buyerRef: "someone@example.test" };
void withBuyerRef;

// And nothing else either: an unknown key is a type error rather than a silently
// ignored field, which is what keeps a future "just pass the customer id" from
// compiling.
// @ts-expect-error — the scope carries no customer identity of any kind.
const withCustomerId: EntitlementScope = { orderId: "order-1", customerId: "cus_1" };
void withCustomerId;
