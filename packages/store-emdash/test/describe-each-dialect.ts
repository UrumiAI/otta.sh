/**
 * The dialect harness for `@urumi.ai/otta-store-emdash`.
 *
 * It builds a `StorageAccess` out of **real `PluginStorageRepository` instances**
 * — the host's own class, from the root `emdash` entry — over two dialects:
 * in-memory better-sqlite3 (the fast local default) and Postgres when
 * `PG_CONNECTION_STRING` is set (the only tier that can actually race).
 *
 * Three rules are load-bearing:
 *
 * 1. **The schema always comes from `runMigrations(db)`, never a hand-built
 *    table.** Revisions are assigned by a trigger created by the conditional-write
 *    migration; a hand-created `_plugin_storage` has no trigger, so every
 *    `compareAndSet` would see an unchanging revision and quietly agree with
 *    itself. The full migration set runs because that migration's `up()` is not
 *    individually exported.
 * 2. **The database is per FILE, and rows are cleared per TEST.** The migration
 *    set is 77 migrations — a database per test cost ~2.5s per case on Postgres
 *    and bought nothing. Isolation between cases comes from emptying the storage
 *    table, which is also the only form of reset that KEEPS the trigger rule (1)
 *    depends on; dropping and recreating the table would silently remove it.
 *    Files stay isolated from each other by their own schema, and Postgres runs
 *    test files serially (see `vitest.config.ts`).
 * 3. **Each collection gets the declared `indexes` *and* `uniqueIndexes` as its
 *    constructor argument**, exactly as the host's own `createStorageAccess`
 *    does. The host's index-materializing function
 *    (`syncDeclaredStorageIndexes`) is internal to the build and not exported,
 *    so the constructor argument is the whole of the declaration here: it is the
 *    queryable-field allow-list, and NO physical index — unique or otherwise —
 *    exists in either tier. Uniqueness is therefore never enforced in these
 *    suites, and no adapter may depend on it being (see `docs/store-emdash/design-notes.md`).
 *
 * This file lives in `test/`, outside the sandbox perimeter: it runs in Node and
 * may import the host, `kysely`, `pg` and `better-sqlite3`. Nothing in `src/`
 * may.
 */
import type { StorageAccess, StorageCollection } from "../src/index.js";
import { collectionOf } from "../src/index.js";
import Database from "better-sqlite3";
import { OptionsRepository, PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { Kysely, PostgresDialect, sql, SqliteDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe } from "vitest";

/** Node major in use: some tests differ on Node 26+ (#478, #489). */
export const nodeMajor = Number(process.versions.node.split(".")[0]);

/** Postgres runs only when the connection string is present (DEVELOPMENT.md §2). */
export const PG_ENABLED = process.env.PG_CONNECTION_STRING !== undefined;

/** The plugin id every harness collection is namespaced under. */
const PLUGIN_ID = "otta";

/** The one table the repositories write. Emptied between cases, never dropped. */
const STORAGE_TABLE = "_plugin_storage";

/** One collection as the plugin descriptor declares it (D3's index rule). */
export interface CollectionLayout {
	indexes?: Array<string | string[]>;
	uniqueIndexes?: Array<string | string[]>;
}

/** The declared storage layout: collection name → its declared indexes. */
export type StorageLayout = Record<string, CollectionLayout>;

/** The schema is the host's — name its own database type rather than restate it. */
type HostDb = Parameters<typeof runMigrations>[0];

/** One migrated database, its collections, and how to empty and close it. */
interface DialectDb {
	storage: StorageAccess;
	/** The migrated host database itself, for suites that assert raw rows. */
	db: HostDb;
	/** Empty the storage table, keeping the schema (and its triggers) intact. */
	reset(): Promise<void>;
	close(): Promise<void>;
}

/** What a suite reads its collections out of, after the file's `beforeAll`. */
export interface DialectStorage {
	/** The injected `StorageAccess`, keyed exactly as the layout was. */
	readonly storage: StorageAccess;
	/** The migrated host database, for suites that assert raw rows. */
	readonly db: HostDb;
	/** One collection, typed to the document it holds. */
	collection<T>(name: string): StorageCollection<T>;
}

/**
 * Build each collection as the host's repository (`PluginStorageRepository`), the
 * object the host's `ctx.storage` wraps, with the same arguments. The suites use
 * the repositories directly; {@link hostShapedCollection} adds the host's wrapper
 * where the difference matters (it hides the repository's own fields).
 */
function buildStorage(db: HostDb, layout: StorageLayout): StorageAccess {
	const storage: StorageAccess = {};
	for (const [name, config] of Object.entries(layout)) {
		// Exactly the argument the host passes: declared indexes AND unique
		// indexes are both queryable fields.
		const indexes = [...(config.indexes ?? []), ...(config.uniqueIndexes ?? [])];
		storage[name] = new PluginStorageRepository(db, PLUGIN_ID, name, indexes);
	}
	return storage;
}

/**
 * A collection exactly as the host hands it to a plugin: emdash's
 * `createStorageCollection` returns a plain object of closures over a private
 * `PluginStorageRepository`, so neither the repository's database handle (`db`)
 * nor its `pluginId` is reachable. The storage guard's heal state therefore falls
 * back to the collection name in production (review round 3, A R3-A1 / B L8).
 */
export function hostShapedCollection<T>(repo: StorageCollection<T>): StorageCollection<T> {
	return {
		get: (id) => repo.get(id),
		...(repo.getMany && { getMany: repo.getMany.bind(repo) }),
		getVersioned: (id) => repo.getVersioned(id),
		compareAndSet: (id, expectedRevision, data) => repo.compareAndSet(id, expectedRevision, data),
		compareAndDelete: (id, expectedRevision) => repo.compareAndDelete(id, expectedRevision),
		put: (id, data) => repo.put(id, data),
		delete: (id) => repo.delete(id),
		count: (where) => repo.count(where),
		updateIf: (id, updateArgs) => repo.updateIf(id, updateArgs),
		async query(options) {
			const result = await repo.query({
				where: options?.where,
				orderBy: options?.orderBy,
				limit: options?.limit,
				cursor: options?.cursor,
			});
			return { items: result.items, cursor: result.cursor, hasMore: result.hasMore };
		},
	};
}

/**
 * `ctx.kv` over the host's own `options` rows: its `OptionsRepository`, under the key
 * prefix its `createKVAccess` (not exported) gives this plugin. Settings keys, which
 * the host routes elsewhere, are not handled. `reset()` leaves this table alone.
 */
export function makeHostKv(db: DialectStorage["db"]) {
	const options = new OptionsRepository(db);
	const at = (key: string): string => `plugin:${PLUGIN_ID}:${key}`;
	return {
		get: async <T>(key: string) => await options.get<T>(at(key)),
		set: async (key: string, value: unknown) => await options.set(at(key), value),
		getVersioned: async <T>(key: string) => await options.getVersioned<T>(at(key)),
		compareAndSet: async (key: string, expectedRevision: string | null, value: unknown) =>
			await options.compareAndSet(at(key), expectedRevision, value),
		delete: async (key: string) => await options.delete(at(key)),
		list: async (prefix = "") =>
			[...(await options.getByPrefix(at(prefix)))].map(([name, value]) => ({
				key: name.slice(at("").length),
				value,
			})),
	};
}

/**
 * Run one SQL statement exactly as written, as an operator's `wrangler d1 execute`
 * would (UPGRADING.md's manual index steps are replayed through this).
 */
export async function executeRawStatement(db: HostDb, statement: string): Promise<void> {
	await sql.raw(statement).execute(db);
}

/** Fresh in-memory SQLite, migrated to latest. */
export async function makeSqliteStorage(layout: StorageLayout): Promise<DialectDb> {
	const db = new Kysely({
		dialect: new SqliteDialect({ database: new Database(":memory:") }),
	}) as HostDb;
	await runMigrations(db);
	return {
		db,
		storage: buildStorage(db, layout),
		async reset() {
			// SQLite has no TRUNCATE; the DELETE leaves the revision triggers in place.
			await sql.raw(`DELETE FROM ${STORAGE_TABLE}`).execute(db);
		},
		async close() {
			await db.destroy();
		},
	};
}

/**
 * How many connections this test may open without starving the server: the
 * server's `max_connections`, minus those already in use (other suites share it
 * under `test:pg`), minus a margin for the harness's admin pool and peers that
 * start later. Never below `floor`. The count includes every `pg_stat_activity` row
 * (background workers too), so it is conservative.
 */
export async function pgConnectionsAvailable(want: number, floor = 16): Promise<number> {
	const connectionString = process.env.PG_CONNECTION_STRING;
	if (connectionString === undefined) throw new Error("PG_CONNECTION_STRING is not set");
	const probe = new pg.Pool({ connectionString, max: 1 });
	try {
		const { rows } = await probe.query<{ free: number }>(
			`SELECT current_setting('max_connections')::int
			   - current_setting('superuser_reserved_connections')::int
			   - (SELECT count(*) FROM pg_stat_activity)::int AS free`,
		);
		const free = rows[0]?.free ?? 0;
		return Math.max(floor, Math.min(want, free - 12));
	} finally {
		await probe.end();
	}
}

/**
 * Fresh, isolated Postgres schema: `CREATE SCHEMA test_<rand>` plus a pool whose
 * every connection is pinned to it via `search_path`, migrated to latest inside
 * it. One per test FILE; cases are isolated by `reset()`.
 */
export async function makePgStorage(
	layout: StorageLayout,
	poolMax = 12,
	options: { reserveConnections?: boolean } = {},
): Promise<DialectDb> {
	const connectionString = process.env.PG_CONNECTION_STRING;
	if (connectionString === undefined) throw new Error("PG_CONNECTION_STRING is not set");
	const schema = `test_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

	const admin = new pg.Pool({ connectionString, max: 1 });
	try {
		await admin.query(`CREATE SCHEMA "${schema}"`);
	} catch (err) {
		await admin.end().catch(() => {});
		throw err;
	}

	const pool = new pg.Pool({
		connectionString,
		max: poolMax,
		options: `-c search_path=${schema}`,
		// A reserved pool must keep what it took: the default reaps idle clients
		// after 10 s and re-opening them can hit a server a peer has since filled.
		...(options.reserveConnections === true
			? { idleTimeoutMillis: 0, connectionTimeoutMillis: 10_000 }
			: {}),
	});
	if (options.reserveConnections === true) {
		// Take every connection up front, so a server shared with parallel suites
		// refuses HERE (the caller can retry smaller) and never mid-race.
		// allSettled, not all: on the first refusal the clients that DID connect must
		// still be released, or pool.end() waits for them forever.
		const results = await Promise.allSettled(Array.from({ length: poolMax }, () => pool.connect()));
		let refusal: { reason: unknown } | undefined;
		for (const result of results) {
			if (result.status === "fulfilled") result.value.release();
			else refusal ??= { reason: result.reason };
		}
		if (refusal !== undefined) {
			await pool.end().catch(() => {});
			await admin.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {});
			await admin.end().catch(() => {});
			throw refusal.reason;
		}
	}
	const db = new Kysely({ dialect: new PostgresDialect({ pool }) }) as HostDb;
	const close = async (): Promise<void> => {
		// Guarded: a rejecting destroy() must not leak the admin pool (connection
		// exhaustion for every later file) or the schema (test_* litter in a shared
		// database). Both cleanups run regardless, and the first failure surfaces.
		try {
			await db.destroy();
		} finally {
			try {
				await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			} finally {
				await admin.end();
			}
		}
	};

	try {
		// Scoped to THIS schema, or the host's runner short-circuits on a migration
		// count read from whatever schema it can see. Retried three times, copied
		// from the sibling package's helper for the reason recorded there: the
		// Migrator's existence check introspects EVERY table in the database, so it
		// can trip over a peer test's `DROP SCHEMA … CASCADE` mid-scan. The schema
		// is brand new and empty, so re-running the migration is safe.
		let lastError: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await runMigrations(db, { migrationTableSchema: schema });
				lastError = undefined;
				break;
			} catch (err) {
				lastError = err;
				await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
			}
		}
		if (lastError !== undefined) throw lastError;
	} catch (err) {
		await close().catch(() => {});
		throw err;
	}

	return {
		db,
		storage: buildStorage(db, layout),
		async reset() {
			// TRUNCATE, not DROP: the 077 revision trigger lives on this table and
			// must survive every reset, or `compareAndSet` stops meaning anything.
			await sql.raw(`TRUNCATE TABLE ${STORAGE_TABLE}`).execute(db);
		},
		close,
	};
}

/** What a suite body is handed: how to bind storage, and which dialect it is on. */
export interface DialectContext {
	dialect: "sqlite" | "postgres";
	/** True only on the tier that can exercise a real race. */
	canRace: boolean;
	/**
	 * Call once at the top of the suite body. It registers the file's `beforeAll`
	 * (schema + migrations), a `beforeEach` that empties the storage table, and an
	 * `afterAll` that tears the database down.
	 */
	useStorage(layout: StorageLayout): DialectStorage;
}

function makeContext(dialect: "sqlite" | "postgres"): DialectContext {
	return {
		dialect,
		canRace: dialect === "postgres",
		useStorage(layout) {
			let db: DialectDb | undefined;

			beforeAll(async () => {
				db = dialect === "sqlite" ? await makeSqliteStorage(layout) : await makePgStorage(layout);
			}, 120_000);

			beforeEach(async () => {
				await db?.reset();
			});

			afterAll(async () => {
				const open = db;
				db = undefined;
				await open?.close();
			});

			const current = (): DialectDb => {
				if (db === undefined) throw new Error("storage is only available inside a test");
				return db;
			};
			return {
				get storage() {
					return current().storage;
				},
				get db() {
					return current().db;
				},
				collection<T>(name: string): StorageCollection<T> {
					return collectionOf<T>(current().storage, name);
				},
			};
		},
	};
}

/**
 * Run one suite body against every available dialect. Postgres is reported as a
 * visibly skipped suite — naming the missing env var — rather than silently
 * absent, the same convention the now-deleted `@otta-sh/store-postgres` used for
 * a pg tier that did not run.
 */
export function describeEachDialect(name: string, fn: (ctx: DialectContext) => void): void {
	describe(`${name} [sqlite]`, () => {
		fn(makeContext("sqlite"));
	});

	const pgSuite = `${name} [postgres]`;
	if (PG_ENABLED) {
		describe(pgSuite, () => {
			fn(makeContext("postgres"));
		});
	} else {
		describe.skip(`${pgSuite} — skipped: PG_CONNECTION_STRING is not set`, () => {
			fn(makeContext("postgres"));
		});
	}
}
