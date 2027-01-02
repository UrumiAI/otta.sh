/**
 * `makeCommerceClient` — the single composition root every storefront, sync and
 * entitlement route goes through to obtain a `CommerceClient`.
 *
 * INC-D3a retired the http/in-process mode branch outright: `HttpCommerceClient`,
 * `COMMERCE_SERVICE_BASE_URL`, `SERVICE_TOKEN_KEY` and `makeCommerceClientFor`
 * are all gone from `src/`, and `makeCommerceClient` unconditionally builds the
 * in-process client. This suite is therefore about the ONE shape that remains:
 * which class the factory returns, that it spans the whole port, and that a
 * context with no document store fails at construction rather than several
 * frames later inside a storefront route.
 */

import { describe, expect, test } from "vitest";
import { COMMERCE_STORAGE_COLLECTIONS } from "../src/commerce/commerce-storage.js";
import { InProcessCommerceClient } from "../src/commerce/in-process-commerce-client.js";
import { MISSING_STORAGE_MESSAGE } from "../src/commerce/in-process-commerce-stores.js";
import { makeCommerceClient } from "../src/commerce/make-commerce-client.js";
import { STRIPE_SECRET_KEY_KEY, STRIPE_WEBHOOK_SECRET_KEY } from "../src/payment-secrets.js";
import type { PluginContext } from "../src/types.js";
import type { StorageAccess, StorageCollection } from "@urumi.ai/otta-store-emdash";

/**
 * A document store that EXISTS and is never used. This file is about which
 * client the factory returns, not about commerce behaviour, which the client
 * contract's in-process tier covers against a real store. So every collection
 * the deployment declares is present (the in-process composition asks for each
 * by name and fails loudly on a missing one) and every method refuses, so a
 * case that quietly started doing commerce here would fail rather than pass.
 */
function refuseStorageCall(): never {
	throw new Error("this suite asserts client selection, never commerce behaviour");
}

function makeUnusedStorage(): StorageAccess {
	const collection = new Proxy({} as StorageCollection, { get: () => refuseStorageCall });
	return Object.fromEntries(
		Object.keys(COMMERCE_STORAGE_COLLECTIONS).map((name) => [name, collection]),
	);
}

/**
 * A RECORDING kv, not a null-returning stub.
 *
 * `ctx.kv` is a live CREDENTIAL store (`payment-secrets.ts`: the Stripe secret
 * key and the Stripe webhook secret both live there under `settings:*`). A stub
 * that simply answered
 * `null` would let an eager read at construction pass unnoticed — so every key
 * read is recorded, which keeps "building a client reads no credential" an
 * assertion rather than an assumption.
 */
function makeCtx(seed: Record<string, string> = {}): {
	ctx: PluginContext;
	kvReads: string[];
} {
	const store = new Map<string, unknown>(Object.entries(seed));
	const kvReads: string[] = [];
	const ctx: PluginContext = {
		storage: makeUnusedStorage(),
		http: {
			async fetch(): Promise<Response> {
				throw new Error("this suite asserts client selection, never egress");
			},
		},
		kv: {
			async get<T>(key: string): Promise<T | null> {
				kvReads.push(key);
				return store.has(key) ? (store.get(key) as T) : null;
			},
			async set(key: string, value: unknown): Promise<void> {
				store.set(key, value);
			},
			async delete(key: string): Promise<boolean> {
				return store.delete(key);
			},
			async list(): Promise<Array<{ key: string; value: unknown }>> {
				return [...store].map(([key, value]) => ({ key, value }));
			},
		},
	};
	return { ctx, kvReads };
}

describe("makeCommerceClient", () => {
	test("returns the in-process client, reading only the credentials Stripe always needs", async () => {
		// SEEDED, so a read would be a read of something real: if the composition
		// root ever starts reaching for a credential it should not, the recorded
		// key names it.
		const { ctx, kvReads } = makeCtx({
			[STRIPE_SECRET_KEY_KEY]: "sk_test_READ",
			[STRIPE_WEBHOOK_SECRET_KEY]: "whsec_READ",
			// A key an earlier build stored (ADR-0031 retired it): never read.
			"settings:emailApiKey": "email_NEVER_READ",
		});
		const client = await makeCommerceClient(ctx);
		expect(client).toBeInstanceOf(InProcessCommerceClient);
		// Stripe (`stripe-wiring.ts`) has no build-time gate, so resolving whether
		// it is configured means reading BOTH its kv keys on every construction —
		// that is the two reads below, in the order `stripeGatewayFromCtx` issues
		// them. The login email sender is built lazily, so the retired email key is
		// not read here. Cash on delivery's settings are not read either (ADR-0044):
		// its gateway is always armed at checkout, and its policy is read lazily, by a
		// COD placement only — so a card-only store pays nothing for it.
		expect(kvReads).toEqual([STRIPE_SECRET_KEY_KEY, STRIPE_WEBHOOK_SECRET_KEY]);
	});

	test("the client spans the whole port — 39 methods (listShippingOptions joined at #305 part 2; replaceCart and getMyAccount on 2026-10-02; resumeOrderPayment for QA U-2; getShopperState for the header, QA U-14; abandonCartOrder for QA2 X4; getShopPriceDisplay and getCartPriceDisplay for #423; restoreProductCommerce for #447; replaceStaleCurrencyCart for #440; getStorefrontSettings for #547 — the saved currency, the hold window and the hold-timer flag in one read, replacing getSavedStoreCurrency, getShowHoldTimer and the public getCartHoldTtlMinutes; getCartWithSettings for #547 — getCart plus those settings from its own read; applyProductVariantSync for #602 — one save's variant declares and drops in one write; logoutEverywhere for #827), none of them a stub's", async () => {
		const { ctx } = makeCtx();
		const client = await makeCommerceClient(ctx);
		const methods = [...Object.getOwnPropertyNames(Object.getPrototypeOf(client))].filter(
			(name) => name !== "constructor",
		);
		// `typecheck` fails first if the port grows and the client does not, but the
		// count is asserted here too so a silently-dropped method cannot pass.
		expect(methods.length).toBe(39);
		for (const name of methods) {
			expect(typeof (client as unknown as Record<string, unknown>)[name], name).toBe("function");
		}
	});

	test("a context with NO document store fails at construction, naming what is missing", async () => {
		const { ctx } = makeCtx();
		const { storage: _storage, ...withoutStorage } = ctx;
		await expect(makeCommerceClient(withoutStorage)).rejects.toThrow(MISSING_STORAGE_MESSAGE);
	});
});
