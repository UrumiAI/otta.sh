/** `cartExpiryScanCases` on **D1**, the dialect Otta ships on. */
import { CART_LAYOUT } from "../cart-collections.js";
import { cartExpiryScanCases } from "../cart-expiry-scan-cases.js";
import { useD1Storage } from "./describe-d1.js";

cartExpiryScanCases(useD1Storage(CART_LAYOUT));
