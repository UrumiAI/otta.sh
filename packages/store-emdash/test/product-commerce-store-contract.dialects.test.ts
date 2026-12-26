/**
 * The domain's `productCommerceStoreContract` against
 * `EmdashProductCommerceStore`, on every Node dialect.
 *
 * The contract suite IS the spec: the same 183 cases the fake and the SQL
 * adapter run, with no skips and no narrowing. What it exercises here that it
 * cannot exercise on the fake is that the guard ORDER survives being reassembled
 * out of compare-and-sets — the zero-row classifier, the sku claim's precedence
 * over both stock refusals, and the embedded variants' currency resolution all
 * have to give the same answers they gave inside a transaction.
 */
import {
	cents,
	currency,
	idempotencyKey,
	InvalidProductFieldError,
	money,
	productId,
	sku,
	updateProductCommerceFields,
} from "@urumi.ai/otta-domain";
import { CountingIdGen, productCommerceStoreContract } from "@urumi.ai/otta-domain/testing";
import { expect, test } from "vitest";
import { EmdashInventoryStore } from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { makeProductCommerceHarness } from "./product-commerce-harness.js";

describeEachDialect("EmdashProductCommerceStore", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);
	productCommerceStoreContract(async () => makeProductCommerceHarness(bound.storage), {
		dialect: ctx.dialect,
	});
});

// A product document written before `downloadAsset` existed has no such key at all.
// It must read as "no file" (`null`, not `undefined`), and an edit must still be able
// to attach one to it — the field is additive, with no migration (issue #376).
describeEachDialect("EmdashProductCommerceStore downloadAsset on an older document", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test("a document without the field reads null, and an edit attaches a file to it", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("legacy-dl");
		await h.store.upsert(
			{
				productId: pid,
				sku: sku("SKU-LEGACY"),
				price: money(cents(900), currency("USD")),
				productKind: "digital",
			},
			idempotencyKey("seed"),
		);
		const stored = await h.products.getVersioned(pid);
		if (stored === null) throw new Error("seed wrote no document");
		const { downloadAsset: _dropped, ...older } = stored.value;
		await h.products.compareAndSet(pid, stored.revision, older);
		expect("downloadAsset" in ((await h.products.get(pid)) ?? {})).toBe(false);

		const read = await h.store.getByProductId(pid);
		expect(read?.downloadAsset).toBeNull();

		const asset = {
			key: `dl/${pid}/01J9ZQ3V8K4M2N6P7R8S9T0VWX`,
			filename: "guide.pdf",
			contentType: "application/pdf",
			size: 10,
		};
		const res = await h.store.updateCommerceFields(
			{ productId: pid, downloadAsset: asset },
			idempotencyKey("attach"),
			read?.updatedAt.toISOString() ?? "",
		);
		expect(res.ok && res.product.downloadAsset).toEqual(asset);
	});
});

// A product document written before `taxStatus` existed (PR 2b) has no such key.
// It must read "taxable" — what it was charged as — with no migration, and an edit
// must still be able to set it.
describeEachDialect("EmdashProductCommerceStore taxStatus on an older document", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test("a document without the field reads taxable, and an edit sets it", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("legacy-ts");
		await h.store.upsert(
			{
				productId: pid,
				sku: sku("SKU-LEGACY-TS"),
				price: money(cents(900), currency("USD")),
				productKind: "physical",
			},
			idempotencyKey("seed"),
		);
		const stored = await h.products.getVersioned(pid);
		if (stored === null) throw new Error("seed wrote no document");
		const { taxStatus: _dropped, ...older } = stored.value as typeof stored.value & {
			taxStatus?: unknown;
		};
		await h.products.compareAndSet(pid, stored.revision, older as typeof stored.value);
		expect("taxStatus" in ((await h.products.get(pid)) ?? {})).toBe(false);

		const read = await h.store.getByProductId(pid);
		expect(read?.taxStatus).toBe("taxable");
		const res = await h.store.updateCommerceFields(
			{ productId: pid, taxStatus: "shipping_only" },
			idempotencyKey("set-status"),
			read?.updatedAt.toISOString() ?? "",
		);
		expect(res.ok && res.product.taxStatus).toBe("shipping_only");
		expect((await h.store.getByProductId(pid))?.taxStatus).toBe("shipping_only");
	});
});

describeEachDialect("EmdashProductCommerceStore corrupt taxStatus", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test("an edit that does not touch taxStatus writes the normalised value back", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("corrupt-ts");
		await h.store.upsert(
			{
				productId: pid,
				sku: sku("SKU-CORRUPT-TS"),
				price: money(cents(900), currency("USD")),
				productKind: "physical",
			},
			idempotencyKey("seed"),
		);
		const stored = await h.products.getVersioned(pid);
		if (stored === null) throw new Error("seed wrote no document");
		await h.products.compareAndSet(pid, stored.revision, {
			...stored.value,
			taxStatus: "NONE",
		} as unknown as typeof stored.value);

		const read = await h.store.getByProductId(pid);
		expect(read?.taxStatus).toBe("taxable");
		const res = await h.store.updateCommerceFields(
			{ productId: pid, taxClass: "reduced" },
			idempotencyKey("edit"),
			read?.updatedAt.toISOString() ?? "",
		);
		expect(res.ok).toBe(true);
		expect((await h.products.get(pid))?.taxStatus).toBe("taxable");
	});
});

// A lone UTF-16 surrogate in a filename used to reach storage, where Postgres's jsonb
// cast rejects it with an unmapped storage error while SQLite keeps it. The use-case
// now refuses it by name before any write, on every dialect alike.
describeEachDialect("EmdashProductCommerceStore downloadAsset ill-formed filename", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test("a lone surrogate in the filename is an input refusal, not a storage error", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("surrogate-dl");
		const seeded = await h.store.upsert(
			{
				productId: pid,
				sku: sku("SKU-SURROGATE"),
				price: money(cents(900), currency("USD")),
				productKind: "digital",
			},
			idempotencyKey("seed"),
		);
		const err = await updateProductCommerceFields(
			{
				productCommerce: h.store,
				inventory: new EmdashInventoryStore({
					storage: bound.storage,
					idGen: new CountingIdGen("r"),
					clock: h.clock,
				}),
			},
			{
				productId: pid,
				downloadAsset: {
					key: `dl/${pid}/01J9ZQ3V8K4M2N6P7R8S9T0VWX`,
					filename: `a${String.fromCharCode(0xd800)}.pdf`,
					contentType: "application/pdf",
					size: 10,
				},
			},
			idempotencyKey("attach"),
			seeded.updatedAt.toISOString(),
		).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(InvalidProductFieldError);
		expect((err as InvalidProductFieldError).field).toBe("downloadAsset.filename");
		expect((await h.store.getByProductId(pid))?.downloadAsset).toBeNull();
	});
});

describeEachDialect("Emdash product commerce edit timestamp boundary", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test("refuses an exhausted timestamp before a SKU rename can write", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("exhausted-product");
		const oldSku = sku("SKU-AT-CEILING");
		const newSku = sku("SKU-UNCLAIMED");
		await h.store.upsert({ productId: pid, sku: oldSku }, idempotencyKey("seed-at-ceiling"));
		await h.seedStock(oldSku, 4);
		const doc = await h.products.getVersioned(pid);
		if (doc === null) throw new Error("seed wrote no document");
		const updatedAt = "+275760-09-13T00:00:00.000Z";
		await h.products.compareAndSet(pid, doc.revision, { ...doc.value, updatedAt });
		const before = await h.products.getVersioned(pid);
		await expect(
			h.store.updateCommerceFields(
				{ productId: pid, sku: newSku },
				idempotencyKey("refused-rename"),
				updatedAt,
			),
		).rejects.toThrow("Edit timestamp range exhausted");
		expect(await h.products.getVersioned(pid)).toEqual(before);
		const inventory = new EmdashInventoryStore({
			clock: h.clock,
			idGen: new CountingIdGen(),
			storage: bound.storage,
		});
		expect(await inventory.findOnHand(oldSku)).toBe(4);
		expect(await inventory.findOnHand(newSku)).toBeNull();
		expect(
			await h.store.upsert(
				{ productId: productId("other"), sku: newSku },
				idempotencyKey("take-free-sku"),
			),
		).toMatchObject({ sku: newSku });
	});

	const EXHAUSTED = "+275760-09-13T00:00:00.000Z";
	const DECLARED = "2026-07-26T10:00:00.000Z";
	const DROPPED = "2026-07-26T10:01:00.000Z";
	const RETURNED = "2026-07-26T12:00:00.000Z";

	/** One product whose `variantKeys` each hold a sku; `orphaned` ones are then dropped. */
	async function seedVariants(
		h: ReturnType<typeof makeProductCommerceHarness>,
		id: string,
		variantKeys: string[],
		orphaned: string[],
		exhausted: string[],
	) {
		const pid = productId(id);
		for (const variantKey of variantKeys) {
			const row = await h.store.upsertVariant(
				{ productId: pid, variantKey, title: variantKey, contentUpdatedAt: DECLARED },
				idempotencyKey(`declare-${variantKey}`),
			);
			const edit = await h.store.updateVariantFields(
				{ productId: pid, variantKey, sku: sku(`SKU-${id}-${variantKey}`) },
				idempotencyKey(`assign-${variantKey}`),
				row.updatedAt.toISOString(),
			);
			expect(edit.ok).toBe(true);
		}
		for (const variantKey of orphaned) {
			await h.store.deactivateVariant(
				pid,
				variantKey,
				idempotencyKey(`drop-${variantKey}`),
				DROPPED,
			);
		}
		const doc = await h.products.getVersioned(pid);
		if (doc === null) throw new Error("seed wrote no document");
		const variants = { ...doc.value.variants };
		for (const variantKey of exhausted) {
			const variant = variants[variantKey];
			if (variant === undefined) throw new Error("seed wrote no variant");
			variants[variantKey] = { ...variant, updatedAt: EXHAUSTED };
		}
		await h.products.compareAndSet(pid, doc.revision, { ...doc.value, variants });
		return pid;
	}

	test("refuses to restore an exhausted product before reclaiming its sku", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("exhausted-restore");
		const held = sku("SKU-RESTORE-CEILING");
		await h.store.upsert({ productId: pid, sku: held }, idempotencyKey("seed-restore"));
		await h.store.softDelete(pid, idempotencyKey("delete-restore"));
		const doc = await h.products.getVersioned(pid);
		if (doc === null) throw new Error("seed wrote no document");
		await h.products.compareAndSet(pid, doc.revision, { ...doc.value, updatedAt: EXHAUSTED });
		const product = await h.products.getVersioned(pid);
		const claim = await h.skuOwners.getVersioned(held);
		expect(claim?.value.live).toBe(false);

		await expect(
			h.store.restore(pid, idempotencyKey("refused-restore"), RETURNED, {
				documentConfirmed: true,
			}),
		).rejects.toThrow("Edit timestamp range exhausted");
		expect(await h.products.getVersioned(pid)).toEqual(product);
		expect(await h.skuOwners.getVersioned(held)).toEqual(claim);
	});

	test("refuses to restore an exhausted variant before reclaiming its sku", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = await seedVariants(h, "exhausted-variant", ["large"], ["large"], ["large"]);
		const product = await h.products.getVersioned(pid);
		const claim = await h.skuOwners.getVersioned("SKU-exhausted-variant-large");
		expect(claim?.value.live).toBe(false);

		await expect(
			h.store.upsertVariant(
				{ productId: pid, variantKey: "large", contentUpdatedAt: RETURNED },
				idempotencyKey("refused-variant"),
			),
		).rejects.toThrow("Edit timestamp range exhausted");
		expect(await h.products.getVersioned(pid)).toEqual(product);
		expect(await h.skuOwners.getVersioned("SKU-exhausted-variant-large")).toEqual(claim);
	});

	// One save restores `back`; the row at the limit is that one, a retitled sibling
	// declared after it, or a sibling the same save drops. None may leave a claim taken.
	for (const exhausted of ["back", "retitled", "dropped"]) {
		test(`a variant sync refused by the exhausted ${exhausted} row reclaims no sku`, async () => {
			const h = makeProductCommerceHarness(bound.storage);
			const id = `exhausted-sync-${exhausted}`;
			const keys = ["back", "retitled", "dropped"];
			const pid = await seedVariants(h, id, keys, ["back"], [exhausted]);
			const claims = () =>
				Promise.all(keys.map((variantKey) => h.skuOwners.getVersioned(`SKU-${id}-${variantKey}`)));
			const product = await h.products.getVersioned(pid);
			const before = await claims();
			expect(before.map((claim) => claim?.value.live)).toEqual([false, true, true]);

			await expect(
				h.store.applyVariantSync({
					productId: pid,
					contentUpdatedAt: RETURNED,
					declares: [
						{ variantKey: "back", title: "back", key: idempotencyKey("sync-back") },
						{ variantKey: "retitled", title: "New title", key: idempotencyKey("sync-retitled") },
					],
					orphanKey: (variantKey) => idempotencyKey(`sync-drop-${variantKey}`),
				}),
			).rejects.toThrow("Edit timestamp range exhausted");
			expect(await h.products.getVersioned(pid)).toEqual(product);
			expect(await claims()).toEqual(before);
		});
	}

	test("content-only syncs still apply to rows at the timestamp limit", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = await seedVariants(h, "exhausted-content", ["large"], [], ["large"]);
		await h.store.upsertVariant(
			{ productId: pid, variantKey: "large", title: "large", contentUpdatedAt: RETURNED },
			idempotencyKey("content-variant"),
		);
		expect((await h.products.get(pid))?.variants["large"]).toMatchObject({
			contentUpdatedAt: RETURNED,
			idempotencyKey: "content-variant",
			updatedAt: EXHAUSTED,
		});
		const later = "2026-07-26T13:00:00.000Z";
		await h.store.applyVariantSync({
			productId: pid,
			contentUpdatedAt: later,
			declares: [{ variantKey: "large", title: "large", key: idempotencyKey("content-sync") }],
			orphanKey: null,
		});
		expect((await h.products.get(pid))?.variants["large"]).toMatchObject({
			contentUpdatedAt: later,
			idempotencyKey: "content-sync",
			updatedAt: EXHAUSTED,
		});
	});

	test("an invalid clock takes no sku claim and moves no stock", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("clock-claims");
		const from = sku("SKU-CLOCK-FROM");
		const row = await h.store.upsert({ productId: pid, sku: from }, idempotencyKey("seed-clock"));
		await h.seedStock(from, 3);
		const state = async () => ({
			product: await h.products.getVersioned(pid),
			from: await h.skuOwners.getVersioned(from),
			to: await h.skuOwners.getVersioned("SKU-CLOCK-TO"),
			stock: [await h.onHandOf(from), await h.onHandOf("SKU-CLOCK-TO")],
		});
		const before = await state();
		h.advanceClock(Date.parse("+010000-01-01T00:00:00.000Z") - row.updatedAt.getTime());
		const key = idempotencyKey("refused-clock");
		for (const write of [
			() => h.store.upsert({ productId: pid, sku: from, contentUpdatedAt: RETURNED }, key),
			() => h.store.upsert({ productId: pid, sku: sku("SKU-CLOCK-TO") }, key),
			() => h.store.upsert({ productId: productId("clock-new"), sku: sku("SKU-CLOCK-TO") }, key),
			() =>
				h.store.updateCommerceFields(
					{ productId: pid, sku: sku("SKU-CLOCK-TO") },
					key,
					row.updatedAt.toISOString(),
				),
		]) {
			await expect(write()).rejects.toThrow("Invalid commerce clock");
			expect(await state()).toEqual(before);
		}
	});

	test("a legacy timestamp can be passed back in the canonical form clients read", async () => {
		const h = makeProductCommerceHarness(bound.storage);
		const pid = productId("legacy-edit-token");
		await h.store.upsert({ productId: pid }, idempotencyKey("seed-legacy"));
		const doc = await h.products.getVersioned(pid);
		if (doc === null) throw new Error("seed wrote no document");
		await h.products.compareAndSet(pid, doc.revision, {
			...doc.value,
			updatedAt: "2000-01-01T01:00:00+01:00",
		});
		const current = await h.store.getByProductId(pid);
		if (current === null) throw new Error("seed wrote no product");
		const token = current.updatedAt.toISOString();
		expect(token).toBe("2000-01-01T00:00:00.000Z");
		expect(
			await h.store.updateCommerceFields({ productId: pid }, idempotencyKey("edit-legacy"), token),
		).toMatchObject({ ok: true });
	});
});
