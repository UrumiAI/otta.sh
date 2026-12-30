/**
 * One key, two redemptions: what a SLOW caller does once the redemption it was working
 * on is gone and the same key holds a newer one (found in the review of #819).
 *
 * A redemption document is named after its idempotency key, and a release deletes it. So
 * when a checkout fails, gives its use back and is tried again under the same key, the
 * second redemption takes the first one's document id, slot entry and witness. A caller
 * paused across that change still holds the first one's id and would act on the second.
 * What must hold wherever it was paused:
 *
 * - every redemption that was answered `ok` is still there, still counted, and still
 *   holds its customer's slot;
 * - `usesCount` is never below the applied redemptions, which would grant a use past the
 *   cap (and `coupon-recount` cannot see a redemption that was deleted WITH its count).
 *
 * The walks stop the slow caller before each of its storage calls in turn, and the newer
 * redemption before each of its own, so the claim is not limited to the interleavings
 * somebody thought of.
 */
import {
	cents,
	currency,
	customerId,
	idempotencyKey,
	orderId,
	type RedeemResult,
} from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	COUPON_BUMP_LEASE_MS,
	COUPON_CUSTOMER_CAPS_COLLECTION,
	COUPON_REDEMPTIONS_COLLECTION,
	COUPONS_COLLECTION,
	couponCustomerCapId,
	couponRedemptionDocId,
	isStorageContentionError,
	type CouponCustomerCapDoc,
	type CouponRedemptionDoc,
	type EmdashCouponStore,
	type StorageAccess,
} from "../src/index.js";
import { COUPON_LAYOUT } from "./coupon-collections.js";
import { makeCouponHarness, type CouponHarness } from "./coupon-harness.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import {
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	isVersionedRead,
	nthCall,
	onId,
	parkCall,
	parkRead,
	pausingStorage,
	settleOne,
	withCollection,
} from "./helpers/fault-injection.js";

const AT = "2026-07-10T00:00:00.000Z";
const SHOPPER = "cust-retry";
/** Longer than any walk: reaching it means a caller never finishes. */
const MAX_POINTS = 60;
const WALK_TIMEOUT_MS = 300_000;

/** The key the checkout is tried under, one per coupon: `releaseByOrder` looks a key up
 *  across all of them. */
const keyOf = (couponId: string) => `k-${couponId}`;

const isAnswer = (value: unknown): value is RedeemResult =>
	typeof value === "object" && value !== null && "ok" in value;

const isOk = (value: unknown): value is Extract<RedeemResult, { ok: true }> =>
	isAnswer(value) && value.ok;

/** What the first redemption had reached when the slow caller read it. */
type Reached = "claimed" | "bumping, not counted" | "bumping, counted" | "applied";

/** The write on the key document whose loss leaves the redemption in that state. */
const LOST_WRITE: Readonly<Record<Exclude<Reached, "applied">, number>> = {
	claimed: 1,
	"bumping, not counted": 2,
	"bumping, counted": 3,
};

/** A counted bump, as the store makes it: the heartbeat, the coupon's read, the `+1`. */
const BUMP = [
	`${COUPON_REDEMPTIONS_COLLECTION}.compareAndSet`,
	`${COUPONS_COLLECTION}.get`,
	`${COUPONS_COLLECTION}.updateIf`,
] as const;

/** `storage`, noting every call as `collection.method`. */
function loggedStorage(storage: StorageAccess): { storage: StorageAccess; calls: string[] } {
	const calls: string[] = [];
	const logged = Object.entries(storage).map(([name, collection]) => [
		name,
		new Proxy(collection, {
			get(target, prop) {
				const value: unknown = Reflect.get(target, prop, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					calls.push(`${name}.${String(prop)}`);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		}),
	]);
	return { storage: Object.fromEntries(logged) as StorageAccess, calls };
}

/** The coupon as a release from before the redemption's id was recorded leaves it. */
async function withoutRecordedId(h: CouponHarness, id: string): Promise<void> {
	const doc = await h.coupons.get(id);
	if (doc === null) throw new Error("no coupon");
	const { lastRedemptionId, ...older } = doc;
	expect(lastRedemptionId).toBeTypeOf("string");
	await h.coupons.put(id, older);
}

describeEachDialect("a coupon key redeemed again while a caller is slow", (ctx) => {
	const bound = ctx.useStorage(COUPON_LAYOUT);
	const redemptions = () => bound.collection<CouponRedemptionDoc>(COUPON_REDEMPTIONS_COLLECTION);
	const caps = () => bound.collection<CouponCustomerCapDoc>(COUPON_CUSTOMER_CAPS_COLLECTION);

	function redeemInput(couponId: string, key = keyOf(couponId), customer = SHOPPER) {
		return {
			couponId,
			orderId: orderId(`o-${key}`),
			idempotencyKey: idempotencyKey(key),
			customerId: customerId(customer),
			createdAt: AT,
		};
	}

	/** One coupon per case of a walk, one use per customer, with `others` uses held by
	 *  somebody else: their redemption ids. Without one, a decrement nobody owed would stop
	 *  at zero and hide. */
	async function coupon(
		h: CouponHarness,
		id: string,
		{ maxUses = 10, others = 1 } = {},
	): Promise<string[]> {
		await h.store.create({
			id,
			code: id,
			type: "fixed_amount",
			amountCents: cents(500),
			rateBps: null,
			capCents: null,
			currency: currency("USD"),
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: null,
			maxUses,
			maxUsesPerCustomer: 1,
		});
		const held: string[] = [];
		for (let n = 0; n < others; n++) {
			const other = `other-${String(n)}`;
			const res = await h.store.redeem(redeemInput(id, `k-${other}-${id}`, other));
			if (!res.ok) throw new Error(res.reason);
			held.push(res.redemptionId);
		}
		return held;
	}

	/** A store over `storage` on the shared clock. A backoff moves that clock. */
	function storeOver(h: CouponHarness, storage: StorageAccess): EmdashCouponStore {
		return makeCouponHarness(bound.storage, {
			clock: h.clock,
			storageForStore: storage,
			sleep: async (ms) => {
				h.clock.advance(ms);
			},
		}).store;
	}

	/** The first redemption of the key, left where its owner died, lease over. */
	async function first(h: CouponHarness, id: string, reached: Reached): Promise<string> {
		const docId = couponRedemptionDocId(id, keyOf(id));
		if (reached === "applied") {
			expect((await h.store.redeem(redeemInput(id))).ok).toBe(true);
		} else {
			const dying = failCall(
				redemptions(),
				nthCall(LOST_WRITE[reached], onId(docId, isUpdateWrite)),
			);
			const owner = storeOver(
				h,
				withCollection(bound.storage, COUPON_REDEMPTIONS_COLLECTION, dying.collection),
			);
			await expect(owner.redeem(redeemInput(id))).rejects.toBeInstanceOf(InjectedCrashError);
			h.clock.advance(COUPON_BUMP_LEASE_MS + 1);
		}
		const doc = await redemptions().get(docId);
		expect(reached).toContain(doc?.state);
		return doc?.redemptionId ?? "";
	}

	/** The documents of one coupon, as the invariants above read them. */
	async function stateOf(h: CouponHarness, id: string) {
		const docs = (await redemptions().query({ where: { couponId: id } })).items.map(
			(item) => item.data,
		);
		const newer = docs.find((doc) => doc.idempotencyKey === keyOf(id));
		return {
			uses: await h.usesOf(id),
			applied: docs.filter((doc) => doc.state === "applied").length,
			newer: newer === undefined ? null : { id: newer.redemptionId, state: newer.state },
			slots: await h.slotsOf(id, SHOPPER),
		};
	}

	/** Start `call` over storage that stops before call number `at`, and wait for the stop.
	 *  `done` when it needed no more calls than that. */
	async function stopAt<T>(
		h: CouponHarness,
		at: number,
		call: (s: EmdashCouponStore) => Promise<T>,
	) {
		expect(at).toBeLessThan(MAX_POINTS);
		const pausing = pausingStorage(bound.storage, at);
		const { storage, calls } = loggedStorage(pausing.storage);
		const running = settleOne(call(storeOver(h, storage)));
		const done = await Promise.race([running.then(() => true), pausing.paused.then(() => false)]);
		return {
			running,
			done,
			resume: pausing.resume,
			/** Did it stop between its heartbeat and the `+1` that heartbeat fences? A stop there
			 *  for a whole lease is the store's one documented residual (`#bumpGlobal`): the late
			 *  `+1` still lands, and the count ends one high. Asked once the call has ended. */
			midBump: () => {
				const from = calls[at] === BUMP[2] ? at - 2 : at - 1;
				return BUMP.every((name, k) => calls[from + k] === name);
			},
		};
	}

	// -- one interleaving each, spelled out ---------------------------------------

	test("the reported race: the slow release leaves the retry's use, slot and cap in place", async () => {
		const h = makeCouponHarness(bound.storage);
		await coupon(h, "c1");
		const old = await first(h, "c1", "applied");
		// The slow one has found the old redemption and stands before its next call.
		const slow = await stopAt(h, 1, (store) => store.release(old));
		await h.store.release(old);
		const retry = await h.store.redeem(redeemInput("c1"));
		if (!retry.ok) throw new Error(retry.reason);
		slow.resume();
		expect(await slow.running).toBeUndefined();

		expect(await stateOf(h, "c1")).toEqual({
			uses: 2,
			applied: 2,
			newer: { id: retry.redemptionId, state: "applied" },
			slots: [keyOf("c1")],
		});
		// The shopper's one use is spent, so another checkout of theirs is still refused.
		expect(await h.store.redeem(redeemInput("c1", "k-another-cart"))).toEqual({
			ok: false,
			reason: "COUPON_MAX_PER_CUSTOMER",
		});
	});

	test("a release that found a redemption before its use was counted gives that use back", async () => {
		const h = makeCouponHarness(bound.storage);
		let done = false;
		for (let at = 1; !done; at++) {
			const id = `c-${String(at)}`;
			await coupon(h, id);
			const redemptionId = await first(h, id, "claimed");
			const slow = await stopAt(h, at, (store) => store.release(redemptionId));
			done = slow.done;
			// The SAME redemption, completed by a replay of its key while the release waits.
			if (!done) {
				const replay = await h.store.redeem(redeemInput(id));
				expect(replay).toEqual({ ok: true, redemptionId, replayed: true });
			}
			slow.resume();
			expect(await slow.running).toBeUndefined();
			expect(await stateOf(h, id), `stopped at call ${String(at)}`).toEqual({
				uses: 1,
				applied: 1,
				newer: null,
				slots: [],
			});
		}
	});

	test.each([{ by: "this release" }, { by: "an older release" }])(
		"a newer redemption whose owner died before its +1 is still counted, the old one redeemed by $by",
		async ({ by }) => {
			const h = makeCouponHarness(bound.storage);
			for (const completedBy of ["a replay", "a release"]) {
				const id = completedBy.replace(" ", "-");
				await coupon(h, id);
				// The old one's `+1` is the last the coupon saw, and it was given back.
				await h.store.release(await first(h, id, "applied"));
				if (by === "an older release") await withoutRecordedId(h, id);
				expect((await h.coupons.get(id))?.lastRedeemedKey).toBe(keyOf(id));
				const newer = await first(h, id, "bumping, not counted");
				expect(await h.usesOf(id)).toBe(1);

				if (completedBy === "a replay") {
					const replay = await h.store.redeem(redeemInput(id));
					expect(replay).toEqual({ ok: true, redemptionId: newer, replayed: true });
					expect(await h.usesOf(id)).toBe(2);
				} else {
					// It counts the use it then gives back, so nobody else's is taken.
					await h.store.release(newer);
					expect(await stateOf(h, id)).toEqual({ uses: 1, applied: 1, newer: null, slots: [] });
				}
			}
		},
	);

	test("a +1 an older release made and never recorded is made again: one high, never low", async () => {
		const h = makeCouponHarness(bound.storage);
		await coupon(h, "c1");
		await first(h, "c1", "bumping, counted");
		await withoutRecordedId(h, "c1");
		expect((await h.store.redeem(redeemInput("c1"))).ok).toBe(true);
		expect(await h.usesOf("c1")).toBe(3);
	});

	test.each([
		// The writes an owner makes on its key: the bump step, the heartbeat, the answer.
		{ stopped: "before its +1", write: 2 },
		{ stopped: "after its +1", write: 3 },
	])(
		"a release that cannot wait for a live owner stopped $stopped takes back what it counted, no more",
		async ({ write }) => {
			const h = makeCouponHarness(bound.storage);
			await coupon(h, "c1");
			// The key was the last the coupon counted once before, and was given back.
			await h.store.release(await first(h, "c1", "applied"));
			const docId = couponRedemptionDocId("c1", keyOf("c1"));
			const parked = parkCall(redemptions(), nthCall(write, onId(docId, isUpdateWrite)));
			const owner = settleOne(
				makeCouponHarness(bound.storage, {
					clock: h.clock,
					storageForStore: withCollection(
						bound.storage,
						COUPON_REDEMPTIONS_COLLECTION,
						parked.collection,
					),
				}).store.redeem(redeemInput("c1")),
			);
			await parked.arrived;
			const doc = await redemptions().get(docId);
			expect(doc?.state).toBe("bumping");

			// The clock stands still, so the owner's lease never lapses and nothing is taken over.
			const impatient = makeCouponHarness(bound.storage, {
				clock: h.clock,
				bumpWaitMs: 40,
				sleep: async () => {},
			});
			await impatient.store.release(doc?.redemptionId ?? "");
			parked.release();
			await owner;
			expect(await stateOf(h, "c1")).toEqual({ uses: 1, applied: 1, newer: null, slots: [] });
		},
	);

	// -- every interleaving --------------------------------------------------------

	const RELEASES = {
		"by redemption id": async (store: EmdashCouponStore, of: { redemptionId: string }) => {
			await store.release(of.redemptionId);
		},
		"by order": async (store: EmdashCouponStore, of: { key: string }) => {
			await store.releaseByOrder({
				id: orderId("o-persisted"),
				idempotencyKey: idempotencyKey(of.key),
			});
		},
	} as const;

	test.each<{ reached: Reached; how: keyof typeof RELEASES; reads: number }>([
		// `reads`: the calls that find the redemption. Stopped before those, a release has
		// read nothing old, and one by order rightly releases what the key holds by then.
		{ reached: "applied", how: "by redemption id", reads: 1 },
		{ reached: "applied", how: "by order", reads: 2 },
		{ reached: "claimed", how: "by redemption id", reads: 1 },
		{ reached: "bumping, counted", how: "by redemption id", reads: 1 },
		// The one that bumps for itself, so the one that can stop in the middle of it.
		{ reached: "bumping, not counted", how: "by redemption id", reads: 1 },
	])(
		"a release $how of a redemption that was $reached leaves the newer one whole",
		async ({ reached, how, reads }) => {
			const h = makeCouponHarness(bound.storage);
			const wrong: unknown[] = [];
			let slowDone = false;
			for (let slowAt = reads; !slowDone; slowAt++) {
				let newerDone = false;
				for (let newerAt = 0; !newerDone; newerAt++) {
					const id = `c-${String(slowAt)}-${String(newerAt)}`;
					await coupon(h, id);
					const redemptionId = await first(h, id, reached);

					const slow = await stopAt(h, slowAt, async (store) => {
						await RELEASES[how](store, { redemptionId, key: keyOf(id) });
					});
					slowDone = slow.done;
					// Another caller gives the first one back, and the checkout is tried again.
					await storeOver(h, bound.storage).release(redemptionId);
					const newer = await stopAt(h, newerAt, (store) => store.redeem(redeemInput(id)));
					newerDone = newer.done;
					// The slow one goes on while the newer one stands where it was stopped.
					slow.resume();
					const released = await slow.running;
					newer.resume();
					const answer = await newer.running;

					const now = await stateOf(h, id);
					const kept =
						released === undefined &&
						isOk(answer) &&
						!answer.replayed &&
						now.newer?.id === answer.redemptionId &&
						now.newer.state === "applied" &&
						now.applied === 2 &&
						now.slots?.join() === keyOf(id);
					// Never `newer.midBump()`: a release takes over nothing from the newer one.
					const exact = now.uses === 2 || (now.uses === 3 && slow.midBump());
					if (!kept || !exact) wrong.push({ answer, slowAt, newerAt, ...now });
				}
			}
			expect(wrong).toEqual([]);
		},
		WALK_TIMEOUT_MS,
	);

	test(
		"a redeem of the first redemption leaves the newer one counted once, with its slot",
		async () => {
			const h = makeCouponHarness(bound.storage);
			const wrong: unknown[] = [];
			for (const held of ["claimed", "bumping, not counted", null] as const) {
				let slowDone = false;
				for (let slowAt = 0; !slowDone; slowAt++) {
					let newerDone = false;
					for (let newerAt = 0; !newerDone; newerAt++) {
						const id = `c-${String(held).slice(0, 4)}-${String(slowAt)}-${String(newerAt)}`;
						await coupon(h, id);
						// The slow caller replays a dead owner's key, or is the owner itself.
						if (held !== null) await first(h, id, held);
						const slow = await stopAt(h, slowAt, (store) =>
							store.redeem({ ...redeemInput(id), orderId: orderId("o-slow") }),
						);
						slowDone = slow.done;
						// A same-key duplicate completes it, its checkout fails, and it is given back.
						const twin = await storeOver(h, bound.storage).redeem(redeemInput(id));
						if (!twin.ok) throw new Error(twin.reason);
						await storeOver(h, bound.storage).release(twin.redemptionId);
						const newer = await stopAt(h, newerAt, (store) =>
							store.redeem({ ...redeemInput(id), orderId: orderId("o-newer") }),
						);
						newerDone = newer.done;
						slow.resume();
						const late = await slow.running;
						newer.resume();
						const answer = await newer.running;

						const now = await stateOf(h, id);
						const doc = await redemptions().get(couponRedemptionDocId(id, keyOf(id)));
						// `replayed: false` is what lets a failed checkout give the use back, so only
						// the caller whose order the redemption names may hear it.
						const owns = (by: string, a: unknown) =>
							!isOk(a) || a.replayed || a.redemptionId !== doc?.redemptionId || doc.orderId === by;
						const kept =
							isOk(answer) &&
							(isAnswer(late) || isStorageContentionError(late)) &&
							(!isOk(late) ||
								late.redemptionId === (slow.done ? twin.redemptionId : now.newer?.id)) &&
							now.newer?.id === answer.redemptionId &&
							now.newer.state === "applied" &&
							owns("o-newer", answer) &&
							owns("o-slow", late) &&
							now.applied === 2 &&
							now.slots?.join() === keyOf(id);
						// Every backoff here moves the clock, so a stop outlasts the lease of whoever is
						// stopped, and either one can be the one overtaken in the middle of its bump.
						const exact = now.uses === 2 || (now.uses === 3 && (slow.midBump() || newer.midBump()));
						if (!kept || !exact) wrong.push({ answer, late, held, slowAt, newerAt, ...now });
					}
				}
			}
			expect(wrong).toEqual([]);
		},
		WALK_TIMEOUT_MS,
	);

	test(
		"a redeem the full coupon refused gives back no slot but its own",
		async () => {
			const h = makeCouponHarness(bound.storage);
			const wrong: unknown[] = [];
			let slowDone = false;
			for (let slowAt = 0; !slowDone; slowAt++) {
				let newerDone = false;
				for (let newerAt = 0; !newerDone; newerAt++) {
					const id = `c-${String(slowAt)}-${String(newerAt)}`;
					const others = await coupon(h, id, { maxUses: 2, others: 2 });
					const redemptionId = await first(h, id, "claimed");
					// Found while it still held a use, so deleted although it is refused by then.
					const release = await stopAt(h, 1, (store) => store.release(redemptionId));
					const slow = await stopAt(h, slowAt, (store) => store.redeem(redeemInput(id)));
					slowDone = slow.done;
					release.resume();
					expect(await release.running).toBeUndefined();
					// There is room again, and the checkout is tried again.
					for (const other of others) await h.store.release(other);
					const newer = await stopAt(h, newerAt, (store) => store.redeem(redeemInput(id)));
					newerDone = newer.done;
					slow.resume();
					const late = await slow.running;
					newer.resume();
					const answer = await newer.running;

					const now = await stateOf(h, id);
					const kept =
						isOk(answer) &&
						(isAnswer(late) || isStorageContentionError(late)) &&
						(!isOk(late) || late.redemptionId === now.newer?.id) &&
						now.newer?.id === answer.redemptionId &&
						now.newer.state === "applied" &&
						now.applied === 1 &&
						now.slots?.join() === keyOf(id);
					const exact = now.uses === 1 || (now.uses === 2 && (slow.midBump() || newer.midBump()));
					if (!kept || !exact) wrong.push({ answer, late, slowAt, newerAt, ...now });
				}
			}
			expect(wrong).toEqual([]);
		},
		WALK_TIMEOUT_MS,
	);

	test("an owner overtaken while it slept leaves the slot of the use its taker counted", async () => {
		const h = makeCouponHarness(bound.storage);
		let done = false;
		for (let at = 0; !done; at++) {
			const id = `c-${String(at)}`;
			// One use left: counted by the taker, it makes the coupon full for the owner.
			await coupon(h, id, { maxUses: 2 });
			const owner = await stopAt(h, at, (store) => store.redeem(redeemInput(id)));
			done = owner.done;
			const taken = await storeOver(h, bound.storage).redeem(redeemInput(id));
			if (!taken.ok) throw new Error(taken.reason);
			owner.resume();
			expect(await owner.running).toMatchObject({ ok: true, redemptionId: taken.redemptionId });
			expect(await stateOf(h, id), `stopped at call ${String(at)}`).toEqual({
				uses: 2,
				applied: 2,
				newer: { id: taken.redemptionId, state: "applied" },
				slots: [keyOf(id)],
			});
		}
	});

	test.each([
		{ label: "guest to signed-in", firstCustomer: undefined },
		{ label: "cross-customer", firstCustomer: "cust-prior" },
	])(
		"a slow redeem following a newer redemption ($label) frees the followed customer's slot on COUPON_EXHAUSTED",
		async ({ firstCustomer }) => {
			const h = makeCouponHarness(bound.storage);
			const [other] = await coupon(h, "c1", { maxUses: 1, others: 1 });
			const docId = couponRedemptionDocId("c1", keyOf("c1"));
			const firstInput =
				firstCustomer === undefined
					? { ...redeemInput("c1"), customerId: undefined }
					: redeemInput("c1", keyOf("c1"), firstCustomer);

			// R1 is left in `claimed` by a dying first attempt.
			const dyingFirst = failCall(redemptions(), nthCall(1, onId(docId, isUpdateWrite)));
			await expect(
				storeOver(
					h,
					withCollection(bound.storage, COUPON_REDEMPTIONS_COLLECTION, dyingFirst.collection),
				).redeem(firstInput),
			).rejects.toBeInstanceOf(InjectedCrashError);
			const r1 = (await redemptions().get(docId))?.redemptionId ?? "";
			expect(r1).not.toBe("");

			// Slow caller resolves R1 and parks before taking the bump right, then parks
			// again inside `#takeOverBump` right before claiming SHOPPER's customer slot.
			const beforeTake = parkRead(redemptions(), onId(docId, isVersionedRead));
			const beforeSlot = parkRead(
				caps(),
				onId(couponCustomerCapId("c1", SHOPPER), isVersionedRead),
			);
			let slowStorage = withCollection(
				bound.storage,
				COUPON_REDEMPTIONS_COLLECTION,
				beforeTake.collection,
			);
			slowStorage = withCollection(
				slowStorage,
				COUPON_CUSTOMER_CAPS_COLLECTION,
				beforeSlot.collection,
			);
			const slow = settleOne(storeOver(h, slowStorage).redeem(firstInput));
			await beforeTake.arrived;

			// R1 is released, and signed-in SHOPPER starts R2 on the same key (left `claimed`).
			await h.store.release(r1);
			const dyingSecond = failCall(redemptions(), nthCall(1, onId(docId, isUpdateWrite)));
			await expect(
				storeOver(
					h,
					withCollection(bound.storage, COUPON_REDEMPTIONS_COLLECTION, dyingSecond.collection),
				).redeem(redeemInput("c1")),
			).rejects.toBeInstanceOf(InjectedCrashError);

			// Slow caller misses R1, follows R2 into `#takeOverBump`, and parks before
			// `#claimCustomerSlot(R2, 1)`.
			beforeTake.release();
			await beforeSlot.arrived;

			// SHOPPER's retry finishes R2 as `COUPON_EXHAUSTED` and frees SHOPPER's slot.
			expect(await h.store.redeem(redeemInput("c1"))).toEqual({
				ok: false,
				reason: "COUPON_EXHAUSTED",
			});
			expect(await h.slotsOf("c1", SHOPPER)).toEqual([]);

			// Slow caller resumes, re-adds the key to SHOPPER's slot set, sees R2 refused,
			// and MUST compensate SHOPPER's slot (not only R1's).
			beforeSlot.release();
			expect(await slow).toEqual({ ok: false, reason: "COUPON_EXHAUSTED" });
			expect(await h.slotsOf("c1", SHOPPER)).toEqual([]);
			if (firstCustomer !== undefined) {
				expect(await h.slotsOf("c1", firstCustomer)).toEqual([]);
			}

			// Once the coupon has room again, SHOPPER can redeem under a new cart key.
			await h.store.release(other ?? "");
			expect(await h.store.redeem(redeemInput("c1", "k-next-cart"))).toMatchObject({
				ok: true,
				replayed: false,
			});
		},
	);

	test("a slow redeem released before #finish with no replacement rejects with StorageContentionError instead of returning a ghost ok", async () => {
		const h = makeCouponHarness(bound.storage);
		await coupon(h, "c1", { maxUses: 1, others: 0 });
		const docId = couponRedemptionDocId("c1", keyOf("c1"));

		// 1st getVersioned is `#takeBumpRight`; 2nd is `#finish` after the `+1` landed.
		const beforeFinish = parkRead(redemptions(), nthCall(2, onId(docId, isVersionedRead)));
		const slow = settleOne(
			storeOver(
				h,
				withCollection(bound.storage, COUPON_REDEMPTIONS_COLLECTION, beforeFinish.collection),
			).redeem(redeemInput("c1")),
		);
		await beforeFinish.arrived;

		const doc = await redemptions().get(docId);
		expect(doc?.state).toBe("bumping");
		expect(await h.usesOf("c1")).toBe(1);

		// The lease lapses and R1 is released with no replacement created under the key.
		h.clock.advance(COUPON_BUMP_LEASE_MS + 1);
		await storeOver(h, bound.storage).release(doc?.redemptionId ?? "");
		expect(await stateOf(h, "c1")).toEqual({ uses: 0, applied: 0, newer: null, slots: [] });

		// Resuming `#finish` sees `current === null` and must NOT return `{ ok: true }`.
		beforeFinish.release();
		const late = await slow;
		expect(isStorageContentionError(late), String(late)).toBe(true);
		expect(await stateOf(h, "c1")).toEqual({ uses: 0, applied: 0, newer: null, slots: [] });
	});
});
