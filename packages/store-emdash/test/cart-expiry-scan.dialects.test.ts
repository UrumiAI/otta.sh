/** `cartExpiryScanCases` on each Node dialect; D1 runs them in `test/d1/`. */
import { CART_LAYOUT } from "./cart-collections.js";
import { cartExpiryScanCases } from "./cart-expiry-scan-cases.js";
import { describeEachDialect } from "./describe-each-dialect.js";

describeEachDialect("cart expiry scan", (ctx) => {
	cartExpiryScanCases(ctx.useStorage(CART_LAYOUT));
});
