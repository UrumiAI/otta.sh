/**
 * `ShippingRulesStore` over the EmDash plugin-storage primitives.
 *
 * ## What the SQL guaranteed, and what replaces it
 *
 * Three tables, two foreign keys, two conditioned deletes and one money CAS:
 *
 * | The SQL | Here |
 * |---|---|
 * | `shipping_methods.zone_id` / `shipping_rates.method_id` foreign keys | the child IS part of the parent document, so a child with no parent is unrepresentable; a create naming a missing parent throws where the insert used to be refused |
 * | `DELETE FROM shipping_zones … WHERE NOT EXISTS (methods)` | the same emptiness test, read from the document being deleted, committed with `compareAndDelete` at the revision it was read at — so a concurrent `createMethod` makes the delete refuse and the retry reports `in_use_by_methods` |
 * | `DELETE FROM shipping_methods … WHERE NOT EXISTS (rates)` | the same, one level down, inside the zone document |
 * | `shipping_methods.id` PRIMARY KEY (store-wide) | `shipping_method_owners/{methodId}`, claimed create-if-absent |
 * | `shipping_rates` PRIMARY KEY `(method_id, currency)` | the method's `rates` map key — uniqueness inside one document is structural |
 * | `UPDATE shipping_rates SET … WHERE method_id = ? AND currency = ? AND amount_cents = :expected` | the same expected-value comparison, inside the zone document's compare-and-set |
 * | `ORDER BY id` on the two list reads | sorted in code, because ordering needs a declared index and this store declares none |
 *
 * ## The money CAS, and why a revision loss cannot become a silent clobber
 *
 * `updateRate` is the port's one guarded write, and the guard is a VALUE
 * (`expectedAmountCents`), not a version — the ABA acceptance the port documents.
 * Here the value lives in a document that also holds the zone's name, its other
 * methods and their rates, so two unrelated writes contend for one revision, and a
 * lost revision race must NOT be retried by re-submitting the decision:
 *
 * ```
 *   read the zone document + revision
 *   the method or the rate is gone        ─► not_found
 *   rate.amountCents !== expected         ─► stale, carrying the CURRENT rate
 *   compareAndSet(zone, revision, next)
 *        ├── applied ──────────────────────► ok
 *        └── refused (somebody else committed) ──► RE-READ and RE-COMPARE
 * ```
 *
 * The re-comparison is the whole point: the retried attempt runs the expected-value
 * check again against the value the winner left behind, so a loser of a real edit
 * race is reported `stale` on its second attempt rather than winning over a change
 * it should have seen. A retry that only re-submitted the write would turn the
 * package's contention budget into a lost tax… and a lost shipping fee, which is
 * money (CLAUDE.md). `test/rules-crash-seams.dialects.test.ts` parks a peer write
 * inside that window and asserts the outcome, and
 * `test/rules-cas-race.pg.test.ts` drives it with a real crowd.
 *
 * ## The method-id claim, and its three rules
 *
 * SEVEN port methods here take a method id with no zone (`getMethod`,
 * `updateMethod`, `deleteMethod`, `createRate`, `getRate`, `updateRate`,
 * `deleteRate`; the tax store adds two more of its own), so the claim document is
 * the fast way to reach the holding zone — and, because no declared index is a
 * physical unique index in any tier, it is also what keeps one method id from
 * landing in two zones.
 *
 * 1. **A create RE-ASSERTS the claim immediately before the embed**, at the
 *    revision the claim step returned, and again on every revision-loss retry. The
 *    revision is the owner token: a claim a peer has adopted or a deleter has
 *    released fails the re-assertion, so a method is never embedded under an id
 *    this call no longer holds, and a release already in flight against the older
 *    revision can no longer land.
 * 2. **A delete releases the claim only AFTER the method has left its zone**,
 *    pinned to a revision read after that write, only while the claim still names
 *    the zone it emptied, and only while that zone does not hold the method again.
 * 3. **The claim is not the definition of existence.** `getMethod` and the rate
 *    methods fall back to a bounded scan when the claim does not resolve, and
 *    re-establish it — so a method that is embedded while its claim is missing (the
 *    crash between an embed and its re-assertion, or the narrow same-zone
 *    interleaving rule 1 cannot close) is rediscovered and made editable again
 *    rather than becoming an unreachable priced row. The create path's collision
 *    test goes through that same lookup, which is what stops the residue from
 *    becoming one id in two zones.
 *
 * A claim whose zone does not hold the method is ORPHANED and taken over by the
 * next create of that id — but "does not hold it" is only proof of an orphan once
 * the create that wrote the claim is done. As for tax rate ids (#462), a claim is
 * written `pending` and set `live` after its embed lands; an unbacked `pending`
 * claim may be a create one round trip from its embed, so another ZONE adopts it
 * only once it is older than {@link METHOD_CLAIM_ABANDON_AFTER_MS}. The SAME zone
 * may adopt it at once: both embeds then guard on that one zone document, so at
 * most one lands. A claim with no `state` predates the field and is read as live.
 */
import {
	type Cents,
	type CreateShippingMethodInput,
	type CreateShippingRateInput,
	type CreateShippingZoneInput,
	type Clock,
	type Currency,
	type DeleteShippingMethodResult,
	type DeleteShippingRateResult,
	type DeleteShippingZoneResult,
	type DeleteShippingZoneOutcome,
	type ShippingMethod,
	type ShippingRate,
	type ShippingRulesStore,
	type ShippingZone,
	type UpdateShippingMethodInput,
	type UpdateShippingMethodResult,
	type UpdateShippingRateInput,
	type UpdateShippingRateResult,
	type UpdateShippingZoneInput,
	type UpdateShippingZoneResult,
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
import type { EmdashTaxRulesStore } from "./emdash-tax-rules-store.js";
import { ScanPageLimitError } from "./errors.js";
import {
	methodsOf,
	newShippingRateDoc,
	normalizeZoneDoc,
	SHIPPING_METHOD_OWNERS_COLLECTION,
	SHIPPING_ZONES_COLLECTION,
	toShippingMethod,
	toShippingRate,
	toShippingZone,
	withMethod,
	withRate,
	withoutMethod,
	withoutRate,
	type ShippingMethodDoc,
	type ShippingMethodOwnerDoc,
	type ShippingZoneDoc,
	type TaxRateWriteFence,
} from "./rules-documents.js";
import {
	ShippingMethodIdCollisionError,
	ShippingMethodNotFoundError,
	ShippingRateExistsError,
	ShippingZoneIdCollisionError,
	ShippingZoneNotFoundError,
} from "./rules-errors.js";
import type { StorageAccess, StorageCollection } from "./storage-access.js";

/** The host clamps `limit` at 100, so a page larger than that is not askable. */
const LIST_PAGE_SIZE = 100;

/**
 * Page ceiling for the zone scan. Reaching it is a typed
 * {@link ScanPageLimitError}, never a silently short list.
 */
const MAX_LIST_PAGES = 1000;

/**
 * How old an unbacked `pending` method-id claim must be before a create in another
 * zone may take it over — the tax store's 60 s rate-id lease, for the same reason:
 * the whole CAS retry budget is well under two seconds, and `claimedAt` is
 * re-stamped on every attempt.
 */
const METHOD_CLAIM_ABANDON_AFTER_MS = 60_000;

export interface EmdashShippingRulesStoreOptions {
	/** The collections the descriptor declared (`SHIPPING_RULES_COLLECTIONS`). */
	storage: StorageAccess;
	/** Stamps `claimedAt` on a method-id claim — the only timestamp this store writes. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling for the bounded zone scan. Default 1000. */
	maxListPages?: number;
	/** Override the pending method-id claim lease (ms). Default {@link METHOD_CLAIM_ABANDON_AFTER_MS}. */
	claimAbandonAfterMs?: number;
}

/** One zone document as read, with the revision the next write is guarded on. */
interface HeldZone {
	readonly doc: ShippingZoneDoc;
	readonly revision: string;
}

export class EmdashShippingRulesStore implements ShippingRulesStore {
	readonly #zones: StorageCollection<ShippingZoneDoc>;
	readonly #methodOwners: StorageCollection<ShippingMethodOwnerDoc>;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;
	readonly #maxListPages: number;
	readonly #claimAbandonAfterMs: number;

	constructor(options: EmdashShippingRulesStoreOptions) {
		this.#zones = collectionOf<ShippingZoneDoc>(options.storage, SHIPPING_ZONES_COLLECTION);
		this.#methodOwners = collectionOf<ShippingMethodOwnerDoc>(
			options.storage,
			SHIPPING_METHOD_OWNERS_COLLECTION,
		);
		this.#clock = options.clock;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
		this.#maxListPages = options.maxListPages ?? MAX_LIST_PAGES;
		this.#claimAbandonAfterMs = options.claimAbandonAfterMs ?? METHOD_CLAIM_ABANDON_AFTER_MS;
	}

	// -- zones -----------------------------------------------------------------

	async createZone(input: CreateShippingZoneInput): Promise<ShippingZone> {
		const doc: ShippingZoneDoc = {
			zoneId: input.id,
			name: input.name,
			regions: input.regions ?? null,
			methods: {},
		};
		// Create-if-absent: the document id is the primary key the SQL had.
		const written = await this.#zones.compareAndSet(input.id, null, doc);
		if (!written.applied) throw new ShippingZoneIdCollisionError(input.id);
		return toShippingZone(doc);
	}

	/**
	 * Every zone, `ORDER BY id` as the SQL read it — sorted in code, after a
	 * bounded paged scan. The collection declares no index, so no `orderBy` is
	 * askable of the host; the page ceiling is what keeps an unbounded collection
	 * from becoming an unbounded read.
	 */
	async listZones(): Promise<ShippingZone[]> {
		const docs = await this.#scanZones("listZones");
		return docs
			.toSorted((a, b) => (a.zoneId < b.zoneId ? -1 : 1))
			.map((doc) => toShippingZone(doc));
	}

	async getZone(zoneId: string): Promise<ShippingZone | null> {
		const doc = await this.#zones.get(zoneId);
		return doc === null ? null : toShippingZone(normalizeZoneDoc(doc));
	}

	/**
	 * LWW edit of the zone's structural config (port doc: no `stale` outcome), but
	 * written as a read-modify-write compare-and-set rather than a blind put — the
	 * methods and their rates live in the same document, and a blind put would
	 * delete a concurrently created method.
	 */
	async updateZone(
		zoneId: string,
		input: UpdateShippingZoneInput,
	): Promise<UpdateShippingZoneResult> {
		return this.#cas<UpdateShippingZoneResult>("updateShippingZone", async () => {
			const held = await this.#heldZone(zoneId);
			if (held === null) {
				return casDone<UpdateShippingZoneResult>({ ok: false, reason: "not_found" });
			}
			const next: ShippingZoneDoc = {
				...held.doc,
				name: input.name,
				regions: input.regions ?? null,
			};
			const written = await this.#zones.compareAndSet(zoneId, held.revision, next);
			return written.applied
				? casDone<UpdateShippingZoneResult>({ ok: true, zone: toShippingZone(next) })
				: CAS_RETRY;
		});
	}

	/**
	 * Forbid-if-children delete (port doc), kept ATOMIC without the SQL's `NOT
	 * EXISTS`: the emptiness test reads the very document the delete is guarded on,
	 * so a `createMethod` that lands in between changes the revision, the
	 * `compareAndDelete` refuses, and the retried attempt sees the method and
	 * answers `in_use_by_methods`. A method can never be orphaned onto a
	 * just-deleted zone.
	 */
	async deleteZone(zoneId: string): Promise<DeleteShippingZoneResult>;
	async deleteZone(
		zoneId: string,
		taxRules: Pick<EmdashTaxRulesStore, "fenceRateWrite" | "listRatesForZone">,
	): Promise<DeleteShippingZoneOutcome>;
	async deleteZone(
		zoneId: string,
		taxRules?: Pick<EmdashTaxRulesStore, "fenceRateWrite" | "listRatesForZone">,
	): Promise<DeleteShippingZoneOutcome> {
		return this.#cas<DeleteShippingZoneOutcome>("deleteShippingZone", async () => {
			const held = await this.#heldZone(zoneId);
			if (held === null) return casDone({ ok: false, reason: "not_found" });
			if (taxRules !== undefined) {
				// Fence the write registered at this revision before scanning. A
				// new registration changes the zone revision and forces a new scan.
				if (held.doc.taxRateWrite !== undefined) {
					await taxRules.fenceRateWrite(held.doc.taxRateWrite);
				}
				const rates = await taxRules.listRatesForZone(zoneId);
				if (rates.length > 0) {
					return casDone({ ok: false, reason: "in_use_by_tax_rates", count: rates.length });
				}
			}
			if (Object.keys(held.doc.methods).length > 0) {
				return casDone({ ok: false, reason: "in_use_by_methods" });
			}
			const removed = await this.#zones.compareAndDelete(zoneId, held.revision);
			return removed.applied ? casDone({ ok: true }) : CAS_RETRY;
		});
	}

	/**
	 * Register the exact class CAS a rate create will attempt. Replacing a marker
	 * fences its previous class revision first. Keeping the marker after completion
	 * makes a crash on either side of the embed recoverable with no cleanup work:
	 * either the embed already moved the revision or the next writer can move it.
	 */
	async reserveTaxRateWrite(
		zoneId: string,
		fence: TaxRateWriteFence,
		taxRules: Pick<EmdashTaxRulesStore, "fenceRateWrite">,
	): Promise<"reserved" | "not_found" | "retry"> {
		const held = await this.#heldZone(zoneId);
		if (held === null) return "not_found";
		const previous = held.doc.taxRateWrite;
		if (previous !== undefined) {
			await taxRules.fenceRateWrite(previous);
			if (
				previous.taxClassId === fence.taxClassId &&
				previous.classRevision === fence.classRevision
			) {
				// The guard we just read was the one we invalidated. Re-read the class.
				return "retry";
			}
		}
		const written = await this.#zones.compareAndSet(zoneId, held.revision, {
			...held.doc,
			taxRateWrite: fence,
		});
		return written.applied ? "reserved" : "retry";
	}

	// -- methods ---------------------------------------------------------------

	/**
	 * Mint a method: claim its id store-wide, then embed it in its zone — with the
	 * claim RE-ASSERTED adjacent to the embed.
	 *
	 * The claim comes FIRST, as every claim in this package does: a claim that
	 * outlives the embed is an orphan the next create takes over, whereas an embed
	 * that outlives its claim would be a method no id-taking method could reach by
	 * id. The re-assertion is what makes the second case unreachable in the
	 * interleaving that could otherwise produce it — a peer adopting the orphan
	 * while a deleter is mid-release — because the claim's revision is the owner
	 * token and re-asserting at it both PROVES the id is still ours and invalidates
	 * any release already in flight against the revision it read.
	 *
	 * Once the embed lands the claim is set `live` — see {@link #settleClaim}. A create
	 * whose every embed is refused gives its `pending` claim back with a
	 * compare-and-delete at the revision IT last wrote, so a same-id create that
	 * adopted the claim since (which moved the revision) keeps it.
	 */
	async createMethod(input: CreateShippingMethodInput): Promise<ShippingMethod> {
		const claim = (state: "pending" | "live"): ShippingMethodOwnerDoc => ({
			methodId: input.id,
			zoneId: input.zoneId,
			claimedAt: this.#clock.now().toISOString(),
			state,
		});
		let claimRevision = await this.#claimMethodId(input.id, input.zoneId, claim("pending"));
		const method: ShippingMethodDoc = {
			methodId: input.id,
			name: input.name,
			type: input.type,
			taxable: input.taxable ?? true,
			rates: {},
		};
		const embedded = await this.#cas<"embedded" | "no_zone">("createShippingMethod", async () => {
			const held = await this.#heldZone(input.zoneId);
			if (held === null) return casDone<"embedded" | "no_zone">("no_zone");
			// Re-asserted on EVERY attempt, with the revision carried forward from this
			// write's own result: a claim a peer has adopted, or a deleter has released,
			// fails here — BEFORE a method could be embedded under an id this call no
			// longer holds. It also re-stamps the lease.
			const reasserted = await this.#methodOwners.compareAndSet(
				input.id,
				claimRevision,
				claim("pending"),
			);
			if (!reasserted.applied) {
				const taken = await this.#methodOwners.get(input.id);
				throw new ShippingMethodIdCollisionError(input.id, taken?.zoneId ?? "a concurrent create");
			}
			claimRevision = reasserted.revision;
			// A concurrent create of the SAME id landed here after this one claimed: the
			// id is live, so this is an id collision — never an embed over that method
			// (the methods map is keyed by id).
			if (held.doc.methods[input.id] !== undefined) {
				throw new ShippingMethodIdCollisionError(input.id, input.zoneId);
			}
			const written = await this.#zones.compareAndSet(
				input.zoneId,
				held.revision,
				withMethod(held.doc, method),
			);
			return written.applied ? casDone<"embedded" | "no_zone">("embedded") : CAS_RETRY;
		}).catch(async (err: unknown) => {
			// Every embed compare-and-set refused until the retries ran out: no embed of
			// this create landed, so its claim goes back. Never on a crash or an unknown
			// error: the embed may have landed.
			if (err instanceof StorageContentionError) {
				try {
					await this.#methodOwners.compareAndDelete(input.id, claimRevision);
				} catch {
					// The refusal is the caller's answer; a pending claim left here is a
					// lease orphan like a crash's.
				}
			}
			throw err;
		});
		if (embedded === "no_zone") {
			// The zone the foreign key pointed at is not there. Give the id back before
			// throwing, or a retry with a real zone would collide with this call's own
			// abandoned claim — at the revision this call last wrote, so a same-zone peer
			// that adopted it since keeps it.
			await this.#methodOwners.compareAndDelete(input.id, claimRevision);
			throw new ShippingZoneNotFoundError(input.zoneId);
		}
		await this.#settleClaim(input.zoneId, method, claimRevision, () => claim("live"));
		return toShippingMethod(input.zoneId, method);
	}

	async listMethods(zoneId: string): Promise<ShippingMethod[]> {
		const doc = await this.#zones.get(zoneId);
		if (doc === null) return [];
		const zone = normalizeZoneDoc(doc);
		return methodsOf(zone).map((method) => toShippingMethod(zone.zoneId, method));
	}

	/**
	 * PORT-FACING CONSEQUENCE of the claim's third rule: this read MAY WRITE, and it
	 * may throw where the SQL adapter could only return `null`. When the claim does
	 * not resolve it scans the zones and, on finding the method, re-establishes the
	 * claim — one claim write on a path the SQL adapter never wrote on. And because
	 * the scan is bounded, an id that does not exist costs a full paged scan and can
	 * raise {@link ScanPageLimitError} instead of answering `null`. Both are the price
	 * of never leaving a priced method unreachable; the same is true of `getRate`,
	 * `updateRate`, `deleteRate`, `updateMethod` and `deleteMethod`, which reach their
	 * method the same way.
	 */
	async getMethod(methodId: string): Promise<ShippingMethod | null> {
		const found = await this.#findMethod(methodId);
		return found === null ? null : toShippingMethod(found.zone.doc.zoneId, found.method);
	}

	/** LWW edit (port doc), as a read-modify-write for `updateZone`'s reason. */
	async updateMethod(
		methodId: string,
		input: UpdateShippingMethodInput,
	): Promise<UpdateShippingMethodResult> {
		return this.#cas<UpdateShippingMethodResult>("updateShippingMethod", async () => {
			const found = await this.#findMethod(methodId);
			if (found === null) {
				return casDone<UpdateShippingMethodResult>({ ok: false, reason: "not_found" });
			}
			const next: ShippingMethodDoc = {
				...found.method,
				name: input.name,
				type: input.type,
				taxable: input.taxable ?? found.method.taxable ?? true,
			};
			const written = await this.#zones.compareAndSet(
				found.zone.doc.zoneId,
				found.zone.revision,
				withMethod(found.zone.doc, next),
			);
			return written.applied
				? casDone<UpdateShippingMethodResult>({
						ok: true,
						method: toShippingMethod(found.zone.doc.zoneId, next),
					})
				: CAS_RETRY;
		});
	}

	/**
	 * Forbid-if-children delete (port doc), atomic for `deleteZone`'s reason: the
	 * rates are read from the document the write is guarded on.
	 *
	 * The id claim is released AFTER the method is gone. A crash in between leaves
	 * an orphan claim, which no read is fooled by (`getMethod` follows it to a zone
	 * that no longer holds the method and answers `null`) and which the next create
	 * of that id takes over.
	 */
	async deleteMethod(methodId: string): Promise<DeleteShippingMethodResult> {
		type Removed = { result: DeleteShippingMethodResult; zoneId?: string };
		const outcome = await this.#cas<Removed>("deleteShippingMethod", async () => {
			const found = await this.#findMethod(methodId);
			if (found === null) {
				return casDone<Removed>({ result: { ok: false, reason: "not_found" } });
			}
			if (Object.keys(found.method.rates).length > 0) {
				return casDone<Removed>({ result: { ok: false, reason: "in_use_by_rates" } });
			}
			const zoneId = found.zone.doc.zoneId;
			const written = await this.#zones.compareAndSet(
				zoneId,
				found.zone.revision,
				withoutMethod(found.zone.doc, methodId),
			);
			return written.applied ? casDone<Removed>({ result: { ok: true }, zoneId }) : CAS_RETRY;
		});
		if (outcome.zoneId !== undefined) await this.#releaseMethodClaim(methodId, outcome.zoneId);
		return outcome.result;
	}

	// -- rates -----------------------------------------------------------------

	/**
	 * Create a rate inside its method. `(methodId, currency)` was the SQL's primary
	 * key, so a second create for the same pair is refused rather than silently
	 * overwriting a price somebody is charging.
	 */
	async createRate(input: CreateShippingRateInput): Promise<ShippingRate> {
		const doc = newShippingRateDoc(input);
		await this.#cas<void>("createShippingRate", async () => {
			const found = await this.#findMethod(input.methodId);
			if (found === null) throw new ShippingMethodNotFoundError(input.methodId);
			if (found.method.rates[input.currency] !== undefined) {
				throw new ShippingRateExistsError(input.methodId, input.currency);
			}
			const written = await this.#zones.compareAndSet(
				found.zone.doc.zoneId,
				found.zone.revision,
				withMethod(found.zone.doc, withRate(found.method, doc)),
			);
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
		return toShippingRate(input.methodId, doc);
	}

	/** As `getMethod`: reaching the method by id may write the claim back, and an
	 *  unknown id pays a bounded scan rather than a single miss. */
	async getRate(methodId: string, currency: Currency): Promise<ShippingRate | null> {
		const found = await this.#findMethod(methodId);
		const rate = found?.method.rates[currency];
		return rate === undefined ? null : toShippingRate(methodId, rate);
	}

	/**
	 * The money CAS (port doc, and this file's header): `expectedAmountCents` is
	 * compared on EVERY attempt, so a revision loss re-reads and re-decides instead
	 * of re-submitting.
	 */
	async updateRate(
		methodId: string,
		currency: Currency,
		input: UpdateShippingRateInput,
		expectedAmountCents: Cents,
	): Promise<UpdateShippingRateResult> {
		return this.#cas<UpdateShippingRateResult>("updateShippingRate", async () => {
			const found = await this.#findMethod(methodId);
			const current = found?.method.rates[currency];
			if (found === null || current === undefined) {
				return casDone<UpdateShippingRateResult>({ ok: false, reason: "not_found" });
			}
			// The guard, re-evaluated against what this attempt just read. A loser of a
			// real race reaches here on its retry and is told `stale`.
			if (current.amountCents !== expectedAmountCents) {
				return casDone<UpdateShippingRateResult>({
					ok: false,
					reason: "stale",
					current: toShippingRate(methodId, current),
				});
			}
			const next = newShippingRateDoc({
				currency,
				amountCents: input.amountCents,
				minSubtotalCents: input.minSubtotalCents,
			});
			const written = await this.#zones.compareAndSet(
				found.zone.doc.zoneId,
				found.zone.revision,
				withMethod(found.zone.doc, withRate(found.method, next)),
			);
			return written.applied
				? casDone<UpdateShippingRateResult>({ ok: true, rate: toShippingRate(methodId, next) })
				: CAS_RETRY;
		});
	}

	/** Leaf delete (port doc). Unknown `(methodId, currency)` ⇒ `not_found` no-op. */
	async deleteRate(methodId: string, currency: Currency): Promise<DeleteShippingRateResult> {
		return this.#cas<DeleteShippingRateResult>("deleteShippingRate", async () => {
			const found = await this.#findMethod(methodId);
			if (found === null || found.method.rates[currency] === undefined) {
				return casDone<DeleteShippingRateResult>({ ok: false, reason: "not_found" });
			}
			const written = await this.#zones.compareAndSet(
				found.zone.doc.zoneId,
				found.zone.revision,
				withMethod(found.zone.doc, withoutRate(found.method, currency)),
			);
			return written.applied ? casDone<DeleteShippingRateResult>({ ok: true }) : CAS_RETRY;
		});
	}

	// -- internals -------------------------------------------------------------

	#cas<T>(operation: string, step: (attempt: number) => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}

	async #heldZone(zoneId: string): Promise<HeldZone | null> {
		const current = await this.#zones.getVersioned(zoneId);
		return current === null
			? null
			: { doc: normalizeZoneDoc(current.value), revision: current.revision };
	}

	/**
	 * Follow the id claim to the zone document that holds the method — and, when the
	 * claim does not resolve, FIND the method by a bounded scan and re-establish it.
	 *
	 * The claim is the fast path and the uniqueness device; it is deliberately NOT
	 * the definition of existence. A method that is embedded while its claim is
	 * missing or points at the wrong zone would otherwise be a method the lists
	 * return but no id-taking method can reach — an unreachable priced row, and the
	 * one residue this design could leave behind (a crash between an embed and its
	 * claim re-assertion, or a release that raced an adoption). Rediscovering it here
	 * makes that state self-healing instead of operator work: the scan is over a
	 * collection whose size is the merchant's zone count, it runs only on the path
	 * where the claim did not resolve, and the claim it writes back is create-if-absent
	 * (or a re-point at the zone that really holds the method), so two concurrent
	 * healers cannot disagree.
	 *
	 * An id with no method anywhere still answers `null`, which is the answer the SQL
	 * gave for a row that was never inserted.
	 */
	async #findMethod(
		methodId: string,
	): Promise<{ zone: HeldZone; method: ShippingMethodDoc } | null> {
		const owner = await this.#methodOwners.get(methodId);
		if (owner !== null) {
			const zone = await this.#heldZone(owner.zoneId);
			const method = zone?.doc.methods[methodId];
			if (zone !== null && method !== undefined) return { zone, method };
		}
		return this.#healMethodClaim(methodId);
	}

	/**
	 * The healing half of {@link #findMethod}: scan for the method, and re-establish
	 * its claim when one is found holding it.
	 */
	async #healMethodClaim(
		methodId: string,
	): Promise<{ zone: HeldZone; method: ShippingMethodDoc } | null> {
		const zones = await this.#scanZones("findMethod");
		const holder = zones.find((zone) => zone.methods[methodId] !== undefined);
		if (holder === undefined) return null;
		const current = await this.#methodOwners.getVersioned(methodId);
		const mine: ShippingMethodOwnerDoc = {
			methodId,
			zoneId: holder.zoneId,
			claimedAt: this.#clock.now().toISOString(),
			state: "live",
		};
		// A refusal is somebody else having written the claim in the meantime, which is
		// the state this wanted to reach; the read below is what the caller gets either
		// way.
		if (current === null) await this.#methodOwners.compareAndSet(methodId, null, mine);
		else if (current.value.zoneId !== holder.zoneId) {
			await this.#methodOwners.compareAndSet(methodId, current.revision, mine);
		}
		const zone = await this.#heldZone(holder.zoneId);
		const method = zone?.doc.methods[methodId];
		if (zone === null || method === undefined) return null;
		return { zone, method };
	}

	/**
	 * Claim a method id store-wide, taking over an ORPHANED claim: an unbacked live
	 * one, an unbacked pending one of this same zone, or an unbacked pending one of
	 * another zone once its lease has run out (see the header).
	 *
	 * A claim is orphaned when the zone it names does not hold the method — the
	 * crash-between-claim-and-embed state, and the state a `deleteMethod` that died
	 * before releasing leaves. Taking one over is what keeps an id from being
	 * stranded forever; a claim whose method really is embedded is a collision, and
	 * is the primary key the SQL enforced.
	 *
	 * Returns the claim's REVISION — the owner token `createMethod` re-asserts at.
	 * It reports its attempt depth under its own operation name, so the claim step's
	 * contention and the embed step's are two budgets rather than one number.
	 */
	async #claimMethodId(
		methodId: string,
		zoneId: string,
		mine: ShippingMethodOwnerDoc,
	): Promise<string> {
		return this.#cas<string>("createShippingMethod.claim", async () => {
			// The collision test goes through the HEALING lookup, not through the claim
			// alone: a method that is embedded while its claim is missing must refuse this
			// create, or the same id would end up embedded in two zones — the one way an
			// id claim could be worse than no claim at all.
			const live = await this.#findMethod(methodId);
			if (live !== null) throw new ShippingMethodIdCollisionError(methodId, live.zone.doc.zoneId);
			const current = await this.#methodOwners.getVersioned(methodId);
			if (current === null) {
				const written = await this.#methodOwners.compareAndSet(methodId, null, mine);
				return written.applied ? casDone(written.revision) : CAS_RETRY;
			}
			// Unbacked. A `pending` claim in ANOTHER zone may be a create one round trip
			// from its embed, whose compare-and-set this create could not see.
			if (
				current.value.state === "pending" &&
				current.value.zoneId !== zoneId &&
				!this.#leaseExpired(current.value)
			) {
				throw new ShippingMethodIdCollisionError(methodId, current.value.zoneId);
			}
			// The lookup above ran BEFORE this read: a peer's claim and embed can both land
			// in between, so "orphaned" is re-proved against the zone this claim names. Any
			// later embed of the id re-asserts the claim first, which moves the revision and
			// refuses the compare-and-set below.
			const backer = await this.#heldZone(current.value.zoneId);
			if (backer?.doc.methods[methodId] !== undefined) {
				throw new ShippingMethodIdCollisionError(methodId, current.value.zoneId);
			}
			// Orphaned. Re-point it at this call's zone — a no-op when it already points
			// there, which is the same-zone replay of an abandoned create.
			const written = await this.#methodOwners.compareAndSet(methodId, current.revision, mine);
			return written.applied ? casDone(written.revision) : CAS_RETRY;
		});
	}

	/**
	 * Set a create's claim `live` once its embed has landed — the tax store's
	 * `#settleClaim`, for method ids.
	 *
	 * The write is at the create's own revision. A refusal means someone wrote the
	 * claim since, and the re-read decides:
	 *  - it names THIS zone: a same-zone create adopted it (its embed then refuses on
	 *    ours), so the method here is the one it backs — set it live at the current
	 *    revision, or a pending claim would outlive the method and block other zones;
	 *  - it names ANOTHER zone: this create paused past the whole lease between its
	 *    re-assertion and its embed, and a create in that zone took the id over. The
	 *    method just embedded here is taken back out and this create is refused, so
	 *    the id is never live in two zones;
	 *  - it is gone, or already live in this zone: nothing to do (`#findMethod` heals
	 *    a missing one).
	 *
	 * A STORAGE failure setting the claim live does not fail the create — the method
	 * has landed, and a pending claim that names its zone is followed by `#findMethod`
	 * like a live one.
	 *
	 * The rollback reads the zone, then the claim, on EVERY attempt and stops,
	 * removing nothing, once the claim names this zone again (the id was re-created
	 * here, or a lookup healed the claim back onto this create's own method), and it
	 * removes the method only while it is still exactly the document this create
	 * embedded. RESIDUAL, as for tax: if the rollback itself fails, the caller gets
	 * that error and both methods may remain — that needs a pause past the whole lease
	 * AND a failing rollback. A second RESIDUAL: a create paused past the lease, then
	 * crashing after its embed but before settle, can leave two zones holding the id.
	 */
	async #settleClaim(
		zoneId: string,
		method: ShippingMethodDoc,
		ownRevision: string,
		live: () => ShippingMethodOwnerDoc,
	): Promise<void> {
		const methodId = method.methodId;
		let revision = ownRevision;
		let takenBy: string | null;
		try {
			takenBy = await this.#cas<string | null>("createShippingMethod.live", async () => {
				const written = await this.#methodOwners.compareAndSet(methodId, revision, live());
				if (written.applied) return casDone<string | null>(null);
				const current = await this.#methodOwners.getVersioned(methodId);
				if (current === null) return casDone<string | null>(null);
				if (current.value.zoneId !== zoneId) return casDone<string | null>(current.value.zoneId);
				if (current.value.state !== "pending") return casDone<string | null>(null);
				revision = current.revision;
				return CAS_RETRY;
			});
		} catch (err) {
			// No ids or values: the error's name is enough to find this line.
			console.warn(
				`[otta] shipping rules: a created method's id claim was not set live ` +
					`(${err instanceof Error ? err.name : "unknown error"}); the method is stored and reachable`,
			);
			return;
		}
		if (takenBy === null) return;
		await this.#cas<void>("createShippingMethod.rollback", async () => {
			const held = await this.#heldZone(zoneId);
			const owner = await this.#methodOwners.get(methodId);
			if (owner?.zoneId === zoneId) return casDone(undefined);
			const embedded = held?.doc.methods[methodId];
			if (held === null || embedded === undefined || !sameMethodDoc(embedded, method)) {
				return casDone(undefined);
			}
			const written = await this.#zones.compareAndSet(
				zoneId,
				held.revision,
				withoutMethod(held.doc, methodId),
			);
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
		throw new ShippingMethodIdCollisionError(methodId, takenBy);
	}

	/** Whether a pending claim is older than the lease, by this store's clock. */
	#leaseExpired(claim: ShippingMethodOwnerDoc): boolean {
		const age = this.#clock.now().getTime() - new Date(claim.claimedAt).getTime();
		return age >= this.#claimAbandonAfterMs;
	}

	/**
	 * Give a method id back — never a LIVE method's, and only ever after the method
	 * has already left its zone.
	 *
	 * The ORDER is the guarantee, and it is exactly the reverse of the create's:
	 *
	 * 1. the caller has already committed the un-embed (or never embedded at all),
	 * 2. the claim is read HERE, after that write, so the revision this release is
	 *    pinned to is one observed after the method was gone,
	 * 3. the claim must still name the zone this call worked on — a peer that adopted
	 *    it for another zone keeps it,
	 * 4. that zone must not hold the method again — a peer that re-created the same id
	 *    keeps its claim,
	 * 5. `compareAndDelete` at the revision from step 2 — so an adoption or a
	 *    re-assertion that happened after that read makes this release refuse rather
	 *    than take a live claim away.
	 *
	 * Step 5 is what pairs with `createMethod`'s re-assertion: a peer that adopts the
	 * orphan bumps the revision immediately before its embed, so this release can no
	 * longer land, and the interleaving that would leave a method embedded with no
	 * claim is closed. A refusal means a peer re-claimed the id, which is the state
	 * this call wanted to reach anyway.
	 */
	async #releaseMethodClaim(methodId: string, expectedZoneId: string): Promise<void> {
		const current = await this.#methodOwners.getVersioned(methodId);
		if (current === null || current.value.zoneId !== expectedZoneId) return;
		// A pending claim is a peer's create in flight (it adopted the id after the
		// method left), not the claim of the method this delete removed.
		if (current.value.state === "pending") return;
		const holder = await this.#zones.get(current.value.zoneId);
		if (holder !== null && normalizeZoneDoc(holder).methods[methodId] !== undefined) return;
		await this.#methodOwners.compareAndDelete(methodId, current.revision);
	}

	/** Every zone document, paged, with the page ceiling as a typed failure. */
	async #scanZones(operation: string): Promise<ShippingZoneDoc[]> {
		const collected: ShippingZoneDoc[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxListPages; page++) {
			const result = await this.#zones.query({ limit: LIST_PAGE_SIZE, cursor });
			for (const { data } of result.items) collected.push(normalizeZoneDoc(data));
			if (!result.hasMore || result.cursor === undefined) return collected;
			cursor = result.cursor;
		}
		throw new ScanPageLimitError(operation, this.#maxListPages, collected.length, "maxListPages");
	}
}

/**
 * Whether two method documents are the same freshly created method — key order
 * aside. A method that has gained a rate since is not, and a rollback leaves it.
 */
function sameMethodDoc(a: ShippingMethodDoc, b: ShippingMethodDoc): boolean {
	return (
		a.methodId === b.methodId &&
		a.name === b.name &&
		a.type === b.type &&
		(a.taxable ?? true) === (b.taxable ?? true) &&
		Object.keys(a.rates).length === Object.keys(b.rates).length
	);
}
