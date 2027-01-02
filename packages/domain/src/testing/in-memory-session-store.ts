import type { CustomerId } from "../money/ids.js";
import type { Clock } from "../ports/clock.js";
import type { IdGen } from "../ports/id-gen.js";
import type {
	RevokeAllForCustomerOptions,
	Session,
	SessionStore,
	SessionSummary,
} from "../ports/session-store.js";

interface StoredSession {
	id: string;
	token: string;
	customerId: CustomerId;
	createdAt: string;
	expiresAt: string;
	revokedAt: string | null;
	generation: number;
}

interface CustomerRevocation {
	generation: number;
	revokedAt: string;
	exceptToken: string | null;
}

/** Descending code-unit string comparison (`>` first) — mirrors the SQL
 *  `ORDER BY ... DESC` byte ordering (never `localeCompare`), matching the
 *  admin-list fake's convention. */
function codeUnitDesc(a: string, b: string): number {
	return a > b ? -1 : a < b ? 1 : 0;
}

/** Default session lifetime — long-lived so magic-link isn't needed every visit
 *  (§4 consequences). */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * IO-free `SessionStore` fake — the first adapter to pass `sessionContract`.
 * Models the real adapter: opaque tokens (the fake stores them directly; the DB
 * adapter stores only a hash), expiry checked against the injected clock, and
 * revoked/expired tokens rejected by `validate`.
 */
export class InMemorySessionStore implements SessionStore {
	#idGen: IdGen;
	#clock: Clock;
	#ttlMs: number;
	#byToken = new Map<string, StoredSession>();
	#revocations = new Map<CustomerId, CustomerRevocation>();

	constructor(options: { idGen: IdGen; clock: Clock; ttlMs?: number }) {
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
	}

	async create(customerId: CustomerId): Promise<Session> {
		const token = this.#idGen.newId();
		const now = this.#clock.now();
		const expiresAt = new Date(now.getTime() + this.#ttlMs).toISOString();
		this.#byToken.set(token, {
			id: this.#idGen.newId(),
			token,
			customerId,
			createdAt: now.toISOString(),
			expiresAt,
			revokedAt: null,
			generation: this.#revocations.get(customerId)?.generation ?? 0,
		});
		return { token, expiresAt };
	}

	async validate(token: string): Promise<CustomerId | null> {
		const s = this.#byToken.get(token);
		if (s === undefined || !this.#isLive(s)) return null;
		return s.customerId;
	}

	async revoke(token: string): Promise<void> {
		const s = this.#byToken.get(token);
		if (s !== undefined && s.revokedAt === null) s.revokedAt = this.#clock.now().toISOString();
	}

	async revokeAllForCustomer(
		customerId: CustomerId,
		options?: RevokeAllForCustomerOptions,
	): Promise<number> {
		const exceptToken = options?.exceptToken;
		const except =
			exceptToken !== undefined && this.#byToken.get(exceptToken)?.customerId === customerId
				? exceptToken
				: null;
		let revoked = 0;
		for (const session of this.#byToken.values()) {
			if (session.customerId !== customerId) continue;
			if (!this.#isLive(session)) continue;
			if (except !== null && session.token === except) continue;
			revoked += 1;
		}
		const previous = this.#revocations.get(customerId);
		this.#revocations.set(customerId, {
			generation: (previous?.generation ?? 0) + 1,
			revokedAt: this.#clock.now().toISOString(),
			exceptToken: except,
		});
		return revoked;
	}

	async listForCustomer(customerId: CustomerId): Promise<SessionSummary[]> {
		// Token-free history, newest-first (`createdAt DESC, id DESC`) — the
		// mapped summary NEVER carries the token (mirrors the SQL adapter never
		// selecting token_hash).
		return [...this.#byToken.values()]
			.filter((s) => s.customerId === customerId)
			.toSorted((a, b) =>
				a.createdAt === b.createdAt
					? codeUnitDesc(a.id, b.id)
					: codeUnitDesc(a.createdAt, b.createdAt),
			)
			.map((s) => ({
				id: s.id,
				createdAt: s.createdAt,
				expiresAt: s.expiresAt,
				revokedAt: this.#summaryRevokedAt(s),
			}));
	}

	#isLive(session: StoredSession): boolean {
		if (session.revokedAt !== null) return false;
		if (session.expiresAt <= this.#clock.now().toISOString()) return false;
		const revocation = this.#revocations.get(session.customerId);
		if (revocation === undefined) return true;
		if (session.generation === revocation.generation) return true;
		return revocation.exceptToken !== null && session.token === revocation.exceptToken;
	}

	#summaryRevokedAt(session: StoredSession): string | null {
		if (session.revokedAt !== null) return session.revokedAt;
		const revocation = this.#revocations.get(session.customerId);
		if (revocation === undefined) return null;
		if (session.generation === revocation.generation) return null;
		if (revocation.exceptToken !== null && session.token === revocation.exceptToken) return null;
		return revocation.revokedAt;
	}
}
