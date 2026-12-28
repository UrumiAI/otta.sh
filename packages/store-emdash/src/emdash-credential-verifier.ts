/**
 * `CustomerCredentialVerifier` — the magic-link adapter — over two documents: the
 * challenge, and the per-address throttle claim that replaces a real race.
 *
 * Two of the three SQL guards port straight across. The third does not, and that
 * is the whole point of this file.
 *
 * - **Single use.** `SET consumed_at = :now WHERE id = :id AND consumed_at IS NULL`
 *   becomes a compare-and-set on the challenge document guarded on its revision,
 *   with `consumedAt` still absent on the document that revision was read from. A
 *   caller that loses that race re-reads and answers `CONSUMED`, which is exactly
 *   what the SQL's zero-rows-updated meant (ADR-0019 §7.17). It is the LAST
 *   decision of a redeem, taken once the account is resolved, so a redeem that
 *   fails before it has spent nothing (ADR-0049).
 * - **The prune.** `DELETE … WHERE consumed_at IS NOT NULL OR expires_at <= :now`
 *   becomes two bounded paged queries, because the filter algebra has no OR. The
 *   two arms overlap and the deletes deduplicate themselves: a document deleted by
 *   the first arm reports `false` to the second, so the returned count stays the
 *   number of documents actually removed.
 * - **The throttle was a genuine race, and it is retired by construction.** The SQL
 *   counted active challenges for an address and then inserted, in two statements,
 *   with no transaction and **no unique constraint on `login_challenges` at all** —
 *   so N concurrent requests could all read a count below the cap and all insert.
 *   ADR-0019 §7.17 names it and refuses to let it be inherited silently. Here the
 *   window is a **claim document**: `login_challenge_claims/{emailLower}` holds the
 *   set of slots currently taken, and a request is admitted only by a compare-and-set
 *   that adds its own slot to the value it counted. Of N concurrent requests exactly
 *   one wins each revision, so the cap is exact rather than approximate, and the
 *   losers recount against what the winner wrote.
 *
 * **Every residual resolves toward over-refusal** (ADR-0019's cross-cutting rule
 * (c)). A slot is taken BEFORE the challenge document is written and released AFTER
 * the consume commits, so a crash on either seam leaves a slot held for a challenge
 * that cannot be redeemed — a request refused that could have been admitted, never
 * an extra one admitted. Every such slot lapses on its own at the challenge's
 * expiry, which is what makes the residue self-healing: the window a slot can hold
 * is bounded by the challenge TTL, and no sweeper is required.
 *
 * **The window is the injected clock's**, never `Date.now()`: expiry is computed
 * from `clock.now()` and compared against it, so a test crosses the window by
 * advancing the clock and the throttle is deterministic rather than wall-timed.
 */
import {
	DuplicateCustomerEmailError,
	type Clock,
	type CustomerCredentialVerifier,
	type CustomerId,
	type CustomerStore,
	type Email,
	type IdGen,
	type IssueChallengeResult,
	type PruneChallengesOptions,
	type VerifyChallengeResult,
} from "@urumi.ai/otta-domain";
import {
	CAS_RETRY,
	casDone,
	isStorageContentionError,
	withCasRetry,
	type CasRetryOptions,
	type CasStep,
} from "./cas-retry.js";
import { collectionOf } from "./collection-of.js";
import { ChallengeIdCollisionError, isEmailRegistrationInFlightError } from "./identity-errors.js";
import { ScanPageLimitError } from "./errors.js";
import {
	consumedFor,
	foldEmail,
	liveSlots,
	LOGIN_CHALLENGE_CLAIMS_COLLECTION,
	LOGIN_CHALLENGES_COLLECTION,
	normalizeChallengeDoc,
	normalizeThrottleDoc,
	type ChallengeDoc,
	type ChallengeSlot,
	type ChallengeThrottleDoc,
} from "./identity-documents.js";
import { hashToken, tokenHashEquals } from "./token-hash.js";
import type { StorageAccess, StorageCollection, WhereClause } from "./storage-access.js";

/** Default magic-link lifetime, as the SQL adapter's default is. */
export const DEFAULT_CHALLENGE_TTL_MS = 15 * 60 * 1000;

/** Default per-address cap on live challenges, as the SQL adapter's default is. */
export const DEFAULT_MAX_ACTIVE_CHALLENGES = 3;

/**
 * How long a redeem waits for a peer's account write, and how often it looks: three
 * seconds in all (#647, ADR-0049).
 *
 * The wait is for the PEER's write to land, so it is bounded by time, not by how
 * fast this redeem can re-read. It is also bounded in reads, because Workers Free
 * allows 50 queries per invocation: one document after each wait, and the whole
 * address lookup only after the last. Running out costs the shopper a
 * second click, never the link, so the bound is how long a page may take to answer
 * and not how slow a write may be.
 */
const ACCOUNT_WAITS_MS: readonly number[] = [50, 100, 200, 400, 750, 1500];

/** The host clamps `limit` at 100, so a page larger than that is not askable. */
const PRUNE_PAGE_SIZE = 100;

/**
 * Page ceiling for one arm of the prune. Reaching it is a typed
 * {@link ScanPageLimitError} rather than a silently partial prune — and the prune
 * is a scheduled sweep, so the honest answer to "more than this is due" is to say
 * so and be run again with a bigger budget.
 */
const MAX_PRUNE_PAGES = 1000;

export interface EmdashCredentialVerifierOptions {
	/** The collections the descriptor declared (`IDENTITY_COLLECTIONS`). */
	storage: StorageAccess;
	/** The store a redeem of a valid link get-or-creates the customer in. */
	customerStore: CustomerStore;
	/** Mints challenge ids and the emailed token. */
	idGen: IdGen;
	/** Defines the window: every expiry is computed from and compared to this. */
	clock: Clock;
	/** Challenge lifetime. Defaults to {@link DEFAULT_CHALLENGE_TTL_MS}. */
	ttlMs?: number;
	/** Per-address cap. Defaults to {@link DEFAULT_MAX_ACTIVE_CHALLENGES}. */
	maxActiveChallenges?: number;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling per prune arm. Default 1000. */
	maxPrunePages?: number;
}

/** What one consume attempt decided. `admitted` carries what the release needs. */
type ConsumeOutcome =
	| { readonly kind: "invalid" }
	| { readonly kind: "consumed" }
	| { readonly kind: "expired" }
	| {
			readonly kind: "admitted";
			readonly customerId: CustomerId;
			readonly emailLower: string;
	  };

/** Structural test for the domain's duplicate-email failure — survives a bridge. */
function isDuplicateEmailError(err: unknown): boolean {
	return (
		err instanceof DuplicateCustomerEmailError ||
		(typeof err === "object" &&
			err !== null &&
			(err as { name?: unknown }).name === "DuplicateCustomerEmailError")
	);
}

export class EmdashCredentialVerifier implements CustomerCredentialVerifier {
	readonly #challenges: StorageCollection<ChallengeDoc>;
	readonly #throttle: StorageCollection<ChallengeThrottleDoc>;
	readonly #customerStore: CustomerStore;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #ttlMs: number;
	readonly #maxActive: number;
	readonly #retry: CasRetryOptions;
	readonly #maxPrunePages: number;

	constructor(options: EmdashCredentialVerifierOptions) {
		this.#challenges = collectionOf<ChallengeDoc>(options.storage, LOGIN_CHALLENGES_COLLECTION);
		this.#throttle = collectionOf<ChallengeThrottleDoc>(
			options.storage,
			LOGIN_CHALLENGE_CLAIMS_COLLECTION,
		);
		this.#customerStore = options.customerStore;
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#ttlMs = options.ttlMs ?? DEFAULT_CHALLENGE_TTL_MS;
		this.#maxActive = options.maxActiveChallenges ?? DEFAULT_MAX_ACTIVE_CHALLENGES;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
		this.#maxPrunePages = options.maxPrunePages ?? MAX_PRUNE_PAGES;
	}

	/**
	 * Take a throttle slot, then write the challenge the slot names.
	 *
	 * The ORDER is the guarantee. The slot is what the cap is counted from, so
	 * taking it first means a challenge can never exist outside the window that
	 * bounds it; the reverse order would admit one over the cap for as long as the
	 * write took. A crash in between leaves a slot naming a challenge that was never
	 * written — a refusal this call could have admitted, lapsing by itself at the
	 * expiry the slot carries.
	 *
	 * A refusal returns `THROTTLED` and writes nothing at all: the caller's HTTP
	 * response is identical either way (the port's own note — throttling must not
	 * become an enumeration oracle), and the expired slots this refusal counted past
	 * are dropped by the next admission rather than by a write on the refused path.
	 */
	async issueChallenge(email: Email): Promise<IssueChallengeResult> {
		const now = this.#clock.now();
		const nowIso = now.toISOString();
		const emailLower = foldEmail(email);
		const challengeId = this.#idGen.newId();
		const token = this.#idGen.newId();
		const expiresAt = new Date(now.getTime() + this.#ttlMs).toISOString();

		const admitted = await this.#admit(emailLower, { challengeId, expiresAt }, nowIso);
		if (!admitted) return { ok: false, reason: "THROTTLED" };

		try {
			const doc: ChallengeDoc = {
				challengeId,
				email,
				emailLower,
				tokenHash: await hashToken(token),
				createdAt: nowIso,
				expiresAt,
				consumedAt: null,
				consumed: consumedFor(null),
			};
			// Create-if-absent: a document already under this id is an id-source
			// collision, not a race to retry. It is loud, and the slot goes back —
			// overwriting the existing challenge would invalidate a link somebody holds.
			const written = await this.#challenges.compareAndSet(challengeId, null, doc);
			if (!written.applied) throw new ChallengeIdCollisionError(challengeId);
		} catch (err) {
			// The challenge was not written, so the slot it named must not stay held.
			await this.#releaseSlot(emailLower, challengeId);
			throw err;
		}
		return { ok: true, challengeId, token };
	}

	/**
	 * Prove the link, resolve the customer, consume the link, then free its slot.
	 *
	 * The ORDER is the guarantee (ADR-0049). Resolving the customer can fail or run
	 * out of time — it writes an account, or waits for a peer that is writing it — and
	 * the consume cannot be undone. So the consume comes last: a redeem that could not
	 * resolve the account leaves the link as it found it, and "try again" is true.
	 * What it can leave is an account with no session, which the next redeem of any
	 * link to that address resolves to.
	 *
	 * Single use does not depend on that order. The consume is still the only way to
	 * `ok: true`, and it is guarded on the revision the token was checked at, so of any
	 * number of redeems of one link exactly one gets a customer back.
	 *
	 * The slot is released only AFTER the consume has committed — the same
	 * un-embed-then-release ordering every claim in this package uses. Releasing
	 * first would open a window in which the cap was one wider than the set of
	 * redeemable challenges.
	 */
	async verifyChallenge(challengeId: string, token: string): Promise<VerifyChallengeResult> {
		const providedHash = await hashToken(token);
		let customerId: CustomerId | undefined;
		const outcome = await this.#cas<ConsumeOutcome>("verifyChallenge", async () => {
			const current = await this.#challenges.getVersioned(challengeId);
			if (current === null) return casDone<ConsumeOutcome>({ kind: "invalid" });
			const doc = normalizeChallengeDoc(current.value);
			// Constant-time, because this comparison is the whole of the secret: a
			// challenge id is in a URL, and only the token proves the inbox.
			if (!tokenHashEquals(providedHash, doc.tokenHash)) {
				return casDone<ConsumeOutcome>({ kind: "invalid" });
			}
			if (doc.consumedAt !== null) return casDone<ConsumeOutcome>({ kind: "consumed" });
			if (this.#hasExpired(doc)) return casDone<ConsumeOutcome>({ kind: "expired" });
			customerId ??= await this.#resolveCustomer(doc.email);
			// Asked again, because the wait may have outlasted the link: a link is never
			// consumed after its expiry.
			if (this.#hasExpired(doc)) return casDone<ConsumeOutcome>({ kind: "expired" });
			const consumedAt = this.#clock.now().toISOString();
			const written = await this.#challenges.compareAndSet(challengeId, current.revision, {
				...doc,
				consumedAt,
				consumed: consumedFor(consumedAt),
			});
			// A lost race here is a peer that consumed it: the next attempt reads the
			// consumed document and answers `CONSUMED`, which is what the SQL's
			// zero-rows-updated meant.
			return written.applied
				? casDone<ConsumeOutcome>({
						kind: "admitted",
						customerId,
						emailLower: doc.emailLower,
					})
				: CAS_RETRY;
		});

		if (outcome.kind === "invalid") return { ok: false, reason: "INVALID" };
		if (outcome.kind === "consumed") return { ok: false, reason: "CONSUMED" };
		if (outcome.kind === "expired") return { ok: false, reason: "EXPIRED" };
		await this.#releaseSlot(outcome.emailLower, challengeId);
		return { ok: true, customerId: outcome.customerId };
	}

	#hasExpired(doc: ChallengeDoc): boolean {
		return doc.expiresAt <= this.#clock.now().toISOString();
	}

	/**
	 * Delete consumed and expired challenges — the OR the filter algebra cannot
	 * express, as two bounded arms whose overlap the deletes deduplicate.
	 *
	 * Each arm re-queries from the start after deleting a page rather than paging
	 * with a cursor over a collection it is emptying, which is what keeps a
	 * concurrently shifting page from stepping over a due document.
	 *
	 * The throttle slots those challenges held are NOT touched here. A slot carries
	 * its own expiry and lapses on the next admission, so a prune that also swept
	 * slots would buy nothing except a second write and a race with a live
	 * admission.
	 */
	async pruneChallenges(now: string, options: PruneChallengesOptions = {}): Promise<number> {
		// `shouldContinue` is asked before every read and every delete; once it says
		// no, both arms stop — what is left is still prunable next time.
		let stopped = false;
		const mayContinue = (): boolean => {
			if (!stopped && options.shouldContinue !== undefined && !options.shouldContinue()) {
				stopped = true;
			}
			return !stopped;
		};
		let removed = 0;
		removed += await this.#pruneArm("pruneConsumedChallenges", "consumed", "yes", mayContinue);
		removed += await this.#pruneArm(
			"pruneExpiredChallenges",
			"expiresAt",
			{ lte: now },
			mayContinue,
		);
		return removed;
	}

	/**
	 * Delete the challenges whose `field` matches `operand`, a page at a time.
	 *
	 * Each page orders on `field` (#789). Left to the host's default `created_at`
	 * order, SQLite and D1 serve the equality arm (`consumed`) by walking the host's
	 * list index over every challenge instead of searching the index.
	 *
	 * The trade-off, on the `consumed` arm: each page re-queries from the start (the
	 * page before it was deleted), and a sorted page reads and sorts the WHOLE
	 * remaining backlog (the host's null-rank sort cannot stop early). A backlog of B
	 * consumed challenges therefore costs B rows when it fits in one page, and about
	 * B²/200 over its ceil(B/100) pages when it does not. The linear shape, the
	 * unsorted `created_at` walk with a cursor, reads every challenge in the
	 * collection once, live and unexpired ones included, on every prune. The prune
	 * runs on the cron, so the backlog between two runs is normally under a page,
	 * where the sorted read is the cheaper; a backlog past a page costs the square,
	 * and `maxPrunePages` bounds it.
	 */
	async #pruneArm(
		operation: string,
		field: string,
		operand: WhereClause[string],
		mayContinue: () => boolean,
	): Promise<number> {
		let removed = 0;
		const where: WhereClause = { [field]: operand };
		for (let page = 0; page < this.#maxPrunePages; page++) {
			if (!mayContinue()) return removed;
			const result = await this.#challenges.query({
				where,
				orderBy: { [field]: "asc" },
				limit: PRUNE_PAGE_SIZE,
			});
			if (result.items.length === 0) return removed;
			for (const { id } of result.items) {
				if (!mayContinue()) return removed;
				if (await this.#challenges.delete(id)) removed++;
			}
		}
		throw new ScanPageLimitError(operation, this.#maxPrunePages, removed, "maxPrunePages");
	}

	/**
	 * Add a slot to the window, or refuse — the compare-and-set that makes the cap
	 * exact.
	 *
	 * The count is taken from the SAME document value the write is guarded on, so a
	 * peer that took the last slot invalidates this decision instead of racing it.
	 * Expired slots are dropped in the value that is written, which is the only
	 * place the window is ever pruned.
	 */
	async #admit(emailLower: string, slot: ChallengeSlot, nowIso: string): Promise<boolean> {
		return this.#cas<boolean>("issueChallenge.admit", async () => {
			const current = await this.#throttle.getVersioned(emailLower);
			const empty: ChallengeThrottleDoc = { emailLower, slots: [] };
			const doc = current === null ? empty : normalizeThrottleDoc(current.value);
			const live = liveSlots(doc, nowIso);
			if (live.length >= this.#maxActive) return casDone(false);
			const written = await this.#throttle.compareAndSet(emailLower, current?.revision ?? null, {
				emailLower,
				slots: [...live, slot],
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/**
	 * Give a slot back. Idempotent: a slot that is already gone is not an error, and
	 * a slot belonging to another challenge is never removed.
	 *
	 * **This is the one place a `StorageContentionError` is deliberately not
	 * propagated, and the reason is the direction of the residual.** A release runs
	 * only AFTER the write it compensates for has already been decided — the
	 * challenge was consumed, or it was never written. Raising here would turn a
	 * login that has already succeeded into an error the user cannot retry (the
	 * challenge is spent, so the replay answers `CONSUMED`), in exchange for freeing
	 * a slot a moment earlier. Not raising leaves the slot held until its own expiry,
	 * which refuses a request that could have been admitted and expires by itself —
	 * over-refusal, bounded by the challenge TTL, which is the direction ADR-0019's
	 * rule (c) requires. Every other contention failure in this package propagates.
	 */
	async #releaseSlot(emailLower: string, challengeId: string): Promise<void> {
		try {
			await this.#cas<void>("releaseChallengeSlot", async () => {
				const current = await this.#throttle.getVersioned(emailLower);
				if (current === null) return casDone(undefined);
				const doc = normalizeThrottleDoc(current.value);
				if (!doc.slots.some((slot) => slot.challengeId === challengeId)) {
					return casDone(undefined);
				}
				const remaining = doc.slots.filter((slot) => slot.challengeId !== challengeId);
				// The document exists only while a slot is held, so an empty window leaves
				// no litter behind.
				const written =
					remaining.length === 0
						? await this.#throttle.compareAndDelete(emailLower, current.revision)
						: await this.#throttle.compareAndSet(emailLower, current.revision, {
								emailLower,
								slots: remaining,
							});
				return written.applied ? casDone(undefined) : CAS_RETRY;
			});
		} catch (err) {
			if (!isStorageContentionError(err)) throw err;
		}
	}

	/**
	 * Get-or-create the account behind a proven address, waiting for a peer that is
	 * already creating it.
	 *
	 * The duplicate a concurrent registration raises can arrive BEFORE the winner's
	 * account document is readable: the email claim refuses a second registration from
	 * the moment it is taken, which is a moment before the account behind it exists
	 * (the claim's abandon window, `emdash-customer-store.ts`). That refusal names the
	 * account being written, so the wait looks for that one document, one read at a
	 * time, on the {@link ACCOUNT_WAITS_MS} schedule.
	 *
	 * The last attempt starts over from the address, because the account waited for may
	 * never come: a peer that failed gave the address back, and one that was overtaken
	 * left it to another account. Only then is the wait reported as run out — as the
	 * typed, retryable contention failure, never as a duplicate.
	 */
	async #resolveCustomer(email: Email): Promise<CustomerId> {
		let pending: CustomerId | undefined;
		return withCasRetry<CustomerId>(
			"verifyChallenge.resolveCustomer",
			async (attempt) => {
				if (pending !== undefined && attempt <= ACCOUNT_WAITS_MS.length) {
					const landed = await this.#customerStore.get(pending);
					// The address is checked, as the full lookup checks it: this id came from a
					// claim, and only an account that HOLDS the address may be signed in to.
					return landed !== null && foldEmail(landed.email) === foldEmail(email)
						? casDone(landed.id)
						: CAS_RETRY;
				}
				const existing = await this.#customerStore.getByEmail(email);
				if (existing !== null) return casDone(existing.id);
				try {
					return casDone((await this.#customerStore.create({ email })).id);
				} catch (err) {
					if (!isDuplicateEmailError(err)) throw err;
					if (isEmailRegistrationInFlightError(err)) {
						pending = err.pendingCustomerId;
						return CAS_RETRY;
					}
					const raced = await this.#customerStore.getByEmail(email);
					return raced === null ? CAS_RETRY : casDone(raced.id);
				}
			},
			{ ...this.#retry, waitsMs: ACCOUNT_WAITS_MS },
		);
	}

	#cas<T>(operation: string, step: () => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}
