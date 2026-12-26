/**
 * `scripts/copy-inventory-snapshot.py` against a stand-in for Wrangler that runs each
 * query on a real EmDash-migrated SQLite file, search table included, and answers in
 * Wrangler's JSON. It has never been run against a live D1 database.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { idempotencyKey } from "@urumi.ai/otta-domain";
import { FixedClock } from "@urumi.ai/otta-domain/testing";
import Database from "better-sqlite3";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import {
	collectionOf,
	EmdashInventoryStore,
	RESERVATION_INDEX_COLLECTION,
	type ReservationIndexDoc,
	uuidIdGen,
} from "../src/index.js";
import { makeSqliteStorage } from "./describe-each-dialect.js";
import {
	failCall,
	InjectedCrashError,
	isUpdateWrite,
	withCollection,
} from "./helpers/fault-injection.js";
import { requirePython3 } from "./helpers/python.js";
import { PRODUCT_COMMERCE_LAYOUT } from "./product-commerce-collections.js";

// Each test starts several Python processes, which can take seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const scriptAt = (name: string) =>
	fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url));
const COPY = scriptAt("copy-inventory-snapshot.py");
const REPORT = scriptAt("check-inventory-cutover.py");

/** Answers like `wrangler d1 execute --json`, and can write or fail before the Nth call. */
const STAND_IN = `
import json, os, sqlite3, sys, time
args = sys.argv[1:]
with open(os.environ["LOG"], "a+") as log:
    log.write(json.dumps(args) + "\\n")
    log.seek(0)
    call = len(log.readlines())
db = sqlite3.connect(os.environ["SOURCE"], isolation_level=None)
db.row_factory = sqlite3.Row
if os.environ.get("AT") == str(call):
    if "WRITE" in os.environ:
        db.execute(os.environ["WRITE"])
    if "SIGNAL" in os.environ:
        os.kill(os.getppid(), int(os.environ["SIGNAL"]))
        time.sleep(10)
    if "ANSWER" in os.environ:
        print(os.environ["ANSWER"])
        raise SystemExit(int(os.environ["STATUS"]))
db.execute("PRAGMA query_only = ON")
rows = [dict(row) for row in db.execute(args[args.index("--command") + 1])]
print(json.dumps([{"results": rows, "success": True,
                   "meta": {"rows_written": 0, "changed_db": False}}]))
`;

let db: Awaited<ReturnType<typeof makeSqliteStorage>>;
let directory: string;
let files = 0;

beforeAll(async () => {
	requirePython3();
	db = await makeSqliteStorage(PRODUCT_COMMERCE_LAYOUT);
	// What product search adds, and what makes D1 refuse an export.
	await sql`CREATE VIRTUAL TABLE _emdash_fts_products USING fts5(title)`.execute(db.db);
	directory = mkdtempSync(join(tmpdir(), "otta-snapshot-"));
	writeFileSync(join(directory, "wrangler.py"), STAND_IN);
});
beforeEach(async () => db.reset());
afterAll(async () => {
	await db?.close();
	if (directory) rmSync(directory, { recursive: true });
});

const fresh = (name: string) => join(directory, `${++files}-${name}`);

/** The store's database as a file the stand-in serves. */
async function source() {
	const path = fresh("store.sqlite");
	await sql`VACUUM INTO ${path}`.execute(db.db);
	return path;
}

const insert = (collection: string, id: string, data: string, plugin = "otta") =>
	sql`INSERT INTO _plugin_storage (plugin_id, collection, id, data)
		VALUES (${plugin}, ${collection}, ${id}, ${data})`.execute(db.db);

interface Run {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly output: string;
	readonly calls: string[][];
}

function copy(from: string, env: Record<string, string> = {}, ...args: string[]): Run {
	const output = fresh("copy.sqlite");
	const log = fresh("calls.log");
	writeFileSync(log, "");
	const result = spawnSync(
		"python3",
		[
			COPY,
			"store-db",
			output,
			"--wrangler",
			`python3 '${join(directory, "wrangler.py")}'`,
			...args,
		],
		{
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, SOURCE: from, LOG: log, ...env },
		},
	);
	expect(result.error).toBeUndefined();
	const calls = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as string[]);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr, output, calls };
}

function rowsOf(path: string) {
	const file = new Database(path, { readonly: true });
	try {
		return file
			.prepare(
				`SELECT plugin_id, collection, id, data, revision FROM _plugin_storage
				 WHERE plugin_id = 'otta' ORDER BY collection, id`,
			)
			.all();
	} finally {
		file.close();
	}
}

function edit(path: string, statement: string) {
	const file = new Database(path);
	try {
		file.exec(statement);
	} finally {
		file.close();
	}
}

function report(path: string) {
	const result = spawnSync("python3", [REPORT, path], { encoding: "utf8", timeout: 30_000 });
	return { ...JSON.parse(result.stdout), exit: result.status };
}

const store = (storage = db.storage) =>
	new EmdashInventoryStore({
		storage,
		clock: new FixedClock(new Date("2026-07-10T00:00:00.000Z")),
		idGen: uuidIdGen,
	});

test("copies an interrupted settlement so that the report finds it", async () => {
	const inventory = store();
	await inventory.seedOnHand("A", 10);
	const held = await inventory.reserve("A", 2, idempotencyKey("hold"));
	if (!held.ok) throw new Error("fixture reserve failed");
	const crash = failCall(
		collectionOf<ReservationIndexDoc>(db.storage, RESERVATION_INDEX_COLLECTION),
		isUpdateWrite,
	);
	await expect(
		store(withCollection(db.storage, RESERVATION_INDEX_COLLECTION, crash.collection)).releaseHeld(
			held.reservationId,
		),
	).rejects.toBeInstanceOf(InjectedCrashError);

	const from = await source();
	const before = copy(from);
	expect(before.stderr).not.toContain("FAILED");
	expect(before.status).toBe(0);
	expect(rowsOf(before.output)).toEqual(rowsOf(from));
	expect(report(before.output)).toMatchObject({
		exit: 1,
		rows: { inventory: 1, reservation_keys: 1, reservation_index: 1 },
		counts: { settlement_marker: 1 },
	});

	await inventory.releaseHeld(held.reservationId);
	const after = copy(await source());
	expect(report(after.output)).toMatchObject({ exit: 0, counts: {} });
});

test("asks only for Otta's six collections, read-only, and leaves one private file", async () => {
	await insert("inventory", "A", "{}");
	await insert("carts", "cart", '{"email":"shopper"}');
	await insert("inventory", "A", '{"other":"plugin"}', "another-plugin");
	const run = copy(await source(), {}, "--config", "custom.jsonc");
	expect(run.status).toBe(0);
	expect(rowsOf(run.output)).toMatchObject([{ collection: "inventory", id: "A", data: "{}" }]);
	const copied = new Database(run.output, { readonly: true });
	expect(copied.prepare("SELECT count(*) AS n FROM _plugin_storage").get()).toEqual({ n: 1 });
	copied.close();

	const fixed = ["d1", "execute", "store-db", "--remote", "--config", "custom.jsonc", "--json"];
	for (const call of run.calls) {
		expect(call.slice(0, -2)).toEqual(fixed);
		expect(call.at(-2)).toBe("--command");
		expect(call.at(-1)).toMatch(/^(SELECT|WITH) .*plugin_id = 'otta'/);
	}
	// The totals before and after, a page and its empty successor, and five empty collections.
	expect(run.calls).toHaveLength(2 + 2 + 5);
	expect(statSync(run.output).mode & 0o777).toBe(0o600);
	expect(readdirSync(directory).filter((name) => name.includes("copy.sqlite-"))).toEqual([]);
	expect(run.stdout).toContain(`check-inventory-cutover.py ${run.output}\n`);
});

test("pages by row count and by size without losing or repeating a document", async () => {
	const odd = [
		"'; DROP TABLE x; --",
		'quote"',
		"é",
		"\u{1F600}",
		"\uFFFD",
		"a%_",
		" lead",
		"line\nbreak",
	];
	for (const id of odd) await insert("sku_owners", id, JSON.stringify({ sku: id }));
	for (let i = 0; i < 1_001; i++) await insert("reservation_keys", `key-${i}`, `{"n":${i}}`);
	// Each is over the page size alone, so each has to come back by itself.
	for (const id of ["big-1", "big-2", "small"]) {
		await insert("inventory", id, JSON.stringify("x".repeat(id === "small" ? 1 : 1_000_001)));
	}
	const from = await source();
	const run = copy(from);
	expect(run.stderr).not.toContain("FAILED");
	expect(run.status).toBe(0);
	expect(rowsOf(run.output)).toEqual(rowsOf(from));
	const pages = (collection: string) =>
		run.calls.filter((call) => call.at(-1)?.includes(`collection = '${collection}'`)).length;
	expect(pages("reservation_keys")).toBe(4);
	expect(pages("inventory")).toBe(4);
	expect(pages("sku_owners")).toBe(2);
});

test("raises the report's limits only for a store larger than its defaults", () => {
	const call = (rows: number, bytes: number) =>
		spawnSync(
			"python3",
			[
				"-c",
				"import runpy, sys; print(runpy.run_path(sys.argv[1])['report_command']" +
					"('a copy.sqlite', int(sys.argv[2]), int(sys.argv[3])))",
				COPY,
				String(rows),
				String(bytes),
			],
			{ encoding: "utf8" },
		).stdout.trim();
	const plain = `python3 ${REPORT} 'a copy.sqlite'`;
	const mib = 1024 * 1024;
	expect(call(100_000, 64 * mib)).toBe(plain);
	expect(call(100_001, 1)).toBe(`${plain} --max-rows 100001 --seconds 300`);
	expect(call(1, 64 * mib + 1)).toBe(`${plain} --max-bytes 67108865 --seconds 300`);
});

test.each([
	["edits", "UPDATE _plugin_storage SET data = '{\"n\":2}' WHERE id = 'A'"],
	[
		"adds",
		"INSERT INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('otta', 'inventory', 'B', '{}')",
	],
	["deletes", "DELETE FROM _plugin_storage WHERE id = 'A'"],
])("refuses a copy when the store %s a document between pages", async (_what, write) => {
	await insert("inventory", "A", '{"n":1}');
	await insert("sku_owners", "A2", "{}");
	const run = copy(await source(), { AT: "4", WRITE: write });
	expect(run).toMatchObject({ status: 1, stdout: "" });
	expect(run.stderr).toContain("CHANGED: documents changed while they were being copied");
	expect(existsSync(run.output)).toBe(false);
});

test("compares two copies document by document and names no document", async () => {
	await insert("inventory", "SECRET-SKU", '{"n":1}');
	await insert("sku_owners", "SECRET-SKU", "{}");
	const from = await source();
	const first = copy(from);
	const quiet = copy(from, {}, "--compare", first.output);
	expect(quiet.status).toBe(0);
	expect(quiet.stdout).toContain("Nothing changed since the earlier copy.");

	// Written back to the same contents: only the revision says so.
	edit(from, "UPDATE _plugin_storage SET data = data WHERE collection = 'inventory'");
	const changed = copy(from, {}, "--compare", first.output);
	expect(changed.status).toBe(1);
	expect(changed.stderr).toContain(
		"CHANGED: documents changed since the earlier copy: inventory 1.",
	);
	expect(changed.stdout + changed.stderr).not.toContain("SECRET-SKU");
	expect(changed.stdout).not.toContain("Next:");

	const missing = copy(from, {}, "--compare", join(directory, "missing.sqlite"));
	expect(missing).toMatchObject({ status: 2, calls: [] });
});

const answer = (fields: object) => JSON.stringify([{ results: [], success: true, ...fields }]);

test.each([
	["a Wrangler error", '{"error":{"text":"not signed in"}}', "1", "not signed in"],
	["an answer that is not JSON", "Update available", "0", "one JSON result"],
	["an unsuccessful query", answer({ success: false }), "0", "successful query"],
	["a query that wrote", answer({ meta: { rows_written: 1 } }), "0", "reported as a write"],
	["a page cut short", answer({}), "0", "does not match"],
	["a row that is not an object", answer({ results: [1] }), "0", "FAILED: "],
	[
		"a document that is not text",
		answer({ results: [{ id: "A", data: [1], revision: "a" }] }),
		"0",
		"not text",
	],
])("stops on %s and leaves no file", async (_what, ANSWER, STATUS, message) => {
	await insert("inventory", "A", "{}");
	const run = copy(await source(), { AT: "2", ANSWER, STATUS });
	expect(run).toMatchObject({ status: 2, stdout: "" });
	expect(run.stderr).toContain("FAILED: ");
	expect(run.stderr).toContain(message);
	expect(existsSync(run.output)).toBe(false);
});

/** Files this run left beside the name it was given. */
const besides = (run: Run) =>
	readdirSync(directory).filter((name) => name.startsWith(`${basename(run.output)}.`));

// Every document is in the local file by the last call, which compares the totals again.
test.each(["SIGTERM", "SIGHUP", "SIGKILL"] as const)(
	"leaves nothing that passes for a copy when %s stops it before the last check",
	async (signal) => {
		await insert("inventory", "A", "{}");
		const from = await source();
		const last = copy(from).calls.length;
		const run = copy(from, { AT: String(last), SIGNAL: String(constants.signals[signal]) });
		expect(run.calls).toHaveLength(last);
		expect(run.stdout).toBe("");
		expect(existsSync(run.output)).toBe(false);
		if (signal === "SIGKILL") {
			// Nothing can clean up after this one, so what is left must not look finished.
			expect(besides(run)).toEqual([expect.stringMatching(/\.partial$/)]);
			return;
		}
		expect(run.status).toBe(2);
		expect(run.stderr).toContain("FAILED: stopped by");
		expect(besides(run)).toEqual([]);
	},
);

test("refuses an empty store, a missing Wrangler and a file that is already there", async () => {
	const empty = copy(await source());
	expect(empty.status).toBe(2);
	expect(empty.stderr).toContain("no Otta stock documents");

	await insert("inventory", "A", "{}");
	const from = await source();
	const missing = copy(from, {}, "--wrangler", "no-such-wrangler");
	expect(missing).toMatchObject({ status: 2, calls: [] });
	expect(missing.stderr).toContain("run this from the store's repository");

	const taken = copy(from);
	const again = spawnSync(
		"python3",
		[COPY, "store-db", taken.output, "--wrangler", `python3 '${join(directory, "wrangler.py")}'`],
		{ encoding: "utf8", env: { ...process.env, SOURCE: from, LOG: fresh("calls.log") } },
	);
	expect(again.status).toBe(2);
	expect(again.stderr).toContain("already exists");
	expect(rowsOf(taken.output)).toHaveLength(1);
});
