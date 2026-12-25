import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	addLine,
	cartMutationKey,
	createCart,
	currency,
	expireHolds,
	idempotencyKey,
	productId,
	sku,
} from "@urumi.ai/otta-domain";
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import Database from "better-sqlite3";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import {
	adjustClaimId,
	APPLIED_MOVEMENT_RING_SIZE,
	collectionOf,
	EmdashInventoryStore,
	INVENTORY_COLLECTION,
	INVENTORY_MOVEMENTS_COLLECTION,
	type InventoryDoc,
	InventoryMovementRecoveryError,
	type MovementClaimDoc,
	PRODUCT_COMMERCE_COLLECTION,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	type ReservationIndexDoc,
	SKU_OWNERS_COLLECTION,
	type StorageAccess,
	stockClaimId,
	uuidIdGen,
} from "../src/index.js";
import { CART_LAYOUT } from "./cart-collections.js";
import { type CartHarness, makeCartHarness } from "./cart-harness.js";
import { makeSqliteStorage } from "./describe-each-dialect.js";
import {
	failCall,
	InjectedCrashError,
	isClaimWrite,
	isUpdateWrite,
	nthCall,
	onId,
	stoppingStorage,
	withCollection,
} from "./helpers/fault-injection.js";
import { requirePython3 } from "./helpers/python.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { makeProductCommerceHarness } from "./product-commerce-harness.js";

// Each test starts several Python processes, which can take seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const script = fileURLToPath(
	new URL("../../../scripts/check-inventory-cutover.py", import.meta.url),
);
const clock = new FixedClock(new Date("2026-07-10T00:00:00.000Z"));
let db: Awaited<ReturnType<typeof makeSqliteStorage>>;
let directory: string;
let copies = 0;

beforeAll(async () => {
	requirePython3();
	db = await makeSqliteStorage({ ...CART_LAYOUT, ...PRODUCT_COMMERCE_LAYOUT });
	directory = mkdtempSync(join(tmpdir(), "otta-cutover-"));
});
beforeEach(async () => db.reset());
afterAll(async () => {
	await db?.close();
	if (directory) rmSync(directory, { recursive: true });
});

function store(storage: StorageAccess = db.storage) {
	return new EmdashInventoryStore({ storage, clock, idGen: uuidIdGen });
}

async function snapshot() {
	const path = join(directory, `snapshot-${++copies}.sqlite`);
	await sql`VACUUM INTO ${path}`.execute(db.db);
	return path;
}

/** Soon after the fixtures' clock, so that their deadlines are not long past. */
const CHECKED_AT = ["--now", "2026-07-10T02:00:00.000Z"];

function report(path: string, status: number, ...args: string[]) {
	const bytes = readFileSync(path);
	const files = readdirSync(directory);
	const result = spawnSync("python3", [script, path, ...CHECKED_AT, ...args], {
		encoding: "utf8",
		timeout: 30_000,
	});
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	const output = JSON.parse(result.stdout);
	expect(result.status, result.stdout).toBe(status);
	expect(readFileSync(path).equals(bytes)).toBe(true);
	expect(readdirSync(directory)).toEqual(files);
	return output;
}

/** A cart-held reserve as an add leaves it: the units taken and the deadline stamped. */
async function reserve(inventory: EmdashInventoryStore, stockSku: string, key: string, qty = 2) {
	const result = await inventory.reserve(stockSku, qty, idempotencyKey(key));
	if (!result.ok) throw new Error("fixture reserve failed");
	await inventory.stampHoldDeadline(result.reservationId, "2026-07-10T00:15:00.000Z");
	return result.reservationId;
}

async function makeLegacyClaim(ident: string, pending: boolean) {
	const movements = collectionOf<MovementClaimDoc>(db.storage, INVENTORY_MOVEMENTS_COLLECTION);
	const claim = await movements.get(ident);
	if (!claim) throw new Error("movement fixture has no claim");
	delete claim.evictionSafe;
	if (pending) delete claim.applied;
	await movements.put(ident, claim);
}

test("reads a migrated snapshot with current and legacy terminal records, stock and both owner kinds", async () => {
	const catalog = makeProductCommerceHarness(db.storage);
	const product = productId("catalog");
	await catalog.store.upsert({ productId: product, sku: sku("A") }, idempotencyKey("seed"));
	const variant = await catalog.store.upsertVariant(
		{ productId: product, variantKey: "size" },
		idempotencyKey("declare"),
	);
	await expect(
		catalog.store.updateVariantFields(
			{ productId: product, variantKey: "size", sku: sku("V") },
			idempotencyKey("assign"),
			variant.updatedAt.toISOString(),
		),
	).resolves.toMatchObject({ ok: true });
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const held = await reserve(inventory, "A", "active");
	await inventory.adjust(held, 3, idempotencyKey("shared:key"));
	await inventory.restock("A", 5, idempotencyKey("shared:key"));
	await makeLegacyClaim(adjustClaimId("shared:key"), false);
	const committed = await reserve(inventory, "A", "committed");
	await inventory.commit(committed);
	await expect(inventory.reserve("A", 100, idempotencyKey("refused"))).resolves.toMatchObject({
		ok: false,
	});
	await expect(inventory.getOnHand("A")).resolves.toBe(10);
	await sql`INSERT INTO _plugin_storage (plugin_id, collection, id, data)
		VALUES ('another-plugin', 'inventory', 'A', '{}')`.execute(db.db);

	const output = report(await snapshot(), 0);
	expect(output).toMatchObject({
		status: "no_findings",
		plugin_id: "otta",
		rows: {
			inventory: 1,
			reservation_keys: 3,
			reservation_index: 2,
			inventory_movements: 2,
			product_commerce: 1,
			sku_owners: 2,
		},
		counts: {},
	});
});

test("ignores unrelated stock fields and validates adjustment reservation IDs", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const movements = collectionOf<unknown>(db.storage, INVENTORY_MOVEMENTS_COLLECTION);
	const badIds = [[], {}, null, false, 0, ""];
	for (const [index, reservationId] of badIds.entries()) {
		const key = idempotencyKey(`shape-${index}`);
		await inventory.restock("A", 1, key);
		const ident = stockClaimId(key);
		const claim = await movements.get(ident);
		if (!claim || typeof claim !== "object") throw new Error("missing stock fixture");
		await movements.put(ident, { ...claim, reservationId });
	}
	expect(report(await snapshot(), 0).counts).toEqual({});

	for (const [index, reservationId] of badIds.entries()) {
		const key = `pending-${index}`;
		const fields = { sku: "A", createdAt: clock.now().toISOString() };
		await movements.put(stockClaimId(key), {
			...fields,
			kind: "stock",
			direction: "removal",
			qty: 1,
			reservationId,
		});
		await movements.put(adjustClaimId(key), {
			...fields,
			kind: "adjust",
			reservationId,
			reserveKey: "hold",
			fromQty: 1,
			toQty: 2,
		});
	}
	expect(report(await snapshot(), 1)).toMatchObject({
		status: "review",
		counts: { invalid_movement_claim: badIds.length, pending_movement: badIds.length },
	});
});

test.each(["committed", "released"] as const)(
	"reports a real %s marker and the new adapter reconciles it exactly once",
	async (state) => {
		const inventory = store();
		await inventory.seedOnHand("A", 10);
		const rid = await reserve(inventory, "A", "hold");
		const raw = collectionOf<ReservationIndexDoc>(db.storage, RESERVATION_INDEX_COLLECTION);
		const interrupted = failCall(raw, onId(rid, isUpdateWrite));
		const writer = store(
			withCollection(db.storage, RESERVATION_INDEX_COLLECTION, interrupted.collection),
		);
		const settle = (adapter: EmdashInventoryStore) =>
			state === "committed" ? adapter.commit(rid) : adapter.releaseHeld(rid);
		await expect(settle(writer)).rejects.toBeInstanceOf(InjectedCrashError);
		const qty = state === "committed" ? 8 : 10;
		await expect(inventory.getOnHand("A")).resolves.toBe(qty);
		const old = await snapshot();
		expect(report(old, 1)).toMatchObject({
			counts: { settlement_marker: 1 },
			examples: [{ code: "settlement_marker", reservation: rid, state, archived: false }],
		});

		await settle(inventory);
		await settle(inventory);
		await expect(inventory.getOnHand("A")).resolves.toBe(qty);
		await expect(raw.get(rid)).resolves.toMatchObject({ terminalState: state });
		expect(report(await snapshot(), 0).counts).toEqual({});
		expect(report(old, 1).counts).toEqual({ settlement_marker: 1 });
	},
);

test("separates an archived settlement waiting for marker cleanup", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const rid = await reserve(inventory, "A", "hold");
	const rows = collectionOf<InventoryDoc>(db.storage, INVENTORY_COLLECTION);
	const interrupted = failCall(rows, nthCall(2, onId("A", isUpdateWrite)));
	const writer = store(withCollection(db.storage, INVENTORY_COLLECTION, interrupted.collection));
	await expect(writer.releaseHeld(rid)).rejects.toBeInstanceOf(InjectedCrashError);
	expect(report(await snapshot(), 1)).toMatchObject({
		counts: { settlement_marker: 1 },
		examples: [{ code: "settlement_marker", reservation: rid, state: "released", archived: true }],
	});
	await expect(inventory.releaseHeld(rid)).resolves.toBe(true);
	await expect(inventory.getOnHand("A")).resolves.toBe(10);
	expect(report(await snapshot(), 0).counts).toEqual({});
});

test("rehearses replay of the legacy hold-pruned release shape", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const rid = await reserve(inventory, "A", "legacy-release");
	await inventory.releaseHeld(rid);
	const index = collectionOf<ReservationIndexDoc>(db.storage, RESERVATION_INDEX_COLLECTION);
	// The older release wrote the returned stock and removed the hold before archiving.
	await index.put(rid, { sku: "A", idempotencyKey: "legacy-release" });
	const before = await snapshot();
	expect(report(before, 1).counts).toEqual({ unarchived_reserve_success: 1 });
	await expect(inventory.releaseHeld(rid)).resolves.toBe(true);
	await expect(inventory.releaseHeld(rid)).resolves.toBe(true);
	await expect(inventory.getOnHand("A")).resolves.toBe(10);
	await expect(index.get(rid)).resolves.toMatchObject({ terminalState: "released" });
	expect(report(await snapshot(), 0).counts).toEqual({});
});

test("reports a reserve interrupted just after the claim, then checks same-key retry", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const raw = collectionOf(db.storage, RESERVATION_KEYS_COLLECTION);
	const key = idempotencyKey("reserve");
	const writer = store(
		withCollection(
			db.storage,
			RESERVATION_KEYS_COLLECTION,
			failCall(raw, onId(key, isClaimWrite), { mode: "after" }).collection,
		),
	);
	await expect(writer.reserve("A", 2, key)).rejects.toBeInstanceOf(InjectedCrashError);
	const output = report(await snapshot(), 1);
	expect(output.counts).toEqual({ pending_reserve: 1 });
	expect(output.examples[0]).toMatchObject({ id: key });
	const { reservation } = output.examples[0];
	await expect(inventory.reserve("A", 2, key)).resolves.toEqual({
		ok: true,
		reservationId: reservation,
	});
	await expect(inventory.getOnHand("A")).resolves.toBe(8);
	expect(report(await snapshot(), 1).counts).toEqual({ hold_without_deadline: 1 });
	await inventory.stampHoldDeadline(reservation, "2026-07-10T00:15:00.000Z");
	expect(report(await snapshot(), 0).counts).toEqual({});
});

const USD = currency("USD");
const PAST_TTL_MS = 16 * 60_000;

test("passes a store whose cart, order and expired holds are all accounted for", async () => {
	const h = makeCartHarness(db.storage);
	await h.seedStock("A", 10);
	const lapsed = await createCart(h.deps, USD);
	await addLine(h.deps, lapsed, sku("A"), null, 1, idempotencyKey("lapsed"));
	h.advance(PAST_TTL_MS);
	await expect(expireHolds(h.deps)).resolves.toBe(1);
	const cart = await createCart(h.deps, USD);
	await addLine(h.deps, cart, sku("A"), null, 2, idempotencyKey("waiting"));
	const ordered = await h.inventory.reserve("A", 3, idempotencyKey("ordered"));
	if (!ordered.ok) throw new Error("fixture reserve failed");
	const now = h.clock.now().toISOString();
	const later = new Date(h.clock.now().getTime() + PAST_TTL_MS).toISOString();
	await h.inventory.stampHoldDeadline(ordered.reservationId, later);
	await expect(
		h.inventory.adopt({
			reservationId: ordered.reservationId,
			orderId: "order",
			now,
			holdExpiresAt: later,
		}),
	).resolves.toEqual({ ok: true });
	await expect(h.onHand("A")).resolves.toBe(5);
	expect(report(await snapshot(), 0).counts).toEqual({});
});

/**
 * Holds an older release could strand. The add stops before its stock debit, or just
 * after it, and the sweep has already given up on the add. The report has to name each
 * one, because the new version's sweeps do not return these units by themselves.
 */
async function interruptedAdd(h: CartHarness, mode: "instead" | "after") {
	await h.seedStock("A", 10);
	const cart = await createCart(h.deps, USD);
	const request = idempotencyKey("add");
	const crash = failCall(h.inventoryDocs, onId("A", isUpdateWrite), { mode });
	const writer = makeCartHarness(
		withCollection(db.storage, INVENTORY_COLLECTION, crash.collection),
	);
	const add = (harness: CartHarness) => addLine(harness.deps, cart, sku("A"), null, 2, request);
	await expect(add(writer)).rejects.toBeInstanceOf(InjectedCrashError);
	return { key: cartMutationKey(cart, request), retry: () => add(h) };
}

/** Everything the new version runs by itself for a cart hold, well past every deadline. */
async function sweepRepeatedly(h: CartHarness) {
	for (let tick = 0; tick < 3; tick++) {
		h.advance(PAST_TTL_MS);
		await expireHolds(h.deps);
	}
}

test("names a hold whose deadline is long past, which no sweep is finding", async () => {
	const h = makeCartHarness(db.storage);
	await h.seedStock("A", 10);
	// Its deadline was stamped, but the cart has no line or open add that leads to it.
	await reserve(h.inventory, "A", "forgotten");
	const path = await snapshot();
	// A closed store sweeps nothing, so a deadline that has just passed is ordinary.
	expect(report(path, 0, "--now", "2026-07-11T00:15:00.000Z").counts).toEqual({});
	expect(report(path, 1, "--now", "2026-07-11T00:15:01.000Z")).toMatchObject({
		counts: { hold_long_expired: 1 },
		examples: [{ code: "hold_long_expired", id: "A", qty: 2 }],
	});
	await sweepRepeatedly(h);
	await expect(h.onHand("A")).resolves.toBe(8);

	const doc = await h.inventoryDocs.get("A");
	const hold = doc?.holds.forgotten;
	if (!doc || !hold) throw new Error("missing fixture hold");
	await h.inventoryDocs.put("A", { ...doc, holds: { forgotten: { ...hold, expiresAt: "soon" } } });
	expect(report(await snapshot(), 1).counts).toEqual({ invalid_hold_deadline: 1 });
});

test("keeps naming an add that expired before it took stock, and says it holds none", async () => {
	const h = makeCartHarness(db.storage);
	const { key } = await interruptedAdd(h, "instead");
	expect(report(await snapshot(), 1).counts).toEqual({ pending_reserve: 1 });
	await sweepRepeatedly(h);
	await expect(h.onHand("A")).resolves.toBe(10);
	expect(report(await snapshot(), 1)).toMatchObject({
		counts: { pending_reserve: 1 },
		examples: [{ code: "pending_reserve", id: key }],
	});
});

test("names units taken by a reserve that never recorded its answer", async () => {
	const h = makeCartHarness(db.storage);
	const { key } = await interruptedAdd(h, "after");
	await expect(h.onHand("A")).resolves.toBe(8);
	expect(report(await snapshot(), 1)).toMatchObject({
		counts: { pending_reserve_with_hold: 1 },
		examples: [{ code: "pending_reserve_with_hold", id: key, sku: "A", qty: 2 }],
	});
	// The cart still knows this add, so its expiry returns the units.
	await sweepRepeatedly(h);
	await expect(h.onHand("A")).resolves.toBe(10);
	expect(report(await snapshot(), 0).counts).toEqual({});
});

test("names the hold an older release left when an expired add was sent again", async () => {
	const h = makeCartHarness(db.storage);
	const { key, retry } = await interruptedAdd(h, "instead");
	await sweepRepeatedly(h);
	// The older add reserved, was refused its cart line and stopped there.
	await expect(h.inventory.reserve("A", 2, key)).resolves.toMatchObject({ ok: true });
	const before = report(await snapshot(), 1);
	expect(before).toMatchObject({
		counts: { hold_without_deadline: 1 },
		examples: [{ code: "hold_without_deadline", id: "A", qty: 2 }],
	});

	await sweepRepeatedly(h);
	await expect(h.onHand("A")).resolves.toBe(8);
	expect(report(await snapshot(), 1).counts).toEqual(before.counts);

	// Only the same request, sent again, returns them.
	await expect(retry()).resolves.toEqual({ ok: false, reason: "HOLD_EXPIRED" });
	await expect(h.onHand("A")).resolves.toBe(10);
	expect(report(await snapshot(), 0).counts).toEqual({});
});

test.each([
	{ index: "failed", counts: { terminal_hold_residue: 1 } },
	{ index: undefined, counts: { reserve_failure_with_hold: 1 } },
] as const)(
	"names a refused reserve that kept its units when its index says $index",
	async ({ index, counts }) => {
		const h = makeCartHarness(db.storage);
		const { key, retry } = await interruptedAdd(h, "after");
		// Two callers finished one reserve: the refusal was recorded, the debit stood.
		const keys = collectionOf<unknown>(db.storage, RESERVATION_KEYS_COLLECTION);
		const claim = (await keys.get(key)) as { reservationId: string };
		await keys.put(key, {
			state: "terminal",
			result: { ok: false, reason: "OUT_OF_STOCK" },
			reservationId: claim.reservationId,
			recordedAt: clock.now().toISOString(),
		});
		if (index !== undefined) {
			await collectionOf<ReservationIndexDoc>(db.storage, RESERVATION_INDEX_COLLECTION).put(
				claim.reservationId,
				{ sku: "A", idempotencyKey: key, terminalState: index },
			);
		}
		expect(report(await snapshot(), 1).counts).toEqual(counts);
		await sweepRepeatedly(h);
		if (index === "failed") {
			// Expiry skips a reservation whose index is final.
			await expect(h.onHand("A")).resolves.toBe(8);
			expect(report(await snapshot(), 1).counts).toEqual(counts);
			await retry();
		}
		await expect(h.onHand("A")).resolves.toBe(10);
		expect(report(await snapshot(), 0).counts).toEqual({});
	},
);

test("separates a refusal whose index was never closed, which holds nothing", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 1);
	const raw = collectionOf<ReservationIndexDoc>(db.storage, RESERVATION_INDEX_COLLECTION);
	const writer = store(
		withCollection(
			db.storage,
			RESERVATION_INDEX_COLLECTION,
			failCall(raw, isUpdateWrite).collection,
		),
	);
	const keys = collectionOf<unknown>(db.storage, RESERVATION_KEYS_COLLECTION);
	await keys.put("refused", {
		state: "claimed",
		sku: "A",
		qty: 2,
		reservationId: "refused-reservation",
		claimedAt: clock.now().toISOString(),
	});
	await expect(writer.reserve("A", 2, idempotencyKey("refused"))).rejects.toBeInstanceOf(
		InjectedCrashError,
	);
	expect(report(await snapshot(), 1).counts).toEqual({ unarchived_reserve_failure: 1 });
	await expect(inventory.getOnHand("A")).resolves.toBe(1);
	await expect(inventory.reserve("A", 2, idempotencyKey("refused"))).resolves.toMatchObject({
		ok: false,
	});
	expect(report(await snapshot(), 0).counts).toEqual({});
});

test.each(["witness", "hold-only", "opposite-kind", "evicted"] as const)(
	"reports a legacy adjustment with %s evidence and preserves counts on replay",
	async (kind) => {
		const inventory = store();
		await inventory.seedOnHand("A", 10);
		const rid = await reserve(inventory, "A", "hold");
		const key = idempotencyKey("shared:key");
		const raw = collectionOf<MovementClaimDoc>(db.storage, INVENTORY_MOVEMENTS_COLLECTION);
		const writer = store(
			withCollection(
				db.storage,
				INVENTORY_MOVEMENTS_COLLECTION,
				failCall(raw, onId(adjustClaimId(key), isUpdateWrite)).collection,
			),
		);
		// Stop after the aggregate CAS but before writing the terminal movement answer.
		await expect(writer.adjust(rid, 3, key)).rejects.toBeInstanceOf(InjectedCrashError);
		await inventory.restock("A", 1, key);
		if (kind === "opposite-kind" || kind === "evicted") {
			// A later adjustment replaces the hold-local key. Simulate the two ways
			// the old writer could lose the adjust ring witness without archiving it.
			await inventory.adjust(rid, 4, idempotencyKey("later"));
			if (kind === "evicted") {
				for (let i = 0; i < APPLIED_MOVEMENT_RING_SIZE; i++) {
					await inventory.restock("A", 1, idempotencyKey(`later-stock-${i}`));
				}
			}
		}
		if (kind === "opposite-kind" || kind === "hold-only") {
			const rows = collectionOf<InventoryDoc>(db.storage, INVENTORY_COLLECTION);
			const doc = await rows.get("A");
			if (!doc?.appliedMovements) throw new Error("missing fixture ring");
			await rows.put("A", {
				...doc,
				appliedMovements: doc.appliedMovements.filter(
					(entry) => entry.kind !== "adjust" || entry.key !== key,
				),
			});
		}
		await makeLegacyClaim(adjustClaimId(key), true);
		const before = await inventory.getOnHand("A");
		const recoverable = kind === "witness" || kind === "hold-only";
		const expected = recoverable ? "pending_movement_witness" : "ambiguous_legacy_movement";
		expect(report(await snapshot(), 1).counts).toEqual({ [expected]: 1 });
		if (recoverable) {
			await expect(inventory.adjust(rid, 3, key)).resolves.toEqual({
				ok: true,
				reservationId: rid,
			});
			expect(report(await snapshot(), 0).counts).toEqual({});
		} else {
			await expect(inventory.adjust(rid, 3, key)).rejects.toBeInstanceOf(
				InventoryMovementRecoveryError,
			);
			expect(report(await snapshot(), 1).counts).toEqual({ [expected]: 1 });
		}
		await expect(inventory.getOnHand("A")).resolves.toBe(before);
	},
);

test.each(["instead", "after"] as const)(
	"reports a product carry interrupted %s of target credit and verifies receipt-guarded recovery",
	async (mode) => {
		const h = makeProductCommerceHarness(db.storage);
		const id = productId("product");
		const from = sku("FROM");
		const to = sku("TO");
		const product = await h.store.upsert({ productId: id, sku: from }, idempotencyKey("create"));
		await h.seedStock(from, 7);
		const interruption = failCall(h.inventoryDocs, onId(to, isUpdateWrite), { mode });
		const broken = makeProductCommerceHarness(db.storage, {
			storageForStore: withCollection(db.storage, INVENTORY_COLLECTION, interruption.collection),
		});
		await expect(
			broken.store.updateCommerceFields(
				{ productId: id, sku: to },
				idempotencyKey("move"),
				product.updatedAt.toISOString(),
			),
		).rejects.toBeInstanceOf(InjectedCrashError);
		await expect(h.onHandOf(from)).resolves.toBe(0);
		await expect(h.onHandOf(to)).resolves.toBe(mode === "after" ? 7 : 0);
		const code = mode === "after" ? "rename_credited_stamp_present" : "rename_pending_credit";
		expect(report(await snapshot(), 1).counts).toEqual({ [code]: 1 });
		if (mode === "instead") {
			const target = await h.inventoryDocs.get(to);
			if (!target) throw new Error("missing fixture target");
			const invalidDocs = collectionOf<unknown>(db.storage, INVENTORY_COLLECTION);
			for (const appliedTransfers of [
				7,
				[{}],
				["sku-rename:other:ELSE->TO", "sku-rename:other:ELSE->TO"],
			]) {
				await invalidDocs.put(to, { ...target, appliedTransfers });
				expect(report(await snapshot(), 1).counts).toEqual({
					invalid_transfer_receipts: 1,
					rename_receipt_review: 1,
				});
			}
			await h.inventoryDocs.put(to, target);

			const inventory = store();
			const max = Number.MAX_SAFE_INTEGER;
			await inventory.restock(to, max, idempotencyKey("fill target"));
			const held = await reserve(inventory, to, "target hold", 7);
			await expect(h.onHandOf(to)).resolves.toBe(max - 7);
			expect(report(await snapshot(), 1)).toMatchObject({
				counts: { rename_target_capacity: 1 },
				examples: [{ stamped_qty: 7, target_on_hand_and_held: max }],
			});
			await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
			await expect(h.onHandOf(to)).resolves.toBe(max - 7);
			await inventory.releaseHeld(held);
			await inventory.removeStock(to, max, idempotencyKey("clear test stock"));
		}

		await expect(h.store.completeRecordedRenames(id)).resolves.toBe(1);
		await expect(h.store.completeRecordedRenames(id)).resolves.toBe(0);
		await expect(h.onHandOf(from)).resolves.toBe(0);
		await expect(h.onHandOf(to)).resolves.toBe(7);
		expect(report(await snapshot(), 0).counts).toEqual({});
	},
);

test.each([
	{ when: "before", mode: "instead" },
	{ when: "after", mode: "after" },
] as const)(
	"reports the owner left by an interruption $when the allocation deletion",
	async ({ mode }) => {
		const h = makeProductCommerceHarness(db.storage);
		const id = productId("product");
		const from = sku("FROM");
		const to = sku("TO");
		const product = await h.store.upsert({ productId: id, sku: from }, idempotencyKey("create"));
		await h.seedStock(from, 7);
		const catalog = failCall(h.products, onId(id, isUpdateWrite));
		const withdrawal = failCall(
			h.inventoryDocs,
			onId(to, (call) => call.method === "compareAndDelete"),
			{ mode },
		);
		const writer = makeProductCommerceHarness(db.storage, {
			storageForStore: withCollection(
				withCollection(db.storage, PRODUCT_COMMERCE_COLLECTION, catalog.collection),
				INVENTORY_COLLECTION,
				withdrawal.collection,
			),
		});
		const move = idempotencyKey("move");
		const input = { productId: id, sku: to };
		const watermark = product.updatedAt.toISOString();
		await expect(writer.store.updateCommerceFields(input, move, watermark)).rejects.toBeInstanceOf(
			InjectedCrashError,
		);
		expect(withdrawal.failed()).toBe(1);
		const owner = await h.skuOwners.get(to);
		const target = await h.inventoryDocs.get(to);
		if (!owner?.allocationId) throw new Error("missing allocation fixture");
		expect(owner).toMatchObject({ live: true, createsTarget: true, withdrawing: true });
		if (mode === "after") expect(target).toBeNull();
		else expect(target).toMatchObject({ renameAllocationId: owner.allocationId, onHand: 0 });

		const pending = { unbacked_live_owner: 1, owner_withdrawal_pending: 1 };
		expect(report(await snapshot(), 1).counts).toEqual(pending);
		if (target) {
			await h.inventoryDocs.put(to, { ...target, renameAllocationId: "other-allocation" });
			expect(report(await snapshot(), 1).counts).toEqual({
				...pending,
				rename_allocation_review: 1,
			});

			const { allocationId: _ownerId, ...legacyOwner } = owner;
			const { renameAllocationId: _stockId, ...legacyTarget } = target;
			await h.skuOwners.put(to, legacyOwner);
			await h.inventoryDocs.put(to, legacyTarget);
			expect(report(await snapshot(), 1).counts).toEqual(pending);

			await h.skuOwners.put(to, { ...legacyOwner, createsTarget: false });
			expect(report(await snapshot(), 1).counts).toEqual({ invalid_sku_owner: 1 });
			await h.skuOwners.put(to, owner);
			await h.inventoryDocs.put(to, target);
		} else {
			await h.skuOwners.put(to, { ...owner, live: false });
			expect(report(await snapshot(), 0).counts).toEqual({});
			await h.skuOwners.put(to, owner);
		}

		h.clock.advance(61_000);
		await expect(h.store.updateCommerceFields(input, move, watermark)).resolves.toMatchObject({
			ok: true,
		});
		await expect(h.onHandOf(from)).resolves.toBe(0);
		await expect(h.onHandOf(to)).resolves.toBe(7);
		expect(report(await snapshot(), 0).counts).toEqual({});
	},
);

test("accepts a rename whose units were partly sold before its retry wrote the ledger", async () => {
	const h = makeProductCommerceHarness(db.storage);
	const pid = productId("sold-midway");
	const [from, to] = [sku("sold-from"), sku("sold-to")];
	const row = await h.store.upsert({ productId: pid, sku: from }, idempotencyKey("create"));
	await h.seedStock(from, 5);
	const rename = (storage: StorageAccess) =>
		makeProductCommerceHarness(db.storage, { storageForStore: storage }).store.updateCommerceFields(
			{ productId: pid, sku: to },
			idempotencyKey("rename"),
			row.updatedAt.toISOString(),
		);
	// The target has its units; the write that clears the source's stamp dies.
	const clear = failCall(h.inventoryDocs, nthCall(2, onId(from, isUpdateWrite)), {
		mode: "instead",
	});
	await expect(
		rename(withCollection(db.storage, INVENTORY_COLLECTION, clear.collection)),
	).rejects.toBeInstanceOf(InjectedCrashError);
	const inventory = store();
	await inventory.commit(await reserve(inventory, to, "sale", 1));
	await expect(rename(db.storage)).resolves.toMatchObject({ ok: true });
	expect(await h.onHandOf(to)).toBe(4);
	report(await snapshot(), 0);
});

test("asks for no allocation review when a claim stopped before it allocated anything", async () => {
	const h = makeProductCommerceHarness(db.storage);
	const id = productId("product");
	const product = await h.store.upsert({ productId: id, sku: sku("FROM") }, idempotencyKey("new"));
	await h.seedStock("FROM", 7);
	const move = (harness: typeof h) =>
		harness.store.updateCommerceFields(
			{ productId: id, sku: sku("TO") },
			idempotencyKey("move"),
			product.updatedAt.toISOString(),
		);
	// Every later call fails too, so nothing gives the claim back.
	for (let calls = 1; (await h.skuOwners.get("TO")) === null; calls++) {
		const dying = stoppingStorage(db.storage, calls).storage;
		const stopped = move(makeProductCommerceHarness(db.storage, { storageForStore: dying }));
		await expect(stopped).rejects.toBeInstanceOf(InjectedCrashError);
	}
	await expect(h.onHandOf("TO")).resolves.toBeNull();
	expect(report(await snapshot(), 1).counts).toEqual({ unbacked_live_owner: 1 });

	// A product that names the SKU makes the missing row a question again.
	const uncredited = makeProductCommerceHarness(db.storage, {
		storageForStore: withCollection(
			db.storage,
			INVENTORY_COLLECTION,
			failCall(h.inventoryDocs, onId("TO", isUpdateWrite)).collection,
		),
	});
	await expect(move(uncredited)).rejects.toBeInstanceOf(InjectedCrashError);
	expect(report(await snapshot(), 1).counts).toEqual({ rename_pending_credit: 1 });
	await h.inventoryDocs.delete("TO");
	expect(report(await snapshot(), 1).counts).toMatchObject({ rename_allocation_review: 1 });
});

test("flags malformed rows, incomplete links, owners and unsafe unit totals with bounded examples", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const rid = await reserve(inventory, "A", "hold");
	const h = makeProductCommerceHarness(db.storage);
	await h.store.upsert(
		{ productId: productId("product"), sku: sku("A") },
		idempotencyKey("create"),
	);
	const variant = await h.store.upsertVariant(
		{ productId: productId("product"), variantKey: "size" },
		idempotencyKey("declare"),
	);
	await h.store.updateVariantFields(
		{ productId: productId("product"), variantKey: "size", sku: sku("V") },
		idempotencyKey("assign"),
		variant.updatedAt.toISOString(),
	);
	const doc = await h.inventoryDocs.get("A");
	if (!doc) throw new Error("missing fixture SKU");
	await h.inventoryDocs.put("A", {
		...doc,
		onHand: Number.MAX_SAFE_INTEGER,
		pendingSettlements: { [rid]: "committed" },
	});
	await h.skuOwners.delete("A");
	const variantOwner = await h.skuOwners.get("V");
	if (!variantOwner) throw new Error("missing fixture owner");
	await h.skuOwners.put("V", { ...variantOwner, variantKey: "missing" });

	const movementRows = collectionOf<unknown>(db.storage, INVENTORY_MOVEMENTS_COLLECTION);
	await movementRows.put("stock:almost", { kind: "stock", sku: "A", applied: { result: {} } });
	await movementRows.put("unprefixed", {
		kind: "stock",
		sku: "A",
		direction: "restock",
		qty: 1,
		createdAt: "old",
	});
	const owners = collectionOf<unknown>(db.storage, SKU_OWNERS_COLLECTION);
	await owners.put("empty", {});
	await owners.put("invalid", {});
	await owners.put("scalar", []);
	await sql`UPDATE _plugin_storage SET data = '{"sku":"invalid","sku":"duplicate"}'
		WHERE plugin_id = 'otta' AND collection = 'sku_owners' AND id = 'invalid'`.execute(db.db);
	const output = report(await snapshot(), 1, "--examples", "2");
	expect(output.counts).toEqual({
		invalid_document: 2,
		invalid_inventory: 1,
		invalid_movement_claim: 2,
		invalid_sku_owner: 1,
		settlement_conflict: 1,
		live_sku_owner_mismatch: 2,
		unbacked_live_owner: 1,
	});
	expect(output.examples).toHaveLength(2);
	expect(output.examples_omitted).toBe(8);
});

test("rejects an empty store, the wrong plugin, a non-SQLite file and a snapshot with a sidecar", async () => {
	expect(report(await snapshot(), 2)).toMatchObject({ status: "inconclusive" });
	const wrong = join(directory, "export.sql");
	writeFileSync(wrong, "CREATE TABLE _plugin_storage (plugin_id, collection, id, data);");
	expect(report(wrong, 2)).toMatchObject({ status: "inconclusive" });
	const wrongSchema = join(directory, "wrong-schema.sqlite");
	const connection = new Database(wrongSchema);
	try {
		connection.exec("CREATE TABLE _plugin_storage (plugin_id, collection, id, data)");
	} finally {
		connection.close();
	}
	expect(report(wrongSchema, 2)).toMatchObject({
		status: "inconclusive",
		error: expect.stringContaining("schema"),
	});
	await store().seedOnHand("A", 2);
	const path = await snapshot();
	expect(report(path, 2, "--plugin-id", "other")).toMatchObject({ status: "inconclusive" });
	writeFileSync(`${path}-wal`, "");
	expect(report(path, 2)).toMatchObject({
		status: "inconclusive",
		error: expect.stringContaining("sidecar"),
	});
});

test("returns inconclusive for exhausted row and byte limits even after a finding", async () => {
	await makeProductCommerceHarness(db.storage).inventoryDocs.put("A", {
		sku: "A",
		onHand: -1,
		holds: {},
	});
	await store().seedOnHand("Z", 2);
	const path = await snapshot();
	for (const limit of ["--max-rows", "--max-bytes"]) {
		const output = report(path, 2, limit, "1");
		expect(output).toMatchObject({ status: "inconclusive" });
		expect(output).not.toHaveProperty("counts");
	}
	await sql`UPDATE _plugin_storage SET data = ${"x".repeat(1024 * 1024 + 1)}
		WHERE plugin_id = 'otta' AND collection = 'inventory' AND id = 'Z'`.execute(db.db);
	expect(report(await snapshot(), 2)).toMatchObject({ status: "inconclusive" });
});
