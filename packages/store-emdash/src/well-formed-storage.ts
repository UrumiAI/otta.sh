/**
 * The storage half of security review R3-B, X1: text Postgres cannot read.
 *
 * THE FAULT. The host stores a document as `JSON.stringify` text, which spells a
 * lone UTF-16 surrogate `"\ud800"` and U+0000 `"\u0000"`. On Postgres, every
 * `where`, `orderBy`, cursor and `updateIf` the host builds reads the row through
 * `(data)::jsonb`, and `jsonb` refuses both escapes — for every row of the
 * collection in scope, not only the rows the query wanted. So ONE such document
 * (an anonymous guest's ship-to city, say) made `listOrders` and the expiry
 * sweep's `listExpirable` throw for the whole store. SQLite and D1 read both
 * escapes, so the fault was Postgres-only.
 *
 * THE GUARD, two halves, both here so no adapter has to remember either:
 *
 * - **WRITES REPAIR, ON POSTGRES.** `put`, `compareAndSet` and `updateIf`'s `set`
 *   pass the document through `repairIllFormedText` (each offending code unit
 *   becomes U+FFFD) and log the collection, a short hash of the id, and the path
 *   (keys that may be shopper text appear as `(key #n)`). Only on Postgres
 *   (#447): SQLite and D1 read such text fine, and there a repair could RE-KEY a
 *   legacy document — `inventory` and `sku_owners` are keyed by the raw sku a
 *   product stores, and SQLite keeps that raw id forever, so a product whose
 *   `sku` field was repaired would point at a row that does not exist. On
 *   Postgres the driver already folded every such id to U+FFFD on the way in, so
 *   the repaired field is exactly the id's spelling. Elsewhere the write stores
 *   the text as given and logs the same line. The guard cannot see the dialect
 *   (the host's collections expose no database handle), so it ASKS, once per
 *   collection and only when a write first carries such text: `get("\u0000")`,
 *   which Postgres refuses (22021) and SQLite and D1 answer `null`. Only that
 *   refusal makes a write repair. A probe that fails any other way proves
 *   nothing, so that write stores the text AS GIVEN (said once per process, with
 *   no data) and the next one asks again: on SQLite or D1 a repair could re-key a
 *   legacy id for good, while text left as given on Postgres is healed by the
 *   first read that trips on it (READS HEAL, below). Repair, NOT refusal, at this
 *   layer, deliberately: a refusal here would make a document that ALREADY holds
 *   such text — written before this guard — unwritable forever, and an order that
 *   can never be expired or paid holds its stock for good, which is the outage
 *   this exists to end. The refusal a person can act on is the boundary's job
 *   (the plugin's `commerce-input.ts` and route parsers); a repair logged here is
 *   a boundary gap to close, not a normal path.
 * - **READS HEAL.** When `query`, `count` or `updateIf` fails with Postgres's
 *   "cannot read this JSON" error, the guard pages the collection with NO `where`
 *   and NO `orderBy` — the one query shape the host never casts — rewrites each
 *   unreadable document by compare-and-set, and runs the failed call ONCE more.
 *   It cannot instead skip the bad row: the cast is inside the host's SQL, before
 *   any row reaches this code, and the query API has no "ignore unreadable rows"
 *   knob. Repair-then-retry is the only resilient read the API allows. A repair
 *   that loses its compare-and-set to a real writer re-reads and retries, so a
 *   racing payment or expiry is never undone; the writer's own write was repaired
 *   on the way in anyway.
 *
 * THREE MORE RULES (review rounds 1 and 2):
 *
 * - **AN ILL-FORMED ID CAN NEVER CREATE A ROW.** `put` and a create-if-absent
 *   `compareAndSet` (null revision) refuse it with {@link IllFormedIdError}.
 *   Repairing it would BE the bug: on Postgres the driver already rewrites a lone
 *   surrogate to U+FFFD, so `"x\uD800"` and `"x\uDC00"` name one row and the
 *   second write silently overwrites the first. A method that addresses an
 *   EXISTING row — `get`, `getVersioned`, `delete`, `compareAndDelete`, a
 *   `compareAndSet` with a revision, the update-only `updateIf` — passes the id
 *   through unchanged, as before this guard: an id built from a LEGACY document's
 *   stored text (a reservation's sku, a buyer's email) must still reach its row,
 *   or a hold whose sku was stored ill-formed could never be released (review
 *   round 2, A R2-A1). A NUL in such an id answers "absent" on Postgres, which
 *   refuses it as a parameter and so can hold no such row.
 * - **`where` OPERANDS MATCH BOTH SPELLINGS.** An ill-formed string operand
 *   matches its repaired text (how this guard stores it) AND its raw text (how a
 *   legacy SQLite or D1 row still holds it — nothing heals there), as an `in`.
 *   A raw spelling holding NUL is left out: Postgres refuses it (22021), and its
 *   driver folds a lone surrogate anyway. A range or prefix operand has one
 *   value, so it matches the repaired text only. On SQLite and D1 that means it
 *   does NOT match a row whose text is stored raw, and since #447 that is every
 *   row written there, not only legacy ones (writes repair on Postgres only).
 *   The admin order search's `startsWith` is one such operand: a search holding
 *   a lone surrogate does not find a SQLite or D1 order whose text holds the
 *   same one (#478). Nothing a sweep or checkout depends on ranges over
 *   shopper text.
 * - **KEYS NEVER MERGE.** Two object keys that repair to the same text keep one
 *   entry (see `repairIllFormedText`) and the drop is logged as an error. The key
 *   that was already well formed wins; that assumes it was written after the
 *   boundary existed, which holds for every map a shopper can add to (their keys
 *   are token-checked ASCII), so a shopper cannot plant a winning U+FFFD key next
 *   to a legacy one (review B I1).
 * - **TWO SPELLINGS CAN REACH ONE EXISTING ROW.** A lookup by an ill-formed value
 *   can return more than one document (the repaired row and a legacy raw one), so
 *   a caller taking the first match gets either (review round 3, A I1). On
 *   Postgres two DIFFERENT ill-formed spellings (`"x\uD800"`, `"x\uDC00"`) address
 *   the one existing row stored as `"x\uFFFD"`, because the driver folds both —
 *   no more reach than sending U+FFFD itself (review round 3, B I3).
 *
 * THE HEAL'S BOOKKEEPING is per collection NAME, at module scope — not per
 * collection object, because EmDash builds a fresh `ctx.storage` for every route
 * call and hook, so object identity is per request. In production the name is the
 * whole key: the host's `ctx.storage` collections (emdash `createStorageCollection`)
 * are plain objects of closures over a private repository, exposing no database
 * handle, and the sandbox bridge exposes none either. So this assumes ONE STORE
 * PER PROCESS, which is how Otta deploys; two databases in one process (a preview
 * with its own) would share one collection's cursor and cool-down. Only a caller
 * that passes the repository itself (`PluginStorageRepository`, whose `db` and
 * `pluginId` are read structurally) gets per-database state — this package's
 * test harness does (review round 3, A R3-A1 / B L8).
 *
 * - concurrent callers of one collection share one walk, across requests; a
 *   caller whose query failed before a walk finished retries at once, without
 *   walking again (review round 2, A R2-A2);
 * - a walk that reaches its page budget remembers its cursor, and the next
 *   failing call RESUMES there, so a bad row past the budget is reached on a
 *   later call instead of never;
 * - when a walk that started at the BEGINNING reached the end having seen no
 *   unreadable row, AND the retry after it still failed, walking cannot help, so
 *   for {@link HEAL_COOL_DOWN_MS} a failing call rethrows at once instead of
 *   re-walking the collection every time. A resumed walk never saw the rows
 *   before its cursor, so it arms nothing (review B L7); nor does a clean walk
 *   whose retry answered (a writer had repaired the row first).
 *
 * Across requests on workerd, a shared walk promise could outlive a cancelled
 * request; that does not arise today (the heal fires only on Postgres, and Otta on
 * Workers uses D1). If Postgres over Hyperdrive is ever supported, bound that wait
 * (review round 2, A R2-A5). The walk runs UNMETERED when the collection offers
 * {@link UNMETERED_COLLECTION} (the sweep's query-budget proxy does): the budget
 * exists for D1's per-invocation query cap, and the heal only ever fires on a
 * Postgres error, where no such cap applies; the walk is bounded by its own page
 * budget instead.
 */
import {
	findIllFormedText,
	isWellFormedText,
	repairIllFormedText,
	toWellFormedText,
} from "@urumi.ai/otta-domain";
import { CAS_MAX_ATTEMPTS } from "./cas-retry.js";
import {
	readIdBatch,
	type QueryOptions,
	type StorageCollection,
	type WhereClause,
	type WhereValue,
} from "./storage-access.js";

/** The heal walk's page budget PER CALL: 1000 pages of 100 documents. A walk that
 *  reaches it resumes on the next failing call (see the module doc). */
export const HEAL_MAX_PAGES = 1000;

/** How long a collection whose walk repaired nothing fails fast instead of walking. */
export const HEAL_COOL_DOWN_MS = 60_000;

const HEAL_PAGE_SIZE = 100;

/**
 * The property a metering proxy (the sweep's query budget) exposes to hand the
 * guard the collection it wraps, so the heal walk is not charged to the tick.
 * `Symbol.for`, so the plugin and this package agree without importing each
 * other's instances.
 */
export const UNMETERED_COLLECTION: unique symbol = Symbol.for("otta.storage.unmetered-collection");

/**
 * Postgres's "this stored text is not JSON it can read": 22P05 (`\u0000`) or a
 * 22P02 whose message names JSON (a lone surrogate). Matched on the message as
 * well as the SQLSTATE, because an error crossing the sandbox bridge arrives as a
 * plain object that may have lost its `code`.
 */
export function isUnreadableDocumentError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code = (err as { code?: unknown }).code;
	const message = String((err as { message?: unknown }).message ?? "");
	if (code === "22P05") return true;
	return (
		/invalid input syntax for type json/i.test(message) ||
		/unsupported Unicode escape sequence/i.test(message)
	);
}

/**
 * Postgres refusing U+0000 in a bound text parameter (22021, "invalid byte
 * sequence for encoding UTF8: 0x00"). For an id it means "no such row": no
 * Postgres row can hold that id.
 */
function isNulParameterError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	if ((err as { code?: unknown }).code === "22021") return true;
	return /invalid byte sequence for encoding "UTF8": 0x00/i.test(
		String((err as { message?: unknown }).message ?? ""),
	);
}

/**
 * A short, stable tag for a document id — FNV-1a over its UTF-16 code units, 8
 * hex digits — so a log line can be matched to its document without printing the
 * id (some ids are a buyer's email). A correlation tag, not a secret: it hides
 * the id from a casual reader of the log, not from someone who can guess it.
 */
export function idTag(id: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < id.length; i++) {
		hash ^= id.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `id#${hash.toString(16).padStart(8, "0")}`;
}

/** An id that holds a lone surrogate or U+0000, refused by every method that can
 *  CREATE a row under it (`put`, and `compareAndSet` with a null revision). */
export class IllFormedIdError extends Error {
	readonly code = "STORAGE_ILL_FORMED_ID";
	readonly collection: string;
	constructor(collection: string, id: string) {
		super(
			`[otta] storage: refused a document id in '${collection}' (${idTag(id)}) that holds a ` +
				"lone surrogate or U+0000 — an id must be well-formed text",
		);
		this.name = "IllFormedIdError";
		this.collection = collection;
	}
}

/** Structural test for {@link IllFormedIdError} — survives the sandbox bridge. */
export function isIllFormedIdError(err: unknown): err is IllFormedIdError {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { code?: unknown }).code === "STORAGE_ILL_FORMED_ID"
	);
}

/** Test seams for the heal's budget and clock. Production passes none. */
export interface WellFormedGuardOptions {
	/** Pages per walk call (default {@link HEAL_MAX_PAGES}). */
	readonly maxPages?: number;
	/** Default {@link HEAL_COOL_DOWN_MS}. */
	readonly coolDownMs?: number;
	readonly now?: () => number;
}

interface HealState {
	/** The walk now running, shared by every caller of this collection. */
	running?: Promise<boolean>;
	/** Where the last walk stopped at its page budget; the next walk starts here. */
	resumeCursor?: string;
	/** Until when a failing call rethrows without walking. */
	coolUntil?: number;
	/**
	 * Walks FINISHED so far. A caller reads it before its query runs; if it has
	 * moved by the time that query has failed, a walk ran in between and may well
	 * have repaired the row — so the caller retries at once, without walking and
	 * without consulting the cool-down (review round 2, A R2-A2).
	 */
	generation: number;
	/** Whether writes to this store must be repaired (it is Postgres); unknown until
	 *  a write first carries ill-formed text (see {@link repairsWrites}). */
	repairsWrites?: boolean;
	/** Whether this store's backend compares extracted JSON text in BINARY (UTF-8
	 *  byte / Unicode code-point) order — true on SQLite/D1, false on Postgres.
	 *  Plain primitive boolean: safe to cache isolate-wide once settled. */
	binaryStringOrder?: boolean;
}

/** Maps each `guardWellFormed` wrapper back to its immediate inner collection so
 *  {@link supportsBinaryPrefixRange} can unwrap the guard structurally. */
const guardedCollections = new WeakMap<StorageCollection<unknown>, StorageCollection<unknown>>();

/**
 * In-flight cold-start dialect probes, deduplicated PER collection handle rather
 * than on module-scoped {@link HealState}. Within one request, concurrent calls
 * sharing the same collection handle coalesce to a single `get("\u0000")`; across
 * requests on Cloudflare Workers (`workerd`), each request gets a fresh
 * `ctx.storage` handle bound to its own `IoContext`, so a cancelled cold-start
 * request cannot share I/O with or deadlock subsequent requests.
 */
let binaryOrderProbes = new WeakMap<object, Promise<boolean>>();

/**
 * The heal state, at module scope (see the module doc for why not per object),
 * keyed by collection name in one process-wide map. That is the PRODUCTION path:
 * the host's `ctx.storage` collections and the sandbox bridge expose no database
 * handle, so this assumes one store per process (the module doc). Only a
 * collection that exposes its repository's `db` (a bare `PluginStorageRepository`,
 * as the test harness passes) is keyed by that database first.
 */
let healStatesByStore = new WeakMap<object, Map<string, HealState>>();
let healStatesByName = new Map<string, HealState>();

function healStateOf(target: StorageCollection<unknown>, collection: string): HealState {
	const db = (target as { db?: unknown }).db;
	const pluginId = (target as { pluginId?: unknown }).pluginId;
	let states = healStatesByName;
	if (typeof db === "object" && db !== null) {
		states = healStatesByStore.get(db) ?? new Map<string, HealState>();
		healStatesByStore.set(db, states);
	}
	const key = typeof pluginId === "string" ? `${pluginId}/${collection}` : collection;
	let state = states.get(key);
	if (state === undefined) {
		state = { generation: 0 };
		states.set(key, state);
	}
	return state;
}

/** Whether an inconclusive dialect probe has been said this process (said once). */
let inconclusiveProbeSaid = false;

/** Whether an inconclusive binary-order probe has been said this process (said once). */
let inconclusiveBinaryOrderProbeSaid = false;

/** Forget every walk's cursor and cool-down. Suites only: state is per process,
 *  and store-emdash's test setup calls this after every case. */
export function resetHealStateForTests(): void {
	healStatesByStore = new WeakMap();
	healStatesByName = new Map();
	binaryOrderProbes = new WeakMap();
	inconclusiveProbeSaid = false;
	inconclusiveBinaryOrderProbeSaid = false;
}

function unwrapGuarded(collection: StorageCollection<unknown>): StorageCollection<unknown> {
	let current = collection;
	while (true) {
		const inner = guardedCollections.get(current);
		if (inner === undefined) return current;
		current = inner;
	}
}

function warnRepaired(collection: string, id: string, path: string, why: string): void {
	// A hash of the id and a log-safe path, never the text: it is a shopper's
	// address or a buyer's email, and this line goes to the worker log.
	console.warn(
		`[otta] storage: ${collection}/${idTag(id)} held text Postgres cannot store (a lone ` +
			`surrogate or U+0000) at '${path || "(root)"}' — repaired to U+FFFD ${why}`,
	);
}

/** Repair `data`, logging (as an error) any entry dropped by a key collision. */
function repairLogged<T>(collection: string, id: string, data: T): T {
	const dropped: string[] = [];
	const repaired = repairIllFormedText(data, (path) => dropped.push(path));
	if (dropped.length > 0) {
		console.error(
			`[otta] storage: ${collection}/${idTag(id)} had object keys that repair to the same ` +
				`text; kept one entry each and DROPPED ${dropped.join(", ")}`,
		);
	}
	return repaired;
}

/** Write a repaired copy of one document, if it still needs one. */
async function healDocument(
	inner: StorageCollection<unknown>,
	collection: string,
	id: string,
): Promise<void> {
	for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
		const current = await inner.getVersioned(id);
		if (current === null) return;
		const path = findIllFormedText(current.value);
		if (path === null) return;
		const written = await inner.compareAndSet(
			id,
			current.revision,
			repairLogged(collection, id, current.value),
		);
		if (written.applied) {
			warnRepaired(collection, id, path, "on read (a query over the collection had failed)");
			return;
		}
		// Lost to a real writer: re-read. Its write went through the write half of
		// this guard, so the next read is most likely already clean.
	}
	// Every attempt lost a race. Said once, so a row the cool-down would otherwise
	// hide (review round 2, A R2-A6) leaves a trace; a later failing read retries it.
	console.error(
		`[otta] storage: gave up repairing ${collection}/${idTag(id)} after ` +
			`${String(CAS_MAX_ATTEMPTS)} attempts lost to concurrent writers; a later failing read retries it`,
	);
}

/**
 * Page the collection the one way Postgres never casts, healing as it goes —
 * from where the last budget-capped walk stopped, for at most `maxPages` pages.
 * Answers whether it walked the WHOLE collection, from the start, and saw no
 * unreadable row: the one outcome after which walking again cannot help.
 */
async function healCollection(
	inner: StorageCollection<unknown>,
	collection: string,
	state: HealState,
	options: Required<WellFormedGuardOptions>,
): Promise<boolean> {
	let cursor = state.resumeCursor;
	// Only a walk that began at the start of the collection has seen every row, so
	// only it may conclude "walking cannot help" (review B L7).
	const fromStart = cursor === undefined;
	// Rows this walk SAW unreadable — repaired by it or by a racing healer alike.
	let seen = 0;
	for (let pages = 0; pages < options.maxPages; pages++) {
		const page = await inner.query({
			limit: HEAL_PAGE_SIZE,
			...(cursor !== undefined ? { cursor } : {}),
		});
		for (const item of page.items) {
			if (findIllFormedText(item.data) === null) continue;
			seen++;
			await healDocument(inner, collection, item.id);
		}
		if (!page.hasMore || page.cursor === undefined) {
			state.resumeCursor = undefined;
			// A RESUMED walk never saw the rows before its cursor, so it proves
			// nothing (review B L7).
			return fromStart && seen === 0;
		}
		cursor = page.cursor;
		// Saved per page, so even a walk cut off mid-way (a thrown error) resumes.
		state.resumeCursor = cursor;
	}
	console.error(
		`[otta] storage: the repair walk over ${collection} reached its ` +
			`${String(options.maxPages)}-page budget; the next failing call resumes past it`,
	);
	return false;
}

/** Run a read; if Postgres could not read a stored row, heal, then run it once more. */
async function retryAfterHeal<R>(op: () => Promise<R>, heal: () => Promise<unknown>): Promise<R> {
	try {
		return await op();
	} catch (err) {
		if (!isUnreadableDocumentError(err)) throw err;
		await heal();
		return op();
	}
}

/**
 * {@link retryAfterHeal} with the collection walk's bookkeeping:
 *
 * - a walk FINISHED since `op` began (the generation moved): retry at once — the
 *   failure may predate the repair, and walking again would be useless and could
 *   set a false cool-down;
 * - a walk is RUNNING: wait for it, then retry;
 * - otherwise, cooling down: rethrow; else walk, then retry.
 *
 * The cool-down (review B L4) is armed only when a walk covered the whole
 * collection from the start, saw nothing unreadable, AND the retry still failed:
 * then walking really cannot help. A clean walk alone proves nothing — a writer
 * (a payment through this guard) may have repaired the row the failed query hit,
 * and then the retry answers.
 */
async function readHealing<R>(
	op: () => Promise<R>,
	state: HealState,
	walk: () => Promise<boolean>,
	coolingDown: () => boolean,
	armCoolDown: () => void,
): Promise<R> {
	const generation = state.generation;
	try {
		return await op();
	} catch (err) {
		if (!isUnreadableDocumentError(err)) throw err;
		if (state.generation !== generation) return op();
		if (state.running === undefined && coolingDown()) throw err;
		const walkedCleanFromStart = await walk();
		try {
			return await op();
		} catch (retryErr) {
			if (walkedCleanFromStart && isUnreadableDocumentError(retryErr)) armCoolDown();
			throw retryErr;
		}
	}
}

/**
 * Whether this store is Postgres, whose `jsonb` cannot read a lone surrogate or
 * U+0000 — the one dialect a write must repair for (see the module doc). Asked by
 * the cheapest read that tells them apart: Postgres refuses U+0000 in a bound
 * parameter (22021), SQLite and D1 look the id up and find nothing. Remembered
 * per collection once known. Only Postgres's refusal answers "repair": a probe that
 * fails any other way answers "store as given" (the one choice that cannot re-key
 * a legacy id on SQLite or D1; Postgres heals on read), is not remembered, and is
 * asked again next time.
 */
async function repairsWrites(
	target: StorageCollection<unknown>,
	state: HealState,
): Promise<boolean> {
	if (state.repairsWrites !== undefined) return state.repairsWrites;
	try {
		await target.get("\u0000");
		state.repairsWrites = false;
	} catch (err) {
		if (!isNulParameterError(err)) {
			if (!inconclusiveProbeSaid) {
				inconclusiveProbeSaid = true;
				console.warn(
					"[otta] storage: could not tell this store's dialect (the probe failed); a write " +
						"carrying a lone surrogate or U+0000 is stored as given, and the next one asks again",
				);
			}
			return false;
		}
		state.repairsWrites = true;
	}
	return state.repairsWrites;
}

/**
 * Structural Kysely adapter check: `PostgresAdapter` sets `supportsTransactionalDdl`
 * to `true`, while `SqliteAdapter` (including D1 and DO SQL) sets it to `false`.
 * Returns `undefined` when the collection exposes no Kysely handle (production
 * `ctx.storage` closures / sandbox bridge).
 */
function adapterSupportsTransactionalDdl(db: unknown): boolean | undefined {
	if (typeof db !== "object" || db === null) return undefined;
	const getExecutor = (db as { getExecutor?: unknown }).getExecutor;
	if (typeof getExecutor !== "function") return undefined;
	const executor = (getExecutor as () => unknown).call(db);
	if (typeof executor !== "object" || executor === null) return undefined;
	const adapter = (executor as { adapter?: unknown }).adapter;
	if (typeof adapter !== "object" || adapter === null) return undefined;
	const flag = (adapter as { supportsTransactionalDdl?: unknown }).supportsTransactionalDdl;
	return typeof flag === "boolean" ? flag : undefined;
}

/**
 * Whether `collection` is backed by SQLite / D1, where `json_extract` compares
 * TEXT in `BINARY` (UTF-8 byte = Unicode code-point) order so a prefix search
 * `[prefix, nextCodePointPrefix(prefix))` is semantically identical to
 * `startsWith(prefix)` and can use the declared expression index (#797).
 *
 * On Postgres, the database collation may be locale-aware (such as `en_US.utf8`,
 * the default of `postgres:16`), where punctuation is primary-ignorable and a
 * code-point range both drops matches (`ord-`..`ord.`, `3f9`..`3f:`, `buzz`..`buz{`)
 * and admits false positives (`buy` matching `bu-y`, `cafe` matching `café`).
 *
 * Accepts either a guarded (`collectionOf` / `guardWellFormed`) or raw
 * collection: any `guardWellFormed` wrapper is unwrapped structurally so
 * Postgres's 22021 refusal on U+0000 is not swallowed by `addressing()`.
 */
export async function supportsBinaryPrefixRange(
	collection: StorageCollection<unknown>,
	name: string,
): Promise<boolean> {
	// Unwrap `guardWellFormed` structurally so Postgres's 22021 refusal reaches
	// this probe, while keeping any metering proxy on `probeTarget` so a cold-start
	// D1 probe is accounted against a sweep's query budget. Unwrap
	// `UNMETERED_COLLECTION` only for state/adapter inspection.
	const probeTarget = unwrapGuarded(collection);
	const stateTarget = unwrapGuarded(
		(probeTarget as { [UNMETERED_COLLECTION]?: StorageCollection<unknown> })[
			UNMETERED_COLLECTION
		] ?? probeTarget,
	);
	const state = healStateOf(stateTarget, name);
	if (state.binaryStringOrder !== undefined) return state.binaryStringOrder;
	if (state.repairsWrites !== undefined) {
		state.binaryStringOrder = !state.repairsWrites;
		return state.binaryStringOrder;
	}
	const transactionalDdl = adapterSupportsTransactionalDdl((stateTarget as { db?: unknown }).db);
	if (transactionalDdl !== undefined) {
		state.binaryStringOrder = !transactionalDdl;
		return state.binaryStringOrder;
	}
	const existing = binaryOrderProbes.get(probeTarget);
	if (existing !== undefined) return existing;
	let settled = false;
	const probe = (async (): Promise<boolean> => {
		try {
			await probeTarget.get("\u0000");
			state.binaryStringOrder = true;
			state.repairsWrites = false;
			return true;
		} catch (err) {
			if (isNulParameterError(err)) {
				state.binaryStringOrder = false;
				state.repairsWrites = true;
				return false;
			}
			// Inconclusive (transient error): do not cache; stay on `startsWith`.
			if (!inconclusiveBinaryOrderProbeSaid) {
				inconclusiveBinaryOrderProbeSaid = true;
				console.warn(
					"[otta] storage: could not tell this store's dialect (the probe failed); prefix " +
						"searches stay on startsWith, and the next one asks again",
				);
			}
			return false;
		} finally {
			settled = true;
			binaryOrderProbes.delete(probeTarget);
		}
	})();
	if (!settled) binaryOrderProbes.set(probeTarget, probe);
	return probe;
}

/**
 * The document as it should be stored: on Postgres with its ill-formed text
 * repaired, elsewhere as given (see the module doc) — the same reference when
 * clean, and logged either way, since it is a boundary gap.
 */
async function writableData<T>(
	target: StorageCollection<unknown>,
	state: HealState,
	collection: string,
	id: string,
	data: T,
): Promise<T> {
	const path = findIllFormedText(data);
	if (path === null) return data;
	if (!(await repairsWrites(target, state))) {
		console.warn(
			`[otta] storage: ${collection}/${idTag(id)} was written with a lone surrogate or U+0000 ` +
				`at '${path || "(root)"}' — stored as given (this store reads it, and a repair could ` +
				"re-key a legacy id); the caller's boundary should have refused it",
		);
		return data;
	}
	warnRepaired(collection, id, path, "on write — the caller's boundary should have refused it");
	return repairLogged(collection, id, data);
}

/**
 * The spellings a string operand must match: the repaired text (how the guard
 * stores it now) and, when that differs, the raw text too — a legacy SQLite or D1
 * row written before the guard still holds it raw (review round 2, A R2-A3). A raw
 * spelling holding U+0000 is left out: Postgres refuses it as a parameter (22021),
 * and no Postgres row can hold it anyway.
 */
export function spellingsOf(text: string): string[] {
	const repaired = toWellFormedText(text);
	if (repaired === text || text.includes("\u0000")) return [repaired];
	return [repaired, text];
}

function widenedOperand(value: WhereValue): WhereValue {
	if (typeof value === "string") {
		const spellings = spellingsOf(value);
		return spellings.length === 1 ? (spellings[0] as string) : { in: spellings };
	}
	if (typeof value === "object" && value !== null && "in" in value) {
		const entries: ReadonlyArray<string | number> = value.in;
		const list = entries.flatMap(
			(entry): Array<string | number> => (typeof entry === "string" ? spellingsOf(entry) : [entry]),
		);
		return { in: [...new Set(list)] };
	}
	// A range or a prefix has one operand, so it matches the repaired text only.
	return repairIllFormedText(value);
}

/**
 * A `where` whose string operands also match the text as the guard stores it:
 * each ill-formed operand matches its repaired spelling AND its raw one (see
 * {@link spellingsOf}). Keys repair as stored keys do. The same reference when
 * clean.
 */
function repairedWhere(where: WhereClause | undefined): WhereClause | undefined {
	if (where === undefined || findIllFormedText(where) === null) return where;
	const entries = Object.entries(where);
	// Keys first, by the stored-document rule (one survivor per repaired key),
	// carrying each survivor's original position.
	const keepers = repairIllFormedText(Object.fromEntries(entries.map(([key], i) => [key, i])));
	const out: WhereClause = {};
	for (const [key, position] of Object.entries(keepers)) {
		out[key] = widenedOperand((entries[position] as [string, WhereValue])[1]);
	}
	return out;
}

function repairedQuery(options: QueryOptions | undefined): QueryOptions | undefined {
	if (options?.where === undefined) return options;
	const where = repairedWhere(options.where);
	return where === options.where ? options : { ...options, where };
}

/**
 * `inner`, guarded: creating ids refused, writes and `where` operands repaired,
 * reads healed. Every adapter receives its collections through `collectionOf`, which
 * applies this, so the guard covers the whole storage surface by construction.
 */
export function guardWellFormed<T>(
	inner: StorageCollection<T>,
	collection: string,
	options: WellFormedGuardOptions = {},
): StorageCollection<T> {
	const settings: Required<WellFormedGuardOptions> = {
		maxPages: options.maxPages ?? HEAL_MAX_PAGES,
		coolDownMs: options.coolDownMs ?? HEAL_COOL_DOWN_MS,
		now: options.now ?? Date.now,
	};
	/** The collection the heal reads and writes: past any metering proxy. */
	const healTarget = (): StorageCollection<unknown> =>
		(inner as { [UNMETERED_COLLECTION]?: StorageCollection<unknown> })[UNMETERED_COLLECTION] ??
		(inner as StorageCollection<unknown>);
	const state = healStateOf(healTarget(), collection);
	const healAll = (): Promise<boolean> => {
		if (state.running !== undefined) return state.running;
		const walk = healCollection(healTarget(), collection, state, settings).finally(() => {
			state.generation++;
			state.running = undefined;
		});
		state.running = walk;
		return walk;
	};
	/** `data` as this store should hold it (see {@link writableData}). */
	const writable = <D>(id: string, data: D): Promise<D> =>
		writableData(healTarget(), state, collection, id, data);
	const coolingDown = (): boolean =>
		state.coolUntil !== undefined && settings.now() < state.coolUntil;
	const armCoolDown = (): void => {
		state.coolUntil = settings.now() + settings.coolDownMs;
	};
	/**
	 * Run a CREATING write only for a well-formed id; otherwise reject with the
	 * typed error. A method that addresses an EXISTING row passes its id through
	 * unchanged instead (see the module doc).
	 */
	const creating = <R>(id: string, op: () => Promise<R>): Promise<R> =>
		isWellFormedText(id) ? op() : Promise.reject(new IllFormedIdError(collection, id));
	/**
	 * Run a write or read that addresses an EXISTING row, its id unchanged. A NUL
	 * in the id is the one case Postgres refuses outright (22021) rather than
	 * folding; no row there can hold it, so the answer is `absent`, as on `main`
	 * for every other missing row. SQLite and D1 look the raw id up as before.
	 */
	const addressing = <R>(id: string, op: () => Promise<R>, absent: R): Promise<R> =>
		id.includes("\u0000")
			? op().catch((err: unknown) => {
					if (isNulParameterError(err)) return absent;
					throw err;
				})
			: op();

	const get = (id: string) => addressing(id, () => inner.get(id), null);
	const bulk = inner.getMany?.bind(inner);
	const wrapper: StorageCollection<T> = {
		get,
		...(bulk && {
			async getMany(ids: string[]) {
				if (ids.every(isWellFormedText)) return bulk(ids);
				// Postgres rejects a NUL parameter and folds lone surrogates, which
				// would either fail the entire batch or return a different Map key.
				// Keep legacy ids under the same addressing rule as a single read.
				return readIdBatch({ get }, ids);
			},
		}),
		getVersioned: (id) => addressing(id, () => inner.getVersioned(id), null),
		delete: (id) => addressing(id, () => inner.delete(id), false),
		compareAndDelete: (id, expectedRevision) =>
			addressing(id, () => inner.compareAndDelete(id, expectedRevision), { applied: false }),
		// `return await`, not a bare return: a store call can return an already-rejected
		// promise (an async method that throws before its first await), and a bare
		// return attaches its handler one microtask late, which workerd reports as an
		// unhandled rejection although the caller catches it.
		put: (id, data) => creating(id, async () => await inner.put(id, await writable(id, data))),
		compareAndSet: (id, expectedRevision, data) => {
			const write = async () =>
				await inner.compareAndSet(id, expectedRevision, await writable(id, data));
			// A null revision is create-if-absent; a revision names a row that exists.
			return expectedRevision === null
				? creating(id, write)
				: addressing(id, write, { applied: false });
		},
		query: (queryOptions) => {
			const repaired = repairedQuery(queryOptions);
			return readHealing(() => inner.query(repaired), state, healAll, coolingDown, armCoolDown);
		},
		count: (where) => {
			const repaired = repairedWhere(where);
			return readHealing(() => inner.count(repaired), state, healAll, coolingDown, armCoolDown);
		},
		// Update-only: it never inserts, so its id addresses an existing row.
		updateIf: (id, args) => {
			const where = repairedWhere(args.where);
			// The row being updated is the likeliest unreadable one, so it is healed
			// first; a second failure means another row in scope, so the walk runs.
			return addressing(
				id,
				async () => {
					const guarded = {
						...args,
						...(where === undefined ? {} : { where }),
						...(args.set === undefined ? {} : { set: await writable(id, args.set) }),
					};
					return readHealing(
						() =>
							retryAfterHeal(
								() => inner.updateIf(id, guarded),
								() => healDocument(healTarget(), collection, id),
							),
						state,
						healAll,
						coolingDown,
						armCoolDown,
					);
				},
				{ applied: false },
			);
		},
	};
	guardedCollections.set(
		wrapper as StorageCollection<unknown>,
		inner as StorageCollection<unknown>,
	);
	return wrapper;
}
