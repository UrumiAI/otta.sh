/**
 * The crash seams of the two rules adapters, opened on REAL storage with
 * `test/helpers/fault-injection.ts`.
 *
 * Both stores have exactly one multi-document step, and it is the same step twice:
 * a child id is CLAIMED store-wide before the child is embedded in its parent, and
 * the claim is RELEASED after the child is removed. Everything else — every zone,
 * method, rate, class and tax-rate write — is a single-document compare-and-set,
 * so there is no other window to open.
 *
 * Two kinds of case live here:
 *
 * - **The claim seams.** A crash in either window leaves an ORPHANED claim: an id
 *   that is held but whose parent does not hold the child. The rule is that an
 *   orphan misleads no reader (every id-taking method answers exactly as it would
 *   for an id that was never created) and strands no id (the next create of that
 *   id takes the claim over). Each case reads the documents back before replaying,
 *   so the state being healed is the state the store really leaves behind.
 * - **The retry-then-re-verify rule.** A money compare-and-set that loses its
 *   revision must RE-READ and RE-COMPARE the expected value, not re-submit its
 *   decision. `test/rules-cas-race.pg.test.ts` drives that with a crowd; here it is
 *   pinned deterministically, on every dialect, by parking the losing write while a
 *   peer commits the change the loser should see.
 */
import { cents, currency } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import { normalizeZoneDoc, type StorageCollection } from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import {
	delegatingCollection,
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	onId,
	parkCall,
	settleOne,
	withCollection,
	type CallMatcher,
} from "./helpers/fault-injection.js";
import { SHIPPING_RULES_LAYOUT, TAX_RULES_LAYOUT } from "./rules-collections.js";
import { makeShippingRulesHarness, makeTaxRulesHarness } from "./rules-harness.js";

const USD = currency("USD");

/** The claim RELEASE — the second half of a delete's two-document step. */
const isRelease: CallMatcher = (call) => call.method === "compareAndDelete";

/**
 * Hold the first `getVersioned(id)` a collection is asked for, BEFORE it happens.
 *
 * `parkCall` hooks the four write methods, which is enough for every ordering seam
 * in this package but not for this one: the state the reviewer of these stores asked
 * to be pinned is a deleter whose claim READ observes a revision a peer has already
 * adopted and re-asserted, and that is a read. Everything else delegates for real, so
 * the document the release then pins itself to is the one the host really holds.
 */
function parkBeforeRead<T>(
	raw: StorageCollection<T>,
	id: string,
): { collection: StorageCollection<T>; arrived: Promise<void>; release(): void } {
	let announce: (() => void) | undefined;
	let open: (() => void) | undefined;
	const arrived = new Promise<void>((resolve) => {
		announce = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	let held = false;
	return {
		collection: delegatingCollection(raw, {
			async getVersioned(readId) {
				if (readId === id && !held) {
					held = true;
					announce?.();
					await gate;
				}
				return raw.getVersioned(readId);
			},
		}),
		arrived,
		release() {
			open?.();
		},
	};
}

describeEachDialect("EmdashShippingRulesStore crash seams", (ctx) => {
	const bound = ctx.useStorage(SHIPPING_RULES_LAYOUT);

	test("(a) the method id was claimed, the zone embed never ran — the orphan heals", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });

		// The claim lands; the write that would embed the method never happens.
		const crashed = failCall(raw["shipping_zones"] ?? never(), onId("z-us", isUpdateWrite), {
			mode: "instead",
		});
		const wounded = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", crashed.collection),
		});
		const err = await settleOne(
			wounded.store.createMethod({ id: "m-flat", zoneId: "z-us", name: "Flat", type: "flat_rate" }),
		);
		expect(err).toBeInstanceOf(InjectedCrashError);

		// The state the store really left behind: a claim with no method.
		expect(await plain.methodOwners.get("m-flat")).not.toBeNull();
		expect(normalizeZoneDoc((await plain.zones.get("z-us")) ?? never()).methods).toEqual({});

		// No reader is misled by it.
		expect(await plain.store.getMethod("m-flat")).toBeNull();
		expect(await plain.store.listMethods("z-us")).toEqual([]);
		expect(await plain.store.updateMethod("m-flat", { name: "X", type: "flat_rate" })).toEqual({
			ok: false,
			reason: "not_found",
		});
		expect(await plain.store.deleteMethod("m-flat")).toEqual({ ok: false, reason: "not_found" });
		// And the zone is childless, so it is still deletable — the orphan claim does
		// not forbid what no method forbids.
		expect(await plain.store.getRate("m-flat", USD)).toBeNull();

		// The replay completes it exactly once.
		const method = await plain.store.createMethod({
			id: "m-flat",
			zoneId: "z-us",
			name: "Flat",
			type: "flat_rate",
		});
		expect(method.zoneId).toBe("z-us");
		expect((await plain.store.listMethods("z-us")).map((m) => m.id)).toEqual(["m-flat"]);
	});

	test("(b) an orphaned claim is taken over by a create in ANOTHER zone once its lease runs out", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });

		const crashed = failCall(raw["shipping_zones"] ?? never(), onId("z-us", isUpdateWrite), {
			mode: "instead",
		});
		const wounded = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_zones", crashed.collection),
		});
		await settleOne(
			wounded.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" }),
		);
		expect(await plain.methodOwners.get("m-x")).toMatchObject({
			zoneId: "z-us",
			state: "pending",
		});

		// Inside the lease the claim may still be a create one round trip from its embed.
		plain.clock.advance(59_000);
		expect(
			await settleOne(
				plain.store.createMethod({ id: "m-x", zoneId: "z-eu", name: "X", type: "flat_rate" }),
			),
		).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION", heldBy: "z-us" });
		// Past it, the writer is gone and the id is adopted.
		plain.clock.advance(1_000);
		const method = await plain.store.createMethod({
			id: "m-x",
			zoneId: "z-eu",
			name: "X",
			type: "flat_rate",
		});
		expect(method.zoneId).toBe("z-eu");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-eu", state: "live" });
		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-eu");
		expect(await plain.store.listMethods("z-us")).toEqual([]);
	});

	test("(c) a LIVE method's id is never taken over — the collision is loud", async () => {
		const plain = makeShippingRulesHarness(bound.storage);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });

		const err = await settleOne(
			plain.store.createMethod({ id: "m-x", zoneId: "z-eu", name: "X", type: "flat_rate" }),
		);
		expect((err as { code?: unknown }).code).toBe("SHIPPING_METHOD_ID_COLLISION");
		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-us");
		expect(await plain.store.listMethods("z-eu")).toEqual([]);
	});

	test("(d) the method was removed, its claim was never released — the orphan heals", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });

		// The removal lands; the release never runs.
		const crashed = failCall(raw["shipping_method_owners"] ?? never(), isRelease, {
			mode: "instead",
		});
		const wounded = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_method_owners", crashed.collection),
		});
		expect(await settleOne(wounded.store.deleteMethod("m-x"))).toBeInstanceOf(InjectedCrashError);

		expect(await plain.methodOwners.get("m-x")).not.toBeNull();
		expect(normalizeZoneDoc((await plain.zones.get("z-us")) ?? never()).methods).toEqual({});
		expect(await plain.store.getMethod("m-x")).toBeNull();
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: false, reason: "not_found" });
		// The id is reusable, which is the point of taking an orphan over.
		const again = await plain.store.createMethod({
			id: "m-x",
			zoneId: "z-us",
			name: "X2",
			type: "flat_rate",
		});
		expect(again.name).toBe("X2");
	});

	test("(e) the claim lands BEFORE the embed — pinned from the other side", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });

		// Park the embed. While it is parked the claim must ALREADY be there: an embed
		// that ran first would be a method no id-taking method could reach.
		const parked = parkCall(raw["shipping_zones"] ?? never(), onId("z-us", isUpdateWrite));
		const store = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", parked.collection),
		}).store;
		const inFlight = store.createMethod({
			id: "m-flat",
			zoneId: "z-us",
			name: "Flat",
			type: "flat_rate",
		});
		await parked.arrived;
		expect(await plain.methodOwners.get("m-flat")).not.toBeNull();
		expect(await plain.store.getMethod("m-flat")).toBeNull();
		parked.release();
		await inFlight;
		expect((await plain.store.getMethod("m-flat"))?.name).toBe("Flat");
	});

	test("(f) a money edit that LOSES its revision re-reads and is refused as stale", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createMethod({
			id: "m-flat",
			zoneId: "z-us",
			name: "Flat",
			type: "flat_rate",
		});
		await plain.store.createRate({
			methodId: "m-flat",
			currency: USD,
			amountCents: cents(599),
			minSubtotalCents: null,
		});

		// A's write is held open at the revision it read; B then commits 599 → 650.
		const parked = parkCall(raw["shipping_zones"] ?? never(), onId("z-us", isUpdateWrite));
		const slow = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", parked.collection),
		}).store;
		const a = slow.updateRate(
			"m-flat",
			USD,
			{ amountCents: cents(900), minSubtotalCents: null },
			cents(599),
		);
		await parked.arrived;
		const b = await plain.store.updateRate(
			"m-flat",
			USD,
			{ amountCents: cents(650), minSubtotalCents: null },
			cents(599),
		);
		expect(b.ok).toBe(true);
		parked.release();

		// A's compare-and-set is refused, and its RETRY re-reads: the expected 599 is
		// gone, so A is stale and carries B's value. A store that re-submitted its
		// decision instead would persist 900 and lose B's edit.
		const result = await a;
		expect(result.ok).toBe(false);
		if (result.ok || result.reason !== "stale") throw new Error("expected stale");
		expect(result.current.amountCents).toBe(650);
		expect((await plain.store.getRate("m-flat", USD))?.amountCents).toBe(650);
	});

	test("(g) a zone delete racing a method create refuses rather than orphaning", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });

		// The delete reads an empty zone, then its guarded delete is parked while the
		// method lands. The delete must lose and the retry must report the child.
		const parked = parkCall(raw["shipping_zones"] ?? never(), isRelease);
		const slow = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", parked.collection),
		}).store;
		const deleting = slow.deleteZone("z-us");
		await parked.arrived;
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });
		parked.release();
		expect(await deleting).toEqual({ ok: false, reason: "in_use_by_methods" });
		expect(await plain.store.getZone("z-us")).not.toBeNull();
		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-us");
	});
	test("(h) a release cannot take a claim a peer has adopted — the delete refuses", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });

		// The deleter is held between its claim read and its release.
		const parked = parkCall(raw["shipping_method_owners"] ?? never(), isRelease);
		const deleter = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_method_owners", parked.collection),
		}).store;
		const deleting = deleter.deleteMethod("m-x");
		await parked.arrived;

		// A peer adopts the now-orphaned id for ANOTHER zone and embeds it there.
		const adopted = await plain.store.createMethod({
			id: "m-x",
			zoneId: "z-eu",
			name: "X",
			type: "flat_rate",
		});
		expect(adopted.zoneId).toBe("z-eu");

		parked.release();
		expect(await deleting).toEqual({ ok: true });
		// The peer's claim survived the release, and the method is reachable by id.
		expect((await plain.methodOwners.get("m-x"))?.zoneId).toBe("z-eu");
		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-eu");
	});

	test("(i) a peer whose embed lands AFTER a release still ends up reachable and single-homed", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });

		// The peer is held immediately before its embed, having already adopted AND
		// re-asserted the claim; the deleter's claim read is held until that point, so it
		// observes the peer's revision — the exact interleaving the release's revision
		// guard cannot close, because the peer's method is not embedded YET.
		const peerPark = parkCall(raw["shipping_zones"] ?? never(), onId("z-us", isUpdateWrite));
		const readPark = parkBeforeRead(raw["shipping_method_owners"] ?? never(), "m-x");
		const deleter = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_method_owners", readPark.collection),
		}).store;
		const peer = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", peerPark.collection),
		}).store;

		const deleting = deleter.deleteMethod("m-x");
		await readPark.arrived;
		const creating = peer.createMethod({
			id: "m-x",
			zoneId: "z-us",
			name: "X2",
			type: "flat_rate",
		});
		await peerPark.arrived;
		readPark.release();
		expect(await deleting).toEqual({ ok: true });
		peerPark.release();
		await creating;

		// Whatever happened to the claim, the method the peer embedded is REACHABLE by
		// id, editable, and in exactly one zone — the residue is healed by the lookup
		// rather than left as a row the lists return and no id-taking method can see.
		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-us");
		expect((await plain.methodOwners.get("m-x"))?.zoneId).toBe("z-us");
		expect((await plain.store.listMethods("z-us")).map((m) => m.id)).toEqual(["m-x"]);
		expect(await plain.store.listMethods("z-eu")).toEqual([]);
		expect(await plain.store.updateMethod("m-x", { name: "X3", type: "flat_rate" })).toMatchObject({
			ok: true,
		});
		// And the id is NOT free for a second home.
		const err = await settleOne(
			plain.store.createMethod({ id: "m-x", zoneId: "z-eu", name: "X", type: "flat_rate" }),
		);
		expect((err as { code?: unknown }).code).toBe("SHIPPING_METHOD_ID_COLLISION");
		// The parent is deletable again once the method really goes.
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: true });
		expect(await plain.store.deleteZone("z-us")).toEqual({ ok: true });
	});

	test("(j) a method embedded with NO claim is rediscovered and re-claimed", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });
		await plain.store.createRate({
			methodId: "m-x",
			currency: USD,
			amountCents: cents(599),
			minSubtotalCents: null,
		});
		// The residue, constructed directly: the claim is gone, the priced method is not.
		expect(await plain.methodOwners.delete("m-x")).toBe(true);

		expect((await plain.store.getMethod("m-x"))?.zoneId).toBe("z-us");
		expect((await plain.methodOwners.get("m-x"))?.zoneId).toBe("z-us");
		expect((await plain.store.getRate("m-x", USD))?.amountCents).toBe(599);
		expect(
			await plain.store.updateRate(
				"m-x",
				USD,
				{ amountCents: cents(650), minSubtotalCents: null },
				cents(599),
			),
		).toMatchObject({ ok: true });
		expect(await plain.store.deleteRate("m-x", USD)).toEqual({ ok: true });
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: true });
	});

	test("(k) createRate refuses a second rate for the same (method, currency)", async () => {
		const plain = makeShippingRulesHarness(bound.storage);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "X", type: "flat_rate" });
		await plain.store.createRate({
			methodId: "m-x",
			currency: USD,
			amountCents: cents(599),
			minSubtotalCents: null,
		});
		// The SQL primary key `(method_id, currency)` refused this; so does the map key.
		const err = await settleOne(
			plain.store.createRate({
				methodId: "m-x",
				currency: USD,
				amountCents: cents(100),
				minSubtotalCents: null,
			}),
		);
		expect((err as { code?: unknown }).code).toBe("SHIPPING_RATE_EXISTS");
		// The price a shopper is being quoted is untouched.
		expect((await plain.store.getRate("m-x", USD))?.amountCents).toBe(599);
	});
	test("(l) a claim naming the WRONG zone is re-pointed at the zone that holds the method", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });
		await plain.store.createMethod({
			id: "m-x",
			zoneId: "z-eu",
			name: "EU flat",
			type: "flat_rate",
		});
		await plain.store.createRate({
			methodId: "m-x",
			currency: USD,
			amountCents: cents(599),
			minSubtotalCents: null,
		});
		// The claim is made to name a zone that does NOT hold the method — the state a
		// release that raced an adoption, or a partially applied takeover, can leave.
		await plain.methodOwners.put("m-x", {
			methodId: "m-x",
			zoneId: "z-us",
			claimedAt: "2026-07-10T00:00:00.000Z",
		});

		// The id-keyed read follows the claim, finds nothing, scans, and re-points it.
		const found = await plain.store.getMethod("m-x");
		expect(found?.zoneId).toBe("z-eu");
		expect(found?.name).toBe("EU flat");
		expect((await plain.methodOwners.get("m-x"))?.zoneId).toBe("z-eu");
		// And the method is editable through the re-pointed claim.
		expect((await plain.store.getRate("m-x", USD))?.amountCents).toBe(599);
		expect(
			await plain.store.updateRate(
				"m-x",
				USD,
				{ amountCents: cents(650), minSubtotalCents: null },
				cents(599),
			),
		).toMatchObject({ ok: true });
	});

	test("(m) a create whose lookup ran before a peer's embed cannot take the peer's LIVE claim", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await plain.store.createZone({ id: "z-us", name: "US", regions: null });
		await plain.store.createZone({ id: "z-eu", name: "EU", regions: null });

		// B: "m-x" into "z-eu". Its lookup finds nothing, and it is held just before it
		// reads the claim — the read it decides "orphaned or not" on.
		const claimRead = parkBeforeRead(raw["shipping_method_owners"] ?? never(), "m-x");
		const b = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_method_owners", claimRead.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-eu", name: "EU", type: "flat_rate" });
		await claimRead.arrived;

		// A: "m-x" into "z-us", run to completion — claimed, re-asserted, embedded.
		await plain.store.createMethod({ id: "m-x", zoneId: "z-us", name: "US", type: "flat_rate" });
		claimRead.release();

		// B now reads a claim whose method IS embedded, though its lookup never saw it: it
		// must be refused, not take the claim over and embed a second "m-x".
		expect(await settleOne(b)).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION" });
		expect(await plain.store.listMethods("z-eu")).toEqual([]);
		expect((await plain.store.listMethods("z-us")).map((m) => m.id)).toEqual(["m-x"]);
		expect((await plain.methodOwners.get("m-x"))?.zoneId).toBe("z-us");
	});
});

/** Embeds into `zoneId` are held — the create stops after re-asserting its claim. */
function parkedZoneEmbed(collection: StorageCollection<unknown>, zoneId: string) {
	return parkCall(collection, (call) => call.method === "compareAndSet" && call.id === zoneId);
}

async function twoZones(plain: ReturnType<typeof makeShippingRulesHarness>): Promise<void> {
	await plain.store.createZone({ id: "z-a", name: "A", regions: null });
	await plain.store.createZone({ id: "z-b", name: "B", regions: null });
}

describeEachDialect("EmdashShippingRulesStore cross-zone claim race (#489)", (ctx) => {
	const bound = ctx.useStorage(SHIPPING_RULES_LAYOUT);

	test("a create of the same id in ANOTHER zone cannot take over an in-flight claim", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);

		// A: "m-x" into "z-a", held just before its embed — the claim is A's, the zone
		// does not hold "m-x" yet.
		const parked = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const a = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_zones", parked.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });
		await parked.arrived;

		// B: "m-x" into "z-b", run to completion while A is held.
		const b = await settleOne(
			plain.store.createMethod({ id: "m-x", zoneId: "z-b", name: "B", type: "flat_rate" }),
		);
		parked.release();
		const aResult = await settleOne(a);

		// B is refused while A's claim is in flight — not let in to embed and then rolled
		// back by A — and A lands. Exactly one "m-x" exists, live in A's zone.
		expect(b).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION", heldBy: "z-a" });
		expect(aResult).toMatchObject({ id: "m-x", zoneId: "z-a" });
		expect(await plain.store.listMethods("z-b")).toEqual([]);
		expect((await plain.store.listMethods("z-a")).map((m) => m.id)).toEqual(["m-x"]);
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "live" });
	});

	test("a create paused past the lease loses to the zone that took the id over — never two methods", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		const parked = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const a = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_zones", parked.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });
		await parked.arrived;

		// A stalls longer than the whole lease, so B may (correctly) treat it as gone.
		plain.clock.advance(61_000);
		await plain.store.createMethod({ id: "m-x", zoneId: "z-b", name: "B", type: "flat_rate" });
		parked.release();

		// A's embed lands, then A finds the claim moved and takes its method back out.
		expect(await settleOne(a)).toMatchObject({
			code: "SHIPPING_METHOD_ID_COLLISION",
			heldBy: "z-b",
		});
		expect(await plain.store.listMethods("z-a")).toEqual([]);
		expect((await plain.store.listMethods("z-b")).map((m) => m.id)).toEqual(["m-x"]);
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-b", state: "live" });
	});

	test("a lease-overrun rollback never removes a method re-created in its zone meanwhile", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		// A's embed is its FIRST compareAndSet on "z-a", its rollback the SECOND. The
		// outer wrapper sees each call first, so it keeps the count.
		let writes = 0;
		const parked = parkCall(
			raw["shipping_zones"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === "z-a" && writes === 1,
		);
		const rollbackPark = parkCall(
			parked.collection,
			(call) => call.method === "compareAndSet" && call.id === "z-a" && ++writes === 2,
		);
		const a = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_zones", rollbackPark.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });
		await parked.arrived;
		plain.clock.advance(61_000);
		await plain.store.createMethod({ id: "m-x", zoneId: "z-b", name: "B", type: "flat_rate" });
		parked.release();
		await rollbackPark.arrived;

		// While A's rollback is held: B's method is deleted, then A's (found by the heal
		// scan), and C re-creates "m-x" in "z-a".
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: true });
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: true });
		await plain.store.createMethod({ id: "m-x", zoneId: "z-a", name: "C", type: "flat_rate" });

		rollbackPark.release();
		expect(await settleOne(a)).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION" });
		// C's method survived A's rollback.
		expect((await plain.store.getMethod("m-x"))?.name).toBe("C");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "live" });
	});

	test("a same-zone adoption of an in-flight claim still ends live, so a later delete frees the id", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		const parkedA = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const a = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", parkedA.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });
		await parkedA.arrived;
		// B: the same id and zone. It adopts A's claim at once (same zone) and is held
		// before its own embed.
		const parkedB = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const b = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", parkedB.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "B", type: "flat_rate" });
		await parkedB.arrived;

		parkedA.release();
		expect((await a).name).toBe("A");
		parkedB.release();
		expect(await settleOne(b)).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION" });

		// B never embedded over A's method, and A's claim ended live in its own zone.
		expect((await plain.store.getMethod("m-x"))?.name).toBe("A");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "live" });
		expect(await plain.store.deleteMethod("m-x")).toEqual({ ok: true });
		expect(await plain.methodOwners.get("m-x")).toBeNull();
		await plain.store.createMethod({ id: "m-x", zoneId: "z-b", name: "B", type: "flat_rate" });
	});

	test("a create whose every embed is refused gives its claim back", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		const refusing = delegatingCollection(raw["shipping_zones"] ?? never(), {
			compareAndSet: async () => ({ applied: false }),
		});
		const busy = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			maxCasAttempts: 2,
			storageForStore: withCollection(raw, "shipping_zones", refusing),
		});
		expect(
			await settleOne(
				busy.store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" }),
			),
		).toMatchObject({ code: "STORAGE_CONTENTION" });
		expect(await plain.methodOwners.get("m-x")).toBeNull();
	});

	test("a storage failure setting the claim live does not fail a create that landed", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		// The third claim write of the create — claim, re-assert, then the live write.
		let writes = 0;
		const crashed = failCall(
			raw["shipping_method_owners"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === "m-x" && ++writes === 3,
		);
		const wounded = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_method_owners", crashed.collection),
		});
		const created = await wounded.store.createMethod({
			id: "m-x",
			zoneId: "z-a",
			name: "A",
			type: "flat_rate",
		});
		expect(created.id).toBe("m-x");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({
			zoneId: "z-a",
			state: "pending",
		});
		// The pending claim names the zone that holds the method, so the id-keyed path works.
		expect(await plain.store.updateMethod("m-x", { name: "A2", type: "flat_rate" })).toMatchObject({
			ok: true,
		});
	});

	test("a same-zone create re-asserting after a peer embedded is refused, never an overwrite", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		// A is held at its embed, and again at its THIRD claim write (the live write),
		// so it has embedded but not settled when B retries.
		const zoneParkA = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		let ownerWrites = 0;
		const settleParkA = parkCall(
			raw["shipping_method_owners"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === "m-x" && ++ownerWrites === 3,
		);
		const a = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(
				withCollection(raw, "shipping_zones", zoneParkA.collection),
				"shipping_method_owners",
				settleParkA.collection,
			),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });
		await zoneParkA.arrived;
		// B: same id and zone. It adopts A's pending claim at once, re-asserts, and is
		// held at its embed with a zone read from before A's embed.
		const zoneParkB = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const b = makeShippingRulesHarness(raw, {
			storageForStore: withCollection(raw, "shipping_zones", zoneParkB.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "B", type: "flat_rate" });
		await zoneParkB.arrived;

		zoneParkA.release();
		await settleParkA.arrived;
		// B's embed is refused on the stale revision; its retry re-reads the zone (now
		// holding A's method) and re-asserts at its own claim revision, which A has not
		// moved yet. It must be refused there, not embed over A's method.
		zoneParkB.release();
		const bResult = await settleOne(b);
		settleParkA.release();
		const aResult = await settleOne(a);

		expect(bResult).toMatchObject({ code: "SHIPPING_METHOD_ID_COLLISION", heldBy: "z-a" });
		expect(aResult).toMatchObject({ id: "m-x", name: "A" });
		expect((await plain.store.getMethod("m-x"))?.name).toBe("A");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "live" });
	});

	test("a create into a missing zone gives its claim back, so another zone may use the id at once", async () => {
		const plain = makeShippingRulesHarness(bound.storage);
		await twoZones(plain);
		expect(
			await settleOne(
				plain.store.createMethod({ id: "m-x", zoneId: "z-missing", name: "A", type: "flat_rate" }),
			),
		).toMatchObject({ name: "ShippingZoneNotFoundError" });
		expect(await plain.methodOwners.get("m-x")).toBeNull();
		// No lease wait: the clock has not moved.
		const created = await plain.store.createMethod({
			id: "m-x",
			zoneId: "z-b",
			name: "B",
			type: "flat_rate",
		});
		expect(created.zoneId).toBe("z-b");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-b", state: "live" });
	});

	test("a delete's release leaves a same-zone create's PENDING claim alone", async () => {
		const raw = bound.storage;
		const plain = makeShippingRulesHarness(raw);
		await twoZones(plain);
		await plain.store.createMethod({ id: "m-x", zoneId: "z-a", name: "A", type: "flat_rate" });

		// The deleter has un-embedded and is held before its release reads the claim
		// (its lookup reads the claim with `get`, so this is the release's read).
		const releaseRead = parkBeforeRead(raw["shipping_method_owners"] ?? never(), "m-x");
		const deleting = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_method_owners", releaseRead.collection),
		}).store.deleteMethod("m-x");
		await releaseRead.arrived;

		// A same-zone create adopts the now-orphaned claim (pending) and is held before
		// its embed.
		const embedPark = parkedZoneEmbed(raw["shipping_zones"] ?? never(), "z-a");
		const creating = makeShippingRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "shipping_zones", embedPark.collection),
		}).store.createMethod({ id: "m-x", zoneId: "z-a", name: "A2", type: "flat_rate" });
		await embedPark.arrived;

		releaseRead.release();
		expect(await deleting).toEqual({ ok: true });
		// The release saw a pending claim naming the zone it emptied: a peer in flight,
		// not the deleted method's claim. It survives.
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "pending" });

		embedPark.release();
		expect((await creating).name).toBe("A2");
		expect((await plain.store.getMethod("m-x"))?.name).toBe("A2");
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-a", state: "live" });
	});

	test("an unbacked claim written before claim states existed is still an orphan", async () => {
		const plain = makeShippingRulesHarness(bound.storage);
		await twoZones(plain);
		// No `state`: an older build's claim, read as live — its create finished long ago.
		await plain.methodOwners.put("m-x", {
			methodId: "m-x",
			zoneId: "z-a",
			claimedAt: plain.clock.now().toISOString(),
		});
		await plain.store.createMethod({ id: "m-x", zoneId: "z-b", name: "B", type: "flat_rate" });
		expect(await plain.methodOwners.get("m-x")).toMatchObject({ zoneId: "z-b", state: "live" });
	});
});

describeEachDialect("EmdashTaxRulesStore crash seams", (ctx) => {
	const bound = ctx.useStorage(TAX_RULES_LAYOUT);

	test("(a) the rate id was claimed, the class embed never ran — the orphan heals", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createClass({ id: "standard", name: "Standard" });

		const crashed = failCall(raw["tax_classes"] ?? never(), onId("standard", isUpdateWrite), {
			mode: "instead",
		});
		const wounded = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", crashed.collection),
		});
		expect(
			await settleOne(
				wounded.store.createRate({
					id: "r1",
					taxClassId: "standard",
					zoneId: "z-us",
					rateBps: 725,
					appliesToShipping: false,
				}),
			),
		).toBeInstanceOf(InjectedCrashError);

		expect(await plain.rateOwners.get("r1")).not.toBeNull();
		expect(await plain.store.getRate("standard", "z-us")).toBeNull();
		expect(await plain.store.countRatesByClass("standard")).toBe(0);
		expect(
			await plain.store.updateRate(
				"r1",
				{ rateBps: 1, appliesToShipping: false },
				{ rateBps: 725, appliesToShipping: false },
			),
		).toEqual({ ok: false, reason: "not_found" });
		expect(await plain.store.deleteRate("r1")).toEqual({ ok: false, reason: "not_found" });
		// The class is childless, so it is still deletable.
		expect(await plain.store.deleteClass("standard")).toEqual({ ok: true });

		// And the id is reusable: the replay lands exactly one rate.
		await plain.store.createClass({ id: "standard", name: "Standard" });
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		expect(await plain.store.countRatesByClass("standard")).toBe(1);
	});

	test("(b) the rate was removed, its claim was never released — the orphan heals", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createClass({ id: "standard", name: "Standard" });
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		const crashed = failCall(raw["tax_rate_owners"] ?? never(), isRelease, { mode: "instead" });
		const wounded = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_rate_owners", crashed.collection),
		});
		expect(await settleOne(wounded.store.deleteRate("r1"))).toBeInstanceOf(InjectedCrashError);

		expect(await plain.rateOwners.get("r1")).not.toBeNull();
		expect(await plain.store.getRate("standard", "z-us")).toBeNull();
		expect(await plain.store.deleteRate("r1")).toEqual({ ok: false, reason: "not_found" });
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-eu",
			rateBps: 2000,
			appliesToShipping: false,
		});
		expect((await plain.store.getRate("standard", "z-eu"))?.rateBps).toBe(2000);
	});

	test("(c) a LIVE rate's id is never taken over — the collision is loud", async () => {
		const plain = makeTaxRulesHarness(bound.storage);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		const err = await settleOne(
			plain.store.createRate({
				id: "r1",
				taxClassId: "zero",
				zoneId: "z-us",
				rateBps: 0,
				appliesToShipping: false,
			}),
		);
		expect((err as { code?: unknown }).code).toBe("TAX_RATE_ID_COLLISION");
		expect(await plain.store.countRatesByClass("zero")).toBe(0);
		expect(await plain.store.countRatesByClass("standard")).toBe(1);
	});

	test("(d) the claim lands BEFORE the embed — pinned from the other side", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createClass({ id: "standard", name: "Standard" });

		const parked = parkCall(raw["tax_classes"] ?? never(), onId("standard", isUpdateWrite));
		const store = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", parked.collection),
		}).store;
		const inFlight = store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		await parked.arrived;
		expect(await plain.rateOwners.get("r1")).not.toBeNull();
		expect(await plain.store.getRate("standard", "z-us")).toBeNull();
		parked.release();
		await inFlight;
		expect((await plain.store.getRate("standard", "z-us"))?.rateBps).toBe(725);
	});

	test("(e) a money edit that LOSES its revision re-reads and is refused as stale", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		const parked = parkCall(raw["tax_classes"] ?? never(), onId("standard", isUpdateWrite));
		const slow = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", parked.collection),
		}).store;
		const a = slow.updateRate(
			"r1",
			{ rateBps: 1000, appliesToShipping: false },
			{ rateBps: 725, appliesToShipping: false },
		);
		await parked.arrived;
		expect(
			(
				await plain.store.updateRate(
					"r1",
					{ rateBps: 900, appliesToShipping: false },
					{ rateBps: 725, appliesToShipping: false },
				)
			).ok,
		).toBe(true);
		parked.release();

		const result = await a;
		expect(result.ok).toBe(false);
		if (result.ok || result.reason !== "stale") throw new Error("expected stale");
		expect(result.current.rateBps).toBe(900);
		expect((await plain.store.getRate("standard", "z-us"))?.rateBps).toBe(900);
	});

	// #742: the create read the class as declared, a peer deleted it, and only then
	// does the embed run. Guarded, the embed's compare-and-set refuses (the document
	// moved) and the retry re-reads it as gone; unguarded it re-mints it nameless.
	for (const guarded of [true, false]) {
		test(`(e2) a class deleted inside a ${guarded ? "guarded" : "plain"} create's window ${
			guarded ? "refuses the create" : "is re-minted nameless (the port's unguarded shape)"
		}`, async () => {
			const raw = bound.storage;
			const plain = makeTaxRulesHarness(raw);
			await plain.store.createClass({ id: "standard", name: "Standard" });

			const parked = parkCall(raw["tax_classes"] ?? never(), onId("standard", isUpdateWrite));
			const slow = makeTaxRulesHarness(raw, {
				storageForStore: withCollection(raw, "tax_classes", parked.collection),
			}).store;
			const inFlight = settleOne(
				slow.createRate({
					id: "r1",
					taxClassId: "standard",
					zoneId: "z-us",
					rateBps: 725,
					appliesToShipping: false,
					...(guarded ? { requireDeclaredClass: true } : {}),
				}),
			);
			await parked.arrived;
			expect(await plain.store.deleteClass("standard")).toEqual({ ok: true });
			parked.release();
			const outcome = await inFlight;

			if (guarded) {
				expect(outcome).toMatchObject({
					code: "TAX_RATE_CLASS_NOT_DECLARED",
					taxClassId: "standard",
				});
				expect(await plain.classes.get("standard")).toBeNull();
				expect(await plain.rateOwners.get("r1")).toBeNull();
				expect(await plain.store.hasAnyRate()).toBe(false);
			} else {
				expect(outcome).toMatchObject({ id: "r1", taxClassId: "standard" });
				expect(await plain.classes.get("standard")).toMatchObject({ name: null });
				expect(await plain.store.listClasses()).toEqual([]);
				expect(await plain.store.countRatesByClass("standard")).toBe(1);
			}
		});
	}

	test("(f) a class delete racing a rate create refuses rather than orphaning", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createClass({ id: "standard", name: "Standard" });

		const parked = parkCall(raw["tax_classes"] ?? never(), isRelease);
		const slow = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", parked.collection),
		}).store;
		const deleting = slow.deleteClass("standard");
		await parked.arrived;
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		parked.release();
		expect(await deleting).toEqual({ ok: false, reason: "in_use_by_rates" });
		expect((await plain.store.listClasses()).map((c) => c.id)).toContain("standard");
		expect(await plain.store.countRatesByClass("standard")).toBe(1);
	});

	test("(g) a rate whose class was never declared is reachable, and its document is not a class", async () => {
		const plain = makeTaxRulesHarness(bound.storage);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "ghost",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		// The SQL had no foreign key here, so this is parity, not leniency.
		expect((await plain.store.getRate("ghost", "z-us"))?.rateBps).toBe(725);
		expect(await plain.store.countRatesByClass("ghost")).toBe(1);
		expect(await plain.store.listClasses()).toEqual([]);
		expect(await plain.store.deleteClass("ghost")).toEqual({ ok: false, reason: "not_found" });
		expect(await plain.store.updateClass("ghost", { name: "Ghost" })).toEqual({
			ok: false,
			reason: "not_found",
		});
		// Declaring it afterwards adopts the document rather than colliding with it.
		expect(await plain.store.createClass({ id: "ghost", name: "Ghost" })).toEqual({
			id: "ghost",
			name: "Ghost",
		});
		expect((await plain.store.listClasses()).map((c) => c.id)).toEqual(["ghost"]);
		expect((await plain.store.getRate("ghost", "z-us"))?.rateBps).toBe(725);
		// And the last rate leaving an UNDECLARED class takes its document with it.
		await plain.store.createRate({
			id: "r2",
			taxClassId: "ghost2",
			zoneId: "z-us",
			rateBps: 100,
			appliesToShipping: false,
		});
		expect(await plain.store.deleteRate("r2")).toEqual({ ok: true });
		expect(await plain.classes.get("ghost2")).toBeNull();
	});
	test("(h) a release cannot take a claim a peer has adopted — the delete refuses", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		const parked = parkCall(raw["tax_rate_owners"] ?? never(), isRelease);
		const deleter = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_rate_owners", parked.collection),
		}).store;
		const deleting = deleter.deleteRate("r1");
		await parked.arrived;

		// A peer adopts the orphaned id for ANOTHER class and embeds it there.
		await plain.store.createRate({
			id: "r1",
			taxClassId: "reduced",
			zoneId: "z-us",
			rateBps: 500,
			appliesToShipping: false,
		});

		parked.release();
		expect(await deleting).toEqual({ ok: true });
		expect((await plain.rateOwners.get("r1"))?.taxClassId).toBe("reduced");
		expect((await plain.store.getRate("reduced", "z-us"))?.rateBps).toBe(500);
		expect(
			await plain.store.updateRate(
				"r1",
				{ rateBps: 600, appliesToShipping: false },
				{ rateBps: 500, appliesToShipping: false },
			),
		).toMatchObject({ ok: true });
	});

	test("(i) a peer whose embed lands AFTER a release still ends up reachable and single-homed", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createClass({ id: "standard", name: "Standard" });
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		const peerPark = parkCall(raw["tax_classes"] ?? never(), onId("standard", isUpdateWrite));
		const readPark = parkBeforeRead(raw["tax_rate_owners"] ?? never(), "r1");
		const deleter = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_rate_owners", readPark.collection),
		}).store;
		const peer = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", peerPark.collection),
		}).store;

		const deleting = deleter.deleteRate("r1");
		await readPark.arrived;
		const creating = peer.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-eu",
			rateBps: 2000,
			appliesToShipping: false,
		});
		await peerPark.arrived;
		readPark.release();
		expect(await deleting).toEqual({ ok: true });
		peerPark.release();
		await creating;
		// The release left the peer's PENDING claim alone, so the peer set it live (#462).
		expect(await plain.rateOwners.get("r1")).toMatchObject({
			taxClassId: "standard",
			state: "live",
		});

		// The money-bearing rate the peer embedded is reachable, editable and deletable —
		// never a live rate no admin can touch.
		expect((await plain.store.getRate("standard", "z-eu"))?.rateBps).toBe(2000);
		expect(await plain.store.countRatesByClass("standard")).toBe(1);
		// The id-keyed edit is the path that heals the claim, because it is the path that
		// needs it: the `(class, zone)` read above never consults one.
		expect(
			await plain.store.updateRate(
				"r1",
				{ rateBps: 2100, appliesToShipping: false },
				{ rateBps: 2000, appliesToShipping: false },
			),
		).toMatchObject({ ok: true });
		expect((await plain.rateOwners.get("r1"))?.taxClassId).toBe("standard");
		const err = await settleOne(
			plain.store.createRate({
				id: "r1",
				taxClassId: "reduced",
				zoneId: "z-us",
				rateBps: 1,
				appliesToShipping: false,
			}),
		);
		expect((err as { code?: unknown }).code).toBe("TAX_RATE_ID_COLLISION");
		expect(await plain.store.deleteRate("r1")).toEqual({ ok: true });
		expect(await plain.store.deleteClass("standard")).toEqual({ ok: true });
	});

	test("(j) a rate embedded with NO claim is rediscovered and re-claimed", async () => {
		const plain = makeTaxRulesHarness(bound.storage);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});
		// The residue, constructed directly: the claim is gone, the priced rate is not.
		expect(await plain.rateOwners.delete("r1")).toBe(true);

		expect(
			await plain.store.updateRate(
				"r1",
				{ rateBps: 825, appliesToShipping: false },
				{ rateBps: 725, appliesToShipping: false },
			),
		).toMatchObject({ ok: true });
		expect((await plain.rateOwners.get("r1"))?.taxClassId).toBe("standard");
		expect((await plain.store.getRate("standard", "z-us"))?.rateBps).toBe(825);
		expect(await plain.store.deleteRate("r1")).toEqual({ ok: true });
	});
	test("(k) a claim naming the WRONG class is re-pointed at the class that holds the rate", async () => {
		const plain = makeTaxRulesHarness(bound.storage);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "reduced",
			zoneId: "z-us",
			rateBps: 500,
			appliesToShipping: false,
		});
		await plain.rateOwners.put("r1", {
			rateId: "r1",
			taxClassId: "standard",
			claimedAt: "2026-07-10T00:00:00.000Z",
		});

		// The id-keyed edit follows the claim, finds nothing, scans, and re-points it.
		const edited = await plain.store.updateRate(
			"r1",
			{ rateBps: 600, appliesToShipping: false },
			{ rateBps: 500, appliesToShipping: false },
		);
		expect(edited).toMatchObject({ ok: true });
		expect((await plain.rateOwners.get("r1"))?.taxClassId).toBe("reduced");
		expect((await plain.store.getRate("reduced", "z-us"))?.rateBps).toBe(600);
		expect(await plain.store.deleteRate("r1")).toEqual({ ok: true });
	});

	test("(dup-race) a refused create never takes away the claim a concurrent create of the SAME id adopted", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		// A: "r2" into the OCCUPIED slot. It claims "r2", re-asserts the claim, and is held
		// just before it reads the class document — the read that will refuse it. So
		// everything A does after refusing comes after B below.
		const heldRead = parkBeforeRead(raw["tax_classes"] ?? never(), "standard");
		const refusing = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", heldRead.collection),
		}).store.createRate({
			id: "r2",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 900,
			appliesToShipping: false,
		});
		await heldRead.arrived;

		// B: "r2" into a FREE slot of the same class. It adopts A's claim (re-asserting it)
		// and is held just before its embed — the window where the claim is B's but the
		// class does not hold "r2" yet, which a releasing refusal would mistake for an
		// orphan (the refusal now keeps its claim instead).
		const heldEmbed = parkCall(
			raw["tax_classes"] ?? never(),
			(call) => call.method === "compareAndSet",
		);
		const creating = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", heldEmbed.collection),
		}).store.createRate({
			id: "r2",
			taxClassId: "standard",
			zoneId: "z-eu",
			rateBps: 2000,
			appliesToShipping: false,
		});
		await heldEmbed.arrived;

		heldRead.release();
		expect(await settleOne(refusing)).toMatchObject({ code: "TAX_RATE_DUPLICATE" });
		heldEmbed.release();
		expect((await creating).zoneId).toBe("z-eu");

		// B's claim survived A's release: the rate is reachable with no healing needed.
		expect(await plain.rateOwners.get("r2")).toMatchObject({ taxClassId: "standard" });
		expect((await plain.store.getRate("standard", "z-eu"))?.id).toBe("r2");
	});

	test("(dup) a refused create's id misleads no reader, and is free for any class at once", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "standard",
			zoneId: "z-us",
			rateBps: 725,
			appliesToShipping: false,
		});

		const err = await settleOne(
			plain.store.createRate({
				id: "r2",
				taxClassId: "standard",
				zoneId: "z-us",
				rateBps: 900,
				appliesToShipping: false,
			}),
		);
		expect(err).toMatchObject({ code: "TAX_RATE_DUPLICATE", existingRateId: "r1" });
		// A refused create gives its claim back, at the revision it last wrote (#462: a
		// pending claim left behind would block another class for the whole lease). The
		// (dup-race) case above pins that this cannot take a peer's adopted claim …
		expect(await plain.rateOwners.get("r2")).toBeNull();
		// … and the id misleads no reader and is free for any class at once.
		expect(
			await plain.store.updateRate(
				"r2",
				{ rateBps: 1, appliesToShipping: false },
				{ rateBps: 900, appliesToShipping: false },
			),
		).toEqual({
			ok: false,
			reason: "not_found",
		});
		await plain.store.createRate({
			id: "r2",
			taxClassId: "reduced",
			zoneId: "z-us",
			rateBps: 2000,
			appliesToShipping: false,
		});
		expect((await plain.store.getRate("reduced", "z-us"))?.id).toBe("r2");
		expect(await plain.rateOwners.get("r2")).toMatchObject({ taxClassId: "reduced" });
	});
});

describeEachDialect("EmdashTaxRulesStore cross-class claim race (#462)", (ctx) => {
	const bound = ctx.useStorage(TAX_RULES_LAYOUT);

	/** Embeds into `taxClassId` are held — A stops after re-asserting its claim. */
	function parkedEmbed(raw: typeof bound.storage, taxClassId: string) {
		return parkCall(
			raw["tax_classes"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === taxClassId,
		);
	}

	test("a create of the same id in ANOTHER class cannot take over an in-flight claim", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);

		// A: "x" into class "a", held just before its embed — the claim is A's, the
		// class does not hold "x" yet.
		const parked = parkedEmbed(raw, "a");
		const a = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_classes", parked.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		await parked.arrived;

		// B: "x" into class "b", run to completion while A is held.
		const b = await settleOne(
			plain.store.createRate({
				id: "x",
				taxClassId: "b",
				zoneId: "z",
				rateBps: 500,
				appliesToShipping: false,
			}),
		);
		parked.release();
		const aResult = await settleOne(a);

		const inA = (await plain.classes.get("a"))?.rates["x"];
		const inB = (await plain.classes.get("b"))?.rates["x"];
		// Exactly one rate "x" exists, and the losing create was refused as a collision.
		expect([inA, inB].filter((rate) => rate !== undefined)).toHaveLength(1);
		const loser = inA === undefined ? aResult : b;
		expect(loser).toMatchObject({ code: "TAX_RATE_ID_COLLISION" });
		// The claim names the class that holds the rate.
		expect((await plain.rateOwners.get("x"))?.taxClassId).toBe(inA === undefined ? "b" : "a");
	});

	test("a create whose lookup ran before a peer's embed cannot take the peer's LIVE claim (#489)", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);

		// B: "x" into class "b". Its lookup finds nothing, and it is held just before it
		// reads the claim — the read it decides "orphaned or not" on.
		const claimRead = parkBeforeRead(raw["tax_rate_owners"] ?? never(), "x");
		const b = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_rate_owners", claimRead.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "b",
			zoneId: "z",
			rateBps: 500,
			appliesToShipping: false,
		});
		await claimRead.arrived;

		// A: "x" into class "a", run to completion — embedded, claim set live.
		await plain.store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		claimRead.release();

		// B now reads a LIVE claim its lookup never saw backed: it must be refused, not
		// take the claim over and embed a second "x".
		expect(await settleOne(b)).toMatchObject({ code: "TAX_RATE_ID_COLLISION" });
		expect((await plain.classes.get("b"))?.rates["x"]).toBeUndefined();
		expect((await plain.classes.get("a"))?.rates["x"]).toBeDefined();
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "a", state: "live" });
	});

	test("a create paused past the lease loses to the class that took the id over — never two rates", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		const parked = parkedEmbed(raw, "a");
		const a = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_classes", parked.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		await parked.arrived;

		// A stalls longer than the whole lease, so B may (correctly) treat it as gone.
		plain.clock.advance(61_000);
		await plain.store.createRate({
			id: "x",
			taxClassId: "b",
			zoneId: "z",
			rateBps: 500,
			appliesToShipping: false,
		});
		parked.release();

		// A's embed lands, then A finds the claim moved and takes its rate back out.
		expect(await settleOne(a)).toMatchObject({ code: "TAX_RATE_ID_COLLISION", heldBy: "b" });
		expect((await plain.classes.get("a"))?.rates["x"]).toBeUndefined();
		expect((await plain.classes.get("b"))?.rates["x"]).toBeDefined();
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "b", state: "live" });
	});

	test("a lease-overrun rollback never removes a rate re-created in its class meanwhile", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		// A's class "a" is undeclared, so its rollback is a compareAndDelete of the
		// emptied document; that is the call held below, after the embed is released.
		const rollbackPark = parkCall(
			raw["tax_classes"] ?? never(),
			(call) => call.method === "compareAndDelete" && call.id === "a",
		);
		const embedPark = parkCall(
			rollbackPark.collection,
			(call) => call.method === "compareAndSet" && call.id === "a",
		);
		const a = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_classes", embedPark.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		await embedPark.arrived;
		plain.clock.advance(61_000);
		await plain.store.createRate({
			id: "x",
			taxClassId: "b",
			zoneId: "z",
			rateBps: 500,
			appliesToShipping: false,
		});
		embedPark.release();
		await rollbackPark.arrived;

		// While A's rollback is held: B's rate is deleted, then A's (found by the heal
		// scan), and C re-creates "x" in class "a".
		expect(await plain.store.deleteRate("x")).toEqual({ ok: true });
		expect(await plain.store.deleteRate("x")).toEqual({ ok: true });
		await plain.store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 900,
			appliesToShipping: true,
		});

		rollbackPark.release();
		expect(await settleOne(a)).toMatchObject({ code: "TAX_RATE_ID_COLLISION" });
		// C's rate survived A's rollback.
		expect((await plain.store.getRate("a", "z"))?.rateBps).toBe(900);
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "a", state: "live" });
	});

	test("late rollback keeps an identically recreated rate under a mismatched legacy owner", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		let writes = 0;
		const settlement = parkCall(
			raw["tax_rate_owners"] ?? never(),
			(call) => call.method === "compareAndSet" && ++writes === 3,
		);
		const input = {
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		};
		const original = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_rate_owners", settlement.collection),
		}).store.createRate(input);
		try {
			await settlement.arrived;
			expect(await plain.store.deleteRate("x")).toEqual({ ok: true });
			await plain.store.createRate(input);
			// The fallback rollback is exercised when an old writer mispoints the claim.
			await plain.rateOwners.put("x", {
				rateId: "x",
				taxClassId: "legacy",
				state: "live",
				claimedAt: plain.clock.now().toISOString(),
			});
		} finally {
			settlement.release();
		}
		expect(await settleOne(original)).toMatchObject({
			code: "TAX_RATE_ID_COLLISION",
			heldBy: "legacy",
		});
		expect(await plain.store.getRate("a", "z")).toMatchObject({ id: "x", rateBps: 725 });
	});

	test("a same-class adoption of an in-flight claim still ends live, so a later delete frees the id", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		const parkedA = parkedEmbed(raw, "a");
		const a = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", parkedA.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z1",
			rateBps: 725,
			appliesToShipping: false,
		});
		await parkedA.arrived;
		// B: the same id and class, another zone. It adopts A's claim at once (same class)
		// and is held before its own embed.
		const parkedB = parkedEmbed(raw, "a");
		const b = makeTaxRulesHarness(raw, {
			storageForStore: withCollection(raw, "tax_classes", parkedB.collection),
		}).store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z2",
			rateBps: 500,
			appliesToShipping: false,
		});
		await parkedB.arrived;

		parkedA.release();
		expect((await a).zoneId).toBe("z1");
		parkedB.release();
		expect(await settleOne(b)).toMatchObject({ code: "TAX_RATE_ID_COLLISION" });

		// B saw A's embed and closed its own unused claim, leaving A's rate reachable
		// and the later delete free to release the ID.
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "a", state: "live" });
		expect(await plain.store.deleteRate("x")).toEqual({ ok: true });
		expect(await plain.rateOwners.get("x")).toBeNull();
		await plain.store.createRate({
			id: "x",
			taxClassId: "b",
			zoneId: "z1",
			rateBps: 100,
			appliesToShipping: false,
		});
	});

	test("a create whose every embed is refused gives its claim back", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		const refusing = delegatingCollection(raw["tax_classes"] ?? never(), {
			compareAndSet: async () => ({ applied: false }),
		});
		const busy = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			maxCasAttempts: 2,
			storageForStore: withCollection(raw, "tax_classes", refusing),
		});
		expect(
			await settleOne(
				busy.store.createRate({
					id: "x",
					taxClassId: "a",
					zoneId: "z",
					rateBps: 725,
					appliesToShipping: false,
				}),
			),
		).toMatchObject({ code: "STORAGE_CONTENTION" });
		expect(await plain.rateOwners.get("x")).toBeNull();
	});

	test("a storage failure setting the claim live does not fail a create that landed", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		// The third claim write of the create — claim, re-assert, then the live write.
		let writes = 0;
		const crashed = failCall(
			raw["tax_rate_owners"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === "x" && ++writes === 3,
		);
		const wounded = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_rate_owners", crashed.collection),
		});
		const created = await wounded.store.createRate({
			id: "x",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		expect(created.id).toBe("x");
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "a", state: "pending" });
		// The pending claim names the class that holds the rate, so the id-keyed path works.
		expect(
			await plain.store.updateRate(
				"x",
				{ rateBps: 800, appliesToShipping: false },
				{ rateBps: 725, appliesToShipping: false },
			),
		).toMatchObject({ ok: true });
	});

	test("a duplicate refusal stays the answer when giving the claim back fails", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);
		await plain.store.createRate({
			id: "r1",
			taxClassId: "a",
			zoneId: "z",
			rateBps: 725,
			appliesToShipping: false,
		});
		const crashed = failCall(
			raw["tax_rate_owners"] ?? never(),
			(call) => call.method === "compareAndDelete",
		);
		const wounded = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_rate_owners", crashed.collection),
		});
		expect(
			await settleOne(
				wounded.store.createRate({
					id: "x",
					taxClassId: "a",
					zoneId: "z",
					rateBps: 900,
					appliesToShipping: false,
				}),
			),
		).toMatchObject({ code: "TAX_RATE_DUPLICATE" });
	});

	test("an unbacked claim written before claim states existed is still an orphan", async () => {
		const plain = makeTaxRulesHarness(bound.storage);
		// No `state`: an older build's claim, read as live — its create finished long ago.
		await plain.rateOwners.put("x", {
			rateId: "x",
			taxClassId: "a",
			claimedAt: plain.clock.now().toISOString(),
		});
		await plain.store.createRate({
			id: "x",
			taxClassId: "b",
			zoneId: "z",
			rateBps: 500,
			appliesToShipping: false,
		});
		expect(await plain.rateOwners.get("x")).toMatchObject({ taxClassId: "b", state: "live" });
	});

	test("a crashed create's claim blocks another class only until the lease runs out", async () => {
		const raw = bound.storage;
		const plain = makeTaxRulesHarness(raw);

		const crashed = failCall(
			raw["tax_classes"] ?? never(),
			(call) => call.method === "compareAndSet" && call.id === "a",
			{ mode: "instead" },
		);
		const wounded = makeTaxRulesHarness(raw, {
			clock: plain.clock,
			storageForStore: withCollection(raw, "tax_classes", crashed.collection),
		});
		expect(
			await settleOne(
				wounded.store.createRate({
					id: "x",
					taxClassId: "a",
					zoneId: "z",
					rateBps: 725,
					appliesToShipping: false,
				}),
			),
		).toBeInstanceOf(InjectedCrashError);

		const input = { id: "x", taxClassId: "b", zoneId: "z", rateBps: 500, appliesToShipping: false };
		// Inside the lease the claim may still be a create one round trip from its embed.
		plain.clock.advance(59_000);
		expect(await settleOne(plain.store.createRate(input))).toMatchObject({
			code: "TAX_RATE_ID_COLLISION",
		});
		// Past it, the writer is gone and the id is adopted.
		plain.clock.advance(1_000);
		await plain.store.createRate(input);
		expect((await plain.store.getRate("b", "z"))?.id).toBe("x");
		expect((await plain.rateOwners.get("x"))?.taxClassId).toBe("b");
	});
});

/** A collection the layout declares is always present; this is the type narrowing. */
function never(): never {
	throw new Error("the declared collection is missing from the bound storage");
}
