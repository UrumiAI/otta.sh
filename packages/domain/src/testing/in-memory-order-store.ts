import { assertSweepLimit } from "../sweep/batch.js";
import { cents, currency as toCurrency } from "../money/cents.js";
import { roundingEntry } from "../pricing/payment-rounding.js";
import {
	type CustomerId,
	idempotencyKey as toIdempotencyKey,
	type IdempotencyKey,
	type OrderId,
	orderId as toOrderId,
} from "../money/ids.js";
import type { Clock } from "../ports/clock.js";
import type {
	ExpiredOrder,
	OrderExpiryListOptions,
	OrderKeyPeek,
	ReleaseEmailClaimOptions,
} from "../ports/order-store.js";
import type { IdGen } from "../ports/id-gen.js";
import type {
	AwaitingPaymentCursor,
	CancelOrderInput,
	CancelOrderStoreResult,
	CompleteCancellationRestockInput,
	CompleteCancellationRestockResult,
	CapturedPayment,
	ClaimEmailForOrderOptions,
	CreateOrderInput,
	CreateOrderResult,
	FinalizeRefundInput,
	FinalizeRefundStoreResult,
	OrderEvent,
	OrderListFilter,
	OrderListPage,
	OrderListResult,
	OrderStore,
	OrderSummary,
	OrderTransitionInput,
	OrderTransitionResult,
	OutboxEmail,
	OrderLedger,
	RefundRetry,
	RefundRetrySchedule,
	PaymentIntentCancelUpdate,
	PaymentIntentRecord,
	OrderNoticeInput,
	RecordFulfillmentInput,
	RecordFulfillmentStoreResult,
	RecordPaymentInput,
	RecordPaymentIntentInput,
	RecordRefundInput,
	RecordRefundStoreResult,
	RefundRecord,
	RefundStatus,
	ReconciliationFlagGuard,
	ResolveReconciliationInput,
	ResolveReconciliationStoreResult,
	MarkPaidOptions,
	RecordReturnInput,
	RecordReturnStoreResult,
	CompleteReturnRestockInput,
	CompleteReturnRestockResult,
	AttachReturnRefundInput,
} from "../ports/order-store.js";
import type {
	CancellationRestockPending,
	OrderCancellation,
	Order,
	OrderAddress,
	OrderLine,
	OrderNotice,
	OrderReturn,
	OrderState,
	OrderTotals,
	PaymentMethod,
} from "../orders/model.js";

/** Test-only seed shape for the admin-list contract — a direct order row (no
 *  cart/reservation flow), so a case can pin an EXACT `createdAt`/`state`/
 *  `buyerRef`/`total` per row (MOD-5: distinct clocks for ordering, identical
 *  clocks for the tie-break). Mirrors the columns `KyselyOrderStore.listOrders`
 *  reads, so the fake and the SQL agree byte-for-byte. */
export interface SeedOrderSummaryRow {
	id: string;
	state: OrderState;
	currency: string;
	buyerRef: string;
	customerId?: string | null;
	paymentMethod?: PaymentMethod | null;
	createdAt: string;
	totalCents: number;
	reconciliationFlag?: string | null;
}
import {
	OFFLINE_UNPAID_STATES,
	emailTemplateForState,
	isLegalOrderTransition,
} from "../orders/state-machine.js";
import { orderNumberIdPrefix } from "../orders/order-number.js";

/** Descending code-unit string comparison (`>` first) — the SAME plain code-unit
 *  ordering the keyset predicate + from/to filters use, so the admin-list fake is
 *  internally consistent (never `localeCompare`). */
function codeUnitDesc(a: string, b: string): number {
	return a > b ? -1 : a < b ? 1 : 0;
}

interface StoredOrder {
	order: Order;
	/** ADR-0044: the network key an offline order was placed under. */
	offlineClientKey?: string;
}

interface StoredPayment {
	orderId: string;
	gateway: PaymentMethod;
	providerRef: string;
	amount: number;
	currency: string;
	status: string;
}

type OutboxStatus = "pending" | "sending" | "sent" | "skipped" | "failed";

interface StoredOutbox {
	id: string;
	orderId: string;
	toState: OrderState;
	status: OutboxStatus;
	attempts: number;
	timeouts: number;
	failureReason: string | null;
	leaseUntil: string | null;
	sentAt: string | null;
	/** When the row was completed as skipped (no recipient); null otherwise. */
	skippedAt: string | null;
	createdAt: string;
	/** Non-null on a NOTICE row (`enqueueNotice`); null on a state row. */
	notice: OrderNoticeInput | null;
}

/**
 * IO-free `OrderStore` fake — the first adapter to pass `orderStoreContract`.
 * Models the real adapter: an `idempotency_key`-guarded create (replay returns
 * the existing order, no re-snapshot), immutable `order_items`, a 1:1
 * `order_totals`, and guarded state flips. Deterministic and synchronous so the
 * contract's replay / snapshot-immutability / illegal-transition cases run here
 * first.
 */
export class InMemoryOrderStore implements OrderStore {
	#idGen: IdGen;
	#clock: Clock;
	#orders = new Map<string, StoredOrder>();
	#byKey = new Map<string, string>();
	#payments: StoredPayment[] = [];
	/** Payment intents per order, in recording order (`recordPaymentIntent`). */
	#intents = new Map<string, PaymentIntentRecord[]>();
	/** Scheduled late-payment refund retries, per order then per refund key. */
	#refundRetries = new Map<string, Map<string, RefundRetrySchedule>>();
	/** Append-only refunds ledger — the fake analogue of the `refunds` table
	 *  (ADR-0008). */
	#refunds: RefundRecord[] = [];
	/** Return idempotency key → the order that holds the return (issue #826). */
	#returnKeys = new Map<string, string>();
	#outbox: StoredOutbox[] = [];
	/** Append-only state-change audit — the fake analogue of `order_events`,
	 *  appended IN the same synchronous step as each guarded flip (mirrors the
	 *  Kysely adapter writing the event inside the flip transaction). */
	#events: OrderEvent[] = [];

	constructor(options: { idGen: IdGen; clock: Clock }) {
		this.#idGen = options.idGen;
		this.#clock = options.clock;
	}

	async createFromCart(input: CreateOrderInput): Promise<CreateOrderResult> {
		const existingId = this.#byKey.get(input.idempotencyKey);
		if (existingId !== undefined) {
			return { created: false, order: this.#clone(this.#orders.get(existingId)!.order) };
		}

		const now = this.#clock.now().toISOString();
		const orderId = input.orderId;
		const lines: OrderLine[] = input.lines.map((l) => ({
			id: this.#idGen.newId(),
			orderId,
			productId: l.productId,
			sku: l.sku,
			title: l.title,
			unitPrice: l.unitPrice,
			currency: l.currency,
			quantity: l.quantity,
			fulfillmentKind: l.fulfillmentKind,
			reservationId: l.reservationId,
		}));
		const totals: OrderTotals = {
			orderId,
			currency: input.totals.currency,
			subtotal: input.totals.subtotal,
			discount: input.totals.discount ?? cents(0),
			shipping: input.totals.shipping ?? cents(0),
			tax: input.totals.tax ?? cents(0),
			total: input.totals.total,
			...roundingEntry("rounding", input.totals.rounding),
			appliedCouponCode: input.totals.appliedCouponCode ?? null,
			shippingMethodSnapshot: input.totals.shippingMethodSnapshot ?? null,
			taxBreakdown: input.totals.taxBreakdown ?? null,
		};
		const order: Order = {
			id: orderId,
			cartId: input.cartId,
			currency: input.currency,
			state: "pending",
			idempotencyKey: input.idempotencyKey,
			holdExpiresAt: input.holdExpiresAt,
			paymentMethod: input.paymentMethod,
			buyerRef: input.buyerRef,
			customerId: input.customerId ?? null,
			createdAt: now,
			updatedAt: now,
			lines,
			totals,
			// ADR-0009: freeze the submitted ship-to snapshot (a COPY — never a live
			// pointer to the profile book), or null when none was captured.
			shippingAddress: cloneAddress(input.shippingAddress ?? null),
			...(input.buyerAddressRequired !== undefined
				? { buyerAddressRequired: input.buyerAddressRequired }
				: {}),
			reconciliationFlag: null,
			reconciliationResolution: null,
			fulfillment: null,
			cancellation: null,
		};
		this.#orders.set(orderId, {
			order,
			...(input.offlineClientKey !== undefined ? { offlineClientKey: input.offlineClientKey } : {}),
		});
		this.#byKey.set(input.idempotencyKey, orderId);
		return { created: true, order: this.#clone(order) };
	}

	async getById(orderId: OrderId): Promise<Order | null> {
		const stored = this.#orders.get(orderId);
		return stored === undefined ? null : this.#clone(stored.order);
	}

	async getByIdempotencyKey(key: IdempotencyKey): Promise<Order | null> {
		return this.#byKeyOrNull(key);
	}

	/** No claim step here, so a key is either minted or unknown. Read directly, not
	 *  through `getByIdempotencyKey`, so the two stay separate reads to a spec that
	 *  instruments one of them. */
	async peekByIdempotencyKey(key: IdempotencyKey): Promise<OrderKeyPeek | null> {
		const order = this.#byKeyOrNull(key);
		return order === null ? null : { state: "minted", order };
	}

	#byKeyOrNull(key: IdempotencyKey): Order | null {
		const orderId = this.#byKey.get(key);
		if (orderId === undefined) return null;
		const stored = this.#orders.get(orderId);
		return stored === undefined ? null : this.#clone(stored.order);
	}

	async markPaid(
		orderId: OrderId,
		providerRef?: string,
		options: MarkPaidOptions = {},
	): Promise<boolean> {
		const from = options.fromState ?? "pending";
		const to = options.toState ?? "paid";
		if (!this.#guardedFlip(orderId, from, to, true, options.actor ?? null)) return false;
		// The winning payment rides the won flip, as the real adapter's single write
		// does (#543); a lost flip records nothing.
		const stored = this.#orders.get(orderId);
		if (stored !== undefined && providerRef !== undefined) {
			stored.order.paidProviderRef = providerRef;
		}
		return true;
	}

	async expire(orderId: OrderId, now: string): Promise<boolean> {
		const stored = this.#orders.get(orderId);
		if (stored === undefined) return false;
		if (stored.order.state !== "pending") return false;
		if (stored.order.holdExpiresAt > now) return false; // not yet due (re-checked)
		stored.order.state = "expired";
		stored.order.updatedAt = this.#clock.now().toISOString();
		// Same-"transaction" outbox enqueue + state-change audit as the real adapter.
		this.#appendEvent(orderId, "pending", "expired", null);
		this.#enqueue(orderId, "expired");
		return true;
	}

	/** The fake's flip records no release intent, so the caller releases the holds. */
	async expireWithOrder(orderId: OrderId, now: string): Promise<ExpiredOrder | null> {
		if (!(await this.expire(orderId, now))) return null;
		const stored = this.#orders.get(orderId);
		if (stored === undefined) return null;
		return { order: this.#clone(stored.order), holdsReleased: false };
	}

	async listExpirable(now: string, options: OrderExpiryListOptions = {}): Promise<OrderId[]> {
		assertSweepLimit(options.limit);
		const candidates = [...this.#orders.values()]
			.filter((stored) => stored.order.state === "pending" && stored.order.holdExpiresAt <= now)
			.toSorted((a, b) => (a.order.holdExpiresAt < b.order.holdExpiresAt ? -1 : 1));
		assertSweepLimit(options.scanLimit);
		const out: OrderId[] = [];
		let scanned = 0;
		for (const stored of candidates) {
			if (options.limit !== undefined && out.length >= options.limit) break;
			if (options.scanLimit !== undefined && scanned >= options.scanLimit) break;
			scanned++;
			if (options.excludeIntentDue === true && this.#hasIntentDue(stored.order.id, now)) continue;
			out.push(stored.order.id);
		}
		return out;
	}

	/** A payment intent due for withdrawal and not yet withdrawn (see the port). */
	#hasIntentDue(orderId: OrderId, now: string): boolean {
		return (this.#intents.get(orderId) ?? []).some(
			(intent) =>
				intent.cancelOutcome === null && intent.cancelDueAt !== null && intent.cancelDueAt <= now,
		);
	}

	async recordPayment(input: RecordPaymentInput): Promise<void> {
		if (this.#payments.some((p) => p.providerRef === input.providerRef)) return; // idempotent
		this.#payments.push({
			orderId: input.orderId,
			gateway: input.gateway,
			providerRef: input.providerRef,
			amount: input.amount,
			currency: input.currency,
			status: input.status,
		});
	}

	async recordPaymentIntent(input: RecordPaymentIntentInput): Promise<void> {
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) throw new Error(`recordPaymentIntent: no order ${input.orderId}`);
		const list = this.#intents.get(input.orderId) ?? [];
		if (list.some((i) => i.intentId === input.intentId)) return; // idempotent
		const paid = stored.order.state !== "pending";
		list.push({
			gateway: input.gateway,
			intentId: input.intentId,
			recordedAt: this.#clock.now().toISOString(),
			// Due at the hold — unless the order already left `pending` paid-ish, which
			// the real adapter mirrors: only a pending order's intent can still be paid.
			cancelDueAt: paid ? null : stored.order.holdExpiresAt,
			cancelAttempts: 0,
			cancelOutcome: paid ? "not_needed" : null,
			...(input.customerRef !== undefined ? { customerRef: input.customerRef } : {}),
		});
		this.#intents.set(input.orderId, list);
	}

	async listPaymentIntents(orderId: OrderId): Promise<PaymentIntentRecord[]> {
		return (this.#intents.get(orderId) ?? []).map((i) => ({ ...i }));
	}

	async listIntentCancelsDue(now: string, limit: number): Promise<OrderId[]> {
		const due: [string, string][] = [];
		for (const [id, list] of this.#intents) {
			let earliest: string | null = null;
			for (const i of list) {
				if (i.cancelOutcome !== null || i.cancelDueAt === null) continue;
				if (earliest === null || i.cancelDueAt < earliest) earliest = i.cancelDueAt;
			}
			if (earliest !== null && earliest <= now) due.push([id, earliest]);
		}
		return due
			.toSorted((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
			.slice(0, limit)
			.map(([id]) => toOrderId(id));
	}

	async updatePaymentIntentCancel(
		orderId: OrderId,
		intentId: string,
		update: PaymentIntentCancelUpdate,
	): Promise<void> {
		const intent = this.#intents.get(orderId)?.find((i) => i.intentId === intentId);
		if (intent === undefined) return;
		intent.cancelDueAt = update.cancelDueAt;
		intent.cancelAttempts = update.cancelAttempts;
		intent.cancelOutcome = update.cancelOutcome;
	}

	async readOrderLedger(orderId: OrderId): Promise<OrderLedger | null> {
		const order = await this.getById(orderId);
		if (order === null) return null;
		return {
			order,
			events: await this.listEventsForOrder(orderId),
			payments: await this.getCapturedPayments(orderId),
			refunds: await this.listRefunds(orderId),
			refundRetries: this.#retriesOf(orderId),
			paymentIntents: await this.listPaymentIntents(orderId),
		};
	}

	#retriesOf(orderId: string): RefundRetry[] {
		return [...(this.#refundRetries.get(orderId) ?? new Map<string, RefundRetrySchedule>())]
			.toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
			.map(([key, r]) => ({ idempotencyKey: toIdempotencyKey(key), ...r }));
	}

	async scheduleRefundRetry(
		orderId: OrderId,
		idempotencyKey: IdempotencyKey,
		retry: RefundRetrySchedule | null,
	): Promise<void> {
		if (!this.#orders.has(orderId)) return;
		const perOrder = this.#refundRetries.get(orderId) ?? new Map<string, RefundRetrySchedule>();
		if (retry === null) perOrder.delete(idempotencyKey);
		else perOrder.set(idempotencyKey, { ...retry });
		if (perOrder.size === 0) this.#refundRetries.delete(orderId);
		else this.#refundRetries.set(orderId, perOrder);
	}

	async listRefundRetriesStale(cutoff: string, limit: number): Promise<OrderId[]> {
		const stale: [string, string][] = [];
		for (const [id, perOrder] of this.#refundRetries) {
			let oldest: string | null = null;
			for (const r of perOrder.values()) if (oldest === null || r.since < oldest) oldest = r.since;
			if (oldest !== null && oldest <= cutoff) stale.push([id, oldest]);
		}
		return stale
			.toSorted((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
			.slice(0, limit)
			.map(([id]) => toOrderId(id));
	}

	async listRefundRetriesDue(now: string, limit: number): Promise<OrderId[]> {
		const due: [string, string][] = [];
		for (const [id, perOrder] of this.#refundRetries) {
			let earliest: string | null = null;
			for (const r of perOrder.values()) if (earliest === null || r.at < earliest) earliest = r.at;
			if (earliest !== null && earliest <= now) due.push([id, earliest]);
		}
		return due
			.toSorted((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
			.slice(0, limit)
			.map(([id]) => toOrderId(id));
	}

	// -- Refunds ledger (ADR-0008) --------------------------------------------

	async getCapturedPayments(orderId: OrderId): Promise<CapturedPayment[]> {
		return this.#payments
			.filter((p) => p.orderId === orderId)
			.map((p) => ({
				gateway: p.gateway,
				providerRef: p.providerRef,
				amount: cents(p.amount),
				currency: toCurrency(p.currency),
				status: p.status,
			}));
	}

	async listRefunds(orderId: OrderId): Promise<RefundRecord[]> {
		return this.#refunds.filter((r) => r.orderId === orderId).map((r) => ({ ...r }));
	}

	async getRefundByIdempotencyKey(key: IdempotencyKey): Promise<RefundRecord | null> {
		const found = this.#refunds.find((r) => r.idempotencyKey === key);
		return found === undefined ? null : { ...found };
	}

	async recordRefund(input: RecordRefundInput): Promise<RecordRefundStoreResult> {
		// The MANUAL/record-only one-shot (ADR-0008): reserve + finalize collapsed —
		// insert a FINALIZED ('recorded') row and drive the full-refund flip when the
		// finalized Σ reaches the ceiling. The gateway path uses reserveRefund →
		// gateway → finalizeRefund instead.
		return this.#insertRefundRow(input, { status: "recorded", driveFlip: true });
	}

	async reserveRefund(input: RecordRefundInput): Promise<RecordRefundStoreResult> {
		// RESERVE the ledger slot BEFORE any gateway call (ADR-0008): the SAME atomic
		// arbitration as recordRefund but the row lands 'reserved' and NEVER drives
		// the → refunded flip. A rejected reservation never reaches the provider.
		return this.#insertRefundRow(input, { status: "reserved", driveFlip: false });
	}

	/** Shared dedupe/arbitrate/insert body for {@link recordRefund} (finalized
	 *  one-shot) and {@link reserveRefund} (held slot). The real adapter's row lock +
	 *  ceiling guard collapse to a straight-line check here; ceiling arbitrates the
	 *  ACTIVE (non-'voided') Σ, the flip counts the FINALIZED ('recorded') Σ. */
	#insertRefundRow(
		input: RecordRefundInput,
		opts: { status: Extract<RefundStatus, "recorded" | "reserved">; driveFlip: boolean },
	): RecordRefundStoreResult {
		const stored = this.#orders.get(input.orderId);
		const capturedTotal = cents(
			this.#payments
				.filter((p) => p.orderId === input.orderId && p.status === "succeeded")
				.reduce((sum, p) => sum + p.amount, 0),
		);
		if (stored === undefined) {
			return {
				outcome: "order_not_found",
				refund: null,
				fullyRefunded: false,
				capturedTotal,
				frozenTotal: cents(0),
				order: null,
			};
		}
		const frozenTotal = stored.order.totals.total;
		// Dedupe on the idempotency key — a replay records nothing.
		const existing = this.#refunds.find((r) => r.idempotencyKey === input.idempotencyKey);
		if (existing !== undefined) {
			return {
				outcome: "duplicate",
				refund: { ...existing },
				fullyRefunded: stored.order.state === "refunded",
				capturedTotal,
				frozenTotal,
				order: this.#clone(stored.order),
			};
		}
		const ceiling = Math.min(capturedTotal, frozenTotal);
		// ACTIVE Σ — every non-'voided' row (finalized + held reservations) consumes
		// ceiling capacity; a voided row released its slot.
		const activePrior = this.#refunds
			.filter((r) => r.orderId === input.orderId && r.status !== "voided")
			.reduce((sum, r) => sum + r.amount, 0);
		if (activePrior + input.amount > ceiling) {
			return {
				outcome: "exceeds_ceiling",
				refund: null,
				fullyRefunded: false,
				capturedTotal,
				frozenTotal,
				order: this.#clone(stored.order),
			};
		}
		const now = this.#clock.now().toISOString();
		const refund: RefundRecord = {
			id: this.#idGen.newId(),
			orderId: input.orderId,
			amount: input.amount,
			currency: input.currency,
			kind: input.kind,
			gateway: input.gateway,
			refundRef: input.refundRef,
			reason: input.reason,
			refundedBy: input.refundedBy,
			status: opts.status,
			idempotencyKey: input.idempotencyKey,
			createdAt: now,
			purpose: input.purpose ?? "refund",
			...(input.restock !== undefined ? { restock: input.restock } : {}),
		};
		this.#refunds.push(refund);
		let fullyRefunded = false;
		// FULL refund (finalized Σ reached the ceiling) → drive → refunded atomically
		// with the ledger row (actor = the refunder). Finalized path only — a held
		// reservation never flips; the finalized prior counts 'recorded' rows.
		// Only an admin refund in its own right flips: a cancellation closes its order
		// itself, and a late payment's order is already terminal.
		if (opts.driveFlip && (refund.purpose ?? "refund") === "refund") {
			const finalizedTotal = this.#refunds
				.filter((r) => r.orderId === input.orderId && r.status === "recorded")
				.reduce((sum, r) => sum + r.amount, 0);
			if (finalizedTotal === ceiling && isLegalOrderTransition(stored.order.state, "refunded")) {
				const fromState = stored.order.state;
				stored.order.state = "refunded";
				stored.order.updatedAt = now;
				this.#appendEvent(input.orderId, fromState, "refunded", input.refundedBy);
				if (emailTemplateForState("refunded") !== null) this.#enqueue(input.orderId, "refunded");
				fullyRefunded = true;
			}
		}
		// The refund email (QA T1-6), in the same step: a finalized admin refund that
		// left money captured announces itself; a full one is announced by the
		// refunded email; a cancellation's or a late payment's by its own.
		if (refund.status === "recorded" && announcesItself(refund) && !fullyRefunded) {
			this.#appendNotice(input.orderId, stored.order.state, refundNotice(refund));
		}
		return {
			outcome: "recorded",
			refund: { ...refund },
			fullyRefunded,
			capturedTotal,
			frozenTotal,
			order: this.#clone(stored.order),
		};
	}

	async finalizeRefund(input: FinalizeRefundInput): Promise<FinalizeRefundStoreResult> {
		// FINALIZE a reserved refund after the gateway confirmed issuance (ADR-0008):
		// stamp refundRef, flip `reserved|unverified → recorded`, and — when the
		// FINALIZED Σ reaches the ceiling — drive → refunded. Never loses arbitration
		// (the reservation already holds the capacity). STATUS-GUARDED: only a
		// reserved/unverified row is settled — a voided/recorded row is never
		// clobbered. A key already `recorded` with the SAME refundRef (a concurrent
		// same-key caller finalized first) is the BENIGN duplicate; anything else is
		// found:false — the loud residual.
		const row = this.#refunds.find(
			(r) =>
				r.idempotencyKey === input.idempotencyKey &&
				(r.status === "reserved" || r.status === "unverified"),
		);
		if (row === undefined) {
			const existing = this.#refunds.find((r) => r.idempotencyKey === input.idempotencyKey);
			if (
				existing !== undefined &&
				existing.status === "recorded" &&
				existing.refundRef === input.refundRef
			) {
				const dupOrder = this.#orders.get(existing.orderId);
				return {
					found: true,
					alreadyFinalized: true,
					refund: { ...existing },
					fullyRefunded: dupOrder?.order.state === "refunded",
					order: dupOrder === undefined ? null : this.#clone(dupOrder.order),
				};
			}
			return {
				found: false,
				alreadyFinalized: false,
				refund: null,
				fullyRefunded: false,
				order: null,
			};
		}
		const stored = this.#orders.get(row.orderId);
		const now = this.#clock.now().toISOString();
		row.status = "recorded";
		row.refundRef = input.refundRef;
		if (input.resolvedBy !== undefined) row.resolvedBy = input.resolvedBy;
		let fullyRefunded = false;
		if (stored !== undefined) {
			stored.order.updatedAt = now;
			const capturedTotal = cents(
				this.#payments
					.filter((p) => p.orderId === row.orderId && p.status === "succeeded")
					.reduce((sum, p) => sum + p.amount, 0),
			);
			const ceiling = Math.min(capturedTotal, stored.order.totals.total);
			const finalizedTotal = this.#refunds
				.filter((r) => r.orderId === row.orderId && r.status === "recorded")
				.reduce((sum, r) => sum + r.amount, 0);
			if (
				(row.purpose ?? "refund") === "refund" &&
				finalizedTotal === ceiling &&
				isLegalOrderTransition(stored.order.state, "refunded")
			) {
				const fromState = stored.order.state;
				stored.order.state = "refunded";
				this.#appendEvent(row.orderId, fromState, "refunded", row.refundedBy);
				if (emailTemplateForState("refunded") !== null) this.#enqueue(row.orderId, "refunded");
				fullyRefunded = true;
			}
			if (announcesItself(row) && !fullyRefunded) {
				this.#appendNotice(row.orderId, stored.order.state, refundNotice(row));
			}
		}
		return {
			found: true,
			alreadyFinalized: false,
			refund: { ...row },
			fullyRefunded,
			order: stored === undefined ? null : this.#clone(stored.order),
		};
	}

	async voidRefund(idempotencyKey: IdempotencyKey): Promise<boolean> {
		// Guarded `reserved → voided` (ADR-0008): capacity RELEASED, row kept as an
		// audit record. False ⇒ no reserved row under the key.
		const row = this.#refunds.find(
			(r) => r.idempotencyKey === idempotencyKey && r.status === "reserved",
		);
		if (row === undefined) return false;
		row.status = "voided";
		return true;
	}

	async voidUnverifiedRefund(input: {
		idempotencyKey: IdempotencyKey;
		resolvedBy: string;
	}): Promise<boolean> {
		// Guarded `unverified → voided`: a person says the provider never issued it;
		// the capacity is released and who said so is kept on the row.
		const row = this.#refunds.find(
			(r) => r.idempotencyKey === input.idempotencyKey && r.status === "unverified",
		);
		if (row === undefined) return false;
		row.status = "voided";
		row.resolvedBy = input.resolvedBy;
		return true;
	}

	async markRefundUnverified(idempotencyKey: IdempotencyKey): Promise<boolean> {
		// Guarded `reserved → unverified` (ADR-0008): capacity stays HELD (the safe
		// direction) until a human re-checks the provider. False ⇒ no reserved row.
		const row = this.#refunds.find(
			(r) => r.idempotencyKey === idempotencyKey && r.status === "reserved",
		);
		if (row === undefined) return false;
		row.status = "unverified";
		return true;
	}

	async flagReconciliation(
		orderId: OrderId,
		detail: string,
		guard?: ReconciliationFlagGuard,
	): Promise<boolean> {
		const stored = this.#orders.get(orderId);
		if (stored === undefined) return false;
		// The guard is checked and the write applied in one synchronous step — the
		// fake's stand-in for the adapters' compare-and-set.
		if (guard !== undefined && stored.order.reconciliationFlag !== guard.expectedFlag) {
			return false;
		}
		stored.order.reconciliationFlag = detail;
		stored.order.updatedAt = this.#clock.now().toISOString();
		return true;
	}

	async resolveReconciliation(
		input: ResolveReconciliationInput,
	): Promise<ResolveReconciliationStoreResult> {
		// EQUALITY-guarded compare-and-clear (mirrors the Kysely `WHERE
		// reconciliation_flag = :expectedFlag` UPDATE, the `transition` fromState
		// precedent): only the exact reviewed flag can be cleared, so exactly one
		// caller wins AND a re-flagged order (different detail) is a 0-row miss —
		// never a blind clear. A racing loser finds the flag cleared/changed →
		// resolved:false, and NEVER overwrites the first disposition.
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { resolved: false, order: null };
		if (stored.order.reconciliationFlag !== input.expectedFlag) {
			return { resolved: false, order: this.#clone(stored.order) };
		}
		const now = this.#clock.now().toISOString();
		stored.order.reconciliationFlag = null;
		stored.order.reconciliationResolution = {
			outcome: input.outcome,
			reason: input.reason,
			resolvedBy: input.resolvedBy,
			resolvedAt: now,
		};
		stored.order.updatedAt = now;
		return { resolved: true, order: this.#clone(stored.order) };
	}

	async recordFulfillment(input: RecordFulfillmentInput): Promise<RecordFulfillmentStoreResult> {
		// Guarded compose (mirrors the Kysely #flipAndEnqueue-routed UPDATE + outbox
		// insert): the `state === input.fromState` guard is the `transition`
		// fromState precedent — the use-case passes the state it validated against
		// the state machine, so exactly one caller wins the flip and records, and an
		// order a concurrent cancel already moved is a 0-row miss (never shipped
		// behind the cancel's back). NEVER touches lines/totals.
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { recorded: false, order: null };
		if (stored.order.state !== input.fromState) {
			return { recorded: false, order: this.#clone(stored.order) };
		}
		const now = this.#clock.now().toISOString();
		const to = input.toState ?? "shipped";
		stored.order.state = to;
		// Shipping unpaid drops the network key, as `#guardedFlip` does (#678).
		delete stored.offlineClientKey;
		stored.order.fulfillment = {
			carrier: input.carrier,
			trackingNumber: input.trackingNumber,
			trackingUrl: input.trackingUrl,
			// A blank ship time defaults to the record time (the store's clock).
			shippedAt: input.shippedAt ?? now,
			recordedBy: input.recordedBy,
			recordedAt: now,
		};
		stored.order.updatedAt = now;
		// Same-"transaction" state-change audit as the real adapter — the actor is
		// the recorder (the who this domain knows for a fulfillment flip).
		this.#appendEvent(input.orderId, input.fromState, to, input.recordedBy);
		// Same-"transaction" outbox enqueue as the real adapter (§5) when the shipped
		// state has a template — the buyer's shipped email now carries this tracking.
		if (input.enqueueEmail) this.#enqueue(input.orderId, to);
		return { recorded: true, order: this.#clone(stored.order) };
	}

	async cancelOrder(input: CancelOrderInput): Promise<CancelOrderStoreResult> {
		// Guarded compose (mirrors the Kysely #flipAndEnqueue-routed UPDATE + outbox
		// insert): the `state === input.fromState` guard is the
		// `transition`/`recordFulfillment` fromState precedent — the use-case passes
		// the state it validated against the state machine, so exactly one caller
		// wins the flip and records the reason, and an order a concurrent
		// transition/recordFulfillment already moved is a 0-row miss (never
		// cancelled behind that transition's back). NEVER touches lines/totals.
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { cancelled: false, order: null };
		if (stored.order.state !== input.fromState) {
			return { cancelled: false, order: this.#clone(stored.order) };
		}
		const now = this.#clock.now().toISOString();
		stored.order.state = "cancelled";
		delete stored.offlineClientKey;
		stored.order.cancellation = {
			reason: input.reason,
			detail: input.detail,
			cancelledBy: input.cancelledBy,
			cancelledAt: now,
			refund: input.refund ?? null,
			restocked: input.restocked ?? false,
			...copyRestockPending(input.restockPending),
		};
		stored.order.updatedAt = now;
		// Same-"transaction" state-change audit as the real adapter — the actor is
		// the canceller (the who this domain knows for a cancellation flip).
		this.#appendEvent(input.orderId, input.fromState, "cancelled", input.cancelledBy);
		// Same-"transaction" outbox enqueue as the real adapter (§5) when the
		// cancelled state has a template — the buyer's cancellation email now
		// carries the reason.
		if (input.enqueueEmail) this.#enqueue(input.orderId, "cancelled");
		return { cancelled: true, order: this.#clone(stored.order) };
	}

	async completeCancellationRestock(
		input: CompleteCancellationRestockInput,
	): Promise<CompleteCancellationRestockResult> {
		// Guarded on the marker's own key, like the document store's compare-and-set:
		// a second call, or a marker recorded under another key, changes nothing.
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { completed: false, order: null };
		const cancellation = stored.order.cancellation;
		const pending = cancellation?.restockPending ?? null;
		if (
			cancellation === null ||
			pending === null ||
			pending.idempotencyKey !== input.idempotencyKey
		) {
			return { completed: false, order: this.#clone(stored.order) };
		}
		stored.order.cancellation = closeRestockPending(cancellation, input.restocked);
		stored.order.updatedAt = this.#clock.now().toISOString();
		return { completed: true, order: this.#clone(stored.order) };
	}

	async recordCancellationRestockFailure(
		orderId: OrderId,
		idempotencyKey: string,
		opts: { retryAfterMs?: number } = {},
	): Promise<number> {
		const stored = this.#orders.get(orderId);
		const cancellation = stored?.order.cancellation ?? null;
		const pending = cancellation?.restockPending ?? null;
		if (stored === undefined || cancellation === null || pending === null) return 0;
		if (pending.idempotencyKey !== idempotencyKey) return 0;
		const failures = (pending.failures ?? 0) + 1;
		const now = this.#clock.now();
		const wait = opts.retryAfterMs ?? 0;
		stored.order.cancellation = {
			...cancellation,
			restockPending: {
				...pending,
				lineIds: [...pending.lineIds],
				failures,
				...(wait > 0 ? { retryAt: new Date(now.getTime() + wait).toISOString() } : {}),
			},
		};
		stored.order.updatedAt = now.toISOString();
		return failures;
	}

	async getReturnByIdempotencyKey(
		key: IdempotencyKey,
	): Promise<{ orderId: OrderId; returned: OrderReturn } | null> {
		const orderId = this.#returnKeys.get(key);
		if (orderId === undefined) return null;
		const stored = this.#orders.get(orderId);
		const returned = stored?.order.returns?.find((row) => row.idempotencyKey === key);
		if (stored === undefined || returned === undefined) return null;
		return { orderId: stored.order.id, returned: cloneReturn(returned) };
	}

	async recordReturn(input: RecordReturnInput): Promise<RecordReturnStoreResult> {
		const held = this.#returnKeys.get(input.idempotencyKey);
		if (held !== undefined) {
			const stored = this.#orders.get(held);
			const returned = stored?.order.returns?.find(
				(row) => row.idempotencyKey === input.idempotencyKey,
			);
			if (held !== input.orderId) {
				return {
					outcome: "key_reused",
					returned: null,
					order: stored ? this.#clone(stored.order) : null,
				};
			}
			if (returned !== undefined && stored !== undefined) {
				return {
					outcome: "duplicate",
					returned: cloneReturn(returned),
					order: this.#clone(stored.order),
				};
			}
		}
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { outcome: "order_not_found", returned: null, order: null };
		const state = stored.order.state;
		if (state !== "shipped" && state !== "delivered" && state !== "completed") {
			return { outcome: "not_returnable", returned: null, order: this.#clone(stored.order) };
		}
		const remaining = remainingReturnable(stored.order);
		const lines: OrderReturn["lines"] = [];
		for (const line of input.lines) {
			const orderLine = stored.order.lines.find((row) => row.sku === line.sku);
			if (orderLine === undefined) {
				return { outcome: "exceeds_returnable", returned: null, order: this.#clone(stored.order) };
			}
			const left = remaining.get(line.sku) ?? 0;
			if (line.quantity > left) {
				return { outcome: "exceeds_returnable", returned: null, order: this.#clone(stored.order) };
			}
			remaining.set(line.sku, left - line.quantity);
			lines.push({
				lineId: orderLine.id,
				sku: line.sku,
				quantity: line.quantity,
				restock: line.restock,
			});
		}
		const now = this.#clock.now().toISOString();
		const recorded: OrderReturn = {
			id: this.#idGen.newId(),
			idempotencyKey: input.idempotencyKey,
			lines,
			reason: input.reason,
			returnedBy: input.returnedBy,
			returnedAt: now,
			refund: input.refund,
			restocked: input.restockPending === null,
			...(input.restockPending !== null ? { restockPending: input.restockPending } : {}),
		};
		stored.order.returns = [...(stored.order.returns ?? []), recorded];
		stored.order.updatedAt = now;
		this.#returnKeys.set(input.idempotencyKey, input.orderId);
		return {
			outcome: "recorded",
			returned: cloneReturn(recorded),
			order: this.#clone(stored.order),
		};
	}

	async completeReturnRestock(
		input: CompleteReturnRestockInput,
	): Promise<CompleteReturnRestockResult> {
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return { completed: false, order: null };
		const returns = stored.order.returns ?? [];
		const index = returns.findIndex(
			(row) => (row.restockPending ?? null)?.idempotencyKey === input.idempotencyKey,
		);
		if (index < 0) return { completed: false, order: this.#clone(stored.order) };
		const current = returns[index];
		if (current === undefined) return { completed: false, order: this.#clone(stored.order) };
		const { restockPending: _closed, ...rest } = current;
		const next = [...returns];
		next[index] = { ...rest, restocked: current.restocked || input.restocked };
		stored.order.returns = next;
		stored.order.updatedAt = this.#clock.now().toISOString();
		return { completed: true, order: this.#clone(stored.order) };
	}

	async attachReturnRefund(input: AttachReturnRefundInput): Promise<OrderReturn | null> {
		const stored = this.#orders.get(input.orderId);
		if (stored === undefined) return null;
		const returns = stored.order.returns ?? [];
		const index = returns.findIndex((row) => row.idempotencyKey === input.idempotencyKey);
		if (index < 0) return null;
		const current = returns[index];
		if (current === undefined) return null;
		if (current.refund !== null) return cloneReturn(current);
		const next = [...returns];
		next[index] = { ...current, refund: { ...input.refund } };
		stored.order.returns = next;
		stored.order.updatedAt = this.#clock.now().toISOString();
		return cloneReturn(next[index]!);
	}

	// -- Phase 5: state machine + outbox --------------------------------------

	async transition(input: OrderTransitionInput): Promise<OrderTransitionResult> {
		// input.idempotencyKey is intentionally unused here too (review round H4)
		// — mirrors the Kysely adapter: dedup is structural (guarded flip +
		// outbox uniqueness), the field exists for CLAUDE.md command-shape
		// consistency, not because the fake keys off it.
		const transitioned = this.#guardedFlip(
			input.orderId,
			input.fromState,
			input.toState,
			input.enqueueEmail,
			input.actor ?? null,
		);
		const order = await this.getById(input.orderId);
		return { transitioned, order };
	}

	async countOpenOfflineOrders(input: {
		buyerRef: string;
		clientKey?: string;
	}): Promise<{ byBuyer: number; byClient: number }> {
		const buyer = input.buyerRef.toLowerCase();
		let byBuyer = 0;
		let byClient = 0;
		for (const stored of this.#orders.values()) {
			if (!OFFLINE_UNPAID_STATES.has(stored.order.state)) continue;
			if (stored.order.buyerRef.toLowerCase() === buyer) byBuyer++;
			// The real adapter's predicate: the key, on an open order. Only an
			// `awaiting_payment` order keeps its key (#678), so a shipped one is out.
			if (input.clientKey !== undefined && stored.offlineClientKey === input.clientKey) {
				byClient++;
			}
		}
		return { byBuyer, byClient };
	}

	async listAwaitingPaymentBefore(
		createdBefore: string,
		limit: number,
		after?: AwaitingPaymentCursor,
	): Promise<OrderId[]> {
		assertSweepLimit(limit);
		const from: [string, string] | null =
			after === undefined ? null : [after.createdAt, after.orderId];
		return [...this.#orders.values()]
			.filter(
				(s) =>
					s.order.state === "awaiting_payment" &&
					s.order.createdAt < createdBefore &&
					(from === null || positionBefore(from, positionOf(s.order))),
			)
			.toSorted((a, b) => (positionBefore(positionOf(a.order), positionOf(b.order)) ? -1 : 1))
			.slice(0, limit)
			.map((s) => s.order.id);
	}

	async listForCustomer(customerId: CustomerId): Promise<Order[]> {
		return (
			[...this.#orders.values()]
				.filter((s) => s.order.customerId === customerId)
				// Newest first, `createdAt DESC, id DESC` — the port's order, in the same
				// code-unit comparison the admin list uses (never `localeCompare`).
				.toSorted(
					(a, b) =>
						codeUnitDesc(a.order.createdAt, b.order.createdAt) ||
						codeUnitDesc(a.order.id, b.order.id),
				)
				.map((s) => this.#clone(s.order))
		);
	}

	async listEventsForOrder(orderId: OrderId): Promise<OrderEvent[]> {
		// Insertion order IS chronological (appended on each won flip under the
		// advancing clock); scoped to the one order. Cloned so a caller can't mutate
		// the store's audit log. Mirrors the SQL `WHERE order_id=? ORDER BY at, id`.
		return this.#events.filter((e) => e.orderId === orderId).map((e) => ({ ...e }));
	}

	/** The ONE `OrderListFilter` predicate, shared by `listOrders` and
	 *  `countOrders` (mirrors the Kysely adapter's single filter builder) — a
	 *  count can never disagree with the list it captions. */
	#matchesFilter(o: Order, filter: OrderListFilter, idArm: string | undefined): boolean {
		if (
			filter.states !== undefined &&
			filter.states.length > 0 &&
			!filter.states.includes(o.state)
		) {
			return false;
		}
		if (filter.from !== undefined && o.createdAt < filter.from) return false; // inclusive lower
		if (filter.to !== undefined && o.createdAt >= filter.to) return false; // EXCLUSIVE upper
		if (filter.search !== undefined) {
			// Order-id PREFIX, buyer_ref SUBSTRING or an EXACT line sku, all sides
			// folded (port doc). The fake's stand-in for the adapter's `lower(col)
			// LIKE lower(:pattern) ESCAPE '\'`: `startsWith`/`includes` build no
			// pattern, so `%` and `_` are already ordinary characters here — exactly
			// what the SQL side buys by escaping them (the sku half is an equality,
			// so it is literal in both by construction). The fold is explicit on BOTH
			// sides, matching the SQL (whose bare-LIKE case behaviour differs between
			// pg and SQLite).
			const needle = filter.search.toLowerCase();
			// ADR-0033: only the ID arm reads a typed order number as the id prefix
			// it stands for; the buyer and sku arms match the text as typed.
			const byId = o.id.toLowerCase().startsWith(idArm ?? needle);
			const byRef = o.buyerRef.toLowerCase().includes(needle);
			// `some` over the order's OWN line snapshots — the fake's stand-in for the
			// adapter's correlated EXISTS over `order_items`, and an existence test
			// for the same reason: an order whose lines match twice is still ONE row.
			const bySku = o.lines.some((l) => l.sku.toLowerCase() === needle);
			if (!byId && !byRef && !bySku) return false;
		}
		// The customer dimension: a UNION inside the key (customer_id = :id OR
		// lower(buyer_ref) = lower(:buyerRef)), ANDed with everything above. A key
		// with neither half set constrains nothing (matches the SQL adapter).
		if (filter.customer !== undefined) {
			const { customerId, buyerRef } = filter.customer;
			if (customerId !== undefined || buyerRef !== undefined) {
				const byId = customerId !== undefined && o.customerId === customerId;
				const byRef = buyerRef !== undefined && o.buyerRef.toLowerCase() === buyerRef.toLowerCase();
				if (!byId && !byRef) return false;
			}
		}
		return true;
	}

	async countOrders(filter: OrderListFilter): Promise<number> {
		let count = 0;
		const idArm = idArmOf(filter);
		for (const s of this.#orders.values()) {
			if (this.#matchesFilter(s.order, filter, idArm)) count++;
		}
		return count;
	}

	async listOrders(filter: OrderListFilter, page: OrderListPage): Promise<OrderListResult> {
		// EXACT parity with `KyselyOrderStore.listOrders` (MOD-5): same filters
		// (via the shared `#matchesFilter` predicate), same `created_at DESC, id
		// DESC` order, same half-open `[from, to)` window, same folded id-PREFIX /
		// buyer_ref-SUBSTRING / exact-line-sku `search`, same `limit + 1` next-page
		// detection.
		const cursor = page.cursor ?? null;
		const idArm = idArmOf(filter);

		const matched = [...this.#orders.values()]
			.map((s) => s.order)
			.filter((o) => {
				if (!this.#matchesFilter(o, filter, idArm)) return false;
				// Keyset predicate: everything strictly "less than" the cursor position
				// under `created_at DESC, id DESC`.
				if (cursor !== null) {
					if (o.createdAt > cursor.createdAt) return false;
					if (o.createdAt === cursor.createdAt && o.id >= cursor.id) return false;
				}
				return true;
			})
			// Order ids and created_at are ASCII (opaque tokens / fixed-width ISO-8601),
			// so plain code-unit comparison matches the store's byte ordering. Use the
			// SAME code-unit `<`/`>` here as the keyset predicate + from/to filters above
			// (never `localeCompare`), so the fake is internally consistent. Non-C
			// Postgres collations are out of scope for the fake.
			.toSorted(
				(a, b) =>
					a.createdAt === b.createdAt
						? codeUnitDesc(a.id, b.id) // id DESC
						: codeUnitDesc(a.createdAt, b.createdAt), // created_at DESC
			);

		const window = matched.slice(0, page.limit + 1);
		const hasMore = window.length > page.limit;
		const rows = hasMore ? window.slice(0, page.limit) : window;
		const last = rows.at(-1);
		const nextCursor =
			hasMore && last !== undefined ? { createdAt: last.createdAt, id: last.id } : null;
		return { orders: rows.map((o) => this.#toSummary(o)), nextCursor };
	}

	/** TEST-ONLY: directly seed an order row for the admin-list contract with an
	 *  EXACT `createdAt`/`state`/`buyerRef`/`total`. Not part of `OrderStore`. */
	seedSummaryOrder(row: SeedOrderSummaryRow): void {
		const oid = toOrderId(row.id);
		const cur = toCurrency(row.currency);
		const order: Order = {
			id: oid,
			cartId: null,
			currency: cur,
			state: row.state,
			idempotencyKey: toIdempotencyKey(`seed-${row.id}`),
			holdExpiresAt: row.createdAt,
			paymentMethod: row.paymentMethod ?? null,
			buyerRef: row.buyerRef,
			customerId: row.customerId ?? null,
			createdAt: row.createdAt,
			updatedAt: row.createdAt,
			lines: [],
			totals: {
				orderId: oid,
				currency: cur,
				subtotal: cents(row.totalCents),
				discount: cents(0),
				shipping: cents(0),
				tax: cents(0),
				total: cents(row.totalCents),
				appliedCouponCode: null,
				shippingMethodSnapshot: null,
				taxBreakdown: null,
			},
			shippingAddress: null,
			reconciliationFlag: row.reconciliationFlag ?? null,
			reconciliationResolution: null,
			fulfillment: null,
			cancellation: null,
		};
		this.#orders.set(row.id, { order });
	}

	#toSummary(order: Order): OrderSummary {
		return {
			id: order.id,
			state: order.state,
			currency: order.currency,
			buyerRef: order.buyerRef,
			customerId: order.customerId,
			paymentMethod: order.paymentMethod,
			createdAt: order.createdAt,
			total: order.totals.total,
			reconciliationFlag: order.reconciliationFlag !== null,
		};
	}

	async linkGuestOrders(customerId: CustomerId, buyerRef: string): Promise<number> {
		// Case-insensitive on buyer_ref (review round H2): checkout stores the
		// buyer's email VERBATIM, while the login email is lower-normalized —
		// compare-side folding links a mixed-case guest checkout without rewriting
		// the Phase-4 value (which is also the exact-match entitlement claim key).
		const needle = buyerRef.toLowerCase();
		let linked = 0;
		for (const stored of this.#orders.values()) {
			if (stored.order.buyerRef.toLowerCase() === needle && stored.order.customerId === null) {
				stored.order.customerId = customerId;
				stored.order.updatedAt = this.#clock.now().toISOString();
				linked++;
			}
		}
		return linked;
	}

	async claimNextEmail(now: string, leaseUntil: string): Promise<OutboxEmail | null> {
		return this.#claimFirstDue(now, leaseUntil, () => true);
	}

	async claimNextEmailForOrder(
		orderId: OrderId,
		now: string,
		leaseUntil: string,
		options: ClaimEmailForOrderOptions = {},
	): Promise<OutboxEmail | null> {
		// The same claim, filtered to one order — the predicate is shared rather than
		// restated so the two can never disagree about what "due" means.
		return this.#claimFirstDue(
			now,
			leaseUntil,
			(r) =>
				r.orderId === orderId &&
				// Never tried: no counted attempt AND no uncounted timeout (which leaves
				// `attempts` at 0 but makes the row the cron's to retry, on its backoff).
				(options.onlyUnattempted !== true || (r.attempts === 0 && r.timeouts === 0)),
		);
	}

	async #claimFirstDue(
		now: string,
		leaseUntil: string,
		scope: (row: { orderId: string; attempts: number; timeouts: number }) => boolean,
	): Promise<OutboxEmail | null> {
		// Claimability is lease-driven: a row is claimable when it isn't sent, isn't
		// skipped, isn't failed, and has no live lease (null, or elapsed). This unifies "fresh
		// pending", "crashed 'sending' whose lease expired", and "rescheduled with a
		// retry backoff" — a rescheduled row is not re-claimed until its lease passes.
		const claimable = this.#outbox
			.filter(
				(r) =>
					scope(r) &&
					r.sentAt === null &&
					r.status !== "skipped" &&
					r.status !== "failed" &&
					(r.leaseUntil === null || r.leaseUntil <= now),
			)
			.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
		const row = claimable[0];
		if (row === undefined) return null;
		row.status = "sending";
		row.leaseUntil = leaseUntil;
		row.attempts += 1;
		return {
			id: row.id,
			orderId: row.orderId as OrderId,
			toState: row.toState,
			attempts: row.attempts,
			timeouts: row.timeouts,
			notice: row.notice === null ? null : { ...row.notice },
			createdAt: row.createdAt,
		};
	}

	async enqueueNotice(orderId: OrderId, notice: OrderNoticeInput): Promise<boolean> {
		const stored = this.#orders.get(orderId);
		if (stored === undefined) return false;
		return this.#appendNotice(orderId, stored.order.state, notice);
	}

	/** First-wins per `(orderId, kind, refundId)` — the notice analogue of the state
	 *  rows' ON CONFLICT (order_id, to_state) DO NOTHING. `true` ⇒ appended. */
	#appendNotice(orderId: string, state: OrderState, notice: OrderNoticeInput): boolean {
		if (
			this.#outbox.some(
				(r) =>
					r.orderId === orderId &&
					r.notice?.kind === notice.kind &&
					// A legacy entry (no refundId, written before refund ids existed) stands
					// for any refund of its kind, so a replay after deploy does not re-send.
					// The cost, accepted: a SECOND, distinct late-payment refund on an order that
					// holds a legacy entry is not announced — exactly the old first-wins-per-kind
					// behaviour, so no order is worse off than before refund ids existed.
					(r.notice.refundId === undefined || r.notice.refundId === notice.refundId),
			)
		) {
			return false;
		}
		this.#outbox.push({
			id: this.#idGen.newId(),
			orderId,
			toState: state,
			status: "pending",
			attempts: 0,
			timeouts: 0,
			failureReason: null,
			leaseUntil: null,
			sentAt: null,
			skippedAt: null,
			createdAt: this.#clock.now().toISOString(),
			notice: { ...notice },
		});
		return true;
	}

	async markEmailSent(id: string, now: string): Promise<void> {
		const row = this.#outbox.find((r) => r.id === id);
		if (row === undefined) return;
		row.status = "sent";
		row.sentAt = now;
	}

	async markEmailSkipped(id: string, now: string): Promise<void> {
		const row = this.#outbox.find((r) => r.id === id);
		// Only a claimed row: pending, sent, failed and skipped rows stay as they are.
		if (row === undefined || row.status !== "sending") return;
		row.status = "skipped";
		row.skippedAt = now;
		row.leaseUntil = null;
		// Not an attempt: the claim's count is taken back off.
		row.attempts = Math.max(0, row.attempts - 1);
	}

	async releaseEmailClaim(id: string, options: ReleaseEmailClaimOptions = {}): Promise<void> {
		const row = this.#outbox.find((r) => r.id === id);
		if (row === undefined || row.status !== "sending") return;
		row.status = "pending";
		// In this fake a lease IS the backoff (claimability is lease-driven).
		row.leaseUntil = options.retryAt ?? null;
		row.attempts = Math.max(0, row.attempts - 1);
		if (options.timedOut === true) row.timeouts += 1;
	}

	async rescheduleEmail(id: string, retryAt: string | null, reason?: string): Promise<void> {
		const row = this.#outbox.find((r) => r.id === id);
		if (row === undefined) return;
		if (retryAt === null) {
			row.status = "failed";
			row.failureReason = reason ?? null;
			row.leaseUntil = null;
		} else {
			row.status = "pending";
			row.leaseUntil = retryAt; // backoff — not re-claimable until retryAt
		}
	}

	// -- test surface ---------------------------------------------------------

	/** The first outbox row for an order, as stored (a copy). */
	outboxEntry(orderId: string): Readonly<StoredOutbox> | undefined {
		const row = this.#outbox.find((r) => r.orderId === orderId);
		return row === undefined ? undefined : { ...row };
	}

	/** Payments recorded (for contract assertions). */
	payments(orderId: string): StoredPayment[] {
		return this.#payments.filter((p) => p.orderId === orderId);
	}

	/** STATE-transition outbox rows for an order (for contract assertions).
	 *  Notice rows are reported by {@link noticesFor}, so a case that pins an
	 *  order's transition emails is not perturbed by a late-payment notice. */
	outboxFor(orderId: string): { toState: OrderState; status: OutboxStatus }[] {
		return this.#outbox
			.filter((r) => r.orderId === orderId && r.notice === null)
			.map((r) => ({ toState: r.toState, status: r.status }));
	}

	/** EVERY outbox row of an order, state rows and notices alike, in enqueue order —
	 *  `emailRecipientContract`'s read-back. */
	outboxRows(
		orderId: string,
	): { toState: OrderState; notice: OrderNotice | null; status: OutboxStatus; attempts: number }[] {
		return this.#outbox
			.filter((r) => r.orderId === orderId)
			.map((r) => ({
				toState: r.toState,
				notice: r.notice?.kind ?? null,
				status: r.status,
				attempts: r.attempts,
			}));
	}

	/** NOTICE outbox rows for an order (for contract assertions). */
	noticesFor(orderId: string): { notice: OrderNotice; status: OutboxStatus }[] {
		return this.#outbox.flatMap((r) =>
			r.orderId === orderId && r.notice !== null
				? [{ notice: r.notice.kind, status: r.status }]
				: [],
		);
	}

	// -- internals ------------------------------------------------------------

	#guardedFlip(
		orderId: OrderId,
		from: OrderState,
		to: OrderState,
		enqueue?: boolean,
		actor: string | null = null,
	): boolean {
		const stored = this.#orders.get(orderId);
		if (stored === undefined || stored.order.state !== from) return false;
		stored.order.state = to;
		// ADR-0044 §7: the network key lives only while the offline order is
		// `awaiting_payment` (#678) — the real adapter's `#flip` rule.
		if (to !== "awaiting_payment") delete stored.offlineClientKey;
		stored.order.updatedAt = this.#clock.now().toISOString();
		// State-change audit rides the (won) flip, exactly like the real adapter's
		// event INSERT inside the guarded UPDATE transaction — so a 0-row miss above
		// (already-flipped / lost race) writes NO event. The actor is the admin's,
		// when a `transition` carries one; markPaid has none.
		this.#appendEvent(orderId, from, to, actor);
		// A PAID order owes no intent cancels: resolve its unresolved intents in the
		// same step as the flip, exactly as the real adapter does in the same write.
		if (to === "paid") {
			for (const intent of this.#intents.get(orderId) ?? []) {
				if (intent.cancelOutcome !== null) continue;
				intent.cancelDueAt = null;
				intent.cancelOutcome = "not_needed";
			}
		}
		// markPaid passes no explicit flag → enqueue iff the target state has a
		// template (paid ⇒ yes); `transition` passes it explicitly.
		const shouldEnqueue = enqueue ?? emailTemplateForState(to) !== null;
		if (shouldEnqueue) this.#enqueue(orderId, to);
		return true;
	}

	/** Append a state-change audit row (the fake analogue of the `order_events`
	 *  INSERT). Called ONLY on a won flip, so a replay/lost race records nothing. */
	#appendEvent(orderId: string, from: OrderState, to: OrderState, actor: string | null): void {
		this.#events.push({
			id: this.#idGen.newId(),
			orderId: toOrderId(orderId),
			at: this.#clock.now().toISOString(),
			kind: "state_change",
			fromState: from,
			toState: to,
			actor,
		});
	}

	/** Outbox INSERT … ON CONFLICT(order_id, to_state) DO NOTHING (§5). */
	#enqueue(orderId: string, toState: OrderState): void {
		if (
			this.#outbox.some((r) => r.orderId === orderId && r.notice === null && r.toState === toState)
		)
			return;
		this.#outbox.push({
			id: this.#idGen.newId(),
			orderId,
			toState,
			status: "pending",
			attempts: 0,
			timeouts: 0,
			failureReason: null,
			leaseUntil: null,
			sentAt: null,
			skippedAt: null,
			createdAt: this.#clock.now().toISOString(),
			notice: null,
		});
	}

	#clone(order: Order): Order {
		return {
			...order,
			lines: order.lines.map((l) => ({ ...l })),
			totals: { ...order.totals },
			// Deep-clone the frozen ship-to so a caller can never mutate the stored
			// snapshot (mirrors the immutability the real adapter gets structurally).
			shippingAddress: cloneAddress(order.shippingAddress),
			fulfillment: order.fulfillment === null ? null : { ...order.fulfillment },
			cancellation: order.cancellation === null ? null : { ...order.cancellation },
			...(order.returns !== undefined ? { returns: order.returns.map(cloneReturn) } : {}),
		};
	}
}

function cloneReturn(recorded: OrderReturn): OrderReturn {
	return {
		...recorded,
		lines: recorded.lines.map((line) => ({ ...line })),
		refund: recorded.refund === null ? null : { ...recorded.refund },
		...(recorded.restockPending !== undefined && recorded.restockPending !== null
			? {
					restockPending: {
						...recorded.restockPending,
						lines: recorded.restockPending.lines.map((line) => ({ ...line })),
					},
				}
			: {}),
	};
}

function remainingReturnable(order: Order): Map<string, number> {
	const remaining = new Map<string, number>();
	for (const line of order.lines) {
		remaining.set(line.sku, (remaining.get(line.sku) ?? 0) + line.quantity);
	}
	for (const recorded of order.returns ?? []) {
		for (const line of recorded.lines) {
			remaining.set(line.sku, (remaining.get(line.sku) ?? 0) - line.quantity);
		}
	}
	return remaining;
}

/** Copy an {@link OrderAddress} (or pass null through) so the fake never shares a
 *  mutable reference with a caller — the snapshot must read frozen. */
function cloneAddress(address: OrderAddress | null): OrderAddress | null {
	return address === null ? null : { ...address };
}

/** Only an admin refund in its own right (`purpose: "refund"`, the default) announces
 *  itself with a refund email (ADR-0026). */
function announcesItself(refund: RefundRecord): boolean {
	return (refund.purpose ?? "refund") === "refund";
}

/** The `refund-issued` notice a refund announces itself with. */
function refundNotice(refund: RefundRecord): OrderNoticeInput {
	return {
		kind: "refund-issued",
		amount: refund.amount,
		currency: refund.currency,
		refundId: refund.id,
	};
}

/** The envelope field for a cancellation's pending restock: a private copy (never
 *  sharing an array with the caller), or NOTHING when none is owed — absent reads
 *  as "nothing owed", so a cancellation that owes no restock keeps its old shape. */
function copyRestockPending(pending: CancellationRestockPending | null | undefined): {
	restockPending?: CancellationRestockPending;
} {
	return pending === undefined || pending === null
		? {}
		: {
				restockPending: { idempotencyKey: pending.idempotencyKey, lineIds: [...pending.lineIds] },
			};
}

/** The cancellation with its pending restock closed: the marker dropped, and
 *  `restocked` set once any unit came back. */
function closeRestockPending(
	cancellation: OrderCancellation,
	restocked: boolean,
): OrderCancellation {
	const { restockPending: _closed, ...rest } = cancellation;
	return { ...rest, restocked: cancellation.restocked === true || restocked };
}

/** The ID arm's needle for a filter's search, computed once per call: the id prefix
 *  a typed order number stands for (ADR-0033), else the folded search itself. */
function idArmOf(filter: OrderListFilter): string | undefined {
	if (filter.search === undefined) return undefined;
	const needle = filter.search.toLowerCase();
	return orderNumberIdPrefix(needle) ?? needle;
}

/** An order's place in `listAwaitingPaymentBefore`'s `(createdAt, orderId)` order. */
function positionOf(order: Order): [string, string] {
	return [order.createdAt, order.id];
}

/** Whether position `a` sorts before `b` (code-unit comparison, as the port says). */
function positionBefore(a: [string, string], b: [string, string]): boolean {
	return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}
