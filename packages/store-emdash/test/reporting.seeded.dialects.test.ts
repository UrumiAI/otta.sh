/**
 * Every bucket of the rollup adapter, for all three intervals, against a
 * FROM-SCRATCH computation of the same seed.
 *
 * The oracle is the domain's own `InMemoryReportingStore` — the IO-free adapter
 * that computes the four aggregates in plain JS over the rows, and the first
 * adapter the contract ever passed. Comparing against it rather than against
 * hand-written numbers is what makes this suite an EQUIVALENCE claim: the rollup
 * path (write-time counters, read-time fold over day documents) must agree with a
 * read-time scan on every bucket, every currency and every boundary, or the two
 * disagree and the seed says where.
 *
 * The seed is deliberately awkward where the boundaries are: a Sunday and the
 * Monday after it, the last day of a month and the first of the next, two
 * currencies on one day, a day whose only activity is a refund, a refund against
 * an order created long before the window, and a zero-total order in a
 * revenue-counting state (which is a bucket at `revenueCents: 0`, not an absent
 * one).
 */
import { InMemoryReportingStore } from "@urumi.ai/otta-domain/testing";
import {
	idempotencyKey,
	productId as brandProductId,
	sku as brandSku,
	type DateRange,
	type ProductKind,
	type ReportInterval,
} from "@urumi.ai/otta-domain";
import { describe, expect, test } from "vitest";
import {
	collectionOf,
	EmdashProductCommerceStore,
	INVENTORY_COLLECTION,
	isScanPageLimitError,
	newShellProductDoc,
	PRODUCT_COMMERCE_COLLECTION,
	publishKeyFor,
	REPORTING_DAILY_COLLECTION,
	SKU_OWNERS_COLLECTION,
	type InventoryDoc,
	type ProductCommerceDoc,
	type SkuOwnerDoc,
} from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { countingCollection } from "./helpers/fault-injection.js";
import { REPORTING_LAYOUT } from "./reporting-collections.js";
import { makeReportingHarness, type ReportingHarness } from "./reporting-harness.js";

interface SeedOrder {
	id: string;
	state: string;
	currency: string;
	createdAt: string;
	totalCents: number;
}

interface SeedRefund {
	orderId: string;
	amountCents: number;
	currency: string;
	status?: string;
}

/** 20 orders over two months, two currencies and both week boundaries. */
const SEED_ORDERS: SeedOrder[] = [
	// Sunday 2026-06-28 — the week of Mon 2026-06-22.
	{
		id: "s1",
		state: "paid",
		currency: "USD",
		createdAt: "2026-06-28T23:59:59.999Z",
		totalCents: 1100,
	},
	// Monday 2026-06-29 — a new week, still June.
	{
		id: "s2",
		state: "completed",
		currency: "USD",
		createdAt: "2026-06-29T00:00:00.000Z",
		totalCents: 2200,
	},
	{
		id: "s3",
		state: "pending",
		currency: "USD",
		createdAt: "2026-06-29T06:00:00.000Z",
		totalCents: 9900,
	},
	// Tuesday 2026-06-30 — last day of the month, same week as s2.
	{
		id: "s4",
		state: "shipped",
		currency: "EUR",
		createdAt: "2026-06-30T12:00:00.000Z",
		totalCents: 3300,
	},
	{
		id: "s5",
		state: "refunded",
		currency: "EUR",
		createdAt: "2026-06-30T13:00:00.000Z",
		totalCents: 4400,
	},
	// Wednesday 2026-07-01 — new MONTH, same week as s2/s4.
	{
		id: "s6",
		state: "delivered",
		currency: "USD",
		createdAt: "2026-07-01T00:00:00.001Z",
		totalCents: 5500,
	},
	{
		id: "s7",
		state: "cancelled",
		currency: "USD",
		createdAt: "2026-07-01T10:00:00.000Z",
		totalCents: 6600,
	},
	{
		id: "s8",
		state: "processing",
		currency: "EUR",
		createdAt: "2026-07-01T11:00:00.000Z",
		totalCents: 7700,
	},
	// Sunday 2026-07-05 / Monday 2026-07-06 — the second week split.
	{
		id: "s9",
		state: "paid",
		currency: "USD",
		createdAt: "2026-07-05T22:00:00.000Z",
		totalCents: 1200,
	},
	{
		id: "s10",
		state: "paid",
		currency: "USD",
		createdAt: "2026-07-06T02:00:00.000Z",
		totalCents: 1300,
	},
	{
		id: "s11",
		state: "expired",
		currency: "EUR",
		createdAt: "2026-07-06T03:00:00.000Z",
		totalCents: 8800,
	},
	{
		id: "s12",
		state: "failed",
		currency: "USD",
		createdAt: "2026-07-06T04:00:00.000Z",
		totalCents: 7000,
	},
	// A ZERO-total order in a revenue-counting state: a bucket at 0, never absent.
	{
		id: "s13",
		state: "paid",
		currency: "GBP",
		createdAt: "2026-07-07T09:00:00.000Z",
		totalCents: 0,
	},
	// A day whose ONLY activity is a refund (the order is `refunded`, so no revenue).
	{
		id: "s14",
		state: "refunded",
		currency: "USD",
		createdAt: "2026-07-08T09:00:00.000Z",
		totalCents: 2500,
	},
	// Several states on one day in one currency, so a state bucket holds more than 1.
	{
		id: "s15",
		state: "paid",
		currency: "USD",
		createdAt: "2026-07-09T01:00:00.000Z",
		totalCents: 1000,
	},
	{
		id: "s16",
		state: "paid",
		currency: "USD",
		createdAt: "2026-07-09T02:00:00.000Z",
		totalCents: 1000,
	},
	{
		id: "s17",
		state: "pending",
		currency: "USD",
		createdAt: "2026-07-09T03:00:00.000Z",
		totalCents: 1000,
	},
	{
		id: "s18",
		state: "pending",
		currency: "EUR",
		createdAt: "2026-07-09T04:00:00.000Z",
		totalCents: 1000,
	},
	// Outside every window asserted below — a refund against it must not leak in.
	{
		id: "s19",
		state: "paid",
		currency: "USD",
		createdAt: "2026-05-01T09:00:00.000Z",
		totalCents: 4000,
	},
	// The last day of the widest window, so an inclusive `to` is exercised.
	{
		id: "s20",
		state: "completed",
		currency: "EUR",
		createdAt: "2026-07-10T23:00:00.000Z",
		totalCents: 9100,
	},
];

const SEED_REFUNDS: SeedRefund[] = [
	// A partial against a still-`paid` order: revenue untouched, refund stated beside it.
	{ orderId: "s1", amountCents: 100, currency: "USD" },
	// Two rows on one order AGGREGATE rather than the last one winning.
	{ orderId: "s5", amountCents: 400, currency: "EUR" },
	{ orderId: "s5", amountCents: 4000, currency: "EUR" },
	// The refund carries its own currency; here it differs from nothing, but the
	// bucket it lands in is the ORDER's creation day, not the refund's own instant.
	{ orderId: "s14", amountCents: 2500, currency: "USD" },
	// Not finalized: capacity held or released, never money that came back.
	{ orderId: "s15", amountCents: 999, currency: "USD", status: "reserved" },
	{ orderId: "s16", amountCents: 888, currency: "USD", status: "unverified" },
	{ orderId: "s17", amountCents: 777, currency: "USD", status: "voided" },
	// An order OUTSIDE the asserted windows: its refund is outside them too.
	{ orderId: "s19", amountCents: 4000, currency: "USD" },
];

/** Every window the equivalence is asserted over. */
const WINDOWS: { name: string; range: DateRange }[] = [
	{
		name: "the whole seed",
		range: { from: "2026-06-22T00:00:00.000Z", to: "2026-07-10T23:59:59.999Z" },
	},
	{
		name: "a month boundary",
		range: { from: "2026-06-29T00:00:00.000Z", to: "2026-07-01T23:59:59.999Z" },
	},
	{
		name: "one day",
		range: { from: "2026-07-09T00:00:00.000Z", to: "2026-07-09T23:59:59.999Z" },
	},
	{
		name: "a window with no orders in it",
		range: { from: "2026-06-01T00:00:00.000Z", to: "2026-06-21T23:59:59.999Z" },
	},
];

const INTERVALS: ReportInterval[] = ["day", "week", "month"];

/** The from-scratch oracle, seeded with the same rows. */
function oracle(): InMemoryReportingStore {
	const fake = new InMemoryReportingStore();
	for (const o of SEED_ORDERS) fake.seedOrder(o);
	for (const r of SEED_REFUNDS) fake.seedRefund(r);
	return fake;
}

async function seeded(h: ReportingHarness): Promise<ReportingHarness> {
	for (const o of SEED_ORDERS) await h.seedOrder(o);
	for (const r of SEED_REFUNDS) await h.seedRefund(r);
	return h;
}

describeEachDialect("EmdashReportingStore seeded aggregates", (ctx) => {
	const bound = ctx.useStorage(REPORTING_LAYOUT);

	for (const window of WINDOWS) {
		describe(window.name, () => {
			for (const interval of INTERVALS) {
				test(`revenueByPeriod by ${interval} equals a from-scratch computation`, async () => {
					const h = await seeded(makeReportingHarness(bound.storage));
					expect(await h.store.revenueByPeriod(window.range, interval)).toEqual(
						await oracle().revenueByPeriod(window.range, interval),
					);
				});
			}

			test("ordersByStatus equals a from-scratch computation", async () => {
				const h = await seeded(makeReportingHarness(bound.storage));
				expect(await h.store.ordersByStatus(window.range)).toEqual(
					await oracle().ordersByStatus(window.range),
				);
			});
		});
	}

	// #713: driven through the REAL product store, so the documents a soft delete
	// leaves (the tombstone and the released sku claim naming it) are the ones the
	// report reads — not a hand-built approximation of them.
	test("lowStock preserves orphan, digital and retired rows' rules across a batch boundary (#158, #713)", async () => {
		const owners = countingCollection(bound.collection(SKU_OWNERS_COLLECTION));
		const products = countingCollection(bound.collection(PRODUCT_COMMERCE_COLLECTION));
		const h = makeReportingHarness(bound.storage, {
			storageForStore: {
				...bound.storage,
				[SKU_OWNERS_COLLECTION]: owners.collection,
				[PRODUCT_COMMERCE_COLLECTION]: products.collection,
			},
		});
		const expected = [];
		for (let i = 0; i < 68; i++) {
			const sku = "S-" + String(i).padStart(2, "0");
			const title = "Item " + String(i);
			await h.seedInventory({ sku, onHand: 0 });
			if (i % 4 !== 3) {
				await h.seedProduct({
					sku,
					title,
					productKind: i % 4 === 1 ? "digital" : "physical",
					deletedAt: i % 4 === 2 ? "2026-07-10T00:00:00.000Z" : null,
				});
			}
			if (i % 4 === 0 || i % 4 === 3)
				expected.push({ sku, onHand: 0, title: i % 4 === 0 ? title : null });
		}
		expect(await h.store.lowStock(0)).toEqual(expected);
		for (const read of [owners, products]) {
			expect(read.counts.of("getMany")).toBe(2); // 68 SKUs, 51 owners
			expect(read.counts.of("query")).toBe(0);
			expect(read.counts.of("get")).toBe(0);
		}
	});

	describe("lowStock after a real soft delete (#713)", () => {
		async function productStoreWithStock(h: ReportingHarness) {
			const products = new EmdashProductCommerceStore({ storage: bound.storage, clock: h.clock });
			const inventory = collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION);
			const zeroStock = async (sku: string): Promise<void> => {
				const doc: InventoryDoc = { sku, onHand: 0, holds: {} };
				await inventory.put(sku, doc);
			};
			return { products, zeroStock };
		}

		test("a deleted product's sku leaves the report, and a restore brings it back titled", async () => {
			const h = makeReportingHarness(bound.storage);
			const { products, zeroStock } = await productStoreWithStock(h);
			const pid = brandProductId("p-lamp");
			await products.upsert(
				{ productId: pid, sku: brandSku("SKU-LAMP"), title: "Desk Lamp" },
				idempotencyKey("713-seed"),
			);
			await zeroStock("SKU-LAMP");
			expect(await h.store.lowStock(5)).toEqual([
				{ sku: "SKU-LAMP", onHand: 0, title: "Desk Lamp" },
			]);

			await products.softDelete(pid, idempotencyKey("713-delete"));
			expect(await h.store.lowStock(5)).toEqual([]);

			await products.restore(pid, idempotencyKey("713-restore"), "2099-01-01T00:00:00.000Z");
			expect(await h.store.lowStock(5)).toEqual([
				{ sku: "SKU-LAMP", onHand: 0, title: "Desk Lamp" },
			]);
		});

		test("a deleted product's VARIANT sku leaves the report too", async () => {
			const h = makeReportingHarness(bound.storage);
			const { products, zeroStock } = await productStoreWithStock(h);
			const pid = brandProductId("p-mugs");
			await products.upsert(
				{ productId: pid, sku: brandSku("SKU-MUG"), title: "Mug" },
				idempotencyKey("713-mug"),
			);
			const declared = await products.upsertVariant(
				{
					productId: pid,
					variantKey: "red",
					title: "Red",
					contentUpdatedAt: "2026-07-10T00:00:00.000Z",
				},
				idempotencyKey("713-red"),
			);
			const priced = await products.updateVariantFields(
				{ productId: pid, variantKey: "red", sku: brandSku("SKU-MUG-RED") },
				idempotencyKey("713-red-sku"),
				declared.updatedAt.toISOString(),
			);
			expect(priced.ok).toBe(true);
			await zeroStock("SKU-MUG");
			await zeroStock("SKU-MUG-RED");
			expect((await h.store.lowStock(5)).map((row) => row.sku)).toEqual(["SKU-MUG", "SKU-MUG-RED"]);

			await products.softDelete(pid, idempotencyKey("713-mug-delete"));
			expect(await h.store.lowStock(5)).toEqual([]);
		});

		test("a claim left LIVE on a deleted product (a crash before the release) still retires the sku", async () => {
			const h = makeReportingHarness(bound.storage);
			const { products, zeroStock } = await productStoreWithStock(h);
			const pid = brandProductId("p-crash");
			await products.upsert(
				{ productId: pid, sku: brandSku("SKU-CRASH"), title: "Crash Lamp" },
				idempotencyKey("713-crash"),
			);
			await zeroStock("SKU-CRASH");
			await products.softDelete(pid, idempotencyKey("713-crash-delete"));
			// The crash residue: the tombstone committed, the claim release did not.
			const claims = collectionOf<SkuOwnerDoc>(bound.storage, SKU_OWNERS_COLLECTION);
			const released = await claims.get("SKU-CRASH");
			if (released === null) throw new Error("soft delete left no claim on SKU-CRASH");
			expect(released.live).toBe(false);
			await claims.put("SKU-CRASH", { ...released, live: true });

			expect(await h.store.lowStock(5)).toEqual([]);
		});

		test("a sku renamed away before the delete still lists untitled; the deleted product's own sku does not", async () => {
			const h = makeReportingHarness(bound.storage);
			const { products, zeroStock } = await productStoreWithStock(h);
			const pid = brandProductId("p-renamed");
			const first = await products.upsert(
				{ productId: pid, sku: brandSku("SKU-FIRST"), title: "Renamed Lamp" },
				idempotencyKey("713-rename-seed"),
			);
			await zeroStock("SKU-FIRST");
			const renamed = await products.updateCommerceFields(
				{ productId: pid, sku: brandSku("SKU-SECOND") },
				idempotencyKey("713-rename"),
				first.updatedAt.toISOString(),
			);
			expect(renamed.ok).toBe(true);
			// Deliberately put a row back under the OLD sku: this pins how the report reads
			// a released claim naming a product that no longer carries the sku, not the
			// exact inventory a rename leaves behind.
			await zeroStock("SKU-FIRST");
			await zeroStock("SKU-SECOND");
			await products.softDelete(pid, idempotencyKey("713-rename-delete"));

			// SKU-FIRST's released claim names a product that no longer carries it, so
			// the delete does not retire it (the pre-#713 orphan rule, unchanged).
			expect(await h.store.lowStock(5)).toEqual([{ sku: "SKU-FIRST", onHand: 0, title: null }]);
		});

		test("a sku a deleted product released and a live one re-took lists under the live title", async () => {
			const h = makeReportingHarness(bound.storage);
			const { products, zeroStock } = await productStoreWithStock(h);
			await products.upsert(
				{ productId: brandProductId("p-old"), sku: brandSku("SKU-SHADE"), title: "Old Shade" },
				idempotencyKey("713-old"),
			);
			await zeroStock("SKU-SHADE");
			await products.softDelete(brandProductId("p-old"), idempotencyKey("713-old-delete"));
			await products.upsert(
				{ productId: brandProductId("p-new"), sku: brandSku("SKU-SHADE"), title: "New Shade" },
				idempotencyKey("713-new"),
			);
			expect(await h.store.lowStock(5)).toEqual([
				{ sku: "SKU-SHADE", onHand: 0, title: "New Shade" },
			]);
		});
	});

	describe("lowStock over a VARIANT's sku (issue #158)", () => {
		/** A live product of `kind` with one live variant holding `variantSku`, the
		 *  variant's live claim, and the variant sku's inventory at 0. */
		async function seedVariantProduct(id: string, kind: ProductKind, variantSku: string) {
			const at = "2026-07-10T00:00:00.000Z";
			const productId = brandProductId(id);
			const products = collectionOf<ProductCommerceDoc>(bound.storage, PRODUCT_COMMERCE_COLLECTION);
			await products.put(productId, {
				...newShellProductDoc(productId, at),
				lifecycle: "live",
				sku: brandSku(`${variantSku}-PARENT`),
				title: `${id} title`,
				productKind: kind,
				active: true,
				publishKey: publishKeyFor(true),
				variants: {
					v1: {
						variantKey: "v1",
						sku: brandSku(variantSku),
						price: null,
						title: `${id} variant`,
						orphanedAt: null,
						idempotencyKey: idempotencyKey(`seed-${id}-v1`),
						contentUpdatedAt: at,
						createdAt: at,
						updatedAt: at,
					},
				},
			});
			const claim: SkuOwnerDoc = {
				sku: variantSku,
				ownerKind: "variant",
				ownerId: productId,
				variantKey: "v1",
				live: true,
				claimedAt: at,
			};
			await collectionOf<SkuOwnerDoc>(bound.storage, SKU_OWNERS_COLLECTION).put(variantSku, claim);
			const inventory: InventoryDoc = { sku: variantSku, onHand: 0, holds: {} };
			await collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION).put(
				variantSku,
				inventory,
			);
		}

		test("a digital product's variant sku is omitted; a physical product's variant sku lists, untitled", async () => {
			const h = makeReportingHarness(bound.storage);
			await seedVariantProduct("p-ebook", "digital", "SKU-EBOOK-EPUB");
			await seedVariantProduct("p-mug", "physical", "SKU-MUG-RED");
			// The variant inherits its product's kind, so the digital one never lists.
			// The physical one does, and its title stays null: only a PRODUCT claim
			// titles a row (a variant's sku is not the product row's own sku).
			expect(await h.store.lowStock(5)).toEqual([{ sku: "SKU-MUG-RED", onHand: 0, title: null }]);
		});

		test("a live claim on a digital product that does NOT hold the sku neither hides nor titles the row", async () => {
			const h = makeReportingHarness(bound.storage);
			const at = "2026-07-10T00:00:00.000Z";
			const productId = brandProductId("p-crashed");
			// Crash residue: the claim on SKU-STRAY was won, but the owner document was
			// never rewritten to hold it — it still carries its old sku.
			await collectionOf<ProductCommerceDoc>(bound.storage, PRODUCT_COMMERCE_COLLECTION).put(
				productId,
				{
					...newShellProductDoc(productId, at),
					lifecycle: "live",
					sku: brandSku("SKU-OTHER"),
					title: "Crashed Ebook",
					productKind: "digital",
					active: true,
					publishKey: publishKeyFor(true),
				},
			);
			const claim: SkuOwnerDoc = {
				sku: "SKU-STRAY",
				ownerKind: "product",
				ownerId: productId,
				variantKey: null,
				live: true,
				claimedAt: at,
			};
			await collectionOf<SkuOwnerDoc>(bound.storage, SKU_OWNERS_COLLECTION).put("SKU-STRAY", claim);
			const inventory: InventoryDoc = { sku: "SKU-STRAY", onHand: 0, holds: {} };
			await collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION).put(
				"SKU-STRAY",
				inventory,
			);
			expect(await h.store.lowStock(5)).toEqual([{ sku: "SKU-STRAY", onHand: 0, title: null }]);
		});

		test("an orphaned digital variant whose claim stayed live after a bulk drop still lists untitled (#637)", async () => {
			const h = makeReportingHarness(bound.storage);
			const at = "2026-07-10T00:00:00.000Z";
			const productId = brandProductId("p-ebook-dropped");
			await collectionOf<ProductCommerceDoc>(bound.storage, PRODUCT_COMMERCE_COLLECTION).put(
				productId,
				{
					...newShellProductDoc(productId, at),
					lifecycle: "live",
					sku: brandSku("SKU-EBOOK-DROPPED-PARENT"),
					title: "Dropped Ebook",
					productKind: "digital",
					active: true,
					publishKey: publishKeyFor(true),
					variants: {
						v1: {
							variantKey: "v1",
							sku: brandSku("SKU-EBOOK-ORPHAN"),
							price: null,
							title: "Dropped Format",
							orphanedAt: at,
							idempotencyKey: idempotencyKey("seed-dropped-v1"),
							contentUpdatedAt: at,
							createdAt: at,
							updatedAt: at,
						},
					},
				},
			);
			await collectionOf<SkuOwnerDoc>(bound.storage, SKU_OWNERS_COLLECTION).put(
				"SKU-EBOOK-ORPHAN",
				{
					sku: "SKU-EBOOK-ORPHAN",
					ownerKind: "variant",
					ownerId: productId,
					variantKey: "v1",
					live: true,
					claimedAt: at,
				},
			);
			await collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION).put(
				"SKU-EBOOK-ORPHAN",
				{ sku: "SKU-EBOOK-ORPHAN", onHand: 0, holds: {} },
			);
			expect(await h.store.lowStock(5)).toEqual([
				{ sku: "SKU-EBOOK-ORPHAN", onHand: 0, title: null },
			]);
		});
	});

	test("a zero-total order in a revenue-counting state is a bucket at revenueCents 0", async () => {
		const h = await seeded(makeReportingHarness(bound.storage));
		const buckets = await h.store.revenueByPeriod(
			{ from: "2026-07-07T00:00:00.000Z", to: "2026-07-07T23:59:59.999Z" },
			"day",
		);
		expect(buckets).toEqual([
			{
				bucketStart: "2026-07-07T00:00:00.000Z",
				currency: "GBP",
				revenueCents: 0,
				revenueOrderCount: 1,
				refundedCents: 0,
			},
		]);
	});

	test("a window that TRUNCATES its edge days counts only the orders inside the instants", async () => {
		const h = await seeded(makeReportingHarness(bound.storage));
		// 2026-07-09 holds four orders at 01:00, 02:00, 03:00 (USD) and 04:00 (EUR). A
		// window opening at 02:30 on that day must exclude the first two and include the
		// rest — a day-granular read would include all four, which is the approximation
		// this adapter does not make.
		const ragged = {
			from: "2026-07-09T02:30:00.000Z",
			to: "2026-07-09T23:59:59.999Z",
		};
		expect(await h.store.revenueByPeriod(ragged, "day")).toEqual(
			await oracle().revenueByPeriod(ragged, "day"),
		);
		expect(await h.store.ordersByStatus(ragged)).toEqual([{ status: "pending", orderCount: 2 }]);
		// The two `paid` orders at 01:00 and 02:00 are outside it, so the day reports no
		// revenue at all even though its day DOCUMENT holds 2000.
		expect((await h.daily.get("USD:2026-07-09"))?.revenueCents).toBe(2000);
		expect(await h.store.revenueByPeriod(ragged, "day")).toEqual([]);

		// The same truncation on the CLOSING edge, and across a multi-day window whose
		// interior still comes from the documents.
		const closing = { from: "2026-07-07T00:00:00.000Z", to: "2026-07-09T01:30:00.000Z" };
		expect(await h.store.revenueByPeriod(closing, "day")).toEqual(
			await oracle().revenueByPeriod(closing, "day"),
		);
		expect(await h.store.ordersByStatus(closing)).toEqual(await oracle().ordersByStatus(closing));
		// And `topProducts` applies the same instants, as it always did.
		expect(await h.store.topProducts(closing, "revenue", 10)).toEqual(
			await oracle().topProducts(closing, "revenue", 10),
		);
	});

	test("a refund on an order created in an EARLIER bucket lands in that earlier bucket", async () => {
		const h = await seeded(makeReportingHarness(bound.storage));
		// s1 was created on Sunday 2026-06-28 and refunded long afterwards; the 100
		// belongs to June 28, and to the week of Mon June 22 — never to the week the
		// refund was issued in.
		const days = await h.store.revenueByPeriod(
			{ from: "2026-06-28T00:00:00.000Z", to: "2026-07-10T23:59:59.999Z" },
			"day",
		);
		expect(days.find((b) => b.bucketStart === "2026-06-28T00:00:00.000Z")).toEqual({
			bucketStart: "2026-06-28T00:00:00.000Z",
			currency: "USD",
			revenueCents: 1100,
			revenueOrderCount: 1,
			refundedCents: 100,
		});
		const weeks = await h.store.revenueByPeriod(
			{ from: "2026-06-22T00:00:00.000Z", to: "2026-07-10T23:59:59.999Z" },
			"week",
		);
		expect(weeks.find((b) => b.bucketStart === "2026-06-22T00:00:00.000Z")).toEqual({
			bucketStart: "2026-06-22T00:00:00.000Z",
			currency: "USD",
			revenueCents: 1100,
			revenueOrderCount: 1,
			refundedCents: 100,
		});
	});

	test("two orders on DIFFERENT days sum into one month bucket, and no month document exists", async () => {
		const h = await seeded(makeReportingHarness(bound.storage));
		const july = await h.store.revenueByPeriod(
			{ from: "2026-07-01T00:00:00.000Z", to: "2026-07-10T23:59:59.999Z" },
			"month",
		);
		const usd = july.find((b) => b.currency === "USD");
		// 5500 (Jul 1) + 1200 (Jul 5) + 1300 (Jul 6) + 1000 + 1000 (Jul 9).
		expect(usd).toEqual({
			bucketStart: "2026-07-01T00:00:00.000Z",
			currency: "USD",
			revenueCents: 10_000,
			revenueOrderCount: 5,
			refundedCents: 2500,
		});
		// The month is a FOLD over day documents. Nothing keyed by a month exists.
		const ids = Object.keys(await h.dailyDocs());
		expect(ids.length).toBeGreaterThan(0);
		for (const id of ids) expect(id).toMatch(/^[A-Z]{3}:\d{4}-\d{2}-\d{2}$/);
	});

	describe("a window wider than one page", () => {
		/** 150 consecutive days, one order each — four+ pages at the host's 100 clamp. */
		const DAYS = 150;

		async function seedManyDays(h: ReportingHarness): Promise<number> {
			let total = 0;
			for (let day = 0; day < DAYS; day++) {
				const at = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000).toISOString();
				const amount = 100 + day;
				total += amount;
				await h.seedOrder({
					id: `p${String(day)}`,
					state: "paid",
					currency: "USD",
					createdAt: at,
					totalCents: amount,
				});
			}
			return total;
		}

		test("sums across every page of day documents", async () => {
			const h = makeReportingHarness(bound.storage);
			const total = await seedManyDays(h);
			const range = { from: "2026-01-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" };
			expect(Object.keys(await h.dailyDocs())).toHaveLength(DAYS);
			const days = await h.store.revenueByPeriod(range, "day");
			expect(days).toHaveLength(DAYS);
			expect(days.reduce((sum, b) => sum + b.revenueCents, 0)).toBe(total);
			// And the same total through the coarser folds, which must not lose a page.
			for (const interval of ["week", "month"] as ReportInterval[]) {
				const buckets = await h.store.revenueByPeriod(range, interval);
				expect(buckets.reduce((sum, b) => sum + b.revenueCents, 0)).toBe(total);
			}
			const statuses = await h.store.ordersByStatus(range);
			expect(statuses).toEqual([{ status: "paid", orderCount: DAYS }]);
		});

		test("a page budget too small to cover the window throws ScanPageLimitError, never a short answer", async () => {
			const h = makeReportingHarness(bound.storage);
			await seedManyDays(h);
			const tight = makeReportingHarness(bound.storage, { maxReportPages: 1, clock: h.clock });
			const failure = await tight.store
				.revenueByPeriod(
					{ from: "2026-01-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
					"day",
				)
				.then(
					() => null,
					(err: unknown) => err,
				);
			expect(isScanPageLimitError(failure)).toBe(true);
			expect((failure as { budgetOption: string }).budgetOption).toBe("maxReportPages");
		});

		/** A twin over the same rows whose `reporting_daily` queries are counted. */
		function countingTwin(
			h: ReportingHarness,
			options: { maxReportPages?: number } = {},
		): { store: ReportingHarness["store"]; dailyQueries: () => number } {
			let queries = 0;
			const daily = bound.storage[REPORTING_DAILY_COLLECTION]!;
			const counted = new Proxy(daily, {
				get(target, prop, receiver) {
					const value: unknown = Reflect.get(target, prop, receiver);
					if (typeof value !== "function") return value;
					return (...args: unknown[]) => {
						if (prop === "query") queries++;
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				},
			});
			const twin = makeReportingHarness(bound.storage, {
				clock: h.clock,
				storageForStore: { ...bound.storage, [REPORTING_DAILY_COLLECTION]: counted },
				...options,
			});
			return { store: twin.store, dailyQueries: () => queries };
		}

		const WIDE = { from: "2026-01-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" };

		test("revenue and statuses asked for one window at once share one read of its documents (#572)", async () => {
			const h = makeReportingHarness(bound.storage);
			const total = await seedManyDays(h);
			const { store, dailyQueries } = countingTwin(h);
			const [days, statuses] = await Promise.all([
				store.revenueByPeriod(WIDE, "day"),
				store.ordersByStatus(WIDE),
			]);
			// 150 documents are two pages, read ONCE for both reports, not once each.
			expect(dailyQueries()).toBe(2);
			expect(days.reduce((sum, b) => sum + b.revenueCents, 0)).toBe(total);
			expect(statuses).toEqual([{ status: "paid", orderCount: DAYS }]);
		});

		test("only a read in flight is shared: a later call reads the window afresh", async () => {
			const h = makeReportingHarness(bound.storage);
			await seedManyDays(h);
			const { store, dailyQueries } = countingTwin(h);
			expect(await store.ordersByStatus(WIDE)).toEqual([{ status: "paid", orderCount: DAYS }]);
			await h.seedOrder({
				id: "late",
				state: "paid",
				currency: "USD",
				createdAt: "2026-03-01T12:00:00.000Z",
				totalCents: 1,
			});
			expect(await store.ordersByStatus(WIDE)).toEqual([{ status: "paid", orderCount: DAYS + 1 }]);
			expect(dailyQueries()).toBe(4);
		});

		test("a shared read's budget refusal names each caller's own operation", async () => {
			const h = makeReportingHarness(bound.storage);
			await seedManyDays(h);
			const { store } = countingTwin(h, { maxReportPages: 1 });
			const [revenue, statuses] = await Promise.allSettled([
				store.revenueByPeriod(WIDE, "day"),
				store.ordersByStatus(WIDE),
			]);
			expect(revenue).toMatchObject({
				status: "rejected",
				reason: { code: "SCAN_PAGE_LIMIT", operation: "revenueByPeriod" },
			});
			expect(statuses).toMatchObject({
				status: "rejected",
				reason: { code: "SCAN_PAGE_LIMIT", operation: "ordersByStatus" },
			});
			// The joiner's refusal keeps the one the scan raised, stack and all.
			const joined = (statuses as PromiseRejectedResult).reason as Error;
			expect(joined.cause).toBe((revenue as PromiseRejectedResult).reason);
		});
	});
});
