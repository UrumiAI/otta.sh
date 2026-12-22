/** `tax-rates-for-class-cases.ts` on **D1** (#744) — only the storage binding differs. */
import { RULES_LAYOUT } from "../rules-collections.js";
import { taxRatesForClassCases } from "../tax-rates-for-class-cases.js";
import { useD1Storage } from "./describe-d1.js";

taxRatesForClassCases(useD1Storage(RULES_LAYOUT));
