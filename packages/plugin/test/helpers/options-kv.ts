/**
 * `ctx.kv` over REAL `options` rows: EmDash's own `OptionsRepository` on a migrated
 * database, under the key prefix its `createKVAccess` gives this plugin (that
 * function is not exported by the package). For suites where the conditional writes
 * must be the host's, not a stand-in's.
 */
import { OptionsRepository } from "emdash";
import type { KvAccess } from "../../src/types.js";

/** The migrated host database, as the dialect harness hands it over. */
export type OptionsDb = ConstructorParameters<typeof OptionsRepository>[0];

export type VersionedKv = Required<KvAccess>;
export type KvMethod = "get" | "set" | "getVersioned" | "compareAndSet";

const KV_PREFIX = "plugin:otta:";
export const BOOKMARK_PREFIX = "cron:sweep:cursor:";

export interface OptionsKv extends VersionedKv {
	/** Every call made, as `<method> <key>`, in order. */
	readonly calls: string[];
	/** Runs before a call reaches the database. Throw to fail it uncommitted. */
	before?: ((method: KvMethod, key: string) => void | Promise<void>) | undefined;
	/** Runs after the database answered. Throw to fail a call that committed. */
	after?: ((method: KvMethod, key: string) => void | Promise<void>) | undefined;
}

export function optionsKv(db: OptionsDb): OptionsKv {
	const options = new OptionsRepository(db);
	const call = async <T>(method: KvMethod, key: string, run: () => Promise<T>): Promise<T> => {
		kv.calls.push(`${method} ${key}`);
		await kv.before?.(method, key);
		const result = await run();
		await kv.after?.(method, key);
		return result;
	};
	const kv: OptionsKv = {
		calls: [],
		get: async <T>(key: string) =>
			await call("get", key, async () => await options.get<T>(`${KV_PREFIX}${key}`)),
		set: async (key, value) =>
			await call("set", key, async () => {
				await options.set(`${KV_PREFIX}${key}`, value);
			}),
		getVersioned: async <T>(key: string) =>
			await call(
				"getVersioned",
				key,
				async () => await options.getVersioned<T>(`${KV_PREFIX}${key}`),
			),
		compareAndSet: async (key, expectedRevision, value) =>
			await call(
				"compareAndSet",
				key,
				async () => await options.compareAndSet(`${KV_PREFIX}${key}`, expectedRevision, value),
			),
		delete: async (key) => await options.delete(`${KV_PREFIX}${key}`),
		list: async (prefix = "") =>
			[...(await options.getByPrefix(`${KV_PREFIX}${prefix}`))].map(([key, value]) => ({
				key: key.slice(KV_PREFIX.length),
				value,
			})),
	};
	return kv;
}

/** The stored row of one bookmark, exactly as the table holds it. */
export async function bookmarkRow(
	db: OptionsDb,
	name: string,
): Promise<{ value: string; revision: string } | undefined> {
	return await db
		.selectFrom("options")
		.select(["value", "revision"])
		.where("name", "=", `${KV_PREFIX}${BOOKMARK_PREFIX}${name}`)
		.executeTakeFirst();
}

/** Delete every bookmark: the dialect harness's reset leaves `options` alone. */
export async function clearBookmarks(db: OptionsDb): Promise<void> {
	await db.deleteFrom("options").where("name", "like", `${KV_PREFIX}${BOOKMARK_PREFIX}%`).execute();
}
