/**
 * `EntitlementStore` over one document per grant, with a pointer document per
 * authorization scope.
 *
 * The SQL was two statements: an `INSERT … ON CONFLICT (grant_idempotency_key)
 * DO NOTHING` followed by a read of that key, and a `SELECT` whose predicate is
 * `state = 'active' AND sku = ? AND (order_id = ?)? AND (lower(buyer_ref) = ?)?`
 * served by two composite indices. Here the key IS the document id, so grant-once
 * is the storage table's primary key; and the predicate becomes a query on the
 * scope's declared field (`orderId` or `buyerRefLower`) with the sku and the state
 * checked in code, with a keyed pointer in front of it on the single-scope shapes
 * the storefront actually takes. Not a conjunction over the four declared fields:
 * they are four lone indexes, and with no statistics SQLite and D1 take the one
 * created last, `state`, which is every active grant in the store (#789).
 *
 * **Grant is two writes, and the order is the guarantee.** The grant document is
 * recorded first, because it carries the whole intent; the scope pointers are
 * written after it and are derived from it. A crash in between therefore leaves a
 * grant with no pointer, which under-serves nothing: the pointer is a cache, and
 * `check` falls through to the indexed query (ADR-0019's cross-cutting rule (b)),
 * answers correctly, and writes the pointer back. The reverse order would leave a
 * pointer naming a grant that does not exist — a dangling authorization a later
 * read would have to disbelieve.
 *
 * **Two scopes, so two pointers.** A grant carries both an order id and a buyer
 * reference, and `check` may arrive on either axis, so a grant points both
 * `order:{orderId}:{sku}` and `buyer:{foldedBuyerRef}:{sku}` at itself. Each is
 * create-if-absent: of N grants for one scope with DIFFERENT keys, the pointer
 * names whichever grant committed its pointer first, and that choice is not
 * load-bearing — a pointer whose grant is not active is ignored and re-pointed from
 * the query, so authorization is decided by the SET of grants rather than by which
 * one the cache happens to name.
 *
 * **The both-scopes shape skips the cache.** The port's third shape ANDs an order
 * id and a buyer reference (the operator-authenticated read), and that conjunction
 * is not a scope with a pointer of its own — a third key space for a read no hot
 * path takes. It goes straight to the indexed query, which is one read either way.
 *
 * **Revocation needs no pointer maintenance.** `revokeByOrder` flips each of the
 * order's grants to `revoked` and touches no pointer: every pointer is re-validated
 * against the grant it names on the read that uses it, so a pointer left on a
 * revoked grant falls through to the indexed query and is re-pointed (or refused)
 * there. A grant is one document, so each flip is one compare-and-set and there is
 * no partial state to heal: a crash mid-way leaves some grants revoked and the rest
 * active, and the replay — which is the same call — finishes the rest.
 */
import type {
	Clock,
	Entitlement,
	EntitlementCheckOptions,
	EntitlementQuery,
	EntitlementStore,
	GrantEntitlementInput,
	IdGen,
	OrderId,
} from "@urumi.ai/otta-domain";
import {
	CAS_RETRY,
	casDone,
	withCasRetry,
	type CasRetryOptions,
	type CasStep,
} from "./cas-retry.js";
import { collectionOf } from "./collection-of.js";
import {
	ENTITLEMENT_LOOKUPS_COLLECTION,
	ENTITLEMENTS_COLLECTION,
	entitlementLookupId,
	isActiveGrant,
	normalizeEntitlementDoc,
	toEntitlement,
	type EntitlementDoc,
	type EntitlementLookupDoc,
	type EntitlementScopeKind,
	type StoredEntitlementDoc,
} from "./entitlement-documents.js";
import { EntitlementScopeRequiredError } from "./entitlement-errors.js";
import { ScanPageLimitError } from "./errors.js";
import { foldBuyerRef } from "./order-documents.js";
import type { StorageAccess, StorageCollection, WhereClause } from "./storage-access.js";
import { spellingsOf } from "./well-formed-storage.js";

/** One page of `check`'s scope scan. The host clamps `limit` at 100. */
const MATCH_PAGE_SIZE = 100;

/**
 * Page ceiling for `check`'s scope scan: 10,000 grants on one order or one buyer.
 * Reaching it is a typed {@link ScanPageLimitError}, never a `false` answered from
 * a partial read.
 */
const MAX_MATCH_PAGES = 100;

/** One page of `revokeByOrder`'s scan. The host clamps `limit` at 100. */
const REVOKE_PAGE_SIZE = 100;

export interface EmdashEntitlementStoreOptions {
	/** The collections the descriptor declared (`ENTITLEMENT_COLLECTIONS`). */
	storage: StorageAccess;
	/** Mints the entitlement's own id. The document id is the grant key. */
	idGen: IdGen;
	/** Stamps `grantedAt` and the pointer's `pointedAt`. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling for `check`'s scope scan. Defaults to {@link MAX_MATCH_PAGES}. */
	maxMatchPages?: number;
}

/** One authorization scope: which pointer it is, and how to filter for it. */
interface Scope {
	readonly kind: EntitlementScopeKind;
	/** The scope's key — an order id, or a folded buyer reference. */
	readonly key: string;
	/** The declared field that key is stored under. */
	readonly field: "orderId" | "buyerRefLower";
}

export class EmdashEntitlementStore implements EntitlementStore {
	readonly #grants: StorageCollection<StoredEntitlementDoc>;
	readonly #lookups: StorageCollection<EntitlementLookupDoc>;
	readonly #idGen: IdGen;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;
	readonly #maxMatchPages: number;

	constructor(options: EmdashEntitlementStoreOptions) {
		this.#grants = collectionOf<StoredEntitlementDoc>(options.storage, ENTITLEMENTS_COLLECTION);
		this.#lookups = collectionOf<EntitlementLookupDoc>(
			options.storage,
			ENTITLEMENT_LOOKUPS_COLLECTION,
		);
		this.#idGen = options.idGen;
		this.#clock = options.clock;
		this.#maxMatchPages = options.maxMatchPages ?? MAX_MATCH_PAGES;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
	}

	/**
	 * Grant-once under the grant-idempotency key, then point both scopes at it.
	 *
	 * A replay returns the RECORDED grant — the same entitlement id, and the fields
	 * as they were first written, even if this call's input differs — which is the
	 * SQL's behaviour too: its `ON CONFLICT DO NOTHING` was followed by a read of
	 * the key, not of the values it tried to insert. The pointer writes run on the
	 * replay as well, so a replay is also what completes a grant whose pointers were
	 * lost to a crash.
	 */
	async grant(input: GrantEntitlementInput): Promise<Entitlement> {
		const grantKey = input.grantIdempotencyKey;
		const doc = await this.#cas<EntitlementDoc>("grantEntitlement", async () => {
			const current = await this.#grants.getVersioned(grantKey);
			if (current !== null) return casDone(normalizeEntitlementDoc(current.value));
			const candidate: EntitlementDoc = {
				entitlementId: this.#idGen.newId(),
				orderId: input.orderId,
				productId: input.productId,
				sku: input.sku,
				buyerRef: input.buyerRef,
				buyerRefLower: foldBuyerRef(input.buyerRef),
				state: "active",
				source: input.source,
				grantedAt: this.#clock.now().toISOString(),
			};
			const written = await this.#grants.compareAndSet(grantKey, null, candidate);
			// A refused create-if-absent means a peer with the same key committed first.
			// Re-reading is the point: both callers must return the ONE recorded grant.
			return written.applied ? casDone(candidate) : CAS_RETRY;
		});

		for (const scope of scopesOf(doc)) {
			await this.#claimLookup(entitlementLookupId(scope.kind, scope.key, doc.sku), grantKey);
		}
		return toEntitlement(doc);
	}

	/**
	 * The delivery gate: true iff an `active` grant matches the scope and the sku.
	 *
	 * A scopeless query is refused with a typed error rather than answered `false` —
	 * see {@link EntitlementScopeRequiredError} for why the guard the SQL expressed
	 * as a short-circuit is loud here.
	 *
	 * Only `opts.repair: true` writes the pointer back; by default a check writes
	 * nothing and answers the same.
	 */
	async check(query: EntitlementQuery, opts: EntitlementCheckOptions = {}): Promise<boolean> {
		const scopes: Scope[] = [];
		if (query.orderId !== undefined) {
			scopes.push({ kind: "order", key: query.orderId, field: "orderId" });
		}
		if (query.buyerRef !== undefined) {
			scopes.push({ kind: "buyer", key: foldBuyerRef(query.buyerRef), field: "buyerRefLower" });
		}
		const [scope] = scopes;
		if (scope === undefined) throw new EntitlementScopeRequiredError(query.sku);

		// The operator-authenticated shape ANDs both scopes; it has no pointer of its
		// own (see the class docblock) and goes straight to the indexed query.
		if (scopes.length > 1) return (await this.#firstMatch(scopes, query.sku)) !== undefined;

		const lookupId = entitlementLookupId(scope.kind, scope.key, query.sku);
		const pointer = await this.#lookups.get(lookupId);
		if (pointer !== null) {
			const named = await this.#grants.get(pointer.grantKey);
			if (named !== null) {
				const doc = normalizeEntitlementDoc(named);
				// The pointer is re-validated against the grant it names — a pointer that
				// disagrees about the scope or the sku authorizes nothing.
				if (isActiveGrant(doc) && doc.sku === query.sku && scopeKeyOf(doc, scope) === scope.key) {
					return true;
				}
			}
		}

		// No usable pointer: the declared index answers, and — on a repairing check —
		// the answer is written back so the next read is keyed again. This is the read that heals both a crash
		// between the grant and its pointers and a pointer left on a revoked grant.
		const found = await this.#firstMatch(scopes, query.sku);
		if (found === undefined) return false;
		if (opts.repair === true) await this.#repointLookup(lookupId, found.id);
		return true;
	}

	/**
	 * Revoke every grant `orderId` made — the full-refund revocation.
	 *
	 * Pages the declared `orderId` index rather than `{ orderId, state: "active" }`:
	 * the flip below changes `state`, and a page keyed on the field it is mutating
	 * would shift under its own cursor. An order grants one entitlement per digital
	 * line, so this is a page or two at most.
	 *
	 * Each grant is flipped by its own compare-and-set, guarded on the revision it
	 * read, and only from `active`: a concurrent revoke of the same order flips each
	 * grant exactly once between them, and the count each call returns is the grants
	 * IT flipped, so two racing callers sum to the order's total and a replay is `0`.
	 *
	 * The pages order on `orderId` (#789): left to the host's default `created_at`
	 * order, SQLite and D1 walk the host's list index over every grant in the store
	 * instead of searching the `orderId` index. The flips change `state`, never
	 * `orderId`, so the cursor is stable.
	 */
	async revokeByOrder(orderId: OrderId): Promise<number> {
		let flipped = 0;
		let cursor: string | undefined;
		do {
			const page = await this.#grants.query({
				where: { orderId },
				orderBy: { orderId: "asc" },
				limit: REVOKE_PAGE_SIZE,
				cursor,
			});
			for (const { id } of page.items) {
				if (await this.#revokeGrant(id)) flipped += 1;
			}
			cursor = page.hasMore ? page.cursor : undefined;
		} while (cursor !== undefined);
		return flipped;
	}

	/** Flip one grant `active → revoked`. True iff this call made the flip. */
	#revokeGrant(grantKey: string): Promise<boolean> {
		return this.#cas<boolean>("revokeEntitlement", async () => {
			const current = await this.#grants.getVersioned(grantKey);
			if (current === null) return casDone(false);
			const doc = normalizeEntitlementDoc(current.value);
			if (!isActiveGrant(doc)) return casDone(false);
			const written = await this.#grants.compareAndSet(grantKey, current.revision, {
				...doc,
				state: "revoked",
			});
			// A refusal means a peer wrote this grant since the read — most likely a
			// concurrent revoke. Re-reading settles whether there is anything left to do.
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/**
	 * An `active` grant of `sku` on every scope in `scopes`, as `{ id, data }` — `id`
	 * is its grant key — or `undefined`.
	 *
	 * The query filters on the FIRST scope alone (the order when there is one) and
	 * orders on it, and the sku, the state and a second scope are checked here (#789).
	 * `{ sku, state, scope }` named four lone indexes, and with no statistics SQLite
	 * and D1 break that tie for the one created last, `state`: every active grant in
	 * the store, read for one lookup. Unsorted, they walked the host's list index
	 * instead, which is every grant. The scope's own grants are one order's digital
	 * lines, or one buyer's purchases.
	 *
	 * Each checked value matches every spelling the storage guard's `where` would have
	 * matched (`spellingsOf`). That is not quite "as before" for a legacy row holding
	 * ill-formed text, and the difference is in the safe direction: on SQLite and D1
	 * the earlier SQL could never match a sku stored with a lone surrogate
	 * (`json_extract` returns the surrogate's raw bytes, `ED A0 80`, while the bound
	 * parameter arrives as U+FFFD, `EF BF BD`), so such a grant authorized nothing.
	 * Compared here, on the parsed document, it authorizes what it was granted for.
	 * On Postgres the read heals such a row to U+FFFD first, which the repaired
	 * spelling matches, as before.
	 *
	 * Which matching grant comes back is not load-bearing: `check` only asks whether
	 * one exists, and re-points a scope at whichever it is told. The scan is capped
	 * at `maxMatchPages`; past it the answer is a {@link ScanPageLimitError}.
	 *
	 * The lead scope's field (`orderId`, or `buyerRefLower`) must stay declared on
	 * `entitlements`; `sku` and `state` are no longer queried here.
	 */
	async #firstMatch(
		scopes: readonly Scope[],
		sku: string,
	): Promise<{ id: string; data: StoredEntitlementDoc } | undefined> {
		const [lead, ...rest] = scopes;
		if (lead === undefined) return undefined;
		const where: WhereClause = { [lead.field]: lead.key };
		const skus = spellingsOf(sku);
		const others = rest.map((scope) => ({ field: scope.field, keys: spellingsOf(scope.key) }));
		let cursor: string | undefined;
		let scanned = 0;
		for (let pages = 0; ; pages++) {
			if (pages >= this.#maxMatchPages) {
				throw new ScanPageLimitError("checkEntitlement", pages, scanned, "maxMatchPages");
			}
			const page = await this.#grants.query({
				where,
				orderBy: { [lead.field]: "asc" },
				limit: MATCH_PAGE_SIZE,
				cursor,
			});
			const found = page.items.find(
				({ data }) =>
					data.state === "active" &&
					skus.includes(data.sku) &&
					others.every(({ field, keys }) => {
						const value = data[field];
						return value !== undefined && keys.includes(value);
					}),
			);
			if (found !== undefined) return found;
			scanned += page.items.length;
			if (!page.hasMore || page.cursor === undefined) return undefined;
			cursor = page.cursor;
		}
	}

	/**
	 * Point a scope at a grant, create-if-absent: an existing pointer is left alone,
	 * whatever it names.
	 *
	 * That is what makes the pointer for one scope deterministic under N grants with
	 * different keys — the first committer keeps it — and it is safe precisely
	 * because a pointer is not authority: `check` re-validates it and re-points it
	 * when it has gone stale.
	 */
	#claimLookup(lookupId: string, grantKey: string): Promise<void> {
		return this.#cas<void>("pointEntitlementScope", async () => {
			const current = await this.#lookups.getVersioned(lookupId);
			if (current !== null) return casDone(undefined);
			const written = await this.#lookups.compareAndSet(lookupId, null, {
				grantKey,
				pointedAt: this.#clock.now().toISOString(),
			});
			// A refusal means a peer pointed this scope first, which is the state this
			// call wanted to reach; re-reading on the next attempt settles it.
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
	}

	/** Move a scope's pointer onto `grantKey`, replacing a stale one. */
	#repointLookup(lookupId: string, grantKey: string): Promise<void> {
		return this.#cas<void>("repointEntitlementScope", async () => {
			const current = await this.#lookups.getVersioned(lookupId);
			if (current !== null && current.value.grantKey === grantKey) return casDone(undefined);
			await this.#lookups.compareAndSet(lookupId, current?.revision ?? null, {
				grantKey,
				pointedAt: this.#clock.now().toISOString(),
			});
			// Applied or refused, this step is DONE: a refusal means a peer re-pointed the
			// same scope from the same query result, and the cache is correct either way.
			// Retrying would only re-run a decision that has already been made.
			return casDone(undefined);
		});
	}

	#cas<T>(operation: string, step: () => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}

/** The two scopes a grant satisfies. */
function scopesOf(doc: EntitlementDoc): readonly Scope[] {
	return [
		{ kind: "order", key: doc.orderId, field: "orderId" },
		{ kind: "buyer", key: doc.buyerRefLower, field: "buyerRefLower" },
	];
}

/** The grant's own value on a scope's axis. */
function scopeKeyOf(doc: EntitlementDoc, scope: Scope): string {
	return scope.field === "orderId" ? doc.orderId : doc.buyerRefLower;
}
