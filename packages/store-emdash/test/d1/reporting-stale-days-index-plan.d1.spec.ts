/**
 * The rollup sweep's stale-day listing (issue #668) on **D1**, measured in rows read.
 *
 * The SQLite suite (`reporting-index-plan.test.ts`) pins the plans. This one measures
 * what they cost on the dialect Otta ships on, where a Free database has a DAILY
 * rows-read ceiling. The sweep lists the days whose product lines need building on every
 * run, and almost every day is built, so the listing must read the few stale days and
 * not the whole history.
 *
 * The indexes are created in the order an UPGRADED store has them: the composites after
 * the `date` indexes that were already there, which is the order that used to send both
 * pages down the date range. Each statement is replayed on the `DB` binding exactly as
 * Kysely sent it, because D1 reports `rows_read` per statement and the host's dialect
 * does not hand it back.
 */
import { createDialect } from "@emdash-cms/cloudflare/db/d1";
import { env } from "cloudflare:workers";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	PRODUCTS_UNBUILDABLE,
	REPORTING_COLLECTIONS,
	REPORTING_DAILY_COLLECTION,
	type StorageAccess,
} from "../../src/index.js";
import {
	createHostIndexes,
	PLAN_PLUGIN_ID,
	type SentStatement,
	statementRecorder,
} from "../coupon-index-plan.js";
import { REPORTING_LAYOUT } from "../reporting-collections.js";
import { makeReportingHarness, type ReportingHarness } from "../reporting-harness.js";

type HostDb = Parameters<typeof runMigrations>[0];

interface D1Binding {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{ meta: { rows_read?: number } }>;
		};
	};
}

/** Closed days of history, a document each in two currencies. */
const DAYS = 400;
const CURRENCIES = ["EUR", "USD"] as const;
/** Days ago, by what their documents hold; every other day is built and clean. */
const DIRTY = [3, 90, 250];
const NEVER_BUILT = [40, 200];
const UNBUILDABLE = [7];
/** Stale, but before the floor the listing is given: read, and left out of the answer. */
const DIRTY_BEFORE_FLOOR = [380];
const NEVER_BUILT_BEFORE_FLOOR = [370];
const FLOOR_DAYS_AGO = 350;

const TODAY = Date.UTC(2026, 6, 1);
const daysAgo = (n: number): string => new Date(TODAY - n * 86_400_000).toISOString().slice(0, 10);

function flagOf(n: number): { productsDirty?: number } {
	if (NEVER_BUILT.includes(n) || NEVER_BUILT_BEFORE_FLOOR.includes(n)) return {};
	if (UNBUILDABLE.includes(n)) return { productsDirty: PRODUCTS_UNBUILDABLE };
	return { productsDirty: DIRTY.includes(n) || DIRTY_BEFORE_FLOOR.includes(n) ? 1 : 0 };
}

const recorder = statementRecorder();
let db: HostDb;
let h: ReportingHarness;

beforeAll(async () => {
	db = new Kysely({
		dialect: createDialect({ binding: "DB" }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	await runMigrations(db);
	const storage: StorageAccess = {};
	for (const [name, config] of Object.entries(REPORTING_LAYOUT)) {
		const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
		storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, indexes);
	}
	for (const composite of [false, true]) {
		for (const [name, { indexes = [] }] of Object.entries(REPORTING_COLLECTIONS)) {
			await createHostIndexes(
				db,
				name,
				indexes.filter((index) => (typeof index !== "string") === composite),
			);
		}
	}
	const rows = Array.from({ length: DAYS }, (_, i) => i + 1).flatMap((n) =>
		CURRENCIES.map((currency) => {
			const at = new Date(TODAY - n * 86_400_000).toISOString();
			const doc = { currency, date: daysAgo(n), epoch: 1, seq: 0, ...flagOf(n) };
			return {
				plugin_id: PLAN_PLUGIN_ID,
				collection: REPORTING_DAILY_COLLECTION,
				id: `${currency}:${daysAgo(n)}`,
				data: JSON.stringify(doc),
				revision: `rev-${currency}-${String(n)}`,
				created_at: at,
				updated_at: at,
			};
		}),
	);
	// Several rows a statement: D1 binds at most 100 parameters.
	for (let start = 0; start < rows.length; start += 14) {
		await db
			.insertInto("_plugin_storage")
			.values(rows.slice(start, start + 14))
			.execute();
	}
	h = makeReportingHarness(storage);
}, 120_000);

afterAll(async () => {
	await db.destroy();
});

/** Rows D1 reads to answer each statement, replayed as sent. */
async function rowsRead(statements: readonly SentStatement[]): Promise<number[]> {
	const binding = env.DB as D1Binding;
	const read: number[] = [];
	for (const { sql, parameters } of statements) {
		const replay = await binding
			.prepare(sql)
			.bind(...parameters)
			.all();
		read.push(replay.meta.rows_read ?? Number.POSITIVE_INFINITY);
	}
	return read;
}

test("the stale-day listing reads about the stale days, not every day in the history", async () => {
	recorder.take();
	const days = await h.store.staleProductDays(daysAgo(0), 10, {
		notBefore: daysAgo(FLOOR_DAYS_AGO),
	});
	const pages = recorder.take();
	expect(days).toEqual([3, 40, 90, 200, 250].map(daysAgo));
	expect(pages).toHaveLength(2);
	const [dirty = Number.POSITIVE_INFINITY, unbuilt = Number.POSITIVE_INFINITY] =
		await rowsRead(pages);
	// The number the PR's before/after table records.
	console.log(`rows read: stale days: ${String(dirty)} dirty, ${String(unbuilt)} never built`);
	// A date-range plan reads every document from the floor on, 700 of them. These read
	// each stale document from the index and again from the sort, and one row past the end
	// of each range searched. The dirty flag is asked for in two spellings: a range each,
	// and the two entries of the list itself.
	const documents = (listed: readonly number[]): number => CURRENCIES.length * listed.length;
	expect(dirty).toBeLessThanOrEqual(2 * documents([...DIRTY, ...DIRTY_BEFORE_FLOOR]) + 4);
	expect(unbuilt).toBeLessThanOrEqual(
		2 * documents([...NEVER_BUILT, ...NEVER_BUILT_BEFORE_FLOOR]) + 1,
	);
});
