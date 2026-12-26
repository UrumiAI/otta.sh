import {
	cents,
	createRateTableCalculator,
	currency as toCurrency,
	idempotencyKey,
	money,
	productId as toProductId,
	sku as toSku,
} from "@urumi.ai/otta-domain";
import {
	collectionOf,
	EmdashProductCommerceStore,
	EmdashSettingsStore,
	EmdashShippingRulesStore,
	EmdashTaxRulesStore,
	systemClock,
	TAX_CLASSES_COLLECTION,
	TAX_RATE_OWNERS_COLLECTION,
	type StorageAccess,
	type TaxClassDoc,
	type TaxRateOwnerDoc,
} from "@urumi.ai/otta-store-emdash";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { COMMERCE_STORAGE_COLLECTION_NAMES } from "../src/commerce/commerce-storage.js";
import { decodeCarrier, encodeCarrier } from "../src/admin/scaffold/carrier.js";
import { encodePath } from "../src/admin/scaffold/nav.js";
import { assertBlockContract } from "./helpers/block-contract.js";
import {
	blocksOf,
	buttons,
	contextTexts,
	field,
	confirmOf,
	fieldIds,
	findBlock,
	findBlocks,
	formFor,
	sectionHeading,
	sectionBlocks,
	sectionIds,
	tableRows,
	type LooseBlock,
} from "./helpers/blocks.js";
import { loadPluginInSandbox, type SandboxHandle } from "./sandbox/harness.js";
import { storageBridge } from "./sandbox/storage-bridge.js";

// The admin Tax console under the REAL workerd-on-Node sandbox (design spec
// §12.3, the density-overhaul layout): tax classes (list/create/rename-LWW/
// delete-forbid-if-in-use) drilling into a class's tax rates (list/create/
// edit-with-CAS/delete), which — only past L-9's 25-row bound — drills once
// more into a single rate's own detail. Per-row content lives in an
// always-open section (L-9); a level falls back to a table + `combobox`
// drill-in only when the fetched page is complete AND has more than 25 rows.
//
// THE RULES SURFACE IS NO LONGER AN HTTP SERVICE (INC-D3a). `makeAdminClients`
// hands this screen an `InProcessAdminRulesClient` composed over `ctx.storage`,
// so the fixtures below are REAL documents written through the same
// `@urumi.ai/otta-store-emdash` stores the plugin itself reads, and every "did the
// write land" claim is read back off the store rather than off a recorded
// request body. That is strictly stronger: a recorded `PUT /admin/tax/rates/std-us`
// proved a request was FORMED, while a re-read row proves the edit was APPLIED.
//
// The consequences worth stating once, because several cases below inherit them:
//  * There is no admin token. `X-Internal-Token` / `X-Service-Token`
//    authenticated a caller TO the commerce service; the console routes are
//    gated by EmDash's own admin auth and CSRF (ADR-0014 D3), so there is
//    nothing to forward and nothing to withhold.
//  * `listZones()` sorts by zone id (the store reads `ORDER BY id`), where the
//    old stub answered in insertion order — so the Zone select's options are
//    `eu` before `us`, and the assertion says so.
//  * A duplicate id is a THROWN collision from the store, which the client
//    answers as the create's `{ok:false, status: 409}` arm (known to have
//    written nothing), so the screen's own "already exists" copy renders.

/** One process-wide store, wiped between cases — see `resetStore`. */
let storage: StorageAccess;
let shippingRules: EmdashShippingRulesStore;
let taxRules: EmdashTaxRulesStore;
let productCommerce: EmdashProductCommerceStore;
let settingsStore: EmdashSettingsStore;
let sandbox: SandboxHandle;

interface ZoneFixture {
	id: string;
	name: string;
	regions: string[];
}
interface ClassFixture {
	id: string;
	name: string;
}
interface RateFixture {
	id: string;
	taxClassId: string;
	zoneId: string;
	rateBps: number;
	appliesToShipping: boolean;
}

const DEFAULT_ZONES: ZoneFixture[] = [
	{ id: "us", name: "United States", regions: ["US"] },
	{ id: "eu", name: "Europe", regions: ["EU"] },
];
const DEFAULT_CLASSES: ClassFixture[] = [{ id: "standard", name: "Standard" }];
const DEFAULT_RATES: RateFixture[] = [
	{ id: "std-us", taxClassId: "standard", zoneId: "us", rateBps: 725, appliesToShipping: false },
	{ id: "std-eu", taxClassId: "standard", zoneId: "eu", rateBps: 2000, appliesToShipping: true },
];

function zoneIdOf(i: number): string {
	return i === 0 ? "us" : `z${String(i)}`;
}

/** `n` rates for `standard`, ONE PER ZONE — a class holds one rate per (class,
 *  zone), so a class with many rates is a class with many zones. Rate `r0` sits in
 *  "United States" (`us`); `r{i}` in zone `z{i}` ("Zone {i}"). */
function ratesAcrossZones(
	n: number,
	rate: (i: number) => Pick<RateFixture, "rateBps" | "appliesToShipping">,
): Pick<RulesFixture, "zones" | "rates"> {
	return {
		zones: Array.from({ length: n }, (_, i) =>
			i === 0
				? { id: "us", name: "United States", regions: ["US"] }
				: { id: zoneIdOf(i), name: `Zone ${String(i)}`, regions: [] },
		),
		rates: Array.from({ length: n }, (_, i) => ({
			id: `r${String(i)}`,
			taxClassId: "standard",
			zoneId: zoneIdOf(i),
			...rate(i),
		})),
	};
}

interface RulesFixture {
	zones?: ZoneFixture[];
	classes?: ClassFixture[];
	rates?: RateFixture[];
	/** LIVE product references per tax-class id — real product-commerce rows, so
	 *  the delete's product guard counts documents rather than a stub's map. */
	productsByClass?: Record<string, number>;
}

/** Empty every declared collection. The store is process-scoped by design
 *  (`storageBridge`), and this screen's reads are REGISTRY-WIDE — "25 classes"
 *  is a claim about the whole store, not about a namespace — so each case starts
 *  from nothing rather than trying to narrow a shared catalogue. */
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

/** Write one case's fixture as REAL documents, through the same stores the
 *  plugin reads. Defaults mirror the old stub's seed exactly, so the cases below
 *  read as they always did. */
async function seedRules(fixture: RulesFixture = {}): Promise<void> {
	await resetStore();
	for (const zone of fixture.zones ?? DEFAULT_ZONES) {
		await shippingRules.createZone({ id: zone.id, name: zone.name, regions: zone.regions });
	}
	for (const cls of fixture.classes ?? DEFAULT_CLASSES) {
		await taxRules.createClass({ id: cls.id, name: cls.name });
	}
	for (const rate of fixture.rates ?? DEFAULT_RATES) {
		await taxRules.createRate(rate);
	}
	for (const [classId, count] of Object.entries(fixture.productsByClass ?? {})) {
		for (let i = 0; i < count; i++) {
			await productCommerce.upsert(
				{
					productId: toProductId(`${classId}-p${String(i)}`),
					sku: toSku(`${classId.toUpperCase()}-${String(i)}`),
					title: `Product ${String(i)}`,
					price: money(cents(1999), toCurrency("USD")),
					taxClass: classId,
					weightGrams: 100,
					productKind: "physical",
				},
				idempotencyKey(`seed-${classId}-${String(i)}`),
			);
		}
	}
}

/** The declared classes, read back the way the console reads them. */
async function listClassIds(): Promise<string[]> {
	return (await taxRules.listClasses()).map((c) => c.id);
}

/** Every rate the store holds for a zone, for a "did the write land" re-read. */
async function findRate(zoneId: string, rateId: string) {
	return (await taxRules.listRatesForZone(zoneId)).find((r) => r.id === rateId);
}

function bannerOf(blocks: readonly LooseBlock[]) {
	return findBlock(blocks, "banner") as
		| { variant?: string; title?: string; description?: string }
		| undefined;
}

/** What `blocks/form.tsx` would post for an UNTOUCHED form: every field's
 *  `initial_value`, and no key at all for a field without one. This is how a
 *  "the refusal put my typing back" claim is checked without asserting on the
 *  renderer's own state. */
function formInitialValues(
	blocks: readonly LooseBlock[],
	submitActionId: string,
): Record<string, unknown> {
	const form = formFor(blocks, submitActionId);
	const out: Record<string, unknown> = {};
	for (const f of (form?.fields ?? []) as Array<Record<string, unknown>>) {
		if (f.initial_value !== undefined) out[String(f.action_id)] = f.initial_value;
	}
	return out;
}

beforeAll(async () => {
	({ storage } = await storageBridge());
	shippingRules = new EmdashShippingRulesStore({ storage, clock: systemClock });
	taxRules = new EmdashTaxRulesStore({ storage, clock: systemClock });
	productCommerce = new EmdashProductCommerceStore({ storage, clock: systemClock });
	settingsStore = new EmdashSettingsStore({ storage, clock: systemClock });
	// ONE boot for the file: the isolate holds no per-case state of its own now
	// that the fixtures live in the store, so rebooting it between cases would buy
	// nothing but seconds.
	sandbox = await loadPluginInSandbox({ allowedHosts: [], storage: true });
}, 300_000);

afterAll(async () => {
	await sandbox.close();
});

beforeEach(async () => {
	await resetStore();
});

/** Render the classes list. */
async function loadClasses(): Promise<LooseBlock[]> {
	return blocksOf(await sandbox.invokeRoute("admin", { type: "page_load", page: "/tax" }));
}

/** Open a class's rates the way the per-row "View rates" button does — a
 *  `block_action` carrying the FULL target path in `value.target` (§12.7). */
async function openClass(classId: string): Promise<LooseBlock[]> {
	return blocksOf(
		await sandbox.invokeRoute("admin", {
			type: "block_action",
			action_id: "tax:open",
			value: { target: encodePath([classId]) },
		}),
	);
}

/** Submit a form the way em-dash does: `values` PLUS the `block_id` the form
 *  carried, which is where every id and watermark now rides (F-2, B-1).
 *  Driving it any other way exercises a wire shape the renderer never sends. */
async function submitForm(
	blocks: readonly LooseBlock[],
	submitActionId: string,
	values: Record<string, unknown>,
): Promise<LooseBlock[]> {
	const form = formFor(blocks, submitActionId);
	expect(form, `no form submitting ${submitActionId}`).toBeDefined();
	return blocksOf(
		await sandbox.invokeRoute("admin", {
			type: "form_submit",
			action_id: submitActionId,
			values,
			block_id: form!.block_id,
		}),
	);
}

/** Click a button the way em-dash does: `action_id` + `value`, and NO
 *  `block_id` — a button echoes none (B-1). */
async function clickButton(actionId: string, value: unknown): Promise<LooseBlock[]> {
	return blocksOf(
		await sandbox.invokeRoute("admin", { type: "block_action", action_id: actionId, value }),
	);
}

/** The promoted create button on a rendered level (INC-14), by action id — so
 *  a test can only reach a create screen the way an operator does. */
function createButton(blocks: readonly LooseBlock[], actionId: string) {
	return buttons(blocks).find((b) => b.action_id === actionId);
}

/** Drill into the "New tax class" screen by clicking the promoted button. */
async function openNewClassScreen(from?: LooseBlock[]): Promise<LooseBlock[]> {
	const list = from ?? (await loadClasses());
	const button = createButton(list, "tax:show-new-class");
	expect(button, "no New tax class button").toBeDefined();
	return clickButton("tax:show-new-class", button!.value);
}

/** Drill into a class's "New tax rate" screen by clicking its promoted
 *  button — which is what carries the class path (L-6). */
async function openNewRateScreen(classId: string): Promise<LooseBlock[]> {
	const rates = await openClass(classId);
	const button = createButton(rates, "tax:show-new-rate");
	expect(button, "no New tax rate button").toBeDefined();
	return clickButton("tax:show-new-rate", button!.value);
}

describe("admin Tax console — classes level (workerd sandbox)", () => {
	test("page_load /tax renders the classes list as per-row sections, off the plugin's own store", async () => {
		await seedRules();
		const blocks = await loadClasses();
		expect(blocks.some((b) => b.type === "header" && b.text === "Tax classes")).toBe(true);
		const row = sectionHeading(blocks, "tax:class:standard");
		expect(row?.text).toBe("standard — Standard");
		// Always open: nothing on the screen sits behind a dropdown.
		expect(findBlocks(blocks, "accordion")).toEqual([]);
		expect(findBlock(blocks, "table")).toBeUndefined(); // L-9 section branch at 1 row
	});

	// DELETED: "NO-TOKEN page_load /tax fails closed with the E-7 normative
	// banner". It withheld the kv admin token so the stub answered 401 and the
	// level's `onError` fired. There is no token — `makeAdminClients` builds the
	// rules client over `ctx.storage` with no credential of any kind — so the
	// input that produced it cannot be expressed. `classesFailClosed()` is still
	// wired as the level's `onError`, but its only remaining producer is storage
	// itself failing, which this tier cannot induce without breaking the bridge
	// the whole suite runs on; a fixture that faked one would assert on itself.

	test("create-class with blank fields is caught at the plugin boundary — nothing is written", async () => {
		await seedRules();
		const blocks = await openNewClassScreen();
		const after = await submitForm(blocks, "tax:create-class", { id: "", name: "" });
		expect(await listClassIds()).toEqual(["standard"]);
		expect(bannerOf(after)?.variant).toBe("error");
	});

	test("create-class writes {id,name} to the store, then re-lists with a success notice", async () => {
		await seedRules();
		const blocks = await openNewClassScreen();
		const after = await submitForm(blocks, "tax:create-class", {
			id: "reduced",
			name: "Reduced rate",
		});
		// The ROW, not a request body: the class exists, under the name submitted.
		expect(await taxRules.listClasses()).toContainEqual({ id: "reduced", name: "Reduced rate" });

		const banner = bannerOf(after);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("created");
		// The re-rendered (root) list reflects the new class — a fresh read, not a
		// locally-patched echo.
		expect(sectionHeading(after, "tax:class:standard")).toBeDefined();
		expect(sectionHeading(after, "tax:class:reduced")?.text).toBe("reduced — Reduced rate");
	});

	test("creating a class with a duplicate id says the ID is taken — never 'outcome unknown' — and writes nothing", async () => {
		// The store raises a duplicate id BEFORE writing anything, and the client
		// answers it as the create's `{ok:false, status: 409}` arm, so the screen's
		// own copy can say what is wrong. It used to reach the scaffold's
		// custom-action net as a rejection and read "Action outcome unknown — the
		// action may already have been applied" — a scary sentence about a typo.
		await seedRules();
		const blocks = await openNewClassScreen();
		const after = await submitForm(blocks, "tax:create-class", {
			id: "standard",
			name: "Standard again",
		});
		const banner = bannerOf(after);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toBe("Tax class not created");
		expect(String(banner?.description)).toMatch(
			/a tax class with the ID "standard" already exists/i,
		);
		expect(String(banner?.description)).not.toMatch(/HTTP \d|409|outcome unknown/i);
		// Never applied — exactly one "standard", still under its original name.
		expect(await taxRules.listClasses()).toEqual([{ id: "standard", name: "Standard" }]);
	});

	test("a tax rate ID with a space is refused ON the create screen, in words, with the typing kept", async () => {
		await seedRules();
		const screen = await openNewRateScreen("standard");
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std us",
			zoneId: "eu",
			ratePercent: "9",
			appliesToShipping: false,
		});
		const banner = bannerOf(refused);
		expect(String(banner?.title)).toBe("Tax rate not created");
		expect(String(banner?.description)).toMatch(/can't contain spaces/i);
		expect(formInitialValues(refused, "tax:create-rate")).toMatchObject({ id: "std us" });
		expect(await findRate("eu", "std us")).toBeUndefined();
	});

	test("creating a tax RATE with an id another rate holds says so, and keeps the operator's typing", async () => {
		await seedRules();
		const screen = await openNewRateScreen("standard");
		const dup = await submitForm(screen, "tax:create-rate", {
			id: "std-us",
			zoneId: "eu",
			ratePercent: "9",
			appliesToShipping: false,
		});
		const banner = bannerOf(dup);
		expect(String(banner?.title)).toBe("Tax rate not created");
		expect(String(banner?.description)).toMatch(/a tax rate with the ID "std-us" already exists/i);
		expect(formInitialValues(dup, "tax:create-rate")).toMatchObject({
			id: "std-us",
			ratePercent: "9",
		});
		expect((await findRate("us", "std-us"))?.rateBps).toBe(725);
		expect(await findRate("eu", "std-us")).toBeUndefined();
	});

	test("a tax rate above 100% is refused on create and on save — nothing is written", async () => {
		// QA saved 150%. The port documents rateBps as 0–10000 (0%–100%), and no
		// sales tax, VAT or GST charges more than the price it is levied on.
		// "eu" left free for the new rate: a class holds one rate per zone.
		await seedRules({ rates: DEFAULT_RATES.filter((r) => r.zoneId !== "eu") });
		const screen = await openNewRateScreen("standard");
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-hi",
			zoneId: "eu",
			ratePercent: "150",
			appliesToShipping: false,
		});
		expect(String(bannerOf(refused)?.description)).toMatch(/0 to 100/);
		expect(await findRate("eu", "std-eu-hi")).toBeUndefined();

		const rates = await openClass("standard");
		const saveForm = formFor(sectionBlocks(rates, "tax:rate:std-us"), "tax:save-rate");
		expect(saveForm).toBeDefined();
		await blocksOf(
			await sandbox.invokeRoute("admin", {
				type: "form_submit",
				action_id: "tax:save-rate",
				values: { ratePercent: "100.01", appliesToShipping: false },
				block_id: saveForm!.block_id,
			}),
		);
		expect((await findRate("us", "std-us"))?.rateBps).toBe(725);

		// Exactly 100% is still a rate.
		const atCap = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-100",
			zoneId: "eu",
			ratePercent: "100",
			appliesToShipping: false,
		});
		expect(bannerOf(atCap)?.variant).toBe("default");
		expect((await findRate("eu", "std-eu-100"))?.rateBps).toBe(10_000);
	});

	// -- INC-14: the create action is a button above the data ------------------

	test("INC-14: `New tax class` is a primary BUTTON directly under the intro line, above the rows — and no create accordion survives below them", async () => {
		await seedRules();
		const blocks = await loadClasses();
		expect(blocks.map((b) => String(b.type)).slice(0, 3)).toEqual(["header", "context", "actions"]);
		const button = createButton(blocks, "tax:show-new-class");
		expect(button?.type).toBe("button");
		expect(button?.label).toBe("New tax class");
		expect(button?.style).toBe("primary");
		// The button is above the first data row (the per-row section branch).
		const firstRow = blocks.findIndex((b) => String(b.block_id).startsWith("tax:class:"));
		expect(blocks.findIndex((b) => b.type === "actions")).toBeLessThan(firstRow);
		// L-8's bottom create group is gone, in either block_id, and no create
		// form renders on the registry at all.
		expect(sectionHeading(blocks, "tax:new-class")).toBeUndefined();
		expect(sectionHeading(blocks, "tax:new-class:opened")).toBeUndefined();
		expect(formFor(blocks, "tax:create-class")).toBeUndefined();
		expect(findBlocks(blocks, "accordion")).toEqual([]); // nothing behind a dropdown
	});

	test("INC-14: the New tax class screen is a drill-in — header, a back control that returns to the registry, and the form", async () => {
		await seedRules();
		const screen = await openNewClassScreen();
		expect(screen.some((b) => b.type === "header" && b.text === "New tax class")).toBe(true);
		// The registry is REPLACED, not pushed down.
		expect(sectionIds(screen).filter((id) => id.startsWith("tax:class:"))).toHaveLength(0);
		expect(formFor(screen, "tax:create-class")).toBeDefined();

		const back = buttons(screen).find((b) => b.action_id === "tax:cancel-new");
		expect(String(back?.label)).toMatch(/back to tax classes/i);
		const list = await clickButton("tax:cancel-new", back?.value);
		expect(list.some((b) => b.type === "header" && b.text === "Tax classes")).toBe(true);
		expect(sectionHeading(list, "tax:class:standard")).toBeDefined();
	});

	// THE PROPERTY THIS INCREMENT MUST NOT LOSE: a refusal never costs the
	// operator their typing. Before INC-14 that held only as long as the client
	// kept the create form mounted; now every refusal carries the submitted
	// values back as `initial_value` (DA-3a-i), which is checkable here.
	test("INC-14/DA-3a-i: a REFUSED class create re-renders the create screen with both typed values put back", async () => {
		await seedRules();
		const screen = await openNewClassScreen();
		// Blank id, real name — the refusal is about one field, and the other
		// must not be retyped.
		const refused = await submitForm(screen, "tax:create-class", { id: "", name: "Reduced rate" });
		expect(await listClassIds()).toEqual(["standard"]);
		expect(bannerOf(refused)?.variant).toBe("error");
		expect(refused.some((b) => b.type === "header" && b.text === "New tax class")).toBe(true);
		expect(formInitialValues(refused, "tax:create-class")).toEqual({ name: "Reduced rate" });

		// A STORE refusal keeps them too: the client answers a duplicate id as the
		// create's `{ok:false}` arm, so the screen re-renders ITSELF with the draft
		// intact rather than falling back to the root registry.
		const dup = await submitForm(refused, "tax:create-class", {
			id: "standard",
			name: "Standard again",
		});
		expect(bannerOf(dup)?.variant).toBe("error");
		expect(dup.some((b) => b.type === "header" && b.text === "New tax class")).toBe(true);
		expect(formInitialValues(dup, "tax:create-class")).toEqual({
			id: "standard",
			name: "Standard again",
		});
		// And the refusal really was a refusal: the registry is unchanged.
		expect(await listClassIds()).toEqual(["standard"]);

		// Success drops the draft and returns to the registry.
		const created = await submitForm(refused, "tax:create-class", {
			id: "reduced",
			name: "Reduced",
		});
		expect(bannerOf(created)?.variant).toBe("default");
		expect(sectionHeading(created, "tax:class:reduced")).toBeDefined();
		expect(formFor(created, "tax:create-class")).toBeUndefined();
	});

	// THE PROPERTY THE WHOLE DRAFT MECHANISM RESTS ON, asserted directly rather
	// than left holding by construction. A prefilled create form is remounted by
	// the renderer only when its `block_id` CHANGES, and that id is minted by
	// `carriedForm`'s `__v` prefill digest (B-3a, `scaffold/carrier.ts`) — the
	// ONE shared primitive behind every create form on all three of these
	// screens, which is why pinning it here pins it for coupons and shipping
	// too. If that digest ever stopped varying with the prefill, today's
	// value-equality assertions would still pass while the operator's second
	// refusal silently re-rendered the FIRST refusal's values.
	test("INC-14/B-3a: the create form's block_id tracks the draft — it changes when the resubmitted values differ, and is stable when they do not", async () => {
		await seedRules();
		const fresh = await openNewClassScreen();
		const virginId = formFor(fresh, "tax:create-class")!.block_id as string;

		const first = await submitForm(fresh, "tax:create-class", { id: "", name: "Reduced rate" });
		const firstId = formFor(first, "tax:create-class")!.block_id as string;
		const second = await submitForm(first, "tax:create-class", { id: "", name: "Zero rate" });
		const secondId = formFor(second, "tax:create-class")!.block_id as string;
		// DIFFERENT drafts ⇒ different id ⇒ the renderer remounts, so the second
		// refusal actually shows the second set of values.
		expect(secondId).not.toBe(firstId);
		expect(formInitialValues(second, "tax:create-class")).toEqual({ name: "Zero rate" });
		// And each refusal differs from the virgin form, which prefills nothing.
		expect(firstId).not.toBe(virginId);

		// IDENTICAL resubmit ⇒ the SAME id: nothing is remounted for a repeat of
		// the same rejected input (B-3a is a change token, not a nonce).
		const again = await submitForm(second, "tax:create-class", { id: "", name: "Zero rate" });
		expect(formFor(again, "tax:create-class")!.block_id).toBe(secondId);
	});

	test("INC-14: a draft never outlives its create screen — after a success, and after abandoning via back, the next create opens virgin-blank", async () => {
		await seedRules();
		const virginId = formFor(await openNewClassScreen(), "tax:create-class")!.block_id as string;

		// (a) refuse → succeed → reopen: byte-identical to a first open.
		const refused = await submitForm(await openNewClassScreen(), "tax:create-class", {
			id: "",
			name: "Reduced rate",
		});
		const created = await submitForm(refused, "tax:create-class", {
			id: "reduced",
			name: "Reduced",
		});
		expect(bannerOf(created)?.variant).toBe("default");
		const afterSuccess = await openNewClassScreen();
		expect(formInitialValues(afterSuccess, "tax:create-class")).toEqual({});
		expect(formFor(afterSuccess, "tax:create-class")!.block_id).toBe(virginId);

		// (b) refuse → abandon via the back control → reopen: same.
		const refusedAgain = await submitForm(afterSuccess, "tax:create-class", {
			id: "",
			name: "Zero rate",
		});
		const back = buttons(refusedAgain).find((b) => b.action_id === "tax:cancel-new");
		await clickButton("tax:cancel-new", back?.value);
		const afterAbandon = await openNewClassScreen();
		expect(formInitialValues(afterAbandon, "tax:create-class")).toEqual({});
		expect(formFor(afterAbandon, "tax:create-class")!.block_id).toBe(virginId);
	});

	test("a class row offers a rename form, a View-rates drill-in, and a delete button — the id rides in the carrier, never a visible field (F-2/X-1)", async () => {
		await seedRules();
		const blocks = await loadClasses();
		const row = sectionBlocks(blocks, "tax:class:standard");
		const renameForm = formFor(row, "tax:save-class")!;
		expect(fieldIds(renameForm)).toEqual(["name"]);
		expect(decodeCarrier(renameForm.block_id as string)).toMatchObject({ classId: "standard" });

		const rowButtons = buttons(row);
		const viewRates = rowButtons.find((b) => b.action_id === "tax:open");
		expect((viewRates?.value as { target?: string } | undefined)?.target).toBe(
			encodePath(["standard"]),
		);
		const del = rowButtons.find((b) => b.action_id === "tax:delete-class");
		expect(del?.style).toBe("danger");
		expect(del?.confirm).toBeDefined();
		expect((del?.value as { classId?: string } | undefined)?.classId).toBe("standard");
	});

	test("a class group orders its controls common-path-first and destructive-last, with a spacer between the edit and the delete", async () => {
		await seedRules();
		const body = sectionBlocks(await loadClasses(), "tax:class:standard");
		// ORDER IS THE ONLY AFFORDANCE AVAILABLE. A `form` renders `flex flex-col`
		// in the pinned renderer, so nothing here can sit in a horizontal row with
		// the primary on the end; which control comes FIRST is the whole signal.
		expect(body.map((b) => String(b.type))).toEqual(["actions", "form", "context", "actions"]);
		expect(buttons([body[0]!])[0]?.action_id).toBe("tax:open"); // View rates leads
		expect((body[1]?.submit as { action_id?: unknown } | undefined)?.action_id).toBe(
			"tax:save-class",
		);
		// Block Kit has no spacer block and `divider` is off this console's
		// vocabulary, so the separation is a context line that also earns its
		// height — it states the refusal BEFORE the click, where the confirm
		// dialog's copy only appears after.
		expect(String(body[2]?.text)).toMatch(/blocked while any product or tax rate/i);
		const last = buttons([body[3]!])[0];
		expect(last?.action_id).toBe("tax:delete-class"); // destructive LAST
		expect(last?.style).toBe("danger");
	});

	test("save-class renames the stored class (reading the id from the carrier) and reloads the list with a 'saved' notice", async () => {
		await seedRules();
		const row = sectionBlocks(await loadClasses(), "tax:class:standard");
		const after = await submitForm(row, "tax:save-class", { name: "Standard rate" });
		const banner = bannerOf(after);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("saved");
		// Reloaded from a real read, not a locally-patched echo — and the row in
		// the store carries the new name.
		expect(sectionHeading(after, "tax:class:standard")?.text).toBe("standard — Standard rate");
		expect(await taxRules.listClasses()).toEqual([{ id: "standard", name: "Standard rate" }]);
	});

	test("save-class with a blank name is caught at the plugin boundary — the stored name is untouched", async () => {
		await seedRules();
		const row = sectionBlocks(await loadClasses(), "tax:class:standard");
		const after = await submitForm(row, "tax:save-class", { name: "" });
		expect(await taxRules.listClasses()).toEqual([{ id: "standard", name: "Standard" }]);
		expect(bannerOf(after)?.variant).toBe("error");
	});

	test("delete-class removes the class and reloads with a 'deleted' notice; a repeat delete is idempotent, never an error", async () => {
		await seedRules({ classes: [...DEFAULT_CLASSES, { id: "zero", name: "Zero-rated" }] });
		const first = await clickButton("tax:delete-class", { classId: "zero" });
		expect(await listClassIds()).toEqual(["standard"]);
		const firstBanner = bannerOf(first);
		expect(firstBanner?.variant).toBe("default");
		expect(String(firstBanner?.title)).toContain("deleted");
		expect(sectionHeading(first, "tax:class:zero")).toBeUndefined();

		const second = await clickButton("tax:delete-class", { classId: "zero" });
		const secondBanner = bannerOf(second);
		expect(secondBanner?.variant).toBe("default"); // idempotent no-op, never an error
		expect(String(secondBanner?.title)).toMatch(/already deleted/i);
	});

	test("delete-class refused while a RATE references it renders the HONEST count, never a bare refusal", async () => {
		await seedRules(); // "standard" has 2 seeded rates (std-us, std-eu)
		const outcome = await clickButton("tax:delete-class", { classId: "standard" });
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toContain("2 tax rates");
		// Nothing was applied — the class survives.
		expect(await listClassIds()).toContain("standard");
	});

	test("delete-class refused while a PRODUCT references it renders the HONEST count", async () => {
		// The product guard is checked FIRST, and it counts real product-commerce
		// rows now: three live products declaring `taxClass: "reduced"`.
		await seedRules({
			classes: [...DEFAULT_CLASSES, { id: "reduced", name: "Reduced" }],
			productsByClass: { reduced: 3 },
		});
		const outcome = await clickButton("tax:delete-class", { classId: "reduced" });
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toContain("3 products");
		expect(await listClassIds()).toContain("reduced");
	});

	test("zero classes shows the empty illustration whose create action opens the SAME create screen as the promoted button (E-2)", async () => {
		await seedRules({ classes: [], rates: [] });
		const blocks = await loadClasses();
		const empty = findBlock(blocks, "empty");
		expect(empty?.title).toBe("No tax classes yet");
		const createBtn = (empty?.actions as Array<Record<string, unknown>> | undefined)?.[0];
		expect(createBtn?.action_id).toBe("tax:show-new-class");
		// One act, one wording — the empty state and the promoted button above it.
		expect(createBtn?.label).toBe("New tax class");
		expect(findBlock(blocks, "table")).toBeUndefined();

		const after = await clickButton("tax:show-new-class", createBtn?.value);
		expect(after.some((b) => b.type === "header" && b.text === "New tax class")).toBe(true);
		expect(formFor(after, "tax:create-class")).toBeDefined();
		expect(findBlocks(after, "accordion")).toEqual([]); // nothing behind a dropdown
	});

	test("25 classes still render the per-row section branch (L-9)", async () => {
		await seedRules({
			classes: Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, name: `Class ${i}` })),
			rates: [],
		});
		const blocks = await loadClasses();
		expect(findBlock(blocks, "table")).toBeUndefined();
		expect(sectionIds(blocks).filter((id) => id.startsWith("tax:class:")).length).toBe(25);
	});

	test("26 classes fall back to the table + combobox drill-in branch (L-9)", async () => {
		await seedRules({
			classes: Array.from({ length: 26 }, (_, i) => ({ id: `c${i}`, name: `Class ${i}` })),
			rates: [],
		});
		const blocks = await loadClasses();
		expect(sectionIds(blocks).filter((id) => id.startsWith("tax:class:")).length).toBe(0);
		const table = findBlock(blocks, "table");
		expect(table).toBeDefined();
		expect((table!.rows as unknown[]).length).toBe(26);
		const openForm = formFor(blocks, "tax:open");
		expect(openForm).toBeDefined();
		const picker = field(openForm, "target");
		expect(picker?.type).toBe("combobox"); // R-17a/R-17b: never a select
	});

	test("opening a class from the fallback combobox drill-in opens its rates list (L-7, full path)", async () => {
		await seedRules({
			classes: Array.from({ length: 26 }, (_, i) => ({ id: `c${i}`, name: `Class ${i}` })),
			rates: [],
		});
		const blocks = await loadClasses();
		const openForm = formFor(blocks, "tax:open")!;
		const picker = field(openForm, "target")!;
		const options = picker.options as Array<{ value: string; label: string }>;
		expect(options[0]).toEqual({ value: "none", label: "Choose a tax class…" });
		const target = options.find((o) => o.label === "Class 5")!.value;
		const after = await submitForm(blocks, "tax:open", { target });
		expect(after.some((b) => b.type === "header" && b.text === "Tax rates — c5")).toBe(true);
	});
});

describe("admin Tax console — rates level (workerd sandbox)", () => {
	test("opening a class renders its rates as per-row sections, fanned out across every zone by default (D-6 labels)", async () => {
		await seedRules();
		const blocks = await openClass("standard");
		expect(blocks.some((b) => b.type === "header" && b.text === "Tax rates — standard")).toBe(true);
		expect(buttons(blocks).some((e) => e.action_id === "tax:back")).toBe(true);
		expect(findBlock(blocks, "table")).toBeUndefined(); // L-9 section branch at 2 rows

		// COMPLETENESS IS PROVEN BY THE ROWS, not by a request log: one row from
		// `us` and one from `eu` shows every zone's rate of the class was read and
		// USED (since #744 by one class read rather than a per-zone fan-out).
		//
		// THE RATE LEADS THE LABEL. It used to trail a slug of varying length, so
		// no two rows started their number at the same x and 7.25 / 20.00 could
		// not be compared down the column — the one comparison this level exists
		// for. The slug keeps its place IN FULL (a natural key, not a uuid).
		expect(sectionHeading(blocks, "tax:rate:std-us")?.text).toBe(
			"7.25% — United States · std-us · goods only",
		);
		expect(sectionHeading(blocks, "tax:rate:std-eu")?.text).toBe(
			"20.00% — Europe · std-eu · also shipping",
		);
	});

	test("a rate label's leading token is a PERCENT, not money — no currency symbol or code anywhere in it", async () => {
		await seedRules();
		const opened = await openClass("standard");
		const labels = sectionIds(opened)
			.filter((id) => id.startsWith("tax:rate:"))
			.map((id) => String(sectionHeading(opened, id)?.text));
		expect(labels).toHaveLength(2);
		for (const label of labels) {
			expect(label).toMatch(/^\d+\.\d{2}% — /);
			expect(label).not.toMatch(/[$€£¥]|USD|EUR/);
		}
	});

	test("rate headings put the exact percentage first for both shipping tax flags", async () => {
		const amounts = [
			{ rateBps: 0, label: "0.00%" },
			{ rateBps: 1, label: "0.01%" },
			{ rateBps: 1250, label: "12.50%" },
			{ rateBps: 10_000, label: "100.00%" },
		];
		const cases = amounts.flatMap((row) =>
			[false, true].map((appliesToShipping) => ({ ...row, appliesToShipping })),
		);
		const fixture = ratesAcrossZones(cases.length, (i) => cases[i]!);
		await seedRules(fixture);
		const blocks = await openClass("standard");
		for (const [index, { label, appliesToShipping }] of cases.entries()) {
			const { id } = fixture.rates![index]!;
			const { name } = fixture.zones![index]!;
			expect(sectionHeading(blocks, `tax:rate:${id}`)?.text).toBe(
				`${label} — ${name} · ${id} · ${appliesToShipping ? "also shipping" : "goods only"}`,
			);
		}
	});

	test("the Zone filter is a non-blank select seeded from the zones read this level already performs (D-6, F-6a)", async () => {
		await seedRules();
		const blocks = await openClass("standard");
		const filterForm = formFor(blocks, "tax:apply-filter")!;
		const zoneField = field(filterForm, "zoneId")!;
		expect(zoneField.type).toBe("select");
		expect(zoneField.initial_value).toBe("any");
		const options = zoneField.options as Array<{ value: string; label: string }>;
		// The registry read is `ORDER BY id` (the store sorts `listZones`), so the
		// picker is alphabetical by id rather than in creation order — the sentinel
		// still leads it.
		expect(options.map((o) => o.value)).toEqual(["any", "eu", "us"]);
		expect(options.every((o) => o.value !== "")).toBe(true); // F-6a: no "" option
	});

	test("filtering by a zone scopes the list to that zone and excludes the others", async () => {
		await seedRules();
		const opened = await openClass("standard");
		const filtered = await submitForm(opened, "tax:apply-filter", { zoneId: "us" });
		expect(sectionHeading(filtered, "tax:rate:std-us")).toBeDefined();
		expect(sectionHeading(filtered, "tax:rate:std-eu")).toBeUndefined();

		const section = findBlock(filtered, "section");
		expect(section?.text).toBe("zone: us");
		expect((section?.accessory as { label?: string } | undefined)?.label).toBe("Clear filters");
	});

	test("clearing the filter re-lists every zone's rates for the class (L-6)", async () => {
		await seedRules();
		const opened = await openClass("standard");
		const filtered = await submitForm(opened, "tax:apply-filter", { zoneId: "us" });
		const section = findBlock(filtered, "section")!;
		const clearValue = (section.accessory as { value?: unknown } | undefined)?.value;
		const cleared = await clickButton("tax:apply-filter", clearValue);
		expect(sectionHeading(cleared, "tax:rate:std-us")).toBeDefined();
		expect(sectionHeading(cleared, "tax:rate:std-eu")).toBeDefined();
		expect(findBlock(cleared, "section")).toBeUndefined();
	});

	test("a class with no rates yet (unfiltered) shows the empty illustration, whose action opens that class's create screen (E-2)", async () => {
		await seedRules({ classes: [...DEFAULT_CLASSES, { id: "zero", name: "Zero-rated" }] });
		const blocks = await openClass("zero");
		expect(blocks.some((b) => b.type === "header" && b.text === "Tax rates — zero")).toBe(true);
		const empty = findBlock(blocks, "empty");
		expect(empty?.title).toBe("No tax rates yet");
		const createBtn = (empty?.actions as Array<Record<string, unknown>> | undefined)?.[0];
		expect(createBtn?.action_id).toBe("tax:show-new-rate");
		expect(createBtn?.label).toBe("New tax rate"); // one act, one wording
		expect(createBtn?.value).toMatchObject({ __path: encodePath(["zero"]) });

		const after = await clickButton("tax:show-new-rate", createBtn?.value);
		// The class the operator was in, not the root registry — the path rode
		// in the button's own value (L-6).
		expect(after.some((b) => b.type === "header" && b.text === "New tax rate — zero")).toBe(true);
		expect(decodeCarrier(formFor(after, "tax:create-rate")!.block_id as string)).toMatchObject({
			classId: "zero",
		});
		expect(findBlocks(after, "accordion")).toEqual([]); // nothing behind a dropdown
	});

	test('filtering to a zone with no rates for this class shows a plain context line, never the empty illustration (E-1/E-2 "never for a filtered-to-zero list")', async () => {
		await seedRules({ zones: [...DEFAULT_ZONES, { id: "jp", name: "Japan", regions: ["JP"] }] });
		const opened = await openClass("standard");
		const filtered = await submitForm(opened, "tax:apply-filter", { zoneId: "jp" });
		expect(findBlock(filtered, "empty")).toBeUndefined();
		expect(contextTexts(filtered).some((t) => /no tax rates for zone "jp"/i.test(t))).toBe(true);
	});

	test("create-rate stores the percent as EXACT integer bps (real boolean toggle), then reloads the class's rates with a success notice", async () => {
		// "us" left free for the new rate: a class holds one rate per zone.
		await seedRules({ rates: DEFAULT_RATES.filter((r) => r.zoneId !== "us") });
		const opened = await openNewRateScreen("standard");
		const after = await submitForm(opened, "tax:create-rate", {
			id: "std-us-b",
			zoneId: "us",
			ratePercent: "20",
			appliesToShipping: true,
		});
		// THE STORED ROW is the assertion: "20" became 2000 basis points by exact
		// integer math (no float ever touches it), under the class the create screen
		// carried and the zone the select named.
		const created = await findRate("us", "std-us-b");
		expect(created).toMatchObject({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 2000,
			appliesToShipping: true,
		});
		const banner = bannerOf(after);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("created");
		expect(after.some((b) => b.type === "header" && b.text === "Tax rates — standard")).toBe(true);
		expect(sectionHeading(after, "tax:rate:std-us-b")).toBeDefined();
	});

	test("a malformed rate percent is caught at the plugin boundary — nothing is written", async () => {
		await seedRules();
		const opened = await openNewRateScreen("standard");
		const after = await submitForm(opened, "tax:create-rate", {
			id: "bad",
			zoneId: "us",
			ratePercent: "7.25555", // 5 decimals: finer than the 0.0001% a rate holds (#425)
			appliesToShipping: false,
		});
		expect(await findRate("us", "bad")).toBeUndefined();
		expect(bannerOf(after)?.variant).toBe("error");
	});

	// -- INC-14: the create action is a button above the data ------------------

	test("INC-14: `New tax rate` is a primary BUTTON under the intro line, above the rows, carrying its class path — and no create accordion survives below them", async () => {
		await seedRules();
		const blocks = await openClass("standard");
		const types = blocks.map((b) => String(b.type));
		// header · back · context · the create button (this level's intro line is
		// the context under the back control).
		expect(types.slice(0, 4)).toEqual(["header", "actions", "context", "actions"]);
		const button = createButton(blocks, "tax:show-new-rate");
		expect(button?.label).toBe("New tax rate");
		expect(button?.style).toBe("primary");
		// L-6: depth 1, so the path is not optional — without it the create
		// screen would open at the root registry.
		expect(button?.value).toMatchObject({ __path: encodePath(["standard"]) });
		const firstRow = blocks.findIndex((b) => String(b.block_id).startsWith("tax:rate:"));
		expect(blocks.findIndex((b, i) => b.type === "actions" && i > 0)).toBeLessThan(firstRow);
		expect(sectionHeading(blocks, "tax:new-rate:standard")).toBeUndefined();
		expect(sectionHeading(blocks, "tax:new-rate:standard:opened")).toBeUndefined();
		expect(formFor(blocks, "tax:create-rate")).toBeUndefined();
	});

	test("INC-14: the New tax rate screen is a drill-in whose back control returns to THAT class's rates", async () => {
		await seedRules();
		const screen = await openNewRateScreen("standard");
		expect(screen.some((b) => b.type === "header" && b.text === "New tax rate — standard")).toBe(
			true,
		);
		expect(sectionIds(screen).filter((id) => id.startsWith("tax:rate:"))).toHaveLength(0);
		const back = buttons(screen).find((b) => b.action_id === "tax:cancel-new");
		expect(String(back?.label)).toMatch(/back to tax rates/i);
		const rates = await clickButton("tax:cancel-new", back?.value);
		// The class the operator came from, NOT the root registry.
		expect(rates.some((b) => b.type === "header" && b.text === "Tax rates — standard")).toBe(true);
		expect(sectionHeading(rates, "tax:rate:std-us")).toBeDefined();
	});

	test("INC-14/DA-3a-i: a REFUSED rate create re-renders the create screen with the id, zone, percent and toggle put back", async () => {
		// "eu" left free for the new rate: a class holds one rate per zone.
		await seedRules({ rates: DEFAULT_RATES.filter((r) => r.zoneId !== "eu") });
		const screen = await openNewRateScreen("standard");
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-b",
			zoneId: "eu",
			ratePercent: "7.25555", // 5 decimals — refused at the plugin boundary (#425 allows 4)
			appliesToShipping: true,
		});
		expect(await findRate("eu", "std-eu-b")).toBeUndefined();
		expect(bannerOf(refused)?.variant).toBe("error");
		expect(refused.some((b) => b.type === "header" && b.text === "New tax rate — standard")).toBe(
			true,
		);
		expect(formInitialValues(refused, "tax:create-rate")).toEqual({
			id: "std-eu-b",
			zoneId: "eu", // the select survives — never silently reset to the first zone
			ratePercent: "7.25555", // VERBATIM: there is no rate to re-derive it from
			appliesToShipping: true, // X-24: a toggle is mount-only, so it must be restated
		});
		// Fixing the one field and resubmitting creates the rate and returns.
		const created = await submitForm(refused, "tax:create-rate", {
			id: "std-eu-b",
			zoneId: "eu",
			ratePercent: "7.25",
			appliesToShipping: true,
		});
		expect((await findRate("eu", "std-eu-b"))?.rateBps).toBe(725);
		expect(bannerOf(created)?.variant).toBe("default");
		expect(formFor(created, "tax:create-rate")).toBeUndefined();
	});

	test("INC-14: a draft zone that no longer exists falls back rather than rendering a blank select trigger (X-23)", async () => {
		await seedRules();
		const screen = await openNewRateScreen("standard");
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "ghost",
			zoneId: "atlantis", // never a real zone
			ratePercent: "nope",
			appliesToShipping: false,
		});
		const zoneField = field(formFor(refused, "tax:create-rate"), "zoneId");
		const options = (zoneField?.options ?? []) as Array<{ value: string }>;
		expect(options.some((o) => o.value === String(zoneField?.initial_value))).toBe(true);
	});

	test("#743: a zone deleted after the create screen loaded is refused in words, nothing is written, and the typing is kept", async () => {
		await seedRules({ rates: DEFAULT_RATES.filter((r) => r.zoneId !== "eu") });
		const screen = await openNewRateScreen("standard");
		// Another admin deletes the zone while this screen's select still offers it.
		expect(await shippingRules.deleteZone("eu")).toEqual({ ok: true });
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-gone",
			zoneId: "eu",
			ratePercent: "7.25",
			appliesToShipping: false,
		});
		expect(await findRate("eu", "std-eu-gone")).toBeUndefined();
		expect(await storage[TAX_RATE_OWNERS_COLLECTION]?.get("std-eu-gone")).toBeNull();
		const banner = bannerOf(refused);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toBe("Tax rate not created");
		expect(String(banner?.description)).toMatch(/the zone you picked no longer exists/i);
		expect(refused.some((b) => b.type === "header" && b.text === "New tax rate — standard")).toBe(
			true,
		);
		expect(formInitialValues(refused, "tax:create-rate")).toMatchObject({
			id: "std-eu-gone",
			ratePercent: "7.25",
		});
	});

	test("#749: after a stale-zone refusal the zone select leads with a placeholder, never another zone, and Create again is refused", async () => {
		// No rates, so "us" is free: a fallback to it would CREATE there, not hit the
		// one-rate-per-zone refusal.
		await seedRules({ rates: [] });
		const screen = await openNewRateScreen("standard");
		expect(await shippingRules.deleteZone("eu")).toEqual({ ok: true });
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-gone",
			zoneId: "eu",
			ratePercent: "7.25",
			appliesToShipping: false,
		});
		assertBlockContract(refused, { screen: "tax", level: "list" });
		const zoneField = field(formFor(refused, "tax:create-rate"), "zoneId");
		const options = (zoneField?.options ?? []) as Array<{ value: string; label: string }>;
		const placeholder = options[0];
		// The placeholder leads, is the selected value, and names no zone.
		expect(placeholder?.label).toBe("Choose a zone…");
		expect(zoneField?.initial_value).toBe(placeholder?.value);
		expect(placeholder?.value).not.toBe("");
		expect((await shippingRules.listZones()).map((z) => z.id)).not.toContain(placeholder?.value);
		// Create again without reading the banner: refused, nothing written anywhere.
		const again = await submitForm(refused, "tax:create-rate", {
			...formInitialValues(refused, "tax:create-rate"),
		});
		for (const zone of await shippingRules.listZones()) {
			expect(await findRate(zone.id, "std-eu-gone")).toBeUndefined();
		}
		expect(await storage[TAX_RATE_OWNERS_COLLECTION]?.get("std-eu-gone")).toBeNull();
		expect(String(bannerOf(again)?.description)).toMatch(/choose a zone/i);
		expect(field(formFor(again, "tax:create-rate"), "zoneId")?.initial_value).toBe(
			placeholder?.value,
		);
		expect(formInitialValues(again, "tax:create-rate")).toMatchObject({
			id: "std-eu-gone",
			ratePercent: "7.25",
		});
		// Picking a real zone then creates the rate there.
		const created = await submitForm(again, "tax:create-rate", {
			...formInitialValues(again, "tax:create-rate"),
			zoneId: "us",
		});
		expect(bannerOf(created)?.variant).toBe("default");
		expect((await findRate("us", "std-eu-gone"))?.rateBps).toBe(725);
	});

	test("#751: when the deleted zone was the store's last, the banner says none are left and points to creating one, and the typing is kept", async () => {
		await seedRules({ zones: [{ id: "eu", name: "Europe", regions: ["EU"] }], rates: [] });
		const screen = await openNewRateScreen("standard");
		expect(await shippingRules.deleteZone("eu")).toEqual({ ok: true });
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-gone",
			zoneId: "eu",
			ratePercent: "7.25",
			appliesToShipping: true,
		});
		assertBlockContract(refused, { screen: "tax", level: "list" });
		expect(await findRate("eu", "std-eu-gone")).toBeUndefined();
		expect(await storage[TAX_RATE_OWNERS_COLLECTION]?.get("std-eu-gone")).toBeNull();
		const banner = bannerOf(refused);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toBe("Tax rate not created");
		expect(String(banner?.description)).toMatch(/the zone you picked no longer exists/i);
		expect(String(banner?.description)).toMatch(/no shipping zones are left/i);
		expect(String(banner?.description)).toMatch(/create a shipping zone/i);
		expect(String(banner?.description)).not.toMatch(/pick another zone/i);
		// The form stays, so the typing is not dropped. It has no Zone select: with
		// nothing to pick it would be empty (F-6a) or placeholder-only (X-2). A
		// context line says how to keep the typing while a zone is created.
		const form = formFor(refused, "tax:create-rate");
		expect(fieldIds(form!)).toEqual(["id", "ratePercent", "appliesToShipping"]);
		expect(
			contextTexts(refused).some((t) =>
				/create a shipping zone on the shipping page in another tab/i.test(t),
			),
		).toBe(true);
		expect(formInitialValues(refused, "tax:create-rate")).toEqual({
			id: "std-eu-gone",
			ratePercent: "7.25",
			appliesToShipping: true,
		});
		// Create again with still no zone: refused in the same words, nothing written.
		const again = await submitForm(refused, "tax:create-rate", {
			...formInitialValues(refused, "tax:create-rate"),
		});
		assertBlockContract(again, { screen: "tax", level: "list" });
		expect(String(bannerOf(again)?.description)).toMatch(/no shipping zones are left/i);
		expect(String(bannerOf(again)?.description)).toMatch(/create a shipping zone/i);
		expect(formInitialValues(again, "tax:create-rate")).toMatchObject({
			id: "std-eu-gone",
			ratePercent: "7.25",
		});
		// An empty rate ID on the zone-less form asks for the ID only: there is no
		// Zone field to fill in.
		const noId = await submitForm(again, "tax:create-rate", {
			...formInitialValues(again, "tax:create-rate"),
			id: "",
		});
		assertBlockContract(noId, { screen: "tax", level: "list" });
		expect(String(bannerOf(noId)?.description)).toBe("Enter a rate ID.");
		// A zone created meanwhile (another tab) shows up on the next submit, and
		// picking it creates the rate there.
		await shippingRules.createZone({ id: "us", name: "United States", regions: ["US"] });
		const picked = await submitForm(again, "tax:create-rate", {
			...formInitialValues(again, "tax:create-rate"),
		});
		assertBlockContract(picked, { screen: "tax", level: "list" });
		expect(String(bannerOf(picked)?.description)).toMatch(/choose a zone/i);
		// The new zone is offered, never preselected: the placeholder leads.
		expect(field(formFor(picked, "tax:create-rate"), "zoneId")?.initial_value).toBe(
			"choose a zone",
		);
		const pickedOptions = (field(formFor(picked, "tax:create-rate"), "zoneId")?.options ??
			[]) as Array<{ value: string }>;
		expect(pickedOptions.map((o) => o.value)).toContain("us");
		const created = await submitForm(picked, "tax:create-rate", {
			...formInitialValues(picked, "tax:create-rate"),
			zoneId: "us",
		});
		expect(bannerOf(created)?.variant).toBe("default");
		expect(await findRate("us", "std-eu-gone")).toMatchObject({
			rateBps: 725,
			appliesToShipping: true,
		});
	});

	test.each([
		{
			refusal: "percent",
			values: { id: "std-eu-gone", ratePercent: "nope" },
			says: /rate must be a percent/i,
		},
		{
			refusal: "rate ID",
			values: { id: "std eu gone", ratePercent: "7.25" },
			says: /can't contain spaces/i,
		},
	])(
		"#751: a zone deleted before a $refusal refusal: the banner also says the zone needs choosing again",
		async ({ values, says }) => {
			await seedRules({ rates: [] });
			const screen = await openNewRateScreen("standard");
			// With the zone still there, the refusal names only the field at fault.
			const intact = await submitForm(screen, "tax:create-rate", {
				...values,
				zoneId: "eu",
				appliesToShipping: false,
			});
			expect(String(bannerOf(intact)?.description)).toMatch(says);
			expect(String(bannerOf(intact)?.description)).not.toMatch(/zone/i);
			expect(await shippingRules.deleteZone("eu")).toEqual({ ok: true });
			const refused = await submitForm(intact, "tax:create-rate", {
				...values,
				zoneId: "eu",
				appliesToShipping: false,
			});
			assertBlockContract(refused, { screen: "tax", level: "list" });
			const description = String(bannerOf(refused)?.description);
			expect(description).toMatch(says);
			expect(description).toMatch(/zone you picked .*deleted/i);
			expect(description).toMatch(/choose a zone again/i);
			const zoneField = field(formFor(refused, "tax:create-rate"), "zoneId");
			expect(zoneField?.initial_value).toBe("choose a zone");
			expect(formInitialValues(refused, "tax:create-rate")).toMatchObject(values);
			for (const zone of await shippingRules.listZones()) {
				expect(await findRate(zone.id, values.id)).toBeUndefined();
			}
		},
	);

	test("#751: the last zone deleted before a percent refusal: the banner says no zones are left", async () => {
		await seedRules({ zones: [{ id: "eu", name: "Europe", regions: ["EU"] }], rates: [] });
		const screen = await openNewRateScreen("standard");
		expect(await shippingRules.deleteZone("eu")).toEqual({ ok: true });
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-eu-gone",
			zoneId: "eu",
			ratePercent: "nope",
			appliesToShipping: false,
		});
		assertBlockContract(refused, { screen: "tax", level: "list" });
		const description = String(bannerOf(refused)?.description);
		expect(description).toMatch(/rate must be a percent/i);
		expect(description).toMatch(/no shipping zones are left/i);
		expect(description).toMatch(/create a shipping zone/i);
		expect(description).not.toMatch(/choose a zone again/i);
		expect(formInitialValues(refused, "tax:create-rate")).toMatchObject({
			id: "std-eu-gone",
			ratePercent: "nope",
		});
	});

	test("INC-14: with no zones at all the create screen degrades to one honest line, never an empty select (F-6a)", async () => {
		await seedRules({ zones: [] });
		const screen = await openNewRateScreen("standard");
		expect(formFor(screen, "tax:create-rate")).toBeUndefined();
		expect(contextTexts(screen).some((t) => /create a shipping zone first/i.test(t))).toBe(true);
	});

	test("a rate row carries a per-row edit form (CAS) prefilled from the loaded rate — ids and watermark in the carrier, never a visible field (F-2/X-1)", async () => {
		await seedRules();
		const blocks = await openClass("standard");
		const row = sectionBlocks(blocks, "tax:rate:std-us");
		const form = formFor(row, "tax:save-rate")!;
		expect(fieldIds(form)).toEqual(["ratePercent", "appliesToShipping"]);
		expect(decodeCarrier(form.block_id as string)).toMatchObject({
			classId: "standard",
			rateId: "std-us",
			expectedRateBps: "725",
		});
		expect(field(form, "ratePercent")?.type).toBe("text_input"); // never number_input
		expect(field(form, "ratePercent")?.initial_value).toBe("7.25");
		expect(field(form, "appliesToShipping")?.type).toBe("toggle");
		expect(field(form, "appliesToShipping")?.initial_value).toBe(false); // F-6b/X-24: REQUIRED
	});

	test("save-rate applies the CAS edit (reading ids from the carrier) and reloads with a 'saved' notice", async () => {
		await seedRules();
		const row = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		const after = await submitForm(row, "tax:save-rate", {
			ratePercent: "8.25",
			appliesToShipping: true,
		});
		const banner = bannerOf(after);
		expect(banner?.variant).toBe("default");
		expect(String(banner?.title)).toContain("saved");
		// The EDIT LANDED, both fields of it — `appliesToShipping` is the required
		// full-replace key, so a save that dropped it would silently clear the flag.
		expect(await findRate("us", "std-us")).toMatchObject({
			rateBps: 825,
			appliesToShipping: true,
		});
	});

	test("a concurrent-edit conflict is caught via the carrier's own watermark — reloads the fresh rate with a re-apply warning, never a clobber", async () => {
		await seedRules();
		const opened = await openClass("standard");
		const row = sectionBlocks(opened, "tax:rate:std-us");
		const form = formFor(row, "tax:save-rate")!;
		// Move the record since THIS render loaded it (the carrier this form carries
		// still says 725) — someone else's edit lands in between, exactly the race
		// the watermark exists to catch (DA-2a). Written through the store's own CAS,
		// so the concurrent edit is as real as the one it is about to beat.
		await taxRules.updateRate(
			"std-us",
			{ rateBps: 900, appliesToShipping: false },
			{ rateBps: 725, appliesToShipping: false },
		);
		const after = await sandbox.invokeRoute("admin", {
			type: "form_submit",
			action_id: "tax:save-rate",
			// A DIFFERENT edit (9.50) from the stale form: submitting exactly what the
			// concurrent edit wrote would be an idempotent replay, and fine.
			values: { ratePercent: "9.50", appliesToShipping: false },
			block_id: form.block_id,
		});
		const blocks = blocksOf(after);
		const banner = bannerOf(blocks);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toMatch(/changed since you loaded it|reload/i);
		// The submitted edit was NOT applied — the concurrent 900 stands.
		expect((await findRate("us", "std-us"))?.rateBps).toBe(900);
		// The re-render shows the FRESH value, from a real reload — never the stale
		// 725 the carrier was minted against, and never a blind clobber either.
		expect(sectionHeading(blocks, "tax:rate:std-us")?.text).toBe(
			"9.00% — United States · std-us · goods only",
		);
	});

	test("delete-rate removes the rate and reloads with a 'deleted' notice; a repeat delete is an idempotent 'already deleted' notice, never an error", async () => {
		await seedRules();
		const first = await clickButton("tax:delete-rate", { classId: "standard", rateId: "std-us" });
		expect(await findRate("us", "std-us")).toBeUndefined();
		const firstBanner = bannerOf(first);
		expect(firstBanner?.variant).toBe("default");
		expect(String(firstBanner?.title)).toContain("deleted");
		expect(sectionHeading(first, "tax:rate:std-us")).toBeUndefined();

		const second = await clickButton("tax:delete-rate", { classId: "standard", rateId: "std-us" });
		const secondBanner = bannerOf(second);
		expect(secondBanner?.variant).toBe("default"); // idempotent no-op, never an error
		expect(String(secondBanner?.title)).toMatch(/already deleted/i);
	});

	// -- #744: a rate whose zone was deleted ----------------------------------

	/** `std-us` and `std-eu` as usual, plus `std-gone` on a zone that no longer
	 *  exists (deleted before #741 refused it). */
	async function seedOrphan(): Promise<void> {
		await seedRules({
			rates: [
				...DEFAULT_RATES,
				{
					id: "std-gone",
					taxClassId: "standard",
					zoneId: "gone",
					rateBps: 500,
					appliesToShipping: false,
				},
			],
		});
	}

	test("#744: a rate whose zone was deleted is listed under its class, last, flagged, with a level banner", async () => {
		await seedOrphan();
		const blocks = await openClass("standard");
		const rateIds = sectionIds(blocks).filter((id) => id.startsWith("tax:rate:"));
		// The existing zones keep their order (by zone id: eu, us); the orphan follows.
		expect(rateIds).toEqual(["tax:rate:std-eu", "tax:rate:std-us", "tax:rate:std-gone"]);
		expect(sectionHeading(blocks, "tax:rate:std-gone")?.text).toBe(
			'5.00% — "gone" (deleted zone) · std-gone · goods only',
		);
		const body = sectionBlocks(blocks, "tax:rate:std-gone");
		expect(
			body.some(
				(b) => b.type === "context" && /zone "gone" no longer exists/i.test(String(b.text)),
			),
		).toBe(true);
		expect(buttons(body).some((e) => e.action_id === "tax:delete-rate")).toBe(true);
		const banner = findBlocks(blocks, "banner").find((b) => /deleted zone/i.test(String(b.title)));
		expect(banner?.variant).toBe("alert");
		expect(String(banner?.description)).toMatch(/"std-gone"/);
	});

	test("#744: deleting that rate needs no zone recreated, and then the class deletes", async () => {
		await seedOrphan();
		const refused = await clickButton("tax:delete-class", { classId: "standard" });
		expect(bannerOf(refused)?.variant).toBe("error");
		const deleted = await clickButton("tax:delete-rate", {
			classId: "standard",
			rateId: "std-gone",
		});
		expect(bannerOf(deleted)?.variant).toBe("default");
		expect(sectionHeading(deleted, "tax:rate:std-gone")).toBeUndefined();
		expect(await taxRules.listRatesForClass("standard")).toHaveLength(2);
		await clickButton("tax:delete-rate", { classId: "standard", rateId: "std-us" });
		await clickButton("tax:delete-rate", { classId: "standard", rateId: "std-eu" });
		const gone = await clickButton("tax:delete-class", { classId: "standard" });
		expect(bannerOf(gone)?.variant).toBe("default");
		expect(await listClassIds()).not.toContain("standard");
		expect(await shippingRules.getZone("gone")).toBeNull();
	});

	test("#744: two rates on one deleted zone are not called duplicates — neither applies anywhere", async () => {
		await seedRules({
			rates: [
				...DEFAULT_RATES,
				{
					id: "gone-a",
					taxClassId: "standard",
					zoneId: "gone",
					rateBps: 500,
					appliesToShipping: false,
				},
			],
		});
		// A second rate for the same (class, zone), as a store from before the
		// one-per-slot rule can hold.
		await seedLegacyRate({
			id: "gone-b",
			taxClassId: "standard",
			zoneId: "gone",
			rateBps: 600,
			appliesToShipping: false,
		});
		const blocks = await openClass("standard");
		const titles = findBlocks(blocks, "banner").map((b) => String(b.title));
		expect(titles.some((t) => /duplicate/i.test(t))).toBe(false);
		expect(titles).toContain("Tax rates name a deleted zone");
	});

	test("#744: a class with no orphan shows no deleted-zone banner", async () => {
		await seedRules();
		const blocks = await openClass("standard");
		expect(findBlocks(blocks, "banner").some((b) => /deleted zone/i.test(String(b.title)))).toBe(
			false,
		);
	});

	test("back from the rates level returns to the tax classes list", async () => {
		await seedRules();
		const rates = await openClass("standard");
		const backButtonValue = buttons(rates).find((e) => e.action_id === "tax:back")?.value as
			| Record<string, string>
			| undefined;
		expect(backButtonValue).toBeDefined();
		const back = await clickButton("tax:back", backButtonValue);
		expect(back.some((b) => b.type === "header" && b.text === "Tax classes")).toBe(true);
	});

	test("25 rates for a class still render the per-row section branch (L-9)", async () => {
		await seedRules(ratesAcrossZones(25, (i) => ({ rateBps: 100 + i, appliesToShipping: false })));
		const blocks = await openClass("standard");
		expect(findBlock(blocks, "table")).toBeUndefined();
		expect(sectionIds(blocks).filter((id) => id.startsWith("tax:rate:")).length).toBe(25);
	});

	test("26 rates for a class fall back to the table + combobox drill-in branch (L-9), and Applies-to-shipping is plain text, never a badge (T-5/X-4)", async () => {
		await seedRules(
			ratesAcrossZones(26, (i) => ({ rateBps: 100 + i, appliesToShipping: i % 2 === 0 })),
		);
		const blocks = await openClass("standard");
		expect(sectionIds(blocks).filter((id) => id.startsWith("tax:rate:")).length).toBe(0);
		const table = findBlock(blocks, "table")!;
		expect(table).toBeDefined();
		expect((table.rows as unknown[]).length).toBe(26);
		const columns = table.columns as Array<{ key: string; format?: string }>;
		const appliesCol = columns.find((c) => c.key === "appliesToShipping");
		expect(appliesCol?.format).not.toBe("badge");
		const openForm = formFor(blocks, "tax:open")!;
		expect(field(openForm, "target")?.type).toBe("combobox");
	});

	test("opening a rate from the fallback combobox drill-in reaches its own detail leaf (§12.7 full path, depth 2)", async () => {
		await seedRules(ratesAcrossZones(26, (i) => ({ rateBps: 100 + i, appliesToShipping: false })));
		const blocks = await openClass("standard");
		const openForm = formFor(blocks, "tax:open")!;
		const picker = field(openForm, "target")!;
		const options = picker.options as Array<{ value: string; label: string }>;
		expect(options[0]).toEqual({ value: "none", label: "Choose a tax rate…" });
		// The picker options lead with the rate too — it is what the operator is
		// choosing between — and still never carry the id (M-7/X-22).
		expect(options.slice(1).every((o) => /^\d+\.\d{2}% · /.test(o.label))).toBe(true);
		expect(options.some((o) => o.label.includes("r5"))).toBe(false);
		const target = options.find((o) => o.label.endsWith("United States"))!.value;
		const after = await submitForm(blocks, "tax:open", { target });
		expect(
			after.some((b) => b.type === "header" && String(b.text).startsWith("Tax rate — r")),
		).toBe(true);
		const form = formFor(after, "tax:save-rate")!;
		expect(decodeCarrier(form.block_id as string)).toMatchObject({ classId: "standard" });
	});

	test("a rate's own detail leaf edits and deletes exactly like the section body, and its back button returns to the rates list", async () => {
		await seedRules(ratesAcrossZones(26, (i) => ({ rateBps: 100 + i, appliesToShipping: false })));
		const detail = await submitForm(await openClass("standard"), "tax:open", {
			target: encodePath(["standard", "r5"]),
		});
		expect(detail.some((b) => b.type === "header" && b.text === "Tax rate — r5")).toBe(true);
		const backValue = buttons(detail).find((e) => e.action_id === "tax:back")?.value;
		expect(backValue).toBeDefined();

		const saved = await submitForm(detail, "tax:save-rate", {
			ratePercent: "9.00",
			appliesToShipping: true,
		});
		expect(await findRate("z5", "r5")).toMatchObject({ rateBps: 900, appliesToShipping: true });
		expect(bannerOf(saved)?.variant).toBe("default");

		const deleted = await clickButton("tax:delete-rate", { classId: "standard", rateId: "r5" });
		expect(await findRate("z5", "r5")).toBeUndefined();
		expect(bannerOf(deleted)?.variant).toBe("default");

		const back = await clickButton("tax:back", backValue);
		expect(back.some((b) => b.type === "header" && b.text === "Tax rates — standard")).toBe(true);
	});

	test("a rate detail leaf for an id that no longer resolves renders notFound, never a blank page", async () => {
		await seedRules();
		// Driven as a bare block_action (matching a button/combobox click) rather
		// than through the section branch's row list, which offers no direct
		// per-rate "open" control of its own — the leaf is reachable at any row
		// count via a fully-encoded target path.
		const after = await clickButton("tax:open", { target: encodePath(["standard", "nope"]) });
		expect(after.some((b) => b.type === "header" && b.text === "Tax rate not found")).toBe(true);
		expect(bannerOf(after)?.variant).toBe("error");
	});
});

/** Every top-level banner's title. */
function bannerTitles(blocks: readonly LooseBlock[]): string[] {
	return blocks.filter((b) => b.type === "banner").map((b) => String(b.title));
}

describe("admin Tax console — tax options (PR 2a, ADR-0032)", () => {
	/** A whole, valid options block with tax on — what a save writes. */
	const TAX_ON = {
		enabled: true,
		pricesIncludeTax: false,
		basedOn: "shipping",
		baseAddress: null,
		shippingTaxClass: { kind: "inherit" },
		roundAtSubtotal: false,
		displayCart: "excl",
		totalsDisplay: "itemized",
	} as const;

	async function openOptions(): Promise<LooseBlock[]> {
		const list = await loadClasses();
		const button = createButton(list, "tax:show-options");
		expect(button, "no Tax options button").toBeDefined();
		return clickButton("tax:show-options", button!.value);
	}

	/** Every field's current value, as the untouched form would post it. */
	function untouched(blocks: readonly LooseBlock[]): Record<string, unknown> {
		return formInitialValues(blocks, "tax:save-options");
	}

	test("a store with rates and nothing saved shows today's behaviour: tax on, the legacy shipping class", async () => {
		await seedRules();
		const blocks = await openOptions();
		expect(blocks.some((b) => b.type === "header" && b.text === "Tax options")).toBe(true);
		const values = untouched(blocks);
		expect(values.enabled).toBe(true);
		expect(values.shippingTaxClass).toBe("legacy");
		expect(values.totalsDisplay).toBe("single");
		const options = field(formFor(blocks, "tax:save-options"), "shippingTaxClass")?.options as
			| Array<{ value: string }>
			| undefined;
		expect(options?.map((o) => o.value)).toEqual(["inherit", "legacy", "fixed:standard"]);
	});

	test("a new store shows WooCommerce's defaults: tax off, based on cart items — and no legacy option", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const values = untouched(blocks);
		expect(values).toMatchObject({
			enabled: false,
			pricesIncludeTax: "excl",
			basedOn: "shipping",
			shippingTaxClass: "inherit",
			roundAtSubtotal: false,
			displayCart: "excl",
			totalsDisplay: "itemized",
		});
		const options = field(formFor(blocks, "tax:save-options"), "shippingTaxClass")?.options as
			| Array<{ value: string }>
			| undefined;
		expect(options?.map((o) => o.value)).toEqual(["inherit", "fixed:standard"]);
	});

	test("saving writes the whole block to the store and returns to the registry with a notice", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const after = await submitForm(blocks, "tax:save-options", {
			...untouched(blocks),
			enabled: true,
			pricesIncludeTax: "incl",
			basedOn: "base",
			baseCountry: "gb",
			baseRegion: "",
			shippingTaxClass: "fixed:standard",
			roundAtSubtotal: true,
			displayCart: "incl",
			totalsDisplay: "single",
		});
		expect(bannerOf(after)?.title).toBe("Tax options saved");
		expect((await settingsStore.get()).tax).toEqual({
			enabled: true,
			pricesIncludeTax: true,
			basedOn: "base",
			baseAddress: { country: "GB", region: null },
			shippingTaxClass: { kind: "fixed", taxClassId: "standard" },
			roundAtSubtotal: true,
			displayCart: "incl",
			totalsDisplay: "single",
		});
	});

	test("#426: 'customer billing address' is offered, and saving it stores `billing`", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const options = field(formFor(blocks, "tax:save-options"), "basedOn")?.options as
			| Array<{ value: string; label: string }>
			| undefined;
		expect(options?.map((o) => o.value)).toEqual(["shipping", "billing", "base"]);
		// Review round 1: the merchant is told the location is the buyer's own word, and optional.
		const billing = options?.find((o) => o.value === "billing")?.label ?? "";
		expect(billing).toMatch(/declares/);
		expect(billing).toMatch(/optional/);
		await submitForm(blocks, "tax:save-options", {
			...untouched(blocks),
			enabled: true,
			basedOn: "billing",
			baseCountry: "GB",
			baseRegion: "",
		});
		expect((await settingsStore.get()).tax).toMatchObject({
			basedOn: "billing",
			baseAddress: { country: "GB", region: null },
		});
	});

	test("shop prices (#423): the form offers as entered / excluding / including, and starts at as entered", async () => {
		await seedRules();
		const blocks = await openOptions();
		expect(untouched(blocks).displayShop).toBe("entered");
		const options = field(formFor(blocks, "tax:save-options"), "displayShop")?.options as
			| Array<{ value: string }>
			| undefined;
		expect(options?.map((o) => o.value)).toEqual(["entered", "excl", "incl"]);
	});

	test("shop prices (#423): including tax is saved and shown again; as entered removes the option", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		await submitForm(blocks, "tax:save-options", {
			...untouched(blocks),
			enabled: true,
			baseCountry: "US",
			displayShop: "incl",
		});
		expect((await settingsStore.get()).tax?.displayShop).toBe("incl");

		const reopened = await openOptions();
		expect(untouched(reopened).displayShop).toBe("incl");
		await submitForm(reopened, "tax:save-options", {
			...untouched(reopened),
			displayShop: "entered",
		});
		const tax = (await settingsStore.get()).tax;
		expect(tax?.enabled).toBe(true);
		expect(tax !== undefined && "displayShop" in tax).toBe(false);
	});

	test("an invalid base address is refused on the options screen, with the typing kept — nothing is saved", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const after = await submitForm(blocks, "tax:save-options", {
			...untouched(blocks),
			baseCountry: "XX",
		});
		expect(bannerOf(after)?.title).toBe("Tax options not saved");
		expect(untouched(after).baseCountry).toBe("XX");
		expect((await settingsStore.get()).tax).toBeUndefined();
	});

	test("a save over options that changed since the form loaded is refused as stale — never a clobber", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		await settingsStore.update(
			{
				tax: {
					enabled: true,
					pricesIncludeTax: false,
					basedOn: "shipping",
					baseAddress: null,
					shippingTaxClass: { kind: "inherit" },
					roundAtSubtotal: false,
					displayCart: "excl",
					totalsDisplay: "itemized",
				},
			},
			idempotencyKey("peer-edit"),
		);
		const after = await submitForm(blocks, "tax:save-options", {
			...untouched(blocks),
			roundAtSubtotal: true,
		});
		expect(bannerOf(after)?.title).toMatch(/changed since you loaded/);
		expect((await settingsStore.get()).tax?.roundAtSubtotal).toBe(false);
		expect((await settingsStore.get()).tax?.enabled).toBe(true);
	});

	test("the first rate on a new store pins the new-store defaults: tax stays OFF, based on cart items", async () => {
		await seedRules({ rates: [] });
		const screen = await openNewRateScreen("standard");
		await submitForm(screen, "tax:create-rate", {
			id: "std-us",
			zoneId: "us",
			ratePercent: "10",
			appliesToShipping: true,
		});
		expect(await findRate("us", "std-us")).toBeDefined();
		expect((await settingsStore.get()).tax).toMatchObject({
			enabled: false,
			shippingTaxClass: { kind: "inherit" },
		});
	});

	test("deleting the last rate of an existing store pins the legacy options: tax stays ON", async () => {
		await seedRules({ rates: [DEFAULT_RATES[0] as RateFixture] });
		await clickButton("tax:delete-rate", { classId: "standard", rateId: "std-us" });
		expect(await findRate("us", "std-us")).toBeUndefined();
		expect((await settingsStore.get()).tax).toMatchObject({
			enabled: true,
			shippingTaxClass: { kind: "legacy" },
		});
	});

	test("deleting the class the options use as the fixed shipping tax class is refused, in words", async () => {
		// Review 2a B4: the options would otherwise point shipping tax at nothing.
		await seedRules({ classes: [...DEFAULT_CLASSES, { id: "ship", name: "Shipping" }] });
		await settingsStore.update(
			{ tax: { ...TAX_ON, shippingTaxClass: { kind: "fixed", taxClassId: "ship" } } },
			idempotencyKey("fixed-ship"),
		);
		const outcome = await clickButton("tax:delete-class", { classId: "ship" });
		const banner = bannerOf(outcome);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.description)).toMatch(/shipping tax class in Tax options/);
		expect(await listClassIds()).toContain("ship");
	});

	// Review 2a A m3: a store with rates but tax off charges nothing — say so.
	test("rates with tax off: the registry and the options screen both say tax is switched off", async () => {
		await seedRules();
		await settingsStore.update({ tax: { ...TAX_ON, enabled: false } }, idempotencyKey("off"));
		expect(bannerTitles(await loadClasses())).toContain("Tax is switched off");
		expect(bannerTitles(await openOptions())).toContain("Tax is switched off");
		const off = (await loadClasses()).find((b) => b.title === "Tax is switched off");
		expect(off?.variant).toBe("alert");
	});

	test("no banner when tax is on, or when there are no rates to charge", async () => {
		await seedRules();
		await settingsStore.update({ tax: TAX_ON }, idempotencyKey("on"));
		expect(bannerTitles(await loadClasses())).not.toContain("Tax is switched off");
		await seedRules({ rates: [] });
		await settingsStore.update({ tax: { ...TAX_ON, enabled: false } }, idempotencyKey("off"));
		expect(bannerTitles(await loadClasses())).not.toContain("Tax is switched off");
	});

	// Review 2a B5: "shop base address" with none set falls back to the shipping
	// address — the options screen says so instead of leaving it silent.
	test("based on the shop base address with none set: the options screen says what happens", async () => {
		await seedRules();
		await settingsStore.update(
			{ tax: { ...TAX_ON, basedOn: "base", baseAddress: null } },
			idempotencyKey("base-no-address"),
		);
		const note = /no base address is set .* customer's shipping address/;
		expect(contextTexts(await openOptions()).some((t) => note.test(t))).toBe(true);
		await settingsStore.update(
			{ tax: { ...TAX_ON, basedOn: "base", baseAddress: { country: "GB", region: null } } },
			idempotencyKey("base-with-address"),
		);
		expect(contextTexts(await openOptions()).some((t) => note.test(t))).toBe(false);
	});

	// #467: the billing-address rule falls back to the base address too.
	test("based on the billing address with no base address: the options screen warns", async () => {
		await seedRules();
		const note = /billing address, but no base address is set .* not taxed/;
		await settingsStore.update(
			{ tax: { ...TAX_ON, basedOn: "billing", baseAddress: null } },
			idempotencyKey("billing-no-address"),
		);
		expect(contextTexts(await openOptions()).some((t) => note.test(t))).toBe(true);
		// The same note tells the merchant the buyer's country is self-declared.
		expect(contextTexts(await openOptions()).join(" ")).toContain("Buyers can pick a 0% country.");
		await settingsStore.update(
			{ tax: { ...TAX_ON, basedOn: "billing", baseAddress: { country: "GB", region: null } } },
			idempotencyKey("billing-with-address"),
		);
		expect(contextTexts(await openOptions()).some((t) => note.test(t))).toBe(false);
		// With an address the note is only the 0% remark, still one line.
		expect(contextTexts(await openOptions()).join(" ")).toContain("can pick a country taxed at 0%");
		await settingsStore.update(
			{ tax: { ...TAX_ON, basedOn: "shipping", baseAddress: null } },
			idempotencyKey("shipping-no-address"),
		);
		expect(contextTexts(await openOptions()).join(" ")).not.toContain("taxed at 0%");
		expect(contextTexts(await openOptions()).some((t) => note.test(t))).toBe(false);
	});
});

describe("admin Tax console — assertBlockContract (§15 V-3)", () => {
	// Every H-marked §13 row this helper enforces, on every distinct render
	// shape this screen produces: both L-9 branches (sections at ≤25 rows,
	// table+combobox past it) on both list levels, both levels' zero-row empty
	// states, a filtered rates render, and the rate-detail leaf. `level: "list"`
	// throughout, including for the rate-detail leaf — Tax has no TABBED detail
	// screen (§4: "every level is a list"), and this leaf carries no `tab`/D-2
	// panel set of its own; it is a single-record page, not a §4-shaped detail
	// screen, so `checkX16`'s D-2 comparison (which has no entry for "tax" and
	// deliberately refuses `level:"detail"` for a screen absent from it) does
	// not apply. See the PR body's disclosure section.
	test("assertBlockContract holds on every rendered shape this screen produces", async () => {
		await seedRules();
		assertBlockContract(await loadClasses(), { screen: "tax", level: "list" });
		// ADR-0032: the Tax options drill-in, fresh and after a refusal.
		const options = await clickButton("tax:show-options", undefined);
		assertBlockContract(options, { screen: "tax", level: "list" });
		assertBlockContract(
			await submitForm(options, "tax:save-options", {
				...formInitialValues(options, "tax:save-options"),
				baseCountry: "XX",
			}),
			{ screen: "tax", level: "list" },
		);
		assertBlockContract(await openClass("standard"), { screen: "tax", level: "list" });
		const filtered = await submitForm(await openClass("standard"), "tax:apply-filter", {
			zoneId: "us",
		});
		assertBlockContract(filtered, { screen: "tax", level: "list" });
		assertBlockContract(
			await clickButton("tax:open", { target: encodePath(["standard", "std-us"]) }),
			{ screen: "tax", level: "list" },
		);
		// INC-14's four new list-level renders: each create screen, and each
		// after a refusal (a banner plus a form full of prefilled values).
		const classScreen = await openNewClassScreen();
		assertBlockContract(classScreen, { screen: "tax", level: "list" });
		assertBlockContract(await submitForm(classScreen, "tax:create-class", { id: "", name: "x" }), {
			screen: "tax",
			level: "list",
		});
		const rateScreen = await openNewRateScreen("standard");
		assertBlockContract(rateScreen, { screen: "tax", level: "list" });
		assertBlockContract(
			await submitForm(rateScreen, "tax:create-rate", {
				id: "r",
				zoneId: "us",
				ratePercent: "nope",
				appliesToShipping: true,
			}),
			{ screen: "tax", level: "list" },
		);

		// The fixture is re-seeded rather than the sandbox rebooted: the isolate
		// holds no state, so a case's shape comes entirely from what the store says.
		await seedRules({ classes: [], rates: [] });
		assertBlockContract(await loadClasses(), { screen: "tax", level: "list" });

		await seedRules({ classes: [...DEFAULT_CLASSES, { id: "zero", name: "Zero-rated" }] });
		assertBlockContract(await openClass("zero"), { screen: "tax", level: "list" });

		const spread = ratesAcrossZones(26, (i) => ({
			rateBps: 100 + i,
			appliesToShipping: i % 2 === 0,
		}));
		await seedRules({
			classes: Array.from({ length: 26 }, (_, i) => ({ id: `c${i}`, name: `Class ${i}` })),
			zones: spread.zones,
			rates: spread.rates?.map((r) => ({ ...r, taxClassId: "c0" })),
		});
		assertBlockContract(await loadClasses(), { screen: "tax", level: "list" });
		assertBlockContract(await openClass("c0"), { screen: "tax", level: "list" });
	}, 120_000);
});

// -- one rate per (class, zone) ------------------------------------------------

/**
 * Write a rate the way a store did BEFORE it refused a second rate per (class,
 * zone): the claim plus the embed, straight into the documents, with no check.
 * Such duplicates can still be in a merchant's store, so the console must show
 * them honestly and let the merchant clean them up.
 */
async function seedLegacyRate(rate: RateFixture): Promise<void> {
	const classes = collectionOf<TaxClassDoc>(storage, TAX_CLASSES_COLLECTION);
	const owners = collectionOf<TaxRateOwnerDoc>(storage, TAX_RATE_OWNERS_COLLECTION);
	const held = await classes.get(rate.taxClassId);
	await classes.put(rate.taxClassId, {
		taxClassId: rate.taxClassId,
		name: held?.name ?? null,
		rates: {
			...held?.rates,
			[rate.id]: {
				rateId: rate.id,
				zoneId: rate.zoneId,
				rateBps: rate.rateBps,
				appliesToShipping: rate.appliesToShipping,
			},
		},
	});
	await owners.put(rate.id, {
		rateId: rate.id,
		taxClassId: rate.taxClassId,
		claimedAt: "2026-07-10T00:00:00.000Z",
	});
}

/** What the CHECKOUT charges a standard-class line in `zoneId`: the built-in
 *  calculator over the same store the console reads. */
async function checkoutRateBps(zoneId: string): Promise<number | undefined> {
	const usd = toCurrency("USD");
	const answer = await createRateTableCalculator(taxRules).calculate({
		purpose: "quote",
		currency: usd,
		pricesIncludeTax: false,
		lines: [
			{
				lineId: "l1",
				quantity: 1,
				unitPriceCents: cents(10_000),
				amountCents: cents(10_000),
				taxClassId: "standard",
				taxStatus: "taxable",
				requiresShipping: true,
			},
		],
		shipping: null,
		origin: null,
		destination: null,
		zoneId,
	});
	return answer.ok ? answer.lines[0]?.rateBps : undefined;
}

describe("admin Tax console — one rate per (class, zone) (workerd sandbox)", () => {
	test("a second rate for a zone the class already covers is refused, naming the existing rate — nothing is written", async () => {
		await seedRules();
		const screen = await openNewRateScreen("standard");
		const refused = await submitForm(screen, "tax:create-rate", {
			id: "std-us-2",
			zoneId: "us",
			ratePercent: "9",
			appliesToShipping: true,
		});
		const banner = bannerOf(refused);
		expect(banner?.variant).toBe("error");
		expect(String(banner?.title)).toBe("Tax rate not created");
		expect(String(banner?.description)).toBe(
			'Class "standard" already has a rate for "United States": "std-us" (7.25%). A class can have one rate per zone — edit "std-us" instead, or delete it first.',
		);
		// The typing is kept, and the store holds exactly what it held.
		expect(formInitialValues(refused, "tax:create-rate")).toMatchObject({
			id: "std-us-2",
			zoneId: "us",
			ratePercent: "9",
		});
		expect((await taxRules.listRatesForZone("us")).map((r) => r.id)).toEqual(["std-us"]);
		// The refused id was not kept: it is free for a zone the class does not cover.
		await shippingRules.createZone({ id: "jp", name: "Japan", regions: ["JP"] });
		const ok = await submitForm(await openNewRateScreen("standard"), "tax:create-rate", {
			id: "std-us-2",
			zoneId: "jp",
			ratePercent: "10",
			appliesToShipping: false,
		});
		expect(bannerOf(ok)?.variant).toBe("default");
		expect(await findRate("jp", "std-us-2")).toMatchObject({ rateBps: 1000 });
	});

	test("stored duplicates are flagged — 'only X applies' — and X is exactly the rate checkout charges", async () => {
		await seedRules();
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		const blocks = await openClass("standard");
		// The greatest id applies: "std-us-b" > "std-us".
		expect(await checkoutRateBps("us")).toBe(900);
		const banner = bannerOf(blocks);
		expect(banner?.variant).toBe("alert");
		expect(String(banner?.title)).toBe("Duplicate tax rate");
		expect(String(banner?.description)).toContain(
			'"std-us" duplicates "std-us-b" for United States — only "std-us-b" applies.',
		);
		// The label flags it (inside the label budget); the body says which applies.
		expect(String(sectionHeading(blocks, "tax:rate:std-us")?.text)).toContain(
			"duplicate — ignored",
		);
		expect(contextTexts(sectionBlocks(blocks, "tax:rate:std-us"))).toContain(
			"Duplicate: only std-us-b applies to United States. Delete the one you don't want.",
		);
		expect(contextTexts(sectionBlocks(blocks, "tax:rate:std-us-b"))).toContain(
			"Applies to United States. Duplicate std-us is ignored. Deleting this makes std-us apply: 7.25%, shipping no.",
		);
		// The rest of the class is not flagged.
		expect(String(sectionHeading(blocks, "tax:rate:std-eu")?.text)).not.toContain("duplicate");
		assertBlockContract(blocks, { screen: "tax", level: "list" });
	});

	test("a duplicate is never a trap: the ignored one edits, deleting the applied one hands over the zone, and the flags clear", async () => {
		await seedRules();
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		// Editing the IGNORED duplicate is allowed (it is not blocked as a duplicate).
		const row = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		const saved = await submitForm(row, "tax:save-rate", {
			ratePercent: "8",
			appliesToShipping: false,
		});
		expect(bannerOf(saved)?.variant).toBe("default");
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 800 });
		expect(await checkoutRateBps("us")).toBe(900);

		// Deleting the applied one leaves one rate, unflagged, and checkout follows.
		const deleted = await clickButton("tax:delete-rate", {
			classId: "standard",
			rateId: "std-us-b",
		});
		expect(bannerOf(deleted)?.variant).toBe("default");
		expect(await checkoutRateBps("us")).toBe(800);
		const after = await openClass("standard");
		expect(bannerOf(after)).toBeUndefined();
		expect(String(sectionHeading(after, "tax:rate:std-us")?.text)).not.toContain("duplicate");
	});

	test("a duplicate's own detail leaf says which rate applies", async () => {
		await seedRules();
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		const detail = await clickButton("tax:open", {
			target: encodePath(["standard", "std-us"]),
		});
		expect(detail.some((b) => b.type === "header" && b.text === "Tax rate — std-us")).toBe(true);
		expect(contextTexts(detail).some((t) => t.startsWith("Duplicate: only std-us-b applies"))).toBe(
			true,
		);
		assertBlockContract(detail, { screen: "tax", level: "list" });
	});

	test("an ignored duplicate keeps an editable toggle that says when it applies; an untouched save keeps the flag, a moved one changes it", async () => {
		// The IGNORED rate ("std-us") is the shipping-flagged one.
		await seedRules({
			rates: [
				{
					id: "std-us",
					taxClassId: "standard",
					zoneId: "us",
					rateBps: 725,
					appliesToShipping: true,
				},
			],
		});
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		const blocks = await openClass("standard");
		const ignoredForm = formFor(sectionBlocks(blocks, "tax:rate:std-us"), "tax:save-rate");
		const toggle = field(ignoredForm, "appliesToShipping");
		expect(toggle?.label).toBe(
			"Applies to shipping — counts toward shipping tax even while this duplicate is ignored",
		);
		expect(toggle?.initial_value).toBe(true);
		// The rate that applies keeps its toggle, showing its own (off) flag.
		const appliedForm = formFor(sectionBlocks(blocks, "tax:rate:std-us-b"), "tax:save-rate");
		expect(field(appliedForm, "appliesToShipping")?.initial_value).toBe(false);

		const row = sectionBlocks(blocks, "tax:rate:std-us");
		// Untouched toggle (the form posts its shown value): only the rate changes.
		const saved = await submitForm(row, "tax:save-rate", {
			ratePercent: "8",
			appliesToShipping: true,
		});
		expect(bannerOf(saved)?.variant).toBe("default");
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 800, appliesToShipping: true });
		// Still ignored at checkout: shipping is not taxed by it.
		expect(await checkoutRateBps("us")).toBe(900);
		// Moving the toggle fixes the survivor before the other rate is deleted.
		const fresh = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		await submitForm(fresh, "tax:save-rate", { ratePercent: "8", appliesToShipping: false });
		expect(await findRate("us", "std-us")).toMatchObject({
			rateBps: 800,
			appliesToShipping: false,
		});
	});

	test("a stale tab can never turn an ignored duplicate's shipping tax back on", async () => {
		await seedRules({
			rates: [
				{
					id: "std-us",
					taxClassId: "standard",
					zoneId: "us",
					rateBps: 725,
					appliesToShipping: true,
				},
			],
		});
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		// Tab 1 renders the ignored row while its stored flag is ON …
		const stale = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		// … tab 2 then turns it OFF.
		expect(
			await taxRules.updateRate(
				"std-us",
				{ rateBps: 725, appliesToShipping: false },
				{ rateBps: 725, appliesToShipping: true },
			),
		).toMatchObject({ ok: true });
		// Tab 1 saves a rate edit with its toggle untouched (still showing ON): it is
		// told to reload, and nothing it sent is applied.
		const saved = await submitForm(stale, "tax:save-rate", {
			ratePercent: "7.5",
			appliesToShipping: true,
		});
		expect(String(bannerOf(saved)?.title)).toMatch(/changed since you loaded it/);
		expect(await findRate("us", "std-us")).toMatchObject({
			rateBps: 725,
			appliesToShipping: false,
		});
	});

	test("a save from a form rendered before the flag watermark existed re-lists, never a false 'stale' or a write", async () => {
		await seedRules();
		// The pre-deploy carrier: the rate watermark only, no `expectedAppliesToShipping`.
		const oldBlockId = encodeCarrier("tax:rate-save", {
			classId: "standard",
			rateId: "std-us",
			expectedRateBps: "725",
		});
		const after = blocksOf(
			await sandbox.invokeRoute("admin", {
				type: "form_submit",
				action_id: "tax:save-rate",
				values: { ratePercent: "8", appliesToShipping: true },
				block_id: oldBlockId,
			}),
		);
		expect(bannerOf(after)).toBeUndefined();
		expect(await findRate("us", "std-us")).toMatchObject({
			rateBps: 725,
			appliesToShipping: false,
		});
	});

	test("a double-submitted flag-only change says 'Rate saved' both times", async () => {
		await seedRules();
		const form = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		const values = { ratePercent: "7.25", appliesToShipping: true };
		expect(bannerOf(await submitForm(form, "tax:save-rate", values))?.title).toBe("Rate saved");
		expect(bannerOf(await submitForm(form, "tax:save-rate", values))?.title).toBe("Rate saved");
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 725, appliesToShipping: true });
	});

	test("a flag-only conflict on an ordinary rate is a reload, never a silent revert or a false 'saved'", async () => {
		await seedRules();
		// Tab 1 loads std-us (7.25%, goods only) …
		const stale = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		// … tab 2 turns shipping ON without touching the rate.
		const other = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		await submitForm(other, "tax:save-rate", { ratePercent: "7.25", appliesToShipping: true });
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 725, appliesToShipping: true });
		// Tab 1 edits the rate, its toggle still showing OFF.
		const saved = await submitForm(stale, "tax:save-rate", {
			ratePercent: "8",
			appliesToShipping: false,
		});
		expect(bannerOf(saved)?.variant).toBe("error");
		expect(String(bannerOf(saved)?.title)).toMatch(/changed since you loaded it/);
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 725, appliesToShipping: true });
	});

	test("the applying rate says who takes over if it is deleted — in its body, its delete confirm and its detail leaf", async () => {
		await seedRules({
			rates: [
				{
					id: "std-us",
					taxClassId: "standard",
					zoneId: "us",
					rateBps: 725,
					appliesToShipping: true,
				},
			],
		});
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		const takeover = "Deleting this makes std-us apply: 7.25%, shipping yes.";
		const body = sectionBlocks(await openClass("standard"), "tax:rate:std-us-b");
		expect(contextTexts(body).some((t) => t.includes(takeover))).toBe(true);
		const del = buttons(body).find((b) => b.action_id === "tax:delete-rate");
		expect(String(confirmOf(del).text)).toContain(takeover);
		const detail = await clickButton("tax:open", { target: encodePath(["standard", "std-us-b"]) });
		expect(contextTexts(detail).some((t) => t.includes(takeover))).toBe(true);
		// The ignored row's detail leaf: the same labelled toggle, and the duplicate
		// message ONCE (no list banner on top of its own note).
		const ignoredDetail = await clickButton("tax:open", {
			target: encodePath(["standard", "std-us"]),
		});
		expect(field(formFor(ignoredDetail, "tax:save-rate"), "appliesToShipping")?.label).toBe(
			"Applies to shipping — counts toward shipping tax even while this duplicate is ignored",
		);
		expect(bannerOf(ignoredDetail)).toBeUndefined();
		expect(
			contextTexts(ignoredDetail).filter((t) => t.startsWith("Duplicate: only std-us-b applies")),
		).toHaveLength(1);
		assertBlockContract(detail, { screen: "tax", level: "list" });
		assertBlockContract(ignoredDetail, { screen: "tax", level: "list" });
	});

	// Issue #447: only the "legacy" shipping tax class reads an ignored duplicate's
	// shipping flag; "fixed" and "inherit" read the applied rate's alone, so there
	// the admin must say the ignored rate taxes nothing.
	async function useShippingTaxClass(
		shippingTaxClass: { kind: "inherit" } | { kind: "fixed"; taxClassId: string },
	): Promise<void> {
		await settingsStore.update(
			{
				tax: {
					enabled: true,
					pricesIncludeTax: false,
					basedOn: "shipping",
					baseAddress: null,
					shippingTaxClass,
					roundAtSubtotal: false,
					displayCart: "excl",
					totalsDisplay: "itemized",
				},
			},
			idempotencyKey(`shipping-class-${shippingTaxClass.kind}`),
		);
	}

	test("under 'based on cart items', an ignored duplicate is shown as taxing nothing — shipping included", async () => {
		await seedRules({
			rates: [
				{
					id: "std-us",
					taxClassId: "standard",
					zoneId: "us",
					rateBps: 725,
					appliesToShipping: true,
				},
			],
		});
		await seedLegacyRate({
			id: "std-us-b",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 900,
			appliesToShipping: false,
		});
		await useShippingTaxClass({ kind: "inherit" });
		const blocks = await openClass("standard");
		const body = sectionBlocks(blocks, "tax:rate:std-us");
		expect(contextTexts(body)).toContain(
			"Duplicate: only std-us-b applies to United States, so this rate taxes nothing (goods or shipping). Delete the one you don't want.",
		);
		// The deletion warning is the legacy rule's alone: here the flag counts for nothing.
		expect(contextTexts(body).join(" ")).not.toContain("deleting it can change shipping tax");
		expect(field(formFor(body, "tax:save-rate"), "appliesToShipping")?.label).toBe(
			"Applies to shipping — only if this rate becomes the active one",
		);
		const detail = await clickButton("tax:open", {
			target: encodePath(["standard", "std-us"]),
		});
		expect(field(formFor(detail, "tax:save-rate"), "appliesToShipping")?.label).toBe(
			"Applies to shipping — only if this rate becomes the active one",
		);
		assertBlockContract(blocks, { screen: "tax", level: "list" });
		assertBlockContract(detail, { screen: "tax", level: "list" });
	});

	test("under a fixed shipping tax class, the table view shows an ignored duplicate's shipping flag as not applied", async () => {
		const spread = ratesAcrossZones(26, () => ({ rateBps: 1000, appliesToShipping: false }));
		await seedRules(spread);
		await seedLegacyRate({
			id: "a-old",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 500,
			appliesToShipping: true,
		});
		await useShippingTaxClass({ kind: "fixed", taxClassId: "standard" });
		const blocks = await openClass("standard");
		const row = tableRows(blocks).find((r) => r.id === "a-old");
		expect(row?.appliesToShipping).toBe("yes (not applied — duplicate ignored)");
	});

	test("the table view (past 25 rates) shows an ignored duplicate's shipping flag as still counting (legacy shipping tax class)", async () => {
		const spread = ratesAcrossZones(26, () => ({ rateBps: 1000, appliesToShipping: false }));
		await seedRules(spread);
		// r0 sits in "us"; add an ignored duplicate of it with shipping ON (its id sorts
		// below "r0", so r0 keeps applying).
		await seedLegacyRate({
			id: "a-old",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 500,
			appliesToShipping: true,
		});
		const blocks = await openClass("standard");
		const row = tableRows(blocks).find((r) => r.id === "a-old");
		expect(row?.appliesToShipping).toBe("yes (duplicate — can still tax shipping)");
		expect(String(row?.rate)).toContain("duplicate: only r0 applies");
	});
});

// -- #425: rates finer than a basis point (8.875%) ------------------------------

/** The standard-class line the CHECKOUT's built-in calculator answers for `amount`
 *  in `zoneId`, over the same store the console writes. */
async function checkoutLine(zoneId: string, amount: number) {
	const answer = await createRateTableCalculator(taxRules).calculate({
		purpose: "order",
		currency: toCurrency("USD"),
		pricesIncludeTax: false,
		lines: [
			{
				lineId: "l1",
				quantity: 1,
				unitPriceCents: cents(amount),
				amountCents: cents(amount),
				taxClassId: "standard",
				taxStatus: "taxable",
				requiresShipping: true,
			},
		],
		shipping: null,
		origin: null,
		destination: null,
		zoneId,
	});
	return answer.ok ? answer.lines[0] : undefined;
}

describe("admin Tax console — 8.875% end to end (#425, workerd sandbox)", () => {
	test("an 8.875% rate typed in the console is stored exactly, shown as 8.875%, and charged exactly at checkout", async () => {
		await seedRules({ rates: DEFAULT_RATES.filter((r) => r.zoneId !== "us") });
		const after = await submitForm(await openNewRateScreen("standard"), "tax:create-rate", {
			id: "nyc",
			zoneId: "us",
			ratePercent: "8.875",
			appliesToShipping: false,
		});
		expect(bannerOf(after)?.variant).toBe("default");
		expect(await findRate("us", "nyc")).toEqual({
			id: "nyc",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 888,
			ratePpm: 88_750,
			appliesToShipping: false,
		});
		// The console shows the exact rate, in the label and in the edit form.
		const opened = await openClass("standard");
		const row = sectionBlocks(opened, "tax:rate:nyc");
		expect(String(sectionHeading(opened, "tax:rate:nyc")?.text)).toMatch(
			/^8\.875% — United States/,
		);
		expect(field(formFor(row, "tax:save-rate"), "ratePercent")?.initial_value).toBe("8.875");
		// $1,000.00 at 8.875% is $88.75 (8.88% would charge $88.80).
		expect(await checkoutLine("us", 100_000)).toMatchObject({
			rateBps: 888,
			ratePpm: 88_750,
			taxCents: 8875,
		});
	});

	test("saving 8.875% over a whole-bps rate, then editing it again from its own form, compares the EXACT rate", async () => {
		await seedRules();
		const row = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		const saved = await submitForm(row, "tax:save-rate", {
			ratePercent: "8.875",
			appliesToShipping: false,
		});
		expect(bannerOf(saved)?.title).toBe("Rate saved");
		expect(await findRate("us", "std-us")).toMatchObject({ rateBps: 888, ratePpm: 88_750 });
		// The fine rate's own form carries the exact watermark, so its edit is not stale.
		const fine = sectionBlocks(await openClass("standard"), "tax:rate:std-us");
		const again = await submitForm(fine, "tax:save-rate", {
			ratePercent: "4.5",
			appliesToShipping: false,
		});
		expect(bannerOf(again)?.title).toBe("Rate saved");
		const back = await findRate("us", "std-us");
		expect(back).toMatchObject({ rateBps: 450 });
		expect(back).not.toHaveProperty("ratePpm");
		expect(await checkoutLine("us", 100_000)).toMatchObject({ taxCents: 4500 });
	});

	test("a duplicate refusal names the existing rate's exact percent", async () => {
		await seedRules({ rates: [] });
		await taxRules.createRate({
			id: "nyc",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 888,
			ratePpm: 88_750,
			appliesToShipping: false,
		});
		const refused = await submitForm(await openNewRateScreen("standard"), "tax:create-rate", {
			id: "nyc-2",
			zoneId: "us",
			ratePercent: "9",
			appliesToShipping: false,
		});
		expect(String(bannerOf(refused)?.description)).toContain('"nyc" (8.875%)');
	});

	test("more than four decimal places is refused at the plugin boundary — nothing is written", async () => {
		await seedRules();
		const after = await submitForm(await openNewRateScreen("standard"), "tax:create-rate", {
			id: "bad",
			zoneId: "us",
			ratePercent: "8.87501",
			appliesToShipping: false,
		});
		expect(bannerOf(after)?.variant).toBe("error");
		expect(String(bannerOf(after)?.description)).toMatch(/four decimal places/);
		expect(await findRate("us", "bad")).toBeUndefined();
	});

	test("a rate stored before #425 (whole basis points, no ratePpm) reads, shows and charges exactly as before — and a read writes nothing", async () => {
		await seedRules({ rates: [] });
		await seedLegacyRate({
			id: "std-us",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 725,
			appliesToShipping: false,
		});
		const classes = collectionOf<TaxClassDoc>(storage, TAX_CLASSES_COLLECTION);
		const before = JSON.stringify(await classes.get("standard"));
		const opened = await openClass("standard");
		const row = sectionBlocks(opened, "tax:rate:std-us");
		expect(String(sectionHeading(opened, "tax:rate:std-us")?.text)).toMatch(
			/^7\.25% — United States/,
		);
		expect(field(formFor(row, "tax:save-rate"), "ratePercent")?.initial_value).toBe("7.25");
		expect(await findRate("us", "std-us")).toEqual({
			id: "std-us",
			taxClassId: "standard",
			zoneId: "us",
			rateBps: 725,
			appliesToShipping: false,
		});
		expect(await checkoutLine("us", 100_000)).toEqual({
			lineId: "l1",
			rateBps: 725,
			label: "Standard",
			taxCents: 7250,
		});
		expect(JSON.stringify(await classes.get("standard"))).toBe(before);
	});
});

describe("admin Tax console — long names keep section headings inside the 60-char budget (X-11)", () => {
	const LONG = "Reduced rate for essential household goods and certain printed publications";

	test("a class with a very long name: heading <= 60, full name still on the screen", async () => {
		await seedRules({ classes: [{ id: "essential", name: LONG }], rates: [] });
		const blocks = await loadClasses();
		const heading = sectionHeading(blocks, "tax:class:essential");
		expect(String(heading?.text).length).toBeLessThanOrEqual(60);
		const body = sectionBlocks(blocks, "tax:class:essential");
		expect(contextTexts(body).some((t) => t.includes(LONG))).toBe(true);
		assertBlockContract(blocks, { screen: "tax", level: "list" });
	});

	test("a rate in a very long zone name: heading <= 60 and keeps the rate id, full zone in a context line", async () => {
		await seedRules({
			zones: [{ id: "far", name: LONG, regions: ["US"] }],
			rates: [
				{
					id: "far-std",
					taxClassId: "standard",
					zoneId: "far",
					rateBps: 725,
					appliesToShipping: false,
				},
			],
		});
		const blocks = await openClass("standard");
		const heading = sectionHeading(blocks, "tax:rate:far-std");
		expect(String(heading?.text).length).toBeLessThanOrEqual(60);
		expect(String(heading?.text)).toContain("far-std");
		expect(String(heading?.text).startsWith("7.25% — ")).toBe(true);
		const body = sectionBlocks(blocks, "tax:rate:far-std");
		expect(contextTexts(body).some((t) => t.includes(LONG))).toBe(true);
	});
});

// Characterization pins (refactor: admin operations, MCP). The exact notice the
// Tax options save renders for each outcome of `updateTaxSettings`, whose
// decision half moves into `admin/operations/tax.ts`. Written against the code
// BEFORE the move, so the move cannot reword a notice.
describe("admin Tax console — pinned tax options outcomes (admin operations)", () => {
	async function openOptions(): Promise<LooseBlock[]> {
		const button = createButton(await loadClasses(), "tax:show-options");
		expect(button, "no Tax options button").toBeDefined();
		return clickButton("tax:show-options", button!.value);
	}

	test("save happy: 'Tax options saved', and the block is stored", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const after = await submitForm(blocks, "tax:save-options", {
			...formInitialValues(blocks, "tax:save-options"),
			enabled: true,
			roundAtSubtotal: true,
		});
		expect(bannerOf(after)).toMatchObject({
			variant: "default",
			title: "Tax options saved",
			description:
				"New quotes and orders use these options. Orders already placed keep the tax they were charged.",
		});
		expect((await settingsStore.get()).tax).toMatchObject({ enabled: true, roundAtSubtotal: true });
	});

	test("save: an invalid base address is 'Tax options not saved' with the address copy", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const after = await submitForm(blocks, "tax:save-options", {
			...formInitialValues(blocks, "tax:save-options"),
			baseCountry: "XX",
		});
		expect(bannerOf(after)).toMatchObject({
			variant: "error",
			title: "Tax options not saved",
			description:
				"The shop address needs a two-letter country code (like GB or US) and, if given, a region code of that country (like NY).",
		});
		expect((await settingsStore.get()).tax).toBeUndefined();
	});

	test("save: a fixed shipping class that does not exist is the generic invalid copy", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		const after = await submitForm(blocks, "tax:save-options", {
			...formInitialValues(blocks, "tax:save-options"),
			shippingTaxClass: "fixed:nope",
		});
		expect(bannerOf(after)).toMatchObject({
			variant: "error",
			title: "Tax options not saved",
			description: "One of the options is not valid — check it and save again.",
		});
		expect((await settingsStore.get()).tax).toBeUndefined();
	});

	test("save: options changed since the form loaded are the stale copy; nothing is overwritten", async () => {
		await seedRules({ rates: [] });
		const blocks = await openOptions();
		await settingsStore.update(
			{
				tax: {
					enabled: true,
					pricesIncludeTax: false,
					basedOn: "shipping",
					baseAddress: null,
					shippingTaxClass: { kind: "inherit" },
					roundAtSubtotal: false,
					displayCart: "excl",
					totalsDisplay: "itemized",
				},
			},
			idempotencyKey("pin-peer-edit"),
		);
		const after = await submitForm(blocks, "tax:save-options", {
			...formInitialValues(blocks, "tax:save-options"),
			roundAtSubtotal: true,
		});
		expect(bannerOf(after)).toMatchObject({
			variant: "error",
			title: "Tax options changed since you loaded them — reload",
			description:
				"Your change was NOT applied — the current options are shown below. Re-apply your change and save again.",
		});
		expect((await settingsStore.get()).tax?.roundAtSubtotal).toBe(false);
	});
});
