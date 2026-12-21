import { describe, expect, test } from "vitest";

import {
	cents,
	currency,
	money,
	sku,
	upsertVariantChangesOwnedFields,
	type UpsertVariantOwnedFields,
} from "../src/index.js";

// #581: the pure rule both stores call to decide whether a variant declare moves
// the edit watermark. A resurrect is the only declare that can change the sku or
// the price, and it always clears `orphanedAt` with them, so the store contract
// cannot isolate those two comparisons. They are pinned here, one row per field.
const BASE: UpsertVariantOwnedFields = {
	title: "Large",
	sku: sku("SKU-581"),
	price: money(cents(1100), currency("USD")),
	orphanedAt: null,
};

describe("upsertVariantChangesOwnedFields (#581)", () => {
	test("the same facts, re-sent as fresh objects, are no change", () => {
		expect(
			upsertVariantChangesOwnedFields(BASE, {
				title: "Large",
				sku: sku("SKU-581"),
				price: money(cents(1100), currency("USD")),
				orphanedAt: null,
			}),
		).toBe(false);
	});

	test("the same orphan instant, as a Date or as ISO text, is no change", () => {
		const at = "2026-07-10T00:00:00.000Z";
		expect(
			upsertVariantChangesOwnedFields(
				{ ...BASE, orphanedAt: at },
				{ ...BASE, orphanedAt: new Date(at) },
			),
		).toBe(false);
	});

	const CHANGES: readonly { field: string; after: Partial<UpsertVariantOwnedFields> }[] = [
		{ field: "title", after: { title: "Extra large" } },
		{ field: "title → null", after: { title: null } },
		{ field: "sku", after: { sku: sku("SKU-581-OTHER") } },
		{ field: "sku → null", after: { sku: null } },
		{ field: "price amount", after: { price: money(cents(1200), currency("USD")) } },
		{ field: "price currency", after: { price: money(cents(1100), currency("EUR")) } },
		{ field: "price → null", after: { price: null } },
		{ field: "orphanedAt", after: { orphanedAt: "2026-07-10T00:00:00.000Z" } },
	];
	for (const row of CHANGES) {
		test(`a changed ${row.field} is a change`, () => {
			expect(upsertVariantChangesOwnedFields(BASE, { ...BASE, ...row.after })).toBe(true);
		});
	}
});
