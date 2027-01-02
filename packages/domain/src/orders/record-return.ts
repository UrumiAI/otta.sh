import { cents, type Cents } from "../money/cents.js";
import { currencyPaymentIncrement } from "../money/currencies.js";
import { idempotencyKey as toIdempotencyKey } from "../money/ids.js";
import type { IdempotencyKey, OrderId, Sku } from "../money/ids.js";
import type { Clock } from "../ports/clock.js";
import type { Logger } from "../ports/logger.js";
import type { EntitlementStore } from "../ports/entitlement-store.js";
import {
	ReservationCommitLostError,
	ReservationNotFoundError,
	type InventoryStore,
} from "../ports/inventory-store.js";
import type { OrderStore, RefundRecord } from "../ports/order-store.js";
import type { PaymentEventStore } from "../ports/payment-event-store.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { RestockSkip } from "./cancel-order.js";
import type { Order, OrderReturn, OrderState } from "./model.js";
import {
	computedReturnRefundCents,
	findOrderLineBySku,
	returnableQuantities,
} from "./return-refund-amount.js";
import {
	computeRefundCeiling,
	refundOrder,
	sumCapturedPayments,
	sumRefunds,
	type RefundOrderFailure,
} from "./refund-order.js";

/** States a merchant may record a return from (issue #826). */
export const RETURNABLE_ORDER_STATES: ReadonlySet<OrderState> = new Set([
	"shipped",
	"delivered",
	"completed",
]);

export interface RecordReturnDeps {
	logger: Logger;
	orderStore: OrderStore;
	inventoryStore: InventoryStore;
	paymentEventStore?: PaymentEventStore;
	clock?: Clock;
	entitlementStore?: EntitlementStore;
}

export interface RecordReturnLineInput {
	sku: Sku;
	quantity: number;
	/** Units marked restock go back into available stock; others are recorded only. */
	restock: boolean;
}

export interface RecordReturnCommand {
	orderId: OrderId;
	lines: RecordReturnLineInput[];
	/**
	 * Optional refund on the same action. `"computed"` uses the returned lines'
	 * snapshot price plus tax. An explicit amount is passed through `refundOrder`.
	 * Absent ⇒ record the return (and restock) with no money movement.
	 */
	refund?: { amount: Cents | "computed" };
	reason?: string | null;
	returnedBy: string;
	idempotencyKey: IdempotencyKey;
}

export type RecordReturnFailure =
	| "ORDER_NOT_FOUND"
	| "EMPTY_RETURNED_BY"
	| "EMPTY_LINES"
	| "INVALID_QUANTITY"
	| "DUPLICATE_LINE"
	| "UNKNOWN_SKU"
	| "RESTOCK_NOT_PHYSICAL"
	| "NOT_RETURNABLE"
	| "RETURN_EXCEEDS_RETURNABLE"
	| "IDEMPOTENCY_KEY_REUSED"
	| "REFUND_FAILED"
	| "RETURN_LOST_AFTER_REFUND";

export type RecordReturnOutcome =
	| {
			ok: true;
			recorded: boolean;
			duplicate: boolean;
			order: Order;
			returned: OrderReturn;
			refund: RefundRecord | null;
			fullyRefunded: boolean;
			restockedUnits: number;
			restockSkipped: RestockSkip[];
			restockPending: boolean;
	  }
	| { ok: false; reason: RecordReturnFailure; refundFailure?: RefundOrderFailure };

/**
 * Record a merchant-side return (issue #826): which units came back, restock
 * those marked restock, and optionally refund through `refundOrder`.
 *
 * Order of the legs:
 *  1. Validate. A replay of the same key finishes any owed refund and restock.
 *  2. Record the return on the order (the commit point) while it is still
 *     shipped, delivered or completed. A full refund flips the order to
 *     `refunded`, which is not a returnable state, so the record cannot wait
 *     for the money.
 *  3. Refund through `refundOrder` when asked. A refund that fails leaves the
 *     return on file; a same-key retry finishes the refund.
 *  4. Restock through the inventory's keyed `restock`, then clear the marker.
 *
 * A restock that fails after the record is finished by a replay or the
 * hold-intent sweep.
 */
export async function recordReturn(
	deps: RecordReturnDeps,
	gateway: PaymentGateway | null,
	cmd: RecordReturnCommand,
): Promise<RecordReturnOutcome> {
	const returnedBy = cmd.returnedBy.trim();
	if (returnedBy.length === 0) return { ok: false, reason: "EMPTY_RETURNED_BY" };
	if (cmd.lines.length === 0) return { ok: false, reason: "EMPTY_LINES" };

	const existing = await deps.orderStore.getReturnByIdempotencyKey(cmd.idempotencyKey);
	if (existing !== null) {
		if (existing.orderId !== cmd.orderId) return { ok: false, reason: "IDEMPOTENCY_KEY_REUSED" };
		if (!returnMatchesCommand(existing.returned, cmd)) {
			return { ok: false, reason: "IDEMPOTENCY_KEY_REUSED" };
		}
		return replayReturn(deps, gateway, cmd, existing.returned);
	}

	const order = await deps.orderStore.getById(cmd.orderId);
	if (order === null) return { ok: false, reason: "ORDER_NOT_FOUND" };
	const validated = validateLines(order, cmd.lines);
	if (!validated.ok) return validated;
	if (!RETURNABLE_ORDER_STATES.has(order.state)) return { ok: false, reason: "NOT_RETURNABLE" };

	const reason = normalizeReason(cmd.reason);
	if (cmd.refund !== undefined) {
		const amount = await resolveRefundAmount(deps, order, cmd);
		if (amount !== null && gateway === null) {
			return { ok: false, reason: "REFUND_FAILED", refundFailure: "REFUND_NOT_SUPPORTED" };
		}
	}

	const restockLines = validated.lines.filter((line) => line.restock && line.physical);
	const stored = await deps.orderStore.recordReturn({
		orderId: cmd.orderId,
		idempotencyKey: cmd.idempotencyKey,
		lines: validated.lines.map((line) => ({
			sku: line.sku,
			quantity: line.quantity,
			restock: line.restock,
		})),
		reason,
		returnedBy,
		refund: null,
		restockPending:
			restockLines.length === 0
				? null
				: {
						idempotencyKey: cmd.idempotencyKey,
						lines: restockLines.map((line) => ({
							lineId: line.lineId,
							sku: line.sku,
							quantity: line.quantity,
						})),
					},
	});

	if (stored.outcome === "duplicate" && stored.returned !== null && stored.order !== null) {
		return replayReturn(deps, gateway, cmd, stored.returned);
	}
	if (stored.outcome !== "recorded" || stored.returned === null || stored.order === null) {
		if (stored.outcome === "exceeds_returnable") {
			return { ok: false, reason: "RETURN_EXCEEDS_RETURNABLE" };
		}
		if (stored.outcome === "not_returnable") return { ok: false, reason: "NOT_RETURNABLE" };
		if (stored.outcome === "key_reused") return { ok: false, reason: "IDEMPOTENCY_KEY_REUSED" };
		if (stored.outcome === "order_not_found") return { ok: false, reason: "ORDER_NOT_FOUND" };
		return { ok: false, reason: "NOT_RETURNABLE" };
	}

	const refunded = await issueReturnRefund(deps, gateway, cmd, stored.order, returnedBy, reason);
	if (!refunded.ok) return refunded;

	const finished = await finishReturnRestock(deps, cmd.orderId, stored.returned.idempotencyKey);
	const after = finished.order ?? refunded.order;
	const recorded =
		(after.returns ?? []).find((row) => row.idempotencyKey === cmd.idempotencyKey) ??
		stored.returned;
	return {
		ok: true,
		recorded: true,
		duplicate: false,
		order: after,
		returned: recorded,
		refund: refunded.refund,
		fullyRefunded: after.state === "refunded" || refunded.fullyRefunded,
		restockedUnits: finished.restockedUnits,
		restockSkipped: finished.restockSkipped,
		restockPending: (recorded.restockPending ?? null) !== null,
	};
}

export interface FinishReturnRestockOutcome {
	finished: boolean;
	restockedUnits: number;
	restockSkipped: RestockSkip[];
	failure: string | null;
	order: Order | null;
}

/** Finish every pending return restock on an order. Idempotent under the keys
 *  the record wrote. */
export async function finishReturnRestock(
	deps: Pick<RecordReturnDeps, "orderStore" | "inventoryStore" | "logger">,
	orderId: OrderId,
	onlyKey?: IdempotencyKey,
): Promise<FinishReturnRestockOutcome> {
	const order = await deps.orderStore.getById(orderId);
	if (order === null) {
		return { finished: false, restockedUnits: 0, restockSkipped: [], failure: null, order: null };
	}
	let restockedUnits = 0;
	const restockSkipped: RestockSkip[] = [];
	let failure: string | null = null;
	let finished = false;
	for (const recorded of order.returns ?? []) {
		const pending = recorded.restockPending ?? null;
		if (pending === null) continue;
		if (onlyKey !== undefined && pending.idempotencyKey !== onlyKey) continue;
		const moved = await restockReturnLines(
			deps.inventoryStore,
			order,
			pending.idempotencyKey,
			pending.lines,
		);
		restockedUnits += moved.restockedUnits;
		restockSkipped.push(...moved.restockSkipped);
		if (moved.error !== null) {
			failure = moved.error;
			continue;
		}
		const closed = await deps.orderStore.completeReturnRestock({
			orderId,
			idempotencyKey: pending.idempotencyKey,
			restocked: moved.restockedUnits > 0,
		});
		if (closed.completed) finished = true;
	}
	return {
		finished,
		restockedUnits,
		restockSkipped,
		failure,
		order: (await deps.orderStore.getById(orderId)) ?? order,
	};
}

async function replayReturn(
	deps: RecordReturnDeps,
	gateway: PaymentGateway | null,
	cmd: RecordReturnCommand,
	returned: OrderReturn,
): Promise<RecordReturnOutcome> {
	const orderId = cmd.orderId;
	const order = await deps.orderStore.getById(orderId);
	if (order === null) return { ok: false, reason: "ORDER_NOT_FOUND" };
	const refunded = await issueReturnRefund(
		deps,
		gateway,
		cmd,
		order,
		returned.returnedBy,
		returned.reason,
	);
	if (!refunded.ok) return refunded;
	const finished = await finishReturnRestock(deps, orderId, returned.idempotencyKey);
	const after = finished.order ?? refunded.order;
	const current =
		(after.returns ?? []).find((row) => row.idempotencyKey === returned.idempotencyKey) ?? returned;
	return {
		ok: true,
		recorded: false,
		duplicate: true,
		order: after,
		returned: current,
		refund: refunded.refund,
		fullyRefunded: after.state === "refunded",
		restockedUnits: finished.restockedUnits,
		restockSkipped: finished.restockSkipped,
		restockPending: (current.restockPending ?? null) !== null,
	};
}

async function issueReturnRefund(
	deps: RecordReturnDeps,
	gateway: PaymentGateway | null,
	cmd: RecordReturnCommand,
	order: Order,
	returnedBy: string,
	reason: string | null,
): Promise<
	| { ok: true; refund: RefundRecord | null; fullyRefunded: boolean; order: Order }
	| { ok: false; reason: RecordReturnFailure; refundFailure?: RefundOrderFailure }
> {
	if (cmd.refund === undefined) {
		return { ok: true, refund: null, fullyRefunded: order.state === "refunded", order };
	}
	const existing = (order.returns ?? []).find((row) => row.idempotencyKey === cmd.idempotencyKey);
	if (existing?.refund !== null && existing?.refund !== undefined) {
		const row =
			(await deps.orderStore.listRefunds(cmd.orderId)).find(
				(refund) => refund.id === existing.refund?.refundId,
			) ?? null;
		return {
			ok: true,
			refund: row,
			fullyRefunded: order.state === "refunded",
			order,
		};
	}
	if (gateway === null) {
		return { ok: false, reason: "REFUND_FAILED", refundFailure: "REFUND_NOT_SUPPORTED" };
	}
	const amount = await resolveRefundAmount(deps, order, cmd);
	if (amount === null) {
		return { ok: true, refund: null, fullyRefunded: order.state === "refunded", order };
	}
	const refunded = await refundOrder(
		{
			logger: deps.logger,
			orderStore: deps.orderStore,
			...(deps.paymentEventStore !== undefined
				? { paymentEventStore: deps.paymentEventStore }
				: {}),
			...(deps.clock !== undefined ? { clock: deps.clock } : {}),
			...(deps.entitlementStore !== undefined ? { entitlementStore: deps.entitlementStore } : {}),
		},
		gateway,
		{
			orderId: cmd.orderId,
			amount,
			currency: order.currency,
			reason,
			refundedBy: returnedBy,
			idempotencyKey: toIdempotencyKey(`${cmd.idempotencyKey}:refund`),
		},
	);
	if (!refunded.ok) {
		return { ok: false, reason: "REFUND_FAILED", refundFailure: refunded.reason };
	}
	await deps.orderStore.attachReturnRefund({
		orderId: cmd.orderId,
		idempotencyKey: cmd.idempotencyKey,
		refund: {
			amount: refunded.refund.amount,
			currency: refunded.refund.currency,
			refundId: refunded.refund.id,
		},
	});
	return {
		ok: true,
		refund: refunded.refund,
		fullyRefunded: refunded.fullyRefunded,
		order: refunded.order,
	};
}

function validateLines(
	order: Order,
	lines: RecordReturnLineInput[],
):
	| {
			ok: true;
			lines: Array<{
				sku: Sku;
				quantity: number;
				restock: boolean;
				lineId: string;
				physical: boolean;
			}>;
	  }
	| { ok: false; reason: RecordReturnFailure } {
	const seen = new Set<string>();
	const remaining = returnableQuantities(order);
	const out: Array<{
		sku: Sku;
		quantity: number;
		restock: boolean;
		lineId: string;
		physical: boolean;
	}> = [];
	for (const line of lines) {
		if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
			return { ok: false, reason: "INVALID_QUANTITY" };
		}
		if (seen.has(line.sku)) return { ok: false, reason: "DUPLICATE_LINE" };
		seen.add(line.sku);
		const orderLine = findOrderLineBySku(order, line.sku);
		if (orderLine === undefined) return { ok: false, reason: "UNKNOWN_SKU" };
		if (line.restock && orderLine.fulfillmentKind !== "physical") {
			return { ok: false, reason: "RESTOCK_NOT_PHYSICAL" };
		}
		const left = remaining.get(line.sku) ?? 0;
		if (line.quantity > left) return { ok: false, reason: "RETURN_EXCEEDS_RETURNABLE" };
		out.push({
			sku: line.sku,
			quantity: line.quantity,
			restock: line.restock,
			lineId: orderLine.id,
			physical: orderLine.fulfillmentKind === "physical",
		});
	}
	return { ok: true, lines: out };
}

function returnMatchesCommand(stored: OrderReturn, cmd: RecordReturnCommand): boolean {
	if (stored.lines.length !== cmd.lines.length) return false;
	const bySku = new Map(stored.lines.map((line) => [line.sku, line]));
	for (const line of cmd.lines) {
		const held = bySku.get(line.sku);
		if (held === undefined) return false;
		if (held.quantity !== line.quantity || held.restock !== line.restock) return false;
	}
	return true;
}

function normalizeReason(reason: string | null | undefined): string | null {
	const trimmed = (reason ?? "").trim();
	return trimmed.length === 0 ? null : trimmed;
}

async function resolveRefundAmount(
	deps: RecordReturnDeps,
	order: Order,
	cmd: RecordReturnCommand,
): Promise<Cents | null> {
	const requested = cmd.refund;
	if (requested === undefined) return null;
	const payments = await deps.orderStore.getCapturedPayments(cmd.orderId);
	const refunds = await deps.orderStore.listRefunds(cmd.orderId);
	const remaining =
		computeRefundCeiling(sumCapturedPayments(payments), order.totals.total) - sumRefunds(refunds);
	if (remaining <= 0) return null;
	let amount: number =
		requested.amount === "computed"
			? computedReturnRefundCents(
					order,
					cmd.lines.map((line) => ({ sku: line.sku, quantity: line.quantity })),
				)
			: requested.amount;
	if (amount <= 0) return null;
	if (requested.amount === "computed" && amount > remaining) amount = remaining;
	const increment = currencyPaymentIncrement(order.currency);
	if (increment !== undefined && amount % increment !== 0 && amount < remaining) {
		amount = amount - (amount % increment);
	}
	if (amount <= 0) return null;
	return cents(amount);
}

async function restockReturnLines(
	inventoryStore: InventoryStore,
	order: Order,
	returnKey: string,
	owed: Array<{ lineId: string; sku: Sku; quantity: number }>,
): Promise<{ restockedUnits: number; restockSkipped: RestockSkip[]; error: string | null }> {
	let restockedUnits = 0;
	const restockSkipped: RestockSkip[] = [];
	for (const item of owed) {
		const line = order.lines.find((row) => row.id === item.lineId);
		if (line !== undefined && line.reservationId !== null) {
			try {
				await inventoryStore.commit(line.reservationId);
			} catch (err) {
				if (err instanceof ReservationCommitLostError) {
					restockSkipped.push({
						sku: line.sku,
						quantity: item.quantity,
						reason: err.state === "released" ? "HOLD_RELEASED" : "HOLD_UNKNOWN",
					});
					continue;
				}
				if (err instanceof ReservationNotFoundError) {
					restockSkipped.push({ sku: line.sku, quantity: item.quantity, reason: "HOLD_UNKNOWN" });
					continue;
				}
				return { restockedUnits, restockSkipped, error: errorText(err) };
			}
		}
		try {
			const res = await inventoryStore.restock(
				item.sku,
				item.quantity,
				toIdempotencyKey(`${returnKey}:restock:${item.lineId}`),
			);
			if (res.ok) restockedUnits += item.quantity;
			else restockSkipped.push({ sku: item.sku, quantity: item.quantity, reason: "UNKNOWN_SKU" });
		} catch (err) {
			return { restockedUnits, restockSkipped, error: errorText(err) };
		}
	}
	return { restockedUnits, restockSkipped, error: null };
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
