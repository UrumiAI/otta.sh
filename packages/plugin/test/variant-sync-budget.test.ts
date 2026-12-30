/**
 * What a BULK variant save costs a whole hook, and what happens past its bound (#637).
 *
 * `sync-hooks.sandbox.test.ts` pins one save of twenty sizes inside workerd. Here the
 * real handlers run over a real document store with every storage and kv call counted,
 * on both plans: Workers Free, where an invocation has 50 queries for the plugin and the
 * CMS's own save together, and Workers Paid, where one save carries on until every size
 * is back.
 *
 * A publish makes 8 calls whatever it carries: two kv reads to build the client, then a
 * read and a write each for the title, the activation and the variants. A draft save
 * has no activation, so 6.
 */
import { idempotencyKey, productId, sku, SkuConflictError } from "@urumi.ai/otta-domain";
import {
	collectionOf,
	EmdashProductCommerceStore,
	PRODUCT_COMMERCE_COLLECTION,
	SKU_OWNERS_COLLECTION,
	systemClock,
	type ProductCommerceDoc,
	type SkuOwnerDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import { createAfterPublishHandler, createAfterSaveHandler } from "../src/sync/hooks.js";
import { sweepContext } from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const ID = "bulk";
const PAID = 600;
const at = (hour: number): string => `2026-07-10T0${String(hour)}:00:00.000Z`;

let storage: StorageAccess;
let warnings: string[];
let errors: string[];

beforeEach(async () => {
	({ storage } = await makeSqliteStorage(commerceStorageLayout()));
	warnings = [];
	errors = [];
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warnings.push(args.map(String).join(" "));
	});
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	});
}, 120_000);

afterEach(() => {
	vi.restoreAllMocks();
});

const store = () => new EmdashProductCommerceStore({ storage, clock: systemClock });
const product = () =>
	collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION).get(ID);
const skuOf = (key: string): string => `BULK-${key}`.toUpperCase();

/** One save of the product as EmDash hands it to a hook. Returns the calls it made. */
async function save(
	keys: readonly string[],
	hour: number,
	{ publish = false, plan }: { publish?: boolean; plan?: number } = {},
): Promise<number> {
	const counter = { calls: 0 };
	const ctx = sweepContext(
		storage,
		counter,
		plan === undefined ? {} : { [BACKGROUND_WORK_KEY]: plan },
	);
	const content = {
		id: ID,
		status: publish ? "published" : "draft",
		updatedAt: at(hour),
		version: hour,
		data: { title: "Bulk", variants: keys.map((key) => ({ key, name: key })) },
	};
	if (publish) await createAfterPublishHandler()({ content, collection: "products" }, ctx);
	else await createAfterSaveHandler()({ content, collection: "products", isNew: false }, ctx);
	return counter.calls;
}

/** `n` sizes, each given a sku, all then dropped by one save. */
async function droppedSizes(n: number): Promise<string[]> {
	const keys = Array.from({ length: n }, (_, i) => `s${String(i).padStart(2, "0")}`);
	await save(keys, 1);
	for (const key of keys) {
		const edited = await store().updateVariantFields(
			{ productId: productId(ID), variantKey: key, sku: sku(skuOf(key)) },
			idempotencyKey(`sku-${key}`),
			(await product())?.variants[key]?.updatedAt ?? "",
		);
		expect(edited.ok).toBe(true);
	}
	await save([], 2);
	return keys;
}

/** The sizes that are back. Each must have its sku, and stand on a claim that names it. */
async function back(): Promise<string[]> {
	const claims = collectionOf<SkuOwnerDoc>(storage, SKU_OWNERS_COLLECTION);
	const live = Object.values((await product())?.variants ?? {}).filter(
		(v) => v.orphanedAt === null,
	);
	for (const { variantKey, sku: held } of live) {
		expect(held).toBe(skuOf(variantKey));
		expect(await claims.get(skuOf(variantKey))).toMatchObject({
			live: true,
			ownerId: ID,
			variantKey,
		});
	}
	return live.map((v) => v.variantKey).toSorted();
}

test.each([
	["a draft save", false, 6 + 22],
	["a publish", true, 8 + 22],
])(
	"%s that re-adds 20 sized variants with skus costs one write a size and two batched reads",
	async (_, publish, calls) => {
		const keys = await droppedSizes(20);

		// 20 claim writes, between the read that finds the claims and the one that proves them.
		expect(await save(keys, 3, { publish })).toBe(calls);

		expect(await back()).toEqual(keys);
		expect([...warnings, ...errors]).toEqual([]);
	},
);

test("on Workers Free a publish that re-adds 50 brings back 20, says how many are missing, and each later publish brings back more", async () => {
	const keys = await droppedSizes(50);

	// The 30 above, and the one kv read that asks which plan this is.
	expect(await save(keys, 3, { publish: true })).toBe(31);
	expect(await back()).toEqual(keys.slice(0, 20));
	expect(warnings).toEqual([expect.stringContaining("product_id=bulk brings back more sizes")]);
	expect(warnings[0]).toContain("30 are still missing");
	// What waits is an ordinary dropped size: it keeps its sku, and its claim still stands
	// for as long as any claim nobody backs does.
	expect((await product())?.variants["s49"]).toMatchObject({ sku: skuOf("s49") });
	await expect(
		store().upsert({ productId: productId("other"), sku: sku(skuOf("s49")) }, idempotencyKey("o")),
	).rejects.toBeInstanceOf(SkuConflictError);

	// One fewer from here on: the product is active already, so that write is skipped.
	expect(await save(keys, 4, { publish: true })).toBe(30);
	expect(await back()).toEqual(keys.slice(0, 40));
	expect(await save(keys, 5, { publish: true })).toBe(7 + 12);
	expect(await back()).toEqual(keys);
	expect(warnings).toHaveLength(2);
	expect(errors).toEqual([]);
});

test("on Workers Paid one save brings back all 50", async () => {
	const keys = await droppedSizes(50);

	const calls = await save(keys, 3, { plan: PAID });

	expect(await back()).toEqual(keys);
	// Three rounds of the variant sync, not fifty sizes at three calls each.
	expect(calls).toBeLessThan(75);
	expect([...warnings, ...errors]).toEqual([]);
});

test("a later round that fails keeps what the earlier ones brought back, and says so", async () => {
	const keys = await droppedSizes(50);
	const raw = storage[PRODUCT_COMMERCE_COLLECTION]!;
	// The title's write, the first round's, then the second round's: that one fails.
	let writes = 0;
	storage[PRODUCT_COMMERCE_COLLECTION] = new Proxy(raw, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (property === "compareAndSet" && ++writes === 3) throw new Error("injected fault");
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	});

	await save(keys, 3, { plan: PAID });
	storage[PRODUCT_COMMERCE_COLLECTION] = raw;

	expect(await back()).toEqual(keys.slice(0, 20));
	expect(errors).toEqual([
		expect.stringContaining("variant sync failed for product_id=bulk declares=50 part-way"),
	]);
	await save(keys, 4, { plan: PAID });
	expect(await back()).toEqual(keys);
});

test("dropping 50 costs what any save costs", async () => {
	const keys = await droppedSizes(50);
	await save(keys, 3, { plan: PAID });
	expect(await back()).toEqual(keys);

	expect(await save([], 4)).toBe(6);
	expect(await back()).toEqual([]);
	expect(errors).toEqual([]);
});
