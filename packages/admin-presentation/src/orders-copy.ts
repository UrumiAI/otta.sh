/**
 * The Orders screen's authored copy — the strings BOTH Orders screens put on
 * screen (INC-20; the detail half completed in INC-21).
 *
 * WHY A SCREEN'S COPY IS IN A SHARED PACKAGE AT ALL. Normally it would not be:
 * copy belongs with the screen that renders it. But for the length of this
 * migration there are TWO Orders screens rendering the same records side by
 * side in the same sidebar, and ADR-0014 requires both to keep working until
 * the replacement is proven. That makes every string here a cross-surface
 * contract rather than a screen's private business: an operator comparing the
 * two — which is the entire point of shipping them together — must not have to
 * work out whether two different sentences describe the same state.
 *
 * The React tier's first cut copied these by hand. That is exactly how the
 * Block Kit screen came to have three date formats and two money formatters,
 * and the answer here is the answer INC-13 and INC-20 already gave: one
 * definition, two importers, and a test on each side that fails when they
 * disagree.
 *
 * INC-20 SHIPPED THE LIST HALF AND RECORDED THE REST AS A RIDER. It shared the
 * intro line, the two zero states and the reconciliation sentence, and left
 * roughly a dozen DETAIL strings hand-copied into `order-detail.tsx` with a
 * note saying so. That rider is closed here, and closing it FOUND FOUR
 * DIVERGENCES the note had predicted in the abstract — the two surfaces had
 * already drifted apart in the weeks between:
 *
 *  1. `“cancelled”` — the Block Kit copy uses typographic quotes and the React
 *     copy had straight ones, in both the cancel banner and the cancel confirm.
 *  2. The reconciliation note: Block Kit says "logs your decision only … Refund
 *     in Money if the buyer is owed one"; React had shortened it to the first
 *     clause and dropped the next step entirely.
 *  3. The over-refund refusal: Block Kit names the amount, the remaining
 *     ceiling AND what to enter instead; React said "Amount too high — … remains
 *     refundable. Nothing was changed." — the same fact without the instruction.
 *  4. The refunds-are-additive warning: Block Kit's opens with "Review the
 *     amount on the next step", which is TRUE ONLY THERE (the React screen
 *     collapsed the staged review into a confirm dialog). That one is a
 *     genuine per-surface difference, so the shared constant is the sentence
 *     they agree on and the Block Kit screen prefixes its own step reference —
 *     see {@link REFUND_ADDITIVE_NOTE}.
 *
 * Each is the kind of gap that is invisible until an operator reads both
 * screens, which is exactly what this migration asks them to do.
 *
 * WHAT IS STILL HAND-COPIED, NAMED RATHER THAN LEFT TO BE FOUND. Every piece
 * of PROSE both Orders screens render is here, plus the labels INC-21's review
 * named individually (the fulfilment form, the list search, the back control).
 * Roughly sixty short FIELD LABELS and TABLE HEADERS on the detail — `Subtotal`,
 * `Postal code`, `Line total`, `Refunded by`, the four tab names — are still
 * written twice. They are mechanical and they should move, by the same argument
 * `products-copy.ts` makes for its own field vocabulary; they are not moved
 * HERE because INC-21 is the Pricing & inventory migration and a sixty-string
 * sweep of a different screen is its own change with its own diff to read. It
 * is recorded in that increment's commit body as a follow-up rather than left
 * as an unmarked gap: the risk is a label drifting on one surface, which is
 * exactly what this module exists to prevent.
 *
 * WHEN THE BLOCK KIT SCREEN IS RETIRED, this module goes back to
 * `@urumi.ai/otta-admin-react` and stops being shared. It is a migration artefact and
 * should be read as one.
 */
import { currencyPaymentIncrement, inputMinorUnitDigits } from "./currencies.js";
import { formatMinorUnitsInput, moneyInputExample, moneyPrecisionPhrase } from "./money-input.js";
import { fitBanner } from "./copy.js";
import type { RowNoun, ZeroStateCopy } from "./list-outcome.js";

/** How the Orders list names one row and many. */
export const ORDERS_NOUN: RowNoun = { one: "order", other: "orders" };

/**
 * The standing half of the list's intro line — the row count goes in front of
 * it.
 *
 * 101 chars; the longest count line this screen can produce
 * (`25 orders on this page`) puts the whole line at 127 ≤ 140 (X-11).
 * "View-only" is gone: this console cancels, refunds, fulfils and annotates.
 */
export const ORDERS_LIST_INTRO =
	"Filter, open an order, and move it through its status flow. Money in the order's currency; dates UTC.";

/** Zero rows, no filter, first page: the collection itself is empty.
 *  Non-accusatory by construction — nothing has gone wrong — and it offers no
 *  way IN, because orders are not created in the admin (E-2). */
export const ORDERS_EMPTY: ZeroStateCopy = {
	title: "No orders yet",
	description: "Orders appear here as buyers check out.",
};

/** Zero rows with a filter on: the operator narrowed to nothing, so the way out
 *  is the filter. */
export const ORDERS_NO_MATCH: ZeroStateCopy & { readonly emptyText: string } = {
	title: "No orders match these filters",
	description:
		"Nothing came back for the filters you set. Clear them to go back to every order, or widen one and apply again.",
	emptyText: "No orders match these filters.",
};

/**
 * The second sentence on a FIRST-PAGE failure that had rows behind it.
 *
 * The rows are gone by the time this is read, and the operator watched them go.
 * It says WHY they went — they answered an earlier request and this render
 * cannot vouch for them — so the clearing reads as the screen refusing to state
 * something it no longer knows, rather than as data loss.
 */
export const ORDERS_STALE_CLEARED_NOTE =
	"The orders that were here have been cleared — they were from an earlier request and may no longer be current.";

/**
 * A PAGING failure's title, which is a smaller claim than the server's.
 *
 * The service answers a whole-collection refusal ("Orders could not be
 * reached"), and on page two that is disproved by the rows already on screen.
 * What failed is one page, so that is what the title says.
 *
 * IT NAMES NO DIRECTION, and that is a correction rather than a preference:
 * three controls now produce this card — `Load more`, `Next` and `Previous` —
 * and "load more" over a failed `Previous` describes a request the operator did
 * not make. The claim that has to be small is "one page", not "the page after".
 */
export const ORDERS_PAGE_FAILED_TITLE = "Couldn't open that page of orders";

/**
 * The reconciliation alert's sentence, on the order detail.
 *
 * It names the flag the SERVICE produced, so its length depends on service data
 * and it is the one banner on this screen that can blow §1's 240-character
 * budget through no fault of the copy. `fitBanner` is applied here rather than
 * at each call site, so neither surface can render the untrimmed version.
 */
export function reconciliationAlertSentence(flag: string): string {
	return fitBanner(
		`Settlement flagged this order: ${flag}. Resolve it under Fulfilment — recording a resolution moves no money and does not change the order.`,
	);
}

// ── the detail: line items and totals ────────────────────────────────────────

/** M-5, stated ONCE on the screen: G3's snapshot guarantee, in the operator's
 *  words. An order's line titles and prices are what the buyer paid, and no
 *  product edit rewrites them. */
export const ORDER_LINES_SNAPSHOT_NOTE =
	"Titles and prices are what the buyer paid — later product edits never change them.";

/** An order with no line items at all. */
export const ORDER_LINES_EMPTY = "No line items.";

// ── the detail: secondary surfaces that failed (E-1 / E-3) ───────────────────
//
// Each names WHAT failed, WHAT is unaffected, and the ONE next step — and never
// reads like a successful empty, which is the failure mode E-3 exists to
// prevent. A degraded read renders one line inside its own panel; it never
// blanks the detail and never fails the screen.

export const CUSTOMER_CONTEXT_UNAVAILABLE =
	"Customer context unavailable — it could not be loaded right now. The order itself is unaffected; reload, and if this persists it is a fault in the console itself.";

export const TIMELINE_UNAVAILABLE =
	"Timeline unavailable — it could not be loaded right now. The order itself is unaffected; reload, and if this persists it is a fault in the console itself.";

export const REFUNDS_UNAVAILABLE =
	"Refunds are unavailable right now — the refunds service could not be reached. The order itself is unaffected; reload to try again.";

/** NOT a failure: an order that predates address capture, or a digital-only
 *  one. The last clause is the one that matters operationally — the customer
 *  panel's address book is context, never where THIS order shipped. */
export const SHIPPING_ADDRESS_ABSENT =
	"No shipping address captured — this order predates capture, or is digital-only. The profile book under Order is context only, never where this order shipped.";

/** Under the totals of an order whose frozen tax snapshot recorded tax-inclusive
 *  prices (#421). Never shown for an order without that record. Only item tax
 *  sits inside the subtotal; shipping tax is added on top, so the copy says so. */
export const PRICES_INCLUDED_TAX = "Prices included tax (item tax is already in the subtotal)";

/** A timeline that loaded and holds nothing yet. */
export const TIMELINE_EMPTY = "No timeline activity yet.";

// ── the detail: reconciliation ───────────────────────────────────────────────

/** DA-4: this records a decision and moves no money — say so, and never style
 *  it as danger. The last clause is the next step, and dropping it (as the
 *  React tier's hand-copy had) leaves an operator who owes the buyer money with
 *  nowhere to go. */
export const RESOLVE_RECONCILIATION_NOTE =
	"Recording a resolution logs your decision only — it moves no money and does not change the order. Refund in Money if the buyer is owed one.";

// ── the detail: cancellation ─────────────────────────────────────────────────

/** DA-3 state 1's required alert on the Cancel group. */
export const CANCEL_BANNER = {
	title: "Cancelling is permanent",
	description:
		"Cancelling moves this order to “cancelled”, emails the buyer and releases the held stock. It cannot be undone.",
} as const;

/** The line above the four reason buttons. */
export const CANCEL_PICK_REASON = "Pick the reason — cancelling is immediate.";

/** The cancel confirm dialog's fixed parts. The sentence is
 *  {@link cancelConfirmText}, which needs the reason. */
export const CANCEL_CONFIRM = {
	title: "Cancel this order?",
	confirm: "Yes, cancel the order",
	deny: "Keep the order",
} as const;

/**
 * What a cancellation will do with the order's money and stock (QA T1-4) — the
 * input every piece of cancel copy is composed from, so the banner, the group
 * label and the confirm cannot describe three different cancellations.
 *
 * - `refund` — the amount it will return, ALREADY FORMATTED (`"$24.00"`), or null
 *   when nothing is refundable (an unpaid order, or nothing was captured).
 * - `refundAutomatic` — whether the order's gateway can return it. False means the
 *   cancel will be refused: Otta does not cancel while keeping the money.
 * - `stock` — `release` (a pending order's held stock goes back), `restock` (sold
 *   units return), `keep` (the operator unticked Return to stock), `none` (no
 *   physical units) or `returned` (a shipped, unpaid cash-on-delivery order: its
 *   units go back on sale at once, though the parcel is still out).
 */
export interface CancelEffects {
	readonly refund: string | null;
	readonly refundAutomatic: boolean;
	readonly stock: "release" | "restock" | "keep" | "none" | "returned";
}

/** A pending order's cancellation: no money, held stock released. */
export const PENDING_CANCEL_EFFECTS: CancelEffects = {
	refund: null,
	refundAutomatic: true,
	stock: "release",
};

/** A shipped, unpaid cash-on-delivery order's cancellation (ADR-0044, B-N5):
 *  no money, and its units go back on sale the moment it is cancelled — so
 *  the copy says to cancel only once the parcel has come back. */
export const SHIPPED_UNPAID_CANCEL_EFFECTS: CancelEffects = {
	refund: null,
	refundAutomatic: true,
	stock: "returned",
};

/** The Return-to-stock box beside the cancel controls of a paid order. */
export const CANCEL_RESTOCK_LABEL = "Return the items to stock";
export const CANCEL_RESTOCK_HINT =
	"Untick for goods that came back damaged or were lost, that are already picked or packed, or that you restocked by hand.";

/** A paid order's cancel group when the refund ledger could not be read: what
 *  cancelling would refund is UNKNOWN — never "nothing" — so no control is offered. */
export const CANCEL_REFUNDS_UNKNOWN =
	"The refund ledger couldn’t be loaded, so Otta can’t say what cancelling this order would refund. Reload before cancelling.";

/** The cancel confirm's sentence, named by the human REASON LABEL rather than
 *  the wire value — the operator picked a label and must read the same one
 *  back. It states the money and the stock, because those are what cannot be
 *  undone (T1-4: it used to promise "released" stock on a paid order and say
 *  nothing about the money). `effects` is REQUIRED: a caller that forgot it would
 *  get the pending sentence on a paid order. */
export function cancelConfirmText(reasonLabel: string, effects: CancelEffects): string {
	if (effects.stock === "release") {
		return `Cancel this order as “${reasonLabel}”? This is permanent — the order cannot be un-cancelled, and the held stock is released.`;
	}
	if (effects.stock === "returned") {
		return `Cancel this order as “${reasonLabel}”? This is permanent — the items go back on sale at once, so do it only when the parcel has come back.`;
	}
	const money =
		effects.refund === null ? "nothing is refunded" : `${effects.refund} is refunded to the buyer`;
	const stock =
		effects.stock === "restock"
			? ", and the items go back to stock"
			: effects.stock === "keep"
				? ", and nothing goes back to stock"
				: "";
	return `Cancel this order as “${reasonLabel}”? This is permanent — ${money}${stock}.`;
}

/** The Cancel group's alert sentence for these effects. A pending order's is
 *  {@link CANCEL_BANNER}'s, unchanged. */
export function cancelBannerText(effects: CancelEffects): string {
	if (effects.stock === "release") return CANCEL_BANNER.description;
	if (effects.stock === "returned") {
		return "Cancelling returns the items to stock at once — do it when the parcel has come back. It moves this order to “cancelled” and emails the buyer. It cannot be undone.";
	}
	if (effects.refund !== null && !effects.refundAutomatic) {
		return `Otta can’t refund this order’s ${effects.refund} automatically, so it can’t be cancelled here — that would keep the buyer’s money. Send the refund yourself and record it as a manual refund in Money → Refunds — a full refund closes the order as refunded, so restock the items by hand if they came back.`;
	}
	const parts = [
		effects.refund === null
			? null
			: `refunds ${effects.refund} to the buyer’s original payment method`,
		effects.stock === "restock"
			? "returns the items to stock"
			: effects.stock === "keep"
				? "keeps the items out of stock"
				: null,
	].filter((part): part is string => part !== null);
	const lead = parts.length === 0 ? "Cancelling" : `Cancelling ${parts.join(", ")},`;
	const email =
		effects.refund === null
			? "emails the buyer"
			: "emails the buyer that their refund is on its way";
	return `${lead} moves this order to “cancelled” and ${email}. It cannot be undone.`;
}

/** The Cancel group's label for these effects (D-6a: it carries the consequence). */
export function cancelGroupLabel(effects: CancelEffects): string {
	if (effects.stock === "release") return CANCEL_GROUP_LABEL;
	if (effects.stock === "returned") return "Cancel order — permanent, returns the items to stock";
	return effects.refund === null
		? "Cancel order — permanent"
		: "Cancel order — permanent, refunds the buyer";
}

// ── the detail: the refunded transition ──────────────────────────────────────

/** The one bookkeeping transition dangerous enough to confirm. The sentence's
 *  whole job is to separate the LEDGER from the MONEY: marking an order
 *  refunded moves nothing, so it is for a refund made OUTSIDE Otta (the Stripe
 *  dashboard, a bank transfer), and it emails the buyer nothing — Otta does not
 *  tell a buyer about money it did not move (QA T1-6). */
export const MARK_REFUNDED_CONFIRM = {
	title: "Mark this order refunded?",
	text: "Marks the order refunded for bookkeeping, for a refund you made outside Otta. It does not move money and does not email the buyer — to refund through Otta, use Money → Refunds.",
	confirm: "Yes, mark refunded",
	deny: "Keep as is",
} as const;

// ── the detail: downloads (issue #447) ──────────────────────────────────────

/** The Downloads group's one line: what the control is for. A dispute or
 *  chargeback moves no order state, so nothing else closes access for it. */
export const REVOKE_DOWNLOADS_NOTE =
	"Buyers can download this order’s files. After a dispute or chargeback, revoke access here: refunds and cancellations made in Otta already do it.";

/** What the Downloads group says once access is closed. */
export const DOWNLOADS_REVOKED_NOTE =
	"Download access was revoked. The buyer’s download links for this order no longer work.";

/** The confirm before revoking. Revocation is terminal, so the text says it
 *  cannot be undone, and that it moves no money and emails nobody. */
export const REVOKE_DOWNLOADS_CONFIRM = {
	title: "Revoke download access?",
	text: "The buyer’s download links for this order stop working at once. This can’t be undone. It does not refund, cancel or email anyone; History records that you did it.",
	confirm: "Yes, revoke access",
	deny: "Keep access",
} as const;

/** The confirm before ending every session of the order's customer. */
export const END_SESSIONS_CONFIRM = {
	title: "End all sessions?",
	text: "Every signed-in session of this customer ends at once, including copied cookies. They can sign in again with a new link.",
	confirm: "Yes, end all sessions",
	deny: "Keep sessions",
} as const;

export const END_SESSIONS_NOTE =
	"Sessions this customer still holds. End all sessions if a device was lost or a cookie was copied.";

// ── the detail: refunds ──────────────────────────────────────────────────────

/** DA-7: no control at all, one line naming the reason. */
export const FULLY_REFUNDED_NOTE = "Fully refunded — nothing left to refund.";

/** The additive-refunds warning: recording a refund twice records two refunds. */
export const REFUND_ADDITIVE_NOTE =
	"Refunds are additive: recording one twice records two refunds.";

/** A refund amount that does not parse to a positive amount. Both surfaces
 *  refuse before anything is sent, and both say the same thing — including the
 *  clause that answers the operator's actual question. */
export const REFUND_AMOUNT_INVALID =
	"Enter a valid refund amount greater than zero (e.g. 19.99). Nothing was changed.";

/** A refund amount with more decimal places than the currency's cents (QA round
 *  2: "7.001" was answered "enter a valid amount greater than zero", which it
 *  already was). */
export const REFUND_AMOUNT_PRECISION =
	"Use at most 2 decimal places for the refund amount (e.g. 19.99). Nothing was changed.";

/** {@link REFUND_AMOUNT_PRECISION} for the order's currency: word for word that
 *  sentence for a two-decimal (or unlisted) currency, and the currency's own
 *  rule otherwise (JPY has no decimal places; KWD has three). */
export function refundAmountPrecisionText(currencyCode: string): string {
	if (inputMinorUnitDigits(currencyCode) === 2) return REFUND_AMOUNT_PRECISION;
	const example = moneyInputExample("19.99", currencyCode);
	return `Use ${moneyPrecisionPhrase(currencyCode)} for the ${currencyCode} refund amount (e.g. ${example}). Nothing was changed.`;
}

/**
 * Whether `amountCents` is a refund amount the order's currency can be paid back
 * in through a provider: a whole multiple of its payment increment (KWD, BHD,
 * OMR, JOD: 10 — 0.010), or the WHOLE remaining amount, whatever it is (an order
 * placed before checkout rounded its total may hold a remainder of any size;
 * Stripe itself still refuses an off-step one). Every other currency has no
 * increment, so any amount passes and the refund form behaves as it always did.
 * A manual refund on an order no current provider captured skips this (#447).
 *
 * A PRE-CHECK only: the deciding rule is the domain's `refundOrder`, which refuses
 * the same amounts with `AMOUNT_NOT_PAYMENT_INCREMENT` for every caller.
 */
export function isRefundableIncrement(
	amountCents: number,
	remainingCents: number,
	currencyCode: string,
): boolean {
	const increment = currencyPaymentIncrement(currencyCode);
	return increment === undefined || amountCents % increment === 0 || amountCents === remainingCents;
}

/** The refusal for a refund amount that is not a multiple of the currency's
 *  payment increment (see {@link isRefundableIncrement}). */
export function refundIncrementText(currencyCode: string): string {
	const increment = currencyPaymentIncrement(currencyCode) ?? 1;
	const step = formatMinorUnitsInput(increment, currencyCode);
	return `${currencyCode} refunds go back in steps of ${step} — enter a multiple of ${step} (e.g. ${moneyInputExample("19.99", currencyCode)}), or refund the full remaining amount. Nothing was changed.`;
}

/** True when an otherwise-plain amount has more decimal places than the
 *  currency's input allows (two for a two-decimal or unlisted currency — the
 *  original rule; any at all for a zero-decimal currency such as JPY). */
export function hasExcessDecimals(input: string, currencyCode: string): boolean {
	const digits = inputMinorUnitDigits(currencyCode);
	const m = /^\d+\.(\d+)$/.exec(input.trim());
	return m !== null && (m[1] ?? "").length > digits;
}

/** A refund with nobody recorded as issuing it. */
export const REFUND_BY_REQUIRED =
	"Enter who is issuing or recording this refund. Nothing was changed.";

/** The over-ceiling refusal. Takes ALREADY-FORMATTED money — the caller has the
 *  order's currency and `formatAmount`; this module states the sentence, not
 *  the money. Names what to enter INSTEAD, which is the half a bare
 *  "amount too high" leaves the operator to work out. */
export function refundTooHighText(amount: string, remaining: string): string {
	return `${amount} is more than the ${remaining} that remains refundable on this order. Enter ${remaining} or less.`;
}

/** The title above {@link refundTooHighText}. */
export const REFUND_TOO_HIGH_TITLE = "Amount too high";

/**
 * The same refusal as ONE line, for a surface that shows an inline error rather
 * than a titled banner.
 *
 * ITS TWO SIBLINGS SET THE PATTERN and it had drifted off them (INC-21 review):
 * {@link REFUND_AMOUNT_INVALID} and {@link REFUND_BY_REQUIRED} both name the
 * problem and both end "Nothing was changed." — the clause that answers the
 * question an operator actually has after a refused refund. The React tier's
 * over-ceiling message stated neither, so of the three refusals on one form,
 * two reassured and one did not. Composed here so the inline and banner
 * renderings cannot say different things about the same ceiling.
 */
export function refundTooHighInline(amount: string, remaining: string): string {
	return `${REFUND_TOO_HIGH_TITLE} — ${refundTooHighText(amount, remaining)} Nothing was changed.`;
}

// ── the detail: group labels ─────────────────────────────────────────────────
//
// D-6: a group's label carries its ANSWER, and D-6a says a destructive group's
// label carries the CONSEQUENCE rather than the verb (X-35's bare-verb check).
// Shared for the same reason every string above is: two Orders screens in one
// sidebar must not label the same group two ways.

/** The Cancel group of a PENDING order. Names what cancelling COSTS, not merely
 *  that it cancels. A paid order's is {@link cancelGroupLabel}'s. */
export const CANCEL_GROUP_LABEL = "Cancel order — permanent, releases held stock";

/** The partial-refund group. A bare noun would make the most dangerous control
 *  on the panel its quietest thing. */
export const REFUND_PARTIAL_GROUP_LABEL = "Refund a different amount — cannot be reversed";

/** The Refunds group at a ZERO ceiling. D-6b replaces the degenerate
 *  `$0.00 of $0.00` ratio with the fact itself, because a ratio whose
 *  denominator is zero tells an operator nothing and reads like a bug. */
export const REFUNDS_GROUP_EMPTY_LABEL = "Refunds — nothing captured, nothing to refund";

/** The Refunds group's ratio label. Takes ALREADY-FORMATTED money: this module
 *  states the sentence, the caller states the currency. */
export function refundsGroupLabel(refunded: string, ceiling: string): string {
	return `Refunds — ${refunded} of ${ceiling} refunded`;
}

// ── the detail's fulfilment form, and the list's search ─────────────────────
//
// A's review found these hand-copied on both surfaces. They are labels rather
// than prose, and the reasoning `products-copy.ts` records applies here too:
// two Orders screens in one sidebar make "same field, same words" a contract.

/** The back control, on the detail and on its failure state. */
export const ORDERS_BACK_LABEL = "← Back to orders";

/** The list's free-text filter. It names ALL THREE things it searches, because
 *  an operator who thinks it is id-only will not paste an email into it — and
 *  one that reaches a purchased SKU without saying so is a feature that ships
 *  dark. It also names EACH match mode, following `products-copy.ts`'s
 *  `Search (SKU exact, or title contains)`: a mode is worth a word exactly when
 *  it changes what the operator should type. A SKU is matched whole (`exact`).
 *  The id and the email match a PREFIX — the port's guarantee
 *  (`OrderListFilter.search`), and all the document store serves — so a
 *  mid-string fragment such as `example.com` finds nothing. This label used to
 *  say nothing about that, on the theory that the email forgave any fragment;
 *  QA searched a domain, got "No orders match", and read it as a broken search.
 *  `start of` is the two words that prevent it. An order number is searched WITH
 *  its `#` (ADR-0033) — the leading example (`#3F9A2`) says so within the §1
 *  label budget. */
export const ORDERS_SEARCH_LABEL = "Search: #3F9A2, start of order ID or buyer email, exact SKU";

/** The fulfilment form. `Ship date (optional, UTC)` states the zone in the
 *  LABEL because the control is a bare `<input type="date">` that shows none —
 *  the one field on this screen whose value cannot carry its own timezone. */
export const FULFILMENT_LABELS = {
	carrier: "Carrier",
	trackingNumber: "Tracking number",
	trackingUrl: "Tracking URL (optional)",
	shippedAt: "Ship date (optional, UTC)",
	recordedBy: "Recorded by",
	submit: "Record fulfilment & ship",
} as const;
