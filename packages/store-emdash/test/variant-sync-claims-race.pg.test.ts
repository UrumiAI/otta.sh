/**
 * A bulk re-add (#637) under real concurrency. Postgres only: better-sqlite3 serializes
 * every writer onto one connection and cannot race.
 *
 * A save that brings back many sizes takes each sku claim in one guarded write and then
 * commits them all in one product write. Here other products reach for some of the same
 * skus at the same moment, and the save itself is delivered twice, as a hook and the
 * reconcile sweep can. Whatever the interleaving, at most one live unit may name a sku,
 * and the claim must name that unit: two would sell one stock count.
 *
 * `variant-sync-claims-cases.ts` holds each window open on purpose; this file races the
 * calls for real and checks the invariant over the orders that occur.
 */
import { idempotencyKey, productId, sku } from "@urumi.ai/otta-domain";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	collectionOf,
	EmdashProductCommerceStore,
	PRODUCT_COMMERCE_COLLECTION,
	SKU_OWNERS_COLLECTION,
	type ProductCommerceDoc,
	type SkuOwnerDoc,
	type StorageAccess,
} from "../src/index.js";
import { makePgStorage, PG_ENABLED } from "./describe-each-dialect.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { TickingClock } from "./ticking-clock.js";

const POOL = 8;
const LOOPS = 40;
const SIZES = ["a", "b", "c", "d", "e", "f"];
/** The sizes whose skus another product also asks for. */
const CONTESTED = ["b", "d", "f"];

function lag(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

describe.skipIf(!PG_ENABLED)("bulk variant re-add concurrency [postgres]", () => {
	let storage: StorageAccess;
	let close: () => Promise<void>;
	/** The day before, and the race: hours apart, so what was dropped is past its lease. */
	let before: EmdashProductCommerceStore;
	let racing: EmdashProductCommerceStore;

	beforeAll(async () => {
		const db = await makePgStorage(PRODUCT_COMMERCE_LAYOUT, POOL);
		storage = db.storage;
		close = db.close;
		const at = (iso: string) =>
			new EmdashProductCommerceStore({ storage, clock: new TickingClock(iso) });
		before = at("2026-07-10T00:00:00.000Z");
		racing = at("2026-07-11T00:00:00.000Z");
	}, 180_000);

	afterAll(async () => {
		await close?.();
	});

	test("two deliveries of a bulk re-add racing other products for its skus: one live unit a sku, and the claim names it", async () => {
		const docs = collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION);
		const claims = collectionOf<SkuOwnerDoc>(storage, SKU_OWNERS_COLLECTION);
		let kept = 0;
		let taken = 0;

		for (let loop = 0; loop < LOOPS; loop++) {
			const id = productId(`vs-${String(loop)}`);
			const skuOf = (key: string): string => `VS-${String(loop)}-${key}`;
			const sync = (store: EmdashProductCommerceStore, keys: readonly string[], hour: number) =>
				store.applyVariantSync({
					productId: id,
					contentUpdatedAt: `2026-07-10T0${String(hour)}:00:00.000Z`,
					declares: keys.map((variantKey) => ({
						variantKey,
						key: idempotencyKey(`declare-${variantKey}-${String(hour)}`),
					})),
					orphanKey: (variantKey) => idempotencyKey(`orphan-${variantKey}-${String(hour)}`),
				});
			await sync(before, SIZES, 1);
			for (const key of SIZES) {
				const variant = (await docs.get(id))?.variants[key];
				await before.updateVariantFields(
					{ productId: id, variantKey: key, sku: sku(skuOf(key)) },
					idempotencyKey(`sku-${skuOf(key)}`),
					variant?.updatedAt ?? "",
				);
			}
			await sync(before, [], 2);

			const rivals = CONTESTED.map((key) => productId(`vs-${String(loop)}-rival-${key}`));
			const label = `loop ${String(loop)}`;
			const settled = await Promise.allSettled([
				lag(loop % 4).then(() => sync(racing, SIZES, 3)),
				sync(racing, SIZES, 3),
				...CONTESTED.map((key, i) =>
					lag((loop + i) % 5).then(() =>
						racing.upsert(
							{ productId: rivals[i]!, sku: sku(skuOf(key)) },
							idempotencyKey(`take-${skuOf(key)}`),
						),
					),
				),
			]);
			for (const [i, result] of settled.entries()) {
				if (result.status === "fulfilled") continue;
				// A save never fails over a sku; a rival is only ever told the sku is taken.
				expect(i, `${label}: ${String(result.reason)}`).toBeGreaterThan(1);
				expect(result.reason, label).toMatchObject({ name: "SkuConflictError" });
			}

			const product = await docs.get(id);
			for (const key of SIZES) {
				const size = product?.variants[key];
				expect(size?.orphanedAt, `${label}: ${key} is back`).toBeNull();
				const rival = rivals[CONTESTED.indexOf(key)];
				const holders: { ownerId: string; variantKey: string | null }[] = [];
				if (size?.sku === skuOf(key)) holders.push({ ownerId: id, variantKey: key });
				if (rival !== undefined && (await docs.get(rival))?.sku === skuOf(key)) {
					holders.push({ ownerId: rival, variantKey: null });
				}
				expect(holders.length, `${label}: live units on ${skuOf(key)}`).toBeLessThanOrEqual(1);
				if (rival === undefined)
					expect(holders, `${label}: ${key} was uncontested`).toHaveLength(1);
				const [holder] = holders;
				if (holder === undefined) continue;
				expect(await claims.get(skuOf(key)), label).toMatchObject({ live: true, ...holder });
				if (rival === undefined) continue;
				if (holder.ownerId === id) kept++;
				else taken++;
			}
		}

		// Both interleavings occurred, so both branches were asserted, not just written.
		expect(kept, "a size came back with a contested sku").toBeGreaterThan(0);
		expect(taken, "a rival took a contested sku").toBeGreaterThan(0);
	}, 300_000);
});
