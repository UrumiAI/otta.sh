/**
 * The crash tier: every window `EmdashInventoryStore` has, opened deliberately on
 * REAL storage, and proved to heal with exactly-once semantics.
 *
 * How a seam is built here, and why it is built this way:
 *
 * 1. A real storage collection is wrapped by `test/helpers/fault-injection.ts`.
 *    The wrapper delegates every method to the real repository; it only parks a
 *    chosen call or throws on it. Nothing is faked, so the document the replay
 *    heals is the document the host would really have left behind.
 * 2. A crash is `failCall(…, { mode: "after" })` or `{ mode: "instead" }` — the
 *    preceding write lands for real, and the continuation is lost. Every case
 *    **reads the documents back** before replaying, so "A durably landed" is
 *    asserted, not assumed.
 * 3. Then the replay runs on a CLEAN store, and the case asserts the heal: one
 *    hold, one decrement, one recorded answer, and the same reservation id.
 * 4. Every case carries the assertion that would FAIL if the write order were
 *    reversed. Those assertions are the point of the file; a case that only
 *    proved "a replay works" would pass under the forbidden order too.
 *
 * Seam (h) — a late same-key caller arriving after the hold was committed and
 * pruned — is NOT duplicated here: it is the gated case
 * "refuses to write a second hold when a peer's hold was committed and pruned
 * mid-flight" in `inventory-store-contract.dialects.test.ts`, which opens the same
 * window with the same helper.
 *
 * The contention budget at the bottom is Postgres-only, for the reason the race
 * suite states: one process over better-sqlite3 serializes writers and can never
 * make a compare-and-set lose.
 */
import type { ReserveResult } from "@urumi.ai/otta-domain";
import {
	idempotencyKey,
	ReservationCommitLostError,
	ReservationNotHeldError,
} from "@urumi.ai/otta-domain";
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
	AppliedMovement,
	HoldEntry,
	InventoryDoc,
	MovementClaimDoc,
	ReservationIndexDoc,
	ReservationKeyDoc,
	StorageAccess,
	StorageCollection,
	SkuRenameLedgerDoc,
} from "../src/index.js";
import {
	adjustClaimId,
	APPLIED_MOVEMENT_RING_SIZE,
	CAS_MAX_ATTEMPTS,
	collectionOf,
	EmdashInventoryStore,
	INVENTORY_COLLECTION,
	INVENTORY_MOVEMENTS_COLLECTION,
	InventoryMovementRecoveryError,
	isStorageContentionError,
	newInventoryDoc,
	normalizeInventoryDoc,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	ReservationNotReleasableError,
	stockClaimId,
	SkuStockTransfer,
	uuidIdGen,
} from "../src/index.js";
import {
	describeEachDialect,
	makePgStorage,
	pgConnectionsAvailable,
	PG_ENABLED,
} from "./describe-each-dialect.js";
import {
	failCall,
	InjectedCrashError,
	isClaimWrite,
	isUpdateWrite,
	isVersionedRead,
	nthCall,
	onId,
	parkCall,
	parkRead,
	settleOne,
	withCollection,
} from "./helpers/fault-injection.js";
import { inventoryAdjustReplayCases } from "./inventory-adjust-replay-cases.js";
import { INVENTORY_LAYOUT } from "./inventory-collections.js";

/** Every store in this file shares one frozen clock, so timestamps are legible. */
const NOW = "2026-07-10T00:00:00.000Z";

/**
 * The asserted contention budget for a compare-and-set step on one hot inventory
 * aggregate — a **permanent** budget, because R2 has no structural fix: the
 * aggregate is written by read-modify-write and will retry under load.
 *
 * It is set from measurement plus headroom, and it is deliberately STRICTLY below
 * {@link CAS_MAX_ATTEMPTS}: a run that merely reached the ceiling would mean some
 * shopper was one lost race away from a retryable failure. Measured on the two
 * shapes the budget suite runs (M units, N concurrent single-unit reserves):
 *
 * | shape | measured max attempts |
 * |---|---|
 * | M=5, N=50, 20 loops | 5–6 across repeated runs |
 * | M=1, N=100, 1 loop | 2 |
 *
 * The depth tracks M, not N — only M writes can ever succeed before the guard
 * turns every remaining caller into a clean `OUT_OF_STOCK` with no write at all, so
 * the worst case is M+1 attempts (lose M times, then win), which is what both rows
 * show. A crowd ten times larger does not move the number; more UNITS on
 * one hot sku would.
 *
 * That is also the honest limit of this budget: it covers the shapes where the
 * writes are bounded by the units. The merchant shape in
 * `restock-concurrency.pg.test.ts` — twenty guarded removals racing twenty reserves
 * on one document, where a REFUSED removal still writes its ledger entry — does
 * reach {@link CAS_MAX_ATTEMPTS} and does surface typed retryable failures; that
 * case asserts the invariants that survive them (no over-consumption, exact
 * conservation, never negative) and reports the count, because a contention failure
 * writes nothing.
 *
 * Raising this constant is a change to the budget: measure first, then move it, and
 * update the table above and `docs/store-emdash/design-notes.md` together.
 */
export const CAS_ATTEMPT_BUDGET = 8;

describeEachDialect("EmdashInventoryStore crash seams", (ctx) => {
	const bound = ctx.useStorage(INVENTORY_LAYOUT);
	inventoryAdjustReplayCases(bound);

	/** The real, undecorated collection a wrapper decorates. */
	const raw = (name: string): StorageCollection => {
		const collection = bound.storage[name];
		if (collection === undefined) throw new Error(`collection '${name}' is not declared`);
		return collection;
	};

	const inventory = (): StorageCollection<InventoryDoc> =>
		collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION);
	const keys = (): StorageCollection<ReservationKeyDoc> =>
		collectionOf<ReservationKeyDoc>(bound.storage, RESERVATION_KEYS_COLLECTION);
	const reverseIndex = (): StorageCollection<ReservationIndexDoc> =>
		collectionOf<ReservationIndexDoc>(bound.storage, RESERVATION_INDEX_COLLECTION);
	const movements = (): StorageCollection<MovementClaimDoc> =>
		collectionOf<MovementClaimDoc>(bound.storage, INVENTORY_MOVEMENTS_COLLECTION);

	/** A store over the real collections, or over a decorated set of them. */
	const makeStore = (storage: StorageAccess = bound.storage): EmdashInventoryStore =>
		new EmdashInventoryStore({
			storage,
			idGen: uuidIdGen,
			clock: new FixedClock(new Date(NOW)),
			// No real backoff: these cases are deterministic, not timing-dependent.
			sleep: async () => {},
			random: () => 0,
		});

	/** A store whose `name` collection is the given decorated one. */
	const storeWith = (name: string, collection: StorageCollection): EmdashInventoryStore =>
		makeStore(withCollection(bound.storage, name, collection));

	const seed = async (sku: string, qty: number): Promise<void> => {
		await inventory().compareAndSet(sku, null, newInventoryDoc(sku, qty));
	};
	const onHand = async (sku: string): Promise<number> => (await inventory().get(sku))?.onHand ?? 0;
	const holdsOf = async (sku: string): Promise<Record<string, HoldEntry>> => {
		const doc = await inventory().get(sku);
		return doc === null ? {} : normalizeInventoryDoc(doc).holds;
	};
	const holdCount = async (sku: string): Promise<number> => Object.keys(await holdsOf(sku)).length;
	const ringOf = async (sku: string): Promise<AppliedMovement[]> => {
		const doc = await inventory().get(sku);
		return doc?.appliedMovements ?? [];
	};

	/** Stamp a cart hold deadline on a live hold, exactly as the cart store does. */
	const stampDeadline = async (sku: string, key: string, expiresAt: string): Promise<void> => {
		const current = await inventory().getVersioned(sku);
		if (current === null) throw new Error(`no inventory document for ${sku}`);
		const doc = normalizeInventoryDoc(current.value);
		const hold = doc.holds[key];
		if (hold === undefined) throw new Error(`no hold under key ${key}`);
		await inventory().compareAndSet(sku, current.revision, {
			...doc,
			holds: { ...doc.holds, [key]: { ...hold, expiresAt } },
		});
	};

	const adoptForSettlement = async (
		sku: string,
		key: string,
		reservationId: string,
	): Promise<void> => {
		await stampDeadline(sku, key, "2026-07-10T00:15:00.000Z");
		expect(
			await makeStore().adopt({
				reservationId,
				orderId: "order",
				now: NOW,
				holdExpiresAt: "2026-07-10T00:30:00.000Z",
			}),
		).toEqual({ ok: true });
	};

	/**
	 * Simulate data left by an older build that evicted a pending answer
	 * without recording it. The next eviction sees a completed stock claim.
	 */
	const evictRing = async (sku: string, options: { keepHolds: boolean }): Promise<void> => {
		const current = await inventory().getVersioned(sku);
		if (current === null) throw new Error(`no inventory document for ${sku}`);
		const doc = normalizeInventoryDoc(current.value);
		const saturated: AppliedMovement[] = Array.from(
			{ length: APPLIED_MOVEMENT_RING_SIZE },
			(_unused, i) => ({
				key: `evicted-filler-${String(i)}`,
				kind: "stock",
				result: { ok: true, onHand: doc.onHand },
			}),
		);
		await movements().put(stockClaimId("evicted-filler-0"), {
			kind: "stock",
			sku,
			direction: "restock",
			qty: 1,
			createdAt: NOW,
			applied: { result: { ok: true, onHand: doc.onHand }, appliedAt: NOW },
		});
		await inventory().compareAndSet(sku, current.revision, {
			...doc,
			holds: options.keepHolds ? doc.holds : {},
			appliedMovements: saturated,
		});
	};

	const claimedDoc = async (
		key: string,
	): Promise<Extract<ReservationKeyDoc, { state: "claimed" }>> => {
		const doc = await keys().get(key);
		if (doc === null || doc.state !== "claimed") {
			throw new Error(`reservation key ${key} is not in the claimed state`);
		}
		return doc;
	};

	// The budget itself is a plain arithmetic fact, so it is checked on EVERY dialect
	// rather than only where the race can run: a budget at or above the retry loop's
	// own ceiling asserts nothing, and that mistake must not need Postgres to catch.
	it("the asserted contention budget leaves headroom under the retry ceiling", () => {
		expect(CAS_ATTEMPT_BUDGET).toBeLessThan(CAS_MAX_ATTEMPTS);
	});

	// -- (a) claim written, the inventory compare-and-set never ran -------------

	describe("(a) the claim landed and the inventory compare-and-set never ran", () => {
		it.each([1, 2, 5])(
			"a slow replay sees the winner even after the last %i units were sold",
			async (qty) => {
				const sku = "last";
				const key = idempotencyKey("race");
				await seed(sku, qty);
				const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isClaimWrite, {
					mode: "instead",
				});
				await expect(
					storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).reserve(sku, qty, key),
				).rejects.toThrow(InjectedCrashError);
				const wait = parkRead(
					raw(INVENTORY_COLLECTION),
					(call) => call.method === "get" || isVersionedRead(call),
				);
				const slow = storeWith(INVENTORY_COLLECTION, wait.collection).reserve(sku, qty, key);
				await wait.arrived;
				const peer = await makeStore().reserve(sku, qty, key);
				if (!peer.ok) throw new Error("expected the last units");
				await makeStore().commit(peer.reservationId);
				wait.release();
				expect(await slow).toEqual(peer);
				expect(await onHand(sku)).toBe(0);
				expect(await holdCount(sku)).toBe(0);
			},
		);

		it("a stale out-of-stock attempt cannot contradict a successful completion after restock", async () => {
			const sku = "back-in-stock";
			const key = idempotencyKey("race");
			await seed(sku, 1);
			const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isClaimWrite, { mode: "instead" });
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).reserve(sku, 1, key),
			).rejects.toThrow(InjectedCrashError);
			const store = makeStore();
			await store.removeStock(sku, 1, idempotencyKey("remove"));
			const wait = parkCall(raw(RESERVATION_KEYS_COLLECTION), isUpdateWrite);
			const slow = storeWith(RESERVATION_KEYS_COLLECTION, wait.collection).reserve(sku, 1, key);
			await wait.arrived;
			await store.restock(sku, 1, idempotencyKey("add"));
			const peer = await store.reserve(sku, 1, key);
			if (!peer.ok) throw new Error("expected a hold");
			wait.release();
			expect(await slow).toEqual(peer);
			expect(await store.commitMany([peer.reservationId])).toEqual({ lost: [] });
			expect(await holdCount(sku)).toBe(0);
			expect(await onHand(sku)).toBe(0);
		});

		it.each(["none", "after decrement", "before rollback"])(
			"returns late units when OUT_OF_STOCK wins (crash = %s)",
			async (crashAt) => {
				const sku = "late-hold";
				const key = idempotencyKey("race");
				await seed(sku, 1);
				const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isClaimWrite, {
					mode: "instead",
				});
				await expect(
					storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).reserve(sku, 1, key),
				).rejects.toThrow(InjectedCrashError);
				const store = makeStore();
				await store.removeStock(sku, 1, idempotencyKey("remove"));
				const first = parkCall(raw(RESERVATION_KEYS_COLLECTION), isUpdateWrite);
				const refusal = storeWith(RESERVATION_KEYS_COLLECTION, first.collection).reserve(
					sku,
					1,
					key,
				);
				await first.arrived;
				await store.restock(sku, 1, idempotencyKey("add"));
				let inventoryWrites = raw(INVENTORY_COLLECTION);
				if (crashAt === "after decrement") {
					inventoryWrites = failCall(inventoryWrites, isUpdateWrite, { mode: "after" }).collection;
				} else if (crashAt === "before rollback") {
					inventoryWrites = failCall(inventoryWrites, nthCall(2, isUpdateWrite), {
						mode: "instead",
					}).collection;
				}
				const second = parkCall(inventoryWrites, isUpdateWrite);
				const late = storeWith(INVENTORY_COLLECTION, second.collection).reserve(sku, 1, key);
				await second.arrived;
				first.release();
				expect(await refusal).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
				second.release();
				if (crashAt !== "none") {
					await expect(late).rejects.toThrow(InjectedCrashError);
					expect(await onHand(sku)).toBe(0);
				} else {
					expect(await late).toEqual(await refusal);
				}
				expect(await store.reserve(sku, 1, key)).toEqual(await refusal);
				expect(await holdCount(sku)).toBe(0);
				expect(await onHand(sku)).toBe(1);
			},
		);

		it("replays to the RECORDED id with one hold and exactly one decrement", async () => {
			await seed("SKU-A", 5);
			const key = idempotencyKey("k-a");

			// The claim write lands for real; the very next write — the reverse-lookup
			// entry — throws, so the inventory compare-and-set is never reached.
			const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isClaimWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).reserve("SKU-A", 2, key),
			).rejects.toThrow(InjectedCrashError);
			expect(crash.failed()).toBe(1);

			// Read it back: the claim is DURABLE and it is all there is.
			const claim = await claimedDoc(key);
			expect(claim.sku).toBe("SKU-A");
			expect(claim.qty).toBe(2);
			expect(await reverseIndex().get(claim.reservationId)).toBeNull();
			expect(await onHand("SKU-A")).toBe(5);
			expect(await holdCount("SKU-A")).toBe(0);

			const healed = await makeStore().reserve("SKU-A", 2, key);
			// THE REVERSED-ORDER ASSERTION: the healed reserve answers with the id the
			// CLAIM recorded. Had the units moved before the claim was written, nothing
			// would link the decrement to this key, and the replay would mint a second
			// id and decrement a second time.
			expect(healed).toEqual({ ok: true, reservationId: claim.reservationId });
			expect(await onHand("SKU-A")).toBe(3);
			expect(await holdCount("SKU-A")).toBe(1);

			// And it stays once-only however many replayers arrive.
			expect(await makeStore().reserve("SKU-A", 2, key)).toEqual(healed);
			expect(await onHand("SKU-A")).toBe(3);
			expect(await holdCount("SKU-A")).toBe(1);
		});
	});

	// -- (b) index written, the inventory compare-and-set never ran -------------

	describe("(b) the reverse-lookup entry landed and the inventory compare-and-set never ran", () => {
		it("leaves an orphan index entry that misleads no id-taking method, then heals", async () => {
			await seed("SKU-B", 5);
			const key = idempotencyKey("k-b");

			// `mode: "after"`: the index write really happens, and only the
			// continuation is lost.
			const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isClaimWrite, { mode: "after" });
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).reserve("SKU-B", 2, key),
			).rejects.toThrow(InjectedCrashError);

			const claim = await claimedDoc(key);
			// THE REVERSED-ORDER ASSERTION: the index entry exists while NO hold does.
			// That is the order the design requires — an id absent from the index is
			// provably unknown — and the reversed order (hold first) would make a
			// present hold with an absent index entry possible, which is the state
			// `commitMany`'s throw-vs-`lost` asymmetry cannot classify.
			expect(await reverseIndex().get(claim.reservationId)).toEqual({
				sku: "SKU-B",
				idempotencyKey: key,
			});
			expect(await holdCount("SKU-B")).toBe(0);
			expect(await onHand("SKU-B")).toBe(5);

			// The orphan entry must not be mistaken for a live reservation by any of
			// the id-taking methods — and each must behave as the port promises, which
			// for `adopt`/`releaseAdopted`/`commitMany` means NOT throwing.
			const store = makeStore();
			await expect(store.commit(claim.reservationId)).rejects.toBeInstanceOf(
				ReservationCommitLostError,
			);
			expect(
				await store.adopt({
					reservationId: claim.reservationId,
					orderId: "ord-b",
					holdExpiresAt: "2026-07-10T00:30:00.000Z",
					now: "2026-07-10T00:05:00.000Z",
				}),
			).toEqual({ ok: false, reason: "RESERVATION_LOST" });
			expect(
				await store.adoptMany({
					reservationIds: [claim.reservationId],
					orderId: "ord-b",
					holdExpiresAt: "2026-07-10T00:30:00.000Z",
					now: "2026-07-10T00:05:00.000Z",
				}),
			).toEqual({ adopted: [], lost: [claim.reservationId] });
			expect(await store.commitMany([claim.reservationId])).toEqual({
				lost: [claim.reservationId],
			});
			await expect(store.releaseAdopted(claim.reservationId, "ord-b")).resolves.toBeUndefined();
			// A cart remove routes this `pending` shape through `releaseHeld` (#593):
			// the key is still `claimed`, so it was never held — false, nothing written,
			// which the remove answers as LINE_CHECKED_OUT.
			expect(await store.releaseHeld(claim.reservationId)).toBe(false);
			expect((await reverseIndex().get(claim.reservationId))?.terminalState).toBeUndefined();
			// None of them moved a unit or resurrected a hold.
			expect(await onHand("SKU-B")).toBe(5);
			expect(await holdCount("SKU-B")).toBe(0);

			// The same claim still heals, to the same recorded id, exactly once.
			const healed = await makeStore().reserve("SKU-B", 2, key);
			expect(healed).toEqual({ ok: true, reservationId: claim.reservationId });
			expect(await onHand("SKU-B")).toBe(3);
			expect(await holdCount("SKU-B")).toBe(1);
		});
	});

	// -- (c) the compare-and-set ran and the terminal answer was never written --

	describe("(c) the inventory compare-and-set landed and the terminal answer was never written", () => {
		it("replays to the SAME reservation id with no second hold and one decrement", async () => {
			await seed("SKU-C", 5);
			const key = idempotencyKey("k-c");

			// The claim write is a create (`expectedRevision === null`); the terminal
			// answer is an UPDATE of the same document. Failing only the update leaves
			// the units moved and the answer unrecorded.
			const crash = failCall(raw(RESERVATION_KEYS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(RESERVATION_KEYS_COLLECTION, crash.collection).reserve("SKU-C", 2, key),
			).rejects.toThrow(InjectedCrashError);

			// Read it back: the decrement and the hold are DURABLE, the answer is not.
			expect(await onHand("SKU-C")).toBe(3);
			const hold = (await holdsOf("SKU-C"))[key];
			if (hold === undefined) throw new Error("the hold must have landed");
			const claim = await claimedDoc(key);
			expect(hold.reservationId).toBe(claim.reservationId);
			expect((await reverseIndex().get(claim.reservationId))?.terminalState).toBeUndefined();

			const replay = await makeStore().reserve("SKU-C", 2, key);
			// THE REVERSED-ORDER ASSERTION: the same id, from the claim written BEFORE
			// the units moved. A store that moved units first would have no record of
			// which id owns this decrement.
			expect(replay).toEqual({ ok: true, reservationId: claim.reservationId });
			expect(await onHand("SKU-C")).toBe(3);
			expect(await holdCount("SKU-C")).toBe(1);
			// The replay also finishes the interrupted job: the answer is now durable.
			expect((await keys().get(key))?.state).toBe("terminal");
		});
	});

	// -- (d) terminal answer written, the prune never ran ----------------------

	describe("(d) the terminal answer landed and the prune never ran", () => {
		it("commit: the replay is a no-op success, the same-key reserve answers terminally, and the prune happens once", async () => {
			await seed("SKU-D1", 5);
			const key = idempotencyKey("k-d1");
			const first = await makeStore().reserve("SKU-D1", 2, key);
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-D1", key, first.reservationId);

			// The prune is the only inventory UPDATE in the commit path.
			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).commit(first.reservationId),
			).rejects.toThrow(InjectedCrashError);

			// Read it back: terminal recorded, hold STILL LIVE.
			expect(await keys().get(key)).toEqual({
				state: "terminal",
				result: first,
				reservationId: first.reservationId,
				recordedAt: NOW,
			});
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			expect(await holdCount("SKU-D1")).toBe(1);
			expect(await onHand("SKU-D1")).toBe(3);

			// THE REVERSED-ORDER ASSERTION: a same-key reserve is answered from the
			// terminal document. Under prune-first-then-crash there would be neither a
			// terminal answer nor a hold, the key would look fresh, and this call would
			// decrement a second time.
			const store = makeStore();
			expect(await store.reserve("SKU-D1", 2, key)).toEqual(first);
			expect(await onHand("SKU-D1")).toBe(3);
			expect(await holdCount("SKU-D1")).toBe(1);

			// A replay of the commit is a no-op success that completes the prune.
			await expect(store.commit(first.reservationId)).resolves.toBeUndefined();
			expect(await holdCount("SKU-D1")).toBe(0);
			expect(await onHand("SKU-D1")).toBe(3); // a commit consumes the units
			// Exactly once: a further replay prunes nothing and returns nothing.
			await expect(store.commit(first.reservationId)).resolves.toBeUndefined();
			expect(await onHand("SKU-D1")).toBe(3);
			// And the terminal answer outlives the prune, which is the whole point.
			expect(await store.reserve("SKU-D1", 2, key)).toEqual(first);
			expect(await holdCount("SKU-D1")).toBe(0);
		});

		it("release: the units are returned by the completing replay exactly once", async () => {
			await seed("SKU-D2", 5);
			const key = idempotencyKey("k-d2");
			const first = await makeStore().reserve("SKU-D2", 2, key);
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-D2", key, first.reservationId);

			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).release(first.reservationId),
			).rejects.toThrow(InjectedCrashError);

			// Terminal recorded; the units have NOT come back yet, and the hold is live.
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("released");
			expect(await holdCount("SKU-D2")).toBe(1);
			expect(await onHand("SKU-D2")).toBe(3);

			const store = makeStore();
			// THE REVERSED-ORDER ASSERTION: the same-key reserve still answers with the
			// original result rather than looking fresh and taking 2 more units.
			expect(await store.reserve("SKU-D2", 2, key)).toEqual(first);
			expect(await onHand("SKU-D2")).toBe(3);

			await expect(store.release(first.reservationId)).resolves.toBeUndefined();
			expect(await holdCount("SKU-D2")).toBe(0);
			expect(await onHand("SKU-D2")).toBe(5); // restored ONCE
			// Not twice: every further replayer finds nothing to return.
			await expect(store.release(first.reservationId)).resolves.toBeUndefined();
			await expect(store.releaseAdopted(first.reservationId, "ord-d2")).resolves.toBeUndefined();
			expect(await onHand("SKU-D2")).toBe(5);
			expect(await store.reserve("SKU-D2", 2, key)).toEqual(first);
			expect(await onHand("SKU-D2")).toBe(5);
		});
	});

	// -- (e) the FORBIDDEN order, pinned ---------------------------------------

	describe("(e) prune-before-terminal is the forbidden order", () => {
		/**
		 * This cannot be injected, because the store does not do it. So it is pinned
		 * from the other side: the terminal write is PARKED, and while it is parked the
		 * hold must still be LIVE — i.e. the prune has demonstrably not run yet. Then
		 * the gate is released and the prune follows.
		 *
		 * This is the only test of the ordering rule in the whole work order. It must
		 * never be weakened into "a replay works": a store that pruned first and then
		 * recorded the outcome would pass every replay case in this file and fail
		 * exactly here.
		 */
		it("commit parks its terminal write: the hold is still live while parked, and the prune follows", async () => {
			await seed("SKU-E1", 5);
			const key = idempotencyKey("k-e1");
			const first = await makeStore().reserve("SKU-E1", 2, key);
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-E1", key, first.reservationId);

			// The terminal STATE write (the reverse-lookup update) is the last terminal
			// record the settle makes before it prunes.
			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const settling = storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).commit(
				first.reservationId,
			);
			await parked.arrived;

			// THE ORDERING ASSERTION. The terminal write has not committed yet, so the
			// prune cannot have happened: the hold is live and the count is unchanged.
			expect(await holdCount("SKU-E1")).toBe(1);
			expect(await onHand("SKU-E1")).toBe(3);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBeUndefined();
			// And the replay answer is ALREADY durable on the key document — written
			// before anything was pruned, which is the rule.
			expect((await keys().get(key))?.state).toBe("terminal");

			parked.release();
			await settling;
			// The prune FOLLOWS the terminal write, never precedes it.
			expect(await holdCount("SKU-E1")).toBe(0);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			expect(await onHand("SKU-E1")).toBe(3);
		});

		it("release parks its terminal write: the units are still off the shelf while parked", async () => {
			await seed("SKU-E2", 5);
			const key = idempotencyKey("k-e2");
			const first = await makeStore().reserve("SKU-E2", 2, key);
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-E2", key, first.reservationId);

			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const settling = storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).release(
				first.reservationId,
			);
			await parked.arrived;

			// THE ORDERING ASSERTION: units are returned by the prune, and the prune has
			// not run, because the terminal record has not landed.
			expect(await onHand("SKU-E2")).toBe(3);
			expect(await holdCount("SKU-E2")).toBe(1);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBeUndefined();

			parked.release();
			await settling;
			expect(await onHand("SKU-E2")).toBe(5);
			expect(await holdCount("SKU-E2")).toBe(0);
		});
	});

	// -- (e2) a settle that LOST the first-wins terminal race -------------------

	describe("(e2) a settle that loses the terminal-state race prunes with the WINNER (#593)", () => {
		/**
		 * The terminal state is first-wins, so two settles racing one reservation have
		 * one winner — and the prune must return or consume the units by THAT state,
		 * never by the one the loser asked for. The window is opened by parking the
		 * loser at its terminal write (it has already read the live hold), letting the
		 * winner record its terminal state and crash before its own prune, then
		 * resuming the loser: its prune is the one that runs first.
		 */
		it("release loses to commit: nothing is returned, and release throws ReservationNotReleasableError", async () => {
			await seed("SKU-E3", 5);
			const first = await makeStore().reserve("SKU-E3", 2, idempotencyKey("k-e3"));
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-E3", "k-e3", first.reservationId);

			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const releasing = settleOne(
				storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).release(first.reservationId),
			);
			await parked.arrived;

			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).commit(first.reservationId),
			).rejects.toThrow(InjectedCrashError);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			expect(await holdCount("SKU-E3")).toBe(1);

			parked.release();
			expect(await releasing).toBeInstanceOf(ReservationNotReleasableError);
			// The order's units stay sold: pruned as COMMITTED, not returned.
			expect(await onHand("SKU-E3")).toBe(3);
			expect(await holdCount("SKU-E3")).toBe(0);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			await expect(makeStore().commit(first.reservationId)).resolves.toBeUndefined();
			expect(await onHand("SKU-E3")).toBe(3);
		});

		it("commit loses to release: the units come back once, and commit throws ReservationCommitLostError", async () => {
			await seed("SKU-E4", 5);
			const first = await makeStore().reserve("SKU-E4", 2, idempotencyKey("k-e4"));
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-E4", "k-e4", first.reservationId);

			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const committing = settleOne(
				storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).commit(first.reservationId),
			);
			await parked.arrived;

			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).release(first.reservationId),
			).rejects.toThrow(InjectedCrashError);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("released");

			parked.release();
			expect(await committing).toBeInstanceOf(ReservationCommitLostError);
			// Pruned as RELEASED: the units are back, not silently consumed.
			expect(await onHand("SKU-E4")).toBe(5);
			expect(await holdCount("SKU-E4")).toBe(0);
			await expect(makeStore().release(first.reservationId)).resolves.toBeUndefined();
			expect(await onHand("SKU-E4")).toBe(5);
		});

		it("commitMany loses to release: the id is reported lost and the units come back once", async () => {
			await seed("SKU-E5", 5);
			const first = await makeStore().reserve("SKU-E5", 2, idempotencyKey("k-e5"));
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await adoptForSettlement("SKU-E5", "k-e5", first.reservationId);

			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const committing = storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).commitMany([
				first.reservationId,
			]);
			await parked.arrived;

			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).release(first.reservationId),
			).rejects.toThrow(InjectedCrashError);

			parked.release();
			expect(await committing).toEqual({ lost: [first.reservationId] });
			expect(await onHand("SKU-E5")).toBe(5);
			expect(await holdCount("SKU-E5")).toBe(0);
		});

		it.each(
			(["commit", "release"] as const).flatMap((winner) =>
				[false, true].flatMap((bulk) =>
					[false, true].map((crashed) => ({ winner, bulk, crashed })),
				),
			),
		)(
			"$winner settles once against cart release (bulk=$bulk, crash=$crashed)",
			async ({ winner, bulk, crashed }) => {
				const sku = "SKU-E6";
				const key = idempotencyKey("k-e6");
				await seed(sku, 5);
				const store = makeStore();
				const first = await store.reserve(sku, 2, key);
				if (!first.ok) throw new Error("the seed reserve must succeed");
				const id = first.reservationId;
				const commit = (adapter: EmdashInventoryStore) =>
					bulk ? adapter.commitMany([id, id]) : adapter.commit(id);

				const gate = parkCall(raw(INVENTORY_COLLECTION), isUpdateWrite);
				const loser = storeWith(INVENTORY_COLLECTION, gate.collection);
				const losing = settleOne<unknown>(
					winner === "commit" ? loser.releaseHeld(id) : commit(loser),
				);
				await gate.arrived;
				const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite, {
					mode: "instead",
				});
				const winning = crashed ? storeWith(RESERVATION_INDEX_COLLECTION, crash.collection) : store;
				const terminal = winner === "commit" ? "committed" : "released";
				try {
					const result = winner === "commit" ? commit(winning) : winning.releaseHeld(id);
					if (crashed) {
						await expect(result).rejects.toThrow(InjectedCrashError);
					} else {
						await expect(result).resolves.toEqual(
							winner === "release" ? true : bulk ? { lost: [] } : undefined,
						);
					}
					expect((await reverseIndex().get(id))?.terminalState).toBe(
						crashed ? undefined : terminal,
					);
					expect(await onHand(sku)).toBe(winner === "commit" ? 3 : 5);
				} finally {
					gate.release();
				}
				if (winner === "commit") {
					expect(await losing).toBe(false);
					await expect(commit(store)).resolves.toEqual(bulk ? { lost: [] } : undefined);
				} else {
					expect(await losing).toEqual(
						bulk ? { lost: [id] } : expect.any(ReservationCommitLostError),
					);
					await expect(store.releaseHeld(id)).resolves.toBe(true);
				}
				expect(await store.reserve(sku, 2, key)).toEqual(first);
				expect(await holdCount(sku)).toBe(0);
				expect(await onHand(sku)).toBe(winner === "commit" ? 3 : 5);
			},
		);

		it("archives an abandoned SKU decision before adding another", async () => {
			const sku = "marker-drain";
			await seed(sku, 5);
			const store = makeStore();
			const first = await store.reserve(sku, 2, idempotencyKey("first"));
			const second = await store.reserve(sku, 1, idempotencyKey("second"));
			if (!first.ok || !second.ok) throw new Error("the seed reserves must succeed");

			const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).releaseHeld(first.reservationId),
			).rejects.toThrow(InjectedCrashError);
			expect((await inventory().get(sku))?.pendingSettlements).toEqual({
				[first.reservationId]: "released",
			});
			expect(await store.stampHoldDeadline(first.reservationId, "2026-07-10T00:15:00.000Z")).toBe(
				false,
			);
			await expect(
				store.adjust(first.reservationId, 1, idempotencyKey("adjust")),
			).rejects.toBeInstanceOf(ReservationNotHeldError);

			await store.commit(second.reservationId);
			expect((await inventory().get(sku))?.pendingSettlements).toBeUndefined();
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("released");
			expect(await store.releaseHeld(first.reservationId)).toBe(true);
			expect(await onHand(sku)).toBe(4);
		});

		// The allocation id is what lets a claim withdraw its own row, so the row a rename
		// allocated is the case where only the decision itself stands in the way.
		it.each([
			{ row: "with no allocation", allocationId: undefined },
			{ row: "the claim allocated", allocationId: "allocation" },
		])("cannot withdraw a zero-stock SKU $row with an unarchived decision", async (row) => {
			const { allocationId } = row;
			const sku = "settled-claim";
			await seed(sku, 1);
			if (allocationId !== undefined) {
				const seeded = await inventory().get(sku);
				if (seeded === null) throw new Error("the seed must exist");
				await inventory().put(sku, { ...seeded, renameAllocationId: allocationId });
			}
			const store = makeStore();
			const held = await store.reserve(sku, 1, idempotencyKey("reserve"));
			if (!held.ok) throw new Error("the seed reserve must succeed");
			const crash = failCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).commit(held.reservationId),
			).rejects.toThrow(InjectedCrashError);
			const transfer = new SkuStockTransfer({
				inventory: inventory(),
				ledger: collectionOf<SkuRenameLedgerDoc>(bound.storage, INVENTORY_MOVEMENTS_COLLECTION),
				clock: new FixedClock(new Date(NOW)),
			});
			await transfer.withdrawPristineClaim(sku, allocationId);
			expect((await inventory().get(sku))?.pendingSettlements).toEqual({
				[held.reservationId]: "committed",
			});
			await expect(store.commit(held.reservationId)).resolves.toBeUndefined();
			expect((await reverseIndex().get(held.reservationId))?.terminalState).toBe("committed");
			expect(await onHand(sku)).toBe(0);
		});

		it("retries a mixed held and adopted commit batch on one SKU", async () => {
			const sku = "mixed-batch";
			await seed(sku, 5);
			const store = makeStore();
			const first = await store.reserve(sku, 2, idempotencyKey("held"));
			const second = await store.reserve(sku, 1, idempotencyKey("adopted"));
			if (!first.ok || !second.ok) throw new Error("the seed reserves must succeed");
			await adoptForSettlement(sku, "adopted", second.reservationId);

			const ids = [first.reservationId, second.reservationId];
			const crash = failCall(
				raw(RESERVATION_INDEX_COLLECTION),
				onId(first.reservationId, isUpdateWrite),
				{
					mode: "instead",
				},
			);
			await expect(
				storeWith(RESERVATION_INDEX_COLLECTION, crash.collection).commitMany(ids),
			).rejects.toThrow(InjectedCrashError);
			expect((await inventory().get(sku))?.pendingSettlements).toEqual({
				[first.reservationId]: "committed",
			});
			expect(await store.commitMany(ids)).toEqual({ lost: [] });
			expect(await holdCount(sku)).toBe(0);
			expect(await onHand(sku)).toBe(2);
		});

		it("recovers index-first and prune-first states left by older releases", async () => {
			const sku = "legacy-settlements";
			await seed(sku, 5);
			const store = makeStore();
			const first = await store.reserve(sku, 2, idempotencyKey("legacy-index-first"));
			const second = await store.reserve(sku, 1, idempotencyKey("legacy-prune-first"));
			if (!first.ok || !second.ok) throw new Error("the seed reserves must succeed");

			await reverseIndex().put(first.reservationId, {
				sku,
				idempotencyKey: "legacy-index-first",
				terminalState: "committed",
			});
			const doc = await inventory().get(sku);
			if (doc === null) throw new Error("missing inventory");
			delete doc.holds["legacy-prune-first"];
			await inventory().put(sku, { ...doc, onHand: doc.onHand + 1 });

			expect(await store.releaseHeld(first.reservationId)).toBe(false);
			expect(await store.releaseHeld(second.reservationId)).toBe(true);
			expect(await store.commitMany([first.reservationId, second.reservationId])).toEqual({
				lost: [second.reservationId],
			});
			expect(await holdCount(sku)).toBe(0);
			expect(await onHand(sku)).toBe(3);
		});

		/**
		 * The singular order-scoped release, as `finishCheckout`'s lost-adoption path
		 * calls it: it has read the hold as adopted by THIS order and is parked at its
		 * terminal write when a `commit` wins and crashes before its prune. The release
		 * then prunes by the winner — the units stay sold — and, being a silent no-op
		 * for any hold that is not its to free, resolves without a throw.
		 */
		it("releaseAdopted loses to commit: the units stay sold, and it resolves silently", async () => {
			await seed("SKU-E7", 5);
			const key = "k-e7";
			const first = await makeStore().reserve("SKU-E7", 2, idempotencyKey(key));
			if (!first.ok) throw new Error("the seed reserve must succeed");
			await stampDeadline("SKU-E7", key, "2026-07-10T00:15:00.000Z");
			expect(
				await makeStore().adoptMany({
					reservationIds: [first.reservationId],
					orderId: "ord-e7",
					holdExpiresAt: "2026-07-10T00:30:00.000Z",
					now: "2026-07-10T00:05:00.000Z",
				}),
			).toEqual({ adopted: [first.reservationId], lost: [] });

			const parked = parkCall(raw(RESERVATION_INDEX_COLLECTION), isUpdateWrite);
			const releasing = settleOne(
				storeWith(RESERVATION_INDEX_COLLECTION, parked.collection).releaseAdopted(
					first.reservationId,
					"ord-e7",
				),
			);
			await parked.arrived;

			const crash = failCall(raw(INVENTORY_COLLECTION), isUpdateWrite, { mode: "instead" });
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).commit(first.reservationId),
			).rejects.toThrow(InjectedCrashError);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			expect(await holdCount("SKU-E7")).toBe(1);

			parked.release();
			expect(await releasing).toBeUndefined();
			// Pruned as COMMITTED, not returned.
			expect(await onHand("SKU-E7")).toBe(3);
			expect(await holdCount("SKU-E7")).toBe(0);
			expect((await reverseIndex().get(first.reservationId))?.terminalState).toBe("committed");
			await expect(makeStore().commit(first.reservationId)).resolves.toBeUndefined();
			await makeStore().releaseAdopted(first.reservationId, "ord-e7");
			expect(await onHand("SKU-E7")).toBe(3);
		});
	});

	// -- (f) the movement landed, the claim was never marked applied ------------

	describe("(f) the movement landed on the aggregate and its claim was never marked applied", () => {
		it("a concurrent restock reaching the safe integer limit replays its winner", async () => {
			const sku = "last-safe-unit";
			const key = idempotencyKey("last-safe-unit");
			const max = Number.MAX_SAFE_INTEGER;
			await seed(sku, max - 1);
			const wait = parkRead(raw(INVENTORY_COLLECTION), (call) => call.method === "get");
			const retry = storeWith(INVENTORY_COLLECTION, wait.collection).restock(sku, 1, key);
			await wait.arrived;
			try {
				expect(await makeStore().restock(sku, 1, key)).toEqual({ ok: true, onHand: max });
			} finally {
				wait.release();
			}
			expect(await retry).toEqual({ ok: true, onHand: max, replayed: true });
			expect(await onHand(sku)).toBe(max);
		});

		it("restock: the replay marks the claim applied and moves nothing twice", async () => {
			await seed("SKU-F1", 10);
			const key = idempotencyKey("k-f1");

			// The claim intent is a create; "mark applied" is an UPDATE of the same
			// document. Failing the update is exactly the one-round-trip window the
			// applied-movement ring exists to cover.
			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).restock("SKU-F1", 7, key),
			).rejects.toThrow(InjectedCrashError);

			// Read it back: the units moved, the claim did not record it.
			expect(await onHand("SKU-F1")).toBe(17);
			expect((await movements().get(stockClaimId(key)))?.applied).toBeUndefined();
			// THE REVERSED-ORDER ASSERTION: the aggregate itself carries the witness,
			// exactly once. Had the claim been marked applied BEFORE the aggregate
			// write, this crash would have left a key recorded as done whose units never
			// moved — and every replay would return a result the shelf never saw.
			expect((await ringOf("SKU-F1")).filter((entry) => entry.key === key)).toHaveLength(1);

			// Answered from the ring witness, and SAID to be: this call moved nothing.
			const replay = await makeStore().restock("SKU-F1", 7, key);
			expect(replay).toEqual({ ok: true, onHand: 17, replayed: true });
			expect(await onHand("SKU-F1")).toBe(17); // nothing applied twice
			// The flag is never stored: the recorded answer is the fresh one.
			expect((await movements().get(stockClaimId(key)))?.applied?.result).toEqual({
				ok: true,
				onHand: 17,
			});
			// A second replay is the recorded answer, read from the claim document.
			expect(await makeStore().restock("SKU-F1", 7, key)).toEqual(replay);
			expect(await onHand("SKU-F1")).toBe(17);
		});

		it("removeStock: the replay marks the claim applied and removes nothing twice", async () => {
			await seed("SKU-F2", 10);
			const key = idempotencyKey("k-f2");

			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).removeStock("SKU-F2", 4, key),
			).rejects.toThrow(InjectedCrashError);

			expect(await onHand("SKU-F2")).toBe(6);
			expect((await movements().get(stockClaimId(key)))?.applied).toBeUndefined();
			expect((await ringOf("SKU-F2")).filter((entry) => entry.key === key)).toHaveLength(1);

			const replay = await makeStore().removeStock("SKU-F2", 4, key);
			expect(replay).toEqual({ ok: true, onHand: 6, replayed: true });
			expect(await onHand("SKU-F2")).toBe(6);
			expect((await movements().get(stockClaimId(key)))?.applied?.result).toEqual({
				ok: true,
				onHand: 6,
			});
		});

		it("adjust: the replay is answered by the hold's own witness and moves nothing twice", async () => {
			await seed("SKU-F3", 20);
			const reserveKey = idempotencyKey("k-f3-hold");
			const held = await makeStore().reserve("SKU-F3", 2, reserveKey);
			if (!held.ok) throw new Error("the seed reserve must succeed");
			expect(await onHand("SKU-F3")).toBe(18);

			const key = idempotencyKey("k-f3-adj");
			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).adjust(
					held.reservationId,
					5,
					key,
				),
			).rejects.toThrow(InjectedCrashError);

			// Read it back: the hold moved to 5 and the delta left the shelf; the claim
			// has no recorded answer.
			expect(await onHand("SKU-F3")).toBe(15);
			const hold = (await holdsOf("SKU-F3"))[reserveKey];
			expect(hold?.qty).toBe(5);
			// THE REVERSED-ORDER ASSERTION, twice over: the aggregate carries BOTH
			// witnesses (the ring entry and the hold's own `lastMovementKey`), written in
			// the same commit as the units. A claim marked applied first would have
			// promised a move that never happened.
			expect(hold?.lastMovementKey).toBe(key);
			expect((await ringOf("SKU-F3")).filter((entry) => entry.key === key)).toHaveLength(1);
			expect((await movements().get(adjustClaimId(key)))?.applied).toBeUndefined();

			const replay = await makeStore().adjust(held.reservationId, 5, key);
			expect(replay).toEqual({ ok: true, reservationId: held.reservationId });
			expect(await onHand("SKU-F3")).toBe(15); // nothing applied twice
			expect((await holdsOf("SKU-F3"))[reserveKey]?.qty).toBe(5);
			expect((await movements().get(adjustClaimId(key)))?.applied?.result).toEqual(replay);
		});

		it.each(["restock", "removeStock", "adjust"] as const)(
			"flushes a crashed %s before eviction, even with an old caller still in flight",
			async (kind) => {
				const sku = "eviction";
				const store = makeStore();
				await seed(sku, 10);
				const held = await store.reserve(sku, 1, idempotencyKey("hold"));
				if (!held.ok) throw new Error("expected a hold");
				const key = idempotencyKey("evicted");
				const move = (s: EmdashInventoryStore) =>
					kind === "adjust" ? s.adjust(held.reservationId, 12, key) : s[kind](sku, 2, key);
				const fault = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
					mode: "instead",
				});
				await expect(
					move(storeWith(INVENTORY_MOVEMENTS_COLLECTION, fault.collection)),
				).rejects.toThrow(InjectedCrashError);
				const after = kind === "restock" ? 11 : kind === "removeStock" ? 7 : 9;
				expect(await onHand(sku)).toBe(after);

				// Stop after reading the pending claim, before reading the aggregate.
				const wait = parkRead(raw(INVENTORY_COLLECTION), isVersionedRead);
				const retry = move(storeWith(INVENTORY_COLLECTION, wait.collection));
				await wait.arrived;
				try {
					// Fill the remaining slots without changing the first entry. The
					// last push goes through the real CAS and must preserve its answer.
					const doc = await inventory().get(sku);
					if (doc === null) throw new Error("missing inventory");
					const filler = Array.from(
						{ length: APPLIED_MOVEMENT_RING_SIZE - 1 },
						(_, i) =>
							({ key: String(i), kind: "stock", result: { ok: true, onHand: after } }) as const,
					);
					await inventory().put(sku, {
						...doc,
						appliedMovements: [...(doc.appliedMovements ?? []), ...filler],
					});
					await store.restock(sku, 5, idempotencyKey("next"));
					expect((await ringOf(sku)).some((e) => e.key === key)).toBe(false);
				} finally {
					wait.release();
				}
				const expected =
					kind === "adjust"
						? { ok: false, reason: "OUT_OF_STOCK" }
						: { ok: true, onHand: after, replayed: true };
				expect(await retry).toEqual(expected);
				expect(await move(store)).toEqual(expected);
				expect(await onHand(sku)).toBe(after + 5);
			},
		);

		it("an ambiguous legacy movement fails without changing stock", async () => {
			await seed("SKU-F4", 10);
			const key = idempotencyKey("k-f4");
			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).restock("SKU-F4", 7, key),
			).rejects.toThrow(InjectedCrashError);
			expect(await onHand("SKU-F4")).toBe(17);

			const claimId = stockClaimId(key);
			const claim = await movements().get(claimId);
			if (claim?.kind !== "stock") throw new Error("missing stock claim");
			delete claim.evictionSafe;
			await movements().put(claimId, claim);
			await evictRing("SKU-F4", { keepHolds: true });
			expect((await ringOf("SKU-F4")).some((entry) => entry.key === key)).toBe(false);
			await expect(makeStore().restock("SKU-F4", 7, key)).rejects.toBeInstanceOf(
				InventoryMovementRecoveryError,
			);
			expect((await movements().get(claimId))?.applied).toBeUndefined();
			expect(await onHand("SKU-F4")).toBe(17);
		});

		it("a legacy cross-ledger collision can erase a witness from a short ring", async () => {
			const sku = "legacy-shared-key";
			const key = idempotencyKey("shared");
			const store = makeStore();
			await seed(sku, 10);
			const held = await store.reserve(sku, 2, idempotencyKey("hold"));
			if (!held.ok) throw new Error("the seed reserve must succeed");

			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).restock(sku, 3, key),
			).rejects.toThrow(InjectedCrashError);
			await store.adjust(held.reservationId, 3, key);
			expect((await ringOf(sku)).map((entry) => entry.kind)).toEqual(["stock", "adjust"]);
			await expect(store.adjust(held.reservationId, 3, key)).resolves.toEqual(held);
			const claimId = stockClaimId(key);
			const claim = await movements().get(claimId);
			const doc = await inventory().get(sku);
			if (claim?.kind !== "stock" || doc === null) throw new Error("missing crash evidence");
			delete claim.evictionSafe;
			await movements().put(claimId, claim);
			// The old append deduplicated by raw key across both kinds. The second
			// write replaced the stock witness while leaving the ring one entry long.
			await inventory().put(sku, {
				...doc,
				appliedMovements: doc.appliedMovements?.filter((entry) => entry.kind === "adjust"),
			});
			expect(await ringOf(sku)).toEqual([{ key, kind: "adjust", result: held }]);
			expect(await onHand(sku)).toBe(10);

			await expect(store.restock(sku, 3, key)).rejects.toBeInstanceOf(
				InventoryMovementRecoveryError,
			);
			expect(await onHand(sku)).toBe(10);
			expect((await movements().get(claimId))?.applied).toBeUndefined();
		});

		it("a restock can erase a legacy adjustment refusal from a short ring", async () => {
			const sku = "legacy-adjust-shared-key";
			const key = idempotencyKey("shared");
			const reserveKey = idempotencyKey("hold");
			const store = makeStore();
			await seed(sku, 10);
			const held = await store.reserve(sku, 2, reserveKey);
			if (!held.ok) throw new Error("the seed reserve must succeed");

			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).adjust(
					held.reservationId,
					12,
					key,
				),
			).rejects.toThrow(InjectedCrashError);
			await expect(store.restock(sku, 3, key)).resolves.toEqual({ ok: true, onHand: 11 });
			expect(await ringOf(sku)).toEqual([
				{ key, kind: "adjust", result: { ok: false, reason: "OUT_OF_STOCK" } },
				{ key, kind: "stock", result: { ok: true, onHand: 11 } },
			]);
			const claimId = adjustClaimId(key);
			const claim = await movements().get(claimId);
			const doc = await inventory().get(sku);
			if (claim?.kind !== "adjust" || doc === null) throw new Error("missing crash evidence");
			delete claim.evictionSafe;
			await movements().put(claimId, claim);
			await inventory().put(sku, {
				...doc,
				appliedMovements: doc.appliedMovements?.filter((entry) => entry.kind === "stock"),
			});

			await expect(store.adjust(held.reservationId, 12, key)).rejects.toBeInstanceOf(
				InventoryMovementRecoveryError,
			);
			await expect(store.restock(sku, 3, key)).resolves.toEqual({
				ok: true,
				onHand: 11,
				replayed: true,
			});
			expect((await movements().get(claimId))?.applied).toBeUndefined();
			expect((await holdsOf(sku))[reserveKey]?.qty).toBe(2);
			expect(await onHand(sku)).toBe(11);
		});

		it("an evicted legacy adjust can recover from the hold's last movement key after settlement", async () => {
			const sku = "SKU-F4-ADJUST";
			await seed(sku, 10);
			const store = makeStore();
			const reserveKey = idempotencyKey("hold");
			const held = await store.reserve(sku, 2, reserveKey);
			if (!held.ok) throw new Error("the seed reserve must succeed");

			const key = idempotencyKey("legacy-adjust");
			const claimId = adjustClaimId(key);
			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).adjust(
					held.reservationId,
					5,
					key,
				),
			).rejects.toThrow(InjectedCrashError);
			const claim = await movements().get(claimId);
			if (claim?.kind !== "adjust") throw new Error("missing adjust claim");
			delete claim.evictionSafe;
			await movements().put(claimId, claim);
			await evictRing(sku, { keepHolds: true });
			await reverseIndex().put(held.reservationId, {
				sku,
				idempotencyKey: reserveKey,
				terminalState: "committed",
			});
			expect((await ringOf(sku)).some((entry) => entry.key === key)).toBe(false);
			expect((await holdsOf(sku))[reserveKey]?.lastMovementKey).toBe(key);

			expect(await store.adjust(held.reservationId, 5, key)).toEqual(held);
			expect((await movements().get(claimId))?.applied?.result).toEqual(held);
			expect(await onHand(sku)).toBe(5);
		});

		it("legacy data missing both the adjustment witness and the hold still throws ReservationNotHeldError", async () => {
			await seed("SKU-F5", 20);
			const reserveKey = idempotencyKey("k-f5-hold");
			const held = await makeStore().reserve("SKU-F5", 2, reserveKey);
			if (!held.ok) throw new Error("the seed reserve must succeed");

			const key = idempotencyKey("k-f5-adj");
			const crash = failCall(raw(INVENTORY_MOVEMENTS_COLLECTION), isUpdateWrite, {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_MOVEMENTS_COLLECTION, crash.collection).adjust(
					held.reservationId,
					5,
					key,
				),
			).rejects.toThrow(InjectedCrashError);

			// Both witnesses gone: the ring evicted AND the hold pruned. Per the
			// `adjust` docblock this is the one state with no durable witness left, and
			// the store refuses to invent a recorded answer.
			await evictRing("SKU-F5", { keepHolds: false });
			await expect(makeStore().adjust(held.reservationId, 5, key)).rejects.toBeInstanceOf(
				ReservationNotHeldError,
			);
			// It refused rather than moved: the shelf is untouched by the refusal.
			expect(await onHand("SKU-F5")).toBe(15);
			expect((await movements().get(adjustClaimId(key)))?.applied).toBeUndefined();
		});
	});

	// -- (h2) a stock claim written by the release before removal watermarks ---

	describe("(h2) a stock-movement claim written before watermarks existed, met by a watermarked replay", () => {
		// The claim document is exactly what the previous release wrote: no
		// `expectedOnHand` member. The recorded intent wins — the watermark a replay
		// now carries is not part of what was claimed, so it is never judged.
		const legacyClaim = (
			sku: string,
			qty: number,
		): Extract<MovementClaimDoc, { kind: "stock" }> => ({
			kind: "stock",
			sku,
			direction: "removal",
			qty,
			createdAt: NOW,
		});

		it("PENDING: the replay completes the movement as recorded — unconditionally, once", async () => {
			await seed("SKU-H2A", 10);
			const key = idempotencyKey("k-h2a");
			await movements().compareAndSet(stockClaimId(key), null, legacyClaim("SKU-H2A", 4));

			// A watermark that would be STALE (the count is 10, not 3) — and the
			// removal still applies, because the claim it completes carried none.
			const replay = await makeStore().removeStock("SKU-H2A", 4, key, { expectedOnHand: 3 });
			expect(replay).toEqual({ ok: true, onHand: 6 });
			expect(await onHand("SKU-H2A")).toBe(6);
			expect((await movements().get(stockClaimId(key)))?.applied?.result).toEqual(replay);

			// And it stays one movement: completing the pending claim WAS the
			// movement (no flag); this is its replay.
			expect(await makeStore().removeStock("SKU-H2A", 4, key, { expectedOnHand: 3 })).toEqual({
				...replay,
				replayed: true,
			});
			expect(await onHand("SKU-H2A")).toBe(6);
		});

		it("APPLIED: the replay echoes the recorded answer and moves nothing", async () => {
			await seed("SKU-H2B", 6);
			const key = idempotencyKey("k-h2b");
			await movements().compareAndSet(stockClaimId(key), null, {
				...legacyClaim("SKU-H2B", 4),
				applied: { result: { ok: true, onHand: 6 }, appliedAt: NOW },
			});

			expect(await makeStore().removeStock("SKU-H2B", 4, key, { expectedOnHand: 6 })).toEqual({
				ok: true,
				onHand: 6,
				replayed: true,
			});
			expect(await onHand("SKU-H2B")).toBe(6);
		});

		it("a PINNED claim left pending by a crash is judged on its RECORDED watermark when replayed", async () => {
			// Window (a) for a watermarked removal: the claim landed, the inventory
			// compare-and-set never ran, and a sale moved the count meanwhile. The
			// replay must not apply against a count the operator never saw.
			await seed("SKU-H2C", 10);
			const key = idempotencyKey("k-h2c");
			await movements().compareAndSet(stockClaimId(key), null, {
				...legacyClaim("SKU-H2C", 4),
				expectedOnHand: 10,
			});
			expect((await makeStore().reserve("SKU-H2C", 2, idempotencyKey("k-h2c-sale"))).ok).toBe(true);

			const replay = await makeStore().removeStock("SKU-H2C", 4, key, { expectedOnHand: 10 });
			expect(replay).toEqual({ ok: false, reason: "STALE_ON_HAND", onHand: 8 });
			expect(await onHand("SKU-H2C")).toBe(8);
		});
	});

	// -- (g) a partial batch across N SKUs -------------------------------------

	describe("(g) a partial commitMany / adoptMany across 3 SKUs", () => {
		const SKUS = ["SKU-G1", "SKU-G2", "SKU-G3"] as const;
		const KEYS = ["k-g1", "k-g2", "k-g3"] as const;

		/** Three SKUs, one 2-unit hold on each, deadlines stamped for adoption. */
		const seedThree = async (): Promise<string[]> => {
			const store = makeStore();
			const ids: string[] = [];
			for (const [i, sku] of SKUS.entries()) {
				await seed(sku, 10);
				const key = KEYS[i];
				if (key === undefined) throw new Error("missing key");
				const reserved = await store.reserve(sku, 2, idempotencyKey(key));
				if (!reserved.ok) throw new Error(`the seed reserve for ${sku} must succeed`);
				await stampDeadline(sku, key, "2026-07-10T00:15:00.000Z");
				ids.push(reserved.reservationId);
			}
			return ids;
		};

		it("commitMany: the first SKU commits, the rest stay held, and any replayer completes it exactly once", async () => {
			const ids = await seedThree();
			const [id1, id2, id3] = ids;
			if (id1 === undefined || id2 === undefined || id3 === undefined) {
				throw new Error("three reservations are required");
			}

			// The prune for the SECOND sku throws; the batch is applied per SKU, so the
			// first is already durable and the third is never reached.
			const crash = failCall(raw(INVENTORY_COLLECTION), onId(SKUS[1], isUpdateWrite), {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).commitMany(ids),
			).rejects.toThrow(InjectedCrashError);

			// SKU 1 fully committed; SKU 2 still held; SKU 3 untouched.
			expect(await holdCount(SKUS[0])).toBe(0);
			expect(await onHand(SKUS[0])).toBe(8);
			expect(await holdCount(SKUS[1])).toBe(1);
			expect((await reverseIndex().get(id2))?.terminalState).toBeUndefined();
			expect(await holdCount(SKUS[2])).toBe(1);
			expect((await reverseIndex().get(id3))?.terminalState).toBeUndefined();

			// The interrupted decision left the reserve answer and held stock intact.
			const store = makeStore();
			expect(await store.reserve(SKUS[1], 2, idempotencyKey(KEYS[1]))).toEqual({
				ok: true,
				reservationId: id2,
			});
			expect(await onHand(SKUS[1])).toBe(8);
			expect(await holdCount(SKUS[1])).toBe(1);

			// A REPLAY of the same batch: every already-committed id is a no-op, and the
			// unreached SKU is finished.
			expect(await store.commitMany(ids)).toEqual({ lost: [] });
			expect(await holdCount(SKUS[2])).toBe(0);
			expect(await onHand(SKUS[2])).toBe(8);
			expect(await holdCount(SKUS[1])).toBe(0);
			await expect(store.commit(id2)).resolves.toBeUndefined();

			// No units were returned anywhere: a committed hold consumes them, and
			// nothing was released twice.
			for (const sku of SKUS) {
				expect(await onHand(sku)).toBe(8);
				expect(await holdCount(sku)).toBe(0);
			}
		});

		it("adoptMany: the first SKU is adopted, and the replay adopts the rest with the adopted one idempotent", async () => {
			const ids = await seedThree();
			const input = {
				reservationIds: ids,
				orderId: "ord-g",
				holdExpiresAt: "2026-07-10T00:30:00.000Z",
				now: "2026-07-10T00:05:00.000Z",
			};

			const crash = failCall(raw(INVENTORY_COLLECTION), onId(SKUS[1], isUpdateWrite), {
				mode: "instead",
			});
			await expect(
				storeWith(INVENTORY_COLLECTION, crash.collection).adoptMany(input),
			).rejects.toThrow(InjectedCrashError);

			expect((await holdsOf(SKUS[0]))[KEYS[0]]?.state).toBe("adopted");
			expect((await holdsOf(SKUS[1]))[KEYS[1]]?.state).toBe("held");
			expect((await holdsOf(SKUS[2]))[KEYS[2]]?.state).toBe("held");

			// The replay completes the set; the already-adopted hold resolves `ok`
			// without being re-flipped, and no unit moves for any of it.
			const store = makeStore();
			const replayed = await store.adoptMany(input);
			expect(replayed.adopted.toSorted()).toEqual(ids.toSorted());
			expect(replayed.lost).toEqual([]);
			for (const [i, sku] of SKUS.entries()) {
				const key = KEYS[i];
				if (key === undefined) throw new Error("missing key");
				const hold = (await holdsOf(sku))[key];
				expect(hold?.state).toBe("adopted");
				expect(hold?.orderId).toBe("ord-g");
				expect(hold?.qty).toBe(2);
				expect(await onHand(sku)).toBe(8);
			}

			// And the batch that follows an adoption commits all three, once.
			expect(await store.commitMany(ids)).toEqual({ lost: [] });
			for (const sku of SKUS) {
				expect(await holdCount(sku)).toBe(0);
				expect(await onHand(sku)).toBe(8);
			}
		});
	});
});

// -- the contention budget (R2) -------------------------------------------------

/**
 * The permanent contention budget, measured on the real race.
 *
 * Postgres only, for the reason the race suite gives: better-sqlite3 serializes
 * writers in one process, so no compare-and-set can ever lose there and the depth
 * would always read 1.
 */
describe.skipIf(!PG_ENABLED)("inventory compare-and-set contention budget [postgres]", () => {
	let storage: StorageAccess;
	let close: (() => Promise<void>) | undefined;
	/** The pool the racers got, for the contention asserts' message. */
	let poolSize = 0;

	beforeAll(async () => {
		// Capped at 52 connections: one per racer, plus spare, for the M=5/N=50 shape
		// the budget is SET from, so every one of its writers really contends. The
		// harsher M=1/N=100 shape queues about half its callers for a connection rather
		// than racing — which can only make that shape's depth an UNDER-estimate, and it
		// is already the shallower of the two, so the budget does not rest on it.
		// Sized to what the shared server has free (parallel `test:pg` suites hold
		// connections too) and reserved up front: a 96-connection pool on a 100-connection
		// server failed with "too many clients" mid-race. If the server refuses,
		// shrink and retry. A smaller pool only queues the last racers, which
		// under-estimates depth (see above), never over-estimates it.
		let size = await pgConnectionsAvailable(52);
		let db: Awaited<ReturnType<typeof makePgStorage>> | undefined;
		for (let tries = 0; db === undefined; tries++) {
			try {
				db = await makePgStorage(INVENTORY_LAYOUT, size, { reserveConnections: true });
			} catch (err) {
				if (tries >= 8) throw err;
				size = Math.max(16, Math.floor(size * 0.7));
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		}
		storage = db.storage;
		close = db.close;
		poolSize = size;
	}, 180_000);

	afterAll(async () => {
		await close?.();
	});

	/**
	 * Run `racers` single-unit reserves against `units` on a fresh sku, `loops`
	 * times, and return the deepest compare-and-set depth any caller spent.
	 */
	const burst = async (
		label: string,
		units: number,
		racers: number,
		loops: number,
	): Promise<number> => {
		const inventory = collectionOf<InventoryDoc>(storage, INVENTORY_COLLECTION);
		let maxAttempts = 0;
		const store = new EmdashInventoryStore({
			storage,
			idGen: uuidIdGen,
			clock: new FixedClock(new Date(NOW)),
			onCasAttempts: (_operation, attempts) => {
				if (attempts > maxAttempts) maxAttempts = attempts;
			},
		});

		for (let loop = 0; loop < loops; loop++) {
			const sku = `SKU-BUDGET-${label}-${String(loop)}`;
			await inventory.compareAndSet(sku, null, newInventoryDoc(sku, units));
			const settled = await Promise.all(
				Array.from({ length: racers }, (_unused, i) =>
					settleOne(
						store.reserve(sku, 1, idempotencyKey(`b-${label}-${String(loop)}-${String(i)}`)),
					),
				),
			);
			let winners = 0;
			for (const result of settled) {
				// A contention failure is legal under the budget only if it never
				// happens — which is exactly what the budget assertion below pins.
				if (isStorageContentionError(result)) continue;
				if (result instanceof Error) throw result;
				const reserve = result as ReserveResult;
				if (reserve.ok) winners++;
				else expect(reserve.reason).toBe("OUT_OF_STOCK");
			}
			expect(winners, `${label} loop ${String(loop)}: winners`).toBe(Math.min(units, racers));
			expect(await inventory.get(sku).then((doc) => doc?.onHand)).toBe(Math.max(0, units - racers));
		}
		return maxAttempts;
	};

	it(`the flash-sale shape (5 units, 50 racers, 20 loops) stays within the budget of ${String(CAS_ATTEMPT_BUDGET)}`, async () => {
		const maxAttempts = await burst("m5n50", 5, 50, 20);
		console.info(
			`[contention-budget] shape=M5/N50 loops=20 maxCasAttempts=${String(maxAttempts)} ` +
				`budget=${String(CAS_ATTEMPT_BUDGET)} ceiling=${String(CAS_MAX_ATTEMPTS)}`,
		);
		expect(maxAttempts).toBeLessThanOrEqual(CAS_ATTEMPT_BUDGET);
		// And the racers really raced (#478, from #464): a pool squeezed by a busy
		// server queues them one by one, every write wins first time, and a depth
		// of 1 would pass the budget without measuring anything.
		expect(maxAttempts, `pool=${String(poolSize)}: racers did not contend`).toBeGreaterThanOrEqual(
			2,
		);
	}, 300_000);

	it("the harsher shape (1 unit, 100 racers) stays within the budget, and is no deeper", async () => {
		const maxAttempts = await burst("m1n100", 1, 100, 1);
		console.info(
			`[contention-budget] shape=M1/N100 loops=1 maxCasAttempts=${String(maxAttempts)} ` +
				`budget=${String(CAS_ATTEMPT_BUDGET)} ceiling=${String(CAS_MAX_ATTEMPTS)}`,
		);
		expect(maxAttempts).toBeLessThanOrEqual(CAS_ATTEMPT_BUDGET);
		// And it is NO DEEPER than the smaller crowd's shape, asserted rather than
		// merely claimed: the depth tracks the UNITS, not the crowd — only one write
		// can succeed before every other caller reads `onHand: 0` and decides cleanly
		// with no write at all — so ten times the crowd must not move the number.
		expect(maxAttempts).toBeLessThanOrEqual(6);
		// No `>= 2` floor here (#489): one burst of 1 unit can legitimately show a depth
		// of 1, so a floor would flake. The "racers really raced" check lives in the
		// 20-loop M5/N50 test above.
	}, 300_000);
});
