/**
 * The query plans behind the rollup sweep's listings (issue #572, #660 review), on
 * SQLite.
 *
 * The refresh lists the days whose product lines need building with
 * `{ productsDirty: { in: [1, "1"] } | null, date: { lt } } ORDER BY date DESC LIMIT 10`,
 * and a month rebuild and the claim heal read a month's or a day's unstamped claims with
 * `{ appliedAt: null, date: … }`. The host never runs `ANALYZE`, so SQLite (and D1)
 * plans them without statistics, and with bound parameters. Given lone `productsDirty`
 * and `appliedAt` indexes it takes the `date` range instead and reads every day (every
 * claim) in it, built or not. The declarations are therefore the composites
 * `["productsDirty", "date"]` and `["appliedAt", "date"]`, and this suite pins the plans
 * they buy. Every plan sorts in a temporary B-tree: the host orders `NULL`s first with a
 * `CASE` no index carries.
 *
 * The stale-day listing is pinned in every order its indexes can have been CREATED in
 * (issue #668), because the declaration alone does not decide the plan: two estimates
 * that tie are settled by creation order, and an upgraded store built the composite after
 * the `date` indexes it already had. The controls plan the bad way — the single-field
 * declaration, and the listing's earlier filters — or this suite could not tell them
 * apart. The indexes are built as the host builds them (`coupon-index-plan.ts`).
 */
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import Database from "better-sqlite3";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, SqliteDialect } from "kysely";
import { expect, test } from "vitest";
import {
	collectionOf,
	EmdashReportingStore,
	REPORTING_APPLIED_COLLECTION,
	REPORTING_COLLECTIONS,
	REPORTING_DAILY_COLLECTION,
	type ReportingAppliedDoc,
	type ReportingDailyStoredDoc,
	type StorageAccess,
} from "../src/index.js";
import {
	createHostIndexes,
	hostIndexName,
	PLAN_PLUGIN_ID,
	statementRecorder,
	type SentStatement,
} from "./coupon-index-plan.js";
import { REPORTING_LAYOUT } from "./reporting-collections.js";

type HostDb = Parameters<typeof runMigrations>[0];
type Indexes = readonly (string | readonly string[])[];
/** One physical index: the collection that declares it, and its fields. */
type IndexOf = readonly [collection: string, index: Indexes[number]];

const DAILY_COMPOSITE = hostIndexName(REPORTING_DAILY_COLLECTION, ["productsDirty", "date"]);
const APPLIED_COMPOSITE = hostIndexName(REPORTING_APPLIED_COLLECTION, ["appliedAt", "date"]);

/**
 * The plan of every SELECT the listings send, given these physical indexes, created in
 * this order. `days` is what the stale-day listing answered; `earlier` the plans of the
 * filters it used before #668.
 */
async function plansFor(
	indexes: readonly IndexOf[],
): Promise<{ stale: string[]; claims: string[]; days: string[]; earlier: string[] }> {
	const raw = new Database(":memory:");
	const recorder = statementRecorder();
	const db = new Kysely({
		dialect: new SqliteDialect({ database: raw }),
		log: (event) => recorder.log(event),
	}) as HostDb;
	try {
		await runMigrations(db);
		for (const [collection, index] of indexes) await createHostIndexes(db, collection, [index]);
		const storage: StorageAccess = {};
		for (const [name, config] of Object.entries(REPORTING_LAYOUT)) {
			const fields = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
			storage[name] = new PluginStorageRepository(db, PLAN_PLUGIN_ID, name, fields);
		}
		// Sixty days of history: a few dirty, most never built, a few built and clean, and
		// a claim per day, a few of them unstamped.
		const days = collectionOf<ReportingDailyStoredDoc>(storage, REPORTING_DAILY_COLLECTION);
		const claims = collectionOf<ReportingAppliedDoc>(storage, REPORTING_APPLIED_COLLECTION);
		for (let i = 0; i < 60; i++) {
			const date = new Date(Date.UTC(2026, 3, 1) + i * 86_400_000).toISOString().slice(0, 10);
			const productsDirty =
				i % 10 === 0 ? { productsDirty: 1 } : i % 7 === 0 ? { productsDirty: 0 } : {};
			await days.put(`USD:${date}`, {
				currency: "USD",
				date,
				epoch: 0,
				seq: 0,
				revenueOrders: 0,
				revenueCents: 0,
				refundEntries: 0,
				refundedCents: 0,
				updatedAt: "2026-07-01T00:00:00.000Z",
				...productsDirty,
			});
			await claims.put(`claim-${String(i)}`, {
				orderId: `o-${String(i)}`,
				kind: "transition",
				date,
				currency: "USD",
				fromState: null,
				toState: "paid",
				refundId: null,
				amountCents: null,
				claimedAt: "2026-07-01T00:00:00.000Z",
				appliedAt: i % 9 === 0 ? null : "2026-07-01T00:00:00.000Z",
				absorbedAt: null,
			});
		}
		const store = new EmdashReportingStore({
			storage,
			clock: new FixedClock(new Date("2026-07-02T00:00:00.000Z")),
		});
		recorder.take();
		const listed = await store.staleProductDays("2026-06-15", 10, { notBefore: "2026-04-05" });
		const stale = selectsOn(recorder.take(), "productsDirty");
		for (const productsDirty of [1, null]) {
			await days.query({
				where: { productsDirty, date: { gte: "2026-04-05", lt: "2026-06-15" } },
				orderBy: { date: "desc" },
				limit: 10,
			});
		}
		const earlier = selectsOn(recorder.take(), "productsDirty");
		await store.buildMonth("2026-04");
		await store.unstampedClaimDays("2026-04", "2026-07-02T00:00:00.000Z", 5);
		// A limit of none reads nothing (#660 review); one of two reads the day's page.
		await store.stampSettledClaims("2026-04-10", "2026-06-01T00:00:00.000Z", 0);
		await store.stampSettledClaims("2026-04-10", "2026-06-01T00:00:00.000Z", 2);
		const claimReads = selectsOn(recorder.take(), "appliedAt");
		const explain = (s: SentStatement): string =>
			raw
				.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
				.all(...(s.parameters as unknown[]))
				.map((row) => (row as { detail: string }).detail)
				.join(" | ");
		return {
			stale: stale.map(explain),
			claims: claimReads.map(explain),
			days: listed,
			earlier: earlier.map(explain),
		};
	} finally {
		await db.destroy();
	}
}

/** The SELECTs over `_plugin_storage` whose filter names `field`. */
function selectsOn(statements: readonly SentStatement[], field: string): SentStatement[] {
	return statements.filter(
		(s) =>
			/^\s*select/i.test(s.sql) &&
			s.sql.includes("_plugin_storage") &&
			s.sql.includes(`'$.${field}'`),
	);
}

const indexesOf = (collection: string, indexes: Indexes): IndexOf[] =>
	indexes.map((index) => [collection, index]);

/** The declared indexes of both collections, in the order a fresh install creates them. */
const DECLARED: readonly IndexOf[] = [
	REPORTING_DAILY_COLLECTION,
	REPORTING_APPLIED_COLLECTION,
].flatMap((name) => indexesOf(name, REPORTING_COLLECTIONS[name]?.indexes ?? []));

const isComposite = ([, index]: IndexOf): boolean => typeof index !== "string";
const SINGLES = DECLARED.filter((index) => !isComposite(index));
const COMPOSITES = DECLARED.filter(isComposite);

/**
 * The orders a store can have created the indexes in. The host creates only the ones a
 * store is missing, so an upgrade across #572 appended both composites to the `date`
 * indexes already there.
 */
const CREATION_ORDERS: readonly (readonly [name: string, indexes: readonly IndexOf[]])[] = [
	["a fresh install, as declared", DECLARED],
	["an upgrade across #572, the composites last", [...SINGLES, ...COMPOSITES]],
	["the composites first", [...COMPOSITES, ...SINGLES]],
	["the reverse of the declaration", DECLARED.toReversed()],
];

/** A SEARCH bound by the date range — never a SCAN, never the host's list index. */
const DATE_RANGE =
	/SEARCH _plugin_storage USING (COVERING )?INDEX \S+ \(plugin_id=\? AND collection=\? AND (<expr>=\? AND )?<expr>>\? AND <expr><\?\)/;

/** A SEARCH of the days' composite on the flag and the upper date bound. */
const STALE_DAYS = new RegExp(
	`SEARCH _plugin_storage USING INDEX ${DAILY_COMPOSITE} \\(plugin_id=\\? AND collection=\\? AND <expr>=\\? AND <expr><\\?\\)`,
);

test.each(CREATION_ORDERS)(
	"both stale-day listings search (productsDirty, date), whatever order built the indexes: %s (#668)",
	async (_name, indexes) => {
		const { stale, days } = await plansFor(indexes);
		// The dirty page, then the never-built one: each reads only the days it lists.
		expect(stale).toHaveLength(2);
		for (const plan of stale) expect(plan).toMatch(STALE_DAYS);
		// Five dirty days, then the newest five never built. The dirty 2026-04-01 is before
		// the floor.
		expect(days).toEqual([
			"2026-05-30",
			"2026-05-29",
			"2026-05-28",
			"2026-05-26",
			"2026-05-25",
			"2026-05-21",
			"2026-05-11",
			"2026-05-01",
			"2026-04-21",
			"2026-04-11",
		]);
	},
);

test("control: the listing's earlier filters read every day in the range on an upgraded store (#668)", async () => {
	const { earlier } = await plansFor([...SINGLES, ...COMPOSITES]);
	expect(earlier).toHaveLength(2);
	// `productsDirty: 1` is a NUMBER, which the host compares through a type guard
	// (`CASE WHEN json_type(…) IN ('integer','real') THEN … END = ?`) that no expression
	// index matches. `productsDirty: null` does match the composite, but with BOTH date
	// bounds SQLite's estimate for it ties with the date range's, and here loses.
	for (const plan of earlier) expect(plan).toMatch(DATE_RANGE);
});

test("the unstamped-claim reads search (appliedAt, date), or the month's date range", async () => {
	const { claims } = await plansFor(DECLARED);
	// The month rebuild's count, the held month's list, and one day's stamping page; the
	// limit-0 stamp read nothing.
	expect(claims).toHaveLength(3);
	const [count, monthList, stampPage] = claims;
	// The count every month rebuild makes never touches a table row.
	expect(count).toMatch(new RegExp(`USING COVERING INDEX ${APPLIED_COMPOSITE} \\(`));
	expect(stampPage).toMatch(
		new RegExp(
			`USING INDEX ${APPLIED_COMPOSITE} \\(plugin_id=\\? AND collection=\\? AND <expr>=\\? AND <expr>=\\?\\)`,
		),
	);
	// Only for a month a claim holds off: SQLite takes the date range for the ORDER BY.
	expect(monthList).toMatch(DATE_RANGE);
	for (const plan of claims)
		expect(plan).not.toMatch(/idx_plugin_storage_list|SCAN _plugin_storage/);
});

test("control: with a lone productsDirty index, the never-built listing reads every day in the range", async () => {
	const { stale, claims } = await plansFor([
		...indexesOf(REPORTING_DAILY_COLLECTION, ["currency", "date", "productsDirty"]),
		...indexesOf(REPORTING_APPLIED_COLLECTION, ["date", "orderId", "appliedAt"]),
	]);
	expect(stale[1]).toMatch(
		/SEARCH _plugin_storage USING INDEX \S+_date \(plugin_id=\? AND collection=\? AND <expr><\?\)/,
	);
	expect(stale[1]).not.toMatch(/productsDirty/);
	// And the month rebuild's count reads the month's claims rather than its unstamped ones.
	expect(claims[0]).not.toMatch(/appliedAt/);
});
