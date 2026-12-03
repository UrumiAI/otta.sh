/**
 * The client source-map scrub, fed a REAL Vite client map (#699).
 *
 * Staging and the packed template emit no client maps today (`build.sourcemap` is
 * off), so `scripts/pack-build.mjs`'s strict check, which fails on a build path
 * anywhere in `dist/`, passes vacuously for them. If a dependency or a config
 * change starts emitting maps, they must come out clean. This builds a tiny
 * fixture with Vite's own build API and `sourcemap: true`, with the one setting
 * that puts absolute paths in `sources` (`sourcemapPathTransform`), and runs the
 * map through `scrubSourceMap` and `scrubSourceMapsInDir`, the functions the
 * `astro:build:done` hook uses on `build.client`. The hook wiring itself is
 * covered by `build-path-leak.test.ts`.
 *
 * The index-map (`sections`) and `webpack://<root>` forms are not what Vite emits
 * today; they are pinned as the documented limits of `scrubSourceMap`: the root
 * is left in place, and the strict check (a plain search of the build for the
 * root) is what would catch them.
 */
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { scrubSourceMap, scrubSourceMapsInDir } from "../../store/src/lib/build-path-scrub.js";

type ViteBuild = (config: Record<string, unknown>) => Promise<unknown>;
const { build } = (await import(
	/* @vite-ignore */ pathToFileURL(createRequire(import.meta.resolve("astro")).resolve("vite")).href
)) as { build: ViteBuild };

let root: string;
let outDir: string;
let mapText: string;

/** The text a strict check (`pack-build.mjs`) searches for: the root, anywhere. */
const leaks = (text: string) => text.includes(root);

beforeAll(async () => {
	// A real path under tmpdir, resolved so a symlinked tmpdir cannot hide the root.
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "otta-client-map-")));
	mkdirSync(path.join(root, "src"));
	writeFileSync(
		path.join(root, "src", "main.ts"),
		[
			`import { greet } from "./greet";`,
			`const where = "${root}/src/main.ts";`,
			`console.log(greet("x"), where);`,
		].join("\n"),
	);
	writeFileSync(
		path.join(root, "src", "greet.ts"),
		`export const greet = (n: string) => "hi " + n;\n`,
	);
	outDir = path.join(root, "dist", "client");
	await build({
		root,
		configFile: false,
		logLevel: "silent",
		build: {
			outDir,
			emptyOutDir: true,
			sourcemap: true,
			minify: false,
			lib: { entry: path.join(root, "src", "main.ts"), formats: ["es"], fileName: "main" },
			rollupOptions: {
				output: {
					// A build that records absolute source paths: the form that leaks.
					sourcemapPathTransform: (relative: string, mapPath: string) =>
						path.resolve(path.dirname(mapPath), relative),
				},
			},
		},
	});
	const map = readdirSync(outDir).find((name) => name.endsWith(".map"));
	if (map === undefined) throw new Error("the fixture build emitted no source map");
	mapText = readFileSync(path.join(outDir, map), "utf8");
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The `where` line of the fixture's `main.ts`, from a map's `sourcesContent`. */
const lineOf = (texts: string[]) =>
	texts
		.join("\n")
		.split("\n")
		.find((line) => line.includes("where ="));

describe("scrubSourceMap on a real Vite client map (#699)", () => {
	test("the fixture map really carries the root, in sources and sourcesContent", () => {
		const map = JSON.parse(mapText) as { sources: string[]; sourcesContent: string[] };
		expect(map.sources.some((source) => source.startsWith(`${root}/`))).toBe(true);
		expect(map.sourcesContent.some((text) => text.includes(root))).toBe(true);
		expect(leaks(mapText)).toBe(true);
	});

	test("rewrites sources and sourcesContent: nothing of the root is left", () => {
		const out = scrubSourceMap(mapText, root);
		expect(leaks(out)).toBe(false);
		const map = JSON.parse(out) as {
			mappings: string;
			sources: string[];
			sourcesContent: string[];
		};
		expect(map.sources.toSorted()).toEqual(["/src/greet.ts", "/src/main.ts"]);
		expect(map.sourcesContent.join("\n")).toContain(`const where = "/src/main.ts";`);
		// Only the names and the text change: the generated-code mappings are untouched.
		expect(map.mappings).toBe((JSON.parse(mapText) as { mappings: string }).mappings);
	});

	test("shifts columns in sourcesContent on a rewritten line (mappings point into it)", () => {
		const before = (JSON.parse(mapText) as { sourcesContent: string[] }).sourcesContent;
		const after = (JSON.parse(scrubSourceMap(mapText, root)) as { sourcesContent: string[] })
			.sourcesContent;
		const shifted = lineOf(before)?.indexOf(";") ?? -1;
		const now = lineOf(after)?.indexOf(";") ?? -1;
		expect(now).toBe(shifted - root.length);
		// The line count is what stays stable: no line is added or removed.
		expect(after.join("\n").split("\n")).toHaveLength(before.join("\n").split("\n").length);
	});

	test("scrubSourceMapsInDir cleans the emitted .map file in place", async () => {
		expect(await scrubSourceMapsInDir(outDir, root)).toBe(1);
		const map = readdirSync(outDir).find((name) => name.endsWith(".map")) as string;
		expect(leaks(readFileSync(path.join(outDir, map), "utf8"))).toBe(false);
		// Idempotent: a second pass changes nothing.
		expect(await scrubSourceMapsInDir(outDir, root)).toBe(0);
	});

	describe("forms Vite does not emit today (documented limits)", () => {
		test("an index map's sections[].map is not walked: the strict check would catch it", () => {
			const index = JSON.stringify({
				version: 3,
				sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(mapText) }],
			});
			expect(leaks(index)).toBe(true);
			expect(leaks(scrubSourceMap(index, root))).toBe(true);
		});

		test("a webpack://<root> prefix is left as it is: the strict check would catch it", () => {
			const map = JSON.stringify({
				version: 3,
				sources: [`webpack://${root}/src/main.ts`],
				mappings: "",
			});
			const out = scrubSourceMap(map, root);
			expect(out).toBe(map);
			expect(leaks(out)).toBe(true);
		});
	});
});
