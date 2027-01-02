/**
 * The commerce composition root (work order 02, D6).
 *
 * Storefront routes, sync hooks and entitlement checks obtain their
 * `CommerceClient` here. Before INC-A6 six modules
 * hand-rolled the same four-line HTTP-client construction — four of them behind
 * a near-identical private helper, two inline — across NINETEEN call sites, so
 * the cut-over to in-process commerce would have been a six-file diff with six
 * chances to miss one. It was a one-line diff in this file instead, and
 * INC-D3a has now deleted the other arm outright.
 *
 * NOT ROUTED THROUGH HERE, deliberately: the four admin surfaces
 * (`admin-orders-surface`, `admin-products-surface`, `admin-rules-surface`,
 * `reporting-settings-surface`). They are their own ports rather than
 * implementations of this one, and `makeAdminClients` constructs them; INC-D3b
 * deleted the HTTP arm of each, leaving one in-process implementation apiece.
 *
 * `storefront/shopper-state`
 * (`storefront/shopper-state-route.ts`) constructs `InProcessCommerceClient`
 * directly. It runs on every uncached page a shopper with a cart or session
 * loads and only reads (`getShopperState`: a cart document, a session
 * document and that customer's bulk-revoke watermark), so it needs no payment
 * gateways and no login email sender — and
 * building them here would cost the kv reads `resolvePaymentGateways` makes on
 * every call. Any route that can take a payment or send mail comes through here.
 */

import { makeLoginEmailSender } from "../email/ctx-email-sender.js";
import { readCodCheckoutPolicy, recordCodCapRefusal } from "../payments/cash-on-delivery.js";
import { resolvePaymentGateways } from "../payments/resolve-payment-gateways.js";
import { checkoutRequiresBuyerAddress } from "../payments/stripe-account-country.js";
import type { CommerceClient } from "../product-commerce/commerce-client.js";
import type { PluginContext } from "../types.js";
import {
	ABANDON_CANCEL_CALL_MS,
	createInProcessCatalogClient,
	InProcessCommerceClient,
} from "./in-process-commerce-client.js";
import { getTaxCalculator } from "./tax-calculator-slot.js";

/** The storefront listing needs commerce and price display, with no gateway configuration reads. */
export function makeCatalogCommerceClient(
	ctx: PluginContext,
): Pick<CommerceClient, "getCommerceBatch" | "getShopPriceDisplay"> {
	return createInProcessCatalogClient(ctx, getTaxCalculator() !== undefined);
}

/**
 * One client per invocation, matching the request-scoped lifecycle the
 * storefront routes already had: a client is cheap, and its adapters are
 * request-scoped over `ctx`.
 *
 * Async because resolving the payment gateways reads kv; the signature stayed
 * `Promise`-shaped across the mode collapse so the nineteen call sites did not
 * have to change again.
 *
 * The client constructs every commerce adapter over `ctx.storage`, so a context
 * with no document store fails HERE, at construction, naming what is missing —
 * never several frames later inside a storefront route.
 */
export async function makeCommerceClient(ctx: PluginContext): Promise<CommerceClient> {
	// The payment gateways the service used to wire from env are resolved HERE,
	// because resolving them is asynchronous (kv) and the client's constructor is
	// not: Stripe, the method storefront checkout actually uses
	// (`PAYMENT_METHOD` in `checkout-routes.ts`). An unconfigured one is omitted
	// from the map, which the domain refuses loudly rather than minting an
	// unpayable order. `resolvePaymentGateways` is shared with `makeAdminClients`,
	// so console refunds reach the same gateways checkout charged through.
	const taxCalculator = getTaxCalculator();
	return new InProcessCommerceClient(ctx, {
		// ADR-0044: the cod gateway is ALWAYS armed at checkout, so a same-key replay
		// of an order placed while COD was on still finds it once it is switched off.
		// Whether a FRESH COD placement is accepted is the domain's call, from the
		// policy below.
		gateways: await resolvePaymentGateways(ctx, { cashOnDelivery: "always" }),
		// Lazy: three kv reads, only when the buyer chose cash on delivery. Fails soft
		// to COD off.
		resolveOfflinePolicy: () => readCodCheckoutPolicy(ctx),
		// #700: which open-order cap refused a COD placement, for the Settings line.
		// Throttled to one kv write a minute per cap per isolate, fail-soft.
		onOfflineCapRefusal: (caps) => recordCodCapRefusal(ctx, caps),
		// ADR-0030: the site's registered calculator, if any (`createOttaPlugin`);
		// absent ⇒ the built-in rate table.
		...(taxCalculator !== undefined ? { taxCalculator } : {}),
		// Lazy: only the login request sends mail, and building the sender reads kv.
		// `undefined` when the host has no EmDash email provider (`ctx.email` absent)
		// — the unconfigured arm. The LOGIN sender, with its short ceiling: the send
		// is awaited inline.
		resolveEmailSender: () => makeLoginEmailSender(ctx),
		// Lazy too: only "Start a new cart" that actually cancelled an order uses it
		// (QA2 X4). Built with the cancel's own short, fixed bound — not checkout's.
		resolveWithdrawGateways: () =>
			// ADR-0044: withdrawing intents only — a COD order has none to withdraw.
			resolvePaymentGateways(ctx, {
				requestTimeoutMs: ABANDON_CANCEL_CALL_MS,
				cashOnDelivery: "never",
			}),
		// Issue #382: an India-based Stripe account needs every buyer's name and
		// address. A kv read of the cached account country — Stripe is asked only
		// when nothing usable is cached (see stripe-account-country.ts).
		resolveAddressRequired: () => checkoutRequiresBuyerAddress(ctx),
	});
}
