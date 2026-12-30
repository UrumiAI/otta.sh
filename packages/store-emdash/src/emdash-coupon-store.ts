/**
 * `CouponStore` over the EmDash plugin-storage primitives.
 *
 * ## What the SQL guaranteed, and what replaces it
 *
 * One statement carried the whole no-over-redeem invariant:
 * `UPDATE coupons SET uses_count = uses_count + 1 WHERE id = :id AND (max_uses IS
 * NULL OR uses_count < max_uses)`, with zero rows meaning exhausted. Around it,
 * one transaction held a `coupon_redemptions` insert (unique on
 * `(coupon_id, idempotency_key)`) and a per-customer `COUNT(*)` taken AFTER the
 * bump had locked the coupon row — and a per-customer refusal was undone by
 * rolling the transaction back.
 *
 * | The SQL | Here |
 * |---|---|
 * | the `OR` inside one guard | TWO client-side branches: a guarded `updateIf` when `maxUses` is set, an unguarded delta when it is not — an uncapped coupon has no invariant to violate |
 * | the insert conflict that made one caller of a key wait for the winner | the key document's OWN state: `claimed → bumping` is a revision compare-and-set exactly one completer wins |
 * | the unique `(coupon_id, idempotency_key)` | the document id `coupon_redemptions/{couponId}:{idempotencyKey}`, claimed create-if-absent |
 * | the per-customer `COUNT(*)` under the row lock | `coupon_customer_caps/{couponId}:{customerId}`, claimed BEFORE the bump |
 * | `ROLLBACK` undoing a per-customer refusal | an explicit, idempotent compensation — the inverted order is what makes one possible |
 * | `uses_count - 1 WHERE uses_count > 0` | the mirror-image `updateIf` guard, the one place a decrement stays lock-free |
 * | `DELETE … WHERE NOT EXISTS (redemptions)` | a `count()` on the coupon's redemptions, read before the delete, with the same typed result |
 *
 * The two `updateIf` sites are the whole of this store's lock-free path, and they
 * are the first in the package: every other write here — and every write in every
 * sibling adapter — is a `compareAndSet` read-modify-write. A counter whose entire
 * invariant is one comparison on one field is exactly what the guarded statement
 * is for.
 *
 * ## The redemption state machine
 *
 * The key document `coupon_redemptions/{couponId}:{idempotencyKey}` OWNS the right
 * to move the counter, and its state is that ownership:
 *
 * ```
 *   read coupons/{couponId}            (no write yet: an unknown coupon throws)
 *        │
 *   1. claim the key document          create-if-absent, full intent, `claimed`
 *        ├── already TERMINAL ───────► return the RECORDED answer; no counter moves
 *        │
 *   2. claim the per-customer slot     add the key to coupon_customer_caps/…
 *        │                            (idempotent: the key may already be there)
 *        ├── the cap is full ────────► record COUPON_MAX_PER_CUSTOMER, and NO
 *        │                            global headroom was ever consumed
 *   3. take the BUMP RIGHT             `claimed → bumping`, a revision CAS that
 *        │                            exactly ONE completer wins, under a LEASE
 *        ├── lost ──────────────────► read the winner's answer back; take over only
 *        │                            once their lease has lapsed
 *   4. bump the counter                updateIf guarded on the CAP ALONE when
 *        │                            capped, a plain delta when not
 *        ├── refused ───────────────► release the slot (idempotent), record
 *        │                            COUPON_EXHAUSTED
 *   5. record `applied` on the key document
 * ```
 *
 * **Why step 3 exists, and why the guard carries nothing but the cap.** N callers
 * completing ONE idempotency key — which is what a retried checkout looks like —
 * must add exactly one use. Making the guarded statement itself once-only would mean
 * pinning a per-key witness in its `where`, which turns the delta into a revision
 * compare-and-set: every redemption would then contend with every other redemption
 * of the same coupon, and the retry depth would grow with the CROWD (50 racers
 * against a 24-attempt ceiling exhaust it on a coupon with 95 uses left). So
 * once-only lives in the key document instead, where it is per KEY and contends with
 * nothing, and the counter's guard is the invariant and nothing else. A redemption's
 * guard can then fail for exactly one reason — the coupon reached its cap — which
 * the next read settles, so the counter's attempt depth is 2 in the worst case
 * however large the crowd.
 *
 * **Every step is idempotent, and the ORDER is the invariant.** A per-customer
 * rejection never consumes global headroom, because step 4 is not reached. A refused
 * bump never leaves a per-customer count consumed, because step 4's refusal path
 * compensates step 2 — and that compensation is "remove this key from the set", so it
 * cannot run twice and cannot release a slot that is not this key's.
 *
 * **The lease is what makes the takeover safe.** A step held by a live owner and a
 * step held by a crashed one look identical, and a taker that guesses wrong bumps
 * twice — which is why `bumping` carries `bumpLeaseUntil` and a waiter takes over
 * only after it lapses. Until then it reads, and if it runs out of patience it raises
 * the typed retryable failure so the caller's own retry observes the answer. This is
 * the email-outbox lease, applied to the same problem.
 *
 * **The seams, and the one that is inexact.** A crash between 2 and 4 leaves a
 * claimed-but-unapplied key that any later replayer completes with counters exact: it
 * finds its own key already in the slot set, wins the bump right, and bumps once. A
 * crash between 4 and 5 leaves the key `bumping`, and THAT is the one seam a guarded
 * delta cannot make exact from another document: the taker recognises a surviving
 * `lastRedemptionId` witness and does not repeat the bump, but a peer's redemption can
 * overwrite the witness, and then the taker re-bumps. The counter therefore ends at
 * most ONE HIGH per crash in that seam — never low. High refuses a redemption that
 * might have fit; it never grants one that does not, which is the same direction as
 * the release residual below, and it is asserted rather than argued in
 * `test/coupon-crash-seams.dialects.test.ts`.
 *
 * **A key can name more than one redemption, one after another.** A release deletes the
 * key document, and a checkout tried again under the same key writes a new one with the
 * same id, a new `redemptionId`, and the same entry in the customer's slot set. So a
 * caller that was slow while that happened must not act on what it finds under the key:
 * before it deletes the document, records on it, or gives back a use or a slot, it checks
 * that the document it read is still that redemption's, and a different one means it was
 * released. (A `redeem` asked about the KEY, so it still ANSWERS with whichever redemption
 * the key holds now.)
 * `test/coupon-key-reuse.dialects.test.ts` stops a slow caller before each of its storage
 * calls to prove it.
 *
 * ## Reading a coupon by code
 *
 * `coupons` is keyed by coupon id, because `redeem`, `findById`, `update` and
 * `delete` are all given an id and the money path must not pay a lookup to reach
 * the counter — and because the admin list is keyset-ordered on `(createdAt, id)`,
 * which is the host's own total order only when the document id IS that id. The
 * code is a claim document, `coupon_codes/{foldedCode}`, which is both the
 * uniqueness enforcement and the way `findByCode` and the list's case-insensitive
 * exact search reach a coupon — as a document read, never a scan.
 */
import {
	COUPON_RECOUNT_SETTLE_MS,
	customerId as toCustomerId,
	idempotencyKey as toIdempotencyKey,
	orderId as toOrderId,
	type Clock,
	type CouponListFilter,
	type CouponListPage,
	type CouponListResult,
	type CouponRecord,
	type CouponRecountResult,
	type CouponRedemption,
	type CouponStore,
	type CouponUsesObservation,
	type CreateCouponInput,
	type DeleteCouponResult,
	type IdempotencyKey,
	type IdGen,
	type RedeemCouponInput,
	type RedeemResult,
	type RedemptionOrderRef,
	type UpdateCouponInput,
	type UpdateCouponResult,
} from "@urumi.ai/otta-domain";
import {
	CAS_BASE_DELAY_MS,
	CAS_MAX_ATTEMPTS,
	CAS_RETRY,
	casDone,
	isStorageContentionError,
	StorageContentionError,
	withCasRetry,
	type CasRetryOptions,
	type CasStep,
} from "./cas-retry.js";
import { collectionOf } from "./collection-of.js";
import {
	COUPON_CODES_COLLECTION,
	COUPON_CUSTOMER_CAPS_COLLECTION,
	COUPON_REDEMPTIONS_COLLECTION,
	COUPONS_COLLECTION,
	couponCustomerCapId,
	couponRedemptionDocId,
	foldCouponCode,
	holdsUseFor,
	isTerminalRedemption,
	normalizeCouponDoc,
	normalizeCustomerCapDoc,
	normalizeRedemptionDoc,
	toCouponRecord,
	toCouponSummary,
	type CouponCodeDoc,
	type CouponCustomerCapDoc,
	type CouponDoc,
	type CouponRedemptionDoc,
	type RedemptionOutcome,
} from "./coupon-documents.js";
import {
	CouponCodeConflictError,
	CouponIdCollisionError,
	CouponNotFoundError,
} from "./coupon-errors.js";
import { ScanPageLimitError } from "./errors.js";
// The two plain code-unit comparators every admin list in this package sorts with.
// They live with the product-commerce documents because that list needed them
// first; sharing them is what keeps "the adapter's total order" one order.
import { codeUnitAsc, codeUnitDesc } from "./product-commerce-documents.js";
import type { OrderBy, StorageAccess, StorageCollection, WhereClause } from "./storage-access.js";

/** The host clamps `limit` at 100, so a page larger than that is not askable. */
const LIST_PAGE_SIZE = 100;

/**
 * Page ceiling for every bounded scan in this store. Reaching it is a typed
 * {@link ScanPageLimitError}, never a silently short list.
 */
const MAX_LIST_PAGES = 1000;

/**
 * Rounds of the claim-resolution loop. A create-if-absent claim can only fail
 * because a document now exists, so one re-read resolves it; the second round is
 * the margin, and exhausting it is contention rather than a bare failure.
 */
const CLAIM_ROUNDS = 2;

/**
 * How long a completer owns the bump step before another may take it over, in
 * milliseconds.
 *
 * It is a LEASE, and it is what makes the takeover safe rather than a guess: a live
 * owner needs one round trip to finish and is therefore never overtaken, while a
 * crashed one's key becomes completable the moment its lease lapses. Ten seconds is
 * generous against a redemption whose whole retry budget is under a second, and
 * short against any human-noticeable wait; it is the same device — and the same
 * reasoning — as the email-outbox lease.
 */
export const COUPON_BUMP_LEASE_MS = 10_000;

/**
 * The longest single sleep between two re-reads of a key document whose owner is
 * still working. Far larger than the compare-and-set cap because this loop is
 * waiting out a lease measured in seconds, not racing a write measured in
 * milliseconds — and every re-read is a storage query against a per-invocation
 * ceiling (Workers Free allows 50 D1 queries, and checkout has spent some already).
 */
export const BUMP_WAIT_MAX_DELAY_MS = 1_000;

/**
 * The hard ceiling on re-reads in one same-key wait, whatever the jitter and the
 * time budget say: the read count the old poll-count wait made, so waiting a full
 * lease never costs more queries than the wait it replaced. With the schedule in
 * `#waitDelay` a full 10-second lease takes at most 23 reads, so the ceiling is a
 * backstop, not the usual way out.
 */
export const BUMP_WAIT_MAX_READS = CAS_MAX_ATTEMPTS;

/**
 * The storage calls a release makes from its guarded delete on, when the redemption had
 * consumed a use: the delete, the decrement, and room to send the decrement once more,
 * as Postgres makes the storage guard do when it cannot read the coupon's document
 * until that is repaired (`well-formed-storage.ts`), or when it aborts the statement.
 * SQLite and D1 need two.
 */
const RELEASE_COMMIT_CALLS = 3;

/** What a same-key wait's attempt count counts, for its contention error. */
const WAIT_UNIT = "reads waiting on the same key's owner";

export interface EmdashCouponStoreOptions {
	/** The collections the plugin descriptor declared (`COUPON_COLLECTIONS`). */
	storage: StorageAccess;
	/** Mints redemption ids, exactly as the SQL adapter's `uuidIdGen` did. */
	idGen: IdGen;
	/** Stamps `createdAt` on `create()` — the admin list's ordering column. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling for the bounded scans. Default 1000. */
	maxListPages?: number;
	/** Override the bump step's lease, in ms. Defaults to {@link COUPON_BUMP_LEASE_MS}. */
	bumpLeaseMs?: number;
	/**
	 * How long, in ms of backoff, a caller that lost the bump step to another caller
	 * of the same key waits for that owner's answer. Defaults to the lease plus one
	 * {@link BUMP_WAIT_MAX_DELAY_MS} of margin, so a waiter outlasts an owner that is
	 * still inside its lease, and is still there to take the step over once a dead
	 * owner's lease lapses. Must be a finite number above zero.
	 */
	bumpWaitMs?: number;
	/**
	 * Called right before each guarded delete of a redemption whose use a release must
	 * then give back, with the storage calls to keep for the release from there on (the
	 * delete included). Throwing stops the release before the delete: the redemption
	 * still holds its use, `usesCount` still counts it, and a later release finishes the
	 * job (the customer's own slot is free already, as after any release cut there). For
	 * a caller that can be cut off between two calls (the cron tick's query budget,
	 * #642): cut between the delete and the decrement, the use would stay counted with
	 * nothing left to release. A release that owes no decrement does not call it.
	 * Default: a release always goes on.
	 */
	beforeReleaseDelete?: (calls: number) => void;
}

/**
 * The bump step, as held by its owner: the document as written, and the REVISION
 * that write returned.
 *
 * The revision is the owner token. Anything at all that writes the key document —
 * a takeover, a release, another completer's finish — changes it, so a
 * compare-and-set at this revision is a proof that the step is still ours, and no
 * separate owner id is needed (or would be as strong).
 */
interface BumpRight {
	readonly doc: CouponRedemptionDoc;
	readonly revision: string;
}

/** The key document as read, and the revision it was read at. */
interface VersionedRedemption {
	readonly doc: CouponRedemptionDoc;
	readonly revision: string;
}

/** What one resolved redemption claim is: the document, and how it got there. */
interface ResolvedClaim {
	readonly docId: string;
	readonly doc: CouponRedemptionDoc;
	/** True when the claim already existed — the SQL's insert-conflict path. */
	readonly replayed: boolean;
}

export class EmdashCouponStore implements CouponStore {
	readonly #coupons: StorageCollection<CouponDoc>;
	readonly #codes: StorageCollection<CouponCodeDoc>;
	readonly #redemptions: StorageCollection<CouponRedemptionDoc>;
	readonly #caps: StorageCollection<CouponCustomerCapDoc>;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;
	readonly #maxListPages: number;
	readonly #bumpLeaseMs: number;
	readonly #bumpWaitMs: number;
	readonly #beforeReleaseDelete: ((calls: number) => void) | undefined;

	constructor(options: EmdashCouponStoreOptions) {
		this.#coupons = collectionOf<CouponDoc>(options.storage, COUPONS_COLLECTION);
		this.#codes = collectionOf<CouponCodeDoc>(options.storage, COUPON_CODES_COLLECTION);
		this.#redemptions = collectionOf<CouponRedemptionDoc>(
			options.storage,
			COUPON_REDEMPTIONS_COLLECTION,
		);
		this.#caps = collectionOf<CouponCustomerCapDoc>(
			options.storage,
			COUPON_CUSTOMER_CAPS_COLLECTION,
		);
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
		this.#maxListPages = options.maxListPages ?? MAX_LIST_PAGES;
		this.#bumpLeaseMs = options.bumpLeaseMs ?? COUPON_BUMP_LEASE_MS;
		this.#bumpWaitMs = options.bumpWaitMs ?? this.#bumpLeaseMs + BUMP_WAIT_MAX_DELAY_MS;
		this.#beforeReleaseDelete = options.beforeReleaseDelete;
		// A NaN or infinite budget would never be reached, and the wait would run until
		// the read ceiling; a zero or negative one would never wait at all.
		if (!Number.isFinite(this.#bumpWaitMs) || this.#bumpWaitMs <= 0) {
			throw new RangeError(
				`bumpWaitMs must be a finite number above zero, got ${String(this.#bumpWaitMs)}`,
			);
		}
	}

	// -- the coupon row --------------------------------------------------------

	/**
	 * Mint a coupon: claim its code, then create its document.
	 *
	 * The code claim comes FIRST, as every claim in this package does — a document
	 * that exists is reachable, and a claim that outlives its owner is taken over
	 * rather than left to block the code forever (see {@link #claimCode}).
	 */
	async create(input: CreateCouponInput): Promise<CouponRecord> {
		const now = this.#clock.now().toISOString();
		const codeKey = foldCouponCode(input.code);
		const claimedHere = await this.#claimCode(codeKey, input.code, input.id, now);
		const doc: CouponDoc = {
			couponId: input.id,
			code: input.code,
			codeKey,
			type: input.type,
			amountCents: input.amountCents,
			rateBps: input.rateBps,
			capCents: input.capCents,
			currency: input.currency,
			minSubtotalCents: input.minSubtotalCents,
			startsAt: input.startsAt,
			expiresAt: input.expiresAt,
			maxUses: input.maxUses,
			maxUsesPerCustomer: input.maxUsesPerCustomer,
			usesCount: 0,
			lastRedeemedKey: null,
			createdAt: now,
		};
		const written = await this.#coupons.compareAndSet(input.id, null, doc);
		if (!written.applied) {
			// The code claim was taken for a coupon this call is NOT going to create. Give
			// it back, or the code is stranded pointing at a coupon that carries a
			// different one — an alias no reader could ever resolve correctly. ONLY a
			// claim THIS call wrote: a create that found the claim already held by this
			// very id (a double-submitted create of an existing coupon) must not release
			// the existing coupon's code — checkout would stop finding it (QA round 2).
			if (claimedHere) await this.#releaseCode(doc);
			throw new CouponIdCollisionError(input.id);
		}
		return toCouponRecord(doc);
	}

	async findById(couponId: string): Promise<CouponRecord | null> {
		const doc = await this.#coupons.get(couponId);
		return doc === null ? null : toCouponRecord(normalizeCouponDoc(doc));
	}

	/**
	 * Reach a coupon by its code, through the claim document.
	 *
	 * CASE-INSENSITIVE, per the port. The claim is keyed by the folded code and
	 * codes are unique after folding (`create` refuses a case-only variant with
	 * `CouponCodeConflictError`), so the folded claim names at most one coupon. The
	 * match used to compare the stored spelling exactly — the SQL's `WHERE code = ?`
	 * — which left checkout refusing `save5` for `SAVE5` while the admin search,
	 * reading the same claim with the comparison dropped, found it.
	 */
	async findByCode(code: string): Promise<CouponRecord | null> {
		const doc = await this.#couponByCode(code);
		return doc === null ? null : toCouponRecord(doc);
	}

	/**
	 * Edit the economics + window. LWW by port contract (no `stale` outcome), but
	 * written as a read-modify-write compare-and-set rather than a blind put —
	 * `usesCount` and its witness are store-owned and move under real concurrency,
	 * and a blind put would roll a concurrent redemption's bump back.
	 */
	async update(couponId: string, input: UpdateCouponInput): Promise<UpdateCouponResult> {
		return this.#cas<UpdateCouponResult>("updateCoupon", async () => {
			const current = await this.#coupons.getVersioned(couponId);
			if (current === null) return casDone<UpdateCouponResult>({ ok: false, reason: "not_found" });
			const doc = normalizeCouponDoc(current.value);
			// Checked against THIS revision, inside the CAS: a bind that landed after
			// the caller's read is seen here (or forces a retry that sees it).
			if (input.expectCurrency !== undefined && (doc.currency ?? null) !== input.expectCurrency) {
				return casDone<UpdateCouponResult>({ ok: false, reason: "currency_moved" });
			}
			const next: CouponDoc = {
				...doc,
				// A coupon's currency never changes; one with none may be given one.
				currency: doc.currency ?? input.bindCurrency ?? null,
				amountCents: input.amountCents,
				rateBps: input.rateBps,
				capCents: input.capCents,
				minSubtotalCents: input.minSubtotalCents,
				startsAt: input.startsAt,
				expiresAt: input.expiresAt,
				maxUses: input.maxUses,
				maxUsesPerCustomer: input.maxUsesPerCustomer,
			};
			const written = await this.#coupons.compareAndSet(couponId, current.revision, next);
			return written.applied
				? casDone<UpdateCouponResult>({ ok: true, coupon: toCouponRecord(next) })
				: CAS_RETRY;
		});
	}

	/**
	 * Delete a coupon, forbidden while a redemption references it.
	 *
	 * The guard is one `count()` over the coupon's redemptions that HOLD a use —
	 * the indexed `holdsUse` mirror is what keeps a refused key (whose SQL row was
	 * rolled back and never existed) from forbidding a delete. A redemption still
	 * in flight counts as holding one, which is the conservative direction.
	 *
	 * **A refused key's document is NOT removed by a delete, and outlives the coupon.**
	 * It holds no use, so it never forbids the delete; it stays because it is the
	 * record that makes a replay of that idempotency key answer the same way twice,
	 * and because document ids are never reused. Nothing reads it after its coupon is
	 * gone — `redeem` reads the coupon first and throws — so it is inert history,
	 * collectable by a sweep and by nothing on a request path.
	 *
	 * The count and the delete are two statements, where the SQL was one
	 * conditional `DELETE`. A `redeem` that reads the coupon between them can still
	 * claim a key against a coupon this call then removes; nothing is miscounted
	 * when it does — the redeem finds no document to bump and records a refusal —
	 * and the ordering inside `redeem` (read the coupon before any write) is what
	 * keeps the common interleaving on the safe side.
	 */
	async delete(couponId: string): Promise<DeleteCouponResult> {
		const doc = await this.#coupons.get(couponId);
		if (doc === null) return { ok: false, reason: "not_found" };
		const holding = await this.#redemptions.count({ couponId, holdsUse: "yes" });
		if (holding > 0) return { ok: false, reason: "in_use_by_redemptions" };
		const removed = await this.#coupons.delete(couponId);
		if (!removed) return { ok: false, reason: "not_found" };
		await this.#releaseCode(normalizeCouponDoc(doc));
		return { ok: true };
	}

	// -- redemption ------------------------------------------------------------

	async redeem(input: RedeemCouponInput): Promise<RedeemResult> {
		// The coupon is read BEFORE anything is written: an unknown coupon must not
		// leave a claim behind (the SQL's foreign key would have refused the insert),
		// and the branch decision needs `maxUses` and `maxUsesPerCustomer`.
		const coupon = await this.#requireCoupon(input.couponId);
		const claim = await this.#resolveClaim(input);
		const compensated = new Set<string>();
		const answer = await this.#advance(coupon, claim, compensated);
		// The compensation is a property of the ANSWER, not of one code path. A caller
		// that lost the bump right can claim its slot AFTER the winner has already
		// refused and compensated, so re-asserting it here is what makes "a global
		// refusal never leaves a per-customer count consumed" true for every caller
		// rather than for the one that ran the refusal. Removing a key that is already
		// gone is a no-op. A key holding a use by now has a newer redemption: its slot.
		if (
			!answer.ok &&
			answer.reason === "COUPON_EXHAUSTED" &&
			capInForce(coupon, claim.doc) !== null &&
			claim.doc.customerId !== null &&
			!compensated.has(claim.doc.customerId)
		) {
			await this.#freeRefusedSlot(claim.docId, claim.doc);
		}
		return answer;
	}

	/**
	 * One read of the key document, `coupon_redemptions/{couponId}:{idempotencyKey}`.
	 * It holds a use in every state but `refused` (`holdsUse`), and a release deletes
	 * it. A `claimed` or `bumping` key counts: its owner is still in flight, and a
	 * caller let through by it goes on to `redeem`, which waits for that owner's answer
	 * and replays it, so the counter moves at most once for the key either way.
	 *
	 * The cost of counting `bumping`: if its owner died mid-bump, the caller let
	 * through waits out the owner's lease (`COUPON_BUMP_LEASE_MS` plus one
	 * `BUMP_WAIT_MAX_DELAY_MS`, about 11 s, at most `BUMP_WAIT_MAX_READS` reads)
	 * before it takes over, where before it was refused at once. Those reads can
	 * exceed a per-invocation query cap (Workers Free) and end the call with a
	 * contention error instead. Accepted: it needs a crash inside the bump step, and
	 * it never moves the counter twice.
	 */
	async holdsUseUnderKey(couponId: string, idempotencyKey: IdempotencyKey): Promise<boolean> {
		const doc = await this.#redemptions.get(couponRedemptionDocId(couponId, idempotencyKey));
		return doc !== null && normalizeRedemptionDoc(doc).holdsUse === "yes";
	}

	/**
	 * Release one redemption: free the per-customer slot, delete the record, and
	 * decrement — in that order, and each step idempotent.
	 *
	 * The DELETE is the once-only claim of the decrement. Two concurrent releases of
	 * the same id both remove the same key from the per-customer set (idempotent,
	 * and only ever this redemption's slot), but exactly one wins the guarded delete and
	 * exactly one decrement follows. A newer redemption of the same key is left alone,
	 * however late this call gets there. A crash between the delete and the decrement
	 * leaves `usesCount` one HIGH — a use nobody holds, which refuses a redemption
	 * that might have fit and never grants one that does not. That is the only
	 * direction a two-document release can fail in without a transaction, and it is
	 * the safe one.
	 */
	async release(redemptionId: string): Promise<void> {
		const found = await this.#findByRedemptionId(redemptionId);
		if (found === null) return;
		await this.#releaseClaim(found.docId, found.doc);
	}

	/**
	 * Release every redemption the order holds: those naming its id, and those
	 * claimed under its creation idempotency key (issue #598 — a same-key checkout
	 * replay can persist the order under a different id than the redemption names).
	 * Two indexed scans, merged by document id so a redemption matching both is
	 * released once; `#releaseClaim` is idempotent regardless.
	 *
	 * Each scan ORDERS on the declared `createdAt` field, though the merge needs no
	 * order (issue #652). With no `orderBy` the host orders on its own `created_at`
	 * column, and SQLite/D1 serves that order from the host's
	 * `idx_plugin_storage_list` index, reading every redemption in the store to
	 * find one order's. No index serves the `createdAt` order: EmDash compiles it
	 * as `ORDER BY (CASE WHEN json_extract(data, '$.createdAt') IS NULL THEN 1 ELSE
	 * 0 END), json_extract(data, '$.createdAt'), id`, and the leading CASE term is
	 * in no index, the declared `createdAt` one included (its plans always add a
	 * `USE TEMP B-TREE FOR ORDER BY`). So the WHERE picks the plan: the
	 * `(orderId, holdsUse)` and `(idempotencyKey, holdsUse)` composites
	 * (`coupon-redemption-index-plan.test.ts`).
	 */
	async releaseByOrder(order: RedemptionOrderRef): Promise<number> {
		const byId = await this.#scanRedemptions(
			"releaseByOrder",
			{ orderId: order.id, holdsUse: "yes" },
			{ createdAt: "asc" },
		);
		const byKey = await this.#scanRedemptions(
			"releaseByOrder",
			{ idempotencyKey: order.idempotencyKey, holdsUse: "yes" },
			{ createdAt: "asc" },
		);
		const found = new Map([...byId, ...byKey].map((entry) => [entry.docId, entry]));
		let released = 0;
		for (const entry of found.values()) {
			if (await this.#releaseClaim(entry.docId, entry.doc)) released++;
		}
		return released;
	}

	/**
	 * The reconciliation read: redemptions created strictly before `cutoff`.
	 *
	 * Ordered `(createdAt, redemptionId)` exactly as the SQL's `ORDER BY created_at,
	 * id` was — `redemptionId` is the row id the SQL ordered on, and it is a field
	 * here rather than the document id. A REFUSED key is not listed: the SQL rolled
	 * its row back, so the sweep never saw one.
	 */
	async listRedemptionsCreatedBefore(cutoff: string): Promise<CouponRedemption[]> {
		const found = await this.#scanRedemptions(
			"listRedemptionsCreatedBefore",
			{ createdAt: { lt: cutoff }, holdsUse: "yes" },
			{ createdAt: "asc" },
		);
		return found
			.map((entry) => entry.doc)
			.toSorted(
				(a, b) =>
					codeUnitAsc(a.createdAt, b.createdAt) || codeUnitAsc(a.redemptionId, b.redemptionId),
			)
			.map((doc) => ({
				id: doc.redemptionId,
				couponId: doc.couponId,
				orderId: toOrderId(doc.orderId),
				customerId: doc.customerId === null ? null : toCustomerId(doc.customerId),
				idempotencyKey: toIdempotencyKey(doc.idempotencyKey),
				createdAt: doc.createdAt,
			}));
	}

	/**
	 * The recount (issue #619): set `usesCount` to the number of `applied`
	 * redemptions, on a second look that saw the same drift with the counter
	 * untouched in between.
	 *
	 * WHY `applied` IS THE TRUTH. The counter is only ever bumped by a key that holds
	 * the bump step (`bumping`), and only ever decremented after a release deleted an
	 * `applied` key (or one `#settleForRelease` settled as applied). So an `applied`
	 * document is exactly a `+1` that has landed and whose `-1` has not been owed yet;
	 * `claimed` provably never bumped; `refused` never kept a use. `bumping` is the one
	 * state whose `+1` may or may not have landed, and it is never guessed at here: the
	 * answer is `in_flight`, and the coupon is judged on a later pass.
	 *
	 * THE READS, AND THEIR ORDER, ARE THE RACE ARGUMENT:
	 *
	 *  1. the coupon (its `usesCount` and its REVISION — the version: the host moves it
	 *     on every write of the document, a guarded `updateIf` included);
	 *  2. the coupon's `bumping` redemptions — any at all is `in_flight`;
	 *  3. its `applied` ones.
	 *
	 * A redemption whose `+1` landed BEFORE read 1 is either already `applied` at read
	 * 3, or was still `bumping` — and then it was `bumping` at read 2 as well, since a
	 * key's state only moves forward, so the call stops there. (The other order would
	 * miss a key that moved `bumping → applied` between the two counts.) A `+1` landing
	 * AFTER read 1 moves the revision, so the compare-and-set below refuses (`moved`) —
	 * or, landing after that write, it is a key that was not yet `applied` at read 3,
	 * so it was not counted, and its `+1` on top of the corrected value is right.
	 *
	 * WHAT A SINGLE LOOK CANNOT SEE is a release between its delete and its decrement:
	 * the deleted key is no longer counted, its `-1` has not landed, and correcting
	 * then would take that use away twice — the counter one LOW, which can grant a use
	 * past the cap. Hence the second look. It writes only when the version, the
	 * counter AND the applied count are all unchanged from an observation at least
	 * {@link COUPON_RECOUNT_SETTLE_MS} old. With the revision unchanged no `+1` landed
	 * in between, so no key can have JOINED the applied set; with the count unchanged
	 * none can have LEFT it either. A release whose `-1` is still to come therefore
	 * deleted its key before the first look, and has been between two adjacent storage
	 * calls for the whole settle window — the residual, of the same kind as the bump
	 * lease's (an owner paused for longer than the lease).
	 *
	 * THE WRITE is a compare-and-set at the revision read in step 1: any write of the
	 * coupon since — a bump, a decrement, an admin edit — refuses it, and it moves the
	 * revision itself, so a bump racing it is refused or re-reads in turn. Four calls
	 * at most: three reads and the write.
	 */
	async recountUses(
		couponId: string,
		previous: CouponUsesObservation | null,
		at: string,
	): Promise<CouponRecountResult> {
		const read = await this.#coupons.getVersioned(couponId);
		if (read === null) return { outcome: "not_found" };
		const coupon = normalizeCouponDoc(read.value);
		// Before the applied count, never after it: see the order above.
		const bumping = await this.#redemptions.count({ couponId, state: "bumping" });
		if (bumping > 0) return { outcome: "in_flight" };
		const liveUses = await this.#redemptions.count({ couponId, state: "applied" });
		if (liveUses === coupon.usesCount) return { outcome: "exact", usesCount: liveUses };
		const observation: CouponUsesObservation = {
			couponId,
			usesCount: coupon.usesCount,
			liveUses,
			version: read.revision,
			observedAt: at,
		};
		if (previous === null || !sameDrift(previous, observation)) {
			return { outcome: "drift", observation };
		}
		// Written so a NaN (an unreadable time on either side) is NOT settled: NaN
		// compares false, and `< SETTLE` would have let it through.
		const elapsed = Date.parse(at) - Date.parse(previous.observedAt);
		if (!(elapsed >= COUPON_RECOUNT_SETTLE_MS)) {
			// Inside the window, keep the first look. A time that cannot be ordered
			// against now (unreadable, or ahead of it) is replaced by this look instead,
			// or it would hold the coupon back for good.
			return { outcome: "drift", observation: elapsed >= 0 ? previous : observation };
		}
		// Not retried: a refusal means the counter moved, and the next pass judges again.
		const written = await this.#coupons.compareAndSet(couponId, read.revision, {
			...coupon,
			usesCount: liveUses,
		});
		return written.applied
			? { outcome: "corrected", from: coupon.usesCount, to: liveUses }
			: { outcome: "moved" };
	}

	// -- the admin list --------------------------------------------------------

	/**
	 * The admin Coupons list: keyset-ordered `createdAt DESC, id DESC`.
	 *
	 * `search` is a case-insensitive EXACT match on the code, and it is resolved
	 * through the `coupon_codes` claim — one document read instead of a scan, and
	 * the strictest possible reading of "exact", since a folded code either names a
	 * claim or names nothing.
	 *
	 * With no search the `coupons` index is paged under a coarse `createdAt` bound
	 * and the exact cursor position is applied in memory, because the filter algebra
	 * is AND-only and a keyset seek is a disjunction. The scan drains past its
	 * boundary tie group before slicing, so a page boundary inside a group of
	 * identical `createdAt` values cannot depend on the host's collation.
	 */
	async listCoupons(filter: CouponListFilter, page: CouponListPage): Promise<CouponListResult> {
		const cursor = page.cursor ?? null;
		if (filter.search !== undefined) {
			const doc = await this.#couponByCode(filter.search);
			const rows = doc !== null && isAfterCursor(doc, cursor) ? [toCouponSummary(doc)] : [];
			return { coupons: rows.slice(0, page.limit), nextCursor: null };
		}
		// `limit + 1` is the port's own next-page probe: one row past the page decides
		// whether `nextCursor` is a position or null.
		const wanted = page.limit + 1;
		const scanned = await this.#scanCoupons("listCoupons", couponListWhere(cursor), wanted, (doc) =>
			isAfterCursor(doc, cursor),
		);
		const merged = scanned.toSorted(byNewestFirst).slice(0, wanted);
		const returned = merged.length > page.limit ? merged.slice(0, page.limit) : merged;
		const last = returned.at(-1);
		const nextCursor =
			merged.length > page.limit && last !== undefined
				? { createdAt: last.createdAt, couponId: last.couponId }
				: null;
		return { coupons: returned.map(toCouponSummary), nextCursor };
	}

	/**
	 * The count that captions the page — the SAME predicate, by construction. With
	 * no search it is one `count()` over the collection; with one it is the presence
	 * of a single claim document, which is what the list itself reads.
	 */
	async countCoupons(filter: CouponListFilter): Promise<number> {
		if (filter.search !== undefined) {
			return (await this.#couponByCode(filter.search)) === null ? 0 : 1;
		}
		return this.#coupons.count();
	}

	// -- internals: the coupon row --------------------------------------------

	async #requireCoupon(couponId: string): Promise<CouponDoc> {
		const doc = await this.#coupons.get(couponId);
		if (doc === null) throw new CouponNotFoundError(couponId);
		return normalizeCouponDoc(doc);
	}

	/**
	 * Take the code claim, or prove it is genuinely held.
	 *
	 * A claim whose owning coupon is GONE, or whose owner no longer carries this
	 * code, is taken over on its own revision: otherwise a crash between deleting a
	 * coupon and releasing its code would strand that code permanently, and a
	 * uniqueness rule that can be broken by a crash is not one.
	 */
	/** `true` iff THIS call wrote the claim (fresh, or taken over from a stale
	 *  owner); `false` when the claim was already this coupon id's. */
	async #claimCode(codeKey: string, code: string, couponId: string, now: string): Promise<boolean> {
		const mine: CouponCodeDoc = { codeKey, code, couponId, claimedAt: now };
		return this.#cas<boolean>("createCoupon", async () => {
			const current = await this.#codes.getVersioned(codeKey);
			if (current === null) {
				const written = await this.#codes.compareAndSet(codeKey, null, mine);
				return written.applied ? casDone(true) : CAS_RETRY;
			}
			const held = current.value;
			if (held.couponId === couponId) return casDone(false);
			const owner = await this.#coupons.get(held.couponId);
			if (owner !== null && owner.codeKey === codeKey) {
				throw new CouponCodeConflictError(code, held.couponId);
			}
			const written = await this.#codes.compareAndSet(codeKey, current.revision, mine);
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/** Drop a deleted coupon's code claim, iff it is still the coupon's own. */
	async #releaseCode(doc: CouponDoc): Promise<void> {
		const current = await this.#codes.getVersioned(doc.codeKey);
		if (current === null || current.value.couponId !== doc.couponId) return;
		// A refusal means a peer already re-claimed the code for another coupon, which
		// is exactly the state this call wanted to reach.
		await this.#codes.compareAndDelete(doc.codeKey, current.revision);
	}

	/** The coupon a code names, case-folded — the claim document, then a read. */
	async #couponByCode(code: string): Promise<CouponDoc | null> {
		const claim = await this.#codes.get(foldCouponCode(code));
		if (claim === null) return null;
		const doc = await this.#coupons.get(claim.couponId);
		return doc === null ? null : normalizeCouponDoc(doc);
	}

	// -- internals: redemption -------------------------------------------------

	/**
	 * Resolve the per-key claim: read it, or create it carrying the whole intent.
	 *
	 * A create-if-absent refusal can only mean a document now exists, so one re-read
	 * settles it; the loop is bounded and exhausting it is typed contention rather
	 * than a bare failure.
	 */
	async #resolveClaim(input: RedeemCouponInput): Promise<ResolvedClaim> {
		const docId = couponRedemptionDocId(input.couponId, input.idempotencyKey);
		for (let round = 0; round < CLAIM_ROUNDS; round++) {
			const current = await this.#redemptions.get(docId);
			if (current !== null) {
				return { docId, doc: normalizeRedemptionDoc(current), replayed: true };
			}
			const fresh: CouponRedemptionDoc = {
				redemptionId: this.#idGen.newId(),
				couponId: input.couponId,
				orderId: input.orderId,
				customerId: input.customerId ?? null,
				idempotencyKey: input.idempotencyKey,
				createdAt: input.createdAt,
				state: "claimed",
				holdsUse: holdsUseFor("claimed"),
				bumpLeaseUntil: null,
				outcome: null,
				capClaimed: false,
			};
			const written = await this.#redemptions.compareAndSet(docId, null, fresh);
			if (written.applied) return { docId, doc: fresh, replayed: false };
		}
		// Two rounds that each found no document and then lost the create can only
		// happen if the key is being deleted underneath the claim as fast as it is
		// made. That is contention beyond what this loop can resolve, and it is the
		// same typed retryable failure an exhausted retry budget raises — nothing was
		// applied, so the call is safe to re-issue.
		throw new StorageContentionError("redeem", CLAIM_ROUNDS);
	}

	/** Drive a resolved claim to its answer, from whichever state it is in. */
	async #advance(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		compensated?: Set<string>,
	): Promise<RedeemResult> {
		const { state, outcome } = claim.doc;
		if (isTerminalRedemption(state) && outcome !== null) return answerOf(claim.doc, outcome, true);
		if (state === "bumping") return this.#awaitOrTakeOver(coupon, claim, true, compensated);
		return this.#fromClaimed(coupon, claim, compensated);
	}

	/**
	 * The ordinary path: take the per-customer slot, then take the RIGHT to bump.
	 *
	 * Losing the right is not a failure and not a retry of the bump — it means a peer
	 * completing the same key owns the counter write, and this caller's job is to read
	 * that caller's answer.
	 */
	async #fromClaimed(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		compensated?: Set<string>,
	): Promise<RedeemResult> {
		const cap = capInForce(coupon, claim.doc);
		if (cap !== null && !(await this.#claimCustomerSlot(claim.doc, cap))) {
			// Step 3 was never reached, so no global headroom was consumed and there is
			// nothing to compensate.
			return this.#finish(claim, { ok: false, reason: "COUPON_MAX_PER_CUSTOMER" });
		}
		const right = await this.#takeBumpRight(claim, cap !== null, "fresh");
		if (right === null) return this.#awaitOrTakeOver(coupon, claim, true, compensated);
		return this.#runBump(coupon, { ...claim, doc: right.doc }, right, cap !== null);
	}

	/**
	 * Move the key document into `bumping` on its own revision — the once-only gate
	 * on the counter.
	 *
	 * Of N callers holding the same revision exactly one wins, and the winner is the
	 * only one that touches `usesCount`. WHICH state it is allowed to move out of is
	 * the caller's to say, and it is load-bearing:
	 *
	 * - `"fresh"` takes the step only from `claimed`. A caller that arrives to find the
	 *   step already owned must NOT take it, or a late completer of the same key would
	 *   walk straight past a live owner and bump a second time.
	 * - `"lapsed"` takes it from a `bumping` document whose lease has run out — the
	 *   healing path.
	 *
	 * **Taking the step is not the same as still holding it.** Nothing here can stop the
	 * winner from being descheduled for longer than its own lease and woken up after a
	 * taker has finished the work, so the returned {@link BumpRight} carries the
	 * REVISION this write produced, and the counter is only ever touched immediately
	 * after a {@link #heartbeat} proves that revision is still current. Returns `null`
	 * when the step was not available.
	 */
	async #takeBumpRight(
		claim: ResolvedClaim,
		capClaimed: boolean,
		from: "fresh" | "lapsed",
	): Promise<BumpRight | null> {
		const current = await this.#redemptions.getVersioned(claim.docId);
		if (current === null) return null;
		const doc = normalizeRedemptionDoc(current.value);
		// A newer redemption of the key: the slot this caller took was the old one's.
		if (doc.redemptionId !== claim.doc.redemptionId) return null;
		if (isTerminalRedemption(doc.state)) return null;
		if (from === "fresh" ? doc.state !== "claimed" : !this.#leaseLapsed(doc)) return null;
		const next: CouponRedemptionDoc = {
			...doc,
			state: "bumping",
			holdsUse: holdsUseFor("bumping"),
			bumpLeaseUntil: this.#leaseUntil(),
			capClaimed: doc.capClaimed || capClaimed,
		};
		const written = await this.#redemptions.compareAndSet(claim.docId, current.revision, next);
		return written.applied ? { doc: next, revision: written.revision } : null;
	}

	/**
	 * Re-stamp the lease at the revision we last held — the fence in front of every
	 * counter write.
	 *
	 * This is what closes the SLOW-OWNER window, which is not a crash and cannot be
	 * ruled out by a lease alone: an owner can win the step, be descheduled past its
	 * lease, have a taker legitimately take over and finish, and then wake up. Without
	 * a fence its late `+1` would land and one redemption would count twice. With it,
	 * the woken owner's compare-and-set fails — the taker's write moved the revision —
	 * and it reads the taker's recorded answer instead of adding a use.
	 *
	 * It doubles as the heartbeat: a bump that legitimately takes several attempts
	 * renews its lease on each one, so a live owner is not overtaken for being slow,
	 * only for being gone.
	 *
	 * Returns the refreshed right, or `null` when the step is no longer ours.
	 */
	async #heartbeat(docId: string, held: BumpRight): Promise<BumpRight | null> {
		const next: CouponRedemptionDoc = { ...held.doc, bumpLeaseUntil: this.#leaseUntil() };
		const written = await this.#redemptions.compareAndSet(docId, held.revision, next);
		return written.applied ? { doc: next, revision: written.revision } : null;
	}

	/** When a lease taken now lapses, by THIS caller's clock (see {@link #leaseLapsed}). */
	#leaseUntil(): string {
		return new Date(this.#clock.now().getTime() + this.#bumpLeaseMs).toISOString();
	}

	/**
	 * Somebody else owns the bump: read their answer back, and take the step over only
	 * once their LEASE has lapsed.
	 *
	 * The lease is what separates "slow" from "gone". A live owner is never overtaken,
	 * however long this caller has been waiting, so a crowd completing one key adds
	 * exactly one use no matter how the crowd is scheduled. A lapsed lease means the
	 * owner is not coming back, and then the takeover is the healing path.
	 *
	 * **The patience is TIME, bounded by the lease** (`bumpWaitMs`, the lease plus one
	 * step of margin by default), not a poll count: an owner is allowed its whole lease,
	 * so a waiter that gave up after a fraction of it would turn a slow-but-healthy
	 * owner into a "busy, try again" for every same-key retry. The budget is counted in
	 * backoff actually asked of `sleep`, which needs no clock and so always ends; real
	 * elapsed time is that plus the reads. No sleep runs past the lease the waiter just
	 * read, so a dead owner's lapse is seen at the first read after it and the step is
	 * taken over in this same call.
	 *
	 * **Reads are bounded too**, because each one is a storage query against a
	 * per-invocation ceiling: the sleeps grow to a second, and {@link BUMP_WAIT_MAX_READS}
	 * stops the wait outright whatever the jitter does.
	 *
	 * Running out of patience while the lease is still live (an owner that keeps
	 * renewing it) is the typed RETRYABLE failure — the caller's own retry will read
	 * the recorded answer — never a takeover. A document that VANISHES while being
	 * waited on was released underneath this call, and there is no honest answer to
	 * return for that either. One REPLACED by a newer redemption of the key is that
	 * redemption's answer to a `redeem`, which asked about the key; to a release, which
	 * asked about the old one (`follow: false`), it is the same as vanished.
	 */
	async #awaitOrTakeOver(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		follow = true,
		compensated?: Set<string>,
	): Promise<RedeemResult> {
		const budget = this.#bumpWaitMs;
		let waited = 0;
		for (let attempt = 1; ; attempt++) {
			const doc = await this.#redemptions.get(claim.docId);
			const replaced = doc !== null && doc.redemptionId !== claim.doc.redemptionId;
			if (doc === null || (replaced && !follow)) {
				throw new StorageContentionError("redeem", attempt, {
					unit: WAIT_UNIT,
				});
			}
			const settled = normalizeRedemptionDoc(doc);
			if (settled.outcome !== null) {
				this.#retry.onAttempts?.("redeemAwait", attempt);
				return answerOf(settled, settled.outcome, true);
			}
			if (this.#leaseLapsed(settled)) {
				this.#retry.onAttempts?.("redeemAwait", attempt);
				// Not the redemption this caller may have created: it is another caller's.
				const replayed = claim.replayed || replaced;
				return this.#takeOverBump(coupon, { ...claim, doc: settled, replayed }, compensated);
			}
			if (waited >= budget || attempt >= BUMP_WAIT_MAX_READS) {
				this.#retry.onAttempts?.("redeemAwait", attempt);
				throw new StorageContentionError("redeem", attempt, {
					unit: WAIT_UNIT,
				});
			}
			// Never sleep past the lease just read (the next read is the one that can take
			// over) nor past the budget. Every term is positive — the lease is unexpired,
			// see `#waitDelay` for the rest — so the loop terminates.
			const leaseLeft = Date.parse(settled.bumpLeaseUntil ?? "") - this.#clock.now().getTime();
			const delay = Math.min(this.#waitDelay(attempt), leaseLeft, budget - waited);
			await (this.#retry.sleep ?? defaultSleep)(delay);
			waited += delay;
		}
	}

	/**
	 * The `attempt`-th sleep of the same-key wait: doubling from the compare-and-set
	 * base up to {@link BUMP_WAIT_MAX_DELAY_MS}, jittered only in its top quarter
	 * (three quarters of the ceiling up to all of it). The floor keeps every sleep
	 * positive, so the budget always drains, and keeps the read count down: even with
	 * no jitter at all a full 10-second lease is 22 sleeps, 23 reads. Whole
	 * milliseconds, so the budget and a clock advanced by these sleeps agree.
	 */
	#waitDelay(attempt: number): number {
		const ceiling = Math.min(CAS_BASE_DELAY_MS * 2 ** (attempt - 1), BUMP_WAIT_MAX_DELAY_MS);
		const random = this.#retry.random ?? Math.random;
		return Math.ceil(ceiling * (0.75 + random() * 0.25));
	}

	/**
	 * Has the owner of this step stopped owning it? A `claimed` doc owns nothing.
	 *
	 * **The lease is compared across clocks, and it is worth saying which side loses.**
	 * `bumpLeaseUntil` is stamped from the OWNER's `Clock` and read against the
	 * READER's, so a reader whose clock runs ahead by more than the remaining lease
	 * declares a live owner gone and takes the step over early. That used to be a
	 * correctness problem; with the heartbeat in front of every counter write it is a
	 * LATENCY one — the skewed pair still produces exactly one `+1`, because whichever
	 * of the two writes the key document first fences the other out at its next
	 * heartbeat. The loser is a caller, never the data: it is refused with the typed
	 * retryable error, or it reads the winner's recorded answer.
	 */
	#leaseLapsed(doc: CouponRedemptionDoc): boolean {
		if (doc.state !== "bumping") return true;
		const until = doc.bumpLeaseUntil;
		return until === null || until <= this.#clock.now().toISOString();
	}

	/**
	 * Finish a step whose owner never came back.
	 *
	 * THE ONE INEXACT SEAM, stated plainly. The predecessor may have crashed after
	 * its `+1` landed but before it recorded the answer, and a guarded delta cannot
	 * be made idempotent from another document. Where the witness survives — the
	 * common case, since a crash window is short — the bump is recognised and NOT
	 * repeated. Where a peer's redemption has overwritten it, this taker re-bumps, so
	 * the counter ends at most ONE HIGH per crash in this seam. High refuses a
	 * redemption that might have fit; it never grants one that does not, which is the
	 * same direction (and the same reasoning) as the release residual.
	 */
	async #takeOverBump(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		compensated?: Set<string>,
	): Promise<RedeemResult> {
		const cap = capInForce(coupon, claim.doc);
		// Idempotent by key: re-claiming a slot this key already holds is a no-op, and
		// a takeover from `claimed` may be the first to take it at all.
		if (cap !== null && !(await this.#claimCustomerSlot(claim.doc, cap))) {
			return this.#finish(claim, { ok: false, reason: "COUPON_MAX_PER_CUSTOMER" });
		}
		const right = await this.#takeBumpRight(claim, cap !== null, "lapsed");
		const answer = await this.#completeTakenBump(coupon, claim, right, cap !== null);
		// `#awaitOrTakeOver` can follow a newer redemption of the key whose customer
		// differs from the original claim's (e.g. guest -> signed-in retry): compensate
		// the slot this takeover claimed, and record the customer so `redeem` does not
		// pay a second `#freeSlot` call when both redemptions share a customer.
		if (!answer.ok && answer.reason === "COUPON_EXHAUSTED" && cap !== null) {
			await this.#freeRefusedSlot(claim.docId, claim.doc);
			if (claim.doc.customerId !== null) compensated?.add(claim.doc.customerId);
		}
		return answer;
	}

	async #completeTakenBump(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		right: BumpRight | null,
		capped: boolean,
	): Promise<RedeemResult> {
		if (right === null) return this.#answerOrContend(claim);
		const taken = { ...claim, doc: right.doc };
		const live = await this.#coupons.get(coupon.couponId);
		if (live?.lastRedemptionId === right.doc.redemptionId) {
			return this.#finish(taken, { ok: true });
		}
		return this.#runBump(coupon, taken, right, capped);
	}

	/** The counter write itself, plus the compensation its refusal owes. */
	async #runBump(
		coupon: CouponDoc,
		claim: ResolvedClaim,
		right: BumpRight,
		capped: boolean,
	): Promise<RedeemResult> {
		const bumped = await this.#bumpGlobal(coupon.couponId, claim, right);
		// The step was taken away mid-flight: the taker owns the answer, and this caller
		// reads it rather than adding a second use.
		if (bumped === null) return this.#answerOrContend(claim);
		if (bumped.counted) return this.#finish(claim, { ok: true });
		// The compensation the transaction used to be. Idempotent, and scoped to this
		// key's own slot, so a second replayer cannot release it twice. Only while the step
		// is still ours: the use that filled the coupon may be the one a taker counted for
		// this very redemption while this caller slept.
		if (capped) {
			const { revision } = bumped.held;
			await this.#freeSlot(
				claim.docId,
				claim.doc,
				(now) => now?.doc.redemptionId === claim.doc.redemptionId && now.revision === revision,
			);
		}
		return this.#finish(claim, { ok: false, reason: "COUPON_EXHAUSTED" });
	}

	/**
	 * Read back the answer somebody else recorded, or refuse retryably.
	 *
	 * Where a caller lands when it discovers it no longer owns the bump step. It never
	 * waits and never takes over: the owner it lost to has either finished — in which
	 * case the answer is right here — or is still working, in which case the honest
	 * reply is the typed retryable failure and the caller's own retry will read it.
	 */
	async #answerOrContend(claim: ResolvedClaim): Promise<RedeemResult> {
		const doc = await this.#redemptions.get(claim.docId);
		const settled = doc === null ? null : normalizeRedemptionDoc(doc);
		if (settled !== null && settled.outcome !== null) {
			return answerOf(settled, settled.outcome, true);
		}
		throw new StorageContentionError("redeem", this.#retry.maxAttempts ?? CAS_MAX_ATTEMPTS);
	}

	/**
	 * Add this key to the customer's slot set, or refuse.
	 *
	 * Idempotent by the key itself: a replay whose key is already in the set holds
	 * the slot it took, and no second slot is consumed. The set's size IS the count
	 * the cap is compared against, so two concurrent same-customer redemptions
	 * serialize on this one document's revision and exactly `cap` of them win.
	 */
	async #claimCustomerSlot(doc: CouponRedemptionDoc, cap: number): Promise<boolean> {
		const customerId = doc.customerId;
		if (customerId === null) return true;
		const capId = couponCustomerCapId(doc.couponId, customerId);
		return this.#cas<boolean>("redeem", async () => {
			const current = await this.#caps.getVersioned(capId);
			if (current === null) {
				const written = await this.#caps.compareAndSet(capId, null, {
					couponId: doc.couponId,
					customerId,
					keys: [doc.idempotencyKey],
				});
				return written.applied ? casDone(true) : CAS_RETRY;
			}
			const held = normalizeCustomerCapDoc(current.value);
			if (held.keys.includes(doc.idempotencyKey)) return casDone(true);
			if (held.keys.length >= cap) return casDone(false);
			const written = await this.#caps.compareAndSet(capId, current.revision, {
				...held,
				keys: [...held.keys, doc.idempotencyKey],
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/**
	 * Take this redemption's key out of its customer's slot set, if `mayFree` says so of the
	 * key document as it stands. Returns that document when it did; a key that is not in the
	 * set is already done.
	 *
	 * The set records keys, so it cannot say WHICH redemption of the key holds a slot. The
	 * order of the reads can: the slots, then the key document, then the write at the slots'
	 * revision. While the old redemption is there no newer one is, so a newer one takes its
	 * slot after the second read. That adds the key the last release removed, which moves the
	 * revision and refuses this write.
	 *
	 * **What is left** costs one use past the customer's cap, never one past the coupon's.
	 * Both cases turn on a redemption that found its key in the set and so wrote nothing:
	 *
	 * - an owner the full coupon refused sleeps past its lease from there on. Room comes
	 *   free, a taker counts the same redemption, and the owner has freed its slot;
	 * - a late `redeem` of the old redemption, or a release settling it, puts the key back
	 *   (taking a slot does not re-read the key document). The newer one finds it there, and
	 *   a third caller stopped between its second read and its write frees it.
	 */
	async #freeSlot(
		docId: string,
		doc: CouponRedemptionDoc,
		mayFree: (now: VersionedRedemption | null) => boolean,
	): Promise<VersionedRedemption | null> {
		const { customerId, idempotencyKey: key } = doc;
		if (customerId === null) return null;
		const capId = couponCustomerCapId(doc.couponId, customerId);
		return this.#cas<VersionedRedemption | null>("releaseCoupon", async () => {
			const slots = await this.#caps.getVersioned(capId);
			if (slots === null) return casDone(null);
			const held = normalizeCustomerCapDoc(slots.value);
			if (!held.keys.includes(key)) return casDone(null);
			const now = await this.#readRedemption(docId);
			if (!mayFree(now)) return casDone(null);
			const written = await this.#caps.compareAndSet(capId, slots.revision, {
				...held,
				keys: held.keys.filter((other) => other !== key),
			});
			return written.applied ? casDone(now) : CAS_RETRY;
		});
	}

	/**
	 * Release a per-customer slot after a `COUPON_EXHAUSTED` refusal, unless the key
	 * now belongs to an active redemption of that same customer.
	 */
	async #freeRefusedSlot(docId: string, doc: CouponRedemptionDoc): Promise<void> {
		await this.#freeSlot(
			docId,
			doc,
			(now) => now === null || now.doc.holdsUse === "no" || now.doc.customerId !== doc.customerId,
		);
	}

	/** The key document as it stands, and the revision it was read at. */
	async #readRedemption(docId: string): Promise<VersionedRedemption | null> {
		const current = await this.#redemptions.getVersioned(docId);
		if (current === null) return null;
		return { doc: normalizeRedemptionDoc(current.value), revision: current.revision };
	}

	/**
	 * The guarded `+1` — the no-over-redeem statement, in its two branches, each fenced
	 * by a heartbeat on the key document.
	 *
	 * A CAPPED coupon is guarded on `usesCount < maxUses` and on NOTHING ELSE, which is
	 * what keeps a redemption from ever waiting on a peer redemption of the same
	 * coupon: once-only per key is the key document's job, not the guard's. An UNCAPPED
	 * one takes a plain delta — there is no invariant to violate — and because
	 * `updateIf` never inserts, a refusal there can only mean the document is gone.
	 *
	 * **Every attempt re-asserts the right first** ({@link #heartbeat}), carrying the
	 * revision forward from the heartbeat's own result, so a slow owner cannot add a
	 * late `+1` behind a taker that has already finished, and a legitimately retrying
	 * owner renews its lease rather than looking abandoned. `null` means the step is no
	 * longer ours and NOTHING was written; otherwise the right comes back as last renewed.
	 *
	 * The refusal DECISION is taken from the READ (`usesCount >= maxUses`), never from
	 * `applied: false`, because `updateIf` conflates a failed guard with an absent row.
	 * So a refused write means only "the document moved, read it again" — and the ONLY
	 * thing that can move it into refusing is the coupon reaching its cap, which the
	 * next read settles. The attempt depth is therefore 2 in the worst case, plus one
	 * per concurrent RELEASE that hands headroom back mid-flight.
	 *
	 * **What is left, stated exactly.** Two-document atomicity does not exist here, so
	 * the heartbeat and the `updateIf` are adjacent statements rather than one: an owner
	 * descheduled BETWEEN them for longer than a full lease could still land a late
	 * `+1`. That window is the gap between two consecutive storage calls, against a
	 * 10-second lease — so reaching it means one owner paused for longer than a full
	 * lease between two adjacent storage calls, while every peer of its key waited that
	 * same lease out before taking over. It is bounded the same way as the other two residuals: the
	 * counter can only end HIGH.
	 */
	async #bumpGlobal(
		couponId: string,
		claim: ResolvedClaim,
		right: BumpRight,
	): Promise<{ counted: boolean; held: BumpRight } | null> {
		let held = right;
		return this.#cas<{ counted: boolean; held: BumpRight } | null>("redeem", async () => {
			const beat = await this.#heartbeat(claim.docId, held);
			if (beat === null) return casDone(null);
			held = beat;
			const live = await this.#coupons.get(couponId);
			if (live === null) throw new CouponNotFoundError(couponId);
			const doc = normalizeCouponDoc(live);
			const max = doc.maxUses;
			if (max !== null && doc.usesCount >= max) return casDone({ counted: false, held });
			const result = await this.#coupons.updateIf(couponId, {
				where: max === null ? {} : { usesCount: { lt: max } },
				// A best-effort witness for the takeover seam, never a guard: see
				// `#takeOverBump`, and `CouponDoc.lastRedemptionId`.
				set: {
					lastRedeemedKey: claim.doc.idempotencyKey,
					lastRedemptionId: claim.doc.redemptionId,
				},
				delta: { usesCount: { inc: 1 } },
			});
			if (result.applied) return casDone({ counted: true, held });
			if (max === null) throw new CouponNotFoundError(couponId);
			return CAS_RETRY;
		});
	}

	/** The mirror-image guard: never below zero, and a release at zero matches nothing. */
	async #decrementGlobal(couponId: string): Promise<void> {
		await this.#cas<void>("releaseCoupon", async () => {
			await this.#coupons.updateIf(couponId, {
				where: { usesCount: { gt: 0 } },
				delta: { usesCount: { dec: 1 } },
			});
			return casDone(undefined);
		});
	}

	/**
	 * Record the terminal state on the key document — the replay's only source.
	 *
	 * Returns the answer that is ACTUALLY recorded, which is not always the one this
	 * caller computed: a taker and a slow owner can both finish, and the first write
	 * is the truth for everybody. An answer is never recorded on a newer redemption of
	 * the key: that one's own use was not counted by this caller.
	 */
	async #finish(claim: ResolvedClaim, outcome: RedemptionOutcome): Promise<RedeemResult> {
		const recorded = await this.#cas<RedemptionOutcome | null>("redeem", async () => {
			const current = await this.#redemptions.getVersioned(claim.docId);
			// Released underneath us: there is nothing left to record an answer on, and
			// returning `outcome` here would hand back `{ ok: true }` for a deleted,
			// uncounted redemption. Delegate to `#answerOrContend` like a replacement.
			if (current === null) return casDone(null);
			const doc = normalizeRedemptionDoc(current.value);
			if (doc.redemptionId !== claim.doc.redemptionId) return casDone(null);
			if (doc.outcome !== null) return casDone(doc.outcome);
			const state = outcome.ok ? "applied" : "refused";
			const written = await this.#redemptions.compareAndSet(claim.docId, current.revision, {
				...doc,
				state,
				holdsUse: holdsUseFor(state),
				bumpLeaseUntil: null,
				outcome,
			});
			return written.applied ? casDone(outcome) : CAS_RETRY;
		});
		if (recorded === null) return this.#answerOrContend(claim);
		return answerOf(claim.doc, recorded, claim.replayed);
	}

	/**
	 * Free one redemption's slot, delete it, and decrement iff it consumed a use.
	 *
	 * "Consumed a use" is read off the key document's STATE, not guessed from a
	 * witness a peer may have overwritten. The state is authoritative because the
	 * counter is only ever touched AFTER `bumping` is durable: `claimed` provably
	 * never bumped, and `applied` provably did. `bumping` is the one ambiguous state,
	 * and it is COMPLETED first rather than guessed at — so a release can never
	 * delete an applied redemption without giving its use back.
	 *
	 * The delete is the point of no return: before it, a release cut short is simply not
	 * done, and after it the decrement is owed with no record left to say so. So a caller
	 * that may be cut is asked right there, each time the delete is tried
	 * (`beforeReleaseDelete`, #642), not before the release: the slot's retries and the
	 * settling of a `bumping` key come first and have no fixed cost.
	 *
	 * The delete's revision guard says nobody wrote the document since it was read, not
	 * that it is the one this release judged. So each read of it is checked: a newer
	 * redemption of the key ends the release, and one that has moved on (claimed when it
	 * was listed, counted since) is released again from the state it is in now. States only
	 * move forward, so that ends.
	 *
	 * Returns whether THIS call was the one that deleted the record.
	 */
	async #releaseClaim(docId: string, doc: CouponRedemptionDoc): Promise<boolean> {
		const settled =
			doc.state === "bumping"
				? await this.#settleForRelease(docId, doc)
				: { doc, consumed: doc.state === "applied" };
		if (settled === null) return false;
		// The document the slot was checked against serves the first delete too, so the check
		// costs no call.
		let seen = await this.#freeSlot(
			docId,
			settled.doc,
			(now) => now?.doc.redemptionId === doc.redemptionId,
		);
		const deleted = await this.#cas<boolean | CouponRedemptionDoc>("releaseCoupon", async () => {
			const current = seen ?? (await this.#readRedemption(docId));
			seen = null;
			if (current?.doc.redemptionId !== doc.redemptionId) return casDone(false);
			if (current.doc.state !== settled.doc.state) return casDone(current.doc);
			if (settled.consumed) this.#beforeReleaseDelete?.(RELEASE_COMMIT_CALLS);
			const written = await this.#redemptions.compareAndDelete(docId, current.revision);
			return written.applied ? casDone(true) : CAS_RETRY;
		});
		if (typeof deleted !== "boolean") return this.#releaseClaim(docId, deleted);
		if (deleted && settled.consumed) await this.#decrementGlobal(doc.couponId);
		return deleted;
	}

	/**
	 * Drive a mid-flight redemption to a terminal state so a release can read its
	 * answer instead of guessing.
	 *
	 * Completing it may bump the counter that this release is about to decrement.
	 * That is net zero and it is the point: the alternative is deciding `applied`
	 * from a witness, which is exactly the guess this method exists to remove.
	 *
	 * Losing the takeover to a live completer is not a failure — it means somebody
	 * else is recording the answer, and the re-read below finds it. A document still
	 * `bumping` after that is left to the witness as a last resort, in the
	 * conservative direction: not decrementing leaves the counter HIGH, never low.
	 *
	 * Returns the redemption and whether it consumed a use, or `null` when it is gone.
	 */
	async #settleForRelease(
		docId: string,
		doc: CouponRedemptionDoc,
	): Promise<{ doc: CouponRedemptionDoc; consumed: boolean } | null> {
		const coupon = await this.#coupons.get(doc.couponId);
		if (coupon !== null) {
			try {
				// Through the lease-aware waiter, not straight into the takeover: a release
				// must not overtake a live completer any more than a redemption may. The
				// waiter is bounded by the lease (`bumpWaitMs`), so a live owner's answer is
				// awaited, and a crashed owner's step is taken over once its lease lapses.
				const claim = { docId, doc, replayed: true };
				await this.#awaitOrTakeOver(normalizeCouponDoc(coupon), claim, false);
			} catch (err) {
				if (!isStorageContentionError(err)) throw err;
			}
		}
		const reread = await this.#redemptions.get(docId);
		if (reread === null || reread.redemptionId !== doc.redemptionId) return null;
		const settled = normalizeRedemptionDoc(reread);
		if (settled.state !== "bumping") {
			return { doc: settled, consumed: settled.state === "applied" };
		}
		const live = coupon === null ? null : await this.#coupons.get(doc.couponId);
		return { doc: settled, consumed: live?.lastRedemptionId === settled.redemptionId };
	}

	/**
	 * The redemption a generated id names — the port's `release` handle.
	 *
	 * Ordered on the declared `createdAt` for the plan, not the result (one id names
	 * one redemption): with no `orderBy` the host's `created_at` order is served by
	 * its `idx_plugin_storage_list` index, which reads redemptions oldest first until
	 * the match, so every one in the store for a recent id (issue #652). No index
	 * serves the `createdAt` order (see `releaseByOrder`), so `redemptionId` does.
	 */
	async #findByRedemptionId(
		redemptionId: string,
	): Promise<{ docId: string; doc: CouponRedemptionDoc } | null> {
		const page = await this.#redemptions.query({
			where: { redemptionId },
			orderBy: { createdAt: "asc" },
			limit: 1,
		});
		const first = page.items[0];
		if (first === undefined) return null;
		return { docId: first.id, doc: normalizeRedemptionDoc(first.data) };
	}

	// -- internals: bounded scans ---------------------------------------------

	/**
	 * Page the redemption index under one where clause, collecting every match.
	 *
	 * The host's own cursor drives the paging INSIDE one call, which is safe for the
	 * reason it is not safe across calls: the row it re-reads to seek is a row this
	 * same call just read. Reaching the page budget is a typed
	 * {@link ScanPageLimitError}, never a silently short list.
	 */
	async #scanRedemptions(
		operation: string,
		where: WhereClause,
		orderBy: OrderBy,
	): Promise<{ docId: string; doc: CouponRedemptionDoc }[]> {
		const collected: { docId: string; doc: CouponRedemptionDoc }[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxListPages; page++) {
			const result = await this.#redemptions.query({
				where,
				orderBy,
				limit: LIST_PAGE_SIZE,
				cursor,
			});
			for (const { id, data } of result.items) {
				collected.push({ docId: id, doc: normalizeRedemptionDoc(data) });
			}
			if (!result.hasMore || result.cursor === undefined) return collected;
			cursor = result.cursor;
		}
		throw new ScanPageLimitError(operation, this.#maxListPages, collected.length, "maxListPages");
	}

	/**
	 * Page the `coupons` index newest-first, keeping what `keep` accepts, until
	 * `need` rows are collected — and then DRAINING to the end of the boundary tie
	 * group, because the ordering is on `createdAt` alone and stopping at `need`
	 * would make a page boundary depend on the host's collation for the id.
	 */
	async #scanCoupons(
		operation: string,
		where: WhereClause,
		need: number,
		keep: (doc: CouponDoc) => boolean,
	): Promise<CouponDoc[]> {
		const collected: CouponDoc[] = [];
		let boundary: string | null = null;
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxListPages; page++) {
			const result = await this.#coupons.query({
				where,
				orderBy: { createdAt: "desc" },
				limit: LIST_PAGE_SIZE,
				cursor,
			});
			for (const { data } of result.items) {
				const doc = normalizeCouponDoc(data);
				if (boundary !== null && doc.createdAt !== boundary) return collected;
				if (!keep(doc)) continue;
				collected.push(doc);
				if (boundary === null && collected.length >= need) boundary = doc.createdAt;
			}
			if (!result.hasMore || result.cursor === undefined) return collected;
			cursor = result.cursor;
		}
		throw new ScanPageLimitError(operation, this.#maxListPages, collected.length, "maxListPages");
	}

	#cas<T>(operation: string, step: (attempt: number) => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}

// -- predicates and projections ---------------------------------------------

/** The same drift, seen again: same coupon, same counter, same version, same count. */
function sameDrift(a: CouponUsesObservation, b: CouponUsesObservation): boolean {
	return (
		a.couponId === b.couponId &&
		a.usesCount === b.usesCount &&
		a.liveUses === b.liveUses &&
		a.version === b.version
	);
}

/** What a recorded outcome answers with. A refusal carries no replay flag. */
function answerOf(
	doc: CouponRedemptionDoc,
	outcome: RedemptionOutcome,
	replayed: boolean,
): RedeemResult {
	return outcome.ok
		? { ok: true, redemptionId: doc.redemptionId, replayed }
		: { ok: false, reason: outcome.reason };
}

/**
 * A cap applies only to an IDENTIFIED customer: a guest checkout carries no
 * customer id and degrades to the global cap alone, exactly as the SQL did.
 */
function capInForce(coupon: CouponDoc, doc: CouponRedemptionDoc): number | null {
	return doc.customerId === null ? null : coupon.maxUsesPerCustomer;
}

/** The wait between two reads of a key document somebody else owns. */
const defaultSleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/**
 * The pushed-down half of the list predicate: the cursor's COARSE `createdAt`
 * bound only. The exact position is a disjunction the AND-only filter algebra
 * cannot express, so {@link isAfterCursor} applies it in memory over the rows this
 * bound already narrowed.
 */
function couponListWhere(cursor: { createdAt: string; couponId: string } | null): WhereClause {
	return cursor === null ? {} : { createdAt: { lte: cursor.createdAt } };
}

/** Strictly after the cursor position under `createdAt DESC, couponId DESC`. */
function isAfterCursor(
	doc: CouponDoc,
	cursor: { createdAt: string; couponId: string } | null,
): boolean {
	if (cursor === null) return true;
	if (doc.createdAt > cursor.createdAt) return false;
	if (doc.createdAt < cursor.createdAt) return true;
	return doc.couponId < cursor.couponId;
}

/** `createdAt DESC, couponId DESC` in plain code-unit order — the adapter's total order. */
function byNewestFirst(a: CouponDoc, b: CouponDoc): number {
	return codeUnitDesc(a.createdAt, b.createdAt) || codeUnitDesc(a.couponId, b.couponId);
}
