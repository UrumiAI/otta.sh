/** `interruptedRenameRecoveryCases` on **D1**, the dialect Otta ships on: every stop, one recovery each. */
import { interruptedRenameRecoveryCases } from "../interrupted-rename-recovery-cases.js";
import { PRODUCT_COMMERCE_LAYOUT } from "../product-commerce-collections.js";
import { useD1Storage } from "./describe-d1.js";

interruptedRenameRecoveryCases(useD1Storage(PRODUCT_COMMERCE_LAYOUT), { recoveryStops: "none" });
