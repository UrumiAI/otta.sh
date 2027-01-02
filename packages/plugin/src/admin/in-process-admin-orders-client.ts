/**
 * `InProcessAdminOrdersClient` — the admin Orders console surface with commerce
 * truth held on the plugin's own document store (work order 02, INC-B10b-ii).
 *
 * WHAT THIS CLASS IS. The sole implementation of `AdminOrdersSurface`: the same
 * twelve methods, the same argument shapes, the same RETURN VALUES — including
 * every field the `*Wire` types carry — with the `@urumi.ai/otta-domain` use-cases
 * composed over the `@urumi.ai/otta-store-emdash` adapters bound to `ctx.storage`
 * instead of a commerce service. Nothing here reaches for egress itself; the one
 * outbound call a refund can make belongs to the injected payment gateway.
 *
 * NO FIELD IS NARROWED, and that is a rule rather than a preference. The React
 * admin screens consume these results through `console-api.ts` STRUCTURAL
 * mirrors — they import no wire type — so a field quietly dropped here is
 * invisible to the compiler and breaks at runtime. In particular:
 *  - `OrdersListResult.total` is present on a page this tier served unless the
 *    count itself failed (logged, see `#page`), and an ABSENT total is never
 *    spelled `0` (that would caption a page of rows with a count of none);
 *  - `cursorRejected` is only ever `true`, never `false` and never "present but
 *    unset" — it means "you asked for a page you did not get";
 *  - `allowedTransitions` is DERIVED from the domain (`adminNextStates`: the state
 *    machine minus a manual `paid` and minus a bare `cancelled`), never re-listed
 *    here;
 *  - `deletedAt`-style tombstone semantics carry over from products: a non-null
 *    stamp means tombstoned, and nothing collapses it into absence;
 *  - `shippingAddress` is the order's immutable checkout SNAPSHOT (ADR-0009) and
 *    is read off the order row — never re-read from the mutable profile address
 *    book, which appears (separately) on the customer-context panel;
 *  - `RefundsSummaryWire.finalizedTotalCents` is the watermark the refund action
 *    reads (`refundedTotalCents` is the ACTIVE sum the remainder comes from), and `refundable` is the gateway's HONEST capability — neither is
 *    softened;
 *  - `updatedAt` doubles as the optimistic-concurrency token elsewhere in the
 *    admin surface, so an order's stamps pass through as the store spells them.
 *
 * NO ADMIN AUTH HERE, deliberately (ADR-0014 D3). EmDash's own admin auth and
 * CSRF gate the console route that constructs this; there is no service to
 * authenticate to, so there is nothing to authenticate WITH. The HTTP tier's
 * `X-Internal-Token` / `X-Service-Token` are transport concerns and stay on the
 * transport. What DOES carry over is the route's status mapping: the HTTP
 * client's failure results are `{ ok: false, status }`, so this tier synthesizes
 * the very status the route would have answered with (404 for an unknown order,
 * 409 for a state-machine/ceiling conflict, 400 for a refused input) rather than
 * inventing a code of its own.
 *
 * WHAT WAS PORTED, AND FROM WHERE. Four pieces of the standalone
 * `@otta-sh/service` package's admin route layer (now deleted) are behaviour
 * rather than framing, so they are mirrored here and named so the two could be
 * compared by eye:
 *  - the orders list's opaque cursor (position + filter + limit, base64url JSON),
 *    its RE-VALIDATION on decode, and the fail-closed disagreement check between
 *    a token's filter/limit and the caller's — plus the client-side recovery that
 *    re-issues page one and flags `cursorRejected`;
 *  - the order serializers (`serializeOrder`, `serializeOrderSummary` from
 *    `routes/orders.ts`, plus the customer-context / timeline / refund / note
 *    serializers in `admin.ts`), field for field;
 *  - the per-command idempotency FALLBACK keys the route mints when a caller
 *    sends no header (`admin:transition:…`, `admin:cancel:…`, and the rest), so a
 *    header-less double-submit dedupes identically on both tiers;
 *  - the REFUND CEILING, which is arithmetic the route composes rather than a
 *    use-case it calls: `Σ captured` (succeeded payments only) and the frozen
 *    order total give `computeRefundCeiling`, `Σ active refunds` (status ≠
 *    `voided`) is subtracted, and the remainder floors at zero. The three summands
 *    are real `@urumi.ai/otta-domain` exports; the COMPOSITION lived in the route, and
 *    now lives here too.
 *
 * THE GATEWAYS ARE INJECTED, never resolved here. The composition root
 * (`makeAdminClients`) resolves them from kv exactly as `makeCommerceClient` does
 * and passes them in through `options.gateways`; a method with no gateway in that
 * map is the honest "no gateway wired for this order's method", and the refund
 * POST answers it with `409 REFUND_GATEWAY_UNAVAILABLE` (fail-closed). The only
 * egress a refund makes is the gateway's own, over the `ctx.http` the root bound
 * it to — this class never touches `ctx.http` itself.
 *
 * A REFUND ROW CARRIES ITS `status`, as the service's `serializeRefund` did: a
 * `voided` or in-flight attempt is on the ledger for audit, and a console that
 * could not tell it from a finalized refund would list money that never moved.
 *
 * SEARCH IS PREFIX-ONLY ON THIS TIER, and that is the ADR-0019 §6 floor rather
 * than a gap: id PREFIX or folded buyerRef PREFIX or EXACT folded line sku. A SQL
 * adapter may serve an unanchored buyer-ref substring as a sanctioned SUPERSET;
 * a document store has no substring operator and serves the floor. Each tier pins
 * its own side in its own tests.
 *
 * INPUT IS REFUSED AT THE BOUNDARY, as in `InProcessCommerceClient` — the request
 * schemas that used to stand in front of every call are mirrored through
 * `commerce-input.ts`. Where the HTTP tier turns a refused input into a TYPED
 * RESULT (every command's `{ ok: false, status: 400 }`), this returns that value
 * too; where it throws (the reads), this rejects.
 *
 * SANDBOX-CLEAN. No `fetch`, no `node:` builtin, no host import.
 */

import {
	adminNextStates,
	appendOrderNote,
	revokeOrderDownloadAccess,
	isDownloadDeliverableState,
	cancelOrderWithRefund,
	customerId as toCustomerId,
	emailTemplateForState,
	computeRefundCeiling,
	getOrderCustomerContext,
	gatewayForStored,
	getOrderTimeline,
	idempotencyKey as toIdempotencyKey,
	isCurrentPaymentMethod,
	listOrderNotes,
	ORDER_STATE_MACHINE,
	orderHasEmailRecipient,
	orderId as toOrderId,
	sku as toSku,
	orderNumber,
	orderTaxRows,
	providerCaptured,
	readOrderTaxSnapshot,
	recordFulfillment as recordFulfillmentUseCase,
	recordReturn as recordReturnUseCase,
	computedReturnRefundCents,
	returnableQuantities,
	refundOrder as refundOrderUseCase,
	resolveReconciliation as resolveReconciliationUseCase,
	resolveUnverifiedRefund as resolveUnverifiedRefundUseCase,
	sumCapturedPayments,
	sumFinalizedRefunds,
	sumRefunds,
	transitionOrderAsAdmin,
	cents as toCents,
	currency as toCurrency,
	type CancellationReason,
	type Order,
	type RecordReturnFailure,
	type OrderCustomerContext,
	type OrderListCursor,
	type OrderListFilter,
	type OrderNote,
	type OrderNotice,
	type OrderState,
	type OrderId,
	type OrderSummary,
	type OutboxEmail,
	type OrderTimeline,
	type PaymentGateway,
	type PaymentMethod,
	type ReconciliationOutcome,
	type RefundOrderFailure,
	type RefundRecord,
	type ResolveFollowUp,
	roundingEntry,
	settlementOf,
} from "@urumi.ai/otta-domain";
import {
	CommerceInputError,
	isCommerceInputError,
	requireBoundedText,
	requireCurrencyCode,
	requireIdToken,
	requireInstant,
	utcInstant,
} from "../commerce/commerce-input.js";
import {
	createInProcessCommerceStores,
	type InProcessCommerceStores,
	type InProcessCommerceStoresOptions,
} from "../commerce/in-process-commerce-stores.js";
import { isRetryableStorageBusy } from "@urumi.ai/otta-store-emdash";
import {
	sendOrderEmailsNow,
	type SendOrderEmailsNowOptions,
} from "../email/send-order-emails-now.js";
import { readCodAutoCancelDays } from "../payments/cash-on-delivery.js";
import { settleDeadline, type SettleDeadline } from "../settle-deadline.js";
import { CONSOLE_LOGGER } from "../logging/console-logger.js";
import type { PluginContext } from "../types.js";
import type {
	AddNoteResult,
	AdminOrdersSurface,
	CancelOrderResult,
	CustomerContextWire,
	InlineEmailStatus,
	OrderDetailResult,
	OrderDetailWire,
	OrderTotalsWire,
	OrderNoteWire,
	OrdersListFilter,
	OrdersListResult,
	OrderSummaryWire,
	OrderTimelineWire,
	RecordFulfillmentResult,
	RecordReturnResult,
	RefundOrderResult,
	RefundsSummaryWire,
	RefundWire,
	ResolveFollowUpWire,
	ResolveReconciliationResult,
	ResolveUnverifiedRefundResult,
	RevokeDownloadAccessResult,
	EndCustomerSessionsResult,
	TransitionOrderResult,
} from "./admin-orders-surface.js";
import { isCursorSearch, listCursor } from "./list-cursor.js";

const orderCursor = listCursor<OrderListCursor, OrderListFilter>(
	"id",
	(createdAt, id) => ({ createdAt, id: toOrderId(id) }),
	revalidateFilter,
);

/** One day, for the auto-cancel date (the sweep's own `cutoff` arithmetic). */
const DAY_MS = 86_400_000;

/** The refund amount ceiling the request schema carried (`refundOrderBody`: a
 *  positive integer no greater than this). A sanity bound on the WIRE value —
 *  the real ceiling is computed from captured payments below. */
const MAX_REFUND_AMOUNT_CENTS = 1_000_000_000_000;

export interface InProcessAdminOrdersClientOptions extends InProcessCommerceStoresOptions {
	gateways?: Partial<Record<PaymentMethod, PaymentGateway>>;
	/** The inline order-email attempt's options — a deploy passes none (the bundle's
	 *  sender); a suite injects a sender. The deadline is NOT taken from here: each
	 *  write fixes its own as it starts (see `#writeDeadline`). */
	orderEmails?: Omit<SendOrderEmailsNowOptions, "deadline">;
	/** The wall clock each write's deadline is measured on. Default `Date.now`. */
	now?: () => number;
}

export class InProcessAdminOrdersClient implements AdminOrdersSurface {
	readonly #stores: InProcessCommerceStores;

	/**
	 * The payment gateways keyed by method (ADR-0008), exactly as
	 * `AdminRoutesDeps.gateways` carries them, taken from `options.gateways`. A
	 * method missing from the map is not a stub: it is the honest "no gateway is
	 * wired for this order's method", and the refund POST answers it with the
	 * route's own `409 REFUND_GATEWAY_UNAVAILABLE` rather than pretending money
	 * could move.
	 */
	readonly #gateways: Partial<Record<PaymentMethod, PaymentGateway>>;

	/** The context and options the inline order-email attempt runs with. */
	readonly #ctx: PluginContext;
	readonly #orderEmails: Omit<SendOrderEmailsNowOptions, "deadline">;
	readonly #now: () => number;

	/**
	 * Takes the whole context and constructs the adapters once per client, the
	 * same request-scoped lifecycle the console route already had. A context with
	 * no document store fails HERE, at construction, naming what is missing.
	 */
	constructor(ctx: PluginContext, options: InProcessAdminOrdersClientOptions = {}) {
		this.#stores = createInProcessCommerceStores(ctx, options);
		this.#gateways = options.gateways ?? {};
		this.#ctx = ctx;
		this.#orderEmails = options.orderEmails ?? {};
		this.#now = options.now ?? Date.now;
	}

	/**
	 * The gateway a refund on `order` goes through, decided ONCE for the refund
	 * POST, the cancel and the summary: its CURRENT method's wired gateway, or
	 * `undefined` when none is wired (the refund POST's
	 * `409 REFUND_GATEWAY_UNAVAILABLE`). A stored method that is not current (a
	 * removed one such as x402, or an unknown value) has none, so it fails closed.
	 */
	#refundGatewayForOrder(order: Order): PaymentGateway | undefined {
		return gatewayForStored(this.#gateways, order.paymentMethod);
	}

	/**
	 * The write's ONE deadline, fixed as it starts — the same `settle-deadline.ts`
	 * budget the settle routes use (ADR-0005). The inline email that ends the write
	 * takes only what the write itself left of it (a Stripe refund can spend most),
	 * so the request never waits a full email budget on top of a slow write.
	 */
	#writeDeadline(): SettleDeadline {
		return settleDeadline(this.#now);
	}

	/**
	 * Send `orderId`'s due emails NOW and say whether the one this write enqueued —
	 * the row `announces` recognizes — went out (QA T1-6; ADR-0005's second
	 * 2026-10-02 amendment). Every admin write that enqueues a buyer email ends here,
	 * so the email goes with the click, in the order the clicks were made, instead of
	 * on the cron's next 15-minute tick; the cron stays the at-least-once backstop.
	 *
	 * NEVER FAILS THE WRITE: `sendOrderEmailsNow` resolves whatever the provider or
	 * the store does, within its bounded wait. The write has already committed by the
	 * time this runs.
	 *
	 * An order with NO email recipient (its `buyerRef` is not an email address) is answered `no-recipient` first — before the provider check, the
	 * time budget and the claim — because nothing about it depends on them: no email
	 * was sent and none ever will be. Asked any later, a spent budget or a missing
	 * provider would report it `queued` or `unconfigured`. Its rows are left to the
	 * cron, whose drain completes them as skipped.
	 *
	 * `order` is the order the write already holds (its `customerId` and `buyerRef`
	 * are all the check reads), so the check costs no read. A caller without one
	 * passes nothing and the order is read here — GUARDED, because the write has
	 * committed: a storage fault or a busy store on that read falls through to the
	 * ordinary path, whose drain still skips the rows (reported via `skipped`).
	 */
	async #sendEmailsNow(
		orderId: OrderId,
		deadline: SettleDeadline,
		announces: (row: OutboxEmail) => boolean,
		order?: Pick<Order, "customerId" | "buyerRef"> | null,
	): Promise<InlineEmailStatus> {
		const recipientFacts = order === undefined ? await this.#readQuietly(orderId) : order;
		if (recipientFacts !== null && !orderHasEmailRecipient(recipientFacts)) {
			return "no-recipient";
		}
		const result = await sendOrderEmailsNow(this.#ctx, this.#stores, orderId, {
			...this.#orderEmails,
			deadline,
		});
		if (!result.configured) return "unconfigured";
		if (result.sent.some(announces)) return "sent";
		// Skipped for want of a recipient: done, and it went nowhere — never "queued".
		return result.skipped.some(announces) ? "no-recipient" : "queued";
	}

	/** The order for {@link #sendEmailsNow}'s recipient check, or `null` when the read
	 *  fails — never a throw, because it runs after the write committed. */
	async #readQuietly(orderId: OrderId): Promise<Order | null> {
		try {
			return await this.#stores.orderStore.getById(orderId);
		} catch {
			return null;
		}
	}

	async listOrders(
		filter: OrdersListFilter,
		opts: { cursor?: string; limit?: number } = {},
	): Promise<OrdersListResult> {
		const {
			filter: active,
			pos,
			limit,
			rejected,
		} = orderCursor.resolve(toDomainFilter(filter), opts, canonicalFilter);
		// A SKU count can exhaust the query budget (#601). Keep a successful
		// page usable in that case, omitting the total so the caption stays honest.
		const [result, total] = await Promise.all([
			this.#stores.orderStore.listOrders(active, { cursor: pos, limit }),
			this.#stores.orderStore.countOrders(active).catch((err: unknown) => {
				console.error("[otta] orders count failed:", err);
				return undefined;
			}),
		]);
		return {
			orders: result.orders.map(toOrderSummaryWire),
			nextCursor: orderCursor.encode(result.nextCursor, active, limit),
			...(total === undefined ? {} : { total }),
			...(rejected ? { cursorRejected: true } : {}),
		};
	}

	/** GET one order plus the outbound transitions an admin may make from its
	 *  current state. An id that never existed resolves to `null` — the console
	 *  renders a "not found" state, not an error banner. The transitions come
	 *  STRAIGHT from the domain (`adminNextStates`: the state machine minus a manual
	 *  `paid` — no payment method may be settled by hand today — and minus a bare
	 *  `cancelled`, which Cancel order replaces), never re-derived console-side. */
	async getOrder(orderId: string): Promise<OrderDetailResult | null> {
		requireIdToken("orderId", orderId);
		// The ledger read, not the bare order: Mark refunded is offered only where
		// it cannot hide captured money (`adminNextStates` reads the payments and
		// refunds, QA2 M4). The same one document read.
		const ledger = await this.#stores.orderStore.readOrderLedger(toOrderId(orderId));
		if (ledger === null) return null;
		const downloads = await this.#downloadAccess(ledger.order);
		return {
			order: toOrderDetailWire(ledger.order, await this.#autoCancelAt(ledger.order)),
			allowedTransitions: adminNextStates(ledger.order, ledger),
			...(downloads !== undefined ? { downloads } : {}),
		};
	}

	/**
	 * When the `cod-auto-cancel` sweep cancels this order if it is still unpaid
	 * (ADR-0044 §6, B-N6): `createdAt` plus the live window, for an
	 * `awaiting_payment` order of an offline settlement only — the sweep lists no
	 * other. The window is read only for such an order, FAIL-SOFT: a kv failure
	 * reads as 0, and 0 (off) means no date.
	 */
	async #autoCancelAt(order: Order): Promise<string | null> {
		if (order.state !== "awaiting_payment" || settlementOf(order.paymentMethod) !== "offline") {
			return null;
		}
		const days = await readCodAutoCancelDays(this.#ctx);
		if (days <= 0) return null;
		const created = Date.parse(order.createdAt);
		if (!Number.isFinite(created)) return null;
		return new Date(created + days * DAY_MS).toISOString();
	}

	/**
	 * The order's download access for the detail (issue #447): only on a paid-side
	 * order (the domain's deliverable states) with a digital line — `open` while
	 * any digital line's grant is active, `revoked` once none is. Read with the
	 * gate's own `check`, so the console shows what the download route would do —
	 * without `repair`, so loading the page never writes (the lookup repair stays
	 * on the download route itself).
	 * A paid order whose grant was never written (a settle that crashed between
	 * paid and grant) reads as `revoked` too: nothing downloads there either.
	 */
	async #downloadAccess(order: Order): Promise<"open" | "revoked" | undefined> {
		if (!isDownloadDeliverableState(order.state)) return undefined;
		const skus = order.lines.filter((l) => l.fulfillmentKind === "digital").map((l) => l.sku);
		if (skus.length === 0) return undefined;
		for (const sku of skus) {
			if (await this.#stores.entitlementStore.check({ orderId: order.id, sku })) return "open";
		}
		return "revoked";
	}

	/** POST an order-status transition, as the admin makes it
	 *  (`transitionOrderAsAdmin`). Legality lives in the domain; an unknown order is
	 *  the route's 404, and an illegal move, a manual mark-paid
	 *  (`MANUAL_PAYMENT_NOT_ALLOWED`) or a bare cancel (`USE_CANCEL`) its 409 — with
	 *  the reason, so the console can say why. */
	async transitionOrder(
		orderId: string,
		toState: string,
		opts: { idempotencyKey: string; actor?: string },
	): Promise<TransitionOrderResult> {
		// The write's one deadline, fixed HERE — see `#writeDeadline`.
		const deadline = this.#writeDeadline();
		let target: OrderState;
		try {
			requireIdToken("orderId", orderId);
			target = requireOrderState("toState", toState);
			if (opts.actor !== undefined) requireBoundedText("actor", opts.actor, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		const key = fallbackKey(opts.idempotencyKey, `admin:transition:${orderId}:${toState}`);
		const actor = opts.actor?.trim() || undefined;
		const res = await transitionOrderAsAdmin(
			// Mark refunded revokes the order's download access (issue #376). Mark paid
			// on a cash-on-delivery order records the payment, commits its stock and
			// grants its downloads (ADR-0044), so it needs the settle-side stores too.
			{
				orderStore: this.#stores.orderStore,
				entitlementStore: this.#stores.entitlementStore,
				offlinePayment: {
					inventoryStore: this.#stores.inventory,
					paymentEventStore: this.#stores.paymentEventStore,
					clock: this.#stores.clock,
				},
			},
			{
				orderId: toOrderId(orderId),
				toState: target,
				idempotencyKey: toIdempotencyKey(key),
				...(actor !== undefined ? { actor } : {}),
			},
		);
		if (res.ok) {
			// A move that enqueued an email sends it now. Mark refunded enqueues none
			// (bookkeeping), and a replay moved nothing.
			const emailed =
				res.transitioned && target !== "refunded" && emailTemplateForState(target) !== null;
			if (!emailed) return { ok: true, transitioned: res.transitioned };
			const email = await this.#sendEmailsNow(
				res.order.id,
				deadline,
				(row) => isStateRow(row, target),
				res.order,
			);
			return { ok: true, transitioned: true, email };
		}
		if (res.reason === "ORDER_NOT_FOUND") return { ok: false, status: 404 };
		return { ok: false, status: 409, reason: res.reason };
	}

	/** POST resolve an order's reconciliation flag. `expectedFlag` is the detail AS
	 *  DISPLAYED to the admin and the domain compare-and-clears against it, so a
	 *  mid-review re-flag conflicts (`RECONCILIATION_FLAG_CHANGED`, 409) instead of
	 *  being cleared blind. */
	async resolveReconciliation(
		orderId: string,
		disposition: { expectedFlag: string; outcome: string; reason: string; resolvedBy: string },
		opts: { idempotencyKey: string },
	): Promise<ResolveReconciliationResult> {
		let outcome: ReconciliationOutcome;
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("expectedFlag", disposition.expectedFlag, 1, 4000);
			outcome = requireReconciliationOutcome(disposition.outcome);
			requireBoundedText("reason", disposition.reason, 1, 4000);
			requireBoundedText("resolvedBy", disposition.resolvedBy, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		const key = fallbackKey(opts.idempotencyKey, `admin:resolve-reconciliation:${orderId}`);
		const res = await resolveReconciliationUseCase(
			{ orderStore: this.#stores.orderStore },
			{
				orderId: toOrderId(orderId),
				expectedFlag: disposition.expectedFlag,
				outcome,
				reason: disposition.reason,
				resolvedBy: disposition.resolvedBy,
				idempotencyKey: toIdempotencyKey(key),
			},
		);
		if (res.ok) return { ok: true, resolved: res.resolved };
		if (res.reason === "ORDER_NOT_FOUND") return { ok: false, status: 404, reason: res.reason };
		// Reconciliation-axis conflicts (like an INVALID_TRANSITION) → 409; the
		// trimmed-empty guards → 400.
		if (res.reason === "NOT_IN_RECONCILIATION" || res.reason === "RECONCILIATION_FLAG_CHANGED") {
			return { ok: false, status: 409, reason: res.reason };
		}
		return { ok: false, status: 400, reason: res.reason };
	}

	/** POST record shipping fulfillment. Recording fulfillment IS shipping the
	 *  order (`processing → shipped`, or ADR-0044's `awaiting_payment →
	 *  shipped_awaiting_payment` for an unpaid COD order — the domain picks the
	 *  target — atomically with the tracking envelope and the shipped email), so any
	 *  other order is `NOT_FULFILLABLE` (409). */
	async recordFulfillment(
		orderId: string,
		fulfillment: {
			carrier: string;
			trackingNumber: string;
			trackingUrl?: string | null;
			shippedAt?: string | null;
			recordedBy: string;
		},
		opts: { idempotencyKey: string },
	): Promise<RecordFulfillmentResult> {
		// The write's one deadline, fixed HERE — see `#writeDeadline`.
		const deadline = this.#writeDeadline();
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("carrier", fulfillment.carrier, 1, 200);
			requireBoundedText("trackingNumber", fulfillment.trackingNumber, 1, 200);
			if (fulfillment.trackingUrl !== undefined && fulfillment.trackingUrl !== null) {
				requireTrackingUrl(fulfillment.trackingUrl);
			}
			if (fulfillment.shippedAt !== undefined && fulfillment.shippedAt !== null) {
				requireInstant("shippedAt", fulfillment.shippedAt);
			}
			requireBoundedText("recordedBy", fulfillment.recordedBy, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		const key = fallbackKey(opts.idempotencyKey, `admin:fulfillment:${orderId}`);
		const res = await recordFulfillmentUseCase(
			{ orderStore: this.#stores.orderStore },
			{
				orderId: toOrderId(orderId),
				carrier: fulfillment.carrier,
				trackingNumber: fulfillment.trackingNumber,
				trackingUrl: fulfillment.trackingUrl ?? null,
				shippedAt: fulfillment.shippedAt ?? null,
				recordedBy: fulfillment.recordedBy,
				idempotencyKey: toIdempotencyKey(key),
			},
		);
		if (res.ok) {
			if (!res.recorded) return { ok: true, recorded: false };
			// The state the shipment moved the order to: `shipped`, or — for an unpaid
			// cash-on-delivery order (ADR-0044) — `shipped_awaiting_payment`, whose
			// shipped email carries the tracking and the amount due.
			const shippedState: OrderState =
				res.order.state === "shipped_awaiting_payment" ? "shipped_awaiting_payment" : "shipped";
			const email = await this.#sendEmailsNow(
				toOrderId(orderId),
				deadline,
				(row) => isStateRow(row, shippedState),
				res.order,
			);
			return { ok: true, recorded: true, email, state: shippedState };
		}
		if (res.reason === "ORDER_NOT_FOUND") return { ok: false, status: 404, reason: res.reason };
		if (res.reason === "NOT_FULFILLABLE") return { ok: false, status: 409, reason: res.reason };
		return { ok: false, status: 400, reason: res.reason };
	}

	/** POST cancel an order WITH a structured reason. Cancelling records the reason
	 *  envelope AND drives the `{pending,paid,processing} → cancelled` transition
	 *  AND enqueues the cancelled email, atomically — legality lives in the ONE
	 *  state machine, so an order that cannot reach `cancelled` is 409.
	 *
	 *  A PAID order is refunded and restocked first (QA T1-4): the domain's
	 *  `cancelOrderWithRefund` runs the refund through the order's own gateway — the
	 *  same one the refund POST uses, so the money takes the one refund path — and
	 *  restocks through the inventory store. A failed refund cancels nothing and
	 *  answers with `REFUND_FAILED` and the refund leg's reason. */
	async cancelOrder(
		orderId: string,
		cancellation: {
			reason: string;
			detail?: string | null;
			cancelledBy: string;
			restock?: boolean;
		},
		opts: { idempotencyKey: string },
	): Promise<CancelOrderResult> {
		// The write's one deadline, fixed HERE — see `#writeDeadline`.
		const deadline = this.#writeDeadline();
		let reason: CancellationReason;
		try {
			requireIdToken("orderId", orderId);
			reason = requireCancellationReason(cancellation.reason);
			if (cancellation.detail !== undefined && cancellation.detail !== null) {
				requireBoundedText("detail", cancellation.detail, 0, 4000);
			}
			requireBoundedText("cancelledBy", cancellation.cancelledBy, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		const key = fallbackKey(opts.idempotencyKey, `admin:cancel:${orderId}`);
		const oid = toOrderId(orderId);
		const order = await this.#stores.orderStore.getById(oid);
		// The order's own gateway, or null — the domain refuses a refund it cannot
		// issue (`REFUND_NOT_AUTOMATIC`) rather than cancelling with the money kept.
		// Resolved like a refund's: an order whose method is not current has none.
		const gateway = order === null ? null : (this.#refundGatewayForOrder(order) ?? null);
		const res = await cancelOrderWithRefund(
			{
				orderStore: this.#stores.orderStore,
				inventoryStore: this.#stores.inventory,
				paymentEventStore: this.#stores.paymentEventStore,
				clock: this.#stores.clock,
				logger: CONSOLE_LOGGER,
				// A busy store after the refund reads "the store was busy", not "did not finish".
				isRetryable: isRetryableStorageBusy,
				// The cancellation's refund is the whole remainder: it revokes (issue #376).
				entitlementStore: this.#stores.entitlementStore,
			},
			gateway,
			{
				orderId: oid,
				reason,
				detail: cancellation.detail ?? null,
				cancelledBy: cancellation.cancelledBy,
				restock: cancellation.restock ?? true,
				idempotencyKey: toIdempotencyKey(key),
			},
		);
		if (res.ok) {
			const email = res.cancelled
				? await this.#sendEmailsNow(oid, deadline, (row) => isStateRow(row, "cancelled"), order)
				: undefined;
			return {
				ok: true,
				cancelled: res.cancelled,
				...(email !== undefined ? { email } : {}),
				refund:
					res.refund === null
						? null
						: { amountCents: res.refund.amount, currency: res.refund.currency },
				restockedUnits: res.restockedUnits,
				restockSkipped: res.restockSkipped.map((skip) => ({ ...skip })),
				// Only when it is so — like `email`, absent means nothing to say.
				...(res.restockPending ? { restockPending: true } : {}),
			};
		}
		switch (res.reason) {
			case "CANCEL_LOST_AFTER_REFUND": {
				// The refund happened (the restock waits for a flip that landed, so none
				// did), so the console must say what moved —
				// and the refund's own notice goes out NOW, like any other write's email.
				const lostRefundId = res.refundId;
				const email =
					lostRefundId === null
						? undefined
						: await this.#sendEmailsNow(
								oid,
								deadline,
								(row) =>
									row.notice?.kind === "refund-issued" && row.notice.refundId === lostRefundId,
								order,
							);
				return {
					ok: false,
					status: 409,
					reason: res.reason,
					refund:
						res.refund === null
							? null
							: { amountCents: res.refund.amount, currency: res.refund.currency },
					restockedUnits: res.restockedUnits,
					movedTo: res.movedTo,
					...(email !== undefined ? { email } : {}),
				};
			}
			case "CANCEL_INCOMPLETE_AFTER_REFUND":
				// The refund happened; closing a commit bracket or the flip then failed. A
				// retry finishes it — the console says so, with the money that moved.
				return {
					ok: false,
					status: 409,
					reason: res.reason,
					refund: { amountCents: res.refund.amount, currency: res.refund.currency },
					retryable: res.retryable,
				};
			case "ORDER_NOT_FOUND":
				return { ok: false, status: 404, reason: res.reason };
			case "EMPTY_CANCELLED_BY":
				return { ok: false, status: 400, reason: res.reason };
			case "REFUND_FAILED":
				return {
					ok: false,
					status: refundFailureStatus(res.refundFailure),
					reason: res.reason,
					refundFailure: res.refundFailure,
				};
			default:
				// NOT_CANCELLABLE, REFUND_NOT_AUTOMATIC, REFUND_IN_FLIGHT and
				// MULTIPLE_CAPTURES are all conflicts with the order's state.
				return { ok: false, status: 409, reason: res.reason };
		}
	}

	/** GET an order's customer context (read-only). An unknown order resolves to
	 *  `null`, mirroring `getOrder`. The addresses here are the customer's MUTABLE
	 *  profile book — prefill/context only (ADR-0009), never "where this order
	 *  shipped", which is the order's own snapshot. */
	async getCustomerContext(orderId: string): Promise<CustomerContextWire | null> {
		requireIdToken("orderId", orderId);
		const context = await getOrderCustomerContext(
			{
				orderStore: this.#stores.orderStore,
				customerStore: this.#stores.customerStore,
				addressStore: this.#stores.addressStore,
				sessionStore: this.#stores.sessionStore,
			},
			toOrderId(orderId),
		);
		return context === null ? null : toCustomerContextWire(context);
	}

	/** GET an order's timeline (read-only). An unknown order resolves to `null`.
	 *  `stateChangesAudited: false` flags a historical order whose transitions
	 *  predate the audit table — a partial timeline, said out loud. */
	async getTimeline(orderId: string): Promise<OrderTimelineWire | null> {
		requireIdToken("orderId", orderId);
		const timeline = await getOrderTimeline(
			{ orderStore: this.#stores.orderStore, orderNotesStore: this.#stores.orderNotesStore },
			toOrderId(orderId),
		);
		return timeline === null ? null : toTimelineWire(timeline);
	}

	/**
	 * GET an order's refunds summary (ADR-0008): the append-only ledger plus the
	 * DERIVED ceiling / remaining-refundable and the gateway's honest `refundable`
	 * capability. An unknown order resolves to `null`.
	 *
	 * THE CEILING IS COMPOSED HERE because it was composed in the route: the
	 * domain exports the three summands (`sumCapturedPayments` over SUCCEEDED
	 * payments, `computeRefundCeiling` = `min(Σ captured, frozen total)`,
	 * `sumRefunds` over refunds whose status is not `voided`) and the route did the
	 * subtraction, flooring at zero. No shared helper is invented for it — the
	 * calculation is ported, the way `getTaxClasses` was.
	 */
	async getRefunds(orderId: string): Promise<RefundsSummaryWire | null> {
		requireIdToken("orderId", orderId);
		const oid = toOrderId(orderId);
		const order = await this.#stores.orderStore.getById(oid);
		if (order === null) return null;

		const [payments, refunds] = await Promise.all([
			this.#stores.orderStore.getCapturedPayments(oid),
			this.#stores.orderStore.listRefunds(oid),
		]);
		const capturedTotal = sumCapturedPayments(payments);
		const ceiling = computeRefundCeiling(capturedTotal, order.totals.total);
		const refundedTotal = sumRefunds(refunds);
		const finalizedTotal = sumFinalizedRefunds(refunds);
		const remaining = Math.max(0, ceiling - refundedTotal);
		// The gateway's HONEST capability (ADR-0008): `refundable` true ⇒ money moves
		// via the provider; false ⇒ the admin records a manual/off-platform refund.
		// Never a button that silently no-ops — and with no gateway composed for the
		// order's method, false is the truth rather than a placeholder.
		const gateway = this.#refundGatewayForOrder(order);
		// Whether a current provider captured this order's money — through the
		// refund's own gateway, or (with none composed) through any current method.
		// The refund form keeps the currency's payment step for a manual refund
		// when it is true, as the domain does: the rest may go back through that
		// provider later (#447).
		const captured =
			gateway !== undefined
				? providerCaptured(payments, gateway.id)
				: payments.some((p) => p.status === "succeeded" && isCurrentPaymentMethod(p.gateway));
		return {
			refunds: refunds.map(toRefundWire),
			currency: order.totals.currency,
			capturedTotalCents: capturedTotal,
			refundedTotalCents: refundedTotal,
			finalizedTotalCents: finalizedTotal,
			ceilingCents: ceiling,
			remainingCents: remaining,
			paymentMethod: order.paymentMethod,
			settlement: settlementOf(order.paymentMethod),
			refundable: gateway?.refundable ?? false,
			providerCaptured: captured,
		};
	}

	/**
	 * POST issue/record a refund (ADR-0008).
	 *
	 * The `Idempotency-Key` is REQUIRED — a refund is ADDITIVE, so two deliberate
	 * refunds must not collapse and there is no safe content-only fallback
	 * (mirrors restock). The order lookup comes next, then the gateway: an order
	 * whose method has no gateway in the injected map (none is wired, or the stored
	 * method is not a current one) lands on the route's own
	 * `409 REFUND_GATEWAY_UNAVAILABLE`. Otherwise the domain use-case decides —
	 * a `refundable` gateway issues at the provider (reserve → issue → finalize),
	 * a non-refundable one records a manual, off-platform refund.
	 */
	async refundOrder(
		orderId: string,
		refund: { amountCents: number; currency: string; reason?: string | null; refundedBy: string },
		opts: { idempotencyKey: string },
	): Promise<RefundOrderResult> {
		// The write's one deadline, fixed HERE — see `#writeDeadline`.
		const deadline = this.#writeDeadline();
		try {
			requireIdToken("orderId", orderId);
			requireRefundAmount(refund.amountCents);
			requireCurrencyCode("currency", refund.currency);
			if (refund.reason !== undefined && refund.reason !== null) {
				requireBoundedText("reason", refund.reason, 0, 4000);
			}
			requireBoundedText("refundedBy", refund.refundedBy, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		if (opts.idempotencyKey.length === 0) {
			return { ok: false, status: 400, reason: "MISSING_IDEMPOTENCY_KEY" };
		}

		const oid = toOrderId(orderId);
		const order = await this.#stores.orderStore.getById(oid);
		if (order === null) return { ok: false, status: 404, reason: "ORDER_NOT_FOUND" };
		const gateway = this.#refundGatewayForOrder(order);
		if (gateway === undefined) {
			// No gateway wired for the order's method — cannot even record a refund
			// against it (the domain needs a gateway to declare capability).
			return { ok: false, status: 409, reason: "REFUND_GATEWAY_UNAVAILABLE" };
		}

		const res = await refundOrderUseCase(
			{
				orderStore: this.#stores.orderStore,
				paymentEventStore: this.#stores.paymentEventStore,
				clock: this.#stores.clock,
				logger: CONSOLE_LOGGER,
				// A FULL refund revokes the order's download access (issue #376). The
				// dependency is optional on the use-case, so leaving it out here would
				// refund correctly and keep the file downloadable.
				entitlementStore: this.#stores.entitlementStore,
			},
			gateway,
			{
				orderId: oid,
				amount: toCents(refund.amountCents),
				currency: toCurrency(refund.currency),
				reason: refund.reason ?? null,
				refundedBy: refund.refundedBy,
				idempotencyKey: toIdempotencyKey(opts.idempotencyKey),
			},
		);
		if (res.ok) {
			if (res.duplicate) {
				return {
					ok: true,
					recorded: res.recorded,
					duplicate: true,
					fullyRefunded: res.fullyRefunded,
				};
			}
			// A full refund is announced by the refunded state email; a partial one by
			// its own refund email (QA T1-6).
			const refundId = res.refund.id;
			const email = await this.#sendEmailsNow(
				oid,
				deadline,
				(row) =>
					res.fullyRefunded
						? isStateRow(row, "refunded")
						: row.notice?.kind === "refund-issued" && row.notice.refundId === refundId,
				order,
			);
			return {
				ok: true,
				recorded: res.recorded,
				duplicate: false,
				fullyRefunded: res.fullyRefunded,
				email,
			};
		}
		return { ok: false, status: refundFailureStatus(res.reason), reason: res.reason };
	}

	/** GET an order's append-only notes, oldest first (the store's own order). An
	 *  order with no notes — including one that does not exist — is an empty list,
	 *  exactly as the route answers it. */
	/** POST a person's answer to an UNVERIFIED refund (review round 2). A
	 *  confirmation that finalized the row sends its refund email at once, like a
	 *  refund's own: the refunded state email when it completed the refund, else
	 *  that refund's `refund-issued` notice. */
	async resolveUnverifiedRefund(
		orderId: string,
		input: {
			refundKey: string;
			outcome: "confirmed" | "voided";
			refundRef?: string;
			resolvedBy: string;
		},
	): Promise<ResolveUnverifiedRefundResult> {
		const deadline = this.#writeDeadline();
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("refundKey", input.refundKey, 1, 400);
			requireBoundedText("resolvedBy", input.resolvedBy, 1, 200);
			if (input.refundRef !== undefined && input.refundRef.length > 0) {
				requireBoundedText("refundRef", input.refundRef, 1, 200);
			}
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		if (input.outcome !== "confirmed" && input.outcome !== "voided") {
			return { ok: false, status: 400 };
		}
		const oid = toOrderId(orderId);
		const res = await resolveUnverifiedRefundUseCase(
			{
				orderStore: this.#stores.orderStore,
				// A confirmed CANCELLATION refund resumes its cancel, which restocks (#364).
				inventoryStore: this.#stores.inventory,
				// A confirm that returns the money in full revokes (issue #376).
				entitlementStore: this.#stores.entitlementStore,
				isRetryable: isRetryableStorageBusy,
				logger: CONSOLE_LOGGER,
			},
			{
				orderId: oid,
				refundKey: toIdempotencyKey(input.refundKey),
				outcome: input.outcome,
				...(input.refundRef !== undefined && input.refundRef.length > 0
					? { refundRef: input.refundRef }
					: {}),
				resolvedBy: input.resolvedBy,
			},
		);
		if (!res.ok) {
			const status =
				res.reason === "ORDER_NOT_FOUND" || res.reason === "REFUND_NOT_FOUND" ? 404 : 409;
			return { ok: false, status, reason: res.reason };
		}
		const followUp = toFollowUpWire(res.followUp);
		const base = {
			ok: true as const,
			changed: res.changed,
			fullyRefunded: res.fullyRefunded,
			...(followUp !== null ? { followUp } : {}),
		};
		// The one email the answer (or the follow-up it finished) enqueued, sent now:
		// a cancellation's cancelled email, a late payment's notice, else the refund's own.
		const which = emailOfResolve(res);
		if (which === null) return base;
		// No order in hand here, so `#sendEmailsNow` reads it — guarded.
		const email = await this.#sendEmailsNow(oid, deadline, (row) =>
			which.state !== undefined
				? isStateRow(row, which.state)
				: row.notice?.kind === which.notice && row.notice.refundId === res.refundId,
		);
		return { ...base, email };
	}

	async listNotes(orderId: string): Promise<OrderNoteWire[]> {
		requireIdToken("orderId", orderId);
		const notes = await listOrderNotes(
			{ orderNotesStore: this.#stores.orderNotesStore },
			toOrderId(orderId),
		);
		return notes.map(toNoteWire);
	}

	/** POST a new note. A note must hang off a real order (404 otherwise); the
	 *  domain trims and refuses a blank author/body (400). */
	async addNote(
		orderId: string,
		note: { author: string; body: string },
		opts: { idempotencyKey: string },
	): Promise<AddNoteResult> {
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("author", note.author, 1, 200);
			requireBoundedText("body", note.body, 1, 4000);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400 };
			throw err;
		}
		const key = fallbackKey(
			opts.idempotencyKey,
			`admin:note:${orderId}:${note.author}:${note.body}`,
		);
		const res = await appendOrderNote(
			{ orderNotesStore: this.#stores.orderNotesStore, orderStore: this.#stores.orderStore },
			{
				orderId: toOrderId(orderId),
				author: note.author,
				body: note.body,
				idempotencyKey: toIdempotencyKey(key),
			},
		);
		if (res.ok) return { ok: true, appended: res.appended, note: toNoteWire(res.note) };
		// The add-note surface carries no `reason` on the wire — only the status.
		return { ok: false, status: res.reason === "ORDER_NOT_FOUND" ? 404 : 400 };
	}

	/** POST revoke-downloads (issue #447): `revokeOrderDownloadAccess` over the
	 *  client's stores. The key is required — the action derives one per order,
	 *  because revocation is terminal and is recorded once. */
	async revokeDownloadAccess(
		orderId: string,
		input: { revokedBy: string },
		opts: { idempotencyKey: string },
	): Promise<RevokeDownloadAccessResult> {
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("revokedBy", input.revokedBy, 1, 200);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400, reason: "INVALID_INPUT" };
			throw err;
		}
		const res = await revokeOrderDownloadAccess(
			{
				orderStore: this.#stores.orderStore,
				entitlementStore: this.#stores.entitlementStore,
				orderNotesStore: this.#stores.orderNotesStore,
			},
			{
				orderId: toOrderId(orderId),
				revokedBy: input.revokedBy,
				idempotencyKey: toIdempotencyKey(opts.idempotencyKey),
			},
		);
		if (res.ok) return { ok: true, revoked: res.revoked };
		switch (res.reason) {
			case "ORDER_NOT_FOUND":
				return { ok: false, status: 404, reason: res.reason };
			case "NO_DOWNLOADS":
			case "NOT_DELIVERABLE":
				return { ok: false, status: 409, reason: res.reason };
			case "EMPTY_REVOKED_BY":
				return { ok: false, status: 400, reason: "INVALID_INPUT" };
		}
	}

	/** End every session of the account this order resolves to. The customer id
	 *  comes from the order's own context — a guest order has none. */
	async endCustomerSessions(orderId: string): Promise<EndCustomerSessionsResult> {
		try {
			requireIdToken("orderId", orderId);
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400, reason: "INVALID_INPUT" };
			throw err;
		}
		const context = await getOrderCustomerContext(
			{
				orderStore: this.#stores.orderStore,
				customerStore: this.#stores.customerStore,
				addressStore: this.#stores.addressStore,
				sessionStore: this.#stores.sessionStore,
			},
			toOrderId(orderId),
		);
		if (context === null) return { ok: false, status: 404, reason: "ORDER_NOT_FOUND" };
		if (context.identity.customerId === null) {
			return { ok: false, status: 409, reason: "NO_CUSTOMER" };
		}
		const revoked = await this.#stores.sessionStore.revokeAllForCustomer(
			toCustomerId(context.identity.customerId),
		);
		return { ok: true, revoked };
	}

	/** POST record a return (issue #826). */
	async recordReturn(
		orderId: string,
		input: {
			lines: Array<{ sku: string; quantity: number; restock: boolean }>;
			refund?: { amountCents: number | "computed" };
			reason?: string | null;
			returnedBy: string;
		},
		opts: { idempotencyKey: string },
	): Promise<RecordReturnResult> {
		const deadline = this.#writeDeadline();
		try {
			requireIdToken("orderId", orderId);
			requireBoundedText("returnedBy", input.returnedBy, 1, 200);
			if (input.reason !== undefined && input.reason !== null) {
				requireBoundedText("reason", input.reason, 0, 4000);
			}
			if (input.lines.length === 0) throw new CommerceInputError("lines", "required");
			for (const line of input.lines) {
				requireIdToken("sku", line.sku);
				if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
					throw new CommerceInputError("quantity", "must be a positive integer");
				}
			}
			if (input.refund !== undefined && input.refund.amountCents !== "computed") {
				requireRefundAmount(input.refund.amountCents);
			}
		} catch (err) {
			if (isCommerceInputError(err)) return { ok: false, status: 400, reason: "INVALID_INPUT" };
			throw err;
		}
		if (opts.idempotencyKey.length === 0) {
			return { ok: false, status: 400, reason: "MISSING_IDEMPOTENCY_KEY" };
		}
		const oid = toOrderId(orderId);
		const order = await this.#stores.orderStore.getById(oid);
		if (order === null) return { ok: false, status: 404, reason: "ORDER_NOT_FOUND" };
		const gateway = this.#refundGatewayForOrder(order) ?? null;
		const res = await recordReturnUseCase(
			{
				logger: CONSOLE_LOGGER,
				orderStore: this.#stores.orderStore,
				inventoryStore: this.#stores.inventory,
				paymentEventStore: this.#stores.paymentEventStore,
				clock: this.#stores.clock,
				entitlementStore: this.#stores.entitlementStore,
			},
			gateway,
			{
				orderId: oid,
				lines: input.lines.map((line) => ({
					sku: toSku(line.sku),
					quantity: line.quantity,
					restock: line.restock,
				})),
				...(input.refund !== undefined
					? {
							refund: {
								amount:
									input.refund.amountCents === "computed"
										? ("computed" as const)
										: toCents(input.refund.amountCents),
							},
						}
					: {}),
				reason: input.reason ?? null,
				returnedBy: input.returnedBy,
				idempotencyKey: toIdempotencyKey(opts.idempotencyKey),
			},
		);
		if (!res.ok) {
			return {
				ok: false,
				status: returnFailureStatus(res.reason),
				reason: res.refundFailure ?? res.reason,
			};
		}
		const email =
			res.refund === null
				? undefined
				: await this.#sendEmailsNow(
						oid,
						deadline,
						(row) =>
							res.fullyRefunded
								? isStateRow(row, "refunded")
								: row.notice?.kind === "refund-issued" && row.notice.refundId === res.refund?.id,
						order,
					);
		return {
			ok: true,
			recorded: res.recorded,
			duplicate: res.duplicate,
			fullyRefunded: res.fullyRefunded,
			restockedUnits: res.restockedUnits,
			restockPending: res.restockPending,
			...(email !== undefined ? { email } : {}),
		};
	}
}

/** An outbox row that is the STATE email for `state` — never a notice row, whatever
 *  state the order was in when the notice was enqueued. */
/** The email a resolved refund's answer enqueued, or `null` when it enqueued none
 *  (a void, a replay with nothing finished now). See `resolveUnverifiedRefund`. */
function emailOfResolve(
	res: Extract<Awaited<ReturnType<typeof resolveUnverifiedRefundUseCase>>, { ok: true }>,
): { state: OrderState; notice?: undefined } | { state?: undefined; notice: OrderNotice } | null {
	const followUp = res.followUp;
	if (followUp?.purpose === "cancellation") {
		switch (followUp.outcome) {
			case "cancelled":
				return followUp.cancelledNow ? { state: "cancelled" } : null;
			case "already_cancelled":
			case "not_cancelled":
				// Only when THIS answer enqueued it — on any pass, replays included.
				return followUp.refundEmailQueued ? { notice: "refund-issued" } : null;
			case "cancel_again":
				return null;
		}
	}
	if (followUp?.purpose === "late-payment") {
		return followUp.outcome === "finished" && res.changed
			? { notice: "late-payment-refunded" }
			: null;
	}
	if (res.outcome === "voided" || !res.changed) return null;
	return res.fullyRefunded ? { state: "refunded" } : { notice: "refund-issued" };
}

/** {@link ResolveFollowUp} on the wire. */
function toFollowUpWire(followUp: ResolveFollowUp | null): ResolveFollowUpWire | null {
	if (followUp === null) return null;
	if (followUp.purpose === "late-payment") return { ...followUp };
	switch (followUp.outcome) {
		case "cancelled":
			return {
				purpose: "cancellation",
				outcome: "cancelled",
				cancelledNow: followUp.cancelledNow,
				restock: followUp.restock,
				restockedUnits: followUp.restockedUnits,
				restockSkipped: followUp.restockSkipped.map((skip) => ({ ...skip })),
				restockPending: followUp.restockPending,
			};
		case "already_cancelled":
		case "not_cancelled":
		case "cancel_again":
			return { ...followUp };
	}
}

function isStateRow(row: OutboxEmail, state: OrderState): boolean {
	return row.notice === null && row.toState === state;
}

// ── the wire projections, field for field ─────────────────────────────────

/** `serializeOrderSummary`'s twin. Money stays an integer minor unit + an
 *  ISO-4217 currency string; `reconciliationFlag` is the boolean badge (the list
 *  never leaks the free-text reconciliation detail — the full order does). */
function toOrderSummaryWire(summary: OrderSummary): OrderSummaryWire {
	return {
		id: summary.id,
		orderNumber: orderNumber(summary.id),
		state: summary.state,
		currency: summary.currency,
		buyerRef: summary.buyerRef,
		customerId: summary.customerId,
		paymentMethod: summary.paymentMethod,
		settlement: settlementOf(summary.paymentMethod),
		createdAt: summary.createdAt,
		totalCents: summary.total,
		reconciliationFlag: summary.reconciliationFlag,
	};
}

/** The order's tax rows for the admin (issue #422): always itemized, absent when
 *  the order has nothing to itemize. */
function adminTaxRows(order: Order): Pick<OrderTotalsWire, "taxRows"> {
	const rows = orderTaxRows(order.totals);
	return rows === null ? {} : { taxRows: rows };
}

/** `serializeOrder`'s twin — the full mutable envelope plus the SNAPSHOT halves
 *  (lines and totals were frozen at purchase time; `shippingAddress` was captured
 *  at checkout, ADR-0009, and is read off the order rather than the live address
 *  book). */
function toOrderDetailWire(order: Order, autoCancelAt: string | null): OrderDetailWire {
	const taxStatusOf = frozenLineTaxStatuses(order);
	return {
		id: order.id,
		orderNumber: orderNumber(order.id),
		state: order.state,
		currency: order.currency,
		paymentMethod: order.paymentMethod,
		settlement: settlementOf(order.paymentMethod),
		buyerRef: order.buyerRef,
		customerId: order.customerId,
		holdExpiresAt: order.holdExpiresAt,
		createdAt: order.createdAt,
		autoCancelAt,
		reconciliationFlag: order.reconciliationFlag,
		reconciliationResolution: order.reconciliationResolution,
		fulfillment: order.fulfillment,
		cancellation: order.cancellation,
		shippingAddress: order.shippingAddress,
		totals: {
			currency: order.totals.currency,
			subtotalCents: order.totals.subtotal,
			discountCents: order.totals.discount,
			shippingCents: order.totals.shipping,
			taxCents: order.totals.tax,
			totalCents: order.totals.total,
			...roundingEntry("roundingCents", order.totals.rounding),
			appliedCouponCode: order.totals.appliedCouponCode,
			// ADR-0009 (admin display-only juxtaposition): the chosen zone, read off
			// the totals' method snapshot so the console can render the captured
			// ship-to country NEXT TO the priced zone. No matching/validation.
			shippingZoneId: shippingZoneIdOf(order.totals.shippingMethodSnapshot),
			// #421: what the order's own frozen snapshot recorded, never today's setting.
			...(pricesIncludeTaxOf(order.totals.taxBreakdown) ? { pricesIncludeTax: true as const } : {}),
			...adminTaxRows(order),
			...taxAddressEntry(order),
		},
		lines: order.lines.map((l, index) => {
			const taxStatus = taxStatusOf.get(index);
			return {
				sku: l.sku,
				title: l.title,
				unitPriceCents: l.unitPrice,
				currency: l.currency,
				quantity: l.quantity,
				fulfillmentKind: l.fulfillmentKind,
				...(taxStatus !== undefined ? { taxStatus } : {}),
			};
		}),
		returns: (order.returns ?? []).map((recorded) => ({
			id: recorded.id,
			returnedAt: recorded.returnedAt,
			returnedBy: recorded.returnedBy,
			reason: recorded.reason,
			lines: recorded.lines.map((line) => ({
				sku: line.sku,
				quantity: line.quantity,
				restock: line.restock,
			})),
			refund:
				recorded.refund === null
					? null
					: { amountCents: recorded.refund.amount, currency: recorded.refund.currency },
			restocked: recorded.restocked,
			...((recorded.restockPending ?? null) !== null ? { restockPending: true as const } : {}),
		})),
		returnable: order.lines.map((line) => {
			const left = returnableQuantities(order).get(line.sku) ?? 0;
			return {
				sku: line.sku,
				title: line.title,
				quantity: line.quantity,
				returnable: left,
				fulfillmentKind: line.fulfillmentKind,
				refundCents:
					left > 0 ? computedReturnRefundCents(order, [{ sku: line.sku, quantity: left }]) : 0,
			};
		}),
	};
}

/** Whether the order's frozen v1 tax snapshot recorded tax-inclusive prices. Any
 *  other snapshot (none, v0, malformed) is false — never guessed. */
function pricesIncludeTaxOf(taxBreakdown: unknown): boolean {
	const snapshot = readOrderTaxSnapshot(taxBreakdown);
	return snapshot?.v === 1 && snapshot.pricesIncludeTax;
}

/** #427: each line's tax status as FROZEN in the order's tax snapshot, keyed by
 *  line index. A line whose snapshot predates the field — or a legacy / missing
 *  snapshot — has no entry: unknown, never guessed as "taxable". */
function frozenLineTaxStatuses(order: Order): Map<number, string> {
	const out = new Map<number, string>();
	const snapshot = readOrderTaxSnapshot(order.totals.taxBreakdown);
	if (snapshot?.v !== 1) return out;
	for (const line of snapshot.lines) {
		if (line.taxStatus !== undefined) out.set(line.lineIndex, line.taxStatus);
	}
	return out;
}

/** #426: the order tax snapshot's `taxAddress`, when it has one. */
function taxAddressEntry(order: Order): Pick<OrderDetailWire["totals"], "taxAddress"> {
	const snapshot = readOrderTaxSnapshot(order.totals.taxBreakdown);
	if (snapshot === null || snapshot.v !== 1 || snapshot.taxAddress === undefined) return {};
	const { basis, country, region } = snapshot.taxAddress;
	return { taxAddress: { basis, country, region } };
}

/** `shippingZoneIdOf`'s twin: read the zone id off the opaque method snapshot
 *  (`{ zoneId, methodId }`), null when absent/malformed. Display-only. */
function shippingZoneIdOf(snapshot: unknown): string | null {
	if (snapshot === null || typeof snapshot !== "object") return null;
	const zoneId = (snapshot as { zoneId?: unknown }).zoneId;
	return typeof zoneId === "string" ? zoneId : null;
}

/** `serializeCustomerContext`'s twin — the domain shape 1:1: identity + linkage,
 *  the profile address book, TOKEN-FREE session summaries (no token, no hash,
 *  ever), and the order aggregates reusing the list summary shape. */
function toCustomerContextWire(context: OrderCustomerContext): CustomerContextWire {
	return {
		identity: {
			customerId: context.identity.customerId,
			buyerRef: context.identity.buyerRef,
			email: context.identity.email,
			displayName: context.identity.displayName,
			emailVerifiedAt: context.identity.emailVerifiedAt,
			linkage: context.identity.linkage,
		},
		addresses: context.addresses.map((a) => ({
			id: a.id,
			kind: a.kind,
			name: a.name,
			line1: a.line1,
			line2: a.line2,
			city: a.city,
			region: a.region,
			postalCode: a.postalCode,
			country: a.country,
			isDefault: a.isDefault,
			createdAt: a.createdAt,
		})),
		sessions: context.sessions.map((s) => ({
			id: s.id,
			createdAt: s.createdAt,
			expiresAt: s.expiresAt,
			revokedAt: s.revokedAt,
		})),
		orderCount: context.orderCount,
		recentOrders: context.recentOrders.map(toOrderSummaryWire),
	};
}

/** `serializeTimeline`'s twin — a chronological list of discriminated entries
 *  spread AS THEY ARE (each `kind` populates its own fields; an unknown/future
 *  kind degrades to a bare `at` row rather than throwing), plus
 *  `stateChangesAudited`. No presentation strings and no money on this surface. */
function toTimelineWire(timeline: OrderTimeline): OrderTimelineWire {
	return {
		orderId: timeline.orderId,
		stateChangesAudited: timeline.stateChangesAudited,
		entries: timeline.entries.map((e) => ({ ...e })),
	};
}

/** `serializeRefund`'s twin, `status` included (see `RefundWire.status`). Money is
 *  an integer minor `amountCents` + an ISO-4217 currency — never a float. */
function toRefundWire(refund: RefundRecord): RefundWire {
	return {
		id: refund.id,
		orderId: refund.orderId,
		amountCents: refund.amount,
		currency: refund.currency,
		kind: refund.kind,
		gateway: refund.gateway,
		// The WIRE field is `refundRef` (the provider's own refund id), not
		// `providerRef` — whatever a React prop elsewhere happens to be called.
		refundRef: refund.refundRef,
		reason: refund.reason,
		refundedBy: refund.refundedBy,
		createdAt: refund.createdAt,
		status: refund.status,
		idempotencyKey: refund.idempotencyKey,
	};
}

/** `serializeNote`'s twin. A plain annotation — no money, no branded ids beyond
 *  the string id. */
function toNoteWire(note: OrderNote): OrderNoteWire {
	return {
		id: note.id,
		orderId: note.orderId,
		author: note.author,
		body: note.body,
		createdAt: note.createdAt,
	};
}

/** `refundFailureStatus`'s twin (ADR-0008). Malformed input → 400; ceiling /
 *  capability / provider-divergence conflicts → 409; a definite provider
 *  rejection → 502; a transient transport failure → 503; the ambiguous timeout →
 *  409 (the caller must RE-CHECK before retrying, never auto-retry). */
function returnFailureStatus(reason: RecordReturnFailure): 400 | 404 | 409 {
	switch (reason) {
		case "ORDER_NOT_FOUND":
			return 404;
		case "EMPTY_RETURNED_BY":
		case "EMPTY_LINES":
		case "INVALID_QUANTITY":
		case "DUPLICATE_LINE":
		case "UNKNOWN_SKU":
		case "RESTOCK_NOT_PHYSICAL":
			return 400;
		default:
			return 409;
	}
}

function refundFailureStatus(reason: RefundOrderFailure): 400 | 404 | 409 | 502 | 503 {
	switch (reason) {
		case "ORDER_NOT_FOUND":
			return 404;
		case "EMPTY_REFUNDED_BY":
		case "INVALID_AMOUNT":
		case "AMOUNT_NOT_PAYMENT_INCREMENT":
			return 400;
		case "CURRENCY_MISMATCH":
		case "NO_CAPTURED_PAYMENT":
		case "REFUND_EXCEEDS_CAPTURED":
		case "REFUND_EXCEEDS_TOTAL":
		case "PROVIDER_ALREADY_REFUNDED":
		case "REFUND_NOT_SUPPORTED":
		case "GATEWAY_UNVERIFIED":
		// The loud residual (ADR-0008, reserve-before-issue): a gateway refund
		// issued but its reserved ledger row could not be finalized. A DISTINCT 409
		// so it is never conflated with a clean pre-issuance rejection.
		case "REFUND_ISSUED_UNRECORDED":
		// The key already names a DIFFERENT refund (#152) — a conflict with the
		// recorded request, never a duplicate success.
		case "IDEMPOTENCY_KEY_REUSED":
			return 409;
		case "GATEWAY_TERMINAL":
			return 502;
		case "GATEWAY_RETRYABLE":
		// Unreachable from the console (its gateway sets no start guard), and the same
		// "try again, nothing was issued" answer if it ever is.
		case "GATEWAY_NOT_STARTED":
			return 503;
	}
}

// ── the input bounds the request schemas used to hold ─────────────────────

/** The caller's `Idempotency-Key`, or the route's own stable fallback, so a
 *  header-less double-submit dedupes on the guarded flip rather than inserting
 *  twice. Ported verbatim per command — the fallback strings are behaviour. */
function fallbackKey(key: string, fallback: string): string {
	return key.length > 0 ? key : fallback;
}

/**
 * The caller's filter as a domain `OrderListFilter`.
 *
 * AN EMPTY VALUE IS AN ABSENT AXIS, not an empty one — the HTTP client omits a
 * zero-length `search`/`from`/`to` and an empty `states` array from its query
 * string entirely, so honouring one here would filter on a value the other
 * transport never sends.
 */
function toDomainFilter(filter: OrdersListFilter): OrderListFilter {
	const out: OrderListFilter = {};
	if (filter.states !== undefined && filter.states.length > 0) {
		out.states = filter.states.map((s) => requireOrderState("states", s));
	}
	if (filter.from !== undefined && filter.from.length > 0) {
		out.from = requireInstant("from", filter.from, "ceil");
	}
	if (filter.to !== undefined && filter.to.length > 0)
		out.to = requireInstant("to", filter.to, "ceil");
	// Trimmed ONCE, here, so every arm — id, buyer, sku — sees the same text.
	const search = filter.search?.trim();
	if (search !== undefined && search.length > 0) {
		out.search = requireBoundedText("search", search, 1, 200);
	}
	return out;
}

/** Exactly the shared `orderStateEnum`, read off the ONE state machine so a new
 *  state cannot be accepted here without appearing there. */
function requireOrderState(field: string, value: string): OrderState {
	if (!Object.hasOwn(ORDER_STATE_MACHINE, value)) {
		throw new CommerceInputError(field, "must be a known order state");
	}
	return value as OrderState;
}

/** The outcomes an OPERATOR may choose. `restocked` is Otta's own, written when a
 *  cancellation's stuck restock lands (ADR-0026), so it is not offered here. */
const RECONCILIATION_OUTCOMES: readonly string[] = [
	"refunded",
	"fulfilled",
	"written_off",
] satisfies readonly ReconciliationOutcome[];

function requireReconciliationOutcome(value: string): ReconciliationOutcome {
	if (!RECONCILIATION_OUTCOMES.includes(value)) {
		throw new CommerceInputError("outcome", "must be a known reconciliation outcome");
	}
	return value as ReconciliationOutcome;
}

const CANCELLATION_REASONS = [
	"customer_request",
	"fraud_suspected",
	"out_of_stock",
	"pricing_error",
	"other",
] as const satisfies readonly CancellationReason[];

function requireCancellationReason(value: string): CancellationReason {
	if (!CANCELLATION_REASONS.includes(value as CancellationReason)) {
		throw new CommerceInputError("reason", "must be a known cancellation reason");
	}
	return value as CancellationReason;
}

/** `recordFulfillmentBody`'s tracking-URL bound: at most 2000 characters and an
 *  http(s) URL with no whitespace. */
function requireTrackingUrl(value: string): string {
	requireBoundedText("trackingUrl", value, 0, 2000);
	if (value.length > 0 && !/^https?:\/\/\S+$/i.test(value)) {
		throw new CommerceInputError("trackingUrl", "must be an http(s) URL");
	}
	return value;
}

/** `refundOrderBody`'s amount bound: a positive integer minor amount within the
 *  schema's sanity ceiling. Never a float, never a bare zero. */
function requireRefundAmount(value: number): number {
	if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_REFUND_AMOUNT_CENTS) {
		throw new CommerceInputError("amountCents", "must be a positive integer minor amount");
	}
	return value;
}

/**
 * RE-VALIDATE the decoded filter before trusting it — the token is
 * operator-round-tripped input like any other. `null` ⇒ refuse.
 *
 * AN UNKNOWN AXIS IS A REFUSAL HERE, AND A STRIP ON THE WIRE — the same
 * divergence `InProcessAdminProductsClient` records, for the same reason. The
 * service's `orderListFilterSchema` is non-strict, so a token carrying an axis it
 * does not know silently loses it and the page comes back under a predicate that
 * is not the one the token claimed. Refusing costs a `cursorRejected` page one —
 * visible, flagged, recoverable. So this side stays narrower ON PURPOSE; the only
 * way to reach it at all is a hand-made or edited token.
 */
function revalidateFilter(f: Record<string, unknown>): OrderListFilter | null {
	const out: OrderListFilter = {};
	for (const key of Object.keys(f)) {
		if (!ORDER_FILTER_AXES.includes(key as (typeof ORDER_FILTER_AXES)[number])) return null;
	}
	if (f["states"] !== undefined) {
		const states = f["states"];
		if (!Array.isArray(states)) return null;
		const parsed: OrderState[] = [];
		for (const s of states as unknown[]) {
			if (typeof s !== "string" || !Object.hasOwn(ORDER_STATE_MACHINE, s)) return null;
			parsed.push(s as OrderState);
		}
		if (parsed.length > 0) out.states = parsed;
	}
	for (const bound of ["from", "to"] as const) {
		const value = f[bound];
		if (value === undefined) continue;
		const instant = utcInstant(value, "ceil");
		if (instant === null) return null;
		out[bound] = instant;
	}
	if (f["search"] !== undefined) {
		const search = f["search"];
		if (!isCursorSearch(search)) return null;
		out.search = search;
	}
	return out;
}

const ORDER_FILTER_AXES = [
	"states",
	"from",
	"to",
	"search",
] as const satisfies readonly (keyof OrderListFilter)[];

/** Dates are already canonical at the boundary. The states axis is a set,
 * so order and repeats must not invalidate a cursor. */
function canonicalFilter({ states, from, to, search }: OrderListFilter): string {
	return JSON.stringify({ states: states && [...new Set(states)].toSorted(), from, to, search });
}
