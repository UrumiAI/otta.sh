/**
 * Holds nobody was sold, on real storage: how their units come back when the work
 * that should return them is itself interrupted.
 *
 * Two ways lead to such a hold, and each has exactly one way back:
 *
 * - **A refused reserve with a late hold.** Two callers finish one reserve. One is
 *   told `OUT_OF_STOCK` and records it; a restock lets the other debit the stock
 *   anyway. The rollback (`#undoRejectedHold`) returns the units.
 * - **An add retried after it expired.** The add stopped before its debit, the sweep
 *   retired it, and the retry debits the stock for a line that can no longer exist.
 *   `upsertLine` refuses the attach and returns the units.
 *
 * Where a case says "stopped after N calls", there is one for every N from none to the
 * whole sequence, so no seam is left out by not being named. The last one completes,
 * which also pins how many calls the sequence makes.
 */
import {
	type AddLineResult,
	addLine,
	cartMutationKey,
	createCart,
	currency,
	expireHolds,
	getCart,
	HoldExpiredError,
	idempotencyKey,
	sku,
} from "@urumi.ai/otta-domain";
import { describe, expect, it } from "vitest";
import {
	CARTS_COLLECTION,
	collectionOf,
	INVENTORY_COLLECTION,
	normalizeInventoryDoc,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	type CartDoc,
	type HoldEntry,
	type InventoryDoc,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
	type StorageAccess,
} from "../src/index.js";
import { type CartHarness, makeCartHarness } from "./cart-harness.js";
import {
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	nthCall,
	onId,
	parkCall,
	parkRead,
	stoppingStorage,
	withCollection,
} from "./helpers/fault-injection.js";

const USD = currency("USD");
const PAST_TTL_MS = 16 * 60 * 1000;
const SHELF = 5;
const QTY = 2;
/** Storage calls each sequence makes, measured: the stop points run up to these. */
const ROLLBACK_CALLS = 6;
const EXPIRY_CALLS = 14;
const FIRST_RETRY_CALLS = 22;
const LATER_RETRY_CALLS = 10;
/** The sweep's estimate for one hold (`LEG_QUERY_COSTS["expire-holds"].unit`). */
const SWEEP_UNIT = 14;

const stopPoints = (calls: number): number[] => Array.from({ length: calls + 1 }, (_, n) => n);

const OUT_OF_STOCK = { ok: false, reason: "OUT_OF_STOCK" };
const HOLD_EXPIRED = { ok: false, reason: "HOLD_EXPIRED" };

/** An add that has claimed its key in a cart, and the reservation it minted. */
interface ClaimedAdd {
	readonly cartId: string;
	readonly stock: string;
	/** The key the shopper sends. */
	readonly requestKey: ReturnType<typeof idempotencyKey>;
	/** The same key scoped to the cart: the one the stores see. */
	readonly key: ReturnType<typeof cartMutationKey>;
	readonly reservationId: string;
}

/** What a SKU holds: units on the shelf, and holds of any owner. */
interface Stock {
	readonly onHand: number;
	readonly holds: number;
}

/** Every unit back on the shelf and no hold left. */
const ALL_RETURNED: Stock = { onHand: SHELF, holds: 0 };

/** Assert the work died on the injected crash rather than on a real fault. */
const crashed = (call: Promise<unknown>) => expect(call).rejects.toBeInstanceOf(InjectedCrashError);

/** Wait for a parked call, or fail at once if the work finished without making it. */
async function reached(arrived: Promise<void>, work: Promise<unknown>): Promise<void> {
	await Promise.race([
		arrived,
		work.then(() => {
			throw new Error("the work finished without reaching the parked call");
		}),
	]);
}

/** A harness over `storage` whose clock agrees with `h`'s. */
function peerOf(h: CartHarness, storage: StorageAccess): CartHarness {
	const peer = makeCartHarness(storage);
	peer.advance(h.clock.now().getTime() - peer.clock.now().getTime());
	return peer;
}

export function interruptedHoldRecoveryCases(bound: { readonly storage: StorageAccess }): void {
	const inventory = () => collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION);
	const index = () =>
		collectionOf<ReservationIndexDoc>(bound.storage, RESERVATION_INDEX_COLLECTION);
	const keys = () => collectionOf<ReservationKeyDoc>(bound.storage, RESERVATION_KEYS_COLLECTION);
	const carts = () => collectionOf<CartDoc>(bound.storage, CARTS_COLLECTION);

	async function holdsOf(stock: string): Promise<Record<string, HoldEntry>> {
		const doc = await inventory().get(stock);
		if (doc === null) throw new Error(`no inventory document for ${stock}`);
		return normalizeInventoryDoc(doc).holds;
	}
	const stockOf = async (stock: string): Promise<Stock> => ({
		onHand: (await inventory().get(stock))?.onHand ?? -1,
		holds: Object.keys(await holdsOf(stock)).length,
	});

	/**
	 * Run `work` for `stop` of its `total` calls and then let it die; at `total` it
	 * completes. Fails if the sequence turns out longer or shorter than that.
	 */
	async function stopAfter(
		h: CartHarness,
		stop: number,
		total: number,
		work: (h: CartHarness) => Promise<unknown>,
	): Promise<void> {
		const stopping = stoppingStorage(bound.storage, stop);
		const running = work(peerOf(h, stopping.storage));
		if (stop < total) await crashed(running);
		else await running;
		expect(stopping.calls()).toBe(stop);
	}

	/** Run `work` to the end and answer how many storage calls it made. */
	async function callsOf(
		h: CartHarness,
		work: (h: CartHarness) => Promise<unknown>,
	): Promise<number> {
		const counting = stoppingStorage(bound.storage);
		await work(peerOf(h, counting.storage));
		return counting.calls();
	}

	/** An add whose process died before its stock debit: claimed, nothing taken. */
	async function stoppedBeforeDebit(h: CartHarness, stock: string): Promise<ClaimedAdd> {
		await h.seedStock(stock, SHELF);
		const cartId = await createCart(h.deps, USD);
		const requestKey = idempotencyKey("add");
		const key = cartMutationKey(cartId, requestKey);
		const crash = failCall(inventory(), onId(stock, isUpdateWrite), { mode: "instead" });
		const writer = makeCartHarness(
			withCollection(bound.storage, INVENTORY_COLLECTION, crash.collection),
		);
		await crashed(addLine(writer.deps, cartId, sku(stock), null, QTY, requestKey));
		const claim = await keys().get(key);
		if (claim?.state !== "claimed") throw new Error("the add must have claimed its reserve");
		expect(await stockOf(stock)).toEqual(ALL_RETURNED);
		return { cartId, stock, requestKey, key, reservationId: claim.reservationId };
	}

	const retry = (h: CartHarness, add: ClaimedAdd): Promise<AddLineResult> =>
		addLine(h.deps, add.cartId, sku(add.stock), null, QTY, add.requestKey);

	/** The sweep's own call on one hold, at a time the add's TTL has passed. */
	const expire = (h: CartHarness, add: ClaimedAdd): Promise<boolean> => {
		const now = new Date(h.clock.now().getTime() + PAST_TTL_MS).toISOString();
		return h.store.expireHold(add.reservationId, now, now);
	};

	describe("a refused reserve whose late hold took stock", () => {
		/**
		 * Produced by the real race. One caller finds the shelf empty and stops at its
		 * refusal; stock returns and a second caller debits it; the refusal lands first,
		 * so it is the key's answer. Both processes die there.
		 */
		async function refusedWithLateHold(h: CartHarness, stock: string): Promise<ClaimedAdd> {
			const add = await stoppedBeforeDebit(h, stock);
			await h.inventory.removeStock(stock, SHELF, idempotencyKey(`empty-${stock}`));
			const refusal = parkCall(
				failCall(keys(), onId(add.key, isUpdateWrite), { mode: "after" }).collection,
				onId(add.key, isUpdateWrite),
			);
			const refused = makeCartHarness(
				withCollection(bound.storage, RESERVATION_KEYS_COLLECTION, refusal.collection),
			).inventory.reserve(stock, QTY, add.key);
			const refusedCrash = crashed(refused);
			await refusal.arrived;
			await h.inventory.restock(stock, SHELF, idempotencyKey(`refill-${stock}`));
			const debit = failCall(inventory(), onId(stock, isUpdateWrite), { mode: "after" });
			await crashed(
				makeCartHarness(
					withCollection(bound.storage, INVENTORY_COLLECTION, debit.collection),
				).inventory.reserve(stock, QTY, add.key),
			);
			refusal.release();
			await refusedCrash;

			expect(await keys().get(add.key)).toMatchObject({ state: "terminal", result: OUT_OF_STOCK });
			expect((await index().get(add.reservationId))?.terminalState).toBeUndefined();
			expect(await stockOf(stock)).toEqual({
				onHand: SHELF - QTY,
				holds: 1,
			});
			return add;
		}

		/** Later sweeps and retries of the key change nothing and give nothing back twice. */
		async function expectSettled(h: CartHarness, add: ClaimedAdd): Promise<void> {
			expect(await expireHolds(h.deps)).toBe(0);
			expect(await h.inventory.reserve(add.stock, QTY, add.key)).toEqual(OUT_OF_STOCK);
			expect(await h.inventory.releaseHeld(add.reservationId)).toBe(false);
			expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
		}

		it("a rollback stopped between its two writes is finished by expiry, with no retry of the reserve", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await refusedWithLateHold(h, "SKU-1");
			// The first durable write of the rollback lands, whichever document it is on.
			const stock = failCall(inventory(), onId(add.stock, isUpdateWrite), { mode: "after" });
			const record = failCall(index(), onId(add.reservationId, isUpdateWrite), { mode: "after" });
			const rollback = makeCartHarness(
				withCollection(
					withCollection(bound.storage, INVENTORY_COLLECTION, stock.collection),
					RESERVATION_INDEX_COLLECTION,
					record.collection,
				),
			).inventory;
			await crashed(rollback.reserve(add.stock, QTY, add.key));
			expect(stock.failed() + record.failed()).toBe(1);

			h.advance(PAST_TTL_MS);
			await expireHolds(h.deps);
			expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
			await expectSettled(h, add);
		});

		it.each(stopPoints(ROLLBACK_CALLS))(
			"a reserve stopped after %i calls of its rollback is finished by expiry alone",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await refusedWithLateHold(h, "SKU-1");
				await stopAfter(h, stop, ROLLBACK_CALLS, (worker) =>
					worker.inventory.reserve(add.stock, QTY, add.key),
				);
				h.advance(PAST_TTL_MS);
				await expireHolds(h.deps);
				expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
				await expectSettled(h, add);
			},
		);

		it.each(stopPoints(EXPIRY_CALLS))(
			"an expiry stopped after %i calls is finished by the next one",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await refusedWithLateHold(h, "SKU-1");
				await stopAfter(h, stop, EXPIRY_CALLS, (worker) => expire(worker, add));
				const used = await callsOf(h, (sweep) => expire(sweep, add));
				// Read before anything retries the key, which would repair a leftover hold.
				expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
				expect(used).toBeLessThanOrEqual(SWEEP_UNIT);
				await expectSettled(h, add);
			},
		);

		it.each(["an expiry", "a retry"] as const)(
			"units come back once when %s finishes a rollback another caller has started",
			async (peer) => {
				const h = makeCartHarness(bound.storage);
				const add = await refusedWithLateHold(h, "SKU-1");
				const wait = parkCall(inventory(), onId(add.stock, isUpdateWrite));
				const slow = makeCartHarness(
					withCollection(bound.storage, INVENTORY_COLLECTION, wait.collection),
				).inventory.reserve(add.stock, QTY, add.key);
				try {
					await reached(wait.arrived, slow);
					if (peer === "an expiry") await expire(h, add);
					else expect(await h.inventory.reserve(add.stock, QTY, add.key)).toEqual(OUT_OF_STOCK);
					expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
				} finally {
					wait.release();
				}
				expect(await slow).toEqual(OUT_OF_STOCK);
				await expire(h, add);
				await expectSettled(h, add);
			},
		);

		it("leaves other holds on the SKU alone", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await refusedWithLateHold(h, "SKU-1");
			const other = await h.inventory.reserve(add.stock, 1, idempotencyKey("other"));
			if (!other.ok) throw new Error("the other reserve must succeed");
			await expire(h, add);
			expect(await holdsOf(add.stock)).toMatchObject({
				other: { reservationId: other.reservationId, qty: 1, state: "held" },
			});
			expect(await stockOf(add.stock)).toMatchObject({ onHand: SHELF - 1, holds: 1 });
		});

		// Before this release a caller that debited after a refusal was told it had the
		// units, so an order can own a hold whose reserve key says OUT_OF_STOCK.
		it("a retry of the refused key never takes an order's hold", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await refusedWithLateHold(h, "SKU-1");
			const now = h.clock.now().toISOString();
			const later = new Date(h.clock.now().getTime() + PAST_TTL_MS).toISOString();
			expect(await h.inventory.stampHoldDeadline(add.reservationId, later)).toBe(true);
			expect(
				await h.inventory.adopt({
					reservationId: add.reservationId,
					orderId: "order-1",
					now,
					holdExpiresAt: later,
				}),
			).toEqual({ ok: true });

			expect(await h.inventory.reserve(add.stock, QTY, add.key)).toEqual(OUT_OF_STOCK);
			expect(await expire(h, add)).toBe(false);
			expect((await holdsOf(add.stock))[add.key]).toMatchObject({
				state: "adopted",
				orderId: "order-1",
			});
			// The order can still settle it.
			expect(await h.inventory.commitMany([add.reservationId])).toEqual({ lost: [] });
			expect(await stockOf(add.stock)).toMatchObject({ onHand: SHELF - QTY, holds: 0 });
		});

		it("an adoption that lands during the rollback keeps the units", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await refusedWithLateHold(h, "SKU-1");
			const later = new Date(h.clock.now().getTime() + PAST_TTL_MS).toISOString();
			expect(await h.inventory.stampHoldDeadline(add.reservationId, later)).toBe(true);
			const wait = parkCall(inventory(), onId(add.stock, isUpdateWrite));
			const slow = makeCartHarness(
				withCollection(bound.storage, INVENTORY_COLLECTION, wait.collection),
			).inventory.reserve(add.stock, QTY, add.key);
			let adopted: unknown;
			try {
				await reached(wait.arrived, slow);
				adopted = await h.inventory.adopt({
					reservationId: add.reservationId,
					orderId: "order-1",
					now: h.clock.now().toISOString(),
					holdExpiresAt: later,
				});
			} finally {
				wait.release();
			}
			expect(await slow).toEqual(OUT_OF_STOCK);
			expect(adopted).toEqual({ ok: true });
			expect((await holdsOf(add.stock))[add.key]).toMatchObject({ state: "adopted" });
			expect(await stockOf(add.stock)).toMatchObject({ onHand: SHELF - QTY, holds: 1 });
		});

		it("a retry of the refused key never returns units already committed", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await refusedWithLateHold(h, "SKU-1");
			const current = await index().getVersioned(add.reservationId);
			if (current === null) throw new Error("the reservation must be indexed");
			// An older release recorded a commit here before it removed the hold.
			await index().compareAndSet(add.reservationId, current.revision, {
				...current.value,
				terminalState: "committed",
			});
			expect(await h.inventory.reserve(add.stock, QTY, add.key)).toEqual(OUT_OF_STOCK);
			expect(await stockOf(add.stock)).toMatchObject({ onHand: SHELF - QTY });
			expect((await index().get(add.reservationId))?.terminalState).toBe("committed");
		});
	});

	describe("an add retried after it expired", () => {
		/** Stopped before its debit, then retired by the sweep with nothing to return. */
		async function expired(h: CartHarness, stock: string): Promise<ClaimedAdd> {
			const add = await stoppedBeforeDebit(h, stock);
			h.advance(PAST_TTL_MS);
			expect(await expireHolds(h.deps)).toBe(1);
			expect((await h.store.recordedMutation(add.key))?.abandoned).toBe(true);
			expect(await stockOf(stock)).toEqual(ALL_RETURNED);
			return add;
		}

		/** The refusal, every unit back, no line, and nothing left for the sweep. */
		async function expectRefusedAndReturned(h: CartHarness, add: ClaimedAdd): Promise<void> {
			expect(await retry(h, add)).toEqual(HOLD_EXPIRED);
			expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
			expect((await getCart(h.deps, add.cartId))?.lines).toEqual([]);
			expect((await index().get(add.reservationId))?.terminalState).toBe("released");
			h.advance(PAST_TTL_MS);
			expect(await expireHolds(h.deps)).toBe(0);
			expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
		}

		it("answers HOLD_EXPIRED every time and keeps no stock", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await expired(h, "SKU-1");
			await expectRefusedAndReturned(h, add);
			await expectRefusedAndReturned(h, add);
			// The shopper's next step, a fresh key, finds the whole shelf.
			const fresh = await addLine(
				h.deps,
				add.cartId,
				sku(add.stock),
				null,
				SHELF,
				idempotencyKey("fresh"),
			);
			expect(fresh.ok).toBe(true);
		});

		it.each(stopPoints(FIRST_RETRY_CALLS))(
			"a retry stopped after %i calls is finished by the next retry",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await expired(h, "SKU-1");
				await stopAfter(h, stop, FIRST_RETRY_CALLS, (worker) => retry(worker, add));
				const used = await callsOf(h, async (shopper) => {
					expect(await retry(shopper, add)).toEqual(HOLD_EXPIRED);
				});
				expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
				expect(used).toBeLessThanOrEqual(FIRST_RETRY_CALLS);
				// Once the units are back, every further retry costs the same.
				expect(await callsOf(h, (shopper) => retry(shopper, add))).toBe(LATER_RETRY_CALLS);
				await expectRefusedAndReturned(h, add);
			},
		);

		it("the first attempt, waking after the expiry, returns what it takes", async () => {
			const h = makeCartHarness(bound.storage);
			await h.seedStock("SKU-1", SHELF);
			const cartId = await createCart(h.deps, USD);
			const requestKey = idempotencyKey("add");
			const wait = parkCall(inventory(), onId("SKU-1", isUpdateWrite));
			const slow = addLine(
				makeCartHarness(withCollection(bound.storage, INVENTORY_COLLECTION, wait.collection)).deps,
				cartId,
				sku("SKU-1"),
				null,
				QTY,
				requestKey,
			);
			try {
				await reached(wait.arrived, slow);
				h.advance(PAST_TTL_MS);
				expect(await expireHolds(h.deps)).toBe(1);
			} finally {
				wait.release();
			}
			expect(await slow).toEqual(HOLD_EXPIRED);
			expect(await stockOf("SKU-1")).toEqual(ALL_RETURNED);
		});

		/**
		 * The expiry holds its token but has not finished. Its completion deletes any
		 * line it finds for the reservation, so a line attached now would vanish and, if
		 * the release had already run, take the units with it.
		 */
		it.each(["before its release", "before its completion"] as const)(
			"a retry that overlaps an expiry parked %s attaches no line and keeps no stock",
			async (where) => {
				const h = makeCartHarness(bound.storage);
				const add = await stoppedBeforeDebit(h, "SKU-1");
				h.advance(PAST_TTL_MS);
				const wait =
					where === "before its release"
						? parkRead(
								index(),
								nthCall(
									3,
									onId(add.reservationId, (call) => call.method === "get"),
								),
							)
						: parkCall(carts(), nthCall(2, onId(add.cartId, isUpdateWrite)));
				const sweeping = makeCartHarness(
					withCollection(
						bound.storage,
						where === "before its release" ? RESERVATION_INDEX_COLLECTION : CARTS_COLLECTION,
						wait.collection,
					),
				);
				const parked = expire(sweeping, add);
				let answer: AddLineResult | undefined;
				try {
					await reached(wait.arrived, parked);
					expect(
						(await carts().get(add.cartId))?.mutations[add.key]?.expiring?.token,
					).toBeDefined();
					answer = await retry(h, add);
				} finally {
					wait.release();
				}
				expect(await parked).toBe(true); // the expiry is still counted once
				expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
				expect(answer).toEqual(HOLD_EXPIRED);
				await expectRefusedAndReturned(h, add);
			},
		);

		it("a retry that dies holding stock under an unfinished expiry is cleaned up by the sweep", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await stoppedBeforeDebit(h, "SKU-1");
			h.advance(PAST_TTL_MS);
			const token = failCall(carts(), onId(add.cartId, isUpdateWrite), { mode: "after" });
			await crashed(
				expire(
					makeCartHarness(withCollection(bound.storage, CARTS_COLLECTION, token.collection)),
					add,
				),
			);
			const debit = failCall(inventory(), onId(add.stock, isUpdateWrite), { mode: "after" });
			await crashed(
				retry(
					makeCartHarness(withCollection(bound.storage, INVENTORY_COLLECTION, debit.collection)),
					add,
				),
			);
			expect(await stockOf(add.stock)).toMatchObject({ onHand: SHELF - QTY, holds: 1 });

			await expireHolds(h.deps);
			expect(await stockOf(add.stock)).toEqual(ALL_RETURNED);
			await expectRefusedAndReturned(h, add);
		});

		it("a release that fails is reported, not answered HOLD_EXPIRED, so the same key is sent again", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await expired(h, "SKU-1");
			// The debit is the first stock write, the release the second.
			const release = failCall(inventory(), nthCall(2, onId(add.stock, isUpdateWrite)), {
				mode: "instead",
			});
			await crashed(
				retry(
					makeCartHarness(withCollection(bound.storage, INVENTORY_COLLECTION, release.collection)),
					add,
				),
			);
			expect(release.failed()).toBe(1);
			await expectRefusedAndReturned(h, add);
		});

		it.each(["adopted", "committed", "another add's"] as const)(
			"refusing the attach never frees a hold that is %s",
			async (owner) => {
				const h = makeCartHarness(bound.storage);
				await h.seedStock("SKU-1", SHELF);
				const cartId = await createCart(h.deps, USD);
				const key = cartMutationKey(cartId, idempotencyKey("add"));
				const holdKey = owner === "another add's" ? idempotencyKey("other") : key;
				const later = new Date(h.clock.now().getTime() + PAST_TTL_MS).toISOString();
				await h.store.claimMutation({ key, cartId, kind: "add" });
				const hold = await h.inventory.reserve("SKU-1", QTY, holdKey);
				if (!hold.ok) throw new Error("the reserve must succeed");
				if (owner === "adopted") {
					await h.inventory.stampHoldDeadline(hold.reservationId, later);
					expect(
						await h.inventory.adopt({
							reservationId: hold.reservationId,
							orderId: "order-1",
							now: h.clock.now().toISOString(),
							holdExpiresAt: later,
						}),
					).toEqual({ ok: true });
				} else if (owner === "committed") {
					await h.inventory.commit(hold.reservationId);
				}
				await h.store.abandonClaim(cartId, key);
				const before = await inventory().get("SKU-1");

				await expect(
					h.store.upsertLine({
						cartId,
						sku: "SKU-1",
						productId: null,
						qty: QTY,
						reservationId: hold.reservationId,
						expiresAt: later,
						key,
					}),
				).rejects.toBeInstanceOf(HoldExpiredError);
				expect(await inventory().get("SKU-1")).toEqual(before);
				expect(before?.onHand).toBe(SHELF - QTY);
			},
		);
	});
}
