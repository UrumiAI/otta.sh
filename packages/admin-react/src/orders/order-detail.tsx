/**
 * The React order detail.
 *
 * THE INFORMATION ARCHITECTURE IS THE BLOCK KIT ONE, deliberately and to the
 * block: an H1 naming the customer and the day, a back control, the notice, the
 * reconciliation alert, a six-entry identity strip, then four constant tabs —
 * `Order`, `Fulfilment`, `Money`, `History`. An operator moving between the two
 * screens during the migration must not have to relearn where anything is, and
 * §4's skeleton was argued out once already.
 *
 * WRITES GO BACK TO THE BLOCK KIT HANDLER, UNCHANGED. Every button here posts
 * the same `action_id` and the same `value` its Block Kit counterpart posts, and
 * the plugin forwards both to `orders-page.ts`'s action for that id. So the
 * watermark (`state`, `refundedSoFarCents`) the operator OBSERVED still rides
 * with the click and is still re-checked against live truth before anything is
 * written; the idempotency key is still content-derived and not a nonce; and
 * every refusal message an operator can see here was authored, budgeted and
 * suite-covered for the Block Kit screen. This file decides nothing about money.
 *
 * WHAT REPLACES THE STAGED "REVIEW" STEP. Block Kit's refund and cancel flows
 * are two-step (`…-review` stages the input server-side, then a confirm button
 * appears) because a Block Kit form cannot show a confirm dialog over the values
 * the operator just typed — the only way to put a reviewable summary in front of
 * them is a server round trip that re-renders the group. React can show the
 * dialog directly, so the review step collapses into the confirm: the operator
 * reads the SAME sentence, composed by the SAME shared
 * `refundConfirmText`, before anything is sent. Nothing is lost by the collapse,
 * because every validation the review step performed is performed again — server
 * side, against live truth — by the write handler itself. That is what makes the
 * shorter path safe rather than merely faster.
 *
 * EVERY AUTHORED STRING ON THIS SCREEN IS SHARED (INC-21). The first cut copied
 * roughly a dozen of them by hand from `orders-page.ts` and recorded a rider
 * saying so; closing it found FOUR places the two surfaces had already drifted
 * in the weeks between — typographic quotes, a shortened reconciliation note
 * that dropped its next step, an over-refund refusal that stated the fact but
 * not the instruction, and an additive-refunds warning whose "next step" clause
 * is true only on the surface that has one. `@urumi.ai/otta-admin-presentation`'s
 * `orders-copy.ts` records each. Nothing here authors copy any more; a string
 * that has to change changes once.
 */
import {
	CANCEL_CONFIRM,
	CANCEL_PICK_REASON,
	CANCEL_REFUNDS_UNKNOWN,
	CANCEL_RESTOCK_HINT,
	CANCEL_RESTOCK_LABEL,
	CUSTOMER_CONTEXT_UNAVAILABLE,
	FULFILMENT_LABELS,
	FULLY_REFUNDED_NOTE,
	CANCEL_BANNER,
	MARK_REFUNDED_CONFIRM,
	DOWNLOADS_REVOKED_NOTE,
	REVOKE_DOWNLOADS_CONFIRM,
	REVOKE_DOWNLOADS_NOTE,
	END_SESSIONS_CONFIRM,
	END_SESSIONS_NOTE,
	PENDING_CANCEL_EFFECTS,
	SHIPPED_UNPAID_CANCEL_EFFECTS,
	ORDERS_BACK_LABEL,
	ORDER_LINES_EMPTY,
	ORDER_LINES_SNAPSHOT_NOTE,
	PRICES_INCLUDED_TAX,
	REFUNDS_GROUP_EMPTY_LABEL,
	REFUNDS_UNAVAILABLE,
	REFUND_ADDITIVE_NOTE,
	REFUND_AMOUNT_INVALID,
	hasExcessDecimals,
	refundAmountPrecisionText,
	refundIncrementText,
	isRefundableIncrement,
	REFUND_PARTIAL_GROUP_LABEL,
	RESOLVE_RECONCILIATION_NOTE,
	SHIPPING_ADDRESS_ABSENT,
	TIMELINE_EMPTY,
	TIMELINE_UNAVAILABLE,
	UNNAMED_REFUND_RECIPIENT,
	buyerReferenceText,
	cancelBannerText,
	cancelConfirmText,
	cancelGroupLabel,
	fit,
	formatAmount,
	formatDate,
	formatMinorUnitsInput,
	formatTimestamp,
	autoCancelNote,
	isOfflineMarkPaid,
	markPaidConfirm,
	maskBuyerEmail,
	orderLineTaxStatusNote,
	orderStateCell,
	orderNumberOf,
	parseMinorUnitsInput,
	reconciliationAlertSentence,
	reconciliationSummary,
	paymentMethodLabel,
	refundCapabilityText,
	refundConfirmText,
	refundTooHighInline,
	refundsGroupLabel,
	transitionButtonLabel,
	UNPAID_ORDER_STATES,
	type CancelEffects,
} from "@urumi.ai/otta-admin-presentation";

/** The states an order can still be cancelled from — the state machine's own
 *  `→ cancelled` sources. The Cancel group is rendered only for these. ADR-0044
 *  adds cash on delivery's two: unpaid, and shipped unpaid (a refused delivery,
 *  the parcel returned). */
const CANCELLABLE_STATES: ReadonlySet<string> = new Set([
	"pending",
	"paid",
	"processing",
	"awaiting_payment",
	"shipped_awaiting_payment",
]);

/** The states the Fulfilment form records a shipment from: `processing`, and
 *  an unpaid cash-on-delivery order, which ships before the cash (ADR-0044:
 *  it moves to `shipped_awaiting_payment`). */
const SHIPPABLE_STATES: ReadonlySet<string> = new Set(["processing", "awaiting_payment"]);
const RETURNABLE_STATES: ReadonlySet<string> = new Set(["shipped", "delivered", "completed"]);

/** The Cancel group's alert title — the same on every order. */
const CANCEL_BANNER_TITLE = CANCEL_BANNER.title;
import * as React from "react";
import {
	fetchOrderDetail,
	isFailure,
	performAction,
	type CustomerContext,
	type DetailPayload,
	type RefundsSummary,
	type TimelineEntry,
} from "../console-api.js";
import {
	Button,
	CopyIdButton,
	ConfirmDialog,
	EndHeader,
	FAIL_ACCENT,
	Field,
	Fields,
	Group,
	KUMO,
	Notice,
	RevealToggle,
	StatusPill,
	Table,
	endCellStyle,
	inputStyle,
	panelStyle,
} from "../ui.js";
import { orderStateTone } from "./order-state-tone.js";

/** The states whose transition button is destructive enough to confirm — the
 *  same single-member set the Block Kit screen uses. */
const DANGER_TRANSITIONS: ReadonlySet<string> = new Set(["refunded"]);

const TAB_LABELS = ["Order", "Fulfilment", "Money", "History"] as const;

/** The id the refusal message carries so the input it is about can point at it
 *  with `aria-describedby`. The message renders only while a refusal stands, and
 *  the association is written only then, so it can never dangle. */
const REFUND_ERROR_ID = "otta-refund-refusal";

/** Which of the refund form's two inputs a refusal is about. Two of the three
 *  refusals are about the amount and one is about who is issuing the refund; a
 *  refusal that did not carry this could only ever focus one of them. */
export type RefundRefusalField = "amount" | "refundedBy";

export interface RefundRefusal {
	readonly message: string;
	readonly field: RefundRefusalField;
}

export type RefundCheck =
	| { readonly ok: true; readonly amountCents: number }
	| { readonly ok: false; readonly refusal: RefundRefusal };

/**
 * The refund form's refusals, in the order the operator meets them: an amount that
 * does not parse (with its own sentence for too many decimal places), then one over
 * the remainder. A blank `Refunded by` is not one of them (QA round 2).
 *
 * Parsed with the SHARED input parser — exact integer string math, never
 * `parseFloat(...) * 100`. The refusal copy is the write handler's own, restated
 * here only because this check happens before the dialog rather than after the
 * click.
 */
export function checkRefundInput(
	amountInput: string,
	/** Not checked any more: a blank `Refunded by` is the signed-in operator, whom
	 *  the server records (QA round 2). Kept so callers pass what the form holds. */
	_refundedBy: string,
	remainingCents: number,
	currency: string,
	/** `refundAutomatic` is the gateway's honest `refundable` (default true): true ⇒
	 *  the money goes back through the provider, so the currency's payment step
	 *  applies. `providerCaptured` (default true) is the server's word that a
	 *  current provider captured this order: a MANUAL refund keeps the step then
	 *  too, because the rest may go back through that provider later. Only a
	 *  manual refund with no provider capture takes any minor-unit amount (#447). */
	{
		refundAutomatic = true,
		providerCaptured = true,
	}: { refundAutomatic?: boolean; providerCaptured?: boolean } = {},
): RefundCheck {
	// In the ORDER's currency: a JPY refund of "1500" is 1500 yen, never 150000.
	const parsed = parseMinorUnitsInput(amountInput, currency, { allowZero: false });
	if (parsed === null) {
		return {
			ok: false,
			refusal: {
				message: hasExcessDecimals(amountInput, currency)
					? refundAmountPrecisionText(currency)
					: REFUND_AMOUNT_INVALID,
				field: "amount",
			},
		};
	}

	if (parsed > remainingCents) {
		return {
			ok: false,
			refusal: {
				message: refundTooHighInline(
					formatAmount(parsed, currency),
					formatAmount(remainingCents, currency),
				),
				field: "amount",
			},
		};
	}
	// ADR-0035's amendment, AFTER the ceiling (an amount that is too high is told
	// so first): KWD, BHD, OMR and JOD are paid back in steps of 0.010, or the
	// whole remainder — through the gateway, or manually on an order the provider
	// captured. The domain refuses the same (`AMOUNT_NOT_PAYMENT_INCREMENT`).
	if (
		(refundAutomatic || providerCaptured) &&
		!isRefundableIncrement(parsed, remainingCents, currency)
	) {
		return { ok: false, refusal: { message: refundIncrementText(currency), field: "amount" } };
	}
	return { ok: true, amountCents: parsed };
}

/**
 * What the refunds group shows beneath its ledger.
 *
 * THE CEILING IS THE TEST, NOT THE REMAINDER. An order that was never captured
 * has a ceiling of zero and therefore a remainder of zero, and reading that
 * remainder as "everything has been refunded" told an operator an order was
 * fully refunded one line under a heading saying nothing was ever captured.
 * Absent is not zero, and zero is not all of it. This is the same condition the
 * group's own label uses, which is why the two can no longer disagree.
 */
export type RefundPanelMode = "empty" | "fully-refunded" | "form";

/** A refund row's lifecycle, as the ledger labels it. A row with no status came
 *  from a plugin that only ever listed finalized refunds. */
type RefundRowStatus = "recorded" | "reserved" | "unverified";

/**
 * An input in error. It sets the SAME `border` shorthand `inputStyle` does, never
 * the `borderColor` longhand on top of it: toggling a longhand off under a live
 * shorthand is a React style collision ("Removing borderColor border" — QA's
 * console on the refund amount), which can leave the error border painted after
 * the error is gone.
 */
const invalidInputStyle: React.CSSProperties = {
	...inputStyle,
	border: `1px solid ${FAIL_ACCENT}`,
};

function refundRowStatus(refund: RefundsSummary["refunds"][number]): RefundRowStatus {
	return refund.status === "reserved" || refund.status === "unverified"
		? refund.status
		: "recorded";
}

const REFUND_STATUS_LABEL: Readonly<Record<RefundRowStatus, string>> = {
	recorded: "Refunded",
	reserved: "In progress",
	unverified: "Outcome unknown — check your payment provider",
};

/** Money that actually came back. An older plugin sends no finalized total, and
 *  listed only finalized rows, so its active total is the same figure. */
function finalizedRefundedCents(refunds: RefundsSummary): number {
	return refunds.finalizedTotalCents ?? refunds.refundedTotalCents;
}

export function refundPanelMode(summary: {
	readonly ceilingCents: number;
	readonly remainingCents: number;
}): RefundPanelMode {
	if (summary.ceilingCents === 0) return "empty";
	return summary.remainingCents <= 0 ? "fully-refunded" : "form";
}

/** A pending confirm: what the operator is about to do, and the sentence they
 *  must read first. Held as ONE piece of state so two dialogs can never be open
 *  at once and so a confirmed click cannot dispatch a different action than the
 *  one the dialog described. */
interface PendingAction {
	readonly actionId: string;
	readonly value: Record<string, string>;
	readonly title: string;
	readonly text: string;
	readonly confirmLabel: string;
	readonly denyLabel: string;
}

/** The timeline's event label — the same mapping as the Block Kit screen's
 *  `timelineWhat`, including reading the state through `orderStateCell` so a
 *  `Status → cancelled` line says `cancelled · closed` here too. */
function timelineWhat(entry: TimelineEntry): string {
	switch (entry.kind) {
		case "created":
			return "Order created";
		case "state_change":
			return `Status → ${orderStateCell(entry.toState ?? "")}`;
		case "note":
			return "Note added";
		case "fulfillment":
			return "Fulfilment recorded";
		case "cancellation":
			return "Cancelled";
		case "reconciliation_resolved":
			return "Reconciliation resolved";
		case "refund":
			return refundWhat(entry);
		case "return":
			return "Items returned";
		default:
			return entry.kind;
	}
}

/** A refund row in History (QA round 2): what kind of money went back, and
 *  whether it has gone back yet. */
function refundWhat(entry: TimelineEntry): string {
	const what =
		entry.purpose === "cancellation"
			? "Refund (cancellation)"
			: entry.purpose === "late-payment"
				? "Refund (late payment)"
				: "Refund";
	if (entry.status === "reserved") return `${what} — in progress`;
	if (entry.status === "unverified") return `${what} — outcome unknown`;
	return what;
}

function timelineWho(entry: TimelineEntry): string {
	return (
		entry.actor ??
		entry.author ??
		entry.recordedBy ??
		entry.cancelledBy ??
		entry.resolvedBy ??
		entry.refundedBy ??
		entry.returnedBy ??
		"—"
	);
}

/** A cancel reason as the operator chose it ("Customer requested it"), never the
 *  wire value (`customer_request`) — QA round 2. An unknown value reads as words. */
function cancelReasonText(reason: string, labels: ReadonlyMap<string, string>): string {
	return labels.get(reason) ?? reason.replaceAll("_", " ");
}

function timelineDetail(entry: TimelineEntry, reasonLabels: ReadonlyMap<string, string>): string {
	if (entry.kind === "note") return entry.body ?? "—";
	if (entry.kind === "fulfillment") {
		const parts = [entry.carrier, entry.trackingNumber].filter((p) => p != null && p.length > 0);
		return parts.length > 0 ? parts.join(" ") : "—";
	}
	if (entry.kind === "cancellation") {
		const reason =
			entry.reason != null && entry.reason.length > 0
				? cancelReasonText(entry.reason, reasonLabels)
				: "";
		const detail = entry.detail ?? "";
		const parts = [
			reason.length > 0 && detail.length > 0 ? `${reason}: ${detail}` : reason || detail,
			entry.refund != null
				? `refunded ${formatAmount(entry.refund.amount, entry.refund.currency)}`
				: "",
			entry.restockPending === true
				? "restock pending"
				: entry.restocked === true
					? "items returned to stock"
					: "",
		].filter((part) => part.length > 0);
		return parts.length > 0 ? parts.join(" · ") : "—";
	}
	if (entry.kind === "refund") {
		const amount =
			entry.amount != null && entry.currency != null
				? formatAmount(entry.amount, entry.currency)
				: "";
		const parts = [amount, entry.reason ?? ""].filter((part) => part.length > 0);
		return parts.length > 0 ? parts.join(" · ") : "—";
	}
	if (entry.kind === "return") {
		const items = (entry.lines ?? [])
			.map((line) => `${line.sku} ×${String(line.quantity)}${line.restock ? " restocked" : ""}`)
			.join(", ");
		const refund =
			entry.refund != null
				? `refunded ${formatAmount(entry.refund.amount, entry.refund.currency)}`
				: "";
		const parts = [items, entry.reason ?? "", refund].filter((part) => part.length > 0);
		return parts.length > 0 ? parts.join(" · ") : "—";
	}
	if (entry.kind === "reconciliation_resolved") return entry.outcome ?? "—";
	return "—";
}

/** #427: a line frozen as not ordinarily taxed says so beside its title; a
 *  taxable or unknown (pre-#427) line shows nothing. */
function LineTaxStatusNote({ taxStatus }: { taxStatus: string | undefined }): React.ReactNode {
	const note = orderLineTaxStatusNote(taxStatus);
	if (note === null) return null;
	return (
		<span data-testid="detail-line-tax-status" style={{ fontSize: 12, color: KUMO.subtle }}>
			{" · "}
			{note}
		</span>
	);
}

/** A tracking URL as a link — http(s) only, so a stored `javascript:` value can
 *  never become a clickable script. */
function trackingLink(url: string | null | undefined): React.ReactNode {
	if (url == null || url.length === 0) return "—";
	let safe = false;
	try {
		const protocol = new URL(url).protocol;
		safe = protocol === "https:" || protocol === "http:";
	} catch {
		safe = false;
	}
	return safe ? (
		<a className="otta-focusable" href={url} target="_blank" rel="noopener noreferrer">
			{url}
		</a>
	) : (
		url
	);
}

/** A secondary surface that could not be loaded. E-1: it degrades to one line
 *  inside its own panel and never blanks the detail or fails the screen. */
function Unavailable({ text }: { text: string }): React.ReactElement {
	return <p style={{ fontSize: 13, color: KUMO.subtle, margin: "0 0 12px" }}>{text}</p>;
}

/**
 * How far a refund confirm's recipient token may reach before it is cut,
 * with a visible ellipsis so an operator can SEE that it was cut.
 *
 * `buyerRef` is unverified free text up to 320 characters
 * (`min(1).max(320)`, format unchecked — the bound now lives solely in
 * `packages/plugin/src/storefront/checkout-route-input.ts`, the standalone
 * service's copy of it having been deleted with that package) landing inside a
 * ~200-character sentence (`order-refund-copy.ts`'s `CONFIRM_BUDGET`). That
 * function already refuses to overflow the budget, but its own answer to
 * overflow is to DROP the recipient silently and say "this order's buyer" —
 * fine for an honestly long value, and no defence at all against a short,
 * deliberately crafted one that stays under budget while reshaping the
 * sentence around it. 60 leaves ~140 characters of headroom under the
 * budget even with the longer of the two consequence clauses and the widest
 * realistic amount/id. THE TRADE-OFF IS NAMED, NOT HIDDEN: RFC 5321 allows
 * email addresses past 60 characters, so a legitimately long address is
 * visibly truncated here too (`refundConfirmText`'s own quoting marks where
 * it was cut) — accepted because the alternative is a number generous
 * enough to stop bounding the untrusted, reshaping case this clamp exists
 * for at all.
 */
export const REFUND_RECIPIENT_MAX_LEN = 60;

/**
 * Escape a literal `"` so it cannot close `refundConfirmText`'s own `"…"`
 * delimiter early (review round 3, finding 1). Backslash-escaping rather
 * than stripping: the character stays visible — an operator can still see
 * that the original text had a quote in it — while ceasing to be able to
 * act as ONE. Only the recipient token needs this; the order id and the
 * amount are never caller-supplied free text.
 */
function escapeQuoteForRecipient(value: string): string {
	return value.replaceAll('"', '\\"');
}

/**
 * A buyer-supplied value as this screen prints it (issue #377): in full when
 * the order's emails are revealed or the value is not an email at all, as
 * `maskBuyerEmail`'s hint otherwise. Every place the detail writes a buyer's
 * address reads through this one function, so the heading, the customer and
 * shipping groups and the refund confirm cannot disagree about whether the
 * order is masked.
 */
function shownEmail(value: string, revealed: boolean): string {
	if (revealed) return value;
	return maskBuyerEmail(value) ?? value;
}

/**
 * WHO A REFUND CONFIRM NAMES — review-mandated, and a DIFFERENT, STRICTER
 * question than {@link buyerReferenceText} answers for the heading and the
 * list cell. A destructive action's confirm text must name the most
 * TRUSTWORTHY identity available, not the most readable one:
 *
 *  1. The account email, but ONLY when it is PROVEN — `linkage === "claimed"`
 *     AND `emailVerifiedAt` is set. `identity.email` being PRESENT proves
 *     nothing by itself: on `linkage: "unclaimed"` the account is resolved by
 *     looking up the caller-supplied `buyerRef` itself
 *     (`domain/src/orders/customer-context.ts`), so an "email" reached that
 *     way is the SAME untrusted value laundered through a lookup, not a
 *     second, independent source — the earlier cut of this function called
 *     that branch "verified" and skipped the clamp on it, which was the
 *     defect (review finding N2). `detail.customer` is `null` whenever
 *     customer context could not be loaded, which is a NORMAL state (see
 *     `CUSTOMER_CONTEXT_UNAVAILABLE` elsewhere on this screen), not an
 *     error — so a missing customer falls through the chain below rather
 *     than rendering a placeholder account.
 *  2. `buyerRef` — caller-supplied, unverified free text, and now also where
 *     an UNPROVEN email lands — ESCAPED then CLAMPED (see
 *     {@link escapeQuoteForRecipient}, {@link REFUND_RECIPIENT_MAX_LEN})
 *     precisely because it is untrusted: `refundConfirmText` quotes this
 *     branch's return value, and an unescaped `"` inside it would close
 *     that quote early.
 *  3. {@link UNNAMED_REFUND_RECIPIENT} (`@urumi.ai/otta-admin-presentation`) — no
 *     rendering of `ABSENT` (the em dash) here. THE EM DASH IS NEVER A NOUN
 *     IN A SENTENCE: it is correct on the table cell and the heading, where
 *     it marks an empty FIELD, and wrong inside prose ("refund $42 to
 *     '—'?"), which reads as though "—" were the buyer's name rather than a
 *     marker for nothing being there. Keep this distinction — it is the
 *     kind of thing a later "simplification" merges back into one helper
 *     and reintroduces the em-dash-as-noun defect.
 *
 * MASKING CHANGES HOW THE RECIPIENT IS WRITTEN, NEVER WHICH ONE IT IS (issue
 * #377). The chain above picks the identity; `revealed` — the order's own
 * Show/Hide state — decides whether an email-shaped pick is written in full or
 * as its `j•••@g•••.com` hint. A confirm dialog is a screenshot like any other,
 * so it follows the screen behind it rather than quietly re-printing what the
 * operator chose to keep masked. The hint goes through the same escape and
 * clamp as the full value: its first character is still caller-supplied.
 */
function resolveRefundRecipient(
	identity: CustomerContext["identity"] | null | undefined,
	buyerRef: string | null | undefined,
	revealed: boolean,
): string {
	if (
		identity != null &&
		identity.linkage === "claimed" &&
		typeof identity.emailVerifiedAt === "string" &&
		identity.emailVerifiedAt.trim().length > 0 &&
		typeof identity.email === "string" &&
		identity.email.trim().length > 0
	) {
		return shownEmail(identity.email.trim(), revealed);
	}
	if (typeof buyerRef === "string" && buyerRef.trim().length > 0) {
		// ESCAPE BEFORE THE CLAMP (review round 3): `refundConfirmText` wraps
		// this value in a straight `"…"` delimiter, and a raw `"` inside
		// caller-supplied text closes that delimiter early — a quote the
		// untrusted value can itself close is worse than no delimiter, because
		// it implies a guarantee it does not provide. Escaping first, THEN
		// clamping, means a truncation that lands mid-escape can only ever
		// strand a bare backslash before the ellipsis, never a live,
		// unescaped `"`.
		return fit(
			escapeQuoteForRecipient(shownEmail(buyerRef.trim(), revealed)),
			REFUND_RECIPIENT_MAX_LEN,
		);
	}
	return UNNAMED_REFUND_RECIPIENT;
}

/**
 * The Money tab's refunds panel: a pure view over ONE loaded refunds summary and
 * the refund form's drafts. It holds no state — the drafts, the standing refusal
 * and the two focus refs belong to `OrderDetail`, which owns the write.
 *
 * ONE PREDICATE FEEDS BOTH THE GROUP'S HEADING AND ITS BODY. They are a line
 * apart on screen and used to be computed independently, which is exactly how a
 * heading saying "nothing captured" ended up over a sentence saying "fully
 * refunded". Derived once here, they cannot drift again — and because the panel
 * takes its summary as a prop, all three states can be rendered and asserted
 * directly rather than inferred from the screen around them.
 */
export function RefundsPanel({
	refunds,
	currency: cur,
	busy,
	askRefund,
	amountInput,
	setAmountInput,
	refundReason,
	setRefundReason,
	refundedBy,
	setRefundedBy,
	amountError,
	setAmountError,
	amountRef,
	refundedByRef,
	onResolveUnverified,
}: {
	readonly refunds: RefundsSummary;
	readonly currency: string;
	readonly busy: boolean;
	readonly askRefund: (amountCents: number) => void;
	readonly amountInput: string;
	readonly setAmountInput: (value: string) => void;
	readonly refundReason: string;
	readonly setRefundReason: (value: string) => void;
	readonly refundedBy: string;
	readonly setRefundedBy: (value: string) => void;
	readonly amountError: RefundRefusal | null;
	readonly setAmountError: (refusal: RefundRefusal | null) => void;
	readonly amountRef: React.RefObject<HTMLInputElement | null>;
	readonly refundedByRef: React.RefObject<HTMLInputElement | null>;
	/** A person's answer to a refund whose provider outcome is unknown (review
	 *  round 2); the screen confirms it first. Absent ⇒ no controls. */
	readonly onResolveUnverified?: (
		refund: RefundsSummary["refunds"][number],
		outcome: "confirmed" | "voided",
		refundRef: string,
	) => void;
}): React.ReactElement {
	const refundMode = refundPanelMode(refunds);
	// The provider refund id typed for each unknown-outcome row, by its key.
	const [resolveRefs, setResolveRefs] = React.useState<Readonly<Record<string, string>>>({});
	// A `voided` attempt moved nothing and is not a refund; it stays on the wire
	// for audit only. Everything else is listed WITH its status.
	const listed = refunds.refunds.filter((refund) => refund.status !== "voided");
	const showRefundKeys = listed.some((refund) => refundRowStatus(refund) === "unverified");
	const finalizedCents = finalizedRefundedCents(refunds);
	const recordedCount = listed.filter((refund) => refundRowStatus(refund) === "recorded").length;
	const unverifiedCents = listed
		.filter((refund) => refundRowStatus(refund) === "unverified")
		.reduce((sum, refund) => sum + refund.amountCents, 0);
	return (
		<>
			<section style={panelStyle}>
				<Fields
					testId="detail-money"
					entries={[
						["Captured", formatAmount(refunds.capturedTotalCents, cur)],
						["Refunded", formatAmount(finalizedCents, cur)],
						["Remaining refundable", formatAmount(refunds.remainingCents, cur)],
						["Refunds recorded", String(recordedCount)],
					]}
				/>
			</section>

			<Group
				testId="detail-refunds"
				label={
					refundMode === "empty"
						? REFUNDS_GROUP_EMPTY_LABEL
						: refundsGroupLabel(
								formatAmount(finalizedCents, cur),
								formatAmount(refunds.ceilingCents, cur),
							)
				}
			>
				{/*
				  THE CAPABILITY LINE IS ABOUT A REFUND THAT COULD HAPPEN, so it is
				  withdrawn when there is none to make. On an order that was never
				  captured it warned that refunding here issues a REAL refund through
				  Stripe and money moves back to the buyer, directly beside a heading
				  saying nothing was ever captured — a warning about an action the
				  panel is simultaneously refusing to offer.

				  IT IS GATED ON `refundMode`, NOT ON A SECOND CONDITION OF ITS OWN.
				  A separate predicate here is exactly how the heading and the body
				  drifted apart the first time; and it must not be re-derived from the
				  REMAINDER, because a never-captured order and a fully-refunded one
				  both have a remainder of zero and only one of them has nothing to
				  say. The ceiling is the test, once, for all three.
				*/}
				{refundMode !== "empty" && (
					<p style={{ fontSize: 12, color: KUMO.subtle }} data-testid="refund-capability">
						{refundCapabilityText(
							refunds.refundable,
							refunds.paymentMethod,
							refunds.settlement ?? null,
						)}
					</p>
				)}

				{unverifiedCents > 0 && (
					<p style={{ fontSize: 13 }} data-testid="refund-unverified-note">
						{`Refunds totalling ${formatAmount(unverifiedCents, cur)} have an unknown outcome — check your payment provider before refunding again. The amount stays reserved on this order until it is reconciled; match it in the provider by its idempotency key below.`}
					</p>
				)}

				{/*
				  THE IDEMPOTENCY KEY IS SHOWN ONLY WHERE IT HAS A JOB. It is how an
				  UNKNOWN-outcome refund is found in the provider's request log — the
				  note above says "match it … by its idempotency key below" — and for
				  nothing else: a settled refund is matched by its provider id. QA read
				  a column of `admin-refund:…` strings on every refund as internals
				  leaking into a money table, so the column appears only when some row
				  is unverified, and only that row prints its key.
				*/}
				{listed.length > 0 && (
					<Table
						testId="detail-refund-ledger"
						caption="Refunds recorded"
						headers={[
							<EndHeader label="Amount" />,
							"Status",
							"Provider ref",
							...(showRefundKeys ? ["Idempotency key"] : []),
							"By",
							"When",
						]}
					>
						{listed.map((refund, index) => (
							<tr key={`${refund.idempotencyKey ?? refund.refundRef ?? "ref"}:${String(index)}`}>
								<td className="otta-td otta-num" style={endCellStyle}>
									{formatAmount(refund.amountCents, refund.currency ?? cur)}
								</td>
								<td className="otta-td">{REFUND_STATUS_LABEL[refundRowStatus(refund)]}</td>
								<td className="otta-td">
									<code>{refund.refundRef ?? refund.providerRef ?? "—"}</code>
								</td>
								{showRefundKeys && (
									<td className="otta-td">
										{refundRowStatus(refund) === "unverified" && refund.idempotencyKey != null ? (
											<code>{refund.idempotencyKey}</code>
										) : (
											"—"
										)}
									</td>
								)}
								<td className="otta-td">{refund.refundedBy ?? "—"}</td>
								<td className="otta-td otta-num">
									{refund.createdAt != null ? formatTimestamp(refund.createdAt) : "—"}
								</td>
							</tr>
						))}
					</Table>
				)}

				{/* A refund whose outcome is UNKNOWN holds its amount until a person
				    checks the provider (review round 2): it is resolved here, either
				    way, behind a confirm. */}
				{onResolveUnverified !== undefined &&
					listed
						.filter(
							(refund) => refundRowStatus(refund) === "unverified" && refund.idempotencyKey != null,
						)
						.map((refund) => {
							const key = refund.idempotencyKey ?? "";
							return (
								<Group
									key={`resolve:${key}`}
									testId="resolve-refund"
									label={`Outcome unknown — ${formatAmount(refund.amountCents, refund.currency ?? cur)}: check your payment provider, then record what it shows`}
								>
									<div style={{ display: "grid", gap: 10, maxInlineSize: 420 }}>
										<Field label="Provider refund id (optional)">
											<input
												className="otta-focusable"
												data-testid="resolve-refund-ref"
												style={inputStyle}
												placeholder="e.g. re_…"
												value={resolveRefs[key] ?? ""}
												onChange={(event) =>
													setResolveRefs({ ...resolveRefs, [key]: event.target.value })
												}
											/>
										</Field>
										<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
											<Button
												testId="resolve-refund-confirmed"
												disabled={busy}
												label="Confirmed at the provider"
												onClick={() =>
													onResolveUnverified(refund, "confirmed", resolveRefs[key] ?? "")
												}
											/>
											<Button
												testId="resolve-refund-voided"
												disabled={busy}
												label="It didn’t happen"
												onClick={() => onResolveUnverified(refund, "voided", "")}
											/>
										</div>
									</div>
								</Group>
							);
						})}

				{/* The empty state says its piece once, in the heading. Repeating the
				    same sentence in the body read as a rendering fault, and the defect
				    this guards was a FALSE claim under that heading — not the absence
				    of a second true one. */}
				{refundMode === "empty" ? null : refundMode === "fully-refunded" ? (
					<p style={{ fontSize: 13, marginBlockStart: 12 }} data-testid="refunds-full-note">
						{FULLY_REFUNDED_NOTE}
					</p>
				) : (
					<div style={{ marginBlockStart: 12, display: "grid", gap: 12, maxInlineSize: 420 }}>
						<div>
							<Button
								testId="refund-full"
								danger
								disabled={busy}
								label={`Refund ${formatAmount(refunds.remainingCents, cur)} (full remaining)`}
								onClick={() => askRefund(refunds.remainingCents)}
							/>
						</div>
						<Group testId="refund-partial" label={REFUND_PARTIAL_GROUP_LABEL}>
							<div style={{ display: "grid", gap: 10 }}>
								<Field label={`Refund amount (${cur})`}>
									<input
										className="otta-focusable"
										data-testid="refund-amount"
										ref={amountRef}
										style={amountError?.field === "amount" ? invalidInputStyle : inputStyle}
										placeholder="e.g. 19.99"
										{...(amountError?.field === "amount"
											? { "aria-invalid": true, "aria-describedby": REFUND_ERROR_ID }
											: {})}
										value={amountInput}
										onChange={(event) => {
											setAmountInput(event.target.value);
											setAmountError(null);
										}}
									/>
								</Field>
								<Field label="Reason (optional)">
									<input
										className="otta-focusable"
										data-testid="refund-reason"
										style={inputStyle}
										value={refundReason}
										onChange={(event) => setRefundReason(event.target.value)}
									/>
								</Field>
								<Field label="Refunded by (optional — you, if left blank)">
									<input
										className="otta-focusable"
										data-testid="refund-by"
										ref={refundedByRef}
										style={amountError?.field === "refundedBy" ? invalidInputStyle : inputStyle}
										{...(amountError?.field === "refundedBy"
											? { "aria-invalid": true, "aria-describedby": REFUND_ERROR_ID }
											: {})}
										value={refundedBy}
										onChange={(event) => {
											setRefundedBy(event.target.value);
											setAmountError(null);
										}}
									/>
								</Field>
								{amountError !== null && (
									<p
										role="status"
										aria-live="polite"
										id={REFUND_ERROR_ID}
										data-testid="refund-amount-error"
										style={{
											fontSize: 12,
											margin: 0,
											fontWeight: 600,
											borderInlineStart: `3px solid ${FAIL_ACCENT}`,
											paddingInlineStart: 8,
											paddingBlock: 2,
										}}
									>
										{amountError.message}
									</p>
								)}
								<div>
									<Button
										testId="refund-partial-submit"
										danger
										disabled={busy}
										label="Refund this amount"
										onClick={() => {
											const checked = checkRefundInput(
												amountInput,
												refundedBy,
												refunds.remainingCents,
												cur,
												{
													refundAutomatic: refunds.refundable,
													// Absent from an older plugin ⇒ keep the step.
													providerCaptured: refunds.providerCaptured ?? true,
												},
											);
											if (!checked.ok) {
												// A refusal that leaves focus where it was makes the
												// operator hunt for the field it is about.
												setAmountError(checked.refusal);
												const target =
													checked.refusal.field === "amount"
														? amountRef.current
														: refundedByRef.current;
												target?.focus();
												return;
											}
											setAmountError(null);
											askRefund(checked.amountCents);
										}}
									/>
								</div>
								<p style={{ fontSize: 12, color: KUMO.subtle, margin: 0 }}>
									{REFUND_ADDITIVE_NOTE} The remaining refundable amount is{" "}
									{formatMinorUnitsInput(refunds.remainingCents, cur)}.
								</p>
							</div>
						</Group>
					</div>
				)}
			</Group>
		</>
	);
}

export function OrderDetail({
	orderId,
	onBack,
	initialTab = 0,
	onTabChange,
}: {
	orderId: string;
	onBack: () => void;
	/** The tab a shared link named (F23), already resolved from its slug — the
	 *  first tab whenever the link named none, or named one that no longer
	 *  exists. */
	initialTab?: number;
	/** Announced on every tab change, for the screen to write to the URL. The
	 *  detail never touches history itself: one writer. */
	onTabChange?: (index: number) => void;
}): React.ReactElement {
	const [detail, setDetail] = React.useState<DetailPayload | null>(null);
	const [failure, setFailure] = React.useState<{ title: string; description: string } | null>(null);
	const [notice, setNotice] = React.useState<{
		variant: "default" | "error";
		title: string;
		description: string;
	} | null>(null);
	const [tab, setTab] = React.useState(initialTab);
	const [pending, setPending] = React.useState<PendingAction | null>(null);
	const [busy, setBusy] = React.useState(false);
	const [generation, setGeneration] = React.useState(0);
	// Whether THIS order's buyer emails are shown in full (issue #377). Never
	// persisted, and never remembered across orders: the state carries the
	// order id it was set for, and a different `orderId` resets it DURING
	// RENDER (React's "adjust state when a prop changes" pattern) rather than
	// in an effect — so A revealed, then B, then back to A without a remount
	// paints A masked from its first frame, with no one-frame flash an effect
	// would allow.
	const [reveal, setReveal] = React.useState({ orderId, revealed: false });
	if (reveal.orderId !== orderId) setReveal({ orderId, revealed: false });
	const idBase = React.useId();
	const emailValueId = `${idBase}-buyer`;
	const accountEmailId = `${idBase}-account-email`;
	const contactEmailId = `${idBase}-contact-email`;
	const shipEmailId = `${idBase}-ship-email`;

	// Form drafts. They live beside the record rather than inside it because a
	// re-fetch after a write must not blank a field the operator is still typing
	// in — the Block Kit screen had to solve the same problem with a render-state
	// channel and prefills, precisely because its re-render remounts everything.
	const [amountInput, setAmountInput] = React.useState("");
	const [refundReason, setRefundReason] = React.useState("");
	const [refundedBy, setRefundedBy] = React.useState("");
	const [returnQty, setReturnQty] = React.useState<Record<string, string>>({});
	const [returnRestock, setReturnRestock] = React.useState<Record<string, boolean>>({});
	const [returnRefund, setReturnRefund] = React.useState(true);
	const [returnReason, setReturnReason] = React.useState("");
	const [cancelReason, setCancelReason] = React.useState("");
	const [cancelDetail, setCancelDetail] = React.useState("");
	const [cancelledBy, setCancelledBy] = React.useState("");
	// Return the units to stock on a paid order's cancel — ticked by default
	// (T1-4), unticked for goods that came back damaged.
	const [restock, setRestock] = React.useState(true);
	const [noteAuthor, setNoteAuthor] = React.useState("");
	const [noteBody, setNoteBody] = React.useState("");
	const [amountError, setAmountError] = React.useState<RefundRefusal | null>(null);
	// A refusal moves focus to the field it is about, so the two inputs it can
	// name are addressable from the submit handler.
	const amountRef = React.useRef<HTMLInputElement>(null);
	const refundedByRef = React.useRef<HTMLInputElement>(null);

	React.useEffect(() => {
		let cancelled = false;
		void fetchOrderDetail(orderId).then((result) => {
			if (cancelled) return;
			if (isFailure(result)) {
				setFailure({ title: result.title, description: result.description });
				return;
			}
			setFailure(null);
			setDetail(result);
		});
		return () => {
			cancelled = true;
		};
	}, [orderId, generation]);

	const dispatch = React.useCallback((action: PendingAction) => {
		setPending(null);
		setBusy(true);
		void performAction(action.actionId, action.value).then((result) => {
			setBusy(false);
			if (isFailure(result)) {
				setNotice({ variant: "error", title: result.title, description: result.description });
				return;
			}
			const served = result.notice;
			setNotice(
				served === null
					? null
					: {
							variant: served.variant === "error" ? "error" : "default",
							title: served.title,
							description: served.description,
						},
			);
			// Re-read: the write may have moved the state, the ledger, the
			// timeline and the notes, and every watermark rendered below has to
			// come from what the operator can now see.
			setGeneration((n) => n + 1);
		});
	}, []);

	if (failure !== null) {
		return (
			<div>
				<Button label={ORDERS_BACK_LABEL} onClick={onBack} testId="orders-back" />
				<div style={{ marginBlockStart: 16 }}>
					<Notice
						variant="error"
						title={failure.title}
						description={failure.description}
						testId="detail-failure"
					/>
				</div>
			</div>
		);
	}

	if (detail === null) {
		return (
			<p style={{ fontSize: 13, color: KUMO.subtle }} aria-live="polite">
				Loading order…
			</p>
		);
	}

	const order = detail.order;
	// The HEADING'S OWN QUESTION — "what to print" — answered by the same
	// shared helper the list's Customer cell uses. NOT what a refund confirm
	// uses: see `resolveRefundRecipient` below for why that is a stricter,
	// separate question.
	//
	// MASKED UNTIL REVEALED (issue #377): an email-shaped reference prints as
	// its hint until the operator presses Show email, and the full address is
	// not rendered anywhere in the document until then. `shownEmail` is the one
	// gate every buyer address on this screen goes through.
	const revealed = reveal.revealed && reveal.orderId === orderId && order.id === orderId;
	const recipient = shownEmail(buyerReferenceText(order.buyerRef), revealed);
	// The toggle is offered when there is an address on the order to reveal —
	// the reference itself, the account's email or the ship-to's — and not
	// otherwise: a guest order keyed by an opaque token has nothing to hide.
	const hasMaskedEmail = [
		order.buyerRef,
		detail.customer?.identity.email,
		detail.customer?.identity.buyerRef,
		order.shippingAddress?.email,
	].some((value) => maskBuyerEmail(value) !== null);
	const refunds = detail.refunds;
	const cur =
		refunds?.currency !== undefined && refunds.currency.length > 0
			? refunds.currency
			: order.totals.currency;
	// What cancelling THIS order does with money and stock (T1-4) — one value every
	// piece of cancel copy is composed from. A pending order releases its held stock
	// and refunds nothing; a paid one refunds what remains refundable (the server
	// computes the same remainder) and restocks unless the box is unticked.
	const hasPhysical = order.lines.some((line) => line.fulfillmentKind === "physical");
	// ADR-0044: an unpaid order — pending, or cash on delivery not yet paid — has
	// no money to refund and holds its stock, which a cancel releases.
	const unpaid = UNPAID_ORDER_STATES.has(order.state);
	const autoCancel = autoCancelNote(order.autoCancelAt);
	// A shipped, unpaid COD order's parcel is out: its cancel puts the units back
	// on sale at once, which its copy says (B-N5).
	const cancelEffects: CancelEffects = unpaid
		? order.state === "shipped_awaiting_payment"
			? SHIPPED_UNPAID_CANCEL_EFFECTS
			: PENDING_CANCEL_EFFECTS
		: {
				refund:
					refunds !== null && refunds.remainingCents > 0
						? formatAmount(refunds.remainingCents, cur)
						: null,
				refundAutomatic: refunds?.refundable ?? false,
				stock: !hasPhysical ? "none" : restock ? "restock" : "keep",
			};
	// A refund Otta cannot issue means the server will refuse the cancel, so no
	// control is offered for it — only the banner saying what to do instead.
	// An unreadable ledger on a paid order: what the cancel would refund is UNKNOWN,
	// so it is blocked too rather than described as refunding nothing.
	const refundsUnknown = !unpaid && refunds === null;
	const cancelBlocked =
		refundsUnknown || (cancelEffects.refund !== null && !cancelEffects.refundAutomatic);
	// Sent with every cancel of a paid order; a pending order's cancel ignores it.
	const restockValue: Record<string, string> = unpaid
		? {}
		: { restock: restock ? "true" : "false" };

	// The cancel reasons as the operator reads them, for History (QA round 2).
	const reasonLabels: ReadonlyMap<string, string> = new Map(
		detail.vocabulary.cancellationReasons.map((r) => [r.value, r.label]),
	);
	const totalsCur = order.totals.currency;
	const rounding = order.totals.roundingCents;
	const ladder: ReadonlyArray<readonly [string, string]> = [
		["Subtotal", formatAmount(order.totals.subtotalCents, totalsCur)],
		// The coupon the order was priced with, as the merchant stored it (QA round
		// 2: the detail showed "Discount $3.00" with no code).
		[
			order.totals.appliedCouponCode != null && order.totals.appliedCouponCode.length > 0
				? `Discount · ${order.totals.appliedCouponCode}`
				: "Discount",
			formatAmount(order.totals.discountCents, totalsCur),
		],
		["Shipping", formatAmount(order.totals.shippingCents, totalsCur)],
		// Issue #422: one row per tax off the order's frozen snapshot — always
		// itemized here, as WooCommerce's order screen is — else the single Tax row.
		...(order.totals.taxRows !== undefined && order.totals.taxRows.length > 0
			? order.totals.taxRows.map(
					(row) => [row.label, formatAmount(row.amountCents, totalsCur)] as const,
				)
			: [["Tax", formatAmount(order.totals.taxCents, totalsCur)] as const]),
		// #426: where that tax was charged, when the order recorded it.
		...(order.totals.taxAddress !== undefined
			? [["Tax location", taxLocationLabel(order.totals.taxAddress)] as const]
			: []),
		// ADR-0035's amendment: the total rounded to its currency's payment
		// increment, SIGNED — only on an order that has a non-zero one.
		...(rounding !== undefined && rounding !== 0
			? [
					[
						"Rounding",
						rounding > 0
							? `+${formatAmount(rounding, totalsCur)}`
							: formatAmount(rounding, totalsCur),
					] as const,
				]
			: []),
		["Total", formatAmount(order.totals.totalCents, totalsCur)],
	];

	const askRefund = (amountCents: number) => {
		if (refunds === null) return;
		const amount = formatAmount(amountCents, cur);
		// THE DESTRUCTIVE ACTION'S OWN, STRICTER RECIPIENT — see
		// `resolveRefundRecipient`. A PROVEN email first (claimed + verified),
		// then the clamped buyerRef, then the shared "this order's buyer"
		// fallback; never the heading's `recipient` (readable but unverified)
		// and never `ABSENT`.
		const refundRecipient = resolveRefundRecipient(
			detail.customer?.identity,
			order.buyerRef,
			revealed,
		);
		setPending({
			actionId: "orders:refund",
			value: {
				orderId: order.id,
				amountCents: String(amountCents),
				// The FINALIZED total: an attempt still in flight (or one whose outcome
				// is unknown) moved no money yet, and counting it would turn a retry
				// into a "someone else refunded this order" refusal.
				refundedSoFarCents: String(finalizedRefundedCents(refunds)),
				currency: cur,
				reason: refundReason,
				refundedBy,
			},
			title: `Refund ${amount}?`,
			// THE SHARED SENTENCE. Id first, 8 characters, the same helper the
			// Block Kit confirm calls — see `@urumi.ai/otta-admin-presentation`.
			text: refundConfirmText(order.id, amount, refundRecipient, refunds.refundable),
			confirmLabel: `Yes, refund ${amount}`,
			denyLabel: "Keep as is",
		});
	};

	return (
		<div>
			<h1
				style={{
					fontSize: 24,
					fontWeight: 600,
					lineHeight: 1.25,
					margin: "0 0 12px",
					color: KUMO.text,
					// LAYOUT CONTAINMENT, NOT STRING CLAMPING (review finding N1,
					// director ruling). `recipient` carries no length bound — unlike
					// the refund confirm's `resolveRefundRecipient`, this text is
					// meant to stay fully selectable and copy-pasteable, which a
					// clamp inside the DOM cannot honestly promise. `buyerRef` is
					// caller-supplied free text up to 320 characters with no format
					// check (`plugin/src/storefront/checkout-route-input.ts`), so the
					// heading's ONE
					// unbroken token has to be able to WRAP rather than push the rest
					// of the line — including the date — off the viewport. THE
					// PRINCIPLE: layout containment via CSS wherever the full value
					// must remain copyable; string clamping only in prose, where a
					// value cannot wrap its way out of reshaping the sentence around
					// it (`resolveRefundRecipient`'s own comment). A block heading
					// under a plain `<div>`, not a flex/grid item, needs no companion
					// `min-width: 0` to honour this — there is no flex-basis/min-
					// content floor here to override.
					overflowWrap: "anywhere",
					maxInlineSize: "100%",
				}}
				data-testid="detail-heading"
				// The uuid is reachable from the heading without being printed on the
				// page — the same non-focusable attribute the list's Customer cell
				// carries it in (`data-customer-id`, `orders-list.tsx`). React omits a
				// `data-*` attribute whose value is `null` OR `undefined`; the
				// `?? undefined` here is only to satisfy the attribute's TypeScript
				// type (`customerId` is `string | null`), not what makes the omission
				// happen. Covered by the guest/unclaimed-order case in
				// `order-detail-dom.test.tsx`.
				data-customer-id={order.customerId ?? undefined}
			>
				Order · <span id={emailValueId}>{recipient}</span> · {formatDate(order.createdAt)}
			</h1>
			<div style={{ marginBlockEnd: 16 }}>
				<Button label={ORDERS_BACK_LABEL} onClick={onBack} testId="orders-back" />
				{/*
				  BESIDE BACK, NOT INSIDE THE HEADING (issue #377). A button inside the
				  h1 would make the heading's accessible name "Order · j•••@… · 4 Mar
				  2026 Show email", and turning the h1 into a flex row to sit it
				  alongside would undo the heading's own wrap containment above. One
				  toggle for the whole order: the heading, the Customer and Shipping
				  groups and the refund confirm all follow it.
				*/}
				{hasMaskedEmail && (
					<RevealToggle
						revealed={revealed}
						onToggle={() => setReveal({ orderId, revealed: !revealed })}
						// Every value this toggle discloses that is MOUNTED right now:
						// the Customer group lives on the Order tab and the ship-to on
						// Fulfilment, and an id that resolves to nothing is noise to
						// assistive technology.
						controls={[
							emailValueId,
							...(tab === 0 && detail.customer !== null ? [accountEmailId, contactEmailId] : []),
							...(tab === 1 && order.shippingAddress?.email != null ? [shipEmailId] : []),
						].join(" ")}
						what="email for this order's buyer"
						showLabel="Show email"
						hideLabel="Hide email"
						compact={false}
						testId="detail-email-toggle"
					/>
				)}
			</div>

			{notice !== null && (
				<Notice
					variant={notice.variant}
					title={notice.title}
					description={notice.description}
					testId="detail-notice"
				/>
			)}

			{order.reconciliationFlag !== null && (
				<Notice
					variant="alert"
					title="Needs reconciliation"
					// SHARED, and the trim is the reason it has to be. The sentence
					// quotes a flag the SERVICE produced, so its length is service data
					// — the one banner on this screen that can blow §1's 240-char
					// budget through no fault of the copy. `reconciliationAlertSentence`
					// applies `fitBanner` inside itself precisely so neither surface can
					// render the untrimmed version; a hand-copied template here had the
					// same words and none of the budget.
					description={reconciliationAlertSentence(order.reconciliationFlag)}
					testId="detail-reconciliation"
				/>
			)}

			<section style={panelStyle}>
				<Fields
					testId="detail-identity"
					entries={[
						[
							// The same EmDash badge, in the same tone, as the list's row.
							"Status",
							<StatusPill key="state" tone={orderStateTone(order.state)} testId="detail-state-pill">
								{orderStateCell(order.state)}
							</StatusPill>,
						],
						["Total", formatAmount(order.totals.totalCents, order.totals.currency)],
						["Placed", formatTimestamp(order.createdAt)],
						// ADR-0044 §6 (B-N6): an unpaid COD order the sweep will cancel.
						...(autoCancel === null
							? []
							: ([
									[
										"Auto-cancel",
										<span key="auto-cancel" data-testid="detail-auto-cancel">
											{autoCancel}
										</span>,
									],
								] as const)),
						[
							"Payment",
							<span key="payment" data-testid="detail-payment-method">
								{paymentMethodLabel(order.paymentMethod)}
							</span>,
						],
						[
							// The shopper's label for this order (ADR-0033) — what a buyer
							// quotes from their email. Display only; the full id below is
							// the identity.
							"Order number",
							<span key="number" data-testid="detail-order-number">
								{orderNumberOf(order)}
							</span>,
						],
						[
							// §1.3: the full id remains obtainable, and on the React tier it
							// is also COPYABLE — the affordance the Block Kit surface could
							// not offer at all.
							"Order ID",
							<span key="id" style={{ display: "inline-flex", alignItems: "center" }}>
								<code data-testid="detail-full-id">{order.id}</code>
								<CopyIdButton id={order.id} testId="detail-copy-id" />
							</span>,
						],
						[
							"Reconciliation",
							reconciliationSummary(
								order.reconciliationFlag,
								order.reconciliationResolution?.outcome ?? null,
							),
						],
					]}
				/>
			</section>

			{/* EmDash's underline tabs; the look is the sheet's `.otta-tabs`/`.otta-tab`. */}
			<div role="tablist" aria-label="Order sections" className="otta-tabs">
				{TAB_LABELS.map((label, index) => (
					<button
						key={label}
						type="button"
						role="tab"
						id={`otta-tab-${String(index)}`}
						aria-selected={tab === index}
						aria-controls={`otta-panel-${String(index)}`}
						className="otta-focusable otta-btn otta-tab"
						data-testid={`tab-${label.toLowerCase()}`}
						onClick={() => {
							setTab(index);
							onTabChange?.(index);
						}}
					>
						{label}
					</button>
				))}
			</div>

			<div
				role="tabpanel"
				id={`otta-panel-${String(tab)}`}
				aria-labelledby={`otta-tab-${String(tab)}`}
			>
				{tab === 0 && (
					<>
						<h2 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 12px", color: KUMO.text }}>
							Line items
						</h2>
						<Table
							card
							testId="detail-lines"
							caption="Line items"
							headers={[
								"SKU",
								"Title",
								<EndHeader label="Qty" />,
								<EndHeader label="Unit price" />,
								<EndHeader label="Line total" />,
							]}
						>
							{order.lines.map((line, index) => (
								<tr key={`${line.sku}:${String(index)}`}>
									<td className="otta-td">
										<code>{line.sku}</code>
									</td>
									<td className="otta-td">
										{line.title}
										<LineTaxStatusNote taxStatus={line.taxStatus} />
									</td>
									<td className="otta-td otta-num" style={endCellStyle}>
										{line.quantity}
									</td>
									<td className="otta-td otta-num" style={endCellStyle}>
										{formatAmount(line.unitPriceCents, line.currency)}
									</td>
									<td className="otta-td otta-num" style={endCellStyle}>
										{formatAmount(line.unitPriceCents * line.quantity, line.currency)}
									</td>
								</tr>
							))}
						</Table>
						{order.lines.length === 0 && (
							<p style={{ fontSize: 13, color: KUMO.subtle }}>{ORDER_LINES_EMPTY}</p>
						)}
						<p style={{ fontSize: 12, color: KUMO.subtle, marginBlockStart: 10 }}>
							{ORDER_LINES_SNAPSHOT_NOTE}
						</p>

						{(order.returns?.length ?? 0) > 0 && (
							<Group testId="detail-returns" label="Returns">
								<ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>
									{order.returns?.map((recorded) => (
										<li key={recorded.id}>
											{formatTimestamp(recorded.returnedAt)} — {recorded.returnedBy}
											{recorded.reason != null && recorded.reason.length > 0
												? `: ${recorded.reason}`
												: ""}
											{" · "}
											{recorded.lines
												.map(
													(line) =>
														`${line.sku} ×${String(line.quantity)}${line.restock ? " restocked" : ""}`,
												)
												.join(", ")}
											{recorded.refund != null
												? ` · refunded ${formatAmount(recorded.refund.amountCents, recorded.refund.currency)}`
												: ""}
										</li>
									))}
								</ul>
							</Group>
						)}

						{RETURNABLE_STATES.has(order.state) &&
							(order.returnable ?? []).some((line) => line.returnable > 0) && (
								<Group testId="detail-record-return" label="Return items">
									<div style={{ display: "grid", gap: 10 }}>
										{(order.returnable ?? [])
											.filter((line) => line.returnable > 0)
											.map((line) => (
												<div
													key={line.sku}
													style={{
														display: "flex",
														gap: 12,
														alignItems: "center",
														flexWrap: "wrap",
													}}
												>
													<span style={{ minInlineSize: 140 }}>
														{line.title} ({line.sku}) — {String(line.returnable)} returnable
													</span>
													<input
														className="otta-focusable"
														data-testid={`return-qty-${line.sku}`}
														style={{ ...inputStyle, inlineSize: 72 }}
														inputMode="numeric"
														value={returnQty[line.sku] ?? ""}
														onChange={(event) =>
															setReturnQty((prev) => ({ ...prev, [line.sku]: event.target.value }))
														}
													/>
													{line.fulfillmentKind === "physical" && (
														<label style={{ fontSize: 13 }}>
															<input
																type="checkbox"
																data-testid={`return-restock-${line.sku}`}
																checked={returnRestock[line.sku] ?? true}
																onChange={(event) =>
																	setReturnRestock((prev) => ({
																		...prev,
																		[line.sku]: event.target.checked,
																	}))
																}
															/>{" "}
															Restock
														</label>
													)}
												</div>
											))}
										<label style={{ fontSize: 13 }}>
											<input
												type="checkbox"
												data-testid="return-refund"
												checked={returnRefund}
												onChange={(event) => setReturnRefund(event.target.checked)}
											/>{" "}
											Refund the returned items
										</label>
										<Field label="Reason (optional)">
											<input
												className="otta-focusable"
												data-testid="return-reason"
												style={inputStyle}
												value={returnReason}
												onChange={(event) => setReturnReason(event.target.value)}
											/>
										</Field>
										<div>
											<Button
												label="Record return"
												testId="record-return"
												disabled={busy}
												onClick={() => {
													const lines = (order.returnable ?? [])
														.map((line) => {
															const raw = (returnQty[line.sku] ?? "").trim();
															const quantity = raw.length === 0 ? 0 : Number(raw);
															return {
																sku: line.sku,
																quantity,
																restock:
																	line.fulfillmentKind === "physical"
																		? (returnRestock[line.sku] ?? true)
																		: false,
															};
														})
														.filter(
															(line) => Number.isSafeInteger(line.quantity) && line.quantity > 0,
														);
													if (lines.length === 0) return;
													setPending({
														actionId: "orders:record-return",
														value: {
															orderId: order.id,
															lines: JSON.stringify(lines),
															refund: returnRefund ? "true" : "false",
															refundAmountCents: "computed",
															reason: returnReason,
															nonce: crypto.randomUUID(),
														},
														title: "Record this return?",
														text: "The returned units are recorded on the order. Restocked units go back into stock, and a refund uses the order's payment method.",
														confirmLabel: "Record return",
														denyLabel: "Keep",
													});
												}}
											/>
										</div>
									</div>
								</Group>
							)}

						<div
							style={{ marginBlockStart: 16, maxInlineSize: 360 }}
							{...(order.totals.pricesIncludeTax === true
								? {
										role: "group",
										"aria-describedby": "detail-prices-include-tax",
									}
								: {})}
						>
							<Table
								card
								testId="detail-totals"
								caption="Totals"
								headers={["Line", <EndHeader label="Amount" />]}
							>
								{ladder.map(([label, amount], index) => (
									// By position: a tax row's label is merchant text and may
									// repeat another row's name.
									<tr key={index}>
										<td className="otta-td">{label}</td>
										<td className="otta-td otta-num" style={endCellStyle}>
											{amount}
										</td>
									</tr>
								))}
							</Table>
							{order.totals.pricesIncludeTax === true ? (
								<p
									id="detail-prices-include-tax"
									data-testid="detail-prices-include-tax"
									style={{ fontSize: 12, color: KUMO.subtle }}
								>
									{PRICES_INCLUDED_TAX}
								</p>
							) : null}
						</div>

						<div style={{ marginBlockStart: 16 }}>
							{detail.customer === null ? (
								<Unavailable text={CUSTOMER_CONTEXT_UNAVAILABLE} />
							) : (
								<Group
									testId="detail-customer"
									label={
										<>
											Customer —{" "}
											<span id={accountEmailId}>
												{shownEmail(
													detail.customer.identity.email ?? detail.customer.identity.buyerRef,
													revealed,
												)}
											</span>
											{detail.customer.identity.linkage === "claimed"
												? ""
												: ` (${detail.customer.identity.linkage})`}
										</>
									}
								>
									<Fields
										entries={[
											[
												"Contact email",
												<span id={contactEmailId}>
													{shownEmail(detail.customer.identity.buyerRef, revealed)}
												</span>,
											],
											["Orders placed", String(detail.customer.orderCount)],
											["Name", detail.customer.identity.name ?? "—"],
											[
												"Email verified",
												detail.customer.identity.emailVerifiedAt != null
													? formatTimestamp(detail.customer.identity.emailVerifiedAt)
													: "not verified",
											],
										]}
									/>
									{(detail.customer.sessions?.length ?? 0) > 0 ? (
										<div style={{ marginBlockStart: 12 }} data-testid="detail-sessions">
											<p style={{ fontSize: 12, color: KUMO.subtle, marginBlockStart: 0 }}>
												{END_SESSIONS_NOTE}
											</p>
											<ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>
												{detail.customer.sessions?.map((session) => (
													<li key={session.id}>
														{formatTimestamp(session.createdAt)}
														{" — "}
														{session.revokedAt != null
															? `ended ${formatTimestamp(session.revokedAt)}`
															: `expires ${formatTimestamp(session.expiresAt)}`}
													</li>
												))}
											</ul>
											{detail.customer.identity.linkage !== "guest" ? (
												<div style={{ marginBlockStart: 8 }}>
													<Button
														testId="end-sessions"
														label="End all sessions"
														danger
														disabled={busy}
														onClick={() => {
															setPending({
																actionId: "orders:end-sessions",
																value: { orderId: order.id },
																title: END_SESSIONS_CONFIRM.title,
																text: END_SESSIONS_CONFIRM.text,
																confirmLabel: END_SESSIONS_CONFIRM.confirm,
																denyLabel: END_SESSIONS_CONFIRM.deny,
															});
														}}
													/>
												</div>
											) : null}
										</div>
									) : null}
								</Group>
							)}
						</div>
					</>
				)}

				{tab === 1 && (
					<>
						{order.reconciliationFlag !== null && (
							<Group testId="detail-resolve" label="Resolve reconciliation">
								<p style={{ fontSize: 12, color: KUMO.subtle, marginBlockStart: 0 }}>
									{RESOLVE_RECONCILIATION_NOTE}
								</p>
								<ResolveForm
									outcomes={detail.vocabulary.reconciliationOutcomes}
									busy={busy}
									onSubmit={(values) => {
										dispatch({
											actionId: "orders:resolve-reconciliation",
											value: {
												orderId: order.id,
												expectedFlag: order.reconciliationFlag ?? "",
												...values,
											},
											title: "",
											text: "",
											confirmLabel: "",
											denyLabel: "",
										});
									}}
								/>
							</Group>
						)}

						{order.shippingAddress === null ? (
							<Unavailable text={SHIPPING_ADDRESS_ABSENT} />
						) : (
							<Group
								testId="detail-shipping"
								label={`Shipping address — ${order.shippingAddress.country ?? "—"}`}
							>
								<Fields
									entries={[
										["Name", order.shippingAddress.name ?? "—"],
										["Country", order.shippingAddress.country ?? "—"],
										["Address line 1", order.shippingAddress.line1 ?? "—"],
										["Address line 2", order.shippingAddress.line2 ?? "—"],
										["City", order.shippingAddress.city ?? "—"],
										["Region", order.shippingAddress.region ?? "—"],
										["Postal code", order.shippingAddress.postalCode ?? "—"],
										// ADR-0044: the courier calls it — a cash-on-delivery order
										// always has one.
										["Phone", order.shippingAddress.phone ?? "—"],
										[
											"Email",
											order.shippingAddress.email != null ? (
												<span id={shipEmailId}>
													{shownEmail(order.shippingAddress.email, revealed)}
												</span>
											) : (
												"—"
											),
										],
									]}
								/>
							</Group>
						)}

						{order.fulfillment !== null && (
							<Group testId="detail-fulfilment" label="Fulfilment — recorded">
								<Fields
									entries={[
										["Carrier", order.fulfillment.carrier ?? "—"],
										["Tracking number", order.fulfillment.trackingNumber ?? "—"],
										// The tracking link the buyer was emailed (QA round 2) — a
										// link only for http(s); anything else is shown as text.
										["Tracking URL", trackingLink(order.fulfillment.trackingUrl)],
										[
											"Shipped",
											order.fulfillment.shippedAt != null
												? formatTimestamp(order.fulfillment.shippedAt)
												: "—",
										],
										["Recorded by", order.fulfillment.recordedBy ?? "—"],
									]}
								/>
							</Group>
						)}

						{order.fulfillment === null && SHIPPABLE_STATES.has(order.state) && (
							<Group testId="detail-record-fulfilment" label={FULFILMENT_LABELS.submit}>
								<FulfilmentForm
									busy={busy}
									onSubmit={(values) => {
										dispatch({
											actionId: "orders:record-fulfillment",
											value: { orderId: order.id, state: order.state, ...values },
											title: "",
											text: "",
											confirmLabel: "",
											denyLabel: "",
										});
									}}
								/>
							</Group>
						)}

						{detail.downloads === "revoked" && (
							<Group testId="detail-downloads" label="Downloads">
								<p style={{ fontSize: 13, margin: 0 }} data-testid="downloads-revoked">
									{DOWNLOADS_REVOKED_NOTE}
								</p>
							</Group>
						)}
						{detail.downloads === "open" && (
							<Group testId="detail-downloads" label="Downloads">
								<p style={{ fontSize: 13, margin: 0 }}>{REVOKE_DOWNLOADS_NOTE}</p>
								<div>
									<Button
										testId="revoke-downloads"
										label="Revoke download access"
										danger
										disabled={busy}
										onClick={() => {
											setPending({
												actionId: "orders:revoke-downloads",
												value: { orderId: order.id },
												title: REVOKE_DOWNLOADS_CONFIRM.title,
												text: REVOKE_DOWNLOADS_CONFIRM.text,
												confirmLabel: REVOKE_DOWNLOADS_CONFIRM.confirm,
												denyLabel: REVOKE_DOWNLOADS_CONFIRM.deny,
											});
										}}
									/>
								</div>
							</Group>
						)}

						{detail.transitions.length > 0 && (
							<Group label="Status">
								<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
									{detail.transitions.map((toState) => {
										const context = { fromState: order.state, settlement: order.settlement };
										return (
											<Button
												key={toState}
												testId={`transition-${toState}`}
												label={transitionButtonLabel(toState, context)}
												danger={DANGER_TRANSITIONS.has(toState)}
												disabled={busy}
												onClick={() => {
													const value = { orderId: order.id, toState, state: order.state };
													// ADR-0044 (review finding 5): an offline Mark paid records a
													// payment and emails the buyer on the operator's word alone, so
													// it is confirmed with the amount, as the cash in hand.
													if (isOfflineMarkPaid(toState, context)) {
														const confirm = markPaidConfirm(
															formatAmount(order.totals.totalCents, order.totals.currency),
														);
														setPending({
															actionId: `orders:transition-${toState}`,
															value,
															title: confirm.title,
															text: confirm.text,
															confirmLabel: confirm.confirm,
															denyLabel: confirm.deny,
														});
														return;
													}
													if (!DANGER_TRANSITIONS.has(toState)) {
														dispatch({
															actionId: `orders:transition-${toState}`,
															value,
															title: "",
															text: "",
															confirmLabel: "",
															denyLabel: "",
														});
														return;
													}
													setPending({
														actionId: `orders:transition-${toState}`,
														value,
														title: MARK_REFUNDED_CONFIRM.title,
														text: MARK_REFUNDED_CONFIRM.text,
														confirmLabel: MARK_REFUNDED_CONFIRM.confirm,
														denyLabel: MARK_REFUNDED_CONFIRM.deny,
													});
												}}
											/>
										);
									})}
								</div>
							</Group>
						)}

						{/* Only an order that can still be cancelled gets the group: on a shipped,
						    delivered, completed, refunded or cancelled order every control in it
						    would be refused. */}
						{CANCELLABLE_STATES.has(order.state) && (
							<Group testId="detail-cancel" label={cancelGroupLabel(cancelEffects)}>
								<Notice
									variant="alert"
									title={CANCEL_BANNER_TITLE}
									description={
										refundsUnknown ? CANCEL_REFUNDS_UNKNOWN : cancelBannerText(cancelEffects)
									}
									testId="cancel-banner"
								/>
								{!cancelBlocked && !unpaid && hasPhysical && (
									<label style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 13 }}>
										<input
											type="checkbox"
											className="otta-focusable"
											data-testid="cancel-restock"
											checked={restock}
											onChange={(event) => setRestock(event.target.checked)}
										/>
										<span>
											{CANCEL_RESTOCK_LABEL}
											<span style={{ display: "block", fontSize: 12, color: KUMO.subtle }}>
												{CANCEL_RESTOCK_HINT}
											</span>
										</span>
									</label>
								)}
								{!cancelBlocked && (
									<>
										<p style={{ fontSize: 12, color: KUMO.subtle }}>{CANCEL_PICK_REASON}</p>
										{/* One button per reason the plugin says has an id, taken from the list
							    it SHIPS rather than filtered out of `cancellationReasons` here. The
							    ids are derived on that side from the same constant; a second copy
							    of the exclusion on this side would post `orders:cancel-other` the
							    day the two disagreed, and that id is not registered — the console
							    would show an unknown-action refusal, not a cancel. */}
										<div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBlockEnd: 12 }}>
											{detail.vocabulary.oneClickCancellationReasons.map((reason) => (
												<Button
													key={reason.value}
													testId={`cancel-${reason.value}`}
													label={reason.label}
													danger
													disabled={busy}
													onClick={() => {
														setPending({
															actionId: `orders:cancel-${reason.value}`,
															value: {
																orderId: order.id,
																reason: reason.value,
																state: order.state,
																...restockValue,
															},
															title: CANCEL_CONFIRM.title,
															text: cancelConfirmText(reason.label, cancelEffects),
															confirmLabel: CANCEL_CONFIRM.confirm,
															denyLabel: CANCEL_CONFIRM.deny,
														});
													}}
												/>
											))}
										</div>
										<Group testId="detail-cancel-note" label="Cancel with a note">
											<div style={{ display: "grid", gap: 10, maxInlineSize: 420 }}>
												<Field label="Reason">
													<select
														className="otta-focusable"
														data-testid="cancel-note-reason"
														style={inputStyle}
														value={cancelReason}
														onChange={(event) => setCancelReason(event.target.value)}
													>
														<option value="">Choose a reason…</option>
														{detail.vocabulary.cancellationReasons.map((reason) => (
															<option key={reason.value} value={reason.value}>
																{reason.label}
															</option>
														))}
													</select>
												</Field>
												<Field label="Detail (optional)">
													<input
														className="otta-focusable"
														data-testid="cancel-note-detail"
														style={inputStyle}
														value={cancelDetail}
														onChange={(event) => setCancelDetail(event.target.value)}
													/>
												</Field>
												<Field label="Cancelled by">
													<input
														className="otta-focusable"
														data-testid="cancel-note-by"
														style={inputStyle}
														value={cancelledBy}
														onChange={(event) => setCancelledBy(event.target.value)}
													/>
												</Field>
												<div>
													<Button
														label="Cancel the order"
														testId="cancel-with-note"
														danger
														disabled={busy || cancelReason.length === 0}
														onClick={() => {
															const label =
																detail.vocabulary.cancellationReasons.find(
																	(reason) => reason.value === cancelReason,
																)?.label ?? cancelReason;
															setPending({
																actionId: "orders:cancel",
																value: {
																	orderId: order.id,
																	reason: cancelReason,
																	detail: cancelDetail,
																	cancelledBy,
																	state: order.state,
																	...restockValue,
																},
																title: CANCEL_CONFIRM.title,
																text: cancelConfirmText(label, cancelEffects),
																confirmLabel: CANCEL_CONFIRM.confirm,
																denyLabel: CANCEL_CONFIRM.deny,
															});
														}}
													/>
												</div>
											</div>
										</Group>
									</>
								)}
							</Group>
						)}
					</>
				)}

				{tab === 2 &&
					(refunds === null ? (
						<Unavailable text={REFUNDS_UNAVAILABLE} />
					) : (
						<RefundsPanel
							refunds={refunds}
							currency={cur}
							busy={busy}
							askRefund={askRefund}
							amountInput={amountInput}
							setAmountInput={setAmountInput}
							refundReason={refundReason}
							setRefundReason={setRefundReason}
							refundedBy={refundedBy}
							setRefundedBy={setRefundedBy}
							amountError={amountError}
							setAmountError={setAmountError}
							amountRef={amountRef}
							refundedByRef={refundedByRef}
							onResolveUnverified={(refund, outcome, refundRef) => {
								const amount = formatAmount(refund.amountCents, refund.currency ?? cur);
								const trimmed = refundRef.trim();
								setPending({
									actionId:
										outcome === "confirmed"
											? "orders:resolve-refund-confirmed"
											: "orders:resolve-refund-voided",
									value: {
										orderId: order.id,
										refundKey: refund.idempotencyKey ?? "",
										...(outcome === "confirmed" && trimmed.length > 0
											? { refundRef: trimmed }
											: {}),
									},
									title:
										outcome === "confirmed"
											? `Record the ${amount} refund as issued?`
											: `Record the ${amount} refund as never issued?`,
									text:
										outcome === "confirmed"
											? "Only if your payment provider shows this refund. It is recorded as refunded and what it was for is finished — a cancellation completes, a full refund closes the order — and the buyer is emailed once. The provider is not asked again."
											: "Only if your payment provider shows no such refund. It is recorded as never issued, and that amount can be refunded again (for a cancellation, click Cancel order again). If it was in fact refunded, a new refund will be stopped by the provider check and nothing more is paid.",
									confirmLabel:
										outcome === "confirmed" ? "Yes, it was refunded" : "Yes, it didn’t happen",
									denyLabel: "Keep as is",
								});
							}}
						/>
					))}

				{tab === 3 && (
					<>
						{detail.timeline === null ? (
							<Unavailable text={TIMELINE_UNAVAILABLE} />
						) : (
							<Table
								card
								testId="detail-timeline"
								caption="Timeline"
								headers={["When", "Event", "Who", "Detail"]}
							>
								{detail.timeline.entries.map((entry, index) => (
									<tr key={`${entry.kind}:${entry.at}:${String(index)}`}>
										<td className="otta-td otta-num">{formatTimestamp(entry.at)}</td>
										<td className="otta-td">{timelineWhat(entry)}</td>
										<td className="otta-td">{timelineWho(entry)}</td>
										<td className="otta-td">{timelineDetail(entry, reasonLabels)}</td>
									</tr>
								))}
							</Table>
						)}
						{detail.timeline !== null && detail.timeline.entries.length === 0 && (
							<p style={{ fontSize: 13, color: KUMO.subtle }}>{TIMELINE_EMPTY}</p>
						)}

						<div style={{ marginBlockStart: 16 }}>
							<Group testId="detail-notes" label={`Notes (${String(detail.notes.length)})`}>
								<div style={{ display: "grid", gap: 10, maxInlineSize: 420 }}>
									<Field label="Note">
										<textarea
											className="otta-focusable"
											data-testid="note-body"
											rows={3}
											style={inputStyle}
											value={noteBody}
											onChange={(event) => setNoteBody(event.target.value)}
										/>
									</Field>
									<Field label="Author">
										<input
											className="otta-focusable"
											data-testid="note-author"
											style={inputStyle}
											value={noteAuthor}
											onChange={(event) => setNoteAuthor(event.target.value)}
										/>
									</Field>
									<div>
										<Button
											testId="note-add"
											label="Add note"
											disabled={busy || noteBody.trim().length === 0}
											onClick={() => {
												dispatch({
													actionId: "orders:add-note",
													value: { orderId: order.id, author: noteAuthor, body: noteBody },
													title: "",
													text: "",
													confirmLabel: "",
													denyLabel: "",
												});
												setNoteBody("");
											}}
										/>
									</div>
								</div>
							</Group>
						</div>
					</>
				)}
			</div>

			<ConfirmDialog
				open={pending !== null}
				title={pending?.title ?? ""}
				text={pending?.text ?? ""}
				confirmLabel={pending?.confirmLabel ?? ""}
				denyLabel={pending?.denyLabel ?? ""}
				onDeny={() => setPending(null)}
				onConfirm={() => {
					if (pending !== null) dispatch(pending);
				}}
			/>
		</div>
	);
}

function ResolveForm({
	outcomes,
	busy,
	onSubmit,
}: {
	outcomes: readonly { value: string; label: string }[];
	busy: boolean;
	onSubmit: (values: Record<string, string>) => void;
}): React.ReactElement {
	const [outcome, setOutcome] = React.useState(outcomes[0]?.value ?? "");
	const [reason, setReason] = React.useState("");
	const [resolvedBy, setResolvedBy] = React.useState("");
	return (
		<div style={{ display: "grid", gap: 10, maxInlineSize: 460 }}>
			<Field label="Outcome">
				<select
					className="otta-focusable"
					data-testid="resolve-outcome"
					style={inputStyle}
					value={outcome}
					onChange={(event) => setOutcome(event.target.value)}
				>
					{outcomes.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			</Field>
			<Field label="Reason">
				<input
					className="otta-focusable"
					data-testid="resolve-reason"
					style={inputStyle}
					value={reason}
					onChange={(event) => setReason(event.target.value)}
				/>
			</Field>
			<Field label="Resolved by">
				<input
					className="otta-focusable"
					data-testid="resolve-by"
					style={inputStyle}
					value={resolvedBy}
					onChange={(event) => setResolvedBy(event.target.value)}
				/>
			</Field>
			<div>
				<Button
					testId="resolve-submit"
					label="Record resolution"
					disabled={busy}
					onClick={() => onSubmit({ outcome, reason, resolvedBy })}
				/>
			</div>
		</div>
	);
}

function FulfilmentForm({
	busy,
	onSubmit,
}: {
	busy: boolean;
	onSubmit: (values: Record<string, string>) => void;
}): React.ReactElement {
	const [carrier, setCarrier] = React.useState("");
	const [trackingNumber, setTrackingNumber] = React.useState("");
	const [trackingUrl, setTrackingUrl] = React.useState("");
	const [shippedAt, setShippedAt] = React.useState("");
	const [recordedBy, setRecordedBy] = React.useState("");
	return (
		<div style={{ display: "grid", gap: 10, maxInlineSize: 460 }}>
			<Field label={FULFILMENT_LABELS.carrier}>
				<input
					className="otta-focusable"
					data-testid="fulfil-carrier"
					style={inputStyle}
					placeholder="e.g. UPS"
					value={carrier}
					onChange={(event) => setCarrier(event.target.value)}
				/>
			</Field>
			<Field label={FULFILMENT_LABELS.trackingNumber}>
				<input
					className="otta-focusable"
					data-testid="fulfil-tracking"
					style={inputStyle}
					value={trackingNumber}
					onChange={(event) => setTrackingNumber(event.target.value)}
				/>
			</Field>
			<Field label={FULFILMENT_LABELS.trackingUrl}>
				<input
					className="otta-focusable"
					data-testid="fulfil-url"
					style={inputStyle}
					placeholder="https://…"
					value={trackingUrl}
					onChange={(event) => setTrackingUrl(event.target.value)}
				/>
			</Field>
			<Field label={FULFILMENT_LABELS.shippedAt}>
				<input
					type="date"
					className="otta-focusable"
					data-testid="fulfil-date"
					style={inputStyle}
					value={shippedAt}
					onChange={(event) => setShippedAt(event.target.value)}
				/>
			</Field>
			<Field label={FULFILMENT_LABELS.recordedBy}>
				<input
					className="otta-focusable"
					data-testid="fulfil-by"
					style={inputStyle}
					placeholder="your name"
					value={recordedBy}
					onChange={(event) => setRecordedBy(event.target.value)}
				/>
			</Field>
			<div>
				<Button
					testId="fulfil-submit"
					variant="primary"
					label={FULFILMENT_LABELS.submit}
					disabled={busy}
					onClick={() => onSubmit({ carrier, trackingNumber, trackingUrl, shippedAt, recordedBy })}
				/>
			</div>
		</div>
	);
}

/** #426: where an order's tax was charged, as the totals ladder states it —
 *  `DE (buyer-declared)`, `GB (shop address)`, `US-CA (ship-to)`. */
function taxLocationLabel(at: {
	readonly basis: "billing" | "base" | "shipping";
	readonly country: string;
	readonly region: string | null;
}): string {
	const place = at.region === null ? at.country : `${at.country}-${at.region}`;
	const how =
		at.basis === "billing" ? "buyer-declared" : at.basis === "base" ? "shop address" : "ship-to";
	return `${place} (${how})`;
}
