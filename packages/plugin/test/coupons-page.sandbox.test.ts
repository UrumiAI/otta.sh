import {
	cents as toCents,
	type CouponRecord,
	type CouponType,
	currency as toCurrency,
	idempotencyKey,
	orderId,
} from "@urumi.ai/otta-domain";
import {
	EmdashCouponStore,
	EmdashSettingsStore,
	SETTINGS_COLLECTION,
	type StorageAccess,
	systemClock,
	uuidIdGen,
} from "@urumi.ai/otta-store-emdash";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { couponStatus, couponUsesSummary } from "../src/admin/coupons-page.js";
import {
	decodeCarrier,
	decodePath,
	encodeCarrier,
	encodePath,
} from "../src/admin/scaffold/index.js";
import { COMMERCE_STORAGE_COLLECTION_NAMES } from "../src/commerce/commerce-storage.js";
import { assertBlockContract } from "./helpers/block-contract.js";
import {
	blocksOf,
	buttons,
	confirmOf,
	contextTexts,
	emptyActions,
	fieldEntries,
	findBlock,
	findBlocks,
	formFor,
	sectionBlocks,
	sectionHeading,
	panel,
	panelLabels,
	type LooseBlock,
} from "./helpers/blocks.js";
import { loadPluginInSandbox, type SandboxHandle } from "./sandbox/harness.js";
import { storageBridge } from "./sandbox/storage-bridge.js";

// The admin Coupons console under the REAL workerd-on-Node sandbox
// (ADMIN-CONSOLE.md §12.2): a keyset-paged coupons list (search =
// case-insensitive EXACT code match) drilling into a per-coupon detail/edit
// leaf with TWO task-named panels — Coupon · Redemptions (D-2). Create; LWW
// FULL-REPLACE edit (the wire has no partial update: every editable field is
// submitted on every save, pre-filled with the current value, so "leave
// unchanged" = "don't touch the pre-fill" and "clear" = "blank the field" —
// asserted explicitly below); delete with the forbid-if-redeemed audit-trail
// conflict rendered honestly, beside the Redemptions count that gates it.
// Money is integer minor units via the shared money-input helper; percentage
// rates are integer basis points via the shared exact-integer percent parser
// (percent-input).
//
// THERE IS NO COUPON-ADMIN HTTP SURFACE ANY MORE (INC-D3a). `makeAdminClients`
// hands this screen an `InProcessAdminRulesClient` composed over `ctx.storage`,
// so every fixture below is written as a REAL document through the same
// `@urumi.ai/otta-store-emdash` coupon store the plugin reads, and every "what
// landed" claim is read back off that store rather than off a recorded request
// body — a strictly stronger claim, since a recorded `PUT /admin/coupons/c-five`
// proved only that a request was FORMED. Four consequences, stated once because
// many cases inherit them:
//  * There is no admin token to forward or withhold: `X-Internal-Token` /
//    `X-Service-Token` authenticated a caller TO the commerce service, and the
//    console routes are gated by EmDash's own admin auth (ADR-0014 D3).
//  * "no POST/PUT sent" is now "nothing was written", asserted on the record —
//    which is the property those assertions were always standing in for.
//  * `usesCount` is STORE-OWNED (moved only by redeem/release), so a fixture
//    that wants a redeemed coupon earns it by actually redeeming: `seedCoupons`
//    runs one real `redeem` per use, which is also what puts the redemption rows
//    behind the forbid-if-redeemed delete guard.
//  * `createdAt` is stamped from the store's injected clock, so the seeder drives
//    a settable clock and each fixture row keeps the exact `createdAt` it
//    declares — the list's newest-first order is the fixture's, not the wall
//    clock's.

interface CouponRow {
	id: string;
	code: string;
	type: string;
	amountCents: number | null;
	rateBps: number | null;
	capCents: number | null;
	currency: string | null;
	minSubtotalCents: number | null;
	startsAt: string | null;
	expiresAt: string | null;
	maxUses: number | null;
	maxUsesPerCustomer: number | null;
	usesCount: number;
	createdAt: string;
}

/** The fixture language of this file: the rows a case wants to exist. They are
 *  no longer answers a stub gives back — `seedCoupons` writes each one as a real
 *  coupon document, so create→list, edit→reload and delete→idempotent-replay
 *  exercise the store's own transitions. The full-replace tests below depend on
 *  the wire genuinely being unable to express "leave unchanged", and it still
 *  cannot: `updateCoupon` takes every editable field on every call. */
function makeCouponsState() {
	const coupons: CouponRow[] = [
		{
			id: "c-summer",
			code: "SUMMER25",
			type: "percentage",
			amountCents: null,
			rateBps: 1000,
			capCents: 2000,
			currency: null,
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: "2026-09-01T00:00:00.000Z",
			maxUses: 100,
			maxUsesPerCustomer: 1,
			usesCount: 3, // REDEEMED — delete must be blocked (audit trail)
			createdAt: "2026-07-01T00:00:00.000Z",
		},
		{
			id: "c-five",
			code: "FIVEOFF",
			type: "fixed_amount",
			amountCents: 500,
			rateBps: null,
			capCents: null,
			currency: "USD",
			minSubtotalCents: 3500,
			startsAt: "2026-07-01T00:00:00.000Z",
			expiresAt: null,
			maxUses: null,
			maxUsesPerCustomer: null,
			usesCount: 0, // never redeemed — deletable
			createdAt: "2026-06-01T00:00:00.000Z",
		},
	];
	return { coupons };
}

// Block-search helpers built on the recursive traversal in
// `test/helpers/blocks.ts` (spec V-1, §15) — `BlockRenderer` recurses into
// `columns`/`tab`/`accordion` children (R-25), and this screen's detail now
// nests its `fields`/`accordion`/`actions` blocks inside a `tab`'s panels, so
// a flat `blocks.filter(...)` search would silently return `[]` here.
type Blk = LooseBlock;
function tableOf(blocks: Blk[]) {
	return findBlock(blocks, "table") as
		| { rows?: Array<Record<string, unknown>>; next_cursor?: string; empty_text?: string }
		| undefined;
}
function tableRows(blocks: Blk[]): Array<Record<string, unknown>> {
	return tableOf(blocks)?.rows ?? [];
}
function bannerOf(blocks: Blk[]) {
	return findBlock(blocks, "banner") as
		| { variant?: string; title?: string; description?: string }
		| undefined;
}
function formFields(blocks: Blk[], submitActionId: string): Array<Record<string, unknown>> {
	const form = formFor(blocks, submitActionId);
	return (form?.fields ?? []) as Array<Record<string, unknown>>;
}
/** Every `fields` entry ANYWHERE in the tree (identity strip + both panels),
 *  keyed by label — the labels are unique across all three `fields` blocks
 *  (§12.2), so one Map is a safe, layout-agnostic read of "what does this
 *  detail show". */
function detailFields(blocks: Blk[]): Map<string, string> {
	const entries = findBlocks(blocks, "fields").flatMap((b) =>
		Array.isArray(b.fields) ? (b.fields as Array<{ label: string; value: string }>) : [],
	);
	return new Map(entries.map((f) => [f.label, f.value]));
}
function actionButtons(blocks: Blk[]): Array<Record<string, unknown>> {
	return buttons(blocks);
}
/** The open form's `target` combobox options — asserted to decode to a real
 *  NavPath rather than trusting a hand-encoded guess. */
function openTargetOptions(blocks: Blk[]): Array<{ value: string; label: string }> {
	const fields = formFields(blocks, "coupons:open");
	const targetField = fields.find((f) => f.action_id === "target");
	return (targetField?.options as Array<{ value: string; label: string }> | undefined) ?? [];
}
function headerTexts(blocks: Blk[]): string[] {
	return findBlocks(blocks, "header").map((b) => String(b.text));
}
/** Banners in the TOP-LEVEL array only. `findBlocks` recurses, and the edit
 *  group now holds a banner of its own, so a recursive read cannot answer "is
 *  this coupon marked?" — and §2's banner budget (X-31) counts only these. */
function topLevelBanners(blocks: Blk[]): Array<Record<string, unknown>> {
	return blocks.filter((b) => b.type === "banner");
}
function formSubmitId(form: Blk): string {
	return String((form.submit as { action_id?: unknown } | undefined)?.action_id ?? "");
}
/** What `blocks/form.tsx` would post for an UNTOUCHED form: every field's
 *  `initial_value`, and no key at all for a field without one. */
function formInitialValues(blocks: Blk[], submitActionId: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const field of formFields(blocks, submitActionId)) {
		if (field.initial_value !== undefined) out[String(field.action_id)] = field.initial_value;
	}
	return out;
}

let storage: StorageAccess;
let couponStore: EmdashCouponStore;
let sandbox: SandboxHandle | undefined;

/** The instant the NEXT seeded coupon is stamped with. The store takes its
 *  `createdAt` from its clock, and this file's ordering/`Created` assertions are
 *  about the fixture's declared instants — so the seeder drives the clock rather
 *  than letting the wall clock collapse every row into one millisecond. */
let seedNow = new Date("2026-01-01T00:00:00.000Z");

beforeAll(async () => {
	({ storage } = await storageBridge());
	couponStore = new EmdashCouponStore({
		storage,
		idGen: uuidIdGen,
		clock: { now: () => seedNow },
	});
	// ONE boot for the file: the isolate holds no per-case state now that the
	// fixtures live in the store.
	sandbox = await loadPluginInSandbox({ allowedHosts: [], storage: true });
}, 300_000);

afterAll(async () => {
	await sandbox?.close();
	sandbox = undefined;
});

beforeEach(async () => {
	await resetStore();
});

/** Empty every declared collection. The store is process-scoped by design
 *  (`storageBridge`) and this screen's reads are REGISTRY-WIDE — "32 coupons in
 *  the set" is a claim about the whole store, not about a namespace — so each
 *  case starts from nothing rather than narrowing a shared catalogue. */
async function resetStore(): Promise<void> {
	for (const name of COMMERCE_STORAGE_COLLECTION_NAMES) {
		const collection = storage[name];
		if (collection === undefined) continue;
		for (;;) {
			const page = await collection.query({ limit: 200 });
			if (page.items.length === 0) break;
			for (const { id } of page.items) await collection.delete(id);
		}
	}
}

/**
 * Write one case's fixture as real coupon documents.
 *
 * `usesCount` is not a column a fixture may assert into existence — the store
 * owns it and moves it only through `redeem`/`release`. So a row that wants N
 * uses is REDEEMED N times, each under its own idempotency key. That costs a
 * little seeding time and buys the thing the old stub could only pretend at: the
 * redemption rows really exist, which is what the forbid-if-redeemed delete
 * guard counts.
 */
async function seedCoupons(state: { coupons: CouponRow[] }): Promise<void> {
	await resetStore();
	for (const row of state.coupons) {
		seedNow = new Date(row.createdAt);
		await couponStore.create({
			id: row.id,
			code: row.code,
			type: row.type as CouponType,
			amountCents: row.amountCents === null ? null : toCents(row.amountCents),
			rateBps: row.rateBps,
			capCents: row.capCents === null ? null : toCents(row.capCents),
			currency: row.currency === null ? null : toCurrency(row.currency),
			minSubtotalCents: row.minSubtotalCents === null ? null : toCents(row.minSubtotalCents),
			startsAt: row.startsAt,
			expiresAt: row.expiresAt,
			maxUses: row.maxUses,
			maxUsesPerCustomer: row.maxUsesPerCustomer,
		});
		for (let i = 0; i < row.usesCount; i++) {
			const redeemed = await couponStore.redeem({
				couponId: row.id,
				orderId: orderId(`seed-order-${row.id}-${i}`),
				idempotencyKey: idempotencyKey(`seed-use-${row.id}-${i}`),
				createdAt: row.createdAt,
			});
			expect(redeemed.ok, `seeding use ${i + 1} of ${row.code}`).toBe(true);
		}
	}
}

/** The seeding call every case opens with. The name is unchanged from the
 *  stub-HTTP era on purpose — it is still "put the world in this shape before
 *  the screen reads it"; only the world changed. */
async function boot(state: { coupons: CouponRow[] }): Promise<void> {
	await seedCoupons(state);
}

/** The persisted record, by id — the replacement for every "what did the
 *  request body say" assertion. */
async function stored(couponId: string): Promise<CouponRecord | null> {
	return couponStore.findById(couponId);
}

/** How many coupons exist at all — the replacement for "the stub state still
 *  holds exactly one FIVEOFF". */
async function couponCount(): Promise<number> {
	return couponStore.countCoupons({});
}

/** The list, freshly loaded. */
async function loadList(): Promise<Blk[]> {
	return blocksOf(await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }));
}

/** Drill into the create screen the way an operator does — by CLICKING the
 *  promoted "New coupon" button (INC-14), never by hand-firing its action. */
async function openNewCouponScreen(from?: Blk[]): Promise<Blk[]> {
	const list = from ?? (await loadList());
	return click(buttons(list).find((b) => b.action_id === "coupons:new"));
}

/** Open a coupon's detail via its OWN encoded target — the same path an
 *  operator's combobox selection takes (never a hand-built shortcut). */
async function openCoupon(code: string): Promise<Blk[]> {
	return blocksOf(
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:open",
			values: { target: encodePath([code]) },
		}),
	);
}

/**
 * Submit a form the way em-dash does: `values` PLUS the `block_id` the form
 * carried, which is where every id/watermark now rides (F-2, B-1, V-3b).
 * Driving it any other way would test a wire shape the renderer never sends.
 */
async function submitForm(
	blocks: Blk[],
	submitActionId: string,
	values: Record<string, unknown>,
): Promise<Blk[]> {
	const form = formFor(blocks, submitActionId);
	expect(form, `no form submitting ${submitActionId}`).toBeDefined();
	return blocksOf(
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: submitActionId,
			values,
			block_id: form!.block_id,
		}),
	);
}

/** Click a button the way em-dash does: `action_id` + `value`, and NO
 *  `block_id` — a button echoes none (B-1). */
async function click(button: Record<string, unknown> | undefined): Promise<Blk[]> {
	expect(button, "no such button").toBeDefined();
	return blocksOf(
		await sandbox!.invokeRoute("admin", {
			type: "block_action",
			action_id: button!.action_id,
			value: button!.value,
		}),
	);
}

/**
 * What the RENDERER submits for FIVEOFF's untouched edit form — the "operator
 * opened it and pressed Save" baseline of the unchanged-vs-clear tests.
 *
 * This is `blocks/form.tsx`'s `getInitialValues` verbatim: every field's
 * `initial_value`, and NO KEY AT ALL for a field that has none. Filling the
 * absent ones in with `""` would test a wire shape the renderer never sends,
 * and would quietly convert "never submitted" into "explicitly cleared" —
 * which are now different instructions.
 *
 * The window bounds are DAYS, not instants: they render as `date_input`
 * elements. `couponId`/`code`/`type` are absent too — they ride in the form's
 * `block_id` carrier, not as visible fields (F-2).
 */
const FIVEOFF_PREFILL = {
	amount: "5.00",
	startsAt: "2026-07-01",
	showLimits: false,
	minSubtotal: "35.00",
};

/** The same, for SUMMER25 (percentage) — the baseline for that family's
 *  unchanged/clear/changed round-trips (rateBps, capCents, maxUses,
 *  maxUsesPerCustomer, expiresAt). */
const SUMMER25_PREFILL = {
	ratePercent: "10.00",
	expiresAt: "2026-09-01",
	showLimits: false,
	cap: "20.00",
	maxUses: "100",
	maxUsesPerCustomer: "1",
};

describe("admin Coupons console — list level (workerd sandbox)", () => {
	test("page_load /coupons renders the list newest-first with honest discount/window/uses columns (no Type column), off the plugin's own store", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" });
		const blocks = blocksOf(outcome);
		expect(headerTexts(blocks)).toContain("Coupons");
		const table = tableOf(blocks) as
			| { columns?: Array<{ key: string; label: string; format?: string }> }
			| undefined;
		// T-5: the Type badge column is deleted — Discount already reads
		// "20% off" / "$5.00 off". T-2: identity FIRST, money LAST.
		expect((table?.columns ?? []).map((c) => c.key)).toEqual([
			"code",
			"status",
			"discount",
			"window",
			"uses",
			"minSpend",
		]);
		const rows = tableRows(blocks);
		expect(rows.map((r) => r.code)).toEqual(["SUMMER25", "FIVEOFF"]);
		// bps as an exact percent + a currency-less cap as a plain decimal (a
		// percentage coupon is currency-agnostic — no invented symbol);
		// fixed_amount money via the shared symbol-bearing formatter.
		expect(rows[0]?.discount).toBe("10.00% off (cap 20.00)");
		expect(rows[1]?.discount).toBe("$5.00 off");
		expect(rows[0]?.window).toBe("until 1 Sept 2026");
		expect(rows[1]?.window).toBe("from 1 Jul 2026");
		// `N of M` against a bound, `N uses` without one — the `∞` glyph is gone
		// (it does not localize, and the meter/picker already say it in words).
		expect(rows[0]?.uses).toBe("3 of 100");
		expect(rows[1]?.uses).toBe("0 uses");
		// Money LAST (T-2) and pre-formatted (M-1): an ABSENT minimum is an em
		// dash, never "$0.00" and never "Free" — no minimum ≠ a minimum of
		// nothing — and the currency rides in the formatted string, so there is
		// no Currency column and no currency repeated per row (M-2).
		expect((table?.columns ?? []).at(-1)?.key).toBe("minSpend");
		expect((table?.columns ?? []).at(-1)?.label).toBe("Min spend");
		expect(rows[0]?.minSpend).toBe("—");
		expect(rows[1]?.minSpend).toBe("$35.00");
		expect((table?.columns ?? []).some((c) => c.label.includes("USD"))).toBe(false);
	});

	// DELETED: "NO-TOKEN page_load /coupons fails closed with E-7's normative
	// banner". It withheld the kv admin token so the stub answered 401 and the
	// list's `onError` fired. There is no token — `makeAdminClients` builds the
	// rules client over `ctx.storage` with no credential of any kind — so the
	// input that produced it cannot be expressed. The fail-closed arm is still
	// wired; its only remaining producer is storage itself failing, which this
	// tier cannot induce without breaking the bridge the whole suite runs on, and
	// a fixture that faked one would assert on itself.

	test("apply-filter searches by EXACT code, case-insensitively, and keeps the entered value in the (inline, L-2) search form", async () => {
		const state = makeCouponsState();
		await boot(state);
		const list = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		const blocks = await submitForm(list, "coupons:apply-filter", { search: "fiveoff" });
		// The EXACTNESS is asserted by the RESULT, not by a query string: a
		// lower-case needle reached a coupon stored upper-case (case-insensitive),
		// and the OTHER coupon — which no exact code match can reach — is absent.
		expect(tableRows(blocks).map((r) => r.code)).toEqual(["FIVEOFF"]);
		const filterField = formFields(blocks, "coupons:apply-filter").find(
			(f) => f.action_id === "search",
		);
		expect(filterField?.initial_value).toBe("fiveoff");
		// L-2: 1 field renders INLINE — the search form is not wrapped in an
		// accordion.
		expect(findBlocks(blocks, "accordion").some((a) => a.block_id === "coupons:filters")).toBe(
			false,
		);
	});

	test("a search with no match shows an honest, designed empty state — heading, body copy and `Clear filters` — never a fail-closed banner (INC-12)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:apply-filter",
			values: { search: "NOPE" },
		});
		const blocks = blocksOf(outcome);
		assertBlockContract(blocks, { screen: "coupons", level: "list" });
		expect(tableRows(blocks)).toHaveLength(0);
		// The zero-row table is REPLACED, so there is no `empty_text` under a table
		// nobody can see — the state itself carries the words.
		expect(tableOf(blocks)).toBeUndefined();
		const empty = findBlock(blocks, "empty");
		expect(String(empty?.title)).toMatch(/no coupon matches/i);
		expect(String(empty?.description).length).toBeLessThanOrEqual(200);
		expect(bannerOf(blocks)).toBeUndefined();

		// The undo, and nothing else: "New coupon" is already promoted above the
		// table (INC-14), so this state offers exactly one act.
		const actions = emptyActions(blocks);
		expect(actions.map((a) => a.label)).toEqual(["Clear filters"]);
		const cleared = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "block_action",
				action_id: "coupons:apply-filter",
				value: actions[0]?.value,
			}),
		);
		assertBlockContract(cleared, { screen: "coupons", level: "list" });
		// Back on the coupons LIST with every coupon, and the search box empty —
		// the cleared value is visible, not stranded (B-7).
		expect(headerTexts(cleared)).toContain("Coupons");
		expect(tableRows(cleared).map((r) => r.code)).toEqual(["SUMMER25", "FIVEOFF"]);
		expect(findBlocks(cleared, "section")).toEqual([]);
		expect(
			formFields(cleared, "coupons:apply-filter").find((f) => f.action_id === "search")
				?.initial_value,
		).toBeUndefined();
	});

	// DELETED: "INC-12 outcome 3: a filtered page narrowed to zero WITH a page
	// behind it keeps `Load more` alive". The stub staged that shape with a
	// sentinel needle, because a list that filters before it slices can never
	// produce it. The real store cannot produce it EITHER, and for a stronger
	// reason than staging difficulty: `listCoupons` answers a search by resolving
	// the code claim, so a filtered read returns at most one row and never a
	// cursor. Outcome 3 is unreachable for THIS list, so the case was asserting on
	// the stub's own contrivance.
	//
	// WHERE THE RULE IT GUARDED IS ACTUALLY COVERED — this paragraph first said
	// "the products console, whose filter really does narrow a page window", and
	// that was wrong twice over, so it is corrected rather than left standing.
	// `products-console-route.sandbox.test.ts` makes no such assertion: its
	// `cursors` block pins page one handing back a token, a continuation being
	// honoured, and two refusal shapes — never a zero-row page that still carries
	// a cursor. Nor could it usefully make one. That route answers the REACT tier
	// with a JSON `nextCursor`; it renders no Block Kit list at all, so the "Load
	// more" button, the `empty_text` short-circuit and the scan note that outcome 3
	// is a rule ABOUT have no existence there. And its filters are server-side
	// predicates taken under the SAME predicate as its count, so a page that comes
	// back empty has nothing behind it either.
	//
	// The rule lives one level down, in `listOutcome`
	// (`@urumi.ai/otta-admin-presentation`) — the single decision both the Block Kit
	// scaffold and the React lists call — and is covered directly there, in
	// `packages/admin-presentation/test/presentation.test.ts`: "3. zero WITH a page
	// behind it: NO empty state, a scan note instead", plus its filtered twin "3b.
	// zero, FILTERED, with a page behind it leads with the filter's own words",
	// which is the exact shape this case was staging. That is the closer gate
	// anyway: the deleted case reached a shared decision through a screen that had
	// to fake reaching it.

	test("INC-12: the intro line leads with the row count, pluralized, page-scoped only when paging is in play, and silent at zero", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		// 2 coupons, one page, no cursor ⇒ this IS the set.
		const intro = String(blocks.find((b) => b.type === "context")?.text);
		expect(intro).toMatch(/^2 coupons · /);
		expect(intro.length).toBeLessThanOrEqual(140); // X-11

		// One row pluralizes for itself.
		const one = await submitForm(blocks, "coupons:apply-filter", { search: "fiveoff" });
		expect(String(one.find((b) => b.type === "context")?.text)).toMatch(/^1 coupon · /);

		// Zero states nothing — never `0 coupons`; the empty state says it in words.
		const none = await submitForm(blocks, "coupons:apply-filter", { search: "NOPE" });
		const zeroIntro = String(none.find((b) => b.type === "context")?.text);
		expect(zeroIntro).not.toMatch(/\d+ coupon/);
		expect(zeroIntro.startsWith("Search a coupon and open it.")).toBe(true);
	});

	test("INC-23: with 30 coupons behind a 25-row page, the count states the SET on both pages — never the page", async () => {
		const state = makeCouponsState();
		for (let i = 0; i < 30; i++) {
			state.coupons.push({
				id: `t-bulk-${String(i).padStart(2, "0")}`,
				code: `TBULK${String(i).padStart(2, "0")}`,
				type: "fixed_amount",
				amountCents: 100 + i,
				rateBps: null,
				capCents: null,
				currency: "USD",
				minSubtotalCents: null,
				startsAt: null,
				expiresAt: null,
				maxUses: null,
				maxUsesPerCustomer: null,
				usesCount: 0,
				createdAt: `2026-06-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
			});
		}
		await boot(state);
		const page1 = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		const intro1 = String(page1.find((b) => b.type === "context")?.text);
		// 32 rows in the set, 25 on the page: the count says 32, and without the
		// page-scoped suffix, which would now be an understatement.
		expect(intro1).toMatch(/^32 coupons · /);
		expect(intro1).not.toContain("on this page");
		expect(intro1.length).toBeLessThanOrEqual(140); // X-11
		const page2 = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "block_action",
				action_id: "coupons:page",
				value: { cursor: tableOf(page1)?.next_cursor },
			}),
		);
		assertBlockContract(page2, { screen: "coupons", level: "list" });
		// Page 2 holds the remaining 7 rows and still captions the same 32 — the
		// claim keyset paging alone could never support.
		expect(String(page2.find((b) => b.type === "context")?.text)).toMatch(/^32 coupons · /);
	});

	test("KEYSET PAGING: a full page carries next_cursor; coupons:page loads the next page through the opaque cursor round-trip", async () => {
		const state = makeCouponsState();
		for (let i = 0; i < 30; i++) {
			state.coupons.push({
				id: `c-bulk-${String(i).padStart(2, "0")}`,
				code: `BULK${String(i).padStart(2, "0")}`,
				type: "fixed_amount",
				amountCents: 100 + i,
				rateBps: null,
				capCents: null,
				currency: "USD",
				minSubtotalCents: null,
				startsAt: null,
				expiresAt: null,
				maxUses: null,
				maxUsesPerCustomer: null,
				usesCount: 0,
				createdAt: `2026-05-01T00:00:${String(i).padStart(2, "0")}.000Z`,
			});
		}
		await boot(state);
		const first = await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" });
		const firstBlocks = blocksOf(first);
		expect(tableRows(firstBlocks)).toHaveLength(25);
		const nextToken = tableOf(firstBlocks)?.next_cursor;
		expect(nextToken).toBeDefined();

		const second = await sandbox!.invokeRoute("admin", {
			type: "block_action",
			action_id: "coupons:page",
			value: { cursor: nextToken },
		});
		// The cursor really did move the window: page 2 holds the REMAINING rows and
		// offers no cursor of its own, which only a seek past the first page can
		// produce.
		const secondRows = tableRows(blocksOf(second));
		expect(secondRows).toHaveLength(7); // 32 total = 25 + 7
		expect(tableOf(blocksOf(second))?.next_cursor).toBeUndefined();
	});

	test("the create form's type-specific fields carry `condition` (F-5b) — both branches present, gated on `type`", async () => {
		const state = makeCouponsState();
		await boot(state);
		const fields = formFields(await openNewCouponScreen(), "coupons:create");
		const byId = new Map(fields.map((f) => [f.action_id, f]));
		// The type select's VALUES are words, because a `select` trigger renders the
		// value (R-17a) — QA saw `fixed_amount` there. `condition` compares against
		// the same words.
		expect(byId.get("amount")?.condition).toEqual({ field: "type", eq: "Fixed amount off" });
		// `currency` is SHARED by both types (a fixed amount's, or a percentage
		// cap's), so it is the one field with no `condition`.
		expect(byId.get("currency")?.condition).toBeUndefined();
		expect(byId.get("ratePercent")?.condition).toEqual({ field: "type", eq: "Percentage off" });
		expect(byId.get("cap")?.condition).toEqual({ field: "type", eq: "Percentage off" });
		expect(byId.get("type")?.initial_value).toBe("Fixed amount off"); // R-12b
		expect(
			((byId.get("type")?.options ?? []) as Array<{ value: string }>).map((o) => o.value),
		).toEqual(["Fixed amount off", "Percentage off"]);
		// The 5 shared axes have no field on the create form at all (§12.2) —
		// each already has a home in the edit form.
		for (const removed of [
			"minSubtotal",
			"startsAt",
			"expiresAt",
			"maxUses",
			"maxUsesPerCustomer",
		]) {
			expect(byId.has(removed)).toBe(false);
		}
	});

	// Currency PR 2: the currency field HINTS the store currency — a placeholder,
	// never a prefill (one field serves both types, and a percentage coupon with no
	// cap must be able to leave it blank).
	test("the create form's currency field hints the store currency: USD until one is saved, then the saved one — never prefilled", async () => {
		await boot(makeCouponsState());
		const before = new Map(
			formFields(await openNewCouponScreen(), "coupons:create").map((f) => [f.action_id, f]),
		);
		expect(before.get("currency")?.placeholder).toBe("USD");
		expect(before.get("currency")?.initial_value).toBeUndefined();

		const settings = new EmdashSettingsStore({ storage, clock: systemClock });
		await settings.update({ currency: "INR" }, idempotencyKey("coupons-store-currency"));
		const after = new Map(
			formFields(await openNewCouponScreen(), "coupons:create").map((f) => [f.action_id, f]),
		);
		expect(after.get("currency")?.placeholder).toBe("INR");
		expect(after.get("currency")?.initial_value).toBeUndefined();

		// A refused create re-renders the screen with the same hint.
		const refused = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: { id: "", code: "", type: "Fixed amount off" },
			}),
		);
		const refusedFields = new Map(
			formFields(refused, "coupons:create").map((f) => [f.action_id, f]),
		);
		expect(refusedFields.get("currency")?.placeholder).toBe("INR");
	});

	test("a settings outage still opens the create screen, with no guessed hint and a line saying why", async () => {
		await boot(makeCouponsState());
		// Saved INR, so a USD hint can only come from the fallback.
		const settings = new EmdashSettingsStore({ storage, clock: systemClock });
		await settings.update({ currency: "INR" }, idempotencyKey("coupons-outage-currency"));
		const list = await loadList();
		const screen = await withSettingsUnreadable(() => openNewCouponScreen(list));
		const byId = new Map(formFields(screen, "coupons:create").map((f) => [f.action_id, f]));
		expect(byId.get("currency")?.placeholder).toBeUndefined();
		expect(byId.get("currency")?.initial_value).toBeUndefined();
		expect(contextTexts(screen)).toContain(
			"Couldn't load your store currency — if this coupon needs a currency, enter it yourself.",
		);
	});

	test("create (fixed_amount) stores EXACT integer minor units; the five shared axes are not on this form and land as explicit null", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: {
				id: "c-ten",
				code: "TENOFF",
				type: "fixed_amount",
				amount: "10.00",
				currency: "usd",
			},
		});
		// EXACT integer minor units on the RECORD, and the five shared axes — which
		// have no field on this form — stored as explicit nulls rather than as
		// anything a coercion invented.
		expect(await stored("c-ten")).toEqual({
			id: "c-ten",
			code: "TENOFF",
			type: "fixed_amount",
			amountCents: 1000,
			rateBps: null,
			capCents: null,
			currency: "USD",
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: null,
			maxUses: null,
			maxUsesPerCustomer: null,
			usesCount: 0,
		});
		const blocks = blocksOf(outcome);
		const banner = bannerOf(blocks);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("created");
		expect(tableRows(blocks).some((r) => r.code === "TENOFF")).toBe(true);
	});

	test("create (percentage) stores exact basis points + cap; the five shared axes land as explicit null even when the request smuggles extra keys", async () => {
		const state = makeCouponsState();
		await boot(state);
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: {
				id: "c-pct",
				code: "PCT7",
				type: "percentage",
				amount: "",
				ratePercent: "7.25",
				cap: "20.00",
				// A cap is an amount: it names its currency.
				currency: "USD",
				// A devtools-crafted request could still send these — the handler
				// must not read them (they are not on the real form).
				minSubtotal: "50.00",
				startsAt: "2026-08-01",
				maxUses: "50",
			},
		});
		// The five shared axes reached the record as EXPLICIT nulls — the smuggled
		// keys were not read — and the economics landed as exact integers.
		expect(await stored("c-pct")).toEqual({
			id: "c-pct",
			code: "PCT7",
			type: "percentage",
			amountCents: null,
			rateBps: 725,
			capCents: 2000,
			currency: "USD",
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: null,
			maxUses: null,
			maxUsesPerCustomer: null,
			usesCount: 0,
		});
	});

	test.each([
		["a 3-decimal amount", { amount: "4.999", currency: "USD" }],
		["a negative amount", { amount: "-1", currency: "USD" }],
		["a zero amount", { amount: "0", currency: "USD" }],
		["a non-numeric amount", { amount: "abc", currency: "USD" }],
		["a bad currency", { amount: "5.00", currency: "US" }],
	])(
		"fixed_amount create with %s is caught at the plugin boundary — nothing is written (money parse edge)",
		async (_label, overrides) => {
			const state = makeCouponsState();
			await boot(state);
			const outcome = await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: { id: "c-bad", code: "BAD", type: "fixed_amount", ...overrides },
			});
			expect(await stored("c-bad"), "nothing is written").toBeNull();
			expect(bannerOf(blocksOf(outcome))?.variant).toBe("error");
		},
	);

	test.each([
		["a 3-decimal rate", "7.255"],
		["a zero rate", "0"],
		["a non-numeric rate", "ten"],
	])(
		"percentage create with %s is caught at the plugin boundary — nothing is written (percent parse edge)",
		async (_label, ratePercent) => {
			const state = makeCouponsState();
			await boot(state);
			const outcome = await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "c-bad",
					code: "BAD",
					type: "percentage",
					amount: "",
					currency: "",
					ratePercent,
				},
			});
			expect(await stored("c-bad"), "nothing is written").toBeNull();
			expect(bannerOf(blocksOf(outcome))?.variant).toBe("error");
		},
	);

	test("CROSS-TYPE honesty: filling a percentage-only field on a fixed_amount create (and vice versa) is an explicit error, never silently dropped", async () => {
		const state = makeCouponsState();
		await boot(state);
		const fixedWithRate = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: {
				id: "c-x",
				code: "X1",
				type: "fixed_amount",
				amount: "5.00",
				currency: "USD",
				ratePercent: "10",
				cap: "",
			},
		});
		expect(await stored("c-x"), "nothing is written").toBeNull();
		expect(bannerOf(blocksOf(fixedWithRate))?.variant).toBe("error");
		// Operator copy names the type in words, never the `fixed_amount` enum.
		expect(String(bannerOf(blocksOf(fixedWithRate))?.description)).toContain(
			"a fixed-amount coupon",
		);
		expect(String(bannerOf(blocksOf(fixedWithRate))?.description)).not.toContain("fixed_amount");

		const pctWithAmount = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: {
				id: "c-y",
				code: "Y1",
				type: "percentage",
				amount: "5.00",
				currency: "",
				ratePercent: "10",
				cap: "",
			},
		});
		expect(await stored("c-y"), "nothing is written").toBeNull();
		expect(bannerOf(blocksOf(pctWithAmount))?.variant).toBe("error");
	});

	test("a create whose ID alone is taken names the ID, not the new code (QA round 2)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "c-five",
					code: "BRANDNEW",
					type: "fixed_amount",
					amount: "5.00",
					currency: "USD",
				},
			}),
		);
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toMatch(/coupon ID "c-five" is already used/);
		expect(String(banner?.description)).not.toMatch(/code "BRANDNEW" is already used/);
	});

	test("a create whose code alone is taken names the code", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "c-brand-new",
					code: "fiveoff",
					type: "fixed_amount",
					amount: "5.00",
					currency: "USD",
				},
			}),
		);
		expect(String(bannerOf(outcome)?.description)).toMatch(
			/code "fiveoff" is already used by another coupon/,
		);
	});

	test("creating a coupon with a duplicate id/code says it is taken, keeps the typing, and writes nothing", async () => {
		const state = makeCouponsState();
		await boot(state);
		const values = {
			id: "c-five",
			code: "FIVEOFF",
			type: "fixed_amount",
			amount: "5.00",
			currency: "USD",
		};
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values,
			}),
		);
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toBe("Coupon not created");
		expect(String(banner?.description)).toMatch(/already used by another coupon/i);
		// A double-submitted create collides with ITSELF: the first one landed. The
		// copy says so rather than sending the operator to invent a new code.
		expect(String(banner?.description)).toMatch(/if you just retried.*check the list/i);
		expect(String(banner?.description)).not.toMatch(/HTTP \d|409|500|outcome unknown/i);
		// The create screen comes back with what was typed (DA-3a-i) — a duplicate
		// is one field away from a success.
		expect(headerTexts(outcome)).toEqual(["New coupon"]);
		expect(formInitialValues(outcome, "coupons:create")).toMatchObject({
			id: "c-five",
			code: "FIVEOFF",
		});
		expect((await stored("c-five"))?.code, "the original survives").toBe("FIVEOFF");
		expect(await couponCount(), "and nothing was added").toBe(2);
	});

	test("a coupon ID with a space is refused ON the create screen, in words, with the typing kept", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa c1",
					code: "QAC1",
					type: "fixed_amount",
					amount: "5.00",
					currency: "USD",
				},
			}),
		);
		expect(String(bannerOf(outcome)?.title)).toBe("Coupon not created");
		expect(String(bannerOf(outcome)?.description)).toMatch(/ID can't contain spaces/i);
		expect(headerTexts(outcome)).toEqual(["New coupon"]);
		expect(await stored("qa c1")).toBeNull();
	});

	test("a coupon CODE with a space is refused on the create screen — a shopper could never type it back reliably", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa-c2",
					code: "QA ADMIN",
					type: "fixed_amount",
					amount: "5.00",
					currency: "USD",
				},
			}),
		);
		expect(String(bannerOf(outcome)?.title)).toBe("Coupon not created");
		expect(String(bannerOf(outcome)?.description)).toMatch(/code can't contain spaces.*QA-ADMIN/i);
		expect(formInitialValues(outcome, "coupons:create")).toMatchObject({ code: "QA ADMIN" });
		expect(await stored("qa-c2")).toBeNull();
	});

	test("a coupon CODE with an accented letter is refused on the create screen", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa-ete",
					code: "ÉTÉ10",
					type: "fixed_amount",
					amount: "5.00",
					currency: "USD",
				},
			}),
		);
		expect(String(bannerOf(outcome)?.description)).toMatch(/plain letters, digits and punctuation/);
		expect(await stored("qa-ete")).toBeNull();
	});

	test("a coupon currency that is not a supported currency (XYZ) is refused on the create screen", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa-xyz",
					code: "QAXYZ",
					type: "fixed_amount",
					amount: "5.00",
					currency: "XYZ",
				},
			}),
		);
		expect(String(bannerOf(outcome)?.description)).toMatch(/XYZ isn't a supported currency/);
		expect(await stored("qa-xyz")).toBeNull();
	});

	test("a PERCENTAGE coupon's cap is an amount: it needs a currency, and is read in it (JPY '500' is ¥500)", async () => {
		await boot(makeCouponsState());
		const base = { type: "percentage", amount: "", currency: "", ratePercent: "10", cap: "500" };
		const refused = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: { id: "pct-nocur", code: "PCTNOCUR", ...base },
			}),
		);
		expect(String(bannerOf(refused)?.description)).toMatch(/enter the currency it is in/);
		expect(await stored("pct-nocur")).toBeNull();
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: { id: "pct-jpy", code: "PCTJPY", ...base, currency: "JPY" },
		});
		expect(await stored("pct-jpy")).toMatchObject({
			capCents: 500,
			currency: "JPY",
			rateBps: 1000,
		});
		// With NO cap a percentage coupon needs no currency, and gets none.
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: { id: "pct-plain", code: "PCTPLAIN", ...base, cap: "" },
		});
		expect(await stored("pct-plain")).toMatchObject({ capCents: null, currency: null });
		// …and a currency typed WITHOUT a cap is refused, never silently bound
		// (it would restrict the coupon to that currency's carts for good).
		const unneeded = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: { id: "pct-eur", code: "PCTEUR", ...base, cap: "", currency: "EUR" },
			}),
		);
		expect(String(bannerOf(unneeded)?.description)).toMatch(/needs a currency only with a cap/);
		expect(await stored("pct-eur")).toBeNull();
	});

	test("a fixed KWD coupon is read in fils: '1.234' is 1234, a fourth decimal is refused", async () => {
		await boot(makeCouponsState());
		const created = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa-kwd",
					code: "KWD1",
					type: "fixed_amount",
					amount: "1.234",
					currency: "KWD",
				},
			}),
		);
		// Payable at checkout now (ADR-0035 amendment): the plain created notice.
		expect(String(bannerOf(created)?.description)).toBe(
			'"KWD1" was added and is live per its validity window.',
		);
		const kwd = await stored("qa-kwd");
		expect(kwd?.amountCents).toBe(1234);
		expect(kwd?.currency).toBe("KWD");
		const refused = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values: {
					id: "qa-kwd4",
					code: "KWD4",
					type: "fixed_amount",
					amount: "1.2345",
					currency: "KWD",
				},
			}),
		);
		expect(String(bannerOf(refused)?.description)).toMatch(/up to three decimal places/);
		expect(await stored("qa-kwd4")).toBeNull();
	});

	test("a bare enum coupon type (a form rendered before the word values) still creates", async () => {
		await boot(makeCouponsState());
		await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:create",
			values: { id: "legacy-pct", code: "LEGACYPCT", type: "percentage", ratePercent: "10" },
		});
		expect((await stored("legacy-pct"))?.type).toBe("percentage");
	});

	test("the unfiltered TRUE-ZERO state shows `empty` (not the table), whose action opens the SAME create screen as the promoted button (E-2)", async () => {
		const state = { coupons: [] as CouponRow[] };
		await boot(state);
		const blocks = await loadList();
		expect(findBlock(blocks, "table")).toBeUndefined();
		const empty = findBlock(blocks, "empty") as
			| { title?: string; actions?: Array<Record<string, unknown>> }
			| undefined;
		expect(empty?.title).toMatch(/no coupons/i);
		const emptyButton = (empty?.actions ?? []).find((a) => a.action_id === "coupons:new");
		// One act, one verb, one wording — the empty state and the promoted
		// button fire the same action id and say the same words.
		expect(emptyButton?.label).toBe("New coupon");
		// No create form anywhere on the list itself, at any row count (INC-14:
		// L-8's bottom accordion is gone — the form lives on the drill-in).
		expect(formFor(blocks, "coupons:create")).toBeUndefined();

		const opened = await click(emptyButton);
		expect(headerTexts(opened)).toEqual(["New coupon"]);
		expect(formFor(opened, "coupons:create")).toBeDefined();
	});

	// -- INC-14: the create action is a button above the data ------------------

	test("INC-14: `New coupon` is a primary BUTTON emitted directly under the intro line, above the table — and no create accordion survives below it", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await loadList();
		// Block ORDER, at the top level: header · context · the create button ·
		// … · table. The button is above the data; the form is not on this
		// screen at all.
		const types = blocks.map((b) => String(b.type));
		expect(types.slice(0, 3)).toEqual(["header", "context", "actions"]);
		expect(types.indexOf("actions")).toBeLessThan(types.indexOf("table"));
		const createButton = buttons(blocks).find((b) => b.action_id === "coupons:new");
		expect(createButton?.type).toBe("button");
		expect(createButton?.label).toBe("New coupon");
		expect(createButton?.style).toBe("primary");
		// The old L-8 create group, in either of its two block_ids, is gone —
		// as is any accordion labelled like a create affordance.
		expect(sectionHeading(blocks, "coupons:new")).toBeUndefined();
		expect(sectionHeading(blocks, "coupons:new:opened")).toBeUndefined();
		expect(findBlocks(blocks, "header").map((h) => String(h.text))).not.toContain("New coupon");
		expect(findBlocks(blocks, "accordion")).toEqual([]); // nothing behind a dropdown
	});

	test("INC-14: the create screen is a drill-in — header, a back control that returns to the list, and the create form", async () => {
		const state = makeCouponsState();
		await boot(state);
		const screen = await openNewCouponScreen();
		expect(headerTexts(screen)).toEqual(["New coupon"]);
		// The list is REPLACED, not pushed down: no table, no picker, no filter.
		expect(findBlock(screen, "table")).toBeUndefined();
		expect(formFor(screen, "coupons:open")).toBeUndefined();
		expect(formFor(screen, "coupons:apply-filter")).toBeUndefined();
		expect(formFor(screen, "coupons:create")).toBeDefined();
		// Nothing is pre-typed on a fresh create (only `type`, R-12b).
		expect(formInitialValues(screen, "coupons:create")).toEqual({ type: "Fixed amount off" });

		const back = buttons(screen).find((b) => b.action_id === "coupons:cancel-new");
		expect(String(back?.label)).toMatch(/back to coupons/i);
		const list = await click(back);
		expect(headerTexts(list)).toEqual(["Coupons"]);
		expect(tableRows(list).map((r) => r.code)).toEqual(["SUMMER25", "FIVEOFF"]);
	});

	// THE PROPERTY THIS INCREMENT MUST NOT LOSE. Before INC-14 a create refusal
	// re-rendered the list and the operator's typed values survived only as
	// unsubmitted state in a form that happened to keep its block_id — which the
	// E-2 force-open path did NOT keep (`coupons:new:opened` → `coupons:new` is a
	// remount, and a remount discards it). The drill-in makes the guarantee
	// explicit and server-side: every refusal carries the submitted values back
	// as `initial_value` (DA-3a-i), so it holds no matter what the client does
	// with the tree.
	test("INC-14/DA-3a-i: a REFUSED create re-renders the create screen with every typed value put back, verbatim", async () => {
		const state = makeCouponsState();
		await boot(state);
		const screen = await openNewCouponScreen();
		// A percentage coupon with an unparseable rate — the refusal is about ONE
		// field, and the other five must not be retyped.
		const typed = {
			id: "summer26",
			code: "SUMMER26",
			type: "percentage",
			amount: "",
			currency: "USD",
			ratePercent: "ten percent",
			cap: "20.00",
		};
		const refused = await submitForm(screen, "coupons:create", typed);
		expect(await stored("summer26"), "the refused create must write nothing").toBeNull();
		expect(bannerOf(refused)?.variant).toBe("error");
		// Still the create screen (not the list), and every value is back.
		expect(headerTexts(refused)).toEqual(["New coupon"]);
		expect(formInitialValues(refused, "coupons:create")).toEqual({
			id: "summer26",
			code: "SUMMER26",
			type: "Percentage off", // the SELECT survives too, so `condition` still reveals the rate fields
			ratePercent: "ten percent", // VERBATIM — never re-derived from a parse that failed
			cap: "20.00",
			currency: "USD",
		});
		// Fixing the one field and resubmitting creates the coupon.
		const created = await submitForm(refused, "coupons:create", {
			...typed,
			ratePercent: "10",
		});
		expect((await stored("summer26"))?.rateBps).toBe(1000);
		expect(bannerOf(created)?.variant).toBe("default");
		// Success DROPS the draft and returns to the list.
		expect(headerTexts(created)).toEqual(["Coupons"]);
		expect(formFor(created, "coupons:create")).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// The computed `Status` column and the `Min spend` money column.
//
// Status is DERIVED at render from the coupon's own window/use bound — the
// record carries no such field and neither does any form on this screen (G2:
// a value the domain owns is displayed, never given an input). These fixtures
// therefore express their boundaries RELATIVE to the render clock: a
// hard-coded `2026-09-01` fixture would quietly change its own expected status
// the day that date passes, which is a time bomb, not a test.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
/** The DAY an offset from the render clock falls on — what a `date_input`
 *  submits, expressed relative for the same reason the fixtures above are. */
const dayAhead = (ms: number) => ahead(ms).slice(0, 10);

/** A coupon row with the incidental fields filled in — the status fixtures
 *  differ only in their window / use bound, so everything else is noise.
 *  `createdAt` is passed explicitly per row to pin the list's newest-first
 *  ordering. */
function couponRow(over: Partial<CouponRow> & { id: string; code: string }): CouponRow {
	return {
		type: "percentage",
		amountCents: null,
		rateBps: 1000,
		capCents: null,
		currency: "USD",
		minSubtotalCents: null,
		startsAt: null,
		expiresAt: null,
		maxUses: null,
		maxUsesPerCustomer: null,
		usesCount: 0,
		createdAt: "2026-01-01T00:00:00.000Z",
		...over,
	};
}

/** The audit seed's three shapes (`EXPIRED20` ended, `LAUNCH2026` not yet
 *  started, `SUMMER25` live) plus the three the seed does not carry: an
 *  unbounded coupon, an exhausted one, and a currency-agnostic minimum. */
function makeStatusCoupons(): { coupons: CouponRow[] } {
	return {
		coupons: [
			couponRow({ id: "c-expired", code: "EXPIRED20", expiresAt: ago(30 * DAY_MS) }),
			couponRow({ id: "c-launch", code: "LAUNCH2026", startsAt: ahead(14 * DAY_MS) }),
			couponRow({ id: "c-summer", code: "SUMMER25", expiresAt: ahead(21 * DAY_MS) }),
			couponRow({ id: "c-forever", code: "FOREVER" }), // no window at all
			couponRow({ id: "c-maxed", code: "MAXEDOUT", maxUses: 25, usesCount: 25 }),
			couponRow({ id: "c-welcome", code: "WELCOME10", maxUses: 500, usesCount: 1 }),
			couponRow({
				id: "c-save5",
				code: "SAVE5",
				type: "fixed_amount",
				amountCents: 500,
				rateBps: null,
				minSubtotalCents: 3000,
			}),
			// A percentage coupon carries no currency, so its minimum has none
			// either — it must render as a plain decimal, not an invented symbol.
			couponRow({ id: "c-noccy", code: "NOCURRENCY", currency: null, minSubtotalCents: 3500 }),
		],
	};
}

/**
 * A coupon with EVERY optional value set — the audit's `WELCOME10` (`PM §E3`):
 * cap, minimum spend, BOTH window bounds and both use bounds at once. It exists
 * to answer one question the two-coupon fixture above cannot, because every
 * coupon there leaves something blank: on a record where NOTHING is unset, does
 * the edit form render each current value as a real `initial_value` (safe), or
 * as a grey `placeholder` the browser submits as `""` (a data-loss bug)?
 *
 * The window bounds are clock-relative like the status fixtures, which buys a
 * second property for free: they carry a real sub-day TIME. A `date_input`
 * shows only the day, so an untouched save that preserved the day but rewrote
 * the time would still be a silent edit — and only an instant with a nonzero
 * time can catch it.
 */
function makeWelcomeState(): { coupons: CouponRow[] } {
	return {
		coupons: [
			couponRow({
				id: "c-welcome",
				code: "WELCOME10",
				currency: null, // a percentage coupon is currency-agnostic
				capCents: 2000, // cap 20.00 (PM §E3)
				minSubtotalCents: 5000, // min spend 50.00
				startsAt: ago(30 * DAY_MS),
				expiresAt: ahead(30 * DAY_MS),
				maxUses: 500, // max uses 500 (PM §E3)
				maxUsesPerCustomer: 2,
				usesCount: 7,
			}),
		],
	};
}

/**
 * A `fixed_amount` coupon carrying a STRAY `capCents` — a cap belongs to the
 * percentage family and this record has no business holding one, but nothing
 * upstream stops it: the service validates each column and never the pair.
 * Reachable through a direct API write, a partial migration, or a coupon whose
 * type was corrected in the database.
 *
 * It is a fixture rather than a curiosity because the edit form renders no
 * `cap` field for this type. Anything that fed the stray value back into the
 * save would trip the cross-type check and refuse EVERY save of this coupon
 * while naming a field the operator cannot see — a dead end with no console
 * escape, on a coupon that saved fine before.
 */
function makeStrayCapState(): { coupons: CouponRow[] } {
	return {
		coupons: [
			couponRow({
				id: "c-stray",
				code: "STRAY5",
				type: "fixed_amount",
				amountCents: 500,
				rateBps: null,
				capCents: 2000, // the stray — percentage-only, on a fixed_amount record
				currency: "USD",
			}),
		],
	};
}

/** The list table's rows keyed by `code` — the fixtures above are read by
 *  identity, never by row index. */
async function statusRowsByCode(): Promise<Map<string, Record<string, unknown>>> {
	const blocks = blocksOf(
		await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
	);
	return new Map(tableRows(blocks).map((r) => [String(r.code), r]));
}

describe("admin Coupons console — computed Status + Min spend (workerd sandbox)", () => {
	test("Status is COMPUTED per row from the window and the use bound: expired / scheduled / active / used up", async () => {
		await boot(makeStatusCoupons());
		const rows = await statusRowsByCode();
		// The three the audit seeds, which today render identically to each
		// other — the whole reason this column exists.
		expect(rows.get("EXPIRED20")?.status).toBe("expired");
		expect(rows.get("LAUNCH2026")?.status).toBe("scheduled");
		expect(rows.get("SUMMER25")?.status).toBe("active");
		// No expiry at all is ACTIVE — never "unknown", never blank.
		expect(rows.get("FOREVER")?.status).toBe("active");
		expect(rows.get("MAXEDOUT")?.status).toBe("used up");
		expect(rows.get("WELCOME10")?.status).toBe("active"); // 1 of 500 — not exhausted
	});

	test("Status is never a form field anywhere on the list (G2) — no input, no filter, no create/edit field claims it", async () => {
		await boot(makeStatusCoupons());
		const blocks = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		const everyField = findBlocks(blocks, "form").flatMap((f) =>
			Array.isArray(f.fields) ? (f.fields as Array<Record<string, unknown>>) : [],
		);
		expect(everyField.length).toBeGreaterThan(0);
		expect(everyField.some((f) => String(f.action_id) === "status")).toBe(false);
		expect(everyField.some((f) => /status|expired|scheduled/i.test(String(f.label ?? "")))).toBe(
			false,
		);
	});

	test("Status renders as PLAIN TEXT: Block Kit's `format` is per COLUMN, so badging only the exceptions is unreachable and the happy path stays quiet (T-5/X-4)", async () => {
		await boot(makeStatusCoupons());
		const blocks = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		const table = tableOf(blocks) as
			| { columns?: Array<{ key: string; format?: string }> }
			| undefined;
		const status = (table?.columns ?? []).find((c) => c.key === "status");
		expect(status).toBeDefined();
		expect(status?.format).toBeUndefined();
		// A badge column would put an identical pill on every live coupon: the
		// renderer badges a whole column or none of it, and an emptied cell in a
		// badge column still draws the pill, only wordless.
		expect((table?.columns ?? []).some((c) => c.format === "badge")).toBe(false);
	});

	test("`Min spend` is money LAST, formatted, currency in the value and NOT repeated in the header; an absent minimum is `—`, never $0.00 or Free", async () => {
		await boot(makeStatusCoupons());
		const rows = await statusRowsByCode();
		expect(rows.get("SAVE5")?.minSpend).toBe("$30.00");
		// Absent ≠ zero: no minimum is an em dash.
		expect(rows.get("FOREVER")?.minSpend).toBe("—");
		expect(rows.get("SUMMER25")?.minSpend).toBe("—");
		// Nothing renders an absent minimum as a ZERO or as a word: the only
		// values on the column are "—" and real, formatted amounts.
		for (const row of rows.values()) {
			expect(String(row.minSpend)).not.toMatch(/^(free|unknown|none|null|\$?0(\.00)?)$/i);
		}
		// A currency-agnostic coupon's floor is an exact plain decimal — no
		// invented symbol, and never dropped to `—` (which would claim there is
		// no minimum when there is one).
		expect(rows.get("NOCURRENCY")?.minSpend).toBe("35.00");
	});

	test("`Uses` reads `N of M` / `N uses` with no `∞` glyph anywhere in the rendered list", async () => {
		await boot(makeStatusCoupons());
		const rows = await statusRowsByCode();
		expect(rows.get("WELCOME10")?.uses).toBe("1 of 500");
		expect(rows.get("MAXEDOUT")?.uses).toBe("25 of 25");
		expect(rows.get("FOREVER")?.uses).toBe("0 uses");
		expect(couponUsesSummary(1, null)).toBe("1 use"); // singular agreement
		const blocks = blocksOf(
			await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" }),
		);
		expect(JSON.stringify(blocks)).not.toContain("∞");
	});

	test("assertBlockContract holds on the Status/Min spend list render (§15 V-3)", async () => {
		await boot(makeStatusCoupons());
		assertBlockContract(
			blocksOf(await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" })),
			{ screen: "coupons", level: "list" },
		);
	});
});

// The boundaries, against an EXPLICIT `now` — the one place the console's
// answer must agree with `validateCoupon`'s to the instant, since an operator
// reading `active` on a coupon checkout has already started refusing is worse
// than no column at all.
describe("couponStatus — boundaries and precedence (mirrors the domain's validateCoupon)", () => {
	const NOW = "2026-07-31T12:00:00.000Z";
	const at = (over: Partial<Parameters<typeof couponStatus>[0]>) =>
		couponStatus({ startsAt: null, expiresAt: null, maxUses: null, usesCount: 0, ...over }, NOW);

	test("bounds are compared as INSTANTS, like the domain: a millisecond-less bound is judged right", () => {
		const half = "2026-07-31T12:00:00.500Z";
		const status = (over: Partial<Parameters<typeof couponStatus>[0]>) =>
			couponStatus({ startsAt: null, expiresAt: null, maxUses: null, usesCount: 0, ...over }, half);
		expect(status({ startsAt: "2026-07-31T12:00:00Z" })).toBe("active");
		expect(status({ expiresAt: "2026-07-31T12:00:00Z" })).toBe("expired");
	});

	test("an offset-bearing bound is the instant it denotes — expiry ended, start not yet arrived", () => {
		// NOW is 12:00:00.000Z.
		expect(at({ expiresAt: "2026-07-31T13:00:00+01:00" })).toBe("expired");
		expect(at({ startsAt: "2026-07-31T07:00:01-05:00" })).toBe("scheduled");
	});

	test("an UNREADABLE bound reads `invalid` — checkout refuses it, and it is never shown as live", () => {
		for (const bad of ["2026-13-01", "2026-07-31T12:00:00", "garbage"]) {
			expect(at({ startsAt: bad }), `start ${bad}`).toBe("invalid");
			expect(at({ expiresAt: bad }), `expiry ${bad}`).toBe("invalid");
		}
	});

	test("the end bound is EXCLUSIVE: expiring exactly now is already expired, a millisecond later is still active", () => {
		expect(at({ expiresAt: NOW })).toBe("expired");
		expect(at({ expiresAt: "2026-07-31T12:00:00.001Z" })).toBe("active");
	});

	test("the start bound is INCLUSIVE: starting exactly now is active, a millisecond later is scheduled", () => {
		expect(at({ startsAt: NOW })).toBe("active");
		expect(at({ startsAt: "2026-07-31T12:00:00.001Z" })).toBe("scheduled");
	});

	test("an expiry earlier TODAY is expired — the comparison is the instant, not the calendar day", () => {
		expect(at({ expiresAt: "2026-07-31T00:00:00.000Z" })).toBe("expired");
		expect(at({ expiresAt: "2026-07-31T23:59:59.000Z" })).toBe("active");
	});

	test("no bounds at all is active, not unknown", () => {
		expect(at({})).toBe("active");
	});

	test("the use bound only fires once it is REACHED (>= maxUses), and only inside the window", () => {
		expect(at({ maxUses: 500, usesCount: 499 })).toBe("active");
		expect(at({ maxUses: 500, usesCount: 500 })).toBe("used up");
		expect(at({ maxUses: 500, usesCount: 501 })).toBe("used up");
	});

	test("when two conditions hold the FIRST refusal wins, in the domain's own check order", () => {
		// Exhausted AND expired reads `expired`: that is the reason checkout gives.
		expect(at({ expiresAt: "2026-07-30T12:00:00.000Z", maxUses: 1, usesCount: 1 })).toBe("expired");
		// Exhausted AND not yet started reads `scheduled`, same reasoning.
		expect(at({ startsAt: "2026-08-01T12:00:00.000Z", maxUses: 1, usesCount: 1 })).toBe(
			"scheduled",
		);
	});
});

describe("admin Coupons console — detail/edit leaf (workerd sandbox)", () => {
	test("opening a coupon drills to its detail via the open form's OWN encoded target (a combobox, never a select — L-7/X-22), loading the FULL summary (incl. the window)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const list = await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" });
		const listBlocks = blocksOf(list);
		const openField = formFields(listBlocks, "coupons:open").find((f) => f.action_id === "target");
		expect(openField?.type).toBe("combobox"); // R-17a/R-17b, X-22
		expect(openField?.initial_value).toBe("none");
		const option = openTargetOptions(listBlocks).find(
			(o) => decodePath(o.value)?.[0] === "FIVEOFF",
		);
		expect(option).toBeDefined();
		// §12.2's own picker vocabulary: `<code> · 20% off · 3 uses`.
		expect(option!.label).toBe("FIVEOFF · $5.00 off · 0 uses");

		const blocks = await openCoupon("FIVEOFF");
		// The detail load is the exact-search read — the only read that carries
		// startsAt/expiresAt, and the full-replace edit form MUST pre-fill the
		// window or saving would silently clear it. In-process there is no
		// request to inspect, so the WINDOW ITSELF is the evidence: the `Valid`
		// field and the date pre-fills below are only renderable if that read
		// carried the window.
		expect(headerTexts(blocks)).toContain("Coupon — FIVEOFF");
		expect(panelLabels(blocks)).toEqual(["Coupon", "Redemptions"]); // D-2, constant set
		const fields = detailFields(blocks);
		// M-10/F-2: no bare internal "id" row — the code is the human handle.
		expect(fields.has("ID")).toBe(false);
		// ...and no `Code` ROW either: the header asserted above already reads
		// `Coupon — FIVEOFF`. D-1a caps this strip at SIX entries, so the
		// duplicate is what pays for the `Status` entry that now leads it.
		expect(fields.has("Code")).toBe(false);
		expect(fields.get("Status")).toBe("active");
		expect(fields.get("Type")).toBe("Fixed amount off");
		expect(fields.get("Discount")).toBe("$5.00 off");
		expect(fields.get("Uses")).toBe("0 uses");
		expect(fields.get("Currency")).toBe("USD");
		// M-6, console-wide since INC-10: the last raw wire instant in the console
		// is gone, and the label dropped `(UTC)` because the VALUE carries the zone.
		expect(fields.get("Created")).toBe("1 Jun 2026, 00:00 UTC");
		expect(fields.get("Minimum spend")).toBe("$35.00");
		expect(fields.get("Valid")).toBe("from 1 Jul 2026");
		expect(fields.get("Redemptions")).toBe("0");
		expect(fields.get("Max uses")).toBe("unlimited");
		// M-11a: the axis is named, never a bare "Remaining".
		expect(fields.has("Remaining")).toBe(false);
		expect(fields.get("Remaining redemptions")).toBe("unlimited");
		expect(actionButtons(blocks).some((e) => e.action_id === "coupons:back")).toBe(true);
	});

	test("the Redemptions meter renders only when max uses is set, and never carries money as a bare count", async () => {
		const state = makeCouponsState();
		await boot(state);
		const unlimited = await openCoupon("FIVEOFF"); // maxUses null
		expect(findBlock(unlimited, "meter")).toBeUndefined();

		const capped = await openCoupon("SUMMER25"); // maxUses 100, usesCount 3
		const meter = findBlock(capped, "meter") as
			| { label?: string; value?: number; max?: number; custom_value?: string }
			| undefined;
		expect(meter).toBeDefined();
		expect(meter?.value).toBe(3);
		expect(meter?.max).toBe(100);
		expect(meter?.custom_value).toBe("3 of 100");
	});

	test("the Edit group is an always-open section BELOW the reading the operator came for — and its heading carries the discount + window (D-6)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const editGroup = sectionHeading(blocks, "coupons:c-five:edit");
		expect(editGroup).toBeDefined();
		// PM §E3b: a screen opened to READ must answer before the editor starts —
		// the panel's own fields (Minimum spend, Valid) come first, then the
		// heading, then the full-replace warning ahead of the form.
		const couponPanel = panel(blocks, "Coupon");
		const headingAt = couponPanel.indexOf(editGroup as Blk);
		expect(headingAt).toBeGreaterThan(0);
		expect(couponPanel.findIndex((b) => b.type === "fields")).toBeLessThan(headingAt);
		expect(sectionBlocks(blocks, "coupons:c-five:edit")[0]?.type).toBe("banner");
		// The heading itself still states what the coupon does (D-6).
		expect(String(editGroup?.text)).toContain("Edit —");
		expect(String(editGroup?.text)).toContain("$5.00 off");
		expect(String(editGroup?.text).length).toBeLessThanOrEqual(60); // X-11
		// NOTHING is force-opened on a plain detail render (X-18).
		expect(findBlocks(blocks, "accordion")).toEqual([]);
	});

	test("the destructive full-replace warning outranks the field labels it warns about — a `banner`, not the `context` line it used to be", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const body = sectionBlocks(blocks, "coupons:c-five:edit") as Blk[];
		const warning = body.find((b) => b.type === "banner");
		expect(warning, "the full-replace warning must be a banner").toBeDefined();
		expect(warning?.variant).toBe("alert"); // X-26: default|alert|error only
		expect(String(warning?.title)).toContain("replaces every field");
		expect(String(warning?.description)).toContain("saves as unset, not unchanged");
		expect(String(warning?.description).length).toBeLessThanOrEqual(240); // X-11
		// The old rendering was `context` — `text-sm text-kumo-subtle`, the same
		// weight as the labels below it. No context line may still carry the
		// warning's own claim.
		for (const ctx of body.filter((b) => b.type === "context")) {
			expect(String(ctx.text)).not.toContain("saves as unset");
		}
		// The end-of-day reading IS stated, and in the group the dates live in.
		const dateNote = body.find(
			(b) => b.type === "context" && String(b.text).includes("END of its expiry date"),
		);
		expect(dateNote, "the end-of-day reading must be stated").toBeDefined();
	});

	test("the edit form carries couponId/code/type INVISIBLY in its block_id (F-2) and pre-fills every editable field (unset ⇒ blank), so an untouched save cannot clear anything", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const form = formFor(blocks, "coupons:save");
		expect(form).toBeDefined();
		const carried = decodeCarrier(form!.block_id as string);
		expect(carried?.couponId).toBe("c-five");
		expect(carried?.code).toBe("FIVEOFF");
		expect(carried?.type).toBe("fixed_amount");
		const fields = formFields(blocks, "coupons:save");
		const byId = new Map(fields.map((f) => [f.action_id, f]));
		// None of these ride as VISIBLE fields (F-2).
		for (const forbidden of ["couponId", "code", "type"]) {
			expect(byId.has(forbidden)).toBe(false);
		}
		expect(byId.get("amount")?.type).toBe("text_input"); // never number_input (float)
		expect(byId.get("amount")?.initial_value).toBe("5.00");
		expect(byId.get("minSubtotal")?.initial_value).toBe("35.00");
		// The window is a DATE element pre-filled with the DAY its stored instant
		// falls on — nobody hand-types an RFC 3339 timestamp with milliseconds.
		expect(byId.get("startsAt")?.type).toBe("date_input");
		expect(byId.get("startsAt")?.initial_value).toBe("2026-07-01");
		expect(byId.get("expiresAt")?.type).toBe("date_input");
		expect(byId.get("expiresAt")?.initial_value).toBeUndefined(); // unset ⇒ blank
		expect(byId.get("maxUses")?.initial_value).toBeUndefined();
		// a fixed_amount coupon renders NO percentage-only fields
		expect(byId.has("ratePercent")).toBe(false);
		expect(byId.has("cap")).toBe(false);
	});

	test("UNCHANGED semantics: saving the untouched pre-fill writes a full replacement carrying every current value — nothing is cleared", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const outcome = await submitForm(blocks, "coupons:save", { ...FIVEOFF_PREFILL });
		// EVERY editable key is written explicitly (the save is a full replace,
		// never relying on an omit⇒null coercion), with "unset" as an explicit
		// null — and in-process the PERSISTED RECORD is what proves it.
		expect(await stored("c-five")).toMatchObject({
			amountCents: 500,
			rateBps: null,
			capCents: null,
			minSubtotalCents: 3500,
			startsAt: "2026-07-01T00:00:00.000Z",
			expiresAt: null,
			maxUses: null,
			maxUsesPerCustomer: null,
		});
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("saved");
	});

	test("a JPY coupon is edited in WHOLE YEN: the form shows 500 / 3500, and '600' saves as 600 — the carried currency decides", async () => {
		const state = makeCouponsState();
		const five = state.coupons.find((c) => c.id === "c-five");
		if (five === undefined) throw new Error("fixture moved");
		five.currency = "JPY";
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const byId = new Map(formFields(blocks, "coupons:save").map((f) => [f.action_id, f]));
		expect(byId.get("amount")?.initial_value).toBe("500");
		expect(byId.get("minSubtotal")?.initial_value).toBe("3500");
		await submitForm(blocks, "coupons:save", {
			...FIVEOFF_PREFILL,
			amount: "600",
			minSubtotal: "3500",
		});
		expect(await stored("c-five")).toMatchObject({ amountCents: 600, minSubtotalCents: 3500 });
	});

	test("LEGACY: a percentage coupon whose cap predates bound currencies edits exactly as before — hundredths, no currency", async () => {
		// SUMMER25: percentage, capCents 2000, currency null — written on an
		// earlier version. Its cap is still read and written in hundredths.
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const byId = new Map(formFields(blocks, "coupons:save").map((f) => [f.action_id, f]));
		expect(byId.get("cap")?.initial_value).toBe("20.00");
		// It says what its amounts mean (×100, in the cart currency's smallest
		// unit — yen for a JPY cart) and offers no currency field until cleared.
		expect(String(byId.get("cap")?.label)).toMatch(/×100 in the cart currency's smallest unit/);
		expect(byId.has("currency")).toBe(false);
		await submitForm(blocks, "coupons:save", {
			...SUMMER25_PREFILL,
			showLimits: true,
			cap: "25.00",
		});
		expect(await stored("c-summer")).toMatchObject({ capCents: 2500, currency: null });
		// Binding a currency to it now would re-read those amounts — refused.
		const again = await openCoupon("SUMMER25");
		const refused = await submitForm(again, "coupons:save", {
			...SUMMER25_PREFILL,
			showLimits: true,
			// A crafted submit — the form renders no such field — with the cap in
			// whole yen, so it is the RULES CLIENT's legacy refusal that answers.
			cap: "2500",
			currency: "JPY",
		});
		expect(String(bannerOf(refused)?.description)).toMatch(/set before they carried a currency/);
		expect((await stored("c-summer"))?.currency).toBeNull();
	});

	test("a percentage coupon with NO bounds gains a cap only with a currency, which is then bound to it", async () => {
		const state = makeCouponsState();
		const summer = state.coupons.find((c) => c.id === "c-summer");
		if (summer === undefined) throw new Error("fixture moved");
		summer.capCents = null;
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const prefill = { ratePercent: "10.00", expiresAt: "2026-09-01", showLimits: true, cap: "500" };
		const refused = await submitForm(blocks, "coupons:save", prefill);
		expect(String(bannerOf(refused)?.description)).toMatch(/enter the currency it is in/);
		expect((await stored("c-summer"))?.capCents).toBeNull();
		const again = await openCoupon("SUMMER25");
		await submitForm(again, "coupons:save", { ...prefill, currency: "JPY" });
		expect(await stored("c-summer")).toMatchObject({ capCents: 500, currency: "JPY" });
		// Bound for good: clearing the cap keeps the currency (documented).
		const third = await openCoupon("SUMMER25");
		await submitForm(third, "coupons:save", { ...prefill, cap: "" });
		expect(await stored("c-summer")).toMatchObject({ capCents: null, currency: "JPY" });
	});

	test("the form carries the currency it was RENDERED with: a coupon bound since is refused at submit, and nothing is written", async () => {
		const state = makeCouponsState();
		const summer = state.coupons.find((c) => c.id === "c-summer");
		if (summer === undefined) throw new Error("fixture moved");
		summer.capCents = null;
		await boot(state);
		// The form is rendered while the coupon is UNBOUND (watermark empty)…
		const blocks = await openCoupon("SUMMER25");
		expect(
			decodeCarrier(formFor(blocks, "coupons:save")!.block_id as string)?.renderedCurrency,
		).toBe("");
		// …then another admin binds JPY with a cap of ¥500.
		const current = await couponStore.findById("c-summer");
		if (current === null) throw new Error("seed missing");
		await couponStore.update("c-summer", {
			bindCurrency: toCurrency("JPY"),
			amountCents: null,
			rateBps: current.rateBps,
			capCents: toCents(500),
			minSubtotalCents: null,
			startsAt: current.startsAt,
			expiresAt: current.expiresAt,
			maxUses: current.maxUses,
			maxUsesPerCustomer: current.maxUsesPerCustomer,
		});
		// The stale form's "5.00" (typed as an unbound, hundredths cap) is refused.
		const refused = await submitForm(blocks, "coupons:save", {
			ratePercent: "10.00",
			expiresAt: "2026-09-01",
			showLimits: true,
			cap: "5.00",
		});
		expect(String(bannerOf(refused)?.description)).toMatch(/currency changed since you opened it/);
		expect(await stored("c-summer")).toMatchObject({ capCents: 500, currency: "JPY" });
	});

	test("a TAMPERED watermark can only refuse — amounts are always read in the stored currency", async () => {
		const state = makeCouponsState();
		const five = state.coupons.find((c) => c.id === "c-five");
		if (five === undefined) throw new Error("fixture moved");
		five.currency = "JPY";
		await boot(state);
		const real = decodeCarrier(
			formFor(await openCoupon("FIVEOFF"), "coupons:save")!.block_id as string,
		)!;
		const submit = (renderedCurrency: string) =>
			sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:save",
				values: { ...FIVEOFF_PREFILL, amount: "600", minSubtotal: "3500" },
				block_id: encodeCarrier("coupons:edit", { ...real, renderedCurrency }),
			});
		// Claiming USD (hundredths) does not re-scale "600": it is refused.
		const refused = blocksOf(await submit("USD"));
		expect(String(bannerOf(refused)?.description)).toMatch(/currency changed since you opened it/);
		expect((await stored("c-five"))?.amountCents).toBe(500);
		// Claiming "unbound" (empty) is refused the same way.
		expect(String(bannerOf(blocksOf(await submit("")))?.description)).toMatch(
			/currency changed since you opened it/,
		);
		expect((await stored("c-five"))?.amountCents).toBe(500);
		// A form with NO watermark (rendered before it existed) is refused, to be reloaded.
		const { renderedCurrency: _gone, ...noWatermark } = real;
		const stale = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:save",
				values: { ...FIVEOFF_PREFILL, amount: "600", minSubtotal: "3500" },
				block_id: encodeCarrier("coupons:edit", noWatermark),
			}),
		);
		expect(String(bannerOf(stale)?.description)).toMatch(/form is out of date/);
		expect((await stored("c-five"))?.amountCents).toBe(500);
		// The true watermark saves, read in the STORED currency: 600 yen.
		await submit("JPY");
		expect((await stored("c-five"))?.amountCents).toBe(600);
	});

	test("a BOUND percentage coupon names its currency on the cap and minimum labels, and the detail says it applies only there", async () => {
		const state = makeCouponsState();
		const summer = state.coupons.find((c) => c.id === "c-summer");
		if (summer === undefined) throw new Error("fixture moved");
		summer.currency = "JPY";
		summer.capCents = 500;
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const byId = new Map(formFields(blocks, "coupons:save").map((f) => [f.action_id, f]));
		expect(byId.get("cap")?.label).toBe("Discount cap (optional, JPY)");
		expect(byId.get("minSubtotal")?.label).toBe("Minimum spend (optional, JPY)");
		expect(byId.get("cap")?.initial_value).toBe("500");
		const fields = detailFields(blocks);
		expect(fields.get("Currency")).toBe("JPY — applies only to carts in JPY");
	});

	test("a MINIMUM-ONLY bound coupon works like a cap-bound one: a minimum with a currency binds it", async () => {
		const state = makeCouponsState();
		const summer = state.coupons.find((c) => c.id === "c-summer");
		if (summer === undefined) throw new Error("fixture moved");
		summer.capCents = null;
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		await submitForm(blocks, "coupons:save", {
			ratePercent: "10.00",
			expiresAt: "2026-09-01",
			showLimits: true,
			cap: "",
			minSubtotal: "3000",
			currency: "JPY",
		});
		expect(await stored("c-summer")).toMatchObject({
			capCents: null,
			minSubtotalCents: 3000,
			currency: "JPY",
		});
	});

	test("binding a THREE-decimal currency on EDIT saves with the plain notice a create gives", async () => {
		const state = makeCouponsState();
		const summer = state.coupons.find((c) => c.id === "c-summer");
		if (summer === undefined) throw new Error("fixture moved");
		summer.capCents = null;
		await boot(state);
		const saved = await submitForm(await openCoupon("SUMMER25"), "coupons:save", {
			ratePercent: "10.00",
			expiresAt: "2026-09-01",
			showLimits: true,
			cap: "1.500",
			currency: "KWD",
		});
		expect(bannerOf(saved)?.variant).toBe("default");
		expect(String(bannerOf(saved)?.description)).toBe(
			"Every field was replaced with the submitted values (last write wins). Orders already placed keep their snapshotted discount.",
		);
		expect(await stored("c-summer")).toMatchObject({ capCents: 1500, currency: "KWD" });
	});

	test("CLEAR semantics: blanking a pre-filled field saves it as an explicit null, and the reloaded detail shows it cleared", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const outcome = await submitForm(blocks, "coupons:save", {
			...FIVEOFF_PREFILL,
			// `minSubtotal` sits behind the disclosure, and blanking a bound the
			// operator never opened is not an instruction — so a deliberate clear
			// carries the toggle they had to flip to reach the field.
			showLimits: true,
			minSubtotal: "",
			startsAt: "",
		});
		const coupon = await stored("c-five");
		expect(coupon?.amountCents).toBe(500); // carried, not clobbered
		expect(coupon?.minSubtotalCents).toBeNull();
		expect(coupon?.startsAt).toBeNull();
		// The re-rendered edit form reflects the clear — its pre-fill is blank now.
		const fields = formFields(outcome, "coupons:save");
		const byId = new Map(fields.map((f) => [f.action_id, f]));
		expect(byId.get("minSubtotal")?.initial_value).toBeUndefined();
		expect(bannerOf(outcome)?.variant).toBe("default");
	});

	test("a PERCENTAGE coupon's edit form pre-fills its own family (rate, cap, window, use bounds) and renders no fixed-amount fields", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const form = formFor(blocks, "coupons:save");
		const carried = decodeCarrier(form!.block_id as string);
		expect(carried?.type).toBe("percentage");
		const fields = formFields(blocks, "coupons:save");
		const byId = new Map(fields.map((f) => [f.action_id, f]));
		expect(byId.get("ratePercent")?.type).toBe("text_input"); // never number_input (float)
		expect(byId.get("ratePercent")?.initial_value).toBe("10.00");
		expect(byId.get("cap")?.initial_value).toBe("20.00");
		expect(byId.get("expiresAt")?.type).toBe("date_input");
		expect(byId.get("expiresAt")?.initial_value).toBe("2026-09-01");
		expect(byId.get("maxUses")?.initial_value).toBe("100");
		expect(byId.get("maxUsesPerCustomer")?.initial_value).toBe("1");
		expect(byId.get("minSubtotal")?.initial_value).toBeUndefined(); // unset ⇒ blank
		expect(byId.get("startsAt")?.initial_value).toBeUndefined();
		// a percentage coupon renders NO fixed-amount-only field
		expect(byId.has("amount")).toBe(false);
	});

	test("UNCHANGED semantics (percentage): saving the untouched pre-fill writes a full replacement carrying rate/cap/window/use bounds — nothing is cleared", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const outcome = await submitForm(blocks, "coupons:save", { ...SUMMER25_PREFILL });
		expect(bannerOf(outcome)?.variant).toBe("default");
		expect(await stored("c-summer")).toMatchObject({
			amountCents: null,
			rateBps: 1000, // unchanged
			capCents: 2000,
			minSubtotalCents: null,
			startsAt: null,
			expiresAt: "2026-09-01T00:00:00.000Z",
			maxUses: 100,
			maxUsesPerCustomer: 1,
		});
	});

	test("CLEAR semantics (percentage): blanking cap/expiry/use bounds saves each as an explicit null while the rate is carried; the reloaded form shows them cleared", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const outcome = await submitForm(blocks, "coupons:save", {
			...SUMMER25_PREFILL,
			// Three of these four sit behind the disclosure — a deliberate clear
			// carries the toggle the operator had to flip to reach them.
			showLimits: true,
			cap: "",
			expiresAt: "",
			maxUses: "",
			maxUsesPerCustomer: "",
		});
		const coupon = await stored("c-summer");
		expect(coupon?.capCents).toBeNull();
		expect(coupon?.expiresAt).toBeNull();
		expect(coupon?.maxUses).toBeNull();
		expect(coupon?.maxUsesPerCustomer).toBeNull();
		expect(coupon?.rateBps).toBe(1000);
		// The re-rendered edit form reflects the clears — pre-fills are blank now.
		const fields = formFields(outcome, "coupons:save");
		const byId = new Map(fields.map((f) => [f.action_id, f]));
		expect(byId.get("cap")?.initial_value).toBeUndefined();
		expect(byId.get("expiresAt")?.initial_value).toBeUndefined();
		expect(byId.get("maxUses")?.initial_value).toBeUndefined();
		expect(bannerOf(outcome)?.variant).toBe("default");
	});

	test("CHANGED semantics (percentage): edited rate/cap/expiry/use bounds persist exact integers (bps, minor units), with a NEW expiry day resolved to the END of that day", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const outcome = await submitForm(blocks, "coupons:save", {
			...SUMMER25_PREFILL,
			ratePercent: "12.5",
			cap: "25.00",
			expiresAt: "2026-10-01",
			maxUses: "200",
			maxUsesPerCustomer: "2",
		});
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("saved");
		expect(await stored("c-summer")).toMatchObject({
			amountCents: null,
			rateBps: 1250, // "12.5" ⇒ exact integer bps, padded fraction
			capCents: 2500,
			minSubtotalCents: null,
			startsAt: null,
			// END of the chosen day. The domain's window is `[startsAt, expiresAt)`
			// — an exclusive end pinned to midnight would retire the code at the
			// START of the day the operator picked, a full day early and a day
			// earlier than the screen's own `Valid` reading claims.
			expiresAt: "2026-10-01T23:59:59.999Z",
			maxUses: 200,
			maxUsesPerCustomer: 2,
		});
	});

	test("an expiry at-or-before the start is caught at the plugin boundary on SAVE — nothing is written", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const before = await stored("c-summer");
		const outcome = await submitForm(blocks, "coupons:save", {
			...SUMMER25_PREFILL,
			startsAt: "2026-09-01T00:00:00Z",
			expiresAt: "2026-08-01T00:00:00Z",
		});
		expect(await stored("c-summer"), "nothing is written").toEqual(before);
		expect(bannerOf(outcome)?.variant).toBe("error");
	});

	test("a percentage coupon cannot blank its rate — the one axis with no 'unset'; nothing is written, context preserved", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("SUMMER25");
		const before = await stored("c-summer");
		const outcome = await submitForm(blocks, "coupons:save", {
			...SUMMER25_PREFILL,
			ratePercent: "",
		});
		expect(await stored("c-summer"), "nothing is written").toEqual(before);
		expect(bannerOf(outcome)?.variant).toBe("error");
		expect(headerTexts(outcome)).toContain("Coupon — SUMMER25");
	});

	test("a fixed_amount coupon cannot blank its amount — the one axis with no 'unset' (the domain requires it); nothing is written", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const before = await stored("c-five");
		const outcome = await submitForm(blocks, "coupons:save", { ...FIVEOFF_PREFILL, amount: "" });
		expect(await stored("c-five"), "nothing is written").toEqual(before);
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		// still on the detail (the merchant's context is preserved)
		expect(headerTexts(outcome)).toContain("Coupon — FIVEOFF");
	});

	test("saving a coupon that no longer exists renders an honest not-found notice", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		await couponStore.delete("c-five"); // vanished mid-edit
		const outcome = await submitForm(blocks, "coupons:save", { ...FIVEOFF_PREFILL });
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toMatch(/not found/i);
	});

	test("a save whose block_id fails to decode (a tampered/expired form) is a rendered error, never a silent bounce", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:save",
			values: { amount: "5.00" },
			block_id: "not-a-carrier",
		});
		const blocks = blocksOf(outcome);
		expect(bannerOf(blocks)?.variant).toBe("error");
		// A tampered carrier names no coupon, so "nothing was written" is the
		// whole registry standing untouched.
		expect(await couponCount()).toBe(2);
		expect(await stored("c-five")).toMatchObject({ amountCents: 500 });
	});

	test("an unredeemed coupon's detail offers a GENERIC 'Delete coupon' button (M-7: the code lives in confirm.title, not the button label) with audit-trail danger copy; a REDEEMED coupon's detail withholds it honestly (DA-7)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const deletable = await openCoupon("FIVEOFF");
		const deleteButton = actionButtons(deletable).find((e) => e.action_id === "coupons:delete");
		expect(deleteButton).toBeDefined();
		expect(deleteButton!.label).toBe("Delete coupon"); // generic — M-7
		expect(deleteButton!.style).toBe("danger");
		const confirm = confirmOf(deleteButton);
		expect(confirm.style).toBe("danger");
		expect(confirm.title).toBe("Delete FIVEOFF?"); // the code lives HERE
		expect(String(confirm.text)).toMatch(/never-redeemed/i);
		expect(String(confirm.text).length).toBeLessThanOrEqual(200); // X-11

		const redeemed = await openCoupon("SUMMER25");
		expect(actionButtons(redeemed).some((e) => e.action_id === "coupons:delete")).toBe(false);
		const blockedNote = findBlocks(redeemed, "context").find((b) =>
			/audit trail/i.test(String(b.text)),
		);
		expect(blockedNote).toBeDefined();
		expect(String(blockedNote?.text)).toContain("redeemed 3 times");
		// DA-7a: names the alternative, no "deliberately"/"there is no"/"we do not".
		expect(String(blockedNote?.text)).not.toMatch(/deliberately|there is no|we do not/i);
		expect(String(blockedNote?.text)).toMatch(/Retire coupon/);
	});

	test("Delete coupon is on the coupon's main panel, beside Retire — not only under Redemptions (QA round 2)", async () => {
		const state = makeCouponsState();
		await boot(state);
		const detail = await openCoupon("FIVEOFF");
		const tabs = findBlocks(detail, "tab")[0] as {
			panels?: Array<{ label: string; blocks: Blk[] }>;
		};
		const main = tabs.panels?.find((p) => p.label === "Coupon");
		expect(main).toBeDefined();
		expect(actionButtons(main!.blocks).some((e) => e.action_id === "coupons:delete")).toBe(true);
	});

	test("Retire and Delete are not inside the Edit section: its body ends the panel", async () => {
		const state = makeCouponsState();
		await boot(state);
		const detail = await openCoupon("FIVEOFF");
		const ids = actionButtons(sectionBlocks(detail, "coupons:c-five:edit") as Blk[]).map(
			(e) => e.action_id,
		);
		expect(ids).not.toContain("coupons:retire");
		expect(ids).not.toContain("coupons:delete");
		expect(actionButtons(detail).some((e) => e.action_id === "coupons:retire")).toBe(true);
	});

	test("Retire ends a LIVE coupon now — redeemed or not — keeping its economics and its uses, and the detail says checkout refuses it", async () => {
		// QA: the copy said "retire this coupon" and there was no control that did
		// it; a redeemed coupon could not be deleted either. Retiring is setting the
		// expiry to NOW — the window the domain already enforces (`[startsAt,
		// expiresAt)`), so checkout refuses the code at once, nothing about the
		// redemptions moves, and extending the expiry later reopens it.
		const live = {
			coupons: [
				{
					id: "c-live",
					code: "LIVE10",
					type: "fixed_amount",
					amountCents: 1000,
					rateBps: null,
					capCents: null,
					currency: "USD",
					minSubtotalCents: 2000,
					startsAt: "2026-01-01T00:00:00.000Z",
					expiresAt: null,
					maxUses: 50,
					maxUsesPerCustomer: 2,
					usesCount: 2,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		await boot(live);
		const detail = await openCoupon("LIVE10");
		const retire = actionButtons(detail).find((e) => e.action_id === "coupons:retire");
		expect(retire, "a live coupon offers Retire").toBeDefined();
		expect(retire!.label).toBe("Retire coupon"); // generic — M-7
		const confirm = confirmOf(retire);
		expect(confirm.title).toBe("Retire LIVE10?");
		expect(String(confirm.text).length).toBeLessThanOrEqual(200);
		// A shopper mid-checkout with the code applied is refused on their next
		// quote; the confirm says so before the click.
		expect(String(confirm.text)).toMatch(/mid-checkout/i);

		const before = Date.now();
		const after = await click(retire);
		const record = await stored("c-live");
		expect(record?.expiresAt).not.toBeNull();
		const endedAt = Date.parse(String(record?.expiresAt));
		expect(endedAt).toBeGreaterThanOrEqual(before - 1000);
		expect(endedAt).toBeLessThanOrEqual(Date.now());
		// Everything else is exactly as it was — retiring is not an edit.
		expect(record).toMatchObject({
			amountCents: 1000,
			minSubtotalCents: 2000,
			startsAt: "2026-01-01T00:00:00.000Z",
			maxUses: 50,
			maxUsesPerCustomer: 2,
			usesCount: 2,
		});
		expect(topLevelBanners(after).map((b) => b.title)).toEqual([
			"Coupon retired",
			"This coupon is expired",
		]);
		// The window it replaced is in the notice, so reopening it is a copy job.
		expect(String(topLevelBanners(after)[0]?.description)).toMatch(/Was valid from 1 Jan 2026/);
		// And it is not offered again on a coupon that has already ended.
		expect(actionButtons(after).some((e) => e.action_id === "coupons:retire")).toBe(false);
	});

	test("a SCHEDULED coupon retired before it starts ends now too — its future start is dropped so the window is not left inverted", async () => {
		const scheduled = {
			coupons: [
				{
					id: "c-later",
					code: "LATER5",
					type: "fixed_amount",
					amountCents: 500,
					rateBps: null,
					capCents: null,
					currency: "USD",
					minSubtotalCents: null,
					startsAt: "2099-01-01T00:00:00.000Z",
					expiresAt: null,
					maxUses: null,
					maxUsesPerCustomer: null,
					usesCount: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			],
		};
		await boot(scheduled);
		const detail = await openCoupon("LATER5");
		await click(actionButtons(detail).find((e) => e.action_id === "coupons:retire"));
		const record = await stored("c-later");
		expect(record?.startsAt).toBeNull();
		expect(Date.parse(String(record?.expiresAt))).toBeLessThanOrEqual(Date.now());
	});

	test("deleting an unredeemed coupon removes it, returns to the list with a 'deleted' notice; a repeat delete is an idempotent no-op", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const deleteButton = actionButtons(blocks).find((e) => e.action_id === "coupons:delete");
		const first = await click(deleteButton);
		expect(await stored("c-five"), "really gone from the store").toBeNull();
		expect(headerTexts(first)).toContain("Coupons"); // back on the list
		const firstBanner = bannerOf(first);
		expect(firstBanner?.variant).toBe("default");
		expect(String(firstBanner?.title)).toContain("deleted");
		expect(tableRows(first).some((r) => r.code === "FIVEOFF")).toBe(false);

		const second = await sandbox!.invokeRoute("admin", {
			type: "block_action",
			action_id: "coupons:delete",
			value: { couponId: "c-five", code: "FIVEOFF" },
		});
		const secondBanner = bannerOf(blocksOf(second));
		expect(secondBanner?.variant).toBe("default"); // never an error
		expect(String(secondBanner?.title)).toMatch(/already deleted/i);
	});

	test("deleting a REDEEMED coupon is refused with the audit-trail conflict rendered honestly, on the coupon's own detail", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", {
			type: "block_action",
			action_id: "coupons:delete",
			value: { couponId: "c-summer", code: "SUMMER25" },
		});
		const blocks = blocksOf(outcome);
		const banner = bannerOf(blocks);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toMatch(/redeemed/i);
		expect(String(banner?.description)).toMatch(/audit trail/i);
		expect(String(banner?.description)).not.toMatch(/HTTP \d|409/);
		expect(headerTexts(blocks)).toContain("Coupon — SUMMER25"); // context preserved
		expect(await stored("c-summer"), "never deleted").not.toBeNull();
	});

	test("opening an unknown code renders an honest not-found view, never a fail-closed banner", async () => {
		const state = makeCouponsState();
		await boot(state);
		const outcome = await sandbox!.invokeRoute("admin", {
			type: "form_submit",
			action_id: "coupons:open",
			values: { target: encodePath(["GHOST"]) },
		});
		const blocks = blocksOf(outcome);
		expect(headerTexts(blocks)).toContain("Coupon not found");
		expect(String(bannerOf(blocks)?.description)).toContain("GHOST");
		expect(actionButtons(blocks).some((e) => e.action_id === "coupons:back")).toBe(true);
	});

	test("back from the detail returns to the coupons list", async () => {
		const state = makeCouponsState();
		await boot(state);
		const detail = await openCoupon("FIVEOFF");
		const backButton = actionButtons(detail).find((e) => e.action_id === "coupons:back");
		const back = await click(backButton);
		expect(headerTexts(back)).toContain("Coupons");
	});

	test("the Coupon panel's own fields (Minimum spend, Valid) live INSIDE the tab panel, findable via `panel()`", async () => {
		const state = makeCouponsState();
		await boot(state);
		const blocks = await openCoupon("FIVEOFF");
		const couponPanel = panel(blocks, "Coupon");
		expect(fieldEntries(couponPanel)).toContain("Minimum spend=$35.00");
		expect(fieldEntries(couponPanel)).toContain("Valid=from 1 Jul 2026");
		const redemptionsPanel = panel(blocks, "Redemptions");
		expect(fieldEntries(redemptionsPanel)).toContain("Redemptions=0");
	});

	// -- the leaf's own lifecycle reading ---------------------------------------

	test("the leaf leads with a computed `Status` field, in the SAME vocabulary as the list column — one definition, so a coupon cannot read `expired` here and `active` there", async () => {
		await boot(makeStatusCoupons());
		for (const [code, expected] of [
			["EXPIRED20", "expired"],
			["LAUNCH2026", "scheduled"],
			["MAXEDOUT", "used up"],
			["SUMMER25", "active"],
		] as const) {
			const blocks = await openCoupon(code);
			expect(detailFields(blocks).get("Status"), `${code}`).toBe(expected);
		}
	});

	test("BADGE THE EXCEPTIONS on the leaf: each non-active state raises one `alert` banner naming what checkout does; a live coupon raises none", async () => {
		await boot(makeStatusCoupons());
		for (const code of ["EXPIRED20", "LAUNCH2026", "MAXEDOUT"] as const) {
			const banners = topLevelBanners(await openCoupon(code));
			expect(banners, `${code} must be marked`).toHaveLength(1);
			expect(banners[0]?.variant).toBe("alert");
			// The word is already in the strip above — the banner spends its
			// emphasis on the CONSEQUENCE instead.
			expect(String(banners[0]?.description)).toContain("Checkout refuses this code");
			expect(String(banners[0]?.description).length).toBeLessThanOrEqual(240); // X-11
		}
		// The happy path stays completely quiet: a mark on every coupon would put
		// the screen's loudest ink on its least informative state (T-5).
		expect(topLevelBanners(await openCoupon("SUMMER25"))).toEqual([]);
	});

	test("Status is COMPUTED on the leaf, never a form field (G2 / ADR-0013) — no input on the detail claims a value the domain derives", async () => {
		await boot(makeStatusCoupons());
		const blocks = await openCoupon("EXPIRED20");
		expect(detailFields(blocks).get("Status")).toBe("expired");
		const everyField = findBlocks(blocks, "form").flatMap((f) =>
			Array.isArray(f.fields) ? (f.fields as Array<Record<string, unknown>>) : [],
		);
		expect(everyField.length).toBeGreaterThan(0);
		expect(everyField.some((f) => String(f.action_id) === "status")).toBe(false);
		expect(everyField.some((f) => /status|expired|scheduled/i.test(String(f.label ?? "")))).toBe(
			false,
		);
	});

	// -- the collapsed bounds ----------------------------------------------------

	test("the four rarely-touched bounds sit behind ONE closed disclosure inside the SAME form — never a second form, which a full-replace wire turns into a data-loss bug (F-5a)", async () => {
		await boot(makeWelcomeState());
		const blocks = await openCoupon("WELCOME10");
		const fields = formFields(blocks, "coupons:save");
		const byId = new Map(fields.map((f) => [String(f.action_id), f]));
		// The disclosure itself: a real toggle, closed on every render.
		expect(byId.get("showLimits")?.type).toBe("toggle");
		expect(byId.get("showLimits")?.initial_value).toBe(false);
		// The four bounds are gated on it...
		for (const gated of ["cap", "minSubtotal", "maxUses", "maxUsesPerCustomer"]) {
			expect(byId.get(gated)?.condition, gated).toEqual({ field: "showLimits", eq: true });
		}
		// ...and the discount + window are NOT — they are why the group is opened.
		for (const ungated of ["ratePercent", "startsAt", "expiresAt"]) {
			expect(byId.get(ungated)?.condition, ungated).toBeUndefined();
		}
		// ONE form still owns every editable field: splitting it is what would let
		// a "Discount" save silently null the window and the use bounds.
		expect(
			findBlocks(blocks, "form").filter((f) => formSubmitId(f) === "coupons:save"),
		).toHaveLength(1);
		// Four inputs drawn at rest, down from seven (DESIGNER §3's worst
		// proportion offender: seven stacked full-bleed inputs, five of them empty).
		const drawnAtRest = fields.filter((f) => f.condition === undefined);
		expect(drawnAtRest).toHaveLength(4);
	});

	test("nothing the disclosure hides is unreadable: every gated bound is already on the leaf as text, so collapsing the inputs hides no FACT", async () => {
		await boot(makeWelcomeState());
		const blocks = await openCoupon("WELCOME10");
		const shown = detailFields(blocks);
		expect(shown.get("Minimum spend")).toBe("50.00"); // currency-agnostic ⇒ plain decimal
		expect(shown.get("Max uses")).toBe("500");
		expect(shown.get("Max per customer")).toBe("2");
		// The cap rides in the discount summary, on the leaf and in the group label.
		expect(shown.get("Discount")).toBe("10.00% off (cap 20.00)");
	});

	test("SAFE BY DEFAULT: a bound that never reaches the submit at all keeps its current value — a collapsed disclosure cannot clear what it was hiding", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// Exactly what a renderer that DROPPED `condition`-hidden fields would
		// send. Today's pinned 0.31.1 submits them (`getInitialValues` reads every
		// field's `initial_value`), but that is an interaction between two upstream
		// implementation details — `carrier.ts` refuses to depend on it, and so
		// does this form: the current values ride in its `block_id` too.
		await submitForm(blocks, "coupons:save", {
			ratePercent: "10.00",
			startsAt: before.startsAt!.slice(0, 10),
			expiresAt: before.expiresAt!.slice(0, 10),
			showLimits: false,
		});
		const after = await stored("c-welcome");
		expect(after?.capCents).toBe(before.capCents);
		expect(after?.minSubtotalCents).toBe(before.minSubtotalCents);
		expect(after?.maxUses).toBe(before.maxUses);
		expect(after?.maxUsesPerCustomer).toBe(before.maxUsesPerCustomer);
	});

	test("...and BLANK still means unset: the fallback covers a field that never arrived, never one the operator deliberately emptied", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		await submitForm(blocks, "coupons:save", {
			ratePercent: "10.00",
			startsAt: before.startsAt!.slice(0, 10),
			expiresAt: before.expiresAt!.slice(0, 10),
			showLimits: true,
			cap: "",
			minSubtotal: "",
			maxUses: "",
			maxUsesPerCustomer: "",
		});
		const after = await stored("c-welcome");
		expect(after?.capCents).toBeNull();
		expect(after?.minSubtotalCents).toBeNull();
		expect(after?.maxUses).toBeNull();
		expect(after?.maxUsesPerCustomer).toBeNull();
		expect(after?.rateBps).toBe(before.rateBps); // the one axis with no "unset"
	});

	test("re-submitting the DAY a bound already falls on is not an edit: the stored instant survives byte for byte, sub-day time included", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		// The fixture's instants carry a real time-of-day, which the `date_input`
		// never shows — so a save that rewrote them to midnight would still be a
		// silent edit of a value the operator never touched.
		expect(before.expiresAt).not.toMatch(/T00:00:00\.000Z$/);
		const blocks = await openCoupon("WELCOME10");
		await submitForm(blocks, "coupons:save", { ...formInitialValues(blocks, "coupons:save") });
		const after = await stored("c-welcome");
		expect(after?.startsAt).toBe(before.startsAt);
		expect(after?.expiresAt).toBe(before.expiresAt);
	});

	test("a CHANGED expiry day closes at the END of that day, so the domain's exclusive end bound does not retire the code a day early", async () => {
		const state = makeWelcomeState();
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// THE SUBMITTED DAYS ARE RELATIVE TO THE RENDER CLOCK, for the same reason
		// the fixtures above are: `makeWelcomeState` expires at `ahead(30 days)`,
		// and a hard-coded day eventually IS that day — at which point
		// `resolveBound` correctly reads "unchanged, keep the stored instant" and
		// this test, whose whole subject is a CHANGE, no longer describes one. It
		// FAILS LOUDLY when that happens rather than passing vacuously: it fired
		// on 2026-08-01, when `2026-08-31` became now + 30 days, and took the
		// suite red on `main`. A 90/120-day offset cannot collide with ±30.
		const newStart = dayAhead(90 * DAY_MS);
		const newExpiry = dayAhead(120 * DAY_MS);
		await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			startsAt: newStart,
			expiresAt: newExpiry,
		});
		expect(await stored("c-welcome")).toMatchObject({
			startsAt: `${newStart}T00:00:00.000Z`, // a start OPENS its day
			expiresAt: `${newExpiry}T23:59:59.999Z`, // an expiry CLOSES its day
		});
		// A one-day coupon is now expressible: same day, start < expiry.
		const sameDay = await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			startsAt: newStart,
			expiresAt: newStart,
		});
		expect(bannerOf(sameDay)?.variant).toBe("default");
	});

	// -- carried context is untrusted input --------------------------------------

	test("a fixed_amount coupon holding a STRAY cap still saves, and the save hard-nulls it — the carrier never carries a field the form does not render", async () => {
		const state = makeStrayCapState();
		await boot(state);
		const blocks = await openCoupon("STRAY5");
		// The cap has no field here — `cap` is percentage-only on this form...
		const byId = new Map(formFields(blocks, "coupons:save").map((f) => [String(f.action_id), f]));
		expect(byId.has("cap")).toBe(false);
		// ...so it must not ride in the carrier either. Carrying it would feed the
		// cross-type check a cap the operator cannot see, and EVERY save of this
		// coupon would be refused naming a field that is not on screen — with no
		// way out from the console.
		const carried = decodeCarrier(formFor(blocks, "coupons:save")!.block_id as string);
		expect(carried?.curCap).toBeUndefined();

		const outcome = await submitForm(
			blocks,
			"coupons:save",
			formInitialValues(blocks, "coupons:save"),
		);
		expect(bannerOf(outcome)?.variant).toBe("default");
		// The stray value is hard-nulled, exactly as it was before the carrier
		// existed: the inactive type's economics are inapplicable by construction.
		expect(await stored("c-stray")).toMatchObject({
			amountCents: 500,
			rateBps: null,
			capCents: null,
		});
	});

	test("a TAMPERED carried instant is refused as a current value, not trusted into the record — `2026-02-30` parses, and would sort after every real February day", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		const form = formFor(blocks, "coupons:save")!;
		const real = decodeCarrier(form.block_id as string)!;
		// A carrier is a DOM attribute: an operator can rewrite it. Only a string
		// that survives `parse → toISOString` unchanged is a real instant.
		for (const bogus of ["2026-02-30T00:00:00.000Z", "not-a-date", "2026-09-01"]) {
			const tampered = encodeCarrier("coupons:edit", {
				couponId: real.couponId!,
				code: real.code!,
				type: real.type!,
				renderedCurrency: real.renderedCurrency!,
				curExpiresAt: bogus,
			});
			const outcome = blocksOf(
				await sandbox!.invokeRoute("admin", {
					type: "form_submit",
					action_id: "coupons:save",
					// The expiry field itself is NOT submitted, so the carried value is
					// the only thing that could reach the record.
					values: { ratePercent: "10.00", showLimits: false },
					block_id: tampered,
				}),
			);
			// Always a rendered outcome, never a throw (G5).
			expect(bannerOf(outcome)).toBeDefined();
			// The bogus instant never lands: an untrusted current reads as "no
			// current value", so the absent field clears rather than storing junk.
			expect((await stored("c-welcome"))?.expiresAt).not.toBe(bogus);
		}
		expect(before.expiresAt).toBeDefined();
	});

	test("a submitted day that does not exist is REFUSED, not rolled forward — `2027-02-30` parses and would silently store as 2 March", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// `startsAt` is cleared so the start-before-expiry check CANNOT fire: this
		// must fail on the day being unreal, and on nothing else. (Pinned by
		// asserting the message, not just the field name — the two refusals for
		// this field read very differently.)
		const outcome = await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			startsAt: "",
			expiresAt: "2027-02-30",
		});
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toContain("Expires at must be a date like");
		// Nothing was written: the stored instant is still the fixture's.
		expect((await stored("c-welcome"))?.expiresAt).toBe(before.expiresAt);

		// The same hole on the START edge, which resolves to a different instant.
		const startOutcome = await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			startsAt: "2027-04-31",
			expiresAt: "",
		});
		expect(String(bannerOf(startOutcome)?.description)).toContain("Starts at must be a date like");
		expect((await stored("c-welcome"))?.startsAt, "nothing is written").toBe(before.startsAt);
	});

	test("a TWO-DIGIT YEAR is refused on both edges: the date field turns 02/03/27 into 0027-02-03, which would open or end the coupon at once", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// The other bound is cleared, so the start-before-expiry check cannot fire.
		for (const [field, other, label] of [
			["startsAt", "expiresAt", "Starts at"],
			["expiresAt", "startsAt", "Expires at"],
		] as const) {
			const outcome = await submitForm(blocks, "coupons:save", {
				...formInitialValues(blocks, "coupons:save"),
				[field]: "0027-02-03",
				[other]: "",
			});
			expect(bannerOf(outcome)).toMatchObject({
				variant: "error",
				title: "Coupon not saved",
				description: `${label} must be a date like 2026-08-01, with a four-digit year.`,
			});
			expect(await stored("c-welcome"), "nothing is written").toMatchObject({
				startsAt: before.startsAt,
				expiresAt: before.expiresAt,
			});
		}
	});

	test("a date field submitted as a NON-STRING is refused with a banner, never read as a silent 'unchanged'", async () => {
		const state = makeWelcomeState();
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		const outcome = await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			expiresAt: null,
		});
		expect(bannerOf(outcome)?.variant).toBe("error");
		expect(String(bannerOf(outcome)?.description)).toContain("Expires at");
		expect((await stored("c-welcome"))?.expiresAt, "nothing is written").toBe(
			state.coupons[0]!.expiresAt,
		);
	});

	test("a BLANK arriving from a bound the operator never revealed is not a clear — it closes the 'renderer empties hidden fields' mutation", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// A renderer that cleared `condition`-hidden fields to "" instead of
		// dropping them would slip past the absent-key fallback. The disclosure
		// flag is what tells the two apart: the operator never opened it, so no
		// blank from behind it can be an instruction.
		await submitForm(blocks, "coupons:save", {
			ratePercent: "10.00",
			startsAt: before.startsAt!.slice(0, 10),
			expiresAt: before.expiresAt!.slice(0, 10),
			showLimits: false,
			cap: "",
			minSubtotal: "",
			maxUses: "",
			maxUsesPerCustomer: "",
		});
		const after = await stored("c-welcome");
		expect(after?.capCents).toBe(before.capCents);
		expect(after?.minSubtotalCents).toBe(before.minSubtotalCents);
		expect(after?.maxUses).toBe(before.maxUses);
		expect(after?.maxUsesPerCustomer).toBe(before.maxUsesPerCustomer);
	});

	test("X-31 HEADROOM: an exception coupon whose save fails carries BOTH the notice and the lifecycle banner — exactly the top-level budget, not over it", async () => {
		await boot(makeStatusCoupons());
		const blocks = await openCoupon("EXPIRED20");
		expect(topLevelBanners(blocks)).toHaveLength(1); // the lifecycle mark alone
		// A refused save adds the notice beside it — the screen's worst case.
		const outcome = await submitForm(blocks, "coupons:save", {
			...formInitialValues(blocks, "coupons:save"),
			ratePercent: "",
		});
		const banners = topLevelBanners(outcome);
		expect(banners).toHaveLength(2);
		expect(banners.map((b) => b.variant)).toEqual(["error", "alert"]);
		assertBlockContract(outcome, { screen: "coupons", level: "detail" });
	});

	// -- P0-CLASS CHECK (PM §E3) ------------------------------------------------
	// The failure this guards against: a form field that renders the coupon's
	// CURRENT value as a `placeholder` (grey ghost text the browser submits as
	// "") instead of an `initial_value` (a real value the browser submits back).
	// On a FULL-REPLACE wire that is silent data loss — the operator opens a
	// coupon to read it, presses Save, and the values they could see on screen
	// are written back as null.
	test("P0 (PM §E3): on a coupon with EVERY optional value set, each one renders as a real `initial_value` — never as a placeholder standing in for a set value", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		const byId = new Map(formFields(blocks, "coupons:save").map((f) => [String(f.action_id), f]));
		// THIS LOOP IS NOT REDUNDANT WITH THE ROUND-TRIP TEST BELOW. That one
		// submits whatever the form prefilled and checks the record came back
		// unchanged — which is structurally blind to the placeholder hazard: a
		// value living in `placeholder` instead of `initial_value` is simply
		// absent from what the renderer posts, and an absent key now reads as
		// "unchanged" by design. The record would survive and the operator would
		// still be looking at ghost text. Only naming each field's
		// `initial_value` explicitly can catch it, so every set value gets a line
		// here — the window bounds included, as the DAY strings they render as.
		for (const [actionId, expected] of [
			["ratePercent", "10.00"],
			["cap", "20.00"],
			["minSubtotal", "50.00"],
			["maxUses", "500"],
			["maxUsesPerCustomer", "2"],
			["startsAt", before.startsAt!.slice(0, 10)],
			["expiresAt", before.expiresAt!.slice(0, 10)],
		] as const) {
			const field = byId.get(actionId);
			expect(field, `no field ${actionId}`).toBeDefined();
			expect(field?.initial_value, `${actionId} must carry its CURRENT value`).toBe(expected);
		}
		// A placeholder may only ever be a FORMAT EXAMPLE, never a set value
		// wearing ghost text: no field's placeholder may equal its own value.
		for (const field of byId.values()) {
			if (field.placeholder === undefined) continue;
			expect(String(field.placeholder)).not.toBe(String(field.initial_value ?? ""));
		}
	});

	test("P0 (PM §E3): submitting the untouched pre-fill of an all-values-set coupon persists EVERY value unchanged — nothing is silently unset", async () => {
		const state = makeWelcomeState();
		const before = { ...state.coupons[0]! };
		await boot(state);
		const blocks = await openCoupon("WELCOME10");
		// Exactly what the renderer submits for an untouched form: every field's
		// `initial_value`, and nothing for a field that has none
		// (`blocks/form.tsx`'s `getInitialValues`, verified in 0.31.1).
		await submitForm(blocks, "coupons:save", formInitialValues(blocks, "coupons:save"));
		const after = await stored("c-welcome");
		expect(after?.rateBps).toBe(before.rateBps);
		expect(after?.capCents).toBe(before.capCents);
		expect(after?.minSubtotalCents).toBe(before.minSubtotalCents);
		expect(after?.startsAt).toBe(before.startsAt);
		expect(after?.expiresAt).toBe(before.expiresAt);
		expect(after?.maxUses).toBe(before.maxUses);
		expect(after?.maxUsesPerCustomer).toBe(before.maxUsesPerCustomer);
	});

	// Every H-marked §13 anti-pattern this helper enforces (§15 V-3/V-3a) — one
	// call on the list (unfiltered non-empty, filtered, and true-zero) and one
	// per open record state, covering both coupon families and both the
	// deletable and the redeemed (delete-withheld) shapes.
	test("assertBlockContract holds on the list (populated, filtered, true-zero) and on every open record state (§15 V-3)", async () => {
		const state = makeCouponsState();
		await boot(state);
		assertBlockContract(
			blocksOf(await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" })),
			{ screen: "coupons", level: "list" },
		);
		assertBlockContract(
			blocksOf(
				await sandbox!.invokeRoute("admin", {
					type: "form_submit",
					action_id: "coupons:apply-filter",
					values: { search: "fiveoff" },
				}),
			),
			{ screen: "coupons", level: "list" },
		);
		// INC-14's two new list-level renders: the create screen, and the create
		// screen after a refusal (a banner plus a form full of prefilled values).
		const createScreen = await openNewCouponScreen();
		assertBlockContract(createScreen, { screen: "coupons", level: "list" });
		assertBlockContract(
			await submitForm(createScreen, "coupons:create", {
				id: "",
				code: "",
				type: "percentage",
				ratePercent: "nope",
				cap: "1.00",
			}),
			{ screen: "coupons", level: "list" },
		);
		// These detail sweeps now carry INC-13's rule too: X-13 absorbed the
		// standalone `assertNoRawTimestamps` in INC-10, and this screen — the one
		// that used to render `Created (UTC)` as a raw instant, and the reason the
		// rule shipped as a separate export at all — is the last one wired in.
		assertBlockContract(await openCoupon("FIVEOFF"), { screen: "coupons", level: "detail" }); // fixed_amount, deletable
		assertBlockContract(await openCoupon("SUMMER25"), { screen: "coupons", level: "detail" }); // percentage, redeemed (delete withheld)

		// The lifecycle-marked shapes: an exception detail carries a SECOND
		// top-level banner beside any notice, and the leaf whose optional values
		// are all set draws every field the edit group has.
		await boot(makeStatusCoupons());
		for (const code of ["EXPIRED20", "LAUNCH2026", "MAXEDOUT"]) {
			assertBlockContract(await openCoupon(code), { screen: "coupons", level: "detail" });
		}
		await boot(makeWelcomeState());
		assertBlockContract(await openCoupon("WELCOME10"), { screen: "coupons", level: "detail" });

		await boot({ coupons: [] });
		assertBlockContract(
			blocksOf(await sandbox!.invokeRoute("admin", { type: "page_load", page: "/coupons" })),
			{ screen: "coupons", level: "list" },
		); // true-zero, unfiltered — the `empty` branch
	});
});

/** Make ONLY the settings document unreadable for `body`, restoring it after —
 *  the bridge resolves `storage[name]` fresh on every call. */
async function withSettingsUnreadable<T>(body: () => Promise<T>): Promise<T> {
	const real = storage[SETTINGS_COLLECTION];
	if (real === undefined) throw new Error("no settings collection to fault-inject");
	storage[SETTINGS_COLLECTION] = new Proxy(real, {
		get(_holder, property) {
			if (property === "get" || property === "getVersioned") {
				return () => {
					throw new Error("injected storage fault: settings unreadable");
				};
			}
			const value = Reflect.get(real, property) as unknown;
			if (typeof value !== "function") return value;
			return (value as (...args: unknown[]) => unknown).bind(real);
		},
	}) as StorageAccess[string];
	try {
		return await body();
	} finally {
		storage[SETTINGS_COLLECTION] = real;
	}
}

// -- admin outcomes, pinned (Task 1c) --------------------------------------------
//
// The exact notice — title, variant and copy — every coupon write answers with,
// pinned on the page BEFORE the decision half of each write moves into
// `admin/operations/coupons.ts`. They pass on the unchanged code and must keep
// passing after the move: the extraction changes where the decision lives, never
// what the operator reads.
describe("admin Coupons console — pinned write outcomes (workerd sandbox)", () => {
	function noticeOf(blocks: Blk[]): { variant?: string; title?: string; description?: string } {
		const banner = topLevelBanners(blocks)[0] as
			| { variant?: string; title?: string; description?: string }
			| undefined;
		return { variant: banner?.variant, title: banner?.title, description: banner?.description };
	}
	async function create(values: Record<string, unknown>): Promise<Blk[]> {
		return blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:create",
				values,
			}),
		);
	}

	test("create (happy): 'Coupon created', default, and the coupon is stored", async () => {
		await boot(makeCouponsState());
		const outcome = await create({
			id: "c-pin",
			code: "PIN10",
			type: "fixed_amount",
			amount: "10.00",
			currency: "USD",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "default",
			title: "Coupon created",
			description: '"PIN10" was added and is live per its validity window.',
		});
		expect(await stored("c-pin")).toMatchObject({ code: "PIN10", amountCents: 1000 });
	});

	test("create with a code another coupon has: 'Coupon not created', error, naming the code", async () => {
		await boot(makeCouponsState());
		const outcome = await create({
			id: "c-other",
			code: "fiveoff",
			type: "fixed_amount",
			amount: "5.00",
			currency: "USD",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not created",
			description:
				'The code "fiveoff" is already used by another coupon (codes match whatever their case). Choose another code.',
		});
		expect(headerTexts(outcome)).toEqual(["New coupon"]);
		expect(await stored("c-other")).toBeNull();
	});

	test("create with an ID another coupon has: 'Coupon not created', error, naming the ID", async () => {
		await boot(makeCouponsState());
		const outcome = await create({
			id: "c-five",
			code: "BRANDNEW",
			type: "fixed_amount",
			amount: "5.00",
			currency: "USD",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not created",
			description:
				'The coupon ID "c-five" is already used by another coupon. Choose another ID — the code "BRANDNEW" is free.',
		});
	});

	test("create with a currency the rules client refuses (a cap with no currency): 'Coupon not created', error", async () => {
		await boot(makeCouponsState());
		const outcome = await create({
			id: "c-pct",
			code: "PCTPIN",
			type: "percentage",
			amount: "",
			currency: "",
			ratePercent: "10",
			cap: "5.00",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not created",
			description:
				"A discount cap or minimum spend is an amount — enter the currency it is in (like USD) in the currency field.",
		});
		expect(headerTexts(outcome)).toEqual(["New coupon"]);
		expect(await stored("c-pct")).toBeNull();
	});

	test("create with a currency but nothing to bind it to: 'Coupon not created', error", async () => {
		await boot(makeCouponsState());
		const outcome = await create({
			id: "c-pct",
			code: "PCTPIN",
			type: "percentage",
			amount: "",
			currency: "EUR",
			ratePercent: "10",
			cap: "",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not created",
			description:
				"A percentage coupon needs a currency only with a cap or minimum spend — leave the currency blank, or set one of them.",
		});
		expect(await stored("c-pct")).toBeNull();
	});

	test("edit whose rendered currency no longer matches the stored one: 'Coupon not saved', error, nothing written", async () => {
		await boot(makeCouponsState());
		const real = decodeCarrier(
			formFor(await openCoupon("FIVEOFF"), "coupons:save")!.block_id as string,
		)!;
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:save",
				values: { ...FIVEOFF_PREFILL, amount: "6.00" },
				block_id: encodeCarrier("coupons:edit", { ...real, renderedCurrency: "EUR" }),
			}),
		);
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not saved",
			description:
				"This coupon's currency changed since you opened it, so its amounts were not saved. Check the coupon and enter them again.",
		});
		expect((await stored("c-five"))?.amountCents).toBe(500);
	});

	test("edit the rules client refuses on another field (a coupon ID with a space): the scaffold's input-refused notice", async () => {
		await boot(makeCouponsState());
		const real = decodeCarrier(
			formFor(await openCoupon("FIVEOFF"), "coupons:save")!.block_id as string,
		)!;
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "form_submit",
				action_id: "coupons:save",
				values: { ...FIVEOFF_PREFILL, amount: "6.00" },
				block_id: encodeCarrier("coupons:edit", { ...real, couponId: "c five" }),
			}),
		);
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Not saved — check what you entered",
			description:
				"The coupon ID can only use plain letters, digits and punctuation — no spaces or accented characters. Nothing was changed.",
		});
		expect((await stored("c-five"))?.amountCents).toBe(500);
	});

	test("edit (happy): 'Coupon saved', default, and the change is stored", async () => {
		await boot(makeCouponsState());
		const outcome = await submitForm(await openCoupon("FIVEOFF"), "coupons:save", {
			...FIVEOFF_PREFILL,
			amount: "7.00",
		});
		expect(noticeOf(outcome)).toEqual({
			variant: "default",
			title: "Coupon saved",
			description:
				"Every field was replaced with the submitted values (last write wins). Orders already placed keep their snapshotted discount.",
		});
		expect(await stored("c-five")).toMatchObject({ amountCents: 700, minSubtotalCents: 3500 });
	});

	test("edit of a coupon deleted since it was opened: 'Coupon not found', error, on the list", async () => {
		await boot(makeCouponsState());
		const blocks = await openCoupon("FIVEOFF");
		await couponStore.delete("c-five");
		const outcome = await submitForm(blocks, "coupons:save", { ...FIVEOFF_PREFILL });
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not found",
			description: "This coupon no longer exists — it may have been deleted.",
		});
	});

	test("delete of a redeemed coupon is withheld: 'Coupon not deleted', error, and it survives", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "block_action",
				action_id: "coupons:delete",
				value: { couponId: "c-summer", code: "SUMMER25" },
			}),
		);
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not deleted",
			description:
				"This coupon has been redeemed — deletion is blocked to preserve the redemption audit trail. To stop it at checkout, use Retire coupon instead.",
		});
		expect(await stored("c-summer")).not.toBeNull();
	});

	test("delete (happy) then again: 'Coupon deleted', then 'Already deleted', both default", async () => {
		await boot(makeCouponsState());
		const fire = async () =>
			blocksOf(
				await sandbox!.invokeRoute("admin", {
					type: "block_action",
					action_id: "coupons:delete",
					value: { couponId: "c-five", code: "FIVEOFF" },
				}),
			);
		expect(noticeOf(await fire())).toEqual({
			variant: "default",
			title: "Coupon deleted",
			description:
				'"FIVEOFF" was removed. In-flight carts recompute without it; orders already placed keep their snapshotted discount.',
		});
		expect(noticeOf(await fire())).toEqual({
			variant: "default",
			title: "Already deleted",
			description: "This coupon was already removed.",
		});
	});

	test("retire, then again: 'Coupon retired' (default), then 'Already ended' (default)", async () => {
		await boot(makeCouponsState());
		const fire = async () =>
			blocksOf(
				await sandbox!.invokeRoute("admin", {
					type: "block_action",
					action_id: "coupons:retire",
					value: { couponId: "c-five", code: "FIVEOFF" },
				}),
			);
		const first = noticeOf(await fire());
		expect(first.variant).toBe("default");
		expect(first.title).toBe("Coupon retired");
		expect(first.description).toBe(
			'Checkout no longer accepts "FIVEOFF". Was valid from 1 Jul 2026 — set that back in Edit to reopen it. Placed orders keep their discount.',
		);
		expect(noticeOf(await fire())).toEqual({
			variant: "default",
			title: "Already ended",
			description: "This coupon's expiry had already passed — nothing was changed.",
		});
	});

	test("retire of a coupon that does not exist: 'Coupon not found', error", async () => {
		await boot(makeCouponsState());
		const outcome = blocksOf(
			await sandbox!.invokeRoute("admin", {
				type: "block_action",
				action_id: "coupons:retire",
				value: { couponId: "c-ghost", code: "GHOST" },
			}),
		);
		expect(noticeOf(outcome)).toEqual({
			variant: "error",
			title: "Coupon not found",
			description: "This coupon no longer exists — it may have been deleted.",
		});
	});
});
