/** The `quiet` / `incomplete` flags a sweep leg's outcome may carry. */
export interface LegGoFlags {
	readonly incomplete?: boolean;
	readonly quiet?: boolean;
}

/**
 * Whether a leg run twice in one tick (the work-conserving second pass) stays
 * `quiet` once its two outcomes are merged. Quiet only while neither go was news:
 * a go that stopped for another reason (incomplete but not quiet) is news, and the
 * merged outcome must keep reporting it.
 */
export const mergedStaysQuiet = (first: LegGoFlags, second: LegGoFlags): boolean =>
	second.quiet === true && !(first.incomplete === true && first.quiet !== true);
