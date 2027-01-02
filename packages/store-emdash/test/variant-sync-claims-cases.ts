/**
 * The sku claims of a bulk variant sync (#637): what they cost, and that they stay true.
 *
 * `applyVariantSync` writes the product once whatever the number of sizes (#602), but a
 * live sku is a claim document of its own. Taking or giving back each one used to be two
 * or three calls, so dropping or re-adding about twenty sizes passed Workers Free's 50
 * queries. These cases pin the cost now, on both sides of the claim budget, and then try
 * to break the one thing the cheaper path must not: a sku names ONE live sellable unit,
 * and that unit's claim says so.
 *
 * Shared by the Node dialects and D1. The guarded write leans on two things a dialect
 * could do differently: a boolean compared inside `updateIf`, and an `updateIf` moving
 * the document's revision. "A release still in flight" fails if the second stops.
 */
import {
	cents,
	currency,
	idempotencyKey,
	money,
	productId,
	sku,
	SkuConflictError,
	VARIANT_SYNC_SKU_CLAIM_BUDGET,
	type ApplyVariantSyncInput,
} from "@urumi.ai/otta-domain";
import { describe, expect, it } from "vitest";
import {
	INVENTORY_COLLECTION,
	newInventoryDoc,
	PRODUCT_COMMERCE_COLLECTION,
	SKU_OWNERS_COLLECTION,
	type SkuOwnerDoc,
	type StorageAccess,
} from "../src/index.js";
import {
	countingCollection,
	type CountingCollection,
	delegatingCollection,
	failCall,
	InjectedCrashError,
	isClaimWrite,
	isGuardedUpdate,
	isUpdateWrite,
	nthCall,
	onId,
	parkCall,
	withCollection,
} from "./helpers/fault-injection.js";
import {
	makeProductCommerceHarness,
	type ProductCommerceHarness,
} from "./product-commerce-harness.js";

/** Past the claim lease, so a claim nothing backs can be taken over. */
const PAST_LEASE_MS = 61_000;

const pid = productId("bulk");
const at = (hour: number): string => `2026-07-10T${String(hour).padStart(2, "0")}:00:00.000Z`;
const sizes = (n: number): string[] =>
	Array.from({ length: n }, (_, i) => `s${String(i).padStart(2, "0")}`);
const skuOf = (key: string): string => `BULK-${key.toUpperCase()}`;

/** One save: it declares `keys` and drops every other live size. */
function save(
	keys: readonly string[],
	hour: number,
	over: Partial<ApplyVariantSyncInput> = {},
): ApplyVariantSyncInput {
	return {
		productId: pid,
		contentUpdatedAt: at(hour),
		declares: keys.map((variantKey) => ({
			variantKey,
			title: variantKey,
			key: idempotencyKey(`declare-${variantKey}-${String(hour)}`),
		})),
		orphanKey: (variantKey) => idempotencyKey(`orphan-${variantKey}-${String(hour)}`),
		...over,
	};
}

const claimOf = (h: ProductCommerceHarness, s: string): Promise<SkuOwnerDoc | null> =>
	h.skuOwners.get(s);

/** Every call a counted collection saw. */
function total({ counts }: Pick<CountingCollection<unknown>, "counts">): number {
	const methods = ["get", "getMany", "getVersioned", "query", "compareAndSet", "updateIf"] as const;
	return methods.reduce((sum, method) => sum + counts.of(method), 0);
}

export function variantSyncClaimsCases(bound: { readonly storage: StorageAccess }): void {
	const products = () => bound.storage[PRODUCT_COMMERCE_COLLECTION]!;
	const owners = () => bound.storage[SKU_OWNERS_COLLECTION]!;

	/** Give one size a sku, as the admin's edit does. */
	async function assign(h: ProductCommerceHarness, key: string, s: string): Promise<void> {
		const variant = (await h.products.get(pid))?.variants[key];
		if (variant === undefined) throw new Error(`no size ${key}`);
		const edited = await h.store.updateVariantFields(
			{ productId: pid, variantKey: key, sku: sku(s) },
			idempotencyKey(`sku-${key}-${s}`),
			variant.updatedAt,
		);
		if (!edited.ok) throw new Error(`sku for ${key} refused: ${edited.reason}`);
	}

	/** `n` live sizes, each holding its own sku. */
	async function seed(h: ProductCommerceHarness, n: number): Promise<string[]> {
		const keys = sizes(n);
		await h.store.applyVariantSync(save(keys, 1));
		for (const key of keys) await assign(h, key, skuOf(key));
		return keys;
	}

	/** Drop every size one at a time, so each claim is released as it goes. */
	async function dropEach(h: ProductCommerceHarness, keys: readonly string[]): Promise<void> {
		for (const key of keys) {
			await h.store.deactivateVariant(pid, key, idempotencyKey(`drop-${key}`), at(2));
		}
	}

	/** A second store over the same rows, its clock `ms` ahead. */
	function later(ms: number, storage: StorageAccess = bound.storage): ProductCommerceHarness {
		const h = makeProductCommerceHarness(bound.storage, { storageForStore: storage });
		h.clock.advance(ms);
		return h;
	}

	/** Run `body` on a store whose calls are counted. */
	async function counted(
		h: ProductCommerceHarness,
		body: (store: ProductCommerceHarness["store"]) => Promise<unknown>,
	) {
		const product = countingCollection(products());
		const claims = countingCollection(owners());
		const counting = later(
			h.clock.now().getTime() - Date.parse("2026-07-10T00:00:00.000Z"),
			withCollection(
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, product.collection),
				SKU_OWNERS_COLLECTION,
				claims.collection,
			),
		);
		const result = await body(counting.store);
		return {
			result,
			product: total(product),
			claims: total(claims),
			writes: claims.counts.of("updateIf") + claims.counts.of("compareAndSet"),
		};
	}

	/**
	 * THE INVARIANT, over every product: a live unit with a sku stands on a live claim
	 * that names it. One claim document a sku, so two live units can never share one.
	 */
	async function expectClaimsTrue(h: ProductCommerceHarness): Promise<void> {
		const { items } = await h.products.query({ limit: 100 });
		for (const { data } of items) {
			const live: [string | null, string][] = [];
			if (data.lifecycle === "live" && data.sku !== null) live.push([null, data.sku]);
			for (const v of Object.values(data.variants)) {
				if (v.orphanedAt === null && v.sku !== null) live.push([v.variantKey, v.sku]);
			}
			for (const [variantKey, s] of live) {
				expect(await claimOf(h, s), `${data.productId} is live on ${s}`).toMatchObject({
					live: true,
					ownerId: data.productId,
					variantKey,
				});
			}
		}
	}

	/** The sizes that are back, as `[key, sku]`. */
	async function liveSizes(h: ProductCommerceHarness): Promise<[string, string | null][]> {
		const doc = await h.products.get(pid);
		return Object.values(doc?.variants ?? {})
			.filter((v) => v.orphanedAt === null)
			.map((v): [string, string | null] => [v.variantKey, v.sku])
			.toSorted(([a], [b]) => (a < b ? -1 : 1));
	}
	const whole = (keys: readonly string[]) => keys.map((key) => [key, skuOf(key)]);

	describe("the cost of a bulk save (#637)", () => {
		it.each([20, 60])("dropping %i sku'd sizes makes no claim call at all", async (n) => {
			const h = makeProductCommerceHarness(bound.storage);
			await seed(h, n);

			const cost = await counted(h, (store) => store.applyVariantSync(save([], 2)));

			expect(cost).toMatchObject({ product: 2, claims: 0, result: { deferred: [] } });
			expect(await liveSizes(h)).toEqual([]);
			await expectClaimsTrue(h);
		});

		// Whichever way the sizes went: together, which keeps the claims, or one at a time,
		// which gives each one back.
		it.each(["one save", "one at a time"])(
			"re-adding 20 dropped by %s costs one write a claim, and a batched read on each side",
			async (how) => {
				const h = makeProductCommerceHarness(bound.storage);
				const keys = await seed(h, 20);
				if (how === "one save") await h.store.applyVariantSync(save([], 2));
				else await dropEach(h, keys);
				expect((await claimOf(h, skuOf("s00")))?.live).toBe(how === "one save");

				const cost = await counted(h, (store) => store.applyVariantSync(save(keys, 3)));

				expect(cost).toEqual({ product: 2, claims: 22, writes: 20, result: { deferred: [] } });
				expect(await liveSizes(h)).toEqual(whole(keys));
				await expectClaimsTrue(h);
			},
		);

		it("re-adding 60 stays at the budget and defers the rest; later saves bring them all back", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 60);
			await h.store.applyVariantSync(save([], 2));

			const cost = await counted(h, (store) => store.applyVariantSync(save(keys, 3)));

			// Only the first batch of 50 claims is read before deferral stops; the twenty taken
			// are one batch to prove.
			expect(cost).toEqual({
				product: 2,
				claims: 22,
				writes: VARIANT_SYNC_SKU_CLAIM_BUDGET,
				result: { deferred: keys.slice(20) },
			});
			expect(await liveSizes(h)).toEqual(whole(keys.slice(0, 20)));
			await expectClaimsTrue(h);

			expect(await h.store.applyVariantSync(save(keys, 4))).toEqual({ deferred: keys.slice(40) });
			expect(await h.store.applyVariantSync(save(keys, 5))).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("a lost product write does not pay for the claims again", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 20);
			await h.store.applyVariantSync(save([], 2));

			// The admin re-titles the product between the sync's read and its write.
			const parked = parkCall(products(), onId(pid, isUpdateWrite));
			const claims = countingCollection(owners());
			const syncing = later(
				0,
				withCollection(
					withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parked.collection),
					SKU_OWNERS_COLLECTION,
					claims.collection,
				),
			).store.applyVariantSync(save(keys, 3));
			await parked.arrived;
			await h.store.upsert({ productId: pid, title: "Peer" }, idempotencyKey("peer"));
			parked.release();

			expect(await syncing).toEqual({ deferred: [] });
			expect(claims.counts.of("updateIf")).toBe(20);
			// The claims once, then their proof before each of the two commits.
			expect(claims.counts.of("getMany")).toBe(3);
			expect((await h.products.get(pid))?.title).toBe("Peer");
			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("drops and re-adds share the budget: past it the drops keep their claims", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 20);
			const [gone, kept] = [keys.slice(0, 17), keys.slice(17)];
			await h.store.applyVariantSync(save(kept, 2));

			const cost = await counted(h, (store) => store.applyVariantSync(save(gone, 3)));

			// 17 taken; releasing the three dropped would be six more, over the twenty.
			expect(cost).toMatchObject({ product: 2, claims: 19, writes: 17 });
			expect(await liveSizes(h)).toEqual(whole(gone));
			expect((await claimOf(h, skuOf("s19")))?.live).toBe(true);
			await expectClaimsTrue(h);
		});
	});

	describe("the claims a bulk drop leaves behind (#637)", () => {
		it("a sku held longer than the lease is free at once; one claimed just now is refused until the lease ends", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 8);
			h.clock.advance(PAST_LEASE_MS);
			await assign(h, "s07", "BULK-NEW");
			await h.store.applyVariantSync(save([], 2));

			const take = (s: string) =>
				h.store.upsert({ productId: productId(`t-${s}`), sku: sku(s) }, idempotencyKey(`t-${s}`));
			await expect(take(skuOf("s00"))).resolves.toMatchObject({ sku: skuOf("s00") });
			await expect(take("BULK-NEW")).rejects.toBeInstanceOf(SkuConflictError);
			h.clock.advance(PAST_LEASE_MS);
			await expect(take("BULK-NEW")).resolves.toMatchObject({ sku: "BULK-NEW" });

			await h.store.applyVariantSync(save(keys, 3));
			expect(await liveSizes(h)).toEqual(
				keys.map((key) => [key, key === "s00" || key === "s07" ? null : skuOf(key)]),
			);
			await expectClaimsTrue(h);
		});

		it("a size takes over the claims other dropped sizes left on its skus, one write each", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const old = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));
			h.clock.advance(PAST_LEASE_MS);
			// Re-keyed: new sizes took the same skus, and were then dropped in their turn.
			const renamed = old.map((key) => `n-${key}`);
			await h.store.applyVariantSync(save(renamed, 3));
			for (const key of old) await assign(h, `n-${key}`, skuOf(key));
			await h.store.applyVariantSync(save([], 4));
			h.clock.advance(PAST_LEASE_MS);

			const cost = await counted(h, (store) => store.applyVariantSync(save(old, 5)));

			// The product again, for whether the other sizes still stand on the claims.
			expect(cost).toMatchObject({ product: 3, claims: 8, writes: 6, result: { deferred: [] } });
			expect(await liveSizes(h)).toEqual(whole(old));
			await expectClaimsTrue(h);
		});

		it("two dropped sizes that name one sku: the first declared gets it, the other comes back without", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["a", "b"], 1));
			await assign(h, "a", "BULK-ONE");
			await h.store.applyVariantSync(save(["b"], 2));
			await assign(h, "b", "BULK-ONE");
			await h.store.applyVariantSync(save([], 3));
			expect((await claimOf(h, "BULK-ONE"))?.live).toBe(false);

			const cost = await counted(h, (store) => store.applyVariantSync(save(["a", "b"], 4)));

			// Settled in one pass: the second is not a claim lost to somebody else.
			expect(cost).toMatchObject({ product: 2, claims: 3, writes: 1 });
			expect(await liveSizes(h)).toEqual([
				["a", "BULK-ONE"],
				["b", null],
			]);
			await expectClaimsTrue(h);
		});

		it("a claim that carries a rename's allocation is replaced whole, and counts as two calls", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 3);
			await h.seedStock(skuOf("s01"), 5);
			await assign(h, "s01", "BULK-RENAMED");
			await dropEach(h, keys);
			expect(await claimOf(h, "BULK-RENAMED")).toMatchObject({
				live: false,
				createsTarget: true,
				allocationId: expect.any(String),
			});

			// s00 takes one of three, s01 the other two, and s02 waits.
			const cost = await counted(h, (store) =>
				store.applyVariantSync(save(keys, 3, { skuClaimBudget: 3 })),
			);

			expect(cost).toMatchObject({ claims: 1 + 1 + 2 + 1, result: { deferred: ["s02"] } });
			const claim = await claimOf(h, "BULK-RENAMED");
			expect(claim).toMatchObject({ live: true, variantKey: "s01", createsTarget: false });
			// The shape the cutover report accepts: no allocation on a claim that made none.
			expect(claim).not.toHaveProperty("allocationId");
			expect(await liveSizes(h)).toEqual([
				["s00", skuOf("s00")],
				["s01", "BULK-RENAMED"],
			]);
			await expectClaimsTrue(h);
		});
	});

	// Older builds recorded the allocation as `createsTarget` alone, with no id.
	it.each([
		["with an allocation id", { allocationId: "allocation" }, { renameAllocationId: "allocation" }],
		["from an older build", {}, {}],
	])(
		"a claim a dead rename left (%s) goes with its empty stock row (#637)",
		async (_, id, rowId) => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 2);
			await dropEach(h, keys);
			// What a rename leaves when its process dies before the product write: a live claim
			// no row backs, and the empty inventory row it had allocated for the units.
			const dead = skuOf("s00");
			await h.skuOwners.put(dead, {
				sku: dead,
				ownerKind: "product",
				ownerId: productId("dead"),
				variantKey: null,
				live: true,
				claimedAt: "2026-07-10T00:00:00.000Z",
				createsTarget: true,
				...id,
			});
			await h.inventoryDocs.put(dead, { ...newInventoryDoc(dead, 0), ...rowId });
			h.clock.advance(PAST_LEASE_MS);

			expect(await h.store.applyVariantSync(save(keys, 3))).toEqual({ deferred: [] });

			expect(await liveSizes(h)).toEqual(whole(keys));
			expect(await h.onHandOf(dead)).toBeNull();
			await expectClaimsTrue(h);
		},
	);

	describe("a bulk re-add against everybody else (#637)", () => {
		it("a release still in flight from an earlier drop does not free the sku a size came back on", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 3);
			const parked = parkCall(owners(), onId(skuOf("s01"), isUpdateWrite));
			const dropping = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parked.collection),
			).store.deactivateVariant(pid, "s01", idempotencyKey("drop-s01"), at(2));
			await parked.arrived;

			await h.store.applyVariantSync(save(keys, 3));
			parked.release();
			await dropping;

			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
			await expect(
				h.store.upsert(
					{ productId: productId("rival"), sku: sku(skuOf("s01")) },
					idempotencyKey("r"),
				),
			).rejects.toBeInstanceOf(SkuConflictError);
		});

		it("a sku taken between the read of its claim and the write keeps its new owner", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));
			h.clock.advance(PAST_LEASE_MS);

			const parked = parkCall(owners(), onId(skuOf("s02"), isGuardedUpdate));
			const syncing = later(
				PAST_LEASE_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parked.collection),
			).store.applyVariantSync(save(keys, 3));
			await parked.arrived;
			await h.store.upsert(
				{ productId: productId("rival"), sku: sku(skuOf("s02")) },
				idempotencyKey("rival"),
			);
			parked.release();

			expect(await syncing).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual(
				keys.map((key) => [key, key === "s02" ? null : skuOf(key)]),
			);
			await expectClaimsTrue(h);
		});

		// Both kinds of claim nothing backs YET: a product new to the sku, and one coming back
		// from the trash with it, whose row already names it.
		it.each(["taking", "restoring"])(
			"a sku another product is %s, its row not yet written, stays that product's",
			async (how) => {
				const h = makeProductCommerceHarness(bound.storage);
				const keys = await seed(h, 2);
				await dropEach(h, keys);
				const rival = productId("rival");
				const take = (on: ProductCommerceHarness) =>
					on.store.upsert({ productId: rival, sku: sku(skuOf("s00")) }, idempotencyKey("take"));
				if (how === "restoring") {
					await take(h);
					await h.store.softDelete(rival, idempotencyKey("trash"));
				}
				const parked = parkCall(
					products(),
					onId(rival, (call) => call.method === "compareAndSet"),
				);
				const rivals = later(
					0,
					withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parked.collection),
				);
				const writing =
					how === "taking"
						? take(rivals)
						: rivals.store.restore(rival, idempotencyKey("restore"), at(4), {
								documentConfirmed: true,
							});
				await parked.arrived;

				await h.store.applyVariantSync(save(keys, 3));
				parked.release();
				await writing;

				expect(await h.store.getByProductId(rival)).toMatchObject({ sku: skuOf("s00") });
				expect(await liveSizes(h)).toEqual([
					["s00", null],
					["s01", skuOf("s01")],
				]);
				await expectClaimsTrue(h);
			},
		);

		it("a sku another product still owes a stock move from is not taken, at any age", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 2);
			await dropEach(h, keys);
			const rival = productId("rival");
			const from = skuOf("s00");
			const row = await h.store.upsert({ productId: rival, sku: sku(from) }, idempotencyKey("r1"));
			await h.seedStock(from, 4);
			const dying = failCall(h.inventoryDocs, onId(from, isUpdateWrite));
			await expect(
				later(
					0,
					withCollection(bound.storage, INVENTORY_COLLECTION, dying.collection),
				).store.updateCommerceFields(
					{ productId: rival, sku: sku("BULK-MOVED") },
					idempotencyKey("r2"),
					row.updatedAt.toISOString(),
				),
			).rejects.toBeInstanceOf(InjectedCrashError);
			h.clock.advance(PAST_LEASE_MS);

			await h.store.applyVariantSync(save(keys, 3));

			expect(await liveSizes(h)).toEqual([
				["s00", null],
				["s01", skuOf("s01")],
			]);
			expect(await claimOf(h, from)).toMatchObject({ live: true, ownerId: rival });
			await expectClaimsTrue(h);
		});

		// The claim is given back under the same lease stamp it was taken with, so only
		// `live` tells a sku its last owner has just taken back from one that is free.
		it("a sku its last owner takes back in the same instant is not taken from it", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["a"], 1));
			await assign(h, "a", "BULK-BACK");
			await h.store.applyVariantSync(save([], 2));
			const rival = productId("rival");
			await h.store.upsert({ productId: rival, sku: sku("BULK-BACK") }, idempotencyKey("take"));
			await h.store.softDelete(rival, idempotencyKey("trash"));

			const parked = parkCall(owners(), onId("BULK-BACK", isGuardedUpdate));
			const syncing = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parked.collection),
			).store.applyVariantSync(save(["a"], 3));
			await parked.arrived;
			await h.store.restore(rival, idempotencyKey("restore"), at(4), { documentConfirmed: true });
			parked.release();
			await syncing;

			expect(await h.store.getByProductId(rival)).toMatchObject({ sku: "BULK-BACK" });
			expect(await liveSizes(h)).toEqual([["a", null]]);
			await expectClaimsTrue(h);
		});

		// The proof before the commit. Nobody whose clock agrees may take a claim this young,
		// so the taker here runs a minute fast.
		it("a claim taken away after the sync wrote it, and before it commits, is noticed", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));

			const parked = parkCall(owners(), onId(skuOf("s05"), isGuardedUpdate));
			const syncing = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parked.collection),
			).store.applyVariantSync(save(keys, 3));
			await parked.arrived;
			await later(PAST_LEASE_MS).store.upsert(
				{ productId: productId("fast"), sku: sku(skuOf("s00")) },
				idempotencyKey("fast"),
			);
			parked.release();

			expect(await syncing).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual(
				keys.map((key) => [key, key === "s00" ? null : skuOf(key)]),
			);
			await expectClaimsTrue(h);
		});

		it("a sku cannot be taken once the sync holds it, however late its product write lands", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));
			h.clock.advance(PAST_LEASE_MS);

			const parked = parkCall(products(), onId(pid, isUpdateWrite));
			const syncing = later(
				PAST_LEASE_MS,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parked.collection),
			).store.applyVariantSync(save(keys, 3));
			await parked.arrived;
			await expect(
				h.store.upsert(
					{ productId: productId("rival"), sku: sku(skuOf("s03")) },
					idempotencyKey("r"),
				),
			).rejects.toBeInstanceOf(SkuConflictError);
			parked.release();
			await syncing;

			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		// The claims a retry reuses are good for one orphaning. A size that came back and was
		// dropped again meanwhile may have a release pinned to a NEWER revision of its claim.
		it("a size brought back and dropped again under the sync is claimed again, not remembered", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 3);
			await h.store.applyVariantSync(save([], 2));

			const parkedWrite = parkCall(products(), onId(pid, isUpdateWrite));
			const syncing = later(
				0,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parkedWrite.collection),
			).store.applyVariantSync(save(keys, 5));
			await parkedWrite.arrived;
			await h.store.upsertVariant(
				{ productId: pid, variantKey: "s01", contentUpdatedAt: at(3) },
				idempotencyKey("peer-back"),
			);
			const parkedRelease = parkCall(owners(), onId(skuOf("s01"), isUpdateWrite));
			const dropping = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedRelease.collection),
			).store.deactivateVariant(pid, "s01", idempotencyKey("peer-drop"), at(4));
			await parkedRelease.arrived;
			parkedWrite.release();
			await syncing;
			parkedRelease.release();
			await dropping;

			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("past the budget, deferral stays in declared order: a later cheaper claim neither leapfrogs nor takes a shared sku", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["s00", "s01", "s02", "s03", "a", "b"], 1));
			await assign(h, "s00", skuOf("s00"));
			await assign(h, "s01", skuOf("s01"));
			await assign(h, "s02", skuOf("s02"));
			await assign(h, "s03", skuOf("s03"));
			await assign(h, "a", "BULK-SHARED");
			// Drop `a`, then give `b` "BULK-SHARED" via a rename so its claim carries an
			// `allocationId`. Bulk-drop all five (> SYNC_MAX_RELEASES) so the claims stay live.
			await h.store.applyVariantSync(save(["s00", "s01", "s02", "s03", "b"], 2));
			await assign(h, "b", "BULK-OLD");
			await h.seedStock("BULK-OLD", 5);
			await assign(h, "b", "BULK-SHARED");
			await h.store.applyVariantSync(save([], 3));
			expect(await claimOf(h, "BULK-SHARED")).toMatchObject({
				live: true,
				variantKey: "b",
				allocationId: expect.any(String),
			});
			h.clock.advance(PAST_LEASE_MS);

			// With budget 5: s00 takes 1; `a` needs DEAD_CLAIM_CALLS (9) because `b` holds
			// BULK-SHARED with an allocationId -> `a` AND `b` defer in declared order, even
			// though `b` alone would only cost 1.
			expect(
				await h.store.applyVariantSync(save(["s00", "a", "b"], 4, { skuClaimBudget: 5 })),
			).toEqual({ deferred: ["a", "b"] });
			expect(await liveSizes(h)).toEqual([["s00", skuOf("s00")]]);

			// The next call starts at `a`, so `a` gets BULK-SHARED and `b` comes back without it.
			expect(
				await h.store.applyVariantSync(save(["s00", "a", "b"], 4, { skuClaimBudget: 5 })),
			).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual([
				["a", "BULK-SHARED"],
				["b", null],
				["s00", skuOf("s00")],
			]);
			await expectClaimsTrue(h);
		});

		it("a claim marked withdrawing in the same millisecond is not overwritten by a guarded claim write", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 5);
			await h.store.applyVariantSync(save([], 2));
			const targetSku = skuOf("s00");

			// Intercept the first `updateIf` on `targetSku`: simulate `#retireClaim` stamping
			// `withdrawing: true` at the exact same `claimedAt`, verify `updateIf` refuses it,
			// then finish the simulated retirement (`live: false`) so the retry reclaims cleanly.
			let sawRefusal = false;
			const rawOwners = owners();
			const guardedOwners = new Proxy(rawOwners, {
				get(target, prop) {
					const value: unknown = Reflect.get(target, prop, target);
					if (typeof value !== "function") return value;
					if (prop !== "updateIf") return (value as (...a: unknown[]) => unknown).bind(target);
					return async (id: string, ...rest: unknown[]) => {
						if (id === targetSku && !sawRefusal) {
							const current = await rawOwners.getVersioned(targetSku);
							if (current !== null) {
								const doc = current.value as SkuOwnerDoc;
								const locked = await rawOwners.compareAndSet(targetSku, current.revision, {
									...doc,
									withdrawing: true,
								});
								expect(locked.applied).toBe(true);
								if (!locked.applied) throw new Error("expected lock write to apply");
								const attempted = (await (
									value as (...a: unknown[]) => Promise<{ applied: boolean }>
								).apply(target, [id, ...rest])) as { applied: boolean };
								expect(attempted.applied).toBe(false);
								sawRefusal = true;
								const retired = await rawOwners.compareAndSet(targetSku, locked.revision, {
									...doc,
									live: false,
									withdrawing: true,
								});
								expect(retired.applied).toBe(true);
								return attempted;
							}
						}
						return (value as (...a: unknown[]) => unknown).apply(target, [id, ...rest]);
					};
				},
			});

			expect(
				await later(
					0,
					withCollection(bound.storage, SKU_OWNERS_COLLECTION, guardedOwners),
				).store.applyVariantSync(save(keys, 3)),
			).toEqual({ deferred: [] });
			expect(sawRefusal).toBe(true);
			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("on CAS retry at budget == N, an evicted first size is retried in declared order rather than deferred behind later held sizes", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["s00"], 1));
			const s00Initial = (await h.products.get(pid))?.variants["s00"];
			expect(
				await h.store.updateVariantFields(
					{
						productId: pid,
						variantKey: "s00",
						sku: sku(skuOf("s00")),
						price: money(cents(1000), currency("USD")),
					},
					idempotencyKey("b2-s00"),
					s00Initial?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			// Drop s00 so s01 can hold EUR on the same unpriced product.
			await h.store.applyVariantSync(save(["s01", "s02"], 2));
			const s01Initial = (await h.products.get(pid))?.variants["s01"];
			expect(
				await h.store.updateVariantFields(
					{
						productId: pid,
						variantKey: "s01",
						sku: sku(skuOf("s01")),
						price: money(cents(2000), currency("EUR")),
					},
					idempotencyKey("b2-s01"),
					s01Initial?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			await assign(h, "s02", skuOf("s02"));
			await h.store.applyVariantSync(save([], 3));

			// Attempt 1 takes s00, s01, s02 (spending the full budget of 3) and parks before
			// committing the product write. A peer brings s00 back and drops it again, moving
			// the product revision and evicting only s00 from `claims.held`.
			const parked = parkCall(products(), onId(pid, isUpdateWrite));
			const syncing = later(
				0,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parked.collection),
			).store.applyVariantSync(save(["s00", "s01", "s02"], 6, { skuClaimBudget: 3 }));
			await parked.arrived;
			await h.store.upsertVariant(
				{ productId: pid, variantKey: "s00", contentUpdatedAt: at(4) },
				idempotencyKey("b2-peer-back"),
			);
			await h.store.deactivateVariant(pid, "s00", idempotencyKey("b2-peer-drop"), at(5));
			parked.release();

			// Declared order holds: s00 (index 0) is retried and keeps USD; s01 (EUR) does not
			// leapfrog ahead to lock the product currency to EUR.
			expect(await syncing).toEqual({ deferred: [] });
			const doc = await h.products.get(pid);
			expect(doc?.variants["s00"]).toMatchObject({
				orphanedAt: null,
				sku: skuOf("s00"),
				price: money(cents(1000), currency("USD")),
			});
			expect(doc?.variants["s01"]).toMatchObject({
				orphanedAt: null,
				sku: skuOf("s01"),
				price: null,
			});
			expect(doc?.variants["s02"]).toMatchObject({
				orphanedAt: null,
				sku: skuOf("s02"),
			});
			await expectClaimsTrue(h);
		});

		it("on CAS retry at budget == N, deferring an evicted middle size also defers later already-held sizes in declared order", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["s00", "s01"], 1));
			await assign(h, "s00", skuOf("s00"));
			const s01Initial = (await h.products.get(pid))?.variants["s01"];
			expect(
				await h.store.updateVariantFields(
					{
						productId: pid,
						variantKey: "s01",
						sku: sku(skuOf("s01")),
						price: money(cents(1000), currency("USD")),
					},
					idempotencyKey("b2m-s01"),
					s01Initial?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			// Drop s01 so s02 can hold EUR while s00 has no price.
			await h.store.applyVariantSync(save(["s00", "s02"], 2));
			const s02Initial = (await h.products.get(pid))?.variants["s02"];
			expect(
				await h.store.updateVariantFields(
					{
						productId: pid,
						variantKey: "s02",
						sku: sku(skuOf("s02")),
						price: money(cents(2000), currency("EUR")),
					},
					idempotencyKey("b2m-s02"),
					s02Initial?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			await h.store.applyVariantSync(save([], 3));

			// Attempt 1 takes s00, s01, s02 (spending budget 3). While parked, a peer evicts
			// only s01 from `claims.held`; s00 and s02 remain fresh in `claims.held`.
			const parked = parkCall(products(), onId(pid, isUpdateWrite));
			const syncing = later(
				0,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parked.collection),
			).store.applyVariantSync(save(["s00", "s01", "s02"], 6, { skuClaimBudget: 3 }));
			await parked.arrived;
			await h.store.upsertVariant(
				{ productId: pid, variantKey: "s01", contentUpdatedAt: at(4) },
				idempotencyKey("b2m-peer-back"),
			);
			await h.store.deactivateVariant(pid, "s01", idempotencyKey("b2m-peer-drop"), at(5));
			parked.release();

			// Attempt 2 keeps s00, hits budget at s01, and must defer BOTH s01 and s02 so s02
			// (EUR) cannot leapfrog s01 (USD) and lock the product currency to EUR.
			expect(await syncing).toEqual({ deferred: ["s01", "s02"] });
			const mid = await h.products.get(pid);
			expect(mid?.variants["s00"]?.orphanedAt).toBeNull();
			expect(mid?.variants["s01"]?.orphanedAt).not.toBeNull();
			expect(mid?.variants["s02"]?.orphanedAt).not.toBeNull();

			// The follow-up save finishes in declared order: s01 keeps USD, s02 clears EUR.
			expect(
				await h.store.applyVariantSync(save(["s00", "s01", "s02"], 6, { skuClaimBudget: 3 })),
			).toEqual({ deferred: [] });
			const after = await h.products.get(pid);
			expect(after?.variants["s01"]).toMatchObject({
				orphanedAt: null,
				sku: skuOf("s01"),
				price: money(cents(1000), currency("USD")),
			});
			expect(after?.variants["s02"]).toMatchObject({
				orphanedAt: null,
				sku: skuOf("s02"),
				price: null,
			});
			await expectClaimsTrue(h);
		});

		it("a same-millisecond heartbeat on restore defeats a skewed-clock guarded claim takeover", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			await h.store.applyVariantSync(save(["s00"], 1));
			await assign(h, "s00", "BULK-SKEW");
			await h.store.applyVariantSync(save([], 2));
			const rival = productId("rival-skew");
			await h.store.upsert({ productId: rival, sku: sku("BULK-SKEW") }, idempotencyKey("take"));
			await h.store.softDelete(rival, idempotencyKey("trash"));

			// Worker A (clock T0) restores `rival`: #reclaimSku writes `live: true, claimedAt: T0`
			// (1st compareAndSet), then parks at #heartbeatClaim (2nd compareAndSet).
			const parkedHeartbeat = parkCall(owners(), nthCall(2, onId("BULK-SKEW", isUpdateWrite)));
			const restoring = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedHeartbeat.collection),
			).store.restore(rival, idempotencyKey("restore-skew"), at(4), { documentConfirmed: true });
			await parkedHeartbeat.arrived;

			// Worker B (clock T0 + PAST_LEASE_MS) runs applyVariantSync: reads rival's deleted
			// row + claim at T0, judges it abandoned under its fast clock, and parks at updateIf.
			const parkedRewrite = parkCall(owners(), onId("BULK-SKEW", isGuardedUpdate));
			const syncing = later(
				PAST_LEASE_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedRewrite.collection),
			).store.applyVariantSync(save(["s00"], 3));
			await parkedRewrite.arrived;

			// Worker A heartbeats within the exact same millisecond T0 and commits `rival` live.
			parkedHeartbeat.release();
			await restoring;

			// Worker B's updateIf must fail because #heartbeatClaim strictly advanced claimedAt;
			// Worker B retries, sees `rival` live, and resurrects s00 without the sku.
			parkedRewrite.release();
			expect(await syncing).toEqual({ deferred: [] });
			expect(await h.store.getByProductId(rival)).toMatchObject({ sku: "BULK-SKEW" });
			expect(await liveSizes(h)).toEqual([["s00", null]]);
			await expectClaimsTrue(h);
		});

		it("a same-millisecond release and guarded reclaim defeats a skewed-clock guarded claim takeover", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const rival = productId("rival-aba-rewrite");
			const sharedSku = "BULK-ABA-REWRITE";

			// Seed rival.v0 as an orphan holding sharedSku.
			await h.store.applyVariantSync({
				productId: rival,
				contentUpdatedAt: at(1),
				declares: [{ variantKey: "v0", title: "v0", key: idempotencyKey("aba-rw-r-decl") }],
				orphanKey: () => idempotencyKey("aba-rw-r-drop"),
			});
			const rVar = (await h.products.get(rival))?.variants["v0"];
			expect(
				await h.store.updateVariantFields(
					{ productId: rival, variantKey: "v0", sku: sku(sharedSku) },
					idempotencyKey("aba-rw-r-sku"),
					rVar?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			await h.store.deactivateVariant(rival, "v0", idempotencyKey("aba-rw-r-deact"), at(2));

			// Seed pid.s00 on sharedSku, drop it, and resurrect it at T1 so sku_owners[sharedSku]
			// stands at plain `.000Z` (`live: true`, `createsTarget: false`, no `allocationId`).
			await h.store.applyVariantSync(save(["s00"], 1));
			await assign(h, "s00", sharedSku);
			await h.store.deactivateVariant(pid, "s00", idempotencyKey("aba-rw-p-drop1"), at(2));

			const T1_MS = 1_000;
			expect(await later(T1_MS).store.applyVariantSync(save(["s00"], 3))).toEqual({
				deferred: [],
			});
			expect(await claimOf(h, sharedSku)).toMatchObject({
				live: true,
				ownerId: pid,
				variantKey: "s00",
				claimedAt: "2026-07-10T00:00:01.000Z",
			});

			// Worker D (clock T1) deactivates pid.s00, committing orphanedAt on pid and parking
			// right before #releaseClaimAt writes `live: false`.
			const parkedRelease = parkCall(owners(), onId(sharedSku, isUpdateWrite));
			const deactivating = later(
				T1_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedRelease.collection),
			).store.deactivateVariant(pid, "s00", idempotencyKey("aba-rw-p-drop2"), at(4));
			await parkedRelease.arrived;

			// Worker B (clock T1 + PAST_LEASE_MS) runs applyVariantSync on rival to resurrect v0:
			// reads rev 1 (live: true, claimedAt: T1) + pid (s00 orphaned), judges it abandoned,
			// and parks at #rewriteClaim's updateIf({ where: sameClaim(rev 1) }).
			const parkedTakeover = parkCall(owners(), onId(sharedSku, isGuardedUpdate));
			const taking = later(
				T1_MS + PAST_LEASE_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedTakeover.collection),
			).store.applyVariantSync({
				productId: rival,
				contentUpdatedAt: at(5),
				declares: [{ variantKey: "v0", title: "v0", key: idempotencyKey("aba-rw-r-res") }],
				orphanKey: () => idempotencyKey("aba-rw-r-drop2"),
			});
			await parkedTakeover.arrived;

			// Worker D finishes #releaseClaimAt -> rev 2: live: false, claimedAt: T1.
			parkedRelease.release();
			await deactivating;

			// Worker A (clock T1, same ms) resurrects pid.s00 via applyVariantSync:
			// enters #rewriteClaim with renewingOwn = false (claim.live === false).
			// Strictly advancing claimedAt prevents rev 3 from matching sameClaim(rev 1).
			expect(await later(T1_MS).store.applyVariantSync(save(["s00"], 5))).toEqual({
				deferred: [],
			});

			// Worker B resumes updateIf({ where: sameClaim(rev 1) }). It must fail; Worker B
			// retries, sees pid.s00 live, and resurrects rival.v0 without the sku.
			parkedTakeover.release();
			expect(await taking).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual([["s00", sharedSku]]);
			expect((await h.products.get(rival))?.variants["v0"]).toMatchObject({
				orphanedAt: null,
				sku: null,
			});
			await expectClaimsTrue(h);
		});

		it("a same-millisecond failed rename withdrawal and #claimSku reclaim defeats a skewed-clock guarded takeover", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const rival = productId("rival-aba-claim");
			const renamer = productId("renamer-aba-claim");
			const sharedSku = "BULK-ABA-CLAIM";

			// Seed rival.v0 as an orphan holding sharedSku.
			await h.store.applyVariantSync({
				productId: rival,
				contentUpdatedAt: at(1),
				declares: [{ variantKey: "v0", title: "v0", key: idempotencyKey("aba-cl-r-decl") }],
				orphanKey: () => idempotencyKey("aba-cl-r-drop"),
			});
			const rVar = (await h.products.get(rival))?.variants["v0"];
			expect(
				await h.store.updateVariantFields(
					{ productId: rival, variantKey: "v0", sku: sku(sharedSku) },
					idempotencyKey("aba-cl-r-sku"),
					rVar?.updatedAt ?? "",
				),
			).toMatchObject({ ok: true });
			await h.store.deactivateVariant(rival, "v0", idempotencyKey("aba-cl-r-deact"), at(2));

			// Seed renamer holding an unrelated stocked sku so it attempts a pristine-target rename.
			await h.store.upsert(
				{ productId: renamer, sku: sku("BULK-ABA-OLD") },
				idempotencyKey("aba-cl-renamer"),
			);
			await h.seedStock("BULK-ABA-OLD", 5);

			// Seed pid.s00 on sharedSku, drop it, and resurrect at T1 so rev 1 has plain `.000Z`.
			await h.store.applyVariantSync(save(["s00"], 1));
			await assign(h, "s00", sharedSku);
			await h.store.deactivateVariant(pid, "s00", idempotencyKey("aba-cl-p-drop1"), at(2));

			const T1_MS = 1_000;
			expect(await later(T1_MS).store.applyVariantSync(save(["s00"], 3))).toEqual({
				deferred: [],
			});
			expect(await claimOf(h, sharedSku)).toMatchObject({
				live: true,
				ownerId: pid,
				variantKey: "s00",
				claimedAt: "2026-07-10T00:00:01.000Z",
			});

			// Worker D (clock T1) deactivates pid.s00 and parks before #releaseClaimAt.
			const parkedRelease = parkCall(owners(), onId(sharedSku, isUpdateWrite));
			const deactivating = later(
				T1_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedRelease.collection),
			).store.deactivateVariant(pid, "s00", idempotencyKey("aba-cl-p-drop2"), at(4));
			await parkedRelease.arrived;

			// Worker B (clock T1 + PAST_LEASE_MS) reads rev 1 and parks at updateIf(sameClaim(rev 1)).
			const parkedTakeover = parkCall(owners(), onId(sharedSku, isGuardedUpdate));
			const taking = later(
				T1_MS + PAST_LEASE_MS,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedTakeover.collection),
			).store.applyVariantSync({
				productId: rival,
				contentUpdatedAt: at(5),
				declares: [{ variantKey: "v0", title: "v0", key: idempotencyKey("aba-cl-r-res") }],
				orphanKey: () => idempotencyKey("aba-cl-r-drop2"),
			});
			await parkedTakeover.arrived;

			// Worker D releases rev 1 -> rev 2: live: false, claimedAt: T1.
			parkedRelease.release();
			await deactivating;

			// At the exact same millisecond T1, renamer attempts a rename onto sharedSku whose
			// pristine target inventory allocation fails before #heartbeatClaim, so #undoClaims
			// runs #retireClaim -> leaves `live: false, withdrawing: true, allocationId`.
			const failingInventory = failCall(
				bound.storage[INVENTORY_COLLECTION]!,
				onId(sharedSku, isClaimWrite),
			);
			const renamerDoc = await h.products.get(renamer);
			await expect(
				later(
					T1_MS,
					withCollection(bound.storage, INVENTORY_COLLECTION, failingInventory.collection),
				).store.updateCommerceFields(
					{ productId: renamer, sku: sku(sharedSku) },
					idempotencyKey("aba-cl-rename-fail"),
					renamerDoc?.updatedAt ?? "",
				),
			).rejects.toBeInstanceOf(InjectedCrashError);
			const retiredClaim = await claimOf(h, sharedSku);
			expect(retiredClaim).toMatchObject({
				live: false,
				withdrawing: true,
				allocationId: expect.any(String),
			});
			expect(retiredClaim?.claimedAt).not.toBe("2026-07-10T00:00:01.000Z");

			// Worker A (clock T1, same ms) resurrects pid.s00 via applyVariantSync:
			// `withdrawing: true` forces oneWrite = false, so #takeSyncClaims goes through
			// #reclaimSku -> #claimSku (current !== null) without calling #heartbeatClaim.
			expect(await later(T1_MS).store.applyVariantSync(save(["s00"], 5))).toEqual({
				deferred: [],
			});
			const reclaimed = await claimOf(h, sharedSku);
			expect(reclaimed?.claimedAt).not.toBe(retiredClaim?.claimedAt);
			expect(reclaimed?.claimedAt).not.toBe("2026-07-10T00:00:01.000Z");

			// Worker B resumes updateIf({ where: sameClaim(rev 1) }). It must fail; Worker B
			// retries, sees pid.s00 live, and resurrects rival.v0 without the sku.
			parkedTakeover.release();
			expect(await taking).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual([["s00", sharedSku]]);
			expect((await h.products.get(rival))?.variants["v0"]).toMatchObject({
				orphanedAt: null,
				sku: null,
			});
			await expectClaimsTrue(h);
		});

		it("two concurrent deliveries of a bulk re-add do not invalidate each other's claim proofs into deferring sizes", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));

			/** Park right before the Nth `getMany` on `sku_owners` (2nd = `#syncClaimsHold`). */
			const parkNthBatchRead = (n: number) => {
				let seen = 0;
				let announce: (() => void) | undefined;
				let releaseGate: (() => void) | undefined;
				const arrived = new Promise<void>((resolve) => {
					announce = resolve;
				});
				const gate = new Promise<void>((resolve) => {
					releaseGate = resolve;
				});
				const raw = owners();
				const getMany = raw.getMany?.bind(raw);
				const collection = delegatingCollection(raw, {
					...(getMany && {
						async getMany(ids: string[]) {
							seen++;
							if (seen === n) {
								announce?.();
								await gate;
							}
							return getMany(ids);
						},
					}),
				});
				return {
					collection,
					arrived,
					release() {
						releaseGate?.();
					},
				};
			};

			// Delivery 1 renews all 6 claims (spending its full budget of 6) and parks right
			// before `#syncClaimsHold`.
			const hold1 = parkNthBatchRead(2);
			const first = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, hold1.collection),
			).store.applyVariantSync(save(keys, 3, { skuClaimBudget: keys.length }));
			await hold1.arrived;

			// Delivery 2 runs the same save while Delivery 1 is parked: it renews all 6 claims
			// past Delivery 1's stamps (spending its own budget of 6) and parks right before its
			// own `#syncClaimsHold`.
			const hold2 = parkNthBatchRead(2);
			const second = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, hold2.collection),
			).store.applyVariantSync(save(keys, 3, { skuClaimBudget: keys.length }));
			await hold2.arrived;

			// Releasing Delivery 1 must let it commit all 6 sizes rather than evicting its held
			// claims over Delivery 2's peer renewal and deferring the tail once out of budget.
			hold1.release();
			const firstResult = await first;
			hold2.release();
			const secondResult = await second;

			expect(firstResult).toEqual({ deferred: [] });
			expect(secondResult).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("a retry that sees a peer delivery already renewed its claims adopts them without rewriting or deferring", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 6);
			await h.store.applyVariantSync(save([], 2));

			// Delivery 2 reads the product and all 6 initial claims, then parks right before
			// its first guarded claim write on `s00`.
			const parkedWrite = parkCall(owners(), onId(skuOf("s00"), isGuardedUpdate));
			const countedOwners = countingCollection(parkedWrite.collection);
			const second = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, countedOwners.collection),
			).store.applyVariantSync(save(keys, 3, { skuClaimBudget: keys.length }));
			await parkedWrite.arrived;

			// Delivery 1 renews all 6 claims and parks right before its product commit, so all
			// 6 sizes are still orphaned on the product document when Delivery 2 retries.
			const parkedCommit = parkCall(products(), onId(pid, isUpdateWrite));
			const first = later(
				0,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parkedCommit.collection),
			).store.applyVariantSync(save(keys, 3, { skuClaimBudget: keys.length }));
			await parkedCommit.arrived;

			// Delivery 2's guarded write on `s00` fails once; on retry it observes every claim
			// strictly past what it saw for this same orphaning, adopts them with zero further
			// claim writes, and commits all 6 sizes.
			parkedWrite.release();
			expect(await second).toEqual({ deferred: [] });
			expect(countedOwners.counts.of("updateIf")).toBe(1);

			parkedCommit.release();
			expect(await first).toEqual({ deferred: [] });
			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
		});

		it("a peer delivery adopting another delivery's renewed claim still defeats an earlier in-flight release", async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const keys = await seed(h, 3);

			// An earlier drop of `s01` commits the orphan and parks before releasing the claim.
			const parkedRelease = parkCall(owners(), onId(skuOf("s01"), isUpdateWrite));
			const dropping = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedRelease.collection),
			).store.deactivateVariant(pid, "s01", idempotencyKey("drop-s01-peer"), at(2));
			await parkedRelease.arrived;

			// Delivery 1 reads the initial claim and parks right before its guarded write.
			const parkedWrite = parkCall(owners(), onId(skuOf("s01"), isGuardedUpdate));
			const first = later(
				0,
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, parkedWrite.collection),
			).store.applyVariantSync(save(keys, 3));
			await parkedWrite.arrived;

			// Delivery 2 renews the claim (moving its revision past the parked release) and
			// parks before committing the product document.
			const parkedCommit = parkCall(products(), onId(pid, isUpdateWrite));
			const second = later(
				0,
				withCollection(bound.storage, PRODUCT_COMMERCE_COLLECTION, parkedCommit.collection),
			).store.applyVariantSync(save(keys, 3));
			await parkedCommit.arrived;

			// Delivery 1 fails its guarded write, retries, adopts Delivery 2's renewal, and
			// commits `s01` live before the parked release runs.
			parkedWrite.release();
			expect(await first).toEqual({ deferred: [] });
			parkedRelease.release();
			await dropping;
			parkedCommit.release();
			expect(await second).toEqual({ deferred: [] });

			expect(await liveSizes(h)).toEqual(whole(keys));
			await expectClaimsTrue(h);
			await expect(
				h.store.upsert(
					{ productId: productId("rival-peer-release"), sku: sku(skuOf("s01")) },
					idempotencyKey("rival-peer-release"),
				),
			).rejects.toBeInstanceOf(SkuConflictError);
		});
	});
}
