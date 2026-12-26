/** Count the real host calls on both sides of the storefront catalog join. */
import { cents, currency, money, productId, sku } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	INVENTORY_COLLECTION,
	newShellProductDoc,
	PRODUCT_COMMERCE_COLLECTION,
	SKU_OWNERS_COLLECTION,
	type ProductCommerceDoc,
	type StorageCollection,
} from "../src/index.js";
import { readIndexedIds, type QueryOptions } from "../src/storage-access.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import {
	countingCollection,
	delegatingCollection,
	withoutGetMany,
} from "./helpers/fault-injection.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { makeProductCommerceHarness } from "./product-commerce-harness.js";

describeEachDialect("catalog storage reads", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	// Widths on both sides of the D1 parameter boundary (#578), including
	// repeated inputs, missing stock, zero and positive stock.
	test.each([0, 1, 25, 49, 50, 51, 100, 101])(
		"batches %i distinct keys on both sides",
		async (size) => {
			const products = countingCollection(bound.collection(PRODUCT_COMMERCE_COLLECTION));
			const inventory = countingCollection(bound.collection(INVENTORY_COLLECTION));
			const owners = countingCollection(bound.collection(SKU_OWNERS_COLLECTION));
			const h = makeProductCommerceHarness(bound.storage, {
				storageForStore: {
					...bound.storage,
					[PRODUCT_COMMERCE_COLLECTION]: products.collection,
					[INVENTORY_COLLECTION]: inventory.collection,
					[SKU_OWNERS_COLLECTION]: owners.collection,
				},
			});
			const ids = Array.from({ length: size }, (_, i) => productId(`prod-${String(i)}`));
			const skus = ids.map((id) => sku(`SKU-${id}`));
			const expected = new Map<string, boolean>();
			await Promise.all(
				ids.map(async (id, i) => {
					const unit = skus[i]!;
					expected.set(id, i % 3 === 1);
					await h.seedProduct({
						id,
						sku: unit,
						priceCents: 100,
						createdAt: h.clock.now().toISOString(),
					});
					if (i % 3 !== 2) await h.seedStock(unit, i % 3);
				}),
			);
			const batches = Math.ceil(size / 50);
			const views = await h.store.listCommerceByIds([...ids, ...ids.toReversed()]);
			expect(views).toHaveLength(size);
			expect(new Map(views.map((v) => [v.productId, v.inStock]))).toEqual(expected);
			for (const read of [products, inventory]) {
				expect(read.counts.of("getMany")).toBe(batches);
				expect(read.counts.of("get")).toBe(0);
				expect(read.counts.of("query")).toBe(0);
			}

			const bySku = await h.store.getProductIdsBySku([...skus, ...skus]);
			expect(bySku).toEqual(new Map(skus.map((s, i) => [s, ids[i]])));
			expect(owners.counts.of("getMany")).toBe(batches);
			expect(owners.counts.of("get")).toBe(0);
			expect(products.counts.of("getMany")).toBe(2 * batches);
		},
	);

	test("a single catalog key uses point reads and checks the stored product id", async () => {
		const rawProducts = bound.collection<ProductCommerceDoc>(PRODUCT_COMMERCE_COLLECTION);
		const products = countingCollection(rawProducts);
		const inventory = countingCollection(bound.collection(INVENTORY_COLLECTION));
		const h = makeProductCommerceHarness(bound.storage, {
			storageForStore: {
				...bound.storage,
				[PRODUCT_COMMERCE_COLLECTION]: products.collection,
				[INVENTORY_COLLECTION]: inventory.collection,
			},
		});
		const id = productId("point-product");
		const unit = sku("POINT-SKU");
		await h.seedProduct({ id, sku: unit, priceCents: 100, createdAt: h.clock.now().toISOString() });
		await h.seedStock(unit, 1);

		expect(await h.store.listCommerceByIds([id])).toMatchObject([{ productId: id, inStock: true }]);
		expect(await h.store.listCommerceByIds([productId("missing")])).toEqual([]);
		const doc = await rawProducts.get(id);
		if (doc === null) throw new Error("expected the seeded product");
		await rawProducts.put(id, { ...doc, productId: productId("mismatched") });
		expect(await h.store.listCommerceByIds([id])).toEqual([]);

		expect(products.counts.of("get")).toBe(3);
		expect(inventory.counts.of("get")).toBe(1);
		for (const read of [products, inventory]) {
			expect(read.counts.of("getMany")).toBe(0);
			expect(read.counts.of("query")).toBe(0);
		}
	});

	test("legacy defaults and live stock survive the catalog projection", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const id = productId("legacy-live");
		const unit = sku("SKU-LEGACY");
		const doc: ProductCommerceDoc = {
			...newShellProductDoc(id, h.clock.now().toISOString()),
			lifecycle: "live",
			active: true,
			sku: unit,
			price: money(cents(100), currency("USD")),
			title: "Legacy",
			titleRejection: "old rejection",
		};
		delete doc.taxStatus;
		delete doc.downloadAsset;
		await bound.collection<ProductCommerceDoc>(PRODUCT_COMMERCE_COLLECTION).put(id, doc);
		expect((await h.store.getManyByProductId([id])).get(id)).toEqual(
			await h.store.getByProductId(id),
		);
		expect(await h.store.listCommerceByIds([id, id])).toEqual([
			{
				productId: id,
				sku: unit,
				price: doc.price,
				title: "Legacy",
				compareAtPrice: null,
				taxClass: null,
				taxStatus: "taxable",
				active: true,
				inStock: false,
			},
		]);
		await h.seedStock(unit, 2);
		expect(await h.store.listCommerceByIds([id])).toMatchObject([{ inStock: true }]);
	});

	test("collections without getMany still query products in bulk and overlap stock reads", async () => {
		const storage = withoutGetMany(bound.storage);
		const products = countingCollection(storage[PRODUCT_COMMERCE_COLLECTION]!);
		const inventory = countingCollection(storage[INVENTORY_COLLECTION]!);
		storage[PRODUCT_COMMERCE_COLLECTION] = products.collection;
		storage[INVENTORY_COLLECTION] = inventory.collection;
		const h = makeProductCommerceHarness(bound.storage, { storageForStore: storage });
		for (const id of ["a", "b"])
			await h.seedProduct({ id, sku: id, priceCents: 100, createdAt: h.clock.now().toISOString() });
		await h.seedStock("a", 2);
		const views = await h.store.listCommerceByIds(["a", "b", "a", "missing"].map(productId));
		expect(new Map(views.map((v) => [v.productId, v.inStock]))).toEqual(
			new Map([
				["a", true],
				["b", false],
			]),
		);
		expect(products.counts.of("query")).toBe(1);
		expect(products.counts.of("get")).toBe(0);
		expect(inventory.counts.of("get")).toBe(2);
		expect(inventory.counts.peakConcurrency()).toBeGreaterThan(1);

		// The legacy field query can match more than one document for one requested
		// id when a row predates the convention of using its productId as its key.
		const rawProducts = bound.collection<ProductCommerceDoc>(PRODUCT_COMMERCE_COLLECTION);
		const doc = await rawProducts.get("a");
		if (doc === null) throw new Error("expected the seeded product");
		await rawProducts.put("old-key", { ...doc, sku: sku("old-SKU") });
		await h.seedStock("old-SKU", 3);
		const legacyViews = await h.store.listCommerceByIds([productId("a")]);
		expect(legacyViews).toHaveLength(2);
		expect(new Map(legacyViews.map((view) => [view.sku, view.inStock]))).toEqual(
			new Map([
				["a", true],
				["old-SKU", true],
			]),
		);
	});

	// Without an order the host sorts on `created_at`, which SQLite and D1 serve by
	// walking the whole collection (#789). Every page of every chunk has to ask.
	test("every fallback query orders on the field it filters on, across chunks and pages", async () => {
		const raw = bound.collection<ProductCommerceDoc>(PRODUCT_COMMERCE_COLLECTION);
		const at = "2026-07-10T00:00:00.000Z";
		// 120 legacy rows share one id, so that chunk needs a second page.
		const keys = Array.from({ length: 120 }, (_, i) => `old-key-${String(i).padStart(3, "0")}`);
		await Promise.all(
			keys.map((key) =>
				raw.put(key, { ...newShellProductDoc(productId("shared"), at), title: key }),
			),
		);
		await raw.put("last", newShellProductDoc(productId("last"), at));
		const sent: QueryOptions[] = [];
		const recorded = (collection: StorageCollection<ProductCommerceDoc>) =>
			delegatingCollection(collection, {
				query: (options) => {
					sent.push(options ?? {});
					return collection.query(options);
				},
			});
		const older = withoutGetMany(bound.storage)[
			PRODUCT_COMMERCE_COLLECTION
		] as StorageCollection<ProductCommerceDoc>;
		const missing = Array.from({ length: 60 }, (_, i) => `missing-${String(i)}`);

		const docs = await readIndexedIds(recorded(older), "productId", ["shared", ...missing, "last"]);

		expect(docs.map((doc) => doc.title ?? doc.productId).toSorted()).toEqual(
			[...keys, "last"].toSorted(),
		);
		expect(sent).toHaveLength(3); // two pages of the first chunk, one of the second
		expect(sent.filter((options) => options.cursor !== undefined)).toHaveLength(1);
		for (const options of sent) expect(options.orderBy).toEqual({ productId: "asc" });

		// A legacy ill-formed id takes the field query even when `getMany` exists, and
		// only for its own chunk.
		sent.length = 0;
		const batches: string[][] = [];
		const counted = delegatingCollection(recorded(raw), {
			getMany: async (ids) => {
				batches.push(ids);
				return (await raw.getMany?.(ids)) ?? new Map<string, ProductCommerceDoc>();
			},
		});
		const clean = missing.slice(0, 50);
		await readIndexedIds(counted, "productId", [...clean, "legacy-\uD800"]);
		expect(batches).toEqual([clean]);
		expect(sent.map((options) => options.orderBy)).toEqual([{ productId: "asc" }]);
	});
});
