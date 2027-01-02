/**
 * The domain's `recordReturnContract` against D1 (issue #826).
 */
import { recordReturnContract } from "@urumi.ai/otta-domain/testing";
import { ORDER_LAYOUT } from "../order-collections.js";
import { makeOrderHarness } from "../order-harness.js";
import { useD1Storage } from "./describe-d1.js";

const bound = useD1Storage(ORDER_LAYOUT);

recordReturnContract(
	() => {
		const h = makeOrderHarness(bound.storage, { countingIds: true });
		return {
			orderStore: h.store,
			inventoryStore: h.inventory,
			clock: h.clock,
		};
	},
	{ dialect: "d1" },
);
