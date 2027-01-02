/**
 * The scheduled sweep: sixteen legs, one tick (INC-C4).
 *
 * WHY THIS FILE EXISTS AT ALL. ADR-0019 §7 says it plainly — the aggregates are
 * one document each, a coupling that spans two of them is made *idempotently
 * completable by any replayer* rather than transactional, and **a missing sweeper
 * is a correctness bug**, not a missing optimization. Four of these legs are the
 * service worker's `scheduled()` handler moved in unchanged; the other five are
 * the completers ADR-0019's two-tier write strategy always owed and that nothing
 * had yet run on a schedule.
 *
 * EVERY LEG IN ITS OWN TRY/CATCH, WITH ITS OWN LABEL — mirroring the service's
 * `scheduled()` handler, and for its reason: a sweep that throws must not starve
 * the others beside it. A tick therefore always returns a summary, and a failed
 * leg is a `{ ok: false, error }` row in it rather than a rejected hook.
 *
 * AND EVERY LEG LOGS, which is the other half of that mirror and was missing from
 * the first cut of this file. The summary is the hook's RETURN VALUE and the host's
 * cron executor does not persist it, so a leg that fails forever would otherwise be
 * indistinguishable from a leg that has nothing to do — exactly the failure mode an
 * unattended path must not have. Each leg emits one `[otta] cron sweep …` line on
 * success and one `console.error` with its own label on failure, matching the
 * format the standalone commerce service's `scheduled()` handler used before it
 * was folded into the plugin. An anomaly is louder
 * still: it is logged AND written to the order through `flagReconciliation`.
 *
 * EVERY LEG IS IDEMPOTENT, which is what makes running them every minute safe
 * and is the property the suite pins with two ticks and one effect. None of
 * them is a "do the work again" path: each finds outstanding work from the
 * documents themselves and completes it exactly once, because the completion is
 * always a guarded write the second caller loses.
 *
 * DISCOVERY IS INDEX-ONLY. A declared index is a READ CONTRACT (D3): filtering on
 * a field the collection never declared *throws* `StorageQueryError` rather than
 * running slowly. So every scan below filters on a declared field — `holdsPendingAt`
 * for the hold intents, `createdAt` for the index heal and the product scan,
 * `createdAt`+`holdsUse` for the coupon orphans, `createdAt`+`lifecycle` for the
 * product orphans — and anything else is decided from the document once it is in
 * hand.
 *
 * NO SCAN MAY STARVE, and this is the property the first cut got wrong. A sweep
 * that pages a collection `createdAt ASC` from a FIXED lower bound, capped at a
 * page budget, reads the same oldest rows on every tick forever: past that budget
 * the tail is unreachable and the gap never heals, silently. So every unbounded
 * collection here is walked behind an ADVANCING CURSOR kept in `ctx.kv` (the
 * plugin's own ungated store):
 *
 *  - `order_sku_index` and the coupon orphans walk FORWARD: the cursor is the last
 *    `createdAt` read, less a small overlap so a row written slightly out of order
 *    is still seen, and a tick that runs out of budget resumes where it stopped —
 *    inside an instant, by document id, when more rows share it than a tick handles.
 *  - the product catalog ROTATES: there is no "swept" marker on a product to narrow
 *    by, so the cursor advances to the end and then wraps to the beginning. Every
 *    product is reached within one rotation regardless of catalog size. Two legs
 *    rotate it, each on its own cursor: `sku-transfers` and `product-orphans`.
 *  - the hold intents need no cursor: `holdsPendingAt` is null once the order owes
 *    nothing, so that predicate narrows by itself as the work completes.
 *
 * A LOST CURSOR IS ALWAYS SAFE. It costs a re-read, never correctness: every leg's
 * work is a guarded write, so re-reading a row it already handled does nothing.
 * That is why a cursor that could not be SAVED is logged and shrugged off rather than
 * failing the leg, and why one another tick saved first is simply dropped
 * (`sweep-cursor-store.ts`).
 *
 * AN UNREADABLE CURSOR IS NOT A LOST ONE. It is still stored, and some carry more than
 * a place: the cadence stamps, and the day's count against a daily cap. Running a leg
 * as if there were none hands it a fresh allowance every time. So a scan whose cursor
 * cannot be read fails, visibly, and is retried at its cadence; and a tick that cannot
 * read the cadence state leaves every slow-cadence leg waiting and runs only the
 * every-minute ones, whose work needs no bookmark.
 *
 * THE TWO HAZARDS, both named because both are easy to re-introduce:
 *
 *  1. An inventory batch method knows nothing of the ORDER. `commitMany` finishes a
 *     torn settle, but it neither checks that the order still owns its holds nor
 *     closes the intent that says work is owed. The hold-intent leg therefore drives
 *     the ORDER STORE's completers
 *     (`completeHoldAdoption`/`completeHoldCommit`/`completeHoldRelease`), which
 *     work from the order's own recorded intent and state. Nothing here may reach
 *     for an inventory batch method.
 *
 *  2. Those completers read a NON-VERSIONED `get`. Between that read and their
 *     per-id writes the order can legitimately move on — an order that expired
 *     mid-adoption has had its holds released by the expiry path, and the adoption
 *     completer will then report those ids as `lost`. That is normal, not an
 *     anomaly. So a non-empty `lost` set is RE-READ against the order's current
 *     `state` before it is counted: only a `lost` id on an order still sitting in
 *     the state that owns the intent is a real anomaly — and one that survives that
 *     filter is written to the order with `flagReconciliation`, because ADR-0019
 *     §7.13 says an anomaly must always be RECORDABLE and a return value nothing
 *     reads is not a record.
 *
 * THE TICK IS BUDGETED, AND THAT IS THE OTHER HALF OF "a leg must not starve
 * the others". A thrown leg was always contained; a SLOW one was not. The host
 * runs this whole tick inside one hook and abandons it after the hook's timeout
 * (`SWEEP_HOOK_TIMEOUT_MS`, declared on the hook in `plugin.ts`), and end-to-end
 * QA caught exactly that: `expire-holds 18`, `expire-orders 14`, then `Hook timeout
 * after 5000ms` — every leg after them, the outbox included, never ran on any tick.
 * So the tick carries a budget (`tick-budget.ts`) in two dimensions — wall time
 * (`SWEEP_TICK_BUDGET_MS`, started at hook ENTRY) and storage/kv/egress calls
 * (`SWEEP_TICK_QUERY_BUDGET`, sized for Workers Free's 50 D1 queries per
 * invocation) — and, precisely:
 *
 *  - every leg asks it before starting, and a leg it does not admit is reported
 *    `deferred` — `ok`, not failed — and runs on the next tick;
 *  - the loops ask it before each UNIT: each hold and order flip, each outbox
 *    claim, each scanned page and row, each reporting day. A unit is admitted only
 *    if the slowest unit seen so far in that loop still fits, with the trailing
 *    reserve kept back. A leg stops between two guarded units, never inside one,
 *    and an advancing cursor moves only past rows actually handled;
 *  - what is NOT checked inside: the order expiry's candidate LIST (bounded instead,
 *    by asking the store for `batch + 1`), and the single calls of
 *    `prune-challenges` and the settings read. Each is one bounded read or write;
 *  - an email SEND is the one unit whose length someone else decides, so the
 *    whole send is raced against a timer at `SWEEP_EMAIL_SEND_TIMEOUT_MS` or at
 *    what is left of the leg, whichever is sooner, and the time is checked once
 *    more just before it. A send left too little time is handed back untried
 *    and uncounted (`releaseEmailClaim`). A send that STARTED and timed out —
 *    at the full cap or at what the tick had left — counts as an attempt
 *    (`countTimeoutsAsAttempts`, ADR-0031): `ctx.email` has no idempotency key,
 *    so it may have been delivered, and counting bounds the duplicates;
 *  - each leg may use only a SHARE of the tick (never less than one unit of its own
 *    work), so a hung provider or a backlog cannot take it all — and a leg its share
 *    stopped gets a SECOND PASS on whatever the tick has left once every leg has had
 *    its turn (a share is a cap, not a reservation);
 *  - the expiry legs take bounded bites (`expiryBatchLimit`), so a backlog drains
 *    over several ticks instead of eating one;
 *  - and the counter itself refuses any call past the budget
 *    (`SweepQueryCeilingError`, see `tick-budget.ts`): the backstop for a unit
 *    whose estimate was wrong. Every call is attributed to its leg, and a tick that
 *    did work logs one line saying what each leg spent.
 *
 * THE ORDER (QA2 M2, `LEG_PRIORITY` and `tickOrder`). `cancel-intents` first —
 * a due payment intent is withdrawn before anything can spend the tick — then the
 * money legs (`expire-orders`, `hold-intents`, `expire-holds`), the outbox, the
 * late-refund retry, and housekeeping last. Priority alone starves on the Free
 * preset (QA saw legs deferred for hours), so a leg passed over `AGING_TICKS`
 * ticks in a row with work goes to the head of the next tick: no leg waits
 * without bound, however busy the others are. The deadline-free `UNPROMOTED_LEGS`
 * normally stay behind the money legs. The three catalog and cart maintenance
 * scans share a periodic lead when ordinary scheduling keeps passing them over. `cron-sweep-backlog.test.ts`
 * simulates a backlog in every leg and pins the numbers.
 *
 * AND THE SCANS KEEP THEIR OLD CADENCE. The task is due every minute now (the
 * site's Worker cron's own resolution), which is what holds and mail need. The
 * four scan legs and the sign-in challenge prune (`MAINTENANCE_LEGS`) are a
 * different cost: each reads up to
 * `maxPages` pages of a collection, and `reporting-heal` re-reconciles the closed
 * day, on every run. Fifteen times the reads would buy nothing — they heal crash
 * residue, which is rare and not customer-visible within minutes — so each runs
 * only when `MAINTENANCE_LEG_INTERVAL_MS` has passed since it last COMPLETED (a
 * stamp in the cursor store). A scan the budget deferred or cut short is not
 * stamped, so it is due again on the very next tick. The other legs are not
 * free when idle — each asks one indexed "anything due?" read, and the tick reads
 * its setting and cadence state — eight queries an idle minute, not a page budget.
 * A leg the budget deferred last tick is not asked again (its work is known).
 *
 * THE HOLD TTL IS THE ADMIN'S SETTING. One settings read per tick feeds
 * `expireHolds`' `ttlMs` — the same `holdTtlMinutes` the in-process client reads
 * on every cart call that stamps or measures a deadline (issue #127), so a hold's
 * deadline, its lazy expiry and this sweep all agree on one window.
 */
import {
	assertSweepLimit,
	AUTO_CANCEL_ACTOR,
	CouponReleaseDeferredError,
	cancelDueIntents,
	cancelUnpaidOfflineOrders,
	COUPON_RECOUNT_SETTLE_MS,
	DEFAULT_COUPON_GRACE_MS,
	dispatchOrderEmails,
	EmailSendTimeoutError,
	escalateStaleLateRefunds,
	expireHoldsBatch,
	expireOrdersBatch,
	finishCancellationRestock,
	finishReturnRestock,
	idempotencyKey as toIdempotencyKey,
	MAX_REPORT_RANGE_DAYS,
	orderHoldingRedemption,
	orderId as toOrderId,
	productId as toProductId,
	redemptionIsOrphaned,
	retryLatePaymentRefunds,
	softDeleteProductCommerce,
	UnitBackoff,
	type CouponRecountResult,
	type CouponUsesObservation,
	type EmailSender,
	type OrderId,
	type OrderState,
	type OutboxEmail,
	type RedemptionHolder,
} from "@urumi.ai/otta-domain";
import {
	CART_CREATE_KEYS_COLLECTION,
	CARTS_COLLECTION,
	collectionOf,
	ORDER_KEYS_COLLECTION,
	type CartCreateKeyDoc,
	type CartDoc,
	CartExpiryCursorError,
	type CartExpiryPosition,
	type QueryResult,
	INVENTORY_COLLECTION,
	normalizeInventoryDoc,
	COUPON_REDEMPTIONS_COLLECTION,
	COUPONS_COLLECTION,
	EmdashReportingStore,
	isScanPageLimitError,
	isStorageContentionError,
	ORDER_SKU_INDEX_COLLECTION,
	orderSkuKeys,
	SKU_POINTER_HEAL_CALLS,
	normalizeProductDoc,
	ORDERS_COLLECTION,
	PRODUCT_COMMERCE_COLLECTION,
	type CouponDoc,
	type CouponRedemptionDoc,
	type InventoryDoc,
	type OrderDoc,
	type ProductCommerceDoc,
	type StorageAccess as AdapterStorageAccess,
	UNMETERED_COLLECTION,
} from "@urumi.ai/otta-store-emdash";
import {
	createInProcessCommerceStores,
	type InProcessCommerceStores,
} from "../commerce/in-process-commerce-stores.js";
import {
	COMMERCE_STORAGE_COLLECTIONS,
	type CommerceStorageLayout,
} from "../commerce/commerce-storage.js";
import { MCP_AUDIT_COLLECTION, MCP_AUDIT_STORAGE_COLLECTIONS } from "../mcp-audit-declaration.js";
import {
	countTimeoutsAsAttempts,
	EMAIL_AVAILABILITY_READS,
	EMAIL_SENDER_BUILD_READS,
	EMAIL_SENT_RECORD_WRITES,
	emailSendingAvailable,
	makeEmailSender,
} from "../email/ctx-email-sender.js";
import { logExpiredEmails } from "../email/expired-emails.js";
import {
	boundedRefundStripeOptions,
	type BoundedRefundStripeOptions,
	type RefundTimeBudget,
} from "../payments/bounded-refund-options.js";
import {
	resolvePaymentGateways,
	type PaymentGateways,
} from "../payments/resolve-payment-gateways.js";
import { CONSOLE_LOGGER } from "../logging/console-logger.js";
import { readCodAutoCancelDays } from "../payments/cash-on-delivery.js";
import type { StripeGatewayOptions } from "../payments/stripe-wiring.js";
import { checkoutIdempotencyKey } from "../storefront/checkout-view-model.js";
import { deriveDeleteIdempotencyKey } from "../sync/derive-idempotency-key.js";
import { PRODUCTS_COLLECTION } from "../sync/hooks.js";
import type { ContentReadAccess, PluginContext } from "../types.js";
import {
	DEFAULT_BACKGROUND_WORK,
	readBackgroundWork,
	WORKERS_FREE_MAX_QUERY_BUDGET,
} from "./background-work-setting.js";
import { mergedStaysQuiet } from "./leg-outcome-merge.js";
import {
	BookmarkReadError,
	CURSOR_KEY_PREFIX,
	kvCursors,
	type SweepCursorStore,
} from "./sweep-cursor-store.js";
import {
	CONTENT_LIST_QUERIES,
	CONTENT_MISS_QUERIES,
	CONTENT_READ_QUERIES,
	isInvalidCursorError,
} from "./content-reads.js";
import {
	PRODUCT_RECONCILE_ENTRY_QUERIES,
	PRODUCT_RECONCILE_REPAIR_CALLS,
	RECONCILE_IN_BATCH,
	reconcilePassIntervalMs,
	reconcileProductCommerce,
	reconcileRepairsDailyCap,
	type ReconcileRows,
} from "./product-reconcile.js";
import {
	isSweepQueryCeilingError,
	MAX_COMMIT_WINDOW,
	SweepQueryCeilingError,
	type LegBudget,
	type LegShare,
	TickBudget,
	unitQueriesFor,
	WHOLE_TICK,
} from "./tick-budget.js";

export {
	CONTENT_LIST_QUERIES,
	CONTENT_MISS_QUERIES,
	CONTENT_READ_QUERIES,
} from "./content-reads.js";
export {
	PRODUCT_RECONCILE_ENTRY_QUERIES,
	PRODUCT_RECONCILE_REPAIR_CALLS,
	RECONCILE_PAGE_SIZE,
} from "./product-reconcile.js";

/** The seventeen legs in the order a SUMMARY lists them (and the order the sweep ran
 *  them in before QA2 M2; `cod-auto-cancel`, ADR-0044, joined just before the
 *  best-effort `late-refunds`, which stays last). The order a tick RUNS them in is `LEG_PRIORITY`, with
 *  `cancel-intents` always first and aged legs ahead of the rest (`tickOrder`). */
export const SWEEP_LEGS = [
	"order-emails",
	"expire-holds",
	"expire-orders",
	"cancel-intents",
	"hold-intents",
	"prune-challenges",
	"sku-transfers",
	"order-sku-index",
	"reporting-heal",
	"coupon-orphans",
	"coupon-recount",
	"stranded-holds",
	"product-orphans",
	"prune-carts",
	"product-reconcile",
	"cod-auto-cancel",
	"late-refunds",
] as const;

export type SweepLeg = (typeof SWEEP_LEGS)[number];

/**
 * The legs that run on the slow cadence rather than every tick: the nine that walk
 * a collection (or a whole closed day) on every run, and the sign-in challenge
 * prune. The others find their work from a predicate that narrows as the work
 * completes, so an idle run is one empty query — cheap enough for every minute.
 */
export const MAINTENANCE_LEGS: readonly SweepLeg[] = [
	// Not a scan, but housekeeping on the same footing (QA2 M2): expired and used
	// sign-in challenges are refused at verify time whatever this does, so deleting
	// them is storage hygiene, not something a customer waits on — and its two
	// discovery reads every minute were a fifteenth of an idle Free tick.
	"prune-challenges",
	"sku-transfers",
	"order-sku-index",
	"reporting-heal",
	"coupon-orphans",
	// A counter one use off (issue #619) is corrected only on a second look a settle
	// window later anyway, so a fifteen-minute cadence costs it nothing.
	"coupon-recount",
	// Units a dead order still holds (#631) are off sale, but they have been since
	// before #629 shipped: a fifteen-minute cadence costs nothing a shopper notices,
	// and the leg pages the whole inventory over its rotation.
	"stranded-holds",
	// A CMS document whose delete hook was lost is not customer-visible within
	// minutes (the storefront lists from the CMS); what it blocks — the sku, a
	// tidy Pricing & inventory list — can wait for the slow cadence.
	"product-orphans",
	// An abandoned cart is a month untouched before it is judged (#39); deleting it
	// is storage hygiene, and its walk pages the active carts.
	"prune-carts",
	// A lost publish/unpublish sync (#95) has no deadline either: the recovery verb
	// a merchant sees is still "Publish changes", and this is the repair nobody
	// has to click. A pass walks the whole CMS catalogue, so it keeps the cadence.
	"product-reconcile",
	// ADR-0044: a COD order's window is counted in DAYS, so a fifteen-minute cadence
	// is exact enough, and its idle run (the window read and one listing) is paid
	// four times an hour rather than sixty.
	"cod-auto-cancel",
];

/**
 * The order a tick runs its legs in (QA2 M2), before aging (`tickOrder`):
 *
 *  1. `cancel-intents` — ALWAYS first: an intent due at its order's hold deadline is
 *     withdrawn before anything else can spend the tick, so no lapsed order stays
 *     payable while the expiry catches up (late-payment prevention).
 *  2. `expire-orders` (stock back on sale), then `order-emails` (a customer who
 *     just paid is waiting on the confirmation — one email is about eight calls),
 *     then `hold-intents` (a paid order's stock commit, an expired one's release;
 *     the hold already took the units off sale, so the commit is bookkeeping that
 *     must happen, not stock a shopper can see), then `expire-holds` (stock held
 *     by abandoned carts — the costliest unit, about twenty calls on Free);
 *  3. `late-refunds` — a customer's money, best-effort behind Stripe's own retries
 *     (and leading one tick per interval on Free, see `runCommerceSweeps`), then
 *     `cod-auto-cancel` (ADR-0044) — stock an unpaid cash-on-delivery order has held
 *     past the merchant's window goes back on sale. Its window is days, so it waits
 *     behind the money legs, but its stock is something a shopper can see, so it
 *     runs ahead of the housekeeping;
 *  4. housekeeping: `prune-challenges` and the seven scans. `coupon-orphans` stays
 *     after `expire-orders`, though it no longer depends on it finishing, and runs
 *     ahead of `reporting-heal`: its unit is fixed (10 calls since #598) while the
 *     heal sizes itself to the calls left, so the other way round a Free tick the
 *     heal had busy deferred the coupon leg every time — and a held coupon use is
 *     something a shopper can hit, a stale rollup is not. `stranded-holds` (#631)
 *     comes after the heal: the units it returns have been off sale since before
 *     #629, its first pass over the inventory is a real cost on a busy store, and
 *     aging still brings it to the head of a tick it keeps missing. `coupon-recount`
 *     (#619) comes after both: its correction waits a settle window anyway, and
 *     ahead of the heal its one-page entry left a Free tick's closed-day heal a
 *     call short of finishing, so the next, idle minute ran the heal again
 *     (`cron-late-refunds.test.ts`). After the orphan sweep, too, so a use the sweep
 *     frees this tick is not first seen as drift;
 *     `product-orphans` then, `prune-carts` (#39) right after it: an empty
 *     cart a month untouched is nothing anyone waits on — and `product-reconcile`
 *     (#95) last of all. The reconcile runs after the orphan sweep so a row the
 *     sweep tombstones this tick is not re-synced first (a repair never touches a
 *     tombstone anyway), and last because its start floor is most of a Free tick:
 *     a leg after it would rarely fit. Last, it fits only a tick the rest of the
 *     housekeeping left nearly whole, so once passed over `AGING_TICKS` ticks it runs
 *     FIRST among the housekeeping instead (`AGED_WITHIN_HOUSEKEEPING`, #694) — still
 *     behind every leg above.
 *
 * `SWEEP_LEGS` stays the summary's listing order; this is the run order.
 */
export const LEG_PRIORITY: readonly SweepLeg[] = [
	"cancel-intents",
	"expire-orders",
	"order-emails",
	"hold-intents",
	"expire-holds",
	"late-refunds",
	"cod-auto-cancel",
	"prune-challenges",
	"sku-transfers",
	"order-sku-index",
	"coupon-orphans",
	"reporting-heal",
	"stranded-holds",
	"coupon-recount",
	"product-orphans",
	"prune-carts",
	"product-reconcile",
];

/**
 * After this many ticks in a row passed over with work (deferred by the budget, or
 * not reached at all), a leg goes to the head of the next tick, right behind
 * `cancel-intents` (QA2 M2's starvation fix). Three: long enough that a one-minute
 * spike does not reorder the tick, short enough that a paid order's stock commit
 * waits minutes, not hours.
 */
export const AGING_TICKS = 3;

/**
 * THE STARVATION GUARD (review of QA2 M2). A leg passed over this many ticks in a
 * row goes ahead of even `cancel-intents`. A unit can be too big to fit behind an
 * intent cancel on the Workers Free preset at all — a hold expiry with its list
 * (about 20 calls), plus a cancel (up to 10 with its gateway reads and due check)
 * and the tick's own reads, passes 30 — so while
 * cancels keep coming, ordinary aging (which places a leg right BEHIND
 * `cancel-intents`) would never let them run. Three aging periods: long enough
 * that a burst of cancels finishes first, bounded so nothing waits forever.
 * `cron-leg-costs.test.ts` pins which legs need it.
 */
export const STARVING_TICKS = 3 * AGING_TICKS;

/**
 * QA3 N2 — the calls a provider unit needs AFTER its last pre-check: checked before
 * the provider call (`headroom`), and allowed past the ceiling once the call has
 * happened (`allowCommit`), so an action is never repeated for want of its record.
 *  - An email, from just before the send: the refund-total and recipient reads (two),
 *    building the sender (`EMAIL_SENDER_BUILD_READS`, three at most: two kv reads on
 *    the first send, and the tax options' settings read, issue #422, on the first
 *    send of the sender that needs it — an order that recorded no display, #502),
 *    the send (one), its
 *    "last sent" or "last failure" record (`EMAIL_SENT_RECORD_WRITES`, one kv write
 *    when the send's outcome differs from the sender's last recorded one, issue #677:
 *    at most one record write per unit, not per tick), and marking it sent (three:
 *    the read, the write, the locator) — ten.
 *    `cron-leg-costs.test.ts` measures it with the REAL sender construction.
 *  - A withdrawal: the cancel and, when Stripe refuses it, the read-back (two
 *    subrequests), the intent's resolution (two) and, on a last attempt, the
 *    give-up flag (two) — six; its record is the last four.
 * A late-refund resume needs no window: its unit gate already demands room for a
 * whole resume (`LEG_QUERY_COSTS`), and a resume interrupted after the create is
 * re-driven under the SAME idempotency key, which Stripe answers with the refund it
 * already made — no second refund.
 */
const EMAIL_RECORD_CALLS = 3;
export const EMAIL_SEND_AND_RECORD_CALLS =
	2 + EMAIL_SENDER_BUILD_READS + 1 + EMAIL_SENT_RECORD_WRITES + EMAIL_RECORD_CALLS;
const CANCEL_CALL_AND_RECORD_CALLS = 6;
const CANCEL_RECORD_CALLS = 4;

/**
 * What one expired order's coupon release costs (`releaseByOrder`, #621), with no
 * contention: its two indexed scans (by the order's id and by its creation key,
 * #598), the redemption's guarded delete (a read and the delete) and the decrement —
 * 5 for a GUEST redemption — plus the per-customer slot (a read and a write) for one
 * bound to a customer: 7. Both MEASURED in `cron-leg-costs.test.ts`.
 *
 * WHY IT IS CHECKED. The release is two documents with no transaction: the guarded
 * delete is the once-only claim of the decrement that follows it. Refused before the
 * delete, the redemption still holds its use and `coupon-orphans` frees it (its
 * `expired` arm); refused BETWEEN the two, the redemption is gone, nothing is left
 * for any sweep to find, and `usesCount` stays one high for good. So:
 *
 *  - a release the tick cannot afford is NOT BEGUN. `expire-orders` skips it — the
 *    order is expired and counted, its redemption intact — and ends its batch there
 *    as not drained; the coupon sweep releases it, idempotently, so the use comes
 *    back exactly once either way. The figure is chosen from the ORDER: a guest
 *    order (`customerId` null) needs 5, any other 7. A guest order linked to an
 *    account later is asked for 7 though its redemption costs 5 (the safe way).
 *  - a release that has begun may run on inside the tick's commit window
 *    (`allowCommit`, `MAX_COMMIT_WINDOW` calls past the ceiling), because once the
 *    delete lands the decrement records an action already taken — the window's
 *    meaning (QA3 N2). That absorbs what contention adds after the check: a
 *    per-customer slot write that loses its compare-and-set retries for three calls
 *    (one retry always fits), as does a redemption still `bumping` whose settling is
 *    short.
 *  - a release that outgrows both STOPS BEFORE ITS DELETE (#642). Slot retries, the
 *    settling of a `bumping` redemption, starting over on one that moved on since it was
 *    listed, and a second redemption of the same order (a same-key replay that claimed
 *    twice) have no fixed cost. So the store asks the
 *    tick again right before each guarded delete (`beforeCouponReleaseDelete`) for all
 *    the calls left to make: the delete, the decrement, and the decrement once more
 *    when Postgres needs the coupon's document repaired first. Refused there, it is a
 *    release not begun: the redemption keeps its use for a later tick. `coupon-orphans`
 *    opens no window, and its releases are asked the same.
 *
 * WHAT IS STILL OPEN, each leaving the count one high until `coupon-recount` (#619)
 * sets it right: the Worker itself dying between the two calls; a decrement Postgres
 * makes the store send a third time; and a tick cut while it settles a `bumping`
 * redemption, after the `+1` and before the answer is recorded, when another shopper
 * redeems the coupon before the next tick (the store's own takeover seam, see
 * `EmdashCouponStore`: no delete is involved, so it is not asked about here).
 *
 * Not added to `LEG_QUERY_COSTS["expire-orders"]`: that is the first-unit estimate
 * for the common coupon-less order, and raising it would cost every Free tick room it
 * mostly does not need (see the cost test). A release is checked when it is reached.
 */
export const COUPON_RELEASE_CALLS = 7;
/** {@link COUPON_RELEASE_CALLS} for a guest redemption: no per-customer slot. */
export const GUEST_COUPON_RELEASE_CALLS = 5;

/** The legs with a per-tick batch, and which batch. */
const BATCHED: Partial<Record<SweepLeg, "expiry" | "email" | "intentCancels" | "lateRefunds">> = {
	"expire-holds": "expiry",
	"expire-orders": "expiry",
	"order-emails": "email",
	"cancel-intents": "intentCancels",
	"late-refunds": "lateRefunds",
};

/** How often a maintenance leg runs: the fifteen minutes the WHOLE sweep used to
 *  wait, kept for the legs whose read cost it was actually bounding. */
export const MAINTENANCE_LEG_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How long one tick may spend, measured on the tick clock from HOOK ENTRY (so the
 * task bookkeeping before the legs is inside it).
 *
 * 9500 ms, 5.5 s under the hook's declared 15 s timeout. The gap is sized, not
 * guessed: it must hold one whole email send (`SWEEP_EMAIL_SEND_TIMEOUT_MS`) plus
 * the trailing reserve, because a send is the one unit whose length an outside
 * service decides — a test pins that inequality. Within the budget, every check
 * already keeps the slowest unit seen plus the reserve back, so the gap is
 * insurance against a single storage call that runs far longer than any before
 * it, not the main mechanism.
 *
 * WALL time, not CPU: a tick mostly waits on D1 and the email provider, so a
 * longer budget does not touch Workers Free's per-invocation CPU limit. On
 * Workers Free the QUERY budget, not this, is what ends a busy tick.
 */
export const SWEEP_TICK_BUDGET_MS = 9_500;

/**
 * Time kept back for the writes after the legs (the cadence state, a cursor) —
 * a check never admits a unit that would eat into it.
 */
export const SWEEP_TICK_RESERVE_MS = 250;

/**
 * The DEFAULT for the most storage, kv and egress calls one tick makes — each is
 * one D1 query or one subrequest on Cloudflare. The operator changes it with the
 * "Background work per minute" setting (`background-work-setting.ts`); this is
 * its Workers Free preset, and what a tick uses until it has read the setting.
 *
 * SIZED FOR WORKERS FREE, the plan DEPLOYMENT.md §2 builds for: 50 D1 queries
 * and 50 subrequests per Worker invocation (1000 and 10,000 on Workers Paid). The
 * scheduled event that runs this tick also runs the host's cron executor (its
 * claim and its bookkeeping update), its scheduled-publishing pass, and any other
 * plugin's due task, so the sweep keeps 20 of the 50 back for them.
 */
export const SWEEP_TICK_QUERY_BUDGET = DEFAULT_BACKGROUND_WORK;

/** Calls kept back for the writes after the legs (the cadence state, a cursor). */
const RESERVE_QUERIES = 2;

/**
 * What a leg keeps back after its units: the cadence-state write, and — for a scan
 * that saves an advancing cursor at the end — that write too. A leg with no trailing
 * write of its own keeping room for one would refuse a unit that fits (on Free, an
 * order expiry behind an intent cancel, by exactly that one call).
 */
export function legReserveQueries(leg: SweepLeg): number {
	return MAINTENANCE_LEGS.includes(leg) ? RESERVE_QUERIES : 1;
}

/** One unit of the leg with the entry reads needed to start. */
export function legStartCalls(leg: SweepLeg): number {
	const costs = LEG_QUERY_COSTS[leg];
	return costs.entry + costs.unit;
}

/**
 * The longest one email send may take from the sweep: the whole send is raced
 * against this, or what is left of the leg, whichever is sooner.
 *
 * Five seconds, so a slow-but-WORKING provider delivers. REQUIREMENT: the cap
 * must sit above a healthy provider's slowest normal round trip (a couple of
 * seconds), because a cap below it times out every send, and a row that only ever
 * times out is never sent. NOT the sender's general 30 s default
 * (`DEFAULT_EMAIL_TIMEOUT_MS`): a send outliving the hook would be abandoned
 * mid-flight. A send given LESS than this (the tick was short of time) and timing
 * out is the sweep's doing, not the provider's: it is handed back due at once,
 * with no backoff and no timeout recorded.
 *
 * A send that times out is a COUNTED attempt (`countTimeoutsAsAttempts`):
 * `ctx.email` carries no idempotency key, so the provider may have delivered and
 * duplicates stop at the row's `maxAttempts` (ADR-0031).
 */
export const SWEEP_EMAIL_SEND_TIMEOUT_MS = 5_000;

/** The outbox stops claiming, and hands a claimed row back untried, when less
 *  than this is left for the send: a send given less would mostly time out — not
 *  costing an attempt, but costing the row a backoff for nothing. */
const MIN_SEND_MS = 500;

/**
 * The legs that can meet a backlog may use only a share of the tick (a cap, not a
 * reservation: an idle leg's share goes to the legs after it). The outbox's time
 * share must hold one full send plus the reserve, which is why it is the larger.
 */
export const LEG_SHARES: Partial<Record<SweepLeg, LegShare>> = {
	// The outbox's QUERY share stays at 0.3 — about one email a tick on the Free
	// preset — rather than 0.5: at 0.5 a standing email backlog would leave the
	// expiry leg after it too few queries to start, and expired holds keep stock
	// off sale, which costs more than a queued email waiting a minute longer.
	"order-emails": { time: 0.6, queries: 0.3 },
	// A share is never smaller than one unit of the leg's own work (see `run`),
	// so on the Free preset these are effectively "one unit"; on Paid they keep a
	// backlog on one leg from taking the whole tick.
	"expire-holds": { time: 0.5, queries: 0.5 },
	"expire-orders": { time: 0.5, queries: 0.5 },
	// Best-effort: Stripe's own webhook redelivery is the first retry; this leg only
	// finishes what that leaves. On the Workers Free preset one unit (~26 calls
	// with its entry) fits only a tick it LEADS, so it leads one tick per
	// maintenance interval when it has work; and the give-up ESCALATION, which
	// makes no provider call, runs on every preset. It is NOT a critical leg:
	// `minimumQueryBudget` ignores it.
	// Its TIME share is the whole tick: it runs last (or leads, once per interval),
	// and its unit minimum — room for a pre-flight, a WHOLE create and the writes
	// after it (`LATE_REFUND_MIN_UNIT_MS`) — is what bounds it.
	"late-refunds": { time: 1, queries: 0.4 },
	// Prevention, best-effort: a small, cheap unit (one ledger read, one Stripe
	// cancel, one write), capped so a Stripe stall costs a fifth of the tick at
	// most. Not critical — a cancel it does not reach is still covered by the
	// late-payment refund — so `minimumQueryBudget` ignores it. On the Workers Free
	// preset under an expiry backlog it waits behind the critical legs.
	"cancel-intents": { time: 0.2, queries: 0.3 },
	// QA2 M2: a leg without a share took everything left, so under a backlog the
	// first housekeeping leg (or the stock-commit completer, behind a crash) spent
	// the rest of every tick and the ones after it waited for aging to rescue them.
	// Capped, the tick's leftovers are spread; the floor still holds one unit each.
	"hold-intents": { time: 0.5, queries: 0.5 },
	"prune-challenges": { time: 0.2, queries: 0.2 },
	"sku-transfers": { time: 0.3, queries: 0.3 },
	"order-sku-index": { time: 0.3, queries: 0.3 },
	// Larger: each attempt at a day owing its first heal re-reads the day's pages
	// before it can absorb anything, so a thin slice is mostly overhead.
	"reporting-heal": { time: 0.6, queries: 0.6 },
	"coupon-orphans": { time: 0.3, queries: 0.3 },
	"coupon-recount": { time: 0.3, queries: 0.3 },
	// Its first pass reads the whole inventory: capped like the other scans, so it
	// cannot starve `product-orphans` behind it. Leftovers come in the second pass.
	"stranded-holds": { time: 0.3, queries: 0.3 },
	// A CMS read per row: under a long walk it must not take the tick from the legs
	// a customer waits on. Its leftovers come back to it in the second pass.
	"product-orphans": { time: 0.3, queries: 0.3 },
	// Storage hygiene with a month's slack: a thin slice, its leftovers in the second pass.
	"prune-carts": { time: 0.2, queries: 0.2 },
	// A repair is a few writes, and an in-sync product costs nothing past its page:
	// capped like the other scans so a catalogue-wide drift (a publish outage) heals
	// over ticks without taking the tick from the legs a customer waits on.
	"product-reconcile": { time: 0.3, queries: 0.3 },
	// ADR-0044: a backlog of stale COD orders (a lowered window) is cancelled over
	// ticks, never in one; each order is a whole unit, so the floor holds one.
	"cod-auto-cancel": { time: 0.3, queries: 0.3 },
};

/** The legs a customer waits on: the outbox and the two expiry legs. Each has a
 *  share, and the setting's floor is sized so each can always start. */
export const CRITICAL_LEGS: readonly SweepLeg[] = ["order-emails", "expire-holds", "expire-orders"];

/**
 * The calls one orphan's soft delete makes, MEASURED at 4 (`cron-leg-costs.test.ts`):
 * the product document's versioned read and its compare-and-set, then the release
 * of its `sku_owners` claim (a read and a guarded delete). The leg checks this much
 * is left before it starts a delete, so a row it cannot finish stays ahead of the
 * cursor for the next tick; a compare-and-set retry costing more is what the tick's
 * ceiling is for.
 */
export const PRODUCT_ORPHAN_DELETE_CALLS = 4;

/** One abandoned cart's prune at worst (`pruneAbandonedCart`): the checkout-key
 *  read, the cart's versioned read, its create-key record's versioned read and
 *  guarded delete, and the cart's guarded delete. */
export const PRUNE_CART_CALLS = 5;

/** One stale COD order's auto-cancel (`LEG_QUERY_COSTS`), MEASURED at 21 in
 *  cron-leg-costs.test.ts: its read, the captured-payments check, the cancel (the
 *  guarded flip with its release intent and email, the rollup delta, the hold
 *  release) and an order-scoped coupon release that finds nothing. A coupon use to
 *  free is begun only inside the commit window, as an expiry's is
 *  (`COUPON_RELEASE_CALLS`). */
export const COD_AUTO_CANCEL_UNIT = 21;

/**
 * The calls one stale COD order's cancel still makes AFTER its coupon release has
 * returned (the guarded flip with its release intent and email, the rollup delta,
 * the hold release), MEASURED in cron-leg-costs.test.ts. The leg checks the release
 * plus this much is left before it begins a release, so the cancel after it never
 * meets the tick's ceiling. Not the whole unit: the order read and the
 * captured-payments check have already run by then, and the real release replaces
 * the empty one the unit counts — reserving the whole unit put a coupon order out
 * of a Workers Free tick's reach for good.
 */
export const COD_AUTO_CANCEL_AFTER_RELEASE_CALLS = 17;

/** One coupon's recount at worst (`EmdashCouponStore.recountUses`): the coupon read,
 *  its in-flight and applied counts, and the correcting write. */
export const COUPON_RECOUNT_CALLS = 4;

/**
 * How old a commerce row must be before `product-orphans` judges it. The row is
 * written by the CMS sync AFTER the CMS commits its document, so on one database a
 * fresh row always has its document — but a read served by a lagging replica, or a
 * sync still in flight, is not a place to be decisive. Fifteen minutes: nothing a
 * merchant notices, and well past any replication lag.
 */
export const PRODUCT_ORPHAN_GRACE_MS = 15 * 60 * 1000;

/**
 * The distance between STRIKES: a strike counts only from a run at least this long
 * after the row's previous strike — one maintenance interval, so the looks are
 * separate runs on separate ticks, never repeated reads of one outage.
 */
export const ORPHAN_CONFIRM_AFTER_MS = 15 * 60 * 1000;

/**
 * Strikes before a tombstone. THREE, each from a separate run a cadence apart, each
 * a QUALIFYING run (one that read some OTHER document successfully, so the CMS was
 * demonstrably answering), each made of `ORPHAN_READS_PER_STRIKE` consecutive misses
 * — and any document found for the row in between wipes them all. Under the failure
 * that motivates this (EmDash's sandbox bridge answering `null` for a D1 error that
 * strikes reads at random with probability p), a live row is tombstoned only by
 * about p^(reads × strikes) = p^9 per window of three passes: for p = 0.3, 2e-5. The
 * seeded simulation in `cron-product-orphans.test.ts` pins the counts.
 */
export const ORPHAN_STRIKES = 3;

/**
 * Reads of a missing row in ONE run before that run counts as a strike: the first
 * read and two immediate re-reads, every one of them `null`. A re-read of a missing
 * row costs one query (`CONTENT_MISS_QUERIES`), so this is cheap exactly where it is
 * needed — and a transient `null` is overwhelmingly likely to be contradicted.
 */
export const ORPHAN_READS_PER_STRIKE = 3;

/**
 * At most this many tombstones per TICK (both passes of the leg), logged when
 * reached: the last line of defence if every other gate were fooled. Five: a lost
 * delete hook is a rare, one-at-a-time event, so a genuine backlog still clears at
 * five a minute (an unfinished scan runs every tick), while a misjudgement costs
 * at most five products a minute — each recoverable by re-creating it — with an
 * error line every minute for a human to read.
 */
export const ORPHAN_TOMBSTONES_PER_TICK = 5;

/**
 * And at most this many in any {@link ORPHAN_TOMBSTONE_WINDOW_MS} (#447, from #415).
 * The per-tick cap alone still let a systematic false positive — one that fooled
 * every other gate — tombstone about 300 rows an hour, because an unfinished scan
 * runs every tick. This bounds the worst case to 25 a day, each recoverable, while a
 * lost delete hook (rare, one at a time) still clears the same day. The window is
 * kept in the leg's own kv state (`OrphanState.tombstonedAt`), so it holds across
 * ticks and isolates — while runs do not overlap and each reaches its `save()`, as
 * the strikes do. A run that tombstones and then fails to save (or overlaps another)
 * goes uncounted, so each such lapse adds at most `ORPHAN_TOMBSTONES_PER_TICK` to
 * the day. A lost or garbled state forgets the window — and every strike with it,
 * so nothing can be tombstoned again until three fresh strikes a cadence apart.
 */
export const ORPHAN_TOMBSTONES_PER_DAY = 25;

/** The rolling window {@link ORPHAN_TOMBSTONES_PER_DAY} counts over. */
export const ORPHAN_TOMBSTONE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * After this many runs IN A ROW whose read of the same product REJECTED, the walk
 * steps past that row (leaving it live, logged every time) rather than stopping on
 * it forever. Three: two failures can be one outage spanning a cadence; a third,
 * thirty minutes on, is that one row.
 */
export const ORPHAN_MAX_READ_FAILURES = 3;

/** The suspect set's bounds: at most this many entries (a missing read beyond it is
 *  not marked this pass — the safe direction), each forgotten if not re-confirmed
 *  within its lifetime: `ORPHAN_SUSPECT_TTL_MS` at least, four full passes when a
 *  pass takes longer (`orphanMarkTtlMs`). 200 entries keep the one kv value near
 *  15 KB. */
export const ORPHAN_MAX_SUSPECTS = 200;
export const ORPHAN_SUSPECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Legs never promoted by aging or the starvation guard (`tickOrder`, `starvingLeg`):
 * work with no deadline must not jump ahead of `cancel-intents` and the money legs.
 * It still runs whenever a tick has room, and its second pass takes the leftovers.
 */
export const UNPROMOTED_LEGS: readonly SweepLeg[] = [
	"product-orphans",
	// #95: a lost sync's repair has no deadline (publishing repairs it at once). It still
	// ages, but only to the head of the housekeeping (`AGED_WITHIN_HOUSEKEEPING`, #694).
	"product-reconcile",
	// #619: a correction already waits a settle window for its second look, so a few
	// more ticks behind a backlog cost nothing; promoted, its turns took calls from the
	// expiry under the midnight backlog (cron-sweep-backlog.test.ts).
	"coupon-recount",
	// #39: a cart a month abandoned can wait a few more ticks behind any backlog.
	"prune-carts",
];

/**
 * Legs aging may promote (to right behind `cancel-intents`) but the starvation
 * guard never puts AHEAD of it (`starvingLeg`). `cod-auto-cancel` (ADR-0044): its
 * window is days, so a few more ticks cost nothing, while its unit — a whole
 * cancel — beside a worst intent cancel passes a Workers Free tick, so leading it
 * would defer the late-payment prevention. Behind an idle cancel (one due check)
 * it fits, and the cancels drain first.
 */
export const NEVER_AHEAD_OF_CANCELS: readonly SweepLeg[] = ["cod-auto-cancel"];

/**
 * Unpromoted legs that aging still moves — but only to the head of the HOUSEKEEPING
 * (`HOUSEKEEPING_FROM`), never ahead of `cancel-intents`, the money legs or
 * `cod-auto-cancel` (#694). `product-reconcile`'s start floor is most of a Free tick
 * (its entry and one repair, 18 calls, and its two-call reserve), so behind the idle
 * money legs' due checks it fits only when every other housekeeping leg spent next to
 * nothing. A long `product-orphans` walk spends its entry on every tick, so at the
 * default budget of 30 the leg was deferred on every tick of that walk — hours on a
 * large catalogue — and a lost unpublish (a withdrawn product still buyable) waited
 * the walk out, however the lap for lost unpublishes was paced. Passed over
 * `AGING_TICKS` ticks, it now runs ahead of the other housekeeping: one tick in
 * `AGING_TICKS + 1` at worst. The legs it goes ahead of either age to the head of the
 * tick themselves (their own bound unchanged) or are unpromoted with no deadline; the
 * legs a customer waits on are still ahead of it, so a backlog there still comes first.
 */
export const AGED_WITHIN_HOUSEKEEPING: readonly SweepLeg[] = ["product-reconcile"];

/** The first housekeeping leg in `LEG_PRIORITY`: where an aged
 *  `AGED_WITHIN_HOUSEKEEPING` leg is placed. */
export const HOUSEKEEPING_FROM: SweepLeg = "prune-challenges";

/** The most one row's reads can cost: `ORPHAN_READS_PER_STRIKE - 1` misses, then a
 *  document found. */
const ORPHAN_ROW_READ_QUERIES =
	(ORPHAN_READS_PER_STRIKE - 1) * CONTENT_MISS_QUERIES + CONTENT_READ_QUERIES;

/**
 * What a leg's calls cost before its first checked unit (`entry`) and per unit
 * (`unit`), in storage/kv/egress calls. MEASURED — `cron-leg-costs.test.ts` runs
 * one real unit of each leg through the counting context against SQLite and
 * fails if any exceeds its figure here (one order expiry is 14 calls since #572 —
 * 13 since QA2 M2, 22 before: the guarded flip, the email locator, the rollup delta
 * and its month bump, the batched hold release and the intent stamp); they matter only until a loop has seen a real unit, after which
 * its gate uses the slowest observed. Without them a leg's first unit — and its
 * unchecked entry reads — would always be admitted, and on Workers Free one
 * `hold-intents` row alone is a third of the budget.
 */
export const LEG_QUERY_COSTS: Record<SweepLeg, { readonly entry: number; readonly unit: number }> =
	{
		// The claim (its page, the read and the write: three), the order read, and then
		// EMAIL_SEND_AND_RECORD_CALLS: the
		// reads before the send, building the real sender (up to four kv reads, the
		// first send), the request, its "last sent" record, and marking it sent. QA3 saw 13-14 a tick with its due
		// check; 8 counted only an injected sender, and the ceiling then fell after the
		// send — the duplicate emails of N2. entry: whether the host has an email
		// provider — `ctx.email`, plus one kv read of the "no provider" record
		// (`EMAIL_AVAILABILITY_READS`).
		"order-emails": { entry: EMAIL_AVAILABILITY_READS, unit: 4 + EMAIL_SEND_AND_RECORD_CALLS },
		// Settings, one page and up to three reads to find the first hold. Later
		// listing steps are gated. The 14-call flip can also archive one older
		// SKU marker (two calls) and finish a dangling reserve key (one call).
		"expire-holds": { entry: 5, unit: 17 },
		// The flip, the email locator, the rollup delta, the batched hold release and
		// the intent stamp: 13 for a one-line order (QA2 M2; it was 22), and 14 since the
		// rollup event dirties its month document first (#572). A bigger order costs
		// more, and the gate learns it from the first unit it sees. So does one with a
		// coupon applied: its `releaseByOrder` is two indexed scans (by the order's id
		// and by its creation key, #598) plus the release — 21, measured in
		// cron-leg-costs.test.ts.
		"expire-orders": { entry: 1, unit: 14 },
		"hold-intents": { entry: 1, unit: 14 },
		// entry: the two arms' first page reads; unit: one delete.
		"prune-challenges": { entry: 2, unit: 1 },
		"sku-transfers": { entry: 2, unit: 12 },
		// entry: the cursor read, the host page cursor's read when the cursor stands
		// inside an instant (#790), and the first page. A run that reads that page cursor
		// only to save over it (`savePageHint`) did not read it here. unit: one pointer
		// (two calls) and a call over. An order of more skus than the leg has calls for is
		// healed in parts (#798), so its size never enters here.
		"order-sku-index": { entry: 3, unit: 3 },
		// unit: one closed day's reads (its currencies, its pin, a page of orders, a
		// page of claims, the commit: about five) and room to absorb at least one claim
		// (two calls) — a day owing its first heal must make PROGRESS when admitted,
		// not spend its whole allowance re-reading pages. The leg bounds a bigger day
		// by the calls it has left (`healReportingRollups`), so it never exceeds them.
		"reporting-heal": { entry: 1, unit: 8 },
		// unit: judging one redemption, then its release (six calls). The judging is
		// `orderHoldingRedemption`: the order read by id, and on a miss the key PEEK
		// (the key, then the order it names) and the coupon read that confirms the key's
		// order applied this coupon (#598) — 4 at worst, so 10 (measured; 8 when no
		// order exists by id or key). entry: as `order-sku-index`'s, and up to two more
		// while redemptions are set aside (#643, the leg's `extraEntry`).
		"coupon-orphans": { entry: 3, unit: 10 },
		// entry: the cursor state read and the one page of coupons. unit: one coupon's
		// `recountUses` — the coupon read, its in-flight and applied counts, and the
		// correcting write at worst (#619): 4, measured.
		"coupon-recount": { entry: 2, unit: COUPON_RECOUNT_CALLS },
		// entry: the cursor read and the first inventory page. unit: one order holding
		// a sku — its read (1), and for a dead order the release of its one hold there
		// (`strandedReleaseCost(1)`, 5) — 6, measured. A release of more holds is gated
		// at `strandedReleaseCost(n)` on its own fresh gate.
		"stranded-holds": { entry: 2, unit: 6 },
		// entry: the state read, the one page of rows, and the circuit breaker's CMS list
		// (`CONTENT_LIST_QUERIES`). unit: one row's reads at worst — two misses and then a
		// document found (`ORPHAN_ROW_READ_QUERIES`) — then, for a confirmed orphan in a
		// run with no other document found, the canary read, and the soft delete.
		"product-orphans": {
			entry: 2 + CONTENT_LIST_QUERIES,
			unit: ORPHAN_ROW_READ_QUERIES + CONTENT_READ_QUERIES + PRODUCT_ORPHAN_DELETE_CALLS,
		},
		// entry: the cursor read and the first page of active carts. unit: one abandoned
		// cart (`pruneAbandonedCart`) — its checkout-key read, its versioned read, its
		// create-key record's versioned read and delete, and the cart's guarded delete:
		// 5, measured. An unkeyed cart costs 3.
		"prune-carts": { entry: 2, unit: PRUNE_CART_CALLS },
		// entry and unit: see `PRODUCT_RECONCILE_ENTRY_QUERIES` and
		// `PRODUCT_RECONCILE_REPAIR_CALLS` (product-reconcile.ts). A product already in
		// sync costs nothing past its page.
		"product-reconcile": {
			entry: PRODUCT_RECONCILE_ENTRY_QUERIES,
			unit: PRODUCT_RECONCILE_REPAIR_CALLS,
		},
		// entry: resolving the gateways — Stripe's two secret kv reads
		// (`stripeGatewayFromCtx`), measured in cron-leg-costs.test.ts — once, and only
		// when a unit needs them. A new gateway adds its own reads here. The due list
		// is the leg's due check, charged before this (see `run`'s `isDue`).
		// unit: one order's ledger read, the re-driven refund (the two Stripe
		// subrequests, finalize with its reporting write) and the resolve, retry
		// clear and notice that follow — the TRIMMED resume, measured at 20.
		"late-refunds": { entry: 2, unit: 20 },
		// entry: resolving the gateways — Stripe's two secret kv reads — once, only
		// when a unit needs them; the due list is the leg's due check, charged before this.
		// unit: one order's ledger read, the Stripe cancel (one subrequest) and the
		// intent's bookkeeping write — 5 — and, at worst, the read-back of an intent
		// Stripe refused to cancel (a second subrequest) and, on the last attempt, the
		// give-up flag on the order: 7, measured with fix/late-charge-window merged.
		"cancel-intents": { entry: 2, unit: 7 },
		// ADR-0044. entry: the auto-cancel window's kv read and the due listing (one
		// indexed page). unit: one stale COD order cancelled (`COD_AUTO_CANCEL_UNIT`,
		// measured); a coupon release on top runs in the commit window, like an
		// expiry's, or is skipped for `coupon-orphans` to free.
		"cod-auto-cancel": { entry: 2, unit: COD_AUTO_CANCEL_UNIT },
	};

/**
 * What an ORDINARY hold expiry costs: the flip, and its share of the listing. The
 * per-tick bite is sized from these (`batchesFor`), because they are what a backlog
 * is made of. `LEG_QUERY_COSTS["expire-holds"].unit` is the dearest flip instead: it
 * decides whether one may start, and sizing the bite from it would shrink every Paid
 * tick for a case that is rare. The flip is measured in cron-leg-costs.test.ts.
 */
export const ORDINARY_HOLD_FLIP_CALLS = 14;
const HOLD_LIST_CALLS = 2;

/**
 * Most stale COD orders one tick cancels (ADR-0044 §6): a few, whatever the budget,
 * so lowering the window cancels a backlog over ticks rather than taking one whole.
 */
export const COD_AUTO_CANCEL_BATCH = 10;

/**
 * How many lapsed pending orders the expiry's due check reads at most, listed or
 * left out for a still-payable intent (issue #364). One host page: the check is
 * costed as one query, and a page is one query whatever its size. Behind a longer
 * run of payable orders the rest wait for a later tick; never expired unchecked.
 */
const EXPIRY_SCAN_ORDERS = 100;

/**
 * Orders whose expiry flip threw, waiting before they are tried again (review
 * round 3, B I4), so orders that fail every time cannot take every tick's bite and
 * starve the orders listed behind them. Per process, like the storage guard's heal
 * state, and so LOST with the isolate (a restart, a fresh isolate per tick). The
 * last few failing orders are therefore also kept in the sweep's kv state
 * (`SweepState.expiryFailures`, #478): the leg reads past those too, and counts
 * them for its alert, so neither the back-off nor the alert depends on the
 * isolate surviving. Its cap is sized each tick by {@link expiryBackoffCap}.
 */
const ORDER_EXPIRY_BACKOFF = new UnitBackoff({ maxEntries: expiryBackoffCap(1) });

/**
 * How many different orders must be waiting out a failed flip before an
 * all-failed expiry call fails the leg (#478): one order failing alone is logged,
 * not alerted on. See the leg.
 */
const EXPIRY_FAILING_ORDERS_TO_ALERT = 2;

/** Most failing orders the kv record keeps (the most recent failures win). A few
 *  are enough: it backs off what the in-memory back-off may have lost, and the
 *  alert needs only {@link EXPIRY_FAILING_ORDERS_TO_ALERT}. */
const EXPIRY_FAILURES_KEPT = 8;

/** A failing order is forgotten this long after its last failure: the longest
 *  back-off wait plus one base wait, so an order still failing is retried (and
 *  re-stamped) before it ages out, and one that stopped failing elsewhere (paid,
 *  cancelled) drops out within the hour. */
const EXPIRY_FAILURE_WINDOW_MS = UnitBackoff.DEFAULT_MAX_MS + UnitBackoff.DEFAULT_BASE_MS;

/**
 * How long past its hold an order may stay `pending` before `coupon-orphans` stops
 * waiting for its expiry (#643): the longest the expiry waits between two tries of a
 * flip that fails.
 */
export const COUPON_STUCK_ORDER_MS = UnitBackoff.DEFAULT_MAX_MS;

/** Most redemptions `coupon-orphans` sets aside at once (#643): what one batched read
 *  of their orders takes (EmDash reads 50 ids a statement). */
export const COUPON_SET_ASIDE_MAX = 50;

/** One failing order in the kv record: failures in a row, and the last one. */
interface ExpiryFailure {
	n: number;
	at: string;
}

/** When `failure`'s order may be tried again: the in-memory back-off's own wait
 *  (doubling from the base, capped at the longest), from its last failure — a
 *  stamp in the future counting as now. */
function expiryRetryAt(failure: ExpiryFailure, nowMs: number): number {
	const wait = Math.min(
		UnitBackoff.DEFAULT_BASE_MS * 2 ** Math.min(failure.n - 1, 30),
		UnitBackoff.DEFAULT_MAX_MS,
	);
	return Math.min(Date.parse(failure.at), nowMs) + wait;
}

/** `failures` without the entries past {@link EXPIRY_FAILURE_WINDOW_MS}, and at most
 *  {@link EXPIRY_FAILURES_KEPT}, newest kept. A stamp in the future (a clock step
 *  back, a hand-edited state) counts as now and is RE-STAMPED now, so it ages out
 *  like any other instead of holding its order back for good. */
function prunedExpiryFailures(
	failures: Record<string, ExpiryFailure>,
	nowMs: number,
): Record<string, ExpiryFailure> {
	const kept = Object.entries(failures)
		.map(([id, failure]): [string, ExpiryFailure] =>
			Date.parse(failure.at) > nowMs
				? [id, { n: failure.n, at: new Date(nowMs).toISOString() }]
				: [id, failure],
		)
		.filter(([, failure]) => nowMs - Date.parse(failure.at) < EXPIRY_FAILURE_WINDOW_MS)
		.toSorted(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at))
		.slice(0, EXPIRY_FAILURES_KEPT);
	return Object.fromEntries(kept);
}

/**
 * The expiry back-off's cap for a bite of `expiryLimit` (polish P-3): the rows the
 * look's one page ({@link EXPIRY_SCAN_ORDERS}) has left beside the bite and its one
 * extra row — 98 on Free (bite 1), 81 at the Paid bite of 18 — so reading past
 * every waiting order never costs a second page. Never below the default 32 (only a
 * test-only bite of 68 or more gets there, and that look already paged).
 *
 * THE BOUND, stated plainly: the back-off holds starvation back, it does not end
 * it. Orders behind F orders whose flip fails EVERY time are still expired while F
 * is below both this cap and about 60 × the bite (each failing order is retried
 * once an hour at most, so past that the retries alone fill every bite). On Free
 * that is up to 59 such orders (the order behind 59 is reached in about six
 * hours); at the Paid bite, up to 89 measured (the condition is sufficient, not
 * tight; the order behind 90 starves). Past it the rest starve, which before the
 * back-off happened as soon as one bite's worth failed. See `UnitBackoff`.
 */
function expiryBackoffCap(expiryLimit: number): number {
	return Math.max(UnitBackoff.DEFAULT_MAX_ENTRIES, EXPIRY_SCAN_ORDERS - (expiryLimit + 1));
}

/**
 * The per-tick bites a query budget can afford, from the MEASURED costs: as many
 * units as the leg's share holds, each with its list read (about two calls per
 * candidate) — between 1 and 50 for the expiry legs, 1 and 25 for the outbox.
 * Sized from the budget rather than left to the per-unit checks because the
 * expiry LIST (`batch + 1` candidates) is read before those checks run.
 *
 * Free (30): 1 hold, 1 order, 1 email a tick (QA2 M2: a bite of 2 holds made the
 * hold leg's list alone 6 calls, and it could not start behind the money legs'
 * due checks — a second unit never fits a Free tick anyway). Paid (600): 18
 * holds/orders, 13 emails — the time budget, not the count, usually ends a Paid
 * tick first.
 */
export function batchesFor(queryBudget: number): {
	expiry: number;
	email: number;
	lateRefunds: number;
	intentCancels: number;
} {
	const holds = ORDINARY_HOLD_FLIP_CALLS + HOLD_LIST_CALLS;
	const emails = LEG_QUERY_COSTS["order-emails"].unit;
	const holdShare = LEG_SHARES["expire-holds"]?.queries ?? 1;
	const emailShare = LEG_SHARES["order-emails"]?.queries ?? 1;
	return {
		expiry: clampInt((queryBudget * holdShare) / holds, 1, 50),
		email: clampInt((queryBudget * emailShare) / emails, 1, 25),
		// Best-effort Stripe round trips: at most a handful a minute even on Paid.
		lateRefunds: clampInt(
			(queryBudget * (LEG_SHARES["late-refunds"]?.queries ?? 1)) /
				LEG_QUERY_COSTS["late-refunds"].unit,
			1,
			5,
		),
		intentCancels: clampInt(
			(queryBudget * (LEG_SHARES["cancel-intents"]?.queries ?? 1)) /
				LEG_QUERY_COSTS["cancel-intents"].unit,
			1,
			10,
		),
	};
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.floor(value)));
}

/** The Stripe cancel's bound — fixed, never clipped: a cancel is started only with
 *  at least this much left, so its timeout is always the provider's. */
const INTENT_CANCEL_CALL_MS = 1_500;

/** One late-refund ESCALATION (give-up, no provider call), MEASURED. */
export const LATE_REFUND_ESCALATION_UNIT = 8;

/** The refund CREATE's fixed bound. A create that times out is AMBIGUOUS (it may
 *  have reached Stripe) and lands as "verify in Stripe", so it is never handed a
 *  sliver of time: it gets all of this, or it is not started. */
export const LATE_REFUND_CREATE_MS = 2_500;
/** Room for the storage writes after a create (finalize, resolve, notice). */
const LATE_REFUND_STORAGE_MS = 500;
/** Room for the refund pre-flight read (clippable: a timed-out READ is retryable). */
const LATE_REFUND_PREFLIGHT_MS = 500;
/** The least time left at which a late-refund unit is ADMITTED. */
const LATE_REFUND_MIN_UNIT_MS =
	LATE_REFUND_PREFLIGHT_MS + LATE_REFUND_CREATE_MS + LATE_REFUND_STORAGE_MS;

/**
 * The Stripe options the `late-refunds` leg builds its gateway with, given the leg's
 * budget. Exported for its test.
 *  - the pre-flight READ is bounded by what the leg has left (a timed-out read
 *    issued nothing, so clipping it is safe);
 *  - the CREATE gets the fixed {@link LATE_REFUND_CREATE_MS};
 *  - and is started only while a whole create plus the writes after it still fit
 *    — otherwise the gateway answers RETRYABLE having issued nothing, the row
 *    stays `reserved`, and the domain reschedules it.
 */
export function lateRefundStripeOptions(legBudget: RefundTimeBudget): BoundedRefundStripeOptions {
	// The rule lives in ONE helper, shared with the settle webhook's refund.
	return boundedRefundStripeOptions(legBudget, {
		createMs: LATE_REFUND_CREATE_MS,
		storageMs: LATE_REFUND_STORAGE_MS,
	});
}

/** Calls every tick makes before any leg: the setting read and the cadence-state
 *  read. */
export const TICK_OVERHEAD_QUERIES = 2;

/** What an IDLE tick spends, MEASURED (DEPLOYMENT.md §5: "an idle tick is 8
 *  queries"): the setting and cadence-state reads plus one "anything due?" read for
 *  each every-minute leg. A budget that cannot hold this plus one late-refund unit
 *  is one where that leg can never run behind the others — so there, and only
 *  there, it leads. */
const IDLE_TICK_QUERIES = 8;

/**
 * The smallest query budget at which every critical leg can START when it leads
 * the tick (the rotation gives each the lead one minute in three): the tick's
 * fixed reads, the leg's entry reads, one unit, and the reserve — from the cost
 * table, at the bite the smallest budget gets.
 *
 * Below it a critical leg is refused on every tick, silently and forever — at 20,
 * an order expiry (23 calls with its list) can never start. That is why the
 * "Background work per minute" setting's floor (`MIN_BACKGROUND_WORK`) is pinned
 * against this by a test, and refused below it on save and on read.
 */
export function minimumQueryBudget(): number {
	const needed = Math.max(...CRITICAL_LEGS.map(legStartCalls));
	return TICK_OVERHEAD_QUERIES + needed + RESERVE_QUERIES;
}

/** Consecutive deferrals of one leg after which every further multiple is a
 *  warning: one deferral is normal, a leg that never runs is not. */
const DEFERRAL_WARN_EVERY = 5;

/** What one leg did. `count` is the leg's own unit of work — orders expired,
 *  pointers written, carries finished — and is `0` for a leg that found nothing. */
export interface SweepLegOutcome {
	readonly leg: SweepLeg;
	readonly ok: boolean;
	readonly count: number;
	/** Present and true for a leg this deployment cannot run yet (see
	 *  `order-emails`), which is NOT a failure and must not read as one. */
	readonly skipped?: boolean;
	/** Present and true for a leg this tick did not START — its time budget was
	 *  spent, or (for `coupon-orphans`) the leg it depends on did not finish. Not a
	 *  failure: the next tick runs it. */
	readonly deferred?: boolean;
	/** Present and true for a maintenance leg that ran recently enough that this
	 *  tick had no reason to (see `MAINTENANCE_LEG_INTERVAL_MS`). */
	readonly notDue?: boolean;
	/** Present and true for a leg that STOPPED EARLY — out of budget, or at its
	 *  per-tick batch — with work left over for the next tick. */
	readonly incomplete?: boolean;
	/** Present and true for a maintenance leg that stopped with work left at a RATE
	 *  LIMIT of its own (`prune-carts`' per-run and daily delete caps,
	 *  `product-reconcile`'s daily repair cap), not for want
	 *  of budget: it is stamped like a finished run and waits out its cadence, rather
	 *  than running again on the very next tick as an `incomplete` scan does. */
	readonly waitsCadence?: boolean;
	/** Present and true for an `incomplete` run whose stop is routine progress, not news:
	 *  `product-reconcile`'s lap for lost unpublishes stopped at its page gate with
	 *  nothing repaired (#694). Kept out of the leg's line and the tick's summary line;
	 *  the leg still runs again on the next tick. */
	readonly quiet?: boolean;
	/** The failure message, when `ok` is false. */
	readonly error?: string;
	/** Loud, human-readable markers a leg wants surfaced (a genuinely lost hold).
	 *  Also logged, and — for a hold anomaly — written to the order itself. */
	readonly anomalies?: readonly string[];
	/** The storage, kv and egress calls this leg made this tick, its due check
	 *  included (QA2 M2: a tick's spend is visible by leg). */
	readonly queries: number;
}

/** One tick's report. Always returned — a leg that threw is a row in here. */
export interface CommerceSweepSummary {
	readonly task: string;
	readonly scheduledAt: string;
	readonly legs: readonly SweepLegOutcome[];
	/** What this tick was allowed and what it used — the budget follows the
	 *  "Background work per minute" setting, so an operator (and a suite) can see
	 *  which figure a tick actually ran under. */
	readonly budget: {
		readonly timeMs: number;
		readonly queries: number;
		readonly expiryBatch: number;
		readonly emailBatch: number;
		readonly queriesUsed: number;
		/** Calls made outside every leg: the setting read and the cadence state. */
		readonly overheadQueries: number;
	};
}

export interface CommerceSweepOptions {
	/**
	 * The outbox's sender — an OVERRIDE, not the only source. Left unset, the tick
	 * builds the `CtxEmailSender` over the host's `ctx.email`; a suite sets it to
	 * pin the outbox against a fake. Neither one existing (no injection, no
	 * EmDash email provider) makes the `order-emails` leg report `skipped` whenever an email is
	 * due, rather than pretend to drain an outbox — a silent no-op here would look
	 * exactly like an empty one.
	 */
	readonly emailSender?: EmailSender;
	/** Deterministic time, for a suite that pins deadlines. Default: real time. */
	readonly now?: Date;
	/** Rows per scan page. The host clamps `limit` to 100, so this is a floor. */
	readonly pageSize?: number;
	/** `product-orphans`' cap over any 24 hours. Default `ORPHAN_TOMBSTONES_PER_DAY`;
	 *  a suite that measures the walk's pacing, not the cap, raises it. */
	readonly orphanTombstonesPerDay?: number;
	/** Safety cap on scan pages per leg per tick — a sweep must never become an
	 *  unbounded table walk on a large store. Exhausting it is not a truncation
	 *  here: the leg's cursor resumes at the next tick. */
	readonly maxPages?: number;
	/** How far back the `order_sku_index` heal's cursor may be pulled when it has
	 *  none (first run, or a lost cursor). An older gap is a backfill, not a
	 *  sweep. Default: 48 hours. */
	readonly skuIndexLookbackMs?: number;
	/** How long a claimed redemption may sit before the coupon sweeper judges it
	 *  orphaned. Default: the DOMAIN's own `DEFAULT_COUPON_GRACE_MS`, so the sweep
	 *  and `reconcileCouponRedemptions` cannot disagree about what "stale" means. */
	readonly couponGraceMs?: number;
	/** How many CLOSED days back the reporting heal may reach when it has no
	 *  cursor, and how many days one tick may reconcile. Defaults: 7 and 7. */
	readonly reportingBackfillDays?: number;
	readonly reportingMaxDaysPerTick?: number;
	/**
	 * Cursor persistence. Defaults to `ctx.kv`; a suite injects its own to pin a
	 * leg's window instead of inheriting whatever the previous case left behind.
	 */
	readonly cursors?: SweepCursorStore;
	/** The tick's time budget in ms. Default: `SWEEP_TICK_BUDGET_MS`. */
	readonly budgetMs?: number;
	/** The tick's storage/kv/egress call budget. Default: the "Background work per
	 *  minute" setting (`background-work-setting.ts`), read once per tick. */
	readonly queryBudget?: number;
	/**
	 * The millisecond clock the budget is measured on. Default: `Date.now` — the
	 * wall clock, which is what the host's hook timeout is measured on. A suite
	 * injects one it can move, to stage a slow tick without sleeping. Deliberately
	 * separate from `now`, which pins DEADLINES and must not freeze the budget.
	 */
	readonly tickClock?: () => number;
	/** When the hook began, on `tickClock` — the cron handler passes its entry
	 *  instant so its own bookkeeping counts. Default: when this call began. */
	readonly startedAtMs?: number;
	/** Most holds, and most orders, each expiry leg attempts per tick. Default:
	 *  scaled from the query budget (`batchesFor`) — 1 on the Free preset, 18 on Paid. */
	readonly expiryBatchLimit?: number;
	/** Where failed order expiries back off. Default: one per process. Tests pass
	 *  their own. The leg sizes its cap each tick (`expiryBackoffCap`). */
	readonly expiryBackoff?: UnitBackoff;
	/** Most outbox rows the email leg claims per tick. Default: scaled from the
	 *  query budget — 10 on the Free preset, 25 on Paid. */
	readonly emailBatchLimit?: number;
	/**
	 * Builds the outbox's sender, given the per-send timeout to apply at each send.
	 * Default: the `CtxEmailSender` over `ctx.email`, when the host has an email
	 * provider. A suite injects one to model a slow provider. Ignored when
	 * `emailSender` is set.
	 */
	/**
	 * The payment gateways a provider-facing leg uses — an OVERRIDE, either a map
	 * or a thunk producing one. Left unset, the leg resolves the deployment's own
	 * (`resolvePaymentGateways`) from the COUNTED context — so the secret reads and
	 * the Stripe subrequests count against the tick's query budget — once, lazily,
	 * only when it has found work, with every Stripe call bounded by what the leg
	 * has left. A suite injects fakes to pin the provider calls offline.
	 */
	readonly gateways?: PaymentGateways | (() => PaymentGateways | Promise<PaymentGateways>);
	/** Most orders the `late-refunds` leg resumes per tick. Default: scaled from
	 *  the query budget (`batchesFor`) — 1 to 5. */
	readonly lateRefundBatch?: number;
	/** Most orders the `cancel-intents` leg examines per tick. Default: scaled from
	 *  the query budget (`batchesFor`) — 1 to 10. */
	readonly intentCancelBatch?: number;
	/**
	 * @internal TEST-ONLY — not part of the plugin's public surface; may change or go
	 * without notice. Replace a leg's body with one that is handed the tick's COUNTED
	 * context. Used to pin the runner's own rules (a refusal the body swallowed still
	 * marks the leg incomplete) without staging a store that happens to misbehave.
	 * Never set by the plugin.
	 */
	readonly legBodies?: Partial<Record<SweepLeg, (ctx: PluginContext) => Promise<number>>>;
	readonly emailSenderFactory?: (
		requestTimeoutMs: () => number,
		/** The tick's COUNTED context — what the real sender builds from, so a suite
		 *  can model its kv reads and its request as the budget sees them. */
		ctx: PluginContext,
	) => Promise<EmailSender | undefined>;
}

export type { SweepCursorStore } from "./sweep-cursor-store.js";

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_SKU_INDEX_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const DEFAULT_REPORTING_BACKFILL_DAYS = 7;
const DEFAULT_REPORTING_MAX_DAYS_PER_TICK = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How far BACK an advancing cursor is rewound from the newest row it read.
 *
 * Not a nicety: `createdAt` is stamped by the writer, so two rows can land in an
 * order the index does not agree with (a slow writer, a clock a few seconds off).
 * A cursor parked exactly on the newest row read would step over such a row
 * forever. Five minutes of deliberate overlap costs a handful of re-reads — each
 * of which is a guarded no-op — and closes that hole.
 */
const CURSOR_OVERLAP_MS = 5 * 60 * 1000;

/** The bookmarks' names, each under `CURSOR_KEY_PREFIX` in `ctx.kv`. */
const SKU_TRANSFER_CURSOR = "sku-transfers";
const SKU_INDEX_CURSOR = "order-sku-index";
const COUPON_CURSOR = "coupon-orphans";
const COUPON_RECOUNT_CURSOR = "coupon-recount";
const PRODUCT_ORPHAN_CURSOR = "product-orphans";
const REPORTING_CURSOR = "reporting-heal";
const STRANDED_HOLDS_CURSOR = "stranded-holds";
const PRUNE_CARTS_CURSOR = "prune-carts";
/** One JSON document — each scan's last completion, each leg's consecutive
 *  deferrals — so the cadence costs one read per tick, and a write only when
 *  something changed. */
const STATE_CURSOR = "state";

/** The `ctx.kv` key the cadence state lives under. Exported for the sandbox suite,
 *  which clears it to drive a scan leg through the real hook. */
export const SWEEP_STATE_KV_KEY = `${CURSOR_KEY_PREFIX}${STATE_CURSOR}`;

/** The states in which an order still OWES the matching hold intent. A `lost`
 *  reservation reported against an order that has left these is the non-versioned
 *  read losing a race, not a lost hold (hazard 2). */
const INTENT_OWNER_STATE: Record<"adopt" | "commit" | "release", readonly OrderState[]> = {
	adopt: ["pending"],
	commit: ["paid", "processing", "shipped", "delivered", "completed", "refunded"],
	release: ["expired", "cancelled"],
};

/**
 * Run every leg of the commerce sweep once.
 *
 * Never rejects for a leg failure: the summary carries each leg's own outcome, so
 * a broken sweep is visible without taking the others down with it. It DOES
 * reject when the context carries no document store, because that is a wiring
 * fault rather than a sweep result.
 */
export async function runCommerceSweeps(
	baseCtx: PluginContext,
	task: string,
	options: CommerceSweepOptions = {},
): Promise<CommerceSweepSummary> {
	const tickClock = options.tickClock ?? (() => Date.now());
	const budget = new TickBudget(tickClock, options.startedAtMs ?? tickClock(), {
		ms: options.budgetMs ?? SWEEP_TICK_BUDGET_MS,
		// Provisional until the setting is read, below.
		queries: options.queryBudget ?? SWEEP_TICK_QUERY_BUDGET,
		reserveMs: SWEEP_TICK_RESERVE_MS,
		reserveQueries: RESERVE_QUERIES,
	});
	// Every storage, kv and egress call below goes through this context, and so is
	// counted against the query budget — the stores, the cursors, the sender alike.
	const ctx = countingContext(baseCtx, budget);
	const stores = createInProcessCommerceStores(ctx, {
		// Every coupon release of the tick, whichever leg makes it (#642).
		beforeCouponReleaseDelete: (calls) => budget.requireCalls(calls),
	});
	// `createInProcessCommerceStores` already threw if this were undefined.
	const storage = ctx.storage as AdapterStorageAccess;
	const cursors = options.cursors ?? kvCursors(ctx.kv);
	const now = options.now ?? stores.clock.now();
	const nowIso = now.toISOString();
	// The query budget is the operator's "Background work per minute" setting,
	// read ONCE per tick through the counted context — so the read is charged
	// against the provisional (Free) limit the budget was built with — unless a
	// caller pinned it. The bites scale from it; the time budget does not move.
	const queryBudget = options.queryBudget ?? (await readBackgroundWork(ctx));
	budget.setQueryLimit(queryBudget);
	const batches = batchesFor(queryBudget);
	const expiryLimit = options.expiryBatchLimit ?? batches.expiry;
	const emailLimit = options.emailBatchLimit ?? batches.email;
	const lateRefundLimit = options.lateRefundBatch ?? batches.lateRefunds;
	const intentCancelLimit = options.intentCancelBatch ?? batches.intentCancels;
	const batchLimits = {
		expiry: expiryLimit,
		email: emailLimit,
		intentCancels: intentCancelLimit,
		lateRefunds: lateRefundLimit,
	};
	// Unreadable is not absent: what is due, whether an index build is held, and which
	// leg has waited longest are all unknown. The slow-cadence legs wait (`runLeg`), no
	// leg takes a special lead, and nothing is stamped or saved over what is stored.
	let stateReadable = true;
	const state = await readState(cursors).catch((err: unknown): SweepState => {
		stateReadable = false;
		console.error(
			"[otta] cron sweep: the cadence state could not be read, so the maintenance legs wait" +
				" for a tick that can read it; the every-minute legs run as usual:",
			err,
		);
		return emptyState();
	});
	let stateChanged =
		stateReadable &&
		noteIndexLayout(
			state,
			state.existed === true,
			nowIso.slice(0, 10),
			declaredIndexLayout(ctx.storage),
		);
	delete state.existed;
	// A tick that moves the scan, or passes a leg over, saves the state. One that has not
	// been saved for this long means saves are failing, and a place nothing can move
	// would hide every hold before it. Start from the first page, as with no place saved.
	if (!expiryPositionIsFresh(state.savedAt, now)) delete state.cartExpiryPosition;
	const indexBuildHold =
		queryBudget <= WORKERS_FREE_MAX_QUERY_BUDGET && state.indexBuildDay === nowIso.slice(0, 10);
	const legs: Omit<SweepLegOutcome, "queries">[] = [];
	const deferredByBudget: SweepLeg[] = [];
	const stoppedAtCeiling: SweepLeg[] = [];
	/** Legs that ran (or found nothing) this tick, and legs that waited. */
	const reached = new Set<SweepLeg>();
	const waited = new Set<SweepLeg>();

	/** `ran`: the leg's own body ran and passed work over (a day it had no room for),
	 *  so the budget did reach it THIS tick. Budget and body deferrals share one streak,
	 *  so the warning names only what the last tick did (#668). */
	const noteDeferral = (leg: SweepLeg, ran = false): void => {
		waited.add(leg);
		const streak = (state.deferrals[leg] ?? 0) + 1;
		state.deferrals[leg] = streak;
		stateChanged = true;
		if (streak % DEFERRAL_WARN_EVERY === 0) {
			console.warn(
				`[otta] cron sweep ${leg} has been deferred ${String(streak)} ticks in a row` +
					(ran
						? ", the last because it ran and passed work over (too little room left for its next unit)"
						: " — the tick's budget is not reaching it") +
					"; see DEPLOYMENT.md §5 (Cron)",
			);
		}
	};
	const clearDeferral = (leg: SweepLeg): void => {
		reached.add(leg);
		if ((state.deferrals[leg] ?? 0) > 0) {
			delete state.deferrals[leg];
			stateChanged = true;
		}
	};

	/** Set for the work-conserving second pass (see below): a leg runs again on
	 *  what the tick has left, with no share cap, and its outcome is merged. */
	let secondPass = false;
	/** Legs the BUDGET stopped (their share, not their batch) — the second pass's
	 *  candidates — and the units each batched leg has done, so a second go never
	 *  passes the per-tick batch. */
	const stoppedByBudget = new Set<SweepLeg>();
	const unitsDone: Partial<Record<SweepLeg, number>> = {};
	const batchLeft = (leg: SweepLeg, limit: number): number =>
		// A malformed limit passes through untouched, so the use-case refuses it loudly.
		Number.isInteger(limit) && limit > 0 ? Math.max(0, limit - (unitsDone[leg] ?? 0)) : limit;
	const noteUnits = (leg: SweepLeg, count: number, legBudget: LegBudget): void => {
		unitsDone[leg] = (unitsDone[leg] ?? 0) + count;
		if (legBudget.stopped) stoppedByBudget.add(leg);
	};
	const record = (outcome: Omit<SweepLegOutcome, "queries">): void => {
		const earlier = legs.findIndex((entry) => entry.leg === outcome.leg);
		if (earlier === -1) {
			legs.push(outcome);
			return;
		}
		const first = legs[earlier]!;
		// A second go the budget could not start leaves the first outcome as it was.
		if (outcome.deferred === true) return;
		legs[earlier] = {
			...first,
			...outcome,
			count: first.count + outcome.count,
			...(first.anomalies !== undefined || outcome.anomalies !== undefined
				? { anomalies: [...(first.anomalies ?? []), ...(outcome.anomalies ?? [])] }
				: {}),
		};
		if (outcome.incomplete !== true) delete (legs[earlier] as { incomplete?: true }).incomplete;
		if (!mergedStaysQuiet(first, outcome)) delete (legs[earlier] as { quiet?: true }).quiet;
	};

	const recordCeiling = (leg: SweepLeg, err: SweepQueryCeilingError, count: number): void => {
		record({ leg, ok: true, count, incomplete: true });
		stoppedAtCeiling.push(leg);
		clearDeferral(leg);
		console.warn(
			`[otta] cron sweep ${leg} stopped at the tick's query ceiling (${String(err.ceiling)})` +
				" part-way through a unit; it resumes next tick",
		);
	};

	const run = async (
		leg: SweepLeg,
		realBody: (budget: LegBudget) => Promise<Omit<SweepLegOutcome, "leg" | "ok" | "queries">>,
		hooks: LegHooks = {},
	): Promise<void> => {
		const replaced = options.legBodies?.[leg];
		const body: typeof realBody =
			replaced === undefined ? realBody : async () => ({ count: await replaced(ctx) });
		if (secondPass) {
			await runAgain(leg, body, hooks);
			return;
		}
		const maintenance = MAINTENANCE_LEGS.includes(leg);
		// A malformed per-tick batch fails its leg LOUDLY on every tick, before any due
		// check — never an idle-looking leg that quietly sweeps nothing forever.
		const batch = BATCHED[leg];
		if (batch !== undefined) {
			try {
				assertSweepLimit(batchLimits[batch]);
			} catch (err) {
				record(failedOutcome(leg, err));
				reached.add(leg);
				console.error(`[otta] cron sweep ${leg} FAILED:`, err);
				return;
			}
		}
		if (maintenance && !isDue(state.lastRun[leg], now)) {
			// Quiet on purpose: four "not due" lines a minute would bury the lines
			// that matter. The summary still lists the leg.
			record({ leg, ok: true, count: 0, notDue: true });
			reached.add(leg);
			return;
		}
		// A leg with a cheap "is there any work?" check (one query) asks it first. Idle,
		// it is not "deferred" — there was nothing to defer — so no line, no warning and
		// no state write; only a leg with work due can be deferred.
		// A leg the budget deferred LAST tick with work known is not asked again: its
		// due check would cost a query a tick for an answer already in hand, and under
		// a backlog those reads were a sixth of a Free tick. It goes straight to its
		// budget check; if it runs and the work has gone, it simply finds nothing.
		const knownDue = (state.deferrals[leg] ?? 0) > 0 && hooks.cheapDueCheck !== true;
		if (hooks.isDue !== undefined && !knownDue) {
			if (!budget.leg(WHOLE_TICK).canStart(1, 0)) {
				// Not even room to ask. The summary says "not reached" (`deferred`), but
				// quietly — no line, no streak — since nothing says there is work. It still
				// WAITED, which is what ages it to the head of a later tick.
				record({ leg, ok: true, count: hooks.extraCount?.() ?? 0, deferred: true });
				waited.add(leg);
				return;
			}
			let due: boolean;
			try {
				due = await budget.charge(leg, hooks.isDue);
			} catch (err) {
				if (isSweepQueryCeilingError(err)) {
					recordCeiling(leg, err, hooks.extraCount?.() ?? 0);
					return;
				}
				record(failedOutcome(leg, err));
				reached.add(leg);
				return;
			}
			if (!due) {
				record({ leg, ok: true, count: hooks.extraCount?.() ?? 0 });
				clearDeferral(leg);
				// A slow-cadence leg that found nothing waits out its cadence, as one
				// whose body found nothing does — never re-asked every minute.
				// This applies to ANY slow-cadence leg with an `isDue` hook, not only
				// `cod-auto-cancel` (the first to have one).
				if (maintenance) {
					state.lastRun[leg] = nowIso;
					stateChanged = true;
				}
				return;
			}
		}
		const costs = LEG_QUERY_COSTS[leg];
		// A malformed limit adds nothing here, so the leg STARTS and its use-case
		// refuses the limit loudly — rather than a NaN quietly deferring it forever.
		const entry = costs.entry - (hooks.prepaidEntry?.() ?? 0) + (hooks.extraEntry?.() ?? 0);
		// A share never shrinks a leg below ONE unit of its own work: on the Free
		// preset one order expiry is most of a share, and a share smaller than that
		// would refuse the leg on every tick, silently, forever.
		const legBudget = budget.leg(
			LEG_SHARES[leg] ?? WHOLE_TICK,
			entry + costs.unit,
			legReserveQueries(leg),
		);
		if (!legBudget.canStart(entry, costs.unit)) {
			record({ leg, ok: true, count: hooks.extraCount?.() ?? 0, deferred: true });
			deferredByBudget.push(leg);
			noteDeferral(leg);
			return;
		}
		// Units a body finished before a refusal it swallowed — still reported.
		let doneBeforeRefusal = 0;
		try {
			const result = await budget.charge(leg, () => body(legBudget));
			if (budget.wasRefused(leg)) {
				doneBeforeRefusal = result.count;
				throw new SweepQueryCeilingError(budget.ceiling(), leg);
			}
			const outcome = {
				leg,
				ok: true,
				...result,
				count: result.count + (hooks.extraCount?.() ?? 0),
			};
			record(outcome);
			if (outcome.deferred === true) {
				// Deferred by its own body, which passed work over: what it did do is still
				// logged (#668), and the streak ages it to the head of a later tick.
				if (outcome.count > 0) logOutcome(outcome);
				noteDeferral(leg, true);
				return;
			}
			clearDeferral(leg);
			logOutcome(outcome);
			// A scan cut short is NOT stamped: it resumes on the very next tick, from
			// its cursor, rather than waiting out another interval — unless what cut it
			// short is a rate limit of its own (`waitsCadence`).
			if (maintenance && (outcome.incomplete !== true || outcome.waitsCadence === true)) {
				state.lastRun[leg] = nowIso;
				stateChanged = true;
			}
		} catch (err) {
			if (isSweepQueryCeilingError(err)) {
				recordCeiling(
					leg,
					err,
					(hooks.interruptedCount?.() ?? doneBeforeRefusal) + (hooks.extraCount?.() ?? 0),
				);
				return;
			}
			// One label, one catch — a leg that throws must not starve the rest.
			record({ ...failedOutcome(leg, err), count: hooks.interruptedCount?.() ?? 0 });
			reached.add(leg);
			console.error(`[otta] cron sweep ${leg} FAILED:`, err);
			// A FAILED scan is stamped: retrying a broken full scan every minute would
			// multiply its cost and its error log by fifteen and fix nothing. It is
			// retried at its own cadence, and the failure above is loud every time.
			if (maintenance) {
				state.lastRun[leg] = nowIso;
				stateChanged = true;
			}
		}
	};

	/** The second pass's run: no due check (the first pass found work), the whole
	 *  of what is left as the cap, no deferral bookkeeping. */
	const runAgain = async (
		leg: SweepLeg,
		body: (budget: LegBudget) => Promise<Omit<SweepLegOutcome, "leg" | "ok" | "queries">>,
		hooks: LegHooks,
	): Promise<void> => {
		const costs = LEG_QUERY_COSTS[leg];
		const entry = costs.entry;
		const legBudget = budget.leg(WHOLE_TICK, entry + costs.unit, legReserveQueries(leg));
		if (!legBudget.canStart(entry, costs.unit)) return;
		let doneBeforeRefusal = 0;
		try {
			const result = await budget.charge(leg, () => body(legBudget));
			if (budget.wasRefused(leg)) {
				doneBeforeRefusal = result.count;
				throw new SweepQueryCeilingError(budget.ceiling(), leg);
			}
			const outcome = { leg, ok: true, ...result, count: result.count };
			record(outcome);
			logOutcome(outcome);
			if (
				MAINTENANCE_LEGS.includes(leg) &&
				(outcome.incomplete !== true || outcome.waitsCadence === true)
			) {
				state.lastRun[leg] = nowIso;
				stateChanged = true;
			}
		} catch (err) {
			if (isSweepQueryCeilingError(err)) {
				recordCeiling(leg, err, hooks.interruptedCount?.() ?? doneBeforeRefusal);
				return;
			}
			record({
				...failedOutcome(leg, err),
				count: (hooks.interruptedCount?.() ?? 0) + (hooks.extraCount?.() ?? 0),
			});
			console.error(`[otta] cron sweep ${leg} FAILED:`, err);
			// An unreadable bookmark waits out the cadence in either pass.
			if (MAINTENANCE_LEGS.includes(leg) && err instanceof BookmarkReadError) {
				state.lastRun[leg] = nowIso;
				stateChanged = true;
			}
		}
	};

	// ── the legs ──────────────────────────────────────────────────────────────

	// An injected sender (a suite) needs no provider. Otherwise the host's email
	// provider is `ctx.email` (ADR-0031): absent ⇒ `skipped`, nothing claimed, no
	// attempt spent. A sandboxed host always has `ctx.email` and says "no provider"
	// on a send instead: the dispatcher releases that row uncounted, the leg reports
	// `skipped` all the same (`onTransportUnavailable`), and the sender records the
	// answer, so the next ticks skip BEFORE claiming (`emailSendingAvailable`, one
	// kv read — the leg's entry cost) until the record lapses and one send retries.
	const injectedSender =
		options.emailSender !== undefined || options.emailSenderFactory !== undefined;
	const orderEmailsLeg = async (): Promise<void> => {
		await run(
			"order-emails",
			async (legBudget) => {
				if (!injectedSender && !(await emailSendingAvailable(ctx))) {
					return { count: 0, skipped: true };
				}
				const provider = outboxSender(ctx, options, legBudget);
				if (provider === undefined) return { count: 0, skipped: true };
				let unavailable = false;
				// A delivered email is RECORDED, whatever the ceiling says (QA3 N2).
				const emailSender: EmailSender = {
					async send(input) {
						await provider.send(input);
						budget.allowCommit(EMAIL_RECORD_CALLS);
					},
				};
				const batchLimit = batchLeft("order-emails", emailLimit);
				if (batchLimit === 0) return { count: 0 };
				assertSweepLimit(batchLimit);
				// Checked before each CLAIM, so a stop never strands a leased row; and only
				// when a send could still finish inside the leg (`MIN_SEND_MS` at least).
				const gate = legBudget.gate(MIN_SEND_MS, LEG_QUERY_COSTS["order-emails"].unit);
				// Counted from the store's own answer, so "more left" means a row was
				// actually claimed — an empty outbox is never "0 (more next tick)".
				let claimed = 0;
				const orderStore = countClaims(stores.orderStore, () => {
					claimed++;
				});
				// Rows the 72 h cap completed unsent: logged once per tick below (ADR-0031).
				const expired: OutboxEmail[] = [];
				const count = await dispatchOrderEmails(
					{
						orderStore,
						emailSender,
						customerStore: stores.customerStore,
						clock: stores.clock,
					},
					{
						batchLimit,
						shouldContinue: () => {
							budget.endCommit();
							return gate();
						},
						// Asked again just before the send: the claim and the order/customer
						// reads take time of their own. Too little left — time, or calls for
						// the rest of the unit INCLUDING marking it sent (QA3 N2: never send
						// what cannot be recorded) — and the row goes back untried, its
						// attempt not counted.
						canSend: () => {
							const ok =
								legBudget.remainingMs() >= MIN_SEND_MS &&
								budget.headroom() >= EMAIL_SEND_AND_RECORD_CALLS;
							if (!ok) legBudget.stopped = true;
							return ok;
						},
						onTransportUnavailable: () => {
							unavailable = true;
						},
						onExpired: (row) => {
							expired.push(row);
						},
						// Alertable: past ten timeouts a provider is not slow but not working,
						// and from here each timeout counts toward parking the row.
						onRepeatedTimeouts: (row) => {
							console.error(
								`[otta] cron sweep order-emails: the email provider has timed out ${String(row.timeouts)} times` +
									` on outbox row ${row.id} (order ${String(row.orderId)}); further timeouts now count as` +
									" failed attempts and the email will be parked — check the email provider",
							);
						},
					},
				);
				noteUnits("order-emails", claimed, legBudget);
				logExpiredEmails("cron sweep order-emails", expired);
				// The host has no email provider (sandboxed: learned from the send). The
				// row went back uncounted; report the configuration, not "sent 0".
				if (unavailable && count === 0) return { count: 0, skipped: true };
				// "More left": the budget stopped it with a claim still to try, or every
				// claim the batch allowed found a row. The second can also mean the outbox
				// emptied on exactly the last claim — reported `incomplete` then, harmlessly,
				// since the next tick finds nothing.
				return legResult(count, legBudget.stopped || claimed >= batchLimit);
			},
			{
				// One indexed read: is any outbox row due? The claim re-applies the same
				// predicate, so a "yes" here that a peer drains first costs one claim query.
				isDue: async () =>
					(
						await collectionOf<OrderDoc>(storage, ORDERS_COLLECTION).query({
							where: { emailDueAt: { lte: nowIso } },
							limit: 1,
						})
					).items.length > 0,
			},
		);
	};

	const expiredCartPageSize = Math.min(100, expiryLimit + 1);
	let expiredCartPage: { input?: string; size: number; result: QueryResult<CartDoc> } | undefined;
	let cartReleasesThisPass = 0;
	let clearedCartCursor: true | undefined;
	const resumeCartExpiry = (position: CartExpiryPosition | undefined): void => {
		const next = parseCartExpiryPosition(position);
		if (JSON.stringify(state.cartExpiryPosition) === JSON.stringify(next)) return;
		state.cartExpiryPosition = next;
		stateChanged = true;
	};

	const cartPagePrepaid = () =>
		expiredCartPage !== undefined &&
		expiredCartPage.input === state.cartExpiryPosition?.page &&
		expiredCartPage.size === expiredCartPageSize &&
		state.cartExpiryPosition?.direct !== true;
	const expireHoldsLeg = async (): Promise<void> =>
		await run(
			"expire-holds",
			async (legBudget) => {
				cartReleasesThisPass = 0;
				const limit = batchLeft("expire-holds", expiryLimit);
				if (limit === 0) return { count: 0 };
				const firstPage = cartPagePrepaid() ? expiredCartPage?.result : undefined;
				expiredCartPage = undefined;
				const settings = await stores.settingsStore.get();
				const unit = LEG_QUERY_COSTS["expire-holds"].unit;
				const canList = legBudget.gate();
				const untried = new Map<string, CartExpiryPosition>();
				let interruptedFlip: CartExpiryPosition | undefined;
				let attempts = 0;
				const scan: NonNullable<Parameters<typeof stores.cartStore.listExpired>[4]> = {
					position: state.cartExpiryPosition,
					pageSize: expiredCartPageSize,
					afterCandidate: untried,
					isRefusal: isSweepQueryCeilingError,
					clearedCursor: clearedCartCursor,
					canReadMore: (candidates) => {
						// Room is kept to flip every hold already found: a listing that spends it only
						// finds the same holds again next tick. Checked here as well because the
						// learned gate clamps its estimate to its starting room.
						const calls = 1 + candidates * unit;
						if (calls > Math.min(legBudget.remainingQueries(), budget.headroom())) {
							legBudget.stopped = true;
							return false;
						}
						return canList(calls);
					},
				};
				clearedCartCursor = undefined;
				try {
					const result = await expireHoldsBatch(
						{
							cartStore: stores.cartStore,
							inventoryStore: stores.inventory,
							clock: stores.clock,
							logger: CONSOLE_LOGGER,
							ttlMs: settings.holdTtlMinutes * 60_000,
						},
						now,
						{
							limit,
							shouldContinue: legBudget.gate(0, unit),
							listExpired: (at, cutoff, listing) =>
								stores.cartStore.listExpired(at, cutoff, listing, firstPage, scan),
							expireHold: async (id, at, cutoff) => {
								const position = untried.get(id);
								untried.delete(id);
								attempts++;
								try {
									const won = await stores.cartStore.expireHold(id, at, cutoff);
									if (won) cartReleasesThisPass++;
									return won;
								} catch (err) {
									if (isSweepQueryCeilingError(err)) interruptedFlip = position;
									throw err;
								}
							},
							shouldContinueListing: (calls = 1, candidates = 0) =>
								canList(calls + candidates * unit),
						},
					);
					return batchOutcome(result, undefined, scan.incomplete === true || legBudget.stopped);
				} finally {
					const rejected = scan.rejectedPage;
					const usable = (position: CartExpiryPosition) =>
						rejected === undefined ||
						(position.page !== rejected.input && position.suffix?.next !== rejected.input);
					let pending = interruptedFlip ?? [...untried.values()].find(usable);
					if (interruptedFlip?.suffix !== undefined && !usable(interruptedFlip)) {
						// Replay the interrupted entry and its remaining IDs, then wrap.
						pending = {
							...interruptedFlip,
							page: undefined,
							direct: true,
							suffix: { ids: interruptedFlip.suffix.ids, terminal: true },
						};
					}
					resumeCartExpiry(
						pending === undefined ? scan.position : { ...pending, after: undefined },
					);
					if (scan.error instanceof CartExpiryCursorError) reportCartCursorReset(scan.error);
					else if (scan.error !== undefined) {
						console.error(
							"[otta] cron sweep expire-holds could not read or mark a cart or entry:",
							scan.error,
						);
					}
					noteUnits("expire-holds", attempts, legBudget);
					if (attempts >= limit) stoppedByBudget.delete("expire-holds");
				}
			},
			{
				isDue: async () => {
					const position = state.cartExpiryPosition;
					if (position?.direct === true) return true;
					try {
						expiredCartPage = {
							input: position?.page,
							size: expiredCartPageSize,
							result: await stores.cartStore.readExpiryPage(
								nowIso,
								expiredCartPageSize,
								position?.page,
							),
						};
					} catch (err) {
						if (!(err instanceof CartExpiryCursorError)) throw err;
						reportCartCursorReset(err);
						clearedCartCursor = true;
						resumeCartExpiry(undefined);
						return true;
					}
					if (position?.suffix !== undefined || expiredCartPage.result.items.length > 0)
						return true;
					resumeCartExpiry(undefined);
					return false;
				},
				prepaidEntry: () => (cartPagePrepaid() ? 1 : 0),
				interruptedCount: () => cartReleasesThisPass,
			},
		);

	// The due check IS the leg's list, read once and handed to the domain: the lapsed
	// pending orders, oldest deadline first, LESS every order whose payment intent is
	// due for withdrawal and not yet withdrawn (QA3 N1 — the port's `excludeIntentDue`).
	// An order is never expired while the buyer could still pay it: `cancel-intents`
	// (first in every tick) withdraws the intent, and the expiry takes the order on
	// the same tick or a later one. `expiryLimit + 1`, so a longer backlog still reads
	// as not drained.
	//
	// The look is BOUNDED (issue #364): at most `EXPIRY_SCAN_ORDERS` lapsed orders are
	// read, listed or left out. Under a backlog of abandoned checkouts whose intents
	// are still due, filling the bite used to walk the whole backlog a small page at
	// a time — a dozen queries for 150 orders, charged to a check costed as one. An
	// order the look did not reach is not listed, so it is never expired unchecked;
	// it is read on a later tick, once `cancel-intents` has withdrawn the ones ahead.
	//
	// Orders still backing off after a failed flip (review round 3, B I4) are read
	// past: the look lists that many more and leaves them out, in the same query.
	const expiryBackoff = options.expiryBackoff ?? ORDER_EXPIRY_BACKOFF;
	/** Age out (and clamp) the kv record of failing orders; the record as kept. */
	const pruneExpiryFailures = (): Record<string, ExpiryFailure> => {
		const pruned = prunedExpiryFailures(state.expiryFailures, now.getTime());
		if (JSON.stringify(pruned) !== JSON.stringify(state.expiryFailures)) {
			state.expiryFailures = pruned;
			stateChanged = true;
		}
		return state.expiryFailures;
	};
	let expirable: Promise<readonly OrderId[]> | undefined;
	const expirableIds = (): Promise<readonly OrderId[]> =>
		(expirable ??= (async () => {
			expiryBackoff.setMaxEntries(expiryBackoffCap(expiryLimit));
			const waiting = new Set<string>(expiryBackoff.waiting(now.getTime()));
			// The kv record's failing orders wait too (#478): the in-memory
			// back-off is gone whenever the isolate is.
			pruneExpiryFailures();
			for (const [id, failure] of Object.entries(state.expiryFailures)) {
				if (expiryRetryAt(failure, now.getTime()) > now.getTime()) waiting.add(id);
			}
			const listed = await stores.orderStore.listExpirable(nowIso, {
				limit: expiryLimit + 1 + waiting.size,
				excludeIntentDue: true,
				scanLimit: Math.max(expiryLimit + 1 + waiting.size, EXPIRY_SCAN_ORDERS),
			});
			return waiting.size === 0 ? listed : listed.filter((id) => !waiting.has(id));
		})());
	/** Orders expired this tick, across both passes (the leg fails only on none). */
	let ordersExpiredThisTick = 0;
	/** Keep the kv record of failing orders in step with each flip (#478). */
	const noteExpiryOutcome = (id: OrderId, failed: boolean): void => {
		const before = state.expiryFailures[id];
		if (failed) {
			state.expiryFailures[id] = { n: (before?.n ?? 0) + 1, at: nowIso };
		} else if (before !== undefined) {
			delete state.expiryFailures[id];
		} else {
			return;
		}
		stateChanged = true;
	};
	const expireOrdersLeg = async (): Promise<void> =>
		await run(
			"expire-orders",
			async (legBudget) => {
				const limit = batchLeft("expire-orders", expiryLimit);
				if (limit === 0) return { count: 0 };
				// #621: a coupon release is begun only when all of it fits, and one that
				// outgrows that stops before its delete (#642, see `COUPON_RELEASE_CALLS`).
				// One skipped ends the batch.
				let releaseSkipped = false;
				const gate = legBudget.gate(0, LEG_QUERY_COSTS["expire-orders"].unit);
				const couponStore = wholeReleasesOnly(stores.couponStore, budget, () => {
					releaseSkipped = true;
					legBudget.stopped = true;
				});
				const result = await expireOrdersBatch(
					{
						orderStore: stores.orderStore,
						inventoryStore: stores.inventory,
						couponStore,
						clock: stores.clock,
						logger: CONSOLE_LOGGER,
					},
					now,
					{
						limit,
						shouldContinue: () => !releaseSkipped && gate(),
						due: await expirableIds(),
						backoff: expiryBackoff,
						// The tick's query ceiling ends the leg; it is not one order failing.
						stopsBatch: isSweepQueryCeilingError,
						onFlipOutcome: noteExpiryOutcome,
					},
				);
				ordersExpiredThisTick += result.count;
				const failing = pruneExpiryFailures();
				// #447: every order this call tried threw (each is logged and backing
				// off), and none expired this tick — not in this pass nor the first.
				// That is an outage, not an idle leg, so the LEG fails: its `ok: false`
				// row and FAILED line are what alerting watches. One failing order among
				// good ones does not fail it, nor does a second pass that met only
				// failing orders after the first made progress, and the back-off keeps a
				// poison order from failing every tick: while it waits it is read past.
				//
				// AT LEAST TWO FAILING ORDERS (#478, from #470). On a quiet store ONE
				// order that always fails would still fail the leg on each back-off
				// retry (5, 10, 20 minutes, then hourly): an alert that flaps for ever on
				// one order. So the leg fails only while at least
				// `EXPIRY_FAILING_ORDERS_TO_ALERT` different orders failed within the
				// last `EXPIRY_FAILURE_WINDOW_MS`. Counted from the kv record (#478
				// review), not from this call's attempts nor the in-memory back-off: the
				// Free bite tries ONE order a tick, so a per-call "two attempts" would
				// never alert there; "N failing ticks in a row" never builds up either,
				// because the ticks between retries skip the leg (every candidate is
				// waiting); and the back-off is lost with the isolate. A store with a
				// single pending order cannot tell an outage from a poison order; its
				// failure lines are still logged.
				if (
					result.allFailed === true &&
					ordersExpiredThisTick === 0 &&
					Object.keys(failing).length >= EXPIRY_FAILING_ORDERS_TO_ALERT
				) {
					throw new Error(
						"every order the leg tried failed to expire; each is backing off (see the " +
							"'expiring order' lines above)",
					);
				}
				return batchOutcome(
					result,
					(count) => noteUnits("expire-orders", count, legBudget),
					releaseSkipped,
				);
			},
			{ isDue: async () => (await expirableIds()).length > 0, cheapDueCheck: true },
		);

	// ── late-refunds: best-effort — except where a resume unit cannot fit behind the
	// money legs at all (the Workers Free preset: one unit, ~26 calls with its entry,
	// needs a tick nothing else has spent yet). There it LEADS (right after the
	// intent-cancel drain) one tick per maintenance interval when it has work, capped
	// at ONE unit, which is what lets a Free store make progress at all. On Paid it
	// never leads.
	// The due check IS the resume step's list (`lateRefundLimit` orders), read once
	// per tick and handed to the domain, so the leg never pays for its list twice.
	let lateRefundsDue: Promise<readonly OrderId[]> | undefined;
	const lateRefundsDueIds = (): Promise<readonly OrderId[]> =>
		(lateRefundsDue ??= stores.orderStore.listRefundRetriesDue(nowIso, lateRefundLimit));
	const lateRefundsAreDue = async (): Promise<boolean> => (await lateRefundsDueIds()).length > 0;
	let lateRefundsRan = false;
	let lateRefundsEscalated = 0;
	const lateRefundsLeg = async (leading = false): Promise<void> => {
		if (lateRefundsRan) return;
		lateRefundsRan = true;
		if (leading) {
			// Stamped when the lead is TRIED: one attempt per interval, admitted or not,
			// so a lead the tick cannot fit does not keep the money legs waiting.
			state.lastRun["late-refunds"] = nowIso;
			stateChanged = true;
		}
		const limit = leading ? 1 : lateRefundLimit;
		await run(
			"late-refunds",
			async (legBudget) => {
				// Resume late-payment refunds a transient provider failure left `reserved`
				// (`retryLatePaymentRefunds`), one gated UNIT per refund. A unit is admitted
				// only with room for a pre-flight, a WHOLE create and the writes after it;
				// the gateway is resolved from the COUNTED context, once, and only when a
				// unit needs it (see `lateRefundStripeOptions`). The domain re-drives the
				// SAME key, so a resume can never be a second refund.
				assertSweepLimit(limit);

				const gate = legBudget.gate(LATE_REFUND_MIN_UNIT_MS, LEG_QUERY_COSTS["late-refunds"].unit);
				const count = await retryLatePaymentRefunds(
					{
						orderStore: stores.orderStore,
						paymentEventStore: stores.paymentEventStore,
						clock: { now: () => now },
						logger: CONSOLE_LOGGER,
						gateways: sweepGateways(ctx, options, lateRefundStripeOptions(legBudget)),
					},
					{ limit, shouldContinue: () => gate(), due: await lateRefundsDueIds() },
				);
				return legResult(count, legBudget.stopped || count >= limit);
			},
			{ isDue: lateRefundsAreDue, extraCount: () => lateRefundsEscalated, cheapDueCheck: true },
		);
	};
	// IDLE_TICK_QUERIES was measured with every every-minute leg's due check; a
	// budget that cannot hold that plus one late-refund unit is one where that leg
	// can never run behind the others — so there, and only there, it leads.
	const lateRefundsMustLead =
		unitQueriesFor(queryBudget) <
		IDLE_TICK_QUERIES +
			1 +
			LEG_QUERY_COSTS["late-refunds"].entry +
			LEG_QUERY_COSTS["late-refunds"].unit +
			RESERVE_QUERIES;

	// The due check IS the leg's list, read once and handed to the domain.
	let intentCancelsDue: Promise<readonly OrderId[]> | undefined;
	const intentCancelsDueIds = (): Promise<readonly OrderId[]> =>
		(intentCancelsDue ??= stores.orderStore.listIntentCancelsDue(nowIso, intentCancelLimit));
	const cancelIntentsLeg = async (): Promise<void> =>
		await run(
			"cancel-intents",
			async (legBudget) => {
				// Late-payment PREVENTION, in its own leg — never inside `expire-orders`, so
				// a provider call is never made inside the expiry. The expiry still WAITS on
				// this leg for any order whose intent is due (QA3 N1), and since issue #364
				// its look is bounded (`EXPIRY_SCAN_ORDERS`): an order with no due intent
				// queued behind that many payable ones waits for this leg's throughput, so
				// provider latency can delay its stock release by a tick or more — and FIRST
				// in every tick: an intent due at its order's hold deadline is withdrawn
				// before the expiry (or anything else) can spend the tick, so a backlog of
				// lapsed orders never leaves one payable. Each unit admitted by the tick's
				// gate with room for one WHOLE cancel, the gateways resolved once (from the
				// counted context) and only when a unit needs them. A cancel is never
				// started with less than `INTENT_CANCEL_CALL_MS` left and is never clipped
				// below it — so a timeout is always the provider's, and the tick running out
				// costs no attempt. A transient failure is rescheduled by the domain and
				// retried by this leg on a later tick — nothing else retries it.
				const limit = batchLeft("cancel-intents", intentCancelLimit);
				if (limit === 0) return { count: 0 };
				assertSweepLimit(limit);
				const gate = legBudget.gate(INTENT_CANCEL_CALL_MS, LEG_QUERY_COSTS["cancel-intents"].unit);
				const count = await cancelDueIntents(
					{
						orderStore: stores.orderStore,
						clock: { now: () => now },
						logger: CONSOLE_LOGGER,
						// A withdrawal is RECORDED, whatever the ceiling says (QA3 N2).
						gateways: recordingCancels(
							sweepGateways(ctx, options, { requestTimeoutMs: INTENT_CANCEL_CALL_MS }),
							() => budget.allowCommit(CANCEL_RECORD_CALLS),
						),
					},
					{
						limit,
						shouldContinue: () => gate(),
						due: await intentCancelsDueIds(),
						canStartCancel: () => {
							budget.endCommit();
							// Time for a whole cancel, and calls for it AND its record.
							const ok =
								legBudget.remainingMs() >= INTENT_CANCEL_CALL_MS &&
								budget.headroom() >= CANCEL_CALL_AND_RECORD_CALLS;
							if (!ok) legBudget.stopped = true;
							return ok;
						},
					},
				);
				noteUnits("cancel-intents", count, legBudget);
				return legResult(count, legBudget.stopped || count >= limit);
			},
			{ isDue: async () => (await intentCancelsDueIds()).length > 0, cheapDueCheck: true },
		);

	const holdIntentsLeg = async (): Promise<void> =>
		await run(
			"hold-intents",
			async (legBudget) => await completeHoldIntents(storage, stores, nowIso, options, legBudget),
			{
				// One indexed read: does any order owe hold work? (`holdsPendingAt` goes
				// null as the work completes, so this narrows by itself.)
				isDue: async () =>
					(
						await collectionOf<OrderDoc>(storage, ORDERS_COLLECTION).query({
							where: { holdsPendingAt: { lte: nowIso } },
							limit: 1,
						})
					).items.length > 0,
			},
		);

	/** The COD auto-cancel window (ADR-0044), read once per tick through the counted
	 *  context — by the leg's due check, or by its body when the check was skipped. */
	let codWindow: Promise<number> | undefined;
	const codAutoCancelDays = (): Promise<number> => (codWindow ??= readCodAutoCancelDays(ctx));

	/** `product-orphans`' tombstones this tick, across both passes (the cap's count). */
	const orphanTombstones = { count: 0 };
	const runners: Record<SweepLeg, () => Promise<void>> = {
		"cancel-intents": cancelIntentsLeg,
		"expire-orders": expireOrdersLeg,
		"hold-intents": holdIntentsLeg,
		"expire-holds": expireHoldsLeg,
		"order-emails": orderEmailsLeg,
		"late-refunds": () => lateRefundsLeg(),
		// ADR-0044 §6: unpaid `awaiting_payment` COD orders older than the merchant's
		// window, cancelled (stock back on sale, the cancelled email) with their coupon
		// use freed. The window is read through the counted context; 0 (or a failed
		// read) is off. Never a `shipped_awaiting_payment` order: the goods are out.
		"cod-auto-cancel": async () =>
			await run(
				"cod-auto-cancel",
				async (legBudget) => {
					const maxAgeDays = await codAutoCancelDays();
					if (maxAgeDays <= 0) return { count: 0 };
					// The coupon release is begun only when all of it fits, like an expiry's
					// (#621), so it is never cut half-way — and it comes BEFORE the cancel
					// (ADR-0044 §6, review round 2 M2). A release the tick cannot afford
					// therefore FAILS rather than skips: the domain leaves that order
					// uncancelled and listed, and a later tick frees the use and cancels it.
					// (Skipped AFTER a cancel, the use would be stranded: coupon-orphans
					// judges a redemption once.) One deferred ends the batch.
					//
					// "Fits" counts the cancel that follows the release, too
					// (`COD_AUTO_CANCEL_AFTER_RELEASE_CALLS`): the cancel runs outside the
					// commit window, so a release begun with room for itself alone left the
					// cancel to overrun the tick's ceiling. Only what is still to come is
					// reserved, so a Workers Free tick can afford a coupon order; a tick that
					// cannot walks past it (the domain's cursor) rather than blocking the
					// orders behind it, and a later pass comes back to it.
					let releaseSkipped = false;
					const wholeOnly = wholeReleasesOnly(
						stores.couponStore,
						budget,
						() => {
							releaseSkipped = true;
							legBudget.stopped = true;
						},
						// Only an order WITH a coupon: a coupon-less order's release finds
						// nothing, and that is already inside its unit (`COD_AUTO_CANCEL_UNIT`).
						(order) =>
							order.totals?.appliedCouponCode != null ? COD_AUTO_CANCEL_AFTER_RELEASE_CALLS : 0,
					);
					const couponStore = {
						async releaseByOrder(order: Parameters<typeof wholeOnly.releaseByOrder>[0]) {
							const released = await wholeOnly.releaseByOrder(order);
							if (releaseSkipped) {
								// A deferral, not a fault: the domain logs it at info (R3-4).
								throw new CouponReleaseDeferredError(
									"coupon release deferred to a later tick (the tick's query budget)",
								);
							}
							return released;
						},
					};
					const gate = legBudget.gate(0, LEG_QUERY_COSTS["cod-auto-cancel"].unit);
					const from = state.codAutoCancelCursor;
					const result = await cancelUnpaidOfflineOrders(
						{
							orderStore: stores.orderStore,
							couponStore,
							clock: { now: () => now },
							logger: CONSOLE_LOGGER,
						},
						{
							maxAgeDays,
							limit: batchLeft("cod-auto-cancel", COD_AUTO_CANCEL_BATCH),
							shouldContinue: () => !releaseSkipped && gate(),
							...(from !== undefined
								? { after: { createdAt: from.createdAt, orderId: toOrderId(from.orderId) } }
								: {}),
						},
					);
					// The walk's place, kept in the cadence state (written once at the tick's
					// end), so the next run starts past what this one judged.
					const next = result.cursor ?? undefined;
					if (next?.createdAt !== from?.createdAt || next?.orderId !== from?.orderId) {
						if (next === undefined) delete state.codAutoCancelCursor;
						else state.codAutoCancelCursor = { createdAt: next.createdAt, orderId: next.orderId };
						stateChanged = true;
					}
					return batchOutcome(
						{ count: result.cancelled, drained: result.drained },
						(count) => noteUnits("cod-auto-cancel", count + result.skipped, legBudget),
						releaseSkipped || legBudget.stopped,
					);
				},
				// Is anything past the window? The window's read and ONE listed order —
				// so an idle run (every store with COD off, or nothing stale) is two calls
				// on the slow cadence, and is never "deferred" for want of a unit's room.
				{
					isDue: async () => {
						const days = await codAutoCancelDays();
						if (days <= 0) return false;
						const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
						return (await stores.orderStore.listAwaitingPaymentBefore(cutoff, 1)).length > 0;
					},
				},
			),
		"prune-challenges": async () =>
			await run("prune-challenges", async (legBudget) => {
				// Bounded: the prune deletes one row per call, and a pile of expired
				// sign-in challenges must not spend a whole tick (QA2 M2) — a check before
				// each delete, the rest next tick.
				const gate = legBudget.gate(0, 1);
				const count = await stores.credentialVerifier.pruneChallenges(nowIso, {
					shouldContinue: () => gate(),
				});
				return legResult(count, legBudget.stopped);
			}),
		"sku-transfers": async () =>
			await run(
				"sku-transfers",
				async (legBudget) => await sweepSkuTransfers(storage, stores, cursors, options, legBudget),
			),
		"order-sku-index": async () =>
			await run(
				"order-sku-index",
				async (legBudget) =>
					await healOrderSkuIndex(storage, stores, now, cursors, options, legBudget, {
						read: () => state.skuIndexPart,
						keep: (part) => {
							state.skuIndexPart = part;
							stateChanged = true;
						},
					}),
			),
		"reporting-heal": async () =>
			await run(
				"reporting-heal",
				async (legBudget) =>
					await healReportingRollups(
						storage,
						stores,
						now,
						cursors,
						options,
						legBudget,
						queryBudget,
						indexBuildHold,
					),
			),
		"coupon-orphans": async () =>
			await run(
				"coupon-orphans",
				async (legBudget) =>
					await releaseOrphanedRedemptions(storage, stores, now, cursors, options, legBudget, {
						read: () => state.couponsSetAside,
						keep: (next) => {
							if (JSON.stringify(next) === JSON.stringify(state.couponsSetAside)) return;
							state.couponsSetAside = next;
							stateChanged = true;
						},
					}),
				{
					extraEntry: () =>
						state.couponsSetAside?.rows.some(
							(row) => row.retryAt === undefined || row.retryAt <= nowIso,
						)
							? 2
							: 0,
				},
			),
		"coupon-recount": async () =>
			await run(
				"coupon-recount",
				async (legBudget) => await recountCouponUses(storage, stores, now, cursors, legBudget),
			),
		"stranded-holds": async () =>
			await run("stranded-holds", async (legBudget) => {
				const result = await releaseStrandedHolds(
					storage,
					stores,
					nowIso,
					cursors,
					options,
					legBudget,
					// The cursor write that records a run's place, even one the ceiling stopped.
					() => budget.allowCommit(1),
				);
				// Stopped by its share with skus left: a candidate for the second pass.
				if (legBudget.stopped) stoppedByBudget.add("stranded-holds");
				return result;
			}),
		"prune-carts": async () =>
			await run("prune-carts", async (legBudget) => {
				const result = await pruneAbandonedCarts(
					storage,
					now,
					cursors,
					options,
					legBudget,
					// The cursor write that records a run's place, even one the ceiling stopped.
					() => budget.allowCommit(1),
					indexBuildHold ? 0 : abandonedCartsDailyCap(queryBudget),
				);
				// Stopped by its share with carts left: a candidate for the second pass.
				if (legBudget.stopped) stoppedByBudget.add("prune-carts");
				return result;
			}),
		"product-orphans": async () => {
			// The host hands `ctx.content` over only under `content:read`, and the
			// workerd mirror's production entry has no CMS at all. Without it there is
			// nothing to judge a row against — and a row must never be judged gone for
			// want of a reader — so the leg says it is not wired, BEFORE any budget
			// check (it costs nothing, so it is never "deferred"), and is stamped like
			// any scan so it reads `notDue` until its next cadence.
			const content = ctx.content;
			if (content === undefined) {
				if (secondPass) return;
				if (!isDue(state.lastRun["product-orphans"], now)) {
					record({ leg: "product-orphans", ok: true, count: 0, notDue: true });
				} else {
					const outcome = { leg: "product-orphans" as const, ok: true, count: 0, skipped: true };
					record(outcome);
					logOutcome(outcome);
					state.lastRun["product-orphans"] = nowIso;
					stateChanged = true;
				}
				reached.add("product-orphans");
				return;
			}
			await run("product-orphans", async (legBudget) => {
				const result = await softDeleteOrphanedProducts(
					storage,
					stores,
					content,
					now,
					cursors,
					options,
					legBudget,
					// The tombstone cap is per TICK: the second pass shares this counter.
					orphanTombstones,
				);
				// Stopped by its share with rows left: a candidate for the second pass,
				// which hands it whatever the tick has left once every leg has had a turn.
				if (legBudget.stopped) stoppedByBudget.add("product-orphans");
				return result;
			});
		},
		"product-reconcile": async () => {
			// Like `product-orphans`: without `ctx.content` there is no published content
			// to reconcile against, and a row is never judged for want of a reader.
			const content = ctx.content;
			if (content === undefined) {
				if (secondPass) return;
				if (!isDue(state.lastRun["product-reconcile"], now)) {
					record({ leg: "product-reconcile", ok: true, count: 0, notDue: true });
				} else {
					const outcome = { leg: "product-reconcile" as const, ok: true, count: 0, skipped: true };
					record(outcome);
					logOutcome(outcome);
					state.lastRun["product-reconcile"] = nowIso;
					stateChanged = true;
				}
				reached.add("product-reconcile");
				return;
			}
			await run("product-reconcile", async (legBudget) => {
				const result = await reconcileProductCommerce(
					ctx,
					reconcileRows(storage),
					content,
					cursors,
					legBudget,
					{
						now,
						passIntervalMs: reconcilePassIntervalMs(queryBudget),
						dailyRepairCap: indexBuildHold ? 0 : reconcileRepairsDailyCap(queryBudget),
					},
				);
				if (legBudget.stopped) stoppedByBudget.add("product-reconcile");
				return result;
			});
		},
	};

	/** Every leg's one way in: a slow-cadence leg waits while the state that says
	 *  whether it is due cannot be read. */
	const runLeg = async (leg: SweepLeg): Promise<void> => {
		if (stateReadable || !MAINTENANCE_LEGS.includes(leg)) {
			await runners[leg]();
			return;
		}
		if (!secondPass) record({ leg, ok: true, count: 0, deferred: true });
	};

	// ── the order ─────────────────────────────────────────────────────────────
	//
	// `cancel-intents` first (late-payment prevention: an intent due at its order's
	// deadline is withdrawn before anything else can spend the tick) — except in the
	// one tick per interval a Free store's late-refund resume leads (below). Then any
	// leg that has WAITED `AGING_TICKS` ticks in a row with work — longest wait first —
	// so no leg is starved however busy the others are. Then the rest in
	// `LEG_PRIORITY`: the money legs ahead of the customer-facing outbox, and both
	// ahead of housekeeping.
	// When late-refund work is due, the head of the tick does ONE of two things:
	//  - where a unit cannot fit behind the others (the Workers Free preset), once
	//    per maintenance interval, the leg LEADS with one unit — AHEAD of even
	//    `cancel-intents`: a resume is about 25 calls and needs a tick nothing else
	//    has touched, and the money it returns has already been taken. That tick's
	//    intent cancels and expiries wait one minute together, so no order expires
	//    with its intent still live. (Its resume step gives a refund past the ~3-day
	//    limit up itself, without a provider call.)
	//  - otherwise the give-up ESCALATION runs, right after `cancel-intents` — no
	//    provider call, its own age-ranked list and a few calls — so a refund the
	//    resume step cannot afford is still handed to a human within a tick of passing
	//    the limit, instead of "retrying" forever.
	// The due check is one query, so an idle tick pays exactly that.
	const lateRefundsDueNow = budget.leg(WHOLE_TICK).canStart(1, 0)
		? await budget.charge("late-refunds", lateRefundsAreDue).catch(() => false)
		: false;
	const leadsThisTick =
		stateReadable &&
		lateRefundsDueNow &&
		lateRefundsMustLead &&
		isDue(state.lastRun["late-refunds"], now);
	if (leadsThisTick) await lateRefundsLeg(true);

	// The starvation guard (`STARVING_TICKS`): a leg passed over that long goes ahead
	// of even the intent cancels, once, so a unit too big to run behind a cancel still
	// runs while cancels keep coming. Not in a tick a late refund leads.
	const starving = leadsThisTick ? undefined : starvingLeg(state.waits);
	if (starving !== undefined) await runLeg(starving);

	await runLeg("cancel-intents");

	if (lateRefundsDueNow && !leadsThisTick) {
		const escalation = budget.leg(WHOLE_TICK, 1 + LATE_REFUND_ESCALATION_UNIT);
		if (escalation.canStart(1, LATE_REFUND_ESCALATION_UNIT)) {
			try {
				lateRefundsEscalated = await budget.charge("late-refunds", () =>
					escalateStaleLateRefunds(
						{ orderStore: stores.orderStore, clock: { now: () => now } },
						{ shouldContinue: escalation.gate(0, LATE_REFUND_ESCALATION_UNIT) },
					),
				);
			} catch (err) {
				console.error("[otta] cron sweep late-refunds escalation FAILED:", err);
			}
		}
	}

	const order = tickOrder(state.waits);
	let maintenanceLead: SweepLeg | undefined;
	for (const leg of order) {
		if (leg === "cancel-intents" || leg === starving || leg === maintenanceLead) continue;
		if (leg === "expire-holds" && stateReadable && !leadsThisTick && urgentLegsDrained(legs)) {
			maintenanceLead = nextMaintenanceLead(state, now, budget.leg(WHOLE_TICK));
			if (maintenanceLead !== undefined) {
				await runLeg(maintenanceLead);
				state.lastMaintenanceLead = nowIso;
				stateChanged = true;
			}
		}
		await runLeg(leg);
	}

	// THE SECOND PASS. A share is a cap, not a reservation — but a cap alone wastes
	// what the legs after a capped leg did not need: a Free tick with only an expiry
	// backlog would stop at one order with half its budget unspent. So a leg that
	// stopped with work left (and not at the ceiling) goes again, in the same order,
	// on whatever the tick has left — the money legs first. Its due list is read
	// again, since the first pass consumed the one it had.
	expirable = undefined;
	intentCancelsDue = undefined;
	secondPass = true;
	for (const leg of ["cancel-intents" as const, ...order.filter((x) => x !== "cancel-intents")]) {
		const first = legs.find((entry) => entry.leg === leg);
		if (first === undefined || first.ok !== true || first.incomplete !== true) continue;
		// Only a leg its SHARE stopped: one that used its whole per-tick batch is done
		// for this tick, and one the ceiling stopped has nothing left to spend.
		if (!stoppedByBudget.has(leg) || stoppedAtCeiling.includes(leg)) continue;
		if (leg === "late-refunds") continue;
		stoppedByBudget.delete(leg);
		await runLeg(leg);
	}
	secondPass = false;

	// ── after the legs ────────────────────────────────────────────────────────

	// The aging record: a leg that waited (deferred, or not reached) adds a tick; a
	// leg that ran, or found nothing to do, starts again from zero.
	for (const leg of SWEEP_LEGS) {
		const before = state.waits[leg] ?? 0;
		if (waited.has(leg) && !reached.has(leg)) {
			state.waits[leg] = before + 1;
			stateChanged = true;
		} else if (reached.has(leg) && before > 0) {
			delete state.waits[leg];
			stateChanged = true;
		}
	}

	budget.finishLegs();
	if (stateReadable && stateChanged) {
		await cursors.write(STATE_CURSOR, JSON.stringify({ ...state, savedAt: nowIso }));
	}
	// After the state write, so the line's total is the tick's whole spend.
	logTick(budget, legs, deferredByBudget, stoppedAtCeiling);

	const listed = (leg: SweepLeg): number => SWEEP_LEGS.indexOf(leg);
	const reported = legs
		.map((entry) => ({ ...entry, queries: budget.queriesFor(entry.leg) }))
		.toSorted((x, y) => listed(x.leg) - listed(y.leg));
	return {
		task,
		scheduledAt: nowIso,
		legs: reported,
		budget: {
			timeMs: budget.limits.ms,
			queries: budget.limits.queries,
			expiryBatch: expiryLimit,
			emailBatch: emailLimit,
			queriesUsed: budget.queriesUsed(),
			overheadQueries: budget.overheadQueries(),
		},
	};
}

/** A leg that threw: its own row, never a rejected tick. */
function failedOutcome(leg: SweepLeg, err: unknown): Omit<SweepLegOutcome, "queries"> {
	return { leg, ok: false, count: 0, error: err instanceof Error ? err.message : String(err) };
}

/**
 * This tick's leg order (after `cancel-intents`, which always runs first): every leg
 * that has waited at least `AGING_TICKS` ticks in a row, longest wait first (ties:
 * the lower-priority leg first), then the rest in `LEG_PRIORITY` — with an
 * `AGED_WITHIN_HOUSEKEEPING` leg that has waited as long moved to the front of the
 * housekeeping (`HOUSEKEEPING_FROM`), not of the tick.
 *
 * THE FAIRNESS RULE (QA2 M2). Priority alone starves: on the Workers Free preset
 * under a backlog the first leg or two spend the tick, and QA saw `coupon-orphans`
 * deferred 180 ticks in a row, `sku-transfers` 175, `hold-intents` 145 — a paid
 * order's stock commit two hours late. Aging bounds that: a leg passed over for
 * `AGING_TICKS` ticks goes to the head of the next one, where its share always holds
 * one unit of its work. With every leg backlogged at once the aged legs take turns
 * at the head, so each still runs within a bounded number of ticks (the backlog
 * suite pins it).
 */
export function tickOrder(waits: Partial<Record<SweepLeg, number>>): SweepLeg[] {
	const rank = (leg: SweepLeg): number => LEG_PRIORITY.indexOf(leg);
	// Equal waits: the LOWER-priority leg first — the higher one runs right after it
	// anyway in the ordinary order, and it is the lower one that keeps losing.
	// A leg never put ahead of the cancels (`NEVER_AHEAD_OF_CANCELS`) is aged too, but
	// BEHIND every other aged leg: it has no customer waiting on it, and its unit is
	// most of a Free tick, so it takes the head only when nothing else has aged.
	const lastAmongAged = (leg: SweepLeg): number => (NEVER_AHEAD_OF_CANCELS.includes(leg) ? 1 : 0);
	const aged = LEG_PRIORITY.filter(
		(leg) => !UNPROMOTED_LEGS.includes(leg) && (waits[leg] ?? 0) >= AGING_TICKS,
	).toSorted(
		(x, y) =>
			lastAmongAged(x) - lastAmongAged(y) || (waits[y] ?? 0) - (waits[x] ?? 0) || rank(y) - rank(x),
	);
	// An unpromoted leg that may still age within the housekeeping (#694) goes right
	// before the first housekeeping leg — behind every leg a customer waits on.
	const agedHousekeeping = AGED_WITHIN_HOUSEKEEPING.filter(
		(leg) => (waits[leg] ?? 0) >= AGING_TICKS,
	).toSorted((x, y) => (waits[y] ?? 0) - (waits[x] ?? 0) || rank(y) - rank(x));
	const rest = LEG_PRIORITY.filter((leg) => !aged.includes(leg) && !agedHousekeeping.includes(leg));
	const at = rest.findIndex((leg) => rank(leg) >= rank(HOUSEKEEPING_FROM));
	const head = at === -1 ? rest.length : at;
	return [...aged, ...rest.slice(0, head), ...agedHousekeeping, ...rest.slice(head)];
}

/**
 * A persistent cart scan can consume its allowance without releasing stock.
 * Give the longest-waiting due maintenance scan an occasional turn before cart
 * expiry once the earlier urgent legs drain. The cart starvation guard still
 * takes precedence, and the intervening minutes use the ordinary order.
 */
const MAINTENANCE_LEADS = ["product-reconcile", "product-orphans", "prune-carts"] as const;
const MAINTENANCE_LEAD_INTERVAL_MS = 4 * 60_000;

/** A saved cart position this old, with the state not saved again since, is dropped. */
const EXPIRY_POSITION_MAX_AGE_MS = 5 * 60_000;

/**
 * Whether the state was saved less than `EXPIRY_POSITION_MAX_AGE_MS` from `now`. A
 * stamp a little ahead (another isolate's clock, a minute replayed) is as good as one
 * behind. One further ahead is not: while saves fail it would keep the position trusted
 * until the clock caught up. No stamp, or one that is not a date, is never fresh.
 */
function expiryPositionIsFresh(savedAt: string | undefined, now: Date): boolean {
	return Math.abs(now.getTime() - Date.parse(savedAt ?? "")) < EXPIRY_POSITION_MAX_AGE_MS;
}

function urgentLegsDrained(legs: readonly Omit<SweepLegOutcome, "queries">[]): boolean {
	return (["cancel-intents", "expire-orders", "order-emails", "hold-intents"] as const).every(
		(leg) =>
			legs.some(
				(entry) => entry.leg === leg && entry.deferred !== true && entry.incomplete !== true,
			),
	);
}

function nextMaintenanceLead(
	state: SweepState,
	now: Date,
	budget: LegBudget,
): SweepLeg | undefined {
	const last = Date.parse(state.lastMaintenanceLead ?? "");
	const elapsed = now.getTime() - last;
	if (elapsed >= 0 && elapsed < MAINTENANCE_LEAD_INTERVAL_MS) return undefined;
	return MAINTENANCE_LEADS.filter(
		(leg) =>
			(state.waits[leg] ?? 0) >= STARVING_TICKS &&
			isDue(state.lastRun[leg], now) &&
			budget.canStart(legStartCalls(leg), 0),
	).toSorted((a, b) => (state.waits[b] ?? 0) - (state.waits[a] ?? 0))[0];
}

/** The leg the starvation guard puts ahead of `cancel-intents` this tick, if any:
 *  the longest wait at or past `STARVING_TICKS` (ties: the lower-priority leg).
 *  `late-refunds` is excluded — it has its own lead — and so are `UNPROMOTED_LEGS`. */
export function starvingLeg(waits: Partial<Record<SweepLeg, number>>): SweepLeg | undefined {
	const rank = (leg: SweepLeg): number => LEG_PRIORITY.indexOf(leg);
	return LEG_PRIORITY.filter(
		(leg) =>
			leg !== "cancel-intents" &&
			leg !== "late-refunds" &&
			!NEVER_AHEAD_OF_CANCELS.includes(leg) &&
			!UNPROMOTED_LEGS.includes(leg) &&
			(waits[leg] ?? 0) >= STARVING_TICKS,
	).toSorted((x, y) => (waits[y] ?? 0) - (waits[x] ?? 0) || rank(y) - rank(x))[0];
}

/**
 * The tick's one summary line, when it did anything worth reading: what it spent,
 * by leg (and the tick's own reads, as `overhead`), and what it left for the next tick. An idle
 * tick — every leg found nothing — is silent.
 */
function logTick(
	budget: TickBudget,
	legs: readonly Omit<SweepLegOutcome, "queries">[],
	deferred: readonly SweepLeg[],
	stoppedAtCeiling: readonly SweepLeg[],
): void {
	const busy = legs.some(
		(entry) =>
			entry.count > 0 ||
			// A leg waiting out a daily cap it already logged is not news (`logOutcome`),
			// nor a lap paging the catalogue (`quiet`, #694).
			(entry.incomplete === true && entry.waitsCadence !== true && entry.quiet !== true) ||
			entry.ok === false,
	);
	if (!busy && deferred.length === 0 && stoppedAtCeiling.length === 0) return;
	const spent = SWEEP_LEGS.filter((leg) => budget.queriesFor(leg) > 0).map(
		(leg) => `${leg} ${String(budget.queriesFor(leg))}`,
	);
	spent.push(`overhead ${String(budget.overheadQueries())}`);
	console.log(
		`[otta] cron sweep used ${String(budget.queriesUsed())} of ${String(budget.limits.queries)} queries` +
			` (${String(budget.elapsedMs())}ms of ${String(budget.limits.ms)}ms): ${spent.join(", ")}` +
			(deferred.length > 0 ? `; deferred to the next tick: ${deferred.join(", ")}` : "") +
			(stoppedAtCeiling.length > 0
				? `; stopped at the ceiling: ${stoppedAtCeiling.join(", ")}`
				: ""),
	);
}

/** What `wholeReleasesOnly` reads off the order a release is for. */
interface ReleasedOrder {
	readonly customerId?: string | null;
	readonly totals?: { readonly appliedCouponCode?: string | null };
}

/**
 * `store` with `releaseByOrder` guarded as `COUPON_RELEASE_CALLS` describes: skipped
 * (answering 0, no call made, `onSkip` told) when the tick cannot afford the order's
 * release — and the `thenCalls(order)` the caller makes AFTER it, outside the window
 * (the COD auto-cancel releases first and cancels after) — and otherwise run inside
 * the commit window, closed again when it returns. One the ceiling stops part-way is
 * skipped too: it stopped before a delete (#642), so what it did not free is still
 * there for a later release (`COUPON_RELEASE_CALLS` names the one exception, on
 * Postgres). Every other member is the store's own.
 */
function wholeReleasesOnly<S extends object>(
	store: S,
	budget: TickBudget,
	onSkip: () => void,
	thenCalls: (order: ReleasedOrder) => number = () => 0,
): S {
	return new Proxy(store, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			if (prop === "releaseByOrder") {
				return async (order: ReleasedOrder, ...rest: unknown[]) => {
					const needed =
						(order.customerId === null ? GUEST_COUPON_RELEASE_CALLS : COUPON_RELEASE_CALLS) +
						thenCalls(order);
					if (budget.headroom() < needed) {
						onSkip();
						return 0;
					}
					budget.allowCommit(MAX_COMMIT_WINDOW);
					try {
						return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, [
							order,
							...rest,
						]);
					} catch (err) {
						if (!isSweepQueryCeilingError(err)) throw err;
						onSkip();
						return 0;
					} finally {
						budget.endCommit();
					}
				};
			}
			return (value as (...a: unknown[]) => unknown).bind(target);
		},
	});
}

/**
 * The order store, counting each `claimNextEmail` that came back with a row. A
 * delegating object rather than a proxy: the store's `#private` fields need their
 * own receiver.
 */
function countClaims<S extends object>(store: S, onClaim: () => void): S {
	return new Proxy(store, {
		get(target, prop) {
			const value: unknown = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			if (prop === "claimNextEmail") {
				return async (...args: unknown[]) => {
					const row: unknown = await (value as (...a: unknown[]) => Promise<unknown>).apply(
						target,
						args,
					);
					if (row !== null && row !== undefined) onClaim();
					return row;
				};
			}
			return (value as (...a: unknown[]) => unknown).bind(target);
		},
	});
}

// ── budget, cadence & logging ───────────────────────────────────────────────

/**
 * The context the tick runs on: the host's, with every storage, kv and egress
 * call counted against the query budget first. Every one but egress is timed too: the
 * budget prices a storage unit at what storage costs, never at a provider's wait. Built
 * on the host context as a PROTOTYPE so every other member (`cron`, and whatever a
 * future host adds) reads through unchanged.
 */
function countingContext(ctx: PluginContext, budget: TickBudget): PluginContext {
	const counted = <T extends object>(target: T, timed = true): T =>
		new Proxy(target, {
			get(inner, prop, receiver) {
				// The storage guard's repair walk reads past the meter (review A2): the
				// budget is D1's per-invocation cap, the walk only runs after a Postgres
				// error, and it is bounded by its own page budget. Charged here, a bad
				// row deep in a collection cut the walk off every tick, from page 0.
				if (prop === UNMETERED_COLLECTION) return inner;
				const value: unknown = Reflect.get(inner, prop, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					budget.countQuery();
					const call = () => (value as (...a: unknown[]) => unknown).apply(inner, args);
					return timed ? budget.timeStoreCall(call) : call();
				};
			},
		});
	const storage =
		ctx.storage === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(ctx.storage).map(([name, collection]) => [name, counted(collection)]),
				);
	// A CMS call is several host queries, not one, and is charged as such: a `list`
	// at its worst before it is made, a `get` as a miss before it is made and the rest
	// of a hit after a document comes back (`CONTENT_READ_QUERIES`) — so a confirming
	// re-read of a missing row costs what it really costs.
	const reader = ctx.content;
	const charge = (queries: number): void => {
		for (let i = 0; i < queries; i++) budget.countQuery();
	};
	const content: ContentReadAccess | undefined =
		reader === undefined
			? undefined
			: {
					async get(collection, id) {
						charge(CONTENT_MISS_QUERIES);
						const doc = await budget.timeStoreCall(
							() => reader.get(collection, id),
							CONTENT_READ_QUERIES,
						);
						if (doc !== null) charge(CONTENT_READ_QUERIES - CONTENT_MISS_QUERIES);
						return doc;
					},
					list(collection, listOptions) {
						charge(CONTENT_LIST_QUERIES);
						return budget.timeStoreCall(
							() => reader.list(collection, listOptions),
							CONTENT_LIST_QUERIES,
						);
					},
				};
	return Object.assign(Object.create(ctx) as PluginContext, {
		kv: counted(ctx.kv),
		http: counted(ctx.http, false),
		...(storage === undefined ? {} : { storage }),
		...(content === undefined ? {} : { content }),
	});
}

/**
 * The payment gateways for a provider-facing leg, as the LAZY thunk the domain
 * calls per unit of work — and only once it has found some, so a quiet tick reads
 * no secrets. An injected map or thunk wins (suites). Otherwise the deployment's
 * own, resolved ONCE per leg from the COUNTED context (the secret kv reads and
 * every Stripe subrequest count against the tick's query budget), with each Stripe
 * call bounded, AT THE CALL, by `min(callCapMs, what the leg has left)`.
 */
function sweepGateways(
	ctx: PluginContext,
	options: CommerceSweepOptions,
	stripeOptions: StripeGatewayOptions,
): () => Promise<PaymentGateways> {
	let resolved: Promise<PaymentGateways> | undefined;
	return async () => {
		const injected = options.gateways;
		if (typeof injected === "function") return injected();
		if (injected !== undefined) return injected;
		// ADR-0044: no COD — the legs withdraw intents and refund late payments,
		// and a cash-on-delivery order has neither.
		resolved ??= resolvePaymentGateways(ctx, { ...stripeOptions, cashOnDelivery: "never" });
		return resolved;
	};
}

/** The gateways, each `cancelIntent` followed by `afterCall` once it has returned —
 *  what opens the commit window for the withdrawal's record. */
function recordingCancels(
	gateways: () => Promise<PaymentGateways>,
	afterCall: () => void,
): () => Promise<PaymentGateways> {
	return async () => {
		const resolved = await gateways();
		const wrapped: PaymentGateways = {};
		for (const [method, gateway] of Object.entries(resolved)) {
			if (gateway === undefined) continue;
			wrapped[method as keyof PaymentGateways] = {
				...gateway,
				id: gateway.id,
				refundable: gateway.refundable,
				createIntent: (input) => gateway.createIntent(input),
				verifyConfirmation: (raw) => gateway.verifyConfirmation(raw),
				refund: (input) => gateway.refund(input),
				async cancelIntent(input) {
					const result = await gateway.cancelIntent(input);
					afterCall();
					return result;
				},
			};
		}
		return wrapped;
	};
}

/**
 * The outbox's sender, or `undefined` when this deployment has none.
 *
 * Built LAZILY, on the first send: building reads two kv values (the store name,
 * the sign-in page), and an empty outbox — the usual minute — should not pay them.
 * The per-send timeout is asked AT EACH SEND: what is left of the leg when that
 * send starts, capped at `SWEEP_EMAIL_SEND_TIMEOUT_MS` and never below 1 ms (a
 * zero would mean "no timeout" to some transports).
 */
function outboxSender(
	ctx: PluginContext,
	options: CommerceSweepOptions,
	legBudget: LegBudget,
): EmailSender | undefined {
	if (options.emailSender !== undefined) return options.emailSender;
	const factory =
		options.emailSenderFactory ??
		((requestTimeoutMs: () => number) => makeEmailSender(ctx, { requestTimeoutMs }));
	const timeoutMs = (): number =>
		Math.max(1, Math.min(SWEEP_EMAIL_SEND_TIMEOUT_MS, legBudget.remainingMs()));
	let built: Promise<EmailSender | undefined> | undefined;
	const attempt = async (input: Parameters<EmailSender["send"]>[0]): Promise<void> => {
		built ??= factory(timeoutMs, ctx);
		const sender = await built;
		// Unreachable while the leg's check and `makeEmailSender` agree; a throw
		// here is a failed send, rescheduled like any other.
		if (sender === undefined) throw new Error("email sender is not configured");
		await sender.send(input);
	};
	// A timeout — the sender's own or the timer below — is a COUNTED attempt:
	// `ctx.email` has no idempotency key, so the email may have gone (ADR-0031).
	const counted = countTimeoutsAsAttempts({
		/**
		 * The WHOLE send is raced against a timer, not only the host call the
		 * sender itself bounds: building the sender reads kv, which can hang too.
		 */
		async send(input) {
			const limitMs = timeoutMs();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new EmailSendTimeoutError(limitMs)), limitMs);
			});
			const sending = attempt(input);
			// The losing side of the race must not surface as an unhandled rejection.
			sending.catch(() => undefined);
			try {
				await Promise.race([sending, deadline]);
			} finally {
				clearTimeout(timer);
			}
		},
	});
	return {
		async send(input) {
			try {
				await counted.send(input);
			} catch (err) {
				// The tick's query ceiling refused a call inside the send (building the
				// sender reads kv): the sweep's own limit, before anything was sent —
				// handed back due at once, UNCOUNTED, as a send cut short.
				if (isSweepQueryCeilingError(err)) {
					throw new EmailSendTimeoutError(timeoutMs(), { cutShort: true });
				}
				throw err;
			}
		},
	};
}

/** The legs whose "skipped — not wired" line was logged in this isolate: it is
 *  true every minute on such a deployment, so it is said once, not 1,440 times a
 *  day. Per leg, so one unwired leg's line never silences another's. */
const loggedSkipped = new Set<SweepLeg>();

/**
 * One line for a leg that DID something worth reading: a non-zero count, more
 * left for the next tick, or a deployment fact. An idle leg is silent — at one
 * tick a minute, nine idle lines would bury the lines that matter. Failures
 * (`console.error`) and deferrals (their own line) are logged elsewhere.
 */
function logOutcome(outcome: Omit<SweepLegOutcome, "queries">): void {
	if (outcome.skipped === true) {
		if (!loggedSkipped.has(outcome.leg)) {
			loggedSkipped.add(outcome.leg);
			console.log(
				outcome.leg === "order-emails"
					? "[otta] cron sweep order-emails skipped — no EmDash email provider is selected (ADR-0031)"
					: `[otta] cron sweep ${outcome.leg} skipped — not wired on this deployment`,
			);
		}
		return;
	}
	// A leg waiting out a cap it already logged (a spent day: prune-carts,
	// product-reconcile) is not news.
	const idle = outcome.count === 0 && (outcome.waitsCadence === true || outcome.quiet === true);
	if (!idle && (outcome.count > 0 || outcome.incomplete === true)) {
		console.log(
			`[otta] cron sweep ${outcome.leg} ${String(outcome.count)}` +
				(outcome.incomplete !== true
					? ""
					: outcome.waitsCadence === true
						? " (more at its next run)"
						: " (more next tick)"),
		);
	}
	for (const anomaly of outcome.anomalies ?? []) {
		console.error(`[otta] cron sweep ${outcome.leg} ANOMALY ${anomaly}`);
	}
}

function batchOutcome(
	result: { count: number; drained: boolean },
	onUnits?: (count: number) => void,
	cutShort = false,
): {
	count: number;
	incomplete?: true;
} {
	onUnits?.(result.count);
	return result.drained && !cutShort
		? { count: result.count }
		: { count: result.count, incomplete: true };
}

function isDue(lastRunIso: string | undefined, now: Date): boolean {
	if (lastRunIso === undefined) return true;
	const last = Date.parse(lastRunIso);
	// An unreadable stamp, or one from the future (a clock step back), is treated as
	// "never ran": running a scan early is idempotent; skipping it is not visible.
	if (Number.isNaN(last) || last > now.getTime()) return true;
	return now.getTime() - last >= MAINTENANCE_LEG_INTERVAL_MS;
}

/** The cadence state: each scan's last completion, each leg's deferral streak. */
/** A leg's optional entry hooks (see `run`). */
interface LegHooks {
	/** One cheap query: is there any work? `false` ⇒ a quiet, idle leg. */
	readonly isDue?: () => Promise<boolean>;
	/** The due check is the leg's own work list, which its body needs anyway — so
	 *  it is always asked (the "deferred last tick" shortcut saves nothing). */
	readonly cheapDueCheck?: boolean;
	/** Entry calls already charged by the due check and reused by the body. */
	readonly prepaidEntry?: () => number;
	/** Entry calls this run makes on top of the leg's `LEG_QUERY_COSTS` figure. */
	readonly extraEntry?: () => number;
	/** Units a step outside the leg's body completed for it this tick (counted in
	 *  its outcome, run or deferred). */
	readonly extraCount?: () => number;
	/** Successful units observed before the body exited exceptionally. */
	readonly interruptedCount?: () => number;
}

/** An order part-way through its by-sku pointers: go on `from` this one of its distinct
 *  skus (`healOrderSkuIndex`'s `resumeAt`). */
interface SkuIndexPart {
	readonly orderId: string;
	readonly from: number;
}

/** A redemption `coupon-orphans` walked past without settling it (#643, #644): an order
 *  stuck `pending`, a pending order still inside its hold, or a non-durable claimed key
 *  still inside its hold. */
interface SetAsideRedemption {
	/** Its document id. */
	readonly id: string;
	/** The order it waits for. */
	readonly orderId: string;
	readonly createdAt: string;
	/** Left alone until then (an hour after judging threw, or a non-durable claim's
	 *  `holdExpiresAt`). */
	readonly retryAt?: string;
}

/** Where `coupon-orphans`' walk stands while redemptions are set aside (#643, #644). */
interface CouponsSetAside {
	/** A serialized `ForwardCursor`: every redemption behind it is settled, or in `rows`. */
	readonly ahead: string;
	readonly rows: readonly SetAsideRedemption[];
}

interface SweepState {
	lastRun: Partial<Record<SweepLeg, string>>;
	deferrals: Partial<Record<SweepLeg, number>>;
	/** Ticks in a row each leg was passed over with work (deferred, or not reached)
	 *  — what ages it to the head of a tick (`tickOrder`). */
	waits: Partial<Record<SweepLeg, number>>;
	/** The last few orders whose expiry flip threw, by id (#478): the durable half
	 *  of the expiry back-off, and what the leg's alert counts. */
	expiryFailures: Record<string, ExpiryFailure>;
	/** Resume a bounded cart scan interrupted behind claims with pending writes. */
	cartExpiryPosition?: CartExpiryPosition;
	/** When a maintenance scan last went ahead of the cart scan (`nextMaintenanceLead`). */
	lastMaintenanceLead?: string;
	/** When this state was last saved: how old `cartExpiryPosition` can be. */
	savedAt?: string;
	/** Where `cod-auto-cancel`'s walk stands (ADR-0044): past every order it judged
	 *  — one it SKIPPED (cash on file and flagged, a failed coupon release) included,
	 *  so a skipped order at the head never blocks the younger ones behind it on a
	 *  tick that affords one order. Cleared when a run drains the listing, so the next
	 *  pass starts at the oldest again. */
	codAutoCancelCursor?: { createdAt: string; orderId: string };
	/** The order `order-sku-index` last healed in parts, and where among its skus it got
	 *  to (#798). */
	skuIndexPart?: SkuIndexPart;
	/** `coupon-orphans`' walk past unsettled redemptions (#643, #644): stuck pending
	 *  orders, in-hold pending orders, and in-hold claimed keys. Only a shortcut: its own
	 *  cursor stays before every row here, so losing this costs a re-read. */
	couponsSetAside?: CouponsSetAside;
	/** The declared index layout (`declaredIndexLayout`) the last tick saw. */
	indexLayout?: string;
	/** The UTC day a tick first saw a new index layout: EmDash builds the new indexes
	 *  that day (see `indexBuildHold`). */
	indexBuildDay?: string;
	/** Read only: whether a state was stored at all (a fresh install has none). */
	existed?: boolean;
}

/**
 * A fingerprint of an index layout: collection → its indexes and unique indexes,
 * in name order. FNV-1a, 32 bits: a short tag, not a security boundary.
 */
export function indexLayoutOf(layout: CommerceStorageLayout): string {
	const text = JSON.stringify(
		Object.entries(layout)
			.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([name, c]) => [name, c.indexes ?? [], c.uniqueIndexes ?? []]),
	);
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/**
 * A fingerprint of every index Otta declares (`COMMERCE_STORAGE_COLLECTIONS`): EmDash
 * builds a newly declared index on the first scheduled tick after the deploy (since
 * 1.5.0, or on the first non-GET plugin request of a new isolate, if sooner: every
 * storefront Otta call is a POST, reads included),
 * so a tick that finds a different one stored is on that deploy's day. That assumes a
 * build that finishes: under EmDash 1.5.x a full index sync is about 141 D1 queries,
 * past Workers Free's 50 an invocation, so on Free it never does (DEPLOYMENT.md §5,
 * "EmDash's index sync cannot finish on Workers Free"; #692). A layout change on Free
 * then means a store on Workers Paid for the build, not a held day.
 */
export const INDEX_LAYOUT: string = indexLayoutOf(COMMERCE_STORAGE_COLLECTIONS);

/**
 * The same, on a site that has the MCP add-on on: its audit log's collection
 * (`MCP_AUDIT_STORAGE_COLLECTIONS`) is declared too. A non-unique EmDash index spans
 * every `_plugin_storage` row, so its build costs as much as a commerce one, and the
 * day a site turns `mcp` on is an index-build day like any other.
 */
export const INDEX_LAYOUT_WITH_MCP_AUDIT: string = indexLayoutOf({
	...COMMERCE_STORAGE_COLLECTIONS,
	...MCP_AUDIT_STORAGE_COLLECTIONS,
});

/**
 * The layout THIS site declares. The plugin cannot read its descriptor, but
 * `ctx.storage` holds exactly the declared collections, so the audit collection's
 * presence says whether the site opted in to `mcp`.
 */
export function declaredIndexLayout(
	storage: Readonly<Record<string, unknown>> | undefined,
): string {
	return storage?.[MCP_AUDIT_COLLECTION] === undefined ? INDEX_LAYOUT : INDEX_LAYOUT_WITH_MCP_AUDIT;
}

/**
 * Whether today is an index-build day on Workers Free: the deploy day of a new index
 * layout, at a budget of `WORKERS_FREE_MAX_QUERY_BUDGET` or less. On D1 the build writes
 * about one row per `_plugin_storage` row PER new index, counted against Free's 100,000
 * rows written a day, so the three capped legs — the reporting backfill, the cart prune
 * and the product reconcile — spend none of their daily caps on the held UTC day (the
 * first tick's, which can be the day after a request started the build) and leave it to
 * the build (DEPLOYMENT.md §5). The rollup heal still rebuilds the days and months
 * whose orders moved. Only that one day: a build that runs into the next is not held.
 * Marked on the tick's own state (read every tick already), by the first tick that sees
 * the new layout; a store with no state yet (a fresh install) has no Otta rows to build
 * indexes over (other plugins' rows still count), and is not held.
 * Follow-up (#692): the hold presumes a build that completes on Free, which EmDash 1.5.x's
 * index sync cannot (see `INDEX_LAYOUT`). It follows the budget, not the plan, so it still
 * holds a store that moved to Paid only for the build and kept the Free preset.
 */
function noteIndexLayout(
	state: SweepState,
	existed: boolean,
	today: string,
	layout: string,
): boolean {
	if (state.indexLayout === layout) return false;
	state.indexLayout = layout;
	if (existed) state.indexBuildDay = today;
	return true;
}

const emptyState = (): SweepState => ({
	lastRun: {},
	deferrals: {},
	waits: {},
	expiryFailures: {},
});

function reportCartCursorReset(err: CartExpiryCursorError): void {
	console.warn("[otta] cron sweep expire-holds restarted its listing:", err.message);
}

const CART_EXPIRY_POSITION_BYTES = 16_384;

function boundedText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function invalidCartExpiryPosition(
	reason: string,
	fallback?: CartExpiryPosition,
): CartExpiryPosition | undefined {
	console.warn(`[otta] cron sweep expire-holds ignored its saved position: ${reason}`);
	return fallback;
}

function parseCartExpiryPosition(value: unknown): CartExpiryPosition | undefined {
	if (value === undefined) return undefined;

	if (typeof value !== "object" || value === null)
		return invalidCartExpiryPosition("invalid position");
	const { page, cartId, claim, line, after, suffix, direct } = value as Record<string, unknown>;
	if (
		(page !== undefined && !boundedText(page, 4096)) ||
		(cartId !== undefined && !boundedText(cartId, 1024)) ||
		(claim !== undefined && !boundedText(claim, CART_EXPIRY_POSITION_BYTES)) ||
		(line !== undefined && !boundedText(line, CART_EXPIRY_POSITION_BYTES)) ||
		(claim !== undefined && line !== undefined) ||
		(cartId === undefined && (claim !== undefined || line !== undefined)) ||
		(after !== undefined && (after !== true || (line === undefined && claim === undefined))) ||
		(page === undefined && cartId === undefined)
	)
		return invalidCartExpiryPosition("invalid page, cart or entry");
	const legacy: CartExpiryPosition = { page, cartId, claim, line, after };
	const fits = (position: unknown) =>
		new TextEncoder().encode(JSON.stringify(position)).byteLength <= CART_EXPIRY_POSITION_BYTES;
	if (!fits(legacy)) return invalidCartExpiryPosition("position exceeds its byte limit");
	if (suffix === undefined && direct === undefined) return legacy;
	if (typeof suffix !== "object" || suffix === null || (direct !== undefined && direct !== true)) {
		return invalidCartExpiryPosition("invalid saved suffix", legacy);
	}
	const { ids, next, terminal } = suffix as Record<string, unknown>;
	if (
		!Array.isArray(ids) ||
		ids.length < 1 ||
		ids.length > 100 ||
		!ids.every((id): id is string => boundedText(id, 1024)) ||
		new Set(ids).size !== ids.length ||
		ids[0] !== cartId ||
		(next === undefined
			? terminal !== true
			: !boundedText(next, 4096) || terminal !== undefined || next === page)
	)
		return invalidCartExpiryPosition("invalid saved suffix", legacy);
	if (!fits(value)) return invalidCartExpiryPosition("saved suffix exceeds its byte limit", legacy);
	return {
		...legacy,
		suffix: {
			ids,
			next: typeof next === "string" ? next : undefined,
			terminal: terminal === true ? true : undefined,
		},
		direct,
	};
}

/** An absent or garbled state only makes every scan due and resets the streaks —
 *  the same "a lost cursor costs a re-read" rule as every other cursor here. REJECTS
 *  when it cannot be read, which is neither. */
async function readState(cursors: SweepCursorStore): Promise<SweepState> {
	const state = emptyState();
	const raw = await cursors.read(STATE_CURSOR);
	if (raw === null) return state;
	state.existed = true;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return state;
		const {
			lastRun,
			deferrals,
			waits,
			expiryFailures,
			indexLayout,
			indexBuildDay,
			codAutoCancelCursor,
			skuIndexPart,
			couponsSetAside,
			cartExpiryPosition,
			lastMaintenanceLead,
			savedAt,
		} = parsed as {
			lastRun?: unknown;
			deferrals?: unknown;
			waits?: unknown;
			expiryFailures?: unknown;
			indexLayout?: unknown;
			indexBuildDay?: unknown;
			codAutoCancelCursor?: unknown;
			skuIndexPart?: unknown;
			couponsSetAside?: unknown;
			cartExpiryPosition?: unknown;
			lastMaintenanceLead?: unknown;
			savedAt?: unknown;
		};
		if (typeof indexLayout === "string") state.indexLayout = indexLayout;
		if (typeof lastMaintenanceLead === "string") state.lastMaintenanceLead = lastMaintenanceLead;
		if (typeof savedAt === "string") state.savedAt = savedAt;
		const codCursor = parseCodCursor(codAutoCancelCursor);
		if (codCursor !== undefined) state.codAutoCancelCursor = codCursor;
		const part = parseSkuIndexPart(skuIndexPart);
		if (part !== undefined) state.skuIndexPart = part;
		const setAside = parseCouponsSetAside(couponsSetAside);
		if (setAside !== undefined) state.couponsSetAside = setAside;
		state.cartExpiryPosition = parseCartExpiryPosition(cartExpiryPosition);
		if (typeof indexBuildDay === "string") state.indexBuildDay = indexBuildDay;
		state.expiryFailures = parseExpiryFailures(expiryFailures);
		for (const leg of SWEEP_LEGS) {
			const stamp = (lastRun as Record<string, unknown> | undefined)?.[leg];
			if (typeof stamp === "string" && (MAINTENANCE_LEGS.includes(leg) || leg === "late-refunds")) {
				// `late-refunds` keeps a stamp too: when it last LED a tick.
				state.lastRun[leg] = stamp;
			}
			const streak = (deferrals as Record<string, unknown> | undefined)?.[leg];
			if (typeof streak === "number" && Number.isInteger(streak) && streak > 0) {
				state.deferrals[leg] = streak;
			}
			const waited = (waits as Record<string, unknown> | undefined)?.[leg];
			if (typeof waited === "number" && Number.isInteger(waited) && waited > 0) {
				state.waits[leg] = waited;
			}
		}
		return state;
	} catch {
		return state;
	}
}

/** A stored `codAutoCancelCursor`, or undefined when absent or ill-formed (a lost
 *  cursor only starts the walk at the oldest order again). */
function parseCodCursor(raw: unknown): { createdAt: string; orderId: string } | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const { createdAt, orderId } = raw as { createdAt?: unknown; orderId?: unknown };
	if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return undefined;
	if (typeof orderId !== "string" || orderId.length === 0 || orderId.length > 128) return undefined;
	return { createdAt, orderId };
}

/** A stored `skuIndexPart`, or undefined when absent or ill-formed (a lost place only
 *  re-checks that order from its first sku). */
function parseSkuIndexPart(raw: unknown): SkuIndexPart | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const { orderId, from } = raw as { orderId?: unknown; from?: unknown };
	if (typeof orderId !== "string" || orderId.length === 0 || orderId.length > 128) return undefined;
	if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 1) return undefined;
	return { orderId, from };
}

/** A stored `couponsSetAside`, or undefined when absent or ill-formed in ANY part: a row
 *  dropped alone would leave a use behind the walk that nothing remembers, while without
 *  the whole record the walk starts again at its own cursor, before every row. */
function parseCouponsSetAside(raw: unknown): CouponsSetAside | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const { ahead, rows } = raw as { ahead?: unknown; rows?: unknown };
	const place = typeof ahead === "string" ? parseForwardCursor(ahead) : null;
	if (place === null || !isInstant(place.at)) return undefined;
	if (!Array.isArray(rows) || rows.length > COUPON_SET_ASIDE_MAX) return undefined;
	const parsed: SetAsideRedemption[] = [];
	for (const row of rows as unknown[]) {
		if (typeof row !== "object" || row === null) return undefined;
		const { id, orderId, createdAt, retryAt } = row as Record<string, unknown>;
		if (typeof id !== "string" || id === "") return undefined;
		if (typeof orderId !== "string" || orderId === "") return undefined;
		if (!isInstant(createdAt)) return undefined;
		parsed.push({ id, orderId, createdAt, ...(isInstant(retryAt) ? { retryAt } : {}) });
	}
	return { ahead: serializeForwardCursor(place), rows: parsed };
}

function isInstant(value: unknown): value is string {
	return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** The kv record's failing orders, well-formed entries only, at most
 *  {@link EXPIRY_FAILURES_KEPT} (newest kept). Age is pruned by the leg, which
 *  knows the tick's time. */
function parseExpiryFailures(raw: unknown): Record<string, ExpiryFailure> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const out: Record<string, ExpiryFailure> = {};
	for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
		if (id.length === 0 || id.length > 128 || typeof value !== "object" || value === null) continue;
		const { n, at } = value as { n?: unknown; at?: unknown };
		if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 1000) continue;
		if (typeof at !== "string" || Number.isNaN(Date.parse(at))) continue;
		out[id] = { n, at };
	}
	return Object.fromEntries(
		Object.entries(out)
			.toSorted(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at))
			.slice(0, EXPIRY_FAILURES_KEPT),
	);
}

// ── cursors ─────────────────────────────────────────────────────────────────

/** One bounded pass over a declared index. */
interface ScannedWindow<T> {
	readonly items: readonly { id: string; data: T }[];
	/** True when the window was read to its END inside the page budget — which is
	 *  what tells a rotating cursor to wrap and a forward cursor that it is caught
	 *  up. False means "more to come", never "silently truncated". */
	readonly reachedEnd: boolean;
	/** True when the TICK's budget, not the page budget, ended the read. */
	readonly outOfTime: boolean;
	/** The host's page cursor each row's page was read with (`undefined`: the first
	 *  page of a read started without one) — where a forward cursor resumes from to
	 *  find that row again in one page read (#790). */
	readonly pageOf?: ReadonlyMap<object, string | undefined>;
	/** The host's page cursor the read would have gone on from, when it stopped short. */
	readonly next?: string;
}

/** How a forward leg's read starts and when it stops early (#790). */
interface ScanResume<T> {
	/** A host page cursor stored by an earlier tick: read from it, not from the
	 *  window's first row. Unusable (the host refuses it) falls back to the start. */
	readonly from?: string;
	/** Checked after each page: true when what was read is all this leg can walk
	 *  this tick, so reading on would only spend the calls its rows need. */
	readonly enough?: (items: readonly { id: string; data: T }[]) => boolean;
}

/**
 * Page a collection on a DECLARED index, bounded by `maxPages`.
 *
 * The bound is structural here rather than remembered at each call site, and —
 * unlike the adapters' `ScanPageLimitError` convention, which exists because a
 * caller asking for "all expirable orders" must never be handed a short list — a
 * short read is CORRECT for a sweep: every caller below carries a cursor, so the
 * rows this pass did not reach are the rows the next tick starts from. What must
 * never happen is a short read with no cursor, which is the bug this replaced.
 */
async function scanWindow<T>(
	collection: ReturnType<typeof collectionOf<T>>,
	query: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc"> },
	options: CommerceSweepOptions,
	budget: LegBudget,
	resume: ScanResume<T> = {},
): Promise<ScannedWindow<T>> {
	const limit = options.pageSize ?? DEFAULT_PAGE_SIZE;
	const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
	const items: { id: string; data: T }[] = [];
	const pageOf = new Map<object, string | undefined>();
	let cursor = resume.from;
	const gate = budget.gate();
	const read = (at: string | undefined) =>
		collection.query({
			...query,
			limit,
			...(at === undefined ? {} : { cursor: at }),
		} as Parameters<typeof collection.query>[0]);
	for (let page = 0; page < maxPages; page++) {
		// Same contract as running out of pages: what was read is handled, and the
		// caller's cursor resumes from there.
		if (!gate()) return { items, reachedEnd: false, outOfTime: true, pageOf, next: cursor };
		let result: Awaited<ReturnType<typeof read>>;
		try {
			result = await read(cursor);
		} catch (err) {
			// A stored page cursor the host no longer accepts (its format changed under an
			// upgrade) costs the read from the window's start, never the leg. The error
			// may as well be a transient storage failure, so it is logged as either; the
			// read without the cursor then fails too, and that error reaches the leg.
			if (page > 0 || cursor === undefined || isSweepQueryCeilingError(err)) throw err;
			console.warn(
				"[otta] cron sweep: read from the stored page cursor failed; reading from the window's start:",
				err,
			);
			cursor = undefined;
			if (!gate()) return { items, reachedEnd: false, outOfTime: true, pageOf };
			result = await read(cursor);
		}
		for (const item of result.items) pageOf.set(item, cursor);
		items.push(...result.items);
		if (!result.hasMore || result.cursor === undefined) {
			return { items, reachedEnd: true, outOfTime: false, pageOf };
		}
		cursor = result.cursor;
		if (resume.enough?.(items) === true) {
			return { items, reachedEnd: false, outOfTime: false, pageOf, next: cursor };
		}
	}
	return { items, reachedEnd: false, outOfTime: false, pageOf, next: cursor };
}

/**
 * Walk a window's rows while the tick has time, and say how far it got.
 *
 * Every per-row loop below goes through here so the budget is checked between
 * rows, never inside one — a row's work is a guarded write sequence that is safe
 * to stop BEFORE but pointless to abandon halfway. `handled` is what a cursor may
 * advance past; `incomplete` is set when time (in the read or the walk) left rows
 * for the next tick, or a row asked to wait. `estimate`, when a leg can size a row
 * from the document in hand, is that row's expected calls, checked before it runs.
 */
async function walkWindow<T>(
	window: ScannedWindow<T>,
	budget: LegBudget,
	leg: SweepLeg,
	visit: (item: { id: string; data: T }) => Promise<void | "stop">,
	estimate?: (item: { id: string; data: T }) => number,
): Promise<{ handled: readonly { id: string; data: T }[]; incomplete: boolean }> {
	let handled = 0;
	const gate = budget.gate(0, LEG_QUERY_COSTS[leg].unit);
	for (const item of window.items) {
		if (!gate(estimate?.(item))) break;
		// "stop": the row cannot be judged yet. It is NOT handled, so a cursor stays
		// before it and the next tick starts there.
		if ((await visit(item)) === "stop") break;
		handled++;
	}
	const allHandled = handled === window.items.length;
	return {
		handled: allHandled ? window.items : window.items.slice(0, handled),
		incomplete: window.outOfTime || !allHandled,
	};
}

/** `{ count }`, plus the markers a leg wants surfaced — only when they apply, so a
 *  clean outcome stays exactly `{ count }`. */
function legResult(
	count: number,
	incomplete: boolean,
	anomalies: readonly string[] = [],
): { count: number; incomplete?: true; anomalies?: readonly string[] } {
	return {
		count,
		...(incomplete ? { incomplete: true as const } : {}),
		...(anomalies.length > 0 ? { anomalies } : {}),
	};
}

/**
 * Where a FORWARD cursor stands: every row at or before it, in the host's
 * `(createdAt, id)` order, is behind it.
 *
 * `id: null` is the whole instant — rows with `createdAt > at` are ahead — and is
 * stored as the plain timestamp every release before #651 wrote, so a cursor
 * already in `ctx.kv` reads as the same bound it always was. A non-null `id` is a
 * place INSIDE the instant `at`: its rows up to and including document `id` are
 * behind, the rest ahead. It is written only when a walk the budget cut short ended
 * inside a run of rows sharing one instant.
 */
interface ForwardCursor {
	readonly at: string;
	readonly id: string | null;
}

/**
 * A place inside an instant is stored as `<at − 1 ms>#<id>`. An ISO timestamp never
 * holds `#`, so the two forms cannot be confused — and a release before #651, which
 * reads the whole string as a timestamp bound (`createdAt > saved`, compared as a
 * string), reads it as a bound just before the instant: it re-reads that instant
 * from its first row, exactly as its own 1 ms step did, and leaves the stored value
 * as it is (it never finds that bound ahead of itself). (A JSON form sorted after every timestamp, so such a release
 * queried nothing and never rewrote it — dead after a downgrade; #787 review.)
 */
const IN_INSTANT_SEPARATOR = "#";

/** A stored forward cursor. Anything unreadable reads as no cursor — a lost cursor
 *  costs a re-read, never correctness. */
function parseForwardCursor(raw: string | null): ForwardCursor | null {
	if (raw === null || raw === "") return null;
	const split = raw.indexOf(IN_INSTANT_SEPARATOR);
	if (split < 0) return { at: raw, id: null };
	const before = Date.parse(raw.slice(0, split));
	const id = raw.slice(split + 1);
	if (Number.isNaN(before) || id === "") return null;
	return { at: new Date(before + 1).toISOString(), id };
}

function serializeForwardCursor(cursor: ForwardCursor): string {
	if (cursor.id === null) return cursor.at;
	const before = new Date(Date.parse(cursor.at) - 1).toISOString();
	return `${before}${IN_INSTANT_SEPARATOR}${cursor.id}`;
}

/** The `createdAt` bound that reads every row ahead of `cursor`: `gt` the whole
 *  instant, or `gte` it when the cursor stands inside it (the rows already behind
 *  are dropped by {@link aheadOfCursor} — the filter algebra has no OR). */
function forwardBound(cursor: ForwardCursor): { gt: string } | { gte: string } {
	return cursor.id === null ? { gt: cursor.at } : { gte: cursor.at };
}

/**
 * The rows of a window read with {@link forwardBound} that are ahead of `cursor`.
 *
 * The rows at the cursor's instant come first, in the host's own order, and are
 * dropped through document `id` — found by POSITION, never by comparing ids in
 * JavaScript, so a database whose collation orders ids differently from JavaScript
 * cannot make this skip a row the walk never handled.
 *
 * The window starts at the instant's first row, or at the host page cursor stored
 * for the place (#790, {@link StoredPage}), whose row is never after it.
 *
 * When the row is not in the window: if the window read PAST the instant (or to
 * its end), the row is gone — another writer took it out of the query — and the
 * rows are judged again from where the read started; re-judging is a guarded
 * no-op. If the window is nothing but rows of that instant and stopped short, the
 * row may lie beyond what was read: nothing is taken as ahead here, and
 * {@link readForwardWindow} asks whether the row is still there.
 */
function aheadOfCursor<T extends { createdAt?: string }>(
	window: ScannedWindow<T>,
	cursor: ForwardCursor | null,
): ScannedWindow<T> {
	if (cursor === null || cursor.id === null) return window;
	const { at, id } = cursor;
	const found = window.items.findIndex((item) => item.id === id && item.data.createdAt === at);
	if (found >= 0) return { ...window, items: window.items.slice(found + 1) };
	const readPast = window.reachedEnd || window.items.some((item) => item.data.createdAt !== at);
	return readPast ? window : { ...window, items: [] };
}

/**
 * The host's own page cursor for a place inside an instant (#790), kept under its
 * own key (`<leg>:page`) beside the forward cursor, as `{ base, page }`.
 *
 * Found again by re-reading the instant from its first row, a place cost one page
 * read per 100 rows already passed there, every tick: on Workers Free a run of
 * 500 rows at one millisecond cleared about one row a tick, and past 600 none. The
 * host's paged query returns a cursor of its own — `(createdAt, id)` of a page's
 * last row, which EmDash seeks by VALUE in SQL (so it holds after that row is
 * deleted, and orders ids by the database's own collation, as its `orderBy` does)
 * — and a read from the cursor the place's page was read with finds the place in
 * that one page, however deep in the instant it lies.
 *
 * `page` is a cursor whose row was AT OR BEFORE the place `base` when it was stored.
 * While the forward cursor is still `base`, it is read from as is. Once the cursor
 * has moved on without it (the write was skipped, below, or a release that reads
 * only the forward cursor moved it), it is used only to FIND the place: every row
 * before the place is behind the cursor by definition, so a read from any page
 * cursor that finds the place steps over nothing the walk did not handle. One that
 * does not find it may lie past the place (the cursor moved back), so the place is
 * then found the slow way, from the instant's first row. One for another instant is
 * ignored. The forward cursor itself is unchanged in form, so every older release
 * reads what this one stores exactly as before.
 *
 * The write is the leg's last and optional ({@link savePageHint}): made only while the
 * tick still has the calls for it, never refused at the ceiling (#794 review — a leg that spent its
 * allowance on orders of three skus had it refused, and the refusal reported the
 * leg stopped at the query ceiling, incomplete). Skipped, the next run reads from
 * the page cursor stored before: it still finds the place unless the walk has since
 * moved more than a page past it, and then the place is found the slow way, once.
 */
interface StoredPage {
	readonly base: string;
	readonly page: string;
	/** Stored for the forward cursor as it stands now. */
	readonly exact: boolean;
}

const PAGE_CURSOR_SUFFIX = ":page";

/** What a stored hint says, or `null` when it is malformed: a page cursor, for a place
 *  INSIDE an instant. */
function parsePageHint(stored: string | null): { base: string; page: string; at: string } | null {
	if (stored === null) return null;
	try {
		const { base, page } = JSON.parse(stored) as { base?: unknown; page?: unknown };
		if (typeof base !== "string" || typeof page !== "string" || page === "") return null;
		const place = parseForwardCursor(base);
		return place === null || place.id === null ? null : { base, page, at: place.at };
	} catch {
		return null;
	}
}

/** Whether this run read the stored hint: only a hint it read can be saved over. */
export type PageHintRead = "read" | "unread" | "failed";

/** The hint for the place this run starts at (if any), and whether it was read. */
interface PageHint {
	readonly stored: StoredPage | null;
	readonly read: PageHintRead;
}

/** No place inside an instant to find again, so no hint is asked for. */
const NO_PAGE_HINT: PageHint = { stored: null, read: "unread" };

async function readStoredPage(
	cursors: SweepCursorStore,
	name: string,
	raw: string,
): Promise<PageHint> {
	let stored: string | null;
	try {
		stored = await cursors.read(`${name}${PAGE_CURSOR_SUFFIX}`);
	} catch (err) {
		if (isSweepQueryCeilingError(err)) throw err;
		// Only a shortcut: the place is found the slow way, and the hint left alone.
		return { stored: null, read: "failed" };
	}
	const hint = parsePageHint(stored);
	// Only for a place in the same instant as the cursor's.
	if (hint === null || hint.at !== parseForwardCursor(raw)?.at) {
		return { stored: null, read: "read" };
	}
	return { stored: { base: hint.base, page: hint.page, exact: hint.base === raw }, read: "read" };
}

/**
 * Read a forward leg's window ahead of `cursor` (see {@link aheadOfCursor}), from the
 * stored host page cursor when there is one, and no further than the leg can walk.
 *
 * When the place's row is not found and the read never got past its instant, one
 * `get` tells the two cases apart. The row is still in the query: every row read
 * lies before it in the host's order, so nothing is ahead, and `search` is the host
 * cursor to go on looking from next tick — the leg reports incomplete, but moves
 * on a read per page each tick instead of standing still. The row is gone (another
 * writer took it out of the query): the rows read are judged again from where the
 * read started; re-judging is a guarded no-op, and that start is one page behind
 * the place when a page cursor was stored — but the instant's first row when none
 * was (the first run after an upgrade, or after a lost kv write).
 *
 * When the row IS found, `search` is the page it was found in: should the walk not
 * get past it this tick (it was the last row the read could take), the next tick
 * starts there instead of repeating the same reads to the same place.
 */
async function readForwardWindow<T extends { createdAt?: string }>(
	collection: ReturnType<typeof collectionOf<T>>,
	query: { where: Record<string, unknown>; orderBy: Record<string, "asc" | "desc"> },
	cursor: ForwardCursor | null,
	page: StoredPage | null,
	inQuery: (doc: T) => boolean,
	leg: SweepLeg,
	options: CommerceSweepOptions,
	budget: LegBudget,
): Promise<{ window: ScannedWindow<T>; search?: string }> {
	const unit = LEG_QUERY_COSTS[leg].unit;
	/** The place's own row among `items`, if there. */
	const placeIn = (items: readonly { id: string; data: T }[]) =>
		cursor === null
			? undefined
			: items.find((item) => item.id === cursor.id && item.data.createdAt === cursor.at);
	const holds = (items: readonly { id: string; data: T }[]): boolean =>
		placeIn(items) !== undefined;
	const scan = (from: StoredPage | null) =>
		scanWindow<T>(collection, query, options, budget, {
			...(from === null ? {} : { from: from.page }),
			enough: (items) => {
				const ahead = aheadOfCursor({ items, reachedEnd: false, outOfTime: false }, cursor);
				if (ahead.items.length > 0 || cursor === null || cursor.id === null || holds(items)) {
					return ahead.items.length * unit >= budget.remainingQueries();
				}
				// The place not reached yet. From a stored page it lies in the first page
				// read, so a first page without it means it moved; otherwise read on while
				// a call is left to tell which (below).
				return from !== null || budget.remainingQueries() <= 2;
			},
		});
	let scanned = await scan(page);
	// A page cursor stored for an earlier place that does not find this one may lie
	// past it: found the slow way instead.
	if (page !== null && !page.exact && cursor?.id != null && !holds(scanned.items)) {
		scanned = await scan(null);
	}
	const window = aheadOfCursor(scanned, cursor);
	if (cursor === null || cursor.id === null || window === scanned) return { window };
	const place = placeIn(scanned.items);
	if (place !== undefined) {
		// Found. If no row after it gets walked this tick (it was the last row the read
		// could take), the page it was found in is still where the next read starts.
		const found = scanned.pageOf?.get(place);
		return { window, ...(found === undefined ? {} : { search: found }) };
	}
	if (scanned.items.length === 0 || !budget.gate()()) return { window };
	// Not found, and only the instant read: is the row still in the query?
	const doc = await collection.get(cursor.id);
	if (doc === null || doc.createdAt !== cursor.at || !inQuery(doc)) return { window: scanned };
	return { window, ...(scanned.next === undefined ? {} : { search: scanned.next }) };
}

/**
 * Store the host page cursor for where a forward leg's cursor now stands (see
 * {@link StoredPage}): the page its row was read with; or, when the cursor did not
 * move, `search` — the page the place was found in, or where the search for it goes
 * on. Nothing when there is none — a place in the first page of a read started
 * without one is found by that one read anyway.
 */
async function writeStoredPage<T>(
	cursors: SweepCursorStore,
	name: string,
	hint: PageHint,
	raw: string | null,
	next: ForwardCursor | null,
	handled: readonly { id: string; data: T & { createdAt?: string } }[],
	window: ScannedWindow<T>,
	search: string | undefined,
	budget: LegBudget,
): Promise<void> {
	if (next !== null && next.id === null) return;
	const base = next === null ? raw : serializeForwardCursor(next);
	if (base === null) return;
	const row =
		next === null
			? undefined
			: handled.findLast((item) => item.id === next.id && item.data.createdAt === next.at);
	let page = row === undefined ? undefined : window.pageOf?.get(row);
	// The cursor did not move: where the place was found, or where the search for it
	// goes on.
	if (page === undefined && base === raw) page = search;
	if (page === undefined || (hint.stored?.base === base && hint.stored.page === page)) return;
	await savePageHint(cursors, name, { base, page }, hint.read, budget.tickHeadroom());
}

/**
 * Save a page hint, when the tick can still afford it (`callsLeft`); skipped, never
 * refused at the ceiling (see {@link StoredPage}). A hint this run READ takes one call,
 * and lands only if no other tick replaced it since. One it did not read (the cursor
 * stood on a whole instant, so there was nothing to find) takes two: it is read now,
 * and replaced only when absent, malformed, or for an EARLIER instant. One for the same
 * or a later instant may be a newer tick's, and stays: the next run reads it as it
 * starts and can then replace it, so that costs one slower look-up at most.
 *
 * @internal Exported for its test; not part of the plugin's public surface.
 */
export async function savePageHint(
	cursors: SweepCursorStore,
	name: string,
	hint: { readonly base: string; readonly page: string },
	read: PageHintRead,
	callsLeft: number,
): Promise<void> {
	if (read === "failed" || callsLeft < (read === "read" ? 1 : 2)) return;
	const key = `${name}${PAGE_CURSOR_SUFFIX}`;
	if (read === "unread") {
		let stored: string | null;
		try {
			stored = await cursors.read(key);
		} catch {
			// Logged by the store; the hint is optional.
			return;
		}
		const theirs = parsePageHint(stored);
		const ours = parseForwardCursor(hint.base);
		if (theirs !== null && ours !== null && Date.parse(theirs.at) >= Date.parse(ours.at)) return;
	}
	await cursors.write(key, JSON.stringify(hint));
}

/** Is `a` strictly ahead of `b`? `null` is the start of the collection. Of two places
 *  inside one instant neither is: only the database can order their ids. */
function cursorAhead(a: ForwardCursor, b: ForwardCursor | null): boolean {
	if (b === null || a.at !== b.at) return b === null || a.at > b.at;
	// The same instant: the whole of it is past any place inside it.
	return a.id === null && b.id !== null;
}

/**
 * The next FORWARD cursor after a walk. It NEVER moves back behind `previous`.
 *
 * A complete walk rewinds from its newest row by the overlap, as always — unless
 * that lands BEHIND where it started (#787 review). That happens when a budget-cut
 * walk had already stepped past the overlap, and rewinding there re-read, every
 * cadence, rows already worked through: a run of 400 same-instant rows was
 * re-walked for hours, and on Free a re-read bigger than one tick came back
 * incomplete. Such a walk instead takes the furthest place below that is ahead of
 * its start. The rows it no longer re-reads were stepped through by a cut walk,
 * which is ADR-0019's accepted residual (a row written late behind the cursor),
 * not new exposure; a quiet store whose overlap lands exactly on its start keeps it.
 *
 * A walk the budget CUT SHORT must still make progress: on a tight budget the rows
 * one tick handles can all fall inside the overlap, and rewinding by it would park
 * the cursor where it started — the leg would re-read the same rows every tick and
 * never reach the rest, which is the starvation every cursor here exists to
 * prevent. So it keeps the overlap only when that moves the cursor forward, and
 * otherwise steps to 1 ms before its newest handled row (`gt`, so that row's own
 * instant is re-read: a tie is never stepped over).
 *
 * And when even that does not move it — every row handled shares the instant the
 * cursor already stands at, because more rows share it than one tick handles
 * (#651) — the cursor goes INSIDE the instant, to the last handled row the query
 * still returns (`remains`): the walk is in the host's order, so every row before
 * it was handled, and a row the walk itself took out of the query (a released
 * redemption) could only be found again by comparing ids. If the walk took out
 * every row it handled, the cursor stays: those rows are gone from the query, so
 * the next read starts at the rows after them anyway.
 */
function nextCursorAfterWalk<T extends { createdAt?: string }>(
	handled: readonly { id: string; data: T }[],
	incomplete: boolean,
	previous: ForwardCursor | null,
	remains: (item: { id: string; data: T }) => boolean = () => true,
): ForwardCursor | null {
	const rewound = nextForwardCursor(handled);
	if (rewound === null) return null;
	const overlapped: ForwardCursor = { at: rewound, id: null };
	if (cursorAhead(overlapped, previous)) return overlapped;
	// Complete, and the overlap lands exactly where the walk started: unchanged.
	if (!incomplete && previous !== null && !cursorAhead(previous, overlapped)) return previous;
	const newest = nextForwardCursor(handled, 1);
	if (newest !== null && cursorAhead({ at: newest, id: null }, previous)) {
		return { at: newest, id: null };
	}
	const last = handled.findLast(remains);
	const at = last?.data.createdAt;
	return last !== undefined && typeof at === "string" ? { at, id: last.id } : previous;
}

/** The newest `createdAt` a window read, rewound by `overlapMs` — the next tick's
 *  lower bound. `null` for an empty window, which leaves the cursor where it was. */
function nextForwardCursor(
	items: readonly { data: { createdAt?: string } }[],
	overlapMs = CURSOR_OVERLAP_MS,
): string | null {
	let newest: string | null = null;
	for (const item of items) {
		const at = item.data.createdAt;
		if (typeof at !== "string") continue;
		if (newest === null || at > newest) newest = at;
	}
	if (newest === null) return null;
	const rewound = new Date(Date.parse(newest) - overlapMs);
	return Number.isNaN(rewound.getTime()) ? null : rewound.toISOString();
}

// ── the five completers ──────────────────────────────────────────────────────

/**
 * SKU-TRANSFER COMPLETION (ADR-0019 sweeper concern 5).
 *
 * A rename moves units between two `inventory/{sku}` documents while the decision
 * lives in a third (`product_commerce/{productId}`), so the intent is RECORDED in
 * the same compare-and-set that commits the new sku and whoever finds it finishes
 * it. This is the "whoever" of last resort.
 *
 * DISCOVERY GOES THROUGH PRODUCTS, not inventory, and that is forced rather than
 * chosen: `INVENTORY_COLLECTIONS` declares ZERO indexes, so `transferOut` is not a
 * queryable field and a stamped source sku cannot be found by asking for stamped
 * source skus. `product_commerce` declares `createdAt`, so the products are
 * scannable, and a product that owes nothing costs one already-fetched document
 * to rule out.
 *
 * AND THE CURSOR ROTATES, because `product_commerce` declares nothing that says
 * "this product has a pending rename" — there is no `holdsPendingAt` analogue to
 * narrow by, so the predicate cannot shrink as the work completes. A fixed
 * `createdAt ASC` scan would therefore re-read the oldest page every tick and
 * never reach a stranded carry on a catalog larger than one tick's budget. So the
 * cursor advances through the catalog and WRAPS at the end: every product is
 * visited within one rotation, whatever the catalog's size.
 */
async function sweepSkuTransfers(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
): Promise<{ count: number; incomplete?: true }> {
	const products = collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION);
	const from = await cursors.read(SKU_TRANSFER_CURSOR);
	const window = await scanWindow<ProductCommerceDoc>(
		products,
		{
			...(from === null ? {} : { where: { createdAt: { gt: from } } }),
			orderBy: { createdAt: "asc" },
		},
		options,
		budget,
	);
	let finished = 0;
	const walked = await walkWindow(window, budget, "sku-transfers", async (item) => {
		const sources = new Set<string>();
		for (const record of Object.values(item.data.pendingRenames ?? {})) sources.add(record.fromSku);
		for (const variant of Object.values(item.data.variants ?? {})) {
			for (const record of Object.values(variant.pendingRenames ?? {})) sources.add(record.fromSku);
		}
		// Nothing recorded: not a candidate, and not a read.
		if (sources.size === 0) return;
		finished += await stores.productCommerce.completeRecordedRenames(item.data.productId);
		// And the OTHER half of the same coupling: a carry whose product record was
		// already cleared can still have left `inventory/{fromSku}` stamped. One read
		// per source sku when there is no stamp, so it costs nothing in the common case.
		for (const sku of sources) {
			if (await stores.productCommerce.completePendingSkuTransfer(sku)) finished++;
		}
	});
	// WRAP at the end of the catalog; otherwise carry on from the newest row
	// HANDLED — which, when the budget stopped the walk, is short of the newest read.
	// The rotation is also what heals a row this pass stepped over at a page seam:
	// the next full turn reads it again.
	const next = window.reachedEnd && !walked.incomplete ? "" : lastCreatedAt(walked.handled);
	if (next !== null) await cursors.write(SKU_TRANSFER_CURSOR, next);
	return legResult(finished, walked.incomplete);
}

/** The last row's `createdAt` in an ASC window — the exact resume point, with no
 *  overlap, because this cursor's safety net is the rotation rather than a rewind. */
function lastCreatedAt(items: readonly { data: { createdAt?: string } }[]): string | null {
	const last = items.at(-1);
	const at = last?.data.createdAt;
	return typeof at === "string" ? at : null;
}

/**
 * `order_sku_index` HEAL (ADR-0019 sweeper concern 7 — derived pointers).
 *
 * The by-sku search arm reads these pointers, and they are DERIVED: an order is
 * truth, a pointer is a cache of one of its facts. A crash between the order write
 * and its pointer writes makes an order invisible to a sku search while remaining
 * perfectly valid everywhere else — the exact failure a derived pointer has, and
 * the reason it must be swept rather than trusted.
 *
 * CREATE-IF-ABSENT ONLY, via `compareAndSet(id, null, …)`: the heal never
 * overwrites an existing pointer, so it cannot clobber a live writer, and two
 * sweeps racing the same gap produce one pointer because exactly one wins the
 * guarded create. A pointer with no order is deliberately NOT deleted here —
 * that is a different concern with a different failure mode, and this leg's whole
 * claim is that it only ever adds what an order already says.
 *
 * THE WRITE AND THE AGREEMENT CHECK ARE THE ADAPTER'S. `EmdashOrderStore.healOrderSkuIndex`
 * runs the same create-if-absent and read-back its own write path does: a create that
 * did not apply is fine when the incumbent names the SAME order, and a conflict when
 * it names another. The heal REPORTS a conflict instead of throwing it, so this leg
 * records the anomaly, flags the order for reconciliation and carries on — the policy
 * stays here, the collection's write stays with the adapter that owns it. All of an
 * order's pointers are written before any of its conflicts is flagged, and a stop
 * between the two (the query ceiling, a failed flag) leaves the cursor in place, so
 * the next tick finds the pointers present, re-reports the conflicts and flags them.
 *
 * THE CURSOR ADVANCES rather than the window being pinned to `now - 48h`. A fixed
 * lower bound scanned `createdAt ASC` under a page budget can never reach the
 * NEWEST orders on a busy store — precisely the ones a crash just orphaned. The
 * lookback is now only the floor a cursor-less first run starts from.
 *
 * AN ORDER IS HEALED IN PARTS WHEN IT DOES NOT FIT (#798). Each distinct sku is up to
 * {@link SKU_POINTER_HEAL_CALLS} calls, and an order may fit no run at all: on Workers
 * Free the leg has about six to spend, and an order of eight skus can need sixteen. So
 * the calls left are checked before each pointer; when they run out the cursor stays
 * before the order, and its place is kept in the cadence state (`part`), which the tick
 * reads anyway and keeps a call back to write. Sizing the order up front (the walk's
 * `estimate`) would not do: the gate admits a walk's first unit whatever its size.
 */
async function healOrderSkuIndex(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	now: Date,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	part: {
		readonly read: () => SkuIndexPart | undefined;
		readonly keep: (part: SkuIndexPart) => void;
	},
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
	const floor = new Date(
		now.getTime() - (options.skuIndexLookbackMs ?? DEFAULT_SKU_INDEX_LOOKBACK_MS),
	).toISOString();
	const raw = await cursors.read(SKU_INDEX_CURSOR);
	const saved = parseForwardCursor(raw);
	const since: ForwardCursor = saved !== null && saved.at > floor ? saved : { at: floor, id: null };
	const anomalies: string[] = [];
	let written = 0;
	const hint =
		raw !== null && since === saved && since.id !== null
			? await readStoredPage(cursors, SKU_INDEX_CURSOR, raw)
			: NO_PAGE_HINT;
	const { window, search } = await readForwardWindow<OrderDoc>(
		orders,
		{ where: { createdAt: forwardBound(since) }, orderBy: { createdAt: "asc" } },
		since,
		hint.stored,
		() => true,
		"order-sku-index",
		options,
		budget,
	);
	const walked = await walkWindow(window, budget, "order-sku-index", async (item) => {
		const doc = item.data;
		const kept = part.read();
		const from = kept?.orderId === doc.orderId ? kept.from : 0;
		const healed = await stores.orderStore.healOrderSkuIndex(doc, {
			from,
			mayContinue: () => budget.remainingQueries() >= SKU_POINTER_HEAL_CALLS,
		});
		written += healed.written;
		// A pointer held by ANOTHER order is the conflict the adapter refuses to
		// overwrite: recorded on the order, not just in the summary.
		for (const { pointerId, foundOrderId } of healed.conflicts) {
			anomalies.push(`${ORDER_SKU_INDEX_COLLECTION}/${pointerId}: held by ${foundOrderId}`);
			await stores.orderStore.flagReconciliation(
				toOrderId(doc.orderId),
				`sku pointer ${pointerId} is held by order ${foundOrderId}`,
			);
		}
		// Kept only after the flags: a stop before this heals the same part, and flags it,
		// again. An order finished in parts keeps its place past its last sku: the cursor
		// rests just before the newest row, so the next run reads that order again, and
		// would otherwise re-check it from its first sku, over as many runs.
		const done = healed.resumeAt === null;
		const reached = healed.resumeAt ?? orderSkuKeys(doc).length;
		if (reached > from && (from > 0 || !done)) part.keep({ orderId: doc.orderId, from: reached });
		if (!done) return "stop";
	});
	// A window cut at the page budget has more behind it, whatever the walk did.
	const incomplete = walked.incomplete || !window.reachedEnd;
	const next = nextCursorAfterWalk(walked.handled, incomplete, saved);
	if (next !== null && serializeForwardCursor(next) !== raw) {
		// Not saved: the place is not this run's to give a page hint for.
		if ((await cursors.write(SKU_INDEX_CURSOR, serializeForwardCursor(next))) === false) {
			return legResult(written, incomplete, anomalies);
		}
	}
	await writeStoredPage(
		cursors,
		SKU_INDEX_CURSOR,
		hint,
		raw,
		next,
		walked.handled,
		window,
		search,
		budget,
	);
	return legResult(written, incomplete, anomalies);
}

/**
 * PARTIAL ADOPT/COMMIT/RELEASE COMPLETION (D2, ADR-0019 sweeper concern 3).
 *
 * An order's holds are adopted, committed and released one reservation at a time,
 * and the SET of those per-id writes is not atomic with the order flip that decided
 * them. So the flip records its INTENT on the order — the reservation ids, and a
 * `completedAt` that stays null while work is owed — and `holdsPendingAt` carries
 * the earliest such intent as a DECLARED INDEX. That index is this leg's whole
 * discovery: the orders with outstanding hold work are exactly the orders whose
 * `holdsPendingAt` is at or before now.
 *
 * NO CURSOR HERE, and that is the point of the field: `holdsPendingAt` goes NULL
 * once the order owes nothing, so the predicate narrows by itself as the work
 * completes. A tick that runs out of budget leaves the remainder still matching,
 * and the next tick starts with them.
 *
 * HAZARD 1 lives here and is respected by construction: the completers below work
 * from the order's own intent, check its state, and stamp the intent once its ids
 * are settled. An inventory batch called from here would do neither of the last two.
 *
 * HAZARD 2 is handled below the calls: their guard reads a non-versioned `get`, so
 * a `lost` id is re-judged against the order's CURRENT state before it counts as an
 * anomaly — and one that survives is WRITTEN TO THE ORDER, not merely returned.
 *
 * A CANCELLATION'S PENDING RESTOCK rides the same index (issue #364): a paid order's
 * cancel restocks only after its flip lands, and the flip records the restock it
 * owes (`cancellation.restockPending`), which `holdsPendingAt` counts. So when that
 * restock failed, this leg finishes it through the domain's
 * `finishCancellationRestock` — under the keys the flip recorded, so a racing replay
 * moves nothing twice. A failure is an anomaly for this row only: the marker stays,
 * the order stays in the index, and the next tick retries it. A line the inventory no
 * longer knows is flagged on the order, because nobody else will see it.
 */
async function completeHoldIntents(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	nowIso: string,
	options: CommerceSweepOptions,
	budget: LegBudget,
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
	const anomalies: string[] = [];
	let completed = 0;
	const window = await scanWindow<OrderDoc>(
		orders,
		{ where: { holdsPendingAt: { lte: nowIso } }, orderBy: { holdsPendingAt: "asc" } },
		options,
		budget,
	);
	const walked = await walkWindow(
		window,
		budget,
		"hold-intents",
		async (item) => {
			const id = toOrderId(item.data.orderId);
			const adoption = await stores.orderStore.completeHoldAdoption(id);
			// Issue #599: a cancel or expiry landed between this adoption's read and its
			// adopt, and the completer released the holds it had just claimed for the
			// dead order. Healed, not an anomaly — but worth a line in the log.
			if (adoption.releasedFor !== null) {
				console.warn(
					`[otta] cron sweep: released holds adopted for ${adoption.releasedFor} order ${item.data.orderId} (#599)`,
				);
			}
			const attempts = [
				{ kind: "adopt" as const, result: adoption },
				{ kind: "commit" as const, result: await stores.orderStore.completeHoldCommit(id) },
				{ kind: "release" as const, result: await stores.orderStore.completeHoldRelease(id) },
			];
			completed += attempts.filter((attempt) => attempt.result.completed).length;
			const owed = item.data.cancellation?.restockPending ?? null;
			// A backed-off restock waits for its `retryAt`, even when another intent on
			// the same order brought the row into this scan early.
			if (owed !== null && (owed.retryAt === undefined || owed.retryAt <= nowIso)) {
				const restocked = await finishRestockOwed(stores, id);
				anomalies.push(...restocked.anomalies);
				if (restocked.finished) completed++;
			}
			const returnOwed = (item.data.returns ?? []).some(
				(recorded) => (recorded.restockPending ?? null) !== null,
			);
			if (returnOwed) {
				const finished = await finishReturnRestock(
					{
						orderStore: stores.orderStore,
						inventoryStore: stores.inventory,
						logger: CONSOLE_LOGGER,
					},
					id,
				);
				if (finished.failure !== null) anomalies.push(`${item.data.orderId}:return-restock`);
				if (finished.finished) completed++;
			}
			const lost = attempts.filter((attempt) => attempt.result.lost.length > 0);
			if (lost.length === 0) return;
			// HAZARD 2. The completers decided from a non-versioned read; re-read the
			// order NOW and keep only the losses that are still the order's problem.
			const current = await orders.get(item.data.orderId);
			const state = current === null ? null : current.state;
			if (state === null) return;
			const real: string[] = [];
			for (const attempt of lost) {
				if (!INTENT_OWNER_STATE[attempt.kind].includes(state as OrderState)) continue;
				for (const reservationId of attempt.result.lost) {
					anomalies.push(`${item.data.orderId}:${attempt.kind}:${reservationId}`);
					real.push(`${attempt.kind} ${reservationId}`);
				}
			}
			// ADR-0019 §7.13: an anomaly must always be RECORDABLE. The hook's return
			// value is not a record — the cron executor discards it — so the finding goes
			// onto the order, where an operator (and the admin's reconciliation surface)
			// will actually meet it.
			if (real.length > 0) {
				await stores.orderStore.flagReconciliation(
					id,
					`cron sweep: hold reservations lost while the order was ${state} — ${real.join(", ")}`,
				);
			}
		},
		holdIntentCost,
	);
	return legResult(completed, walked.incomplete, anomalies);
}

/**
 * Finish one cancelled order's pending restock (issue #364). `finished` when this
 * call closed it; a failure is logged and is an anomaly, and the order stays in
 * `holdsPendingAt` (backed off once flagged) for a later tick. Lines it could not
 * return (a deleted sku) are flagged on the order — the operator who cancelled it
 * has long since left the page — unless another flag is already there, which is
 * never overwritten: that, like a stuck-restock flag the domain could not write, is
 * reported as an anomaly instead.
 */
async function finishRestockOwed(
	stores: InProcessCommerceStores,
	orderId: OrderId,
): Promise<{ finished: boolean; anomalies: string[] }> {
	try {
		const res = await finishCancellationRestock(
			{ orderStore: stores.orderStore, inventoryStore: stores.inventory, logger: CONSOLE_LOGGER },
			orderId,
		);
		const anomalies: string[] = [];
		if (res.flagSkipped !== null) {
			// Another flag is on the order; it is never overwritten. Reported here instead.
			anomalies.push(`${orderId}:restock-flag-skipped: ${res.flagSkipped}`);
		}
		if (res.failure !== null) {
			// Counted on the order, which is flagged (and backed off) after a few in a
			// row — the domain's CANCELLATION_RESTOCK_FLAG_AFTER; this tick only logs it.
			console.error(`[otta] cron sweep: the pending restock of cancelled order ${orderId} failed`, {
				error: res.failure,
			});
			anomalies.push(`${orderId}:restock`);
			return { finished: false, anomalies };
		}
		if (res.restockSkipped.length > 0) {
			const lines = res.restockSkipped
				.map((skip) => `${skip.sku} ×${String(skip.quantity)}`)
				.join(", ");
			const text = `cron sweep: the cancellation's restock could not return ${lines} (no inventory row) — adjust stock by hand`;
			// Never over a flag something else wrote: report it instead.
			if ((res.order?.reconciliationFlag ?? null) === null) {
				await stores.orderStore.flagReconciliation(orderId, text);
			} else {
				anomalies.push(`${orderId}:restock-flag-skipped: ${text}`);
			}
		}
		return { finished: res.finished, anomalies };
	} catch (err) {
		console.error(`[otta] cron sweep: the pending restock of cancelled order ${orderId} failed`, {
			error: err instanceof Error ? err.message : String(err),
		});
		return { finished: false, anomalies: [`${orderId}:restock`] };
	}
}

/**
 * What completing one order's outstanding hold intents costs, from the document in
 * hand: the three completers' order reads, then per reservation id of each
 * OUTSTANDING intent a settle (about seven calls: the index, the aggregate, the key,
 * the terminal state, the prune) and the intent's stamp (two). A pending
 * cancellation restock adds its reads and its marker write (four) and a keyed
 * restock per line (about six: the key claim, the stock row, the ledger). A ten-line
 * order owes far more than the one-line unit `LEG_QUERY_COSTS` measures, and the
 * gate must know before it starts the row, not after (QA2 M2).
 *
 * An outstanding ADOPTION is costed on its worst path (issue #599): a cancel or expiry
 * lands under the adopt, so the completer re-reads the order and releases what it
 * just adopted. Measured in `cron-leg-costs.test.ts` at one and three lines, that
 * path runs `n + 1` calls past the settle-shaped estimate (14 against 12, 30 against
 * 26) — the re-read plus about one per id, since the per-id seven already over-covers
 * the adopt itself.
 */
/** What {@link holdIntentCost} reads of an order document: structural, so the
 *  export does not put a store-emdash type in the plugin's declarations. */
interface HoldIntentCostView {
	readonly holdsAdopted?: HoldIntentCostIntent | null;
	readonly holdsCommitted?: HoldIntentCostIntent | null;
	readonly holdsReleased?: HoldIntentCostIntent | null;
	readonly cancellation?: {
		readonly restockPending?: { readonly lineIds: readonly unknown[] } | null;
	} | null;
	readonly returns?: ReadonlyArray<{
		readonly restockPending?: { readonly lines: readonly unknown[] } | null;
	}>;
}
interface HoldIntentCostIntent {
	readonly reservationIds: readonly unknown[];
	readonly completedAt: string | null;
}

export function holdIntentCost(item: { data: HoldIntentCostView }): number {
	let calls = 3;
	for (const intent of [
		item.data.holdsAdopted,
		item.data.holdsCommitted,
		item.data.holdsReleased,
	]) {
		if (intent === undefined || intent === null || intent.completedAt !== null) continue;
		calls += 7 * intent.reservationIds.length + 2;
		if (intent === item.data.holdsAdopted) calls += intent.reservationIds.length + 1;
	}
	const restock = item.data.cancellation?.restockPending ?? null;
	if (restock !== null) calls += 6 * restock.lineIds.length + 4;
	for (const recorded of item.data.returns ?? []) {
		const pending = recorded.restockPending ?? null;
		if (pending !== null) calls += 6 * pending.lines.length + 4;
	}
	return calls;
}

/**
 * REPORTING ROLLUP HEAL (D3 item 4).
 *
 * The daily rollup is a different aggregate from the orders it counts, so a crash
 * between an order's write and its rollup delta leaves the day wrong. `reconcile`
 * recomputes a day from the orders themselves and rewrites it only when it differs,
 * which is what makes re-reconciling affordable.
 *
 * MORE THAN ONE DAY, deliberately. The first cut reconciled exactly `now - 24h` and
 * nothing else, so a day lost to a deploy outage, a paused cron or a day whose
 * reconcile kept failing was never healed by any later tick — the one gap the leg
 * exists to close was the one it could not close. A cursor now records the last day
 * healed and the leg walks forward from there.
 *
 * THE LIVE DAY IS NEVER RECONCILED FROM A SCHEDULE — that is the reporting store's
 * own rule (a live day is reconciled on demand) — so the walk always stops at the
 * CLOSED day, and the closed day itself is re-done on every tick because orders
 * from it can still settle. Everything older is healed once and left alone.
 *
 * BOUNDED AT BOTH ENDS. A cursor-less first run reaches back `reportingBackfillDays`
 * and no further (older than that is a backfill, not a sweep), and one tick
 * reconciles at most `reportingMaxDaysPerTick` days — the reporting store's own
 * docs ask a caller sweeping history to chunk it, because its page budget is per
 * day but its latency is not.
 *
 * ONE DAY PER BUDGET CHECK. A day is the unit: the budget is asked before each,
 * and the cursor records the last day FINISHED, so a tick that runs out part-way
 * keeps the days it finished and the next tick resumes at the first it did not. (The
 * closed day is the last of every walk, so a walk cut short simply re-does it on
 * the tick that completes.)
 *
 * AND ONE DAY IS BOUNDED BY THE CALLS THE LEG HAS LEFT (QA2 M2). A day's FIRST heal
 * absorbs every live rollup claim the day's orders made — two calls each — inside
 * one `reconcile`, and QA logged that as one tick of 334 queries against a budget of
 * 30. So each day is reconciled by a store whose page budget (`maxReconcilePages`:
 * one unit per page of orders or claims, and per claim absorbed) is what the leg
 * can still afford. A day that runs out ABSORBING has made progress — every claim
 * it absorbed stays absorbed and is skipped next time — so it is `incomplete` and
 * resumes next tick; the cursor does not move past it. A day whose orders cannot
 * even be READ within the most this budget could ever give the leg is too big for
 * the setting, and fails loudly (stamped, retried at the cadence) rather than
 * overrunning: raise "Background work per minute".
 */
async function healReportingRollups(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	now: Date,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	queryBudget: number,
	indexBuildHold: boolean,
): Promise<{ count: number; incomplete?: true; deferred?: true; anomalies?: readonly string[] }> {
	const closed = dayKey(new Date(now.getTime() - DAY_MS));
	// The Free daily backfill cap, spent whole on the day a new index layout is built.
	const dailyCap = indexBuildHold ? 0 : reportingBackfillDailyCap(queryBudget);
	/** A refresh that passed over a day for want of room reports the leg deferred, so it
	 *  ages to the head of a later tick (unless it has an anomaly to log). */
	const refreshOutcome = (
		count: number,
		refreshed: { incomplete: boolean; anomalies: string[]; skippedShort: boolean },
	) =>
		refreshed.skippedShort && refreshed.anomalies.length === 0
			? { ...legResult(count, true), deferred: true as const }
			: legResult(count, refreshed.incomplete, refreshed.anomalies);
	const floor = addDays(
		closed,
		-(options.reportingBackfillDays ?? DEFAULT_REPORTING_BACKFILL_DAYS),
	);
	const saved = await cursors.read(REPORTING_CURSOR);
	const refresh = parseRefreshState(await cursors.read(REPORTING_REFRESH_CURSOR));
	// TAKING TURNS (#572 review). On the Workers Free preset this leg has about nine
	// calls a run, and the walk, the month/lines refresh and the verifier do not fit in
	// one. Once the walk has caught up (the closed day is already reconciled), its only
	// job is re-checking that day, and it alternates with the verifier. While the
	// refresh has work left (an upgrade's backfill) the refresh takes three runs in
	// four and the fourth is that alternation's, so neither the re-check nor the
	// verifier stops for the length of a backfill. A newly closed day is always walked.
	const caughtUp = saved !== null && saved >= closed;
	const maintenanceTurn = !refresh.pending || refresh.turn >= REPORTING_PENDING_TURNS - 1;
	const mode: "walk" | "refresh" | "verify" = !caughtUp
		? "walk"
		: !maintenanceTurn
			? "refresh"
			: refresh.verifyTurn
				? refresh.pending
					? "verify"
					: "refresh"
				: "walk";
	if (mode === "verify") {
		const state = { ...refresh };
		const anomalies: string[] = [];
		const lister = new EmdashReportingStore({ storage, clock: stores.clock });
		const repaired = await verifyReportingRollups(
			lister,
			() =>
				new EmdashReportingStore({
					storage,
					clock: stores.clock,
					maxReconcilePages: reconcileUnitsFor(budget.remainingQueries()),
				}),
			state,
			budget,
			dayKey(now),
			new Date(now.getTime() - REPORTING_SETTLE_MS).toISOString(),
			anomalies,
			dailyCap,
		);
		await writeRefreshState(cursors, refresh, { ...state, verifyTurn: false, turn: 0 });
		// The refresh still has work: due again next tick.
		return legResult(repaired, true, anomalies);
	}
	if (mode === "refresh") {
		const refreshed = await refreshReportingRollups(
			storage,
			stores,
			now,
			refresh,
			budget,
			queryBudget,
			dailyCap,
		);
		await writeRefreshState(cursors, refresh, {
			...refreshed.state,
			pending: refreshed.incomplete,
			// A refresh turn inside a backfill counts towards the maintenance turn; one
			// outside it is the verifier's half of the alternation.
			verifyTurn: refresh.pending ? refresh.verifyTurn : false,
			turn: refresh.pending ? refresh.turn + 1 : 0,
		});
		return refreshOutcome(refreshed.count, refreshed);
	}
	// `YYYY-MM-DD` compares lexicographically exactly as it compares chronologically.
	let from = saved === null ? floor : addDays(saved, 1);
	if (from < floor) from = floor;
	if (from > closed) from = closed;
	const span = (options.reportingMaxDaysPerTick ?? DEFAULT_REPORTING_MAX_DAYS_PER_TICK) - 1;
	const capped = addDays(from, Math.max(span, 0));
	const to = capped < closed ? capped : closed;
	const gate = budget.gate(0, LEG_QUERY_COSTS["reporting-heal"].unit);
	let written = 0;
	let finished: string | null = null;
	let incomplete = false;
	for (let day = from; day <= to; day = addDays(day, 1)) {
		if (!gate()) {
			incomplete = true;
			break;
		}
		const units = reconcileUnitsFor(budget.remainingQueries());
		const bounded = new EmdashReportingStore({
			storage,
			clock: stores.clock,
			maxReconcilePages: units,
		});
		try {
			const result = await bounded.reconcile({
				from: `${day}T00:00:00.000Z`,
				to: `${day}T23:59:59.999Z`,
			});
			written += result.documentsWritten;
			finished = day;
		} catch (err) {
			if (!isScanPageLimitError(err)) throw err;
			// Out of calls for this day. Absorbing, it made progress: resume next tick.
			if (
				err.operation === "absorbReportingClaims" ||
				units < reconcileUnitsFor(queryBudget * 0.9)
			) {
				incomplete = true;
				break;
			}
			throw new Error(
				`reporting-heal: ${day} is too large to reconcile within one tick's query budget` +
					` (${String(queryBudget)}): its orders alone need more than ${String(units)} pages.` +
					' Raise "Background work per minute" (DEPLOYMENT.md §5)',
				{ cause: err },
			);
		}
	}
	// One write for the walk, naming the last day FINISHED: a cut-short walk
	// resumes at the first day it did not reach.
	if (finished !== null) await cursors.write(REPORTING_CURSOR, finished);
	if (incomplete) return legResult(written, incomplete);
	const refreshed = await refreshReportingRollups(
		storage,
		stores,
		now,
		refresh,
		budget,
		queryBudget,
		dailyCap,
	);
	await writeRefreshState(cursors, refresh, {
		...refreshed.state,
		pending: refreshed.incomplete,
		verifyTurn: caughtUp,
		turn: 0,
	});
	return refreshOutcome(written + refreshed.count, refreshed);
}

/** The refresh's own cursor: the verifier's walk, and whose turn it is. */
const REPORTING_REFRESH_CURSOR = "reporting-refresh";

interface RefreshState {
	/** The last month and day the verifier re-checked. */
	month: string | null;
	day: string | null;
	/** Whether the verifier's day goes before its months this run. */
	dayFirst: boolean;
	/** The last refresh left work: the walk, once caught up, steps aside. */
	pending: boolean;
	/** The walk ran last time and has caught up: this run is the verifier's. */
	verifyTurn: boolean;
	/** Refresh runs since the last walk-or-verifier turn, while the refresh has work. */
	turn: number;
	/** The UTC day {@link builtToday} counts for (`YYYY-MM-DD`), or `null`. */
	builtOn: string | null;
	/** Day lines built on {@link builtOn}: the Free daily backfill cap's count. */
	builtToday: number;
	/**
	 * Days whose build ran out of room on a tick that could not give it the whole of
	 * {@link reportingDayBuildUnits}, though it would fit in that, with the units each
	 * needs (`dayBuildPages`): each is tried again only on a tick that can give it that
	 * many, and passed over (not spent on) until then, so a loaded tick goes to the days
	 * behind it instead.
	 */
	short: { day: string; need: number }[];
	/** Builds in a row that ran out of room though given the whole of
	 *  {@link reportingDayBuildUnits}, by day: the backstop that marks a day the sizing
	 *  got wrong (`REPORTING_BUILD_STRIKES`). */
	strikes: { day: string; n: number }[];
}

/** While the refresh has work, one run in this many is the walk's or the verifier's. */
const REPORTING_PENDING_TURNS = 4;

/** The refresh state; a lost or garbled one starts the verifier's walk again. */
function parseRefreshState(raw: string | null): RefreshState {
	const fresh: RefreshState = {
		month: null,
		day: null,
		dayFirst: false,
		pending: false,
		verifyTurn: false,
		turn: 0,
		builtOn: null,
		builtToday: 0,
		short: [],
		strikes: [],
	};
	if (raw === null) return fresh;
	try {
		const parsed = JSON.parse(raw) as Partial<Record<keyof RefreshState, unknown>>;
		return {
			month: typeof parsed.month === "string" ? parsed.month : null,
			day: typeof parsed.day === "string" ? parsed.day : null,
			dayFirst: parsed.dayFirst === true,
			pending: parsed.pending === true,
			verifyTurn: parsed.verifyTurn === true,
			turn: typeof parsed.turn === "number" && parsed.turn >= 0 ? Math.floor(parsed.turn) : 0,
			builtOn: typeof parsed.builtOn === "string" ? parsed.builtOn : null,
			builtToday:
				typeof parsed.builtToday === "number" && parsed.builtToday >= 0
					? Math.floor(parsed.builtToday)
					: 0,
			short: dayCounts(parsed.short, "need"),
			strikes: dayCounts(parsed.strikes, "n"),
		};
	} catch {
		return fresh;
	}
}

/** A stored `{ day, <field> }[]`, garbled entries dropped, at most a batch of them. */
function dayCounts<K extends string>(
	raw: unknown,
	field: K,
): ({ day: string } & Record<K, number>)[] {
	if (!Array.isArray(raw)) return [];
	const out: ({ day: string } & Record<K, number>)[] = [];
	for (const entry of raw as unknown[]) {
		if (typeof entry !== "object" || entry === null) continue;
		const { day, [field]: n } = entry as Record<string, unknown>;
		if (typeof day !== "string" || typeof n !== "number" || !Number.isInteger(n) || n < 0) continue;
		out.push({ day, [field]: n } as { day: string } & Record<K, number>);
		if (out.length >= REPORTING_REFRESH_BATCH) break;
	}
	return out;
}

/** One write, and only when something changed. */
async function writeRefreshState(
	cursors: SweepCursorStore,
	before: RefreshState,
	after: RefreshState,
): Promise<void> {
	if (JSON.stringify(before) === JSON.stringify(after)) return;
	await cursors.write(REPORTING_REFRESH_CURSOR, JSON.stringify(after));
}

/** A refresh unit that ran out of budget or lost its race: the work is still there next tick. */
function deferrable(err: unknown): boolean {
	return isScanPageLimitError(err) || isStorageContentionError(err);
}

/** How many stale days, and stale months, one run of the refresh lists. */
const REPORTING_REFRESH_BATCH = 10;

/**
 * Runs in a row a day's build may run out of room though given the whole of
 * {@link reportingDayBuildUnits} before it is marked unbuildable (#660 review). The
 * sizing (`dayBuildPages`) marks a too-big day on its first failure; this is the
 * backstop for a day it gets wrong, so no day can head every batch forever. A legacy
 * day still absorbing its claims is allowed as many more runs as the absorbing takes.
 */
const REPORTING_BUILD_STRIKES = 3;

/**
 * Calls a refresh turn makes before its first day build: the walk's and the refresh's
 * cursor reads, and the stale-days listing (a page of dirty days, then one of unbuilt
 * ones). Measured in cron-reporting-refresh.test.ts, which builds a day at exactly
 * {@link reportingDayBuildUnits} on the Free preset.
 */
const REPORTING_REFRESH_ENTRY_CALLS = 4;

/**
 * The reconcile page units ONE day's lines build is given, at most — what the refresh
 * really has on a tick of its own: the leg's share of the budget (of the units' part of
 * it, once the commit window is kept out) less {@link REPORTING_REFRESH_ENTRY_CALLS},
 * as {@link reconcileUnitsFor} turns calls into units. On the Workers Free preset (30)
 * that is 6: a day of up to 500 orders.
 *
 * The build is capped at it and a day is judged unbuildable against it — the SAME
 * number, so a day either fits a tick of its own or is marked and announced (#660
 * review: judged against the whole share, 8 units, a 600-order day was neither built
 * nor marked, headed every batch, and no month was rebuilt again).
 */
export function reportingDayBuildUnits(queryBudget: number): number {
	const share = LEG_SHARES["reporting-heal"]?.queries ?? 1;
	return reconcileUnitsFor(
		Math.floor(unitQueriesFor(queryBudget) * share) - REPORTING_REFRESH_ENTRY_CALLS,
	);
}

/**
 * How far back the backfill builds day lines: the longest period a report reads, the
 * 400-day custom range ({@link MAX_REPORT_RANGE_DAYS}), and the previous period it is
 * compared with. An older day keeps being read from its orders, as it always was; a
 * custom range that far back is rare, and building it would cost every store its whole
 * history in rows written (DEPLOYMENT.md §5).
 */
export const REPORTING_LINES_HISTORY_DAYS = 2 * MAX_REPORT_RANGE_DAYS;

/**
 * At most this many day lines built per UTC day at any budget Workers Free can run
 * ({@link REPORTING_BACKFILL_CAPPED_BUDGET}, 50, or less), counted in the refresh state.
 * D1 Free allows 100,000 rows written a day, and once a store passes it every write
 * fails — add-to-cart and checkout included — until the UTC reset.
 *
 * What a build writes, by DEPLOYMENT.md's index-row model: every declared index is an
 * expression index over the whole shared `_plugin_storage` table, so a document write
 * costs about one row per index Otta declares (`COMMERCE_STORAGE_COLLECTIONS`: 49 with
 * #572's three) plus the table row, its primary key's autoindex and the host's list
 * index — about 52 rows. A day in one currency is three writes (the month touch before,
 * its day document, the touch after), in two currencies four: about 210 rows. 100 builds
 * is then about 21,000 rows written a day (16,000 in one currency). Not more: the
 * abandoned-cart prune (about 31,200) and the product reconcile (about 32,800) have
 * daily caps of their own on Free, and with all three running at once (about
 * 80,000–85,000) the store's own traffic still keeps about 15,000–20,000 of D1 Free's
 * 100,000. It builds newest first and starts the UTC day after the deploy
 * (`indexBuildHold`). Day documents exist only from the release that introduced them
 * (about 2026-09-07), so a store upgrading now has about 55 of them — one capped day. Only a store with a year of them would take about four days for the
 * trailing year, and the {@link REPORTING_LINES_HISTORY_DAYS} floor (at most 800 builds)
 * bounds it at about eight.
 * Overlapping ticks can pass the cap by at most one batch ({@link REPORTING_REFRESH_BATCH}).
 *
 * Paid has no daily rows-written limit (writes are billed per million), so a larger
 * budget has no cap.
 */
export const REPORTING_BACKFILL_DAYS_PER_DAY_FREE = 100;

/**
 * The largest query budget the daily backfill cap applies to: any budget Workers Free
 * can run (`WORKERS_FREE_MAX_QUERY_BUDGET`, 50), the same threshold as the
 * abandoned-cart prune's daily cap. A budget above it can only run on Workers Paid.
 */
export const REPORTING_BACKFILL_CAPPED_BUDGET = WORKERS_FREE_MAX_QUERY_BUDGET;

/** The daily backfill cap for a tick whose query budget is `queryBudget`: the Free cap
 *  at any budget Workers Free can run, none above it. */
export function reportingBackfillDailyCap(queryBudget: number): number | null {
	return queryBudget <= REPORTING_BACKFILL_CAPPED_BUDGET
		? REPORTING_BACKFILL_DAYS_PER_DAY_FREE
		: null;
}

/** Day builds today's cap (`dailyCap`, `null`: none) still allows. The stored count is
 *  today's only when it was counted today. */
function backfillAllowance(
	state: RefreshState,
	today: string,
	dailyCap: number | null,
): number | null {
	if (dailyCap === null) return null;
	return Math.max(0, dailyCap - (state.builtOn === today ? state.builtToday : 0));
}

/** Count one day build that wrote, against today's cap. */
function noteDayBuilt(state: RefreshState, today: string): void {
	if (state.builtOn !== today) {
		state.builtOn = today;
		state.builtToday = 0;
	}
	state.builtToday++;
}

/**
 * How long after its last touch a month may be rebuilt, and how long a claim may sit
 * unstamped before the refresh treats it as a crash residue. A writer touches a month
 * before and after its day write. The longest-lived writer is a Cron Trigger
 * invocation — this sweep's own expiry leg writes live rollup events — whose wall time
 * Cloudflare allows up to 15 minutes; a request is far shorter. Twenty minutes is that
 * and a margin, so a touch older than it has no write still to land. Only WHEN to
 * rebuild or heal depends on it: the recompute itself is safe against a live event
 * whatever the clock says.
 */
export const REPORTING_SETTLE_MS = 20 * 60_000;

/** Clean closed months the verifier rebuilds per run, round robin, room allowing. */
const REPORTING_VERIFY_MONTHS = 2;

/**
 * The refresh's unit costs, measured in cron-leg-costs.test.ts, which each of its
 * loops is admitted on — sized to the unit rather than to the leg's reconcile unit,
 * because on the Workers Free preset this leg's share left after its walk is smaller
 * than a reconcile unit and the refresh would otherwise never run there.
 *
 * A one-currency day's lines rebuilt: a page of its documents, a page of its orders,
 * the month touch before, the guarded write, the touch after.
 */
export const REPORTING_LINES_BUILD_CALLS = 5;

/** A month rebuilt: its document, its unstamped-claim count, a page of its days, the
 *  guarded write. A clean month that still matches its days skips the write. */
export const REPORTING_MONTH_BUILD_CALLS = 4;

/** The refresh state ({@link REPORTING_REFRESH_CURSOR}), read once and written once a run. */
const REPORTING_VERIFY_CURSOR_CALLS = 2;

/** A verifier day: the next day, then its lines' re-check — a page of its documents and
 *  a page of its orders; a repair adds the two touches and a write per currency. */
export const REPORTING_VERIFY_DAY_CALLS = 3;

/** Room a day re-check is admitted on: itself and a two-currency repair. */
const REPORTING_VERIFY_DAY_ROOM = REPORTING_VERIFY_DAY_CALLS + 4;

/**
 * What one full verifier run costs when it finds nothing wrong — the cursor, a page of
 * months, {@link REPORTING_VERIFY_MONTHS} month rebuilds that write nothing, and a day
 * re-check — measured in cron-leg-costs.test.ts. A tight tick does as much of it as fits
 * (a month or the day, alternating which goes first), so the walk advances on every
 * preset.
 */
export const REPORTING_VERIFY_CALLS =
	REPORTING_VERIFY_CURSOR_CALLS +
	1 +
	REPORTING_VERIFY_MONTHS * (REPORTING_MONTH_BUILD_CALLS - 1) +
	REPORTING_VERIFY_DAY_CALLS;

/**
 * THE MONTH GRAIN AND THE TOP-PRODUCTS LINES (issue #572; ADR-0041), after the heal's
 * walk.
 *
 * A long Reports period reads a clean `reporting_monthly` document for each whole
 * month instead of its days, and top products from the product lines the day and
 * month documents carry instead of scanning orders. Both are BUILT, so this keeps
 * them built:
 *
 * 1. CLOSED DAYS WHOSE LINES ARE STALE, NEWEST first (so the trailing year a report
 *    reads is built before older history): dirty ones (an order of the day entered or
 *    left the revenue set) and never-built ones. The never-built ones are the UPGRADE
 *    BACKFILL: nothing reads them wrong in the meantime (a report scans an unbuilt day's
 *    orders, as it always did), it only reads them dearer. Building a day dirties its
 *    month. A day whose orders are more than this leg could EVER read in one tick is
 *    marked unbuildable and announced, rather than heading every batch forever.
 * 2. DIRTY MONTHS before the current one (which a long period never covers whole) that
 *    have settled, rebuilt from their days. A month held off by a claim a crash left
 *    unstamped gets that claim's day recomputed and its settled claims stamped; one
 *    that is STILL held is announced and left for the next run, not retried every tick.
 * 3. THE VERIFIER, on a run with nothing else left to do: a cache trusted forever is
 *    only as good as every writer that ever touched its days, and some cannot be made
 *    to (a build older than #572 during a rollback; a writer that dies at the wrong
 *    instant). So it rebuilds {@link REPORTING_VERIFY_MONTHS} CLEAN closed months and
 *    re-checks one closed day's lines per run, round robin from a cursor, and announces
 *    any repair as an anomaly. At the slow cadence that re-checks every month within
 *    hours and a year of days within days.
 *
 * Found work left undone keeps the leg due next tick rather than at the slow cadence:
 * the backfill drains at the budget's pace.
 */
async function refreshReportingRollups(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	now: Date,
	saved: RefreshState,
	budget: LegBudget,
	queryBudget: number,
	dailyCap: number | null,
): Promise<{
	count: number;
	incomplete: boolean;
	anomalies: string[];
	state: RefreshState;
	/** It passed over a day this tick had too little room for (see `RefreshState.short`). */
	skippedShort: boolean;
}> {
	const state = { ...saved };
	let skippedShort = false;
	const done = (count: number, incomplete: boolean, anomalies: string[]) => ({
		count,
		incomplete,
		anomalies,
		state,
		skippedShort,
	});
	const today = dayKey(now);
	const thisMonth = today.slice(0, 7);
	const settled = new Date(now.getTime() - REPORTING_SETTLE_MS).toISOString();
	const lister = new EmdashReportingStore({ storage, clock: stores.clock });
	const boundedBy = (units: number): EmdashReportingStore =>
		new EmdashReportingStore({ storage, clock: stores.clock, maxReconcilePages: units });
	const bounded = (): EmdashReportingStore =>
		boundedBy(reconcileUnitsFor(budget.remainingQueries()));
	// A day build is capped at the units a tick of its own could give it, and judged
	// against the same number (see `reportingDayBuildUnits`).
	const buildUnits = reportingDayBuildUnits(queryBudget);
	const anomalies: string[] = [];
	let count = 0;

	// No room to even LOOK is not unfinished work: the refresh runs again at the leg's
	// cadence. Only work found and left undone keeps the leg due next tick.
	if (!budget.canStart(2, REPORTING_LINES_BUILD_CALLS)) {
		return done(count, false, anomalies);
	}
	// The Free daily cap (`REPORTING_BACKFILL_DAYS_PER_DAY_FREE`): a day's count is the
	// stored one only when it is today's. Spent, only the DIRTY days are listed — an
	// order of theirs moved, and they are few — and the backfill waits for the UTC reset
	// at the leg's cadence, not every tick.
	const allowance = backfillAllowance(state, today, dailyCap);
	const listLimit =
		allowance === null || allowance === 0
			? REPORTING_REFRESH_BATCH
			: Math.min(REPORTING_REFRESH_BATCH, allowance);
	const gate = budget.gate(0, REPORTING_LINES_BUILD_CALLS);
	const days = await lister.staleProductDays(today, listLimit, {
		notBefore: addDays(today, -REPORTING_LINES_HISTORY_DAYS),
		unbuilt: allowance !== 0,
	});
	let incomplete = days.length >= listLimit;
	// A listed day is either built, marked, or still stale: `short` and `strikes` keep
	// only the last. Only a full listing — dirty and unbuilt days, a whole batch of them —
	// drops the days it did not list. One cut short by the daily allowance (or, spent,
	// listing only the dirty days) leaves them as they were, so their strikes and needs
	// carry over to the run that lists them again (#668). A full listing that is itself
	// truncated (more stale days than a batch) still forgets the entries of the days
	// ranked past it, as it always has: they are re-learned when listed again.
	const listed = new Set(days);
	const fullListing = allowance === null || allowance >= REPORTING_REFRESH_BATCH;
	if (fullListing) {
		state.short = state.short.filter(({ day }) => listed.has(day));
		state.strikes = state.strikes.filter(({ day }) => listed.has(day));
	}
	const settle = (day: string): void => {
		state.short = state.short.filter((entry) => entry.day !== day);
		state.strikes = state.strikes.filter((entry) => entry.day !== day);
	};
	/** Record a listed day's entry. At most a batch of entries: when the ones a cut-short
	 *  listing kept fill it, an unlisted day's entry makes room for this listed one. */
	const keep = <T extends { day: string }>(entries: T[], entry: T): void => {
		if (entries.length >= REPORTING_REFRESH_BATCH) {
			const stale = entries.findIndex(({ day }) => !listed.has(day));
			if (stale === -1) return;
			entries.splice(stale, 1);
		}
		entries.push(entry);
	};
	const markUnbuildable = async (day: string, why: string): Promise<void> => {
		// It would head every batch forever: skip it, loudly. A report scans its orders,
		// as it always did; a delta that moves its lines lists it again.
		await lister.markProductsUnbuildable(day);
		settle(day);
		anomalies.push(
			`reporting ${day}: ${why} within one tick's query budget (${String(queryBudget)});` +
				' reports scan that day instead. Raise "Background work per minute" (DEPLOYMENT.md §5)',
		);
	};
	for (const day of days) {
		// Out of room: the months and the verifier still get what is left.
		if (!gate()) {
			incomplete = true;
			break;
		}
		const units = Math.min(buildUnits, reconcileUnitsFor(budget.remainingQueries()));
		const known = state.short.find((entry) => entry.day === day);
		if (known !== undefined && units < known.need) {
			// Not enough room for THIS day: the tick goes to the days behind it, and the leg
			// says it was deferred, so it ages to the head of a later tick and gets it.
			incomplete = true;
			skippedShort = true;
			continue;
		}
		try {
			const built = await boundedBy(units).rebuildDayProducts(day);
			settle(day);
			count += built.written;
			if (built.written > 0) noteDayBuilt(state, today);
		} catch (err) {
			if (!deferrable(err)) throw err;
			// Whatever happens below, the day is listed again next run unless it is marked;
			// the days behind it, the months and the verifier are not held up by it.
			incomplete = true;
			if (!isScanPageLimitError(err)) continue; // lost a race
			const size = await lister.dayBuildPages(day);
			// A legacy day needs a unit past its pages to absorb a claim, or it never moves.
			const need = size.legacy ? size.pages + 1 : size.pages;
			if (need > buildUnits) {
				await markUnbuildable(day, "too many orders to build its top-products lines");
				continue;
			}
			if (units < buildUnits) {
				// Short of budget this tick (another leg or the walk spent it).
				if (known !== undefined) known.need = need;
				else keep(state.short, { day, need });
				continue;
			}
			// It had the whole build and still ran out. Absorbing a legacy day's claims, that
			// is progress a later run keeps — but only so many runs' worth; otherwise the
			// sizing got the day wrong. Either way, past that many runs in a row, it is marked.
			const allowed =
				err.operation === "absorbReportingClaims" && size.legacy
					? Math.ceil(size.claims / Math.max(1, buildUnits - size.pages)) + REPORTING_BUILD_STRIKES
					: REPORTING_BUILD_STRIKES;
			const strike = state.strikes.find((entry) => entry.day === day);
			const n = (strike?.n ?? 0) + 1;
			if (n >= allowed) {
				await markUnbuildable(
					day,
					`its top-products lines ran out of room ${String(n)} runs in a row, though given the most a run can`,
				);
				continue;
			}
			if (strike !== undefined) strike.n = n;
			else keep(state.strikes, { day, n });
		}
	}

	if (!budget.canStart(1, REPORTING_MONTH_BUILD_CALLS)) return done(count, incomplete, anomalies);
	const monthGate = budget.gate(0, REPORTING_MONTH_BUILD_CALLS);
	const months = await lister.staleMonths(thisMonth, REPORTING_REFRESH_BATCH, settled);
	if (months.length >= REPORTING_REFRESH_BATCH) incomplete = true;
	for (const month of months) {
		if (!monthGate()) return done(count, true, anomalies);
		try {
			const outcome = await bounded().buildMonth(month, { touchedBefore: settled });
			if (outcome !== "held") {
				if (outcome === "built" || outcome === "repaired") count++;
				continue;
			}
			// Held off by an unstamped claim. A young one is an event in flight: it settles
			// by itself, and the month is rebuilt on a later run. An old one is a crash
			// residue: recompute its day (absorbing what the orders prove) and stamp the
			// claims that recompute could not prove, then try once more.
			const stuck = await lister.unstampedClaimDays(month, settled, 5);
			if (stuck.length === 0) continue;
			for (const day of stuck) {
				if (!monthGate(LEG_QUERY_COSTS["reporting-heal"].unit)) {
					return done(count, true, anomalies);
				}
				await bounded().reconcile({ from: `${day}T00:00:00.000Z`, to: `${day}T23:59:59.999Z` });
				// A read and a write per claim, out of what the leg has left; the rest next run.
				const stamping = await lister.stampSettledClaims(
					day,
					settled,
					Math.floor((budget.remainingQueries() - 2) / 2),
				);
				if (stamping.more) incomplete = true;
			}
			if (!monthGate()) return done(count, true, anomalies);
			const retried = await bounded().buildMonth(month, { touchedBefore: settled });
			if (retried === "built" || retried === "repaired") count++;
			else if (retried === "held") {
				// Backed off, not retried every tick: the next run (at the cadence) looks again.
				anomalies.push(
					`reporting ${month}: a rollup claim stays unstamped after its day (${stuck.join(", ")})` +
						" was recomputed; the month is read from its days until it settles",
				);
			}
		} catch (err) {
			if (!deferrable(err)) throw err;
			return done(count, true, anomalies);
		}
	}

	if (!incomplete) {
		count += await verifyReportingRollups(
			lister,
			bounded,
			state,
			budget,
			today,
			settled,
			anomalies,
			dailyCap,
		);
	}
	return done(count, incomplete, anomalies);
}

/**
 * THE VERIFIER (issue #572 review): rebuild the next {@link REPORTING_VERIFY_MONTHS}
 * built months and re-check the next closed day's product lines, from a cursor that
 * wraps. A rebuild of a clean month whose sums still match its days writes nothing; one
 * that does not match is repaired (guarded on `gen`, like any rebuild) and announced. A
 * day's lines are rebuilt from its orders the same way. Each unit is admitted only if it
 * (and a repair) still fits, and the day and the months take turns going first, so a
 * tick with room for one unit still advances both walks over successive runs. A unit
 * that runs out of budget or loses a race is skipped, not retried: the cursor moves
 * on, and the walk comes back round. Returns how many documents it repaired.
 */
async function verifyReportingRollups(
	lister: EmdashReportingStore,
	bounded: () => EmdashReportingStore,
	next: RefreshState,
	budget: LegBudget,
	today: string,
	settled: string,
	anomalies: string[],
	dailyCap: number | null,
): Promise<number> {
	const monthRoom = REPORTING_MONTH_BUILD_CALLS + 1;
	const fits = (calls: number): boolean =>
		budget.canStart(0, calls + REPORTING_VERIFY_CURSOR_CALLS / 2);
	if (!fits(REPORTING_VERIFY_CURSOR_CALLS / 2 + Math.min(monthRoom, REPORTING_VERIFY_DAY_ROOM))) {
		return 0;
	}
	const saved = { month: next.month, day: next.day };
	next.dayFirst = !next.dayFirst;
	let repaired = 0;

	const verifyMonths = async (): Promise<void> => {
		if (!fits(1 + monthRoom)) return;
		const thisMonth = today.slice(0, 7);
		let months = await lister.monthsAfter(saved.month, thisMonth, REPORTING_VERIFY_MONTHS);
		if (months.length === 0 && saved.month !== null) {
			if (!fits(1 + monthRoom)) return;
			months = await lister.monthsAfter(null, thisMonth, REPORTING_VERIFY_MONTHS);
		}
		for (const month of months) {
			if (!fits(monthRoom)) return;
			next.month = month;
			try {
				const outcome = await bounded().buildMonth(month, { touchedBefore: settled });
				if (outcome === "repaired") {
					repaired++;
					anomalies.push(
						`reporting ${month}: the month document disagreed with its days and was rebuilt`,
					);
				}
			} catch (err) {
				if (!deferrable(err)) throw err;
			}
		}
	};

	const verifyDay = async (): Promise<void> => {
		if (!fits(REPORTING_VERIFY_DAY_ROOM)) return;
		// A re-check that finds a day never built builds it: backfill writes, under the same
		// daily cap. Spent, the day re-checks wait for the UTC reset; the months do not.
		if (backfillAllowance(next, today, dailyCap) === 0) return;
		// Newest first, as the backfill builds days: the trailing year a report reads is
		// the first re-checked, and the walk wraps back to yesterday.
		let day = await lister.dayBefore(saved.day, today);
		if (day === null && saved.day !== null) {
			if (!fits(REPORTING_VERIFY_DAY_ROOM)) return;
			day = await lister.dayBefore(null, today);
		}
		if (day === null) return;
		next.day = day;
		try {
			const result = await bounded().rebuildDayProducts(day);
			if (result.written > 0) noteDayBuilt(next, today);
			if (result.repaired > 0) {
				repaired += result.repaired;
				anomalies.push(
					`reporting ${day}: top-products lines disagreed with the day's orders and were rebuilt`,
				);
			}
		} catch (err) {
			if (!deferrable(err)) throw err;
		}
	};

	if (next.dayFirst) {
		await verifyDay();
		await verifyMonths();
	} else {
		await verifyMonths();
		await verifyDay();
	}
	return repaired;
}

/**
 * The reconcile page budget the given calls can pay for. A unit is a page read (one
 * call) or a claim absorbed (two), and the reconcile also makes reads it does not
 * count (a pin and a commit per currency). A day spends at least three page units
 * (its currencies, its orders, its claims), so half of what is left, less two for
 * the uncounted reads, never lets the day spend more than the calls given — for a
 * day in one currency; a second currency can cost one more, which the tick's hard
 * ceiling still holds.
 */
function reconcileUnitsFor(calls: number): number {
	return Math.max(1, Math.floor((calls - 2) / 2));
}

function dayKey(at: Date): string {
	return at.toISOString().slice(0, 10);
}

function addDays(day: string, delta: number): string {
	return dayKey(new Date(Date.parse(`${day}T00:00:00.000Z`) + delta * DAY_MS));
}

/**
 * THE COUPON SWEEPER (ADR-0019 sweeper concern 6; the ratified INC-C4 brief
 * amendment).
 *
 * A redemption claims its once-only key, then claims a per-customer slot, then
 * bumps the coupon's global counter — three documents, no transaction. A checkout
 * that dies after the claim leaves a redemption holding a use and a slot for an
 * order that never became durable: the coupon looks exhausted, and the customer
 * looks like they already used it.
 *
 * WHAT IS RELEASED: a redemption no order holds (the domain's rule —
 * `reconcileCouponRedemptions` in `@urumi.ai/otta-domain` releases exactly what
 * `redemptionIsOrphaned` says of `orderHoldingRedemption`: no order by the
 * redemption's id, and none by its idempotency key that APPLIED its coupon, or a
 * key claimed but never created whose hold has lapsed), OR whose order is `expired`.
 *
 * THE KEY IS PEEKED, NOT RESOLVED (#598 review). `OrderStore.getByIdempotencyKey`
 * completes a key it finds still `claimed` — it writes the order, its by-sku
 * pointers and the key promotion, and reports the arrival to the rollups — so a
 * sweep calling it would conjure an order for a checkout that crashed mid-create,
 * which `expire-orders` would then mail a "Checkout expired" notice about. The leg
 * reads `peekByIdempotencyKey` instead. A `claimed` key is treated as the pending
 * order it would become: inside its hold it is set aside until `holdExpiresAt` (#644,
 * so it neither blocks rows behind it nor re-peeks every tick); past it the redemption
 * is released, because no order exists for `expire-orders` to list and free it. The
 * residual — a same-key replay arriving after that release, completing the claim and
 * paying for it — is the one this leg always had for this window (before #598 it judged
 * by `getById` alone, which released it too); it needs a crash mid-create and a replay
 * later than the grace.
 *
 * WHAT THE LOOKUP COSTS: one order read when the redemption's id names its order;
 * otherwise that miss, the key peek (the key, then the order it names) and — when
 * the key's order applied a coupon — one coupon read: four calls at worst, before
 * a release (`LEG_QUERY_COSTS["coupon-orphans"]`, measured in cron-leg-costs.test.ts).
 *
 * THE EXPIRED ARM IS THE RETRY FOR `expireOrders`, not a redundancy. That use-case
 * makes the guarded `pending → expired` flip durable FIRST and calls
 * `couponStore.releaseByOrder` after it; a crash between the two leaves an expired
 * order still holding its coupon use, and nothing else would ever free it —
 * `listExpirable` only returns pending orders, and an order that exists is not an
 * orphan. An expired order owes its coupon back by policy (expiry releases it), so
 * releasing here is completing owed work, and `release` is idempotent, so the
 * normal case (already released by `expireOrders`) finds no redemption holding a use.
 * A declined-and-abandoned order ends on exactly this path (ADR-0022). So does an
 * expiry whose release the tick could not afford: the sweep skips it BEFORE it
 * begins (`COUPON_RELEASE_CALLS`, #621), so the redemption is still here to free.
 *
 * A redemption is judged only once its order has LEFT `pending`: one whose order is
 * still pending past its hold (the expiry has not reached it yet) stops the walk,
 * and the cursor stays before it until `expire-orders` has flipped it — for an hour,
 * after which it is set aside (#643, below). One whose
 * order is still INSIDE its hold (#621: a same-key replay's order has a hold younger
 * than its redemption) — or whose claimed key is still inside its hold (#644) — is
 * also set aside (#644) so the stored cursor stays before it while the walk resumes
 * from `couponsSetAside.ahead` instead of re-judging the same rows on every budget-cut
 * tick, and jumps straight to the forward position once the row resolves. It used to
 * rely instead on `expire-orders` having run to the end in the same tick, and
 * deferred itself otherwise — which under an expiry backlog on the Workers Free
 * preset meant never (QA saw it deferred 180 ticks in a row, QA2 M2). The grace
 * window (`DEFAULT_COUPON_GRACE_MS`) is not shorter than the order hold
 * (`DEFAULT_CHECKOUT_TTL_MS`), so a redemption old enough to be judged has an order
 * that is due by then. The residual — the expiry's release crashing AND this
 * release then crashing — needs two faults.
 *
 * ONE STUCK ORDER DOES NOT HOLD THE STORE (#643). An order whose flip fails every time
 * never leaves `pending`, and stopping at it left every orphan behind it unfreed for
 * good. Once the order is `COUPON_STUCK_ORDER_MS` past its hold its redemption is SET
 * ASIDE instead: written down (`SweepState.couponsSetAside`) and walked past. So is one
 * that cannot be judged at all because reading it throws, which also ends that run and
 * fails the leg, as it always did. Nothing is released by being set aside: a pending
 * order may still be paid.
 *  - Every run looks at the ones set aside first. Their orders come in ONE batched read,
 *    so the ones still pending cost nothing more, and are reported. The rest are judged
 *    as any redemption is, before the walk goes on. One that throws again waits an hour,
 *    so it cannot take every run's allowance. When the batched read itself fails, they
 *    are judged one at a time and each waits an hour after, so an order the host cannot
 *    read keeps only its own redemption back.
 *  - The walk's own place is kept in the same record. The leg's stored cursor stays just
 *    before the oldest one set aside, so losing the record, or a release that does not
 *    know it, starts the walk there again: rows are judged twice, no use is lost.
 *  - At most `COUPON_SET_ASIDE_MAX`. Past that the walk stops, as it did at the first.
 *
 * `cancelled` is deliberately NOT released: `cancelOrder` releases no coupon, and a
 * sweeper that did would silently reverse that shipped policy an hour after the
 * fact, handing back a per-customer slot for a coupon a real order consumed. A
 * change to that policy belongs in an ADR, not in a sweeper. The one exception is
 * that ADR's own: a cash-on-delivery order cancelled by the AUTO-CANCEL (ADR-0044
 * §6, `cancelledBy` = `AUTO_CANCEL_ACTOR`) is owed its use back. Since review round
 * 2 the auto-cancel frees the use BEFORE it cancels, and retries the order itself
 * when that fails — so this arm is defence in depth (a redemption this walk has not
 * yet passed, released twice is a no-op), NOT the retry. It cannot be: the walk
 * judges a redemption once, usually while its order is still unpaid and live.
 *
 * WHY NOT JUST CALL `reconcileCouponRedemptions`. Its rule is reused verbatim and
 * its grace default is imported rather than re-picked, but its READ cannot be: it
 * calls `listRedemptionsCreatedBefore(cutoff)`, which collects EVERY redemption
 * still holding a use — up to a hundred thousand documents — on every run. That read is the leg's other blocking defect, because `holdsUse` stays
 * `"yes"` for a terminal `applied` redemption: the list is dominated by legitimate
 * redemptions that will never be released, sorted oldest-first, so any fixed-size
 * bite out of its head is permanently occupied by them and a new orphan is never
 * reached. (`state` is declared since #619, for the recount's counts, but filtering
 * on it would not help here: an `applied` redemption is exactly the live use the
 * walk must still judge.)
 *
 * SO THE WINDOW ADVANCES. The leg queries `coupon_redemptions` directly on the two
 * fields that ARE declared — `createdAt` and `holdsUse` — between a cursor and the
 * grace cutoff, and moves the cursor past everything it judged. A redemption ruled
 * live stays behind the cursor forever, which is correct: an order that exists now
 * exists for good, so it can never become an orphan later. An orphan is reached on
 * the tick that first sees it, whatever the collection's size.
 *
 * RELEASE is `CouponStore.release`, not a hand-rolled undo, and that matters: it
 * settles an ambiguous `bumping` redemption to a terminal state FIRST — rather than
 * guessing whether the counter was touched — then frees the per-customer slot, then
 * deletes the claim, and only decrements the global counter when the settled state
 * says it was actually consumed. Idempotent by construction: a second sweep finds
 * no redemption to release.
 *
 * WHAT THIS LEG DOES NOT DO: recount the global counter. ADR-0019 requires one,
 * because a release that dies between the guarded delete and the decrement leaves
 * `usesCount` one HIGH with nothing left for this leg to find. That is the
 * `coupon-recount` leg (#619, `recountCouponUses`).
 */
/** ADR-0044 §6: an order the COD auto-cancel cancelled — owed its coupon back. */
function autoCancelled(order: {
	state: OrderState;
	cancellation: { cancelledBy: string | null } | null;
}): boolean {
	return order.state === "cancelled" && order.cancellation?.cancelledBy === AUTO_CANCEL_ACTOR;
}

/** What judging one redemption came to: its use given back, kept for good, or not yet
 *  decided, because the order holding it is still pending or (`durable: false`) still
 *  being created. */
type RedemptionVerdict = "released" | "kept" | RedemptionHolder;

async function releaseOrphanedRedemptions(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	now: Date,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	record: {
		read(): CouponsSetAside | undefined;
		keep(next: CouponsSetAside | undefined): void;
	},
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const redemptions = collectionOf<CouponRedemptionDoc>(storage, COUPON_REDEMPTIONS_COLLECTION);
	const cutoff = new Date(
		now.getTime() - (options.couponGraceMs ?? DEFAULT_COUPON_GRACE_MS),
	).toISOString();
	const nowIso = now.toISOString();
	const stuckBefore = new Date(now.getTime() - COUPON_STUCK_ORDER_MS).toISOString();
	let released = 0;
	const judge = async (redemption: CouponRedemptionDoc): Promise<RedemptionVerdict> => {
		// By id, then by idempotency key (#598): a same-key checkout replay can persist
		// the order under another id than its redemption names, and that order holds it
		// — when it applied this coupon. The key is PEEKED: a claimed key is reported,
		// never completed (see above).
		const holder = await orderHoldingRedemption(stores, {
			orderId: toOrderId(redemption.orderId),
			idempotencyKey: toIdempotencyKey(redemption.idempotencyKey),
			couponId: redemption.couponId,
		});
		// A claim whose order was never created, still inside its hold, is judged
		// once the hold lapses — bounded, as a pending order's wait for expiry is.
		if (holder !== null && !holder.durable && !redemptionIsOrphaned(holder, nowIso)) {
			return holder;
		}
		const order = holder?.durable === true ? holder.order : null;
		// A PENDING order cannot be judged: it may yet become `expired`, which this leg
		// would then owe a release.
		if (holder !== null && order?.state === "pending") return holder;
		// No holder (or a lapsed claim) is an orphan; an EXPIRED order is owed its
		// coupon back and may have lost the release to a crash (see above), and so is a
		// COD order the AUTO-CANCEL cancelled (ADR-0044 §6: nobody chose to keep it —
		// defence in depth; the auto-cancel frees it first itself). Every other state keeps
		// it — `awaiting_payment` and `shipped_awaiting_payment` included: an unpaid
		// COD order is live and owns its use, so the walk passes it like a paid one
		// (review finding 2) rather than waiting on a hold deadline it never had.
		if (order !== null && order.state !== "expired" && !autoCancelled(order)) return "kept";
		await stores.couponStore.release(redemption.redemptionId);
		released++;
		return "released";
	};

	const stored = await cursors.read(COUPON_CURSOR);
	const storedPlace = parseForwardCursor(stored);
	const saved = record.read();
	const savedPlace = saved === undefined ? null : parseForwardCursor(saved.ahead);
	// The walk goes on from its own place, not from the stored cursor held back for the
	// ones set aside — unless a release that keeps no such record has moved that further.
	const fromStored =
		saved === undefined ||
		savedPlace === null ||
		(storedPlace !== null && cursorAhead(storedPlace, savedPlace));
	const raw = fromStored ? stored : saved.ahead;
	const from = fromStored ? storedPlace : savedPlace;

	/** Set aside, by document id: as they stood, less what this run settles. */
	const aside = new Map<string, SetAsideRedemption>();
	/** The orders among those still pending long past their hold. */
	const stuck = new Set<string>();
	let full = false;
	const report = (): string[] =>
		stuck.size === 0
			? []
			: [
					`${String(stuck.size)} order(s) still pending over an hour past the hold, each keeping its` +
						` coupon use until it expires: ${[...stuck].join(", ")}` +
						(full
							? `; ${String(COUPON_SET_ASIDE_MAX)} are set aside, the most there can be, so the walk waits`
							: ""),
				];
	if (saved !== undefined && raw !== null) {
		const looked = await recheckSetAside(storage, saved.rows, judge, now, budget);
		for (const row of looked.waiting) aside.set(row.id, row);
		for (const id of looked.stuck) stuck.add(id);
		// Kept now, so a walk that throws or is cut below does not judge them again.
		record.keep({ ahead: raw, rows: [...aside.values()] });
		// Each one judged is settled, put off by an hour, or (a claim whose order was never
		// created) waits out its hold, so the walk's turn comes.
		if (looked.spent) return legResult(released, true, report());
	}

	const createdAt = from === null ? { lt: cutoff } : { ...forwardBound(from), lt: cutoff };
	const hint =
		raw !== null && from?.id != null
			? await readStoredPage(cursors, COUPON_CURSOR, raw)
			: NO_PAGE_HINT;
	const { window, search } = await readForwardWindow<CouponRedemptionDoc>(
		redemptions,
		{ where: { createdAt, holdsUse: "yes" }, orderBy: { createdAt: "asc" } },
		from,
		hint.stored,
		(doc) => doc.holdsUse === "yes" && doc.createdAt < cutoff,
		"coupon-orphans",
		options,
		budget,
	);
	/** Write a redemption down and let the walk pass it. False when there is no room. */
	const setAside = (
		item: { id: string; data: CouponRedemptionDoc },
		orderId: string,
		retryAt?: string,
	): boolean => {
		if (aside.size >= COUPON_SET_ASIDE_MAX) full = true;
		if (full || orderId === "" || !isInstant(item.data.createdAt)) return false;
		aside.set(item.id, {
			id: item.id,
			orderId,
			createdAt: item.data.createdAt,
			...(isInstant(retryAt) ? { retryAt } : {}),
		});
		return true;
	};
	/** The claims this walk released: out of the `holdsUse` query from now on. */
	const gone = new Set<string>();
	/** What judging a redemption threw: it is set aside, and the run ends there. */
	let failure: { readonly err: unknown } | undefined;
	const walked = await walkWindow(window, budget, "coupon-orphans", async (item) => {
		if (failure !== undefined) return "stop";
		// Looked at above; the walk's overlap reads it again.
		if (aside.get(item.id)?.createdAt === item.data.createdAt) return;
		// Or a later try of the same checkout, which claims under the same id (`sameClaim`):
		// the one set aside is gone, and this one is judged like any other.
		aside.delete(item.id);
		let verdict: RedemptionVerdict;
		try {
			verdict = await judge(item.data);
		} catch (err) {
			if (isSweepQueryCeilingError(err) || !setAside(item, item.data.orderId)) throw err;
			failure = { err };
			return;
		}
		if (verdict === "released") gone.add(item.id);
		if (verdict === "released" || verdict === "kept") return;
		const { order, durable } = verdict;
		if (!durable) {
			// A claimed key still inside its hold (#644): set aside until `holdExpiresAt`
			// so it neither stops the walk nor re-peeks every tick while a backlog drains.
			return setAside(item, order.id, order.holdExpiresAt) ? undefined : "stop";
		}
		if (order.holdExpiresAt <= nowIso) {
			// Its hold lapsed: the expiry is about to reach it. Wait — the walk stops
			// here, the cursor stays before it. Not for ever (#643): one still pending
			// this long after is set aside, and the walk goes on.
			if (order.holdExpiresAt > stuckBefore) return "stop";
			stuck.add(order.id);
			return setAside(item, order.id) ? undefined : "stop";
		}
		// Still inside its hold (#621, #644): a same-key replay (#598) keeps the
		// redemption's first `createdAt` but gives the order a fresh hold, so the
		// redemption can be old enough to judge while its order is not due. Ruled
		// live, it fell behind the cursor for good, and an expiry whose release was
		// then skipped or cut left nothing to free it. Setting it aside keeps the
		// stored cursor before it while the walk resumes from `couponsSetAside.ahead`
		// — never re-judging the rows behind it on every budget-cut tick — and jumps
		// straight back to the forward position once the order resolves.
		return setAside(item, order.id) ? undefined : "stop";
	});
	// A window cut at the page budget has more behind it, whatever the walk did.
	const incomplete = walked.incomplete || !window.reachedEnd;
	// Only past what was JUDGED: a row the budget left unread or unvisited must still
	// be ahead of the cursor on the next tick. Inside an instant, only at a claim the
	// query still returns (see `nextCursorAfterWalk`).
	const next = nextCursorAfterWalk(walked.handled, incomplete, from, (item) => !gone.has(item.id));
	const place = next ?? from;
	// The stored cursor waits before the oldest one set aside (it is never moved back:
	// what is behind it was settled before that one was reached).
	let behind = place;
	for (const row of aside.values()) {
		const before = justBefore(row.createdAt);
		if (behind === null || cursorAhead(behind, before)) behind = before;
	}
	if (aside.size > 0 && storedPlace !== null && cursorAhead(storedPlace, behind)) {
		behind = storedPlace;
	}
	const cursorSaved =
		behind === null ||
		serializeForwardCursor(behind) === stored ||
		(await cursors.write(COUPON_CURSOR, serializeForwardCursor(behind))) !== false;
	// With none set aside the stored cursor alone says where the walk is — once saved.
	record.keep(
		place === null || (aside.size === 0 && (cursorSaved || saved === undefined))
			? undefined
			: { ahead: serializeForwardCursor(place), rows: [...aside.values()] },
	);
	// Not saved: the place is not this run's to give a page hint for.
	if (cursorSaved) {
		// Only at a claim the query still returns, as above: the page it was read with.
		await writeStoredPage(
			cursors,
			COUPON_CURSOR,
			hint,
			raw,
			next,
			walked.handled,
			window,
			search,
			budget,
		);
	}
	// After the place is kept, so the next run starts past it.
	if (failure !== undefined) throw failure.err;
	return legResult(released, incomplete, report());
}

/** The place 1 ms before `createdAt`, so that row and its whole instant are ahead. */
function justBefore(createdAt: string): ForwardCursor {
	return { at: new Date(Date.parse(createdAt) - 1).toISOString(), id: null };
}

/**
 * Look again at the redemptions set aside (#643): which still wait, and for which order
 * long past its hold. One batched read of their orders tells the ones still pending. The
 * others are read together, and each one still holding its use is judged by `judge`.
 * `spent`: that took the run's allowance, and the walk waits for the next one.
 */
async function recheckSetAside(
	storage: AdapterStorageAccess,
	rows: readonly SetAsideRedemption[],
	judge: (redemption: CouponRedemptionDoc) => Promise<RedemptionVerdict>,
	now: Date,
	budget: LegBudget,
): Promise<{ waiting: SetAsideRedemption[]; stuck: string[]; spent: boolean }> {
	const nowIso = now.toISOString();
	const retryAt = new Date(now.getTime() + COUPON_STUCK_ORDER_MS).toISOString();
	const waiting: SetAsideRedemption[] = [];
	const stuck: string[] = [];
	const wait = (row: SetAsideRedemption, order?: { holdExpiresAt: string }): void => {
		waiting.push(row);
		if (
			order !== undefined &&
			Date.parse(order.holdExpiresAt) <= now.getTime() - COUPON_STUCK_ORDER_MS
		) {
			stuck.push(row.orderId);
		}
	};
	const due: SetAsideRedemption[] = [];
	for (const row of rows) {
		if (row.retryAt !== undefined && row.retryAt > nowIso) wait(row);
		else due.push({ id: row.id, orderId: row.orderId, createdAt: row.createdAt });
	}
	const orders = await readMany(
		collectionOf<OrderDoc>(storage, ORDERS_COLLECTION),
		due.map((row) => row.orderId),
	);
	const moved: SetAsideRedemption[] = [];
	for (const row of due) {
		const order = orders?.get(row.orderId);
		if (order?.state === "pending") wait(row, order);
		else moved.push(row);
	}
	const redemptions = collectionOf<CouponRedemptionDoc>(storage, COUPON_REDEMPTIONS_COLLECTION);
	const claims = await readMany(
		redemptions,
		moved.map((row) => row.id),
	);
	const { unit } = LEG_QUERY_COSTS["coupon-orphans"];
	const gate = budget.gate(0, unit);
	let judged = false;
	let spent = false;
	for (const row of moved) {
		const known = claims?.get(row.id);
		if (claims !== undefined && !sameClaim(known, row)) continue;
		if (spent || !gate()) {
			spent = true;
			wait(row);
			continue;
		}
		judged = true;
		try {
			const claim = known ?? (await redemptions.get(row.id));
			if (!sameClaim(claim, row)) continue;
			const verdict = await judge(claim);
			if (verdict === "released" || verdict === "kept") continue;
			const { order, durable } = verdict;
			const deferUntil =
				orders === undefined
					? retryAt
					: !durable && isInstant(order.holdExpiresAt)
						? order.holdExpiresAt
						: undefined;
			wait(
				// Its order could not be read in the batch (waits an hour), or it is a
				// non-durable claim still inside its hold (waits until `holdExpiresAt`).
				{
					...row,
					orderId: order.id,
					...(deferUntil !== undefined ? { retryAt: deferUntil } : {}),
				},
				durable ? order : undefined,
			);
		} catch (err) {
			if (isSweepQueryCeilingError(err)) throw err;
			// Named by its order, never by its own id: that ends in the checkout key, which
			// holds the cart id (a bearer secret).
			console.error(
				`[otta] cron sweep coupon-orphans: the redemption of order ${row.orderId} could not be judged again; it waits an hour:`,
				err,
			);
			wait({ ...row, retryAt });
		}
	}
	// Room for the walk's page (and the place it starts from) and one redemption.
	return { waiting, stuck, spent: spent || (judged && !budget.canStart(2, unit)) };
}

/** Whether `claim` is the redemption set aside as `row`, still holding its use. Not when
 *  it was given back since; nor when a retry of the same checkout then claimed under the
 *  same document id: that one is new, and the walk judges it once it is old enough. */
function sameClaim(
	claim: CouponRedemptionDoc | null | undefined,
	row: SetAsideRedemption,
): claim is CouponRedemptionDoc {
	return claim?.holdsUse === "yes" && claim.createdAt === row.createdAt;
}

/** The documents `ids` name, in one call where the host can (up to 50 ids). `undefined`
 *  when they could not be read together (logged): one the host cannot read fails all. */
async function readMany<T>(
	collection: ReturnType<typeof collectionOf<T>>,
	ids: readonly string[],
): Promise<ReadonlyMap<string, T> | undefined> {
	const found = new Map<string, T>();
	if (ids.length === 0) return found;
	const unique = [...new Set(ids)];
	try {
		if (collection.getMany !== undefined) return await collection.getMany(unique);
		for (const id of unique) {
			const doc = await collection.get(id);
			if (doc !== null) found.set(id, doc);
		}
		return found;
	} catch (err) {
		if (isSweepQueryCeilingError(err)) throw err;
		console.error(
			"[otta] cron sweep coupon-orphans: the redemptions set aside could not be looked at together, so one at a time:",
			err,
		);
		return undefined;
	}
}

/** The most coupons one run of `coupon-recount` judges — rechecks and the rotation
 *  together — "a few", whatever the budget, so a large catalog is walked over many
 *  ticks, never in one. */
export const COUPON_RECOUNTS_PER_TICK = 10;

/** The most of those that may be RECHECKS, so the rotation always moves on: busy
 *  coupons whose drift keeps being voided could otherwise take every slot of every
 *  run, and the rest of the catalog would never be looked at. */
export const COUPON_RECOUNT_RECHECKS_PER_TICK = COUPON_RECOUNTS_PER_TICK - 2;

/** The host's page ceiling: the most rows one `query` returns. */
const COUPON_RECOUNT_SCAN_ROWS = 100;

/** The most drift observations the leg keeps between runs — its only bound. A
 *  coupon past it is simply observed again on its next turn. */
export const COUPON_RECOUNT_MAX_SEEN = 100;

/** A kept observation, with the coupon's code for the log line a correction writes. */
type SeenObservation = CouponUsesObservation & { readonly code?: string };

/** Where the rotation stands, and the drift each coupon showed at its last look. */
interface CouponRecountState {
	/** The host's keyset cursor for the page the rotation is in; null at the start
	 *  of a pass (the first page). */
	readonly cursor: string | null;
	/** How many of that page's rows are already judged. */
	readonly skip: number;
	readonly seen: Record<string, SeenObservation>;
}

/**
 * COUPON RECOUNT (issue #619): set each coupon's `usesCount` back to the uses its
 * redemptions actually hold.
 *
 * Nothing else heals a counter once it has drifted. It goes HIGH when a release is
 * cut between deleting its redemption and decrementing (a crash, or a tick's budget
 * on a deploy before #642), and when a release's settling
 * falls back to the witness; a capped coupon then refuses shoppers it has room for.
 * It goes LOW when a `+1` is lost. `coupon-orphans` cannot help with either: by the
 * time the counter is wrong, the redemption it would need to find is gone.
 *
 * THE JUDGING IS THE STORE'S (`CouponStore.recountUses`), and it is a two-look
 * protocol: a drift is only corrected when a second look, at least
 * `COUPON_RECOUNT_SETTLE_MS` after the first, finds the counter untouched and the
 * same drift. Between the looks the observation waits here, in the leg's cursor
 * record. The store's doc says why that, and the order of its reads, is what keeps a
 * recount from losing a redeem that races it or taking a released use twice.
 *
 * A RUN HAS TWO PHASES, sharing `COUPON_RECOUNTS_PER_TICK`:
 *
 * 1. RECHECKS. Every kept observation old enough to confirm is looked at again, by
 *    id, oldest first, up to `COUPON_RECOUNT_RECHECKS_PER_TICK`. So the second look
 *    comes one settle window after the first (give or take a cadence), however big
 *    the catalog: waiting for the rotation to come round again would take a full
 *    pass, and a busy coupon whose drift a redeem voids in between would never be
 *    confirmed on a big catalog. A kept observation leaves only by being judged
 *    (confirmed, replaced, or its coupon gone), never by age: a run on a starved
 *    Free tick can come long after the last, and dropping the observation then
 *    would only start the wait again.
 * 2. THE ROTATION through `coupons` in the host's own `(createdAt, id)` order, by its
 *    keyset cursor: one page read of the rest of the allowance, judged, and the
 *    place saved (the page's cursor, plus how many of its rows were judged when the
 *    budget cut the walk short), so a big catalog is spread over many ticks and any
 *    number of coupons sharing one `createdAt` is walked through. At the end it
 *    wraps, and the leg is stamped done for the cadence. A coupon already rechecked
 *    this run is passed over. A cursor the host refuses starts the pass again.
 *
 * A CORRECTION IS LOGGED THE MOMENT IT IS WRITTEN, by code and id, so nothing later
 * in the run can lose the line. A coupon whose recount THROWS is logged, passed over
 * (the rotation never stops on it for good: it is retried next pass) and ends the
 * run there; the cursor is still saved, so the coupons judged before it stay judged.
 *
 * NOT RECOUNTED: per-customer slots (a key's slot is released with its redemption,
 * so they do not drift the same way), and a use a PAID order holds whose redemption
 * an earlier sweep deleted (#598) — with the redemption gone there is no record to
 * count, and the counter agrees with the records.
 */
async function recountCouponUses(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	now: Date,
	cursors: SweepCursorStore,
	budget: LegBudget,
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const coupons = collectionOf<CouponDoc>(storage, COUPONS_COLLECTION);
	const raw = await cursors.read(COUPON_RECOUNT_CURSOR);
	const state = parseRecountState(raw);
	const nowIso = now.toISOString();
	const nowMs = now.getTime();
	const seen: Record<string, SeenObservation> = {};
	for (const [couponId, observation] of Object.entries(state.seen)) {
		// A time ahead of now could never settle; an unreadable one never parses.
		if (nowMs - Date.parse(observation.observedAt) >= 0) seen[couponId] = observation;
	}
	const anomalies: string[] = [];
	let corrected = 0;
	let failed = false;

	/** One coupon's look. False when it threw (logged, and the run ends there). */
	const judge = async (couponId: string, code: string | undefined): Promise<boolean> => {
		let result: CouponRecountResult;
		try {
			result = await stores.couponStore.recountUses(couponId, seen[couponId] ?? null, nowIso);
		} catch (err) {
			// The tick's hard ceiling is the runner's to report, never a coupon's fault.
			if (isSweepQueryCeilingError(err)) throw err;
			failed = true;
			// Forgotten, so a coupon that always throws cannot hold a recheck slot.
			delete seen[couponId];
			anomalies.push(
				`coupon ${code ?? "?"} (${couponId}): recount failed, passed over until next pass: ` +
					(err instanceof Error ? err.message : String(err)),
			);
			return false;
		}
		if (result.outcome !== "drift") {
			delete seen[couponId];
		} else if (couponId in seen || Object.keys(seen).length < COUPON_RECOUNT_MAX_SEEN) {
			seen[couponId] = code === undefined ? result.observation : { ...result.observation, code };
		}
		if (result.outcome === "corrected") {
			corrected++;
			console.error(
				`[otta] cron sweep coupon-recount ANOMALY coupon ${code ?? "?"} (${couponId}): ` +
					`usesCount ${String(result.from)} corrected to ${String(result.to)}` +
					" (the uses its redemptions hold)",
			);
		}
		return true;
	};

	// 1. Rechecks: the kept observations old enough to confirm, oldest first.
	const due = Object.values(seen)
		.filter((observation) => nowMs - Date.parse(observation.observedAt) >= COUPON_RECOUNT_SETTLE_MS)
		.toSorted((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
		.slice(0, COUPON_RECOUNT_RECHECKS_PER_TICK)
		.map((observation) => ({ id: observation.couponId, data: { code: observation.code } }));
	const rechecks = await walkWindow(
		{ items: due, reachedEnd: true, outOfTime: false },
		budget,
		"coupon-recount",
		async (item) => ((await judge(item.id, item.data.code)) ? undefined : "stop"),
	);
	const rechecked = new Set(rechecks.handled.map((item) => item.id));
	if (failed || rechecks.incomplete) {
		return await saveRecount(cursors, raw, { ...state, seen }, corrected, anomalies);
	}

	// 2. The rotation, with what the rechecks left of the allowance (at least two).
	const room = COUPON_RECOUNTS_PER_TICK - rechecks.handled.length;
	let page: Awaited<ReturnType<typeof coupons.query>>;
	try {
		page = await coupons.query({
			orderBy: { createdAt: "asc" },
			limit: Math.min(COUPON_RECOUNT_SCAN_ROWS, state.skip + room),
			...(state.cursor === null ? {} : { cursor: state.cursor }),
		});
	} catch (err) {
		if (!isInvalidCursorError(err)) throw err;
		// A cursor the host no longer reads: start the pass again from the top.
		anomalies.push(
			`rotation cursor refused, pass restarted: ${err instanceof Error ? err.message : String(err)}`,
		);
		return await saveRecount(cursors, raw, { cursor: null, skip: 0, seen }, corrected, anomalies);
	}
	const rows = page.items
		.slice(state.skip)
		.map((item) => ({ id: item.id, data: { code: item.data.code } }));
	const nextPage = page.hasMore ? (page.cursor ?? null) : null;
	const walked = await walkWindow(
		{ items: rows, reachedEnd: nextPage === null, outOfTime: false },
		budget,
		"coupon-recount",
		async (item) => {
			if (failed) return "stop";
			// Judged a moment ago; a second look now would only keep the first.
			if (rechecked.has(item.id)) return;
			// A throw is HANDLED — the cursor passes it — and the run stops after it.
			await judge(item.id, item.data.code);
		},
		(item) => (rechecked.has(item.id) ? 0 : COUPON_RECOUNT_CALLS),
	);
	const pageDone = walked.handled.length === rows.length;
	const wrapped = pageDone && nextPage === null;
	const next: CouponRecountState = pageDone
		? { cursor: nextPage, skip: 0, seen }
		: { cursor: state.cursor, skip: state.skip + walked.handled.length, seen };
	return await saveRecount(cursors, raw, next, corrected, anomalies, wrapped);
}

/** Write the leg's record when it changed, and report the run. */
async function saveRecount(
	cursors: SweepCursorStore,
	raw: string | null,
	next: CouponRecountState,
	corrected: number,
	anomalies: readonly string[],
	wrapped = false,
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const serialized = JSON.stringify(next);
	if (serialized !== raw) await cursors.write(COUPON_RECOUNT_CURSOR, serialized);
	return legResult(corrected, !wrapped, anomalies);
}

/** The saved record, or a fresh start: a record that does not parse (or one in an
 *  earlier shape), or an entry that is not an observation, is dropped — the next
 *  look observes it again. */
function parseRecountState(raw: string | null): CouponRecountState {
	const fresh: CouponRecountState = { cursor: null, skip: 0, seen: {} };
	if (raw === null) return fresh;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return fresh;
	}
	if (typeof parsed !== "object" || parsed === null) return fresh;
	const record = parsed as { cursor?: unknown; skip?: unknown; seen?: unknown };
	const positioned =
		(typeof record.cursor === "string" || record.cursor === null) &&
		typeof record.skip === "number" &&
		Number.isInteger(record.skip) &&
		record.skip >= 0 &&
		record.skip < COUPON_RECOUNT_SCAN_ROWS;
	const seen: Record<string, SeenObservation> = {};
	if (typeof record.seen === "object" && record.seen !== null) {
		for (const [couponId, value] of Object.entries(record.seen)) {
			if (isObservation(value) && value.couponId === couponId) {
				const code = (value as { code?: unknown }).code;
				seen[couponId] = typeof code === "string" ? { ...value, code } : value;
			}
		}
	}
	return {
		cursor: positioned ? (record.cursor as string | null) : null,
		skip: positioned ? (record.skip as number) : 0,
		seen,
	};
}

function isObservation(value: unknown): value is CouponUsesObservation {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.couponId === "string" &&
		typeof v.usesCount === "number" &&
		typeof v.liveUses === "number" &&
		typeof v.version === "string" &&
		typeof v.observedAt === "string" &&
		!Number.isNaN(Date.parse(v.observedAt))
	);
}

/**
 * STRANDED HOLDS (issue #631): return units still `adopted` by an order that is
 * already dead.
 *
 * WHY IT IS OWED. Before #629, the hold-intent recovery could adopt a checkout's
 * holds for an order a cancel had already moved on (#599). The cancel's release
 * ran while the holds were still cart-`held`, so it released nothing, and it
 * stamped its intent complete. The order then has `holdsPendingAt` null, so
 * `hold-intents` never visits it again, and hold expiry skips `adopted` holds. The
 * units stay off sale until something releases them. #629 stops new cases; this
 * leg returns the ones live stores already have.
 *
 * WHAT IS RELEASED. A hold whose order is in a state that releases its holds (the
 * order store's own `RELEASES_ADOPTED_HOLDS`: `expired`, `cancelled`, `failed`)
 * and whose order owes no hold work (`holdsPendingAt` null). The release is
 * `releaseAdoptedMany(ids, orderId)`, the call that order's own transition would
 * have made: order-scoped (only a hold THAT order adopted), idempotent, and a
 * no-op on a hold that is already terminal. Never released:
 *  - a hold whose order is `pending`, `paid` or any later state, or an unpaid
 *    cash-on-delivery order (`awaiting_payment`, `shipped_awaiting_payment`,
 *    ADR-0044), which holds its stock until it is paid or cancelled. A paid order's
 *    adopted hold is owed a COMMIT, not a release;
 *  - a hold whose order still owes an intent (`holdsPendingAt` set). That order is
 *    mid-transition and `hold-intents` owns it;
 *  - a hold whose order cannot be read. Adoption follows the order write, so this
 *    should not happen; the leg leaves it rather than guess.
 *
 * WHY A LATE SETTLE CANNOT COMMIT WHAT THIS RETURNS. The three states are terminal:
 * the order state machine has no way out of them, and `markPaid` is a guarded flip
 * from a live state only — `pending → paid` for a settle, `awaiting_payment → paid`
 * or `shipped_awaiting_payment → delivered` for a cash-on-delivery Mark paid
 * (ADR-0044); never from a terminal state. Once this leg has READ one of them, the
 * order can never be paid, and `settleOrder` commits an order's holds only after it is paid (it
 * won the flip, or found the order paid). A payment that arrives for an expired
 * or cancelled order takes the late-payment path instead: recorded, refunded or
 * flagged, and nothing committed. The one transition into `cancelled` from a paid
 * order closes every commit bracket BEFORE its flip (`closeBrackets`), so such an
 * order's holds are committed, not adopted. And if some other committer did race
 * this release on the same reservation, the reservation's terminal state is
 * first-wins: a commit that lands first makes this release prune the hold as
 * committed, with no units returned. The units are never both sold and returned.
 *
 * DISCOVERY. `inventory` declares no index, so the leg pages the collection in
 * the host's own order (`createdAt`, then id) and judges each document in hand.
 * The UNIT is one order holding a sku: its read (one call, on a gate made after
 * the page read) and, for a dead order, the release (`strandedReleaseCost(n)`, on
 * a fresh gate made after the read). A fresh gate admits its first unit whatever
 * its size (clamped to what the leg has left; the ceiling, not a refusal, stops an
 * oversized one, and its guarded writes persist). The cursor remembers the last
 * order judged, so a sku held by many orders (a hot sku with live checkouts, or
 * several stranded ones) is worked through over ticks rather than refused forever.
 *
 * THE CURSOR. Nothing on an inventory document says "stranded", so the walk is a
 * ROTATION: the host's page cursor, the last sku finished on that page, and the
 * last order judged on the sku after it (orders are judged in id order), kept in
 * `ctx.kv` and written even when the run throws. It also counts the rotation's
 * releases and errors.
 *
 * A ONE-OFF REPAIR. #629 stops new strands, so a rotation that ends having
 * released nothing (and met no error) has nothing left to find. The leg then
 * records `done` in its cursor and from then on costs one kv read a run. Deleting
 * the `cron:sweep:cursor:stranded-holds` key starts it again.
 *
 * ONE BAD SKU DOES NOT PIN THE ROTATION. A sku whose work throws (anything but the
 * tick's ceiling) is logged, counted as an error of the rotation, and stepped
 * past; the next rotation tries it again. A page cursor the host refuses
 * (`InvalidCursorError`) restarts the rotation.
 */
async function releaseStrandedHolds(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	nowIso: string,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	allowCursorWrite: () => void,
): Promise<{ count: number; incomplete?: true }> {
	const raw = await cursors.read(STRANDED_HOLDS_CURSOR);
	const saved = parseStrandedCursor(raw);
	if (saved.done !== null) return { count: 0 };
	const inventory = collectionOf<InventoryDoc>(storage, INVENTORY_COLLECTION);
	const orders = collectionOf<OrderDoc>(storage, ORDERS_COLLECTION);
	const limit = options.pageSize ?? DEFAULT_PAGE_SIZE;
	const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
	let place = saved;
	let released = 0;
	let incomplete = true;
	try {
		walk: for (let pages = 0; pages < maxPages; pages++) {
			// Room for the page and one order read after it.
			if (!budget.canStart(1, 1)) {
				budget.stopped = true;
				break;
			}
			let page: Awaited<ReturnType<typeof inventory.query>>;
			try {
				page = await inventory.query({
					limit,
					...(place.page === null ? {} : { cursor: place.page }),
				});
			} catch (err) {
				// Only a cursor the host REFUSES restarts the rotation; any other failure
				// keeps the place, and the next run tries the same page again.
				if (place.page !== null && isInvalidCursorError(err)) {
					console.warn("[otta] cron sweep stranded-holds: its cursor was refused; starting over");
					place = STRANDED_START;
				}
				throw err;
			}
			// Created after the page read, so the read cannot leave the gate's cap short
			// of the first unit (the stall the first cut had).
			const gate = budget.gate(0, 1);
			const at = place.after === null ? -1 : page.items.findIndex((i) => i.id === place.after);
			for (const item of page.items.slice(at + 1)) {
				const skipThrough = place.partial?.sku === item.id ? place.partial.order : null;
				let visit: StrandedVisit;
				try {
					visit = await releaseStrandedOnSku(
						item.data,
						orders,
						stores,
						gate,
						skipThrough,
						(calls) => budget.gate(0, calls)(calls),
					);
				} catch (err) {
					if (isSweepQueryCeilingError(err)) throw err;
					console.error(
						`[otta] cron sweep stranded-holds: sku ${item.id} FAILED, stepped past:`,
						err,
					);
					place = { ...place, after: item.id, partial: null, errors: place.errors + 1 };
					continue;
				}
				released += visit.released;
				place = { ...place, released: place.released + visit.released };
				if (visit.stoppedAfter !== undefined) {
					// Out of budget part-way through the sku: resume after the last order judged.
					place = {
						...place,
						partial:
							visit.stoppedAfter === null
								? place.partial
								: { sku: item.id, order: visit.stoppedAfter },
					};
					break walk;
				}
				place = { ...place, after: item.id, partial: null };
			}
			if (!page.hasMore || page.cursor === undefined) {
				// The end of the inventory: the rotation is done. A clean one ends the repair.
				place =
					place.released === 0 && place.errors === 0
						? { ...STRANDED_START, done: nowIso }
						: STRANDED_START;
				if (place.done !== null) {
					console.info(
						"[otta] cron sweep stranded-holds: a full pass found nothing stranded; the repair is done",
					);
				}
				incomplete = false;
				break;
			}
			place = { ...place, page: page.cursor, after: null, partial: null };
		}
	} finally {
		// Even when the run threw: the progress it made is kept, and a run stopped at
		// the ceiling may still record its place.
		if (JSON.stringify(place) !== JSON.stringify(saved)) {
			allowCursorWrite();
			await cursors.write(STRANDED_HOLDS_CURSOR, JSON.stringify(place));
		}
	}
	return legResult(released, incomplete);
}

/** The states in which an order no longer claims its holds: the order store's
 *  `RELEASES_ADOPTED_HOLDS`. `paid` and every later state are absent on purpose. */
const RELEASES_ADOPTED_HOLDS: ReadonlySet<OrderState> = new Set(["expired", "cancelled", "failed"]);

/** `stranded-holds`' place in its rotation, and the rotation's tally. */
interface StrandedCursor {
	/** The host page cursor; `null` for the first page. */
	readonly page: string | null;
	/** The last sku finished on that page; `null` for none yet. */
	readonly after: string | null;
	/** The sku after `after`, part-way: the last order on it already judged. */
	readonly partial: { readonly sku: string; readonly order: string } | null;
	/** Holds released, and skus that failed, in this rotation so far. */
	readonly released: number;
	readonly errors: number;
	/** Set once a whole rotation found nothing: the repair is finished. */
	readonly done: string | null;
}

const STRANDED_START: StrandedCursor = {
	page: null,
	after: null,
	partial: null,
	released: 0,
	errors: 0,
	done: null,
};

/** A saved cursor, or the start of a rotation for anything unreadable. */
function parseStrandedCursor(raw: string | null): StrandedCursor {
	if (raw === null || raw === "") return STRANDED_START;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return STRANDED_START;
		const p = parsed as Record<string, unknown>;
		const partial = p.partial as { sku?: unknown; order?: unknown } | null | undefined;
		const sku = cursorText(partial?.sku);
		const order = cursorText(partial?.order);
		return {
			page: cursorText(p.page),
			after: cursorText(p.after),
			partial: sku !== null && order !== null ? { sku, order } : null,
			released: cursorCount(p.released),
			errors: cursorCount(p.errors),
			done: cursorText(p.done),
		};
	} catch {
		return STRANDED_START;
	}
}

/** A non-empty string, or `null`. */
function cursorText(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

/** A non-negative safe integer, or 0. */
function cursorCount(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Each order's adopted reservation ids on one inventory document, in order-id
 *  order (the order `stranded-holds` resumes a sku in). */
function adoptedByOrder(doc: StrandedSkuView): [string, string[]][] {
	const byOrder = new Map<string, string[]>();
	// Every caller hands over an `inventory` document; the view only keeps its type
	// out of the exported signature above.
	for (const hold of Object.values(normalizeInventoryDoc(doc as InventoryDoc).holds)) {
		if (hold.state !== "adopted" || typeof hold.orderId !== "string") continue;
		byOrder.set(hold.orderId, [...(byOrder.get(hold.orderId) ?? []), hold.reservationId]);
	}
	return [...byOrder].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What releasing `holds` adopted holds of one order on one sku costs:
 *  `releaseAdoptedMany`'s three calls a hold and two for the sku. Exported for
 *  `cron-leg-costs.test.ts`, which measures it. */
export function strandedReleaseCost(holds: number): number {
	return 3 * holds + 2;
}

/** What `releaseStrandedOnSku` reads, written structurally so this exported signature
 *  keeps `@urumi.ai/otta-store-emdash`'s document types out of the plugin's emitted
 *  declarations (the same rule as {@link holdIntentCost}; `bundle-imports.test.ts`). */
interface StrandedSkuView {
	readonly sku: string;
}
interface StrandedOrderView {
	readonly state: OrderState;
	readonly holdsPendingAt: string | null;
}
interface StrandedInventoryView {
	releaseAdoptedManyReporting(
		reservationIds: readonly string[],
		orderId: string,
	): Promise<readonly { readonly reservationId: string; readonly qty: number }[]>;
}

/** One sku's visit: the holds it released, and — when the budget stopped it part-way
 *  — the last order it judged (`null`: none yet). */
export interface StrandedVisit {
	readonly released: number;
	readonly stoppedAfter?: string | null;
}

/**
 * `stranded-holds`' work on one inventory document: for each order holding it, in
 * order-id order and after `skipThrough`, read the order (on `gate`, one call) and,
 * when it is dead and owes no hold work, release its holds on this sku (on
 * `releaseGate`, a fresh gate per release, so its first and only check always
 * admits it, clamped to what the leg has left). Counts only the holds the store
 * reports it returned. Exported for `cron-leg-costs.test.ts` and the race suite.
 */
export async function releaseStrandedOnSku(
	doc: StrandedSkuView,
	orders: { get(id: string): Promise<StrandedOrderView | null> },
	stores: { readonly inventory: StrandedInventoryView },
	gate: (unitHint?: number) => boolean = () => true,
	skipThrough: string | null = null,
	releaseGate: (calls: number) => boolean = () => true,
): Promise<StrandedVisit> {
	let released = 0;
	let judged: string | null = null;
	for (const [orderId, reservationIds] of adoptedByOrder(doc)) {
		if (skipThrough !== null && orderId <= skipThrough) continue;
		if (!gate(1)) return { released, stoppedAfter: judged };
		const order = await orders.get(orderId);
		// Still owing an intent (`holdsPendingAt` set): mid-transition, and
		// `hold-intents`' to finish.
		if (
			order !== null &&
			RELEASES_ADOPTED_HOLDS.has(order.state) &&
			order.holdsPendingAt === null
		) {
			// On a FRESH gate, made after the read. On the read's gate the release was a
			// later check, whose clamp the read had already eaten into: a release costing
			// at least what the leg had left was refused on every tick (#648 review).
			if (!releaseGate(strandedReleaseCost(reservationIds.length))) {
				return { released, stoppedAfter: judged };
			}
			const returned = await stores.inventory.releaseAdoptedManyReporting(reservationIds, orderId);
			if (returned.length > 0) {
				const units = returned.reduce((sum, hold) => sum + hold.qty, 0);
				released += returned.length;
				console.warn(
					`[otta] cron sweep: released ${String(returned.length)} hold(s), ${String(units)} unit(s)` +
						` of ${doc.sku}, still adopted by ${order.state} order ${orderId} (#631)`,
				);
			}
		}
		judged = orderId;
	}
	return { released };
}

/**
 * PRODUCT ORPHANS (issue #374): soft-delete a `product_commerce` row whose CMS
 * document is gone.
 *
 * WHY IT IS OWED. `content:afterDelete` is the only thing that tombstones a
 * commerce row, and it is fire-and-forget (`createAfterDeleteHandler`): a failed
 * delivery is logged and nothing retries it. A CMS product deleted — and, as
 * merchants do, created again under a NEW id (EmDash mints a fresh ULID) with the
 * same name and sku — then leaves its old row live for good: listed in Pricing &
 * inventory beside the new one, and holding the sku claim the new product needs.
 * This leg is the retry the hook never had.
 *
 * THE TOMBSTONE IS FINAL AND RELEASES THE SKU, so the leg is built around one fact:
 * a `null` from `ctx.content.get` is NOT proof the document is gone. EmDash's
 * trusted read rejects on a database error, but its SANDBOX bridge
 * (`@emdash-cms/cloudflare`, `contentGet`/`contentList`) catches every D1 error and
 * answers `null` / an empty page — a lost binding, an overloaded database or a
 * renamed collection reads exactly like a deleted catalog, and a database failing
 * some reads at random reads like a few deleted products. ADR-0006: a change that
 * only works trusted is still broken. So a row is tombstoned only past every gate:
 *
 *  1. THE CIRCUIT BREAKER, once per run before any row is read: the CMS must
 *     positively LIST at least one product (`content.list(products, limit 1)`).
 *  2. THE FLAKINESS BREAKER, per run: every missing row is re-read on the spot, and
 *     a row that missed and was then FOUND proves the host is answering `null` for
 *     documents that exist. One such contradiction makes the run untrustworthy: no
 *     strike is recorded, the strikes of every row it read are wiped, and the walk
 *     moves PAST those rows. A real deletion misses on every look of every pass, so it
 *     never trips this — a dense block of real orphans (a bulk delete whose hooks were
 *     all lost) is judged like any other rows, under the per-tick cap.
 *  3. THE CANARY: a missing row counts only in a QUALIFYING run — one that read some
 *     OTHER document successfully. When nothing on the page was found, the run reads
 *     the document the circuit breaker listed; a `null` there is the CMS lying.
 *  4. THREE STRIKES (`ORPHAN_STRIKES`), from qualifying runs at least a cadence apart,
 *     each strike `ORPHAN_READS_PER_STRIKE` consecutive misses in one run. Any read
 *     that finds the document wipes the row's strikes.
 *  5. A CAP of `ORPHAN_TOMBSTONES_PER_TICK` tombstones per tick (its second pass
 *     included), and of `ORPHAN_TOMBSTONES_PER_DAY` in any 24 hours, each logged
 *     when hit. A row whose last strike finds the daily cap full is stepped past
 *     with its strikes kept, and judged again on a later pass.
 *  6. The GRACE window: a row younger than `PRODUCT_ORPHAN_GRACE_MS` is not read.
 *
 * A breaker that trips (1, 2, or a canary read `null`) is direct evidence the CMS is
 * not answering truthfully, so strikes gathered while it was failing are wiped with
 * it: ALL of them for 1 and the canary (which keep the cursor); for 2, those of the
 * rows the run read (and the walk moves past them). The run judges nothing and logs
 * an anomaly. (So a store whose every CMS product is gone while live commerce rows
 * remain is never swept — the safe direction, and a state the delete hook makes
 * rare.)
 *
 * WHAT COUNTS AS GONE, when the CMS can be seen: EmDash reads `WHERE id = ? AND
 * deleted_at IS NULL`, so a draft, scheduled, published or unpublished document is
 * found and its row is never touched; a TRASHED document reads `null`, as a
 * permanently deleted one does — and its row is soft-deleted, deliberately: the
 * hook already tombstones on trash (`permanent: false`), and this leg only
 * completes what that delivery would have done. A read that REJECTS is never taken
 * for absence: the leg keeps its place before that row and fails loudly — until the
 * same row has rejected on `ORPHAN_MAX_READ_FAILURES` runs in a row, when it is
 * stepped past (logged every time) so one corrupt row cannot stop the walk forever.
 *
 * THE SOFT DELETE IS THE HOOK'S OWN: the same use-case under the same idempotency
 * key, so it converges with a late hook delivery and a replay is a no-op. It keeps
 * the row's commercial data, releases the product's sku claim, and touches no order,
 * stock or hold.
 *
 * THE CURSOR IS COMPOUND, `(createdAt, id)` — the host's own total order for an
 * `orderBy: { createdAt }` query, which breaks ties on the document id. The filter
 * algebra has no OR, so the query asks `createdAt >= at` and the rows at exactly
 * `at` with an id at or before the cursor's are skipped in memory; a page made only
 * of such rows follows the host's own page cursor. Rows sharing a `createdAt` are
 * therefore never stepped over at a page or tick boundary.
 *
 * NO LIVELOCK ON A TIGHT BUDGET: the row at the cursor is always finishable by the
 * run that reads it — its reads, a canary and a delete stay in hand until it is
 * known not to need them — so every run either moves the cursor or tombstones.
 *
 * ONE PAGE A RUN, sized to what the leg can pay for. The state — the cursor, the
 * suspects and the read-failure streaks — is ONE `ctx.kv` document, read once and
 * written once per run, and BOUNDED: at most `ORPHAN_MAX_SUSPECTS` entries in each
 * map (a strike beyond that is not recorded — the safe direction), each forgotten
 * when not renewed within `ORPHAN_SUSPECT_TTL_MS`.
 */
async function softDeleteOrphanedProducts(
	storage: AdapterStorageAccess,
	stores: InProcessCommerceStores,
	content: ContentReadAccess,
	now: Date,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	tombstones: { count: number },
): Promise<{ count: number; incomplete?: true; anomalies?: readonly string[] }> {
	const products = collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION);
	const nowMs = now.getTime();
	const nowIso = now.toISOString();
	const cutoff = new Date(nowMs - PRODUCT_ORPHAN_GRACE_MS).toISOString();
	const raw = await cursors.read(PRODUCT_ORPHAN_CURSOR);
	const perDay = options.orphanTombstonesPerDay ?? ORPHAN_TOMBSTONES_PER_DAY;
	const state = parseOrphanState(raw, nowMs, perDay);
	let dayCapSaid = false;
	const save = async (): Promise<void> => {
		const next = JSON.stringify(state);
		if (next !== raw) await cursors.write(PRODUCT_ORPHAN_CURSOR, next);
	};
	const anomalies: string[] = [];
	/**
	 * A breaker tripped: judge nothing, and wipe strikes. `scope` says which: `all` for
	 * the CMS-wide trips (the list, the canary), the strikes of the rows this run READ
	 * for a flaky run (gate 2). Not all of them there: a run is flaky because of what it
	 * read, and wiping rows it never looked at would let a host that flickers somewhere
	 * keep every orphan elsewhere from ever reaching its third strike.
	 */
	const outage = async (
		line: string,
		scope: "all" | { readonly readIds: ReadonlySet<string> } = "all",
	): Promise<{ count: number; anomalies: string[] }> => {
		let wiped = 0;
		for (const id of Object.keys(state.suspects)) {
			if (scope === "all" || scope.readIds.has(id)) {
				delete state.suspects[id];
				wiped++;
			}
		}
		const said = wiped > 0 ? `${line}; ${String(wiped)} suspect(s) cleared` : line;
		console.error(`[otta] cron sweep product-orphans: ${said}`);
		anomalies.push(said);
		await save();
		return { count: 0, anomalies };
	};

	// The page: as many rows as the leg can read the CMS for after this query and the
	// circuit breaker's list, at least one, at most a host page.
	const affordable = Math.floor(
		(budget.remainingQueries() - 1 - CONTENT_LIST_QUERIES) / CONTENT_READ_QUERIES,
	);
	const limit = Math.max(1, Math.min(options.pageSize ?? DEFAULT_PAGE_SIZE, affordable));
	const where = {
		lifecycle: "live",
		createdAt: state.at === null ? { lt: cutoff } : { gte: state.at, lt: cutoff },
	};
	const afterCursor = (item: { data: ProductCommerceDoc }): boolean =>
		state.at === null ||
		item.data.createdAt > state.at ||
		(state.id !== null && item.data.productId > state.id);
	let page = await products.query({ where, orderBy: { createdAt: "asc" }, limit });
	let rows = page.items.filter(afterCursor);
	// A page made only of rows the cursor already passed (a run of equal `createdAt`
	// longer than a page): follow the host's own cursor, while the budget allows.
	while (rows.length === 0 && page.hasMore && page.cursor !== undefined) {
		if (budget.remainingQueries() < 1 + CONTENT_LIST_QUERIES + CONTENT_READ_QUERIES) {
			budget.stopped = true;
			return legResult(0, true);
		}
		page = await products.query({
			where,
			orderBy: { createdAt: "asc" },
			limit,
			cursor: page.cursor,
		});
		rows = page.items.filter(afterCursor);
	}
	if (rows.length === 0) {
		// The end of the catalog: wrap, and the pass is done.
		finishPass(state, nowMs);
		await save();
		return legResult(0, false);
	}
	// A pass begins at the top of the catalog.
	if (state.at === null && state.passStartedAt === null) state.passStartedAt = nowIso;

	// GATE 1 — can the CMS see any product at all?
	let listed: string[] = [];
	try {
		const page1 = await content.list(PRODUCTS_COLLECTION, { limit: 1 });
		listed = page1.items
			.map((item) => item["id"])
			.filter((id): id is string => typeof id === "string" && id.length > 0);
	} catch (err) {
		if (isSweepQueryCeilingError(err)) throw err;
	}
	if (listed.length === 0) {
		const r = await outage(
			"the CMS lists no products while live commerce rows exist — it cannot be seen, so" +
				" nothing was judged (a broken content binding or an outage, never proof of deletion)",
		);
		return legResult(r.count, false, r.anomalies);
	}

	// Read the page's documents first: GATES 2 and 3 are decided on the run as a whole,
	// before anything is marked or deleted.
	type Read = {
		item: { data: ProductCommerceDoc };
		found: boolean;
		/** A look missed and a later look FOUND the document, or every look missed and the
		 *  gate-1 list returned it: proof of a flaky read. */
		contradicted?: boolean;
		steppedPast?: boolean;
	};
	const reads: Read[] = [];
	const gate = budget.gate(0, CONTENT_READ_QUERIES);
	/** What the run must still be able to afford for the row at the cursor, until it
	 *  is known to be found: a canary read and a delete. */
	const headReserve = (): number =>
		reads[0] === undefined || (reads[0].found === false && reads[0].steppedPast !== true)
			? CONTENT_READ_QUERIES + PRODUCT_ORPHAN_DELETE_CALLS
			: 0;
	let pendingError: unknown;
	for (const item of rows) {
		if (!gate() || budget.remainingQueries() < ORPHAN_ROW_READ_QUERIES + headReserve()) break;
		const id = item.data.productId;
		try {
			// A miss is re-read, at a query each, before it counts: a transient `null`
			// almost never survives three looks in a row.
			let found = false;
			let looks = 0;
			for (; looks < ORPHAN_READS_PER_STRIKE && !found; looks++) {
				found = (await content.get(PRODUCTS_COLLECTION, id)) !== null;
			}
			delete state.failures[id];
			// Found after at least one miss: the host said "missing" for a document it has.
			reads.push({ item, found, contradicted: found && looks > 1 });
		} catch (err) {
			// The tick's own ceiling is not the CMS failing: stop, and let the runner
			// report it once what was read is recorded.
			if (isSweepQueryCeilingError(err)) {
				pendingError = err;
				break;
			}
			const streak = (state.failures[id]?.n ?? 0) + 1;
			if (streak >= ORPHAN_MAX_READ_FAILURES) {
				// One corrupt row must not stop the walk forever. Stepped past — LEFT LIVE
				// — and the streak starts over on the next rotation.
				delete state.failures[id];
				const line = `the CMS read of product ${id} failed on ${String(streak)} runs in a row; its row is left live and stepped past`;
				console.error(`[otta] cron sweep product-orphans: ${line}:`, err);
				anomalies.push(line);
				reads.push({ item, found: false, steppedPast: true });
				continue;
			}
			if (
				state.failures[id] !== undefined ||
				Object.keys(state.failures).length < ORPHAN_MAX_SUSPECTS
			) {
				state.failures[id] = { n: streak, at: nowIso };
			}
			pendingError = new Error(
				`product-orphans: the CMS read of product ${id} failed, so its commerce row is` +
					" left live (a failed read is never taken for a deleted document); the scan" +
					` resumes from it at its next run (failure ${String(streak)} of` +
					` ${String(ORPHAN_MAX_READ_FAILURES)} before it is stepped past)`,
				{ cause: err },
			);
			break;
		}
	}
	const judged = reads.filter((read) => read.steppedPast !== true);
	// A row whose id the gate-1 list just RETURNED counts as found, whatever its `get`s
	// said: the list is a successful read of that very document in this run. And when
	// its gets all missed, the two reads disagree — a get-vs-list CONTRADICTION, the
	// same proof of a lying host as a re-read that overturns a miss (gate 2).
	for (const read of judged) {
		if (!read.found && listed.includes(read.item.data.productId)) {
			read.found = true;
			read.contradicted = true;
		}
	}

	// GATE 2 — FLAKINESS, told apart from deletion by the reads themselves. A row that
	// missed and was then FOUND by a re-read is direct proof that this host is answering
	// `null` for documents that exist, right now. A real deletion misses on every look,
	// every pass. So one contradicted miss makes the whole run untrustworthy: it records
	// no strike, wipes the strikes of every row it read, and moves the walk past them
	// (judged found or not judged at all — never struck). A dense block of REAL orphans
	// has no contradiction in it, so it is judged like any other rows: three strikes
	// over three passes, under the per-tick cap.
	const contradicted = judged.filter((read) => read.contradicted === true);
	// A contradicted row is one the run read, so `reads` is not empty here.
	const firstRead = reads[0];
	const lastRead = reads.at(-1);
	if (contradicted.length > 0 && firstRead !== undefined && lastRead !== undefined) {
		const first = firstRead.item.data;
		const last = lastRead.item.data;
		const r = await outage(
			`${String(contradicted.length)} of ${String(judged.length)} products read on this page were` +
				" missing and then found (on a re-read, or in the CMS's own list) — the CMS is answering" +
				" missing for documents that exist, so nothing on the page was judged" +
				` (products ${first.productId} to ${last.productId}), and the walk moved past it`,
			{ readIds: new Set(reads.map((read) => read.item.data.productId)) },
		);
		state.at = last.createdAt;
		state.id = last.productId;
		const endOfPage = reads.length === rows.length && !page.hasMore;
		if (endOfPage) finishPass(state, nowMs);
		else budget.stopped = true;
		await save();
		if (pendingError !== undefined) throw pendingError;
		return legResult(0, !endOfPage, r.anomalies);
	}
	const nulls = judged.filter((read) => !read.found).length;

	// GATE 3 — the canary. A miss counts only in a run that found some other document.
	let qualifies = judged.some((read) => read.found);
	if (!qualifies && nulls > 0 && budget.remainingQueries() >= CONTENT_READ_QUERIES) {
		const canaryId = listed[0] as string;
		let canary: boolean | undefined;
		try {
			canary = (await content.get(PRODUCTS_COLLECTION, canaryId)) !== null;
		} catch (err) {
			if (isSweepQueryCeilingError(err)) throw err;
			// A canary that cannot be read proves nothing either way: this run judges no
			// miss, and no strike is wiped for it — but it is said.
			const line = `the canary read of listed product ${canaryId} failed, so no miss on this page was judged`;
			console.error(`[otta] cron sweep product-orphans: ${line}:`, err);
			anomalies.push(line);
		}
		if (canary === false) {
			const r = await outage(
				`the CMS listed product ${canaryId} and then read it as missing — its reads cannot be` +
					" trusted, so nothing was judged",
			);
			if (pendingError !== undefined) throw pendingError;
			return legResult(0, false, r.anomalies);
		}
		qualifies = canary === true;
	}

	let deleted = 0;
	let stopped = pendingError !== undefined || reads.length < rows.length;
	const advance = (item: { data: ProductCommerceDoc }): void => {
		state.at = item.data.createdAt;
		state.id = item.data.productId;
	};
	try {
		for (const read of reads) {
			const id = read.item.data.productId;
			if (read.steppedPast === true) {
				advance(read.item);
				continue;
			}
			if (read.found) {
				// Found: every strike against it is wiped.
				delete state.suspects[id];
				advance(read.item);
				continue;
			}
			if (!qualifies) {
				// No other document was read this run: the miss proves nothing, and the row
				// stays ahead of the cursor — first in the next run, which holds a canary
				// for it in hand.
				stopped = true;
				break;
			}
			const suspect = state.suspects[id];
			if (suspect !== undefined && nowMs - Date.parse(suspect.at) < ORPHAN_CONFIRM_AFTER_MS) {
				// Struck already this cadence: not a separate look.
				advance(read.item);
				continue;
			}
			const strikes = (suspect?.n ?? 0) + 1;
			if (strikes < ORPHAN_STRIKES) {
				if (suspect !== undefined || Object.keys(state.suspects).length < ORPHAN_MAX_SUSPECTS) {
					state.suspects[id] = { n: strikes, at: nowIso };
				}
				advance(read.item);
				continue;
			}
			// The last strike.
			if (state.tombstonedAt.length >= perDay) {
				// The daily cap: step past, strikes kept — stopping here would re-read
				// this row every tick until the window had room. Said once a run.
				if (!dayCapSaid) {
					dayCapSaid = true;
					const line = `reached the cap of ${String(perDay)} tombstones in 24 hours; rows on their last strike are left live until the window has room`;
					console.error(`[otta] cron sweep product-orphans: ${line}`);
					anomalies.push(line);
				}
				advance(read.item);
				continue;
			}
			if (tombstones.count >= ORPHAN_TOMBSTONES_PER_TICK) {
				const line = `reached the cap of ${String(ORPHAN_TOMBSTONES_PER_TICK)} tombstones in one tick; the rest wait for the next tick`;
				console.error(`[otta] cron sweep product-orphans: ${line}`);
				anomalies.push(line);
				stopped = true;
				break;
			}
			if (budget.remainingQueries() < PRODUCT_ORPHAN_DELETE_CALLS) {
				stopped = true;
				break;
			}
			await softDeleteProductCommerce(
				stores.productCommerce,
				toProductId(id),
				toIdempotencyKey(deriveDeleteIdempotencyKey(PRODUCTS_COLLECTION, id)),
			);
			delete state.suspects[id];
			state.tombstonedAt.push(nowIso);
			deleted++;
			tombstones.count++;
			advance(read.item);
		}
	} catch (err) {
		// A delete that threw: keep every row already handled, and fail the leg.
		await save();
		throw err;
	}

	const reachedEnd = !stopped && !page.hasMore;
	if (reachedEnd) finishPass(state, nowMs);
	else budget.stopped = true;
	await save();
	if (pendingError !== undefined) throw pendingError;
	return legResult(deleted, !reachedEnd, anomalies);
}

/** The end of the catalog: wrap the cursor, and record how long the pass took (what
 *  the strikes' lifetime is derived from — `orphanMarkTtlMs`). */
function finishPass(state: OrphanState, nowMs: number): void {
	state.at = null;
	state.id = null;
	if (state.passStartedAt !== null) {
		const took = nowMs - Date.parse(state.passStartedAt);
		if (Number.isFinite(took) && took >= 0) state.lastPassMs = took;
	}
	state.passStartedAt = null;
}

/**
 * How long a strike (or a read-failure streak) survives without renewal: at least
 * `ORPHAN_SUSPECT_TTL_MS`, and FOUR times the last full pass. A strike is renewed only
 * when the walk comes round to its row again — once a pass, plus the rest between
 * passes — so on a catalog whose pass outlasts the floor (about ten thousand products
 * on the Workers Free preset), a fixed seven days would expire every strike before
 * the third, and no orphan would ever be tombstoned. Four passes cover the three
 * strikes with room for a slow pass. Still bounded by `ORPHAN_MAX_SUSPECTS`.
 */
function orphanMarkTtlMs(state: Pick<OrphanState, "lastPassMs">): number {
	return Math.max(ORPHAN_SUSPECT_TTL_MS, 4 * (state.lastPassMs ?? 0));
}

/** One row's record in `product-orphans`' state: how many times, and when last. */
interface OrphanMark {
	n: number;
	at: string;
}

/** `product-orphans`' one kv document: the compound cursor, the suspects (strikes
 *  per product id) and the read-failure streaks. */
interface OrphanState {
	at: string | null;
	id: string | null;
	suspects: Record<string, OrphanMark>;
	failures: Record<string, OrphanMark>;
	/** When the pass now under way began (null between passes). */
	passStartedAt: string | null;
	/** How long the last COMPLETE pass took, ms — what `orphanMarkTtlMs` scales by. */
	lastPassMs: number | null;
	/** When each tombstone of the last `ORPHAN_TOMBSTONE_WINDOW_MS` was made, oldest
	 *  first — the daily cap's count. */
	tombstonedAt: string[];
}

/** A lost or garbled state costs a re-read and restarts every strike — the safe
 *  direction: nothing is tombstoned on the strength of a lost record. Entries past
 *  their lifetime (`orphanMarkTtlMs`), and any beyond `ORPHAN_MAX_SUSPECTS` per map,
 *  are dropped here, which is what keeps the document bounded. */
function parseOrphanState(raw: string | null, nowMs: number, perDay: number): OrphanState {
	const state: OrphanState = {
		at: null,
		id: null,
		suspects: {},
		failures: {},
		passStartedAt: null,
		lastPassMs: null,
		tombstonedAt: [],
	};
	if (raw === null || raw === "") return state;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return state;
		const value = parsed as Partial<Record<keyof OrphanState, unknown>>;
		if (typeof value.at === "string" && typeof value.id === "string") {
			state.at = value.at;
			state.id = value.id;
		}
		if (typeof value.passStartedAt === "string" && !Number.isNaN(Date.parse(value.passStartedAt))) {
			state.passStartedAt = value.passStartedAt;
		}
		if (
			typeof value.lastPassMs === "number" &&
			Number.isFinite(value.lastPassMs) &&
			value.lastPassMs >= 0
		) {
			state.lastPassMs = value.lastPassMs;
		}
		const ttlMs = orphanMarkTtlMs(state);
		state.suspects = parseMarks(value.suspects, nowMs, ttlMs);
		state.failures = parseMarks(value.failures, nowMs, ttlMs);
		state.tombstonedAt = parseTombstoneTimes(value.tombstonedAt, nowMs, perDay);
		return state;
	} catch {
		return state;
	}
}

/**
 * The tombstone times still inside the window, oldest first, at most `perDay` (the
 * newest kept: they are the ones that still count). A time in the future (a clock
 * step back) is kept, counted as made NOW: its slot frees 24 hours from now rather
 * than never, and a clock change cannot empty the window at once.
 */
function parseTombstoneTimes(raw: unknown, nowMs: number, perDay: number): string[] {
	if (!Array.isArray(raw)) return [];
	const times: number[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		const ms = Date.parse(entry);
		if (Number.isNaN(ms) || nowMs - ms >= ORPHAN_TOMBSTONE_WINDOW_MS) continue;
		times.push(Math.min(ms, nowMs));
	}
	return times
		.toSorted((a, b) => a - b)
		.slice(-perDay)
		.map((ms) => new Date(ms).toISOString());
}

function parseMarks(raw: unknown, nowMs: number, ttlMs: number): Record<string, OrphanMark> {
	const marks: Record<string, OrphanMark> = {};
	if (typeof raw !== "object" || raw === null) return marks;
	for (const [id, mark] of Object.entries(raw as Record<string, unknown>)) {
		if (Object.keys(marks).length >= ORPHAN_MAX_SUSPECTS) break;
		if (typeof mark !== "object" || mark === null) continue;
		const { n, at } = mark as { n?: unknown; at?: unknown };
		if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || typeof at !== "string") continue;
		const ms = Date.parse(at);
		if (Number.isNaN(ms) || ms > nowMs || nowMs - ms > ttlMs) continue;
		marks[id] = { n, at };
	}
	return marks;
}

/**
 * How long an empty cart must sit untouched (`updatedAt`) before `prune-carts`
 * deletes it (issue #39). Thirty days: the cart cookie's own lifetime
 * (`CART_COOKIE_MAX_AGE_SECONDS`). The cookie is issued only by the cart-create
 * route — a fresh create, or a REPLAY of a `create:`, `rotate:` or `recurrency:`
 * key, which answers an existing cart — and the store's keyed create moves an
 * active cart's `updatedAt` on every replay. So each cookie issued is matched by a
 * write at least as recent, and a cart untouched this long has no live cookie naming
 * it: the prune never pulls a cart out from under a shopper. (If a stale cookie did
 * come back, the site already treats `CART_NOT_FOUND` as "drop the cookie, mint
 * afresh".) A test pins the window at or above the cookie's lifetime, and the store
 * suite pins the replay's write.
 */
export const ABANDONED_CART_TTL_MS = 30 * DAY_MS;

/**
 * How long a FINISHED pass over the active carts rests before the next one. The
 * window is a month, so a day's delay in noticing a cart costs nothing, while
 * re-reading every active cart every fifteen minutes would cost a busy Free store a
 * real share of its ticks. A resting run is one kv read.
 */
export const ABANDONED_CART_PASS_INTERVAL_MS = DAY_MS;

/**
 * At most this many carts deleted per RUN of the leg, whatever the budget allows. A
 * run that reaches it is stamped (`waitsCadence`) and the pass carries on at the
 * leg's next cadence, fifteen minutes on, instead of spending every tick's share on
 * deletes. A run
 * stopped by this cap is not run again in the same tick — the second pass takes only
 * a leg its SHARE stopped — while a run its share stopped (on Free, after a cart or
 * two) is `incomplete` and goes again on the second pass or the next tick. With a
 * daily cap (Free) that run's cap is counted afresh, so one tick deletes fewer than
 * twice this. Without one (Paid) it is counted since the leg was last stamped
 * (`deletedSinceStamp`), so a cadence deletes at most this many, however many runs
 * their share stops (#663).
 */
export const ABANDONED_CARTS_PER_RUN = 50;

/**
 * At most this many carts deleted per UTC day at any budget Workers Free can run
 * (`ABANDONED_CARTS_CAPPED_BUDGET`, 50, or less), counted in the leg's kv
 * cursor. D1 Free allows 100,000 rows written a day, and once a store passes it
 * every write fails — add-to-cart and checkout included — until the UTC reset.
 *
 * What a delete writes, by DEPLOYMENT.md's index-row model: EmDash builds every
 * declared index as an expression index over the whole shared `_plugin_storage`
 * table with no `WHERE`, so every row carries an entry in each — Otta declares 49
 * (`COMMERCE_STORAGE_COLLECTIONS`, since #572) — plus the table row itself, the autoindex of its
 * composite primary key, and the host's own `idx_plugin_storage_list`. A deleted row
 * is therefore about 52 rows written, and a pruned cart deletes two (the cart, and
 * its `cart_create_keys` record): about 104 with other plugins' indexes. 300 carts is then about 31,000 rows written a
 * day — under a third of the Free allowance, leaving the store's own traffic the
 * rest; the leg's cursor and the tick-state writes add a few thousand more on a
 * day the cap is reached. A backlog of N abandoned carts drains in N / 300 days.
 * Overlapping ticks (each reads the count before either writes it) can pass the cap
 * by at most one run's deletes, `ABANDONED_CARTS_PER_RUN`.
 *
 * Paid has no daily rows-written limit (writes are billed per million), so a larger
 * budget has no daily cap. Its drain is bounded by `ABANDONED_CARTS_PER_RUN` a
 * cadence instead, counted across the runs since the leg was last stamped: at most
 * 50 carts a fifteen minutes, idle or under load (DEPLOYMENT.md has the figures).
 */
export const ABANDONED_CARTS_PER_DAY_FREE = 300;

/**
 * The largest query budget the daily cap applies to: Workers Free's limit of 50 D1
 * queries per invocation, so a Free store keeps the cap at a custom 31–50 too (above
 * the Free preset, a share-stopped run goes again every minute and would otherwise
 * drain a couple of carts each time, past D1 Free's rows-written allowance). A budget above
 * it can only run on Workers Paid. The same threshold as `product-reconcile`'s daily
 * repair cap (`WORKERS_FREE_MAX_QUERY_BUDGET`).
 */
export const ABANDONED_CARTS_CAPPED_BUDGET = WORKERS_FREE_MAX_QUERY_BUDGET;

/** The daily delete cap for a tick whose query budget is `queryBudget`: the Free
 *  cap at any budget Workers Free can run, none above it. */
export function abandonedCartsDailyCap(queryBudget: number): number | null {
	return queryBudget <= ABANDONED_CARTS_CAPPED_BUDGET ? ABANDONED_CARTS_PER_DAY_FREE : null;
}

/** `prune-carts`' place in a pass, and when the last pass finished. */
interface PruneCartsCursor {
	/** The host's keyset cursor for the page the pass is in; null for the first. */
	readonly cursor: string | null;
	/** The last cart on that page judged and left in place; null for none yet. A
	 *  resume re-reads the page and carries on after this id (a cart pruned after it
	 *  is gone from the re-read, so nothing unjudged lies between). Not a count of
	 *  judged rows: a row that leaves the page between runs (pruned, checked out,
	 *  deleted by an overlapping tick) would shift a count and pass over an unjudged
	 *  cart. If this row itself has left, the page is judged again from its start —
	 *  a live cart costs nothing to judge, a cart already pruned is no longer on it,
	 *  and only a candidate kept last time is tried again. (Not the
	 *  host's own `(created_at, id)` keyset: a query item carries the id and the
	 *  document, not the row's `created_at`, so the plugin cannot build one, only
	 *  resume from the host's.) */
	readonly after: string | null;
	/** When the last pass reached the end; null while one is under way. */
	readonly passDoneAt: string | null;
}

/** The carts deleted on one UTC day (`YYYY-MM-DD`), for the Free daily cap. Kept
 *  beside the place and never reset by a pass ending or a cursor refused. Also, where
 *  there is no daily cap, the carts deleted since the leg was last stamped, for the
 *  per-cadence cap (`ABANDONED_CARTS_PER_RUN`): back to 0 by a run stamped for its
 *  cap or its pass's end, and always 0 under a daily cap, except when a Free run's limit
 *  is 0 (an index build holds the day, `dailyCap = 0`, or the day's cap is already
 *  spent): the `runLimit === 0` branch then returns without writing, so a count a Paid
 *  budget left survives; the next Paid cadence then deletes fewer, never more. A FAILED run is stamped
 *  too (by the runner), but its deletes carry into the next cadence's count: that
 *  cadence deletes fewer, never more. */
interface PruneCartsDay {
	readonly day: string | null;
	readonly deletedToday: number;
	readonly deletedSinceStamp: number;
}

const PRUNE_CARTS_START: PruneCartsCursor = { cursor: null, after: null, passDoneAt: null };
const PRUNE_CARTS_NO_DAY: PruneCartsDay = { day: null, deletedToday: 0, deletedSinceStamp: 0 };
const PRUNE_CARTS_START_SERIALIZED = serializePruneCarts(PRUNE_CARTS_START, PRUNE_CARTS_NO_DAY);

function serializePruneCarts(place: PruneCartsCursor, day: PruneCartsDay): string {
	return JSON.stringify({
		cursor: place.cursor,
		after: place.after,
		passDoneAt: place.passDoneAt,
		day: day.day,
		deletedToday: day.deletedToday,
		deletedSinceStamp: day.deletedSinceStamp,
	});
}

function parsePruneCartsCursor(raw: string | null): PruneCartsCursor & PruneCartsDay {
	const empty = { ...PRUNE_CARTS_START, ...PRUNE_CARTS_NO_DAY };
	if (raw === null || raw === "") return empty;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return empty;
		const p = parsed as Record<string, unknown>;
		return {
			cursor: cursorText(p.cursor),
			after: cursorText(p.after),
			passDoneAt: cursorText(p.passDoneAt),
			day: cursorText(p.day),
			deletedToday: cursorCount(p.deletedToday),
			deletedSinceStamp: cursorCount(p.deletedSinceStamp),
		};
	} catch {
		return empty;
	}
}

/** What `prune-carts` reads of a cart and a create-key record, written structurally so
 *  `pruneAbandonedCart`'s exported signature keeps `@urumi.ai/otta-store-emdash`'s
 *  document types out of the plugin's emitted declarations (the same rule as
 *  {@link releaseStrandedOnSku}; `bundle-imports.test.ts`). `lines` and `mutations`
 *  are optional because a document an earlier build wrote may lack them
 *  (`normalizeCartDoc`). */
interface PrunableCartView {
	readonly state: string;
	readonly orderId: string | null;
	readonly lines?: Readonly<Record<string, unknown>>;
	readonly mutations?: Readonly<
		Record<string, { readonly completed: boolean; readonly abandoned?: boolean }>
	>;
	readonly holdExpiresAt: string | null;
	readonly createKey?: string;
	readonly createdAt: string;
	readonly updatedAt?: string;
}
interface PrunableCreateKeyView {
	readonly cartId: string;
}
/** The calls `pruneAbandonedCart` makes on one collection. */
interface PruneCollection<T> {
	get(id: string): Promise<T | null>;
	getVersioned(id: string): Promise<{ readonly value: T; readonly revision: string } | null>;
	compareAndDelete(id: string, expectedRevision: string): Promise<{ readonly applied: boolean }>;
}

/**
 * Whether a cart, as stored, is one `prune-carts` may delete: ACTIVE (a checked-out
 * cart is its order's), handed off to no order, with NO line (a digital line has no
 * hold, so no sweep would ever reap it — it stays the shopper's), owing no hold work
 * (`holdExpiresAt` null, and no add claimed and neither completed nor abandoned —
 * that claim is the crash marker the hold sweep follows to a dangling hold), and
 * untouched since `cutoffMs`. A cart carries no customer at all — sessions and
 * customers hold no cart id — so every cart is anonymous to the store, and this is
 * the whole of "abandoned".
 */
function isAbandonedCart(doc: PrunableCartView, cutoffMs: number): boolean {
	if (doc.state !== "active" || doc.orderId !== null) return false;
	if (Object.keys(doc.lines ?? {}).length > 0) return false;
	if (doc.holdExpiresAt !== null) return false;
	for (const record of Object.values(doc.mutations ?? {})) {
		if (!record.completed && record.abandoned !== true) return false;
	}
	const touched = Date.parse(doc.updatedAt ?? doc.createdAt);
	return Number.isFinite(touched) && touched <= cutoffMs;
}

/**
 * `prune-carts`' unit: delete one abandoned cart and its create-key record. Says
 * whether the cart is gone (`pruned`), or stays (`kept`).
 *
 * 1. A cart an order was placed from is never touched. An order needs lines, so an
 *    empty active cart with an order behind it is rare (a checkout whose holds were
 *    lost leaves one), but the storefront's checkout key is `checkout:<cartId>`
 *    (`checkoutIdempotencyKey`), so one read of its `order_keys` record says. ONLY
 *    that key is recognised: a headless client that checks out under a key of its
 *    own leaves no record this read can find, and such a cart is guarded only by
 *    what step 2 judges (an order needs lines, and a placed cart is `checked_out`).
 * 2. The cart is re-read VERSIONED and judged again: the page was a snapshot.
 * 3. Its create-key record goes FIRST, and only while the record still names this
 *    cart (a guarded delete on the revision read). Key first, so a crash or the
 *    tick's ceiling between the two leaves a cart the next pass finds again, never a
 *    record no pass can find (the cart is the only way to it). A cart minted before
 *    `createKey` existed has none to read: its record, if any, stays, and a late
 *    replay of that key re-creates the id, empty — #582's accepted residual, and that
 *    cart is pruned in its turn.
 * 4. The cart's own delete is guarded on the revision judged, so a shopper's write in
 *    between keeps it. Then the record is already gone and a replay of that key mints
 *    a new cart; the shopper holding this one is unaffected.
 *
 * The cart's `cart_mutation_index` locators are left: each is a key a shared cached
 * page may have handed to many carts, so deleting one safely costs a read and a
 * guarded delete, per key, and a locator whose cart is gone already answers "no
 * record" (`recordedMutation`).
 *
 * Exported for `cron-leg-costs.test.ts`, which measures it.
 */
export async function pruneAbandonedCart(
	cartId: string,
	cutoffMs: number,
	collections: {
		readonly carts: PruneCollection<PrunableCartView>;
		readonly createKeys: PruneCollection<PrunableCreateKeyView>;
		readonly orderKeys: Pick<PruneCollection<unknown>, "get">;
	},
): Promise<"pruned" | "kept"> {
	const { carts, createKeys, orderKeys } = collections;
	if ((await orderKeys.get(checkoutIdempotencyKey(cartId))) !== null) return "kept";
	const current = await carts.getVersioned(cartId);
	if (current === null) return "kept";
	if (!isAbandonedCart(current.value, cutoffMs)) return "kept";
	const key = current.value.createKey;
	if (typeof key === "string" && key !== "") {
		const record = await createKeys.getVersioned(key);
		if (record !== null && record.value.cartId === cartId) {
			await createKeys.compareAndDelete(key, record.revision);
		}
	}
	const deleted = await carts.compareAndDelete(cartId, current.revision);
	return deleted.applied ? "pruned" : "kept";
}

/**
 * ABANDONED CARTS (issue #39): delete each empty, anonymous cart nobody has touched
 * for `ABANDONED_CART_TTL_MS`, with its `cart_create_keys` record.
 *
 * WHY IT IS OWED. A cart is minted on a shopper's first add and nothing removed
 * one: the hold sweep reaps a lapsed line and leaves the cart, empty, for good, and
 * every checkout mints a replacement cart that most shoppers never fill. Each is a
 * document (and, keyed, a key record) a store keeps forever.
 *
 * DISCOVERY. Nothing on a cart says "empty and old" in an index — `carts` declares
 * `state` and `holdExpiresAt` — so the leg pages the ACTIVE carts in the host's own
 * `(createdAt, id)` order by its keyset cursor and judges each document in hand
 * (`isAbandonedCart`): a live cart costs nothing past its share of a page. A
 * candidate costs a unit (`PRUNE_CART_CALLS`, at most). A pass that reaches the end
 * rests for `ABANDONED_CART_PASS_INTERVAL_MS`; one the budget cuts short keeps its
 * place (the page's cursor and the last cart on it judged) and
 * carries on next tick. A cursor the host refuses starts the pass again.
 *
 * BOUNDED: by the leg's share of the tick, its gate per unit, `maxPages` pages and
 * `ABANDONED_CARTS_PER_RUN` deletes a run. IDEMPOTENT: every delete is guarded, a
 * cart already gone is skipped, and a run interrupted anywhere is finished by the
 * next. A cart whose prune throws (anything but the tick's ceiling) is logged and
 * stepped past; the next pass tries it again.
 */
async function pruneAbandonedCarts(
	storage: AdapterStorageAccess,
	now: Date,
	cursors: SweepCursorStore,
	options: CommerceSweepOptions,
	budget: LegBudget,
	allowCursorWrite: () => void,
	dailyCap: number | null,
): Promise<{
	count: number;
	incomplete?: true;
	waitsCadence?: true;
	anomalies?: readonly string[];
}> {
	const raw = await cursors.read(PRUNE_CARTS_CURSOR);
	const saved = parsePruneCartsCursor(raw);
	if (saved.passDoneAt !== null) {
		const rested = now.getTime() - Date.parse(saved.passDoneAt);
		// A stamp ahead of now (a clock step) is not a reason to rest forever.
		if (rested >= 0 && rested < ABANDONED_CART_PASS_INTERVAL_MS) return { count: 0 };
	}
	// The Free preset's daily cap (`ABANDONED_CARTS_PER_DAY_FREE`): a day's count is
	// the stored one only when it is today's.
	const today = now.toISOString().slice(0, 10);
	const deletedBefore = saved.day === today ? saved.deletedToday : 0;
	// Without a daily cap, the per-run cap counts every run since the last stamp: a
	// run its share stopped is not stamped, and would otherwise go again each minute
	// under a fresh cap (#663).
	const runLimit =
		dailyCap === null
			? Math.max(0, ABANDONED_CARTS_PER_RUN - saved.deletedSinceStamp)
			: Math.min(ABANDONED_CARTS_PER_RUN, Math.max(0, dailyCap - deletedBefore));
	if (runLimit === 0) {
		// The allowance is spent, and the leg waits its cadence. With a daily cap
		// (Free) that is one kv read until the UTC day turns, logged once, by the run
		// that reached the cap (below), not at every cadence after. Without one, the
		// cadence's was spent by runs that were not stamped (their share or the
		// tick's ceiling stopped them, or an overlapping tick's run); this run is
		// stamped, so it writes the count back to 0.
		if (dailyCap === null) {
			allowCursorWrite();
			await cursors.write(
				PRUNE_CARTS_CURSOR,
				serializePruneCarts(saved, { ...saved, deletedSinceStamp: 0 }),
			);
		}
		return { count: 0, incomplete: true, waitsCadence: true };
	}
	const collections = {
		carts: collectionOf<CartDoc>(storage, CARTS_COLLECTION),
		createKeys: collectionOf<CartCreateKeyDoc>(storage, CART_CREATE_KEYS_COLLECTION),
		orderKeys: collectionOf<unknown>(storage, ORDER_KEYS_COLLECTION),
	};
	const cutoffMs = now.getTime() - ABANDONED_CART_TTL_MS;
	const limit = options.pageSize ?? DEFAULT_PAGE_SIZE;
	const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
	const unit = LEG_QUERY_COSTS["prune-carts"].unit;
	let place: PruneCartsCursor = { cursor: saved.cursor, after: saved.after, passDoneAt: null };
	const anomalies: string[] = [];
	let pruned = 0;
	let incomplete = true;
	let capped = false;
	// Even when the run throws, its progress is kept: a run stopped at the ceiling
	// may still record its place, and the day's count its deletes. No write when
	// nothing moved: the place read back, or a fresh start where nothing was stored.
	const savePlace = async (): Promise<void> => {
		// Kept only where there is no daily cap. A run stamped for its cap or its pass's
		// end starts it again; a failed run (stamped by the runner) carries its deletes
		// into the next cadence, which errs low.
		const deletedSinceStamp =
			dailyCap !== null || capped || !incomplete ? 0 : saved.deletedSinceStamp + pruned;
		const day: PruneCartsDay =
			pruned > 0
				? { day: today, deletedToday: deletedBefore + pruned, deletedSinceStamp }
				: { day: saved.day, deletedToday: saved.deletedToday, deletedSinceStamp };
		const serialized = serializePruneCarts(place, day);
		if (serialized === (raw ?? PRUNE_CARTS_START_SERIALIZED)) return;
		allowCursorWrite();
		await cursors.write(PRUNE_CARTS_CURSOR, serialized);
	};
	try {
		walk: for (let pages = 0; pages < maxPages; pages++) {
			// Room for the page and one cart's prune after it.
			if (!budget.canStart(1, unit)) {
				budget.stopped = true;
				break;
			}
			let page: Awaited<ReturnType<typeof collections.carts.query>>;
			try {
				page = await collections.carts.query({
					where: { state: "active" },
					limit,
					...(place.cursor === null ? {} : { cursor: place.cursor }),
				});
			} catch (err) {
				if (place.cursor !== null && isInvalidCursorError(err)) {
					console.warn("[otta] cron sweep prune-carts: its cursor was refused; starting over");
					place = PRUNE_CARTS_START;
				}
				throw err;
			}
			// Created after the page read, so the read cannot leave the cap short of a unit.
			const gate = budget.gate(0, unit);
			const at = place.after === null ? -1 : page.items.findIndex((i) => i.id === place.after);
			for (const item of page.items.slice(at + 1)) {
				if (!isAbandonedCart(item.data, cutoffMs)) {
					place = { ...place, after: item.id };
					continue;
				}
				// The run's cap (per run, and what is left of the Free day's) before the
				// budget's gate: a capped run waits its cadence, a gated one goes again.
				if (pruned >= runLimit) {
					capped = true;
					break walk;
				}
				if (!gate()) break walk;
				let outcome: "pruned" | "kept";
				try {
					outcome = await pruneAbandonedCart(item.id, cutoffMs, collections);
				} catch (err) {
					if (isSweepQueryCeilingError(err)) throw err;
					console.error(
						`[otta] cron sweep prune-carts: cart ${item.id} FAILED, stepped past:`,
						err,
					);
					anomalies.push(
						`cart ${item.id}: prune failed, passed over until next pass: ` +
							(err instanceof Error ? err.message : String(err)),
					);
					outcome = "kept";
				}
				// A pruned cart is gone from a re-read of the page, so it is no anchor:
				// the last cart judged and LEFT is.
				if (outcome === "pruned") pruned++;
				else place = { ...place, after: item.id };
			}
			if (!page.hasMore || page.cursor === undefined) {
				place = { ...PRUNE_CARTS_START, passDoneAt: now.toISOString() };
				incomplete = false;
				break;
			}
			place = { cursor: page.cursor, after: null, passDoneAt: null };
		}
	} catch (err) {
		// The run's own error is what it reports; a cursor write failing after it is
		// only logged (the place is lost, and the next run judges those carts again).
		try {
			await savePlace();
		} catch (writeErr) {
			console.error("[otta] cron sweep prune-carts: its cursor write FAILED:", writeErr);
		}
		throw err;
	}
	await savePlace();
	if (capped && dailyCap !== null && deletedBefore + pruned >= dailyCap) {
		console.info(
			`[otta] cron sweep prune-carts: today's cap of ${String(dailyCap)} deletes is reached` +
				" (Workers Free preset); it carries on after 00:00 UTC",
		);
	}
	return {
		...legResult(pruned, incomplete, anomalies),
		...(capped ? { waitsCadence: true as const } : {}),
	};
}

/** The commerce rows `product-reconcile` reads, over the tick's counted storage.
 *  Documents are normalized the way the store reads them. */
function reconcileRows(storage: AdapterStorageAccess): ReconcileRows {
	const products = collectionOf<ProductCommerceDoc>(storage, PRODUCT_COMMERCE_COLLECTION);
	return {
		async many(ids) {
			// Chunked: D1's 100-parameter bound (`RECONCILE_IN_BATCH`).
			const rows = new Map<string, ProductCommerceDoc>();
			for (let start = 0; start < ids.length; start += RECONCILE_IN_BATCH) {
				const chunk = ids.slice(start, start + RECONCILE_IN_BATCH);
				const found = await products.query({
					where: { productId: { in: [...chunk] } },
					limit: RECONCILE_IN_BATCH,
				});
				for (const { data } of found.items) rows.set(data.productId, normalizeProductDoc(data));
			}
			return rows;
		},
		async one(id) {
			const doc = await products.get(id);
			return doc === null ? undefined : normalizeProductDoc(doc);
		},
	};
}
