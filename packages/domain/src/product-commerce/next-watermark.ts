import { InvalidProductFieldError } from "./errors.js";

/** A write was refused because it could not assign a valid next edit token. */
export class EditWatermarkError extends InvalidProductFieldError {
	constructor(message: string) {
		super("expectedUpdatedAt", message);
		this.name = "EditWatermarkError";
	}
}

/** Clock readings also supply dates such as createdAt and deletedAt, which
 * must sort chronologically as ISO text. Edit tokens use only equality. */
export function validateCommerceClock(now: Date): Date {
	const year = now.getUTCFullYear();
	if (!(year >= 0 && year <= 9999)) {
		throw new EditWatermarkError("Invalid commerce clock: expected a date in years 0000–9999");
	}
	return now;
}

/**
 * The next value of a row's `updatedAt` edit watermark (issue #707).
 *
 * `updatedAt` is the optimistic compare-and-set token a guarded edit passes
 * back, checked for equality as ISO-8601 text at millisecond resolution. A plain
 * `clock.now()` stamp lets two writes that land in the same millisecond — or a
 * clock that steps backwards — leave the token unchanged, so a second writer
 * still holding the first token passes the stale check and overwrites the first.
 *
 * So a write that moves the watermark moves it STRICTLY forward: `now` when it
 * is later than the stored stamp, else the stored stamp plus one millisecond.
 * A write can cross into an expanded ISO year. Chronological ordering uses
 * milliseconds, since signed ISO years do not sort chronologically as text.
 *
 * A stored stamp that does not read as a time (absent, empty, hand-edited) is
 * treated as no stamp at all, so the write repairs it with `now` exactly as it
 * did before this rule. An invalid clock or an exhausted Date range refuses
 * the write before the caller can persist an invalid or repeated token.
 */
export function nextWatermark(prior: Date | null, now: Date): Date {
	const nowMs = now.getTime();
	if (Number.isNaN(nowMs)) throw new EditWatermarkError("Invalid commerce clock");
	const priorMs = prior?.getTime() ?? Number.NaN;
	if (Number.isNaN(priorMs) || nowMs > priorMs) return now;
	const next = new Date(priorMs + 1);
	if (Number.isNaN(next.getTime())) throw new EditWatermarkError("Edit timestamp range exhausted");
	return next;
}

/** {@link nextWatermark} over the ISO-8601 text a document stores. */
export function nextWatermarkIso(prior: string | null | undefined, now: Date): string {
	return nextWatermark(
		prior === null || prior === undefined ? null : new Date(prior),
		now,
	).toISOString();
}

/** A parseable legacy stamp is returned to clients in canonical form. */
export function matchesEditWatermark(stored: string, expected: string): boolean {
	if (stored === expected) return true;
	const date = new Date(stored);
	return !Number.isNaN(date.getTime()) && date.toISOString() === expected;
}
