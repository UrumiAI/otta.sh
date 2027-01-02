import { cents, type Cents } from "../money/cents.js";
import { allocateCents } from "../pricing/allocate.js";
import type { Order, OrderLine } from "./model.js";
import { readOrderTaxSnapshot } from "./order-tax-snapshot.js";

/** One requested return line, identified by the order line's snapshot sku. */
export interface ReturnRefundLine {
	sku: string;
	quantity: number;
}

/**
 * The default refund for a return: each returned unit's snapshot price, minus
 * its share of the order discount, plus its share of the line tax (issue #826).
 * Shipping and shipping tax stay with the merchant. Integer minor units
 * throughout; `allocateCents` keeps partial quantities summing back to the line.
 *
 * Inclusive prices already carry tax in the unit price, so tax is not added
 * again. An order with no tax snapshot uses `totals.tax` allocated by line
 * subtotal, then by returned quantity.
 */
export function computedReturnRefundCents(
	order: Order,
	requested: readonly ReturnRefundLine[],
): Cents {
	const lines = order.lines;
	if (lines.length === 0) return cents(0);
	const subtotals = lines.map((line) => line.unitPrice * line.quantity);
	const discounts = allocateCents(order.totals.discount, subtotals);
	const snapshot = readOrderTaxSnapshot(order.totals.taxBreakdown);
	const pricesIncludeTax = snapshot !== null && snapshot.v === 1 && snapshot.pricesIncludeTax;
	const lineTaxes = lineTaxCents(order, snapshot, subtotals);

	let total = 0;
	for (const req of requested) {
		const index = lines.findIndex((line) => line.sku === req.sku);
		if (index < 0) continue;
		const line = lines[index];
		if (line === undefined) continue;
		const qty = req.quantity;
		if (!Number.isSafeInteger(qty) || qty <= 0) continue;
		const returnedGross = line.unitPrice * qty;
		const lineDiscount = discounts[index] ?? cents(0);
		const returnedDiscount = shareOf(lineDiscount, qty, line.quantity);
		const returnedNet = returnedGross - returnedDiscount;
		const returnedTax = pricesIncludeTax
			? 0
			: shareOf(lineTaxes[index] ?? cents(0), qty, line.quantity);
		total += returnedNet + returnedTax;
	}
	return cents(total);
}

/** Remaining returnable quantity per sku: ordered minus already returned. */
export function returnableQuantities(order: Order): Map<string, number> {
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

export function findOrderLineBySku(order: Order, sku: string): OrderLine | undefined {
	return order.lines.find((line) => line.sku === sku);
}

function shareOf(total: Cents, quantity: number, of: number): number {
	if (of <= 0 || quantity <= 0 || total === 0) return 0;
	if (quantity >= of) return total;
	const parts = allocateCents(total, [quantity, of - quantity]);
	return parts[0] ?? 0;
}

function lineTaxCents(
	order: Order,
	snapshot: ReturnType<typeof readOrderTaxSnapshot>,
	subtotals: number[],
): Cents[] {
	if (snapshot !== null) {
		return order.lines.map((_, index) => {
			const row = snapshot.lines.find((line) => line.lineIndex === index);
			return row === undefined ? cents(0) : row.taxCents;
		});
	}
	return allocateCents(order.totals.tax, subtotals);
}
