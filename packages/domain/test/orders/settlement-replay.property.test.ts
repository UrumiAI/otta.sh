import { cents, idempotencyKey, orderId, productId, settleOrder, sku } from "@urumi.ai/otta-domain";
import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { makeOrderHarness, USD } from "./fake-harness.js";

const deliveries = [
	{ providerRef: "winner", correctAmount: true, currency: "USD" },
	{ providerRef: "other", correctAmount: true, currency: "USD" },
	{ providerRef: "winner", correctAmount: false, currency: "USD" },
	{ providerRef: "other", correctAmount: false, currency: "USD" },
	{ providerRef: "wrong-currency", correctAmount: true, currency: "EUR" },
] as const;

test("verified captures respect the recorded winner and replay each event's ledger effects once", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 2, max: 100_000 }),
			fc.boolean(),
			fc.array(fc.integer({ min: 0, max: deliveries.length - 1 }), { maxLength: 18 }),
			async (total, reordered, tail) => {
				const h = makeOrderHarness();
				const id = orderId("captured");
				const lineSku = sku("digital");
				await h.orderStore.createFromCart({
					orderId: id,
					cartId: null,
					currency: USD,
					idempotencyKey: idempotencyKey("checkout"),
					holdExpiresAt: "2026-07-10T00:15:00.000Z",
					buyerRef: "buyer@example.com",
					paymentMethod: "stripe",
					lines: [
						{
							productId: productId("product"),
							sku: lineSku,
							title: "Download",
							unitPrice: cents(total),
							currency: USD,
							quantity: 1,
							fulfillmentKind: "digital",
							reservationId: null,
						},
					],
					totals: { subtotal: cents(total), total: cents(total), currency: USD },
				});
				// Stop the winner after the flip, either before the delivery or while it is trying to flip.
				if (reordered) {
					const markPaid = h.orderStore.markPaid.bind(h.orderStore);
					vi.spyOn(h.orderStore, "markPaid").mockImplementationOnce(async () => {
						expect(await markPaid(id, "winner")).toBe(true);
						return false;
					});
				} else {
					expect(await h.orderStore.markPaid(id, "winner")).toBe(true);
				}
				expect(h.orderStore.payments(id)).toEqual([]);

				const captures = new Set<string>();
				const seen = new Set<number>();
				let anomalyCount = 0;
				let flagged = false;
				let granted = false;
				const prefix = reordered ? [1, 1, 2, 4, 0] : [2, 0, 3, 1, 4];

				for (const index of [...prefix, ...tail]) {
					const { providerRef, correctAmount, currency } = deliveries[index]!;
					const matchesPrice = correctAmount && currency === "USD";
					const unfamiliar = providerRef !== "winner" && !captures.has(providerRef);
					if (!seen.has(index) && (unfamiliar || !matchesPrice)) anomalyCount++;
					if (unfamiliar) flagged = true;
					if (!unfamiliar && matchesPrice) granted = true;
					if (matchesPrice) captures.add(providerRef);
					seen.add(index);

					const result = await settleOrder(
						h.settleDeps,
						h.stripeGw,
						h.stripeGw.webhook({
							orderId: id,
							dedupeKey: `event-${index}`,
							providerRef,
							amount: correctAmount ? total : total - 1,
							currency,
							outcome: "succeeded",
						}),
					);
					expect(result).toMatchObject({ ok: true, noop: true });
					expect(result.ok && result.order?.state).toBe("paid");
					expect(result.ok && result.order?.paidProviderRef).toBe("winner");
					expect(Boolean(result.ok && result.order?.reconciliationFlag)).toBe(flagged);
					expect(
						h.orderStore.payments(id).map((payment) => ({
							providerRef: payment.providerRef,
							amount: payment.amount,
							currency: payment.currency,
						})),
					).toEqual(
						[...captures].map((ref) => ({ providerRef: ref, amount: total, currency: USD })),
					);
					expect(h.paymentEventStore.anomalies().map(({ kind }) => kind)).toEqual(
						Array.from({ length: anomalyCount }, () => "PAID_AMOUNT_MISMATCH"),
					);
					expect(h.entitlementStore.all().map((entitlement) => entitlement.sku)).toEqual(
						granted ? [lineSku] : [],
					);
				}
			},
		),
		{ seed: 0x54354035, numRuns: 80 },
	);
});
