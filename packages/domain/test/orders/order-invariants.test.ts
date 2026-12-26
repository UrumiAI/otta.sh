import {
	adminNextStates,
	legalNextStates,
	markRefundedRefusal,
	ORDER_STATE_MACHINE,
	PAYMENT_METHOD_SETTLEMENT,
	PROVIDER_REFUNDED_FLAG_PREFIX,
	unrefundedCapturedCents,
	type OrderState,
	type PaymentMethod,
} from "@urumi.ai/otta-domain";
import fc from "fast-check";
import { expect, test } from "vitest";

const states = Object.keys(ORDER_STATE_MACHINE) as OrderState[];

test("all order paths terminate, no path enters failed, and every other state is reachable", () => {
	// Exhaustive over the actual graph. Re-visiting a state on the current
	// path would permit an infinite sequence of successful state changes.
	const reached = new Set<OrderState>();
	const leaves = new Set<OrderState>();
	function walk(state: OrderState, path: OrderState[]) {
		if (path.includes(state)) throw new Error([...path, state].join(" → "));
		reached.add(state);
		const next = legalNextStates(state);
		if (next.length === 0) leaves.add(state);
		for (const to of next) walk(to, [...path, state]);
	}
	walk("pending", []);
	expect(reached).toEqual(new Set(states.filter((state) => state !== "failed")));
	expect(leaves).toEqual(new Set(["expired", "cancelled", "refunded"]));
	expect(legalNextStates("failed")).toEqual([]);
	expect(legalNextStates("pending")).toContain("expired");
});

test("admin status choices respect settlement, checkout, cancellation and refund boundaries", () => {
	const methods = Object.keys(PAYMENT_METHOD_SETTLEMENT) as PaymentMethod[];
	const offlineStates = new Set<OrderState>(["awaiting_payment", "shipped_awaiting_payment"]);
	for (const state of states) {
		for (const paymentMethod of [...methods, null, "legacy" as PaymentMethod]) {
			const cash = paymentMethod === "cod";
			for (const captured of [0, 1]) {
				for (const status of ["reserved", "unverified", "recorded", "voided"]) {
					for (const reconciliationFlag of [null, PROVIDER_REFUNDED_FLAG_PREFIX]) {
						const order = { state, paymentMethod, reconciliationFlag };
						const ledger = {
							payments: [{ status: "succeeded", amount: captured }],
							refunds: [{ status, amount: 1 }],
						};
						const blocked =
							status === "reserved" ||
							status === "unverified" ||
							(captured === 1 && status === "voided" && reconciliationFlag === null);
						const expected = legalNextStates(state).filter((to) => {
							if (to === "awaiting_payment" || to === "cancelled") return false;
							if (!cash && (to === "paid" || offlineStates.has(state) || offlineStates.has(to)))
								return false;
							return to !== "refunded" || !blocked;
						});
						expect(adminNextStates(order, ledger)).toEqual(expected);
					}
				}
			}
		}
	}
});

test("splitting a large captured balance over rows cannot hide a remaining minor unit", () => {
	// Both ledger sums can cross the number precision boundary even though
	// every amount and the difference we need to return fit exactly.
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 1000 }), (n) => {
			const max = Number.MAX_SAFE_INTEGER;
			const payments = [max, n + 1].map((amount) => ({ status: "succeeded", amount }));
			const refunds = [max, n].map((amount) => ({ status: "recorded", amount }));
			const ledger = { payments, refunds };
			expect(unrefundedCapturedCents(ledger)).toBe(1);
			expect(markRefundedRefusal({ reconciliationFlag: null }, ledger)).toBe(
				"REFUND_THROUGH_MONEY",
			);
		}),
	);
});
