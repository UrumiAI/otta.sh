/**
 * The cart-cookie shim: plugin cart routes cannot set headers (ADR-0003),
 * so `storefront/cart/create` returns a cookie DESCRIPTOR in its JSON body
 * and THIS site owns the actual `Set-Cookie`. Every descriptor attribute
 * is applied verbatim — httpOnly, secure, sameSite, path — with the one
 * deliberate rename `maxAgeSeconds` → Astro's `maxAge` (both are seconds).
 * A dropped attribute here is a security bug (session-hijackable or
 * plaintext-leaked cart cookie); the unit test asserts exact equality.
 *
 * DROPPING A CART (#626, ADR-0048). A browser deletes a cookie by NAME, whatever
 * its value is by then, so a slow response to a request that carried a dead cart
 * would delete the newer cart another tab had set meanwhile. Checking the value
 * first does not help: the only value a server can check is the one the request
 * carried, and that IS the dead cart. So a drop does not touch `otta_cart`. It
 * records which cart was dropped in a second cookie, and `readCartId` — the one
 * way this site reads the cart cookie — takes a cart cookie equal to it as no
 * cart. A late drop then names only the old cart, and the newer one stays.
 */
import {
	CART_COOKIE_MAX_AGE_SECONDS,
	CART_COOKIE_NAME,
	CART_COOKIE_PATH,
	type CartCookieDescriptor,
} from "@urumi.ai/otta-plugin";

/** Holds the id of the last cart this browser was told to drop. */
export const DROPPED_CART_COOKIE_NAME = "otta_cart_dropped";

/** The longest encoded value a drop records. A real cart id is far shorter; a
 *  browser refuses a cookie over about 4 KB, and a refused marker drops nothing. */
const DROPPED_CART_MAX_LENGTH = 1024;

export interface CookieSetOptions {
	httpOnly: boolean;
	secure: boolean;
	sameSite: "lax" | "strict" | "none";
	path: string;
	maxAge: number;
}

/** The slice of Astro's `AstroCookies` this shim needs — injectable so the
 *  unit test can observe the exact set() call. */
export interface CookieJar extends CookieReader {
	set(name: string, value: string, options: CookieSetOptions): void;
	delete(name: string, options: { path: string }): void;
}

export interface CookieReader {
	get(name: string): { value: string } | undefined;
}

export function applyCartCookie(cookies: CookieJar, descriptor: CartCookieDescriptor): void {
	cookies.set(descriptor.name, descriptor.value, {
		httpOnly: descriptor.httpOnly,
		secure: descriptor.secure,
		sameSite: descriptor.sameSite,
		path: descriptor.path,
		maxAge: descriptor.maxAgeSeconds,
	});
	// A replayed keyed create can answer a cart that was dropped: it is live again.
	if (cookies.get(DROPPED_CART_COOKIE_NAME)?.value === descriptor.value) {
		cookies.delete(DROPPED_CART_COOKIE_NAME, { path: CART_COOKIE_PATH });
	}
}

/** The cart this browser is using, or undefined: no cookie, an empty one, or one
 *  naming the cart it was told to drop. */
export function readCartId(cookies: CookieReader): string | undefined {
	const cartId = cookies.get(CART_COOKIE_NAME)?.value;
	if (cartId === undefined || cartId.length === 0) return undefined;
	return cookies.get(DROPPED_CART_COOKIE_NAME)?.value === cartId ? undefined : cartId;
}

/** Stop using `cartId` — the cart the caller's answer was about — and no other. */
export function dropCartCookie(cookies: CookieJar, cartId: string): void {
	if (encodeURIComponent(cartId).length > DROPPED_CART_MAX_LENGTH) {
		// Only a tampered cookie is this long: no marker can name it, so it goes by name.
		cookies.delete(CART_COOKIE_NAME, { path: CART_COOKIE_PATH });
		return;
	}
	// Set later than the cart cookie it cancels, with the same lifetime: outlives it.
	cookies.set(DROPPED_CART_COOKIE_NAME, cartId, {
		httpOnly: true,
		secure: true,
		sameSite: "lax",
		path: CART_COOKIE_PATH,
		maxAge: CART_COOKIE_MAX_AGE_SECONDS,
	});
}
