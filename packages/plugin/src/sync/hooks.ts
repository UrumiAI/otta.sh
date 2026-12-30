import { makeCommerceClient } from "../commerce/make-commerce-client.js";
import {
	readBackgroundWork,
	WORKERS_FREE_MAX_QUERY_BUDGET,
} from "../cron/background-work-setting.js";
import { ALLOWED_HOSTS } from "../manifest.js";
import type {
	ContentDeleteEvent,
	ContentHookEvent,
	ContentStateChangeEvent,
	HookHandler,
	PluginContext,
} from "../types.js";
import type {
	CommerceClient,
	UpsertProductCommerceInput,
} from "../product-commerce/commerce-client.js";
import { parseProductTitle } from "./parse-product-title.js";
import {
	deriveDeleteIdempotencyKey,
	derivePublishIdempotencyKey,
	deriveRestoreIdempotencyKey,
	deriveSaveIdempotencyKey,
	deriveUnpublishIdempotencyKey,
} from "./derive-idempotency-key.js";
import { normalizeWatermark } from "./normalize-watermark.js";
import { syncVariants, type VariantSyncClient, type VariantSyncOutcome } from "./variants.js";

/**
 * ONE HOME PER FIELD (PR 1b) — what this module does, and no longer does.
 *
 * The CMS content document used to carry a `commerce` JSON bag (sku, price,
 * currency, stock, kind, tax class, dimensions) written by an on-screen
 * "Product data" Block Kit field widget, which these hooks validated and
 * projected into `product_commerce`. That made the admin console a SECOND
 * writer of the same columns, and the next CMS publish reverted every console
 * edit it overlapped (pinned for months as the store contract's `KNOWN GAP
 * (F4)` case).
 *
 * The bag, the widget and its validator are gone. Commercial fields now have
 * exactly one home — `product_commerce`, edited only from the admin's Pricing
 * & inventory page.
 *
 * WHAT THE SYNC STILL CARRIES: the product TITLE, and only the title. That is
 * PERMANENT, not transitional. `createOrderFromCart` rejects a null-title line
 * (`packages/domain/src/orders/create-order-from-cart.ts`), so the order
 * pipeline needs a title snapshot source it can read without a cross-database
 * join — which the architecture forbids. So `product_commerce.title` survives
 * as a DERIVED, SINGLE-WRITER CACHE whose only writer is this file. The CMS
 * `products` collection owns the value; this projects it.
 *
 * CONSEQUENCES, both real and both deliberate:
 *
 *  - **Every save of a products document now upserts.** There is no bag to be
 *    absent and no sku to be missing, so the old "create-then-price" and
 *    "no sku" skips are gone. A product saved with nothing but a title gets a
 *    bare `product_commerce` row and therefore APPEARS in Pricing & inventory,
 *    unpriced and ready to be priced — which is the point. It also means a
 *    published, unpriced, sku-less product is now `active: true`, a state that
 *    could not previously occur. It is not purchasable: `listCommerceByIds`
 *    filters commerce-incomplete rows in SQL and `joinProduct` reports
 *    `purchasable: false`. The admin's status label says so ("active (not
 *    priced)"), and an untitled one reads "active (needs a title)".
 *  - **A content-only save churns `product_commerce.updated_at`.** A
 *    description edit or an image swap still mints a fresh idempotency key (see
 *    `derive-idempotency-key.ts`), applies a no-change upsert, and invalidates
 *    the `expectedUpdatedAt` carrier in an open Pricing & inventory form — a
 *    spurious "This product changed since you opened it". Known regression,
 *    tracked as issue #153. **Do NOT fix it by deriving the idempotency key
 *    from the payload**: guard 1 (the replay guard) and guard 2 (the watermark
 *    guard) are ANDed on the same `onConflict().doUpdateSet()`, and
 *    `content_updated_at` sits INSIDE that SET block — so a same-key no-op
 *    freezes the watermark, and a rename-and-rename-back under reordered
 *    delivery would then leave the cache permanently wrong on the value
 *    `order_items` snapshots. The correct seam is making `updated_at`
 *    conditional on an owned column genuinely differing, in the adapter.
 *
 * SINCE VARIANTS, THE SYNC CARRIES ONE MORE CMS-OWNED NAME — a variant's, at
 * variant grain (ADR-0016, which applies ADR-0013 one level down clause for
 * clause). The repeater on the products document declares which sizes exist and
 * what each is called; `sync/variants.ts` projects it through the SAME channel,
 * on the same hooks, the same watermark and the same fire-and-forget posture,
 * and it too can write nothing commercial. A document with no repeater — the
 * entire live catalogue — takes exactly the path it always did, down to the
 * request count.
 *
 * THE VARIANT KEY IS ENFORCED BY RECOVERY, NOT BY REFUSAL (ADR-0016, amended
 * 2026-08-09). The key is the variant's identity and is immutable in the store —
 * it appears in no `SET` clause and neither write input carries a field that
 * could change it — so a key that changes in the CMS reads here as one variant
 * dropped and another declared. This module does NOT refuse that at save time,
 * and the amendment records why the CMS cannot express such a refusal: the save
 * hook returns a replacement content bag rather than a verdict, a sandboxed
 * hook's error is logged while the save proceeds, the event carries no pre-save
 * document (and, on an update, no id) to compare against, and a repeater
 * sub-field is declared with a slug, type, label, required flag and option list
 * — no uniqueness rule and no immutability rule.
 *
 * SO THE DESIGN PUTS THE GUARANTEE ON THE OTHER SIDE OF THE MISTAKE, and it is
 * a real one rather than a consolation:
 *
 *  - A DROP IS DEACTIVATION, NEVER DELETION. The orphaned row keeps its sku, its
 *    price and its inventory, and its stock stays where it is under the sku it
 *    was already keyed by. Nothing is destroyed by a re-key.
 *  - A RE-KEY IS REVERSIBLE, AND THE REPAIR VERB IS PUBLISH. Restoring the
 *    original key in the CMS resurrects that same row under the resurrect rules
 *    — a kept sku keeps its units — but resurrect applies ONLY on a STRICTLY
 *    NEWER content watermark, and on a revision-supporting collection a
 *    draft-only save can leave `updatedAt` frozen (em-dash stopped stamping it
 *    on a column no-op; see `derive-idempotency-key.ts`). So re-adding a deleted
 *    key while the document sits in the draft window leaves the variant orphaned
 *    until "Publish changes" — the same recovery verb publish atomicity already
 *    makes load-bearing above. A bare re-save repairs it only where the CMS
 *    actually bumps the watermark. Either way it is a CMS action, never a manual
 *    reconciliation of the commerce database.
 *  - A REUSED KEY RESOLVES DETERMINISTICALLY. `parseVariantRepeater` declares
 *    the first occurrence and reports the rest, so the stored name never depends
 *    on request ordering, and one typo never orphans a live size.
 *
 * WHAT THIS OBLIGES ELSEWHERE, stated here because this module is what creates
 * the obligation: the admin's variant list MUST render an orphaned row
 * distinctly. With no save-time refusal, that row is the only place a mistaken
 * re-key becomes visible to the person who made it, and it is what makes the
 * mistake recoverable rather than merely survivable. Filtering orphans out of
 * that list, or drawing them as ordinary rows, is not a display choice — it
 * removes the enforcement this design substitutes for the refusal.
 */

/**
 * Whether a content hook may send its variant sync again for the sizes the first
 * call left (#637): only on Workers Paid, whose invocations have a thousand queries
 * rather than fifty. The plan is what the operator set as "Background work per
 * minute", read only when asked. Unset, or unreadable, it is Free.
 */
function roomOnPaid(ctx: PluginContext): () => Promise<boolean> {
	return async () => (await readBackgroundWork(ctx)) > WORKERS_FREE_MAX_QUERY_BUDGET;
}

/**
 * The content field carrying the product title — the value an ORDER LINE
 * SNAPSHOTS at purchase time, without which the product is unpurchasable
 * (`createOrderFromCart` rejects a null title with `PRODUCT_NOT_PRICED`).
 *
 * `data.title` IS A HARD ASSUMPTION, stated here so it is never a mystery. The
 * title is NOT a top-level hook field: em-dash's `ContentItem`
 * (`packages/core/src/database/repositories/types.ts`) has no `title` member at
 * all. `mapRow()` copies every column NOT in `SYSTEM_COLUMNS` into `data`
 * (`repositories/content.ts`), `title` is an ordinary user-defined collection
 * field (`sites/store/seed/seed.json` declares it `required` on `products`),
 * and `contentItemToRecord = { ...item }` passes the item through verbatim — so
 * a hook receives the title at `content.data.title`. em-dash's own code reads it
 * that way (`query.ts`: "entries[0].data.title"; `seo/index.ts`: "title from
 * `data.title`"), as does this repo's theme (`sites/store/src/lib/products.ts`
 * projects `data.title` into `CmsProductContent`).
 *
 * A collection that names its title field something else therefore syncs
 * everything EXCEPT the title and logs a specific line saying so on every save —
 * deliberately legible, and deliberately NOT fatal (see `parseProductTitle`).
 */
const TITLE_FIELD = "title";

/** Reads the product title out of the saved content record's `data` bag.
 *  Defensive about the `data` overlay shape — a non-object `data` yields
 *  `undefined` rather than throwing, because a hook must never fail a CMS save.
 *  `undefined` when the field is absent; em-dash's `mapRow` EXCLUDES null
 *  columns from `data`, so a null title arrives as an ABSENT key, never `null`. */
function readContentTitle(content: Record<string, unknown>): unknown {
	const data = content["data"];
	return typeof data === "object" && data !== null
		? (data as Record<string, unknown>)[TITLE_FIELD]
		: undefined;
}

/** The only EmDash collection this plugin syncs (plan §2). */
export const PRODUCTS_COLLECTION = "products";

/**
 * The EmDash content lifecycle status (`ContentItem.status`, verified against
 * `~/em-dash` `packages/core/src/database/repositories/types.ts` — a `status:
 * string` carried verbatim into every content-hook record by
 * `contentItemToRecord = { ...item }`) that means "currently published". Saving
 * an already-published item preserves this status (`content.ts` save path keeps
 * `status = "published"`), so a `content:afterSave` for a live product reports
 * it here.
 */
export const PUBLISHED_STATUS = "published";

/**
 * True when this save staged a PENDING DRAFT over content that is currently
 * LIVE — i.e. the merchant's edit is waiting behind "Publish changes" and
 * NOTHING live-affecting may be pushed for it yet (publish-atomicity, plan
 * §2.2).
 *
 * EmDash models a pending draft as two nullable revision POINTERS, not a
 * data column: `liveRevisionId` / `draftRevisionId`, both emitted as top-level
 * fields on the hook record. Draft state is DERIVED, never stored — the admin's
 * own `getDraftStatus` is `!liveRevisionId ? "unpublished" : (draftRevisionId
 * && draftRevisionId !== liveRevisionId) ? "published_with_changes" :
 * "published"`. Crucially the row's `status` column stays `"published"`
 * throughout `published_with_changes`, which is exactly why a bare
 * `status === "published"` check cannot see a pending draft.
 *
 *  - **Clause 1** is EmDash's own `published_with_changes`: both pointers are
 *    present and they diverge.
 *  - **Clause 2** covers rows that are live BY STATUS but carry no
 *    live-revision pointer. `ContentRepository.create()` accepts `status`
 *    verbatim and its INSERT column list contains no `live_revision_id`, so an
 *    API / CLI / MCP / importer create-with-`status:"published"` yields exactly
 *    that shape; a later save sets `draftRevisionId` while `liveRevisionId`
 *    stays null, and clause 1 alone would let the price leak.
 *
 * Deliberately NOT `status` alone (identical in the clean and pending-draft
 * states) and NOT `liveData` (hydration sets it whenever `draftRevisionId` is
 * non-null, INCLUDING for a never-published draft, which must keep syncing).
 * Pointers also degrade correctly: on a collection WITHOUT `"revisions"` a save
 * writes the live columns directly and `draftRevisionId` is always null, so a
 * save there IS the live change and syncs — one predicate, both site shapes.
 * If the pointer fields are absent entirely (an older/different host) this is
 * `false` and behavior is exactly what it was before publish atomicity.
 *
 * Exported so it can be unit-tested without the workerd sandbox.
 */
export function hasPendingDraft(content: Record<string, unknown>): boolean {
	const draft = content["draftRevisionId"];
	if (typeof draft !== "string" || draft.length === 0) return false; // no pending draft at all.
	const live = content["liveRevisionId"];
	if (typeof live === "string" && live.length > 0) return live !== draft; // clause 1.
	return content["status"] === PUBLISHED_STATUS; // clause 2.
}

/**
 * The ONLY fields the CMS sync may put on the wire — the title (or, issue #112,
 * the reason the content's title was rejected), and (added by the callers) the
 * ordering watermark.
 *
 * This is a `Pick`, not the full `UpsertProductCommerceInput`, and that is the
 * structural half of the guard. The wide type declares `sku`, `price`,
 * `initialOnHand`, `productKind`, `taxClass` and the dimensions; against it,
 * re-adding a commercial field to this path would compile and be caught only by
 * a test. Against this type it does not compile. Same enforcement ladder
 * ADR-0013 argues for on the admin-edit side: the type first, the test second,
 * the prose third.
 */
export type SyncUpsertBody = Pick<
	UpsertProductCommerceInput,
	"title" | "titleRejection" | "contentUpdatedAt"
>;

/** The outcome of deriving a `product_commerce` upsert body from a content
 *  record. There is no "skip" and no "invalid" arm any more: the body carries
 *  at most a title, so there is nothing left to reject and no reason to
 *  withhold the row. `titleProblem` is the caller's log line, never fatal. */
export interface DerivedContent {
	body: SyncUpsertBody;
	/** Why the body carries no `title`, when it doesn't — logged by the
	 *  caller, NEVER fatal (see `parseProductTitle`). */
	titleProblem?: string;
}

/**
 * The single derive: content record → `product_commerce` upsert body.
 *
 * `content:afterSave` (for content that is NOT live), `content:afterPublish`
 * (for content that is BECOMING live) and the cron's `product-reconcile` sweep
 * (for content that IS live and whose sync was lost, via `syncLiveProduct`) all
 * go through here, so the one projected field is defined once.
 *
 * THE BODY IS TITLE-ONLY, AND IT ALWAYS APPLIES. No commercial field is read
 * from content any more (PR 1b — see the module header), so:
 *
 *  - there is no money on this path at all, hence no float/currency rejection
 *    to make. Money integrity now lives entirely where money is entered: the
 *    service's `int()` zod bounds on the edit/upsert bodies, the admin form's
 *    exact-integer minor-unit parsing, and the branded `Cents` type;
 *  - there is no sku to be missing, so the old "never mint a partial row" skip
 *    is gone. Minting the bare row IS the fix — it is what makes a CMS product
 *    show up in Pricing & inventory waiting to be priced;
 *  - an ABSENT title omits ONLY itself and surfaces as `titleProblem`. The
 *    row is still upserted (which keeps the "every CMS product has a row"
 *    invariant true for a collection with no `title` field at all), and the
 *    store PRESERVES any title already stored when the field is absent;
 *  - a PRESENT but unusable title (over 500 characters, blank, not text) is
 *    sent as `titleRejection` instead (issue #112). Omitting it used to keep the
 *    PREVIOUS title, so the storefront showed the new name while a new order
 *    snapshotted the old one, and the only signal was a log line. The store now
 *    clears the stale title and records the reason, which the admin's Pricing &
 *    inventory panel shows; the product cannot be ordered until the CMS entry is
 *    renamed. The CMS save itself cannot be refused from here (see the module
 *    header: the save hook returns a content bag, not a verdict, and a sandboxed
 *    hook's error is logged while the save proceeds).
 */
export function deriveContent(content: Record<string, unknown>): DerivedContent {
	// TITLE: read from `content.data.title` — the CONTENT's own field. One
	// source of truth, so the storefront heading and the order line's snapshot
	// cannot drift. Done here, in the SHARED derive, so both hooks carry it.
	const parsed = parseProductTitle(readContentTitle(content));
	if ("title" in parsed) return { body: { title: parsed.title } };
	if (parsed.rejection !== undefined) {
		return { body: { titleRejection: parsed.rejection }, titleProblem: parsed.problem };
	}
	return { body: {}, titleProblem: parsed.problem };
}

/**
 * `content:afterSave` → LIFECYCLE + TITLE. This hook is the CMS half of the
 * product's life: it guarantees the `product_commerce` row EXISTS, keeps its
 * title cache current, and activates it when the document is live. It carries
 * no commercial data (PR 1b — see the module header).
 *
 *   - THE ROW ALWAYS EXISTS. Every save of a products document upserts, even
 *     one with nothing but a title. That is how a CMS product becomes visible
 *     in Pricing & inventory, unpriced and ready to be priced. Before 1b a
 *     product with no sku got NO row and was simply invisible there.
 *   - TITLE: taken from the CONTENT field `data.title` (not a top-level field —
 *     em-dash's `ContentItem` has none). Without it the row's title stays NULL
 *     and `createOrderFromCart` rejects the buyer's checkout with
 *     `PRODUCT_NOT_PRICED`. An ABSENT title omits only itself and logs; a
 *     present but unusable one is sent as `titleRejection` (#112), which clears
 *     the stored title. Either way the row is still created.
 *   - The upsert carries ONLY the title + the ordering watermark; it NEVER
 *     touches `active`/`deletedAt`. Activation is the guarded call below. It
 *     also never touches sku, price, stock, kind, tax class or dimensions —
 *     those are Pricing & inventory's, and re-sending them here is exactly the
 *     clobber 1b removed.
 *
 * Firing twice with the same `content.updatedAt` AND `version` yields exactly
 * one applied write (idempotency-key replay dedupe); the `contentUpdatedAt`
 * watermark lets the service reject a delayed/out-of-order OLDER save as a
 * stale no-op (review S1). The watermark stays load-bearing precisely BECAUSE
 * the title still flows: an out-of-order delivery must not reinstate an older
 * name on the value `order_items` snapshots.
 *
 * Activation (issue #82): when the saved product is CURRENTLY PUBLISHED, the
 * just-derived row is activated in the same sync through the DEDICATED, guarded
 * `activate` — never an `active` field on the upsert. Routing through
 * `activate` preserves the invariant that a SOFT-DELETED row is never
 * resurrected (the store no-ops the flip on a tombstone), and the shared
 * publish idempotency key + watermark make it converge with the real
 * `content:afterPublish` (same `updatedAt` ⇒ same key/watermark ⇒ one applied
 * flip). Ordering: upsert FIRST, then activate.
 *
 * PUBLISH ATOMICITY (plan §2.1a / §2.5) — the load-bearing guard. When the save
 * staged a PENDING DRAFT over content that is already LIVE (`hasPendingDraft`),
 * this hook sends NOTHING: not the upsert, and not the activate. EmDash hands
 * `afterSave` the hydrated DRAFT data on purpose ("Hydrate draft data BEFORE
 * firing afterSave hooks so the hook sees the same effective data the response
 * surfaces"), so pushing it would put the draft's price live under the old
 * published content — the exact bug this guard closes. The activate is deferred
 * with it because an activate is itself a live-affecting flip: on a
 * pending-draft save of a deactivated row it would re-latch the product
 * purchasable at the stale price with no publish. The commerce for that save
 * lands at `content:afterPublish`, together with the content.
 *
 * Cost, stated plainly: a row stuck content-live-but-unpurchasable (an earlier
 * `activate` lost) no longer heals on the merchant's next save, because a save
 * of live content now sends nothing. It heals from the cron's
 * `product-reconcile` sweep (issue #95, `cron/sweeps.ts`), which re-derives
 * every PUBLISHED product from its live content through `syncLiveProduct` —
 * the publish path itself — and re-asserts `active`; or at once, by a click on
 * "Publish changes".
 *
 * Fire-and-forget (plan §4): `afterSave` requires only `content:read` and must
 * never fail the CMS save. A storage failure is logged, not thrown. What a lost
 * save sync leaves behind depends on the product's state: for a PUBLISHED
 * product the reconcile sweep re-derives the title (from the live content, at
 * the next pass — at most a maintenance interval after it finishes its
 * rotation) and re-asserts `active`; for a product that is NOT live (a draft)
 * the sweep never writes the title — on a revision-supporting collection the
 * content columns it can read are not the draft the merchant just saved — so
 * that sync stays lost until the next save re-fires this hook (the idempotent
 * upsert makes that replay safe). An inactive draft's title is not on sale.
 */
export function createAfterSaveHandler(
	allowedHosts: readonly string[] = ALLOWED_HOSTS,
): HookHandler<ContentHookEvent> {
	return async (event, ctx) => {
		if (event.collection !== PRODUCTS_COLLECTION) return;
		const id = event.content["id"];
		if (typeof id !== "string" || id.length === 0) return; // no CMS id yet — nothing to sync.

		// PUBLISH ATOMICITY: the save staged a pending draft over LIVE content —
		// send nothing that affects live state. Both the upsert and the activate
		// move to `content:afterPublish`, so content and commerce change together.
		// The title is live-affecting too: it is what an order line snapshots and
		// what the admin's product list shows, so a draft rename must not land
		// under the still-published old content. The log line is the only
		// developer-visible answer to "I saved and nothing changed".
		if (hasPendingDraft(event.content)) {
			console.info(
				`[otta] content:afterSave: product_id=${id} has PENDING DRAFT changes over live content — commerce sync deferred to publish (no upsert, no activate). The saved values go live when the merchant clicks "Publish changes".`,
			);
			return;
		}

		const derived = deriveContent(event.content);
		const body = derived.body;
		// NOT fatal — the row is still created/refreshed. Logged because a row
		// with no title is not orderable (`PRODUCT_NOT_PRICED` at checkout), so
		// this is the one line that explains an otherwise baffling checkout
		// failure.
		if (derived.titleProblem !== undefined) {
			console.warn(
				`[otta] content:afterSave: product_id=${id} synced WITHOUT a title (${derived.titleProblem}). The product cannot be ordered until it has one — checkout rejects an untitled product with PRODUCT_NOT_PRICED. The title is read from the content field \`data.title\`.`,
			);
		}

		const updatedAt = event.content["updatedAt"];
		// `version` is load-bearing since emdash 0.30.0: a draft-only save is a
		// column no-op there, so `updatedAt` FREEZES and only `version` moves
		// (see derive-idempotency-key.ts). Without it every price edit after the
		// first collapses onto one key and the store's replay guard drops it.
		const key = deriveSaveIdempotencyKey(event.collection, id, updatedAt, event.content["version"]);
		// The service validates the watermark STRICTLY as Date.toISOString()
		// output (review F1 — a raw lexicographic SQL comparison), so normalize
		// whatever date shape the CMS hands us; an unparseable value omits the
		// watermark (no ordering guard) rather than failing the sync on a 400.
		const watermark = normalizeWatermark(updatedAt);
		try {
			const client = await makeCommerceClient(ctx);
			await client.upsertProductCommerce(
				id,
				// The title (when usable) + the ordering watermark, and nothing
				// else. NEVER `active`/`deletedAt` — activation is the guarded call
				// below — and never a commercial field.
				watermark !== undefined ? { ...body, contentUpdatedAt: watermark } : body,
				key,
			);
			// Issue #82: activate an already-published product in the same save.
			// SINCE 1b this reaches products it previously skipped: a published,
			// unpriced, sku-less product now gets a row and is activated. It is not
			// purchasable — `listCommerceByIds` filters commerce-incomplete rows in
			// SQL, so no commerce data reaches the catalog wire for it and
			// `joinProduct` reports `purchasable: false`. It is still LISTED on
			// `/products` (that grid comes from CMS content), just with no price, no
			// add-to-cart and a "not currently available" note. The admin status
			// label distinguishes it ("active (not priced)").
			if (event.content["status"] === PUBLISHED_STATUS && watermark !== undefined) {
				await client.activateProductCommerce(
					id,
					derivePublishIdempotencyKey(event.collection, id, updatedAt),
					watermark,
				);
			}
			// THE REPEATER'S OWN PROJECTION (ADR-0016) — same client, same watermark,
			// same save. Placed AFTER the activate so it can never affect the publish
			// gate, and it NEVER THROWS: a variant failure logs on its own line and
			// leaves the product's sync alone. A document with no repeater returns
			// immediately, having sent nothing — which is the entire live catalogue.
			await syncVariants({
				client,
				collection: event.collection,
				productId: id,
				content: event.content,
				watermark,
				hook: "content:afterSave",
				allowedHosts,
				roomForMore: roomOnPaid(ctx),
			});
		} catch (err) {
			console.error(
				`[otta] content:afterSave sync failed for product_id=${id} (host allowlist: ${allowedHosts.join(", ")}). If the product is published, the cron's product-reconcile sweep re-derives it from the live content on its next pass; a draft's sync (the title cache, and any variant this save declared or dropped) is lost until the product is saved/published again:`,
				err,
			);
		}
	};
}

/**
 * `content:afterDelete` → soft delete (plan §1 case 2 / §6 step 7). Soft-
 * delete on both trash and permanent delete (plan §4/§8 Risk 6) — order
 * history integrity; a hard purge policy is a later retention decision, not
 * built here.
 *
 * NO VARIANT TRANSITION, deliberately. `ContentDeleteEvent` carries only
 * `{id, collection, permanent}` — no `content`, so no repeater and no watermark
 * — and orphaning a deleted product's sizes would buy nothing anyway: the
 * product row's own tombstone already withholds the whole product from every
 * catalog and checkout path, and a variant's rows keep their sku, price and
 * stock exactly as an orphan's would. Retaining them is the point.
 *
 * A LOST DELIVERY IS SWEPT (issue #374). This hook stays fire-and-forget — it must
 * never fail the CMS delete — so a soft delete that fails here is completed by the
 * cron's `product-orphans` leg (`cron/sweeps.ts`): it walks the live commerce rows,
 * asks `ctx.content` whether each one's document still exists, and soft-deletes the
 * row under THIS hook's idempotency key only once the CMS — able to list products,
 * and to read some other product in the same run — has answered "not found" three
 * times in a row on each of three runs a cadence apart.
 * Without it, a product deleted and re-created (a new CMS id) left the old row live
 * for good, holding the sku the new one needs.
 *
 * A LATE DELIVERY AFTER A RESTORE (issue #447) must not re-delete. When the host
 * hands over `ctx.content`, the document is read first: found means it was
 * restored before this hook ran, so the row is left live. A `null` (re-read once)
 * or a failed read deletes as before.
 *  - Found but NOT published (a restore brings a document back as a draft): the
 *    row may still be active from before the trash, because the restore found it
 *    live and did nothing. It is deactivated at the document's own `updatedAt`, so
 *    a newer publish still wins and an older one cannot re-activate it.
 *  - A failed read after a restore still tombstones. That is safe — the row is
 *    unsellable — and the recovery is to trash and restore the product again.
 *  - The found-guard assumes reads are not served by a lagging D1 read replica.
 *    Replication is off; the D1-session test in #447 is the prerequisite for
 *    turning it on.
 */
export function createAfterDeleteHandler(): HookHandler<ContentDeleteEvent> {
	return async (event, ctx) => {
		if (event.collection !== PRODUCTS_COLLECTION) return;
		// A LATE delivery (issue #447): the product may have been restored from the
		// trash before this deferred hook ran. A document the CMS has NOW is not
		// deleted, so the row is left live. A `null` or a failed read deletes, as
		// before — the sweep is the backstop either way.
		const read = await readDocument(ctx, event.id, "content:afterDelete");
		if (read.state === "found") {
			console.warn(
				`[otta] content:afterDelete: product_id=${event.id} is in the CMS again (restored before this delete hook ran) — its commerce row is left live.`,
			);
			if (read.doc["status"] !== PUBLISHED_STATUS) {
				await withdrawDraft(ctx, event.id, read.doc, "content:afterDelete");
			}
			return;
		}
		const key = deriveDeleteIdempotencyKey(event.collection, event.id);
		try {
			await (await makeCommerceClient(ctx)).softDeleteProductCommerce(event.id, key);
		} catch (err) {
			console.error(
				`[otta] content:afterDelete sync failed for product_id=${event.id} — the cron's product-orphans sweep soft-deletes the row once the CMS has confirmed, on three separate runs, that the document is gone:`,
				err,
			);
		}
	};
}

/**
 * `content:afterRestore` → undo the soft delete (issue #447). Trashing a product
 * tombstones its row (`createAfterDeleteHandler`, or the `product-orphans` sweep
 * when that delivery was lost); restoring it from the trash is the CMS taking
 * that delete back, so the row comes back too — with its price, and its sku and
 * stock unless another product took the sku meanwhile (`ProductCommerceStore.restore`).
 *
 * NO ACTIVATE. EmDash restores a document as a DRAFT (`ContentRepository.restore`
 * sets `status = 'draft'`, `live_revision_id = NULL`), so the product is sold
 * again only once the merchant publishes it, through `content:afterPublish`. The
 * restore's `updatedAt` is the watermark: a restore older than the row's delete is
 * stale, and a publish older than the restore cannot activate the draft.
 *
 * STILL TRASHED? The event says the document WAS restored, but a quick re-trash
 * can land first (both hooks are deferred, fire-and-forget). So when the host
 * hands over `ctx.content`, the document is read first, and a `null` is re-read
 * once before it is trusted (a sandbox bridge may answer `null` for a failed
 * read). Two `null`s: it is gone again and the tombstone stays. A FOUND document
 * is live now, so it overrides the "restore older than the delete" guard (a soft
 * delete that committed after the restore is the stale write). A read that
 * REJECTS is not taken as gone — the event itself is the evidence, and the guard
 * still applies; a wrongly restored row is inactive anyway and is tombstoned again
 * by the sweep.
 *
 * A LOST DELETE: if `afterDelete` never arrived, the row is still live and may be on
 * sale while the CMS now holds a draft. The restore no-ops on a live row, so a found,
 * non-published document also closes the publish gate at its own `updatedAt`, as a
 * late `afterDelete` does; a newer publish still wins.
 *
 * Two orderings this does not close, both left SAFE (the row is never sellable
 * because of them):
 *  - The confirmed restore reads, then writes. A tombstone committed between the
 *    two (a re-trash) is undone; the row stays inactive, and the sweep tombstones
 *    it again.
 *  - A publish that lands while the row is tombstoned is refused (`activate`
 *    no-ops on a tombstone), so the restore that follows leaves the row inactive.
 *    The merchant publishes again.
 *
 * Fire-and-forget, like its siblings: a failure is logged, never thrown. The
 * recovery is to trash and restore the product again.
 */
export function createAfterRestoreHandler(): HookHandler<ContentStateChangeEvent> {
	return async (event, ctx) => {
		if (event.collection !== PRODUCTS_COLLECTION) return;
		const id = event.content["id"];
		if (typeof id !== "string" || id.length === 0) return;
		const updatedAt = event.content["updatedAt"];
		const watermark = normalizeWatermark(updatedAt);
		if (watermark === undefined) {
			console.error(
				`[otta] content:afterRestore for product_id=${id} carried no parseable updatedAt watermark — its commerce row stays deleted. To recover, trash and restore the product again.`,
			);
			return;
		}
		const read = await readDocument(ctx, id, "content:afterRestore");
		if (read.state === "missing") {
			console.error(
				`[otta] content:afterRestore: product_id=${id} read as missing from the CMS twice (trashed again?) — its commerce row stays deleted. If the product is in fact restored, trash and restore it again.`,
			);
			return;
		}
		const key = deriveRestoreIdempotencyKey(
			event.collection,
			id,
			updatedAt,
			event.content["version"],
		);
		try {
			// A document found just now is live NOW, which outranks a tombstone that
			// committed after the restore (a slow delete hook, or the sweep). Without
			// that proof (no `ctx.content`, or a failed read) the staleness guard holds.
			await (
				await makeCommerceClient(ctx)
			).restoreProductCommerce(
				id,
				key,
				watermark,
				read.state === "found" ? { documentConfirmed: true } : {},
			);
		} catch (err) {
			console.error(
				`[otta] content:afterRestore sync failed for product_id=${id} — its commerce row stays deleted until the product is trashed and restored again:`,
				err,
			);
		}
		// A LOST afterDelete: the row was never tombstoned, so the restore above found it
		// live, did nothing, and it may still be on sale while the CMS holds a draft.
		// Close its gate the way a late afterDelete would. On a row the restore just
		// brought back this is a no-op (it is already inactive).
		if (read.state === "found" && read.doc["status"] !== PUBLISHED_STATUS) {
			await withdrawDraft(ctx, id, read.doc, "content:afterRestore");
		}
	};
}

/**
 * A late `afterDelete`, or a restore whose delete was never delivered, found the
 * product back as a DRAFT: close the publish gate it may still hold from before the
 * trash, at the document's own `updatedAt` (the unpublish path), so a newer publish
 * still wins. Logged, never thrown.
 */
async function withdrawDraft(
	ctx: PluginContext,
	id: string,
	doc: Record<string, unknown>,
	hook: string,
): Promise<void> {
	const updatedAt = doc["updatedAt"];
	const watermark = normalizeWatermark(updatedAt);
	if (watermark === undefined) {
		console.error(
			`[otta] ${hook}: product_id=${id} is back as a draft but carries no parseable updatedAt — its row was not deactivated. Unpublish or re-publish it to settle its state.`,
		);
		return;
	}
	try {
		await (
			await makeCommerceClient(ctx)
		).deactivateProductCommerce(
			id,
			deriveUnpublishIdempotencyKey(PRODUCTS_COLLECTION, id, updatedAt),
			watermark,
		);
	} catch (err) {
		console.error(
			`[otta] ${hook}: deactivating restored draft product_id=${id} failed — unpublish or re-publish it to settle its state:`,
			err,
		);
	}
}

/**
 * What the CMS says about one product right now, for the delete and restore hooks:
 * `found` (with the document), `missing` (a `null`, re-read once and `null` again),
 * or `unknown` (no `ctx.content`, or a read that rejected — never taken as either).
 */
type DocumentRead =
	| { state: "found"; doc: Record<string, unknown> }
	| { state: "missing" }
	| { state: "unknown" };

async function readDocument(ctx: PluginContext, id: string, hook: string): Promise<DocumentRead> {
	const content = ctx.content;
	if (content === undefined) return { state: "unknown" };
	try {
		for (let look = 0; look < 2; look++) {
			const doc = await content.get(PRODUCTS_COLLECTION, id);
			if (doc !== null) return { state: "found", doc };
		}
		return { state: "missing" };
	} catch (err) {
		console.warn(`[otta] ${hook}: could not read product_id=${id} from the CMS:`, err);
		return { state: "unknown" };
	}
}

/**
 * `content:afterPublish` → activate (the afterPublish→activate follow-up,
 * plan §1/§6 step 7 — deferred at Phase 1, this is that task). Confirmed
 * against `~/em-dash`: sandboxed plugins receive `content:afterPublish` as
 * `{ content, collection }` (`ContentStateChangeEvent`,
 * `packages/core/src/plugins/types.ts:731-734`), dispatched via
 * `EmDashRuntime.runDeferredContentHook` → `plugin.invokeHook("content:afterPublish",
 * { content, collection })` (`emdash-runtime.ts:3496-3510`), requiring only
 * `content:read` to register (`packages/core/src/plugins/hooks.ts`
 * `HOOK_REQUIRED_CAPABILITY` — `["content:afterPublish", "content:read"]`),
 * same as `afterSave`/`afterDelete`: no manifest/capability change needed.
 *
 * Mirrors `createAfterSaveHandler`'s shape (collection guard, missing-id
 * guard, fire-and-forget failure handling; a lost sync is repaired by the cron's
 * `product-reconcile` sweep). Activation stays its own dedicated call and is never an
 * `active` field on the upsert: `upsert` deliberately never touches
 * `active`/`deletedAt` (a stale/replayed sync must never reactivate a
 * soft-deleted row) — see the port doc / the service route's doc. The
 * service-side `activate` is itself the guard against resurrecting a
 * soft-deleted product; this hook does not duplicate that check.
 *
 * PUBLISH ATOMICITY (plan §2.1b) — this hook also DERIVES AND UPSERTS, because
 * publish is the moment live content changes and `createAfterSaveHandler`
 * defers a pending-draft save to here. At `afterPublish` `draftRevisionId` is
 * null (publish clears it) so no draft hydration applies: `content.data` IS the
 * newly-published data, and `content.updatedAt` is strictly newer than any
 * preceding draft save because `publish()` bumps `updated_at` unconditionally.
 * `afterSave` does NOT also fire on a publish (`handleContentPublish`
 * dispatches `afterPublish` only), so there is no double-upsert. ORDERING:
 * upsert FIRST, then activate — the row must exist before the flip, since
 * `activate` no-ops on an unknown id.
 *
 * FAILURE POSTURE — ONE class since PR 1b. The old plan §2.8 named two: a
 * VALIDATION failure (float price, bad currency, missing sku) and a TRANSPORT
 * failure. The validation class is gone with the commerce bag — the body is a
 * title; a missing title omits itself and an unusable one is sent as
 * `titleRejection`, and neither rejects the upsert — so only
 * this rule remains:
 *
 *  - **Transport failure** (non-2xx / network) ⇒ FAIL CLOSED: no activate.
 *    Never make a row live whose commerce record we could not write. Logged on
 *    its own distinct line.
 *
 * Honest consequences of failing closed: on a publish-of-pending-changes the
 * row is ALREADY active, so skipping the activate deactivates nothing — the
 * content goes live against the row as it stands (the stale title), logged. On
 * a FIRST publish the row may not exist at all, so the product is content-live
 * and listed but unbuyable — no commerce data joins to it. Since `afterSave` no
 * longer retries the flip for live content, the save is not a recovery verb.
 * Both states are REPAIRED by the cron's `product-reconcile` sweep (issue #95):
 * it walks the published catalogue, finds the row missing, its watermark behind
 * the content's, its title disagreeing with the live content, or its `active`
 * flag disagreeing with the content's publish state, and runs this same sync
 * (`syncLiveProduct`) from the live content. "Publish changes" still repairs it
 * at once.
 *
 * Fire-and-forget throughout — this must never throw into the CMS publish path.
 */
export function createAfterPublishHandler(
	allowedHosts: readonly string[] = ALLOWED_HOSTS,
): HookHandler<ContentStateChangeEvent> {
	return async (event, ctx) => {
		if (event.collection !== PRODUCTS_COLLECTION) return;
		const id = event.content["id"];
		if (typeof id !== "string" || id.length === 0) return; // no CMS id — nothing to activate.

		// The ordering watermark the service gates on so a stale, out-of-order
		// publish is a no-op (activate/deactivate are opposing flips on the same
		// `active` flag — see the port doc). Normalized to strict
		// Date.toISOString() form (the service validates it exactly, review F1).
		// EmDash's publish() always carries a valid `updatedAt`; if it is somehow
		// unparseable there is no watermark to gate the flip, so skip the sync
		// rather than send an ungated flip that could re-latch out of order. The
		// reconcile sweep skips such a document too, for the same reason.
		const watermark = normalizeWatermark(event.content["updatedAt"]);
		if (watermark === undefined) {
			console.error(
				`[otta] content:afterPublish for product_id=${id} carried no parseable updatedAt watermark — activation skipped (lost until the product is published again).`,
			);
			return;
		}
		try {
			await syncLiveProduct(await makeCommerceClient(ctx), {
				collection: event.collection,
				id,
				content: event.content,
				watermark,
				hook: "content:afterPublish",
				allowedHosts,
				roomForMore: roomOnPaid(ctx),
			});
		} catch (err) {
			console.error(
				`[otta] content:afterPublish sync failed for product_id=${id} (host allowlist: ${allowedHosts.join(", ")}). The cron's product-reconcile sweep re-derives this activation (and any variant this publish declared or dropped) from the live content on its next pass; publishing again repairs it at once:`,
				err,
			);
		}
	};
}

/** The slice of the commerce client the live sync writes through. */
export type LiveSyncClient = Pick<
	CommerceClient,
	"upsertProductCommerce" | "activateProductCommerce"
> &
	VariantSyncClient;

export interface LiveSyncInput {
	readonly collection: string;
	readonly id: string;
	/** The LIVE content record: `content:afterPublish`'s event content, or the
	 *  reconcile sweep's `ctx.content` read of a published document. Never a
	 *  draft-hydrated record — that is the leak publish atomicity closes. */
	readonly content: Record<string, unknown>;
	/** The normalized ordering watermark for every write (`normalize-watermark.ts`). */
	readonly watermark: string;
	/** Who is syncing, for the log lines. */
	readonly hook: string;
	readonly allowedHosts: readonly string[];
	/** Errors that must propagate rather than be logged as a lost upsert: the
	 *  cron tick's query ceiling, which is the tick's budget, not a storage fault. */
	readonly rethrow?: (err: unknown) => boolean;
	/** The variant sync's claim budget and its room for another round (#637); see
	 *  `SyncVariantsInput`. */
	readonly skuClaimBudget?: number;
	readonly roomForMore?: () => Promise<boolean>;
}

/** What a row must hold for {@link titleHeld}: written structurally so a caller
 *  outside the sync (the reconcile sweep) can pass a stored document. */
export interface TitleStateView {
	readonly title: string | null;
	readonly titleRejection?: string | null;
}

/**
 * Whether `row` already holds the title state `body` would write
 * (`resolveTitleWrite`'s rules: a rejection clears the title and records why; an
 * ABSENT title says nothing, so any stored state holds it).
 */
export function titleHeld(body: SyncUpsertBody, row: TitleStateView): boolean {
	if (body.titleRejection !== undefined) {
		return row.title === null && (row.titleRejection ?? null) === body.titleRejection;
	}
	if (typeof body.title === "string") return row.title === body.title;
	return true;
}

/**
 * What one live sync did, for a caller that must tell a repair from a no-op (the
 * reconcile sweep; the publish hook ignores it):
 *  - `upsert-failed`: the upsert threw — logged; the activate and the variants were
 *    skipped (fail-closed);
 *  - otherwise the activate ran, and:
 *    - `upsert` says only where the row the store returned stands against this
 *      sync's watermark: `watermark-held` when it carries it, `watermark-outranked`
 *      when it carries another (the row already outranks it, so the store returned
 *      it untouched), `unknown` when no row came back. It is NOT "the write
 *      applied": the client's row carries no title, so a same-key replay at the
 *      same watermark reads as `watermark-held`. A caller that must know the write
 *      held re-reads the row, as the reconcile sweep does;
 *    - `variants` is `syncVariants`' own outcome (`failed` is a swallowed error).
 */
export type LiveSyncOutcome =
	| { readonly kind: "upsert-failed" }
	| {
			readonly kind: "synced";
			readonly upsert: "watermark-held" | "watermark-outranked" | "unknown";
			readonly variants: VariantSyncOutcome;
	  };

/**
 * THE LIVE SYNC — derive, upsert, activate, project the repeater — shared by
 * `content:afterPublish` and the cron's `product-reconcile` sweep (issue #95),
 * so the repair is the publish, not a second copy of it.
 *
 *  - The body is `deriveContent(content)`: the title only, never a commercial
 *    field (PR 1b), so a repair can never put a price live.
 *  - The upsert is keyed in the save key-space on the content's own `updatedAt`
 *    + `version` (disjoint from the `:published:` activate key — §2.9 on the
 *    single per-row idempotency_key column), and it is UNCONDITIONAL: it is
 *    what guarantees the row exists before the activate, which no-ops on an
 *    unknown id. `publish()` writes columns, so `updatedAt` moves on a publish.
 *  - FAIL CLOSED: an upsert that throws skips the activate and the variants —
 *    never make a row live whose commerce record could not be written. Logged
 *    on its own line; the outcome says so.
 *  - The activate is the dedicated, guarded flip (never an `active` field on
 *    the upsert): it no-ops on a tombstone, so a publish — or a repair — can
 *    never resurrect a soft-deleted product, and its watermark loses to any
 *    newer lifecycle event (an unpublish that lands meanwhile wins).
 *  - The repeater's projection runs last, never throws (except `rethrow`), and
 *    sends nothing for a document with no repeater.
 *
 * Throws only what the activate throws (and `rethrow`): the caller logs.
 */
export async function syncLiveProduct(
	client: LiveSyncClient,
	input: LiveSyncInput,
): Promise<LiveSyncOutcome> {
	const { collection, id, content, watermark, hook, allowedHosts } = input;
	const updatedAt = content["updatedAt"];
	// The title the publish makes live. Always applied — there is no validation
	// arm left to reject it (PR 1b); only a failed upsert blocks the activate.
	const derived = deriveContent(content);
	// NOT fatal (and NOT a reason to skip the activate): the publish proceeds,
	// the row simply is not orderable until it has a title.
	if (derived.titleProblem !== undefined) {
		console.warn(
			`[otta] ${hook}: product_id=${id} published WITHOUT a title (${derived.titleProblem}). The product cannot be ordered until it has one — checkout rejects an untitled product with PRODUCT_NOT_PRICED. The title is read from the content field \`data.title\`.`,
		);
	}
	let upsert: "watermark-held" | "watermark-outranked" | "unknown";
	try {
		const row = await client.upsertProductCommerce(
			id,
			{ ...derived.body, contentUpdatedAt: watermark },
			deriveSaveIdempotencyKey(collection, id, updatedAt, content["version"]),
		);
		// Read defensively: a client that returns no row must not throw past the
		// fail-closed path below (the activate still needs the upsert to have run).
		const returned = row as { contentUpdatedAt?: unknown } | null | undefined;
		upsert =
			returned === undefined || returned === null
				? "unknown"
				: returned.contentUpdatedAt === watermark
					? "watermark-held"
					: "watermark-outranked";
	} catch (err) {
		if (input.rethrow?.(err) === true) throw err;
		// FAIL CLOSED — never flip a row live whose commerce we could not write.
		// Distinct from the caller's generic sync-failed line so the skipped
		// activation is visible in logs.
		console.error(
			`[otta] ${hook}: commerce upsert FAILED for product_id=${id} (host allowlist: ${allowedHosts.join(", ")}) — activation AND variant sync skipped (fail-closed). The cron's product-reconcile sweep retries it from the live content on its next pass; publishing again repairs it at once:`,
			err,
		);
		return { kind: "upsert-failed" };
	}
	await client.activateProductCommerce(
		id,
		derivePublishIdempotencyKey(collection, id, updatedAt),
		watermark,
	);
	// The repeater's projection, on the same watermark — the same call
	// `content:afterSave` makes: publish is the moment live content changes, and a
	// pending-draft save deferred everything to it.
	const variants = await syncVariants({
		client,
		collection,
		productId: id,
		content,
		watermark,
		hook,
		allowedHosts,
		...(input.rethrow === undefined ? {} : { rethrow: input.rethrow }),
		...(input.skuClaimBudget === undefined ? {} : { skuClaimBudget: input.skuClaimBudget }),
		...(input.roomForMore === undefined ? {} : { roomForMore: input.roomForMore }),
	});
	return { kind: "synced", upsert, variants };
}

/**
 * `content:afterUnpublish` → deactivate (the afterUnpublish→deactivate
 * follow-up, plan §1/§6 step 7).
 *
 * NO VARIANT TRANSITION HERE EITHER, and for a different reason than
 * `afterDelete`'s: unpublishing does not retract the CMS's statement that these
 * sizes exist — the repeater still declares every one of them — so orphaning
 * them would be this channel inventing a decision the CMS never made, and the
 * next save would resurrect them all. Purchasability is already withheld one
 * level up: a size is offered only when its PARENT's `active` says the product
 * is, which this hook is what clears. The orphan axis is the repeater's alone.
 *
 * Otherwise the exact mirror of
 * `createAfterPublishHandler`, closing the publish gate so an unpublished
 * product stops being purchasable (without it `active` is a one-way latch).
 * Confirmed against `~/em-dash`: `content:afterUnpublish` is a DISTINCT hook
 * from `afterPublish` (separate dispatch case in
 * `EmDashRuntime.runDeferredContentHook`, `emdash-runtime.ts:3477-3479`,
 * fired only by `handleContentUnpublish` → `runAfterUnpublishHooks`,
 * `emdash-runtime.ts:2920-2921/3519-3521`), so this handler can never misfire
 * on a publish. Sandboxed plugins receive it as the SAME `{ content,
 * collection }` shape as `afterPublish` (`ContentStateChangeEvent`,
 * `packages/core/src/plugins/types.ts:731-734`; dispatched via
 * `plugin.invokeHook("content:afterUnpublish", { content, collection })`,
 * `emdash-runtime.ts:3504`), `content` being `contentItemToRecord(unpublished
 * item)` so `content.id`/`content.updatedAt` are present. It requires only
 * `content:read` to register (`packages/core/src/plugins/hooks.ts:285` —
 * `["content:afterUnpublish", "content:read"]`), same as
 * `afterSave`/`afterDelete`/`afterPublish`: no manifest/capability change
 * needed. Same fire-and-forget posture: a lost deactivation is repaired by the
 * cron's `product-reconcile` sweep, which deactivates a live, active row whose
 * document it reads as NOT published (at the document's own watermark, under
 * this hook's key, so a newer publish still wins); the
 * service-side `deactivate` is itself the guard against touching a
 * soft-deleted row's tombstone.
 */
export function createAfterUnpublishHandler(
	allowedHosts: readonly string[] = ALLOWED_HOSTS,
): HookHandler<ContentStateChangeEvent> {
	return async (event, ctx) => {
		if (event.collection !== PRODUCTS_COLLECTION) return;
		const id = event.content["id"];
		if (typeof id !== "string" || id.length === 0) return; // no CMS id — nothing to deactivate.

		const updatedAt = event.content["updatedAt"];
		// The ordering watermark (see createAfterPublishHandler): a stale,
		// out-of-order unpublish is a no-op at the service. EmDash's unpublish()
		// always carries a valid `updatedAt`; skip the sync if it is somehow
		// unparseable rather than send an ungated flip.
		const watermark = normalizeWatermark(updatedAt);
		if (watermark === undefined) {
			console.error(
				`[otta] content:afterUnpublish for product_id=${id} carried no parseable updatedAt watermark — deactivation skipped (lost until the product is unpublished again).`,
			);
			return;
		}
		const key = deriveUnpublishIdempotencyKey(event.collection, id, updatedAt);
		try {
			await (await makeCommerceClient(ctx)).deactivateProductCommerce(id, key, watermark);
		} catch (err) {
			console.error(
				`[otta] content:afterUnpublish sync failed for product_id=${id} (host allowlist: ${allowedHosts.join(", ")}). The cron's product-reconcile sweep deactivates the row on its next pass; unpublishing again repairs it at once:`,
				err,
			);
		}
	};
}
