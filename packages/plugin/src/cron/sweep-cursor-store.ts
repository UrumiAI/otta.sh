import type { KvAccess } from "../types.js";
import { isSweepQueryCeilingError } from "./tick-budget.js";

/** `ctx.kv` keys. Namespaced, because kv is shared with settings and display prefs. */
export const CURSOR_KEY_PREFIX = "cron:sweep:cursor:";

/** Where an advancing scan keeps its place between ticks. Its own module so a leg
 *  module (`product-reconcile.ts`) can name it without importing `sweeps.ts`. */
export interface SweepCursorStore {
	/** The stored bookmark, or `null` when there is none. REJECTS when it could not be
	 *  read: "none stored" and "unknown" must never look the same to a leg. */
	read(name: string): Promise<string | null>;
	/** Save a bookmark read earlier in the tick. Never rejects for a failed save.
	 *  `false`: it was not saved (a store that answers nothing always saves). */
	write(name: string, value: string): Promise<boolean | void>;
}

/** A bookmark that could not be read. Its leg fails, and waits for its cadence. */
export class BookmarkReadError extends Error {
	override readonly name = "BookmarkReadError";

	constructor(bookmark: string, cause: unknown) {
		super(
			`could not read the cron bookmark ${bookmark}: ` +
				(cause instanceof Error ? cause.message : String(cause)),
			{ cause },
		);
	}
}

/** What this tick knows of one stored bookmark. */
interface Snapshot {
	/** The stored value as it is, readable or not; `undefined` when absent. */
	readonly raw: unknown;
	/** The host's revision; `null` when absent (a save then only creates). */
	readonly revision: string | null;
}

/** One way to reach `ctx.kv`: `save` answers the new revision, or `null` when the
 *  bookmark is no longer at the snapshot's. */
interface BookmarkAccess {
	load(key: string): Promise<Snapshot>;
	save(key: string, over: Snapshot, value: string): Promise<{ revision: string | null } | null>;
}

let warnedUnprotected = false;

/** The host's conditional pair, or — when either half is missing — plain `get`/`set`
 *  for BOTH: a revision read with one and ignored by the other protects nothing. */
function bookmarkAccess(kv: KvAccess): BookmarkAccess {
	if (typeof kv.getVersioned === "function" && typeof kv.compareAndSet === "function") {
		return {
			async load(key) {
				const found = await kv.getVersioned!(key);
				return found === null
					? { raw: undefined, revision: null }
					: { raw: found.value, revision: found.revision };
			},
			async save(key, over, value) {
				const saved = await kv.compareAndSet!(key, over.revision, value);
				return saved.applied ? { revision: saved.revision } : null;
			},
		};
	}
	if (!warnedUnprotected) {
		warnedUnprotected = true;
		console.warn(
			"[otta] cron sweep: this host's kv has no conditional writes, so overlapping ticks" +
				" are not protected: a late one can overwrite a newer bookmark (EmDash 1.5.0 has them)",
		);
	}
	return {
		async load(key) {
			return { raw: (await kv.get<unknown>(key)) ?? undefined, revision: null };
		},
		async save(key, _over, value) {
			await kv.set(key, value);
			return { revision: null };
		},
	};
}

/**
 * The default cursor store: `ctx.kv`, which is ungated and plugin-scoped. One per tick.
 *
 * A SAVE LANDS ONLY ON THE BOOKMARK THIS TICK READ. Ticks can overlap (the host's
 * timeout abandons a tick, it does not cancel it), and with a plain `set` the slower
 * one put its older bookmark back over the newer: a scan stepped back, a daily count
 * went down, a cadence stamp was undone. So each read keeps the host's revision, and a
 * save is a compare-and-set at it. The loser's bookmark is dropped with one warning and
 * never retried: the winner's stands, and re-reading rows is a guarded no-op.
 *
 * AN UNREADABLE BOOKMARK IS NOT "NO BOOKMARK". Taken for that, it made every scan due,
 * restarted a daily allowance, and let the next save erase what was stored. A failed
 * read rejects, and nothing is saved under that name for the rest of the tick.
 *
 * A FAILED SAVE NEVER FAILS ITS LEG. The leg's work is done and must be reported;
 * losing its bookmark costs a repeat of work that is idempotent by construction.
 * Whether it committed is unknown, so nothing more is saved over it this tick, unless
 * the leg reads it again (the second pass does).
 */
export function kvCursors(kv: KvAccess): SweepCursorStore {
	const access = bookmarkAccess(kv);
	/** By name: what was last read or saved, or that saving is off (already logged). */
	const known = new Map<string, Snapshot | "off">();
	return {
		async read(name) {
			known.set(name, "off");
			let snapshot: Snapshot;
			try {
				snapshot = await access.load(`${CURSOR_KEY_PREFIX}${name}`);
			} catch (err) {
				// The tick's own refusal, not a storage failure: its leg stopped short.
				if (isSweepQueryCeilingError(err)) throw err;
				console.error(`[otta] cron sweep cursor read failed (${name}):`, err);
				throw new BookmarkReadError(name, err);
			}
			known.set(name, snapshot);
			return typeof snapshot.raw === "string" && snapshot.raw !== "" ? snapshot.raw : null;
		},
		async write(name, value) {
			const over = known.get(name);
			if (over === "off") return false;
			if (over === undefined) {
				console.error(`[otta] cron sweep cursor not saved (${name}): this tick never read it`);
				return false;
			}
			if (over.raw === value) return true;
			known.set(name, "off");
			try {
				const saved = await access.save(`${CURSOR_KEY_PREFIX}${name}`, over, value);
				if (saved === null) {
					console.warn(
						`[otta] cron sweep cursor not saved (${name}): another tick saved it first, and its place stands`,
					);
					return false;
				}
				known.set(name, { raw: value, revision: saved.revision });
				return true;
			} catch (err) {
				console.error(`[otta] cron sweep cursor write failed (${name}):`, err);
				return false;
			}
		},
	};
}
