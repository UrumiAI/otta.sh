/** `variantSyncClaimsCases` on **D1**, the dialect whose query limit they are about (#637). */
import { PRODUCT_COMMERCE_LAYOUT } from "../product-commerce-collections.js";
import { variantSyncClaimsCases } from "../variant-sync-claims-cases.js";
import { useD1Storage } from "./describe-d1.js";

variantSyncClaimsCases(useD1Storage(PRODUCT_COMMERCE_LAYOUT));
