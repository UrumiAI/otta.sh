import {
	cents,
	type Currency,
	currency,
	idempotencyKey,
	NOOP_LOGGER,
	orderId,
	type PaymentMethod,
	refundOrder,
} from "@urumi.ai/otta-domain";
import { FakePaymentGateway, type InMemoryOrderStore } from "@urumi.ai/otta-domain/testing";
import fc from "fast-check";
import { expect, test } from "vitest";
import { makeOrderHarness, USD } from "./fake-harness.js";

async function seedCaptured(
	store: InMemoryOrderStore,
	name: string,
	total: number,
	code: Currency = USD,
	capturedOn: PaymentMethod = "stripe",
) {
	const id = orderId(name);
	await store.createFromCart({
		orderId: id,
		cartId: null,
		currency: code,
		idempotencyKey: idempotencyKey(`checkout-${name}`),
		holdExpiresAt: "2026-07-10T00:15:00.000Z",
		buyerRef: "buyer@example.com",
		paymentMethod: capturedOn,
		lines: [],
		totals: { subtotal: cents(total), total: cents(total), currency: code },
	});
	await store.markPaid(id);
	await store.recordPayment({
		orderId: id,
		gateway: capturedOn,
		providerRef: `pi_${name}`,
		amount: cents(total),
		currency: code,
		status: "succeeded",
	});
	return id;
}

test("partial refund keys retain their original content through retries and closing the order", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.integer({ min: 1, max: 10_000 }), { minLength: 2, maxLength: 7 }),
			fc.boolean(),
			fc.nat({ max: 30 }),
			async (parts, refundable, replayIndex) => {
				const { orderStore } = makeOrderHarness();
				const deps = { orderStore, logger: NOOP_LOGGER };
				const total = parts.reduce((sum, amount) => sum + amount, 0);
				const primary = await seedCaptured(orderStore, "primary", total);
				const other = await seedCaptured(orderStore, "other", total);
				const EUR = currency("EUR");
				const foreign = await seedCaptured(orderStore, "foreign", total, EUR);
				const stripe = new FakePaymentGateway({ id: "stripe", refundable });
				const commands = parts.map((amount, index) => ({
					orderId: primary,
					amount: cents(amount),
					currency: USD,
					refundedBy: "operator",
					idempotencyKey: idempotencyKey(`refund-${index}`),
				}));
				for (const [index, cmd] of commands.entries()) {
					const closed = index === commands.length - 1;
					expect(await refundOrder(deps, stripe, cmd)).toMatchObject({
						ok: true,
						recorded: true,
						duplicate: false,
						fullyRefunded: closed,
					});

					const prior = commands[replayIndex % (index + 1)]!;
					expect(await refundOrder(deps, stripe, prior)).toMatchObject({
						ok: true,
						duplicate: true,
						recorded: false,
						fullyRefunded: closed,
						refund: { amount: prior.amount, orderId: primary },
					});
					for (const conflict of [
						{ ...prior, amount: cents(prior.amount + 1) },
						{ ...prior, orderId: other },
						{ ...prior, orderId: foreign, currency: EUR },
					]) {
						expect(await refundOrder(deps, stripe, conflict)).toEqual({
							ok: false,
							reason: "IDEMPOTENCY_KEY_REUSED",
						});
					}
					const entries = commands.slice(0, index + 1);
					expect(
						(await orderStore.listRefunds(primary)).map((entry) => ({
							amount: entry.amount,
							idempotencyKey: entry.idempotencyKey,
							status: entry.status,
						})),
					).toEqual(
						entries.map((entry) => ({
							amount: entry.amount,
							idempotencyKey: entry.idempotencyKey,
							status: "recorded",
						})),
					);
					expect(await orderStore.listRefunds(other)).toEqual([]);
					expect(await orderStore.listRefunds(foreign)).toEqual([]);
					expect((await orderStore.getById(primary))?.state).toBe(closed ? "refunded" : "paid");
					expect(stripe.refundCalls.map(({ amount }) => amount)).toEqual(
						refundable ? parts.slice(0, index + 1) : [],
					);
				}
			},
		),
		{ seed: 0x15200320, numRuns: 80 },
	);
});

test("an off-step manual KWD partial can only reduce a balance captured outside the provider", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 2, max: 5000 }),
			fc.integer({ min: 1, max: 9 }),
			async (units, fraction) => {
				const { orderStore, manualGw } = makeOrderHarness();
				const deps = { orderStore, logger: NOOP_LOGGER };
				const code = currency("KWD");
				const total = 10 * units + fraction;
				const providerOrder = await seedCaptured(orderStore, "provider", total, code);
				// Orders written before the rail was removed still carry its payment method.
				const legacyMethod = "x402" as unknown as PaymentMethod;
				const externalOrder = await seedCaptured(orderStore, "external", total, code, legacyMethod);

				for (const [order, throughProvider] of [
					[providerOrder, true],
					[externalOrder, false],
				] as const) {
					const partial = {
						orderId: order,
						amount: cents(fraction),
						currency: code,
						refundedBy: "operator",
						idempotencyKey: idempotencyKey(`partial-${order}`),
					};
					const result = await refundOrder(deps, manualGw, partial);
					if (throughProvider) {
						expect(result).toEqual({ ok: false, reason: "AMOUNT_NOT_PAYMENT_INCREMENT" });
						expect(await orderStore.listRefunds(order)).toEqual([]);
					} else {
						expect(result).toMatchObject({ ok: true, recorded: true, fullyRefunded: false });
					}
					const remainder = throughProvider ? total : total - fraction;
					expect(
						await refundOrder(deps, manualGw, {
							...partial,
							amount: cents(remainder),
							idempotencyKey: idempotencyKey(`remainder-${order}`),
						}),
					).toMatchObject({ ok: true, recorded: true, fullyRefunded: true });
					expect((await orderStore.listRefunds(order)).map(({ amount }) => amount)).toEqual(
						throughProvider ? [total] : [fraction, remainder],
					);
				}
				expect(manualGw.refundCalls).toEqual([]);
			},
		),
		{ seed: 0x47900447, numRuns: 80 },
	);
});
