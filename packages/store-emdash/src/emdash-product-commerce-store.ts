/**
 * `ProductCommerceStore` over the EmDash plugin-storage primitives.
 *
 * The SQL adapter this replaces leaned on four database features that do not
 * exist here, and each one becomes a document:
 *
 * | The SQL | Here |
 * |---|---|
 * | `INSERT … ON CONFLICT (product_id) DO UPDATE … WHERE <two guards>` | one `compareAndSet` on `product_commerce/{productId}` whose guards are computed in JS against the value it just read |
 * | the CAS on `updated_at` plus a zero-row classifier | the same classifier, in the same order, inside that compare-and-set — with the document revision as a second, cheaper staleness check |
 * | two **partial** unique indexes (`WHERE deleted_at IS NULL`, `WHERE orphaned_at IS NULL`) plus reciprocal cross-table checks | ONE `sku_owners/{sku}` claim document (ADR-0019 R4) |
 * | a written-down lock order over `product_commerce → inventory → product_variants` | variants EMBEDDED in the product document, so there is one revision to win and no order to get wrong; plus the intent-claim carry in `sku-stock-transfer.ts` |
 *
 * **The guard order is the specification, and it is unchanged.** For both guarded
 * editors: `not_found` (unknown or tombstoned) → same-key replay returns `ok` →
 * `stale` → the currency mismatches → apply. For the sku axis, on every writer:
 * `SkuConflictError` (another live sellable unit holds the sku) outranks
 * `SkuHeldStockError` (the source still has a live hold), which outranks
 * `SkuStockConflictError` (the target already has an inventory document). The
 * first is decided by the claim document, the other two inside the carry — which
 * is exactly the SQL adapter's order, and the reason it is written down here is
 * that nothing in the document model enforces it by construction.
 *
 * **What the lists can and cannot push into the store.** `query`'s filter is
 * AND-only with no substring, no negation and no OR (ADR-0019 §6). So:
 *
 * - the tombstone axis is an indexed THREE-state `lifecycle` field rather than a
 *   nullable `deletedAt`, because "tombstoned" is a negation of "null" and the
 *   algebra has none — and because a third state is needed anyway for a document
 *   that holds variants but no product row;
 * - `active` and `productKind` are indexed equalities, pushed down;
 * - `search` is a case-insensitive SUBSTRING on the title OR an exact match on the
 *   sku — an OR of which one half no index can serve — so it is resolved IN MEMORY
 *   over the rows the indexed axes narrowed;
 * - `lowStockThreshold` pairs each candidate with its `inventory` document. There
 *   is no join, so the matching set is resolved ONCE per request: the indexed
 *   axes and `search` pick the candidates that carry a sku, and their stock is
 *   read whichever way is cheaper — primary-key batches of skus, or the whole
 *   `inventory` collection paged into a map. A list and a count that overlap
 *   share that one resolution (issue #600).
 *
 * The scan is bounded exactly as the order store's is: reaching the page ceiling
 * with rows still owed is a typed `ScanPageLimitError`, never a silently short
 * list.
 */
import {
	InvalidLowStockThresholdError,
	InvalidProductFieldError,
	isProductTaxStatus,
	isValidLowStockThreshold,
	isWellFormedText,
	MissingProductIdError,
	MissingVariantKeyError,
	normalizeSkuClaimBudget,
	NO_TITLE,
	resolveTitleWrite,
	matchesEditWatermark,
	nextWatermarkIso,
	validateCommerceClock,
	upsertChangesOwnedFields,
	upsertVariantChangesOwnedFields,
	SkuConflictError,
	SkuHeldStockError,
	SkuStockConflictError,
	type ApplyVariantSyncInput,
	type Clock,
	type IdempotencyKey,
	type ProductCommerce,
	type ProductCommerceStore,
	type ProductCommerceUpdateResult,
	type ProductCommerceView,
	type ProductId,
	type ProductListFilter,
	type ProductListPage,
	type ProductListResult,
	type ProductVariant,
	type ProductVariantSummary,
	type ProductVariantUpdateResult,
	type RestoreProductCommerceOptions,
	type Sku,
	type UpdateProductCommerceFieldsInput,
	type UpdateProductVariantFieldsInput,
	type UpsertProductCommerceInput,
	type UpsertProductVariantInput,
	type VariantSyncResult,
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
import { uuidIdGen } from "./id-gen.js";
import {
	INVENTORY_COLLECTION,
	INVENTORY_MOVEMENTS_COLLECTION,
	type InventoryDoc,
} from "./inventory-documents.js";
import {
	codeUnitAsc,
	codeUnitDesc,
	hasProductRow,
	isOwnedBy,
	liveVariants,
	newShellProductDoc,
	newSkuOwnerDoc,
	newVariantDoc,
	normalizeProductDoc,
	owesCarry,
	PRODUCT_COMMERCE_COLLECTION,
	publishKeyFor,
	resolveProductCurrency,
	SKU_OWNERS_COLLECTION,
	toProductCommerce,
	toProductSummary,
	toProductVariant,
	toVariantSummary,
	type PendingRenameDoc,
	type ProductCommerceDoc,
	type ProductVariantDoc,
	type SkuOwnerDoc,
	type SkuOwnerRef,
} from "./product-commerce-documents.js";
import {
	SkuStockTransfer,
	skuTransferToken,
	type SkuRenameLedgerDoc,
} from "./sku-stock-transfer.js";
import {
	IN_BATCH,
	readIdBatch,
	readIndexedIds,
	type OrderBy,
	type StorageAccess,
	type StorageCollection,
	type UpdateIfArgs,
	type WhereClause,
	type WhereValue,
} from "./storage-access.js";

/** The host clamps `limit` at 100, so a scan pages at the ceiling. */
const LIST_PAGE_SIZE = 100;

/** Default page ceiling for a bounded scan. 1000 × 100 pointers. */
const MAX_LIST_PAGES = 1000;

/**
 * How old a live sku claim that nothing backs must be before another owner may take
 * it over.
 *
 * The claim document is written ONE round trip before the product document that will
 * hold the sku, so a process that dies in between leaves a live claim nothing
 * references — and, if the write was a rename, an empty inventory document under the
 * target. Both are durable, and neither `finally` nor a retry can reach them: the
 * process is gone. Without a way out, that sku is wedged for good, which is exactly
 * the "any replayer completes it" contract this design rests on.
 *
 * A lease is the way out, and the age is the only signal available: an in-flight
 * claim is milliseconds old, a dead one is not. A minute is far beyond the worst
 * legitimate case — the whole retry budget is `CAS_MAX_ATTEMPTS` attempts with sleeps
 * capped at `CAS_MAX_DELAY_MS`, well under two seconds — and short enough that a
 * merchant retrying a crashed rename is not told to come back tomorrow.
 *
 * It is NOT a general unlock. A claim whose owner holds the sku, and a claim whose
 * owner still OWES a stock carry away from it, are never taken over at any age.
 */
const CLAIM_ABANDON_AFTER_MS = 60_000;

/**
 * The most sku'd sizes one variant sync releases claim by claim when it drops them
 * (#637). A save that drops more releases NONE of them. Each release is two calls,
 * and it buys little: an orphan's claim is backed by nothing, so the next unit to
 * ask for the sku takes it over by the lease. What skipping costs is a refusal
 * while the claim is younger than {@link CLAIM_ABANDON_AFTER_MS}. That age counts
 * from when the claim was last taken, not from the drop, so a sku a size had held
 * for a minute or more is free at once.
 */
const SYNC_MAX_RELEASES = 4;

/** What one release costs: the pinned read before the drop, the write after it. */
const RELEASE_CALLS = 2;

/**
 * What a claim costs a variant sync when it cannot be taken in one guarded write
 * and goes through `#claimSku` (#637): a read and a write for one nobody holds; for
 * one a dead writer left, also its owner's row, the give-back and, at worst, the
 * withdrawal of the inventory row it had created.
 */
const FREE_CLAIM_CALLS = 2;
const DEAD_CLAIM_CALLS = 9;

export interface EmdashProductCommerceStoreOptions {
	/**
	 * The collections the plugin descriptor declared. Both
	 * `PRODUCT_COMMERCE_COLLECTIONS` entries AND the `inventory` /
	 * `inventory_movements` entries of `INVENTORY_COLLECTIONS` must be present:
	 * the stock projections and the rename carry read and write the inventory
	 * documents, which this store shares with `EmdashInventoryStore` rather than
	 * duplicating.
	 */
	storage: StorageAccess;
	/** Timestamps come from here, never from `Date.now()` directly. */
	clock: Clock;
	/** Override the compare-and-set attempt ceiling (see `CAS_MAX_ATTEMPTS`). */
	maxCasAttempts?: number;
	/** Observer for the attempt depth each step spent — how contention is measured. */
	onCasAttempts?: (operation: string, attempts: number) => void;
	/** Override the retry backoff sleep (a suite on fake timers supplies its own). */
	sleep?: CasRetryOptions["sleep"];
	/** Override the backoff jitter source, to make a retry schedule deterministic. */
	random?: CasRetryOptions["random"];
	/** Page ceiling for the admin list's bounded scan. Default 1000. */
	maxListPages?: number;
	/**
	 * Override the sku-claim lease, in milliseconds. Defaults to
	 * {@link CLAIM_ABANDON_AFTER_MS}; see that constant for why 60 s, and lower it only
	 * where the whole retry budget is known to be shorter.
	 */
	claimAbandonAfterMs?: number;
}

/**
 * What the sku axis of ONE applying write decided, before it commits.
 *
 * The carry is deliberately NOT run yet: it runs after the product document's
 * compare-and-set wins, and this is what that write records as its intent. See
 * {@link PendingRenameDoc}.
 */
interface SkuPreparation {
	/** The carry to record and then run, or null when this write moves no stock. */
	readonly carry: PendingRenameDoc | null;
	/**
	 * The sku claim this write is standing on, to be RE-ASSERTED immediately before the
	 * product document commits. Null when the write took no claim.
	 */
	readonly hold: SkuHold | null;
}

/**
 * A sku claim this call holds, and the revision it last saw it at.
 *
 * The revision is what turns "we claimed it earlier" into a checkable fact at commit
 * time: a compare-and-set at that revision both proves the claim is still ours and
 * re-stamps its lease. See {@link EmdashProductCommerceStore.#heartbeatClaim}.
 */
interface SkuHold {
	readonly sku: string;
	readonly revision: string;
	readonly doc: SkuOwnerDoc;
}

/** Tracks the exact revision this call may withdraw if it did not commit. */
interface SkuClaimLedger {
	claim: SkuHold | null;
	committed: boolean;
}

/**
 * What a LIVE claim held by somebody else actually means.
 *
 *  - `"held"` — the owner's live product row (or non-orphaned variant) carries this
 *    sku. The refusal is a statement of fact.
 *  - `"owed"` — the owner no longer carries the sku but still OWES a stock carry away
 *    from it: its units are mid-move and belong to that carry. Never taken over, at
 *    any age.
 *  - `"in-flight"` — nothing backs it and it is younger than the lease: a writer one
 *    round trip from committing the document that will back it.
 *  - `"abandoned"` — nothing backs it, nothing owes it, and it is older than the
 *    lease. The writer that took it is gone; the claim may be taken over.
 */
type ClaimStatus = "held" | "owed" | "in-flight" | "abandoned";

/**
 * A claim a variant sync took for one resurrect, kept across the retries of that
 * one call so a lost product write does not pay for the claims twice (#637).
 *
 * It stays good only for the ORPHANING it was taken under, which `orphanedAt` and
 * `updatedAt` name. If the size came back and was dropped again meanwhile, that
 * later drop may have a release in flight, pinned to a claim revision newer than
 * this one, and only a fresh write to the claim defeats it.
 */
interface SyncClaim {
	readonly sku: string;
	readonly claimedAt: string;
	readonly createsTarget?: boolean;
	readonly allocationId?: string;
	readonly orphanedAt: string | null;
	readonly updatedAt: string;
}

/**
 * The first claim state this `applyVariantSync` call saw for one orphaning,
 * read AFTER the product document already recorded that orphaning. If a later
 * retry of the same orphaning sees the claim live, fresh, still ours, with no
 * new rename allocation, and with `claimedAt` strictly past this baseline, a
 * peer delivery already renewed it and defeated any in-flight release from the
 * drop.
 */
interface SyncSeenClaim {
	readonly sku: string;
	readonly claimedAt: string | null;
	readonly createsTarget?: boolean;
	readonly allocationId?: string;
	readonly orphanedAt: string | null;
	readonly updatedAt: string;
}

/** What one `applyVariantSync` call has taken and spent, across its retries. */
interface SyncClaims {
	/** By variant key. */
	readonly held: Map<string, SyncClaim>;
	/** By variant key. */
	readonly seen: Map<string, SyncSeenClaim>;
	readonly budget: number;
	spent: number;
}

/** The current claim, and whether this call is responsible for cleanup. */
interface SkuClaim extends SkuHold {
	readonly createdNow: boolean;
}

export class EmdashProductCommerceStore implements ProductCommerceStore {
	readonly #products: StorageCollection<ProductCommerceDoc>;
	readonly #skuOwners: StorageCollection<SkuOwnerDoc>;
	readonly #inventory: StorageCollection<InventoryDoc>;
	readonly #transfer: SkuStockTransfer;
	readonly #clock: Clock;
	readonly #retry: CasRetryOptions;
	readonly #maxListPages: number;
	readonly #claimAbandonAfterMs: number;
	/** The low-stock resolutions running right now, by filter; see {@link #lowStockMatches}. */
	readonly #lowStockInFlight = new Map<string, Promise<LowStockMatches>>();

	constructor(options: EmdashProductCommerceStoreOptions) {
		this.#products = collectionOf<ProductCommerceDoc>(options.storage, PRODUCT_COMMERCE_COLLECTION);
		this.#skuOwners = collectionOf<SkuOwnerDoc>(options.storage, SKU_OWNERS_COLLECTION);
		this.#inventory = collectionOf<InventoryDoc>(options.storage, INVENTORY_COLLECTION);
		this.#clock = options.clock;
		this.#retry = {
			maxAttempts: options.maxCasAttempts,
			onAttempts: options.onCasAttempts,
			sleep: options.sleep,
			random: options.random,
		};
		this.#maxListPages = options.maxListPages ?? MAX_LIST_PAGES;
		this.#claimAbandonAfterMs = options.claimAbandonAfterMs ?? CLAIM_ABANDON_AFTER_MS;
		this.#transfer = new SkuStockTransfer({
			inventory: this.#inventory,
			// The rename ledger shares `inventory_movements` with the per-key movement
			// claims but never their id space; see `SkuRenameLedgerDoc`.
			ledger: collectionOf<SkuRenameLedgerDoc>(options.storage, INVENTORY_MOVEMENTS_COLLECTION),
			clock: options.clock,
			retry: this.#retry,
		});
	}

	/**
	 * Finish a sku carry that `inventory/{sku}` still has stamped — the sweeper and
	 * replayer entry point, exposed because the coupling it completes is the one
	 * thing in this store that spans two documents.
	 *
	 * Returns true when a stamp was found and completed. Safe to call on any sku at
	 * any time: with no stamp it is a single read.
	 */
	completePendingSkuTransfer(sku: string): Promise<boolean> {
		return this.#transfer.completePending(sku);
	}

	/**
	 * Finish every stock carry `product_commerce/{productId}` still records — the
	 * sweeper's entry point for the coupling the port cannot make atomic, and the
	 * same completion the next ordinary write on this product would perform.
	 *
	 * Returns how many recorded carries it was able to finish. A live source hold
	 * or a full target leaves the carry recorded and the units on the source.
	 *
	 * Idempotent, and safe to run concurrently with itself and with a write: the
	 * move's own token guards the target's credit and the source's clear, so a second
	 * run moves nothing.
	 */
	async completeRecordedRenames(productId: ProductId): Promise<number> {
		const doc = await this.#products.get(productId);
		if (doc === null) return 0;
		const normalized = normalizeProductDoc(doc);
		let finished = 0;
		const settle = async (
			records: Record<string, PendingRenameDoc> | undefined,
			ref: SkuOwnerRef,
			clear: (token: string) => Promise<boolean>,
		): Promise<void> => {
			await this.#settleRecorded(records, ref, (token) => {
				finished++;
				return clear(token);
			});
		};
		await settle(normalized.pendingRenames, { kind: "product", productId }, (token) =>
			this.#clearProductStamp(productId, token),
		);
		for (const variant of Object.values(normalized.variants)) {
			await settle(
				variant.pendingRenames,
				{ kind: "variant", productId, variantKey: variant.variantKey },
				(token) => this.#clearVariantStamp(productId, variant.variantKey, token),
			);
		}
		return finished;
	}

	// -- reads -----------------------------------------------------------------

	async getByProductId(productId: ProductId): Promise<ProductCommerce | null> {
		const doc = await this.#products.get(productId);
		if (doc === null || !hasProductRow(doc)) return null;
		return toProductCommerce(doc);
	}

	/**
	 * Bulk snapshot read: the RAW row per id, with `getByProductId`'s semantics and
	 * NOT `listCommerceByIds`'s — a soft-deleted, unpriced or sku-less row comes
	 * back as-is, because every caller does its own per-line checks.
	 *
	 * Missing ids are ABSENT from the map, never null; duplicates collapse. The
	 * reads are issued together, which is the document store's version of the one
	 * round trip this method exists to buy.
	 */
	async getManyByProductId(productIds: ProductId[]): Promise<Map<ProductId, ProductCommerce>> {
		const result = new Map<ProductId, ProductCommerce>();
		for (const doc of await this.#readProductDocs(productIds)) {
			if (!hasProductRow(doc)) continue;
			result.set(doc.productId, toProductCommerce(doc));
		}
		return result;
	}

	/**
	 * Live product rows by their own sku (port doc; issue #111), through the
	 * `sku_owners/{sku}` claim — the one place a sku points back at its owner, since
	 * product documents are keyed and indexed by product id, never by sku.
	 *
	 * A claim alone is not proof: it is written one round trip before the document
	 * that holds the sku, so a crashed writer can leave a live claim nothing backs.
	 * The owner's document is therefore read back and must still be live AND still
	 * carry this sku. A variant's claim never answers (see the port).
	 */
	async getProductIdsBySku(skus: Sku[]): Promise<Map<Sku, ProductId>> {
		const unique = [...new Set(skus)];
		const result = new Map<Sku, ProductId>();
		const candidates = new Map<Sku, ProductId>();
		for (let i = 0; i < unique.length; i += IN_BATCH) {
			const chunk = unique.slice(i, i + IN_BATCH);
			const claims = await readIdBatch(this.#skuOwners, chunk);
			for (const s of chunk) {
				const claim = claims.get(s);
				if (claim?.live && claim.ownerKind === "product") candidates.set(s, claim.ownerId);
			}
		}
		if (candidates.size === 0) return result;
		const docs = new Map(
			(await this.#readProductDocs([...candidates.values()])).map((doc) => [doc.productId, doc]),
		);
		for (const [s, owner] of candidates) {
			const doc = docs.get(owner);
			if (doc === undefined || doc.lifecycle !== "live" || doc.sku !== s) continue;
			result.set(s, owner);
		}
		return result;
	}

	/**
	 * Batch catalog read: a view per commerce-complete LIVE row (sku and price
	 * set), inactive rows included and FLAGGED — the store reports state, and the
	 * purchasability decision lives in the plugin's join.
	 *
	 * `inStock` is the coarse `onHand > 0`, resolved inside the store from the
	 * inventory documents rather than handed back to the caller as a second
	 * round trip. That is the invariant the port protects; what it cannot ask a
	 * document store for is a single statement.
	 */
	async listCommerceByIds(productIds: ProductId[]): Promise<ProductCommerceView[]> {
		// Narrowed by a LOOP rather than by `filter`, so the compiler carries the guard
		// through: a predicate-filtered array forgets that `sku` and `price` are non-null
		// and the code would need a cast to say what the guard already proved.
		const sellable: ProductCommerceView[] = [];
		for (const doc of await this.#readCatalogDocs(productIds)) {
			if (doc.lifecycle !== "live") continue;
			const { sku, price } = doc;
			if (sku === null || price === null) continue;
			sellable.push({
				productId: doc.productId,
				sku,
				price,
				title: doc.title,
				compareAtPrice: doc.compareAtPrice,
				taxClass: doc.taxClass,
				// A document written before PR 2b has no status: it was always taxable.
				taxStatus: isProductTaxStatus(doc.taxStatus) ? doc.taxStatus : "taxable",
				active: doc.active,
				inStock: false,
			});
		}
		const first = sellable[0];
		if (productIds.length === 1 && sellable.length === 1 && first !== undefined) {
			first.inStock = ((await this.#inventory.get(first.sku))?.onHand ?? 0) > 0;
		} else if (first !== undefined) {
			const stock = await this.findOnHandBySku(sellable.map((row) => row.sku));
			for (const row of sellable) row.inStock = (stock.get(row.sku) ?? 0) > 0;
		}
		return sellable;
	}

	/** One clean key can use an equality read. Wrappers and legacy ids keep the field query. */
	#readCatalogDocs(productIds: readonly ProductId[]): Promise<ProductCommerceDoc[]> {
		const id = productIds[0];
		if (
			productIds.length !== 1 ||
			id === undefined ||
			!this.#products.getMany ||
			!isWellFormedText(id)
		) {
			return this.#readProductDocs(productIds);
		}
		return this.#products
			.get(id)
			.then((doc) => (doc !== null && doc.productId === id ? [doc] : []));
	}

	/** Read the stored documents. Each read projection applies its own legacy defaults. */
	#readProductDocs(productIds: readonly ProductId[]): Promise<ProductCommerceDoc[]> {
		return readIndexedIds(this.#products, "productId", productIds);
	}

	async listVariants(productId: ProductId): Promise<ProductVariantSummary[]> {
		const doc = await this.#products.get(productId);
		if (doc === null) return [];
		const variants = Object.values(normalizeProductDoc(doc).variants).toSorted((a, b) =>
			codeUnitAsc(a.variantKey, b.variantKey),
		);
		const stock = await this.findOnHandBySku(skusOf(variants));
		return variants.map((variant) =>
			toVariantSummary(
				productId,
				variant,
				variant.sku === null ? null : (stock.get(variant.sku) ?? null),
			),
		);
	}

	async countByTaxClass(taxClassId: string): Promise<number> {
		return this.#products.count({ lifecycle: "live", taxClass: taxClassId });
	}

	// -- the admin list --------------------------------------------------------

	async listProducts(filter: ProductListFilter, page: ProductListPage): Promise<ProductListResult> {
		assertValidLowStockThreshold(filter);
		const cursor = page.cursor ?? null;
		// `limit + 1` is the port's own next-page probe: one row past the page decides
		// whether `nextCursor` is a position or null.
		const wanted = page.limit + 1;
		if (filter.lowStockThreshold !== undefined) {
			// Started before the first await, so a count issued beside this list joins it.
			const { rows, onHand } = await this.#lowStockMatches(filter);
			return pageOf(
				rows.filter((doc) => isAfterCursor(doc, cursor)),
				page.limit,
				async () => onHand,
			);
		}
		const scanned = await this.#scanProducts(
			"listProducts",
			productListWhere(filter, cursor),
			{ createdAt: "desc" },
			wanted,
			(doc) => isAfterCursor(doc, cursor) && matchesSearch(doc, filter),
		);
		// The scan drained past its boundary tie group, so the code-unit slice in
		// `pageOf` cannot drop a tied row the host's collation ordered differently.
		return pageOf(scanned, page.limit, (skus) => this.findOnHandBySku(skus));
	}

	/**
	 * The count that captions the page — the SAME predicate, by construction.
	 *
	 * When every axis of the filter is indexable it is ONE `count()`. When the
	 * filter carries a `search` or a `lowStockThreshold` — the two axes the filter
	 * algebra cannot express — the count resolves the whole matching set and
	 * counts it, because a cardinality over a predicate the store cannot push down
	 * has no cheaper honest answer. The indexed axes still narrow what is scanned.
	 */
	async countProducts(filter: ProductListFilter): Promise<number> {
		assertValidLowStockThreshold(filter);
		const where = productListWhere(filter, null);
		if (filter.search === undefined && filter.lowStockThreshold === undefined) {
			return this.#products.count(where);
		}
		if (filter.lowStockThreshold !== undefined) {
			return (await this.#lowStockMatches(filter)).rows.length;
		}
		const matched = await this.#scanProducts(
			"countProducts",
			where,
			{ createdAt: "desc" },
			Number.POSITIVE_INFINITY,
			(doc) => matchesSearch(doc, filter),
		);
		return matched.length;
	}

	/**
	 * Page the `product_commerce` index under one where clause, keeping the
	 * documents `keep` accepts, until `need` of them are collected or the pages run
	 * out.
	 *
	 * The host's own cursor drives the paging INSIDE one call, which is safe here
	 * for the reason it is not safe across calls: the row it re-reads to seek is a
	 * row this same call just read. Across calls the port's value-position cursor
	 * is used instead.
	 *
	 * Reaching the budget with pages unread and rows still owed is a typed
	 * {@link ScanPageLimitError}, never a silently short list.
	 */
	async #scanProducts(
		operation: string,
		where: WhereClause,
		orderBy: OrderBy,
		need: number,
		keep: (doc: ProductCommerceDoc) => boolean,
	): Promise<ProductCommerceDoc[]> {
		const collected: ProductCommerceDoc[] = [];
		// The `createdAt` of the row that reached `need`. Once set, the scan keeps
		// draining until the FIRST row with a different `createdAt`: the ordering is on
		// `createdAt` alone, so stopping at `need` would make the page boundary depend
		// on the host's collation for `productId`.
		let boundary: string | null = null;
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxListPages; page++) {
			const result = await this.#products.query({ where, orderBy, limit: LIST_PAGE_SIZE, cursor });
			for (const { data } of result.items) {
				const doc = normalizeProductDoc(data);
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

	/**
	 * Every row a `lowStockThreshold` filter accepts, and the stock it was decided
	 * on — resolved once and shared by every call that overlaps it.
	 *
	 * The admin page issues its list and its count in parallel under one filter, so
	 * they join one resolution, keyed by the filter. Joining a resolution that is
	 * already running is indistinguishable from one started a moment earlier; once
	 * it settles, or fails, the next call resolves afresh, so nothing is cached past
	 * the calls that overlapped it.
	 */
	#lowStockMatches(filter: ProductListFilter): Promise<LowStockMatches> {
		const key = lowStockKey(filter);
		const running = this.#lowStockInFlight.get(key);
		if (running !== undefined) return running;
		const read = this.#resolveLowStock(filter).finally(() => {
			if (this.#lowStockInFlight.get(key) === read) this.#lowStockInFlight.delete(key);
		});
		this.#lowStockInFlight.set(key, read);
		return read;
	}

	/**
	 * The candidates are the rows the indexed axes and `search` accept that carry a
	 * sku — a row with none is unknown stock and never low, so it costs no read.
	 * Their stock is then read the CHEAPER way: batches of distinct skus, or the
	 * whole `inventory` collection paged at the ceiling into a map (as
	 * `EmdashReportingStore.lowStock` reads it), decided against the collection's
	 * `count()` read beside the candidate scan. Either way a sku with no document
	 * has no entry, so it stays unknown.
	 */
	async #resolveLowStock(filter: ProductListFilter): Promise<LowStockMatches> {
		const threshold = filter.lowStockThreshold ?? Number.NaN;
		const [inventoryDocs, candidates] = await Promise.all([
			this.#inventory.count(),
			this.#scanProducts(
				"lowStock",
				productListWhere(filter, null),
				{ createdAt: "desc" },
				Number.POSITIVE_INFINITY,
				(doc) => doc.sku !== null && matchesSearch(doc, filter),
			),
		]);
		const skus = [...new Set(skusOf(candidates))];
		const batches = this.#inventory.getMany ? Math.ceil(skus.length / IN_BATCH) : skus.length;
		const mapPages = Math.max(1, Math.ceil(inventoryDocs / LIST_PAGE_SIZE));
		const onHand =
			skus.length === 0
				? new Map<string, number>()
				: mapPages <= batches && mapPages <= this.#maxListPages
					? await this.#readStockMap()
					: await this.findOnHandBySku(skus);
		const rows = candidates.filter((doc) => {
			const count = doc.sku === null ? undefined : onHand.get(doc.sku);
			return count !== undefined && count <= threshold;
		});
		return { rows, onHand };
	}

	/** Every sku's on-hand count, paged out of `inventory` at the page ceiling. */
	async #readStockMap(): Promise<ReadonlyMap<string, number>> {
		const onHand = new Map<string, number>();
		let cursor: string | undefined;
		for (let page = 0; page < this.#maxListPages; page++) {
			const result = await this.#inventory.query({ limit: LIST_PAGE_SIZE, cursor });
			for (const { id, data } of result.items) onHand.set(id, data.onHand);
			if (!result.hasMore || result.cursor === undefined) return onHand;
			cursor = result.cursor;
		}
		throw new ScanPageLimitError("lowStockMap", this.#maxListPages, onHand.size, "maxListPages");
	}

	/** Batch stock for catalog projections and admin summaries. A missing
	 *  inventory row has no entry, distinct from a known count of zero. */
	async findOnHandBySku(skus: readonly string[]): Promise<ReadonlyMap<string, number>> {
		const unique = [...new Set(skus)];
		const onHand = new Map<string, number>();
		for (let at = 0; at < unique.length; at += IN_BATCH) {
			const docs = await readIdBatch(this.#inventory, unique.slice(at, at + IN_BATCH));
			for (const [sku, doc] of docs) onHand.set(sku, doc.onHand);
		}
		return onHand;
	}

	// -- upsert: the CMS-sync / integrator channel -----------------------------

	/**
	 * Insert-or-update by product id, idempotent under `key` and order-aware under
	 * `contentUpdatedAt` — the SQL adapter's two `DO UPDATE … WHERE` guards, read
	 * off the same document the write commits against.
	 *
	 * THE SKU-RENAME RULE binds this writer exactly as it binds the guarded editor,
	 * because it is a property of the `sku` column: a write that CHANGES the row's
	 * sku takes the new sku's claim, carries the stock, and releases the old claim.
	 * A write that changes nothing, applies nothing, or sets the FIRST sku on a row
	 * that had none carries nothing — the carry follows the ROW's before/after sku,
	 * never the input's.
	 */
	async upsert(input: UpsertProductCommerceInput, key: IdempotencyKey): Promise<ProductCommerce> {
		if (typeof input.productId !== "string" || input.productId.length === 0) {
			throw new MissingProductIdError();
		}
		const ref: SkuOwnerRef = { kind: "product", productId: input.productId };
		const ledger: SkuClaimLedger = {
			claim: null,
			committed: false,
		};
		try {
			return await this.#upsertApplying(input, key, ref, ledger);
		} finally {
			if (!ledger.committed) await this.#undoClaims(ledger, ref);
		}
	}

	#upsertApplying(
		input: UpsertProductCommerceInput,
		key: IdempotencyKey,
		ref: SkuOwnerRef,
		ledger: SkuClaimLedger,
	): Promise<ProductCommerce> {
		const clearStamp = (token: string): Promise<boolean> =>
			this.#clearProductStamp(input.productId, token);
		return this.#cas("upsertProduct", async () => {
			const current = await this.#products.getVersioned(input.productId);
			const doc = current === null ? null : normalizeProductDoc(current.value);

			if (doc !== null && hasProductRow(doc)) {
				if (doc.idempotencyKey === key) {
					await this.#settleRecorded(doc.pendingRenames, ref, clearStamp, key);
					return casDone(toProductCommerce(doc));
				}
				// A strictly older content watermark is a delayed/re-ordered delivery; it
				// never overwrites fresher data.
				if (
					input.contentUpdatedAt !== undefined &&
					doc.contentUpdatedAt !== null &&
					input.contentUpdatedAt < doc.contentUpdatedAt
				) {
					return casDone(toProductCommerce(doc));
				}
				// Checked on every applying write, even one that keeps its token: the sku
				// claim and a recorded carry below both write before the product does.
				const clock = validateCommerceClock(this.#clock.now());
				const applied: ProductCommerceDoc = {
					...doc,
					sku: input.sku ?? doc.sku,
					price: input.price ?? doc.price,
					...resolveTitleWrite(input, {
						title: doc.title,
						titleRejection: doc.titleRejection ?? null,
					}),
					taxClass: input.taxClass !== undefined ? input.taxClass : doc.taxClass,
					weightGrams: input.weightGrams !== undefined ? input.weightGrams : doc.weightGrams,
					lengthMm: input.lengthMm !== undefined ? input.lengthMm : doc.lengthMm,
					widthMm: input.widthMm !== undefined ? input.widthMm : doc.widthMm,
					heightMm: input.heightMm !== undefined ? input.heightMm : doc.heightMm,
					productKind: input.productKind ?? doc.productKind,
					idempotencyKey: key,
					contentUpdatedAt: input.contentUpdatedAt ?? doc.contentUpdatedAt,
				};
				// `updatedAt` is the guarded edit's watermark, so it moves only when an owned
				// field did (#153). A content-only CMS save, or a save redelivered after the
				// publish overwrote its key, still stamps the key and the sync watermark
				// above — ordering and once-only replay are unchanged — but leaves an open
				// Pricing & inventory form saveable.
				const updatedAt = upsertChangesOwnedFields(doc, applied)
					? nextWatermarkIso(doc.updatedAt, clock)
					: doc.updatedAt;
				// Only an APPLYING write takes a sku or moves stock: every no-op above
				// returned already, which is the position the SQL adapter's skipped
				// `DO UPDATE` occupies by construction.
				// Carries an earlier write recorded but did not finish are completed before
				// this one moves the same skus; see `#settleRecorded`.
				const owed = await this.#settleRecorded(doc.pendingRenames, ref, clearStamp);
				EmdashProductCommerceStore.#refuseWhileOwed(owed, doc.sku, input.sku);
				const prepared = await this.#prepareSku(ledger, ref, doc.sku, input.sku, key);
				if (prepared === null) return CAS_RETRY;
				const next: ProductCommerceDoc = {
					...applied,
					pendingRenames: EmdashProductCommerceStore.#withRecord(
						doc.pendingRenames,
						prepared.carry,
					),
					updatedAt,
				};
				if (current === null) throw new Error("unreachable: a read row has a revision");
				// The claim is re-asserted HERE, adjacent to the commit, so a takeover that
				// happened while this call was in flight refuses it instead of letting two
				// live rows name one sku.
				if (
					prepared.hold !== null &&
					(await this.#heartbeatClaim(prepared.hold, ledger)) === null
				) {
					return CAS_RETRY;
				}
				const written = await this.#products.compareAndSet(input.productId, current.revision, next);
				if (!written.applied) return CAS_RETRY;
				ledger.committed = true;
				await this.#settleWrite(prepared, ref, clearStamp);
				return casDone(toProductCommerce(next));
			}

			// No product row yet — either no document at all, or a shell a variant
			// created. Both are a CREATE, and neither has a prior sku to move from.
			const clock = validateCommerceClock(this.#clock.now());
			const now = clock.toISOString();
			const updatedAt = nextWatermarkIso(doc?.updatedAt ?? null, clock);
			const prepared = await this.#prepareSku(ledger, ref, null, input.sku, key);
			if (prepared === null) return CAS_RETRY;
			const base = doc ?? newShellProductDoc(input.productId, now);
			const created: ProductCommerceDoc = {
				...base,
				lifecycle: "live",
				sku: input.sku ?? null,
				price: input.price ?? null,
				...resolveTitleWrite(input, NO_TITLE),
				taxClass: input.taxClass ?? null,
				taxStatus: "taxable",
				// compare-at / cost / inventory-policy are EDIT-ONLY: a fresh row starts at
				// their defaults, and a later upsert preserves them (they are not on the
				// sync input at all).
				compareAtPrice: null,
				unitCost: null,
				inventoryPolicy: "deny",
				weightGrams: input.weightGrams ?? null,
				lengthMm: input.lengthMm ?? null,
				widthMm: input.widthMm ?? null,
				heightMm: input.heightMm ?? null,
				productKind: input.productKind ?? "physical",
				// Edit-only, like compare-at: the sync input has no download file.
				downloadAsset: null,
				active: false,
				publishKey: "inactive",
				deletedAt: null,
				idempotencyKey: key,
				contentUpdatedAt: input.contentUpdatedAt ?? null,
				activeUpdatedAt: null,
				createdAt: now,
				// A shell a variant wrote already carries a stamp; never step behind it.
				updatedAt,
			};
			if (prepared.hold !== null && (await this.#heartbeatClaim(prepared.hold, ledger)) === null) {
				return CAS_RETRY;
			}
			const written = await this.#products.compareAndSet(
				input.productId,
				current?.revision ?? null,
				created,
			);
			if (!written.applied) return CAS_RETRY;
			ledger.committed = true;
			await this.#settleWrite(prepared, ref, clearStamp);
			return casDone(toProductCommerce(created));
		});
	}

	// -- the guarded admin edit ------------------------------------------------

	/**
	 * The optimistic compare-and-set edit, with the port's zero-row classifier in
	 * the order it pins: not_found → same-key replay `ok` → `stale` → the three
	 * currency mismatches → apply.
	 *
	 * The download-file refusal (no file on a physical product) sits between the
	 * currency guards and the apply, as the port's step 5, and throws.
	 *
	 * The `expectedUpdatedAt` comparison is the port's guard and stays exactly
	 * that: equality with the token a reader was given. The document's own revision is a
	 * second, cheaper staleness check that only ever causes a RETRY — it can never
	 * turn an applying edit into a `stale` answer, because the classifier is
	 * re-derived from the freshly read document on every attempt.
	 */
	async updateCommerceFields(
		input: UpdateProductCommerceFieldsInput,
		key: IdempotencyKey,
		expectedUpdatedAt: string,
	): Promise<ProductCommerceUpdateResult> {
		const ref: SkuOwnerRef = { kind: "product", productId: input.productId };
		const ledger: SkuClaimLedger = {
			claim: null,
			committed: false,
		};
		try {
			return await this.#editApplying(input, key, expectedUpdatedAt, ref, ledger);
		} finally {
			if (!ledger.committed) await this.#undoClaims(ledger, ref);
		}
	}

	#editApplying(
		input: UpdateProductCommerceFieldsInput,
		key: IdempotencyKey,
		expectedUpdatedAt: string,
		ref: SkuOwnerRef,
		ledger: SkuClaimLedger,
	): Promise<ProductCommerceUpdateResult> {
		const clearStamp = (token: string): Promise<boolean> =>
			this.#clearProductStamp(input.productId, token);
		return this.#cas("updateCommerceFields", async () => {
			const current = await this.#products.getVersioned(input.productId);
			const doc = current === null ? null : normalizeProductDoc(current.value);

			// 1. An edit is not a create: unknown or tombstoned is not_found, AHEAD of
			//    the replay check, so a same-key replay arriving after a soft delete
			//    reports not_found rather than a spurious ok over a tombstone.
			if (doc === null || doc.lifecycle !== "live") {
				return casDone<ProductCommerceUpdateResult>({ ok: false, reason: "not_found" });
			}
			if (current === null) throw new Error("unreachable: a read row has a revision");
			// 2. Replay precedence over the CAS, so a double-submitted rename moves the
			//    units exactly once.
			if (doc.idempotencyKey === key) {
				await this.#settleRecorded(doc.pendingRenames, ref, clearStamp, key);
				return casDone<ProductCommerceUpdateResult>({ ok: true, product: toProductCommerce(doc) });
			}
			// 3. The port's lost-update guard.
			if (!matchesEditWatermark(doc.updatedAt, expectedUpdatedAt)) {
				return casDone<ProductCommerceUpdateResult>({
					ok: false,
					reason: "stale",
					current: toProductCommerce(doc),
				});
			}
			// 4. Currency integrity, on all three sub-axes.
			const mismatch = productCurrencyMismatch(doc, input);
			if (mismatch) {
				return casDone<ProductCommerceUpdateResult>({
					ok: false,
					reason: "currency_mismatch",
					current: toProductCommerce(doc),
				});
			}

			// 5. No download file on a physical product (issue #376), judged on the row
			//    as it WOULD be after this edit, and before any sku claim is taken so a
			//    refusal leaves nothing to undo.
			const nextKind = input.productKind ?? doc.productKind;
			const nextAsset =
				input.downloadAsset !== undefined ? input.downloadAsset : (doc.downloadAsset ?? null);
			if (nextKind === "physical" && nextAsset !== null) {
				throw new InvalidProductFieldError(
					"downloadAsset",
					"a physical product cannot carry a download file",
				);
			}

			// 6. Apply.
			const updatedAt = nextWatermarkIso(doc.updatedAt, validateCommerceClock(this.#clock.now()));
			const owed = await this.#settleRecorded(doc.pendingRenames, ref, clearStamp);
			EmdashProductCommerceStore.#refuseWhileOwed(owed, doc.sku, input.sku);
			const prepared = await this.#prepareSku(ledger, ref, doc.sku, input.sku, key);
			if (prepared === null) return CAS_RETRY;
			const next: ProductCommerceDoc = {
				...doc,
				pendingRenames: EmdashProductCommerceStore.#withRecord(doc.pendingRenames, prepared.carry),
				sku: input.sku ?? doc.sku,
				price: input.price ?? doc.price,
				// `title` is ABSENT from this input by design (ADR-0013): the CMS sync is
				// its sole writer, so an edit always preserves it.
				taxClass: input.taxClass !== undefined ? input.taxClass : doc.taxClass,
				compareAtPrice:
					input.compareAtPrice !== undefined ? input.compareAtPrice : doc.compareAtPrice,
				unitCost: input.unitCost !== undefined ? input.unitCost : doc.unitCost,
				inventoryPolicy:
					input.inventoryPolicy !== undefined ? input.inventoryPolicy : doc.inventoryPolicy,
				taxStatus: input.taxStatus ?? doc.taxStatus ?? "taxable",
				weightGrams: input.weightGrams !== undefined ? input.weightGrams : doc.weightGrams,
				lengthMm: input.lengthMm !== undefined ? input.lengthMm : doc.lengthMm,
				widthMm: input.widthMm !== undefined ? input.widthMm : doc.widthMm,
				heightMm: input.heightMm !== undefined ? input.heightMm : doc.heightMm,
				productKind: nextKind,
				downloadAsset: nextAsset,
				idempotencyKey: key,
				updatedAt,
			};
			if (prepared.hold !== null && (await this.#heartbeatClaim(prepared.hold, ledger)) === null) {
				return CAS_RETRY;
			}
			const written = await this.#products.compareAndSet(input.productId, current.revision, next);
			if (!written.applied) return CAS_RETRY;
			ledger.committed = true;
			await this.#settleWrite(prepared, ref, clearStamp);
			return casDone<ProductCommerceUpdateResult>({ ok: true, product: toProductCommerce(next) });
		});
	}

	// -- the publish gate and the tombstone ------------------------------------

	/** The afterPublish→activate follow-up; see {@link EmdashProductCommerceStore.deactivate}. */
	async activate(
		productId: ProductId,
		key: IdempotencyKey,
		contentUpdatedAt: string,
	): Promise<void> {
		await this.#flipPublishGate("activate", productId, key, contentUpdatedAt, true);
	}

	/** The afterUnpublish→deactivate mirror. Flips ONLY the gate; never the tombstone. */
	async deactivate(
		productId: ProductId,
		key: IdempotencyKey,
		contentUpdatedAt: string,
	): Promise<void> {
		await this.#flipPublishGate("deactivate", productId, key, contentUpdatedAt, false);
	}

	/**
	 * The shared publish-gate flip. Unknown, tombstoned and already-in-that-state
	 * documents are stable no-ops, and a STALE watermark is a no-op so out-of-order
	 * lifecycle delivery converges.
	 *
	 * The watermark is the DEDICATED `activeUpdatedAt`, never the sync watermark: a
	 * plain content save advances that one without being a lifecycle event, so
	 * sharing it would let a save poison the gate. "Stale" is the applied watermark
	 * being STRICTLY newer than this one — an absent watermark never blocks, so the
	 * first transition always wins.
	 */
	async #flipPublishGate(
		operation: string,
		productId: ProductId,
		key: IdempotencyKey,
		contentUpdatedAt: string,
		active: boolean,
	): Promise<void> {
		await this.#cas<void>(operation, async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(undefined);
			const doc = normalizeProductDoc(current.value);
			// Unknown row, tombstone (a publish must never resurrect one), already in
			// this state, or a re-ordered older lifecycle event.
			if (doc.lifecycle !== "live") return casDone(undefined);
			if (doc.active === active) return casDone(undefined);
			if (doc.activeUpdatedAt !== null && doc.activeUpdatedAt > contentUpdatedAt) {
				return casDone(undefined);
			}
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				active,
				publishKey: publishKeyFor(active),
				activeUpdatedAt: contentUpdatedAt,
				idempotencyKey: key,
				updatedAt: nextWatermarkIso(doc.updatedAt, validateCommerceClock(this.#clock.now())),
			});
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
	}

	/**
	 * Soft delete: the tombstone plus `active = false`, the row retained.
	 *
	 * It also RELEASES the row's sku claim, which is what makes the freeing
	 * explicit here where SQL got it as a side effect of a partial index predicate:
	 * live-sku uniqueness held among non-deleted rows only, so a tombstoned row's
	 * sku was reusable at once, and the claim document has to say so out loud. The
	 * release is pinned to the claim revision read before the tombstone, so a restore
	 * that lands between the two keeps its claim (`#releaseClaimAt`).
	 *
	 * A sku whose units are still on their way to it stays claimed until they land; see
	 * `owesCarry`. Nothing backs the claim after that, so the lease frees it.
	 */
	async softDelete(productId: ProductId, key: IdempotencyKey): Promise<void> {
		const ref: SkuOwnerRef = { kind: "product", productId };
		await this.#cas<void>("softDelete", async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(undefined);
			const doc = normalizeProductDoc(current.value);
			if (doc.lifecycle !== "live") return casDone(undefined);
			// Read BEFORE the tombstone, inside the step so a retry re-reads it; see
			// `#releaseClaimAt` for why the release is pinned to this revision.
			const claim = await this.#releasableClaim(doc, doc.sku, ref);
			const at = validateCommerceClock(this.#clock.now()).toISOString();
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				lifecycle: "deleted",
				active: false,
				publishKey: "inactive",
				deletedAt: at,
				idempotencyKey: key,
				updatedAt: nextWatermarkIso(doc.updatedAt, new Date(at)),
			});
			if (!written.applied) return CAS_RETRY;
			if (claim !== null) await this.#releaseClaimAt(claim);
			return casDone(undefined);
		});
	}

	/**
	 * Undo a soft delete when the CMS restored the product from its trash (#447).
	 * Unknown and live rows are no-ops; `active` stays false (the restored document
	 * is a draft until published).
	 *
	 * The sku the tombstone released is RE-CLAIMED, the way a resurrecting variant
	 * reclaims its own: kept when still free, cleared when another live unit took it
	 * meanwhile (or claimed it within the lease, which a size a bulk save has just
	 * dropped may have; #637), and re-asserted just before the commit so a takeover
	 * inside the window is seen. The inventory document is never touched. As with the variant
	 * resurrect, a claim written before a compare-and-set that then fails for good
	 * lingers until its lease (`CLAIM_ABANDON_AFTER_MS`) lets another owner take it.
	 *
	 * A restore older than the delete (`contentUpdatedAt` < `deletedAt`) is stale and
	 * a no-op unless `documentConfirmed`; an applied one stamps the gate watermark so
	 * an older publish is stale.
	 */
	async restore(
		productId: ProductId,
		key: IdempotencyKey,
		contentUpdatedAt: string,
		options: RestoreProductCommerceOptions = {},
	): Promise<void> {
		const ref: SkuOwnerRef = { kind: "product", productId };
		await this.#cas<void>("restore", async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(undefined);
			const doc = normalizeProductDoc(current.value);
			if (doc.lifecycle !== "deleted") return casDone(undefined);
			if (
				options.documentConfirmed !== true &&
				doc.deletedAt !== null &&
				doc.deletedAt > contentUpdatedAt
			) {
				return casDone(undefined);
			}
			const updatedAt = nextWatermarkIso(doc.updatedAt, validateCommerceClock(this.#clock.now()));
			const reclaimed = doc.sku === null ? null : await this.#reclaimSku(doc.sku, ref);
			if (reclaimed !== null) {
				let held: SkuHold | null;
				try {
					held = await this.#heartbeatClaim(reclaimed);
				} catch (err) {
					if (!(err instanceof SkuConflictError)) throw err;
					return CAS_RETRY;
				}
				if (held === null) return CAS_RETRY;
			}
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				lifecycle: "live",
				sku: reclaimed === null ? null : doc.sku,
				deletedAt: null,
				// Never BACKWARDS: a newer publish's watermark survives a late restore.
				activeUpdatedAt:
					doc.activeUpdatedAt !== null && doc.activeUpdatedAt > contentUpdatedAt
						? doc.activeUpdatedAt
						: contentUpdatedAt,
				idempotencyKey: key,
				updatedAt,
			});
			return written.applied ? casDone(undefined) : CAS_RETRY;
		});
	}

	// -- variants --------------------------------------------------------------

	/**
	 * The CMS-sync channel for one variant: declare-or-update by
	 * `(productId, variantKey)`, idempotent under `key`, order-aware under
	 * `contentUpdatedAt`, and the RESURRECT half of the presence axis.
	 *
	 * It NEVER refuses presence and never throws a constraint error — a declare
	 * states a fact about the CMS, and the commerce database does not get a vote.
	 * So a resurrect REVALIDATES the stale commerce facts on the way back in: the
	 * sku is kept only while it is still free among live sellable units, and the
	 * price only while its currency is still one the product can honour. The
	 * inventory document is never touched either way — a cleared sku leaves its
	 * stock exactly where it is, and re-assigning it later ADOPTS that document
	 * under THE FIRST-SKU ASYMMETRY.
	 *
	 * Presence moves only on a delivery that CARRIES a watermark and is STRICTLY
	 * newer than the stored one, which is narrower than the title's own
	 * last-writer-wins guard: that is what makes a redelivered declare unable to
	 * resurrect a variant a newer save has since dropped.
	 *
	 * No parent-row check: a variant may land before its product row, and this
	 * writer creates the document as a shell when it does.
	 */
	async upsertVariant(
		input: UpsertProductVariantInput,
		key: IdempotencyKey,
	): Promise<ProductVariant> {
		if (typeof input.productId !== "string" || input.productId.length === 0) {
			throw new MissingProductIdError();
		}
		if (typeof input.variantKey !== "string" || input.variantKey.length === 0) {
			throw new MissingVariantKeyError();
		}
		const ref: SkuOwnerRef = {
			kind: "variant",
			productId: input.productId,
			variantKey: input.variantKey,
		};
		return this.#cas("upsertVariant", async () => {
			const current = await this.#products.getVersioned(input.productId);
			const now = validateCommerceClock(this.#clock.now()).toISOString();
			const doc =
				current === null
					? newShellProductDoc(input.productId, now)
					: normalizeProductDoc(current.value);
			const existing = doc.variants[input.variantKey];

			if (existing === undefined) {
				const created = newVariantDoc(
					input.variantKey,
					input.title ?? null,
					key,
					input.contentUpdatedAt ?? null,
					now,
				);
				const written = await this.#products.compareAndSet(
					input.productId,
					current?.revision ?? null,
					{ ...doc, variants: { ...doc.variants, [input.variantKey]: created } },
				);
				if (!written.applied) return CAS_RETRY;
				return casDone(toProductVariant(input.productId, created));
			}
			if (current === null) throw new Error("unreachable: a read row has a revision");

			// Replay with the stored key: a provable no-op.
			if (existing.idempotencyKey === key) {
				return casDone(toProductVariant(input.productId, existing));
			}
			// A strictly older content revision never overwrites fresher data.
			if (
				input.contentUpdatedAt !== undefined &&
				existing.contentUpdatedAt !== null &&
				input.contentUpdatedAt < existing.contentUpdatedAt
			) {
				return casDone(toProductVariant(input.productId, existing));
			}

			const resurrecting =
				existing.orphanedAt !== null &&
				input.contentUpdatedAt !== undefined &&
				(existing.contentUpdatedAt === null || input.contentUpdatedAt > existing.contentUpdatedAt);
			// A resurrect always moves the token; refuse an exhausted one before reclaiming the sku.
			if (resurrecting) nextWatermarkIso(existing.updatedAt, new Date(now));
			let sku = existing.sku;
			let price = existing.price;
			let reclaimed: SkuHold | null = null;
			if (resurrecting) {
				if (sku !== null) reclaimed = await this.#reclaimSku(sku, ref);
				if (sku !== null && reclaimed === null) {
					// An orphan cannot reclaim what was legitimately reused while it was
					// gone. This is the ONE case where a sku goes back to null: the row is
					// not being edited, it is losing a claim it no longer has.
					sku = null;
				}
				if (price !== null) {
					const productCurrency = resolveProductCurrency(doc, input.variantKey);
					if (productCurrency !== null && productCurrency !== price.currency) price = null;
				}
			}
			const applied: ProductVariantDoc = {
				...existing,
				title: input.title !== undefined ? input.title : existing.title,
				sku,
				price,
				orphanedAt: resurrecting ? null : existing.orphanedAt,
				idempotencyKey: key,
				contentUpdatedAt: input.contentUpdatedAt ?? existing.contentUpdatedAt,
			};
			// `updatedAt` is the variant edit form's watermark, so it moves only when an
			// owned field did (#581, the variant grain of #153). A content-only save still
			// stamps the key and the sync watermark above, but leaves the form saveable.
			const updated: ProductVariantDoc = {
				...applied,
				updatedAt: upsertVariantChangesOwnedFields(existing, applied)
					? nextWatermarkIso(existing.updatedAt, new Date(now))
					: existing.updatedAt,
			};
			// The re-assertion a resurrect owes, for the same reason every other sku-taking
			// write owes one: the claim was proven when it was taken and this commit is
			// later. A claim that has gone means the sku was reused inside the window, which
			// for THIS channel is not a refusal but a fact to revalidate — so the step
			// re-runs, `#reclaimSku` reports the sku unavailable, and the resurrect hands it
			// back as absent. The CMS channel still never fails.
			if (reclaimed !== null) {
				let held: SkuHold | null;
				try {
					held = await this.#heartbeatClaim(reclaimed);
				} catch (err) {
					if (!(err instanceof SkuConflictError)) throw err;
					return CAS_RETRY;
				}
				if (held === null) return CAS_RETRY;
			}
			const written = await this.#products.compareAndSet(input.productId, current.revision, {
				...doc,
				variants: { ...doc.variants, [input.variantKey]: updated },
			});
			if (!written.applied) return CAS_RETRY;
			return casDone(toProductVariant(input.productId, updated));
		});
	}

	/**
	 * The guarded admin edit at variant grain — the exact mirror of
	 * `updateCommerceFields`, including its classifier order: not_found (unknown or
	 * ORPHANED — an edit is neither a create nor a resurrection) → same-key replay
	 * `ok` → `stale` → currency on both sub-axes → apply under THE SKU-RENAME RULE.
	 *
	 * The product's currency is resolved from the SAME document this write commits
	 * against, which is what retires the SQL adapter's parent-row lock: two sizes
	 * first-priced at once in different currencies contend for one revision, so the
	 * loser re-reads, sees the winner's currency, and is refused.
	 */
	async updateVariantFields(
		input: UpdateProductVariantFieldsInput,
		key: IdempotencyKey,
		expectedUpdatedAt: string,
	): Promise<ProductVariantUpdateResult> {
		const ref: SkuOwnerRef = {
			kind: "variant",
			productId: input.productId,
			variantKey: input.variantKey,
		};
		const ledger: SkuClaimLedger = {
			claim: null,
			committed: false,
		};
		try {
			return await this.#variantEditApplying(input, key, expectedUpdatedAt, ref, ledger);
		} finally {
			if (!ledger.committed) await this.#undoClaims(ledger, ref);
		}
	}

	#variantEditApplying(
		input: UpdateProductVariantFieldsInput,
		key: IdempotencyKey,
		expectedUpdatedAt: string,
		ref: SkuOwnerRef,
		ledger: SkuClaimLedger,
	): Promise<ProductVariantUpdateResult> {
		const clearStamp = (token: string): Promise<boolean> =>
			this.#clearVariantStamp(input.productId, input.variantKey, token);
		return this.#cas("updateVariantFields", async () => {
			const current = await this.#products.getVersioned(input.productId);
			const doc = current === null ? null : normalizeProductDoc(current.value);
			const existing = doc?.variants[input.variantKey];
			if (doc === null || existing === undefined || existing.orphanedAt !== null) {
				return casDone<ProductVariantUpdateResult>({ ok: false, reason: "not_found" });
			}
			if (current === null) throw new Error("unreachable: a read row has a revision");
			if (existing.idempotencyKey === key) {
				await this.#settleRecorded(existing.pendingRenames, ref, clearStamp, key);
				return casDone<ProductVariantUpdateResult>({
					ok: true,
					variant: toProductVariant(input.productId, existing),
				});
			}
			if (!matchesEditWatermark(existing.updatedAt, expectedUpdatedAt)) {
				return casDone<ProductVariantUpdateResult>({
					ok: false,
					reason: "stale",
					current: toProductVariant(input.productId, existing),
				});
			}
			if (input.price !== undefined) {
				// a. never switch this variant's own currency; b. never disagree with the
				// product's — its own price currency, else a live sibling's.
				const own = existing.price;
				const productCurrency = resolveProductCurrency(doc, input.variantKey);
				if (
					(own !== null && own.currency !== input.price.currency) ||
					(productCurrency !== null && productCurrency !== input.price.currency)
				) {
					return casDone<ProductVariantUpdateResult>({
						ok: false,
						reason: "currency_mismatch",
						current: toProductVariant(input.productId, existing),
					});
				}
			}

			const updatedAt = nextWatermarkIso(
				existing.updatedAt,
				validateCommerceClock(this.#clock.now()),
			);
			const owed = await this.#settleRecorded(existing.pendingRenames, ref, clearStamp);
			EmdashProductCommerceStore.#refuseWhileOwed(owed, existing.sku, input.sku);
			const prepared = await this.#prepareSku(ledger, ref, existing.sku, input.sku, key);
			if (prepared === null) return CAS_RETRY;
			const updated: ProductVariantDoc = {
				...existing,
				pendingRenames: EmdashProductCommerceStore.#withRecord(
					existing.pendingRenames,
					prepared.carry,
				),
				sku: input.sku ?? existing.sku,
				price: input.price ?? existing.price,
				idempotencyKey: key,
				updatedAt,
			};
			if (prepared.hold !== null && (await this.#heartbeatClaim(prepared.hold, ledger)) === null) {
				return CAS_RETRY;
			}
			const written = await this.#products.compareAndSet(input.productId, current.revision, {
				...doc,
				variants: { ...doc.variants, [input.variantKey]: updated },
			});
			if (!written.applied) return CAS_RETRY;
			ledger.committed = true;
			await this.#settleWrite(prepared, ref, clearStamp);
			return casDone<ProductVariantUpdateResult>({
				ok: true,
				variant: toProductVariant(input.productId, updated),
			});
		});
	}

	/**
	 * The ORPHAN transition: deactivation, never deletion. The row keeps its sku,
	 * its price and its inventory, because an orphan may still hold stock and still
	 * sit on live order lines.
	 *
	 * A same-key replay is a no-op AHEAD of every other guard, exactly as the two
	 * write paths dedupe — without it a redelivered orphan whose row has since come
	 * back would apply a second time. The watermark comparison is `<=` rather than
	 * the resurrect's strict `<`: one save legitimately declares some keys and drops
	 * others at the SAME watermark.
	 *
	 * The orphaned variant's sku claim is RELEASED, which is the claim document's
	 * statement of the partial index's `WHERE orphaned_at IS NULL`.
	 */
	async deactivateVariant(
		productId: ProductId,
		variantKey: string,
		key: IdempotencyKey,
		contentUpdatedAt: string,
	): Promise<void> {
		const ref: SkuOwnerRef = { kind: "variant", productId, variantKey };
		await this.#cas<void>("deactivateVariant", async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(undefined);
			const doc = normalizeProductDoc(current.value);
			const existing = doc.variants[variantKey];
			if (existing === undefined) return casDone(undefined);
			if (existing.idempotencyKey === key) return casDone(undefined);
			if (existing.orphanedAt !== null) return casDone(undefined);
			if (existing.contentUpdatedAt !== null && existing.contentUpdatedAt > contentUpdatedAt) {
				return casDone(undefined);
			}
			// Read BEFORE the orphaning write, as `softDelete` does: a resurrect can land
			// between that write and the release. See `#releaseClaimAt`.
			const claim = await this.#releasableClaim(doc, existing.sku, ref);
			const at = validateCommerceClock(this.#clock.now()).toISOString();
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				variants: {
					...doc.variants,
					[variantKey]: {
						...existing,
						orphanedAt: at,
						idempotencyKey: key,
						contentUpdatedAt,
						updatedAt: nextWatermarkIso(existing.updatedAt, new Date(at)),
					},
				},
			});
			if (!written.applied) return CAS_RETRY;
			if (claim !== null) await this.#releaseClaimAt(claim);
			return casDone(undefined);
		});
	}

	/**
	 * One CMS save's whole repeater projection in ONE compare-and-set on the
	 * product document (#602). The variants are embedded in that document, so the
	 * per-row path — a read-modify-write per declared size, then a stock-joined
	 * list to compute the drop set, then a read-modify-write per dropped size —
	 * spent its round trips re-reading the same revision. Here every declare and
	 * every orphan is folded over ONE read, with exactly the guards `upsertVariant`
	 * and `deactivateVariant` apply per row, and committed as one revision.
	 *
	 * THE DROP SET COMES FROM THAT SAME READ, after the declares have been folded
	 * in, so a resurrected key is never dropped by the save that brought it back.
	 * A lost compare-and-set re-reads and re-folds everything: a peer's write
	 * between the read and the write is retried over, never overwritten.
	 *
	 * The sku side effects keep the single-row methods' order and their safety, at a
	 * bounded cost (#637). A resurrect takes its claim before the commit and an
	 * orphan's release is pinned before it, but:
	 *  - the claims are READ in batches, each is TAKEN in one guarded write, and all
	 *    of them are proven again in one batched read right before the commit; see
	 *    `#takeSyncClaims` and `#syncClaimsHold`;
	 *  - a call takes at most `skuClaimBudget` of them and defers the rest;
	 *  - a drop of more than {@link SYNC_MAX_RELEASES} sku'd sizes, or of more than the
	 *    budget has room for, leaves their claims to the lease.
	 * A save that changes nothing — a redelivery — commits nothing.
	 */
	async applyVariantSync(input: ApplyVariantSyncInput): Promise<VariantSyncResult> {
		if (typeof input.productId !== "string" || input.productId.length === 0) {
			throw new MissingProductIdError();
		}
		for (const declare of input.declares) {
			if (typeof declare.variantKey !== "string" || declare.variantKey.length === 0) {
				throw new MissingVariantKeyError();
			}
		}
		const { productId, contentUpdatedAt } = input;
		const claims: SyncClaims = {
			held: new Map(),
			seen: new Map(),
			budget: normalizeSkuClaimBudget(input.skuClaimBudget),
			spent: 0,
		};
		return this.#cas<VariantSyncResult>("applyVariantSync", async () => {
			const current = await this.#products.getVersioned(productId);
			// Nothing to declare and nothing live to drop.
			if (current === null && input.declares.length === 0) return casDone({ deferred: [] });
			const now = validateCommerceClock(this.#clock.now()).toISOString();
			const doc =
				current === null ? newShellProductDoc(productId, now) : normalizeProductDoc(current.value);

			const fold = (skip: ReadonlySet<string>) => {
				const variants: Record<string, ProductVariantDoc> = { ...doc.variants };
				let changed = current === null;
				const reclaim = new Map<string, Sku>();

				// 1. The declares, in order — `upsertVariant`'s guards, row by row.
				for (const declare of input.declares) {
					if (skip.has(declare.variantKey)) continue;
					const existing = variants[declare.variantKey];
					if (existing === undefined) {
						variants[declare.variantKey] = newVariantDoc(
							declare.variantKey,
							declare.title ?? null,
							declare.key,
							contentUpdatedAt,
							now,
						);
						changed = true;
						continue;
					}
					if (existing.idempotencyKey === declare.key) continue;
					if (existing.contentUpdatedAt !== null && contentUpdatedAt < existing.contentUpdatedAt) {
						continue;
					}
					const resurrecting =
						existing.orphanedAt !== null &&
						(existing.contentUpdatedAt === null || contentUpdatedAt > existing.contentUpdatedAt);
					let price = existing.price;
					if (resurrecting) {
						if (existing.sku !== null) reclaim.set(declare.variantKey, existing.sku);
						if (price !== null) {
							const productCurrency = resolveProductCurrency(
								{ ...doc, variants },
								declare.variantKey,
							);
							if (productCurrency !== null && productCurrency !== price.currency) price = null;
						}
					}
					const applied: ProductVariantDoc = {
						...existing,
						title: declare.title !== undefined ? declare.title : existing.title,
						price,
						orphanedAt: resurrecting ? null : existing.orphanedAt,
						idempotencyKey: declare.key,
						contentUpdatedAt,
					};
					// The watermark moves only on an owned-field change (#581), as in `upsertVariant`.
					variants[declare.variantKey] = {
						...applied,
						updatedAt: upsertVariantChangesOwnedFields(existing, applied)
							? nextWatermarkIso(existing.updatedAt, new Date(now))
							: existing.updatedAt,
					};
					changed = true;
				}

				// 2. The drop set, from this same read — `deactivateVariant`'s guards.
				const dropped: { readonly variantKey: string; readonly sku: Sku }[] = [];
				if (input.orphanKey !== null) {
					const declared = new Set(input.declares.map((declare) => declare.variantKey));
					for (const existing of Object.values(variants)) {
						if (declared.has(existing.variantKey) || existing.orphanedAt !== null) continue;
						const key = input.orphanKey(existing.variantKey);
						if (existing.idempotencyKey === key) continue;
						if (
							existing.contentUpdatedAt !== null &&
							existing.contentUpdatedAt > contentUpdatedAt
						) {
							continue;
						}
						if (existing.sku !== null) {
							dropped.push({ variantKey: existing.variantKey, sku: existing.sku });
						}
						variants[existing.variantKey] = {
							...existing,
							orphanedAt: now,
							idempotencyKey: key,
							contentUpdatedAt,
							updatedAt: nextWatermarkIso(existing.updatedAt, new Date(now)),
						};
						changed = true;
					}
				}
				return { variants, changed, reclaim, dropped };
			};

			let { variants, changed, reclaim, dropped } = fold(new Set());
			if (!changed) return casDone({ deferred: [] });
			// Every edit token is assigned by now, so an exhausted one has already refused
			// the save. Only then does a resurrect take its sku back.
			const taken = await this.#takeSyncClaims(productId, doc, reclaim, claims);
			if (taken === null) return CAS_RETRY;
			// Re-fold without deferred resurrects so a deferred variant's price never
			// affects currency validation of a later non-deferred variant.
			if (taken.deferred.length > 0) {
				({ variants } = fold(new Set(taken.deferred)));
			}
			for (const variantKey of taken.lost) {
				const resurrected = variants[variantKey];
				// Reused while it was gone: the size comes back without it.
				if (resurrected !== undefined) variants[variantKey] = { ...resurrected, sku: null };
			}
			// Read BEFORE the orphaning write, exactly as `deactivateVariant` does, so each
			// release is pinned to it. Too many to release one by one: the lease has them.
			const releases: SkuHold[] = [];
			if (
				dropped.length <= SYNC_MAX_RELEASES &&
				claims.spent + RELEASE_CALLS * dropped.length <= claims.budget
			) {
				for (const { variantKey, sku } of dropped) {
					claims.spent += 1;
					const claim = await this.#releasableClaim(doc, sku, {
						kind: "variant",
						productId,
						variantKey,
					});
					if (claim !== null) releases.push(claim);
				}
			}
			// The re-assertion every resurrect owes before it commits (see `upsertVariant`),
			// adjacent to the commit like every other.
			if (!(await this.#syncClaimsHold(productId, taken.held, claims))) return CAS_RETRY;
			const written = await this.#products.compareAndSet(productId, current?.revision ?? null, {
				...doc,
				variants,
			});
			if (!written.applied) return CAS_RETRY;
			// COMMITTED. A release that fails now must not turn a landed sync into a
			// thrown one — the caller would log it as lost and the merchant would
			// re-save for nothing. An unreleased claim on an orphan is backed by
			// nothing, so the lease (`CLAIM_ABANDON_AFTER_MS`) frees it for the next
			// claimant: at worst one lease of refusals, never a sku held for good.
			let skipped = 0;
			let firstError: unknown = null;
			for (const claim of releases) {
				try {
					await this.#releaseClaimAt(claim);
				} catch (err) {
					skipped++;
					firstError ??= err;
				}
			}
			if (skipped > 0) {
				console.warn(
					`[otta] applyVariantSync committed for product_id=${productId}; ${String(skipped)} claim release(s) skipped ` +
						`(${firstError instanceof Error ? firstError.name : "unknown error"}) — the claim lease frees them`,
				);
			}
			return casDone({ deferred: taken.deferred });
		});
	}

	// -- the sku axis ----------------------------------------------------------

	/**
	 * Decide the sku axis of an APPLYING write, without moving any stock.
	 *
	 * The order is the port's, and each refusal is resolved BEFORE the product write
	 * commits so that a refused rename leaves nothing behind:
	 *  1. the `sku_owners` claim — `SkuConflictError`, which outranks both stock
	 *     refusals and is settled before any inventory document is touched;
	 *  2. the source's live holds — `SkuHeldStockError`;
	 *  3. the target's occupancy — `SkuStockConflictError`, decided by CLAIMING the
	 *     target create-if-absent, so holding the claim also guarantees the move
	 *     cannot be refused for that reason later.
	 *
	 * What comes back is the carry to RECORD in the committing write and run after it,
	 * never a carry already performed.
	 */
	async #prepareSku(
		ledger: SkuClaimLedger,
		ref: SkuOwnerRef,
		currentSku: Sku | null,
		nextSku: Sku | undefined,
		commandKey: string,
	): Promise<SkuPreparation | null> {
		if (nextSku === undefined) return { carry: null, hold: null };
		const claim = await this.#claimSku(nextSku, ref, currentSku);
		if (claim.createdNow) ledger.claim = claim;
		if (currentSku === null || currentSku === nextSku) {
			return { carry: null, hold: claim };
		}
		// Register a peer before it can create or adopt the target. Otherwise the
		// original claimant can withdraw and release it while the peer is allocating it.
		const hold = claim.createdNow ? claim : await this.#heartbeatClaim(claim, ledger);
		if (hold === null) return null;
		if (!(await this.#transfer.prepare(currentSku, nextSku, hold.doc))) {
			throw new SkuStockConflictError(currentSku, nextSku);
		}
		return {
			carry: {
				token: skuTransferToken(commandKey, currentSku, nextSku),
				fromSku: currentSku,
				toSku: nextSku,
				commandKey,
			},
			hold,
		};
	}

	/**
	 * RE-ASSERT the sku claim immediately before the product document commits, and
	 * re-stamp its lease while doing it.
	 *
	 * **The hole this closes.** `#claimSku` proves ownership when the claim is taken,
	 * not when the write lands, and the two are different instants. A writer that
	 * stalls past {@link CLAIM_ABANDON_AFTER_MS} between them has its claim taken over
	 * as abandoned — correctly, from the newcomer's point of view — and then resumes and
	 * commits its product document anyway, because that compare-and-set guards the
	 * PRODUCT document's revision and can see nothing at all about the claim. Two live
	 * rows would then name one sku, and the stalled writer's carry would deposit its
	 * units under a sku the newcomer owns.
	 *
	 * So the claim is compare-and-set at the revision this call last saw, carrying a
	 * fresh `claimedAt`. That single write does both jobs: it PROVES the claim is still
	 * ours (a takeover changed the revision, so the write fails), and it restarts the
	 * lease from the commit attempt, so a writer that is merely slow — a retry storm on
	 * a contended document — keeps its claim instead of being reaped for being busy. It
	 * runs on EVERY attempt of the retry loop, for that reason.
	 *
	 * Returns null when the claim moved but is still ours (a peer of the same owner
	 * heartbeat it first): the step re-runs. Throws `SkuConflictError` — the port's
	 * own live-sku refusal, already mapped to 409 at the boundary — when it is gone,
	 * and the product document is NOT written.
	 *
	 * **The residual, stated exactly.** Two-document atomicity does not exist here, so
	 * this closes the window down to the gap between two ADJACENT statements: the
	 * heartbeat and the product compare-and-set. A pause of the FULL lease length in
	 * that gap would still be overtaken. That is the residual every lease scheme has,
	 * and 60 s is what makes it unreachable in practice: the entire retry budget is
	 * `CAS_MAX_ATTEMPTS` (24) attempts with each sleep capped at `CAS_MAX_DELAY_MS`
	 * (50 ms), under two seconds end to end, so a pause thirty times longer than the
	 * whole budget would have to land between two consecutive awaits.
	 *
	 * **Clock skew.** The lease compares the READER's clock against the CLAIMANT's
	 * `claimedAt`, so two workers whose clocks disagree measure different ages: a
	 * reader running fast may judge a live claim abandoned early, one running slow may
	 * wait longer than a minute. The heartbeat decides who loses, and it is always the
	 * SLOW writer rather than the data: an early takeover moves the claim's revision,
	 * so the original writer's pre-commit compare-and-set fails and it refuses typed
	 * instead of committing a second live row. Skew therefore costs a merchant a
	 * spurious retry, never a sku with two owners.
	 */
	async #heartbeatClaim(hold: SkuHold, ledger?: SkuClaimLedger): Promise<SkuHold | null> {
		const at = nextClaimedAtIso(hold.doc.claimedAt, this.#clock.now());
		const expected = hold.revision;
		const nextDoc = { ...hold.doc, claimedAt: at };
		const written = await this.#skuOwners.compareAndSet(hold.sku, expected, nextDoc);
		if (written.applied) {
			const renewed = { ...hold, revision: written.revision, doc: nextDoc };
			if (ledger?.claim?.sku === hold.sku && ledger.claim.revision === expected) {
				ledger.claim = renewed;
			}
			return renewed;
		}
		const current = await this.#skuOwners.get(hold.sku);
		// A peer of the same owner moved the claim. Re-read both documents.
		if (
			current !== null &&
			current.live &&
			current.ownerId === hold.doc.ownerId &&
			current.ownerKind === hold.doc.ownerKind &&
			current.variantKey === hold.doc.variantKey
		) {
			return null;
		}
		throw new SkuConflictError(hold.sku);
	}

	/**
	 * Everything an applying write owes once its compare-and-set has WON: move the
	 * stock it recorded, drop the record, and release the sku it moved off.
	 *
	 * A `SkuHeldStockError` here is not a refusal — the rename is already committed —
	 * but a hold that arrived between the decision and the move. The recorded intent is
	 * LEFT IN PLACE and the sweeper (or the next write on this product) completes the
	 * move once the hold resolves. A full target also leaves the carry recorded.
	 * In both cases, the source accounts for the units until the target credits them.
	 *
	 * **And the SOURCE's claim is kept, which is the half that is easy to get wrong.**
	 * Releasing it while the carry is owed would leave a sku that still HOLDS units
	 * looking free. A different owner would then take it and ADOPT those units under THE
	 * FIRST-SKU ASYMMETRY — first assignment adopts, by design — and the eventual
	 * completion of the blocked carry would zero them out from under it and deposit them
	 * in the first product's target. The claim is therefore released only by whoever
	 * finishes the move; see {@link EmdashProductCommerceStore.#settleRecorded}.
	 */
	async #settleWrite(
		prepared: SkuPreparation,
		ref: SkuOwnerRef,
		clearStamp: (token: string) => Promise<boolean>,
	): Promise<void> {
		if (prepared.carry === null) return;
		try {
			await this.#finishCarry(prepared.carry, ref, clearStamp);
		} catch (err) {
			// Owed, not done: the source keeps its units AND its claim.
			if (!(err instanceof SkuHeldStockError)) throw err;
		}
	}

	/**
	 * Move one recorded carry's stock, drop its record, then give back the source's
	 * claim. Returns false, with the record and the claim kept, when the target has no
	 * room.
	 *
	 * The three are separate writes, and once the record is gone the same product may
	 * be renamed BACK onto the source. A caller that stalled here must not disturb that:
	 *
	 * - The units move only while the record is still there; see
	 *   {@link SkuStockTransfer.move}.
	 * - The claim is released only by the call that removed the record, and only at the
	 *   revision it had BEFORE that. A rename back starts from a document without the
	 *   record and renews the claim before it commits, so the revision no longer matches.
	 *   A release that re-read the claim would see "live and ours" and free the claim the
	 *   product now stands on, and another product could take the sku and its stock.
	 *
	 * A release skipped this way costs at most one lease ({@link CLAIM_ABANDON_AFTER_MS})
	 * before another product can take the sku.
	 */
	async #finishCarry(
		carry: PendingRenameDoc,
		ref: SkuOwnerRef,
		clearStamp: (token: string) => Promise<boolean>,
	): Promise<boolean> {
		const moved = await this.#transfer.move(carry, () => this.#recordsCarry(ref, carry.token));
		if (!moved) return false;
		const source = await this.#readOwnClaim(carry.fromSku, ref);
		if ((await clearStamp(carry.token)) && source !== null) await this.#releaseClaimAt(source);
		return true;
	}

	/** Does `ref` still record this carry? */
	async #recordsCarry(ref: SkuOwnerRef, token: string): Promise<boolean> {
		const stored = await this.#products.get(ref.productId);
		if (stored === null) return false;
		const doc = normalizeProductDoc(stored);
		const unit = ref.kind === "product" ? doc : doc.variants[ref.variantKey];
		return unit?.pendingRenames?.[token] !== undefined;
	}

	/**
	 * Finish the carries a document already records, before a new write moves the same
	 * skus — the "any replayer completes it" half of the intent-claim, reached on the
	 * ordinary write path rather than only by a sweeper.
	 *
	 * A carry blocked by a live source hold or a full target keeps its record.
	 * The same command, a later write or the sweep can retry it.
	 */
	async #settleRecorded(
		records: Record<string, PendingRenameDoc> | undefined,
		ref: SkuOwnerRef,
		clearStamp: (token: string) => Promise<boolean>,
		replayKey?: IdempotencyKey,
	): Promise<SkuHeldStockError | SkuStockConflictError | undefined> {
		let blocked: SkuHeldStockError | SkuStockConflictError | undefined;
		for (const carry of Object.values(records ?? {})) {
			if (replayKey !== undefined && carry.commandKey !== replayKey) continue;
			try {
				if (!(await this.#finishCarry(carry, ref, clearStamp))) {
					blocked ??= new SkuStockConflictError(carry.fromSku, carry.toSku);
				}
			} catch (err) {
				if (!(err instanceof SkuHeldStockError)) throw err;
				blocked ??= err;
			}
		}
		return blocked;
	}

	/**
	 * Refuse a NEW rename while this owner still owes an unfinished one.
	 *
	 * Without it a product could rename A→B, have that carry blocked by a hold on A,
	 * and then rename B→C — leaving the first carry to eventually deposit A's units
	 * into B, a sku nothing holds any more. Stock would still be conserved, but parked
	 * under a name no longer in use.
	 *
	 * The refusal reports the error that blocked the outstanding carry, which is the
	 * true reason: the hold on the source must resolve, or the target must gain
	 * enough capacity. Writes that leave the SKU alone can still proceed.
	 */
	static #refuseWhileOwed(
		blocked: SkuHeldStockError | SkuStockConflictError | undefined,
		currentSku: Sku | null,
		nextSku: Sku | undefined,
	): void {
		if (blocked === undefined) return;
		if (nextSku === undefined || nextSku === currentSku) return;
		throw blocked;
	}

	/**
	 * Roll back only this call's unused claim. A thrown product CAS can have
	 * committed, and a peer can have committed (or be about to) on the same claim.
	 * Read the catalog, then pin the claim revision before touching inventory.
	 */
	async #undoClaims(ledger: SkuClaimLedger, ref: SkuOwnerRef): Promise<void> {
		if (ledger.claim === null) return;
		try {
			const claim = await this.#readOwnClaim(ledger.claim.sku, ref);
			if (claim?.revision !== ledger.claim.revision) return;
			const stored = await this.#products.get(ref.productId);
			if (stored !== null) {
				const doc = normalizeProductDoc(stored);
				if (this.#namesClaimedSku(doc, claim.doc) || owesCarry(doc, claim.doc)) {
					return;
				}
			}
			await this.#retireClaim(claim, true);
		} catch {
			// Keep the original result. An unreadable or partly withdrawn claim
			// stays recoverable through the lease.
		}
	}

	/** Block new heartbeats and acquisitions until the inventory cleanup finishes. */
	async #retireClaim(claim: SkuHold, withdraw: boolean): Promise<void> {
		if (withdraw && claim.doc.createsTarget === true) {
			const locking: SkuOwnerDoc = {
				...claim.doc,
				withdrawing: true,
				claimedAt: nextClaimedAtIso(claim.doc.claimedAt, this.#clock.now()),
			};
			const locked = await this.#skuOwners.compareAndSet(claim.sku, claim.revision, locking);
			if (!locked.applied) return;
			await this.#transfer.withdrawPristineClaim(claim.sku, claim.doc.allocationId);
			await this.#releaseClaimAt({ ...claim, revision: locked.revision, doc: locking });
		} else {
			await this.#releaseClaimAt(claim);
		}
	}

	/**
	 * Drop one recorded carry from a product document, once its units have landed.
	 * Returns whether THIS call removed it.
	 */
	#clearProductStamp(productId: ProductId, token: string): Promise<boolean> {
		return this.#cas<boolean>("clearRenameRecord", async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(false);
			const doc = normalizeProductDoc(current.value);
			if (doc.pendingRenames?.[token] === undefined) return casDone(false);
			const { [token]: _done, ...rest } = doc.pendingRenames;
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				pendingRenames: Object.keys(rest).length === 0 ? undefined : rest,
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/** The same, for a carry recorded on one embedded variant. */
	#clearVariantStamp(productId: ProductId, variantKey: string, token: string): Promise<boolean> {
		return this.#cas<boolean>("clearRenameRecord", async () => {
			const current = await this.#products.getVersioned(productId);
			if (current === null) return casDone(false);
			const doc = normalizeProductDoc(current.value);
			const variant = doc.variants[variantKey];
			if (variant?.pendingRenames?.[token] === undefined) return casDone(false);
			const { [token]: _done, ...rest } = variant.pendingRenames;
			const written = await this.#products.compareAndSet(productId, current.revision, {
				...doc,
				variants: {
					...doc.variants,
					[variantKey]: {
						...variant,
						pendingRenames: Object.keys(rest).length === 0 ? undefined : rest,
					},
				},
			});
			return written.applied ? casDone(true) : CAS_RETRY;
		});
	}

	/** Merge one recorded carry into a document's record map. */
	static #withRecord(
		records: Record<string, PendingRenameDoc> | undefined,
		carry: PendingRenameDoc | null,
	): Record<string, PendingRenameDoc> | undefined {
		if (carry === null) return records;
		return { ...records, [carry.token]: carry };
	}

	/** Claim a free SKU, or re-use the same owner's live claim. */
	#claimSku(sku: string, ref: SkuOwnerRef, fromSku: Sku | null): Promise<SkuClaim> {
		return this.#cas<SkuClaim>("claimSku", async () => {
			const current = await this.#skuOwners.getVersioned(sku);
			const renaming = fromSku !== null && fromSku !== sku;
			const occupied = renaming && (await this.#inventory.get(sku)) !== null;
			const allocation = () => {
				const now = this.#clock.now();
				const claimedAt =
					current === null
						? validateCommerceClock(now).toISOString()
						: nextClaimedAtIso(current.value.claimedAt, now);
				return newSkuOwnerDoc(
					sku,
					ref,
					claimedAt,
					renaming && !occupied,
					renaming && !occupied ? uuidIdGen.newId() : undefined,
				);
			};
			if (current?.value.live) {
				const doc = current.value;
				const hold = { sku, revision: current.revision, doc };
				const ours = isOwnedBy(doc, ref);
				if (ours && doc.withdrawing !== true) {
					if (renaming && !occupied && doc.createsTarget !== true) {
						const revised = allocation();
						const written = await this.#skuOwners.compareAndSet(sku, hold.revision, revised);
						return written.applied
							? casDone({ sku, revision: written.revision, doc: revised, createdNow: false })
							: CAS_RETRY;
					}
					return casDone({ ...hold, createdNow: false });
				}
				const stored = await this.#products.get(doc.ownerId);
				const product = stored === null ? null : normalizeProductDoc(stored);
				const status = this.#claimStatus(doc, product);
				if (status === "abandoned") {
					await this.#retireClaim(hold, product === null || !this.#namesClaimedSku(product, doc));
					return CAS_RETRY;
				}
				if (ours) return CAS_RETRY;
				if (status !== "held" && occupied && fromSku !== null) {
					throw new SkuStockConflictError(fromSku, sku);
				}
				throw new SkuConflictError(sku);
			}

			const doc = allocation();
			const written = await this.#skuOwners.compareAndSet(sku, current?.revision ?? null, doc);
			return written.applied
				? casDone({ sku, revision: written.revision, doc, createdNow: true })
				: CAS_RETRY;
		});
	}

	/** Classify the catalog backing before consulting the lease. */
	#claimStatus(claim: SkuOwnerDoc, doc: ProductCommerceDoc | null): ClaimStatus {
		if (doc !== null) {
			if (this.#claimIsBacked(doc, claim)) return "held";
			if (owesCarry(doc, claim)) return "owed";
		}
		const age = this.#clock.now().getTime() - new Date(claim.claimedAt).getTime();
		return age >= this.#claimAbandonAfterMs ? "abandoned" : "in-flight";
	}

	#claimIsBacked(doc: ProductCommerceDoc, claim: SkuOwnerDoc): boolean {
		if (!this.#namesClaimedSku(doc, claim)) return false;
		if (claim.ownerKind === "product") return doc.lifecycle === "live";
		return claim.variantKey !== null && doc.variants[claim.variantKey]?.orphanedAt === null;
	}

	#namesClaimedSku(doc: ProductCommerceDoc, claim: SkuOwnerDoc): boolean {
		if (claim.ownerKind === "product") return doc.sku === claim.sku;
		return claim.variantKey !== null && doc.variants[claim.variantKey]?.sku === claim.sku;
	}

	/**
	 * Re-claim a sku for a RESURRECTING variant, reporting the claim it won or `null`
	 * when the sku is no longer available — never throwing, because a declare states a
	 * fact about the CMS and cannot be refused.
	 *
	 * `null` means another live sellable unit took the sku while this variant was
	 * orphaned, and the resurrect clears it. The claim it DOES win is returned as a hold
	 * so the caller can re-assert it before committing, exactly like every other write
	 * that takes a sku: a resurrect is slower than most (it resolves the product's
	 * currency too), so it is no less exposed to being overtaken while it works.
	 */
	async #reclaimSku(sku: string, ref: SkuOwnerRef): Promise<SkuClaim | null> {
		try {
			// `null` as the source: a resurrect moves no stock, so there is no stock
			// question and a refusal here can only be the sku conflict it reports.
			return await this.#claimSku(sku, ref, null);
		} catch (err) {
			if (err instanceof SkuConflictError) return null;
			throw err;
		}
	}

	/**
	 * Take the sku claims one variant sync's resurrects need (#637), within its budget.
	 *
	 * One resurrect at a time this was a read, a write and a heartbeat per size. Here
	 * the claims are read together, as are the rows of any other owners, and each
	 * claim that can be had is taken by ONE `updateIf` guarded on everything that was
	 * read of it ({@link sameClaim}). The answers are `#claimSku`'s own:
	 *  - nobody holds it, or this variant still does: taken;
	 *  - another owner's row carries it, owes a carry on it, or claimed it within the
	 *    lease: `lost`, and the size comes back without the sku;
	 *  - another owner left it behind longer ago than that: taken over. `#claimSku`
	 *    gives such a claim back and then claims it, in two writes. One write skips the
	 *    gap between them and is refused by the same thing, any later write to it.
	 *
	 * **A claim this variant already holds is WRITTEN too, never just read.** An
	 * earlier drop may still have a release in flight, pinned to the claim's revision,
	 * and the write is what moves that revision (the host's trigger does it for an
	 * `updateIf` as for any update). It also restarts the lease.
	 *
	 * What one write cannot express goes through `#claimSku`: a claim that does not
	 * exist yet, one being withdrawn, one whose document carries a rename's allocation
	 * id (`updateIf` cannot drop a field), and a dead rename's, whose empty inventory
	 * row has to go with it.
	 *
	 * Returns `null` when a claim moved after it was read: re-run the step. What was
	 * already taken stays in `claims.held` and is not paid for again.
	 */
	async #takeSyncClaims(
		productId: ProductId,
		doc: ProductCommerceDoc,
		reclaim: ReadonlyMap<string, Sku>,
		claims: SyncClaims,
	): Promise<{ held: string[]; lost: string[]; deferred: string[] } | null> {
		const entries = [...reclaim.entries()];
		const reusable = entries.map(([variantKey, sku]) => {
			const orphan = doc.variants[variantKey];
			const baseline = claims.seen.get(variantKey);
			if (
				baseline !== undefined &&
				(baseline.sku !== sku ||
					baseline.orphanedAt !== orphan?.orphanedAt ||
					baseline.updatedAt !== orphan.updatedAt)
			) {
				claims.seen.delete(variantKey);
			}
			const mine = claims.held.get(variantKey);
			if (
				mine !== undefined &&
				mine.sku === sku &&
				mine.orphanedAt === orphan?.orphanedAt &&
				mine.updatedAt === orphan.updatedAt &&
				this.#isFreshClaimedAt(mine.claimedAt)
			) {
				return true;
			}
			claims.held.delete(variantKey);
			return false;
		});

		const held: string[] = [];
		const lost: string[] = [];
		const deferred: string[] = [];
		/** Skus a size of THIS save has: two orphans can name one, and one gets it. */
		const spoken = new Set<string>();
		let batchEnd = 0;
		let found = new Map<string, SkuOwnerDoc>();
		let owners = new Map<string, ProductCommerceDoc>();

		for (let idx = 0; idx < entries.length; idx++) {
			const [variantKey, sku] = entries[idx]!;
			if (reusable[idx]) {
				if (spoken.has(sku)) {
					claims.held.delete(variantKey);
					lost.push(variantKey);
					continue;
				}
				held.push(variantKey);
				spoken.add(sku);
				continue;
			}
			if (spoken.has(sku)) {
				lost.push(variantKey);
				continue;
			}
			if (idx >= batchEnd) {
				const batch: [variantKey: string, sku: Sku][] = [];
				let next = idx;
				while (next < entries.length && batch.length < IN_BATCH) {
					const entry = entries[next]!;
					if (!reusable[next] && !spoken.has(entry[1])) {
						batch.push(entry);
					}
					next++;
				}
				batchEnd = next;
				found = await this.#readClaims(batch.map(([, s]) => s));
				for (const [key, s] of batch) {
					if (claims.seen.has(key)) continue;
					const orphan = doc.variants[key];
					if (orphan === undefined) continue;
					const current = found.get(s);
					claims.seen.set(key, {
						sku: s,
						claimedAt: current?.claimedAt ?? null,
						createsTarget: current?.createsTarget,
						allocationId: current?.allocationId,
						orphanedAt: orphan.orphanedAt,
						updatedAt: orphan.updatedAt,
					});
				}
				owners = await this.#readClaimOwners(
					batch.flatMap(([key, s]) => {
						const claim = found.get(s);
						const ours = claim && isOwnedBy(claim, { kind: "variant", productId, variantKey: key });
						return claim?.live && !ours ? [claim.ownerId] : [];
					}),
				);
			}
			const ref: SkuOwnerRef = { kind: "variant", productId, variantKey };
			const claim = found.get(sku) ?? null;
			const ours = claim !== null && isOwnedBy(claim, ref);
			const orphan = doc.variants[variantKey];
			if (orphan === undefined) throw new Error("unreachable: a resurrect has a stored row");
			// If a peer delivery of this same orphaning already moved our claim strictly
			// past the baseline this call read after the drop, any earlier release is
			// already defeated: adopt the peer's fresh renewal instead of rewriting and
			// burning budget in a mutual retry storm.
			const seen = claims.seen.get(variantKey);
			if (
				seen !== undefined &&
				claim !== null &&
				claim.live &&
				claim.withdrawing !== true &&
				ours &&
				(claim.createsTarget !== true || seen.createsTarget === true) &&
				(claim.allocationId === undefined || claim.allocationId === seen.allocationId) &&
				(seen.claimedAt === null || compareClaimedAt(claim.claimedAt, seen.claimedAt) > 0) &&
				this.#isFreshClaimedAt(claim.claimedAt)
			) {
				claims.held.set(variantKey, {
					sku,
					claimedAt: claim.claimedAt,
					createsTarget: claim.createsTarget,
					allocationId: claim.allocationId,
					orphanedAt: orphan.orphanedAt,
					updatedAt: orphan.updatedAt,
				});
				held.push(variantKey);
				spoken.add(sku);
				continue;
			}
			const theirs = claim !== null && claim.live && !ours;
			const owner = theirs ? (owners.get(claim.ownerId) ?? null) : null;
			if (theirs && this.#claimStatus(claim, owner) !== "abandoned") {
				lost.push(variantKey);
				continue;
			}
			// Its own claim only needs a new stamp. Anyone else's, given back or left
			// behind, is replaced whole, unless something would be left over from it.
			const oneWrite =
				claim !== null &&
				claim.withdrawing !== true &&
				((claim.live && ours) ||
					(claim.allocationId === undefined &&
						(!claim.live || (owner !== null && this.#namesClaimedSku(owner, claim)))));
			const cost = oneWrite ? 1 : claim?.live ? DEAD_CLAIM_CALLS : FREE_CLAIM_CALLS;
			// The first is always taken, whatever it costs, so every call makes progress.
			// Once the budget cannot fit the next claim, defer it and everything after it
			// in declared order (including any later entry already in `claims.held`): no
			// later claim may leapfrog it (nor steal a sku both orphans named, nor lock
			// the product currency ahead of it), and unread batches past it cost no queries.
			if (held.length + lost.length > 0 && claims.spent + cost > claims.budget) {
				for (let rest = idx; rest < entries.length; rest++) {
					deferred.push(entries[rest]![0]);
				}
				return { held, lost, deferred };
			}
			claims.spent += cost;
			const claimedAt = oneWrite
				? await this.#rewriteClaim(claim, ref)
				: await this.#reclaimSku(sku, ref).then((won) =>
						won === null ? "lost" : won.createdNow ? won.doc.claimedAt : null,
					);
			if (claimedAt === null) return null;
			if (claimedAt === "lost") {
				lost.push(variantKey);
				continue;
			}
			const { orphanedAt, updatedAt } = orphan;
			const keptOwn = oneWrite && claim.live && ours;
			const createsTarget = keptOwn ? claim.createsTarget : false;
			const allocationId = keptOwn ? claim.allocationId : undefined;
			claims.held.set(variantKey, {
				sku,
				claimedAt,
				createsTarget,
				allocationId,
				orphanedAt,
				updatedAt,
			});
			held.push(variantKey);
			spoken.add(sku);
		}
		return { held, lost, deferred };
	}

	/**
	 * Make `claim`, as it was read, `ref`'s own in one guarded write. Returns the lease
	 * stamp it wrote, or `null` when the claim is no longer what was read.
	 */
	async #rewriteClaim(claim: SkuOwnerDoc, ref: SkuOwnerRef): Promise<string | null> {
		const now = validateCommerceClock(this.#clock.now());
		const renewingOwn = claim.live && isOwnedBy(claim, ref);
		const claimedAt = nextClaimedAtIso(claim.claimedAt, now);
		const written = await this.#skuOwners.updateIf(claim.sku, {
			where: sameClaim(claim),
			set: renewingOwn ? { claimedAt } : newSkuOwnerDoc(claim.sku, ref, claimedAt, false),
		});
		return written.applied ? claimedAt : null;
	}

	/**
	 * Are the claims this sync took still its own, now, right before it commits?
	 *
	 * The batch's heartbeat (see `#heartbeatClaim` for the hole it closes). A read is
	 * enough here because the write already happened, moments ago in this same step or
	 * in an earlier attempt of this call: finding the claim live, still ours, with
	 * `claimedAt` at or past what this call wrote (so a concurrent peer delivery
	 * renewing the same variant's claim does not trigger a mutual invalidation loop),
	 * and under half the lease proves nobody else holds it and nobody may yet take it.
	 * A claim that fails any check is taken again by the retry.
	 *
	 * **The residual** is `#heartbeatClaim`'s, a little wider. That one needs a pause of
	 * the full lease between its write and the commit; this one, of half a lease between
	 * the proof and the commit, or a taker whose clock runs ahead by what is left of it.
	 */
	async #syncClaimsHold(
		productId: ProductId,
		variantKeys: readonly string[],
		claims: SyncClaims,
	): Promise<boolean> {
		if (variantKeys.length === 0) return true;
		const mine: { variantKey: string; claim: SyncClaim }[] = [];
		for (const variantKey of variantKeys) {
			const claim = claims.held.get(variantKey);
			if (claim === undefined) return false;
			mine.push({ variantKey, claim });
		}
		const found = await this.#readClaims(mine.map(({ claim }) => claim.sku));
		let hold = true;
		for (const { variantKey, claim } of mine) {
			const now = found.get(claim.sku);
			if (
				now?.live === true &&
				now.withdrawing !== true &&
				isOwnedBy(now, { kind: "variant", productId, variantKey }) &&
				(now.createsTarget === true) === (claim.createsTarget === true) &&
				now.allocationId === claim.allocationId &&
				compareClaimedAt(now.claimedAt, claim.claimedAt) >= 0 &&
				this.#isFreshClaimedAt(now.claimedAt)
			) {
				if (now.claimedAt !== claim.claimedAt) {
					claims.held.set(variantKey, { ...claim, claimedAt: now.claimedAt });
				}
				continue;
			}
			claims.held.delete(variantKey);
			hold = false;
		}
		return hold;
	}

	/** Young enough to commit on: at half the lease nobody can be about to take it. */
	#isFreshClaimedAt(claimedAt: string): boolean {
		const age = this.#clock.now().getTime() - new Date(claimedAt).getTime();
		return age * 2 <= this.#claimAbandonAfterMs;
	}

	/** The claim documents of `skus`, in batches. A sku never claimed has no entry. */
	async #readClaims(skus: readonly string[]): Promise<Map<string, SkuOwnerDoc>> {
		const unique = [...new Set(skus)];
		const claims = new Map<string, SkuOwnerDoc>();
		for (let at = 0; at < unique.length; at += IN_BATCH) {
			const docs = await readIdBatch(this.#skuOwners, unique.slice(at, at + IN_BATCH));
			for (const [sku, claim] of docs) claims.set(sku, claim);
		}
		return claims;
	}

	/** The products behind other owners' claims, by the id each claim names. */
	async #readClaimOwners(ids: readonly ProductId[]): Promise<Map<string, ProductCommerceDoc>> {
		const unique = [...new Set(ids)];
		const owners = new Map<string, ProductCommerceDoc>();
		const [first] = unique;
		if (first !== undefined && unique.length === 1) {
			const doc = await this.#products.get(first);
			return doc === null ? owners : owners.set(first, normalizeProductDoc(doc));
		}
		for (let at = 0; at < unique.length; at += IN_BATCH) {
			const docs = await readIdBatch(this.#products, unique.slice(at, at + IN_BATCH));
			for (const [id, doc] of docs) owners.set(id, normalizeProductDoc(doc));
		}
		return owners;
	}

	/** `ref`'s live claim on `sku` as it stands now, or `null` when it holds none. */
	async #readOwnClaim(sku: string, ref: SkuOwnerRef): Promise<SkuHold | null> {
		const current = await this.#skuOwners.getVersioned(sku);
		if (current === null || !current.value.live || !isOwnedBy(current.value, ref)) return null;
		return { sku, revision: current.revision, doc: current.value };
	}

	/** The claim a tombstone of `ref` gives back, or `null` when it must keep it. */
	async #releasableClaim(
		doc: ProductCommerceDoc,
		sku: Sku | null,
		ref: SkuOwnerRef,
	): Promise<SkuHold | null> {
		const claim = sku === null ? null : await this.#readOwnClaim(sku, ref);
		return claim === null || owesCarry(doc, claim.doc) ? null : claim;
	}

	/**
	 * Release a claim read BEFORE a tombstone (a soft delete, an orphaning) at exactly
	 * that revision, once the tombstone has committed — and do nothing on a mismatch.
	 * A finished rename gives its source back the same way; see `#finishCarry`.
	 *
	 * The document is RETAINED with `live: false` rather than deleted, so the next
	 * claimant takes it over in one guarded write instead of a delete-then-insert
	 * with a window in the middle.
	 *
	 * The tombstone and the release are two writes, and a restore (or a variant
	 * resurrect) can run between them: it finds the claim still live and ours,
	 * heartbeats it, and commits the row live with the sku. A release that re-read the
	 * claim would see "live and ours" and free the claim that row now stands on, and
	 * another product could take the sku and share its stock. Any write to the claim
	 * after the pre-read moves its revision, so a mismatch means someone renewed it
	 * after the tombstone, and the release must not touch it.
	 *
	 * A skipped claim whose row really is still tombstoned is backed by nothing, so the
	 * lease ({@link CLAIM_ABANDON_AFTER_MS}) lets the next claimant take it over: the
	 * cost of skipping is at most one lease of refusals, never a sku held for good.
	 */
	async #releaseClaimAt(claim: SkuHold): Promise<void> {
		await this.#skuOwners.compareAndSet(claim.sku, claim.revision, { ...claim.doc, live: false });
	}

	#cas<T>(operation: string, step: (attempt: number) => Promise<CasStep<T>>): Promise<T> {
		return withCasRetry(operation, step, this.#retry);
	}
}

// -- predicates and projections ---------------------------------------------

/** What one low-stock resolution found; see `#lowStockMatches`. */
interface LowStockMatches {
	/** Every row the whole filter accepts, in no particular order. */
	readonly rows: readonly ProductCommerceDoc[];
	/** The on-hand count the rows were decided on, by sku; absent is unknown. */
	readonly onHand: ReadonlyMap<string, number>;
}

/** The filter axes a low-stock resolution depends on — equal keys, equal results. */
function lowStockKey(filter: ProductListFilter): string {
	return JSON.stringify([
		filter.deleted === true,
		filter.active ?? null,
		filter.productKind ?? null,
		filter.search ?? null,
		filter.lowStockThreshold ?? null,
	]);
}

/**
 * One page of `rows` under `created_at DESC, product_id DESC` — sorted in
 * CODE-UNIT order here, which is the adapter's total order — with the `limit + 1`
 * row deciding whether `nextCursor` is a position or null.
 */
async function pageOf(
	rows: readonly ProductCommerceDoc[],
	limit: number,
	readStock: (skus: string[]) => Promise<ReadonlyMap<string, number>>,
): Promise<ProductListResult> {
	const merged = rows.toSorted(byNewestFirst).slice(0, limit + 1);
	const returned = merged.length > limit ? merged.slice(0, limit) : merged;
	const last = returned.at(-1);
	const nextCursor =
		merged.length > limit && last !== undefined
			? { createdAt: last.createdAt, productId: last.productId }
			: null;
	const stock = await readStock(skusOf(returned));
	const products = returned.map((doc) =>
		toProductSummary(doc, doc.sku === null ? null : (stock.get(doc.sku) ?? null)),
	);
	return { products, nextCursor };
}

/**
 * Validates `filter.lowStockThreshold` BEFORE any row is considered, via the
 * shared domain guard every adapter calls — so an empty store throws exactly like
 * a populated one, and a `NaN` threshold can never silently decide "nothing is
 * low stock".
 */
function assertValidLowStockThreshold(filter: ProductListFilter): void {
	if (
		filter.lowStockThreshold !== undefined &&
		!isValidLowStockThreshold(filter.lowStockThreshold)
	) {
		throw new InvalidLowStockThresholdError(filter.lowStockThreshold);
	}
}

/**
 * The pushed-down half of the list predicate, shared VERBATIM by `listProducts`
 * and `countProducts` — which is why a count can never disagree with the page it
 * captions.
 *
 * `lifecycle` carries the tombstone axis AND excludes a document that holds only
 * variants. The cursor contributes its coarse `createdAt` bound only; the exact
 * position is decided in memory, because `(createdAt, productId)` keyset
 * semantics need an OR the algebra does not have.
 */
function productListWhere(
	filter: ProductListFilter,
	cursor: { createdAt: string; productId: string } | null,
): WhereClause {
	const where: WhereClause = { lifecycle: filter.deleted === true ? "deleted" : "live" };
	if (filter.active !== undefined) where.publishKey = publishKeyFor(filter.active);
	if (filter.productKind !== undefined) where.productKind = filter.productKind;
	if (cursor !== null) where.createdAt = { lte: cursor.createdAt };
	return where;
}

/** Strictly after the cursor position under `createdAt DESC, productId DESC`. */
function isAfterCursor(
	doc: ProductCommerceDoc,
	cursor: { createdAt: string; productId: string } | null,
): boolean {
	if (cursor === null) return true;
	if (doc.createdAt > cursor.createdAt) return false;
	if (doc.createdAt < cursor.createdAt) return true;
	return doc.productId < cursor.productId;
}

/** `created_at DESC, product_id DESC`, in code-unit order — never a locale. */
function byNewestFirst(a: ProductCommerceDoc, b: ProductCommerceDoc): number {
	return a.createdAt === b.createdAt
		? codeUnitDesc(a.productId, b.productId)
		: codeUnitDesc(a.createdAt, b.createdAt);
}

/**
 * Advance a claim's `claimedAt` lease stamp strictly past `prior` without
 * inflating the millisecond lease duration when two writes land in the same
 * millisecond (#637).
 *
 * Uses `now.toISOString()` whenever the clock has moved past `prior`. Within
 * the same millisecond (or on a backward clock step), increments a 3-digit
 * sub-millisecond fractional suffix (`.sss001Z`..`.sss999Z`), rolling into the
 * next millisecond via {@link nextWatermarkIso} only after 999 same-ms renewals.
 * Every value is valid RFC 3339 / ISO-8601 UTC, parses back to the exact
 * millisecond in `new Date(...)` (preserving exact `CLAIM_ABANDON_AFTER_MS`
 * expiry), and differs by string equality so {@link sameClaim} never misses a
 * same-millisecond write (`#heartbeatClaim`, `#rewriteClaim`, `#claimSku`, or
 * `#retireClaim`).
 */
function nextClaimedAtIso(prior: string, now: Date): string {
	const validNow = validateCommerceClock(now);
	const nowMs = validNow.getTime();
	const priorMs = Date.parse(prior);
	if (Number.isNaN(priorMs) || nowMs > priorMs) return validNow.toISOString();
	const subMatch = /\.\d{3}(\d{3})Z$/.exec(prior);
	const sub = subMatch !== null ? Number(subMatch[1]) : 0;
	if (sub < 999) {
		const base = new Date(priorMs).toISOString();
		return `${base.slice(0, -1)}${String(sub + 1).padStart(3, "0")}Z`;
	}
	return nextWatermarkIso(new Date(priorMs).toISOString(), validNow);
}

function parseClaimedAt(iso: string): { readonly ms: number; readonly sub: number } | null {
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return null;
	const subMatch = /\.\d{3}(\d{3})Z$/.exec(iso);
	return { ms, sub: subMatch !== null ? Number(subMatch[1]) : 0 };
}

/**
 * Chronological order of two `claimedAt` stamps, including the 3-digit
 * sub-millisecond suffix {@link nextClaimedAtIso} emits for same-ms renewals.
 * Returns `-1` when an unparseable value is compared against a different string.
 */
function compareClaimedAt(a: string, b: string): number {
	if (a === b) return 0;
	const pa = parseClaimedAt(a);
	const pb = parseClaimedAt(b);
	if (pa === null || pb === null) return -1;
	return pa.ms !== pb.ms ? pa.ms - pb.ms : pa.sub - pb.sub;
}

/**
 * The guard that says "this claim is still what was read": its owner, its lease
 * stamp and whether it is live. A claim, a heartbeat and a take-over all stamp a new
 * `claimedAt`, and a release clears `live`, so nobody's write slips past it.
 *
 * `live` is a JSON boolean, which reads back as 1 or 0 on SQLite and D1 and as the
 * text `true` or `false` on Postgres, and better-sqlite3 cannot bind a boolean at
 * all, so it is asked for as either spelling.
 */
function sameClaim(claim: SkuOwnerDoc): UpdateIfArgs<SkuOwnerDoc>["where"] {
	const live: WhereValue = { in: claim.live ? [1, "true"] : [0, "false"] };
	return {
		ownerKind: claim.ownerKind,
		ownerId: claim.ownerId,
		variantKey: claim.variantKey,
		claimedAt: claim.claimedAt,
		live,
		withdrawing: null,
		allocationId: claim.allocationId ?? null,
	};
}

function skusOf(rows: readonly { sku: string | null }[]): string[] {
	return rows.flatMap(({ sku }) => (sku === null ? [] : [sku]));
}

/** Match exact SKU or title substring, both case-insensitive. */
function matchesSearch(doc: ProductCommerceDoc, filter: ProductListFilter): boolean {
	if (filter.search === undefined) return true;
	const needle = filter.search.toLowerCase();
	const bySku = doc.sku !== null && doc.sku.toLowerCase() === needle;
	const byTitle = doc.title !== null && doc.title.toLowerCase().includes(needle);
	return bySku || byTitle;
}

/**
 * Guard 4 of the product edit, all three sub-axes, in the port's order.
 *
 *  a. a `price` whose currency differs from the STORED price's (a first pricing
 *     accepts any currency);
 *  b. a `compareAtPrice`/`unitCost` supplied WITHOUT a price in the same edit whose
 *     currency differs from the stored price currency — INCLUDING the not-priced-yet
 *     case, since compare-at and cost require something to match. When a price IS
 *     in the same edit, the within-edit currencies were checked upstream and (a)
 *     fixes the row currency, so they inherit it with no separate guard;
 *  c. a `price` whose currency differs from any LIVE VARIANT's — the reciprocal of
 *     the variant path's own guard, and resolved from the SAME document, so a
 *     product repricing and a variant pricing cannot both pass by reading each
 *     other's "before" state.
 */
function productCurrencyMismatch(
	doc: ProductCommerceDoc,
	input: UpdateProductCommerceFieldsInput,
): boolean {
	if (input.price !== undefined) {
		if (doc.price !== null && doc.price.currency !== input.price.currency) return true;
		const clash = liveVariants(doc).some(
			(variant) => variant.price !== null && variant.price.currency !== input.price?.currency,
		);
		if (clash) return true;
		return false;
	}
	const rowCurrency = doc.price?.currency ?? null;
	for (const extra of [input.compareAtPrice, input.unitCost]) {
		if (extra !== undefined && extra !== null && extra.currency !== rowCurrency) return true;
	}
	return false;
}
