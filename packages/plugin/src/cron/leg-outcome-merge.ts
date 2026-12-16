/** The `quiet` / `incomplete` flags a sweep leg's outcome may carry. */
export interface LegGoFlags {
	readonly incomplete?: boolean;
	readonly quiet?: boolean;
}

/**
 * Whether a leg run twice in one tick (the work-conserving second pass) stays
 * `quiet` once its two outcomes are merged. Quiet only while neither go was news:
 * a go that stopped for another reason (incomplete but not quiet) is news, and the
 * merged outcome must keep reporting it. A second pass only follows an incomplete,
 * budget-stopped first run, so in practice "quiet" here means both goes were quiet.
 */
export const mergedStaysQuiet = (first: LegGoFlags, second: LegGoFlags): boolean =>
	second.quiet === true && !(first.incomplete === true && first.quiet !== true);
