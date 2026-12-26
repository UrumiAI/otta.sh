import {
	NOOP_LOGGER,
	addLine as addLineInDomain,
	cents,
	currency,
	idempotencyKey,
	productId as toProductId,
	sku as toSku,
} from "@urumi.ai/otta-domain";
import {
	CARTS_COLLECTION,
	EmdashCartStore,
	EmdashInventoryStore,
	EmdashProductCommerceStore,
	EmdashSettingsStore,
	PRODUCT_COMMERCE_COLLECTION,
	systemClock,
	uuidIdGen,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { totalQty, type CartWire } from "../src/index.js";
import { loadPluginInSandbox, type SandboxHandle } from "./sandbox/harness.js";
import { storageBridge } from "./sandbox/storage-bridge.js";

/**
 * Phase 3 §7 step E1 — the plugin's storefront cart routes, exercised under the
 * REAL workerd sandbox.
 *
 * WHAT CHANGED, AND WHY THE SHAPE OF THIS SUITE CHANGED WITH IT. These routes
 * used to be pure proxies over `ctx.http` to `@otta-sh/service`'s `/carts` REST
 * surface, and this suite asserted the wire: the url each verb hit, the
 * `Idempotency-Key` header it carried, the JSON body it sent. INC-D3a retired
 * that deployment — the routes now run the same cart use-cases IN PROCESS over
 * the plugin's document store — so those assertions describe a transport that no
 * longer exists and are deleted rather than weakened into shape checks against a
 * local object. What they were guarding survives as behaviour and is asserted
 * that way instead: the idempotency key still reaches the ledger (a key is
 * required by every command and a command without one fails validation), the
 * target qty still replaces rather than increments, and the removal still
 * removes — all now proved by reading the cart back out of the real store.
 *
 * EGRESS, STILL ASSERTED, AND MORE STRICTLY THAN BEFORE. The old claim was "the
 * stub's recorded requests ARE the plugin's egress". The boot below declares NO
 * allowed hosts at all, so any `ctx.http` call from any of these routes throws —
 * and because the cart read's pricing join catches its own failures, an attempted
 * call would surface as `pricing.degraded: true` rather than as a silent pass.
 * A full create → add → read flow that comes back undegraded is therefore a
 * positive proof that nothing in it reaches the network.
 *
 * THE FIXTURES ARE REAL ROWS. Stock ceilings, prices and the sku↔product pairing
 * come from `product_commerce`/`inventory` documents seeded through the adapter
 * classes, not from a stub's `if` ladder, so the add path's SKU guard and the
 * inventory reserve are exercised against the data they were written to read.
 *
 * Cookie note (unchanged): per cart-routes.ts's platform-verified deviation, a
 * sandboxed route cannot emit `Set-Cookie`, so `cart/create` returns a cookie
 * DESCRIPTOR for a first-party theme shim to apply on its own response — that
 * descriptor is what "sets the cart cookie" means here.
 */

/** Seeded stock per fixture sku — an add past it yields the typed OUT_OF_STOCK
 *  token (a result, not a throw), exactly as the stub's ceiling used to. */
const SEEDED_ON_HAND = 5;

const PUBLISHED_AT = "2026-01-01T00:00:00.000Z";

/** Every id and sku here is suffixed, because the document store is shared by
 *  every sandbox suite in this process (see `sandbox/storage-bridge.ts`). */
const SUFFIX = "cartroutes";

interface SeedProduct {
	readonly id: string;
	readonly sku: string;
	readonly amount: number;
	readonly onHand?: number;
}

type CollectionRead = [method: "get" | "getMany" | "query", argument: unknown];

/** One operation log per instrumented collection. */
interface CollectionCalls {
	/** Every method name the plugin invoked, in order. */
	readonly calls: string[];
	/** Each read's method and first argument, in call order. */
	readonly reads: CollectionRead[];
	/** Fail reads at the storage seam after recording the attempt. */
	failReads: boolean;
	reset(): void;
}

let sandboxHandle: SandboxHandle;
let storage: StorageAccess;
let productCalls: CollectionCalls;
let cartCalls: CollectionCalls;

/**
 * Replace one collection on the shared store with a recording proxy. Every
 * method still reaches the real repository — this observes (and, when asked,
 * fails) without replacing the database the suite runs against.
 */
function instrument(name: string): CollectionCalls {
	const target = storage[name];
	if (target === undefined) throw new Error(`no '${name}' collection to instrument`);
	const calls: string[] = [];
	const log: CollectionCalls = {
		calls,
		reads: [],
		failReads: false,
		reset() {
			calls.length = 0;
			this.reads.length = 0;
			this.failReads = false;
		},
	};
	storage[name] = new Proxy(target, {
		get(_holder, property) {
			const value = Reflect.get(target, property) as unknown;
			if (typeof value !== "function") return value;
			const bound = (value as (...args: unknown[]) => unknown).bind(target);
			return (...args: unknown[]) => {
				calls.push(String(property));
				if (property === "get" || property === "getMany" || property === "query") {
					log.reads.push([property, args[0]]);
					if (log.failReads) throw new Error("injected storage fault");
				}
				return bound(...args);
			};
		},
	}) as (typeof storage)[string];
	return log;
}

function commerceStore(): EmdashProductCommerceStore {
	return new EmdashProductCommerceStore({ storage, clock: systemClock });
}

function inventoryStore(): EmdashInventoryStore {
	return new EmdashInventoryStore({ storage, idGen: uuidIdGen, clock: systemClock });
}

/** A live, priced, activated product with stock — what an add carrying a
 *  productId must resolve to before the guard in `addCartLine` lets it hold
 *  stock. New rows are born behind the publish gate, so the fixture activates
 *  exactly as `content:afterPublish` does in a deploy. */
async function seedProduct(product: SeedProduct): Promise<void> {
	const commerce = commerceStore();
	await commerce.upsert(
		{
			productId: toProductId(product.id),
			sku: toSku(product.sku),
			price: { amount: cents(product.amount), currency: currency("USD") },
			title: `Product ${product.id}`,
		},
		idempotencyKey(`seed-${product.id}`),
	);
	await seedStock(product.sku, product.onHand ?? SEEDED_ON_HAND);
	await commerce.activate(
		toProductId(product.id),
		idempotencyKey(`pub-${product.id}`),
		PUBLISHED_AT,
	);
}

/** Stock WITHOUT a commerce row: a sku no product holds, which an add refuses
 *  (threaded or bare, #540) — and the stock a line written before #540 held. */
async function seedStock(sku: string, onHand = SEEDED_ON_HAND): Promise<void> {
	await inventoryStore().seedOnHand(toSku(sku), onHand);
}

beforeAll(async () => {
	({ storage } = await storageBridge());
	productCalls = instrument(PRODUCT_COMMERCE_COLLECTION);
	cartCalls = instrument(CARTS_COLLECTION);
	// NO allowed hosts — see the module doc's egress note.
	sandboxHandle = await loadPluginInSandbox({ allowedHosts: [], storage: true });
}, 120_000);

afterAll(async () => {
	await sandboxHandle?.close();
});

beforeEach(() => {
	// Seeding runs through the same instrumented collections, so the counters are
	// cleared immediately before each exercise rather than after each case.
	productCalls.reset();
	cartCalls.reset();
});

/** Unwrap a sandbox `{ result }` outcome to its route result object. */
function resultOf(outcome: unknown): Record<string, unknown> {
	expect(outcome).toHaveProperty("result");
	return (outcome as { result: Record<string, unknown> }).result;
}

async function createCart(input: Record<string, unknown> = {}): Promise<string> {
	const created = resultOf(await sandboxHandle.invokeRoute("storefront/cart/create", input));
	expect(created["ok"]).toBe(true);
	return created["cartId"] as string;
}

async function addLine(input: Record<string, unknown>): Promise<Record<string, unknown>> {
	return resultOf(await sandboxHandle.invokeRoute("storefront/cart/lines/add", input));
}

async function readCart(cartId: string): Promise<Record<string, unknown>> {
	return resultOf(await sandboxHandle.invokeRoute("storefront/cart/read", { cartId }));
}

interface PricingWire {
	degraded: boolean;
	lines: Array<{
		lineId: string;
		unitPrice: { amount: number; currency: string } | null;
		lineTotal: { amount: number; currency: string } | null;
	}>;
	total: { amount: number; currency: string } | null;
	allLinesPriced: boolean;
}

describe("storefront cart routes (workerd sandbox)", () => {
	test("cart/create mints a cart and returns the cart-cookie descriptor for the theme shim", async () => {
		const result = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/create", { currency: "USD" }),
		);

		expect(result["ok"]).toBe(true);
		expect(typeof result["cartId"]).toBe("string");
		// The cookie INTENT the plugin cannot itself enact (module doc): a
		// descriptor the first-party theme applies on its own response.
		expect(result["cookie"]).toMatchObject({
			name: "otta_cart",
			value: result["cartId"],
			httpOnly: true,
			secure: true,
			sameSite: "lax",
			path: "/",
		});
		// The cart is REAL: the id names a document the store now holds.
		const cart = await readCart(result["cartId"] as string);
		expect(cart["ok"]).toBe(true);
	});

	// Issue #39: a double-submitted first add sends two creates under one key.
	test("cart/create under one idempotencyKey answers one cart and one cookie; another key, another cart", async () => {
		const first = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/create", { idempotencyKey: "sbx-press-1" }),
		);
		const again = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/create", { idempotencyKey: "sbx-press-1" }),
		);
		expect(first["ok"]).toBe(true);
		expect(again).toEqual(first);
		expect(await createCart({ idempotencyKey: "sbx-press-2" })).not.toBe(first["cartId"]);
	});

	test("cart/create rejects a malformed currency BEFORE any store work (pure route validation)", async () => {
		const result = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/create", { currency: "dollars" }),
		);
		expect(result).toEqual({ ok: false, error: "INVALID_CURRENCY" });
		// A validation reject writes nothing and reads nothing.
		expect(cartCalls.calls).toEqual([]);
	});

	test.each([
		["sku", { sku: "SKU\uD800" }],
		["productId", { productId: "prod\uDC00" }],
		["idempotencyKey", { idempotencyKey: "idem\u0000" }],
	])(
		"add-to-cart refuses a lone surrogate or NUL in %s as INVALID_INPUT, before any store work (review R3-B X1)",
		async (_label, field) => {
			const cartId = await createCart();
			cartCalls.reset();
			const result = await addLine({
				cartId,
				sku: `SKU-WF-${SUFFIX}`,
				qty: 1,
				idempotencyKey: `idem-wf-${SUFFIX}`,
				...field,
			});
			expect(result).toEqual({ ok: false, error: "INVALID_INPUT" });
			expect(cartCalls.calls).toEqual([]);
		},
	);

	test("add-to-cart THREADS productId onto the persisted line, and the line still carries it on re-read (issue #80)", async () => {
		await seedProduct({ id: `prod-thread-${SUFFIX}`, sku: `SKU-THREAD-${SUFFIX}`, amount: 1000 });
		const cartId = await createCart();

		const result = await addLine({
			cartId,
			sku: `SKU-THREAD-${SUFFIX}`,
			productId: `prod-thread-${SUFFIX}`,
			qty: 2,
			idempotencyKey: `idem-add-${SUFFIX}`,
		});

		expect(result["ok"]).toBe(true);
		expect(result["line"]).toMatchObject({
			sku: `SKU-THREAD-${SUFFIX}`,
			qty: 2,
			productId: `prod-thread-${SUFFIX}`,
		});
		// The join key to `product_commerce` is DURABLE, not just echoed back: the
		// read comes from the stored line, and that is what makes the line
		// priceable/quotable/orderable at all.
		const cart = (await readCart(cartId))["cart"] as CartWire;
		expect(cart.lines[0]).toMatchObject({ productId: `prod-thread-${SUFFIX}` });
	});

	test("add-to-cart: a repeated key REPLAYS (no second unit), a fresh key ADDS — what the PDP's per-submit key relies on (issue #37)", async () => {
		// The storefront's add-to-cart script (sites/staging, ADR-0039) mints a key
		// per SUBMISSION and re-sends the same key for a double-click or an in-flight
		// retry. That only works if the store treats the two cases this way: the
		// same key is the same add, a new key is another add of the same product.
		const sku = `SKU-REPEAT-${SUFFIX}`;
		const productId = `prod-repeat-${SUFFIX}`;
		await seedProduct({ id: productId, sku, amount: 1500 });
		const cartId = await createCart();
		const qtyInCart = async (): Promise<number> =>
			totalQty((await readCart(cartId))["cart"] as CartWire);

		const first = await addLine({
			cartId,
			sku,
			productId,
			qty: 1,
			idempotencyKey: `press-1-${SUFFIX}`,
		});
		expect(first["ok"]).toBe(true);
		// A double-click / retry of the SAME press: replayed, the cart still holds one.
		const retried = await addLine({
			cartId,
			sku,
			productId,
			qty: 1,
			idempotencyKey: `press-1-${SUFFIX}`,
		});
		expect(retried["ok"]).toBe(true);
		expect(await qtyInCart()).toBe(1);

		// A second, intentional press carries its own key: a second unit.
		const second = await addLine({
			cartId,
			sku,
			productId,
			qty: 1,
			idempotencyKey: `press-2-${SUFFIX}`,
		});
		expect(second["ok"]).toBe(true);
		expect(await qtyInCart()).toBe(2);
		// …and a third, so it is not a one-off.
		await addLine({ cartId, sku, productId, qty: 1, idempotencyKey: `press-3-${SUFFIX}` });
		expect(await qtyInCart()).toBe(3);
	});

	test("add-to-cart REFUSES a productId that does not own the submitted sku (SKU_MISMATCH — no stock is held)", async () => {
		await seedProduct({ id: `prod-guard-${SUFFIX}`, sku: `SKU-GUARD-${SUFFIX}`, amount: 900 });
		await seedStock(`SKU-OTHER-${SUFFIX}`);
		const cartId = await createCart();

		// `sku` and `productId` are independent caller inputs; pairing one
		// product's id with another's sku would be charged one price while
		// reserving the other's stock, so the add resolves the pair or refuses it.
		const result = await addLine({
			cartId,
			sku: `SKU-OTHER-${SUFFIX}`,
			productId: `prod-guard-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `idem-mismatch-${SUFFIX}`,
		});
		expect(result).toEqual({ ok: false, reason: "SKU_MISMATCH" });
		const cart = (await readCart(cartId))["cart"] as CartWire;
		expect(cart.lines).toEqual([]);
	});

	test("add-to-cart REFUSES an UNPUBLISHED product with the typed PRODUCT_NOT_PRICED — no line, no stock held", async () => {
		const id = `prod-unpub-${SUFFIX}`;
		const sku = `SKU-UNPUB-${SUFFIX}`;
		await seedProduct({ id, sku, amount: 1400, onHand: 5 });
		// The merchant unpublishes: `content:afterUnpublish` closes the gate. The row
		// keeps its sku, price and stock, so only the gate can stop the sale.
		await commerceStore().deactivate(
			toProductId(id),
			idempotencyKey(`unpub-${id}`),
			"2026-02-01T00:00:00.000Z",
		);
		const cartId = await createCart();

		const result = await addLine({
			cartId,
			sku,
			productId: id,
			qty: 1,
			idempotencyKey: `idem-unpub-${SUFFIX}`,
		});
		expect(result).toEqual({ ok: false, reason: "PRODUCT_NOT_PRICED" });
		const cart = (await readCart(cartId))["cart"] as CartWire;
		expect(cart.lines).toEqual([]);
		expect(await inventoryStore().getOnHand(toSku(sku))).toBe(5);
	});

	test("add-to-cart WITHOUT productId resolves the sku and stores the product it names (#540)", async () => {
		await seedProduct({ id: `prod-bare-${SUFFIX}`, sku: `SKU-BARE-${SUFFIX}`, amount: 700 });
		const cartId = await createCart();

		const result = await addLine({
			cartId,
			sku: `SKU-BARE-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `idem-legacy-${SUFFIX}`,
		});

		expect(result["ok"]).toBe(true);
		expect(result["line"]).toMatchObject({
			sku: `SKU-BARE-${SUFFIX}`,
			productId: `prod-bare-${SUFFIX}`,
		});
	});

	test("add-to-cart WITHOUT productId of a sku no product holds is refused SKU_MISMATCH, holding nothing (#540)", async () => {
		await seedStock(`SKU-BARE-NONE-${SUFFIX}`);
		const cartId = await createCart();

		const result = await addLine({
			cartId,
			sku: `SKU-BARE-NONE-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `idem-bare-none-${SUFFIX}`,
		});

		expect(result).toEqual({ ok: false, reason: "SKU_MISMATCH" });
		expect(((await readCart(cartId))["cart"] as CartWire).lines).toEqual([]);
		expect(await inventoryStore().getOnHand(toSku(`SKU-BARE-NONE-${SUFFIX}`))).toBe(SEEDED_ON_HAND);
	});

	test("add-to-cart rejects a present-but-blank productId before any store work (validated, not silently dropped)", async () => {
		const result = await addLine({
			cartId: `cart-x-${SUFFIX}`,
			sku: `SKU-BLANK-${SUFFIX}`,
			productId: "",
			qty: 1,
			idempotencyKey: `idem-blank-${SUFFIX}`,
		});
		expect(result).toEqual({ ok: false, error: "INVALID_INPUT" });
		expect(cartCalls.calls).toEqual([]);
	});

	test("add-to-cart surfaces the typed OUT_OF_STOCK token (a normalized non-throw result), not an error", async () => {
		await seedProduct({ id: `prod-oos-${SUFFIX}`, sku: `SKU-OOS-${SUFFIX}`, amount: 100 });
		const cartId = await createCart();

		const result = await addLine({
			cartId,
			sku: `SKU-OOS-${SUFFIX}`,
			qty: SEEDED_ON_HAND + 1,
			idempotencyKey: `idem-oos-${SUFFIX}`,
		});
		expect(result).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
	});

	test("add-to-cart rejects invalid input (non-positive qty) before any store work", async () => {
		const result = await addLine({
			cartId: `cart-x-${SUFFIX}`,
			sku: `SKU-BADQTY-${SUFFIX}`,
			qty: 0,
			idempotencyKey: `idem-bad-${SUFFIX}`,
		});
		expect(result).toEqual({ ok: false, error: "INVALID_INPUT" });
		expect(cartCalls.calls).toEqual([]);
	});

	test("cart/read returns the live cart, from which totals derive", async () => {
		await seedProduct({ id: `prod-read-a-${SUFFIX}`, sku: `SKU-READ-A-${SUFFIX}`, amount: 100 });
		await seedProduct({ id: `prod-read-b-${SUFFIX}`, sku: `SKU-READ-B-${SUFFIX}`, amount: 100 });
		const cartId = await createCart();
		await addLine({
			cartId,
			sku: `SKU-READ-A-${SUFFIX}`,
			qty: 2,
			idempotencyKey: `k-a-${SUFFIX}`,
		});
		await addLine({
			cartId,
			sku: `SKU-READ-B-${SUFFIX}`,
			qty: 3,
			idempotencyKey: `k-b-${SUFFIX}`,
		});

		const result = await readCart(cartId);
		expect(result["ok"]).toBe(true);
		const cart = result["cart"] as CartWire;
		// Unordered: the stub used to return lines in insertion order as an artifact
		// of an array push; the real store makes no such promise and the route makes
		// no claim about line order, so asserting one would pin an accident.
		expect(
			cart.lines.map((l) => ({ sku: l.sku, qty: l.qty })).toSorted((a, b) => a.qty - b.qty),
		).toEqual([
			{ sku: `SKU-READ-A-${SUFFIX}`, qty: 2 },
			{ sku: `SKU-READ-B-${SUFFIX}`, qty: 3 },
		]);
		// `totalQty` (a plugin export) is the one total honestly computable
		// from the price-free cart-line wire — the "live total" this route
		// backs (see cart-routes.ts's read-handler doc).
		expect(totalQty(cart)).toBe(5);
		// The route passes `cart` through VERBATIM, so `orderId` (#132) has to
		// survive the handler as well as the client. PRESENCE is the assertion:
		// `toBeNull()` alone would also pass on an absent key.
		expect(cart).toHaveProperty("orderId");
		expect(cart.orderId).toBeNull();
		// AND NO PRICE ON A LINE, the other half of the same pass-through: a cart
		// line snapshots none, and the live price is read from the commerce row at
		// display and at checkout. ABSENT rather than null — a nulled key would
		// still tell a caller the field is there and invite a probe. `serializeLine`
		// is a typed whitelist, so this is belt-and-braces over the type; it stands
		// where the deleted service suite's cart-line price guard stood.
		for (const line of cart.lines) {
			expect(line).not.toHaveProperty("price");
			expect(line).not.toHaveProperty("unitPriceCents");
		}
	});

	test("cart/read reports showHoldTimer: off until the admin saves it on (display only)", async () => {
		const settings = new EmdashSettingsStore({ storage, clock: systemClock });
		const before = (await settings.get()).showHoldTimer === true;
		const cartId = await createCart();
		try {
			await settings.update({ showHoldTimer: false }, idempotencyKey(`cart-timer-off-${SUFFIX}`));
			expect((await readCart(cartId))["showHoldTimer"]).toBe(false);
			await settings.update({ showHoldTimer: true }, idempotencyKey(`cart-timer-on-${SUFFIX}`));
			expect((await readCart(cartId))["showHoldTimer"]).toBe(true);
		} finally {
			await settings.update(
				{ showHoldTimer: before },
				idempotencyKey(`cart-timer-restore-${SUFFIX}`),
			);
		}
	});

	test("cart/read maps an unknown cart to the typed CART_NOT_FOUND reason (not a thrown error)", async () => {
		const result = await readCart(`missing-cart-${SUFFIX}`);
		expect(result).toEqual({ ok: false, reason: "CART_NOT_FOUND" });
	});

	test("cart/read rejects a missing cartId before any store work", async () => {
		const result = resultOf(await sandboxHandle.invokeRoute("storefront/cart/read", {}));
		expect(result).toEqual({ ok: false, error: "INVALID_CART_ID" });
		expect(cartCalls.calls).toEqual([]);
	});

	test("cart/lines/update sets the TARGET qty (not a delta) and the cart re-reads at that qty", async () => {
		await seedProduct({ id: `prod-upd-${SUFFIX}`, sku: `SKU-UPD-${SUFFIX}`, amount: 100 });
		const cartId = await createCart();
		const added = await addLine({
			cartId,
			sku: `SKU-UPD-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `k-u-${SUFFIX}`,
		});
		const lineId = (added["line"] as { lineId: string }).lineId;

		const result = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/lines/update", {
				cartId,
				lineId,
				qty: 4,
				idempotencyKey: `k-u2-${SUFFIX}`,
			}),
		);
		expect(result["ok"]).toBe(true);
		expect(result["line"]).toMatchObject({ qty: 4 });
		// 4 is the qty, not 1 + 4 — the delta is computed against the held stock,
		// which is the whole reason the route takes a target.
		const cart = (await readCart(cartId))["cart"] as CartWire;
		expect(cart.lines.map((l) => l.qty)).toEqual([4]);
	});

	test("cart/lines/remove returns a bare ok:true; the line is gone on re-read", async () => {
		await seedProduct({ id: `prod-rem-${SUFFIX}`, sku: `SKU-REM-${SUFFIX}`, amount: 100 });
		const cartId = await createCart();
		const added = await addLine({
			cartId,
			sku: `SKU-REM-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `k-r-${SUFFIX}`,
		});
		const lineId = (added["line"] as { lineId: string }).lineId;

		const removed = resultOf(
			await sandboxHandle.invokeRoute("storefront/cart/lines/remove", {
				cartId,
				lineId,
				idempotencyKey: `k-r2-${SUFFIX}`,
			}),
		);
		expect(removed).toEqual({ ok: true });

		const read = await readCart(cartId);
		expect((read["cart"] as CartWire).lines).toEqual([]);
	});

	test("a full create→add→read flow completes on a boot with ZERO allowed hosts — the cart path reaches the network for nothing", async () => {
		await seedProduct({
			id: `prod-noegress-${SUFFIX}`,
			sku: `SKU-NOEGRESS-${SUFFIX}`,
			amount: 700,
		});
		const cartId = await createCart();
		const added = await addLine({
			cartId,
			sku: `SKU-NOEGRESS-${SUFFIX}`,
			productId: `prod-noegress-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `k-noegress-${SUFFIX}`,
		});
		expect(added["ok"]).toBe(true);

		const result = await readCart(cartId);
		// Any `ctx.http` call would throw on this boot; the create/add would fail
		// outright and the pricing join would catch and degrade. Undegraded
		// success across all three routes is the positive proof of no egress.
		expect(result["ok"]).toBe(true);
		const pricing = result["pricing"] as PricingWire;
		expect(pricing.degraded).toBe(false);
		expect(pricing.total).toMatchObject({ amount: 700, currency: "USD" });
	});

	describe("cart/read informational pricing join (plugin-side batch join)", () => {
		test("2 priced lines: pricing.lines carries unitPrice/lineTotal, pricing.total sums them, and EXACTLY ONE batched commerce read is issued", async () => {
			await seedProduct({ id: `prod-pa-${SUFFIX}`, sku: `SKU-PA-${SUFFIX}`, amount: 1000 });
			await seedProduct({ id: `prod-pb-${SUFFIX}`, sku: `SKU-PB-${SUFFIX}`, amount: 500 });
			const cartId = await createCart();
			const lineA = await addLine({
				cartId,
				sku: `SKU-PA-${SUFFIX}`,
				productId: `prod-pa-${SUFFIX}`,
				qty: 2,
				idempotencyKey: `k-price-a-${SUFFIX}`,
			});
			const lineB = await addLine({
				cartId,
				sku: `SKU-PB-${SUFFIX}`,
				productId: `prod-pb-${SUFFIX}`,
				qty: 1,
				idempotencyKey: `k-price-b-${SUFFIX}`,
			});
			const lineIdA = (lineA["line"] as { lineId: string }).lineId;
			const lineIdB = (lineB["line"] as { lineId: string }).lineId;
			productCalls.reset();

			const result = await readCart(cartId);
			expect(result["ok"]).toBe(true);
			const pricing = result["pricing"] as PricingWire;
			expect(pricing.degraded).toBe(false);
			expect(pricing.allLinesPriced).toBe(true);
			const priceA = pricing.lines.find((l) => l.lineId === lineIdA);
			const priceB = pricing.lines.find((l) => l.lineId === lineIdB);
			expect(priceA?.unitPrice).toMatchObject({ amount: 1000, currency: "USD" });
			expect(priceA?.lineTotal).toMatchObject({ amount: 2000, currency: "USD" }); // qty 2
			expect(priceB?.unitPrice).toMatchObject({ amount: 500, currency: "USD" });
			expect(priceB?.lineTotal).toMatchObject({ amount: 500, currency: "USD" }); // qty 1
			expect(pricing.total).toMatchObject({ amount: 2500, currency: "USD" });

			// The whole cart uses one batch read carrying both product IDs.
			expect(productCalls.reads).toHaveLength(1);
			const [method, ids] = productCalls.reads[0]!;
			expect(method).toBe("getMany");
			expect((ids as string[]).toSorted()).toEqual([`prod-pa-${SUFFIX}`, `prod-pb-${SUFFIX}`]);
		});

		test("a line whose product row is gone degrades to unpriced; pricing.total sums only the OTHER priced line (partial total)", async () => {
			await seedProduct({ id: `prod-keep-${SUFFIX}`, sku: `SKU-KEEP-${SUFFIX}`, amount: 1200 });
			await seedProduct({ id: `prod-drop-${SUFFIX}`, sku: `SKU-DROP-${SUFFIX}`, amount: 300 });
			const cartId = await createCart();
			const priced = await addLine({
				cartId,
				sku: `SKU-KEEP-${SUFFIX}`,
				productId: `prod-keep-${SUFFIX}`,
				qty: 1,
				idempotencyKey: `k-keep-${SUFFIX}`,
			});
			const dropped = await addLine({
				cartId,
				sku: `SKU-DROP-${SUFFIX}`,
				productId: `prod-drop-${SUFFIX}`,
				qty: 1,
				idempotencyKey: `k-drop-${SUFFIX}`,
			});
			// The add's own guard means an unpriceable line can no longer be CREATED
			// through the route — so the honest way to hold one is the way it happens
			// in a shop: the product is withdrawn after the line was added. The batch
			// read then omits it ("omit, never fail"), which is what the join must
			// survive.
			await commerceStore().softDelete(
				toProductId(`prod-drop-${SUFFIX}`),
				idempotencyKey(`del-drop-${SUFFIX}`),
			);
			const lineIdPriced = (priced["line"] as { lineId: string }).lineId;
			const lineIdDropped = (dropped["line"] as { lineId: string }).lineId;

			const result = await readCart(cartId);
			const pricing = result["pricing"] as PricingWire;
			expect(pricing.allLinesPriced).toBe(false);
			expect(pricing.lines.find((l) => l.lineId === lineIdDropped)?.unitPrice).toBeNull();
			expect(pricing.lines.find((l) => l.lineId === lineIdPriced)?.unitPrice).not.toBeNull();
			expect(pricing.total).toMatchObject({ amount: 1200, currency: "USD" });
		});

		test.each([
			{ method: "get", lineCount: 1 },
			{ method: "getMany", lineCount: 2 },
		])("$method failure degrades pricing and preserves the cart", async ({ method, lineCount }) => {
			const cartId = await createCart();
			for (let index = 0; index < lineCount; index += 1) {
				const key = `fault-${method}-${index}-${SUFFIX}`;
				const productId = `prod-${key}`;
				const sku = `SKU-${key}`;
				await seedProduct({ id: productId, sku, amount: 400 });
				expect(
					await addLine({ cartId, sku, productId, qty: 1, idempotencyKey: `k-${key}` }),
				).toMatchObject({ ok: true, line: { productId, sku, qty: 1 } });
			}
			const before = await readCart(cartId);
			expect(before).toMatchObject({
				ok: true,
				pricing: { degraded: false, allLinesPriced: true },
			});
			const cart = before["cart"] as CartWire;
			expect(cart.lines).toHaveLength(lineCount);
			const ids = cart.lines.map((line) => line.productId);

			// Arm the fault after setup so the add route's own reads can succeed.
			productCalls.reset();
			productCalls.failReads = true;

			const result = await readCart(cartId);
			expect(productCalls.reads).toEqual([[method, method === "get" ? ids[0] : ids]]);
			expect(result["ok"]).toBe(true);
			expect(result["cart"]).toEqual(cart);
			expect(result["pricing"]).toEqual({
				degraded: true,
				lines: [],
				total: null,
				allLinesPriced: false,
			});
		});

		test("a cart of only legacy bare-add lines (no productId) issues NO commerce read at all; pricing.total stays null", async () => {
			await seedStock(`SKU-ONLYBARE-${SUFFIX}`);
			const cartId = await createCart();
			// The route resolves a bare add now (#540), so a line with no productId
			// is one written before that — written here the way it was, through the
			// domain add with a null productId, on the same store.
			const inventory = inventoryStore();
			const legacy = await addLineInDomain(
				{
					cartStore: new EmdashCartStore({
						storage,
						inventory,
						idGen: uuidIdGen,
						clock: systemClock,
					}),
					inventoryStore: inventory,
					clock: systemClock,
					logger: NOOP_LOGGER,
				},
				cartId,
				toSku(`SKU-ONLYBARE-${SUFFIX}`),
				null,
				1,
				idempotencyKey(`k-onlybare-${SUFFIX}`),
			);
			expect(legacy.ok).toBe(true);
			productCalls.reset();

			const result = await readCart(cartId);
			expect(result["ok"]).toBe(true);
			const pricing = result["pricing"] as PricingWire;
			expect(pricing.total).toBeNull();
			expect(pricing.allLinesPriced).toBe(false);
			// Nothing to look up ⇒ nothing is looked up: the read never touches
			// `product_commerce`, the same discipline PDP/PLP hold.
			expect(productCalls.calls).toEqual([]);
		});
	});
});

/**
 * #440 under the real sandbox: a cart opened before the store currency moved is
 * named stale by `cart/read`, and `cart/create` with `replacesStaleCurrencyCartId`
 * hands back an empty cart in the store currency with the old holds released.
 * LAST in the file because it saves a store currency on the shared document
 * store; it puts USD back when it is done.
 */
describe("a cart left in the old currency after a store currency switch (#440, workerd sandbox)", () => {
	test("cart/read flags it, and its replacement is an empty EUR cart that frees the held stock", async () => {
		const settings = new EmdashSettingsStore({ storage, clock: systemClock });
		await seedProduct({
			id: `prod-stale-${SUFFIX}`,
			sku: `SKU-STALE-${SUFFIX}`,
			amount: 900,
			onHand: 1,
		});
		const cartId = await createCart({ currency: "USD" });
		const added = await addLine({
			cartId,
			sku: `SKU-STALE-${SUFFIX}`,
			productId: `prod-stale-${SUFFIX}`,
			qty: 1,
			idempotencyKey: `k-stale-${SUFFIX}`,
		});
		expect(added["ok"]).toBe(true);
		try {
			await settings.update({ currency: "EUR" }, idempotencyKey(`stale-eur-${SUFFIX}`));
			expect((await readCart(cartId))["staleCurrency"]).toEqual({
				cartCurrency: "USD",
				storeCurrency: "EUR",
			});

			const replaced = resultOf(
				await sandboxHandle.invokeRoute("storefront/cart/create", {
					replacesStaleCurrencyCartId: cartId,
				}),
			);
			expect(replaced["ok"]).toBe(true);
			const freshId = replaced["cartId"] as string;
			expect(freshId).not.toBe(cartId);
			const fresh = await readCart(freshId);
			expect(fresh["staleCurrency"]).toBeNull();
			expect(fresh["cart"]).toMatchObject({ state: "active", currency: "EUR", lines: [] });
			// The one unit the old cart held is free again.
			expect(await inventoryStore().getOnHand(toSku(`SKU-STALE-${SUFFIX}`))).toBe(1);
		} finally {
			await settings.update({ currency: "USD" }, idempotencyKey(`stale-usd-${SUFFIX}`));
		}
	});
});
