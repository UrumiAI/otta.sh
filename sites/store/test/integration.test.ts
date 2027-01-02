/**
 * The `otta()` integration (ADR-0045): the routes it injects, the template
 * contract, the seed check and the public scripts. The config it contributes
 * (defines, fonts, guards) is pinned where it was before the move:
 * `fonts-config.test.ts` here, and `sites/staging/test/site-config.test.ts`,
 * `default-email.test.ts` and `build-path-leak.test.ts`, which run the real
 * hook through the staging site's config.
 */
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import otta, {
	assertLiveConfig,
	assertPeerVersions,
	assertSeedFound,
	satisfiesPeerPin,
	assertTemplateContract,
	OTTA_INTEGRATION_NAME,
	OTTA_SEED,
	OTTA_TEMPLATE_CONTRACT,
	packageRoot,
	assertNoPublicCollisions,
	type OttaOptions,
	PUBLIC_DIR,
	publicCollisions,
	publicFilesDevPlugin,
	publicFileFor,
	storefrontRoutes,
} from "../src/integration.js";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("storefrontRoutes", () => {
	test("one route per page file, at the pattern Astro's file router gave it", () => {
		const routes = storefrontRoutes();
		expect(routes.map((r) => r.pattern)).toEqual([
			"/",
			"/404",
			"/account",
			"/account/login",
			"/account/login/request",
			"/account/logout",
			"/account/logout-everywhere",
			"/account/orders",
			"/account/orders/[id]",
			"/account/verify",
			"/account/verify/confirm",
			"/cart",
			"/cart/add",
			"/cart/remove",
			"/cart/switch-currency",
			"/cart/update",
			"/checkout",
			"/checkout/new-cart",
			"/checkout/pay",
			"/checkout/place",
			"/checkout/regions",
			"/checkout/resume",
			"/checkout/resume/email",
			"/dev/tempered",
			"/orders/[orderId]",
			"/orders/[orderId]/download/[sku]",
			"/otta-admin/downloads/[productId]",
			"/products",
			"/products/[slug]",
			"/webhooks/stripe",
		]);
		for (const route of routes) {
			expect(path.isAbsolute(route.entrypoint)).toBe(true);
			expect(route.entrypoint.startsWith(path.join(PKG, "src", "pages"))).toBe(true);
		}
	});

	test("every file under src/pages is routed (no second list to forget)", () => {
		const files = readdirSync(path.join(PKG, "src", "pages"), { recursive: true })
			.map(String)
			.filter((f) => /\.(astro|ts)$/.test(f));
		expect(storefrontRoutes()).toHaveLength(files.length);
	});

	test("index files route to their directory; nested params are kept", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "otta-pages-"));
		try {
			mkdirSync(path.join(dir, "a", "[id]"), { recursive: true });
			writeFileSync(path.join(dir, "index.astro"), "");
			writeFileSync(path.join(dir, "a", "index.ts"), "");
			writeFileSync(path.join(dir, "a", "[id]", "x.ts"), "");
			writeFileSync(path.join(dir, "a", "notes.md"), "");
			// Not pages: declaration and test files, and anything under a `_` name.
			writeFileSync(path.join(dir, "a", "types.d.ts"), "");
			writeFileSync(path.join(dir, "a", "x.test.ts"), "");
			writeFileSync(path.join(dir, "_helper.ts"), "");
			mkdirSync(path.join(dir, "_partials"));
			writeFileSync(path.join(dir, "_partials", "card.astro"), "");
			expect(storefrontRoutes(dir).map((r) => r.pattern)).toEqual(["/", "/a", "/a/[id]/x"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the template contract", () => {
	test("is 1, and the matching number passes", () => {
		expect(OTTA_TEMPLATE_CONTRACT).toBe(1);
		expect(() => assertTemplateContract(1, "0.2.0")).not.toThrow();
	});

	test("any other value fails, naming both numbers, the upgrade notes and what keeps serving", () => {
		for (const given of [0, 2, undefined, "1"]) {
			expect(() => assertTemplateContract(given, "9.9.9")).toThrow(
				new RegExp(
					`@urumi\\.ai/otta-store 9\\.9\\.9 needs template contract 1, but astro\\.config\\.mjs ` +
						`passes otta\\(\\{ template: ${String(given)} \\}\\)[\\s\\S]*UPGRADING\\.md[\\s\\S]*` +
						`set template: 1[\\s\\S]*keeps serving the last version that built`,
				),
			);
		}
	});

	test("otta() checks it before anything else, while the config loads", () => {
		expect(() => otta({ template: 2, env: {} })).toThrow(/needs template contract 1/);
		expect(otta({ template: 1, env: {} }).name).toBe(OTTA_INTEGRATION_NAME);
	});

	test("otta() with no argument reaches the contract error, not a TypeError", () => {
		expect(() => (otta as (options?: OttaOptions) => unknown)()).toThrow(
			/needs template contract 1, but astro\.config\.mjs passes otta\(\{ template: undefined \}\)/,
		);
	});
});

describe("the peer versions this release supports, checked at run time", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	function project(versions: Record<string, string>): string {
		const root = mkdtempSync(path.join(tmpdir(), "otta-peers-"));
		dir = root;
		for (const [name, version] of Object.entries(versions)) {
			const pkgDir = path.join(root, "node_modules", ...name.split("/"));
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, version }));
		}
		return root;
	}

	const pins = { emdash: "1.5.0", "@emdash-cms/cloudflare": "1.5.0", astro: "~7.3.6" };

	test("exact pins compare exactly; ~ pins take patch releases of the same minor", () => {
		expect(satisfiesPeerPin("1.5.0", "1.5.0")).toBe(true);
		expect(satisfiesPeerPin("1.5.1", "1.5.0")).toBe(false);
		expect(satisfiesPeerPin("7.3.6", "~7.3.6")).toBe(true);
		expect(satisfiesPeerPin("7.3.9", "~7.3.6")).toBe(true);
		expect(satisfiesPeerPin("7.3.5", "~7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.4.0", "~7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.3.6-rc.1", "~7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.9.0", "^7.3.6")).toBe(true);
		expect(satisfiesPeerPin("8.0.0", "^7.3.6")).toBe(false);
		expect(satisfiesPeerPin("1.0.0", "workspace:*")).toBe(true);
	});

	test("a prerelease never satisfies a ~ or ^ range, and only an equal exact pin", () => {
		expect(satisfiesPeerPin("7.3.7-beta.1", "~7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.4.0-beta.1", "^7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.3.6-beta.1", "^7.3.6")).toBe(false);
		expect(satisfiesPeerPin("7.3.7-beta.1", "7.3.7-beta.1")).toBe(true);
		expect(satisfiesPeerPin("7.3.7-beta.1", "7.3.7")).toBe(false);
	});

	test("build metadata (+...) is ignored, as npm's semver does (#679)", () => {
		expect(satisfiesPeerPin("1.3.1+build.5", "1.3.1")).toBe(true);
		expect(satisfiesPeerPin("1.3.2+build.5", "1.3.1")).toBe(false);
		expect(satisfiesPeerPin("1.3.1-rc.1+build.5", "1.3.1")).toBe(false);
		expect(satisfiesPeerPin("7.3.8+build.5", "~7.3.6")).toBe(true);
	});

	test("^0.y.z stays in 0.y; ^0.0.z is exactly 0.0.z", () => {
		expect(satisfiesPeerPin("0.2.5", "^0.2.3")).toBe(true);
		expect(satisfiesPeerPin("0.3.0", "^0.2.3")).toBe(false);
		expect(satisfiesPeerPin("0.0.3", "^0.0.3")).toBe(true);
		expect(satisfiesPeerPin("0.0.4", "^0.0.3")).toBe(false);
		expect(satisfiesPeerPin("0.0.2", "^0.0.3")).toBe(false);
	});

	test("matching versions at the project root pass", () => {
		const root = project({ emdash: "1.5.0", "@emdash-cms/cloudflare": "1.5.0", astro: "7.3.8" });
		expect(() => assertPeerVersions(root, pins, "0.2.0")).not.toThrow();
	});

	test("a mismatch or a missing package fails, naming expected and found and the reinstall", () => {
		const root = project({ emdash: "1.4.0", astro: "7.3.6" });
		const error = (() => {
			try {
				assertPeerVersions(root, pins, "0.2.0");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		})();
		expect(error).toContain("emdash: expected 1.5.0, found 1.4.0");
		expect(error).toContain("@emdash-cms/cloudflare: expected 1.5.0, found it not installed");
		expect(error).not.toContain("astro:");
		expect(error).toMatch(/without --legacy-peer-deps or --force/);
	});

	test("the React and Cloudflare adapter peers are checked too, against this release's own pins", () => {
		const { peerDependencies } = JSON.parse(
			readFileSync(path.join(PKG, "package.json"), "utf8"),
		) as { peerDependencies: Record<string, string> };
		const staging = path.join(PKG, "..", "staging");
		for (const name of ["@astrojs/cloudflare", "@astrojs/react", "react", "react-dom"]) {
			const pin = peerDependencies[name] ?? "";
			expect(pin).toMatch(/^~/);
			const installed = JSON.parse(
				readFileSync(path.join(staging, "node_modules", name, "package.json"), "utf8"),
			) as { version: string };
			expect(satisfiesPeerPin(installed.version, pin), name).toBe(true);
		}
		const root = project({
			emdash: "1.5.0",
			"@emdash-cms/cloudflare": "1.5.0",
			astro: "7.3.6",
			"@astrojs/cloudflare": "14.1.2",
			"@astrojs/react": "6.0.1",
			react: "19.2.7",
			"react-dom": "19.3.0",
		});
		expect(() => assertPeerVersions(root, peerDependencies, "0.2.0")).toThrow(
			/react-dom: expected ~19\.2\.7, found 19\.3\.0/,
		);
	});

	test("a manifest that does not parse is named with its path, not a raw SyntaxError", () => {
		const root = project({ emdash: "1.5.0", "@emdash-cms/cloudflare": "1.5.0", astro: "7.3.6" });
		const manifest = path.join(root, "node_modules", "astro", "package.json");
		writeFileSync(manifest, "{ not json");
		const error = (() => {
			try {
				assertPeerVersions(root, pins, "0.2.0");
			} catch (e) {
				return e as Error;
			}
			return new Error("did not throw");
		})();
		expect(error).not.toBeInstanceOf(SyntaxError);
		expect(error.message).toContain(`astro: ${manifest} is not readable JSON`);
		expect(error.message).toMatch(/pnpm or Yarn/);
		expect(error.message).toMatch(/Plug'n'Play/);
	});

	test("no node_modules anywhere up says the store needs an npm install", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-peers-"));
		expect(() => assertPeerVersions(dir ?? "", pins, "0.2.0")).toThrow(
			/needs a node_modules install \(npm install, as the template uses\)/,
		);
	});

	test("resolves from the project root upward, not from the package's own location", () => {
		const root = project({ emdash: "1.5.0", "@emdash-cms/cloudflare": "1.5.0", astro: "7.3.6" });
		const nested = path.join(root, "apps", "shop");
		mkdirSync(nested, { recursive: true });
		expect(() => assertPeerVersions(nested, pins)).not.toThrow();
		// The same call from this package, whose own node_modules has 1.5.0, still fails on a stale pin.
		expect(() => assertPeerVersions(PKG, { emdash: "9.9.9" })).toThrow(/emdash: expected 9\.9\.9/);
	});

	test("the config:setup hook runs the check against config.root, with this release's pins", () => {
		const root = project({ emdash: "1.4.0", "@emdash-cms/cloudflare": "1.5.0", astro: "7.3.6" });
		const setup = otta({ template: 1, env: {} }).hooks["astro:config:setup"] as (
			o: unknown,
		) => void;
		expect(() => setup({ config: { root: pathToFileURL(`${root}/`) } })).toThrow(
			/emdash: expected 1\.5\.0, found 1\.4\.0/,
		);
	});

	test("the repository's staging site, which consumes the store by workspace, passes", () => {
		expect(() => assertPeerVersions(path.join(PKG, "..", "staging"))).not.toThrow();
	});

	// ADR-0046: @urumi.ai/otta-mcp is an OPTIONAL peer, checked only for a site that opts in.
	const mcpPins = { ...pins, "@urumi.ai/otta-mcp": "0.2.0" };
	const peersOk = { emdash: "1.5.0", "@emdash-cms/cloudflare": "1.5.0", astro: "7.3.6" };

	test("without mcp, @urumi.ai/otta-mcp is not checked, installed or not", () => {
		expect(() => assertPeerVersions(project(peersOk), mcpPins, "0.2.0")).not.toThrow();
		const stale = project({ ...peersOk, "@urumi.ai/otta-mcp": "0.1.0" });
		expect(() => assertPeerVersions(stale, mcpPins, "0.2.0", { mcp: false })).not.toThrow();
	});

	test("mcp: true with @urumi.ai/otta-mcp missing names the package to install", () => {
		const root = project(peersOk);
		expect(() => assertPeerVersions(root, mcpPins, "0.2.0", { mcp: true })).toThrow(
			"otta({ mcp: true }) needs @urumi.ai/otta-mcp installed",
		);
	});

	test("mcp: true checks @urumi.ai/otta-mcp against its pin like any other peer", () => {
		const stale = project({ ...peersOk, "@urumi.ai/otta-mcp": "0.1.0" });
		expect(() => assertPeerVersions(stale, mcpPins, "0.2.0", { mcp: true })).toThrow(
			/@urumi\.ai\/otta-mcp: expected 0\.2\.0, found 0\.1\.0/,
		);
		const ok = project({ ...peersOk, "@urumi.ai/otta-mcp": "0.2.0" });
		expect(() => assertPeerVersions(ok, mcpPins, "0.2.0", { mcp: true })).not.toThrow();
	});

	test("otta({ mcp: true })'s setup hook runs the otta-mcp check against config.root", () => {
		const root = project(peersOk);
		const opted = otta({ template: 1, mcp: true, env: {} }).hooks["astro:config:setup"] as (
			o: unknown,
		) => void;
		expect(() => opted({ config: { root: pathToFileURL(`${root}/`) } })).toThrow(
			"otta({ mcp: true }) needs @urumi.ai/otta-mcp installed",
		);
	});
});

/** The error `otta()`'s setup hook throws for `root`, with a sender set and
 *  `custom.jsonc` named as the wrangler config. */
function setupError(root: string): Error {
	const setup = otta({
		template: 1,
		emailFrom: "store@example.com",
		wranglerConfig: "custom.jsonc",
		env: {},
	}).hooks["astro:config:setup"] as (o: unknown) => void;
	try {
		setup({ config: { root: pathToFileURL(`${root}/`) } });
	} catch (e) {
		return e as Error;
	}
	return new Error("did not throw");
}

/** Issue #677: the downloads and email guards read ONE file, the one the site
 *  named (`wranglerConfig`), through the real setup hook. */
describe("the wrangler guards in the config:setup hook", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	/** A project root holding only `custom.jsonc`, with the peers this package
	 *  resolves itself, so the peer check passes and the guards run next. */
	function projectWith(wranglerText: string): string {
		const root = mkdtempSync(path.join(tmpdir(), "otta-wrangler-"));
		dirs.push(root);
		const { peerDependencies } = JSON.parse(
			readFileSync(path.join(PKG, "package.json"), "utf8"),
		) as { peerDependencies: Record<string, string> };
		for (const name of Object.keys(peerDependencies)) {
			const manifest = path.join(PKG, "node_modules", ...name.split("/"), "package.json");
			const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
			const pkgDir = path.join(root, "node_modules", ...name.split("/"));
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, version }));
		}
		writeFileSync(path.join(root, "custom.jsonc"), wranglerText);
		return root;
	}

	test("both guards check the site's file, and no wrangler.jsonc is read beside it", () => {
		// The email guard: no wrangler.jsonc exists here, and the error names the
		// file the site chose, never a re-chosen one.
		expect(setupError(projectWith("{}")).message).toMatch(
			/OTTA_EMAIL_FROM is set but custom\.jsonc declares no send_email/,
		);
		// The downloads guard, on the same file.
		const shared = `{
	"send_email": [{ "name": "EMAIL" }],
	"r2_buckets": [
		{ "binding": "MEDIA", "bucket_name": "same" },
		{ "binding": "DOWNLOADS", "bucket_name": "same" }
	]
}`;
		const downloads = setupError(projectWith(shared)).message;
		expect(downloads).toMatch(/custom\.jsonc/);
		expect(downloads).not.toMatch(/send_email|ENOENT/);
	});
});

describe("build settings read while the config loads", () => {
	test("a leftover STRIPE_PUBLIC_KEY fails, never echoing the value (#498)", () => {
		expect(() => otta({ template: 1, env: { STRIPE_PUBLIC_KEY: "pk_test_SECRETISH" } })).toThrow(
			/no longer read.*Stripe publishable key/s,
		);
		expect(() =>
			otta({ template: 1, env: { STRIPE_PUBLIC_KEY: "pk_test_SECRETISH" } }),
		).not.toThrow(/SECRETISH/);
	});

	test("an option wins over the environment, and both are validated", () => {
		expect(() => otta({ template: 1, env: { OTTA_EXTRA_ALLOWED_HOSTS: "localhost" } })).toThrow(
			/OTTA_EXTRA_ALLOWED_HOSTS/,
		);
		expect(() =>
			otta({
				template: 1,
				extraAllowedHosts: "api.example.com",
				env: { OTTA_EXTRA_ALLOWED_HOSTS: "localhost" },
			}),
		).not.toThrow();
		expect(() => otta({ template: 1, emailFrom: "not-an-address", env: {} })).toThrow(
			/OTTA_EMAIL_FROM/,
		);
	});

	test("the playground never reads a sender", () => {
		expect(() =>
			otta({ template: 1, playground: true, env: { OTTA_EMAIL_FROM: "not-an-address" } }),
		).not.toThrow();
	});
});

describe("assertSeedFound", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("passes for package.json → emdash.seed, seed/seed.json or .emdash/seed.json", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-seed-"));
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ emdash: { seed: path.relative(dir, OTTA_SEED) } }),
		);
		expect(() => assertSeedFound(dir)).not.toThrow();
		writeFileSync(path.join(dir, "package.json"), "{}");
		mkdirSync(path.join(dir, "seed"));
		writeFileSync(path.join(dir, "seed", "seed.json"), "{}");
		expect(() => assertSeedFound(dir)).not.toThrow();
	});

	test("fails, naming the fix, when EmDash would fall back to its own seed", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-seed-"));
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ emdash: { seed: "nope.json" } }),
		);
		expect(() => assertSeedFound(dir)).toThrow(
			/no products collection[\s\S]*node_modules\/@urumi\.ai\/otta-store\/seed\/seed\.json/,
		);
	});
});

describe("package files", () => {
	test("packageRoot is this package, from src/ and from anywhere below it", () => {
		expect(packageRoot()).toBe(PKG);
		expect(packageRoot(path.join(PKG, "src", "lib"))).toBe(PKG);
	});

	test("the static files pages and the seed name by URL are all shipped", () => {
		expect(readdirSync(path.join(PUBLIC_DIR, "scripts")).toSorted()).toEqual([
			"add-to-cart-key.js",
			"playground-star.js",
			"region-picker.js",
		]);
		// The sample products' photographs, which the seed's images point at.
		const seed = readFileSync(OTTA_SEED, "utf8");
		for (const src of seed.match(/\/playground-products\/[a-z-]+\.jpg/g) ?? []) {
			expect(publicFileFor(src), src).toBeDefined();
		}
		expect(seed).toContain("/playground-products/");
	});

	test("publicFileFor serves only files inside the package's public/", () => {
		expect(publicFileFor("/scripts/region-picker.js?v=1")).toBe(
			path.join(PUBLIC_DIR, "scripts", "region-picker.js"),
		);
		expect(publicFileFor("/scripts")).toBeUndefined();
		expect(publicFileFor("/scripts/nope.js")).toBeUndefined();
		expect(publicFileFor("/../package.json")).toBeUndefined();
		expect(publicFileFor("/%2e%2e/package.json")).toBeUndefined();
		expect(publicFileFor("/scripts/..%2f..%2fpackage.json")).toBeUndefined();
	});
});

describe("the runtime source a site's Vite build compiles from node_modules", () => {
	// Astro's env plugin scans each module's TEXT. One mention of import.meta.env
	// that is not a `.KEY` member read — comments included — makes it inline every
	// build variable whose name appears in that module into the Worker. The
	// build-time modules run in Node and are never bundled into the Worker.
	const BUILD_TIME_ONLY = new Set(["integration.ts", path.join("lib", "build-path-scrub.ts")]);

	test("names import.meta.env only as a `.KEY` member read, in code and comments", () => {
		const offenders: string[] = [];
		const src = path.join(PKG, "src");
		for (const file of readdirSync(src, { recursive: true }).map(String)) {
			if (!/\.(ts|astro)$/.test(file) || BUILD_TIME_ONLY.has(file)) continue;
			readFileSync(path.join(src, file), "utf8")
				.split("\n")
				.forEach((line, index) => {
					if (/import\.meta\.env(?!\.[A-Z_]+\b)/.test(line)) {
						offenders.push(`${file}:${String(index + 1)}`);
					}
				});
		}
		expect(offenders).toEqual([]);
	});
});

describe("assertLiveConfig", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	const SITE_FILE = [
		'import { defineLiveCollection } from "astro:content";',
		'import { ottaLiveCollections } from "@urumi.ai/otta-store/live-config";',
		"export const collections = ottaLiveCollections(defineLiveCollection);",
	].join("\n");

	test("passes a site file that calls defineLiveCollection itself", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-live-"));
		mkdirSync(path.join(dir, "src"));
		writeFileSync(path.join(dir, "src", "live.config.ts"), SITE_FILE);
		expect(() => assertLiveConfig(dir)).not.toThrow();
	});

	test("fails a missing file, and a re-export of finished collections, saying what to write", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-live-"));
		mkdirSync(path.join(dir, "src"));
		expect(() => assertLiveConfig(dir)).toThrow(/ottaLiveCollections\(defineLiveCollection\)/);
		writeFileSync(
			path.join(dir, "src", "live.config.ts"),
			'export { collections } from "@urumi.ai/otta-store/live-config";',
		);
		expect(() => assertLiveConfig(dir)).toThrow(/defineLiveCollection to that file only/);
	});

	test("a commented-out call does not count", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-live-"));
		mkdirSync(path.join(dir, "src"));
		for (const commented of [
			`// export const collections = ottaLiveCollections(defineLiveCollection);\nexport const collections = {};`,
			`/* export const collections = ottaLiveCollections(defineLiveCollection); */\nexport const collections = {};`,
		]) {
			writeFileSync(path.join(dir, "src", "live.config.ts"), commented);
			expect(() => assertLiveConfig(dir)).toThrow(/must define the store's live collections/);
		}
	});

	test("the store's module is NAMED live.config.ts: defineLiveCollection checks its caller's file", () => {
		const pkg = JSON.parse(readFileSync(path.join(PKG, "package.json"), "utf8")) as {
			exports: Record<string, string>;
			publishConfig: { exports: Record<string, unknown> };
		};
		expect(pkg.exports["./live-config"]).toBe("./src/live.config.ts");
		expect(pkg.publishConfig.exports["./live-config"]).toBe("./src/live.config.ts");
	});

	test("the store's own module never imports defineLiveCollection as a value", () => {
		const source = readFileSync(path.join(PKG, "src", "live.config.ts"), "utf8");
		expect(source).toMatch(/^import type \{ defineLiveCollection \} from "astro:content";$/m);
		expect(source).not.toMatch(/^import \{[^}]*defineLiveCollection[^}]*\} from "astro:content"/m);
	});
});

describe("text the package ships to a site that is not this repository", () => {
	test("no code line (comments aside) names sites/staging or sites/store", () => {
		const offenders: string[] = [];
		for (const dir of ["src", "scripts"]) {
			const root = path.join(PKG, dir);
			for (const file of readdirSync(root, { recursive: true }).map(String)) {
				if (!/\.(ts|astro)$/.test(file)) continue;
				readFileSync(path.join(root, file), "utf8")
					.split("\n")
					.forEach((line, index) => {
						const code = line.trim();
						if (/^(\*|\/\/|\/\*)/.test(code)) return;
						if (/sites\/(staging|store)\b/.test(code))
							offenders.push(`${dir}/${file}:${String(index + 1)}`);
					});
			}
		}
		expect(offenders).toEqual([]);
	});
});

describe("the package's public files never replace the site's", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("a site public/ file at one of the store's paths is named and refused", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-public-"));
		mkdirSync(path.join(dir, "scripts"));
		writeFileSync(path.join(dir, "scripts", "region-picker.js"), "mine");
		writeFileSync(path.join(dir, "scripts", "mine.js"), "mine");
		writeFileSync(path.join(dir, "favicon.ico"), "");
		expect(publicCollisions(dir)).toEqual(["scripts/region-picker.js"]);
		expect(() => assertNoPublicCollisions(dir)).toThrow(/\/scripts\/region-picker\.js/);
	});

	test("no site public/ (or no overlap) passes", () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-public-"));
		expect(() => assertNoPublicCollisions(path.join(dir, "nope"))).not.toThrow();
		writeFileSync(path.join(dir, "robots.txt"), "");
		expect(() => assertNoPublicCollisions(dir)).not.toThrow();
	});

	test("the build copy refuses to overwrite a file already in the client output", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-client-"));
		const integration = otta({ template: 1, env: {} });
		const done = integration.hooks["astro:config:done"] as (o: unknown) => void;
		const buildDone = integration.hooks["astro:build:done"] as () => Promise<void>;
		done({ config: { build: { client: pathToFileURL(`${dir}/`) } } });
		await buildDone();
		expect(readFileSync(path.join(dir, "scripts", "region-picker.js"), "utf8")).toBe(
			readFileSync(path.join(PUBLIC_DIR, "scripts", "region-picker.js"), "utf8"),
		);
		// A second copy finds every file already there and must not overwrite it.
		writeFileSync(path.join(dir, "scripts", "region-picker.js"), "the site's own");
		await expect(buildDone()).rejects.toThrow(/already has \/\S+, which the store ships/);
		expect(readFileSync(path.join(dir, "scripts", "region-picker.js"), "utf8")).toBe(
			"the site's own",
		);
	});

	test("a second build into the same directory passes on its own leftovers (emptyOutDir: false)", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-client-"));
		const integration = otta({ template: 1, env: {} });
		const done = integration.hooks["astro:config:done"] as (o: unknown) => void;
		const buildDone = integration.hooks["astro:build:done"] as () => Promise<void>;
		done({ config: { build: { client: pathToFileURL(`${dir}/`) } } });
		await buildDone();
		await expect(buildDone()).resolves.toBeUndefined();
		// A real collision is still caught on that second run: same path, other content.
		writeFileSync(path.join(dir, "scripts", "region-picker.js"), "the site's own");
		await expect(buildDone()).rejects.toThrow(/already has \/\S+, which the store ships/);
		// ...and the message names the other cause: a dist/ not emptied across an upgrade.
		await expect(buildDone()).rejects.toThrow(/emptyOutDir: false.*upgrade.*empty `dist\/`/s);
	});

	test("a copy error other than EEXIST is reported as itself, not as a collision", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "otta-client-"));
		// A read-only scripts/ directory: mkdir succeeds (it exists), copyFile fails EACCES.
		const scripts = path.join(dir, "scripts");
		mkdirSync(scripts);
		chmodSync(scripts, 0o500);
		try {
			const integration = otta({ template: 1, env: {} });
			const done = integration.hooks["astro:config:done"] as (o: unknown) => void;
			const buildDone = integration.hooks["astro:build:done"] as () => Promise<void>;
			done({ config: { build: { client: pathToFileURL(`${dir}/`) } } });
			const error = await buildDone().then(
				() => undefined,
				(e: unknown) => e as NodeJS.ErrnoException,
			);
			expect(error?.code).toBe("EACCES");
			expect(error?.message).not.toMatch(/which the store ships itself/);
		} finally {
			chmodSync(scripts, 0o700);
		}
	});

	test("in dev, only GET and HEAD are answered from public/", () => {
		type Handler = (
			req: { url?: string; method?: string },
			res: { setHeader(n: string, v: string): void; end(b: Buffer): void },
			next: () => void,
		) => void;
		let handler: Handler | undefined;
		publicFilesDevPlugin().configureServer({
			middlewares: { use: (h: Handler) => (handler = h) },
		});
		const call = (method: string) => {
			const out = { next: false, body: undefined as Buffer | undefined, type: "" };
			handler?.(
				{ url: "/scripts/region-picker.js", method },
				{ setHeader: (_n, v) => (out.type = v), end: (b) => (out.body = b) },
				() => (out.next = true),
			);
			return out;
		};
		expect(call("POST").next).toBe(true);
		expect(call("PUT").next).toBe(true);
		const get = call("GET");
		expect(get.next).toBe(false);
		expect(get.type).toMatch(/^text\/javascript/);
		expect(get.body?.length).toBeGreaterThan(0);
		const head = call("HEAD");
		expect(head.next).toBe(false);
		expect(head.body?.length).toBe(0);
	});
});

describe("one copy of each runtime in a site (ADR-0045)", () => {
	const pkg = JSON.parse(readFileSync(path.join(PKG, "package.json"), "utf8")) as {
		dependencies?: Record<string, string>;
		peerDependencies: Record<string, string>;
		devDependencies: Record<string, string>;
	};
	// The site installs these itself (EmDash's generated modules import them from
	// the project root). As dependencies, a site on another version would get a
	// second copy nested under this package: two EmDash runtimes in one Worker.
	const RUNTIMES = [
		"emdash",
		"@emdash-cms/cloudflare",
		"astro",
		"@astrojs/cloudflare",
		"@astrojs/react",
		"react",
		"react-dom",
		"@urumi.ai/otta-plugin",
		"@urumi.ai/otta-admin-react",
	];

	test("each is a peer, never a dependency, and the workspace still has it for its own build", () => {
		for (const name of RUNTIMES) {
			expect(pkg.peerDependencies[name], name).toBeDefined();
			expect(pkg.dependencies?.[name], name).toBeUndefined();
			expect(pkg.devDependencies[name], name).toBeDefined();
		}
	});

	test("EmDash and its Cloudflare package are pinned exactly; the rest to the tested minor", () => {
		expect(pkg.peerDependencies["emdash"]).toBe("1.5.0");
		expect(pkg.peerDependencies["@emdash-cms/cloudflare"]).toBe("1.5.0");
		for (const name of ["astro", "@astrojs/cloudflare", "@astrojs/react", "react", "react-dom"]) {
			expect(pkg.peerDependencies[name], name).toMatch(/^~\d+\.\d+\.\d+$/);
			// The workspace builds and tests against the same range it declares.
			expect(pkg.devDependencies[name], name).toBe(pkg.peerDependencies[name]);
		}
		// pnpm publishes workspace:* as the exact version.
		expect(pkg.peerDependencies["@urumi.ai/otta-plugin"]).toBe("workspace:*");
		expect(pkg.peerDependencies["@urumi.ai/otta-admin-react"]).toBe("workspace:*");
	});

	test("@urumi.ai/otta-mcp is an OPTIONAL peer (ADR-0046): a site that does not opt in never installs it", () => {
		const manifest = pkg as typeof pkg & {
			peerDependenciesMeta?: Record<string, { optional?: boolean }>;
		};
		expect(pkg.peerDependencies["@urumi.ai/otta-mcp"]).toBe("workspace:*");
		expect(manifest.peerDependenciesMeta?.["@urumi.ai/otta-mcp"]).toEqual({ optional: true });
		expect(pkg.dependencies?.["@urumi.ai/otta-mcp"]).toBeUndefined();
		expect(pkg.devDependencies["@urumi.ai/otta-mcp"]).toBe("workspace:*");
		// The only optional one: every runtime above is required.
		expect(Object.keys(manifest.peerDependenciesMeta ?? {})).toEqual(["@urumi.ai/otta-mcp"]);
	});
});
