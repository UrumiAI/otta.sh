/**
 * PDP — a PLUGIN-OWNED PUBLIC ROUTE (Phase 2 §7 step 9, shape per
 * ADR-0003).
 *
 * Step 2.0's platform spike disproved the plan §4.1 fragment assumption:
 * `page:fragments` is trusted-plugin-only (em-dash
 * `packages/core/src/page/fragments.ts:5` — "Sandboxed plugins are never
 * invoked"; the runtime's contribution pass calls sandboxed plugins for
 * `page:metadata` only, whose contribution kinds carry no HTML), and Otta
 * must stay sandboxed (DEVELOPMENT.md §5). So the PDP is this public route:
 * the theme's thin Astro page at the clean path (`/products/[slug]`) runs
 * the tier-① CMS read, invokes this route with the content (in-process via
 * `locals.emdash.handlePublicPluginApiRoute` — the em-dash forms-plugin
 * pattern), and renders the returned view model + JSON-LD
 * (`<script type="application/ld+json">`). See
 * `adr/0003-storefront-plugin-routes.md` and
 * `storefront/page-fragments-spike.md`.
 *
 * The join itself (§4.2) is unchanged from the plan: CMS content +
 * commerce-service data meet in app code, keyed by `productId = CMS id` —
 * never a cross-database SQL join. Even this single lookup rides the
 * request-scoped batch loader, so the PDP exercises the same one-call path
 * the PLP proves at scale.
 */
import { isRetryableStorageBusy } from "@urumi.ai/otta-store-emdash";
import { createMoneyFormatter } from "@urumi.ai/otta-admin-presentation";
import { makeCommerceClient } from "../commerce/make-commerce-client.js";
import { CommerceBatchLoader } from "../catalog/commerce-batch-loader.js";
import { parseCommerceBatchItem } from "../catalog/commerce-view.js";
import { joinProduct } from "../catalog/join-product.js";
import { buildProductJsonLd } from "../catalog/product-json-ld.js";
import { priceDisplayOrEntered, withShopDisplayPrice } from "../catalog/shop-display.js";
import type { CommerceClient } from "../product-commerce/commerce-client.js";
import type { PluginContext, RouteHandler } from "../types.js";
import { buildProductViewModel, type ProductViewModel } from "./product-view-model.js";
import { parseCmsProductContent, sanitizeLocale } from "./route-input.js";
import { readStorefrontSettings } from "./storefront-settings.js";

/** Public route name — dispatched at
 *  `POST /_emdash/api/plugins/otta/storefront/product`. */
export const STOREFRONT_PRODUCT_ROUTE = "storefront/product";

export interface PdpRouteInput {
	/** The tier-① CMS product content (validated here — the route is public). */
	content?: unknown;
	/** BCP-47 tag for price formatting; garbage falls back, never fails. */
	locale?: unknown;
}

export type PdpRouteResult =
	| {
			ok: true;
			product: ProductViewModel;
			jsonLd: Record<string, unknown>;
			/** The EFFECTIVE cart-hold window in whole minutes — the admin's saved
			 *  `holdTtlMinutes` (or its default), the same value an add from this page
			 *  stamps its deadline with (issue #127). The hold note states THIS rather
			 *  than a hard-coded default. */
			cartHoldMinutes: number;
			/** Whether to show shoppers the hold note (the admin's `showHoldTimer`;
			 *  off by default, and off when the read fails). */
			showHoldTimer: boolean;
	  }
	| { ok: false; error: "INVALID_CONTENT" }
	| RenderGuardFailure;

/**
 * The store is too busy right now: a compare-and-set budget ran out or the host
 * aborted a transaction as retryable. The step that gave up wrote nothing, so the
 * caller may try again — the site answers it with a 503 and `Retry-After`.
 * `retryable` is on the wire so a caller need not know the token to act on it.
 */
export interface RenderBusy {
	ok: false;
	error: "BUSY";
	retryable: true;
}

/** Everything {@link renderGuard} itself can answer with. Every public storefront
 *  result union ends in this, so a new guard answer reaches every consumer's
 *  exhaustiveness check at once. */
export type RenderGuardFailure = { ok: false; error: "RENDER_FAILED" } | RenderBusy;

/**
 * Unexpected-failure guard for the PUBLIC storefront handlers: an uncaught
 * throw would surface through em-dash's route envelope as
 * `ROUTE_ERROR: <error.message>` (`handleSandboxedRoute`,
 * `emdash-runtime.ts:3563-3571`) — leaking internals (e.g. a `cents()`
 * RangeError describing a malformed upstream amount) to anonymous callers.
 * Expected rejections keep their structured shapes; anything else is logged
 * server-side and collapsed to a message-free answer:
 *
 *  - storage pressure ({@link isRetryableStorageBusy}) → `BUSY`, retryable. It is
 *    not a render failure: nothing was written by the refused step, and telling
 *    the shopper "something went wrong" instead of "try again" loses the sale;
 *  - everything else → `RENDER_FAILED`.
 */
export async function renderGuard<T>(
	route: string,
	render: () => Promise<T>,
): Promise<T | RenderGuardFailure> {
	try {
		return await render();
	} catch (err) {
		if (isRetryableStorageBusy(err)) {
			// A warn, not an error: this is load, not a defect. The log keeps the
			// operation/attempts for measurement; the envelope carries none of it.
			console.warn(`[otta] ${route} busy (retryable storage contention):`, err);
			return { ok: false, error: "BUSY", retryable: true };
		}
		console.error(`[otta] ${route} render failed:`, err);
		return { ok: false, error: "RENDER_FAILED" };
	}
}

/** One loader per invocation = the plan's request-scoped lifecycle
 *  (§4.3.2): no cross-request cache in v1 (pre-approved decision 3). Async
 *  because it awaits the write-gate token from write-only kv (ADR-0007):
 *  `getCommerceBatch` is a POST *read* the service gate blocks without
 *  `X-Service-Token` — so PDP/PLP genuinely depend on kv provisioning when the
 *  service secret is set. Undefined ⇒ no header ⇒ pre-gate wire. */
export async function createCommerceLoader(ctx: PluginContext): Promise<CommerceBatchLoader> {
	return commerceLoaderFor(await makeCommerceClient(ctx));
}

export function commerceLoaderFor(
	client: Pick<CommerceClient, "getCommerceBatch">,
): CommerceBatchLoader {
	return new CommerceBatchLoader(async (ids) =>
		(await client.getCommerceBatch(ids)).map(parseCommerceBatchItem),
	);
}

export function createPdpRouteHandler(): RouteHandler<PdpRouteInput> {
	// Caveat (public route, reachable directly): the caller-supplied
	// `content` is NOT independently verified against the CMS — the route
	// joins whatever content it is handed with public-by-design commercial
	// data, so a fabricated call yields at worst a view model for invented
	// content; no privileged data path exists here.
	return (routeCtx, ctx): Promise<PdpRouteResult> =>
		renderGuard(STOREFRONT_PRODUCT_ROUTE, async () => {
			const content = parseCmsProductContent(routeCtx.input.content);
			if (content === null) {
				return { ok: false, error: "INVALID_CONTENT" } as const;
			}
			const locale = sanitizeLocale(routeCtx.input.locale);

			const client = await makeCommerceClient(ctx);
			const [commerce, settings, display] = await Promise.all([
				commerceLoaderFor(client).load(content.id),
				// One settings read; a failed one shows no hold note rather than failing the page.
				readStorefrontSettings(STOREFRONT_PRODUCT_ROUTE, client),
				// A failed read shows the stored price rather than failing the page.
				priceDisplayOrEntered(STOREFRONT_PRODUCT_ROUTE, () => client.getShopPriceDisplay()),
			]);
			// null covers unsynced / soft-deleted / batch-omitted identically
			// (§4.2): the page renders not-purchasable instead of 500ing. The
			// prices are then shown as the store's tax display says (#423) — on
			// the page and in the JSON-LD offer alike.
			const joined = withShopDisplayPrice(joinProduct(content, commerce), display);

			return {
				ok: true as const,
				product: buildProductViewModel(joined, createMoneyFormatter(locale), display),
				jsonLd: buildProductJsonLd(joined),
				cartHoldMinutes: settings.holdTtlMinutes,
				showHoldTimer: settings.showHoldTimer,
			};
		});
}
