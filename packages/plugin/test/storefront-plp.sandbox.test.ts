import {
	cents,
	currency,
	idempotencyKey,
	NEW_STORE_TAX_SETTINGS,
	productId as toProductId,
	sku as toSku,
} from "@urumi.ai/otta-domain";
import {
	EmdashInventoryStore,
	EmdashProductCommerceStore,
	EmdashSettingsStore,
	EmdashShippingRulesStore,
	EmdashTaxRulesStore,
	INVENTORY_COLLECTION,
	PRODUCT_COMMERCE_COLLECTION,
	systemClock,
	uuidIdGen,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { loadPluginInSandbox, type SandboxHandle } from "./sandbox/harness.js";
import { storageBridge } from "./sandbox/storage-bridge.js";

/**
 * Phase 2 §7 step 10 — PLP wiring (plugin-owned public route per ADR-0003),
 * including the headline N+1 proof.
 *
 * Every page fits one primary-key batch of products and one of stock.
 * Capture the keys on both sides of the join, including repeated page ids,
 * and reject any extra point reads or scans.
 *
 * HOW THE COUNTING WORKS. The isolate's `ctx.storage` is a proxy to the store
 * this process owns (see `sandbox/storage-bridge.ts`), and the bridge looks each
 * collection up on that object per call — so wrapping two of its collections
 * here records every operation the plugin performs inside workerd, with nothing
 * added to `src/`.
 *
 * All three PLP entry points — all-products, taxonomy-filtered, and
 * search-result — share this ONE render path (§5): they differ only in
 * which tier-① CMS query produced the page of content (run outside the
 * plugin, per ADR-0003), which arrives on the route input.
 */

interface SeedProduct {
	readonly id: string;
	readonly sku: string;
	readonly amount: number;
	readonly currency: string;
	readonly onHand: number;
	/** New rows are born behind the publish gate; a purchasable fixture is
	 *  activated exactly as `content:afterPublish` activates it in a deploy. */
	readonly active?: boolean;
}

/** One operation log per instrumented collection. */
interface CollectionCalls {
	readonly batches: string[][];
	readonly queries: unknown[];
	readonly gets: string[];
	reset(): void;
}

const PUBLISHED_AT = "2026-01-01T00:00:00.000Z";

let sandboxHandle: SandboxHandle;
let storage: StorageAccess;
let productCalls: CollectionCalls;
let inventoryCalls: CollectionCalls;

function contentItem(id: string): Record<string, unknown> {
	return {
		id,
		title: `Product ${id}`,
		slug: `product-${id}`,
		description: `Description of ${id}`,
	};
}

/**
 * Replace one collection on the shared store with a recording proxy. Every
 * method still reaches the real repository — this only observes, so the suite
 * keeps running against the real database.
 */
function instrument(name: string): CollectionCalls {
	const target = storage[name];
	if (target === undefined) throw new Error(`no '${name}' collection to instrument`);
	const batches: string[][] = [];
	const queries: unknown[] = [];
	const gets: string[] = [];
	storage[name] = new Proxy(target, {
		get(_holder, property) {
			const value = Reflect.get(target, property) as unknown;
			if (typeof value !== "function") return value;
			const bound = (value as (...args: unknown[]) => unknown).bind(target);
			if (property === "getMany") {
				return (ids: string[]) => {
					batches.push(ids);
					return bound(ids);
				};
			}
			if (property === "query") {
				return (...args: unknown[]) => {
					queries.push(args[0]);
					return bound(...args);
				};
			}
			if (property === "get") {
				return (...args: unknown[]) => {
					gets.push(String(args[0]));
					return bound(...args);
				};
			}
			return bound;
		},
	}) as (typeof storage)[string];
	return {
		batches,
		queries,
		gets,
		reset() {
			batches.length = 0;
			queries.length = 0;
			gets.length = 0;
		},
	};
}

async function seedProduct(product: SeedProduct): Promise<void> {
	const commerce = new EmdashProductCommerceStore({ storage, clock: systemClock });
	const inventory = new EmdashInventoryStore({ storage, idGen: uuidIdGen, clock: systemClock });
	await commerce.upsert(
		{
			productId: toProductId(product.id),
			sku: toSku(product.sku),
			price: { amount: cents(product.amount), currency: currency(product.currency) },
			title: `Product ${product.id}`,
		},
		idempotencyKey(`seed-${product.id}`),
	);
	await inventory.seedOnHand(toSku(product.sku), product.onHand);
	if (product.active !== false) {
		await commerce.activate(
			toProductId(product.id),
			idempotencyKey(`pub-${product.id}`),
			PUBLISHED_AT,
		);
	}
}

beforeAll(async () => {
	({ storage } = await storageBridge());
	productCalls = instrument(PRODUCT_COMMERCE_COLLECTION);
	inventoryCalls = instrument(INVENTORY_COLLECTION);
	// NO allowed hosts: in-process commerce reaches the network for nothing, so
	// an empty allowlist is the honest production shape AND a guard — a stray
	// `ctx.http` call would throw rather than quietly succeed.
	sandboxHandle = await loadPluginInSandbox({ allowedHosts: [], storage: true });
}, 120_000);

afterAll(async () => {
	await sandboxHandle?.close();
});

beforeEach(() => {
	// Seeding runs through the same instrumented collections, so the counters are
	// cleared immediately before each render rather than after each case.
	productCalls.reset();
	inventoryCalls.reset();
});

async function renderList(input: Record<string, unknown>): Promise<Record<string, unknown>> {
	const outcome = await sandboxHandle.invokeRoute("storefront/list", input);
	expect(outcome).toHaveProperty("result");
	return (outcome as { result: Record<string, unknown> }).result;
}

describe("storefront PLP route (workerd sandbox)", () => {
	const PAGE_IDS = Array.from({ length: 25 }, (_, i) => `plp-page-${i}`);

	test("rendering a PLP page of 25 products issues exactly ONE batched commerce read", async () => {
		for (const [index, id] of PAGE_IDS.entries()) {
			await seedProduct({
				id,
				sku: `SKU-${id}`,
				amount: 100 + index,
				currency: "USD",
				onHand: 3,
			});
		}
		productCalls.reset();
		inventoryCalls.reset();

		const result = await renderList({ items: PAGE_IDS.map(contentItem), locale: "en-US" });

		expect(result["ok"]).toBe(true);
		expect(result["items"]).toHaveLength(25);

		// THE N+1 proof (§1 case 4): one page, one batched read — not 25 lookups.
		expect(productCalls.batches).toHaveLength(1);
		expect(productCalls.batches[0]).toEqual(PAGE_IDS);
		expect(productCalls.gets).toHaveLength(0);
		expect(productCalls.queries).toHaveLength(0);
		expect(inventoryCalls.batches).toHaveLength(1);
		expect(inventoryCalls.batches[0]?.toSorted()).toEqual(
			PAGE_IDS.map((id) => `SKU-${id}`).toSorted(),
		);
		expect(inventoryCalls.queries).toHaveLength(0);
		expect(inventoryCalls.gets).toHaveLength(0);
	}, 60_000);

	test("one stock batch joins available and sold-out products on the same page", async () => {
		await seedProduct({ id: "plp-a", sku: "SKU-PLP-A", amount: 100, currency: "USD", onHand: 4 });
		await seedProduct({ id: "plp-b", sku: "SKU-PLP-B", amount: 200, currency: "USD", onHand: 0 });
		productCalls.reset();
		inventoryCalls.reset();

		const result = await renderList({
			items: ["plp-a", "plp-b"].map(contentItem),
			locale: "en-US",
		});

		expect(productCalls.batches).toEqual([["plp-a", "plp-b"]]);
		expect(inventoryCalls.batches).toHaveLength(1);
		expect(inventoryCalls.batches[0]?.toSorted()).toEqual(["SKU-PLP-A", "SKU-PLP-B"]);
		for (const calls of [productCalls, inventoryCalls]) {
			expect(calls.gets).toHaveLength(0);
			expect(calls.queries).toHaveLength(0);
		}

		// And the stock signal is demonstrably what the join produced.
		const items = result["items"] as Array<Record<string, unknown>>;
		expect(items.find((i) => i["id"] === "plp-a")?.["availability"]).toBe("in_stock");
		expect(items.find((i) => i["id"] === "plp-b")?.["availability"]).toBe("out_of_stock");
	});

	test("a taxonomy-filtered PLP narrows the CMS content set BEFORE the single batched read (the read carries only the narrowed ids)", async () => {
		// The tier-① taxonomy query (category=bottles) already narrowed the
		// catalog to two ids — the plugin must scope its one read to exactly
		// that page, never expanding back to the full catalog.
		await seedProduct({
			id: "plp-bottle-1",
			sku: "SKU-B1",
			amount: 100,
			currency: "USD",
			onHand: 2,
		});
		await seedProduct({
			id: "plp-bottle-2",
			sku: "SKU-B2",
			amount: 200,
			currency: "USD",
			onHand: 2,
		});
		productCalls.reset();

		const result = await renderList({
			items: [contentItem("plp-bottle-1"), contentItem("plp-bottle-2")],
			query: { kind: "taxonomy", taxonomy: "category", term: "bottles" },
			locale: "en-US",
		});

		expect(result["ok"]).toBe(true);
		expect(result["query"]).toEqual({ kind: "taxonomy", taxonomy: "category", term: "bottles" });
		expect(productCalls.batches).toHaveLength(1);
		expect(productCalls.batches[0]).toEqual(["plp-bottle-1", "plp-bottle-2"]);
	});

	test("a search-result PLP (FTS) narrows the CMS content set before its commerce read", async () => {
		await seedProduct({ id: "plp-hit-1", sku: "SKU-H1", amount: 100, currency: "USD", onHand: 1 });
		productCalls.reset();

		const result = await renderList({
			items: [contentItem("plp-hit-1")],
			query: { kind: "search", query: "bamboo" },
			locale: "en-US",
		});

		expect(result["ok"]).toBe(true);
		expect(result["query"]).toEqual({ kind: "search", query: "bamboo" });
		expect(productCalls.gets).toEqual(["plp-hit-1"]);
		expect(productCalls.batches).toHaveLength(0);
	});

	test("non-purchasable products still appear in the listing, flagged, without a price slot (shown, not filtered) — both the no-commerce AND the inactive kind", async () => {
		await seedProduct({
			id: "plp-priced",
			sku: "SKU-P",
			amount: 1999,
			currency: "USD",
			onHand: 3,
		});
		// plp-unpriced is never seeded — the batched read simply omits it.
		// plp-inactive is commerce-complete but unpublished (§4.2's "or explicitly
		// inactive" arm): a row that was never activated.
		await seedProduct({
			id: "plp-inactive",
			sku: "SKU-I",
			amount: 500,
			currency: "USD",
			onHand: 3,
			active: false,
		});

		const result = await renderList({
			items: [contentItem("plp-priced"), contentItem("plp-unpriced"), contentItem("plp-inactive")],
			locale: "en-US",
		});

		const items = result["items"] as Array<Record<string, unknown>>;
		expect(items).toHaveLength(3);

		const priced = items.find((i) => i["id"] === "plp-priced");
		expect(priced).toMatchObject({
			purchasable: true,
			price: { amount: 1999, currency: "USD", formatted: "$19.99" },
			availability: "in_stock",
		});

		const unpriced = items.find((i) => i["id"] === "plp-unpriced");
		expect(unpriced).toMatchObject({
			title: "Product plp-unpriced",
			purchasable: false,
			price: null,
			availability: null,
		});

		// Inactive renders EXACTLY like no-commerce: flagged, no price slot.
		const inactive = items.find((i) => i["id"] === "plp-inactive");
		expect(inactive).toMatchObject({
			title: "Product plp-inactive",
			purchasable: false,
			sku: null,
			price: null,
			availability: null,
		});
	});

	test("duplicate ids share one lookup while both cards keep their page order", async () => {
		await seedProduct({ id: "plp-dup", sku: "SKU-D", amount: 100, currency: "USD", onHand: 1 });
		// Both logs, because both halves are under test: seeding reads inventory too.
		productCalls.reset();
		inventoryCalls.reset();

		const result = await renderList({
			items: [
				{ ...contentItem("plp-dup"), title: "First card" },
				{ ...contentItem("plp-dup"), title: "Second card" },
			],
		});

		expect(result["ok"]).toBe(true);
		expect(result["items"]).toMatchObject([
			{ id: "plp-dup", title: "First card", availability: "in_stock" },
			{ id: "plp-dup", title: "Second card", availability: "in_stock" },
		]);
		expect(productCalls.gets).toEqual(["plp-dup"]);
		expect(inventoryCalls.gets).toEqual(["SKU-D"]);
		expect(productCalls.batches).toHaveLength(0);
		expect(inventoryCalls.batches).toHaveLength(0);
	});

	test("a page at EXACTLY the size cap (48) is accepted and still one batched read — the cap boundary is inclusive", async () => {
		// Deliberately UNSEEDED: what this case pins is the cap boundary and the
		// single read, neither of which depends on the ids resolving to rows — and
		// seeding 48 products would pay for that twice over.
		const ids = Array.from({ length: 48 }, (_, i) => `plp-cap-${i}`);

		const result = await renderList({ items: ids.map(contentItem) });

		expect(result["ok"]).toBe(true);
		expect(result["items"]).toHaveLength(48);
		expect(productCalls.batches).toHaveLength(1);
		expect(productCalls.batches[0]).toEqual(ids);
	});

	test("a page over the PLP size cap is a structured rejection BEFORE any commerce read (the cap keeps one page = one read)", async () => {
		const tooMany = Array.from({ length: 49 }, (_, i) => contentItem(`plp-over-${i}`));

		const result = await renderList({ items: tooMany });

		expect(result).toEqual({ ok: false, error: "PAGE_TOO_LARGE", max: 48 });
		expect(productCalls.batches).toHaveLength(0);
		expect(productCalls.queries).toHaveLength(0);
		expect(productCalls.gets).toHaveLength(0);
	});

	test("malformed items are a structured rejection before any commerce read", async () => {
		const result = await renderList({ items: [{ title: "no id" }] });

		expect(result).toEqual({ ok: false, error: "INVALID_ITEMS" });
		expect(productCalls.batches).toHaveLength(0);
		expect(productCalls.queries).toHaveLength(0);
		expect(productCalls.gets).toHaveLength(0);
	});

	// #423, in workerd: the store's shop-price display, read once per page, shows
	// the listing including tax at the base address's rates. Runs LAST and puts
	// the options back, because the sandbox's store is shared by every case.
	test("shop prices including tax (#423): the page shows its base-address tax", async () => {
		const settings = new EmdashSettingsStore({ storage, clock: systemClock });
		const shipping = new EmdashShippingRulesStore({ storage, clock: systemClock });
		const taxRules = new EmdashTaxRulesStore({ storage, clock: systemClock });
		await shipping.createZone({ id: "plp-tax-us", name: "US", regions: ["US"] });
		await taxRules.createClass({ id: "standard", name: "Sales tax" });
		await taxRules.createRate({
			id: "plp-tax-us-std",
			taxClassId: "standard",
			zoneId: "plp-tax-us",
			rateBps: 2000,
			appliesToShipping: false,
		});
		await seedProduct({
			id: "plp-tax",
			sku: "SKU-PLP-TAX",
			amount: 999,
			currency: "USD",
			onHand: 1,
		});
		const on = {
			...NEW_STORE_TAX_SETTINGS,
			enabled: true,
			baseAddress: { country: "US", region: null },
		};
		try {
			await settings.update({ tax: { ...on, displayShop: "incl" } }, idempotencyKey("plp-tax-on"));
			productCalls.reset();

			const result = await renderList({ items: [contentItem("plp-tax")], locale: "en-US" });

			const [item] = result["items"] as Array<Record<string, unknown>>;
			expect(item?.["price"]).toEqual({
				amount: 1199,
				currency: "USD",
				formatted: "$11.99",
				taxNote: "incl",
			});
			expect(productCalls.gets).toEqual(["plp-tax"]);
			expect(productCalls.batches).toHaveLength(0);
		} finally {
			await settings.update({ tax: on }, idempotencyKey("plp-tax-off"));
		}
		const after = await renderList({ items: [contentItem("plp-tax")], locale: "en-US" });
		const [plain] = after["items"] as Array<Record<string, unknown>>;
		expect(plain?.["price"]).toEqual({ amount: 999, currency: "USD", formatted: "$9.99" });
	});
});
