/**
 * The domain's `sameKeyCheckoutContract` (issue #649) against the document store on
 * both Node dialects: a same-key duplicate that read no order before the first call
 * checked the cart out replays that call's order, and a call under any other key is
 * still refused `CART_CHECKED_OUT`. D1 runs the same suite from
 * `d1/order-store-contract.d1.spec.ts`.
 */
import { sameKeyCheckoutContract } from "@urumi.ai/otta-domain/testing";
import { describeEachDialect } from "./describe-each-dialect.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness } from "./order-harness.js";

describeEachDialect("same-key checkout", (ctx) => {
	const bound = ctx.useStorage(ORDER_LAYOUT);
	sameKeyCheckoutContract(async () => makeOrderHarness(bound.storage), {
		dialect: ctx.dialect,
		claimStep: true,
	});
});
