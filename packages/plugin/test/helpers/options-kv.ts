/**
 * `ctx.kv` over REAL `options` rows (the store package's `makeHostKv`), recording each
 * call and able to fail it. For suites where the conditional writes must be the host's,
 * not a stand-in's.
 */
import { makeHostKv, type DialectStorage } from "@urumi.ai/otta-store-emdash/testing";
import type { KvAccess } from "../../src/types.js";

/** The migrated host database, as the dialect harness hands it over. */
export type OptionsDb = DialectStorage["db"];

export type KvMethod = "get" | "set" | "getVersioned" | "compareAndSet";

const KV_PREFIX = "plugin:otta:";
export const BOOKMARK_PREFIX = "cron:sweep:cursor:";

export interface OptionsKv extends Required<KvAccess> {
	/** Every call made, as `<method> <key>`, in order. */
	readonly calls: string[];
	/** Runs before a call reaches the database. Throw to fail it uncommitted. */
	before?: ((method: KvMethod, key: string) => void | Promise<void>) | undefined;
	/** Runs after the database answered. Throw to fail a call that committed. */
	after?: ((method: KvMethod, key: string) => void | Promise<void>) | undefined;
}

export function optionsKv(db: OptionsDb): OptionsKv {
	const host = makeHostKv(db);
	const call = async <T>(method: KvMethod, key: string, run: () => Promise<T>): Promise<T> => {
		kv.calls.push(`${method} ${key}`);
		await kv.before?.(method, key);
		const result = await run();
		await kv.after?.(method, key);
		return result;
	};
	const kv: OptionsKv = {
		...host,
		calls: [],
		get: async <T>(key: string) => await call("get", key, async () => await host.get<T>(key)),
		set: async (key, value) => {
			await call("set", key, async () => await host.set(key, value));
		},
		getVersioned: async <T>(key: string) =>
			await call("getVersioned", key, async () => await host.getVersioned<T>(key)),
		compareAndSet: async (key, revision, value) =>
			await call("compareAndSet", key, async () => await host.compareAndSet(key, revision, value)),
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
