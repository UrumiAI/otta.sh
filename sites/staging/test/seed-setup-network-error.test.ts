/**
 * The demo seed finishes a fresh dev store's setup through
 * `/_emdash/api/setup/dev-bypass`. When that call throws (a network error) on
 * every try, the error must carry the real failure, not a made-up HTTP status.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { seedAuthHeaders } from "../../store/scripts/seed-demo-commerce.js";
import { SETUP_TOKEN_SECRET } from "../../store/src/lib/setup-claim-contract.js";

const LOCAL = "http://127.0.0.1:4500";
const SETUP_ATTEMPTS = 4;

let dir: string;
let devVars: string;

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "otta-dev-vars-"));
	devVars = path.join(dir, ".dev.vars");
	vi.stubEnv("EMDASH_TOKEN", "");
	vi.spyOn(console, "info").mockImplementation(() => undefined);
	writeFileSync(devVars, `${SETUP_TOKEN_SECRET}=tok\n`);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("a fresh dev store whose setup call throws a network error", () => {
	test("the error says the setup call failed with the cause, not HTTP 599", async () => {
		let setupCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.includes("/setup/dev-bypass")) {
					setupCalls++;
					// undici's real shape: a generic message, the reason on `cause`.
					throw new TypeError("fetch failed", {
						cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4500"), {
							code: "ECONNREFUSED",
						}),
					});
				}
				return new Response(null, { status: 409 });
			}),
		);

		let message = "";
		try {
			await seedAuthHeaders(LOCAL, { devVarsPath: devVars }, { retryDelayMs: 1 });
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}

		expect(setupCalls).toBe(SETUP_ATTEMPTS);
		expect(message).toContain(`finishing it (${LOCAL}/_emdash/api/setup/dev-bypass) failed:`);
		expect(message).toMatch(/failed: fetch failed .*ECONNREFUSED/);
		expect(message).toContain("connect ECONNREFUSED 127.0.0.1:4500");
		expect(message).not.toMatch(/HTTP 599/);
	});
});
