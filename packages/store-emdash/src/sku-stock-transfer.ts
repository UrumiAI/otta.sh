/**
 * The sku-rename stock carry: moving one sku's units onto another across two
 * documents, with no transaction to hold them together.
 *
 * The rule it implements belongs to the `sku` COLUMN rather than to any one
 * caller (see `ProductCommerceStore`'s port doc, THE SKU-RENAME RULE), so all
 * three writers of that column — `upsert`, `updateCommerceFields` and
 * `updateVariantFields` — come through here:
 *
 *  0. **REFUSE while the source has a live (`held`/`adopted`) reservation.** A
 *     hold's units are already out of `onHand` and the hold cannot follow the
 *     rename, so there is nothing honest to move. This is now a read of the very
 *     document the carry is about to write, which makes the guard STRUCTURAL: a
 *     reservation landing a moment later loses the source's revision and the
 *     refusal re-fires on the retry, where the SQL adapter needed the source row
 *     locked first to get the same outcome.
 *  1. **CLAIM the target**, create-if-absent. The insert IS the occupancy test,
 *     which is what makes it safe under concurrency: two writers reaching for one
 *     free target cannot both see it free, because the second's
 *     `compareAndSet(id, null, …)` is an `INSERT … ON CONFLICT DO NOTHING` that
 *     reports `applied: false`. Occupied is occupied — a target holding `0` is
 *     still a row, and refuses exactly like a stocked one.
 *  2. **MOVE**, as an intent-claim (ADR-0019 §3, decision D2): ONE
 *     `compareAndSet` on the source sets `onHand → 0` *and* stamps
 *     `transferOut: { token, toSku, qty }`; the target then adds `qty` iff its
 *     `appliedTransfers` ring lacks the token; then the source clears the stamp.
 *  3. **RETAIN the source, zeroed.** A stock document is never deleted and never
 *     re-keyed: reservations name the bare sku, so the rows a sold sku leaves
 *     behind are load-bearing history.
 *
 * **Why the token is derived, not minted.** It is `commandKey` plus the two skus,
 * so a replay of the same rename computes the same token: the stamp is recognised
 * as its own, the target's ring already holds it, and nothing is added twice. A
 * freshly minted token would make every retry a second transfer.
 *
 * **Every step is completable by anybody.** A crash leaves exactly one of three
 * states, and each is finishable from the source document alone: stamped but not
 * applied (the target adds the units), applied but not cleared (the source drops
 * the stamp), or neither. {@link SkuStockTransfer.completePending} is that
 * completion, and it is what the caller's own retry, a later rename of the same
 * sku, and the sweeper all run. Units are conserved at every seam, because while
 * a stamp is present its `qty` is recorded in the source document rather than
 * lost between the two.
 *
 * **What is retired by construction.** The SQL adapter acquired BOTH inventory
 * rows, in sorted sku order, precisely so two crossing renames could not
 * deadlock — and recorded that the avoidance was incomplete, since the
 * product-side writers took a unique-index lock ahead of the inventory locks and
 * a lock-order deadlock was never mapped to a typed error. There is no lock here
 * at all, so there is no order to get wrong: crossing renames each refuse or
 * apply on their own documents' revisions, and the residual goes with the
 * mechanism.
 */
import { SkuHeldStockError, type Clock } from "@urumi.ai/otta-domain";
import { CAS_RETRY, casDone, withCasRetry, type CasRetryOptions } from "./cas-retry.js";
import {
	hasAppliedTransfer,
	liveHoldCount,
	newInventoryDoc,
	normalizeInventoryDoc,
	onHandAfterIncrease,
	pushAppliedTransfer,
	type InventoryDoc,
} from "./inventory-documents.js";
import type { PendingRenameDoc } from "./product-commerce-documents.js";
import type { StorageCollection, Versioned } from "./storage-access.js";

/** Which end of a carry a ledger entry records. Mirrors the SQL adapter's wording. */
export type SkuRenameDirection = "rename_out" | "rename_in";

/**
 * One end of a carry, in `inventory_movements` — the audit trail a rename leaves.
 *
 * Every other `onHand` mutation an operator can trigger already lands in that
 * collection; without these two entries a rename would be the one way to move
 * forty units and leave nothing behind explaining where they went.
 *
 * It shares the collection with the movement claims `EmdashInventoryStore` writes
 * but never their ID SPACE: these ids are prefixed `rename:`, and that store's
 * replay lookups only ever address `stock:`/`adjust:` ids, so neither can read the
 * other's documents. That is also why this is a type of its own rather than a
 * third member of `MovementClaimDoc` — a rename is not a replayable movement, and
 * widening that union would put it within reach of the per-key replay paths.
 *
 * WRITE-ONLY today: nothing reads these entries yet. The trail exists so the
 * history is already there when a stock-movements view surfaces it.
 */
export interface SkuRenameLedgerDoc {
	kind: "rename";
	sku: string;
	direction: SkuRenameDirection;
	/** Units that moved. Only ever written when units actually moved. */
	qty: number;
	outcome: "ok";
	/** What the sku held once this end of the move was applied. */
	resultOnHand: number;
	/** The carry this entry belongs to — the pair's only shared handle. */
	token: string;
	createdAt: string;
}

/**
 * The carry's once-only token: the product write's own idempotency key plus both
 * skus. Derived rather than minted, so a replay recomputes it (see the module doc).
 */
export function skuTransferToken(commandKey: string, fromSku: string, toSku: string): string {
	return `sku-rename:${commandKey}:${fromSku}->${toSku}`;
}

/**
 * The ledger entry's document id.
 *
 * Derived from the CLIENT's idempotency key, so a caller can occupy one — by
 * reusing a key across two renames of the same sku, or by crafting a movement key
 * that lands on the same string. A collision therefore costs the AUDIT ENTRY and
 * never the merchant's rename: the write is create-if-absent and a lost claim is
 * swallowed. Failing a correct rename on a key the operator never chose would be
 * the worse outcome by far.
 */
export function skuRenameLedgerId(
	commandKey: string,
	direction: SkuRenameDirection,
	sku: string,
): string {
	return `rename:${direction}:${commandKey}:${sku}`;
}

export interface SkuStockTransferOptions {
	inventory: StorageCollection<InventoryDoc>;
	/** The shared movement collection, viewed as the rename ledger it also holds. */
	ledger: StorageCollection<SkuRenameLedgerDoc>;
	clock: Clock;
	retry?: CasRetryOptions;
}

type TransferPlan = {
	qty: number;
	target?: Versioned<InventoryDoc> | null;
};

export class SkuStockTransfer {
	readonly #inventory: StorageCollection<InventoryDoc>;
	readonly #ledger: StorageCollection<SkuRenameLedgerDoc>;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;

	constructor(options: SkuStockTransferOptions) {
		this.#inventory = options.inventory;
		this.#ledger = options.ledger;
		this.#clock = options.clock;
		this.#retry = options.retry ?? {};
	}

	/**
	 * PHASE 1 — decide, without moving anything.
	 *
	 * A live hold on the source throws before the target occupancy check. Returns
	 * true when the target exists under this allocation and false for a stock conflict.
	 *
	 * The allocation id distinguishes a peer or retry of this claim from a seed
	 * that won the create-if-absent race. Older claims used only `createsTarget`.
	 */
	async prepare(
		fromSku: string,
		toSku: string,
		claim: { createsTarget?: boolean; allocationId?: string },
	): Promise<boolean> {
		await this.#refuseOnLiveHolds(fromSku);
		if (claim.createsTarget !== true) return false;
		const { allocationId } = claim;
		const written = await this.#inventory.compareAndSet(toSku, null, {
			...newInventoryDoc(toSku, 0),
			...(allocationId === undefined ? {} : { renameAllocationId: allocationId }),
		});
		if (written.applied) return true;
		const target = await this.#inventory.get(toSku);
		return target !== null && target.renameAllocationId === allocationId;
	}

	/**
	 * PHASE 2 — move the units, AFTER the product write has committed.
	 *
	 * The ordering is load-bearing and was learned the hard way: a carry that runs
	 * BEFORE its product write can have that write lose a compare-and-set, and then
	 * the units sit under a sku the product does not hold, with no error raised
	 * anywhere. Worse, the source reads `0` for the duration, so a concurrent writer
	 * renaming the same product carries nothing and strands them for good. The
	 * product document's own compare-and-set is therefore the mutual exclusion: only
	 * the writer that won it moves the stock, and it records the intent in that same
	 * write so the move is completable by anybody if it dies here.
	 *
	 * One `compareAndSet` on the source sets `onHand → 0` and stamps
	 * `transferOut: { token, toSku, qty }`; the target then adds `qty` iff its
	 * `appliedTransfers` ring lacks the token; then the source clears the stamp. Each
	 * step is a no-op once it has happened. Returns false when the target lacks
	 * room, retaining the source stamp until there is space for the whole carry.
	 *
	 * Throws `SkuHeldStockError` if a hold arrived between {@link prepare} and here.
	 * The product write is already committed at that point, so the caller must NOT
	 * turn that into a refusal: it leaves the recorded intent in place and lets the
	 * sweeper finish the move once the hold resolves. Stock is conserved throughout —
	 * the units are still on the source.
	 *
	 * `stillRecorded` says whether the product still records this carry. A caller can
	 * stall long enough for somebody else to finish the carry and for the product to be
	 * renamed BACK onto the source, and the units there are then not this carry's to
	 * take. It is asked AFTER the source is read, and the stamp is pinned to that read:
	 * while the record stands, the source's existing row makes a rename back refuse as
	 * occupied.
	 *
	 * That covers a rename back, not every later owner. "Yes" goes stale if the record is
	 * dropped without a write to the source, which happens when another finisher read the
	 * source at 0 and so had nothing to stamp. If the source was restocked after that read
	 * and before this one, and another product then takes the freed sku while this caller
	 * is stalled, the stamp still lands and moves units that are now that product's.
	 */
	async move(
		{ fromSku, toSku, token, commandKey }: PendingRenameDoc,
		stillRecorded: () => Promise<boolean>,
	): Promise<boolean> {
		if (fromSku === toSku) return true;
		const plan = await this.#stampSource(fromSku, toSku, token, stillRecorded);
		if (plan === "done") return true;
		if (plan === "blocked") return false;
		const { qty, target } = plan;
		const resultOnHand = await this.#applyToTarget(toSku, token, qty, target);
		if (resultOnHand === null) return false;
		await this.#clearSource(fromSku, token);
		await this.#record(commandKey, token, fromSku, toSku, qty, resultOnHand);
		return true;
	}

	/**
	 * Finish whatever carry `inventory/{sku}` has stamped, if any — the replayer and
	 * the sweeper's single entry point.
	 *
	 * Returns true when a stamp was found and completed. A target without room
	 * leaves the stamp in place for a later pass. Idempotent: the target
	 * add is guarded by its own `appliedTransfers` ring and the clear is guarded by
	 * the token, so running this twice (or racing two runs) moves the units once.
	 *
	 * It deliberately writes NO ledger entry. The entries are derived from the
	 * command key, which a completion does not have; the audit trail may therefore
	 * be missing a pair for a rename that crashed mid-flight, and that is the
	 * honest outcome — an entry invented by a sweeper would claim a movement it
	 * cannot attribute.
	 */
	async completePending(sku: string): Promise<boolean> {
		const current = await this.#inventory.get(sku);
		const stamped = current === null ? undefined : current.transferOut;
		if (stamped === undefined) return false;
		const onHand = await this.#applyToTarget(stamped.toSku, stamped.token, stamped.qty);
		if (onHand === null) return false;
		await this.#clearSource(sku, stamped.token);
		return true;
	}

	/** Step 0 as a read: refuse while any live hold still names the source. */
	async #refuseOnLiveHolds(fromSku: string): Promise<void> {
		const doc = await this.#inventory.get(fromSku);
		if (doc === null) return;
		const live = liveHoldCount(normalizeInventoryDoc(doc));
		if (live > 0) throw new SkuHeldStockError(fromSku, live);
	}

	/**
	 * The one atomic write of the carry: `onHand → 0` plus the intent, guarded on
	 * the source document's revision, with the live-hold refusal read from the same
	 * document. Returns the quantity in flight or the reason no stamp is needed.
	 *
	 * A stamp already carrying THIS token is this same carry, retried or replayed:
	 * its quantity is returned and nothing is written. A stamp carrying ANOTHER
	 * token is an earlier carry that never finished — it is completed first, because
	 * two intents cannot share one document, and then this attempt is re-run.
	 */
	#stampSource(
		fromSku: string,
		toSku: string,
		token: string,
		stillRecorded: () => Promise<boolean>,
	): Promise<TransferPlan | "done" | "blocked"> {
		return withCasRetry<TransferPlan | "done" | "blocked">(
			"skuTransferOut",
			async () => {
				const current = await this.#inventory.getVersioned(fromSku);
				// No document ⇒ nothing to carry. The target keeps the empty document the
				// claim just created, which is the row an always-attempt `seedOnHand`
				// would have created a moment later anyway.
				if (current === null) return casDone("done");
				const doc = normalizeInventoryDoc(current.value);

				const stamped = doc.transferOut;
				if (stamped?.token === token) return casDone({ qty: stamped.qty });
				if (stamped !== undefined) {
					return (await this.completePending(fromSku)) ? CAS_RETRY : casDone("blocked");
				}

				const live = liveHoldCount(doc);
				if (doc.onHand === 0 && live === 0) return casDone("done");
				if (!(await stillRecorded())) return casDone("done");
				// The target's receipt also covers a retry after the source stamp was
				// cleared. Pin the source first so a concurrent clear defeats our CAS.
				// Reuse this target revision for the first attempt to credit it.
				const target = await this.#inventory.getVersioned(toSku);
				if (hasAppliedTransfer(target?.value.appliedTransfers, token)) {
					// The source was read before the receipt, so somebody else may have stamped
					// it in between and died before clearing it. "Done" lets the caller drop the
					// record, and nothing finds a stamp without one. One more read settles it:
					// once the receipt exists, this token can never be stamped again.
					const latest = await this.#inventory.get(fromSku);
					return latest?.transferOut?.token === token ? CAS_RETRY : casDone("done");
				}
				if (live > 0) throw new SkuHeldStockError(fromSku, live);

				const written = await this.#inventory.compareAndSet(fromSku, current.revision, {
					...doc,
					onHand: 0,
					transferOut: { token, toSku, qty: doc.onHand },
				});
				return written.applied ? casDone({ qty: doc.onHand, target }) : CAS_RETRY;
			},
			this.#retry,
		);
	}

	/** Credit the target once. A full target leaves the whole carry in flight. */
	#applyToTarget(
		toSku: string,
		token: string,
		qty: number,
		snapshot?: Versioned<InventoryDoc> | null,
	): Promise<number | null> {
		return withCasRetry<number | null>(
			"skuTransferIn",
			async (attempt) => {
				const current =
					attempt === 1 && snapshot !== undefined
						? snapshot
						: await this.#inventory.getVersioned(toSku);
				// The target is claimed before any stamp exists, so an absent document here
				// can only mean it was removed out from under the carry. Create it holding
				// the units rather than dropping them on the floor.
				if (current === null) {
					const created = await this.#inventory.compareAndSet(toSku, null, {
						...newInventoryDoc(toSku, qty),
						appliedTransfers: [token],
					});
					return created.applied ? casDone(qty) : CAS_RETRY;
				}
				const doc = normalizeInventoryDoc(current.value);
				if (hasAppliedTransfer(doc.appliedTransfers, token)) return casDone(doc.onHand);
				const onHand = onHandAfterIncrease(doc, qty);
				if (onHand === null) return casDone(null);
				const written = await this.#inventory.compareAndSet(toSku, current.revision, {
					...doc,
					onHand,
					appliedTransfers: pushAppliedTransfer(doc.appliedTransfers, token),
				});
				return written.applied ? casDone(onHand) : CAS_RETRY;
			},
			this.#retry,
		);
	}

	/** Drop the source's stamp once its units have landed. Guarded by the token. */
	async #clearSource(fromSku: string, token: string): Promise<void> {
		await withCasRetry(
			"skuTransferClear",
			async () => {
				const current = await this.#inventory.getVersioned(fromSku);
				if (current === null) return casDone(undefined);
				const doc = normalizeInventoryDoc(current.value);
				if (doc.transferOut?.token !== token) return casDone(undefined);
				const { transferOut: _done, ...rest } = doc;
				const written = await this.#inventory.compareAndSet(fromSku, current.revision, rest);
				return written.applied ? casDone(undefined) : CAS_RETRY;
			},
			this.#retry,
		);
	}

	/**
	 * Withdraw a target claim a caller made and then did not use — because the carry
	 * was refused after the claim, or because the product write it belonged to never
	 * committed.
	 *
	 * The ONLY document this ever removes is one it created moments ago that has
	 * never held a unit, never carried a hold, and can therefore be referenced by
	 * nothing — so "a stock document is never deleted" is intact: what is withdrawn
	 * is a claim, not a stock row. Anything else (units, holds, a ring, a stamp)
	 * means somebody else has taken the document over, and it is left alone.
	 * An unarchived settlement is also evidence that the SKU held stock.
	 * The owner keeps the claim if this write fails so a later attempt can retry.
	 */
	async withdrawPristineClaim(toSku: string, allocationId?: string): Promise<void> {
		await withCasRetry<void>(
			"withdrawSkuTarget",
			async () => {
				const current = await this.#inventory.getVersioned(toSku);
				if (current === null) return casDone(undefined);
				const doc = normalizeInventoryDoc(current.value);
				if (
					doc.renameAllocationId !== allocationId ||
					doc.onHand !== 0 ||
					Object.keys(doc.holds).length > 0 ||
					Object.keys(doc.pendingSettlements ?? {}).length > 0 ||
					doc.appliedTransfers !== undefined ||
					doc.appliedMovements !== undefined ||
					doc.transferOut !== undefined
				) {
					return casDone(undefined);
				}
				const removed = await this.#inventory.compareAndDelete(toSku, current.revision);
				return removed.applied ? casDone(undefined) : CAS_RETRY;
			},
			this.#retry,
		);
	}

	/**
	 * The carry's audit trail: one entry out of the source and one into the target.
	 *
	 * Each half is written independently and create-if-absent, so a squatted key
	 * costs that half of the trail and nothing else — never the rename, and never
	 * the other half.
	 */
	async #record(
		commandKey: string,
		token: string,
		fromSku: string,
		toSku: string,
		qty: number,
		resultOnHand: number,
	): Promise<void> {
		const createdAt = this.#clock.now().toISOString();
		await this.#recordOne(commandKey, "rename_out", fromSku, {
			kind: "rename",
			sku: fromSku,
			direction: "rename_out",
			qty,
			outcome: "ok",
			// The source is left empty, so its resulting count is 0.
			resultOnHand: 0,
			token,
			createdAt,
		});
		await this.#recordOne(commandKey, "rename_in", toSku, {
			kind: "rename",
			sku: toSku,
			direction: "rename_in",
			qty,
			outcome: "ok",
			resultOnHand,
			token,
			createdAt,
		});
	}

	async #recordOne(
		commandKey: string,
		direction: SkuRenameDirection,
		sku: string,
		entry: SkuRenameLedgerDoc,
	): Promise<void> {
		try {
			await this.#ledger.compareAndSet(skuRenameLedgerId(commandKey, direction, sku), null, entry);
		} catch {
			// See the docblock: the audit entry is the only thing a collision may cost.
		}
	}
}
