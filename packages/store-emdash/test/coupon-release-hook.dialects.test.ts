/**
 * `beforeReleaseDelete`: the last point at which a coupon release may stop (#642).
 *
 * A release deletes the redemption and then gives its use back, with no transaction
 * around the two. A caller that can be cut off between two storage calls (the cron
 * tick's query budget) is asked right before the delete, with the calls still to come.
 * What the hook must be for that to hold: nothing runs between it and the delete, the
 * figure it is given covers everything after it, each delete tried again asks again,
 * and a refusal leaves the redemption holding its use for a later release.
 */
import { cents, currency, customerId, idempotencyKey, orderId } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	COUPON_REDEMPTIONS_COLLECTION,
	COUPONS_COLLECTION,
	couponRedemptionDocId,
	type CouponDoc,
	type CouponRedemptionDoc,
	type StorageAccess,
} from "../src/index.js";
import { COUPON_LAYOUT } from "./coupon-collections.js";
import { makeCouponHarness } from "./coupon-harness.js";
import { describeEachDialect } from "./describe-each-dialect.js";

const AT = "2026-07-10T00:00:00.000Z";
const ORDER = { id: orderId("o-1"), idempotencyKey: idempotencyKey("k-1") };

class NoRoomError extends Error {}

describeEachDialect("the coupon release's last check", (ctx) => {
	const bound = ctx.useStorage(COUPON_LAYOUT);

	const redemptions = () => bound.collection<CouponRedemptionDoc>(COUPON_REDEMPTIONS_COLLECTION);
	const held = async () => (await redemptions().query({ limit: 10 })).items.length;

	/** `c1` with one applied redemption per key, all of them order `o-1`'s. */
	async function redeemed(...keys: string[]) {
		const h = makeCouponHarness(bound.storage);
		await h.store.create({
			id: "c1",
			code: "ROOM",
			type: "fixed_amount",
			amountCents: cents(500),
			rateBps: null,
			capCents: null,
			currency: currency("USD"),
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: null,
			maxUses: 5,
			maxUsesPerCustomer: 5,
		});
		for (const key of keys) {
			const res = await h.store.redeem({
				couponId: "c1",
				orderId: ORDER.id,
				idempotencyKey: idempotencyKey(key),
				customerId: customerId("cust-1"),
				createdAt: AT,
			});
			if (!res.ok) throw new Error(`could not redeem: ${res.reason}`);
		}
		return h;
	}

	/**
	 * The store under `hook`, and every storage call it makes, the hook's own turns
	 * among them (`hook:<calls>`). `beforeDelete` runs just before each guarded delete.
	 */
	function watched(
		hook: (calls: number) => void = () => {},
		beforeDelete: () => Promise<void> = async () => {},
	) {
		const calls: string[] = [];
		const storage: StorageAccess = Object.fromEntries(
			Object.entries(bound.storage).map(([name, collection]) => [
				name,
				new Proxy(collection, {
					get(target, prop) {
						const value: unknown = Reflect.get(target, prop, target);
						if (typeof value !== "function") return value;
						return async (...args: unknown[]) => {
							calls.push(String(prop));
							if (prop === "compareAndDelete") await beforeDelete();
							return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
						};
					},
				}),
			]),
		);
		const h = makeCouponHarness(bound.storage, {
			storageForStore: storage,
			beforeReleaseDelete: (n) => {
				calls.push(`hook:${String(n)}`);
				hook(n);
			},
		});
		return { store: h.store, calls };
	}

	test("it is asked right before the delete, and nothing but the decrement follows", async () => {
		const h = await redeemed("k-1");
		const { store, calls } = watched();
		expect(await store.releaseByOrder(ORDER)).toBe(1);
		expect(calls.slice(calls.indexOf("hook:3"))).toEqual([
			"hook:3",
			"compareAndDelete",
			"updateIf",
		]);
		expect(await h.usesOf("c1")).toBe(0);
	});

	test("a refusal keeps the redemption and its use, and the next release frees them once", async () => {
		const h = await redeemed("k-1");
		const refused = watched(() => {
			throw new NoRoomError();
		});
		await expect(refused.store.releaseByOrder(ORDER)).rejects.toBeInstanceOf(NoRoomError);
		expect(refused.calls).not.toContain("compareAndDelete");
		expect(await held()).toBe(1);
		expect(await h.usesOf("c1")).toBe(1);

		expect(await h.store.releaseByOrder(ORDER)).toBe(1);
		expect(await held()).toBe(0);
		expect(await h.usesOf("c1")).toBe(0);
		expect(await h.store.releaseByOrder(ORDER)).toBe(0);
		expect(await h.usesOf("c1")).toBe(0);
	});

	test("a release by redemption id is asked too", async () => {
		const h = await redeemed("k-1");
		const doc = await redemptions().get(couponRedemptionDocId("c1", "k-1"));
		if (doc === null) throw new Error("no redemption");
		const refused = watched(() => {
			throw new NoRoomError();
		});
		await expect(refused.store.release(doc.redemptionId)).rejects.toBeInstanceOf(NoRoomError);
		expect(await held()).toBe(1);
		expect(await h.usesOf("c1")).toBe(1);
	});

	test("an order's second redemption is asked for on its own: refused, the first stays released", async () => {
		const h = await redeemed("k-1", "k-2");
		let asked = 0;
		const { store } = watched(() => {
			asked++;
			if (asked === 2) throw new NoRoomError();
		});
		await expect(store.releaseByOrder(ORDER)).rejects.toBeInstanceOf(NoRoomError);
		expect(asked).toBe(2);
		expect(await held()).toBe(1);
		expect(await h.usesOf("c1")).toBe(1);
	});

	test("a delete lost to another writer is asked for again before it is retried", async () => {
		const h = await redeemed("k-1");
		const docId = couponRedemptionDocId("c1", "k-1");
		let races = 1;
		const { store, calls } = watched(undefined, async () => {
			if (races-- <= 0) return;
			const current = await redemptions().getVersioned(docId);
			if (current === null) throw new Error("no redemption");
			await redemptions().compareAndSet(docId, current.revision, current.value);
		});
		expect(await store.releaseByOrder(ORDER)).toBe(1);
		expect(calls.slice(calls.indexOf("hook:3"))).toEqual([
			"hook:3",
			"compareAndDelete",
			"getVersioned",
			"hook:3",
			"compareAndDelete",
			"updateIf",
		]);
		expect(await h.usesOf("c1")).toBe(0);
	});

	test("a redemption that never took a use owes no decrement, so it is not asked for", async () => {
		const h = await redeemed("k-1");
		const docId = couponRedemptionDocId("c1", "k-1");
		const doc = await redemptions().get(docId);
		if (doc === null) throw new Error("no redemption");
		await redemptions().put(docId, { ...doc, state: "claimed", outcome: null });
		const { store, calls } = watched(() => {
			throw new NoRoomError();
		});
		expect(await store.releaseByOrder(ORDER)).toBe(1);
		expect(calls).not.toContain("hook:3");
		expect(calls).not.toContain("updateIf");
		expect(await held()).toBe(0);
		expect(await h.usesOf("c1")).toBe(1);
	});

	test("a redemption counted only after it was listed owes one, so it is asked for", async () => {
		const h = await redeemed("k-1");
		const docId = couponRedemptionDocId("c1", "k-1");
		const applied = await redemptions().get(docId);
		if (applied === null) throw new Error("no redemption");
		await redemptions().put(docId, { ...applied, state: "claimed", outcome: null });
		// Its owner finishes in between: the release listed it `claimed`, and deletes it applied.
		let finished = false;
		const { store, calls } = watched(undefined, async () => {
			if (finished) return;
			finished = true;
			await redemptions().put(docId, applied);
		});
		expect(await store.releaseByOrder(ORDER)).toBe(1);
		expect(calls.slice(calls.indexOf("hook:3"))).toEqual([
			"hook:3",
			"compareAndDelete",
			"updateIf",
		]);
		expect(await held()).toBe(0);
		expect(await h.usesOf("c1")).toBe(0);
	});

	test("the figure covers a coupon document Postgres has to have repaired first", async () => {
		const h = await redeemed("k-1");
		// As a release before the write guard left it: `jsonb` cannot read a lone
		// surrogate, so on Postgres the decrement fails, the document is repaired, and
		// the decrement is sent again. SQLite reads it as it is.
		const coupons = bound.storage[COUPONS_COLLECTION];
		if (coupons === undefined) throw new Error("no coupons collection");
		const doc = (await coupons.get("c1")) as CouponDoc;
		await coupons.put("c1", { ...doc, code: "RO\uD800OM" });

		const { store, calls } = watched();
		expect(await store.releaseByOrder(ORDER)).toBe(1);
		const after = calls.slice(calls.indexOf("hook:3") + 1);
		// The guard's own repair (its read and its write of the coupon) is seen here but
		// is not on the tick's budget: `countingContext` lets it past the meter.
		const counted = after.filter((call) => call === "compareAndDelete" || call === "updateIf");
		expect(counted).toEqual(
			ctx.dialect === "postgres"
				? ["compareAndDelete", "updateIf", "updateIf"]
				: ["compareAndDelete", "updateIf"],
		);
		expect(await h.usesOf("c1")).toBe(0);
	});
});
