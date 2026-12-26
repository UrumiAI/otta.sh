/**
 * What saving a cron bookmark costs on D1, in rows written — the figure Workers Free
 * bills against its 100,000 a day (DEPLOYMENT.md §5) — read from `meta.rows_written`
 * of a REAL local D1, the simulator `wrangler`'s platform proxy runs in workerd.
 *
 * It drives the plugin's own bookmark store over EmDash's own `OptionsRepository`, on
 * a database EmDash migrated. It lives here, and imports that store by path, because
 * this package is where `wrangler`, `emdash` and `kysely` already meet the plugin.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OptionsRepository } from "emdash";
import { runMigrations } from "emdash/db";
import {
	CompiledQuery,
	type DatabaseConnection,
	Kysely,
	type QueryResult,
	SqliteAdapter,
	SqliteQueryCompiler,
	type TableMetadata,
} from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { kvCursors } from "../../../packages/plugin/src/cron/sweep-cursor-store.js";

/** The D1 binding, as far as this suite uses it. */
interface TestD1 {
	prepare(query: string): {
		bind(...values: unknown[]): {
			all(): Promise<{
				results: unknown[];
				meta: { rows_written: number; changes: number; last_row_id: number };
			}>;
		};
	};
}

type HostDb = Parameters<typeof runMigrations>[0];

/** Every statement that reached D1, with what D1 says it wrote. */
const statements: { sql: string; rowsWritten: number }[] = [];

function recordingConnection(d1: TestD1): DatabaseConnection {
	return {
		async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
			const { results, meta } = await d1
				.prepare(query.sql)
				.bind(...query.parameters)
				.all();
			statements.push({ sql: query.sql, rowsWritten: meta.rows_written });
			return { rows: results as R[], numAffectedRows: BigInt(meta.changes) };
		},
		// eslint-disable-next-line require-yield -- D1 has no streaming
		async *streamQuery() {
			throw new Error("D1 does not stream");
		},
	};
}

async function tables(connection: DatabaseConnection): Promise<TableMetadata[]> {
	const { rows } = await connection.executeQuery<{ name: string; type: string }>(
		CompiledQuery.raw(
			"SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')" +
				" AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
		),
	);
	return rows.map(({ name, type }) => ({
		name,
		isView: type === "view",
		isForeign: false,
		columns: [],
	}));
}

let dir: string;
let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: TestD1 }>>>;
let db: HostDb;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "otta-bookmarks-"));
	const configPath = join(dir, "wrangler.jsonc");
	writeFileSync(
		configPath,
		JSON.stringify({
			name: "otta-bookmarks-test",
			compatibility_date: "2025-01-01",
			d1_databases: [{ binding: "DB", database_name: "otta-bookmarks", database_id: "local" }],
		}),
	);
	proxy = await getPlatformProxy<{ DB: TestD1 }>({ configPath, persist: false });
	const connection = recordingConnection(proxy.env.DB);
	db = new Kysely({
		dialect: {
			createAdapter: () => new SqliteAdapter(),
			// Kysely's own joins `pragma_table_info`, which D1 refuses; the migrator asks
			// only which tables exist.
			createIntrospector: () => ({
				getSchemas: async () => [],
				getMetadata: async () => ({ tables: await tables(connection) }),
				getTables: async () => await tables(connection),
			}),
			createQueryCompiler: () => new SqliteQueryCompiler(),
			createDriver: () => ({
				async init() {},
				acquireConnection: async () => connection,
				async beginTransaction() {
					throw new Error("D1 has no interactive transactions");
				},
				async commitTransaction() {},
				async rollbackTransaction() {},
				async releaseConnection() {},
				async destroy() {},
			}),
		},
	}) as HostDb;
	await runMigrations(db);
}, 120_000);

afterAll(async () => {
	vi.restoreAllMocks();
	await db?.destroy();
	await proxy?.dispose();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	await db.deleteFrom("options").where("name", "like", "plugin:otta:cron:%").execute();
	statements.length = 0;
});

const at = (key: string): string => `plugin:otta:${key}`;

/** `ctx.kv` as the host builds it: the options table, under the plugin's prefix. */
function kv() {
	const options = new OptionsRepository(db);
	return {
		get: async <T>(key: string) => await options.get<T>(at(key)),
		set: async (key: string, value: unknown) => await options.set(at(key), value),
		getVersioned: async <T>(key: string) => await options.getVersioned<T>(at(key)),
		compareAndSet: async (key: string, revision: string | null, value: unknown) =>
			await options.compareAndSet(at(key), revision, value),
		delete: async (key: string) => await options.delete(at(key)),
		list: async () => [],
	};
}

/** What `body` cost: one entry a statement, the rows it wrote. */
async function cost(body: () => Promise<unknown>): Promise<number[]> {
	statements.length = 0;
	await body();
	expect(statements.filter(({ sql }) => sql.includes("_plugin_storage"))).toEqual([]);
	return statements.map(({ rowsWritten }) => rowsWritten);
}

test("a bookmark costs one query to read and one to save: 2 rows to create, 1 to update, 0 lost or unchanged", async () => {
	const tick = kvCursors(kv());
	const overlapping = kvCursors(kv());
	expect(await cost(async () => await tick.read("state"))).toEqual([0]);
	await overlapping.read("state");

	expect(await cost(async () => await tick.write("state", "one"))).toEqual([2]);
	expect(await cost(async () => await tick.write("state", "two"))).toEqual([1]);
	expect(await cost(async () => await tick.write("state", "two"))).toEqual([]);
	// A create that lost to another tick's.
	expect(await cost(async () => await overlapping.write("state", "late"))).toEqual([0]);

	// An update that lost.
	const [first, second] = [kvCursors(kv()), kvCursors(kv())];
	await first.read("state");
	await second.read("state");
	expect(await cost(async () => await first.write("state", "three"))).toEqual([1]);
	expect(await cost(async () => await second.write("state", "late"))).toEqual([0]);
	expect(await kvCursors(kv()).read("state")).toBe("three");
});
