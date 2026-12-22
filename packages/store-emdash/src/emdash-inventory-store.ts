/**
 * `InventoryStore` over EmDash's plugin-storage primitives, on the embedded-holds
 * aggregate: one `inventory/{sku}` document carrying `onHand` **and** the live
 * holds that decremented it.
 *
 * ## Why the model is shaped this way
 *
 * There are no transactions here and no `SELECT … FOR UPDATE`. The only
 * atomicity primitives are single-document ones, so the rule is: *an invariant
 * that spans two facts lives in ONE document.* The decisive fact is that an
 * inventory decrement is not idempotent unless the row records who applied it —
 * which puts the holds map inside the inventory document, and makes the decrement
 * a single `compareAndSet` in which the guard (`onHand >= qty`, computed in JS),
 * the new count and the hold record all commit together. No oversell and
 * once-only are the same atom.
 *
 * ## Reserve is a two-step with ONE crash window
 *
 * `reserve` is: claim `reservation_keys/{key}` (create-if-absent, carrying the
 * sku, the qty and the minted reservation id) → the inventory `compareAndSet` →
 * update the key document to its terminal `ReserveResult`. The single crash window
 * is **claim written, `compareAndSet` not yet run**. It is healed, not merely
 * tolerated: any replayer of the key finds the `claimed` document and completes it
 * deterministically, reusing the RECORDED reservation id rather than minting a
 * second one, so the decrement happens exactly once and the caller gets one
 * answer. A sweeper reaps claims nothing ever replays (INC-C4).
 *
 * What the embedded aggregate removes is the SQL adapter's *second* window — a
 * `pending` reservation flipped to `held` separately from the decrement. The claim
 * window cannot be removed by any single-document primitive, because the claim and
 * the units necessarily live in different documents.
 *
 * ## The outcome-before-prune ordering
 *
 * A hold is pruned on commit/release, so the terminal `ReserveResult` is written
 * to the key document **before** the prune, and a replay reads that document
 * first. Prune-first-then-crash would let a replay conclude the key was fresh and
 * decrement a second time. The prune is the second, idempotent step.
 *
 * That *ordering* is only observable under fault injection, which is INC-A3's
 * tier, not this file's: the suites here pin the consequence (a replay after a
 * prune still answers from the key document) rather than the order of the two
 * writes.
 *
 * ## What is NOT atomic
 *
 * `adopt` / `adoptMany` / `commitMany` / `releaseAdopted` take reservation ids
 * with no sku, and one order's holds can span N SKUs — i.e. N documents. **These
 * methods are N per-SKU writes and are not atomic across SKUs.** Every write is
 * idempotent by reservation id (a hold already in the target state is a no-op
 * success), so a partially applied set is safe for any replayer to re-run to
 * completion; the order-side intent record that says *which* set was meant, and
 * the sweeper that completes it, are separate increments (INC-B2 / INC-C4). The
 * implementation therefore classifies every id first (index lookups), then
 * applies the work grouped by SKU — one `compareAndSet` per SKU, not per id.
 *
 * A cart-held settlement changes live state and available stock in the same SKU
 * revision. Its decision remains on the SKU until copied to the reservation index.
 * Adopted holds use the index to arbitrate settlement: adoption on the SKU
 * permanently excludes cart-held settlement.
 *
 * ## Contention
 *
 * Read-modify-write on a hot SKU retries. The budget is bounded and the
 * exhaustion failure is `StorageContentionError` — typed, retryable, and
 * deliberately NOT `OUT_OF_STOCK`. See `cas-retry.ts`.
 */
import type { Clock, IdGen, IdempotencyKey } from "@urumi.ai/otta-domain";
import {
	AdjustReservationMismatchError,
	ReservationCommitLostError,
	ReservationNotFoundError,
	ReservationNotHeldError,
	StockMovementMismatchError,
	assertStockMovementOptions,
	type AdoptInput,
	type AdoptManyInput,
	type AdoptManyResult,
	type AdoptResult,
	type CommitManyResult,
	type InventoryStore,
	type ReserveResult,
	type RestockResult,
	type StockMovementOptions,
	type StockRemovalResult,
} from "@urumi.ai/otta-domain";
import {
	CAS_RETRY,
	casDone,
	StorageContentionError,
	withCasRetry,
	type CasRetryOptions,
	type CasStep,
} from "./cas-retry.js";
import { collectionOf } from "./collection-of.js";
import {
	InventoryMovementRecoveryError,
	ReservationIdCollisionError,
	ReservationNotReleasableError,
} from "./errors.js";
import type { HoldDeadlineStamper } from "./hold-deadline-stamper.js";
import {
	adjustClaimId,
	APPLIED_MOVEMENT_RING_SIZE,
	type AppliedMovement,
	increasedOnHand,
	findAppliedMovement,
	INVENTORY_COLLECTION,
	INVENTORY_MOVEMENTS_COLLECTION,
	newInventoryDoc,
	normalizeInventoryDoc,
	pendingSettlementOf,
	pushAppliedMovement,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	stockClaimId,
	type AdjustClaim,
	type HoldEntry,
	type InventoryDoc,
	type MovementClaimDoc,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
	type StockDirection,
	type StockMovementClaim,
	type TerminalReservationState,
} from "./inventory-documents.js";
import type { StorageAccess, StorageCollection } from "./storage-access.js";

export interface EmdashInventoryStoreOptions {
	/** The collections the plugin descriptor declared; see `INVENTORY_COLLECTIONS`. */
	storage: StorageAccess;
	/** Reservation ids come from here, never from `crypto.randomUUID()` directly. */
	idGen: IdGen;
	/** Timestamps come from here, never from `Date.now()` directly. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/**
	 * Override the retry backoff sleep. Reaches the retry loop, so a suite running
	 * on fake timers (or one that simply must not wait) can supply its own — with
	 * the default `setTimeout`, fake timers would hang the loop.
	 */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
}

/** One hold to remove from an aggregate, and why. */
interface PruneEntry {
	reserveKey: string;
	reservationId: string;
	terminal: TerminalReservationState;
}

/**
 * One hold `releaseAdoptedMany` settled as `released`, with its units. The adapter
 * answers these (the port's answer is `void`) so a caller that must report what it
 * returned, like the stranded-holds sweep (#631), does not count a no-op as one.
 */
export interface ReleasedHold {
	readonly reservationId: string;
	readonly qty: number;
}

/** A not-yet-terminal id `releaseAdoptedMany` read, with the revision it read. */
interface LiveRelease {
	readonly id: string;
	readonly index: ReservationIndexDoc;
	readonly revision: string;
}

type SettleState = TerminalReservationState | "pending" | "adopted";
type SettleTarget = { id: string; index: ReservationIndexDoc };

/**
 * The prune as a pure document transform: the holds in `entries` removed, the
 * released ones' units returned. `null` when nothing in `entries` is still there
 * (an already-pruned hold is simply absent — what makes the prune idempotent).
 */
function withoutPruned(doc: InventoryDoc, entries: readonly PruneEntry[]): InventoryDoc | null {
	const holds = { ...doc.holds };
	const pendingSettlements = { ...doc.pendingSettlements };
	let onHand = doc.onHand;
	let changed = false;
	for (const entry of entries) {
		if (
			Object.hasOwn(pendingSettlements, entry.reservationId) &&
			pendingSettlements[entry.reservationId] === entry.terminal
		) {
			delete pendingSettlements[entry.reservationId];
			changed = true;
		}
		const hold = holds[entry.reserveKey];
		if (hold === undefined || hold.reservationId !== entry.reservationId) continue;
		delete holds[entry.reserveKey];
		if (entry.terminal === "released") onHand += hold.qty;
		changed = true;
	}
	if (!changed) return null;
	const next: InventoryDoc = { ...doc, onHand, holds, pendingSettlements };
	if (Object.keys(pendingSettlements).length === 0) delete next.pendingSettlements;
	return next;
}

/** Only a claim marked applied has a durable answer. */
function recordedMovement(
	key: string,
	claim: MovementClaimDoc | null,
): AppliedMovement | undefined {
	if (!claim?.applied) return undefined;
	return claim.kind === "stock"
		? { kind: "stock", key, result: claim.applied.result }
		: { kind: "adjust", key, result: claim.applied.result };
}

/** The port's wording for a recorded stock movement, used in mismatch messages. */
function describeMovement(
	direction: StockDirection,
	qty: number,
	sku: string,
	expectedOnHand?: number,
): string {
	const base = `${direction} ${String(qty)}×${sku}`;
	return expectedOnHand === undefined ? base : `${base} at on-hand ${String(expectedOnHand)}`;
}

/** How a movement claim of the other kind is described in a mismatch message. */
function describeOtherKind(claim: MovementClaimDoc): string {
	return claim.kind === "stock"
		? describeMovement(claim.direction, claim.qty, claim.sku, claim.expectedOnHand)
		: `an adjust of reservation ${claim.reservationId}`;
}

/** A recorded answer handed back by the ledger: a success says it was replayed
 *  (the port's `replayed`), a refusal reads as the refusal it was. The flag is
 *  never STORED — a recorded result is always the fresh one. */
function replayedAnswer(result: StockRemovalResult): StockRemovalResult {
	return result.ok ? { ok: true, onHand: result.onHand, replayed: true } : { ...result };
}

function assertPositiveInt(value: number, method: string, field: string): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${method}() requires a positive integer ${field}, got ${String(value)}`);
	}
}

const OUT_OF_STOCK: ReserveResult = { ok: false, reason: "OUT_OF_STOCK" };

/** Rounds `reserve` spends resolving its key document; see the loop's comment. */
const ROUNDS = 2;

export class EmdashInventoryStore implements InventoryStore, HoldDeadlineStamper {
	readonly #inventory: StorageCollection<InventoryDoc>;
	readonly #index: StorageCollection<ReservationIndexDoc>;
	readonly #keys: StorageCollection<ReservationKeyDoc>;
	readonly #movements: StorageCollection<MovementClaimDoc>;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;

	constructor(options: EmdashInventoryStoreOptions) {
		this.#inventory = collectionOf<InventoryDoc>(options.storage, INVENTORY_COLLECTION);
		this.#index = collectionOf<ReservationIndexDoc>(options.storage, RESERVATION_INDEX_COLLECTION);
		this.#keys = collectionOf<ReservationKeyDoc>(options.storage, RESERVATION_KEYS_COLLECTION);
		this.#movements = collectionOf<MovementClaimDoc>(
			options.storage,
			INVENTORY_MOVEMENTS_COLLECTION,
		);
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
	}

	// -- reserve ---------------------------------------------------------------

	/**
	 * Claim the key, then ONE `compareAndSet` on `inventory/{sku}` in which the
	 * `onHand >= qty` guard, the decrement and the hold record commit together,
	 * then record the terminal outcome on the key document.
	 *
	 * The key document is the durable once-only guard and outlives every prune, so
	 * a replay is answered from it: a terminal document returns the recorded
	 * result, and a `claimed` document is COMPLETED with the recorded reservation id
	 * (never a fresh one). An unknown sku is a pre-claim rejection that does not
	 * consume the key; a genuine `OUT_OF_STOCK` on a known sku does.
	 */
	async reserve(sku: string, qty: number, key: IdempotencyKey): Promise<ReserveResult> {
		assertPositiveInt(qty, "reserve", "qty");

		// Two rounds are sufficient: a create-if-absent claim can only fail because
		// a document now exists, and the next round reads it.
		for (let round = 0; round < ROUNDS; round++) {
			const claim = await this.#keys.get(key);
			if (claim !== null) {
				if (claim.state === "terminal") {
					// A loser may have crashed after writing a late hold, before
					// seeing the refusal. Only a claimed reserve ever minted an id.
					if (!claim.result.ok && claim.reservationId !== null) {
						const index = await this.#index.get(claim.reservationId);
						if (index?.idempotencyKey === key) {
							await this.#undoRejectedHold(index.sku, key, claim.reservationId);
						}
					}
					return { ...claim.result };
				}
				return this.#completeReserveClaim(key, claim);
			}

			const doc = await this.#inventory.get(sku);
			// No inventory document ⇒ outside the idempotency scope: nothing is
			// claimed and the key stays usable once the sku exists (mirroring the SQL
			// adapter, whose `reservations.sku` foreign key aborts the claim).
			if (doc === null) return { ...OUT_OF_STOCK };

			if (doc.onHand < qty) {
				// Decided before any id is minted: an `OUT_OF_STOCK` reserve leaves no
				// reservation id and no index document behind, only the terminal key
				// document that makes the replay stable.
				const written = await this.#keys.compareAndSet(key, null, {
					state: "terminal",
					result: { ...OUT_OF_STOCK },
					reservationId: null,
					recordedAt: this.#clock.now().toISOString(),
				});
				if (written.applied) return { ...OUT_OF_STOCK };
				continue; // a same-key peer claimed first: follow its claim
			}

			const claimed: ReservationKeyDoc = {
				state: "claimed",
				sku,
				qty,
				reservationId: this.#idGen.newId(),
				claimedAt: this.#clock.now().toISOString(),
			};
			const written = await this.#keys.compareAndSet(key, null, claimed);
			if (!written.applied) continue; // a same-key peer claimed first
			return this.#completeReserveClaim(key, claimed);
		}
		// Unreachable by construction: a create-if-absent claim can only fail because
		// a document now exists, and the next round reads it. If it ever happens the
		// key is contended beyond what this loop can resolve, which is the same
		// condition as an exhausted retry budget — typed and retryable, never a bare
		// failure the route boundary cannot classify.
		throw new StorageContentionError("reserve (claim resolution)", ROUNDS, {
			cause: new Error(`the claim for idempotency key ${key} could not be read back`),
		});
	}

	/**
	 * Finish a claimed reserve: the reverse-lookup document, then the inventory
	 * `compareAndSet`, then the terminal outcome on the key document. Safe to run
	 * any number of times, from any caller — this IS the crash-window heal path.
	 */
	async #completeReserveClaim(
		key: string,
		claim: Extract<ReservationKeyDoc, { state: "claimed" }>,
	): Promise<ReserveResult> {
		// The reverse lookup, BEFORE the hold: an id absent from `reservation_index`
		// is provably unknown, which is what `commit`'s 404 and `commitMany`'s throw
		// rest on. A collision must never be silently adopted.
		const indexed = await this.#index.compareAndSet(claim.reservationId, null, {
			sku: claim.sku,
			idempotencyKey: key,
		});
		if (!indexed.applied) {
			const existing = await this.#index.get(claim.reservationId);
			if (existing !== null && existing.idempotencyKey !== key) {
				throw new ReservationIdCollisionError(claim.reservationId, key, existing.idempotencyKey);
			}
		}

		const result = await this.#cas<ReserveResult>("reserve", async () => {
			const current = await this.#inventory.getVersioned(claim.sku);
			if (current === null) return casDone<ReserveResult>({ ...OUT_OF_STOCK });
			const doc = normalizeInventoryDoc(current.value);

			// This claim's hold is already in place: the decrement happened, and this
			// caller is a replay (or a same-key peer that lost the race to apply it).
			const existing = Object.hasOwn(doc.holds, key) ? doc.holds[key] : undefined;
			if (existing !== undefined) {
				return casDone<ReserveResult>({ ok: true, reservationId: existing.reservationId });
			}

			// No hold — but that is not proof the decrement never happened. A peer
			// completing THIS claim may have created the hold, committed it and PRUNED
			// it while this caller was between its own claim read and this attempt, and
			// a committed prune leaves `onHand` low with nothing to show for it. Writing
			// a second hold here would decrement a second time, and `#prune` would never
			// return those units: permanent, silent stock loss. The key document is the
			// durable record, so it is re-read on every attempt that finds no hold.
			const settled = await this.#keys.get(key);
			if (settled !== null && settled.state === "terminal") {
				return casDone<ReserveResult>({ ...settled.result });
			}

			if (doc.onHand < claim.qty) return casDone<ReserveResult>({ ...OUT_OF_STOCK });

			const hold: HoldEntry = {
				reservationId: claim.reservationId,
				qty: claim.qty,
				state: "held",
				expiresAt: null,
				orderId: null,
				createdAt: this.#clock.now().toISOString(),
			};
			const written = await this.#inventory.compareAndSet(claim.sku, current.revision, {
				...doc,
				onHand: doc.onHand - claim.qty,
				holds: { ...doc.holds, [key]: hold },
			});
			if (!written.applied) return CAS_RETRY;
			return casDone<ReserveResult>({ ok: true, reservationId: claim.reservationId });
		});

		// A restock between two attempts can make one succeed and the
		// other fail. Only the durable winner may decide the reservation.
		const winner = await this.#markKeyTerminal(key, result, claim.reservationId);
		if (!winner.ok) {
			await this.#undoRejectedHold(claim.sku, key, claim.reservationId);
		}
		return winner;
	}

	/**
	 * Roll back a refused reserve: return the units of the hold it left, then record
	 * the refusal in the index.
	 *
	 * **The units come first, and that order is the recovery.** The expiry listing
	 * skips a reservation whose index is final, so a `failed` written ahead of the
	 * stock would hide a hold that nothing but a retry of this key could then find.
	 * Stopped after the stock write, the index still reads live: expiry offers the add,
	 * finds nothing left to return, and retires it.
	 *
	 * One conditional write removes exactly this reservation's cart-held hold and
	 * returns its units, so racing rollbacks return them once and an adoption that wins
	 * the revision keeps them. An order can own such a hold: before the refusal became
	 * the shared answer, the caller that debited late was told it had the units.
	 */
	async #undoRejectedHold(
		sku: string,
		reserveKey: string,
		reservationId: string,
	): Promise<Exclude<SettleState, "pending">> {
		return this.#cas<Exclude<SettleState, "pending">>("reserveRollback", async () => {
			const current = await this.#inventory.getVersioned(sku);
			const doc = current === null ? null : normalizeInventoryDoc(current.value);
			const hold = doc?.holds[reserveKey];
			if (current === null || doc === null || hold?.reservationId !== reservationId) {
				return casDone(await this.#setTerminalState(reservationId, "failed"));
			}
			if (hold.state === "adopted") return casDone<"adopted">("adopted");
			// Read after the SKU: an index that an older release settled before removing
			// the hold already says where these units went.
			const index = await this.#index.getVersioned(reservationId);
			const settled = index?.value.terminalState;
			if (settled !== undefined && settled !== "failed") return casDone(settled);
			const returned = await this.#pruneAt(sku, current.revision, doc, [
				{ reserveKey, reservationId, terminal: "released" },
			]);
			if (!returned) return CAS_RETRY;
			if (index === null || settled === "failed") return casDone<"failed">("failed");
			return casDone(
				await this.#setTerminalStateAt(reservationId, index.value, index.revision, "failed"),
			);
		});
	}

	// -- commit / release ------------------------------------------------------

	/**
	 * The `held|adopted → committed` settle. Deliberately order-unscoped, exactly
	 * like the SQL adapter's. A double commit is a benign no-op; a reservation that
	 * lost its hold (released/failed) is the loud `ReservationCommitLostError`
	 * anomaly, never a silent success.
	 */
	async commit(reservationId: string): Promise<void> {
		const index = await this.#mustIndex(reservationId);
		const winners = await this.#settleGroup(
			index.sku,
			[{ id: reservationId, index }],
			"committed",
			"commit",
		);
		const winner = winners.get(reservationId);
		if (winner !== "committed") {
			throw new ReservationCommitLostError(reservationId, winner ?? "pending");
		}
	}

	/** The `held|adopted → released` flip plus the stock return. */
	async release(reservationId: string): Promise<void> {
		const index = await this.#mustIndex(reservationId);
		const winners = await this.#settleGroup(
			index.sku,
			[{ id: reservationId, index }],
			"released",
			"release",
		);
		const winner = winners.get(reservationId);
		if (winner !== "released") {
			throw new ReservationNotReleasableError(reservationId, winner ?? "pending");
		}
	}

	/** Only a hold still cart-held in the deciding SKU revision can be released here. */
	async releaseHeld(reservationId: string): Promise<boolean> {
		const index = await this.#mustIndex(reservationId);
		const winners = await this.#settleGroup(
			index.sku,
			[{ id: reservationId, index }],
			"released",
			"releaseHeld",
		);
		return winners.get(reservationId) === "released";
	}

	/**
	 * The ORDER-SCOPED release: an order may only release a hold IT adopted.
	 * Anything else — unknown id, already terminal, another order's hold, a hold
	 * still cart-`held` — is a silent no-op, never a throw: an unscoped release
	 * here is how a stale order could free a live checkout's hold, or crash the
	 * expiry sweep forever on a committed one.
	 */
	async releaseAdopted(reservationId: string, orderId: string): Promise<void> {
		const index = await this.#index.get(reservationId);
		if (index === null) return;
		if (index.terminalState !== undefined) {
			await this.#prune(index.sku, this.#pruneEntries(index, reservationId), "releaseAdopted");
			return;
		}
		const hold = await this.#liveHold(index, reservationId);
		if (hold === undefined || hold.state !== "adopted" || hold.orderId !== orderId) return;
		await this.#settle(index, reservationId, "released");
	}

	/**
	 * `releaseAdopted` for every hold one order adopted, in as few round trips as the
	 * settle's ordering allows (QA2 M2: the expiry sweep released an order's holds one
	 * id at a time, seven calls each, on a 30-call Workers Free tick).
	 *
	 * The per-id RULE is `releaseAdopted`'s exactly — only a hold THIS order adopted,
	 * anything else a silent no-op — and so is the per-id ORDER of writes (the reserve
	 * key's answer, then the terminal state, then the prune; see `#settle`). What is
	 * batched is the reading and the prune:
	 *
	 *  - each id's index document is read ONCE, versioned, so its terminal-state write
	 *    needs no second read (it falls back to the re-reading write if a peer moved it);
	 *  - each SKU's aggregate is read ONCE, and that one read decides which of its ids
	 *    this order adopted (what `#liveHold` read per id);
	 *  - each SKU is pruned in ONE compare-and-set against the revision already in hand
	 *    (falling back to the re-reading `#prune` if a peer moved it).
	 *
	 * So one id on one SKU is five calls rather than seven, and N ids over S SKUs are
	 * 3N + 2S rather than 7N. An id already terminal only has any hold residue pruned,
	 * as in `releaseAdopted`. Not atomic across SKUs; every step is idempotent, so a
	 * partial application is completed by any replayer.
	 *
	 * {@link releaseAdoptedManyReporting} is the same call, answering what it released.
	 */
	async releaseAdoptedMany(reservationIds: readonly string[], orderId: string): Promise<void> {
		await this.releaseAdoptedManyReporting(reservationIds, orderId);
	}

	/**
	 * {@link releaseAdoptedMany}, answering the holds whose terminal state is
	 * `released` and that were still in the aggregate this call read: the ones whose
	 * units this call's prune returns (or a peer's, racing it, returned). A hold that
	 * was not this order's, that a commit won, or that was already gone is not in the
	 * answer. Same calls, same writes; the port's `releaseAdoptedMany` answers nothing.
	 */
	async releaseAdoptedManyReporting(
		reservationIds: readonly string[],
		orderId: string,
	): Promise<ReleasedHold[]> {
		const ids = [...new Set(reservationIds)];
		if (ids.length === 0) return [];
		const rows = await Promise.all(ids.map((id) => this.#index.getVersioned(id)));
		const live = new Map<string, LiveRelease[]>();
		const residue = new Map<string, PruneEntry[]>();
		for (const [i, id] of ids.entries()) {
			const row = rows[i];
			if (row === null || row === undefined) continue;
			const index = row.value;
			if (index.terminalState !== undefined) {
				const entries = this.#pruneEntries(index, id);
				if (entries.length > 0)
					residue.set(index.sku, [...(residue.get(index.sku) ?? []), ...entries]);
				continue;
			}
			live.set(index.sku, [...(live.get(index.sku) ?? []), { id, index, revision: row.revision }]);
		}
		const released: ReleasedHold[] = [];
		for (const sku of new Set([...live.keys(), ...residue.keys()])) {
			released.push(
				...(await this.#releaseAdoptedOnSku(
					sku,
					live.get(sku) ?? [],
					residue.get(sku) ?? [],
					orderId,
				)),
			);
		}
		return released;
	}

	/** One SKU's share of {@link releaseAdoptedMany}: one read, the per-id terminal
	 *  writes for the holds this order adopted, one prune. */
	async #releaseAdoptedOnSku(
		sku: string,
		live: readonly LiveRelease[],
		residue: readonly PruneEntry[],
		orderId: string,
	): Promise<ReleasedHold[]> {
		const current = await this.#inventory.getVersioned(sku);
		if (current === null) return [];
		const doc = normalizeInventoryDoc(current.value);
		const entries: PruneEntry[] = [...residue];
		for (const { id, index, revision } of live) {
			const hold = doc.holds[index.idempotencyKey];
			// `#liveHold` plus `releaseAdopted`'s scope check, on the one read.
			if (hold === undefined || hold.reservationId !== id) continue;
			if (hold.state !== "adopted" || hold.orderId !== orderId) continue;
			await this.#markKeyTerminal(index.idempotencyKey, { ok: true, reservationId: id }, id);
			const terminal = await this.#setTerminalStateAt(id, index, revision, "released");
			entries.push({ reserveKey: index.idempotencyKey, reservationId: id, terminal });
		}
		if (entries.length === 0) return [];
		// What this prune returns: each released entry whose hold this read still had.
		const released: ReleasedHold[] = [];
		for (const entry of entries) {
			const hold = doc.holds[entry.reserveKey];
			if (entry.terminal !== "released" || hold?.reservationId !== entry.reservationId) continue;
			released.push({ reservationId: entry.reservationId, qty: hold.qty });
		}
		if (await this.#pruneAt(sku, current.revision, doc, entries)) return released;
		// A peer moved the aggregate since the read: the ordinary, re-reading prune.
		await this.#prune(sku, entries, "releaseAdoptedMany");
		return released;
	}

	/**
	 * `#setTerminalState` against a revision already read, answering the terminal
	 * state that WON — this call's, or a peer's that got there first (first wins, as
	 * ever). Only a moved revision costs the re-reading path.
	 */
	async #setTerminalStateAt(
		reservationId: string,
		index: ReservationIndexDoc,
		revision: string,
		terminal: TerminalReservationState,
	): Promise<TerminalReservationState> {
		const written = await this.#index.compareAndSet(reservationId, revision, {
			...index,
			terminalState: terminal,
		});
		if (written.applied) return terminal;
		return this.#setTerminalState(reservationId, terminal);
	}

	/** `#prune`'s write against an aggregate already read. False when a peer moved it. */
	async #pruneAt(
		sku: string,
		revision: string,
		doc: InventoryDoc,
		entries: readonly PruneEntry[],
	): Promise<boolean> {
		const next = withoutPruned(doc, entries);
		if (next === null) return true;
		const written = await this.#inventory.compareAndSet(sku, revision, next);
		return written.applied;
	}

	/**
	 * Batched settle. Every id is classified first (an unknown one PROPAGATES as
	 * `ReservationNotFoundError`, matching singular `commit` — unlike `adoptMany`,
	 * which folds an unknown id into `lost`), then the surviving work is applied
	 * one `compareAndSet` per SKU. Not atomic across SKUs; each per-SKU write is
	 * idempotent, so a partial application is safe to re-run.
	 *
	 * Duplicate input ids are collapsed: membership sets must not report an id
	 * twice because a caller listed it twice.
	 */
	async commitMany(reservationIds: string[]): Promise<CommitManyResult> {
		const ids = [...new Set(reservationIds)];
		if (ids.length === 0) return { lost: [] };
		const indexes = await this.#resolveMany(ids);

		const bySku = new Map<string, SettleTarget[]>();
		for (const id of ids) {
			const index = indexes.get(id);
			if (index === undefined) throw new ReservationNotFoundError(id);
			const group = bySku.get(index.sku) ?? [];
			group.push({ id, index });
			bySku.set(index.sku, group);
		}

		const lost: string[] = [];
		for (const [sku, group] of bySku) {
			const winners = await this.#settleGroup(sku, group, "committed", "commitMany");
			for (const { id } of group) {
				if (winners.get(id) !== "committed") lost.push(id);
			}
		}
		return { lost };
	}

	/** Decide all cart-held settlements on this SKU before archiving any of them. */
	async #settleGroup(
		sku: string,
		group: readonly SettleTarget[],
		terminal: "committed" | "released",
		operation: "commit" | "commitMany" | "release" | "releaseHeld",
	): Promise<Map<string, SettleState>> {
		const { states: decisions, snapshot } = await this.#cas(operation, async () => {
			const current = await this.#inventory.getVersioned(sku);
			const doc = normalizeInventoryDoc(current?.value ?? newInventoryDoc(sku, 0));
			const holds = { ...doc.holds };
			const pendingSettlements = { ...doc.pendingSettlements };
			const states = new Map<string, SettleState>();
			let onHand = doc.onHand;
			let changed = false;

			for (const { id, index } of group) {
				const tracked = Object.hasOwn(pendingSettlements, id) ? pendingSettlements[id] : undefined;
				if (
					tracked !== undefined &&
					index.terminalState !== undefined &&
					tracked !== index.terminalState
				) {
					throw new Error(`conflicting settlement for reservation ${id}`);
				}
				const decided = tracked ?? index.terminalState;
				if (decided !== undefined) {
					states.set(id, decided);
					continue;
				}
				const key = index.idempotencyKey;
				const hold = holds[key];
				if (hold?.reservationId !== id) {
					// A peer may have archived the decision and removed the SKU witness
					// since the caller read the index.
					const latest = await this.#index.get(id);
					const state = latest?.terminalState;
					if (state === undefined && operation === "releaseHeld") {
						const outcome = await this.#keys.get(key);
						if (
							outcome?.state === "terminal" &&
							outcome.result.ok &&
							outcome.reservationId === id
						) {
							// Legacy cart releases removed the hold before archiving. Verify
							// absence AFTER seeing success, in case reserve just created it.
							const checked = await this.#inventory.getVersioned(sku);
							if (checked?.revision !== current?.revision) return CAS_RETRY;
							states.set(id, "released");
							continue;
						}
					}
					states.set(id, state ?? "pending");
					continue;
				}
				if (hold.state === "adopted") {
					states.set(id, "adopted");
					continue;
				}
				const outcome = await this.#markKeyTerminal(key, { ok: true, reservationId: id }, id);
				if (!outcome.ok) {
					// The reserve was refused, so this late hold was never sold to anyone:
					// give its units back rather than leave them to a replay of the key.
					states.set(id, await this.#undoRejectedHold(sku, key, id));
					continue;
				}
				if (outcome.reservationId !== id) {
					states.set(id, "failed");
					continue;
				}
				delete holds[key];
				Object.defineProperty(pendingSettlements, id, {
					value: terminal,
					enumerable: true,
					configurable: true,
				});
				if (terminal === "released") onHand += hold.qty;
				states.set(id, terminal);
				changed = true;
			}
			if (!changed) {
				return casDone({ states, snapshot: current && { value: doc, revision: current.revision } });
			}
			if (current === null) return CAS_RETRY;
			// Keep older evidence until archived. A single cart release replaces
			// at most one old marker, so it can run on the cron's Free budget even
			// after a large interrupted commitMany. The marker count stays bounded
			// by the largest unsettled batch.
			const older = Object.entries(doc.pendingSettlements ?? {});
			await Promise.all(
				(operation === "releaseHeld" ? older.slice(0, 1) : older).map(async ([id, state]) => {
					await this.#archiveSettlement(id, state);
					delete pendingSettlements[id];
				}),
			);
			const next = { ...doc, holds, pendingSettlements, onHand };
			const written = await this.#inventory.compareAndSet(sku, current.revision, next);
			return written.applied
				? casDone({ states, snapshot: { value: next, revision: written.revision } })
				: CAS_RETRY;
		});

		const prunable = await Promise.all(
			group.map(async ({ id, index }) => {
				const state = decisions.get(id);
				if (state === undefined || state === "pending" || state === "failed") return [];
				// Once adopted, this reservation is permanently outside the cart-held
				// CAS. Preserve the adopted paths' index arbitration and batched prune.
				if (state === "adopted" && operation === "releaseHeld") return [];
				const winner =
					index.terminalState ??
					(state === "adopted"
						? await this.#recordTerminal(index.idempotencyKey, id, terminal)
						: await this.#archiveSettlement(id, state));
				decisions.set(id, winner);
				return this.#pruneEntries({ ...index, terminalState: winner }, id);
			}),
		);
		const entries = prunable.flat();
		if (
			snapshot !== null &&
			!(await this.#pruneAt(sku, snapshot.revision, snapshot.value, entries))
		) {
			await this.#prune(sku, entries, operation);
		}
		return decisions;
	}

	async #archiveSettlement(
		id: string,
		state: "committed" | "released",
	): Promise<"committed" | "released"> {
		const archived = await this.#setTerminalState(id, state);
		if (archived !== state) throw new Error(`conflicting settlement for reservation ${id}`);
		return archived;
	}

	// -- adopt ----------------------------------------------------------------

	/**
	 * The guarded `held → adopted` flip. Scoped to a hold that is `held` and whose
	 * deadline is still in the future, so it can never adopt a hold the expiry
	 * sweep is about to reap. An already-`adopted` hold for THIS order resolves to
	 * `ok` without re-checking the deadline (the idempotent replay of order
	 * creation); anything else is `RESERVATION_LOST`.
	 *
	 * A hold with NO stamped deadline is NOT adoptable, per the port's own
	 * statement of the guard (`WHERE state='held' AND expires_at > :now`, where a
	 * SQL `NULL` never satisfies the comparison). The in-memory fake treats an
	 * unstamped hold as adoptable and is the outlier; reconciling the two is a
	 * follow-up on the fake, outside this increment. In practice the cart stamps
	 * the deadline before checkout, so this is the "never stamped ⇒ not a checkout
	 * hold" case, not a live one.
	 */
	async adopt(input: AdoptInput): Promise<AdoptResult> {
		const index = await this.#mustIndex(input.reservationId);
		if (index.terminalState !== undefined) return { ok: false, reason: "RESERVATION_LOST" };
		const result = await this.#adoptGrouped(
			index.sku,
			[{ id: input.reservationId, index }],
			{
				orderId: input.orderId,
				holdExpiresAt: input.holdExpiresAt,
				now: input.now,
			},
			"adopt",
		);
		return result.adopted.length === 1 ? { ok: true } : { ok: false, reason: "RESERVATION_LOST" };
	}

	/**
	 * Batched `adopt`: one order's holds across N SKUs. An unknown id is folded
	 * into `lost` and never throws — the asymmetry with `commitMany` is deliberate
	 * and is the port's. Applied one `compareAndSet` per SKU; not atomic across
	 * SKUs, and every flip is idempotent by reservation id. Duplicate input ids are
	 * collapsed.
	 */
	async adoptMany(input: AdoptManyInput): Promise<AdoptManyResult> {
		const ids = [...new Set(input.reservationIds)];
		if (ids.length === 0) return { adopted: [], lost: [] };
		const indexes = await this.#resolveMany(ids);

		const adopted: string[] = [];
		const lost: string[] = [];
		const bySku = new Map<string, Array<{ id: string; index: ReservationIndexDoc }>>();
		for (const id of ids) {
			const index = indexes.get(id);
			if (index === undefined || index.terminalState !== undefined) {
				lost.push(id); // unknown, committed, released or failed ⇒ lost, never a throw
				continue;
			}
			const group = bySku.get(index.sku) ?? [];
			group.push({ id, index });
			bySku.set(index.sku, group);
		}

		for (const [sku, group] of bySku) {
			const outcome = await this.#adoptGrouped(sku, group, input, "adoptMany");
			adopted.push(...outcome.adopted);
			lost.push(...outcome.lost);
		}
		return { adopted, lost };
	}

	/** Every adopt for ONE sku in a single `compareAndSet`. */
	async #adoptGrouped(
		sku: string,
		group: ReadonlyArray<{ id: string; index: ReservationIndexDoc }>,
		input: { orderId: string; holdExpiresAt: string; now: string },
		operation: string,
	): Promise<AdoptManyResult> {
		return this.#cas<AdoptManyResult>(operation, async () => {
			const current = await this.#inventory.getVersioned(sku);
			if (current === null) {
				return casDone<AdoptManyResult>({ adopted: [], lost: group.map((e) => e.id) });
			}
			const doc = normalizeInventoryDoc(current.value);
			const holds = { ...doc.holds };
			const adopted: string[] = [];
			const lost: string[] = [];
			let changed = false;

			for (const { id, index } of group) {
				const hold = holds[index.idempotencyKey];
				if (hold === undefined || hold.reservationId !== id) {
					lost.push(id);
					continue;
				}
				if (hold.state === "adopted") {
					// Idempotent replay for THIS order — no deadline re-check, so a hold
					// adopted for this order past its deadline is still success.
					if (hold.orderId === input.orderId) adopted.push(id);
					else lost.push(id);
					continue;
				}
				if (hold.expiresAt === null || hold.expiresAt <= input.now) {
					lost.push(id); // never stamped, or about to be swept
					continue;
				}
				holds[index.idempotencyKey] = {
					...hold,
					state: "adopted",
					orderId: input.orderId,
					expiresAt: input.holdExpiresAt,
				};
				adopted.push(id);
				changed = true;
			}

			if (!changed) return casDone<AdoptManyResult>({ adopted, lost });
			const written = await this.#inventory.compareAndSet(sku, current.revision, { ...doc, holds });
			if (!written.applied) return CAS_RETRY;
			return casDone<AdoptManyResult>({ adopted, lost });
		});
	}

	// -- adjust ----------------------------------------------------------------

	/**
	 * Move a live `held` hold to `newQty`, coupling the qty change with its
	 * inventory movement in ONE `compareAndSet` — the qty never moves without the
	 * stock. An increase is the oversell-critical guarded decrement of the delta
	 * (`OUT_OF_STOCK` when the units are genuinely not there, hold unchanged); a
	 * decrease is an unconditional return of units.
	 *
	 * **Exactly-once by per-key claim document.**
	 * `inventory_movements/adjust:{key}` carries the intent and is updated to
	 * `applied` with the recorded result once the units moved. A replay reads it
	 * first: `applied` ⇒ the recorded result, moving nothing, even for a stale replay
	 * arriving after later same-reservation adjusts. Guards run BEFORE the claim, so
	 * an unknown or non-`held` reservation never consumes the key.
	 *
	 * **A claimed-but-unapplied intent is re-derived while the hold is live.** A
	 * completion reads the hold's current qty and applies the absolute `toQty`
	 * against it. The claim's `fromQty` records what the caller observed when it
	 * claimed the intent. Replay also checks for a legacy index-first settlement.
	 *
	 * **Every caller's answer comes from the durable record only**, never from a
	 * locally computed value a same-key peer could disagree with: after the write
	 * phase, the answer is read back from the claim document, or from the aggregate's
	 * own witness (the applied-movement ring, or the hold's `lastMovementKey`) which
	 * is then recorded on the claim. First writer wins, and both callers return it.
	 *
	 * Before a full ring evicts an answer, #beforeMovement makes it durable.
	 */
	async adjust(reservationId: string, newQty: number, key: IdempotencyKey): Promise<ReserveResult> {
		assertPositiveInt(newQty, "adjust", "newQty");

		const claimId = adjustClaimId(key);
		const existing = await this.#movements.get(claimId);
		if (existing !== null) {
			const claim = this.#asAdjustClaim(key, existing, reservationId);
			if (claim.applied !== undefined) return { ...claim.applied.result };
			return this.#applyAdjustClaim(key, claimId, claim, true);
		}

		const index = await this.#mustIndex(reservationId);
		if (index.terminalState !== undefined) {
			throw new ReservationNotHeldError(reservationId, index.terminalState);
		}
		const doc = await this.#inventory.get(index.sku);
		const hold = doc?.holds?.[index.idempotencyKey];
		if (hold?.reservationId !== reservationId) {
			throw await this.#notHeld(reservationId, doc);
		}
		if (hold.state !== "held") throw new ReservationNotHeldError(reservationId, hold.state);

		const intent: AdjustClaim = {
			kind: "adjust",
			evictionSafe: true,
			sku: index.sku,
			reservationId,
			reserveKey: index.idempotencyKey,
			fromQty: hold.qty,
			toQty: newQty,
			createdAt: this.#clock.now().toISOString(),
		};
		const written = await this.#movements.compareAndSet(claimId, null, intent);
		if (!written.applied) {
			// A same-key peer claimed first; its intent is the one that counts.
			const peer = await this.#movements.get(claimId);
			if (peer !== null) {
				const claim = this.#asAdjustClaim(key, peer, reservationId);
				if (claim.applied !== undefined) return { ...claim.applied.result };
				return this.#applyAdjustClaim(key, claimId, claim, true);
			}
		}
		return this.#applyAdjustClaim(key, claimId, intent);
	}

	/** Narrow a movement claim to an adjust of THIS reservation, or reject it. */
	#asAdjustClaim(key: string, claim: MovementClaimDoc, reservationId: string): AdjustClaim {
		if (claim.kind !== "adjust") {
			throw new AdjustReservationMismatchError(key, describeOtherKind(claim), reservationId);
		}
		if (claim.reservationId !== reservationId) {
			throw new AdjustReservationMismatchError(key, claim.reservationId, reservationId);
		}
		return claim;
	}

	/**
	 * Apply a claimed adjust to the aggregate, then read the answer back out of the
	 * durable record. The two phases are separate on purpose: the write phase is
	 * once-only by the aggregate's own witness, and the answer phase is shared by
	 * every same-key caller, so a winner and a loser cannot disagree.
	 */
	async #applyAdjustClaim(
		key: string,
		claimId: string,
		claim: AdjustClaim,
		replayingPendingClaim = false,
	): Promise<ReserveResult> {
		const result = await this.#cas<ReserveResult>("adjust", async () => {
			// A legacy settlement can leave a terminal index beside a held row.
			// Read the index before the SKU so any movement applied before settlement
			// is visible as a witness. Fresh claims already checked the index.
			const terminal = replayingPendingClaim
				? (await this.#index.get(claim.reservationId))?.terminalState
				: undefined;
			const current = await this.#inventory.getVersioned(claim.sku);
			if (current === null) throw await this.#notHeld(claim.reservationId, null);
			const doc = normalizeInventoryDoc(current.value);
			const remembered = await this.#beforeMovement(doc, key, claim, claimId);
			if (remembered?.kind === "adjust") return casDone(remembered.result);

			const hold = doc.holds[claim.reserveKey];
			if (hold === undefined || hold.reservationId !== claim.reservationId) {
				throw await this.#notHeld(claim.reservationId, doc);
			}
			const success: ReserveResult = { ok: true, reservationId: claim.reservationId };
			if (hold.lastMovementKey === key) return casDone(success);
			const state = terminal ?? hold.state;
			if (state !== "held") throw new ReservationNotHeldError(claim.reservationId, state);
			await this.#prepareMovementAppend(doc, key, claim);

			// Re-derive the delta after each lost CAS. A refusal also consumes its key.
			const delta = claim.toQty - hold.qty;
			const answer = delta > doc.onHand ? OUT_OF_STOCK : success;
			const written = await this.#inventory.compareAndSet(claim.sku, current.revision, {
				...doc,
				...(answer.ok && {
					onHand: doc.onHand - delta,
					holds: {
						...doc.holds,
						[claim.reserveKey]: { ...hold, qty: claim.toQty, lastMovementKey: key },
					},
				}),
				appliedMovements: pushAppliedMovement(doc.appliedMovements, {
					key,
					kind: "adjust",
					result: answer,
				}),
			});
			return written.applied ? casDone<ReserveResult>(answer) : CAS_RETRY;
		});
		const stored = await this.#recordMovement({ kind: "adjust", key, result });
		return stored.kind === "adjust" ? { ...stored.result } : result;
	}

	// -- the cart's hold deadline ---------------------------------------------

	/**
	 * {@link HoldDeadlineStamper.stampHoldDeadline} — the `held`-scoped deadline
	 * write that is ALSO the cart's attach guard.
	 *
	 * It is the document counterpart of the SQL adapter's
	 * `UPDATE reservations SET expires_at = :deadline WHERE id = :id AND
	 * state = 'held'`: one guarded compare-and-set in which the state precondition,
	 * the ownership check and the new deadline commit together. That is why the
	 * cart store may treat `true` as durable proof the hold was live — a read could
	 * only prove it was live a moment ago.
	 *
	 * It lives here rather than on the port because it is not commerce policy: the
	 * deadline is the cart's, and the only reason the inventory aggregate has to
	 * write it is that the hold lives inside the inventory document.
	 */
	async stampHoldDeadline(reservationId: string, expiresAt: string): Promise<boolean> {
		const index = await this.#index.get(reservationId);
		if (index === null) return false;
		// A settled reservation is never stampable, even while its hold is still in the
		// aggregate: the terminal record is written BEFORE the prune, so a committed or
		// released reservation can leave a hold that still reads `held`. Stamping it
		// would let a cart attach a line to spent units. The same gate `expireHold`'s
		// claim applies before minting a fresh expiry token, for the same reason.
		if (index.terminalState !== undefined) return false;
		return this.#cas<boolean>("stampHoldDeadline", async () => {
			const current = await this.#inventory.getVersioned(index.sku);
			if (current === null) return casDone(false);
			const doc = normalizeInventoryDoc(current.value);
			const hold = doc.holds[index.idempotencyKey];
			// No hold, somebody else's hold, or a hold that has left `held`: there is
			// nothing this may touch. `false`, never a throw — the caller (the cart's
			// attach guard) turns it into the port's typed `HoldExpiredError`.
			if (hold === undefined || hold.reservationId !== reservationId) return casDone(false);
			if (hold.state !== "held") return casDone(false);
			// Idempotent: the deadline it already carries needs no write, and skipping
			// one keeps a replay from adding contention to a hot aggregate.
			if (hold.expiresAt === expiresAt) return casDone(true);
			const written = await this.#inventory.compareAndSet(index.sku, current.revision, {
				...doc,
				holds: { ...doc.holds, [index.idempotencyKey]: { ...hold, expiresAt } },
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	// -- raw stock reads and writes -------------------------------------------

	/**
	 * Create-if-absent initial stock. The document id IS the idempotency, so this
	 * is one `compareAndSet(sku, null, …)`: seeding a new sku creates it, and
	 * re-seeding an existing one — including one a `reserve` has already
	 * decremented — is a no-op that never clobbers the live count.
	 */
	async seedOnHand(sku: string, qty: number): Promise<void> {
		if (!Number.isSafeInteger(qty) || qty < 0) {
			throw new RangeError(`seedOnHand() requires a non-negative integer, got ${String(qty)}`);
		}
		await this.#inventory.compareAndSet(sku, null, newInventoryDoc(sku, qty));
	}

	/** A sku with no document reads `0` — mirrors the SQL adapter's LEFT JOIN miss. */
	async getOnHand(sku: string): Promise<number> {
		const doc = await this.#inventory.get(sku);
		return doc?.onHand ?? 0;
	}

	/** The same read with row presence preserved: `null` means "no document". */
	async findOnHand(sku: string): Promise<number | null> {
		const doc = await this.#inventory.get(sku);
		return doc === null ? null : doc.onHand;
	}

	/**
	 * Restocks have no watermark. The aggregate must still fit in a safe
	 * integer even if every live hold is subsequently released.
	 */
	async restock(sku: string, qty: number, key: IdempotencyKey): Promise<RestockResult> {
		assertPositiveInt(qty, "restock", "qty");
		const result = await this.#moveStock(sku, qty, key, "restock", undefined);
		return result.ok ? result : { ok: false, reason: "UNKNOWN_SKU" };
	}

	/**
	 * Merchant stock removal: the oversell-critical guarded decrement, the same
	 * `onHand >= qty` guard `reserve` uses and competing for the same units. It can
	 * never drive the count below zero. `options.expectedOnHand`, when given, is
	 * judged on the same read the decrement's compare-and-set is conditioned on.
	 */
	async removeStock(
		sku: string,
		qty: number,
		key: IdempotencyKey,
		options?: StockMovementOptions,
	): Promise<StockRemovalResult> {
		assertPositiveInt(qty, "removeStock", "qty");
		assertStockMovementOptions("removeStock", options);
		return this.#moveStock(sku, qty, key, "removal", options?.expectedOnHand);
	}

	/**
	 * The shared `restock`/`removeStock` body. Exactly-once by per-key claim
	 * document: `inventory_movements/stock:{key}` carries the intent (sku,
	 * direction, qty) — which is what makes a key reused for a DIFFERENT movement a
	 * typed rejection rather than an `ok` echoing the wrong one — and is updated to
	 * `applied` with the recorded result once the units moved. An `UNKNOWN_SKU`
	 * rejection precedes the claim, so it does not consume the key; an
	 * `INSUFFICIENT_STOCK` or `STALE_ON_HAND` on a known sku is a terminal outcome
	 * that does. The watermark rides IN the claim and is judged inside the
	 * aggregate's compare-and-set, so it can never be checked against a count
	 * that moved between the check and the write.
	 */
	async #moveStock(
		sku: string,
		qty: number,
		key: string,
		direction: StockDirection,
		expectedOnHand: number | undefined,
	): Promise<StockRemovalResult> {
		const claimId = stockClaimId(key);
		const resume = (existing: MovementClaimDoc): Promise<StockRemovalResult> => {
			const claim = this.#asStockClaim(key, existing, sku, direction, qty, expectedOnHand);
			return claim.applied !== undefined
				? Promise.resolve(replayedAnswer(claim.applied.result))
				: this.#applyStockClaim(key, claimId, claim);
		};
		const existing = await this.#movements.get(claimId);
		if (existing !== null) return resume(existing);

		// Stock movements require a row allocated by a seed or catalog rename.
		// An unknown SKU leaves the key unconsumed.
		const initial = await this.#inventory.get(sku);
		if (initial === null) return { ok: false, reason: "UNKNOWN_SKU" };
		// Reject invalid input before claiming its key. Check again at the
		// pinned revision below in case another delivery landed meanwhile.
		if (direction === "restock") {
			try {
				increasedOnHand(normalizeInventoryDoc(initial), qty);
			} catch (error) {
				// A peer may have used the last safe unit with THIS key
				// between the claim read and the inventory read.
				if (!(error instanceof RangeError)) throw error;
				const peer = await this.#movements.get(claimId);
				if (peer === null) throw error;
				return resume(peer);
			}
		}

		const intent: StockMovementClaim = {
			kind: "stock",
			evictionSafe: true,
			sku,
			direction,
			qty,
			...(expectedOnHand === undefined ? {} : { expectedOnHand }),
			createdAt: this.#clock.now().toISOString(),
		};
		const written = await this.#movements.compareAndSet(claimId, null, intent);
		if (!written.applied) {
			const peer = await this.#movements.get(claimId);
			if (peer !== null) return resume(peer);
		}
		return this.#applyStockClaim(key, claimId, intent);
	}

	/** Narrow a movement claim to THIS stock movement, or reject the reuse. */
	#asStockClaim(
		key: string,
		claim: MovementClaimDoc,
		sku: string,
		direction: StockDirection,
		qty: number,
		expectedOnHand: number | undefined,
	): StockMovementClaim {
		if (
			claim.kind !== "stock" ||
			claim.sku !== sku ||
			claim.direction !== direction ||
			claim.qty !== qty ||
			// A claim recorded BEFORE watermarks existed carries none, and is
			// honoured whatever the caller now sends: it was written by a release
			// whose keys already embedded the watermark they were taken against.
			// The RECORDED intent wins — an applied one echoes its answer, and a
			// pending one completes as recorded, which is unconditionally.
			(claim.expectedOnHand !== undefined && claim.expectedOnHand !== expectedOnHand)
		) {
			throw new StockMovementMismatchError(
				key,
				describeOtherKind(claim),
				describeMovement(direction, qty, sku, expectedOnHand),
			);
		}
		return claim;
	}

	/** Apply a claimed stock movement to the aggregate, then mark it applied. */
	async #applyStockClaim(
		key: string,
		claimId: string,
		claim: StockMovementClaim,
	): Promise<StockRemovalResult> {
		// Whether THIS call found the movement already on the aggregate (its
		// witness in the applied-movement ring) rather than applying it.
		let replayed = false;
		const result = await this.#cas<StockRemovalResult>(
			claim.direction === "restock" ? "restock" : "removeStock",
			async () => {
				const current = await this.#inventory.getVersioned(claim.sku);
				if (current === null) {
					return casDone<StockRemovalResult>({ ok: false, reason: "UNKNOWN_SKU" });
				}
				const doc = normalizeInventoryDoc(current.value);
				const remembered = await this.#beforeMovement(doc, key, claim, claimId);
				if (remembered?.kind === "stock") {
					replayed = true;
					return casDone<StockRemovalResult>({ ...remembered.result });
				}

				await this.#prepareMovementAppend(doc, key, claim);
				let moved: StockRemovalResult;
				let onHand = doc.onHand;
				if (claim.expectedOnHand !== undefined && doc.onHand !== claim.expectedOnHand) {
					// Judged on the SAME read the compare-and-set below is conditioned
					// on, so the count cannot move between this check and the write.
					moved = { ok: false, reason: "STALE_ON_HAND", onHand: doc.onHand };
				} else if (claim.direction === "restock") {
					onHand = increasedOnHand(doc, claim.qty);
					moved = { ok: true, onHand };
				} else if (doc.onHand < claim.qty) {
					moved = { ok: false, reason: "INSUFFICIENT_STOCK", onHand: doc.onHand };
				} else {
					onHand = doc.onHand - claim.qty;
					moved = { ok: true, onHand };
				}

				const written = await this.#inventory.compareAndSet(claim.sku, current.revision, {
					...doc,
					onHand,
					appliedMovements: pushAppliedMovement(doc.appliedMovements, {
						key,
						kind: "stock",
						result: moved,
					}),
				});
				if (!written.applied) return CAS_RETRY;
				return casDone<StockRemovalResult>(moved);
			},
		);

		const stored = await this.#recordMovement({ kind: "stock", key, result });
		const answer = stored.kind === "stock" ? stored.result : result;
		return replayed ? replayedAnswer(answer) : { ...answer };
	}

	/**
	 * A full ring may have evicted this caller's key since it read the claim.
	 * Old writers also replaced same-key entries across kinds in short rings.
	 * Read the claim after pinning the aggregate revision so a concurrent
	 * application can be replayed and a later eviction defeats our CAS.
	 */
	async #beforeMovement(
		doc: InventoryDoc,
		key: string,
		claim: MovementClaimDoc,
		claimId: string,
	): Promise<AppliedMovement | undefined> {
		const ring = doc.appliedMovements;
		const remembered = findAppliedMovement(ring, key, claim.kind);
		if (remembered !== undefined) return remembered;
		if (
			(ring?.length ?? 0) < APPLIED_MOVEMENT_RING_SIZE &&
			(claim.evictionSafe === true || findAppliedMovement(ring, key) === undefined)
		) {
			return undefined;
		}
		return recordedMovement(key, await this.#movements.get(claimId));
	}

	async #prepareMovementAppend(
		doc: InventoryDoc,
		key: string,
		claim: MovementClaimDoc,
	): Promise<void> {
		const ring = doc.appliedMovements;
		const full = ring !== undefined && ring.length >= APPLIED_MOVEMENT_RING_SIZE;
		// Reached only after checking for this kind's witness and the durable
		// result. A raw key match here may be a legacy cross-ledger overwrite.
		if (claim.evictionSafe !== true && (full || findAppliedMovement(ring, key) !== undefined)) {
			throw new InventoryMovementRecoveryError(key, claim.kind, claim.sku);
		}
		if (full) {
			const oldest = ring[0];
			if (oldest) await this.#recordMovement(oldest);
		}
	}

	/** Return the first durable answer, including when a peer won the write. */
	async #recordMovement(entry: AppliedMovement): Promise<AppliedMovement> {
		const id = entry.kind === "stock" ? stockClaimId(entry.key) : adjustClaimId(entry.key);
		return this.#cas<AppliedMovement>("movementApplied", async () => {
			const current = await this.#movements.getVersioned(id);
			if (current === null) throw new Error("missing inventory movement claim");
			const claim = current.value;
			const recorded = recordedMovement(entry.key, claim);
			if (recorded) return casDone(recorded);

			const appliedAt = this.#clock.now().toISOString();
			let next: MovementClaimDoc;
			if (claim.kind === "stock" && entry.kind === "stock") {
				next = { ...claim, applied: { result: entry.result, appliedAt } };
			} else if (claim.kind === "adjust" && entry.kind === "adjust") {
				next = { ...claim, applied: { result: entry.result, appliedAt } };
			} else {
				throw new Error("mismatched inventory movement claim");
			}
			const written = await this.#movements.compareAndSet(id, current.revision, next);
			return written.applied ? casDone(entry) : CAS_RETRY;
		});
	}

	// -- shared internals ------------------------------------------------------

	#cas<T>(operation: string, step: (attempt: number) => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}

	/** An id absent from `reservation_index` is provably unknown. */
	async #mustIndex(reservationId: string): Promise<ReservationIndexDoc> {
		const index = await this.#index.get(reservationId);
		if (index === null) throw new ReservationNotFoundError(reservationId);
		return index;
	}

	async #resolveMany(reservationIds: readonly string[]): Promise<Map<string, ReservationIndexDoc>> {
		const rows = await Promise.all(reservationIds.map((id) => this.#index.get(id)));
		const byId = new Map<string, ReservationIndexDoc>();
		for (const [i, id] of reservationIds.entries()) {
			const row = rows[i];
			if (row !== null && row !== undefined) byId.set(id, row);
		}
		return byId;
	}

	async #notHeld(
		reservationId: string,
		doc: InventoryDoc | null,
	): Promise<ReservationNotHeldError> {
		const state =
			pendingSettlementOf(doc, reservationId) ??
			(await this.#index.get(reservationId))?.terminalState ??
			"pending";
		return new ReservationNotHeldError(reservationId, state);
	}

	/** The hold this reservation owns, if it is still live in the aggregate. */
	async #liveHold(
		index: ReservationIndexDoc,
		reservationId: string,
	): Promise<HoldEntry | undefined> {
		if (index.terminalState !== undefined) return undefined;
		const doc = await this.#inventory.get(index.sku);
		if (doc === null) return undefined;
		const hold = normalizeInventoryDoc(doc).holds[index.idempotencyKey];
		// A hold filed under this key but owned by a DIFFERENT id cannot be this
		// reservation's — a completion always reuses the claimed id, so this is only
		// reachable if an id source collided.
		return hold !== undefined && hold.reservationId === reservationId ? hold : undefined;
	}

	#pruneEntries(index: ReservationIndexDoc, reservationId: string): PruneEntry[] {
		if (index.terminalState === undefined || index.terminalState === "failed") return [];
		return [{ reserveKey: index.idempotencyKey, reservationId, terminal: index.terminalState }];
	}

	/**
	 * The ordered settle: **terminal outcome, then terminal state, then the prune**.
	 * Writing the outcome before the prune is what keeps a reserve replay from
	 * looking fresh after the hold is gone. Every step is idempotent, so any
	 * replayer can finish an interrupted settle.
	 *
	 * The terminal state is first-wins, so the prune returns or consumes the units
	 * by the state that WON — this call's, or a peer's that got there between this
	 * call's read and its write (#593) — never by the one requested. Answers the
	 * winner, so a caller that lost can say so.
	 */
	async #settle(
		index: ReservationIndexDoc,
		reservationId: string,
		terminal: TerminalReservationState,
	): Promise<TerminalReservationState> {
		const winner = await this.#recordTerminal(index.idempotencyKey, reservationId, terminal);
		const entries = this.#pruneEntries({ ...index, terminalState: winner }, reservationId);
		await this.#prune(index.sku, entries, terminal === "committed" ? "commit" : "release");
		return winner;
	}

	/** Steps 1 and 2 of the settle: the reserve key's answer, then the terminal
	 *  state. Answers the terminal state that won (see `#setTerminalState`). */
	async #recordTerminal(
		reserveKey: string,
		reservationId: string,
		terminal: TerminalReservationState,
	): Promise<TerminalReservationState> {
		// A hold exists, so the reserve succeeded: that is the answer the key
		// document must carry once the hold is gone.
		await this.#markKeyTerminal(reserveKey, { ok: true, reservationId }, reservationId);
		return this.#setTerminalState(reservationId, terminal);
	}

	/** Move a reservation key document to its terminal outcome. First writer wins. */
	async #markKeyTerminal(
		key: string,
		result: ReserveResult,
		reservationId: string | null,
	): Promise<ReserveResult> {
		return this.#cas<ReserveResult>("reserveKeyTerminal", async () => {
			const current = await this.#keys.getVersioned(key);
			if (current?.value.state === "terminal") return casDone({ ...current.value.result });
			const written = await this.#keys.compareAndSet(key, current?.revision ?? null, {
				state: "terminal",
				result,
				reservationId,
				recordedAt: this.#clock.now().toISOString(),
			});
			return written.applied ? casDone(result) : CAS_RETRY;
		});
	}

	/**
	 * First terminal state wins; a later one is a no-op. Answers the state that
	 * WON — this call's, or the one a peer wrote first. (A missing index entry
	 * cannot be settled by anyone else, so it answers the requested state.)
	 */
	async #setTerminalState(
		reservationId: string,
		terminal: TerminalReservationState,
	): Promise<TerminalReservationState> {
		return this.#cas<TerminalReservationState>("reservationTerminalState", async () => {
			const current = await this.#index.getVersioned(reservationId);
			if (current === null) return casDone(terminal);
			if (current.value.terminalState !== undefined) {
				return casDone(current.value.terminalState);
			}
			const written = await this.#index.compareAndSet(reservationId, current.revision, {
				...current.value,
				terminalState: terminal,
			});
			return written.applied ? casDone(terminal) : CAS_RETRY;
		});
	}

	/**
	 * Step 3 of the settle: remove the holds from the aggregate, returning units for
	 * the released ones. ONE `compareAndSet` for every entry on this sku. Idempotent
	 * — an already-pruned hold is simply absent — which is what makes an
	 * interrupted settle safe to re-run, and a partially applied batch safe to
	 * complete.
	 */
	async #prune(sku: string, entries: readonly PruneEntry[], operation: string): Promise<void> {
		if (entries.length === 0) return;
		await this.#cas<void>(operation, async () => {
			const current = await this.#inventory.getVersioned(sku);
			if (current === null) return casDone<void>(undefined);
			const next = withoutPruned(normalizeInventoryDoc(current.value), entries);
			if (next === null) return casDone<void>(undefined);
			const written = await this.#inventory.compareAndSet(sku, current.revision, next);
			return written.applied ? casDone<void>(undefined) : CAS_RETRY;
		});
	}
}
