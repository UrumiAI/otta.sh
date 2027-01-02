/**
 * The domain's `recordReturnContract` against `EmdashOrderStore` and
 * `EmdashInventoryStore`, on both Node dialects (issue #826).
 */
import { recordReturnContract } from "@urumi.ai/otta-domain/testing";
import { describeEachDialect } from "./describe-each-dialect.js";
import { ORDER_LAYOUT } from "./order-collections.js";
import { makeOrderHarness } from "./order-harness.js";

describeEachDialect("EmdashOrderStore returns", (ctx) => {
	const bound = ctx.useStorage(ORDER_LAYOUT);
	recordReturnContract(
		() => {
			const h = makeOrderHarness(bound.storage, { countingIds: true });
			return {
				orderStore: h.store,
				inventoryStore: h.inventory,
				clock: h.clock,
			};
		},
		{ dialect: ctx.dialect },
	);
});
