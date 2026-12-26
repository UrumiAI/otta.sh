/** `interruptedHoldRecoveryCases` on each Node dialect; D1 runs them in `test/d1/`. */
import { CART_LAYOUT } from "./cart-collections.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { interruptedHoldRecoveryCases } from "./interrupted-hold-recovery-cases.js";

describeEachDialect("interrupted hold recovery", (ctx) => {
	interruptedHoldRecoveryCases(ctx.useStorage(CART_LAYOUT));
});
