/**
 * The site's own middleware. It decides two things: whether a state-changing
 * request may reach a storefront route at all (the origin check, below), and
 * who may be served a stored copy of a storefront page (ADR-0024).
 *
 * THE SETUP CLAIM (ADR-0042) runs first. While EmDash setup is not complete,
 * every `/_emdash/*` route (bar three that cannot create a user) is refused
 * unless the request carries the one-time setup token, so the first admin is
 * whoever holds the deployer's link, not whoever reaches the wizard first.
 * Once setup is seen complete the gate is cached as inert for the isolate and
 * costs nothing; a storefront request never reaches its database at all. The
 * rule, the token's source and the cookie live in `lib/setup-claim.ts`. Off in
 * the playground build, whose per-visitor databases EmDash creates claimed.
 *
 * THE ORIGIN CHECK (CSRF, ADR-0006; issue #376). Every non-safe request to a
 * storefront route is refused with a 403 when it carries a present-but-foreign
 * `Origin` — before any endpoint runs, reads a body or touches a cookie. The
 * rule, its exemptions (`/_*`, the Stripe webhook) and the one refusal it
 * answers with live in `lib/origin-guard.ts`. It used to be a call each
 * endpoint made first; here it is default-deny, so a new endpoint cannot ship
 * unguarded by forgetting it.
 *
 * THE CACHING RULE.
 * A page whose chrome draws the shopper's own state is PER-SHOPPER. For a theme
 * that opts into the shopper's state (`ThemeModule.chrome.shopperState`: the
 * cart count and the signed-in label on every page — QA U-12, U-14; Tempered
 * does), a request carrying a cart cookie can render that shopper's cart count
 * into the header of any page, and one carrying a session cookie their
 * signed-in state. Its HTML
 * is sent `private, no-store` and kept out of Astro's route cache — it must
 * never be stored and replayed to anyone else.
 *
 * A request with NEITHER cookie gets the neutral header (no count, "Account"),
 * the same for every such visitor, and its caching is left alone: that is the
 * copy a shared cache may hold. A shopper WITH a cookie can at worst be handed
 * that neutral copy by a cache that ignores cookies — a header missing their
 * state, never someone else's. (A CDN rule that bypasses the cache when
 * `otta_cart` or `otta_session` is present gives them their own.)
 *
 * (The admin-only live theme preview this file used to handle is gone with the
 * admin's theme picker: the store ships one theme, Tempered.)
 *
 * WHY MIDDLEWARE AND NOT THE STOREFRONT SHELL. A `Cache-Control` header can only
 * be set by the PAGE (or middleware) — a layout renders while the body may
 * already be streaming — and every storefront page would otherwise repeat it.
 *
 * ORDER. EmDash's middlewares are all `order: "pre"`, so they have run by the
 * time this does.
 *
 * TWO CACHES. `Cache-Control: private, no-store` keeps a page out of HTTP
 * caches, but NOT out of Astro's route cache (e.g. Workers Cache on
 * Cloudflare): the adapter derives that cache's TTL from the route-cache
 * options, not from the header, and a stored entry is served without running
 * middleware again. So, as EmDash does for its own session-specific responses,
 * every per-shopper page also calls `context.cache.set(false)` — both before
 * AND after `next()`: in Astro 7 any later `cache.set(options)` (a page's
 * `Astro.cache.set(hint)`) clears the disabled flag again, and the route cache
 * reads the options only once `next()` has returned, so the call after the page
 * is the one that counts. With no cache provider configured it is a no-op.
 *
 * SCOPE of the caching rule. Storefront GET/HEAD only. `/_emdash/*` (the admin and its API) and
 * `/_astro/*`, `/_image` (assets) are passed straight through, as is every
 * write — with ONE exception that runs first: EmDash's public media route never
 * serves a key under `dl/`, where
 * paid downloads live (issue #376; `lib/media-deny.ts`). Paid files belong in
 * the private DOWNLOADS bucket, never MEDIA; this is the backstop for one put
 * in the wrong bucket by hand.
 *
 * ONE WRITE IS LOOKED AT, too (issue #405): a plugin-route write (POST, PUT or
 * PATCH — any method but GET, HEAD, DELETE and OPTIONS) that attaches a
 * download file has its key `head()`ed in the DOWNLOADS bucket before EmDash
 * dispatches it, because the plugin cannot reach R2 and a key with no object
 * would 404 every buyer (`lib/download-attach-guard.ts`). Every other write
 * passes through.
 *
 * THE RATE LIMIT (issues #91, #29). Right after the origin check, the
 * anonymous writes (cart, checkout) and the sign-in requests are counted per
 * client IP against a Cloudflare Rate Limiting binding, and answered 429 over
 * the limit. Without the binding it lets everything through. The route list,
 * the limits and why the site's in-process plugin calls are not counted twice
 * live in `lib/rate-limit.ts`.
 *
 * THE PAY PAGE'S PERMISSIONS-POLICY (issue #108). EmDash stamps
 * `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()` on
 * any response that has none, and `payment=()` keeps Google Pay (and the other
 * Payment Request wallets in Chromium browsers) out of the Payment Element: its
 * frames cannot reach the Payment Request API. Safari ignores the header; Apple
 * Pay there needs the domain registered with Stripe (DEPLOYMENT.md §3).
 * `/checkout/pay` — the one page that loads Stripe.js (ADR-0012) — answers with
 * the same policy but `payment` allowed for this origin and Stripe.js's frames.
 * The header is SET here, so it wins whichever middleware runs first, and
 * EmDash's finalize only fills one in when none is present. Every other route
 * keeps EmDash's baseline.
 */
import type { APIContext, MiddlewareNext } from "astro";
import { SESSION_COOKIE_NAME } from "@urumi.ai/otta-plugin";
import { defineMiddleware } from "astro:middleware";
import { env } from "virtual:emdash/env";
import { readCartId } from "./lib/cart-cookie.js";
import { attachBucketFrom, guardAttachDownload } from "./lib/download-attach-guard.js";
import { UPLOAD_MIN_ROLE } from "./lib/download-upload.js";
import { isPrivateDownloadMediaRequest } from "./lib/media-deny.js";
import { PRIVATE_NO_STORE } from "./lib/no-store.js";
import { rejectCrossOrigin } from "./lib/origin-guard.js";
import { enforceRateLimit, refuseCodAttestHeader } from "./lib/rate-limit.js";
import { isPlaygroundBuild, playgroundGate, withPlaygroundBanner } from "./lib/playground-gate.js";
import { setupClaimGate } from "./lib/setup-claim.js";
import { themeFor } from "./themes/registry.js";
import { DEFAULT_THEME_ID } from "./themes/manifest.js";

/** `Cache-Control` for a page that drew one shopper's state — the site's ONE
 *  private, no-store constant, under the name its callers already use. */
export { PRIVATE_NO_STORE as PER_SHOPPER_NO_STORE } from "./lib/no-store.js";

/** The route whose page mounts Stripe's Payment Element. */
const PAY_ROUTE = "/checkout/pay";

/** The pay page's `Permissions-Policy`: EmDash's baseline, with `payment`
 *  opened to this origin and the frames Stripe.js starts (`js.stripe.com` and
 *  its `*.js.stripe.com` subdomains — Stripe's own `frame-src` list). */
export const PAY_PERMISSIONS_POLICY =
	'camera=(), microphone=(), geolocation=(), payment=(self "https://js.stripe.com" "https://*.js.stripe.com")';

/** Set one header. A `Response` built by `Response.redirect()` (or handed
 *  through from elsewhere) can carry IMMUTABLE headers, so a refusal to set is
 *  answered by copying the response rather than by sending it without. */
function withHeader(response: Response, name: string, value: string): Response {
	try {
		response.headers.set(name, value);
		return response;
	} catch {
		const copy = new Response(response.body, response);
		copy.headers.set(name, value);
		return copy;
	}
}

/** Mark a response private (never sent cacheable — see `withHeader`). */
function noStore(response: Response, value: string = PRIVATE_NO_STORE): Response {
	return withHeader(response, "Cache-Control", value);
}

/** Opt this request out of Astro's route cache (see TWO CACHES above). */
function skipRouteCache(context: { cache?: { set(options: false): void } }): void {
	context.cache?.set(false);
}

/** Whether this build runs the setup-claim gate: every build but the
 *  playground (a build-time define, `false` in the storefront build). */
export function setupClaimApplies(): boolean {
	return !isPlaygroundBuild();
}

export const onRequest = defineMiddleware(async (context, next) => {
	const response = await handle(context, next);
	return context.routePattern === PAY_ROUTE
		? withHeader(response, "Permissions-Policy", PAY_PERMISSIONS_POLICY)
		: response;
});

async function handle(context: APIContext, next: MiddlewareNext): Promise<Response> {
	// Before anything else: an unclaimed store's EmDash routes are the deployer's
	// alone (ADR-0042). A few prefix tests and a decodeURI, then nothing, for a
	// storefront request.
	if (setupClaimApplies()) {
		const unclaimed = await setupClaimGate().check(context, env);
		if (unclaimed !== null) return unclaimed;
	}

	// Playground only (the storefront build no-ops). Prices the sample
	// catalog before the page renders, and may answer the boot request
	// itself — a wait page, or a redirect from the CMS admin onto the shop.
	const gated = await playgroundGate(context);
	if (gated !== null) return gated;

	// ADR-0044 §7 (round 2, M1): the COD attestation header is the site's OWN, set
	// only on its in-process dispatch from /checkout/place when the write limit
	// exists. No outside request may carry it — refused before anything else, so a
	// direct call to the plugin mount can never present it.
	const attestRefused = refuseCodAttestHeader(context.request);
	if (attestRefused !== null) return attestRefused;

	// CSRF first: a refused write never reaches its endpoint.
	const forbidden = rejectCrossOrigin(context);
	if (forbidden !== null) return forbidden;
	// Per-IP limits on the anonymous writes and the login requests (#91, #29),
	// after CSRF so a refused forgery spends no budget. Fails open without the
	// binding (lib/rate-limit.ts).
	const limited = await enforceRateLimit(context, env);
	if (limited !== null) return limited;
	const proceed = async () => withPlaygroundBanner(await next());

	const { request, url, cookies } = context;
	// Every method that can carry a body — the guard decides (it gates all but
	// GET, HEAD, DELETE and OPTIONS, as EmDash's plugin route parses a JSON body
	// for POST, PUT and PATCH alike).
	const locals = context.locals as { user?: unknown; tokenScopes?: unknown };
	const refused = await guardAttachDownload(
		request,
		url,
		{ user: locals.user, tokenScopes: locals.tokenScopes },
		UPLOAD_MIN_ROLE,
		attachBucketFrom(env),
	);
	if (refused !== null) return refused;
	if (request.method !== "GET" && request.method !== "HEAD") return proceed();
	// Before the `/_` pass-through: the media route is under `/_emdash`. The same
	// plain 404 EmDash answers for a key it does not have, and never stored.
	if (isPrivateDownloadMediaRequest(url)) {
		return new Response("Not found", {
			status: 404,
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": PRIVATE_NO_STORE,
				"X-Content-Type-Options": "nosniff",
			},
		});
	}
	if (url.pathname.startsWith("/_")) return proceed();

	// A shopper with a cart or a session, on a theme whose chrome draws it. Every
	// such GET, not only pages (an endpoint or a redirect too): the HTML check
	// below is what decides the header.
	const hasCart = readCartId(cookies) !== undefined;
	const hasSession = (cookies.get(SESSION_COOKIE_NAME)?.value ?? "").length > 0;
	if (!hasCart && !hasSession) return proceed();
	// Constant for Tempered today (it sets shopperState); kept as a guard.
	const drawsShopper = themeFor(DEFAULT_THEME_ID).chrome?.shopperState === true;
	if (!drawsShopper) return proceed();
	skipRouteCache(context);
	const response = await proceed();
	// Again after the page (TWO CACHES above).
	skipRouteCache(context);
	const html = response.headers.get("Content-Type")?.includes("text/html") ?? false;
	return html ? noStore(response, PRIVATE_NO_STORE) : response;
}
