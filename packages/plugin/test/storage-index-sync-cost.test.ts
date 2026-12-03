/**
 * What EmDash 1.5.0's storage-index sync costs in D1 queries for Otta's declared
 * layout, measured, so DEPLOYMENT.md §5 ("EmDash's index sync cannot finish on
 * Workers Free", and the paragraph after it) and UPGRADING.md ("EmDash 1.3.1 to
 * 1.5.0", step 2) can quote it and a change to the layout or to EmDash's algorithm
 * fails here first.
 *
 * HOW IT IS MEASURED. Since 1.5.0, the first non-GET plugin request of a new
 * isolate (and every scheduled tick until one succeeds) runs the runtime's
 * private `runStorageIndexSync`: one `SELECT` of the plugin's `_plugin_indexes`
 * rows, and, if any declared index is missing or any tracked one is no longer
 * declared, `syncDeclaredStorageIndexes` over EVERY collection the plugin
 * declares. That gate is private, so it is pinned as text against the installed
 * `emdash` source and restated in `firstNonGetRequest` below. The sync itself is
 * EmDash's own `syncDeclaredStorageIndexes`, loaded from the installed source and
 * run against a real migrated SQLite database (the store harness's
 * `makeSqliteStorage`); every statement it sends is counted through a Kysely
 * plugin. One counted statement is one D1 query.
 *
 * THE RESULT. A full sync costs `1 + collections + 2 × indexes` (+2 per tracked
 * index no longer declared): one `SELECT` per collection for its tracked indexes,
 * then a `CREATE INDEX IF NOT EXISTS` and an upsert per declared index, whether or
 * not the index already exists. For Otta's 38 collections and 50 indexes that is
 * 139 queries (142 with the MCP add-on), well past Workers Free's 50 D1 queries
 * per invocation, so on Free it can never finish: each attempt starts again at
 * the first collection. With nothing changed the check is one query.
 *
 * A PARTLY INDEXED STORE. EmDash 1.3.1 ran the same per-collection sync (same
 * statements, same collection order; its create and orphan passes ran side by side
 * per collection) once per Worker process, at the end of a scheduled tick after
 * the cron work, and never retried it in that process. On Workers Free that left
 * `_plugin_indexes` tracking only the first collections' indexes. The last case
 * reproduces that state by running the sync under a small cap, then shows 1.5.0's
 * gate re-syncs everything rather than costing one query.
 */
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
	COMMERCE_STORAGE_COLLECTIONS,
	MCP_AUDIT_STORAGE_COLLECTIONS,
	OTTA_PLUGIN_ID,
} from "../src/index.js";
import { importEmdashSource, readEmdashSource } from "./helpers/installed-emdash.js";

/** Cloudflare's cap on D1 queries per Worker invocation on Workers Free (DEPLOYMENT.md). */
const FREE_D1_QUERIES_PER_INVOCATION = 50;

type HostStorage = Record<
	string,
	{ indexes: Array<string | string[]>; uniqueIndexes?: Array<string | string[]> }
>;

interface StorageIndexesModule {
	syncDeclaredStorageIndexes(
		db: unknown,
		plugins: Array<{ id: string; storage: HostStorage }>,
	): Promise<{ ok: boolean; errors: unknown[] }>;
	getStorageIndexDefinitions(
		indexes: Array<string | string[]>,
		options?: { uniqueIndexes?: Array<string | string[]> },
	): Array<{ fields: string[]; unique: boolean }>;
	generateIndexName(
		pluginId: string,
		collection: string,
		fields: string[],
		options?: { unique?: boolean },
	): string;
}

/** The host database as far as this file uses it: Kysely's `withPlugin` and builders. */
// oxlint-disable-next-line typescript/no-explicit-any -- any migrated host database
type HostDb = any;

let host: StorageIndexesModule;

beforeAll(async () => {
	host = await importEmdashSource<StorageIndexesModule>("src/plugins/storage-indexes.ts");
});

/** The declaration as the host holds it: every collection gets an `indexes` array (adapt-sandbox-entry). */
function hostStorage(
	layout: Readonly<
		Record<
			string,
			{
				readonly indexes?: readonly (string | readonly string[])[];
				readonly uniqueIndexes?: readonly (string | readonly string[])[];
			}
		>
	>,
): HostStorage {
	const storage: HostStorage = {};
	for (const [collection, declaration] of Object.entries(layout)) {
		storage[collection] = {
			indexes: (declaration.indexes ?? []).map((entry) =>
				typeof entry === "string" ? entry : [...entry],
			),
			uniqueIndexes: declaration.uniqueIndexes?.map((entry) =>
				typeof entry === "string" ? entry : [...entry],
			),
		};
	}
	return storage;
}

/** `1 + collections + 2 × distinct lookup indexes`: the sync's cost with no orphan to drop. */
function fullSyncQueries(storage: HostStorage): number {
	const collections = Object.keys(storage).length;
	const indexes = Object.values(storage).reduce(
		(sum, config) => sum + host.getStorageIndexDefinitions(config.indexes, config).length,
		0,
	);
	return 1 + collections + 2 * indexes;
}

/**
 * A database handle that counts the statements sent through it and, given a cap,
 * refuses every statement past it, as D1 refuses a Worker invocation's queries
 * past its plan's limit.
 */
function invocation(db: HostDb, cap = Number.POSITIVE_INFINITY) {
	let sent = 0;
	return {
		db: db.withPlugin({
			transformQuery(args: { node: unknown }) {
				if (sent >= cap) throw new Error("Too many API requests by single worker invocation");
				sent += 1;
				return args.node;
			},
			async transformResult(args: { result: unknown }) {
				return args.result;
			},
		}),
		sent: () => sent,
	};
}

/**
 * EmDash 1.5.0's `runStorageIndexSync` for one plugin (pinned below): read the
 * tracked indexes, and re-sync every collection if any differs from the declaration.
 */
async function firstNonGetRequest(db: HostDb, storage: HostStorage): Promise<boolean> {
	const stored: Array<{ collection: string; index_name: string }> = await db
		.selectFrom("_plugin_indexes")
		.select(["collection", "index_name"])
		.where("plugin_id", "=", OTTA_PLUGIN_ID)
		.execute();
	const declared = { ...storage };
	const expected = new Map<string, Set<string>>();
	for (const [collection, config] of Object.entries(declared)) {
		expected.set(
			collection,
			new Set(
				host.getStorageIndexDefinitions(config.indexes, config).map((entry) =>
					host.generateIndexName(OTTA_PLUGIN_ID, collection, entry.fields, {
						unique: entry.unique,
					}),
				),
			),
		);
	}
	let hasExtra = false;
	for (const row of stored) {
		if (!expected.get(row.collection)?.delete(row.index_name)) hasExtra = true;
		if (!Object.hasOwn(declared, row.collection)) declared[row.collection] = { indexes: [] };
	}
	const hasMissing = [...expected.values()].some((names) => names.size > 0);
	if (!hasExtra && !hasMissing) return true;
	const result = await host.syncDeclaredStorageIndexes(db, [
		{ id: OTTA_PLUGIN_ID, storage: declared },
	]);
	return result.ok;
}

async function trackedIndexes(db: HostDb): Promise<number> {
	const rows: unknown[] = await db
		.selectFrom("_plugin_indexes")
		.select("index_name")
		.where("plugin_id", "=", OTTA_PLUGIN_ID)
		.execute();
	return rows.length;
}

const COMMERCE = () => hostStorage(COMMERCE_STORAGE_COLLECTIONS);
const WITH_MCP = () =>
	hostStorage({ ...COMMERCE_STORAGE_COLLECTIONS, ...MCP_AUDIT_STORAGE_COLLECTIONS });

describe("EmDash 1.5.0's storage-index sync, in D1 queries, for Otta's layout", () => {
	let close: (() => Promise<void>) | undefined;
	beforeEach(() => {
		// EmDash logs each capped collection's failure; the assertions say what failed.
		vi.spyOn(console, "error").mockImplementation(() => undefined);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await close?.();
		close = undefined;
	});

	async function freshDb(): Promise<HostDb> {
		const harness = await makeSqliteStorage({});
		close = () => harness.close();
		return harness.db;
	}

	test("the installed EmDash gates non-GET plugin routes on a full re-sync when any index differs", () => {
		const runtime = readEmdashSource("src/emdash-runtime.ts");
		expect(runtime).toContain('if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") {');
		expect(runtime).toContain(
			"const indexesReady = await this.ensureStorageIndexesSynced(pluginId);",
		);
		expect(runtime).toContain('code: "STORAGE_INDEXES_NOT_READY",');
		const gate = /private async runStorageIndexSync[\s\S]*?\n\t}\n/.exec(runtime)?.[0] ?? "";
		expect(gate).toContain('.selectFrom("_plugin_indexes")');
		expect(gate).toContain("if (hasExtra || hasMissing) {");
		expect(gate).toContain(
			"const result = await syncDeclaredStorageIndexes(this.db, [{ id: plugin.id, storage }]);",
		);
	});

	test("Otta declares 38 collections and 50 indexes (51 and 39 with the MCP add-on)", () => {
		expect(Object.keys(COMMERCE()).length).toBe(38);
		expect(fullSyncQueries(COMMERCE())).toBe(1 + 38 + 2 * 50);
		expect(Object.keys(WITH_MCP()).length).toBe(39);
		expect(fullSyncQueries(WITH_MCP())).toBe(1 + 39 + 2 * 51);
	});

	test.each([
		["commerce", COMMERCE, 139],
		["commerce + MCP audit", WITH_MCP, 142],
	])(
		"a full sync of the %s layout is %i queries, past Workers Free's 50",
		async (_label, layout, queries) => {
			const db = await freshDb();
			const first = invocation(db);
			expect(await firstNonGetRequest(first.db, layout())).toBe(true);
			expect(first.sent()).toBe(queries);
			expect(first.sent()).toBe(fullSyncQueries(layout()));
			expect(first.sent()).toBeGreaterThan(FREE_D1_QUERIES_PER_INVOCATION);

			// Nothing changed: the check alone.
			const next = invocation(db);
			expect(await firstNonGetRequest(next.db, layout())).toBe(true);
			expect(next.sent()).toBe(1);
		},
	);

	test("a release that adds one index re-syncs everything: 141 queries", async () => {
		const db = await freshDb();
		await firstNonGetRequest(db, COMMERCE());
		const changed = COMMERCE();
		changed.orders = { indexes: [...(changed.orders?.indexes ?? []), "anAddedField"] };
		const request = invocation(db);
		expect(await firstNonGetRequest(request.db, changed)).toBe(true);
		expect(request.sent()).toBe(fullSyncQueries(changed));
		expect(request.sent()).toBe(141);
	});

	test("a release that drops one index re-syncs everything: 139 queries", async () => {
		const db = await freshDb();
		await firstNonGetRequest(db, COMMERCE());
		const changed = COMMERCE();
		changed.orders = { indexes: (changed.orders?.indexes ?? []).slice(1) };
		const request = invocation(db);
		expect(await firstNonGetRequest(request.db, changed)).toBe(true);
		// One index fewer to create (-2), one orphan to drop and untrack (+2).
		expect(request.sent()).toBe(fullSyncQueries(changed) + 2);
		expect(request.sent()).toBe(139);
	});

	test("capped at 50 queries an invocation, the sync never finishes: every attempt restarts", async () => {
		const db = await freshDb();
		const tracked: number[] = [];
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const capped = invocation(db, FREE_D1_QUERIES_PER_INVOCATION);
			expect(await firstNonGetRequest(capped.db, COMMERCE())).toBe(false);
			expect(capped.sent()).toBe(FREE_D1_QUERIES_PER_INVOCATION);
			tracked.push(await trackedIndexes(db));
		}
		// The same indexes, from the first collections, are rebuilt each time; the rest never are.
		expect(tracked[0]).toBeGreaterThan(0);
		expect(tracked[0]).toBeLessThan(50);
		expect(new Set(tracked).size).toBe(1);
	});

	test("a store left partly indexed (a capped 1.3.x sync) pays the full re-sync on 1.5.0's first request", async () => {
		const db = await freshDb();
		// 1.3.x's once-a-process sync, at the end of a Free tick: what the cron work left
		// of the invocation's 50 (here 20, the sweep's 30 spent first).
		const leftover = invocation(db, FREE_D1_QUERIES_PER_INVOCATION - 30);
		await host.syncDeclaredStorageIndexes(leftover.db, [
			{ id: OTTA_PLUGIN_ID, storage: COMMERCE() },
		]);
		const partly = await trackedIndexes(db);
		expect(partly).toBeGreaterThan(0);
		expect(partly).toBeLessThan(50);

		// Under Free's cap the 1.5.0 gate gets a little further, once, and no further after.
		const tracked: number[] = [];
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const capped = invocation(db, FREE_D1_QUERIES_PER_INVOCATION);
			expect(await firstNonGetRequest(capped.db, COMMERCE())).toBe(false);
			tracked.push(await trackedIndexes(db));
		}
		expect(tracked[0]).toBeLessThan(50);
		expect(tracked[1]).toBe(tracked[0]);

		// Uncapped (Workers Paid), the same request re-syncs everything, not one query...
		const paid = invocation(db);
		expect(await firstNonGetRequest(paid.db, COMMERCE())).toBe(true);
		expect(paid.sent()).toBe(139);
		expect(await trackedIndexes(db)).toBe(50);

		// ...after which the check is one query again, so the store can go back to Free.
		const after = invocation(db, FREE_D1_QUERIES_PER_INVOCATION);
		expect(await firstNonGetRequest(after.db, COMMERCE())).toBe(true);
		expect(after.sent()).toBe(1);
	});
});
