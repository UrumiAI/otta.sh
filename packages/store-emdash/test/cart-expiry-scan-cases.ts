/**
 * How cart expiry finds every hold it owes, on real storage.
 *
 * - **An add stopped before its reservation is indexed.** The index is written before
 *   the stock debit, so "no index" means "nothing taken yet", never "no longer live". A
 *   sweep that dropped the claim there would never see the stock a later retry takes.
 * - **An add that waited a day.** With nothing taken it is forgotten, so these adds
 *   cannot pile up ahead of live holds. Whatever its shopper does next, every unit a
 *   retry takes is on a line or comes back, once.
 * - **The bounded scan.** The cron lists a few storage calls at a time and saves where
 *   it stopped. Entries it can do nothing about must be walked past without a write,
 *   and must never keep the holds behind them waiting.
 */
import {
	addLine,
	cartMutationKey,
	createCart,
	currency,
	expireHolds,
	getCart,
	idempotencyKey,
	sku as toSku,
} from "@urumi.ai/otta-domain";
import { describe, expect, it } from "vitest";
import {
	CART_ADD_CLAIM_MAX_AGE_MS,
	CART_ADD_CLAIM_RENEW_MS,
	CARTS_COLLECTION,
	collectionOf,
	INVENTORY_COLLECTION,
	normalizeInventoryDoc,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	type CartDoc,
	type CartExpiryPosition,
	type InventoryDoc,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
	type StorageAccess,
} from "../src/index.js";
import { type CartHarness, makeCartHarness } from "./cart-harness.js";
import {
	delegatingCollection,
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	nthCall,
	onId,
	parkCall,
	stoppingStorage,
	withCollection,
} from "./helpers/fault-injection.js";

const USD = currency("USD");
const PAST_TTL_MS = 16 * 60 * 1000;
const SHELF = 5;
const QTY = 2;
/** Storage calls of one reserve, measured, and how many of them come before its index. */
const RESERVE_CALLS = 9;
const CALLS_BEFORE_INDEX = 3;
/** ... and before its stock debit, the seventh. */
const CALLS_BEFORE_DEBIT = 6;
/** Calls one listing may spend here: about what a Workers Free tick can give it. */
const LISTING_CALLS = 12;
/** More ticks than any lap here needs. */
const MAX_TICKS = 60;
/** For a case that stops one request after each of its calls: some twenty runs, on D1. */
const LOOP_TIMEOUT_MS = 180_000;

type Key = ReturnType<typeof cartMutationKey>;

interface Add {
	readonly cartId: string;
	readonly stock: string;
	readonly key: Key;
}

interface Tick {
	readonly holds: readonly string[];
	readonly won: number;
	readonly calls: number;
	readonly error?: unknown;
}

const crashed = (call: Promise<unknown>) => expect(call).rejects.toBeInstanceOf(InjectedCrashError);
const wins = (ticks: readonly Tick[]) => ticks.reduce((sum, { won }) => sum + won, 0);
const upTo = (from: number, to: number): number[] =>
	Array.from({ length: to - from + 1 }, (_, n) => from + n);

/** A harness over `storage` whose clock agrees with `h`'s. */
function peerOf(h: CartHarness, storage: StorageAccess): CartHarness {
	const peer = makeCartHarness(storage);
	peer.advance(h.clock.now().getTime() - peer.clock.now().getTime());
	return peer;
}

export function cartExpiryScanCases(bound: {
	readonly storage: StorageAccess;
	readonly db: Parameters<typeof import("emdash/db").runMigrations>[0];
}): void {
	const carts = () => collectionOf<CartDoc>(bound.storage, CARTS_COLLECTION);
	const inventory = () => collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION);
	const index = () =>
		collectionOf<ReservationIndexDoc>(bound.storage, RESERVATION_INDEX_COLLECTION);
	const keys = () => collectionOf<ReservationKeyDoc>(bound.storage, RESERVATION_KEYS_COLLECTION);

	async function stockOf(stock: string): Promise<{ onHand: number; holds: number }> {
		const doc = await inventory().get(stock);
		if (doc === null) throw new Error(`no inventory document for ${stock}`);
		return { onHand: doc.onHand, holds: Object.keys(normalizeInventoryDoc(doc).holds).length };
	}
	const RETURNED = { onHand: SHELF, holds: 0 };
	const HELD = { onHand: SHELF - QTY, holds: 1 };

	/** One tick of the cron's scan: list from `position`, expire, and say where to resume. */
	async function tick(
		h: CartHarness,
		scan: { position?: CartExpiryPosition },
		options: { limit?: number; pageSize?: number; calls?: number; storage?: StorageAccess } = {},
	): Promise<Tick> {
		const counting = stoppingStorage(options.storage ?? bound.storage);
		const allowed = options.calls ?? LISTING_CALLS;
		const now = h.clock.now().toISOString();
		const pass: {
			position?: CartExpiryPosition;
			pageSize?: number;
			afterCandidate: Map<string, CartExpiryPosition>;
			error?: unknown;
		} = { position: scan.position, pageSize: options.pageSize, afterCandidate: new Map() };
		let holds: { reservationId: string }[] = [];
		let error: unknown;
		try {
			holds = await peerOf(h, counting.storage).store.listExpired(
				now,
				now,
				{
					limit: options.limit ?? 1,
					shouldContinue: (calls = 1) => counting.calls() + calls <= allowed,
				},
				undefined,
				pass,
			);
			error = pass.error;
		} catch (err) {
			error = err;
		}
		const calls = counting.calls();
		scan.position = pass.position;
		let won = 0;
		for (const { reservationId } of holds) {
			if (await h.store.expireHold(reservationId, now, now)) won++;
			else scan.position = pass.afterCandidate.get(reservationId) ?? scan.position;
		}
		return { holds: holds.map((hold) => hold.reservationId), won, calls, error };
	}

	/** Ticks until the scan has walked every due cart once. */
	async function lap(h: CartHarness, options?: Parameters<typeof tick>[2]): Promise<Tick[]> {
		const scan: { position?: CartExpiryPosition } = {};
		const ticks: Tick[] = [];
		do {
			ticks.push(await tick(h, scan, options));
			if (ticks.length > MAX_TICKS) throw new Error("the scan never finished a lap");
		} while (scan.position !== undefined);
		return ticks;
	}

	/** Both ways holds are swept: the domain's unbounded call, and the cron's scan. */
	const SWEEPS = ["one unbounded sweep", "the bounded scan"] as const;
	const sweep = async (h: CartHarness, how: (typeof SWEEPS)[number]): Promise<void> => {
		if (how === "the bounded scan") await lap(h);
		else await expireHolds(h.deps);
	};

	/** An add that has claimed its key in a cart, over a stocked SKU. */
	async function claimedAdd(h: CartHarness, stock: string, cartId?: string): Promise<Add> {
		await h.seedStock(stock, SHELF);
		const cart = cartId ?? (await createCart(h.deps, USD));
		const key = cartMutationKey(cart, idempotencyKey(`add-${stock}`));
		await h.store.claimMutation({ key, cartId: cart, kind: "add" });
		return { cartId: cart, stock, key };
	}

	/** The same add before it has claimed anything. */
	async function unclaimedAdd(h: CartHarness, stock: string): Promise<Add> {
		await h.seedStock(stock, SHELF);
		const cartId = await createCart(h.deps, USD);
		return { cartId, stock, key: cartMutationKey(cartId, idempotencyKey(`add-${stock}`)) };
	}

	const reserve = (h: CartHarness, add: Add) => h.inventory.reserve(add.stock, QTY, add.key);

	/** The add's reserve, dead after `calls` storage calls. */
	async function reserveStoppedAfter(h: CartHarness, add: Add, calls: number): Promise<void> {
		await crashed(reserve(peerOf(h, stoppingStorage(bound.storage, calls).storage), add));
	}

	/** An add whose reserve landed and whose cart line never did. */
	async function heldAdd(h: CartHarness, stock: string, cartId?: string): Promise<Add> {
		const add = await claimedAdd(h, stock, cartId);
		expect(await reserve(h, add)).toMatchObject({ ok: true });
		return add;
	}

	async function reservationOf(add: Add): Promise<string> {
		const id = (await keys().get(add.key))?.reservationId;
		if (id === undefined || id === null) throw new Error(`no reservation for ${add.stock}`);
		return id;
	}

	describe("an add stopped before its reservation was indexed", () => {
		it("the measured reserve is the sequence these cases stop", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await claimedAdd(h, "SKU-1");
			const before = stoppingStorage(bound.storage);
			await reserve(peerOf(h, before.storage), add);
			expect(before.calls()).toBe(RESERVE_CALLS);

			const other = await claimedAdd(h, "SKU-2");
			await reserveStoppedAfter(h, other, CALLS_BEFORE_INDEX);
			expect(await index().get(await reservationOf(other))).toBeNull();
			await reserveStoppedAfter(h, other, 2);
			expect(await index().get(await reservationOf(other))).not.toBeNull();
		});

		describe.each(["active", "checked out"] as const)("in a cart that is %s", (state) => {
			describe.each(SWEEPS)("swept by %s", (how) => {
				it.each(upTo(0, CALLS_BEFORE_INDEX))(
					"stopped after %i calls: stock a later retry takes comes back with no further retry",
					async (stop) => {
						const h = makeCartHarness(bound.storage);
						const add = await claimedAdd(h, "SKU-1");
						await reserveStoppedAfter(h, add, stop);
						if (state === "checked out") {
							expect(await h.store.checkout(add.cartId, "order-1" as never)).toBe(true);
						}
						h.advance(PAST_TTL_MS);
						await sweep(h, how);
						expect((await carts().get(add.cartId))?.holdExpiresAt).not.toBeNull();

						// The retry takes the stock and dies before the cart line.
						expect(await reserve(h, add)).toMatchObject({ ok: true });
						expect(await stockOf(add.stock)).toEqual(HELD);
						await sweep(h, how);
						expect(await stockOf(add.stock)).toEqual(RETURNED);
						expect((await index().get(await reservationOf(add)))?.terminalState).toBe("released");

						// Nothing is left to sweep, and nothing comes back twice.
						expect((await carts().get(add.cartId))?.holdExpiresAt).toBeNull();
						await sweep(h, how);
						expect(await stockOf(add.stock)).toEqual(RETURNED);
						expect((await getCart(h.deps, add.cartId))?.lines).toEqual([]);
					},
				);

				it.each(upTo(0, RESERVE_CALLS))(
					"a later retry stopped after %i calls leaves no stock taken after the next sweep",
					async (stop) => {
						const h = makeCartHarness(bound.storage);
						const add = await claimedAdd(h, "SKU-1");
						await reserveStoppedAfter(h, add, CALLS_BEFORE_INDEX);
						if (state === "checked out") {
							expect(await h.store.checkout(add.cartId, "order-1" as never)).toBe(true);
						}
						h.advance(PAST_TTL_MS);
						await sweep(h, how);
						const late = stoppingStorage(bound.storage, stop);
						await reserve(peerOf(h, late.storage), add).catch((err: unknown) => {
							if (!(err instanceof InjectedCrashError)) throw err;
						});
						await sweep(h, how);
						expect(await stockOf(add.stock)).toEqual(RETURNED);
					},
				);
			});
		});

		it("the bounded scan still finds a debit that was in flight while it ran", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await claimedAdd(h, "SKU-1");
			const wait = parkCall(inventory(), onId(add.stock, isUpdateWrite));
			const slow = reserve(
				peerOf(h, withCollection(bound.storage, INVENTORY_COLLECTION, wait.collection)),
				add,
			);
			try {
				await wait.arrived;
				h.advance(PAST_TTL_MS);
				expect(wins(await lap(h))).toBe(0);
			} finally {
				wait.release();
			}
			// The writer finishes its debit and dies before the cart line.
			expect(await slow).toMatchObject({ ok: true });
			expect(await stockOf(add.stock)).toEqual(HELD);
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf(add.stock)).toEqual(RETURNED);
		});
	});

	describe("an add that waited a day with nothing taken", () => {
		const claimOf = async (add: Add) => (await carts().get(add.cartId))?.mutations[add.key];
		/** The shopper's request again, under the same key. */
		const retry = (h: CartHarness, add: Add, request = `add-${add.stock}`) =>
			addLine(h.deps, add.cartId, toSku(add.stock), null, QTY, idempotencyKey(request));

		/** An add dead after `stop` calls of its reserve, `age` ms ago. */
		async function waitingAdd(h: CartHarness, stop: number, age: number): Promise<Add> {
			const add = await claimedAdd(h, "SKU-1");
			await reserveStoppedAfter(h, add, stop);
			h.advance(age);
			return add;
		}

		it("the debit is the call after the ones these cases stop at", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await claimedAdd(h, "SKU-1");
			await reserveStoppedAfter(h, add, CALLS_BEFORE_DEBIT);
			expect(await stockOf(add.stock)).toEqual(RETURNED);
			const other = await claimedAdd(h, "SKU-2");
			await reserveStoppedAfter(h, other, CALLS_BEFORE_DEBIT + 1);
			expect(await stockOf(other.stock)).toEqual(HELD);
		});

		describe.each(["active", "checked out"] as const)("in a cart that is %s", (state) => {
			it.each(upTo(0, CALLS_BEFORE_DEBIT))(
				"stopped after %i calls: kept until a day old, then forgotten",
				async (stop) => {
					const h = makeCartHarness(bound.storage);
					const add = await waitingAdd(h, stop, CART_ADD_CLAIM_MAX_AGE_MS - 1);
					if (state === "checked out") {
						expect(await h.store.checkout(add.cartId, "order-1" as never)).toBe(true);
					}
					const before = await carts().getVersioned(add.cartId);
					expect(wins(await lap(h))).toBe(0);
					expect(await carts().getVersioned(add.cartId)).toEqual(before);

					h.advance(1);
					expect(wins(await lap(h))).toBe(0);
					const after = await carts().get(add.cartId);
					expect(after?.mutations).toEqual({});
					expect(after?.holdExpiresAt).toBeNull();
					// Not the shopper's write, so the cart's age for the prune does not move.
					expect(after?.updatedAt).toBe(before?.value.updatedAt);
					expect(await stockOf(add.stock)).toEqual(RETURNED);
				},
			);
		});

		it.each(upTo(0, CALLS_BEFORE_DEBIT))(
			"stopped after %i calls: one unbounded sweep forgets it too",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await waitingAdd(h, stop, CART_ADD_CLAIM_MAX_AGE_MS);
				expect(await expireHolds(h.deps)).toBe(0);
				expect((await carts().get(add.cartId))?.mutations).toEqual({});
				expect((await carts().get(add.cartId))?.holdExpiresAt).toBeNull();
			},
		);

		it.each([CART_ADD_CLAIM_MAX_AGE_MS, 30 * CART_ADD_CLAIM_MAX_AGE_MS])(
			"a hold is released however old its add is (%i ms), never forgotten",
			async (age) => {
				const h = makeCartHarness(bound.storage);
				const add = await heldAdd(h, "SKU-1");
				h.advance(age);
				expect(wins(await lap(h))).toBe(1);
				expect(await stockOf(add.stock)).toEqual(RETURNED);
				expect(await claimOf(add)).toMatchObject({ abandoned: true });
			},
		);

		// Stopped at 0 the listing's stale read says "no reserve", and it is the write that
		// forgets which has to notice. Later, its read of the SKU already shows the hold.
		it.each([0, CALLS_BEFORE_DEBIT])(
			"stopped after %i calls: an add another call finished between the listing's reads is left to it",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await waitingAdd(h, stop, CART_ADD_CLAIM_MAX_AGE_MS);
				// The whole retry lands after the listing read the undebited reserve.
				const raw = keys();
				let raced = false;
				const racing = delegatingCollection(raw, {
					async get(id) {
						const read = await raw.get(id);
						if (id === add.key && !raced) {
							raced = true;
							expect(await retry(h, add)).toMatchObject({ ok: true });
						}
						return read;
					},
				});
				await lap(h, {
					storage: withCollection(bound.storage, RESERVATION_KEYS_COLLECTION, racing),
				});
				expect(raced).toBe(true);
				expect(await claimOf(add)).toMatchObject({ completed: true });
				expect(await stockOf(add.stock)).toEqual(HELD);
				h.advance(PAST_TTL_MS);
				expect(wins(await lap(h))).toBe(1);
				expect(await stockOf(add.stock)).toEqual(RETURNED);
			},
		);

		it("a retry that resumed the claim between the listing's reads keeps it", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await waitingAdd(h, 0, CART_ADD_CLAIM_MAX_AGE_MS);
			const raw = keys();
			let resumed = false;
			const racing = delegatingCollection(raw, {
				async get(id) {
					const read = await raw.get(id);
					if (id === add.key && !resumed) {
						resumed = true;
						await h.store.claimMutation({ key: add.key, cartId: add.cartId, kind: "add" });
					}
					return read;
				},
			});
			await tick(
				h,
				{},
				{
					storage: withCollection(bound.storage, RESERVATION_KEYS_COLLECTION, racing),
				},
			);
			expect(resumed).toBe(true);
			expect(await claimOf(add)).toMatchObject({ claimedAt: h.clock.now().toISOString() });
		});

		describe.each(SWEEPS)("swept by %s", (how) => {
			it.each(upTo(0, CALLS_BEFORE_DEBIT))(
				"stopped after %i calls: a later retry adds the line, and its units come back once",
				async (stop) => {
					const h = makeCartHarness(bound.storage);
					const add = await waitingAdd(h, stop, CART_ADD_CLAIM_MAX_AGE_MS);
					await sweep(h, how);
					expect(await claimOf(add)).toBeUndefined();

					const first = await retry(h, add);
					expect(first).toMatchObject({ ok: true, line: { qty: QTY } });
					// The request once more answers the same line and takes nothing.
					expect(await retry(h, add)).toEqual(first);
					expect(await stockOf(add.stock)).toEqual(HELD);

					h.advance(PAST_TTL_MS);
					for (let n = 0; n < 2; n++) {
						await sweep(h, how);
						expect(await stockOf(add.stock)).toEqual(RETURNED);
					}
					expect((await getCart(h.deps, add.cartId))?.lines).toEqual([]);
				},
			);

			it.each([0, CALLS_BEFORE_INDEX, CALLS_BEFORE_DEBIT])(
				"stopped after %i calls: a later retry that dies at any call leaves no units taken",
				async (stop) => {
					const h = makeCartHarness(bound.storage);
					let died = 0;
					let held = 0;
					for (let calls = 0; ; calls++) {
						const add = await claimedAdd(h, `SKU-${calls}`);
						await reserveStoppedAfter(h, add, stop);
						h.advance(CART_ADD_CLAIM_MAX_AGE_MS);
						await sweep(h, how);
						expect(await claimOf(add)).toBeUndefined();

						const dying = stoppingStorage(bound.storage, calls);
						const finished = await retry(peerOf(h, dying.storage), add).then(
							() => true,
							(err: unknown) => {
								if (err instanceof InjectedCrashError) return false;
								throw err;
							},
						);
						if (!finished) died++;
						if ((await stockOf(add.stock)).holds > 0) held++;
						h.advance(PAST_TTL_MS);
						for (let n = 0; n < 2; n++) {
							await sweep(h, how);
							expect(await stockOf(add.stock), `dead after ${calls} calls`).toEqual(RETURNED);
						}
						if (finished) break;
					}
					// It died on both sides of the debit.
					expect(held).toBeGreaterThan(1);
					expect(died).toBeGreaterThan(held);
				},
				LOOP_TIMEOUT_MS,
			);
		});

		it("a retry that resumed the claim just before it was a day old is still followed", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await waitingAdd(h, CALLS_BEFORE_INDEX, CART_ADD_CLAIM_MAX_AGE_MS - 1);
			// The retry has its claim, and is slow to reserve.
			await h.store.claimMutation({ key: add.key, cartId: add.cartId, kind: "add" });
			const resumedAt = h.clock.now().toISOString();
			h.advance(1000);
			await lap(h);
			expect(await claimOf(add)).toMatchObject({ claimedAt: resumedAt });
			// It takes the stock and dies before the cart line.
			expect(await reserve(h, add)).toMatchObject({ ok: true });
			h.advance(PAST_TTL_MS);
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf(add.stock)).toEqual(RETURNED);
		});

		it("a retry restamps its claim from half a day on, and leaves a younger one as it is", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await waitingAdd(h, 0, CART_ADD_CLAIM_RENEW_MS - 1);
			const claim = { key: add.key, cartId: add.cartId, kind: "add" } as const;
			const before = await carts().getVersioned(add.cartId);
			const resumed = { claimed: false, recorded: { completed: false } };
			expect(await h.store.claimMutation(claim)).toMatchObject(resumed);
			expect(await carts().getVersioned(add.cartId)).toEqual(before);

			h.advance(1);
			expect(await h.store.claimMutation(claim)).toMatchObject(resumed);
			const now = h.clock.now().toISOString();
			expect(await claimOf(add)).toMatchObject({ claimedAt: now, completed: false });
			expect((await carts().get(add.cartId))?.holdExpiresAt).toBe(now);
		});

		it("never restamps a claim that is finished, or that expiry has retired", async () => {
			const h = makeCartHarness(bound.storage);
			const done = await claimedAdd(h, "SKU-DONE");
			expect(await retry(h, done)).toMatchObject({ ok: true });
			const reaped = await heldAdd(h, "SKU-REAPED");
			h.advance(PAST_TTL_MS);
			await lap(h);
			h.advance(CART_ADD_CLAIM_MAX_AGE_MS);
			for (const { cartId, key } of [done, reaped]) {
				const before = await carts().getVersioned(cartId);
				const answer = await h.store.claimMutation({ key, cartId, kind: "add" });
				expect(answer.claimed).toBe(false);
				expect(await carts().getVersioned(cartId)).toEqual(before);
			}
		});

		it("a retry that resumes the claim while the listing is forgetting it keeps it", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await waitingAdd(h, 0, CART_ADD_CLAIM_MAX_AGE_MS);
			const forget = parkCall(carts(), onId(add.cartId, isUpdateWrite));
			const listing = lap(h, {
				storage: withCollection(bound.storage, CARTS_COLLECTION, forget.collection),
			});
			try {
				await forget.arrived;
				await h.store.claimMutation({ key: add.key, cartId: add.cartId, kind: "add" });
			} finally {
				forget.release();
			}
			await listing;
			const now = h.clock.now().toISOString();
			expect(await claimOf(add)).toMatchObject({ claimedAt: now, completed: false });
			expect(await reserve(h, add)).toMatchObject({ ok: true });
			h.advance(PAST_TTL_MS);
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf(add.stock)).toEqual(RETURNED);
		});

		it("a retry whose claim is forgotten while it resumes it claims the key again", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await waitingAdd(h, 0, CART_ADD_CLAIM_MAX_AGE_MS);
			const resume = parkCall(carts(), onId(add.cartId, isUpdateWrite));
			const peer = peerOf(h, withCollection(bound.storage, CARTS_COLLECTION, resume.collection));
			const claiming = peer.store.claimMutation({
				key: add.key,
				cartId: add.cartId,
				kind: "add",
			});
			try {
				await resume.arrived;
				await lap(h);
				expect(await claimOf(add)).toBeUndefined();
			} finally {
				resume.release();
			}
			expect(await claiming).toEqual({ claimed: true });
			expect(await claimOf(add)).toMatchObject({ claimedAt: h.clock.now().toISOString() });
		});

		it.each([0, CALLS_BEFORE_INDEX, CALLS_BEFORE_DEBIT])(
			"stopped after %i calls: a retry after the shopper added the item again adds to that line",
			async (stop) => {
				const h = makeCartHarness(bound.storage);
				const add = await waitingAdd(h, stop, CART_ADD_CLAIM_MAX_AGE_MS);
				await lap(h);
				expect(await retry(h, add, "again")).toMatchObject({ ok: true, line: { qty: QTY } });
				expect(await retry(h, add)).toMatchObject({ ok: true, line: { qty: 2 * QTY } });
				expect(await stockOf(add.stock)).toEqual({ onHand: SHELF - 2 * QTY, holds: 1 });
				h.advance(PAST_TTL_MS);
				expect(wins(await lap(h))).toBe(1);
				expect(await stockOf(add.stock)).toEqual(RETURNED);
			},
		);

		/** The shopper's retry, stopped by a crash after the debit and before the line. */
		async function retryDiesHolding(h: CartHarness, add: Add): Promise<void> {
			// The debit is the SKU's first guarded write, the attach stamp its second.
			const stamp = failCall(inventory(), nthCall(2, onId(add.stock, isUpdateWrite)));
			await crashed(
				retry(
					peerOf(h, withCollection(bound.storage, INVENTORY_COLLECTION, stamp.collection)),
					add,
				),
			);
			expect(await stockOf(add.stock)).toEqual(HELD);
		}

		it.each(["was forgotten first", "is the first attempt"] as const)(
			"an add that %s, then died changing the quantity of a line now gone, is still followed",
			async (path) => {
				const h = makeCartHarness(bound.storage);
				let changed = 0;
				for (let calls = 0; ; calls++) {
					const add: Add =
						path === "was forgotten first"
							? await claimedAdd(h, `SKU-${calls}`)
							: await unclaimedAdd(h, `SKU-${calls}`);
					h.advance(CART_ADD_CLAIM_MAX_AGE_MS);
					await lap(h);
					expect(await claimOf(add)).toBeUndefined();

					// The cart gains the item under another key, so this request adds to that line.
					expect(await retry(h, add, `other-${calls}`)).toMatchObject({ ok: true });
					const dying = stoppingStorage(bound.storage, calls);
					const finished = await retry(peerOf(h, dying.storage), add).then(
						() => true,
						(err: unknown) => {
							if (err instanceof InjectedCrashError) return false;
							throw err;
						},
					);
					h.advance(PAST_TTL_MS);
					await lap(h);
					expect(await stockOf(add.stock)).toEqual(RETURNED);
					const claim = await claimOf(add);
					// From here on the change is recorded, so a retry only reads it back.
					if (finished || claim?.completed === true) break;
					if (claim !== undefined) {
						expect(claim).toMatchObject({ kind: "adjust", completed: false });
						changed++;
					}

					// The line is gone, so the next retry is an add again, and it dies holding stock.
					await retryDiesHolding(h, add);
					expect(await claimOf(add)).toMatchObject({ kind: "add", completed: false });
					h.advance(PAST_TTL_MS);
					for (let n = 0; n < 2; n++) {
						await lap(h);
						expect(await stockOf(add.stock), `dead after ${calls} calls`).toEqual(RETURNED);
					}
				}
				expect(changed).toBeGreaterThan(1);
			},
			LOOP_TIMEOUT_MS,
		);

		it("forgets a long run of them a few per listing, and still reaches the hold behind", async () => {
			const h = makeCartHarness(bound.storage);
			const first = await claimedAdd(h, "WAIT-0");
			for (let n = 1; n < 12; n++) {
				const add = await claimedAdd(h, `WAIT-${n}`, first.cartId);
				if (n % 3 > 0) await reserveStoppedAfter(h, add, CALLS_BEFORE_INDEX + (n % 3) - 1);
			}
			h.advance(CART_ADD_CLAIM_MAX_AGE_MS);
			const young = await claimedAdd(h, "YOUNG", first.cartId);
			const live = await heldAdd(h, "ZZ-LIVE");
			h.advance(PAST_TTL_MS);
			const ticks = await lap(h);
			expect(ticks.length).toBeGreaterThan(1);
			expect(ticks.every(({ calls }) => calls <= LISTING_CALLS)).toBe(true);
			expect(wins(ticks)).toBe(1);
			expect(await stockOf(live.stock)).toEqual(RETURNED);
			expect(Object.keys((await carts().get(first.cartId))?.mutations ?? {})).toEqual([young.key]);
		});
	});

	describe("the bounded scan", () => {
		/** `count` adds in one cart that stopped before their debit: nothing to expire yet. */
		async function waitingCart(h: CartHarness, name: string, count: number): Promise<Add[]> {
			const adds: Add[] = [];
			for (let n = 0; n < count; n++) {
				const add = await claimedAdd(h, `${name}-${n}`, adds[0]?.cartId);
				// Every place an add can wait: no reserve, a claimed key, an indexed one.
				if (n % 3 > 0) await reserveStoppedAfter(h, add, CALLS_BEFORE_INDEX + (n % 3) - 1);
				adds.push(add);
			}
			return adds;
		}

		it.each([1, 2, 10])(
			"at limit %i, passes waiting adds without writing to their carts and reaches the hold behind them",
			async (limit) => {
				const h = makeCartHarness(bound.storage);
				const waiting = [await waitingCart(h, "WAIT-A", 7), await waitingCart(h, "WAIT-B", 4)];
				const live = await heldAdd(h, "SKU-LIVE");
				// Behind seven waiting adds in the first cart too, whichever cart lists first.
				const sameCart = await heldAdd(h, "SKU-SAME", waiting[0]![0]!.cartId);
				h.advance(PAST_TTL_MS);
				const before = await carts().getVersioned(waiting[1]![0]!.cartId);

				const ticks = await lap(h, { limit });
				expect(wins(ticks)).toBe(2);
				expect(ticks.every(({ calls }) => calls <= LISTING_CALLS)).toBe(true);
				expect(ticks.length).toBeGreaterThan(1); // it really had to resume
				expect(await stockOf(live.stock)).toEqual(RETURNED);
				expect(await stockOf(sameCart.stock)).toEqual(RETURNED);
				expect(await carts().getVersioned(waiting[1]![0]!.cartId)).toEqual(before);
				// A second lap finds nothing and writes nothing either.
				expect(wins(await lap(h, { limit }))).toBe(0);
				expect(await carts().getVersioned(waiting[1]![0]!.cartId)).toEqual(before);
			},
		);

		it("resumes at the same entry in a cart it stopped inside", async () => {
			const h = makeCartHarness(bound.storage);
			const [first] = await waitingCart(h, "WAIT", 7);
			h.advance(PAST_TTL_MS);
			const scan: { position?: CartExpiryPosition } = {};
			const seen: string[] = [];
			for (let n = 0; n < MAX_TICKS; n++) {
				await tick(h, scan, { calls: 7 });
				if (scan.position === undefined) break;
				expect(scan.position.cartId).toBe(first?.cartId);
				seen.push(scan.position.claim ?? "");
			}
			expect(scan.position).toBeUndefined();
			expect(seen.length).toBeGreaterThan(1);
			expect(seen).toEqual([...new Set(seen)].toSorted());
		});

		it("finds the saved cart on its page when it may take fewer holds than there are carts before it", async () => {
			const h = makeCartHarness(bound.storage);
			for (const stock of ["SKU-1", "SKU-2", "SKU-3"]) await heldAdd(h, stock);
			h.advance(PAST_TTL_MS);
			const page = await carts().query({
				where: { holdExpiresAt: { lte: h.clock.now().toISOString() } },
				limit: 3,
			});
			const last = page.items[2]!;
			const [key] = Object.keys(last.data.mutations);
			const id = (await keys().get(key!))?.reservationId;
			const scan: { position?: CartExpiryPosition } = { position: { cartId: last.id } };
			expect(await tick(h, scan, { limit: 1, pageSize: 3 })).toMatchObject({ holds: [id], won: 1 });
			expect(scan.position?.cartId).toBe(last.id);
		});

		it("recovers a displaced saved slot and seeks past its deleted page boundary", async () => {
			const h = makeCartHarness(bound.storage);
			for (let n = 0; n < 8; n++) await heldAdd(h, `SLOT-${n}`);
			await bound.db
				.updateTable("_plugin_storage")
				.set({ created_at: h.clock.now().toISOString() })
				.where("collection", "=", CARTS_COLLECTION)
				.execute();
			h.advance(PAST_TTL_MS);
			const now = h.clock.now().toISOString();
			const rows = await carts().query({ where: { holdExpiresAt: { lte: now } }, limit: 8 });
			const older = rows.items.slice(0, 5);
			for (const { id, data } of older) await carts().put(id, { ...data, holdExpiresAt: null });
			const page = await carts().query({ where: { holdExpiresAt: { lte: now } }, limit: 2 });
			const [saved, boundary] = page.items;
			const later = rows.items[7]!;
			expect(page.hasMore).toBe(true);
			expect(page.cursor).toBeTypeOf("string");
			await carts().delete(boundary!.id);
			for (const { id, data } of older) await carts().put(id, data);
			const savedId = (await keys().get(Object.keys(saved!.data.mutations)[0]!))!.reservationId;
			const laterId = (await keys().get(Object.keys(later.data.mutations)[0]!))!.reservationId;
			const forward = await carts().query({
				where: { holdExpiresAt: { lte: now } },
				cursor: page.cursor,
				limit: 2,
			});
			expect(forward.items.map(({ id }) => id)).toEqual([later.id]);

			// An existing suffix can be wider than this tick's newly requested pages.
			const scan = {
				position: {
					cartId: saved!.id,
					suffix: { ids: [saved!.id, boundary!.id], next: page.cursor },
				} as CartExpiryPosition,
			};
			const result = await tick(h, scan, { limit: 3, pageSize: 1 });
			expect(result.holds).toEqual([savedId, laterId]);
			expect(scan.position).toBeUndefined();
			expect((await tick(h, scan, { pageSize: 1 })).won).toBe(1);
		});

		it.each(["input", "outgoing"] as const)(
			"restarts a bounded scan after the host rejects an %s cursor",
			async (path) => {
				const h = makeCartHarness(bound.storage);
				const live = await heldAdd(h, "INVALID-CURSOR");
				const missing = "missing-saved-cart";
				h.advance(PAST_TTL_MS);
				const scan: { position?: CartExpiryPosition } = {
					position:
						path === "input"
							? {
									page: "invalid opaque cursor",
									cartId: missing,
									suffix: { ids: [missing], terminal: true },
								}
							: {
									cartId: missing,
									suffix: { ids: [missing], next: "invalid opaque cursor" },
									direct: true,
								},
				};
				const result = await tick(h, scan);
				expect(result).toMatchObject({ won: 1, error: { name: "CartExpiryCursorError" } });
				expect(await stockOf(live.stock)).toEqual(RETURNED);
			},
		);

		it("an unreadable saved cart rotates independently of its eligible sibling", async () => {
			const h = makeCartHarness(bound.storage);
			const unreadable = await heldAdd(h, "UNREADABLE");
			const live = await heldAdd(h, "LATER");
			h.advance(PAST_TTL_MS);
			const real = carts();
			const broken = new Error("storage unavailable");
			const fault = delegatingCollection(real, {
				async get(id) {
					if (id === unreadable.cartId) throw broken;
					return real.get(id);
				},
			});
			const scan: { position?: CartExpiryPosition } = {
				position: {
					cartId: unreadable.cartId,
					direct: true,
					suffix: { ids: [unreadable.cartId, live.cartId], terminal: true },
				},
			};
			const result = await tick(h, scan, {
				storage: withCollection(bound.storage, CARTS_COLLECTION, fault),
			});
			expect(result).toMatchObject({
				won: 1,
				error: { message: "could not read a saved cart expiry slot", cause: broken },
			});
			expect(await stockOf(live.stock)).toEqual(RETURNED);
			expect(await stockOf(unreadable.stock)).toEqual(HELD);
		});

		it("reads one displaced cart after another while the listing has calls for them", async () => {
			const h = makeCartHarness(bound.storage);
			const adds: Add[] = [];
			for (let n = 0; n < 4; n++) adds.push(await heldAdd(h, `DISPLACED-${n}`));
			h.advance(PAST_TTL_MS);
			const ids = adds.map(({ cartId }) => cartId);
			const scan: { position?: CartExpiryPosition } = {
				position: { cartId: ids[0]!, direct: true, suffix: { ids, terminal: true } },
			};
			// Each cart is one read and three to check its hold, so a listing fits two.
			const first = await tick(h, scan, { limit: 10 });
			expect(first).toMatchObject({ won: 2 });
			expect(first.calls).toBeLessThanOrEqual(LISTING_CALLS);
			expect(scan.position).toMatchObject({ cartId: ids[2], direct: true });
			expect(await tick(h, scan, { limit: 10 })).toMatchObject({ won: 2 });
			expect(scan.position).toBeUndefined();
			for (const { stock } of adds) expect(await stockOf(stock)).toEqual(RETURNED);
		});

		it("reads the page from its start when the saved cart is no longer due", async () => {
			const h = makeCartHarness(bound.storage);
			const live = await heldAdd(h, "SKU-1");
			h.advance(PAST_TTL_MS);
			const ticked = await tick(h, { position: { cartId: "gone", claim: "zzz", after: true } });
			expect(ticked).toMatchObject({ won: 1 });
			expect(await stockOf(live.stock)).toEqual(RETURNED);
		});

		it("offers a decided hold, so its expiry finishes the index copy", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await heldAdd(h, "SKU-1");
			const id = await reservationOf(add);
			const copy = failCall(index(), onId(id, isUpdateWrite));
			await crashed(
				peerOf(
					h,
					withCollection(bound.storage, RESERVATION_INDEX_COLLECTION, copy.collection),
				).inventory.commit(id),
			);
			h.advance(PAST_TTL_MS);
			const ticks = await lap(h);
			expect(ticks.flatMap(({ holds }) => holds)).toEqual([id]);
			expect(wins(ticks)).toBe(0);
			expect((await index().get(id))?.terminalState).toBe("committed");
			expect((await inventory().get(add.stock))?.pendingSettlements).toBeUndefined();
			expect(await stockOf(add.stock)).toEqual({ onHand: SHELF - QTY, holds: 0 });
			// Now final, so the next lap retires the entry and the cart stops being due.
			await lap(h);
			expect((await carts().get(add.cartId))?.holdExpiresAt).toBeNull();
		});

		it("offers a refused reserve that was indexed, so its expiry retires the add", async () => {
			const h = makeCartHarness(bound.storage);
			const add = await claimedAdd(h, "SKU-1");
			await reserveStoppedAfter(h, add, CALLS_BEFORE_INDEX + 1);
			await h.inventory.removeStock(add.stock, SHELF, idempotencyKey("empty"));
			// The refusal is recorded and the process dies before its cleanup.
			const refusal = failCall(keys(), onId(add.key, isUpdateWrite), { mode: "after" });
			await crashed(
				reserve(
					peerOf(h, withCollection(bound.storage, RESERVATION_KEYS_COLLECTION, refusal.collection)),
					add,
				),
			);
			expect(await keys().get(add.key)).toMatchObject({ state: "terminal", result: { ok: false } });
			expect((await index().get(await reservationOf(add)))?.terminalState).toBeUndefined();
			h.advance(PAST_TTL_MS);
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf(add.stock)).toEqual({ onHand: 0, holds: 0 });
			expect((await carts().get(add.cartId))?.mutations[add.key]?.abandoned).toBe(true);
			expect((await carts().get(add.cartId))?.holdExpiresAt).toBeNull();
		});

		/** A line whose hold was released without the cart: nothing for expiry to do. */
		async function deadLine(h: CartHarness, stock: string, cartId: string): Promise<void> {
			const add = await heldAdd(h, stock, cartId);
			const reservationId = await reservationOf(add);
			await h.store.upsertLine({
				cartId,
				sku: stock,
				productId: null,
				qty: QTY,
				reservationId,
				expiresAt: h.clock.now().toISOString(),
				key: add.key,
			});
			expect(await h.inventory.releaseHeld(reservationId)).toBe(true);
		}

		it("retires entries expiry can never act on, a few per listing, and keeps the lines", async () => {
			const h = makeCartHarness(bound.storage);
			const cartId = await createCart(h.deps, USD);
			const dead = upTo(0, 6).map((n) => `DEAD-${n}`);
			for (const stock of dead) await deadLine(h, stock, cartId);
			const live = await heldAdd(h, "SKU-LIVE", cartId);
			h.advance(PAST_TTL_MS);

			const ticks = await lap(h);
			expect(ticks.length).toBeGreaterThan(1);
			expect(ticks.every(({ calls }) => calls <= LISTING_CALLS)).toBe(true);
			expect(wins(ticks)).toBe(1);
			expect(await stockOf(live.stock)).toEqual(RETURNED);
			const doc = await carts().get(cartId);
			expect(Object.keys(doc?.lines ?? {}).toSorted()).toEqual(dead);
			expect(Object.values(doc?.lines ?? {}).every((line) => line.expiryIgnored === true)).toBe(
				true,
			);
			expect(doc?.holdExpiresAt).toBeNull();
		});

		/** A cart whose dead line the listing would mark, and a live hold in the same cart. */
		async function deadAndLive(h: CartHarness) {
			const cartId = await createCart(h.deps, USD);
			await deadLine(h, "DEAD", cartId);
			const live = await heldAdd(h, "SKU-LIVE", cartId);
			h.advance(PAST_TTL_MS);
			return { cartId, live, marked: async () => (await carts().get(cartId))?.lines.DEAD };
		}
		const failingCarts = (cartId: string, once: boolean) =>
			withCollection(
				bound.storage,
				CARTS_COLLECTION,
				failCall(carts(), onId(cartId, isUpdateWrite), { once }).collection,
			);

		it("an unbounded sweep still releases its holds when it cannot mark a dead entry", async () => {
			const h = makeCartHarness(bound.storage);
			const { cartId, live, marked } = await deadAndLive(h);
			// Only the first write of the cart fails: the mark. The release after it works.
			expect(await expireHolds(peerOf(h, failingCarts(cartId, true)).deps)).toBe(1);
			expect(await stockOf(live.stock)).toEqual(RETURNED);
			expect((await marked())?.expiryIgnored).toBeUndefined();

			// With no hold left to release, the same fault is the caller's to hear about.
			await crashed(expireHolds(peerOf(h, failingCarts(cartId, true)).deps));
			// The entry stayed due, so the next sweep marks it.
			expect(await expireHolds(h.deps)).toBe(0);
			expect((await marked())?.expiryIgnored).toBe(true);
			expect((await carts().get(cartId))?.holdExpiresAt).toBeNull();
		});

		it("an unbounded sweep goes on to the carts behind one it cannot mark", async () => {
			const h = makeCartHarness(bound.storage);
			const cartId = await createCart(h.deps, USD);
			await deadLine(h, "DEAD", cartId);
			const live = await heldAdd(h, "SKU-LIVE");
			h.advance(PAST_TTL_MS);
			expect(await expireHolds(peerOf(h, failingCarts(cartId, false)).deps)).toBe(1);
			expect(await stockOf(live.stock)).toEqual(RETURNED);
		});

		it("a mark that loses to another cart write is left for the next sweep, not retried", async () => {
			const h = makeCartHarness(bound.storage);
			const { cartId, live, marked } = await deadAndLive(h);
			const real = carts();
			let writes = 0;
			const losing = delegatingCollection(real, {
				async compareAndSet(id, revision, data) {
					if (id === cartId && writes++ === 0) {
						await real.put(id, (await real.get(id))!);
					}
					return real.compareAndSet(id, revision, data);
				},
			});
			const now = h.clock.now().toISOString();
			const peer = peerOf(h, withCollection(bound.storage, CARTS_COLLECTION, losing));
			expect(await peer.store.listExpired(now, now)).toEqual([
				{ reservationId: await reservationOf(live) },
			]);
			expect(writes).toBe(1);
			expect((await marked())?.expiryIgnored).toBeUndefined();
			expect(await expireHolds(h.deps)).toBe(1);
			expect((await marked())?.expiryIgnored).toBe(true);
		});

		it("the bounded scan reports a mark it cannot write, and skips no hold for it", async () => {
			const h = makeCartHarness(bound.storage);
			const { cartId, live, marked } = await deadAndLive(h);
			const scan: { position?: CartExpiryPosition } = {};
			const storage = failingCarts(cartId, false);
			// Room to find the dead line, not to look at the hold behind it.
			expect(await tick(h, scan, { calls: 6, storage })).toMatchObject({
				won: 0,
				error: { name: "InjectedCrashError" },
			});
			expect(scan.position?.after).toBeUndefined();
			expect(await tick(h, scan)).toMatchObject({ won: 1 });
			expect(await stockOf(live.stock)).toEqual(RETURNED);

			const again = await heldAdd(h, "SKU-LIVE-2", cartId);
			h.advance(PAST_TTL_MS);
			expect(await tick(h, {}, { calls: 100, limit: 10, storage })).toMatchObject({
				won: 1,
				error: { name: "InjectedCrashError" },
			});
			expect(await stockOf(again.stock)).toEqual(RETURNED);
			expect((await marked())?.expiryIgnored).toBeUndefined();
		});

		it("a new hold on a retired line is swept again", async () => {
			const h = makeCartHarness(bound.storage);
			const cartId = await createCart(h.deps, USD);
			await deadLine(h, "SKU-1", cartId);
			h.advance(PAST_TTL_MS);
			await lap(h);
			expect((await carts().get(cartId))?.lines["SKU-1"]?.expiryIgnored).toBe(true);

			const key = cartMutationKey(cartId, idempotencyKey("again"));
			const hold = await h.inventory.reserve("SKU-1", QTY, key);
			if (!hold.ok) throw new Error("the reserve must succeed");
			const expiresAt = h.clock.now().toISOString();
			await h.store.upsertLine({
				cartId,
				sku: "SKU-1",
				productId: null,
				qty: QTY,
				reservationId: hold.reservationId,
				expiresAt,
				key,
			});
			expect((await carts().get(cartId))?.lines["SKU-1"]?.expiryIgnored).toBeUndefined();
			expect((await carts().get(cartId))?.holdExpiresAt).toBe(expiresAt);
			h.advance(PAST_TTL_MS);
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf("SKU-1")).toEqual(RETURNED);
		});

		it("steps past an entry it cannot read, and reports the error", async () => {
			const h = makeCartHarness(bound.storage);
			const cartId = await createCart(h.deps, USD);
			const [unreadable, live] = [
				await heldAdd(h, "SKU-A", cartId),
				await heldAdd(h, "SKU-B", cartId),
			];
			h.advance(PAST_TTL_MS);
			const raw = keys();
			const broken = new Error("this reserve key cannot be read");
			const storage = withCollection(
				bound.storage,
				RESERVATION_KEYS_COLLECTION,
				delegatingCollection(raw, {
					get: (id) => (id === unreadable.key ? Promise.reject(broken) : raw.get(id)),
				}),
			);
			const ticks = await lap(h, { storage });
			expect(ticks.filter(({ error }) => error !== undefined).map(({ error }) => error)).toEqual([
				broken,
			]);
			expect(await stockOf(live.stock)).toEqual(RETURNED);
			expect(await stockOf(unreadable.stock)).toEqual(HELD);
			// Readable again on a later lap, it is expired like any other.
			expect(wins(await lap(h))).toBe(1);
			expect(await stockOf(unreadable.stock)).toEqual(RETURNED);
		});
	});
}
