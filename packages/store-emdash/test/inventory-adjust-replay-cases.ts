import { idempotencyKey, ReservationNotHeldError } from "@urumi.ai/otta-domain";
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import { describe, expect, it } from "vitest";
import {
	adjustClaimId,
	collectionOf,
	EmdashInventoryStore,
	INVENTORY_COLLECTION,
	INVENTORY_MOVEMENTS_COLLECTION,
	RESERVATION_INDEX_COLLECTION,
	type InventoryDoc,
	type MovementClaimDoc,
	type ReservationIndexDoc,
	type StorageAccess,
	type TerminalReservationState,
	uuidIdGen,
} from "../src/index.js";
import {
	failCall,
	InjectedCrashError,
	isClaimWrite,
	isUpdateWrite,
	onId,
	parkCall,
	parkRead,
	settleOne,
	withCollection,
} from "./helpers/fault-injection.js";

function makeStore(storage: StorageAccess): EmdashInventoryStore {
	return new EmdashInventoryStore({
		storage,
		idGen: uuidIdGen,
		clock: new FixedClock(new Date("2026-07-10T00:00:00.000Z")),
	});
}

async function waitForGate(arrived: Promise<void>, adjustment: Promise<unknown>): Promise<void> {
	await Promise.race([
		arrived,
		adjustment.then((answer) => {
			if (answer instanceof Error) throw answer;
			throw new Error("Adjustment completed before reaching the parked storage call");
		}),
	]);
}

/** Run the same interrupted adjustment and settlement sequences on each real store. */
export function inventoryAdjustReplayCases(bound: { readonly storage: StorageAccess }): void {
	const sku = "legacy-adjust";
	const reserveKey = idempotencyKey("reserve");
	const adjustKey = idempotencyKey("adjust");
	const claimId = adjustClaimId(adjustKey);
	const inventory = () => collectionOf<InventoryDoc>(bound.storage, INVENTORY_COLLECTION);
	const index = () =>
		collectionOf<ReservationIndexDoc>(bound.storage, RESERVATION_INDEX_COLLECTION);
	const movements = () =>
		collectionOf<MovementClaimDoc>(bound.storage, INVENTORY_MOVEMENTS_COLLECTION);

	async function seedHold(store: EmdashInventoryStore) {
		await store.seedOnHand(sku, 5);
		const hold = await store.reserve(sku, 2, reserveKey);
		if (!hold.ok) throw new Error("the seed reserve must succeed");
		return hold;
	}

	async function interruptBeforeSkuWrite(reservationId: string) {
		const crash = failCall(inventory(), onId(sku, isUpdateWrite), { mode: "instead" });
		const writer = makeStore(withCollection(bound.storage, INVENTORY_COLLECTION, crash.collection));
		await expect(writer.adjust(reservationId, 1, adjustKey)).rejects.toBeInstanceOf(
			InjectedCrashError,
		);
		const claim = await movements().get(claimId);
		expect(claim).toMatchObject({ kind: "adjust", fromQty: 2, toQty: 1 });
		expect(claim?.applied).toBeUndefined();
	}

	async function writeLegacyTerminal(
		reservationId: string,
		terminalState: TerminalReservationState,
	) {
		await index().put(reservationId, { sku, idempotencyKey: reserveKey, terminalState });
		expect((await inventory().get(sku))?.holds[reserveKey]).toMatchObject({
			state: "held",
			qty: 2,
		});
	}

	describe("pending adjustment replay", () => {
		it.each(["committed", "released"] as const)(
			"rejects an unapplied intent for a legacy %s index with a stale hold",
			async (terminal) => {
				const store = makeStore(bound.storage);
				const { reservationId } = await seedHold(store);
				await interruptBeforeSkuWrite(reservationId);
				await writeLegacyTerminal(reservationId, terminal);
				expect(await store.getOnHand(sku)).toBe(3);
				await expect(
					store.adjust(reservationId, 1, idempotencyKey("fresh")),
				).rejects.toBeInstanceOf(ReservationNotHeldError);

				const replay = await settleOne(store.adjust(reservationId, 1, adjustKey));
				const afterReplay = await store.getOnHand(sku);
				if (terminal === "committed") await store.commit(reservationId);
				else await store.release(reservationId);
				const afterCleanup = await store.getOnHand(sku);
				expect({ replay, afterReplay, afterCleanup }).toEqual({
					replay: expect.any(ReservationNotHeldError),
					afterReplay: 3,
					afterCleanup: terminal === "committed" ? 3 : 5,
				});
				expect(replay).toHaveProperty(
					"message",
					`cannot adjust reservation ${reservationId} in state ${terminal}`,
				);
				expect((await inventory().get(sku))?.holds[reserveKey]).toBeUndefined();
				expect((await movements().get(claimId))?.applied).toBeUndefined();
			},
		);

		it("checks the legacy index when a peer wins the claim with a pending intent", async () => {
			const store = makeStore(bound.storage);
			const { reservationId } = await seedHold(store);
			const gate = parkCall(movements(), onId(claimId, isClaimWrite));
			const writer = makeStore(
				withCollection(bound.storage, INVENTORY_MOVEMENTS_COLLECTION, gate.collection),
			);
			const losing = settleOne(writer.adjust(reservationId, 4, adjustKey));
			try {
				await waitForGate(gate.arrived, losing);
				await interruptBeforeSkuWrite(reservationId);
				await writeLegacyTerminal(reservationId, "committed");
			} finally {
				gate.release();
			}
			expect(await losing).toBeInstanceOf(ReservationNotHeldError);
			expect(await store.getOnHand(sku)).toBe(3);
			const claim = await movements().get(claimId);
			expect(claim).toMatchObject({ toQty: 1 });
			expect(claim?.applied).toBeUndefined();
		});

		it("replays the original writer's result when the hold settles before the retry reads the index", async () => {
			const store = makeStore(bound.storage);
			const held = await seedHold(store);
			const { reservationId } = held;
			const beforeSku = parkCall(inventory(), onId(sku, isUpdateWrite));
			const beforeRecord = failCall(movements(), onId(claimId, isUpdateWrite), { mode: "instead" });
			const writer = makeStore(
				withCollection(
					withCollection(bound.storage, INVENTORY_COLLECTION, beforeSku.collection),
					INVENTORY_MOVEMENTS_COLLECTION,
					beforeRecord.collection,
				),
			);
			const beforeIndex = parkRead(
				index(),
				onId(reservationId, ({ method }) => method === "get"),
			);
			const original = settleOne(writer.adjust(reservationId, 1, adjustKey));
			try {
				await waitForGate(beforeSku.arrived, original);
				const retry = makeStore(
					withCollection(bound.storage, RESERVATION_INDEX_COLLECTION, beforeIndex.collection),
				);
				const replay = settleOne(retry.adjust(reservationId, 1, adjustKey));
				await waitForGate(beforeIndex.arrived, replay);
				beforeSku.release();
				expect(await original).toBeInstanceOf(InjectedCrashError);
				await store.commit(reservationId);
				const doc = await inventory().get(sku);
				expect(doc?.holds[reserveKey]).toBeUndefined();
				expect(doc?.appliedMovements).toContainEqual({
					key: adjustKey,
					kind: "adjust",
					result: held,
				});
				expect((await index().get(reservationId))?.terminalState).toBe("committed");
				expect((await movements().get(claimId))?.applied).toBeUndefined();
				beforeIndex.release();
				expect(await replay).toEqual(held);
			} finally {
				beforeSku.release();
				beforeIndex.release();
			}
			expect((await movements().get(claimId))?.applied?.result).toEqual(held);
			expect(await store.adjust(reservationId, 4, adjustKey)).toEqual(held);
			expect(await store.getOnHand(sku)).toBe(4);
		});
	});
}
