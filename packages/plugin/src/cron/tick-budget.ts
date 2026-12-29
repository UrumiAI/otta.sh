/**
 * The cron tick's budget: wall time AND storage queries, shared by the legs.
 *
 * WHY TWO DIMENSIONS. The host abandons the `cron` hook after its timeout (time),
 * and Cloudflare caps one Worker invocation at 50 D1 queries and 50 subrequests
 * on Workers Free (1000 / 10,000 on Paid) — a cap the scheduled event shares with
 * the host's own executor and scheduled-publishing pass. A tick that respects the
 * first and not the second fails on Free with "too many API requests", leg by
 * leg, which is the starvation this module exists to prevent wearing a different
 * error. So every storage, kv and egress call the tick makes is COUNTED (see
 * `countingContext`), and both dimensions gate every unit of work.
 *
 * WHY RESERVE-AWARE. A check that asks only "is there time left?" admits a unit
 * that starts with 1 ms to spare and then runs for 800. So a check admits the
 * next unit only if the SLOWEST unit seen so far in this loop still fits, with
 * the trailing RESERVE (the state and cursor writes after the legs) kept back.
 * The unit is measured between consecutive checks of one loop — a fresh `gate()`
 * per loop — so a leg's one-off list read is never mistaken for a unit and does
 * not starve the loop that follows it.
 *
 * WHY PER-LEG SHARES. A leg may use at most its share of the TOTAL budget —
 * or one unit of its own work, if that is more — clipped by what is left. A share is a cap, not a reservation — an idle leg
 * leaves its share to the legs after it — but it means a hung email provider, or a
 * hold backlog, can take its share of the tick and not the whole of it.
 *
 * WHY A HARD CEILING AS WELL (QA2 M2). The checks above are cooperative: they admit
 * a unit on an ESTIMATE of its calls, and a leg whose unit is one call the tick cannot
 * see inside — a store method that loops — is not checked at all. QA caught exactly
 * that: one tick at 334 of 30 queries, a closed day's rollup heal absorbing every
 * live claim inside one `reconcile`. On Workers Free (50 per invocation) that tick
 * fails. So the counter itself REFUSES the call that would pass the budget
 * (`SweepQueryCeilingError`, thrown before the call is made): while the legs run the
 * ceiling is the budget less one call, kept for the cadence-state write after them,
 * and that write may use the last one. The legs' own checks keep their units under
 * it; the ceiling is the backstop that makes "never over the budget" true even when
 * an estimate is wrong, and the leg it stops is reported and logged by name.
 *
 * AND EVERY CALL IS ATTRIBUTED to the leg running when it was made (or to the tick's
 * own reads), so a summary and the log can say which leg spent what.
 */

export interface TickBudgetLimits {
	/** Wall-time budget for the legs, ms, measured from `startedAtMs`. */
	readonly ms: number;
	/** Storage/kv/egress calls the legs may make. */
	readonly queries: number;
	/** Time kept back for the writes after the legs. */
	readonly reserveMs: number;
	/** Calls kept back for the writes after the legs. */
	readonly reserveQueries: number;
}

/** A leg's cap, as fractions of the TOTAL budget. */
export interface LegShare {
	readonly time: number;
	readonly queries: number;
}

export const WHOLE_TICK: LegShare = { time: 1, queries: 1 };

/** Calls the ceiling keeps back while the legs run: the cadence-state write. */
const CEILING_RESERVE = 1;

/**
 * The largest commit window any leg opens (`allowCommit`): an intent withdrawal's
 * record. Kept OUT of the ceiling the units see (review of QA3 N2), so a record
 * that runs past that ceiling still lands inside the configured budget: from a budget
 * of 34 up a tick's worst case is the budget, never more. A smaller one keeps back
 * only part of it ({@link commitReserveFor}).
 */
export const MAX_COMMIT_WINDOW = 4;

/**
 * The budget at and below which the commit window is NOT kept out of the units'
 * ceiling: the Workers Free preset (30). Keeping four of its 30 calls back for a
 * window that only opens when an estimate is wrong cost a quarter of the Free
 * expiry pace in the backlog simulation; instead a Free tick's worst case is 34
 * calls, which the 20 of Workers Free's 50 the preset leaves the host absorbs
 * (DEPLOYMENT.md §5). Above it the window is kept back a call at a time
 * ({@link commitReserveFor}).
 */
export const COMMIT_WINDOW_EXEMPT_BUDGET = 30;

/**
 * How much of the commit window a budget of `queries` keeps out of the units'
 * ceiling: what it has past the exempt budget, up to the whole window. Graded, so a
 * larger budget never leaves the legs less than a smaller one: 31 to 34 all plan
 * against 30, and every call past 34 goes to the legs. What a budget does not keep
 * back may be spent past it, so the worst case is 34 calls from 30 to 34 and the
 * budget itself above that.
 */
export function commitReserveFor(queries: number): number {
	return Math.min(MAX_COMMIT_WINDOW, Math.max(0, queries - COMMIT_WINDOW_EXEMPT_BUDGET));
}

/** The calls the legs plan against at a budget of `queries`: the budget less
 *  {@link commitReserveFor}. */
export function unitQueriesFor(queries: number): number {
	return queries - commitReserveFor(queries);
}

/**
 * The call that would have passed the tick's query budget, refused BEFORE it was
 * made. Not a storage failure: the work it interrupted is a guarded unit any later
 * tick completes. `leg` is the leg that was running, or null for the tick's own reads.
 */
export class SweepQueryCeilingError extends Error {
	override readonly name = "SweepQueryCeilingError";
	readonly ceiling: number;
	readonly leg: string | null;

	constructor(ceiling: number, leg: string | null) {
		super(
			`the sweep tick reached its ceiling of ${String(ceiling)} queries` +
				(leg === null ? "" : ` in ${leg}`) +
				"; the rest runs on the next tick",
		);
		this.ceiling = ceiling;
		this.leg = leg;
	}
}

/** Structural test for {@link SweepQueryCeilingError}: it may be re-thrown or
 *  wrapped by code that does not import this module. */
export function isSweepQueryCeilingError(err: unknown): err is SweepQueryCeilingError {
	return err instanceof Error && err.name === "SweepQueryCeilingError";
}

export class TickBudget {
	readonly #clock: () => number;
	readonly #startedAtMs: number;
	#limits: TickBudgetLimits;
	#queries = 0;
	#currentLeg: string | null = null;
	#legsDone = false;
	readonly #byLeg = new Map<string, number>();
	readonly #refused = new Set<string>();
	#commitLeft = 0;
	#overrun = 0;
	/** The time spent in storage, kv and CMS calls, the queries they were charged, and
	 *  the slowest of them (see `storeQueryMs`). */
	readonly #store = { ms: 0, queries: 0, slowest: { ms: 0, queries: 0 } };

	constructor(clock: () => number, startedAtMs: number, limits: TickBudgetLimits) {
		this.#clock = clock;
		this.#startedAtMs = startedAtMs;
		this.#limits = limits;
	}

	get limits(): TickBudgetLimits {
		return this.#limits;
	}

	/**
	 * Set the query limit once it is known. The tick reads its own query budget
	 * (an operational setting) THROUGH the counted context, so that read is
	 * charged against the provisional limit the tick starts with; legs are only
	 * created after this, so none of them sees the provisional figure.
	 */
	setQueryLimit(queries: number): void {
		this.#limits = { ...this.#limits, queries };
	}

	/**
	 * Count one storage/kv/egress call, attributed to the running leg — or REFUSE it
	 * (`SweepQueryCeilingError`, before the call is made) when it would pass the
	 * ceiling. See the head comment.
	 */
	countQuery(): void {
		const ceiling = this.ceiling();
		if (this.#queries >= ceiling && this.#windowCalls() > 0) {
			// The record of an external action already taken (QA3 N2): allowed past the
			// ceiling, within the window `allowCommit` opened, and counted as overrun.
			this.#commitLeft--;
			this.#overrun++;
		} else if (this.#queries >= ceiling) {
			// Remembered per leg, so a leg that SWALLOWED the refusal (a unit loop that
			// catches each unit's failure) is still known to have stopped short.
			if (this.#currentLeg !== null) this.#refused.add(this.#currentLeg);
			throw new SweepQueryCeilingError(ceiling, this.#currentLeg);
		}
		this.#queries++;
		if (this.#currentLeg !== null) {
			this.#byLeg.set(this.#currentLeg, (this.#byLeg.get(this.#currentLeg) ?? 0) + 1);
		}
	}

	/** Make a storage, kv or CMS call charged as `queries`, and note how long it took. */
	async timeStoreCall<T>(call: () => T | Promise<T>, queries = 1): Promise<T> {
		const from = this.#clock();
		try {
			return await call();
		} finally {
			const ms = this.#clock() - from;
			this.#store.ms += ms;
			this.#store.queries += queries;
			if (ms > this.#store.slowest.ms) this.#store.slowest = { ms, queries };
		}
	}

	/**
	 * What one storage query has cost this tick, ms. NOT the elapsed time over the calls
	 * made: that charges a provider's silence to the database, so one email send hanging
	 * to its cap priced a hold release at four seconds and stopped the hold expiry for as
	 * long as the provider was down. The slowest call is left out for the same reason. A
	 * cold database's first read says little about the reads after it.
	 */
	storeQueryMs(): number {
		const { ms, queries, slowest } = this.#store;
		const rest = queries - slowest.queries;
		if (rest > 0) return (ms - slowest.ms) / rest;
		return queries > 0 ? ms / queries : 0;
	}

	/** The most calls the tick may have made so far: the budget, less the call kept
	 *  for the cadence-state write while the legs are still running. */
	ceiling(): number {
		// After the legs, the cadence-state write may use the call kept for it — moved
		// on by whatever the window spent past a small budget, so a recorded email never
		// costs the tick its state.
		if (this.#legsDone) {
			return this.#limits.queries + Math.max(0, this.#overrun - this.#commitReserve());
		}
		return this.#limits.queries - CEILING_RESERVE - this.#commitReserve();
	}

	/** The part of the commit window kept out of the units' ceiling. */
	#commitReserve(): number {
		return commitReserveFor(this.#limits.queries);
	}

	/** What the legs' own checks plan against (see {@link unitQueriesFor}). */
	unitQueries(): number {
		return unitQueriesFor(this.#limits.queries);
	}

	/** The legs are done: the trailing write may use the last call. */
	finishLegs(): void {
		this.#legsDone = true;
		this.#currentLeg = null;
	}

	/** Run `body` with every call it makes attributed to `leg`. Legs run one at a
	 *  time, so one current leg is enough. */
	async charge<T>(leg: string, body: () => Promise<T>): Promise<T> {
		const previous = this.#currentLeg;
		this.#currentLeg = leg;
		try {
			return await body();
		} finally {
			this.#currentLeg = previous;
			this.endCommit();
		}
	}

	/**
	 * THE COMMIT WINDOW (QA3 N2). A provider call has just happened — an email went
	 * out, an intent was withdrawn — and the next few calls RECORD it (mark the email
	 * sent, resolve the intent). Refusing those leaves the action unrecorded, and the
	 * next tick does it again: QA saw "Checkout expired" emails sent twice and three
	 * times, each first send in a tick stopped at the ceiling part-way through a unit.
	 * So for at most `calls` calls, until `endCommit` (the leg's next unit check, or
	 * the leg's end), the ceiling does not refuse. The legs check before the provider
	 * call that its record fits (`headroom`), so this only matters when an estimate
	 * is wrong — and then a tick overruns its budget by at most the window, which
	 * `overrunQueries` reports, rather than repeating an email.
	 */
	allowCommit(calls: number): void {
		this.#commitLeft = calls;
	}

	/** Close the commit window (see `allowCommit`). */
	endCommit(): void {
		this.#commitLeft = 0;
	}

	/** Calls the ceiling still admits this tick (outside a commit window). */
	headroom(): number {
		return Math.max(0, this.ceiling() - this.#queries);
	}

	/** Calls the open commit window still lets past the ceiling. */
	#windowCalls(): number {
		// A budget too small to keep the whole window back lets the record past it by what
		// it did not keep: a record cut short is an email sent twice (see commitReserveFor).
		if (this.#commitReserve() < MAX_COMMIT_WINDOW) return this.#commitLeft;
		// Otherwise the record stays within the budget.
		const past = Math.max(this.#queries, this.ceiling());
		return Math.min(this.#commitLeft, Math.max(0, this.#limits.queries - CEILING_RESERVE - past));
	}

	/**
	 * Refuse (`SweepQueryCeilingError`, no call made) unless the next `calls` calls would
	 * all be admitted, the open commit window included. For a step that must not be cut
	 * part-way, asked right before it: a coupon release's delete and decrement (#642).
	 */
	requireCalls(calls: number): void {
		if (this.headroom() + this.#windowCalls() < calls) {
			throw new SweepQueryCeilingError(this.ceiling(), this.#currentLeg);
		}
	}

	/** Calls made past the ceiling inside commit windows this tick. */
	overrunQueries(): number {
		return this.#overrun;
	}

	/** Whether the ceiling refused a call made by `leg` this tick — whether or not
	 *  the leg let the error reach its runner. */
	wasRefused(leg: string): boolean {
		return this.#refused.has(leg);
	}

	/** Calls attributed to `leg` this tick. */
	queriesFor(leg: string): number {
		return this.#byLeg.get(leg) ?? 0;
	}

	/** Calls made outside any leg: the setting read, the cadence state. */
	overheadQueries(): number {
		let legs = 0;
		for (const n of this.#byLeg.values()) legs += n;
		return this.#queries - legs;
	}

	elapsedMs(): number {
		return this.#clock() - this.#startedAtMs;
	}

	queriesUsed(): number {
		return this.#queries;
	}

	/** A leg's view of the budget, capped at `share` of the total from here — but
	 *  never below `floorQueries` (one unit of the leg's own work), or a small
	 *  budget would refuse a costly leg on every tick. */
	leg(share: LegShare, floorQueries = 0, reserveQueries?: number): LegBudget {
		return new LegBudget(this, share, floorQueries, reserveQueries);
	}
}

export class LegBudget {
	readonly #budget: TickBudget;
	readonly #endMs: number;
	readonly #endQueries: number;
	/** Set once any gate of this leg refused a unit: the leg stopped early. */
	stopped = false;

	readonly #reserveQueries: number;

	/** `reserveQueries`: calls kept back after this leg — by default the tick's; a
	 *  leg that writes nothing after its units needs only the cadence-state write. */
	constructor(budget: TickBudget, share: LegShare, floorQueries = 0, reserveQueries?: number) {
		this.#budget = budget;
		this.#reserveQueries = reserveQueries ?? budget.limits.reserveQueries;
		const { ms } = budget.limits;
		const queries = budget.unitQueries();
		this.#endMs = Math.min(ms, budget.elapsedMs() + share.time * ms);
		this.#endQueries = Math.min(
			queries,
			budget.queriesUsed() + Math.max(share.queries * queries, floorQueries),
		);
	}

	/**
	 * Whether the leg may START: room for its fixed entry reads (`entryQueries`, e.g.
	 * a candidate list that is bounded but not checked call by call) plus one unit
	 * of work, with the reserve kept back. A leg that could not finish even one unit
	 * is better deferred whole than started and stopped at once.
	 */
	canStart(entryQueries = 0, unitQueries = 1): boolean {
		return this.#fits(0, entryQueries + Math.max(1, unitQueries));
	}

	/** Calls the whole tick still admits (see {@link TickBudget.headroom}): what a
	 *  leg's optional trailing write checks, so it is skipped rather than refused. */
	tickHeadroom(): number {
		return this.#budget.headroom();
	}

	/** Calls this leg may still make, reserve kept back. Never negative. */
	remainingQueries(): number {
		const q = this.#budget.queriesUsed();
		const queries = this.#budget.unitQueries();
		return Math.max(0, Math.min(this.#endQueries - q, queries - this.#reserveQueries - q));
	}

	/** Time this leg may still spend, reserve kept back. Never negative. */
	remainingMs(): number {
		const t = this.#budget.elapsedMs();
		const { ms, reserveMs } = this.#budget.limits;
		return Math.max(0, Math.min(this.#endMs - t, ms - reserveMs - t));
	}

	/**
	 * A check for one loop: call it before each unit. It learns the loop's slowest
	 * unit (time and calls) from the gaps between its own calls, and admits the
	 * next unit only if one more of those still fits — or the given minimum, while
	 * no unit has been seen (the FIRST unit of a loop is otherwise free, and one
	 * hold flip is several calls). Bound, so it can be handed to a domain use-case
	 * as-is.
	 *
	 * `minUnitMs` is for a loop whose every unit waits on a provider: the time that wait
	 * needs at least. Such a loop's calls are priced at the tick's whole elapsed time per
	 * call, waits included. Any other loop's are priced at what storage costs.
	 */
	gate(minUnitMs = 0, minUnitQueries = 1): (unitHint?: number) => boolean {
		let last: { ms: number; queries: number } | undefined;
		let unitMs = 0;
		let unitQueries = Math.max(1, minUnitQueries);
		// What this leg has left when the gate is made: a unit estimated above it is
		// clamped to it, so an oversized unit (a ten-line order's completion) still
		// runs when it is the FIRST unit this gate checks — and the ceiling, not a
		// refusal on every tick forever, is what stops it part-way. Its guarded writes
		// persist, so the next attempt starts further on. A LATER check has spent part
		// of the cap already, so a clamped unit there is refused: a loop must size each
		// unit whole, before any of its calls, and start a fresh gate per run.
		const cap = Math.max(1, this.remainingQueries());
		return (unitHint?: number) => {
			const now = { ms: this.#budget.elapsedMs(), queries: this.#budget.queriesUsed() };
			if (last !== undefined) {
				unitMs = Math.max(unitMs, now.ms - last.ms);
				unitQueries = Math.max(unitQueries, now.queries - last.queries);
			}
			last = now;
			// Before a loop has timed a unit of its own, its time is estimated from its
			// CALL estimate at the tick's observed cost per call — a slow store makes a
			// fourteen-call hold flip slow, and admitting it on a zero estimate is how a
			// tick overran its budget.
			const tickMs = now.queries > 0 ? now.ms / now.queries : 0;
			const perCallMs = minUnitMs > 0 ? tickMs : this.#budget.storeQueryMs();
			// A caller that can size THIS unit (an order's outstanding holds) says so.
			const thisUnit = Math.min(cap, Math.max(unitQueries, unitHint ?? 0));
			const ok = this.#fits(Math.max(unitMs, minUnitMs, thisUnit * perCallMs), thisUnit);
			if (!ok) this.stopped = true;
			return ok;
		};
	}

	#fits(unitMs: number, unitQueries: number): boolean {
		const t = this.#budget.elapsedMs();
		const q = this.#budget.queriesUsed();
		const { ms, reserveMs } = this.#budget.limits;
		const queries = this.#budget.unitQueries();
		const reserveQueries = this.#reserveQueries;
		return (
			t + unitMs < this.#endMs &&
			t + unitMs + reserveMs < ms &&
			q + unitQueries <= this.#endQueries &&
			q + unitQueries + reserveQueries <= queries
		);
	}
}
