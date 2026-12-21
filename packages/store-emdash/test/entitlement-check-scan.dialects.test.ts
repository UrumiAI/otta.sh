/**
 * The entitlement check's fallback scan (#789), on every dialect.
 *
 * With no usable pointer, `check` queries the scope's own grants (`orderId`, or
 * `buyerRefLower`) and tests the sku and the state in code, a page at a time. These
 * cases pin the two edges of that: a match that only appears past the first page is
 * still found (and re-pointed), and the scan is capped by `maxMatchPages`, raising
 * the typed {@link ScanPageLimitError} rather than answering `false` from a partial
 * read.
 */
import { orderId, sku } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import {
	collectionOf,
	ENTITLEMENT_LOOKUPS_COLLECTION,
	ENTITLEMENTS_COLLECTION,
	entitlementLookupId,
	isScanPageLimitError,
	type EntitlementDoc,
	type EntitlementLookupDoc,
} from "../src/index.js";
import { describeEachDialect } from "./describe-each-dialect.js";
import { MISC_LAYOUT } from "./misc-collections.js";
import { makeMiscHarness } from "./misc-harness.js";

const BUYER = "Page.Two@Example.com";
const BUYER_LOWER = "page.two@example.com";
/** One more than a page: the host clamps a page at 100. */
const FILLER = 110;

function grant(over: Partial<EntitlementDoc>): EntitlementDoc {
	return {
		entitlementId: "ent",
		orderId: "ord-1",
		productId: null,
		sku: "DIG-1",
		buyerRef: BUYER,
		buyerRefLower: BUYER_LOWER,
		state: "active",
		source: "order_paid",
		grantedAt: "2026-07-10T00:00:00.000Z",
		...over,
	};
}

describeEachDialect("entitlement check fallback scan", (ctx) => {
	const bound = ctx.useStorage(MISC_LAYOUT);

	/**
	 * `FILLER` grants on the buyer that do NOT authorize `DIG-1` (revoked ones, and
	 * active ones of another sku), keyed so they sort before `z-target`.
	 */
	async function seedFiller(): Promise<void> {
		const grants = collectionOf<EntitlementDoc>(bound.storage, ENTITLEMENTS_COLLECTION);
		for (let i = 0; i < FILLER; i++) {
			const key = `a-${String(i).padStart(3, "0")}`;
			await grants.put(
				key,
				grant(
					i % 2 === 0
						? { entitlementId: key, state: "revoked" }
						: { entitlementId: key, sku: "OTHER" },
				),
			);
		}
	}

	test("an active match past the first page of the buyer's grants is found and re-pointed", async () => {
		const h = makeMiscHarness(bound.storage);
		await seedFiller();
		const grants = collectionOf<EntitlementDoc>(bound.storage, ENTITLEMENTS_COLLECTION);
		await grants.put("z-target", grant({ entitlementId: "target" }));

		expect(
			await h.entitlementStore.check({ buyerRef: BUYER, sku: sku("DIG-1") }, { repair: true }),
		).toBe(true);
		const lookups = collectionOf<EntitlementLookupDoc>(
			bound.storage,
			ENTITLEMENT_LOOKUPS_COLLECTION,
		);
		const pointer = await lookups.get(entitlementLookupId("buyer", BUYER_LOWER, sku("DIG-1")));
		expect(pointer?.grantKey).toBe("z-target");
		// No grant of this sku at all: every page is read, and the answer is no.
		expect(await h.entitlementStore.check({ buyerRef: BUYER, sku: sku("DIG-2") })).toBe(false);
		// The order scope narrows to the order's grants, the buyer checked in code.
		expect(
			await h.entitlementStore.check({
				orderId: orderId("ord-1"),
				buyerRef: BUYER,
				sku: sku("DIG-1"),
			}),
		).toBe(true);
		expect(
			await h.entitlementStore.check({
				orderId: orderId("ord-1"),
				buyerRef: "someone.else@example.com",
				sku: sku("DIG-1"),
			}),
		).toBe(false);
	});

	test("past maxMatchPages the scan raises ScanPageLimitError rather than answer from a partial read", async () => {
		const h = makeMiscHarness(bound.storage, { maxMatchPages: 1 });
		await seedFiller();
		const failure = await h.entitlementStore.check({ buyerRef: BUYER, sku: sku("DIG-1") }).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(isScanPageLimitError(failure), `not a ScanPageLimitError: ${String(failure)}`).toBe(
			true,
		);
		expect((failure as { budgetOption: string }).budgetOption).toBe("maxMatchPages");
	});
});
