/**
 * `SessionStore` over one document per session, keyed by the HASH of its token.
 *
 * The SQL's guard was `WHERE token_hash = :hash AND revoked_at IS NULL AND
 * expires_at > :now`, over a table with a UNIQUE `token_hash`. Here the hash IS
 * the document id, so the lookup is a single read and the uniqueness is the
 * storage table's primary key; the other two clauses are field reads on the
 * document that read returned (ADR-0019 §7.17).
 *
 * **No plaintext token is stored, logged or returned twice.** `create` mints an
 * opaque token, hands it back once, and persists only `hashToken(token)`. A
 * session is therefore reachable by exactly two routes: the hash of a token
 * somebody holds, or the `customerId` index the port's own history read requires.
 * Nothing else can enumerate it, and the history rows carry a separate `sessionId`
 * precisely so an admin surface can name a session without holding anything that
 * could be presented as one.
 *
 * The revoke is a compare-and-set guarded on `revokedAt` still being absent, which
 * is the exact scope of the SQL's `SET revoked_at = :now WHERE token_hash = :hash
 * AND revoked_at IS NULL` — including its idempotence: a second revoke, or a revoke
 * of a token that was never issued, writes nothing and raises nothing.
 *
 * Bulk revoke (`revokeAllForCustomer`) writes ONE watermark document per customer
 * and bumps its generation. Sessions minted afterwards carry the new generation;
 * older ones fail `validate` unless they are the excepted token. That is one
 * compare-and-set, not a per-session loop, so a customer with many sessions stays
 * inside Workers Free's query budget (ADR-0019: no multi-row update).
 */
import type {
	Clock,
	CustomerId,
	IdGen,
	RevokeAllForCustomerOptions,
	Session,
	SessionStore,
	SessionSummary,
} from "@urumi.ai/otta-domain";
import {
	CAS_RETRY,
	casDone,
	withCasRetry,
	type CasRetryOptions,
	type CasStep,
} from "./cas-retry.js";
import { collectionOf } from "./collection-of.js";
import { ScanPageLimitError } from "./errors.js";
import {
	isLiveSession,
	normalizeSessionDoc,
	normalizeSessionRevocationDoc,
	revokedAtForSummary,
	SESSION_REVOCATIONS_COLLECTION,
	SESSIONS_COLLECTION,
	sessionHonoursRevocation,
	sortSessionHistory,
	toSessionSummary,
	type SessionDoc,
	type SessionRevocationDoc,
} from "./identity-documents.js";
import { hashToken } from "./token-hash.js";
import type { StorageAccess, StorageCollection } from "./storage-access.js";

/** Default session lifetime — long-lived, as the SQL adapter's default is. */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The host clamps `limit` at 100, so a page larger than that is not askable. */
const HISTORY_PAGE_SIZE = 100;

/**
 * Page ceiling for the per-customer history read. Reaching it is a typed
 * {@link ScanPageLimitError} rather than a silently short history — a truncated
 * audit list is worse than a loud refusal, because it reads as "no such session".
 */
const MAX_HISTORY_PAGES = 100;

export interface EmdashSessionStoreOptions {
	/** The collections the descriptor declared (`IDENTITY_COLLECTIONS`). */
	storage: StorageAccess;
	/** Mints the opaque token and the session's own id. */
	idGen: IdGen;
	/** Stamps `createdAt`, computes the expiry, and answers `validate`. */
	clock: Clock;
	/** Session lifetime. Defaults to {@link DEFAULT_SESSION_TTL_MS}. */
	ttlMs?: number;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling for the per-customer history read. Default 100. */
	maxHistoryPages?: number;
}

export class EmdashSessionStore implements SessionStore {
	readonly #sessions: StorageCollection<SessionDoc>;
	readonly #revocations: StorageCollection<SessionRevocationDoc>;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #ttlMs: number;
	readonly #retry: CasRetryOptions;
	readonly #maxHistoryPages: number;

	constructor(options: EmdashSessionStoreOptions) {
		this.#sessions = collectionOf<SessionDoc>(options.storage, SESSIONS_COLLECTION);
		this.#revocations = collectionOf<SessionRevocationDoc>(
			options.storage,
			SESSION_REVOCATIONS_COLLECTION,
		);
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
		this.#maxHistoryPages = options.maxHistoryPages ?? MAX_HISTORY_PAGES;
	}

	/**
	 * Mint a session. The document is written create-if-absent under the token's
	 * hash, which is the UNIQUE constraint the SQL had: a hash that is somehow
	 * already taken refuses rather than overwriting a live session belonging to
	 * somebody else, and the caller sees the retry budget's typed failure rather
	 * than a silently stolen token.
	 */
	async create(customerId: CustomerId): Promise<Session> {
		const token = this.#idGen.newId();
		const now = this.#clock.now();
		const expiresAt = new Date(now.getTime() + this.#ttlMs).toISOString();
		const revocation = await this.#readRevocation(customerId);
		const doc: SessionDoc = {
			sessionId: this.#idGen.newId(),
			customerId,
			createdAt: now.toISOString(),
			expiresAt,
			revokedAt: null,
			generation: revocation?.generation ?? 0,
		};
		const id = await hashToken(token);
		await this.#cas<void>("createSession", async () => {
			const written = await this.#sessions.compareAndSet(id, null, doc);
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
		return { token, expiresAt };
	}

	/** The sole authority on liveness: unknown, revoked and expired are all `null`. */
	async validate(token: string): Promise<CustomerId | null> {
		const id = await hashToken(token);
		const doc = await this.#sessions.get(id);
		if (doc === null) return null;
		const session = normalizeSessionDoc(doc);
		if (!isLiveSession(session, this.#clock.now().toISOString())) return null;
		const revocation = await this.#readRevocation(session.customerId);
		return sessionHonoursRevocation(session, id, revocation)
			? (session.customerId as CustomerId)
			: null;
	}

	/** Idempotent by the guard, exactly as the SQL's `WHERE revoked_at IS NULL` was. */
	async revoke(token: string): Promise<void> {
		const id = await hashToken(token);
		await this.#cas<void>("revokeSession", async () => {
			const current = await this.#sessions.getVersioned(id);
			if (current === null) return casDone(undefined);
			const session = normalizeSessionDoc(current.value);
			if (session.revokedAt !== null) return casDone(undefined);
			const written = await this.#sessions.compareAndSet(id, current.revision, {
				...session,
				revokedAt: this.#clock.now().toISOString(),
			});
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
	}

	/**
	 * End every live session of one customer by bumping that customer's
	 * generation. One watermark write, plus a bounded history read to count how
	 * many live sessions the bump ends — never a write per session.
	 */
	async revokeAllForCustomer(
		customerId: CustomerId,
		options?: RevokeAllForCustomerOptions,
	): Promise<number> {
		const exceptToken = options?.exceptToken;
		const exceptHash =
			exceptToken !== undefined && exceptToken.length > 0 ? await hashToken(exceptToken) : null;
		const listed = await this.#listSessionDocs(customerId);
		const current = await this.#readRevocation(customerId);
		const nowIso = this.#clock.now().toISOString();
		let excepted: string | null = null;
		if (exceptHash !== null) {
			const match = listed.find((row) => row.id === exceptHash);
			if (
				match !== undefined &&
				isLiveSession(match.doc, nowIso) &&
				sessionHonoursRevocation(match.doc, match.id, current)
			) {
				excepted = exceptHash;
			}
		}
		let revoked = 0;
		for (const row of listed) {
			if (!isLiveSession(row.doc, nowIso)) continue;
			if (!sessionHonoursRevocation(row.doc, row.id, current)) continue;
			if (excepted !== null && row.id === excepted) continue;
			revoked += 1;
		}
		await this.#cas<void>("revokeAllForCustomer", async () => {
			const versioned = await this.#revocations.getVersioned(customerId);
			const previous = versioned === null ? null : normalizeSessionRevocationDoc(versioned.value);
			const next: SessionRevocationDoc = {
				customerId,
				generation: (previous?.generation ?? 0) + 1,
				revokedAt: nowIso,
				exceptTokenHash: excepted,
			};
			const written = await this.#revocations.compareAndSet(
				customerId,
				versioned === null ? null : versioned.revision,
				next,
			);
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
		return revoked;
	}

	/**
	 * The token-free history, newest-first, including expired and revoked sessions.
	 *
	 * The filter is the declared `customerId` index; the `createdAt DESC, id DESC`
	 * ordering is applied in code after a bounded paged read, because the pair has
	 * to be sorted together and a session id's own sort order is meaningless to a
	 * reader. The pages order on `customerId` itself (#789): left to the host's
	 * default `created_at` order, the read walks the host's list index over every
	 * session in the store instead of searching the index. Nothing selected here is derived from the document id — the summary is
	 * built from the four metadata fields and the separate `sessionId`, so no
	 * credential material has a path onto an admin surface even by accident.
	 */
	async listForCustomer(customerId: CustomerId): Promise<SessionSummary[]> {
		const listed = await this.#listSessionDocs(customerId);
		const revocation = await this.#readRevocation(customerId);
		return sortSessionHistory(listed.map((row) => row.doc)).map((doc) => {
			const row = listed.find((entry) => entry.doc.sessionId === doc.sessionId);
			const summary = toSessionSummary(doc);
			return {
				...summary,
				revokedAt: revokedAtForSummary(doc, row?.id ?? "", revocation),
			};
		});
	}

	async #readRevocation(customerId: string): Promise<SessionRevocationDoc | null> {
		const doc = await this.#revocations.get(customerId);
		return doc === null ? null : normalizeSessionRevocationDoc(doc);
	}

	async #listSessionDocs(customerId: CustomerId): Promise<Array<{ id: string; doc: SessionDoc }>> {
		const rows: Array<{ id: string; doc: SessionDoc }> = [];
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxHistoryPages; page++) {
			const result = await this.#sessions.query({
				where: { customerId },
				orderBy: { customerId: "asc" },
				limit: HISTORY_PAGE_SIZE,
				cursor,
			});
			for (const { id, data } of result.items) {
				rows.push({ id, doc: normalizeSessionDoc(data) });
			}
			if (!result.hasMore || result.cursor === undefined) return rows;
			cursor = result.cursor;
		}
		throw new ScanPageLimitError(
			"listSessionsForCustomer",
			this.#maxHistoryPages,
			rows.length,
			"maxHistoryPages",
		);
	}

	#cas<T>(operation: string, step: () => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}
