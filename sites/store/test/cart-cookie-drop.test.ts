/**
 * #626 — a response that drops the cart cookie must drop only the cart it was
 * ABOUT. Cookies are deleted by name, so a slow response to a request that
 * carried a dead cart used to delete the newer cart another tab had just set.
 *
 * Comparing the request's own cookie with the refused id cannot catch that: the
 * request's cookie IS the refused id, whatever the browser holds by now. So these
 * tests replay real `Set-Cookie` headers (Astro's own `AstroCookies`) into a
 * browser jar in the order that used to lose the cart, one test per drop site.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	CART_COOKIE_MAX_AGE_SECONDS,
	CART_COOKIE_NAME,
	CART_COOKIE_PATH,
	STOREFRONT_CART_CREATE_ROUTE,
	STOREFRONT_CART_LINE_ADD_ROUTE,
	STOREFRONT_CART_LINE_REMOVE_ROUTE,
	STOREFRONT_CART_LINE_UPDATE_ROUTE,
	STOREFRONT_CART_READ_ROUTE,
	STOREFRONT_ORDER_ABANDON_ROUTE,
	STOREFRONT_ORDER_ROUTE,
} from "@urumi.ai/otta-plugin";
import type { APIContext, APIRoute } from "astro";
import { describe, expect, test } from "vitest";
import {
	applyCartCookie,
	DROPPED_CART_COOKIE_NAME,
	dropCartCookie,
	readCartId,
} from "../src/lib/cart-cookie.js";
import { forgetSpentCart } from "../src/lib/cart-rotation.js";
import { POST as ADD_POST } from "../src/pages/cart/add.js";
import { POST as REMOVE_POST } from "../src/pages/cart/remove.js";
import { POST as SWITCH_POST } from "../src/pages/cart/switch-currency.js";
import { POST as UPDATE_POST } from "../src/pages/cart/update.js";
import { POST as NEW_CART_POST } from "../src/pages/checkout/new-cart.js";

const SITE = "http://localhost:4321";
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

type Cookies = APIContext["cookies"];

// Astro exports no path to the class, so it is loaded by file: what matters here is
// the headers it really emits, which a hand-written fake would only restate.
const { AstroCookies } = (await import(
	/* @vite-ignore */ new URL("../node_modules/astro/dist/core/cookies/cookies.js", import.meta.url)
		.href
)) as { AstroCookies: new (request: Request, logger: unknown) => Cookies };

function descriptor(value: string) {
	return {
		name: CART_COOKIE_NAME,
		value,
		httpOnly: true,
		secure: true,
		sameSite: "lax",
		path: CART_COOKIE_PATH,
		maxAgeSeconds: CART_COOKIE_MAX_AGE_SECONDS,
	} as const;
}

/** One browser's cookies, changed only by the responses that reach it. */
class Browser {
	readonly jar = new Map<string, string>();

	constructor(cartId?: string) {
		if (cartId !== undefined) this.jar.set(CART_COOKIE_NAME, encodeURIComponent(cartId));
	}

	/** The cookies of a request sent NOW: a snapshot, as on the wire. */
	send(): Cookies {
		const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
		return new AstroCookies(new Request(SITE, { headers: { cookie } }), console);
	}

	/** That request's response arrives. */
	receive(cookies: Cookies): void {
		for (const header of cookies.headers()) {
			const [pair = "", ...attributes] = header.split("; ");
			const name = pair.slice(0, pair.indexOf("="));
			const expired = attributes.some((a) => a === "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
			if (expired) this.jar.delete(name);
			else this.jar.set(name, pair.slice(name.length + 1));
		}
	}

	/** The cart the site would use for the next request. */
	cart(): string | undefined {
		return readCartId(this.send());
	}
}

/** Another tab starts a new cart, and its response arrives. */
function otherTabStartsCart(browser: Browser, cartId: string): void {
	const cookies = browser.send();
	applyCartCookie(cookies, descriptor(cartId));
	browser.receive(cookies);
}

type Answers = Record<string, unknown>;

function handlerFor(answers: Answers) {
	return async (_id: string, _method: string, routePath: string) => {
		const data = answers[routePath.replace(/^\//, "")];
		return data === undefined ? { success: false } : { success: true, data };
	};
}

async function post(
	route: APIRoute,
	cookies: Cookies,
	answers: Answers,
	form: Record<string, string> = {},
): Promise<Response> {
	const url = new URL("/shim", SITE);
	return route({
		request: new Request(url, {
			method: "POST",
			headers: { origin: SITE, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(form).toString(),
		}),
		url,
		cookies,
		locals: { emdash: { handlePublicPluginApiRoute: handlerFor(answers) } },
		redirect: (location: string, status = 302) =>
			new Response(null, { status, headers: { location } }),
	} as unknown as APIContext);
}

const GONE = { ok: false, reason: "CART_NOT_FOUND" };
const SPENT_CART = {
	ok: true,
	cart: { cartId: "cart-old", state: "checked_out", orderId: "ord-1", currency: "USD", lines: [] },
	pricing: { lines: [], allLinesPriced: true },
};

/** Every place that drops the cart cookie, driven to the answer that does. */
const DROP_SITES: readonly { name: string; run: (cookies: Cookies) => Promise<unknown> }[] = [
	{
		name: "POST /cart/add (the cart is gone)",
		run: (cookies) =>
			post(
				ADD_POST,
				cookies,
				{ [STOREFRONT_CART_LINE_ADD_ROUTE]: GONE },
				{ sku: "SKU-1", idempotencyKey: "k-1" },
			),
	},
	{
		name: "POST /cart/update (the cart is gone)",
		run: (cookies) =>
			post(
				UPDATE_POST,
				cookies,
				{ [STOREFRONT_CART_LINE_UPDATE_ROUTE]: GONE },
				{ lineId: "l-1", qty: "2", idempotencyKey: "k-1" },
			),
	},
	{
		name: "POST /cart/remove (the cart is gone)",
		run: (cookies) =>
			post(
				REMOVE_POST,
				cookies,
				{ [STOREFRONT_CART_LINE_REMOVE_ROUTE]: GONE },
				{ lineId: "l-1", idempotencyKey: "k-1" },
			),
	},
	{
		name: "POST /cart/switch-currency (the cart is gone)",
		run: (cookies) => post(SWITCH_POST, cookies, { [STOREFRONT_CART_CREATE_ROUTE]: GONE }),
	},
	{
		name: "POST /checkout/new-cart (the shopper asked)",
		run: (cookies) =>
			post(NEW_CART_POST, cookies, {
				[STOREFRONT_ORDER_ABANDON_ROUTE]: { ok: true, cancelled: true },
			}),
	},
	{
		name: "POST /cart/add (the cart is spent, and no replacement could be made)",
		run: (cookies) =>
			post(
				ADD_POST,
				cookies,
				{
					[STOREFRONT_CART_LINE_ADD_ROUTE]: { ok: false, reason: "CART_CHECKED_OUT" },
					[STOREFRONT_CART_READ_ROUTE]: SPENT_CART,
					[STOREFRONT_ORDER_ROUTE]: { ok: true, order: { id: "ord-1", state: "paid" } },
				},
				{ sku: "SKU-1", idempotencyKey: "k-1" },
			),
	},
	{
		name: "GET /orders/<id> (the cart is spent)",
		run: (cookies) =>
			forgetSpentCart(
				{
					cookies,
					handler: handlerFor({ [STOREFRONT_CART_READ_ROUTE]: SPENT_CART }) as never,
					url: new URL("/orders/ord-1", SITE),
				},
				{ id: "ord-1", state: "paid" },
			),
	},
	{
		// The page itself has no render harness (#40); checkout-cart-cookie-clear.test.ts
		// pins that it makes exactly this call with the id it dispatched.
		name: "GET /checkout (the cart is gone)",
		run: async (cookies) => dropCartCookie(cookies, "cart-old"),
	},
];

describe.each(DROP_SITES)("$name", ({ run }) => {
	test("drops the cart it was about: the next request carries no cart", async () => {
		const browser = new Browser("cart-old");
		const request = browser.send();
		await run(request);
		// Within the same request too (`ensureCartId` mints on exactly this).
		expect(readCartId(request)).toBeUndefined();
		browser.receive(request);
		expect(browser.cart()).toBeUndefined();
	});

	test("landing late, it leaves the newer cart another tab has set", async () => {
		const browser = new Browser("cart-old");
		const slow = browser.send();
		await run(slow);
		otherTabStartsCart(browser, "cart-new");
		browser.receive(slow);
		expect(browser.cart()).toBe("cart-new");
	});
});

describe("dropCartCookie / readCartId", () => {
	test("the marker is as protected as the cart cookie, and outlives it", () => {
		const cookies = new Browser("cart-old").send();
		dropCartCookie(cookies, "cart-old");
		const headers = [...cookies.headers()];
		expect(headers).toHaveLength(1);
		expect(headers[0]?.split("; ").toSorted()).toEqual(
			[
				`${DROPPED_CART_COOKIE_NAME}=cart-old`,
				`Max-Age=${String(CART_COOKIE_MAX_AGE_SECONDS)}`,
				`Path=${CART_COOKIE_PATH}`,
				"HttpOnly",
				"Secure",
				"SameSite=Lax",
			].toSorted(),
		);
	});

	test("a cart started after a drop is live, and can be dropped in its turn", () => {
		const browser = new Browser("cart-1");
		for (const [dead, next] of [
			["cart-1", "cart-2"],
			["cart-2", "cart-3"],
		] as const) {
			const request = browser.send();
			dropCartCookie(request, dead);
			browser.receive(request);
			expect(browser.cart()).toBeUndefined();
			otherTabStartsCart(browser, next);
			expect(browser.cart()).toBe(next);
		}
	});

	test("setting a dropped cart again (a replayed keyed create) makes it live again", () => {
		const browser = new Browser("cart-1");
		const request = browser.send();
		dropCartCookie(request, "cart-1");
		browser.receive(request);
		otherTabStartsCart(browser, "cart-1");
		expect(browser.cart()).toBe("cart-1");
	});

	test("a tampered value is dropped as well: characters no cart id has", () => {
		const browser = new Browser("a b;cärt%");
		const request = browser.send();
		dropCartCookie(request, "a b;cärt%");
		browser.receive(request);
		expect(browser.cart()).toBeUndefined();
	});

	test("a value too long to record is deleted outright, never left to be refused forever", () => {
		const huge = "x".repeat(4000);
		const browser = new Browser(huge);
		const request = browser.send();
		dropCartCookie(request, huge);
		browser.receive(request);
		expect(browser.jar.size).toBe(0);
	});

	test("an empty cookie is no cart", () => {
		expect(new Browser("").cart()).toBeUndefined();
		expect(new Browser().cart()).toBeUndefined();
	});
});

describe("one reader", () => {
	// A page reading the cookie by name would still see a dropped cart.
	test("only cart-cookie.ts reads or deletes the cart cookie by name", () => {
		const offenders = readdirSync(SRC, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.(ts|astro)$/.test(file))
			.filter((file) => readFileSync(path.join(SRC, file), "utf8").includes("CART_COOKIE_NAME"))
			.filter((file) => file !== path.join("lib", "cart-cookie.ts"));
		expect(offenders).toEqual([]);
	});
});
