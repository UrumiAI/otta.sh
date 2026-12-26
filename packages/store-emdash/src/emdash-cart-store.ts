/**
 * `CartStore` over EmDash's plugin-storage primitives, on the one-document cart
 * aggregate: `carts/{cartId}` carries the lines, the mutation ledger and the
 * denormalized hold deadline, so every cart-only invariant is one document's
 * compare-and-set.
 *
 * ## The cart is the first real cross-aggregate edge
 *
 * Inventory could keep every invariant it owns inside `inventory/{sku}`. The cart
 * cannot: `upsertLine`, `adjustLine`, `removeLine`, `expireHold` and the
 * expiry-driven paths all pair a cart-document write with an inventory movement,
 * and the two live in different aggregates with no transaction between them. So
 * every one of them is written as ADR-0019 §1's other primitive — **intent claim,
 * inventory op, deterministic completion**:
 *
 * 1. **Claim** on the cart document: `claimMutation` adds the key to
 *    {@link CartDoc.mutations} with `completed: false`, create-if-absent by the
 *    map's own compare-and-set. A key that is already there is either a completed
 *    mutation (the caller returns its recorded result and re-applies nothing) or a
 *    crashed/in-flight peer's claim, which this caller RESUMES.
 * 2. **The inventory op**, through `InventoryStore` and nothing else. It is
 *    idempotent on its own terms — `reserve`/`adjust` by their key, `release` by
 *    the reservation's state machine — which is what makes step 3 safe to reach
 *    from any interruption point.
 * 3. **Complete** on the cart document: the line write and `completed: true` land
 *    in the SAME compare-and-set. There is no interval in which a line exists
 *    without its ledger entry, or vice versa.
 *
 * Nothing here writes an inventory document. The store READS
 * `inventory`/`reservation_index`/`reservation_keys` — it has to, because a line's
 * live hold state and a crashed claim's reservation id are facts about the other
 * aggregate that the port asks this one to report — and every WRITE to inventory
 * goes through the injected `InventoryStore`.
 *
 * ## What each SQL guard became (ADR-0019 §7.7, §7.14)
 *
 * - **The `cart_mutations` claim/complete pair** → the embedded ledger, read and
 *   written in the same compare-and-set as the line.
 * - **`(cart_id, sku)` UNIQUE** → the lines map keyed by sku. Never an index: no
 *   tier here materializes one.
 * - **`upsertLine`'s hold stamp scoped `state='held'`** → the same precondition
 *   READ off the hold in the inventory document before the cart document is
 *   written; a hold that is no longer live is {@link HoldExpiredError}, never a
 *   line resurrected over reaped stock.
 * - **`adjustLine`'s correlated subselect** → the stored qty is re-derived from the
 *   hold the store just read, and the write is then RECONCILED against the hold
 *   before the call returns, so racing different-key adjusts converge on one
 *   `(line.qty, hold.qty)` instead of desyncing to the last writer.
 * - **The expiry transaction** → the guarded flip of the line to `expiring` (the
 *   once-only token), then the release, then the removal. Any replayer completes a
 *   partial, and only the writer that MINTED the token reports the expiry as won,
 *   so stock returns exactly once.
 * - **The checkout fence** → one compare-and-set guarded on `state === "active"`,
 *   setting `state` and `orderId` together. The guard IS the write-once. It
 *   deliberately leaves `holdExpiresAt` alone: a checked-out cart can still owe
 *   the sweep a `held` hold, so the sweep retires settled candidates from the deadline after checking
 *   inventory.
 */
import {
	type AdjustLineInput,
	assertSweepLimit,
	type Cart,
	type CartLine,
	type CartStore,
	type ClaimMutationInput,
	type ClaimMutationResult,
	type Clock,
	type Currency,
	type ExpiredHold,
	type ExpiryListOptions,
	HoldExpiredError,
	type IdempotencyKey,
	type IdGen,
	type InventoryStore,
	type OrderId,
	type RecordedCartMutation,
	type ReservationLifecycle,
	ReservationNotFoundError,
	type UpsertLineInput,
} from "@urumi.ai/otta-domain";
import {
	CAS_RETRY,
	type CasRetryOptions,
	type CasStep,
	casDone,
	withCasRetry,
} from "./cas-retry.js";
import {
	CART_ADD_CLAIM_MAX_AGE_MS,
	CART_ADD_CLAIM_RENEW_MS,
	CART_CREATE_KEYS_COLLECTION,
	CART_MUTATION_INDEX_COLLECTION,
	CARTS_COLLECTION,
	type CartDoc,
	type CartLineDoc,
	type CartCreateKeyDoc,
	type CartMutationIndexDoc,
	type CartMutationRecord,
	computeHoldExpiresAt,
	findLineById,
	findLineByReservation,
	isoBefore,
	isWaitingAdd,
	newCartDoc,
	normalizeCartDoc,
	pruneMutations,
} from "./cart-documents.js";
import { collectionOf } from "./collection-of.js";
import {
	type HoldEntry,
	INVENTORY_COLLECTION,
	type InventoryDoc,
	normalizeInventoryDoc,
	pendingSettlementOf,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
} from "./inventory-documents.js";
import type { HoldDeadlineStamper } from "./hold-deadline-stamper.js";
import type { QueryResult, StorageAccess, StorageCollection } from "./storage-access.js";

export interface EmdashCartStoreOptions {
	/** The collections the plugin descriptor declared; see `CART_COLLECTIONS`. */
	storage: StorageAccess;
	/**
	 * The inventory authority. Every inventory write this store performs goes
	 * through it — the cart aggregate never touches another aggregate's document
	 * directly.
	 *
	 * The type is NARROWED past the port: the cart needs one capability the port
	 * does not declare, the `held`-scoped deadline stamp that is also its attach
	 * guard (see {@link HoldDeadlineStamper}). Asking for it here is what keeps an
	 * adapter that cannot supply it from being injected by mistake.
	 */
	inventory: InventoryStore & HoldDeadlineStamper;
	/** Cart and line ids come from here, never from `crypto.randomUUID()` directly. */
	idGen: IdGen;
	/** Timestamps come from here, never from `Date.now()` directly. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers must). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
}

/** How many pages `listExpired` will walk before it refuses to loop further. */
const MAX_EXPIRY_PAGES = 1000;

/** The host clamps `limit` at 100; asking for it is asking for the widest page. */
const EXPIRY_PAGE_SIZE = 100;

/** Position in a bounded walk: a page, a cart, and optionally an entry in it. */
export interface CartExpiryPosition {
	readonly page?: string;
	readonly cartId?: string;
	readonly line?: string;
	readonly claim?: string;
	readonly after?: true;
	/** Unvisited IDs from the source page, with its original outgoing boundary. */
	readonly suffix?: {
		readonly ids: readonly string[];
		readonly next?: string;
		readonly terminal?: true;
	};
	readonly direct?: true;
}

/** A host continuation that cannot be used. Do not include opaque host tokens. */
export class CartExpiryCursorError extends Error {
	override readonly name = "CartExpiryCursorError";
}

interface CartExpiryScan {
	position?: CartExpiryPosition;
	pageSize?: number;
	afterCandidate?: Map<string, CartExpiryPosition>;
	incomplete?: true;
	clearedCursor?: true;
	rejectedPage?: { readonly input: string | undefined };
	error?: unknown;
	isRefusal?: (err: unknown) => boolean;
	canReadMore?: (candidates: number) => boolean;
}

type CartExpiryEntry = Pick<CartExpiryPosition, "line" | "claim" | "after">;

interface CartExpiryProgress {
	entry?: CartExpiryEntry;
	candidate: (id: string, entry: CartExpiryEntry) => void;
}

export class EmdashCartStore implements CartStore {
	readonly #carts: StorageCollection<CartDoc>;
	readonly #mutationIndex: StorageCollection<CartMutationIndexDoc>;
	readonly #createKeys: StorageCollection<CartCreateKeyDoc>;
	/** READ-ONLY handles on the inventory aggregate; see the class docblock. */
	readonly #inventoryDocs: StorageCollection<InventoryDoc>;
	readonly #reservationIndex: StorageCollection<ReservationIndexDoc>;
	readonly #reservationKeys: StorageCollection<ReservationKeyDoc>;
	readonly #inventory: InventoryStore & HoldDeadlineStamper;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;

	constructor(options: EmdashCartStoreOptions) {
		this.#carts = collectionOf<CartDoc>(options.storage, CARTS_COLLECTION);
		this.#mutationIndex = collectionOf<CartMutationIndexDoc>(
			options.storage,
			CART_MUTATION_INDEX_COLLECTION,
		);
		this.#createKeys = collectionOf<CartCreateKeyDoc>(options.storage, CART_CREATE_KEYS_COLLECTION);
		this.#inventoryDocs = collectionOf<InventoryDoc>(options.storage, INVENTORY_COLLECTION);
		this.#reservationIndex = collectionOf<ReservationIndexDoc>(
			options.storage,
			RESERVATION_INDEX_COLLECTION,
		);
		this.#reservationKeys = collectionOf<ReservationKeyDoc>(
			options.storage,
			RESERVATION_KEYS_COLLECTION,
		);
		this.#inventory = options.inventory;
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
	}

	// -- reads -----------------------------------------------------------------

	/**
	 * Mint a cart; with a `key`, idempotently (see the port).
	 *
	 * The keyed path CLAIMS THE KEY FIRST, with a create-if-absent on
	 * `cart_create_keys/{key}` naming a freshly minted id, and only then writes the
	 * cart. Whoever wins the claim decides the id; a loser reads the winner's id
	 * back. Every caller — winner or loser — then create-if-absents the cart document
	 * itself, so a loser that returns before the winner has written it still hands
	 * back a cart that exists, and a winner that crashed between the two writes is
	 * finished by the next caller. Two documents, no transaction, and every
	 * interleaving converges on one active cart.
	 */
	async create(currency: Currency, key?: IdempotencyKey): Promise<string> {
		if (key !== undefined) return this.#createKeyed(currency, key);
		const cartId = this.#idGen.newId();
		const now = this.#clock.now().toISOString();
		const written = await this.#carts.compareAndSet(
			cartId,
			null,
			newCartDoc(cartId, currency, now),
		);
		// Create-if-absent: a refusal means the id source handed out a live cart id,
		// which is a programming/id-source failure and must be loud rather than
		// silently returning somebody else's cart.
		if (!written.applied) throw new Error(`cart id ${cartId} is already taken`);
		return cartId;
	}

	async #createKeyed(currency: Currency, key: IdempotencyKey): Promise<string> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const cartId = await this.#claimCreateKey(key);
			const now = this.#clock.now().toISOString();
			// Create-if-absent: a refusal here means the cart is already written (by the
			// winner, or by an earlier call), which is exactly the answer wanted. The cart
			// records its key, so the abandoned-cart prune can delete the key record with
			// it (issue #39); every caller writes the same key, so whoever lands it agrees.
			const written = await this.#carts.compareAndSet(
				cartId,
				null,
				newCartDoc(cartId, currency, now, key),
			);
			if (written.applied) return cartId;
			if (await this.#touchReplayed(cartId, key, now)) return cartId;
			// Gone between the two writes: the prune deleted it, and its key record
			// first (#39). Claim the key again.
		}
		throw new Error(`cart create key ${key} answered a cart that vanished, twice`);
	}

	/**
	 * A REPLAY answers an existing cart, and the route that asked hands the shopper a
	 * fresh cart cookie for it. So an ACTIVE cart's `updatedAt` moves to `now`: the
	 * abandoned-cart prune (#39) judges a cart by its last write, and its window is the
	 * cookie's lifetime, so no cookie may outlive the write that would keep its cart.
	 * One read and one guarded write, on a replay only (a double submit, a rotation or
	 * re-currency asked again). A checked-out cart is an order's record and is left as
	 * it is. A lost write means another write landed — which moved `updatedAt` itself —
	 * unless the cart is gone. Says whether the cart is still there.
	 *
	 * The same write records the key on a cart minted before carts carried one
	 * (`createKey`), at no extra call: the prune can then delete its key record too.
	 */
	async #touchReplayed(cartId: string, key: IdempotencyKey, now: string): Promise<boolean> {
		const current = await this.#carts.getVersioned(cartId);
		if (current === null) return false;
		if (current.value.state !== "active") return true;
		const touched = await this.#carts.compareAndSet(cartId, current.revision, {
			...current.value,
			createKey: current.value.createKey ?? key,
			updatedAt: now,
		});
		return touched.applied || (await this.#carts.get(cartId)) !== null;
	}

	/**
	 * The cart id `key` names: claimed here for a fresh id, or the winner's read back.
	 * A lost claim whose record is gone by the read was deleted in between — the
	 * abandoned-cart prune removes a record with its cart (issue #39) — so the key is
	 * free again and the claim is retried ONCE, with a fresh id. A second vanish is
	 * not a race this store expects, and stays loud.
	 */
	async #claimCreateKey(key: IdempotencyKey): Promise<string> {
		for (let attempt = 0; attempt < 2; attempt++) {
			const cartId = this.#idGen.newId();
			const claimed = await this.#createKeys.compareAndSet(key, null, { cartId });
			if (claimed.applied) return cartId;
			const winner = await this.#createKeys.get(key);
			if (winner !== null) return winner.cartId;
		}
		throw new Error(`cart create key ${key} vanished after a lost claim, twice`);
	}

	async get(cartId: string): Promise<Cart | null> {
		const doc = await this.#carts.get(cartId);
		if (doc === null) return null;
		return this.#toCart(normalizeCartDoc(doc));
	}

	/** ONE read of the cart document — the lines' stored quantities, no
	 *  reservation lookup (`get`'s per-line inventory reads), no write. */
	async units(cartId: string): Promise<{ state: Cart["state"]; units: number } | null> {
		const doc = await this.#carts.get(cartId);
		if (doc === null) return null;
		const cart = normalizeCartDoc(doc);
		let units = 0;
		for (const line of Object.values(cart.lines)) units += line.qty;
		return { state: cart.state, units };
	}

	async recordedMutation(key: IdempotencyKey): Promise<RecordedCartMutation | null> {
		// The key alone cannot find an embedded map entry, so the locator resolves
		// the cart and the cart's own ledger answers.
		const locator = await this.#mutationIndex.get(key);
		if (locator === null) return null;
		const doc = await this.#carts.get(locator.cartId);
		if (doc === null) return null;
		const record = normalizeCartDoc(doc).mutations[key];
		return record === undefined ? null : toRecorded(key, locator.cartId, record);
	}

	// -- the mutation ledger ---------------------------------------------------

	async claimMutation(input: ClaimMutationInput): Promise<ClaimMutationResult> {
		const result = await this.#casCart<ClaimMutationResult>("claimMutation", async () => {
			const current = await this.#mustVersioned(input.cartId);
			const doc = normalizeCartDoc(current.value);
			const now = this.#clock.now().toISOString();
			const existing = doc.mutations[input.key];
			if (existing !== undefined) {
				// Saved before the caller can take stock, so the sweep follows the claim to it.
				const resumed = input.kind === "add" ? resumedAdd(existing, now) : existing;
				if (resumed !== existing) {
					const written = await this.#carts.compareAndSet(
						input.cartId,
						current.revision,
						this.#withMutations(doc, { [input.key]: resumed }),
					);
					if (!written.applied) return CAS_RETRY;
				}
				return casDone<ClaimMutationResult>({
					claimed: false,
					recorded: toRecorded(input.key, input.cartId, resumed),
				});
			}

			const claimed: CartMutationRecord = {
				kind: input.kind,
				lineId: input.lineId ?? null,
				resultingQty: null,
				completed: false,
				claimedAt: now,
			};
			const next = this.#withMutations(doc, { [input.key]: claimed });
			const written = await this.#carts.compareAndSet(input.cartId, current.revision, next);
			return written.applied ? casDone<ClaimMutationResult>({ claimed: true }) : CAS_RETRY;
		});
		// The locator is written AFTER the record, never before: a locator pointing
		// at a cart with no record would make `recordedMutation` claim a mutation
		// exists when none does. The reverse gap is harmless — `claimMutation` and
		// every mutation method are given the cart id, so they read the record
		// directly, and each of them re-ensures the locator.
		await this.#ensureLocator(input.key, input.cartId);
		return result;
	}

	/**
	 * Retire an `add` claim the domain decided `OUT_OF_STOCK` (see the port). It
	 * is marked `abandoned`, the flag the sweep already skips, in one
	 * compare-and-set that also recomputes `holdExpiresAt` — which is the point:
	 * an outstanding claim contributes its (past) `claimedAt` to that deadline,
	 * so until it is retired the cart is a sweep candidate on every tick.
	 */
	async abandonClaim(cartId: string, key: IdempotencyKey): Promise<void> {
		await this.#casCart<void>("abandonClaim", async () => {
			const current = await this.#carts.getVersioned(cartId);
			if (current === null) return casDone<void>(undefined);
			const doc = normalizeCartDoc(current.value);
			const record = doc.mutations[key];
			if (record === undefined || record.completed || record.abandoned === true) {
				return casDone<void>(undefined);
			}
			const next = this.#withMutations(doc, { [key]: { ...record, abandoned: true } });
			const written = await this.#carts.compareAndSet(cartId, current.revision, next);
			return written.applied ? casDone<void>(undefined) : CAS_RETRY;
		});
	}

	// -- line mutations --------------------------------------------------------

	async upsertLine(input: UpsertLineInput): Promise<CartLine> {
		const line = await this.#casCart<CartLineDoc>("upsertLine", async () => {
			const current = await this.#mustVersioned(input.cartId);
			const doc = normalizeCartDoc(current.value);

			const recorded = doc.mutations[input.key];
			if (recorded?.completed === true && recorded.lineId !== null) {
				const existing = findLineById(doc, recorded.lineId);
				if (existing !== undefined) return casDone(existing);
				// The recorded line is gone (a later remove, or an expiry): there is
				// nothing to return and nothing may be recreated over a released hold.
				if (input.reservationId !== null) throw new HoldExpiredError(input.reservationId);
				throw new Error(
					`the line recorded for cart mutation ${input.key} no longer exists and cannot be recreated`,
				);
			}
			// The sweep has retired this claim, or holds the token to: a late replay must
			// not put a line back over returned stock, and a line attached under a token
			// would be deleted when that expiry completes. Re-read on EVERY attempt, so a
			// reaping that lands mid-retry is still seen.
			if (
				(recorded?.abandoned === true || recorded?.expiring !== undefined) &&
				input.reservationId !== null
			) {
				await this.#releaseRefusedAdd(input.reservationId, input.key);
				throw new HoldExpiredError(input.reservationId);
			}
			// Why bounding `abandoned` records (`CART_ABANDONED_LEDGER_SIZE`) is safe:
			// this short-circuit is a fast path, not the guarantee. The guarantee is the
			// guarded stamp below, which refuses a hold that is no longer live — so a
			// replay whose abandoned marker has been evicted is still refused, one round
			// trip later, by the write itself rather than by the marker.

			// THE ATTACH GUARD, and it is a guarded WRITE, not a read: the deadline
			// stamp is scoped to `state='held'`, exactly as the SQL's
			// `UPDATE reservations … WHERE state='held'` was, so a hold the sweep
			// reaped between this attempt's read and its write cannot be attached —
			// the stamp fails and no line is resurrected over dead stock. Idempotent,
			// so a compare-and-set retry re-stamping costs nothing.
			const attach =
				input.reservationId === null
					? null
					: await this.#stampAttach(input.reservationId, input.expiresAt);

			const now = this.#clock.now().toISOString();
			const previous = doc.lines[input.sku];
			const next: CartLineDoc = {
				// The line id survives an upsert exactly as the SQL row id did under
				// `ON CONFLICT (cart_id, sku) DO UPDATE`.
				lineId: previous?.lineId ?? this.#idGen.newId(),
				sku: input.sku,
				// A null productId never clears a stored one (issue #373). Two first
				// adds of the same sku can race past the use-case's "already in the
				// cart" check and both land here; the productId is optional on the wire,
				// so the second may carry none, and checkout refuses a line without one.
				// `previous` is re-read on every compare-and-set attempt, so a write that
				// loses the race and retries keeps the winner's productId too.
				productId: input.productId ?? previous?.productId ?? null,
				qty: input.qty,
				reservationId: input.reservationId,
				reserveKey: attach?.reserveKey ?? null,
				expiresAt: input.expiresAt,
				createdAt: previous?.createdAt ?? now,
				updatedAt: now,
			};
			const written = await this.#carts.compareAndSet(
				input.cartId,
				current.revision,
				this.#withLine(doc, next, {
					[input.key]: this.#completion(doc.mutations[input.key], "add", next.lineId, input.qty),
				}),
			);
			return written.applied ? casDone(next) : CAS_RETRY;
		});

		await this.#ensureLocator(input.key, input.cartId);
		return this.#toLine(input.cartId, line, await this.#lifecycleOf(line));
	}

	async adjustLine(input: AdjustLineInput): Promise<CartLine> {
		const line = await this.#casCart<CartLineDoc>("adjustLine", async () => {
			const current = await this.#mustVersioned(input.cartId);
			const doc = normalizeCartDoc(current.value);
			const recorded = doc.mutations[input.key];
			const existing = findLineById(doc, input.lineId);
			if (existing === undefined) throw new Error(`cart line ${input.lineId} does not exist`);

			// R5: the stored qty is the HOLD's qty, re-derived from the inventory
			// document rather than taken from the caller, so a racing different-key
			// adjust cannot leave the line and the hold disagreeing. With no hold
			// (a digital line, or one whose hold is already gone) the caller's
			// absolute target is all there is.
			const derived = await this.#holdQty(existing);

			// THE RECONCILE PASS, as a REPAIR rather than a bare retry. The derived
			// qty is read before the write, so a concurrent different-key adjust's
			// inventory movement can land in between. Once this key is completed the
			// mutation itself is done and must never re-apply — but the stored qty
			// still owes the hold agreement, so the divergence is repaired IN PLACE,
			// preserving the completion. A plain retry could not: it would find
			// `completed` and hand back the stale line.
			//
			// Termination and convergence: a call's inventory movement always
			// PRECEDES its cart write, so whichever cart write lands last is followed
			// by a pass that sees the final hold; the loop ends the first time the two
			// agree, and its budget is the usual compare-and-set ceiling.
			if (recorded?.completed === true) {
				if (derived === undefined || derived === existing.qty) return casDone(existing);
				const repaired: CartLineDoc = {
					...existing,
					qty: derived,
					updatedAt: this.#clock.now().toISOString(),
				};
				const patched = await this.#carts.compareAndSet(
					input.cartId,
					current.revision,
					this.#withLine(doc, repaired, {}),
				);
				return patched.applied ? casDone(repaired) : CAS_RETRY;
			}

			// The deadline re-stamp, reservation before line — the SQL's fixed step
			// order. It calls the stamp DIRECTLY and ignores a refusal, deliberately:
			// unlike `upsertLine`, this line ALREADY references the hold, so there is
			// no attach to guard and refusing the cart write would gain nothing. And
			// `HoldExpiredError` is documented as `upsertLine`'s failure — the update
			// use-case calls `adjustLine` outside any catch, so throwing here would
			// escape unmapped on every retry whenever a checkout or the sweep took the
			// hold between `inventoryStore.adjust` returning and this stamp. The SQL's
			// adjust stamp was likewise unguarded. A hold that has gone simply keeps
			// whatever deadline it last had, and the qty derivation above has already
			// fallen back to the caller's absolute target.
			// The null check is the stamper's narrowed signature, not a new condition:
			// a reservation-bearing adjust always carries a deadline, and a null one
			// would ask for a hold with no deadline — which adoption, scoped
			// `expires_at > :now`, would classify as lost. Skipping the stamp leaves the
			// deadline the hold already had, exactly as a refused stamp does.
			if (existing.reservationId !== null && input.expiresAt !== null) {
				await this.#inventory.stampHoldDeadline(existing.reservationId, input.expiresAt);
			}

			const next: CartLineDoc = {
				...existing,
				qty: derived ?? input.newQty,
				expiresAt: input.expiresAt,
				updatedAt: this.#clock.now().toISOString(),
			};
			const written = await this.#carts.compareAndSet(
				input.cartId,
				current.revision,
				this.#withLine(doc, next, {
					[input.key]: this.#completion(recorded, "adjust", next.lineId, input.newQty),
				}),
			);
			// Lost the revision: recompute the whole step against the new document.
			if (!written.applied) return CAS_RETRY;
			// Applied: go round once more, into the completed branch above, which
			// either finishes on agreement or repairs the qty in place.
			return CAS_RETRY;
		});

		await this.#ensureLocator(input.key, input.cartId);
		return this.#toLine(input.cartId, line, await this.#lifecycleOf(line));
	}

	async removeLine(cartId: string, lineId: string, key: IdempotencyKey): Promise<void> {
		await this.#casCart<void>("removeLine", async () => {
			const current = await this.#carts.getVersioned(cartId);
			if (current === null) return casDone<void>(undefined); // nothing to remove
			const doc = normalizeCartDoc(current.value);
			const recorded = doc.mutations[key];
			if (recorded?.completed === true) return casDone<void>(undefined); // replay

			// The delete and the ledger completion are ONE write: there is no interval
			// in which the line is gone but the removal is not recorded.
			const line = findLineById(doc, lineId);
			const lines = { ...doc.lines };
			if (line !== undefined) delete lines[line.sku];
			const mutations = {
				...doc.mutations,
				[key]: this.#completion(recorded, "remove", lineId, null),
			};
			const written = await this.#carts.compareAndSet(cartId, current.revision, {
				...doc,
				lines,
				mutations: pruneMutations(mutations),
				holdExpiresAt: computeHoldExpiresAt({ lines, mutations }),
				updatedAt: this.#clock.now().toISOString(),
			});
			return written.applied ? casDone<void>(undefined) : CAS_RETRY;
		});
		await this.#ensureLocator(key, cartId);
	}

	// -- the checkout fence ----------------------------------------------------

	async checkout(cartId: string, orderId: OrderId): Promise<boolean> {
		// ONE compare-and-set sets BOTH fields, so `state` and `orderId` are never
		// observable apart — and the UNCHANGED `state === "active"` predicate IS the
		// CAS that makes the stamp write-once. A replay finds the cart already
		// terminal and returns false (success for the same order). `checked_out` is
		// terminal: nothing here flips a cart back. `holdExpiresAt` is NOT cleared
		// here. The sweep retires settled candidates as it inspects the cart.
		return this.#casCart<boolean>("checkout", async () => {
			const current = await this.#carts.getVersioned(cartId);
			if (current === null) return casDone(false);
			const doc = normalizeCartDoc(current.value);
			if (doc.state !== "active") return casDone(false);
			const written = await this.#carts.compareAndSet(cartId, current.revision, {
				...doc,
				state: "checked_out",
				orderId,
				updatedAt: this.#clock.now().toISOString(),
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	// -- expiry ----------------------------------------------------------------

	/** The due hook and the walker use the same host query and continuation checks. */
	async readExpiryPage(now: string, limit: number, cursor?: string): Promise<QueryResult<CartDoc>> {
		try {
			const result = await this.#carts.query({
				where: { holdExpiresAt: { lte: now } },
				limit,
				cursor,
			});
			if (
				result.hasMore
					? typeof result.cursor !== "string" ||
						result.cursor.length === 0 ||
						result.cursor.length > 4096 ||
						result.cursor === cursor ||
						result.items.length === 0
					: result.cursor !== undefined
			) {
				throw new CartExpiryCursorError("inconsistent cart expiry page continuation");
			}
			return result;
		} catch (err) {
			if (err instanceof Error && err.name === "InvalidCursorError") {
				throw new CartExpiryCursorError("host rejected the cart expiry cursor");
			}
			throw err;
		}
	}

	async listExpired(
		now: string,
		cutoff: string,
		options: ExpiryListOptions = {},
		firstPage?: QueryResult<CartDoc>,
		scan?: CartExpiryScan,
	): Promise<ExpiredHold[]> {
		assertSweepLimit(options.limit);
		const limit = options.limit ?? Infinity;
		const found = new Set<string>();
		let start = scan?.position;
		let cursor = start?.page;
		let restarted = scan?.clearedCursor === true;
		const readInputs = new Set<string>();
		let healFault: { readonly error: unknown } | undefined;
		const canRead = () =>
			scan?.canReadMore !== undefined
				? scan.canReadMore(found.size)
				: options.shouldContinue?.(1, found.size) !== false;
		const setPosition = (position: CartExpiryPosition | undefined) => {
			if (scan !== undefined) scan.position = position;
		};
		const incomplete = () => {
			if (scan !== undefined) scan.incomplete = true;
		};

		walk: for (let page = 0; page < MAX_EXPIRY_PAGES; page++) {
			setPosition(start ?? (cursor === undefined ? undefined : { page: cursor }));
			let result: QueryResult<CartDoc> | undefined;
			if (start?.direct !== true) {
				const prepaid = page === 0 ? firstPage : undefined;
				if (prepaid === undefined && (scan?.canReadMore !== undefined || page > 0) && !canRead()) {
					incomplete();
					break;
				}
				try {
					if (cursor !== undefined) readInputs.add(cursor);
					result =
						prepaid ??
						(await this.readExpiryPage(
							now,
							Math.min(EXPIRY_PAGE_SIZE, scan?.pageSize ?? limit),
							cursor,
						));
					if (result.cursor !== undefined && readInputs.has(result.cursor)) {
						throw new CartExpiryCursorError("repeated cart expiry page continuation");
					}
				} catch (err) {
					if (scan === undefined || !(err instanceof CartExpiryCursorError)) throw err;
					scan.error = err;
					setPosition(undefined);
					if (restarted || found.size > 0) {
						scan.rejectedPage = { input: cursor };
						incomplete();
						break;
					}
					restarted = true;
					readInputs.clear();
					start = undefined;
					cursor = undefined;
					continue;
				}
			}

			const rows = result?.items ?? [];
			const offset = rows.findIndex(({ id }) => id === start?.cartId);
			const suffix = start?.suffix ?? {
				ids: rows.slice(Math.max(0, offset)).map(({ id }) => id),
				next: result?.cursor,
				terminal: result?.hasMore === true ? undefined : (true as const),
			};
			const byId = new Map(rows.map(({ id, data }) => [id, data]));
			for (const [i, id] of suffix.ids.entries()) {
				const resumeEntry =
					id === start?.cartId
						? { line: start.line, claim: start.claim, after: start.after }
						: undefined;
				let direct = start?.direct === true && i === 0;
				const slot = {
					page: cursor,
					cartId: id,
					suffix: { ...suffix, ids: suffix.ids.slice(i) },
				};
				const at = (entry?: CartExpiryEntry): CartExpiryPosition => ({
					...slot,
					...entry,
					direct: direct ? true : undefined,
				});
				let data = byId.get(id);
				if (data === undefined) {
					direct = true;
					setPosition(at(resumeEntry));
					if (!canRead()) {
						incomplete();
						break walk;
					}
					try {
						data = (await this.#carts.get(id)) ?? undefined;
					} catch (err) {
						if (scan?.isRefusal?.(err) === true) throw err;
						if (scan !== undefined)
							scan.error = new Error("could not read a saved cart expiry slot", { cause: err });
						continue;
					}
				}
				if (data === undefined) continue;
				setPosition(at(resumeEntry));
				const doc = normalizeCartDoc(data);
				if (doc.holdExpiresAt === null || doc.holdExpiresAt > now) continue;
				const dead = new DeadCandidates();
				const progress: CartExpiryProgress | undefined =
					scan === undefined
						? undefined
						: {
								entry: resumeEntry,
								candidate: (reservationId, entry) =>
									scan.afterCandidate?.set(reservationId, at({ ...entry, after: true })),
							};
				let scanned: boolean;
				try {
					scanned = await this.#collectExpired(
						doc,
						now,
						cutoff,
						found,
						dead,
						limit,
						options.shouldContinue,
						progress,
					);
					if (dead.size > 0) {
						try {
							await this.#healDeadCandidates(id, dead, now);
						} catch (err) {
							// Bookkeeping: the entries stay due and a later listing tries again, so a
							// fault here must not cost the caller the holds it can release.
							if (scan?.isRefusal?.(err) === true) throw err;
							healFault ??= { error: err };
							if (scan !== undefined) scan.error ??= err;
						}
					}
				} catch (err) {
					if (scan === undefined) throw err;
					const entry = progress?.entry;
					if (scan.isRefusal?.(err) === true) {
						setPosition(at(entry));
						throw err;
					}
					// An actual lookup failure rotates past this entry for the current lap.
					setPosition(
						at(
							entry === undefined
								? undefined
								: {
										...entry,
										after: entry.line !== undefined || entry.claim !== undefined ? true : undefined,
									},
						),
					);
					if (found.size === 0) throw err;
					scan.error = err;
					incomplete();
					break walk;
				}
				if (!scanned) {
					setPosition(at(progress?.entry));
					incomplete();
					break walk;
				}
			}
			start = undefined;
			cursor = suffix.next;
			setPosition(cursor === undefined ? undefined : { page: cursor });
			if (cursor === undefined) break;
			if (page + 1 === MAX_EXPIRY_PAGES) incomplete();
		}
		// With no hold to hand back, the fault is all this call has to say.
		if (healFault !== undefined && found.size === 0) throw healFault.error;
		return [...found].map((reservationId) => ({ reservationId }));
	}

	async expireHold(reservationId: string, now: string, cutoff: string): Promise<boolean> {
		// Only a CART-ORIGINATED hold is the cart sweep's to reap. The reservation's
		// own reserve key is the add's mutation key, so the locator answers "which
		// cart claimed this hold" — and a raw reserve, having no claim, has no
		// locator and is never touched. That is the SQL's ledger-existence test.
		const index = await this.#reservationIndex.get(reservationId);
		if (index === null) return false;
		const locator = await this.#mutationIndex.get(index.idempotencyKey);
		if (locator === null) return false;
		const cartId = locator.cartId;

		const claim = await this.#claimExpiry(cartId, reservationId, index, now, cutoff);
		if (claim === null) return false;
		if (claim === "decided") {
			// The hold is already settled, but only the SKU says so: the copy into the
			// reservation index was interrupted, and the listing reads the index. Left
			// alone it is offered and refused on every tick, and under a small limit it
			// keeps the live holds behind it waiting. A decision never changes, so this
			// call can only finish recording it: no stock moves and nothing expires here.
			await this.#inventory.releaseHeld(reservationId);
			return false;
		}

		// The CART-SCOPED release (#593): only a hold still `held` is freed, decided
		// in the write that returns the units, so a hold an order adopted after the
		// claim above keeps its stock. Idempotent by the reservation's own state, so
		// a replayer that arrives here after a crash returns the stock exactly once.
		// A hold that is no longer the cart's (adopted by an order, committed) is not
		// an error for a completion that was already claimed — the token says the
		// expiry is owed, and the removal below still owes it — so its `false` is
		// ignored.
		//
		// An unknown reservation is tolerated by TYPE, never by message: the port's
		// `ReservationNotFoundError`. Anything else rethrows.
		try {
			await this.#inventory.releaseHeld(reservationId);
		} catch (err) {
			if (!(err instanceof ReservationNotFoundError)) throw err;
		}

		await this.#completeExpiry(cartId, reservationId, index.idempotencyKey);
		// Only the writer that MINTED the token reports the reclaim, so a lazy read
		// racing the sweep counts one expiry between them, never two.
		return claim.minted;
	}

	// -- expiry internals ------------------------------------------------------

	/**
	 * The guarded flip. Either arm mints a once-only token; a token already present
	 * means a crashed peer claimed this expiry and this caller is COMPLETING it,
	 * which is not a win. Returns null when there is nothing to expire — a TTL that
	 * was reset between listing and here, a hold that left `held`, an already
	 * finished expiry. Returns `"decided"` when the hold was already committed or
	 * released on its SKU, which the caller finishes recording.
	 */
	async #claimExpiry(
		cartId: string,
		reservationId: string,
		index: ReservationIndexDoc,
		now: string,
		cutoff: string,
	): Promise<{ minted: boolean } | "decided" | null> {
		const reserveKey = index.idempotencyKey;
		// A legacy terminal index can coexist with a hold that looks live.
		// Current cart-held decisions remove the hold and leave a SKU marker
		// before updating the index. Both facts fence a fresh expiry token.
		// An existing token remains owed its completion.
		const settled = index.terminalState !== undefined;
		return this.#casCart<{ minted: boolean } | "decided" | null>("expireHold.claim", async () => {
			const current = await this.#carts.getVersioned(cartId);
			if (current === null) return casDone(null);
			const doc = normalizeCartDoc(current.value);
			const line = findLineByReservation(doc, reservationId);

			if (line !== undefined) {
				if (line.expiring !== undefined) return casDone({ minted: false });
				// The deadline is RE-CHECKED here, in the same write that takes the
				// token: a hold whose TTL an active shopper reset between the listing
				// and this statement no longer matches and is not reaped.
				if (settled || line.expiresAt === null || line.expiresAt > now) return casDone(null);
				const stock = await this.#inventoryDocs.get(line.sku);
				if (pendingSettlementOf(stock, reservationId) !== undefined) return casDone("decided");
				if (this.#holdIn(stock, reserveKey, reservationId)?.state !== "held") return casDone(null);
				const next: CartLineDoc = {
					...line,
					expiring: { token: this.#idGen.newId(), at: now },
				};
				const written = await this.#carts.compareAndSet(
					cartId,
					current.revision,
					this.#withLine(doc, next, {}),
				);
				return written.applied ? casDone({ minted: true }) : CAS_RETRY;
			}

			// The crashed-claim arm: a hold whose cart-line write never landed. Its
			// claim is still outstanding in the ledger, which is what made it
			// listable; the token goes on the RECORD, and the record stays listable
			// until the release has landed, so a crash between the two cannot orphan
			// the stock.
			const record = doc.mutations[reserveKey];
			if (
				record === undefined ||
				record.kind !== "add" ||
				record.completed ||
				record.abandoned === true ||
				record.claimedAt > cutoff
			) {
				return casDone(null);
			}
			if (record.expiring !== undefined) return casDone({ minted: false });
			if (settled) return casDone(null);
			const state = await this.#lifecycleOnSku(index.sku, reserveKey, reservationId);
			if (state === "committed" || state === "released") return casDone("decided");
			// `pending` is an add that stopped before its stock debit, or whose reserve
			// was refused. It is retired like a held one: `releaseHeld` returns whatever
			// it still holds, and refusing it would leave it at the front of the queue.
			if (state !== "held" && state !== "pending") return casDone(null);
			const next = this.#withMutations(doc, {
				[reserveKey]: { ...record, expiring: { token: this.#idGen.newId(), at: now } },
			});
			const written = await this.#carts.compareAndSet(cartId, current.revision, next);
			return written.applied ? casDone({ minted: true }) : CAS_RETRY;
		});
	}

	/**
	 * The completion: drop the line, or retire the crashed claim. Idempotent, so
	 * every replayer converges on the same document however many of them run.
	 */
	async #completeExpiry(cartId: string, reservationId: string, reserveKey: string): Promise<void> {
		await this.#casCart<void>("expireHold.complete", async () => {
			const current = await this.#carts.getVersioned(cartId);
			if (current === null) return casDone<void>(undefined);
			const doc = normalizeCartDoc(current.value);
			const line = findLineByReservation(doc, reservationId);
			const record = doc.mutations[reserveKey];

			const lines = { ...doc.lines };
			if (line !== undefined) delete lines[line.sku];
			const mutations = { ...doc.mutations };
			if (record !== undefined && !record.completed && record.abandoned !== true) {
				// Retired, not completed: the mutation never happened. It stays as the
				// audit record of a reaped crash, and it is never prunable.
				mutations[reserveKey] = { ...record, abandoned: true };
			}
			if (line === undefined && mutations[reserveKey] === record) {
				return casDone<void>(undefined); // already finished
			}
			const written = await this.#carts.compareAndSet(cartId, current.revision, {
				...doc,
				lines,
				mutations,
				holdExpiresAt: computeHoldExpiresAt({ lines, mutations }),
				updatedAt: this.#clock.now().toISOString(),
			});
			return written.applied ? casDone<void>(undefined) : CAS_RETRY;
		});
	}

	/** Check due entries only. A token is owed even after inventory has settled. */
	async #collectExpired(
		doc: CartDoc,
		now: string,
		cutoff: string,
		found: Set<string>,
		dead: DeadCandidates,
		limit: number,
		shouldContinue: ExpiryListOptions["shouldContinue"],
		progress?: CartExpiryProgress,
	): Promise<boolean> {
		// If earlier probes spent the flip's allowance, revisit the candidate from
		// a fresh tick. Returning it now could repeat the same unaffordable flip.
		const canReturn = () =>
			progress === undefined ||
			found.size > 0 ||
			shouldContinue?.(dead.size > 0 ? 2 : 0, 1) !== false;
		const start = progress?.entry;
		const lines = start?.claim === undefined ? Object.keys(doc.lines) : [];
		if (progress !== undefined) lines.sort();
		for (const key of lines) {
			if (start?.line !== undefined && (key < start.line || (key === start.line && start.after)))
				continue;
			const line = doc.lines[key]!;
			const id = line.reservationId;
			if (id === null || line.expiresAt === null || line.expiresAt > now) continue;
			if (progress !== undefined) progress.entry = { line: key };
			if (line.expiring === undefined) {
				if (line.expiryIgnored === true) continue;
				// Index and SKU, with two calls held back to retire a dead entry.
				if (shouldContinue?.(4, found.size) === false) return false;
				const index = await this.#reservationIndex.get(id);
				if (
					index === null ||
					index.terminalState !== undefined ||
					!(await this.#owedToExpiry(index, id))
				) {
					dead.reservations.add(id);
					continue;
				}
			} else if (shouldContinue?.(0, found.size) === false) {
				return false;
			}
			if (!canReturn()) return false;
			found.add(id);
			progress?.candidate(id, { line: key });
			if (found.size >= limit) {
				if (progress?.entry !== undefined) progress.entry = { ...progress.entry, after: true };
				return false;
			}
		}
		const startClaim = start?.claim;
		const forgetFrom = isoBefore(now, CART_ADD_CLAIM_MAX_AGE_MS);
		const claims = Object.keys(doc.mutations);
		if (progress !== undefined) claims.sort();
		for (const key of claims) {
			const record = doc.mutations[key]!;
			if (record.kind !== "add" || record.completed || record.abandoned === true) continue;
			if (record.claimedAt > cutoff) continue;
			if (startClaim !== undefined && (key < startClaim || (key === startClaim && start?.after)))
				continue;
			if (record.expiring === undefined && record.expiryIgnored === true) continue;
			if (progress !== undefined) progress.entry = { claim: key };
			// Reserve key, index and SKU, plus two calls if healing is needed.
			if (shouldContinue?.(record.expiring === undefined ? 5 : 1, found.size) === false) {
				return false;
			}
			const reserve = await this.#reservationKeys.get(key);
			const id = reservationIdOf(reserve);
			if (record.expiring === undefined) {
				// An add with nothing taken YET is never "no longer live": a retry can still
				// take stock, so its deadline stays until it is old enough to forget.
				const old = record.claimedAt <= forgetFrom;
				if (id === null) {
					if (reserve !== null) dead.claims.add(key);
					else if (old) dead.untaken.add(key);
					continue;
				}
				if (found.has(id)) continue;
				// The index is written before the debit, so with no index there was none.
				const index = await this.#reservationIndex.get(id);
				if (index === null) {
					if (old) dead.untaken.add(key);
					continue;
				}
				if (index.terminalState !== undefined) {
					dead.claims.add(key);
					continue;
				}
				const stock = await this.#inventoryDocs.get(index.sku);
				if (pendingSettlementOf(stock, id) === undefined) {
					const hold = this.#holdIn(stock, index.idempotencyKey, id);
					if (hold?.state === "adopted") {
						dead.claims.add(key);
						continue;
					}
					// The sweep's scan leaves an undebited reserve outstanding, so a debit
					// that lands late is still found. A caller with no saved position is
					// offered it, and its expiry retires the add.
					if (hold === undefined && reserve?.state === "claimed") {
						if (old) dead.untaken.add(key);
						if (old || progress !== undefined) continue;
					}
				}
			}
			if (id === null) continue;
			if (!canReturn()) return false;
			found.add(id);
			progress?.candidate(id, { claim: key });
			if (found.size >= limit) {
				if (progress?.entry !== undefined) progress.entry = { ...progress.entry, after: true };
				return false;
			}
		}
		return true;
	}

	/**
	 * Whether the SKU leaves a line's hold to expiry: still cart-held, or settled with
	 * the copy into the index unfinished, which `expireHold` completes. Anything else
	 * (adopted, or gone) is permanent.
	 */
	async #owedToExpiry(index: ReservationIndexDoc, reservationId: string): Promise<boolean> {
		const stock = await this.#inventoryDocs.get(index.sku);
		return (
			pendingSettlementOf(stock, reservationId) !== undefined ||
			this.#holdIn(stock, index.idempotencyKey, reservationId)?.state === "held"
		);
	}

	/**
	 * Remember each inspected terminal entry, so a deadline shared by many dead
	 * entries can advance across bounded listings. Keep the lines and ledger for
	 * readers. A new reservation replaces the line's flag, and an expiry token
	 * always keeps its entry in the sweep.
	 *
	 * An add that waited a day with nothing taken is forgotten instead (see
	 * `CART_ADD_CLAIM_MAX_AGE_MS`). Its age is judged again on the document this
	 * writes over: a retry restamps the claim before it reserves, so the retry's write
	 * either shows here or makes this one lose.
	 *
	 * One attempt. A lost write means the cart moved, and the next listing looks again.
	 */
	async #healDeadCandidates(cartId: string, dead: DeadCandidates, now: string): Promise<void> {
		const current = await this.#carts.getVersioned(cartId);
		if (current === null) return;
		const doc = normalizeCartDoc(current.value);
		const lines = { ...doc.lines };
		const mutations = { ...doc.mutations };
		let changed = false;
		for (const [key, line] of Object.entries(doc.lines)) {
			if (
				line.expiring === undefined &&
				line.expiryIgnored !== true &&
				line.reservationId !== null &&
				dead.reservations.has(line.reservationId)
			) {
				lines[key] = { ...line, expiryIgnored: true };
				changed = true;
			}
		}
		for (const key of dead.claims) {
			const record = doc.mutations[key];
			if (record !== undefined && isWaitingAdd(record)) {
				mutations[key] = { ...record, expiryIgnored: true };
				changed = true;
			}
		}
		const forgetFrom = isoBefore(now, CART_ADD_CLAIM_MAX_AGE_MS);
		for (const key of dead.untaken) {
			const record = doc.mutations[key];
			if (record !== undefined && isWaitingAdd(record) && record.claimedAt <= forgetFrom) {
				delete mutations[key];
				changed = true;
			}
		}
		if (!changed) return;
		await this.#carts.compareAndSet(cartId, current.revision, {
			...doc,
			lines,
			mutations,
			holdExpiresAt: computeHoldExpiresAt({ lines, mutations }),
		});
	}

	// -- cross-aggregate reads -------------------------------------------------

	/**
	 * The attach guard: stamp the hold's deadline, which only succeeds while the
	 * hold is still `held`. A refusal is {@link HoldExpiredError}, which the add
	 * use-case maps to its typed `HOLD_EXPIRED` failure.
	 *
	 * It is one guarded WRITE rather than a read followed by a cart write, which is
	 * what closes the window the SQL adapter never had: a hold reaped between a
	 * read and the cart write would otherwise still be attached.
	 */
	async #stampAttach(
		reservationId: string,
		expiresAt: string | null,
	): Promise<{
		reserveKey: string;
	}> {
		const index = await this.#reservationIndex.get(reservationId);
		if (index === null) throw new HoldExpiredError(reservationId);
		// The stamper takes a NON-NULL deadline (see `HoldDeadlineStamper`): a hold
		// with none could never be adopted, because adoption is scoped
		// `expires_at > :now`. The port's `expiresAt` is nullable only because a
		// DIGITAL line carries neither a reservation nor a deadline, and such a line
		// never reaches here — so a null at this point is a caller bug, and it is
		// loud rather than silently written into a hold checkout would then lose.
		if (expiresAt === null) {
			throw new Error(
				`cart line for reservation ${reservationId} carries no hold deadline — ` +
					"a reservation-bearing line must always supply one",
			);
		}
		const stamped = await this.#inventory.stampHoldDeadline(reservationId, expiresAt);
		if (!stamped) throw new HoldExpiredError(reservationId);
		return { reserveKey: index.idempotencyKey };
	}

	/**
	 * Return what a retry of an expired add has just taken. When the first attempt
	 * stopped before its stock debit, the expiry had nothing to return and the retry's
	 * reserve makes that debit now, for a line that can never be written.
	 *
	 * Only the hold this add's own key reserved, and only while it is cart-held:
	 * `releaseHeld` leaves an adopted or committed one alone and returns units once. A
	 * failure PROPAGATES. `HOLD_EXPIRED` tells the shopper to start again with a fresh
	 * key, and a retry of this key is the only thing that comes back for these units.
	 */
	async #releaseRefusedAdd(reservationId: string, key: IdempotencyKey): Promise<void> {
		const index = await this.#reservationIndex.get(reservationId);
		if (index?.idempotencyKey === key) await this.#inventory.releaseHeld(reservationId);
	}

	async #holdOf(
		sku: string,
		reserveKey: string,
		reservationId: string,
	): Promise<HoldEntry | undefined> {
		return this.#holdIn(await this.#inventoryDocs.get(sku), reserveKey, reservationId);
	}

	#holdIn(
		doc: InventoryDoc | null,
		reserveKey: string | null,
		reservationId: string,
	): HoldEntry | undefined {
		if (doc === null || reserveKey === null) return undefined;
		const hold = normalizeInventoryDoc(doc).holds[reserveKey];
		return hold !== undefined && hold.reservationId === reservationId ? hold : undefined;
	}

	/** The hold's own qty — the inventory authority's truth for `adjustLine`. */
	async #holdQty(line: CartLineDoc): Promise<number | undefined> {
		if (line.reservationId === null || line.reserveKey === null) return undefined;
		const hold = await this.#holdOf(line.sku, line.reserveKey, line.reservationId);
		return hold?.qty;
	}

	/** Read the SKU before the archive so a decision stays visible during cleanup. */
	async #lifecycleOnSku(
		sku: string,
		reserveKey: string | null,
		reservationId: string,
	): Promise<ReservationLifecycle> {
		const doc = await this.#inventoryDocs.get(sku);
		const state =
			pendingSettlementOf(doc, reservationId) ??
			this.#holdIn(doc, reserveKey, reservationId)?.state;
		if (state !== undefined) return state;
		const archived = await this.#reservationIndex.get(reservationId);
		return archived?.terminalState ?? "pending";
	}

	async #lifecycleOf(line: CartLineDoc): Promise<ReservationLifecycle | null> {
		if (line.reservationId === null) return null;
		return this.#lifecycleOnSku(line.sku, line.reserveKey, line.reservationId);
	}

	// -- document helpers ------------------------------------------------------

	async #toCart(doc: CartDoc): Promise<Cart> {
		// Sorted by line id so a cart reads back in one stable order on every
		// dialect, as the SQL's `ORDER BY cart_lines.id` did.
		const lines = Object.values(doc.lines).toSorted((a, b) => (a.lineId < b.lineId ? -1 : 1));
		const resolved: CartLine[] = [];
		for (const line of lines) {
			resolved.push(this.#toLine(doc.cartId, line, await this.#lifecycleOf(line)));
		}
		return {
			cartId: doc.cartId,
			state: doc.state,
			orderId: doc.orderId,
			currency: doc.currency,
			lines: resolved,
		};
	}

	#toLine(
		cartId: string,
		line: CartLineDoc,
		reservationState: ReservationLifecycle | null,
	): CartLine {
		return {
			lineId: line.lineId,
			cartId,
			sku: line.sku,
			productId: line.productId,
			qty: line.qty,
			reservationId: line.reservationId,
			reservationState,
			expiresAt: line.expiresAt,
		};
	}

	/** The cart document with one line written and some ledger entries merged. */
	#withLine(
		doc: CartDoc,
		line: CartLineDoc,
		mutations: Record<string, CartMutationRecord>,
	): CartDoc {
		const lines = { ...doc.lines, [line.sku]: line };
		// ONE pruned object, used for both the stored map and the denormalized
		// deadline: computing the deadline from the unpruned map would be computing
		// it from something the document does not contain.
		const mutationsAfter = pruneMutations({ ...doc.mutations, ...mutations });
		return {
			...doc,
			lines,
			mutations: mutationsAfter,
			holdExpiresAt: computeHoldExpiresAt({ lines, mutations: mutationsAfter }),
			updatedAt: this.#clock.now().toISOString(),
		};
	}

	/** The cart document with some ledger entries merged and nothing else moved. */
	#withMutations(doc: CartDoc, mutations: Record<string, CartMutationRecord>): CartDoc {
		const mutationsAfter = pruneMutations({ ...doc.mutations, ...mutations });
		return {
			...doc,
			mutations: mutationsAfter,
			holdExpiresAt: computeHoldExpiresAt({ lines: doc.lines, mutations: mutationsAfter }),
			updatedAt: this.#clock.now().toISOString(),
		};
	}

	/**
	 * A completed ledger entry. The claim may or may not pre-exist — a caller that
	 * skipped `claimMutation`, or a peer whose claim write was lost — so the
	 * completion is an upsert, exactly as the SQL's was.
	 */
	#completion(
		claim: CartMutationRecord | undefined,
		kind: CartMutationRecord["kind"],
		lineId: string | null,
		resultingQty: number | null,
	): CartMutationRecord {
		const now = this.#clock.now().toISOString();
		// Built field by field, NOT spread from the claim: `expiring` and `abandoned`
		// are markers of an unfinished or reaped mutation, and carrying either onto a
		// completed record would make a finished mutation look like outstanding
		// expiry work (and keep the record unprunable forever).
		return {
			kind: claim?.kind ?? kind,
			lineId,
			resultingQty,
			completed: true,
			claimedAt: claim?.claimedAt ?? now,
			completedAt: now,
		};
	}

	/** Create-if-absent locator write; idempotent, and safe to repeat. */
	async #ensureLocator(key: string, cartId: string): Promise<void> {
		await this.#mutationIndex.compareAndSet(key, null, { cartId });
	}

	async #mustVersioned(cartId: string): Promise<{ value: CartDoc; revision: string }> {
		const current = await this.#carts.getVersioned(cartId);
		if (current === null) throw new Error(`unknown cart: ${cartId}`);
		return current;
	}

	#casCart<T>(operation: string, step: (attempt: number) => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}

/**
 * The claim an add resumes, as it must read before the add takes stock. Usually the
 * claim as it is. Two would leave that stock where no sweep looks:
 *
 * - one old enough that the listing may be about to forget it
 *   (`CART_ADD_CLAIM_RENEW_MS`), which is restamped;
 * - an unfinished QUANTITY CHANGE. An add of an item the cart already holds is claimed
 *   as one, and a retry comes back as an add once that line has gone. Expiry follows
 *   only an `add` claim to a hold with no line, so it becomes one.
 */
function resumedAdd(claim: CartMutationRecord, now: string): CartMutationRecord {
	if (claim.kind === "adjust" && !claim.completed) {
		return { ...claim, kind: "add", lineId: null, claimedAt: now };
	}
	if (isWaitingAdd(claim) && claim.claimedAt <= isoBefore(now, CART_ADD_CLAIM_RENEW_MS)) {
		return { ...claim, claimedAt: now };
	}
	return claim;
}

function toRecorded(
	key: IdempotencyKey,
	cartId: string,
	record: CartMutationRecord,
): RecordedCartMutation {
	return {
		key,
		cartId,
		kind: record.kind,
		lineId: record.lineId,
		resultingQty: record.resultingQty,
		completed: record.completed,
		...(record.abandoned === true ? { abandoned: true } : {}),
	};
}

/**
 * The reservation id a reserve key document names. A `claimed` document always
 * carries one (it is minted before the claim); a `terminal` one carries `null`
 * exactly when the outcome was decided before any id existed — a refused reserve,
 * which has no hold to reap.
 */
function reservationIdOf(doc: ReservationKeyDoc | null): string | null {
	return doc === null ? null : doc.reservationId;
}

/** What one listing found unexpirable on a cart: lapsed lines (by reservation id) and
 *  crashed claims (by mutation key) whose reservation is no longer live, and claims
 *  that waited a day (`CART_ADD_CLAIM_MAX_AGE_MS`) with no stock taken. */
class DeadCandidates {
	readonly reservations = new Set<string>();
	readonly claims = new Set<string>();
	readonly untaken = new Set<string>();

	get size(): number {
		return this.reservations.size + this.claims.size + this.untaken.size;
	}
}
