/**
 * How cart expiry finds every hold it owes, on real storage.
 *
 * - **An add stopped before its reservation is indexed.** The index is written before
 *   the stock debit, so "no index" means "nothing taken yet", never "no longer live". A
 *   sweep that dropped the claim there would never see the stock a later retry takes.
 * - **The bounded scan.** The cron lists a few storage calls at a time and saves where
 *   it stopped. Entries it can do nothing about must be walked past without a write,
 *   and must never keep the holds behind them waiting.
 */
import {
	cartMutationKey,
	createCart,
	currency,
	expireHolds,
	getCart,
	idempotencyKey,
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
/** Calls one listing may spend here: about what a Workers Free tick can give it. */
const LISTING_CALLS = 12;
/** More ticks than any lap here needs. */
const MAX_TICKS = 60;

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
