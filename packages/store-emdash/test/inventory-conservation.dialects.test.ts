import { idempotencyKey, productId, sku } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	EmdashInventoryStore,
	INVENTORY_COLLECTION,
	PRODUCT_COMMERCE_COLLECTION,
	RESERVATION_INDEX_COLLECTION,
	uuidIdGen,
	type InventoryDoc,
	type ReservationIndexDoc,
	type StorageAccess,
} from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { failCall, isUpdateWrite, onId, withCollection } from "./helpers/fault-injection.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { makeProductCommerceHarness } from "./product-commerce-harness.js";

type Decision = "commit" | "releaseHeld";

function heldUnits(doc: InventoryDoc | null): bigint {
	return Object.values(doc?.holds ?? {}).reduce((sum, hold) => sum + BigInt(hold.qty), 0n);
}

const schedules = (["commit", "releaseHeld"] as const).flatMap((source) =>
	(["commit", "releaseHeld"] as const).flatMap((target) =>
		[1, 2].flatMap((qty) =>
			(["debit", "credit", "clear"] as const).flatMap((crash) =>
				["command", "stamp first"].map((recovery) => ({ source, target, qty, crash, recovery })),
			),
		),
	),
);

describeEachDialect("two-SKU stock conservation", (ctx) => {
	const bound = ctx.useStorage(PRODUCT_COMMERCE_LAYOUT);

	test.each(schedules)(
		"$source / $target with $qty held, crash after $crash, recover by $recovery",
		async ({ source, target, qty, crash, recovery }) => {
			const h = makeProductCommerceHarness(bound.storage);
			const from = sku("source");
			const to = sku("target");
			const id = productId("product");
			const renameKey = idempotencyKey("rename");
			const input = { productId: id, sku: to };
			const index = bound.collection<ReservationIndexDoc>(RESERVATION_INDEX_COLLECTION);
			const inventory = (storage: StorageAccess = bound.storage) =>
				new EmdashInventoryStore({ storage, clock: h.clock, idGen: uuidIdGen });
			const store = inventory();
			const initial = await h.store.upsert({ productId: id, sku: from }, idempotencyKey("create"));
			const stamp = initial.updatedAt.toISOString();
			await store.seedOnHand(from, 4);

			// Oracle entries describe business events, independent of the stored
			// marker, receipt and movement ledgers. Use BigInt across both SKUs.
			const available = { source: 4n, target: 0n };
			const held = { source: 0n, target: 0n };
			let inTransit = 0n;
			let sold = 0n;
			let receipts = 4n;
			let removed = 0n;
			const check = async (label: string) => {
				const [a, b] = await Promise.all([h.inventoryDocs.get(from), h.inventoryDocs.get(to)]);
				const aFree = BigInt(a?.onHand ?? 0);
				const bFree = BigInt(b?.onHand ?? 0);
				expect([aFree, bFree, heldUnits(a), heldUnits(b)], label).toEqual([
					available.source,
					available.target,
					held.source,
					held.target,
				]);
				if (inTransit > 0n) {
					expect(a?.transferOut, label).toMatchObject({ toSku: to, qty: Number(inTransit) });
					expect(b?.appliedTransfers ?? [], label).not.toContain(a?.transferOut?.token);
				}
				expect(
					aFree + bFree + heldUnits(a) + heldUnits(b) + inTransit + sold + removed,
					label,
				).toBe(receipts);
			};
			const settle = async (
				side: keyof typeof available,
				decision: Decision,
				reservationId: string,
				failArchive: boolean,
			) => {
				const fault = failCall(index, onId(reservationId, isUpdateWrite), { mode: "instead" });
				const caller = failArchive
					? inventory(withCollection(bound.storage, RESERVATION_INDEX_COLLECTION, fault.collection))
					: store;
				const settled = caller[decision](reservationId);
				if (failArchive)
					await expect(settled).rejects.toMatchObject({ name: "InjectedCrashError" });
				else await settled;
				if (decision === "commit") sold += held[side];
				else available[side] += held[side];
				held[side] = 0n;
				await check(`${side} ${decision}`);
				if (failArchive) {
					expect((await h.inventoryDocs.get(from))?.pendingSettlements?.[reservationId]).toBe(
						decision === "commit" ? "committed" : "released",
					);
				}
				await store[decision](reservationId);
				expect((await index.get(reservationId))?.terminalState).toBe(
					decision === "commit" ? "committed" : "released",
				);
				await check(`${side} ${decision} replay`);
			};

			const afterProduct = failCall(h.products, onId(id, isUpdateWrite), { mode: "after" });
			const productWriter = makeProductCommerceHarness(bound.storage, {
				storageForStore: withCollection(
					bound.storage,
					PRODUCT_COMMERCE_COLLECTION,
					afterProduct.collection,
				),
			}).store;
			await expect(
				productWriter.updateCommerceFields(input, renameKey, stamp),
			).rejects.toMatchObject({ name: "InjectedCrashError" });
			expect((await h.products.get(id))?.sku).toBe(to);
			expect(await h.skuOwners.get(to)).toMatchObject({ ownerId: id, live: true });
			expect(await h.onHandOf(to)).toBe(0);
			await check("product renamed before carry");

			const sourceKey = idempotencyKey("old source purchase");
			const aHeld = await store.reserve(from, qty, sourceKey);
			if (!aHeld.ok) throw new Error("source reserve failed");
			held.source = BigInt(qty);
			available.source -= held.source;
			await check("source reserve after product write");
			await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
			expect((await h.inventoryDocs.get(from))?.transferOut).toBeUndefined();

			const fill = Number.MAX_SAFE_INTEGER - (source === "commit" ? 4 - qty : 4) + qty;
			const fillKey = idempotencyKey("fill target");
			await expect(store.restock(to, fill, fillKey)).resolves.toMatchObject({ ok: true });
			available.target += BigInt(fill);
			receipts += BigInt(fill);
			const targetKey = idempotencyKey("target purchase");
			const bHeld = await store.reserve(to, qty, targetKey);
			if (!bHeld.ok) throw new Error("target reserve failed");
			held.target = BigInt(qty);
			available.target -= held.target;
			await check("target reserve leaves returnable units");

			await settle("source", source, aHeld.reservationId, true);
			await expect(store.reserve(from, qty, sourceKey)).resolves.toEqual(aHeld);
			const carry = available.source;
			const afterDebit = failCall(h.inventoryDocs, onId(from, isUpdateWrite), { mode: "after" });
			const debitWriter = makeProductCommerceHarness(bound.storage, {
				storageForStore: withCollection(bound.storage, INVENTORY_COLLECTION, afterDebit.collection),
			}).store;
			if (crash === "debit") {
				await expect(debitWriter.completeRecordedRenames(id)).rejects.toMatchObject({
					name: "InjectedCrashError",
				});
			} else {
				await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
			}
			available.source = 0n;
			inTransit = carry;
			await check("debited while target lacks capacity");
			await expect(h.store.completePendingSkuTransfer(from)).resolves.toBe(false);
			await check("blocked replay");

			await settle("target", target, bHeld.reservationId, false);
			if (target === "releaseHeld") {
				await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
				await check("returned hold still consumes target capacity");
				await store.removeStock(to, qty, idempotencyKey("documented removal"));
				available.target -= BigInt(qty);
				removed += BigInt(qty);
				await check("exact capacity after removal");
			}

			if (crash !== "debit") {
				const afterCredit = failCall(
					h.inventoryDocs,
					onId(crash === "credit" ? to : from, isUpdateWrite),
					{ mode: "after" },
				);
				const writer = makeProductCommerceHarness(bound.storage, {
					storageForStore: withCollection(
						bound.storage,
						INVENTORY_COLLECTION,
						afterCredit.collection,
					),
				}).store;
				await expect(writer.completeRecordedRenames(id)).rejects.toMatchObject({
					name: "InjectedCrashError",
				});
				available.target += inTransit;
				inTransit = 0n;
				const sourceDoc = await h.inventoryDocs.get(from);
				if (crash === "clear") expect(sourceDoc?.transferOut).toBeUndefined();
				else expect(sourceDoc?.transferOut?.qty).toBe(Number(carry));
				await check(`fault after ${crash}`);
			}

			await store.restock(from, 1, idempotencyKey("new source stock"));
			available.source += 1n;
			receipts += 1n;
			await check("later source restock");
			if (recovery === "stamp first") {
				expect(await h.store.completePendingSkuTransfer(from)).toBe(crash !== "clear");
				available.target += inTransit;
				inTransit = 0n;
				await check("standalone stamp recovery");
			}
			await expect(h.store.updateCommerceFields(input, renameKey, stamp)).resolves.toMatchObject({
				ok: true,
			});
			available.target += inTransit;
			inTransit = 0n;
			expect((await h.inventoryDocs.get(from))?.transferOut).toBeUndefined();
			expect((await h.inventoryDocs.get(to))?.appliedTransfers).toHaveLength(1);
			expect((await h.skuOwners.get(from))?.live).toBe(false);
			await check("command recovered");
			await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
			await expect(h.store.completePendingSkuTransfer(from)).resolves.toBe(false);
			await expect(store.reserve(to, qty, targetKey)).resolves.toEqual(bHeld);
			await expect(store.restock(to, fill, fillKey)).resolves.toMatchObject({
				ok: true,
				onHand: fill,
				replayed: true,
			});
			await check("quiet replays preserve the ledger");
		},
	);
});
