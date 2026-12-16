/**
 * Price, stock and activate the demo products the seed creates, so the
 * quickstart ends at "buy", not at "browse".
 *
 * WHY THIS SCRIPT EXISTS. em-dash's seed applier writes content through
 * `ContentRepository` directly and fires NO content hooks, so the demo products
 * never produce a `product_commerce` row — the plugin's sync hooks are simply
 * never invoked for them. That was true before "one home per field" (PR 1b) and
 * is still true after it: a seeded product is content-only. Without this step a
 * new reader lands on `/products`, sees three products, and cannot buy any of
 * them.
 *
 * WHERE IT WRITES, AND WHY THAT CHANGED (INC-D1). It used to drive the
 * standalone commerce service's REST API (`PUT /products/:id/commerce`, then
 * `POST …/commerce/activate`). Staging now runs commerce IN-PROCESS: there is no
 * service to call, commerce truth lives in em-dash plugin storage inside the
 * site's own Worker, and every write goes through the SITE. So `SITE_URL` is now
 * the only address this script needs — `COMMERCE_SERVICE_URL` and
 * `SERVICE_API_TOKEN` are gone, and one credential (the em-dash one) now covers
 * both halves of the job.
 *
 * THE WRITE PATH IS THREE SURFACES, NOT ONE, AND THE SPLIT IS DELIBERATE. The
 * in-process admin route refuses to write `title` or `active` at all — not by
 * policy check but STRUCTURALLY: `ProductEditWire` has no member for either,
 * because both are CMS-owned (ADR-0013, "one home per field"). So the flow is:
 *
 *   1. READ the row first (`otta_console_read` / `products.detail`). This is the
 *      re-run guard, and it comes FIRST — see the next paragraph, which is the
 *      whole reason the order is written down here.
 *   2. PUBLISH the product through the CMS content API, but ONLY on the path
 *      that is about to price it. That fires the plugin's own
 *      `content:afterPublish` hook, which upserts the `product_commerce` row
 *      WITH its title and opens the publish gate. This is the only door `title`
 *      and `active` have, and using it means the row is created by exactly the
 *      code path a real merchant's first publish would take. Then re-read, for
 *      the row the hook just created and the `expectedUpdatedAt` the write needs.
 *   3. SKU + price (`otta_console_act` / `products:save-identity`), then stock
 *      (`products:restock`). Both are the same envelopes the React console
 *      posts; this script is just another client of the admin route.
 *
 * Step 2 is not optional sequencing: `updateProduct` answers
 * `{ok:false, reason:"not_found"}` when no `product_commerce` row exists, so
 * pricing genuinely cannot precede the publish that creates the row.
 *
 * WHY THE READ MUST PRECEDE THE PUBLISH, AND IT IS NOT AN OPTIMISATION. A
 * publish is not a read-only probe: it opens the publish gate. A merchant who
 * priced a product and then deliberately UNPUBLISHED it would have it silently
 * put back on sale by a publish-then-decide flow — the skip would be taken one
 * call too late, after the damage. Reading first costs one extra round trip on a
 * first run (the row does not exist yet, which the console answers as
 * `ok:false` / `product:null`, mapped to `null` by `parseExistingCommerce`) and
 * makes "this script never re-activates what it did not price" structurally
 * true rather than merely claimed.
 *
 * THE TITLE IS NO LONGER THIS SCRIPT'S TO WRITE, AND THAT IS THE FIX. The old
 * revision hand-carried `title` on the upsert body because no hook fired for a
 * seeded product and a null title makes `createOrderFromCart` reject the line
 * with `PRODUCT_NOT_PRICED` — listed, priced, active and impossible to buy, with
 * the failure invisible until the last step of checkout. Publishing through the
 * CMS fires the hook, so the title arrives from its actual owner and this script
 * never becomes a second writer of it.
 *
 * THE ACTIVATE WATERMARK IS GONE FOR THE SAME REASON. The previous flow sent a
 * hand-built UNIX-epoch `contentUpdatedAt` so that every later real lifecycle
 * event would carry a strictly newer watermark and win. The publish hook carries
 * the content's OWN `updatedAt`, which is that guarantee by construction rather
 * than by a constant chosen to be older than everything.
 *
 * RE-RUNNING IS SAFE, AND IDEMPOTENCY KEYS ARE NOT WHAT MAKES IT SO. Each
 * product is READ first and skipped — before ANY write, publish included — if
 * its row already has a SKU; see `shouldPrice`. Without that read a second run
 * would silently overwrite a merchant's prices. The admin route derives its own
 * keys from the submitted payload, so a re-run with the SAME demo values does
 * dedupe — but a re-run after a merchant repriced does not, because the payload
 * differs. `shouldPrice` is the actual guard; the keys are a courtesy.
 * Re-publishing (step 2) is separately safe on the path that reaches it: em-dash
 * re-promotes the live revision and the sync hook's upsert is ordering-guarded
 * by `contentUpdatedAt`.
 *
 * WHY THE IDS COME FROM THE CMS AND NOT FROM `seed/seed.json`. **A seed entry's
 * `id` is not the stored id.** em-dash's seed applier generates a ULID for every
 * entry and keeps the declared id only as a seed-local reference
 * (`seedIdMap: seed id -> real entry id`, `packages/core/src/seed/apply.ts`), so
 * `product:otta-tee` never exists in the content database. Addressing commerce
 * with it would mint rows no CMS product will ever join to, leaving the
 * storefront showing "Not currently available for purchase" with no error
 * anywhere. So the ids are resolved from the CMS at run time, matched by SLUG.
 * `seed/seed.json` remains the source of truth for WHICH products get priced,
 * and a slug it declares that the CMS does not have is a hard error.
 *
 * USAGE
 *
 *   # after the site's seed has been applied
 *   SITE_URL=http://localhost:4321 pnpm dlx tsx@4 \
 *     sites/store/scripts/seed-demo-commerce.ts
 *
 * AUTH — ONE credential, for reads and writes alike, because everything now goes
 * through the site. Set `EMDASH_TOKEN` to an em-dash API token (sent as
 * `Authorization: Bearer …`); it needs `content:publish_own`/`publish_any` for
 * step 1 and `plugins:manage` with ADMIN scope for steps 2-3. With no token the
 * script falls back to `/_emdash/api/auth/dev-bypass`, which signs in as the dev
 * admin and does nothing else. This script alone ALSO finishes a fresh dev store's
 * setup when that sign-in answers 409 (EmDash 1.5 refuses it until setup is
 * done): it calls `setup/dev-bypass` (the sample content included, as the README
 * quickstart does), then signs in again. That route IS registered in a production
 * build — it just returns 403 there — so a deployed site needs `EMDASH_TOKEN`.
 *
 * Session-cookie auth additionally needs em-dash's CSRF header on every non-GET
 * (`X-EmDash-Request: 1`); bearer tokens are exempt from it. The script sends it
 * unconditionally on writes, which is correct for both.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	CONSOLE_ACT_INTERACTION,
	CONSOLE_READ_INTERACTION,
	OTTA_PLUGIN_ID,
	PRODUCTS_CONSOLE_RESOURCE_PREFIX,
} from "@urumi.ai/otta-plugin";
import {
	type CmsProductEntry,
	type CmsProductPage,
	type DemoRow,
	type ExistingCommerce,
	demoRows,
	parseExistingCommerce,
	priceBody,
	readCmsPage,
	restockBody,
	shouldPrice,
} from "../src/lib/demo-commerce.js";
import {
	setupClaimCookie,
	setupClaimHeaders,
	type SetupClaimSource,
} from "./setup-claim-cookie.js";

// The demo pricing and the pure steps live in `src/lib/demo-commerce.ts`, which
// the playground Worker imports too; a Worker must never import this script
// (#732). Re-exported so this module's API is what it was.
export {
	DEMO_PRICING,
	demoRows,
	parseExistingCommerce,
	priceBody,
	readCmsPage,
	restockBody,
	shouldPrice,
	type CmsProductEntry,
	type CmsProductPage,
	type DemoPricing,
	type DemoRow,
	type ExistingCommerce,
} from "../src/lib/demo-commerce.js";

interface SeedFile {
	content?: Record<string, Array<{ slug: string }>>;
}

/** The product SLUGS the seed declares — which products this script prices.
 *  Exported so a test can hold it against `DEMO_PRICING`. */
export function seededProductSlugs(seedPath: string): string[] {
	const seed = JSON.parse(readFileSync(seedPath, "utf8")) as SeedFile;
	return (seed.content?.["products"] ?? []).map((entry) => entry.slug);
}

const DEFAULT_SITE_URL = "http://localhost:4321";

/** The plugin admin route every console write and read goes through. Built from
 *  the plugin's own id rather than spelled out, so a rename cannot leave a dead
 *  URL here that 404s at run time. */
const ADMIN_ROUTE = `/_emdash/api/plugins/${OTTA_PLUGIN_ID}/admin`;

function trimUrl(value: string): string {
	return value.replace(/\/+$/, "");
}

/**
 * A thrown fetch as one line. Node's fetch (undici) throws `TypeError("fetch
 * failed")` and keeps the real reason on `error.cause`, so add the cause's
 * message and `code`. On dual-stack localhost the cause is an AggregateError with
 * an empty message and one error per address in `.errors`, so those messages are
 * used then. Only message and code strings: never the error object itself.
 */
function describeFetchError(error: Error): string {
	const cause: unknown = error.cause;
	if (!(cause instanceof Error)) return error.message;
	const code = (cause as Error & { code?: unknown }).code;
	const inner: unknown = (cause as Error & { errors?: unknown }).errors;
	const innerMessages = Array.isArray(inner)
		? inner.flatMap((item: unknown) =>
				item instanceof Error && item.message !== "" ? [item.message] : [],
			)
		: [];
	const message = cause.message !== "" ? cause.message : innerMessages.join("; ");
	const codeText = typeof code === "string" && code !== "" ? code : "";
	let detail = message;
	if (codeText !== "") {
		if (message === "") detail = codeText;
		else if (!message.includes(codeText)) detail = `${message} [${codeText}]`;
	}
	return detail === "" ? error.message : `${error.message} (${detail})`;
}

/**
 * Why `/_emdash/api/auth/dev-bypass` gave no session, as a message. Since EmDash
 * 1.5.0 (emdash #4711) it answers 409 SETUP_REQUIRED until setup is complete.
 * Only a caller that opts in (`finishSetup`) finishes setup itself; for any other,
 * or when that attempt failed, this message is the result. `setupOutcome` is the
 * attempt's HTTP status, or the error its fetch threw, when it was made.
 */
export function devBypassRefusal(
	siteUrl: string,
	status: number,
	setupOutcome?: number | Error,
): string {
	const why =
		status === 409
			? setupOutcome === undefined
				? ` — setup is not complete: on a store not yet claimed, open the setup link first (the [otta-setup] log line, or ${siteUrl}/_emdash/admin/setup?setup_token= followed by OTTA_SETUP_TOKEN), then ${siteUrl}/_emdash/api/setup/dev-bypass (or ?content=0 to skip the sample content) in that browser`
				: setupOutcome instanceof Error
					? ` — setup is not complete, and finishing it (${siteUrl}/_emdash/api/setup/dev-bypass) failed: ${describeFetchError(setupOutcome)}`
					: ` — setup is not complete, and finishing it (${siteUrl}/_emdash/api/setup/dev-bypass) answered HTTP ${String(setupOutcome)}${setupOutcome === 403 ? ": on a store not yet claimed, open the setup link first (the [otta-setup] log line, or " + siteUrl + "/_emdash/admin/setup?setup_token= followed by OTTA_SETUP_TOKEN), or set OTTA_SETUP_TOKEN for this script" : ""}`
			: status === 403
				? " — that route is development-only"
				: "";
	return `no EMDASH_TOKEN set and the dev auth bypass at ${siteUrl} returned no session cookie (HTTP ${String(status)}${why}). On a deployed site, create an API token in the admin and set EMDASH_TOKEN.`;
}

/** Options for {@link cmsAuthHeaders}. */
export interface CmsAuthOptions {
	/** What to do when the dev sign-in answers 409 (setup not finished). Unset:
	 *  nothing, the caller gets {@link devBypassRefusal}, and the store is never
	 *  touched. `"with-content"`: call `setup/dev-bypass` (schema, structure and
	 *  the sample entries; EmDash skips what is already there) and sign in again.
	 *  Only the seed script that needs those entries opts in. */
	finishSetup?: "with-content";
	/** Wait between tries of the setup call on a 5xx or a thrown fetch; tests shorten it. */
	retryDelayMs?: number;
}

/** The setup call's tries: a cold dev server can 5xx the first one. */
const SETUP_ATTEMPTS = 4;

/** Authenticate against the site and return the headers to read content with.
 *  `claimSource` is where the setup token is looked up (tests point it at a
 *  temporary `.dev.vars`). */
export async function cmsAuthHeaders(
	siteUrl: string,
	claimSource: SetupClaimSource = {},
	{ finishSetup, retryDelayMs = 3_000 }: CmsAuthOptions = {},
): Promise<Record<string, string>> {
	const token = process.env["EMDASH_TOKEN"];
	if (token !== undefined && token.length > 0) {
		console.info("[otta] using EMDASH_TOKEN");
		return { Authorization: `Bearer ${token}` };
	}
	// DEV-ONLY fallback: `/_emdash/api/auth/dev-bypass`, which signs in as the dev
	// admin and nothing else. NOT `/_emdash/api/setup/dev-bypass`, which also runs
	// `applySeed(..., includeContent: true)`: authenticating by re-seeding the
	// site is a side effect a read should not have, so no caller gets it unless it
	// opts in with `finishSetup`. The route IS registered in a
	// production build; it just returns 403 there (it is gated on
	// `import.meta.env.DEV`), so a deployed site needs EMDASH_TOKEN. On a store
	// not yet claimed, the route also needs the setup token (ADR-0042): sent as
	// the claim cookie: from sites/staging/.dev.vars or this env for a loopback
	// SITE_URL, from this env only for any other.
	//
	// ONE COMMAND ON A FRESH STORE, OPT-IN. Since EmDash 1.5 the route answers 409
	// until setup is complete. Read-only callers (the e2e specs, the pricing
	// script, the order seeder, which all run after a seed) just get the refusal.
	// The demo-pricing script opts in: on a 409 it calls the SETUP bypass WITH the
	// sample content, which it needs (`?content=0` would leave it no products to
	// price), then signs in again. 409 also comes from a store whose setup is
	// complete but has no user yet; the setup call skips what is already seeded
	// and creates the dev admin.
	const signIn = (): Promise<Response> =>
		fetch(`${siteUrl}/_emdash/api/auth/dev-bypass`, {
			redirect: "manual",
			headers: setupClaimHeaders(siteUrl, claimSource),
		});
	let res = await signIn();
	if (res.status === 409 && finishSetup === "with-content") {
		await res.body?.cancel().catch(() => undefined);
		let setupStatus = 0;
		let setupError: Error | undefined;
		for (let attempt = 1; attempt <= SETUP_ATTEMPTS; attempt++) {
			try {
				const setup = await fetch(`${siteUrl}/_emdash/api/setup/dev-bypass`, {
					redirect: "manual",
					headers: setupClaimHeaders(siteUrl, claimSource),
				});
				await setup.body?.cancel().catch(() => undefined);
				setupStatus = setup.status;
				setupError = undefined;
			} catch (error) {
				setupError = error instanceof Error ? error : new Error(String(error));
			}
			if (setupError === undefined && setupStatus < 500) break;
			if (attempt < SETUP_ATTEMPTS) await new Promise((r) => setTimeout(r, retryDelayMs));
		}
		if (setupError !== undefined)
			throw new Error(devBypassRefusal(siteUrl, 409, setupError), { cause: setupError });
		if (setupStatus >= 400) throw new Error(devBypassRefusal(siteUrl, 409, setupStatus));
		console.info("[otta] completed the store's setup (setup dev-bypass)");
		res = await signIn();
	}
	const cookies = res.headers
		.getSetCookie()
		.map((c) => c.split(";", 1)[0])
		.filter((c): c is string => c !== undefined);
	if (cookies.length === 0) {
		throw new Error(devBypassRefusal(siteUrl, res.status));
	}
	console.info("[otta] using the dev auth bypass (no EMDASH_TOKEN set)");
	// Keep the claim cookie too (ADR-0042): until the store is claimed, every
	// later /_emdash call this session makes needs it as much as the bypass did.
	const claim = setupClaimCookie(siteUrl, claimSource);
	return { Cookie: [...cookies, ...(claim === undefined ? [] : [claim])].join("; ") };
}

/** What `main()` signs in with: {@link cmsAuthHeaders}, finishing a fresh dev
 *  store's setup (sample content included) when its sign-in answers 409. */
export function seedAuthHeaders(
	siteUrl: string,
	claimSource: SetupClaimSource = {},
	options: Omit<CmsAuthOptions, "finishSetup"> = {},
): Promise<Record<string, string>> {
	return cmsAuthHeaders(siteUrl, claimSource, { ...options, finishSetup: "with-content" });
}

/** Read every `products` entry out of the CMS, FOLLOWING THE CURSOR. A single
 *  page is capped by the API, and a truncated read surfaces as "the CMS
 *  returned no product for slug X" — a misleading error that sends the reader
 *  to re-seed a site that is fine. */
export async function fetchCmsProducts(
	siteUrl: string,
	headers: Record<string, string>,
	fetchImpl: typeof fetch = fetch,
): Promise<CmsProductPage> {
	const entries: CmsProductEntry[] = [];
	const unusable: Array<{ slug: string; reason: string }> = [];
	let cursor: string | undefined;
	// Bounded so a server that keeps handing back the same cursor cannot spin.
	for (let page = 0; page < 50; page++) {
		const url = `${siteUrl}/_emdash/api/content/products?limit=50${
			cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ""
		}`;
		const res = await fetchImpl(url, { headers });
		if (!res.ok) {
			throw new Error(`GET ${url} → HTTP ${res.status}: ${await res.text()}`);
		}
		const payload = (await res.json()) as {
			data?: { items?: unknown[]; nextCursor?: string | null };
		};
		const read = readCmsPage(payload.data?.items ?? []);
		entries.push(...read.entries);
		unusable.push(...read.unusable);
		const next = payload.data?.nextCursor;
		if (typeof next !== "string" || next.length === 0 || next === cursor) break;
		cursor = next;
	}
	return { entries, unusable };
}

/**
 * What the script did to one product — reported honestly, so the log cannot
 * claim "active" for a call it skipped.
 *
 * `skipped-inactive` exists because the plain skip branch created a SILENT
 * FAILURE PATH. If a first run prices a product and it ends up inactive
 * anyway — or a merchant prices one and then unpublishes it — the row has a
 * SKU, so every later run takes the `!shouldPrice` early return. The product
 * sits priced-but-inactive: listed, unbuyable, and the old summary line ("N
 * left as-is; this script never overwrites a price you set") read as success.
 *
 * The script MUST NOT heal that: publishing it would put back on sale exactly
 * what a merchant may have deliberately taken off it, which is why the publish
 * now sits behind the read. So it SAYS it instead, and the summary must not be
 * able to read as success while one exists.
 */
export type SeedOutcome =
	| { kind: "priced"; activated: boolean; stocked: number }
	| { kind: "skipped"; reason: string }
	| { kind: "skipped-inactive"; reason: string }
	| { kind: "skipped-unstocked"; reason: string };

export interface SeedDeps {
	/** The SITE — the only address this script needs now that commerce is
	 *  in-process. Reads and writes both go here. */
	siteUrl: string;
	/** The em-dash credential from `cmsAuthHeaders` — a bearer token or a
	 *  session cookie. */
	authHeaders: Record<string, string>;
	fetchImpl?: typeof fetch;
}

/** Headers for a state-changing em-dash request.
 *
 *  `X-EmDash-Request: 1` is em-dash's CSRF gate, enforced in middleware for
 *  every non-GET `/_emdash/api/*` request that authenticated with a SESSION
 *  COOKIE. Bearer-token requests skip the check (a token is not an ambient
 *  credential), so sending it unconditionally is right for both and the script
 *  never has to know which credential it ended up with. */
function writeHeaders(authHeaders: Record<string, string>): Record<string, string> {
	return { ...authHeaders, "Content-Type": "application/json", "X-EmDash-Request": "1" };
}

/**
 * POST one console envelope to the plugin admin route and return its `data`.
 *
 * TWO LAYERS OF "ok" AND THEY MEAN DIFFERENT THINGS. The outer one is em-dash's
 * (`{success, data}`) and a transport/authorization failure shows up as a
 * non-2xx. The inner one is the console's: a REFUSAL rides HTTP 200 with
 * `data.ok === false`. This helper unwraps only the outer envelope and hands the
 * inner one to the caller, because "no row yet" and "stock moved under you" are
 * answers the caller reasons about, not errors to throw on.
 */
async function postConsole(
	deps: SeedDeps,
	body: Record<string, unknown>,
	what: string,
): Promise<unknown> {
	const doFetch = deps.fetchImpl ?? fetch;
	const url = `${deps.siteUrl}${ADMIN_ROUTE}`;
	const res = await doFetch(url, {
		method: "POST",
		headers: writeHeaders(deps.authHeaders),
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		throw new Error(`${what}: POST ${url} → HTTP ${res.status}: ${await res.text()}`);
	}
	const envelope = (await res.json()) as { success?: unknown; data?: unknown };
	if (envelope.success !== true) {
		throw new Error(
			`${what}: POST ${url} returned 200 but not a success envelope: ${JSON.stringify(envelope)?.slice(0, 300)}`,
		);
	}
	return envelope.data;
}

/** Read one product's commerce row through the console. */
export async function readCommerce(row: DemoRow, deps: SeedDeps): Promise<ExistingCommerce | null> {
	const data = await postConsole(
		deps,
		{
			type: CONSOLE_READ_INTERACTION,
			// Built from the plugin's own prefix rather than spelled out: a
			// hand-transcribed resource string fails by being SILENTLY UNROUTED, and
			// exporting the prefix was the whole justification for widening the barrel.
			resource: `${PRODUCTS_CONSOLE_RESOURCE_PREFIX}detail`,
			productId: row.id,
		},
		`reading ${row.slug}`,
	);
	return parseExistingCommerce(data, row.id);
}

/** Dispatch one console action and throw on a refusal, naming the refusal's own
 *  words — the route explains itself far better than a status code would. */
async function act(
	row: DemoRow,
	deps: SeedDeps,
	actionId: string,
	value: Record<string, string>,
): Promise<void> {
	const data = (await postConsole(
		deps,
		{ type: CONSOLE_ACT_INTERACTION, action_id: actionId, value },
		`${actionId} on ${row.slug}`,
	)) as {
		ok?: unknown;
		notice?: { variant?: string; title?: string; description?: string } | null;
	};
	if (data.ok !== true) {
		const notice = data.notice ?? undefined;
		throw new Error(
			`${actionId} on ${row.slug} was refused: ${notice?.title ?? "(no title)"} — ${notice?.description ?? "(no description)"}`,
		);
	}
	// `ok: true` only means the action ran. An error NOTICE is still a refusal —
	// the console renders it instead of a blank pane — so it must not pass as a
	// success here (that is the "looks like it worked" class this script fights).
	if (data.notice?.variant === "error") {
		throw new Error(
			`${actionId} on ${row.slug} reported an error: ${data.notice.title ?? ""} — ${data.notice.description ?? ""}`,
		);
	}
}

/**
 * STEP 2 — publish the product through the CMS so the plugin's own
 * `content:afterPublish` hook creates the `product_commerce` row with its title
 * and opens the publish gate.
 *
 * ONLY CALLED ON THE PATH THAT IS ABOUT TO PRICE. This is a WRITE that opens the
 * publish gate, not a probe: calling it for a product this script is going to
 * skip would re-activate a row a merchant deliberately unpublished. The caller
 * takes the skip before reaching here.
 *
 * Re-publishing an already-published entry is SAFE and is the normal case on a
 * re-run over a bare, still-unpriced row: em-dash re-promotes the current live
 * revision, preserves the original `published_at`, and still fires the hook —
 * whose upsert is ordering-guarded by `contentUpdatedAt`, so it cannot move a
 * row backwards.
 *
 * No request body: `publishedAt` would be a backdate (and would demand
 * `content:publish_any`), and this script has no business choosing one.
 */
async function publishForCommerceRow(row: DemoRow, deps: SeedDeps): Promise<void> {
	const doFetch = deps.fetchImpl ?? fetch;
	const url = `${deps.siteUrl}/_emdash/api/content/products/${encodeURIComponent(row.id)}/publish`;
	const res = await doFetch(url, { method: "POST", headers: writeHeaders(deps.authHeaders) });
	if (!res.ok) {
		throw new Error(
			`publishing ${row.slug}: POST ${url} → HTTP ${res.status}: ${await res.text()}. This is the step that creates the commerce row (and writes its title), so nothing downstream can work without it.`,
		);
	}
}

/**
 * Price, stock and activate one demo product — or skip it, if a merchant has
 * already priced it. The whole per-product flow lives here, with an injectable
 * `fetch`, so the RE-RUN behaviour is pinned by a test rather than by prose.
 */
export async function seedOneProduct(row: DemoRow, deps: SeedDeps): Promise<SeedOutcome> {
	// 1. READ, BEFORE ANY WRITE. This is the re-run guard (`shouldPrice`), and it
	//    has to come first because the publish below is not a probe — it opens the
	//    publish gate, and doing that for a product this script will skip would put
	//    a deliberately-unpublished one back on sale.
	const existing = await readCommerce(row, deps);

	if (!shouldPrice(existing)) {
		// It has a SKU, so it has been priced — by Pricing & inventory or by an
		// earlier run. Those values are the merchant's; leave them alone, and do
		// NOT publish it.
		const sku = existing?.sku ?? "?";
		if (existing !== null && !existing.active) {
			// Priced AND off sale. Most likely a merchant unpublished it on purpose,
			// which is precisely what this script must not undo — so it is reported
			// loudly rather than counted as "left as-is" or healed behind their back.
			return { kind: "skipped-inactive", reason: `already priced (sku ${sku}) but NOT ACTIVE` };
		}
		if (existing !== null && existing.onHand === 0) {
			// Priced, active, listed — and at ZERO STOCK, so every add-to-cart fails.
			// This is what an earlier run that DIED between `products:save-identity`
			// and `products:restock` leaves behind (it has happened on a live run), and
			// the generic skip below would report it as "left as-is": the same
			// looks-fine lie the inactive branch above exists to prevent, on the stock
			// axis. Report it, and still write nothing — the stock is the merchant's.
			// A KNOWN zero only: `null` is "no inventory record read", not empty, and
			// claiming a stranding on an unreadable count would cry wolf.
			return { kind: "skipped-unstocked", reason: `already priced (sku ${sku}) but ZERO STOCK` };
		}
		return { kind: "skipped", reason: `already priced (sku ${sku})` };
	}

	// 2. The row + its title + the publish gate, through their only owner. Reached
	//    only for a product this script is about to price: one with no commerce row
	//    at all, or a bare sku-less sync row with nothing to lose. It does NOT
	//    overwrite price or stock, and it is also what heals a row whose title
	//    never landed.
	await publishForCommerceRow(row, deps);

	// 3. RE-READ. The row the hook just created (or refreshed) is the only source
	//    of the `expectedUpdatedAt` the write must echo — the publish moved it.
	const published = await readCommerce(row, deps);
	if (published === null) {
		throw new Error(
			`${row.slug} still has no commerce row after publishing it. The plugin's content sync hook did not run — check that the otta plugin registered.`,
		);
	}

	// 4. SKU + price. `expectedUpdatedAt` comes from the re-read above; the route
	//    refuses the write without it.
	await act(row, deps, "products:save-identity", priceBody(row, published.updatedAt));

	// 5. Stock. RE-READ FIRST, deliberately: giving the product a sku is what
	//    creates its inventory record, so the `onHand` watermark the restock must
	//    carry only exists after step 3 — the count read before it was `null`
	//    ("no inventory record"), which the route rejects as an unreadable
	//    payload rather than treating as zero.
	const afterPricing = await readCommerce(row, deps);
	if (afterPricing === null || afterPricing.onHand === null) {
		throw new Error(
			`${row.slug} was priced (sku ${row.sku}) but has no inventory record to stock. It will be listed and unbuyable; add stock from the product's Pricing & stock cards.`,
		);
	}
	let stocked = 0;
	if (row.initialOnHand > 0 && afterPricing.onHand === 0) {
		await act(row, deps, "products:restock", restockBody(row, afterPricing.onHand));
		stocked = row.initialOnHand;
	}
	return { kind: "priced", activated: afterPricing.active, stocked };
}

async function main(): Promise<void> {
	const siteUrl = trimUrl(process.env["SITE_URL"] ?? DEFAULT_SITE_URL);
	const seedPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../seed/seed.json");

	const slugs = seededProductSlugs(seedPath);
	const authHeaders = await seedAuthHeaders(siteUrl);
	const page = await fetchCmsProducts(siteUrl, authHeaders);
	const rows = demoRows(slugs, page);
	console.info(`[otta] ${rows.length} demo product(s) against ${siteUrl} (commerce in-process)`);

	let priced = 0;
	let skipped = 0;
	const stranded: string[] = [];
	for (const row of rows) {
		const outcome = await seedOneProduct(row, { siteUrl, authHeaders });
		const where = `${row.title} (${row.slug} → ${row.id})`;
		if (outcome.kind === "skipped-inactive") {
			stranded.push(row.slug);
			// `warn`, not `info` — this one needs a human.
			console.warn(
				`[otta]   ${where} — SKIPPED, ${outcome.reason}. It will NOT appear in the storefront. Nothing was written to it: this script never publishes a product it is not pricing, because that would put back on sale what you may have deliberately taken off it. Publish it in the CMS, or activate it from Pricing & inventory.`,
			);
			continue;
		}
		if (outcome.kind === "skipped-unstocked") {
			stranded.push(row.slug);
			// `warn`, not `info` — priced, active and at zero stock is INVISIBLY
			// broken: the product lists normally and only fails at add-to-cart.
			console.warn(
				`[otta]   ${where} — SKIPPED, ${outcome.reason}. It is on sale but UNBUYABLE — every add-to-cart will fail. This is what a run interrupted between pricing and restocking leaves behind. Nothing was written to it: the stock level is yours to set, from Pricing & inventory.`,
			);
			continue;
		}
		if (outcome.kind === "skipped") {
			skipped++;
			console.info(`[otta]   ${where} — SKIPPED, ${outcome.reason}; left untouched`);
			continue;
		}
		priced++;
		console.info(
			`[otta]   ${where} — ${row.sku}, ${row.price.amount} ${row.price.currency} minor units, ${outcome.stocked} added to stock${outcome.activated ? ", active" : " (NOT ACTIVE)"}`,
		);
	}

	// The summary must never read as success while a product is stranded — priced
	// but inactive, or priced but at zero stock. Both states look fine from the
	// admin list and are exactly what the old "left as-is" wording papered over.
	if (stranded.length > 0) {
		console.warn(
			`[otta] done — ${priced} priced, ${skipped} left as-is, and ${stranded.length} STRANDED and not buyable (not active, or zero stock): ${stranded.join(", ")}. See the lines above.`,
		);
		return;
	}
	console.info(
		skipped === 0
			? `[otta] done — ${priced} demo product(s) priced, stocked and buyable.`
			: `[otta] done — ${priced} priced, ${skipped} left as-is (already priced and active; this script never overwrites a price you set).`,
	);
}

// Only run when invoked directly, so the pure helpers above stay importable.
// `pathToFileURL` rather than a `file://` string concat: any path needing URL
// encoding (a space, a non-ASCII character) would fail the comparison and turn
// the whole script into a silent no-op.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err: unknown) => {
		console.error("[otta] seed-demo-commerce failed:", err);
		process.exitCode = 1;
	});
}
