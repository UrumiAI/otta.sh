/**
 * The read-only tools, driven through `withMcp`'s routes over a real SQLite
 * document store with one product, one order and one coupon seeded.
 */
import {
	cents,
	currency as toCurrency,
	idempotencyKey,
	orderId as toOrderId,
	productId as toProductId,
	sku as toSku,
} from "@urumi.ai/otta-domain";
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import { createOttaPlugin, STRIPE_WEBHOOK_SECRET_KEY } from "@urumi.ai/otta-plugin";
import {
	EmdashInventoryStore,
	EmdashOrderStore,
	EmdashReportingStore,
	uuidIdGen,
} from "@urumi.ai/otta-store-emdash";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { OTTA_MCP_TOOLS, withMcp, type McpRouteEntry } from "../src/index.js";
import { makeAdminHarness, type AdminHarness } from "./helpers/admin-harness.js";
import { SEED, seedStore } from "./helpers/seed.js";

/** The write tools (Tasks 6c-6f); their own files pin them. */
const WRITE_TOOL =
	/^(orders_(transition|record_fulfillment|cancel|refund|record_return|resolve_unverified_refund|resolve_reconciliation|add_note|revoke_download_access|end_customer_sessions)|products_(update|restock|remove_stock)|coupons_(create|update|retire|delete)|shipping_(zone|method)_(create|update|delete)|shipping_rate_(set|delete)|tax_settings_update|tax_(class|rate)_(create|update|delete)|settings_update(_store_name|_currency)?|payments_(cod_set_enabled|set_secret|clear_secret))$/;

let harness: AdminHarness;
const plugin = withMcp(createOttaPlugin());

beforeAll(async () => {
	harness = await makeAdminHarness();
	await seedStore(harness.ctx);
});
afterAll(async () => {
	await harness?.close();
});

/** Call a tool the way EmDash does, resolving to its result or its thrown error. */
async function call(name: string, input: unknown = {}, ctx = harness.ctx): Promise<any> {
	const route = plugin.routes[`mcp/${name}`] as McpRouteEntry | undefined;
	if (route === undefined) throw new Error(`no route mcp/${name}`);
	return route.handler(
		{ input, request: new Request("http://x"), user: { name: "Ada" } } as never,
		ctx,
	);
}

async function failure(name: string, input: unknown = {}): Promise<{ code: string }> {
	try {
		await call(name, input);
	} catch (e) {
		return e as { code: string };
	}
	throw new Error(`${name} did not fail`);
}

test("the read tools are all in the table", () => {
	// The write tools share the table; the read ones are every tool not named for a write.
	const reads = OTTA_MCP_TOOLS.filter((t) => !WRITE_TOOL.test(t.name));
	const names = reads.map((t) => t.name);
	expect(names).toEqual([
		"products_list",
		"products_get",
		"products_low_stock",
		"orders_list",
		"orders_get",
		"coupons_list",
		"coupons_get",
		"shipping_zones_list",
		"shipping_methods_list",
		"shipping_rate_get",
		"tax_settings_get",
		"tax_classes_list",
		"tax_rates_list",
		"reports_revenue",
		"reports_orders_by_status",
		"reports_top_products",
		"settings_get",
		"audit_list",
	]);
	for (const tool of reads) {
		expect(tool.destructive ?? false).toBe(false);
		expect(tool.description.length).toBeGreaterThan(40);
	}
});

describe("products", () => {
	test("products_list returns summaries and a cursor slot", async () => {
		const out = await call("products_list", {});
		expect(out.nextCursor).toBeNull();
		expect(out.items).toHaveLength(1);
		expect(out.items[0]).toMatchObject({
			productId: SEED.productId,
			sku: SEED.sku,
			priceCents: SEED.priceCents,
			currency: "USD",
			onHand: SEED.onHand,
		});
	});
	test("products_list honours query and limit", async () => {
		expect((await call("products_list", { query: "nothing-matches" })).items).toEqual([]);
		expect((await call("products_list", { limit: 1 })).items).toHaveLength(1);
		expect((await failure("products_list", { limit: 0 })).code).toBe("INVALID_INPUT");
	});
	test("products_list refuses a cursor that does not belong", async () => {
		expect((await failure("products_list", { cursor: "garbage" })).code).toBe("INVALID_CURSOR");
	});
	test("products_get returns the product", async () => {
		const out = await call("products_get", { productId: SEED.productId });
		expect(out).toMatchObject({ productId: SEED.productId });
	});
	test("products_get on an unknown id is NOT_FOUND", async () => {
		expect((await failure("products_get", { productId: "nope" })).code).toBe("NOT_FOUND");
	});
	test("products_low_stock lists skus at or below the threshold", async () => {
		const low = await call("products_low_stock", { threshold: 10 });
		expect(low.items).toEqual([{ sku: SEED.sku, onHand: SEED.onHand, title: SEED.title }]);
		expect((await call("products_low_stock", { threshold: 1 })).items).toEqual([]);
	});
});

describe("orders", () => {
	test("orders_list returns summaries, filtered by status and query", async () => {
		const all = await call("orders_list", {});
		expect(all.items).toHaveLength(1);
		expect(all.items[0]).toMatchObject({
			id: SEED.orderId,
			totalCents: SEED.orderTotalCents,
			currency: "USD",
		});
		expect(
			(await call("orders_list", { status: "paid" })).items.length +
				(await call("orders_list", { status: "pending" })).items.length,
		).toBeGreaterThanOrEqual(1);
		expect((await call("orders_list", { status: "cancelled" })).items).toEqual([]);
	});
	test("orders_get returns detail, customer, timeline, refunds with refundedSoFarCents, and notes", async () => {
		const out = await call("orders_get", { orderId: SEED.orderId });
		expect(out.order).toMatchObject({ id: SEED.orderId });
		expect(Array.isArray(out.allowedTransitions)).toBe(true);
		expect(out).toHaveProperty("customer");
		expect(out).toHaveProperty("timeline");
		expect(out.notes).toEqual([]);
		expect(out.refunds.refundedSoFarCents).toBe(SEED.refundedCents);
		expect(out.refunds.refundedSoFarCents).toBe(out.refunds.finalizedTotalCents);
		expect(out.refunds.refunds).toHaveLength(1);
	});
	test("orders_get on an unknown id is NOT_FOUND", async () => {
		expect((await failure("orders_get", { orderId: "nope" })).code).toBe("NOT_FOUND");
	});
});

describe("coupons", () => {
	test("coupons_list / coupons_get return the seeded coupon", async () => {
		const list = await call("coupons_list", {});
		expect(list.items).toHaveLength(1);
		expect(list.items[0]).toMatchObject({ code: SEED.couponCode });
		expect((await call("coupons_list", { query: SEED.couponCode })).items).toHaveLength(1);
		expect(await call("coupons_get", { code: SEED.couponCode })).toMatchObject({
			id: SEED.couponId,
			code: SEED.couponCode,
			amountCents: 500,
		});
	});
	test("coupons_get on an unknown code is NOT_FOUND", async () => {
		expect((await failure("coupons_get", { code: "NOPE" })).code).toBe("NOT_FOUND");
	});
});

describe("shipping and tax", () => {
	let zoneId = "";
	let methodId = "";
	beforeAll(async () => {
		const { makeAdminClients } = await import("@urumi.ai/otta-plugin");
		const clients = await makeAdminClients(harness.ctx);
		const z = await clients.rules.createZone({ id: "z1", name: "Domestic", regions: ["US"] });
		if (!z.ok) throw new Error(JSON.stringify(z));
		zoneId = "z1";
		const m = await clients.rules.createMethod(zoneId, {
			id: "m1",
			name: "Ground",
			type: "flat_rate",
		});
		if (!m.ok) throw new Error(JSON.stringify(m));
		methodId = "m1";
		const r = await clients.rules.createRate(methodId, { currency: "USD", amountCents: 700 });
		if (!r.ok) throw new Error(JSON.stringify(r));
	});
	test("zones, methods and rate", async () => {
		expect((await call("shipping_zones_list")).items.map((z: any) => z.id)).toContain(zoneId);
		expect((await call("shipping_methods_list", { zoneId })).items.map((m: any) => m.id)).toEqual([
			methodId,
		]);
		expect(await call("shipping_rate_get", { methodId, currency: "USD" })).toMatchObject({
			amountCents: 700,
		});
	});
	test("unknown zone / rate are NOT_FOUND", async () => {
		expect((await failure("shipping_methods_list", { zoneId: "nope" })).code).toBe("NOT_FOUND");
		expect((await failure("shipping_rate_get", { methodId, currency: "EUR" })).code).toBe(
			"NOT_FOUND",
		);
		expect((await failure("tax_rates_list", { zoneId: "nope" })).code).toBe("NOT_FOUND");
	});
	test("tax settings, classes and rates", async () => {
		expect(await call("tax_settings_get")).toHaveProperty("settings");
		expect(await call("tax_classes_list")).toHaveProperty("items");
		expect(await call("tax_rates_list", { zoneId })).toEqual({ items: [] });
	});
});

describe("reports", () => {
	const DAY_MS = 86_400_000;
	const placed = async (): Promise<string> =>
		(await call("orders_get", { orderId: SEED.orderId })).order.createdAt;
	test("revenue, orders by status and top products see the seeded order", async () => {
		const at = Date.parse(await placed());
		const range = {
			from: new Date(at - DAY_MS).toISOString(),
			to: new Date(at + DAY_MS).toISOString(),
		};
		const revenue = await call("reports_revenue", { ...range, granularity: "month" });
		expect(revenue.items.reduce((n: number, b: any) => n + b.revenueCents, 0)).toBe(
			SEED.orderTotalCents,
		);
		const byStatus = await call("reports_orders_by_status", range);
		expect(byStatus.items.reduce((n: number, s: any) => n + s.orderCount, 0)).toBe(1);
		const top = await call("reports_top_products", { ...range, limit: 5 });
		expect(top.items[0]).toMatchObject({ productId: SEED.productId, qtySold: 1 });
	});
	test("a range over the 400-day cap is INVALID_INPUT", async () => {
		const wide = { from: "2020-01-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" };
		expect((await failure("reports_revenue", wide)).code).toBe("INVALID_INPUT");
		expect((await failure("reports_orders_by_status", wide)).code).toBe("INVALID_INPUT");
	});
	test.each(["reports_revenue", "reports_orders_by_status", "reports_top_products"])(
		"%s refuses `from` after `to` as INVALID_INPUT on field from, not an empty result",
		async (name) => {
			const backwards = { from: "2026-06-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" };
			const err = (await failure(name, backwards)) as { code: string; details?: unknown };
			expect(err.code).toBe("INVALID_INPUT");
			expect(err.details).toEqual({ field: "from" });
		},
	);
	test("from equal to to is one instant, not a refusal: empty when no order was placed then", async () => {
		const at = "2026-06-01T00:00:00.000Z";
		expect(await call("reports_orders_by_status", { from: at, to: at })).toEqual({ items: [] });
	});
	test("a bad range is INVALID_INPUT, not an internal error", async () => {
		expect((await failure("reports_revenue", { from: "yesterday", to: "today" })).code).toBe(
			"INVALID_INPUT",
		);
	});

	describe.each([
		["reports_revenue", "revenueOrderCount"],
		["reports_orders_by_status", "orderCount"],
		["reports_top_products", "qtySold"],
	])("%s does what its description says about the ends of a range", (name, count) => {
		/** How many orders the tool counts from `from` to `to`. */
		const counted = async (from: string, to: string, ctx = harness.ctx): Promise<number> =>
			(await call(name, { from, to }, ctx)).items.reduce((n: number, i: any) => n + i[count], 0);

		test("the description: both ends included, finer times rounded", () => {
			const { description } = OTTA_MCP_TOOLS.find((t) => t.name === name)!;
			expect(description).toContain("Both ends are included, to the millisecond.");
			expect(description).toContain("a finer `from` rounds up and a finer `to` rounds down");
			expect(description).toContain("give `to` in whole milliseconds");
			expect(description).not.toMatch(/half-open|`to` is not/);
		});

		test("an order placed exactly at both ends is counted", async () => {
			const at = await placed();
			expect(await counted(at, at)).toBe(1);
		});

		test("a finer `to` rounds down onto the order, a finer `from` rounds up past it", async () => {
			const at = await placed();
			const finer = at.replace("Z", "9Z");
			const dayAfter = new Date(Date.parse(at) + DAY_MS).toISOString();
			expect(await counted(at, finer)).toBe(1);
			expect(await counted(finer, dayAfter)).toBe(0);
		});

		test("back-to-back ranges one millisecond apart count the order at the join once", async () => {
			const at = await placed();
			const atMs = Date.parse(at);
			const dayBefore = new Date(atMs - DAY_MS).toISOString();
			const before = new Date(atMs - 1).toISOString();
			const dayAfter = new Date(atMs + DAY_MS).toISOString();
			expect(await counted(dayBefore, before)).toBe(0);
			expect(await counted(at, dayAfter)).toBe(1);
		});

		test("back-to-back ranges count an order on each side of the join once each", async () => {
			const joined = await makeAdminHarness();
			try {
				await placeOrder(joined, "before-join", "2026-07-01T23:59:59.999Z");
				await placeOrder(joined, "after-join", "2026-07-02T00:00:00.000Z");
				const first = ["2026-07-01T00:00:00.000Z", "2026-07-01T23:59:59.999Z"] as const;
				const second = ["2026-07-02T00:00:00.000Z", "2026-07-02T23:59:59.999Z"] as const;
				expect(await counted(...first, joined.ctx)).toBe(1);
				expect(await counted(...second, joined.ctx)).toBe(1);
				expect(await counted(first[0], second[1], joined.ctx)).toBe(2);
			} finally {
				await joined.close();
			}
		});

		test("the last millisecond of year 9999 is an empty range, not the whole history", async () => {
			const last = "9999-12-31T23:59:59.999Z";
			expect(await call(name, { from: last, to: last.replace("Z", "9Z") })).toEqual({ items: [] });
		});

		test("`from` after `to` inside one millisecond is refused too", async () => {
			const backwards = { from: "2026-06-01T00:00:00.0009Z", to: "2026-06-01T00:00:00.0001Z" };
			const err = (await failure(name, backwards)) as { code: string; details?: unknown };
			expect(err.code).toBe("INVALID_INPUT");
			expect(err.details).toEqual({ field: "from" });
		});

		test.each([
			["2026-06-01T00:00:00.0001Z", "2026-06-01T00:00:00.0009Z"],
			["2026-06-01T00:00:00.00010Z", "2026-06-01T00:00:00.0001Z"],
			["2026-06-01T00:00:00Z", "2026-06-01T00:00:00.0001Z"],
		])("%s to %s is in order, so it is answered", async (from, to) => {
			expect(await call(name, { from, to })).toEqual({ items: [] });
		});

		// `Date.parse` reads `.0400000000` as .400, so these were judged by the wrong time.
		test("ends with ten or more fraction digits are compared by the time they name", async () => {
			const second = "2026-07-01T12:00:00";
			const seeded = await makeAdminHarness();
			try {
				await placeOrder(seeded, "half-past", `${second}.500Z`);
				const orders = (from: string, to: string) =>
					counted(`${second}${from}Z`, `${second}${to}Z`, seeded.ctx);
				expect(await orders(".0400000000", ".300")).toBe(0);
				expect(await orders(".0400000000", ".0400000000")).toBe(0);
				expect(await orders(".0999999999999", ".500")).toBe(1);
				expect(await orders(".000", ".0999999999999")).toBe(0);
			} finally {
				await seeded.close();
			}
			for (const [from, to] of [
				[".300", ".0400000000"],
				[".0999999999999", ".0400000000"],
				[".0400000000001", ".0400000000"],
			]) {
				const backwards = { from: `${second}${from}Z`, to: `${second}${to}Z` };
				const err = (await failure(name, backwards)) as { code: string; details?: unknown };
				expect(err.code, `${from} to ${to}`).toBe("INVALID_INPUT");
				expect(err.details).toEqual({ field: "from" });
			}
		});
	});
});

/** One paid order for one unit, placed at exactly `at`. */
async function placeOrder({ ctx }: AdminHarness, id: string, at: string): Promise<void> {
	const storage = ctx.storage!;
	const clock = new FixedClock(new Date(at));
	const idGen = uuidIdGen;
	const orders = new EmdashOrderStore({
		storage,
		inventory: new EmdashInventoryStore({ storage, idGen, clock }),
		idGen,
		clock,
		reporting: new EmdashReportingStore({ storage, clock }),
	});
	const currency = toCurrency("USD");
	await orders.createFromCart({
		orderId: toOrderId(id),
		cartId: null,
		currency,
		idempotencyKey: idempotencyKey(id),
		holdExpiresAt: "2099-01-01T00:00:00.000Z",
		buyerRef: "buyer@example.test",
		paymentMethod: "stripe",
		lines: [
			{
				productId: toProductId("join-prod"),
				sku: toSku("JOIN-SKU"),
				title: "Join",
				unitPrice: cents(100),
				currency,
				quantity: 1,
				fulfillmentKind: "digital",
				reservationId: null,
			},
		],
		totals: { subtotal: cents(100), total: cents(100), currency },
	});
	await orders.markPaid(toOrderId(id));
}

describe("settings_get", () => {
	test("reports secrets as set / not_set and never their value", async () => {
		const SECRET = "whsec_SEEDED_SECRET_VALUE_1234567890";
		await harness.ctx.kv.set(STRIPE_WEBHOOK_SECRET_KEY, SECRET);
		const out = await call("settings_get");
		expect(out).toMatchObject({ currency: "USD", operational: { holdTtlMinutes: 15 } });
		expect(out.paymentSecrets.stripeWebhookSecret).toBe("set");
		expect(JSON.stringify(out)).not.toContain(SECRET);
	});
});
