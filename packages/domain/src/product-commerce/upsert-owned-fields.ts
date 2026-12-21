import type { Money } from "../money/cents.js";
import type { Sku } from "../money/ids.js";
import type { ProductKind } from "../ports/product-commerce-store.js";

/**
 * The row fields `ProductCommerceStore.upsert` can write — the facts about the
 * product, as opposed to the sync bookkeeping (`idempotencyKey`,
 * `contentUpdatedAt`) the same write also stamps.
 *
 * `titleRejection` is optional because a stored document from before #112 has
 * none; it reads as `null`.
 */
export interface UpsertOwnedFields {
	readonly sku: Sku | null;
	readonly price: Money | null;
	readonly title: string | null;
	readonly titleRejection?: string | null;
	readonly taxClass: string | null;
	readonly weightGrams: number | null;
	readonly lengthMm: number | null;
	readonly widthMm: number | null;
	readonly heightMm: number | null;
	readonly productKind: ProductKind;
}

function sameMoney(a: Money | null, b: Money | null): boolean {
	if (a === null || b === null) return a === b;
	return a.amount === b.amount && a.currency === b.currency;
}

/**
 * Whether an applying upsert changed anything the row owns (issue #153). One
 * function so every store moves `updatedAt` on the same rule.
 *
 * `updatedAt` is the compare-and-set watermark an open admin edit form carries,
 * so it moves only when one of these fields does. A CMS save that changes no
 * owned field (a description edit, an image swap: the sync re-sends the same
 * title) still APPLIES — its `contentUpdatedAt` and replay key are stamped, so
 * ordering and once-only replay are untouched — but it leaves the watermark
 * where it was, and the form stays saveable.
 */
export function upsertChangesOwnedFields(
	before: UpsertOwnedFields,
	after: UpsertOwnedFields,
): boolean {
	return (
		before.sku !== after.sku ||
		!sameMoney(before.price, after.price) ||
		before.title !== after.title ||
		(before.titleRejection ?? null) !== (after.titleRejection ?? null) ||
		before.taxClass !== after.taxClass ||
		before.weightGrams !== after.weightGrams ||
		before.lengthMm !== after.lengthMm ||
		before.widthMm !== after.widthMm ||
		before.heightMm !== after.heightMm ||
		before.productKind !== after.productKind
	);
}

/**
 * The variant-row fields a CMS declare (`upsertVariant`, and each declare of
 * `applyVariantSync`) can write — as opposed to the replay key and the
 * `contentUpdatedAt` ordering watermark the same write also stamps. A declare
 * writes the title; a resurrect also clears `orphanedAt` and may revalidate the
 * sku and the price away.
 *
 * `orphanedAt` is a `Date` in the fake and ISO text in the document store; both
 * compare by instant.
 */
export interface UpsertVariantOwnedFields {
	readonly title: string | null;
	readonly sku: Sku | null;
	readonly price: Money | null;
	readonly orphanedAt: Date | string | null;
}

function instantOf(at: Date | string | null): number | null {
	if (at === null) return null;
	return typeof at === "string" ? Date.parse(at) : at.getTime();
}

/**
 * Whether an applying variant declare changed anything the variant row owns
 * (issue #581, the variant grain of #153). The variant's `updatedAt` is the
 * watermark an open variant edit form carries, so it moves only when one of
 * these fields does; a content-only save still applies — key and
 * `contentUpdatedAt` stamped — but leaves the form saveable.
 */
export function upsertVariantChangesOwnedFields(
	before: UpsertVariantOwnedFields,
	after: UpsertVariantOwnedFields,
): boolean {
	return (
		before.title !== after.title ||
		before.sku !== after.sku ||
		!sameMoney(before.price, after.price) ||
		instantOf(before.orphanedAt) !== instantOf(after.orphanedAt)
	);
}
