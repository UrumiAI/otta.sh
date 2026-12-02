/**
 * The `emdash` this package is tested against (its exact-pinned devDependency),
 * read from its own source. Tests that rest on an EmDash rule EmDash does not
 * export pin it here, so an EmDash patch that changes the rule fails a test
 * instead of silently changing what Otta relies on.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The installed `emdash` package's root directory: the nearest directory at or
 * above its resolved entry whose `package.json` is named `emdash`, so a change to
 * where the entry sits inside the package does not point this elsewhere.
 */
export function installedEmdashRoot(): string {
	const entry = createRequire(import.meta.url).resolve("emdash");
	for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
		const manifest = path.join(dir, "package.json");
		if (existsSync(manifest)) {
			const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
			if (name === "emdash") return dir;
		}
		if (path.dirname(dir) === dir) {
			throw new Error(`no package.json named "emdash" at or above ${entry}`);
		}
	}
}

/** One of the installed `emdash` package's source files, as text. */
export function readEmdashSource(relativePath: string): string {
	return readFileSync(path.join(installedEmdashRoot(), relativePath), "utf8");
}

/** One of the installed `emdash` package's source modules, loaded (vitest compiles it). */
export async function importEmdashSource<T>(relativePath: string): Promise<T> {
	return (await import(pathToFileURL(path.join(installedEmdashRoot(), relativePath)).href)) as T;
}
