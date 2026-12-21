import { sameKeyCheckoutContract } from "@urumi.ai/otta-domain/testing";
import { makeOrderHarness } from "./fake-harness.js";

// The same-key checkout spec (issue #649) against the in-memory fakes — the first
// adapter family to pass it, before the document store on sqlite, Postgres and D1.
sameKeyCheckoutContract(async () => makeOrderHarness(), { dialect: "fake" });
