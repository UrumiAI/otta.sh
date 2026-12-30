/** `variantSyncClaimsCases` on each Node dialect; D1 runs them in `test/d1/`. */
import { describeEachDialect } from "./describe-each-dialect.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";
import { variantSyncClaimsCases } from "./variant-sync-claims-cases.js";

describeEachDialect("bulk variant sync claims", (ctx) => {
	variantSyncClaimsCases(ctx.useStorage(PRODUCT_COMMERCE_LAYOUT));
});
