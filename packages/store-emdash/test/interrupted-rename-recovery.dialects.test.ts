/** `interruptedRenameRecoveryCases` on each Node dialect; D1 runs them in `test/d1/`. */
import { describeEachDialect } from "./describe-each-dialect.js";
import { interruptedRenameRecoveryCases } from "./interrupted-rename-recovery-cases.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";

describeEachDialect("interrupted rename recovery", (ctx) => {
	interruptedRenameRecoveryCases(ctx.useStorage(PRODUCT_COMMERCE_LAYOUT));
});
