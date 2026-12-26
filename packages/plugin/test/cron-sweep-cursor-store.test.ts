/**
 * The cron's bookmarks in `ctx.kv` are saved only over the revision the tick read, so
 * a late tick can never put an older bookmark back over a newer one.
 *
 * Over REAL `options` rows through EmDash's own `OptionsRepository`, on SQLite and on
 * Postgres (`describe-each-dialect`): Postgres is the tier where two saves truly race.
 */
import { describeEachDialect } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SweepCursorStore } from "../src/cron/index.js";
import { kvCursors } from "../src/cron/sweep-cursor-store.js";
import { savePageHint, type PageHintRead } from "../src/cron/sweeps.js";
import { SweepQueryCeilingError } from "../src/cron/tick-budget.js";
import type { KvAccess } from "../src/types.js";
import {
	BOOKMARK_PREFIX,
	bookmarkRow,
	clearBookmarks,
	optionsKv,
	type OptionsKv,
} from "./helpers/options-kv.js";

const NAME = "order-sku-index";
const HINT = `${NAME}:page`;
const key = (name: string): string => `${BOOKMARK_PREFIX}${name}`;

let warns: string[];
let errors: string[];

beforeEach(() => {
	warns = [];
	errors = [];
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warns.push(args.map(String).join(" "));
	});
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describeEachDialect("cron bookmarks in ctx.kv", (ctx) => {
	const held = ctx.useStorage({});
	let kv: OptionsKv;

	beforeEach(async () => {
		await clearBookmarks(held.db);
		kv = optionsKv(held.db);
	});

	/** A tick's own store. */
	const tick = (): SweepCursorStore => kvCursors(kv);
	const stored = async (name = NAME): Promise<unknown> => {
		const row = await bookmarkRow(held.db, name);
		return row === undefined ? undefined : JSON.parse(row.value);
	};

	describe("two ticks overlap", () => {
		test("over a stored bookmark, the first save wins; the late one and its retry change nothing", async () => {
			await kv.set(key(NAME), "start");
			const early = tick();
			const late = tick();
			expect([await early.read(NAME), await late.read(NAME)]).toEqual(["start", "start"]);

			const first = await early.write(NAME, "newer");
			const won = await bookmarkRow(held.db, NAME);
			const lost = [await late.write(NAME, "older"), await late.write(NAME, "older again")];

			expect(await stored()).toBe("newer");
			expect(await bookmarkRow(held.db, NAME)).toEqual(won);
			expect([first, ...lost]).toEqual([true, false, false]);
			expect(warns.filter((line) => line.includes(NAME))).toHaveLength(1);
			expect(errors).toEqual([]);
		});

		test("with nothing stored yet, a late create does not overwrite the bookmark another tick created", async () => {
			const early = tick();
			const late = tick();
			expect([await early.read(NAME), await late.read(NAME)]).toEqual([null, null]);

			await early.write(NAME, "newer");
			await late.write(NAME, "older");
			await late.write(NAME, "older again");

			expect(await stored()).toBe("newer");
		});

		test("a later tick reads the winner's bookmark and saves over it", async () => {
			await kv.set(key(NAME), "start");
			const [early, late] = [tick(), tick()];
			await early.read(NAME);
			await late.read(NAME);
			await early.write(NAME, "newer");
			await late.write(NAME, "older");

			// The loser itself may too, once it has read again (a second pass does).
			expect(await late.read(NAME)).toBe("newer");
			expect(await late.write(NAME, "newest")).toBe(true);
			expect(await stored()).toBe("newest");
		});

		test.runIf(ctx.canRace).each([
			["an update", "start"],
			["a create", undefined],
		])(
			"on Postgres %s really races: both saves wait on one row lock, exactly one applies",
			async (_what, seed) => {
				if (seed !== undefined) await kv.set(key(NAME), seed);
				const ticks = [tick(), tick()];
				for (const each of ticks) await each.read(NAME);
				const name = `plugin:otta:${key(NAME)}`;
				let saves: Promise<unknown>[] = [];
				// A third connection holds the row (or its key) until both saves are
				// blocked on it, so neither can finish before the other has started.
				const rollback = new Error("roll back");
				await expect(
					held.db.transaction().execute(async (trx) => {
						await trx
							.insertInto("options")
							.values({ name, value: '"held"', revision: "held" })
							.onConflict((oc) => oc.column("name").doUpdateSet({ value: '"held"' }))
							.execute();
						saves = [ticks[0]!.write(NAME, "a"), ticks[1]!.write(NAME, "b")];
						await vi.waitFor(
							async () => {
								// The catalog view is not in the host's schema type; only the
								// names are borrowed from it.
								// Asked outside the transaction, which would keep its first answer.
								const waiting = await held.db
									.selectFrom("pg_stat_activity" as "options")
									.select("pid" as "name")
									.where("wait_event_type" as "name", "=", "Lock")
									.where("query" as "name", "like", '%"options"%')
									.execute();
								expect(waiting).toHaveLength(2);
							},
							{ timeout: 10_000, interval: 20 },
						);
						throw rollback;
					}),
				).rejects.toBe(rollback);
				const applied = await Promise.all(saves);

				expect(applied.toSorted()).toEqual([false, true]);
				expect(await stored()).toBe(applied[0] === true ? "a" : "b");
			},
		);
	});

	describe("a release before this one still writes with a plain set", () => {
		test.each([
			["over a stored bookmark", "start"],
			["where none was stored", undefined],
		])(
			"its write between this tick's read and save makes the save lose, %s",
			async (_what, seed) => {
				if (seed !== undefined) await kv.set(key(NAME), seed);
				const cursors = tick();
				await cursors.read(NAME);
				await kv.set(key(NAME), "from the older release");
				await cursors.write(NAME, "late");
				expect(await stored()).toBe("from the older release");
			},
		);
	});

	describe("reads and saves", () => {
		test("keep the key and the bytes every earlier release used, and write nothing to the document store", async () => {
			const cursors = tick();
			await cursors.read(NAME);
			await cursors.write(NAME, "2026-09-20T11:49:59.999Z#order-1");
			expect((await bookmarkRow(held.db, NAME))?.value).toBe('"2026-09-20T11:49:59.999Z#order-1"');
			const documents = await held.db.selectFrom("_plugin_storage").select("id").execute();
			expect(documents).toEqual([]);
		});

		test("a save can follow a save: the second pass goes on from the first's revision", async () => {
			const cursors = tick();
			await cursors.read(NAME);
			expect(await cursors.write(NAME, "one")).toBe(true);
			expect(await cursors.write(NAME, "two")).toBe(true);
			expect(await stored()).toBe("two");
			expect(kv.calls).toEqual([
				`getVersioned ${key(NAME)}`,
				`compareAndSet ${key(NAME)}`,
				`compareAndSet ${key(NAME)}`,
			]);
		});

		test("an unchanged value is not saved, the empty one included", async () => {
			await kv.set(key(NAME), "same");
			await kv.set(key("sku-transfers"), "");
			const cursors = tick();
			await cursors.read(NAME);
			expect(await cursors.read("sku-transfers")).toBeNull();
			kv.calls.length = 0;
			expect(await cursors.write(NAME, "same")).toBe(true);
			expect(await cursors.write("sku-transfers", "")).toBe(true);
			expect(kv.calls).toEqual([]);
		});

		test.each([
			["empty", ""],
			["not a string", { a: 1 }],
			["null", null],
		])(
			"a stored value that is %s reads as no bookmark, and can be replaced",
			async (_what, bad) => {
				await kv.set(key(NAME), bad);
				const cursors = tick();
				expect(await cursors.read(NAME)).toBeNull();
				await cursors.write(NAME, "good");
				expect(await stored()).toBe("good");
			},
		);

		test("a name this tick never read is not saved: no call, one log line", async () => {
			await kv.set(key(NAME), "stored");
			kv.calls.length = 0;
			expect(await tick().write(NAME, "blind")).toBe(false);
			expect(kv.calls).toEqual([]);
			expect(errors).toHaveLength(1);
			expect(await stored()).toBe("stored");
		});
	});

	describe("a call fails", () => {
		test("a failed read rejects, is logged, and stops that name being saved this tick", async () => {
			await kv.set(key(NAME), "stored");
			kv.before = () => {
				throw new Error("D1_ERROR: timed out");
			};
			const cursors = tick();
			await expect(cursors.read(NAME)).rejects.toThrow(/order-sku-index.*D1_ERROR: timed out/);
			expect(errors.some((line) => line.includes(`cursor read failed (${NAME})`))).toBe(true);
			kv.before = undefined;
			kv.calls.length = 0;
			expect(await cursors.write(NAME, "from nothing")).toBe(false);
			expect(kv.calls).toEqual([]);
			expect(await stored()).toBe("stored");
			// The next tick starts from what is stored.
			expect(await tick().read(NAME)).toBe("stored");
		});

		test.each([
			["before it commits", "before", "one"],
			["after it committed", "after", "two"],
		] as const)(
			"a save that throws %s is logged and never rejects; nothing more is saved until a new read",
			async (_what, when, left) => {
				const cursors = tick();
				await cursors.read(NAME);
				await cursors.write(NAME, "one");
				kv[when] = () => {
					throw new Error("D1_ERROR: connection lost");
				};
				expect(await cursors.write(NAME, "two")).toBe(false);
				expect(errors.some((line) => line.includes(`cursor write failed (${NAME})`))).toBe(true);
				kv[when] = undefined;
				expect(await cursors.write(NAME, "three")).toBe(false);
				expect(await stored()).toBe(left);

				const next = tick();
				expect(await next.read(NAME)).toBe(left);
				expect(await next.write(NAME, "four")).toBe(true);
				expect(await stored()).toBe("four");
			},
		);

		test("the query ceiling: a refused read stays a ceiling error, a refused save is logged", async () => {
			const cursors = tick();
			await cursors.read(NAME);
			kv.before = () => {
				throw new SweepQueryCeilingError(29, NAME);
			};
			await expect(cursors.read("coupon-orphans")).rejects.toBeInstanceOf(SweepQueryCeilingError);
			expect(await cursors.write(NAME, "late")).toBe(false);
			expect(errors.some((line) => line.includes(`cursor write failed (${NAME})`))).toBe(true);
		});
	});

	describe("a host without both conditional methods", () => {
		const without = (...missing: ("getVersioned" | "compareAndSet")[]): KvAccess => {
			const partial: KvAccess = { ...kv };
			for (const method of missing) delete partial[method];
			return partial;
		};

		test.each([
			["neither", ["getVersioned", "compareAndSet"]],
			["no getVersioned", ["getVersioned"]],
			["no compareAndSet", ["compareAndSet"]],
		] as const)(
			"%s: get and set for both halves, warned once per process",
			async (_what, missing) => {
				// A fresh module is a fresh process, as far as the warning goes.
				vi.resetModules();
				const fresh = await import("../src/cron/sweep-cursor-store.js");
				for (const [i, value] of ["one", "two"].entries()) {
					const cursors = fresh.kvCursors(without(...missing));
					expect(await cursors.read(NAME)).toBe(i === 0 ? null : "one");
					expect(await cursors.write(NAME, value)).toBe(true);
					expect(await cursors.write(NAME, value)).toBe(true);
				}
				expect(await stored()).toBe("two");
				expect(kv.calls).toEqual([1, 2].flatMap(() => [`get ${key(NAME)}`, `set ${key(NAME)}`]));
				expect(warns.filter((line) => /overlapping/i.test(line))).toHaveLength(1);
			},
		);

		test("a failed read still stops the save there", async () => {
			await kv.set(key(NAME), "stored");
			const cursors = kvCursors(without("getVersioned", "compareAndSet"));
			kv.before = () => {
				throw new Error("down");
			};
			await expect(cursors.read(NAME)).rejects.toThrow(/down/);
			kv.before = undefined;
			expect(await cursors.write(NAME, "from nothing")).toBe(false);
			expect(await stored()).toBe("stored");
		});
	});

	describe("the optional page hint", () => {
		const AT = "2026-09-20T11:50:00.000Z";
		/** A place inside the instant `minutes` after `AT`, as the forward cursor keeps it. */
		const place = (minutes: number, id = "order-5"): string =>
			`${new Date(Date.parse(AT) + minutes * 60_000 - 1).toISOString()}#${id}`;
		const hint = (minutes: number, page: string, id?: string) => ({
			base: place(minutes, id),
			page,
		});
		const OURS = hint(0, "ours");
		const save = async (
			cursors: SweepCursorStore,
			read: PageHintRead,
			left: number,
			next = OURS,
		): Promise<void> => await savePageHint(cursors, NAME, next, read, left);

		test("read by this run: saved at that revision with one call", async () => {
			await kv.set(key(HINT), JSON.stringify(hint(0, "before")));
			const cursors = tick();
			await cursors.read(HINT);
			kv.calls.length = 0;
			await save(cursors, "read", 1);
			expect(kv.calls).toEqual([`compareAndSet ${key(HINT)}`]);
			expect(await stored(HINT)).toBe(JSON.stringify(OURS));
		});

		test("read by this run, but replaced since: the newer hint stays", async () => {
			const cursors = tick();
			await cursors.read(HINT);
			await kv.set(key(HINT), JSON.stringify(hint(5, "newer")));
			await save(cursors, "read", 1);
			expect(await stored(HINT)).toBe(JSON.stringify(hint(5, "newer")));
		});

		test.each([
			["absent", undefined],
			["for an earlier instant", JSON.stringify(hint(-5, "earlier"))],
			["not JSON", "{oops"],
			["without a page", JSON.stringify({ base: place(5), page: "" })],
			["for no instant", JSON.stringify({ base: AT, page: "p" })],
			["for an unreadable instant", JSON.stringify({ base: "soon#order-1", page: "p" })],
			["not an object", "null"],
		])("not read by this run and %s: read late, then saved", async (_what, was) => {
			if (was !== undefined) await kv.set(key(HINT), was);
			kv.calls.length = 0;
			await save(tick(), "unread", 2);
			expect(kv.calls).toEqual([`getVersioned ${key(HINT)}`, `compareAndSet ${key(HINT)}`]);
			expect(await stored(HINT)).toBe(JSON.stringify(OURS));
		});

		test.each([
			["the same instant", hint(0, "theirs", "order-9")],
			["a later instant", hint(5, "theirs")],
		])("not read by this run and stored for %s: kept", async (_what, theirs) => {
			await kv.set(key(HINT), JSON.stringify(theirs));
			await save(tick(), "unread", 2);
			expect(await stored(HINT)).toBe(JSON.stringify(theirs));
		});

		test("another tick saving between the late read and the save: its hint stays", async () => {
			const theirs = JSON.stringify(hint(5, "theirs"));
			let once = true;
			kv.after = async (method) => {
				if (method !== "getVersioned" || !once) return;
				once = false;
				await kv.set(key(HINT), theirs);
			};
			await save(tick(), "unread", 2);
			expect(once).toBe(false);
			expect(await stored(HINT)).toBe(theirs);
		});

		test("a failed late read, or a failed early one: skipped, never an error", async () => {
			await kv.set(key(HINT), JSON.stringify(hint(-5, "earlier")));
			kv.before = (method) => {
				if (method === "getVersioned" || method === "get") throw new Error("down");
			};
			await save(tick(), "unread", 2);
			kv.before = undefined;
			kv.calls.length = 0;
			await save(tick(), "failed", 9);
			expect(kv.calls).toEqual([]);
			expect(await stored(HINT)).toBe(JSON.stringify(hint(-5, "earlier")));
		});

		test.each([
			["read", 0],
			["unread", 1],
			["unread", 0],
		] as const)("%s with %i calls left: no call at all", async (read, left) => {
			const cursors = tick();
			if (read === "read") await cursors.read(HINT);
			kv.calls.length = 0;
			await save(cursors, read, left);
			expect(kv.calls).toEqual([]);
			expect(errors).toEqual([]);
			expect(await stored(HINT)).toBeUndefined();
		});
	});
});
