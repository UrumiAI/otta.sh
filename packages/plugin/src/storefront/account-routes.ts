/**
 * Storefront customer account — PLUGIN-OWNED PUBLIC ROUTES (Phase 5 §9, shape
 * per ADR-0003 and the cart-routes precedent). Thin: each route validates
 * input → calls the in-process `CommerceClient` from `makeCommerceClient` →
 * serializes the (already-typed) result. The plugin holds NO customer/session
 * state.
 *
 * ── Platform-verified deviation from plan §4's session-cookie wording ──────
 * Plan §4 has the plugin route set/read the session cookie directly. That is
 * DISPROVEN by the same em-dash platform verification already documented in
 * `cart-routes.ts`: sandboxed-plugin routes are cookie-blind in BOTH directions
 * — `apiSuccess`/`res.json()` (`packages/core/src/api/error.ts`,
 * `packages/workerd/src/sandbox/runner.ts`) give a route no channel to emit
 * `Set-Cookie`, and `sanitizeHeadersForSandbox`
 * (`packages/core/src/plugins/request-meta.ts`) strips `cookie`/`set-cookie`
 * from the inbound headers. So, exactly like cart-routes:
 *   - login/verify returns a session-cookie DESCRIPTOR for the theme's
 *     first-party Astro layer to apply on ITS OWN response (`Astro.cookies.set`);
 *   - every authenticated route takes `sessionToken` as plain route input (the
 *     theme shim reads its own cookie and passes the value through), never a
 *     cookie the sandbox can read.
 * The service remains the sole authority on identity — it derives `customerId`
 * from the bearer token (§4); this layer only transports it.
 */
import { isIdToken, LOGIN_TOKEN_MAX } from "../commerce/commerce-input.js";
import { makeCommerceClient } from "../commerce/make-commerce-client.js";
import type {
	AccountOrderWire,
	AddressWire,
	OrderSummaryWire,
} from "../product-commerce/commerce-client.js";
import type { RouteHandler } from "../types.js";
import { resolveLoginLinkUrl } from "./login-link.js";
import { renderGuard, type RenderGuardFailure } from "./pdp-route.js";
import { isWellFormedText } from "@urumi.ai/otta-domain";

// ── Public route names ──────────────────────────────────────────────────
export const ACCOUNT_LOGIN_REQUEST_ROUTE = "storefront/account/login/request";
export const ACCOUNT_LOGIN_VERIFY_ROUTE = "storefront/account/login/verify";
export const ACCOUNT_ORDERS_ROUTE = "storefront/account/orders";
export const ACCOUNT_ORDER_ROUTE = "storefront/account/order";
export const ACCOUNT_ADDRESSES_ROUTE = "storefront/account/addresses";
export const ACCOUNT_LOGOUT_ROUTE = "storefront/account/logout";
/** End every session of the signed-in customer, including the current one. */
export const ACCOUNT_LOGOUT_EVERYWHERE_ROUTE = "storefront/account/logout-everywhere";
/** Who the session is — its customer's email — for a storefront that greets a
 *  signed-in shopper or prefills their checkout. */
export const ACCOUNT_ME_ROUTE = "storefront/account/me";

/** Where an unauthenticated account request is redirected. */
export const ACCOUNT_LOGIN_PATH = "/account/login";
/** Where a successful login lands. */
export const ACCOUNT_ORDERS_PATH = "/account/orders";

/** The session-cookie name — one constant so the descriptor and the theme
 *  shim's read side never drift. */
export const SESSION_COOKIE_NAME = "otta_session";

/** The session-cookie INTENT descriptor a login route returns for the theme
 *  shim to apply on its own response (see module doc). */
export interface SessionCookieDescriptor {
	name: string;
	value: string;
	httpOnly: true;
	secure: true;
	sameSite: "lax";
	path: string;
	/** Absolute expiry (ISO-8601) mirroring the session's own `expiresAt`. */
	expiresAt: string;
}

function sessionCookieDescriptor(token: string, expiresAt: string): SessionCookieDescriptor {
	return {
		name: SESSION_COOKIE_NAME,
		value: token,
		httpOnly: true,
		secure: true,
		sameSite: "lax",
		path: "/",
		expiresAt,
	};
}

/** Exported for reuse (e.g. `storefront/shopper-state-route.ts`) rather than each
 *  route re-inlining the same `typeof value === "string" && value.length > 0`
 *  guard. `cart-routes.ts` keeps its own copy (pre-existing, out of scope here). */
export function isNonEmptyString(value: unknown): value is string {
	// Well-formed text too (review R3-B X1): no lone surrogate, no NUL.
	return typeof value === "string" && value.length > 0 && isWellFormedText(value);
}

// ── Input / result shapes (hand-validated — the routes are PUBLIC) ─────────

export interface AccountLoginRequestInput {
	email?: unknown;
}
export type AccountLoginRequestResult =
	| { ok: true }
	| { ok: false; error: "INVALID_INPUT" }
	| RenderGuardFailure;

export interface AccountLoginVerifyInput {
	challengeId?: unknown;
	token?: unknown;
}
export type AccountLoginVerifyResult =
	| { ok: true; cookie: SessionCookieDescriptor; redirectTo: string }
	| { ok: false; error: "INVALID_INPUT" }
	| { ok: false; reason: "EXPIRED" | "INVALID" | "CONSUMED" }
	| RenderGuardFailure;

export interface AccountSessionInput {
	sessionToken?: unknown;
}
export type AccountOrdersResult =
	| { ok: true; orders: OrderSummaryWire[] }
	| { ok: false; redirectTo: string }
	| RenderGuardFailure;

export interface AccountOrderInput {
	sessionToken?: unknown;
	orderId?: unknown;
}
export type AccountOrderResult =
	| { ok: true; order: AccountOrderWire }
	| { ok: false; error: "NOT_FOUND" }
	| { ok: false; redirectTo: string }
	| RenderGuardFailure;

/** Logout always answers the same: the session (if any) is revoked, and the
 *  theme clears its cookie and goes home. */
export interface AccountLogoutResult {
	ok: true;
	clearCookie: { name: string; path: string };
	redirectTo: string;
}

/** A session token longer than this is not one we minted — it is dropped
 *  without a store round trip. Shared with the checkout's place input, which
 *  carries the same bearer. */
export const MAX_SESSION_TOKEN_LENGTH = 512;

/** `ok: false` is "not signed in" — no session, or one that no longer resolves —
 *  with the login path, like every other account read. Never an error: a page
 *  that asks is rendering for a signed-out shopper too. */
export type AccountMeResult =
	| { ok: true; email: string }
	| { ok: false; redirectTo: string }
	| RenderGuardFailure;

export type AccountAddressesResult =
	| { ok: true; addresses: AddressWire[] }
	| { ok: false; redirectTo: string }
	| RenderGuardFailure;

/** Issue a challenge and email the magic link — generic success regardless of
 *  account existence or throttling (§9 Risk 4). The link is the operator's
 *  configured sign-in page and nothing request-derived — not the input, not the
 *  request's origin (see `login-link.ts`). */
export function createAccountLoginRequestHandler(): RouteHandler<AccountLoginRequestInput> {
	return (routeCtx, ctx): Promise<AccountLoginRequestResult> =>
		renderGuard(ACCOUNT_LOGIN_REQUEST_ROUTE, async () => {
			const email = routeCtx.input.email;
			if (!isNonEmptyString(email)) return { ok: false, error: "INVALID_INPUT" } as const;
			const verifyPageUrl = await resolveLoginLinkUrl(ctx);
			await (
				await makeCommerceClient(ctx)
			).requestLoginLink(email, verifyPageUrl === undefined ? {} : { verifyPageUrl });
			return { ok: true as const };
		});
}

/** `POST /auth/login/verify` proxy — on success returns the session-cookie
 *  descriptor + redirect for the theme shim to apply. */
export function createAccountLoginVerifyHandler(): RouteHandler<AccountLoginVerifyInput> {
	return (routeCtx, ctx): Promise<AccountLoginVerifyResult> =>
		renderGuard(ACCOUNT_LOGIN_VERIFY_ROUTE, async () => {
			const { challengeId, token } = routeCtx.input;
			if (!isNonEmptyString(challengeId) || !isNonEmptyString(token)) {
				return { ok: false, error: "INVALID_INPUT" } as const;
			}
			// A challenge id or token no store could have minted is an INVALID LINK —
			// the answer a tampered or truncated link deserves — not the client's
			// thrown input error, which renderGuard would report as RENDER_FAILED and
			// the site as an outage (QA U-6).
			if (!isIdToken(challengeId) || token.length > LOGIN_TOKEN_MAX) {
				return { ok: false as const, reason: "INVALID" as const };
			}
			const result = await (await makeCommerceClient(ctx)).verifyLogin(challengeId, token);
			if (!result.ok) return { ok: false as const, reason: result.reason };
			return {
				ok: true as const,
				cookie: sessionCookieDescriptor(result.sessionToken, result.expiresAt),
				redirectTo: ACCOUNT_ORDERS_PATH,
			};
		});
}

/** Revoke the session. Idempotent and uniform: no token, an unknown token and a
 *  live one all answer the same, with the cookie the theme must clear. */
export function createAccountLogoutHandler(): RouteHandler<AccountSessionInput> {
	return (routeCtx, ctx): Promise<AccountLogoutResult | RenderGuardFailure> =>
		renderGuard(ACCOUNT_LOGOUT_ROUTE, async () => {
			const sessionToken = routeCtx.input.sessionToken;
			if (isNonEmptyString(sessionToken) && sessionToken.length <= MAX_SESSION_TOKEN_LENGTH) {
				await (await makeCommerceClient(ctx)).logout(sessionToken);
			}
			return {
				ok: true as const,
				clearCookie: { name: SESSION_COOKIE_NAME, path: "/" },
				redirectTo: "/",
			};
		});
}

/** End every session of the customer this token names, including the current
 *  one. Same uniform answer as logout: a missing or unknown token still asks
 *  the theme to clear its cookie. Copied cookies from other browsers stop
 *  working because `validate` honours the bulk revoke. */
export function createAccountLogoutEverywhereHandler(): RouteHandler<AccountSessionInput> {
	return (routeCtx, ctx): Promise<AccountLogoutResult | RenderGuardFailure> =>
		renderGuard(ACCOUNT_LOGOUT_EVERYWHERE_ROUTE, async () => {
			const sessionToken = routeCtx.input.sessionToken;
			if (isNonEmptyString(sessionToken) && sessionToken.length <= MAX_SESSION_TOKEN_LENGTH) {
				await (await makeCommerceClient(ctx)).logoutEverywhere(sessionToken);
			}
			return {
				ok: true as const,
				clearCookie: { name: SESSION_COOKIE_NAME, path: "/" },
				redirectTo: "/",
			};
		});
}

/** Who the session is. The email is read off the session's customer — the
 *  route takes no other identity input, so it cannot be asked about anyone else. */
export function createAccountMeHandler(): RouteHandler<AccountSessionInput> {
	return (routeCtx, ctx): Promise<AccountMeResult> =>
		renderGuard(ACCOUNT_ME_ROUTE, async () => {
			const sessionToken = routeCtx.input.sessionToken;
			if (!isNonEmptyString(sessionToken) || sessionToken.length > MAX_SESSION_TOKEN_LENGTH) {
				return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			}
			const result = await (await makeCommerceClient(ctx)).getMyAccount(sessionToken);
			if (!result.ok) return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			return { ok: true as const, email: result.email };
		});
}

/** `GET /me/orders` proxy — unauthenticated ⇒ redirect to login (never a leak). */
export function createAccountOrdersHandler(): RouteHandler<AccountSessionInput> {
	return (routeCtx, ctx): Promise<AccountOrdersResult> =>
		renderGuard(ACCOUNT_ORDERS_ROUTE, async () => {
			const sessionToken = routeCtx.input.sessionToken;
			if (!isNonEmptyString(sessionToken)) {
				return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			}
			const result = await (await makeCommerceClient(ctx)).listMyOrders(sessionToken);
			if (!result.ok) return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			return { ok: true as const, orders: result.orders };
		});
}

/** `GET /me/orders/:id` proxy — a foreign/unknown id is `NOT_FOUND` (404 at the
 *  service — no existence leak), distinct from the unauthenticated redirect. */
export function createAccountOrderHandler(): RouteHandler<AccountOrderInput> {
	return (routeCtx, ctx): Promise<AccountOrderResult> =>
		renderGuard(ACCOUNT_ORDER_ROUTE, async () => {
			const { sessionToken, orderId } = routeCtx.input;
			if (!isNonEmptyString(sessionToken)) {
				return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			}
			// An id no store could have minted is simply not found — never the
			// client's thrown input error, which renderGuard would report as
			// RENDER_FAILED and the account page as a 503 outage (QA U-6).
			if (!isNonEmptyString(orderId) || !isIdToken(orderId)) {
				return { ok: false as const, error: "NOT_FOUND" };
			}
			const result = await (await makeCommerceClient(ctx)).getMyOrder(sessionToken, orderId);
			if (result.ok) return { ok: true as const, order: result.order };
			if (result.reason === "NOT_FOUND") return { ok: false as const, error: "NOT_FOUND" };
			return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
		});
}

/** `GET /me/addresses` proxy — same auth-gated shape. */
export function createAccountAddressesHandler(): RouteHandler<AccountSessionInput> {
	return (routeCtx, ctx): Promise<AccountAddressesResult> =>
		renderGuard(ACCOUNT_ADDRESSES_ROUTE, async () => {
			const sessionToken = routeCtx.input.sessionToken;
			if (!isNonEmptyString(sessionToken)) {
				return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			}
			const result = await (await makeCommerceClient(ctx)).listMyAddresses(sessionToken);
			if (!result.ok) return { ok: false as const, redirectTo: ACCOUNT_LOGIN_PATH };
			return { ok: true as const, addresses: result.addresses };
		});
}
