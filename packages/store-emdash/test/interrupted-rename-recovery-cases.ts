/**
 * A SKU rename interrupted at every storage call, and its recovery interrupted at
 * every storage call too.
 *
 * `product-commerce-crash-seams` stops a rename at the seams it names. These cases
 * stop it after N calls for every N, on the way forward and while an unused target
 * claim is being given back, then stop the recovery the same way. Two things must
 * hold at every stop: each unit is on exactly one SKU or stamped in flight, and the
 * next uninterrupted attempt ends with all of them on the SKU the product names.
 */
import { idempotencyKey, productId, sku, SkuConflictError } from "@urumi.ai/otta-domain";
import { describe, expect, it, vi } from "vitest";
import {
	INVENTORY_COLLECTION,
	PRODUCT_COMMERCE_COLLECTION,
	type ProductCommerceDoc,
	SKU_OWNERS_COLLECTION,
	type StorageAccess,
} from "../src/index.js";
import {
	countingCollection,
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	nthCall,
	onId,
	parkCall,
	pausingStorage,
	settleOne,
	stoppingStorage,
	withCollection,
} from "./helpers/fault-injection.js";
import {
	makeProductCommerceHarness,
	type ProductCommerceHarness,
} from "./product-commerce-harness.js";

const UNITS = 7;
/** Storage calls each sequence makes, measured: the stop points run up to these. */
const RENAME_CALLS = 21;
const ROLLBACK_CALLS = 13;
/** Past the claim lease, so an interrupted claim can be taken over. */
const PAST_LEASE_MS = 61_000;

const stopPoints = (calls: number): number[] => Array.from({ length: calls + 1 }, (_, n) => n);

/** One product about to move from `from` to `to`; every scenario gets its own SKUs. */
interface Rename {
	readonly h: ProductCommerceHarness;
	readonly id: ReturnType<typeof productId>;
	readonly from: ReturnType<typeof sku>;
	readonly to: ReturnType<typeof sku>;
	run(storage?: StorageAccess): Promise<unknown>;
}

/** A storage whose product write commits but whose answer is lost, or never lands. */
function losingProductWrite(rename: Rename, storage: StorageAccess, mode: "instead" | "after") {
	const products = storage[PRODUCT_COMMERCE_COLLECTION];
	if (products === undefined) throw new Error("the layout must declare products");
	const fault = failCall<ProductCommerceDoc>(
		products as Parameters<typeof failCall<ProductCommerceDoc>>[0],
		nthCall(1, onId(rename.id, isUpdateWrite)),
		{ mode },
	);
	return withCollection(storage, PRODUCT_COMMERCE_COLLECTION, fault.collection);
}

/**
 * `recoveryStops: "every"` also stops the recovery after each of its own calls. That
 * is hundreds of renames: a few seconds on the Node dialects, minutes on D1, which
 * runs each recovery straight through instead.
 */
export function interruptedRenameRecoveryCases(
	bound: { readonly storage: StorageAccess },
	{ recoveryStops = "every" }: { readonly recoveryStops?: "every" | "none" } = {},
): void {
	const firstRecoveryStop = recoveryStops === "every" ? 0 : Number.MAX_SAFE_INTEGER;
	let scenarios = 0;

	async function stocked(): Promise<Rename> {
		const h = makeProductCommerceHarness(bound.storage);
		const n = String(++scenarios);
		const id = productId(`product-${n}`);
		const from = sku(`FROM-${n}`);
		const to = sku(`TO-${n}`);
		const row = await h.store.upsert({ productId: id, sku: from }, idempotencyKey("create"));
		await h.seedStock(from, UNITS);
		const watermark = row.updatedAt.toISOString();
		return {
			h,
			id,
			from,
			to,
			run: (storage) => {
				const worker = makeProductCommerceHarness(bound.storage, { storageForStore: storage });
				worker.clock.advance(h.clock.now().getTime() - worker.clock.now().getTime());
				return worker.store.updateCommerceFields(
					{ productId: id, sku: to },
					idempotencyKey("rename"),
					watermark,
				);
			},
		};
	}

	/** Every unit is on one SKU, or on the source's stamp and not yet credited. */
	async function expectConserved({ h, from, to }: Rename, label: string): Promise<void> {
		const [source, target] = [await h.inventoryDocs.get(from), await h.inventoryDocs.get(to)];
		const stamp = source?.transferOut;
		const inFlight =
			stamp !== undefined && !(target?.appliedTransfers ?? []).includes(stamp.token)
				? stamp.qty
				: 0;
		expect((source?.onHand ?? 0) + (target?.onHand ?? 0) + inFlight, label).toBe(UNITS);
	}

	/**
	 * The rename is finished, once, and leaves nothing for a later sweep. The old SKU is
	 * free for another product, which finds no units on it. (A process that dies between
	 * clearing the carry and releasing the old claim leaves that claim live and unbacked,
	 * so the next owner may have to wait out its lease first.)
	 */
	async function expectRenamed(rename: Rename, label: string): Promise<void> {
		const { h, id, from, to } = rename;
		for (const pass of ["recovered", "replayed"]) {
			expect(await rename.run(), `${label}, ${pass}`).toMatchObject({ ok: true });
			expect(await h.store.completeRecordedRenames(id), label).toBe(0);
			expect(await h.store.completePendingSkuTransfer(from), label).toBe(false);
			const source = await h.inventoryDocs.get(from);
			const target = await h.inventoryDocs.get(to);
			expect([source?.onHand, source?.transferOut], label).toEqual([0, undefined]);
			expect([target?.onHand, target?.appliedTransfers?.length], label).toEqual([UNITS, 1]);
			const product = await h.products.get(id);
			expect([product?.sku, product?.pendingRenames], label).toEqual([to, undefined]);
			expect(await h.skuOwners.get(to), label).toMatchObject({ live: true, ownerId: id });
		}
		h.clock.advance(PAST_LEASE_MS);
		const next = { productId: productId(`${id}-next`), sku: from };
		expect(await h.store.upsert(next, idempotencyKey("reuse")), label).toMatchObject({ sku: from });
		expect([await h.onHandOf(from), await h.onHandOf(to)], label).toEqual([0, UNITS]);
	}

	/** Let `work` make `stop` calls and die, or finish when it needs no more. */
	async function stopAfter(
		stop: number,
		work: (storage: StorageAccess) => Promise<unknown>,
	): Promise<{ stopped: boolean; calls: number }> {
		const stopping = stoppingStorage(bound.storage, stop);
		const result = await settleOne(work(stopping.storage));
		return { stopped: result instanceof InjectedCrashError, calls: stopping.calls() };
	}

	const sweep = (rename: Rename) => async (storage: StorageAccess) => {
		const { store } = makeProductCommerceHarness(bound.storage, { storageForStore: storage });
		await store.completeRecordedRenames(rename.id);
		await store.completePendingSkuTransfer(rename.from);
	};

	describe("a rename stopped partway", () => {
		it.each(stopPoints(RENAME_CALLS))(
			"after %i calls is finished by the same command, however often that is interrupted",
			async (stop) => {
				for (let again = firstRecoveryStop; ; again++) {
					const rename = await stocked();
					const label = `stopped after ${String(stop)}, recovery after ${String(again)}`;
					const first = await stopAfter(stop, rename.run);
					expect(first, label).toEqual({ stopped: stop < RENAME_CALLS, calls: stop });
					await expectConserved(rename, label);
					rename.h.clock.advance(PAST_LEASE_MS);
					const second = await stopAfter(again, rename.run);
					await expectConserved(rename, label);
					rename.h.clock.advance(PAST_LEASE_MS);
					await expectRenamed(rename, label);
					if (!second.stopped) break;
				}
			},
		);

		it.each(stopPoints(RENAME_CALLS))(
			"after %i calls is finished by the sweep once it has committed, however often that is interrupted",
			async (stop) => {
				for (let again = firstRecoveryStop; ; again++) {
					const rename = await stocked();
					const label = `stopped after ${String(stop)}, sweep after ${String(again)}`;
					await stopAfter(stop, rename.run);
					const committed = (await rename.h.products.get(rename.id))?.sku === rename.to;
					const swept = await stopAfter(again, sweep(rename));
					await expectConserved(rename, label);
					await sweep(rename)(bound.storage);
					const [source, target] = await Promise.all([
						rename.h.onHandOf(rename.from),
						rename.h.onHandOf(rename.to),
					]);
					// An uncommitted rename leaves the shelf as it was, whatever else it wrote.
					expect([source, target ?? 0], label).toEqual(committed ? [0, UNITS] : [UNITS, 0]);
					rename.h.clock.advance(PAST_LEASE_MS);
					await expectRenamed(rename, label);
					if (!swept.stopped) break;
				}
			},
		);
	});

	// Hundreds of renames again, so D1 leaves these to the Node dialects.
	describe.runIf(recoveryStops === "every")("two calls finishing one rename", () => {
		const finishers = {
			command: (rename: Rename) => rename.run,
			// Without the pass over leftover stamps that follows it, which would hide one.
			sweep: (rename: Rename) => (storage: StorageAccess) =>
				makeProductCommerceHarness(bound.storage, {
					storageForStore: storage,
				}).store.completeRecordedRenames(rename.id),
		};

		it.each(["command", "sweep"] as const)(
			"one %s paused at any call, while a sweep dies at any call",
			async (slow) => {
				for (let pause = 0, finished = false; !finished; pause++) {
					for (let stop = 0; ; stop++) {
						const rename = await stocked();
						const { h, id, from } = rename;
						const label = `paused after ${String(pause)}, the other stopped after ${String(stop)}`;
						// The rename commits, then dies before it moves anything.
						const dies = failCall(h.inventoryDocs, onId(from, isUpdateWrite), { mode: "instead" });
						await expect(
							rename.run(withCollection(bound.storage, INVENTORY_COLLECTION, dies.collection)),
						).rejects.toBeInstanceOf(InjectedCrashError);

						const pausing = pausingStorage(bound.storage, pause);
						const first = finishers[slow](rename)(pausing.storage).then(() => true);
						finished = await Promise.race([first, pausing.paused.then(() => false)]);
						const second = await stopAfter(stop, sweep(rename));
						pausing.resume();
						await first;

						await expectConserved(rename, label);
						const source = await h.inventoryDocs.get(from);
						const recorded = (await h.products.get(id))?.pendingRenames;
						// The sweep finds a stamp only through the product's record.
						if (recorded === undefined) expect(source?.transferOut, label).toBeUndefined();
						await expectRenamed(rename, label);
						if (!second.stopped) break;
					}
				}
			},
			60_000,
		);
	});

	describe("a rename whose product write failed", () => {
		it.each(stopPoints(ROLLBACK_CALLS))(
			"gives its target back when stopped after %i calls, and another product can take the SKU",
			async (stop) => {
				const rename = await stocked();
				const { h, id, from, to } = rename;
				const label = `rollback stopped after ${String(stop)}`;
				const stopping = stoppingStorage(bound.storage, stop);
				await expect(
					rename.run(losingProductWrite(rename, stopping.storage, "instead")),
				).rejects.toBeInstanceOf(InjectedCrashError);
				expect(stopping.calls(), label).toBe(stop);
				expect((await h.products.get(id))?.sku, label).toBe(from);
				await expectConserved(rename, label);
				if (stop === ROLLBACK_CALLS) {
					// Nothing interrupted the rollback: no lease to wait for.
					expect((await h.skuOwners.get(to))?.live).toBe(false);
					expect(await h.onHandOf(to)).toBeNull();
				}

				h.clock.advance(PAST_LEASE_MS);
				const other = productId(`${id}-other`);
				const row = await h.store.upsert(
					{ productId: other, sku: sku(`${from}-other`) },
					idempotencyKey("create"),
				);
				expect(
					await h.store.updateCommerceFields(
						{ productId: other, sku: to },
						idempotencyKey("take"),
						row.updatedAt.toISOString(),
					),
					label,
				).toMatchObject({ ok: true });
				expect(await h.skuOwners.get(to), label).toMatchObject({ live: true, ownerId: other });
				expect(await h.onHandOf(from), label).toBe(UNITS);
				// The product that lost the SKU is told so, and still moves nothing.
				await expect(rename.run(), label).rejects.toBeInstanceOf(SkuConflictError);
				expect([await h.onHandOf(from), await h.onHandOf(to)], label).toEqual([UNITS, 0]);
			},
		);

		it("keeps a second attempt off the target until the first has given it back", async () => {
			const rename = await stocked();
			const { h, id, from, to } = rename;
			const deletion = parkCall(
				h.inventoryDocs,
				onId(to, (call) => call.method === "compareAndDelete"),
			);
			const first = rename.run(
				losingProductWrite(
					rename,
					withCollection(bound.storage, INVENTORY_COLLECTION, deletion.collection),
					"instead",
				),
			);
			const firstFailed = expect(first).rejects.toBeInstanceOf(InjectedCrashError);
			await deletion.arrived;
			// It meets a claim of its own product that is on its way out, and has to wait.
			const reads = countingCollection(h.skuOwners);
			const second = rename.run(
				withCollection(bound.storage, SKU_OWNERS_COLLECTION, reads.collection),
			);
			await vi.waitFor(() => expect(reads.counts.of("getVersioned")).toBeGreaterThan(2));
			expect((await h.products.get(id))?.sku).toBe(from);
			expect(await h.skuOwners.get(to)).toMatchObject({ live: true, withdrawing: true });
			deletion.release();
			await firstFailed;
			await expect(second).resolves.toMatchObject({ ok: true });
			await expectRenamed(rename, "second attempt");
		});

		it("keeps the target when the write had committed, wherever the failed call stops", async () => {
			for (let stop = 0; ; stop++) {
				const rename = await stocked();
				const { h, id, to } = rename;
				const label = `stopped after ${String(stop)}`;
				const stopping = stoppingStorage(bound.storage, stop);
				await expect(
					rename.run(losingProductWrite(rename, stopping.storage, "after")),
					label,
				).rejects.toBeInstanceOf(InjectedCrashError);
				await expectConserved(rename, label);
				const committed = (await h.products.get(id))?.sku === to;
				if (committed) {
					expect(await h.skuOwners.get(to), label).toMatchObject({ live: true, ownerId: id });
					expect(await h.onHandOf(to), label).toBe(0);
				}
				h.clock.advance(PAST_LEASE_MS);
				await expectRenamed(rename, label);
				if (stopping.calls() < stop) {
					expect(committed).toBe(true);
					break;
				}
			}
		});
	});
}
