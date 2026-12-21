/**
 * A stale key claim racing another key's checkout of the SAME cart (issue #793).
 * Postgres only: better-sqlite3 serializes writes in one process, so it verifies
 * the shape and never the contention.
 *
 * Key A's checkout claimed its key and died before its order document landed. Its
 * same-key retries (the buyer's double click) then race a checkout of the same cart
 * under key B, all at once. A retry that reads the cart before B flips it completes
 * A's claim — that is the heal path, and it is correct — so either key may win. The
 * proof is that exactly one does:
 *
 * - exactly one order for the cart is live (`pending`) and the cart records it; the
 *   other is expired, or (A refused before completing) was never written at all;
 * - every intent minted names that order — never a second payable order;
 * - no oversell: a physical cart's one unit is held once, by the winner.
 */
import { createOrderFromCart, idempotencyKey } from "@urumi.ai/otta-domain";
import { describe, expect, test } from "vitest";
import { makePgStorage, PG_ENABLED } from "./describe-each-dialect.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness } from "./order-harness.js";

/** Same-key calls per key: the double (and triple) click. */
const D = 4;
const LOOPS = 10;
const ON_HAND = 5;

describe.skipIf(!PG_ENABLED)("stale claim vs another key's checkout [postgres]", () => {
	for (const kind of ["physical", "digital"] as const) {
		test(`${kind}: a crashed key's ${String(D)} retries race ${String(D)} calls of another key on one cart — exactly one payable order`, async () => {
			const db = await makePgStorage(ORDER_LAYOUT, 2 * D + 4);
			try {
				for (let loop = 0; loop < LOOPS; loop++) {
					await db.reset();
					const h = makeOrderHarness(db.storage);
					if (kind === "physical") {
						await h.seedPhysical({
							productId: "p1",
							sku: "SKU-1",
							priceCents: 500,
							title: "Widget",
							onHand: ON_HAND,
						});
					} else {
						await h.seedDigital({ productId: "p1", sku: "SKU-1", priceCents: 500, title: "Ebook" });
					}
					const cartId = await h.cartWith([{ sku: "SKU-1", productId: "p1", qty: 1, kind }]);
					const kA = idempotencyKey(`k-a-${String(loop)}`);
					const kB = idempotencyKey(`k-b-${String(loop)}`);
					const cmd = (key: typeof kA) =>
						({
							cartId,
							idempotencyKey: key,
							buyerRef: "b@example.com",
							paymentMethod: "stripe",
						}) as const;

					await expect(createOrderFromCart(h.crashedClaimDeps(), cmd(kA))).rejects.toThrow();
					const claim = await h.store.peekByIdempotencyKey(kA);
					if (claim?.state !== "claimed") throw new Error("premise: key A is only claimed");
					const intentsBefore = h.stripeGateway.intentCalls.length;

					const calls = Array.from({ length: D }, () => [kA, kB]).flat();
					const results = await Promise.all(
						calls.map((key) => createOrderFromCart(h.createDeps, cmd(key))),
					);

					const label = `${kind} loop ${String(loop)}`;
					const a = await h.store.getById(claim.order.id);
					const b = await h.store.getByIdempotencyKey(kB);
					const live = [a, b].filter((o) => o !== null && o.state === "pending");
					expect(live.length, `${label}: live orders for the cart`).toBe(1);
					const winner = live[0];
					if (winner === undefined || winner === null) return;
					for (const loser of [a, b]) {
						if (loser !== null && loser.id !== winner.id)
							expect(loser.state, label).toBe("expired");
					}
					expect((await h.cartStore.get(cartId))?.orderId, label).toBe(winner.id);
					const minted = h.stripeGateway.intentCalls.slice(intentsBefore);
					expect(minted.length, `${label}: intents`).toBeGreaterThan(0);
					expect(new Set(minted.map((i) => i.orderId)), `${label}: intents name`).toEqual(
						new Set([winner.id]),
					);
					// Every call that answered with a payable intent answered the winner.
					for (const r of results) {
						if (r.ok && r.intent.intentId !== "") expect(r.order.id, label).toBe(winner.id);
					}
					if (kind === "physical") {
						expect(await h.onHand("SKU-1"), `${label}: on hand`).toBe(ON_HAND - 1);
						const holds = winner.lines.map((l) => l.reservationId);
						for (const id of holds) {
							if (id === null) throw new Error("a physical line holds a reservation");
							expect(await h.reservationState(id), label).toBe("adopted");
						}
					}
				}
			} finally {
				await db.close();
			}
		}, 300_000);
	}
});
