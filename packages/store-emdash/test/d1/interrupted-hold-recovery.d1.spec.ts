/** `interruptedHoldRecoveryCases` on **D1**, the dialect Otta ships on. */
import { CART_LAYOUT } from "../cart-collections.js";
import { interruptedHoldRecoveryCases } from "../interrupted-hold-recovery-cases.js";
import { useD1Storage } from "./describe-d1.js";

interruptedHoldRecoveryCases(useD1Storage(CART_LAYOUT));
