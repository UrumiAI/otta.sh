/**
 * The next value of a row's `updatedAt` edit watermark (issue #707).
 *
 * `updatedAt` is the optimistic compare-and-set token a guarded edit passes
 * back, compared as ISO-8601 text at millisecond resolution. A plain
 * `clock.now()` stamp lets two writes that land in the same millisecond — or a
 * clock that steps backwards — leave the token unchanged, so a second writer
 * still holding the first token passes the stale check and overwrites the first.
 *
 * So a write that moves the watermark moves it STRICTLY forward: `now` when it
 * is later than the stored stamp, else the stored stamp plus one millisecond.
 * The token then still reads as a time, only ever a millisecond or so ahead of
 * the clock under a burst of writes.
 *
 * A stored stamp that does not read as a time (absent, empty, hand-edited) is
 * treated as no stamp at all, so the write repairs it with `now` exactly as it
 * did before this rule — it never makes the row unwritable.
 */
export function nextWatermark(prior: Date | null, now: Date): Date {
	const priorMs = prior === null ? Number.NaN : prior.getTime();
	if (Number.isNaN(priorMs) || now.getTime() > priorMs) return now;
	return new Date(priorMs + 1);
}

/** {@link nextWatermark} over the ISO-8601 text a document stores. */
export function nextWatermarkIso(prior: string | null | undefined, now: Date): string {
	return nextWatermark(
		prior === null || prior === undefined ? null : new Date(prior),
		now,
	).toISOString();
}
