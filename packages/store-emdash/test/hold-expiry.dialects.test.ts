/**
 * Hold expiry against the document adapter. `@otta-sh/store-postgres` is gone;
 * this is the dialect coverage now, re-pointed at `EmdashCartStore`.
 *
 * The four cases are the specification of ADR-0019 §7.7: an expired hold is
 * released and its stock returns, a lazy read racing the sweep returns stock
 * EXACTLY once, a hold whose TTL was reset between listing and release is not
 * reaped, and a raw non-cart hold older than the TTL is never the cart sweep's to
 * reap. Reservation state is read where the document model keeps it — the terminal
 * state in `reservation_index`, which outlives the pruned hold.
 */
import {
	addLine,
	cartMutationKey,
	createCart,
	currency,
	expireHolds,
	expireHoldsBatch,
	getCart,
	idempotencyKey,
	sku,
	updateLine,
} from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	collectionOf,
	findLineByReservation,
	INVENTORY_COLLECTION,
	normalizeCartDoc,
	normalizeInventoryDoc,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
} from "../src/index.js";
import { CART_LAYOUT } from "./cart-collections.js";
import { type CartHarness, makeCartHarness } from "./cart-harness.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import {
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	onId,
	parkRead,
	withCollection,
} from "./helpers/fault-injection.js";

const USD = currency("USD");
const PAST_TTL_MS = 16 * 60 * 1000;

type Decision = "committed" | "released";
type HoldOrigin = "attached line" | "interrupted add";

/** The live hold's own state in the aggregate, or undefined if it is gone. */
async function liveHoldState(
	h: CartHarness,
	stockKeeping: string,
	reserveKey: string,
): Promise<string | undefined> {
	const doc = await h.inventoryDocs.get(stockKeeping);
	if (doc === null) throw new Error(`no inventory document for ${stockKeeping}`);
	return normalizeInventoryDoc(doc).holds[reserveKey]?.state;
}

/** Neither a line nor an outstanding claim of this cart was handed an expiry. */
async function expectNoExpiryToken(h: CartHarness, cartId: string, reservationId: string) {
	const doc = await h.carts.get(cartId);
	if (doc === null) throw new Error(`no cart document ${cartId}`);
	const cart = normalizeCartDoc(doc);
	expect(findLineByReservation(cart, reservationId)?.expiring).toBeUndefined();
	for (const record of Object.values(cart.mutations)) {
		expect(record.expiring).toBeUndefined();
		expect(record.abandoned).toBeUndefined();
	}
}

/**
 * Wait until a cart made next is listed after every cart made so far. The host
 * lists by the row's real creation time and then by id, and ids are random, so two
 * carts made in the same millisecond would be offered in either order.
 */
async function untilNextCartListsLater(): Promise<void> {
	const from = Date.now();
	while (Date.now() <= from) await new Promise((resolve) => setTimeout(resolve, 1));
}

describeEachDialect("hold expiry", (ctx) => {
	const bound = ctx.useStorage(CART_LAYOUT);
	const make = (): CartHarness => makeCartHarness(bound.storage);
	const reservations = (): ReturnType<typeof collectionOf<ReservationIndexDoc>> =>
		collectionOf<ReservationIndexDoc>(bound.storage, RESERVATION_INDEX_COLLECTION);

	test("an expired hold is released, its stock returns, and the reservation is 'released'", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		const cartId = await createCart(h.deps, USD);
		const add = await addLine(h.deps, cartId, sku("SKU-1"), null, 2, idempotencyKey("k1"));
		if (!add.ok) throw new Error("add must succeed");
		const reservationId = add.line.reservationId ?? "";
		expect(await h.onHand("SKU-1")).toBe(3);

		h.advance(PAST_TTL_MS);
		expect(await expireHolds(h.deps)).toBe(1);
		expect(await h.onHand("SKU-1")).toBe(5);

		expect((await reservations().get(reservationId))?.terminalState).toBe("released");
		expect((await getCart(h.deps, cartId))?.lines).toHaveLength(0);
	});

	test("an add DECIDED out of stock leaves an ACTIVE cart with no expiry work (QA U-16)", async () => {
		// Its claim used to stay outstanding forever: `holdExpiresAt` was pinned at
		// the claim's (past) `claimedAt`, so the sweep's candidate query listed
		// this cart — and re-read its reserve key — on every tick for good.
		const h = make();
		await h.seedStock("SKU-1", 1);
		const cartId = await createCart(h.deps, USD);
		const oos = await addLine(h.deps, cartId, sku("SKU-1"), null, 3, idempotencyKey("k1"));
		expect(oos).toEqual({ ok: false, reason: "OUT_OF_STOCK" });

		const doc = await h.carts.get(cartId);
		expect(doc?.holdExpiresAt).toBeNull();
		expect(doc?.mutations[cartMutationKey(cartId, idempotencyKey("k1"))]).toMatchObject({
			kind: "add",
			completed: false,
			abandoned: true,
		});

		h.advance(PAST_TTL_MS);
		const listed = await h.carts.query({
			where: { holdExpiresAt: { lte: h.clock.now().toISOString() } },
		});
		expect(listed.items.map((item) => item.id)).not.toContain(cartId);
		expect(await h.onHand("SKU-1")).toBe(1);
	});

	test("an out-of-stock add beside a held line keeps the cart's deadline at the HOLD's, not the claim's", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		await h.seedStock("SKU-2", 1);
		const cartId = await createCart(h.deps, USD);
		const held = await addLine(h.deps, cartId, sku("SKU-1"), null, 1, idempotencyKey("k1"));
		if (!held.ok) throw new Error("add must succeed");
		h.advance(60_000);
		const oos = await addLine(h.deps, cartId, sku("SKU-2"), null, 3, idempotencyKey("k2"));
		expect(oos).toEqual({ ok: false, reason: "OUT_OF_STOCK" });

		expect((await h.carts.get(cartId))?.holdExpiresAt).toBe(held.line.expiresAt);
	});

	test("a lazy read racing the sweep returns stock exactly once", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		const cartId = await createCart(h.deps, USD);
		const add = await addLine(h.deps, cartId, sku("SKU-1"), null, 2, idempotencyKey("k1"));
		if (!add.ok) throw new Error("add must succeed");

		h.advance(PAST_TTL_MS);
		const lazy = await getCart(h.deps, cartId); // lazy-on-read reclaims
		const swept = await expireHolds(h.deps); // sweep sees nothing left
		expect(lazy?.lines).toHaveLength(0);
		expect(swept).toBe(0);
		expect(await h.onHand("SKU-1")).toBe(5); // returned once, not 7
	});

	test("expiry re-checks the deadline: a hold TTL-reset between listing and release is not reaped", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		const cartId = await createCart(h.deps, USD);
		const add = await addLine(h.deps, cartId, sku("SKU-1"), null, 2, idempotencyKey("k1"));
		if (!add.ok) throw new Error("add must succeed");
		const reservationId = add.line.reservationId ?? "";

		// Script the sweep's list→release window by hand: list at a `now` where the
		// hold looks expired…
		h.advance(PAST_TTL_MS);
		const staleNow = h.clock.now().toISOString();
		const listed = await h.deps.cartStore.listExpired(staleNow, staleNow);
		expect(listed).toEqual([{ reservationId }]);

		// …then an active shopper's mutation resets the hold before the release
		// lands. The deadline is re-checked in the same write that takes the
		// once-only token: nothing is flipped, nothing is reaped, no stock moved.
		const up = await updateLine(h.deps, cartId, add.line.lineId, 3, idempotencyKey("k2"));
		if (!up.ok) throw new Error("adjust must succeed");
		const won = await h.deps.cartStore.expireHold(reservationId, staleNow, staleNow);
		expect(won).toBe(false);
		expect(await h.onHand("SKU-1")).toBe(2); // 5 − 3: the hold is intact
		// Asserted POSITIVELY, as the SQL version's `state === "held"` was: an absent
		// terminal state alone would also be satisfied by a hold that vanished.
		expect(await liveHoldState(h, "SKU-1", cartMutationKey(cartId, idempotencyKey("k1")))).toBe(
			"held",
		);
		expect((await reservations().get(reservationId))?.terminalState).toBeUndefined();
		expect((await getCart(h.deps, cartId))?.lines).toHaveLength(1);
	});

	test("a raw non-cart hold older than the TTL is not reaped by the cart sweep", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		// A direct reserve: held, never stamped with a deadline, and — decisively —
		// with no cart claim, so no locator names a cart for it. An admin/API hold
		// awaiting explicit commit/release must be left alone forever.
		const raw = await h.deps.inventoryStore.reserve("SKU-1", 2, idempotencyKey("raw-1"));
		if (!raw.ok) throw new Error("raw reserve must succeed");
		expect(await h.onHand("SKU-1")).toBe(3);

		h.advance(PAST_TTL_MS * 10);
		expect(await expireHolds(h.deps)).toBe(0);
		expect(await h.onHand("SKU-1")).toBe(3); // still held
		expect(await liveHoldState(h, "SKU-1", "raw-1")).toBe("held");
		expect((await reservations().get(raw.reservationId))?.terminalState).toBeUndefined();
	});

	/**
	 * A cart-held settlement is decided on the SKU first and copied to the
	 * reservation index second, and the listing reads only the index. So a hold
	 * whose copy was interrupted is still offered to the sweep, which must refuse
	 * it. Under a small batch that refusal has to make progress, or the same hold
	 * is offered on every tick and the live ones behind it never lapse.
	 */
	const HELD_QTY = 2;

	/** A hold of `origin` in its own cart: the add completed, or it stopped before its line write. */
	async function holdFrom(h: CartHarness, origin: HoldOrigin, stockKeeping: string) {
		const cartId = await createCart(h.deps, USD);
		const key = cartMutationKey(cartId, idempotencyKey("k"));
		if (origin === "attached line") {
			const add = await addLine(
				h.deps,
				cartId,
				sku(stockKeeping),
				null,
				HELD_QTY,
				idempotencyKey("k"),
			);
			if (!add.ok || add.line.reservationId === null) throw new Error("add must succeed");
			return { cartId, key, reservationId: add.line.reservationId };
		}
		await h.store.claimMutation({ key, cartId, kind: "add" });
		const reserved = await h.inventory.reserve(stockKeeping, HELD_QTY, key);
		if (!reserved.ok) throw new Error("the reserve must succeed");
		return { cartId, key, reservationId: reserved.reservationId };
	}

	/** Settle a hold, stopping after the SKU decision and before its index copy. */
	async function decideWithoutArchive(reservationId: string, decision: Decision): Promise<void> {
		const crash = failCall(reservations(), onId(reservationId, isUpdateWrite), {
			mode: "instead",
		});
		const writer = makeCartHarness(
			withCollection(bound.storage, RESERVATION_INDEX_COLLECTION, crash.collection),
		).inventory;
		await expect(
			decision === "committed" ? writer.commit(reservationId) : writer.releaseHeld(reservationId),
		).rejects.toBeInstanceOf(InjectedCrashError);
		expect((await reservations().get(reservationId))?.terminalState).toBeUndefined();
	}

	const settledFirst = (["attached line", "interrupted add"] as const).flatMap((origin) =>
		(["committed", "released"] as const).map((decision) => ({ origin, decision })),
	);

	test.each(settledFirst)(
		"a $decision decision still on the SKU ($origin) does not block the live hold behind it at limit 1",
		async ({ origin, decision }) => {
			const h = make();
			await h.seedStock("SKU-1", 5);
			await h.seedStock("SKU-2", 5);
			const settled = await holdFrom(h, origin, "SKU-1");
			await decideWithoutArchive(settled.reservationId, decision);
			const decidedOnHand = decision === "released" ? 5 : 3;
			expect(await h.onHand("SKU-1")).toBe(decidedOnHand);
			h.advance(1000);
			await untilNextCartListsLater();
			const live = await holdFrom(h, "attached line", "SKU-2");

			h.advance(PAST_TTL_MS);
			const now = h.clock.now();
			// The fixture's premise: the settled hold really is the one at the front.
			expect(await h.store.listExpired(now.toISOString(), now.toISOString(), { limit: 1 })).toEqual(
				[{ reservationId: settled.reservationId }],
			);

			// Round 1 is spent on the settled hold. It is not an expiry: nothing is
			// counted, no token is minted and no stock moves. Its decision is recorded.
			expect((await expireHoldsBatch(h.deps, now, { limit: 1 })).count).toBe(0);
			expect((await reservations().get(settled.reservationId))?.terminalState).toBe(decision);
			expect((await h.inventoryDocs.get("SKU-1"))?.pendingSettlements).toBeUndefined();
			expect(await h.onHand("SKU-1")).toBe(decidedOnHand);
			await expectNoExpiryToken(h, settled.cartId, settled.reservationId);

			// Round 2 reaches the live hold.
			expect((await expireHoldsBatch(h.deps, now, { limit: 1 })).count).toBe(1);
			expect((await reservations().get(live.reservationId))?.terminalState).toBe("released");
			expect(await h.onHand("SKU-2")).toBe(5);

			// Replaying the decision and the sweep changes nothing.
			expect((await expireHoldsBatch(h.deps, now, { limit: 1 })).count).toBe(0);
			expect(await h.inventory.releaseHeld(settled.reservationId)).toBe(decision === "released");
			expect(await h.onHand("SKU-1")).toBe(decidedOnHand);
		},
	);

	test.each(settledFirst)(
		"a peer that archives the $decision decision first ($origin) leaves the sweep nothing to do",
		async ({ origin, decision }) => {
			const h = make();
			await h.seedStock("SKU-1", 5);
			const { cartId, reservationId } = await holdFrom(h, origin, "SKU-1");
			await decideWithoutArchive(reservationId, decision);
			h.advance(PAST_TTL_MS);
			const now = h.clock.now().toISOString();

			// Park this sweep after it saw the decision, before it records it.
			const gate = parkRead(
				reservations(),
				onId(reservationId, ({ method }) => method === "getVersioned"),
			);
			const slow = makeCartHarness(
				withCollection(bound.storage, RESERVATION_INDEX_COLLECTION, gate.collection),
			);
			const parked = slow.store.expireHold(reservationId, now, now);
			try {
				await Promise.race([
					gate.arrived,
					parked.then(() => {
						throw new Error("the sweep finished without recording the decision");
					}),
				]);
				expect(await h.store.expireHold(reservationId, now, now)).toBe(false);
				expect((await reservations().get(reservationId))?.terminalState).toBe(decision);
			} finally {
				gate.release();
			}
			expect(await parked).toBe(false);
			expect((await reservations().get(reservationId))?.terminalState).toBe(decision);
			expect((await h.inventoryDocs.get("SKU-1"))?.pendingSettlements).toBeUndefined();
			expect(await h.onHand("SKU-1")).toBe(decision === "released" ? 5 : 3);
			await expectNoExpiryToken(h, cartId, reservationId);
		},
	);

	test("recording one hold's decision leaves an adopted hold on the same SKU alone", async () => {
		const h = make();
		await h.seedStock("SKU-1", 9);
		const settled = await holdFrom(h, "attached line", "SKU-1");
		const adopted = await holdFrom(h, "attached line", "SKU-1");
		const adoptedAt = h.clock.now().toISOString();
		expect(
			await h.inventory.adopt({
				reservationId: adopted.reservationId,
				orderId: "order-1",
				now: adoptedAt,
				holdExpiresAt: "2026-07-10T02:00:00.000Z",
			}),
		).toEqual({ ok: true });
		await decideWithoutArchive(settled.reservationId, "released");

		h.advance(PAST_TTL_MS);
		const now = h.clock.now().toISOString();
		expect(await h.store.expireHold(settled.reservationId, now, now)).toBe(false);
		expect(await h.store.expireHold(adopted.reservationId, now, now)).toBe(false);
		expect(await liveHoldState(h, "SKU-1", adopted.key)).toBe("adopted");
		expect((await reservations().get(adopted.reservationId))?.terminalState).toBeUndefined();
		await expectNoExpiryToken(h, adopted.cartId, adopted.reservationId);
		expect(await h.onHand("SKU-1")).toBe(7); // only the settled hold's units are back
	});

	test("a decision that contradicts its index entry is never offered, so it cannot hold up the queue", async () => {
		const h = make();
		await h.seedStock("SKU-1", 5);
		await h.seedStock("SKU-2", 5);
		const settled = await holdFrom(h, "attached line", "SKU-1");
		await decideWithoutArchive(settled.reservationId, "released");
		const index = await reservations().get(settled.reservationId);
		if (index === null) throw new Error("the reservation must be indexed");
		await reservations().put(settled.reservationId, { ...index, terminalState: "committed" });
		h.advance(1000);
		await untilNextCartListsLater();
		const live = await holdFrom(h, "attached line", "SKU-2");

		h.advance(PAST_TTL_MS);
		expect((await expireHoldsBatch(h.deps, h.clock.now(), { limit: 1 })).count).toBe(1);
		expect((await reservations().get(live.reservationId))?.terminalState).toBe("released");
	});

	/**
	 * An add whose reserve never finished: `undebited` stopped before the stock
	 * write, `refused` lost its key to an out-of-stock peer and stopped before saying
	 * so in the index, and `refused with a late hold` stopped after a debit that peer
	 * had already refused.
	 */
	async function unfinishedAdd(
		h: CartHarness,
		stockKeeping: string,
		shape: "undebited" | "refused" | "refused with a late hold",
	) {
		const cartId = await createCart(h.deps, USD);
		const key = cartMutationKey(cartId, idempotencyKey("k"));
		await h.store.claimMutation({ key, cartId, kind: "add" });
		if (shape === "refused with a late hold") {
			await h.inventory.reserve(stockKeeping, HELD_QTY, key);
		} else {
			const crash = failCall(h.inventoryDocs, onId(stockKeeping, isUpdateWrite), {
				mode: "instead",
			});
			const writer = makeCartHarness(
				withCollection(bound.storage, INVENTORY_COLLECTION, crash.collection),
			).inventory;
			await expect(writer.reserve(stockKeeping, HELD_QTY, key)).rejects.toBeInstanceOf(
				InjectedCrashError,
			);
		}
		const keys = collectionOf<ReservationKeyDoc>(bound.storage, RESERVATION_KEYS_COLLECTION);
		const reservationId = (await keys.get(key))?.reservationId;
		if (reservationId == null) throw new Error("the reserve must have minted an id");
		if (shape !== "undebited") {
			await keys.put(key, {
				state: "terminal",
				result: { ok: false, reason: "OUT_OF_STOCK" },
				reservationId,
				recordedAt: h.clock.now().toISOString(),
			});
		}
		return { cartId, key, reservationId };
	}

	test.each(["undebited", "refused", "refused with a late hold"] as const)(
		"an interrupted add (%s) neither blocks the live hold behind it at limit 1 nor keeps stock",
		async (shape) => {
			const h = make();
			await h.seedStock("SKU-1", 5);
			await h.seedStock("SKU-2", 5);
			const stopped = await unfinishedAdd(h, "SKU-1", shape);
			expect(await h.onHand("SKU-1")).toBe(shape === "refused with a late hold" ? 3 : 5);
			h.advance(1000);
			await untilNextCartListsLater();
			const live = await holdFrom(h, "attached line", "SKU-2");

			h.advance(PAST_TTL_MS);
			const now = h.clock.now();
			expect(await h.store.listExpired(now.toISOString(), now.toISOString(), { limit: 1 })).toEqual(
				[{ reservationId: stopped.reservationId }],
			);
			await expireHoldsBatch(h.deps, now, { limit: 1 });
			await expireHoldsBatch(h.deps, now, { limit: 1 });

			expect(await h.store.listExpired(now.toISOString(), now.toISOString())).toEqual([]);
			expect((await reservations().get(live.reservationId))?.terminalState).toBe("released");
			expect(await h.onHand("SKU-1")).toBe(5);
			expect(await h.onHand("SKU-2")).toBe(5);
			if (shape !== "undebited") {
				// The refusal is still the key's answer, and it gives nothing back twice.
				expect(await h.inventory.reserve("SKU-1", HELD_QTY, stopped.key)).toEqual({
					ok: false,
					reason: "OUT_OF_STOCK",
				});
				expect(await h.inventory.releaseHeld(stopped.reservationId)).toBe(false);
				expect(await h.onHand("SKU-1")).toBe(5);
			}
		},
	);
});
