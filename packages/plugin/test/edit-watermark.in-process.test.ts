import { describe, expect, test } from "vitest";
import { InProcessAdminProductsClient } from "../src/admin/in-process-admin-products-client.js";
import { requireEditWatermark, requireWatermark } from "../src/commerce/commerce-input.js";
import { makeInProcessCommerce } from "./helpers/in-process-commerce.js";

const boundary = "9999-12-31T23:59:59.999Z";
const expanded = "+010000-01-01T00:00:00.000Z";
const max = "+275760-09-13T00:00:00.000Z";

describe("commerce edit watermarks", () => {
	test("the transport separates canonical equality tokens from ordered CMS timestamps", () => {
		for (const value of [expanded, "-000001-12-31T23:59:59.999Z", max]) {
			expect(requireEditWatermark(value)).toBe(value);
			expect(() => requireWatermark("contentUpdatedAt", value)).toThrow();
		}
		expect(requireWatermark("contentUpdatedAt", boundary)).toBe(boundary);
		for (const value of [
			` ${boundary}`,
			"",
			"2026-02-30T00:00:00.000Z",
			"2026-01-01T24:00:00.000Z",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00.000+00:00",
			"+275760-09-13T00:00:00.001Z",
		]) {
			expect(() => requireEditWatermark(value)).toThrow();
		}
	});

	test("both in-process edit clients accept the expanded token they return and refuse an invalid clock", async () => {
		let now = new Date(boundary);
		const clock = { now: () => now };
		const h = await makeInProcessCommerce({ clock });
		try {
			const admin = new InProcessAdminProductsClient(h.ctx, { clock });
			const productId = "watermark-boundary";
			await h.client.upsertProductCommerce(productId, { title: "Boundary" }, "seed");
			await h.client.upsertProductVariant(productId, "large", {}, "seed-variant");
			const productEdit = (expectedUpdatedAt: string, key: string) =>
				admin.updateProduct(productId, { expectedUpdatedAt, weightGrams: 2 }, key);
			const variantEdit = (expectedUpdatedAt: string, key: string) =>
				h.client.updateProductVariantFields(productId, "large", {}, expectedUpdatedAt, key);
			expect(await productEdit(boundary, "first")).toEqual({ ok: true, updatedAt: expanded });
			expect(await variantEdit(boundary, "first")).toMatchObject({
				ok: true,
				variant: { updatedAt: expanded },
			});
			expect(await productEdit(boundary, "stale")).toMatchObject({ ok: false, reason: "stale" });
			expect(await variantEdit(boundary, "stale")).toMatchObject({
				ok: false,
				reason: "STALE_EDIT",
			});
			now = new Date(Number.NaN);
			expect(await productEdit(expanded, "retry")).toEqual({
				ok: false,
				reason: "invalid",
				field: "expectedUpdatedAt",
			});
			expect(await variantEdit(expanded, "retry")).toEqual({
				ok: false,
				reason: "INVALID_FIELD",
				field: "expectedUpdatedAt",
			});
			now = new Date(boundary);
			expect(await productEdit(expanded, "retry")).toEqual({
				ok: true,
				updatedAt: "+010000-01-01T00:00:00.001Z",
			});
			expect(await variantEdit(expanded, "retry")).toMatchObject({
				ok: true,
				variant: { updatedAt: "+010000-01-01T00:00:00.001Z" },
			});
		} finally {
			await h.close();
		}
	});
});
