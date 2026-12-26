/**
 * @vitest-environment happy-dom
 *
 * The product editor's Pricing & stock cards, mounted (ADR-0014, amendment
 * 2026-10-01). The decisions are proven in `pricing-model.test.ts`; this proves
 * the wiring: what is read, what is sent, and what the merchant sees after.
 */
import fc from "fast-check";
import * as React from "react";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createPlugin } from "../src/index.js";
import { fire, mount, type Mounted } from "./dom.js";

const apiFetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

vi.mock("emdash/plugin-utils", async (importOriginal) => {
	const actual = await importOriginal<typeof import("emdash/plugin-utils")>();
	return { ...actual, apiFetch };
});

const { PricingStockEditor, PricingStockField, productIdFromPath } =
	await import("../src/products/pricing-cards.js");
const admin = await import("../src/admin.js");
type ProductRecord = import("../src/console-api.js").ProductRecord;

const BASE: ProductRecord = {
	productId: "p_tee",
	sku: "OTTA-TEE",
	title: "Otta Tee",
	priceCents: 3200,
	currency: "USD",
	taxClass: null,
	compareAtCents: 4000,
	compareAtCurrency: "USD",
	unitCostCents: 1250,
	unitCostCurrency: "USD",
	inventoryPolicy: "deny",
	weightGrams: 200,
	lengthMm: null,
	widthMm: null,
	heightMm: null,
	productKind: "physical",
	active: true,
	deletedAt: null,
	onHand: 24,
	createdAt: "2026-09-01T09:00:00.000Z",
	updatedAt: "2026-09-30T10:00:00.000Z",
};

function json(data: unknown): Response {
	return new Response(JSON.stringify({ data }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

function detail(over: Partial<ProductRecord> = {}): Response {
	return json({
		ok: true,
		product: { ...BASE, ...over },
		taxClasses: [{ id: "standard", name: "Standard" }],
		threshold: 5,
		vocabulary: { statuses: [], kinds: [], any: "any", pageLimit: 25 },
	});
}

/** Every request the panel sent, parsed. */
function sent(): Array<Record<string, unknown>> {
	return apiFetch.mock.calls.map(
		([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>,
	);
}

function writes(): Array<Record<string, unknown>> {
	return sent().filter((body) => body["type"] === "otta_console_act");
}

let mounted: Mounted | null = null;

async function flush(): Promise<void> {
	// Reads arrive through promise chains a single `act` does not outlive.
	for (let i = 0; i < 4; i++) {
		await mounted?.rerender(panel());
	}
}

function panel(): React.ReactElement {
	return <PricingStockEditor productId="p_tee" />;
}

async function mountPanel(): Promise<HTMLElement> {
	mounted = await mount(panel());
	await flush();
	return mounted.container;
}

async function type(field: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
	const proto = field instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
	await React.act(async () => {
		Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(field, value);
		field.dispatchEvent(
			new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
		);
	});
}

function input(container: HTMLElement, label: string): HTMLInputElement {
	for (const el of container.querySelectorAll("label")) {
		if (el.textContent?.startsWith(label) === true) {
			const target = container.querySelector(`#${CSS.escape(el.htmlFor)}`);
			if (target !== null) return target as HTMLInputElement;
		}
	}
	throw new Error(`no field labelled ${label}`);
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
	for (const el of container.querySelectorAll("button")) {
		if (el.textContent?.trim() === name) return el;
	}
	throw new Error(`no button ${name}`);
}

beforeEach(() => {
	apiFetch.mockReset();
});

afterEach(async () => {
	await mounted?.unmount();
	mounted = null;
	window.history.replaceState(null, "", "/");
});

test("is the products collection's `pricing` field editor, found by its widget name", () => {
	expect((admin as unknown as { fields: Record<string, unknown> }).fields["pricing"]).toBe(
		PricingStockField,
	);
	expect(
		(admin as unknown as { contentEditorPanels?: unknown }).contentEditorPanels,
	).toBeUndefined();
});

test("finds the product from the editor's own address, and knows a new one has none", () => {
	expect(productIdFromPath("/_emdash/admin/content/products/01M3VQ9NGSF8Z48RY9FAR1B6R4")).toBe(
		"01M3VQ9NGSF8Z48RY9FAR1B6R4",
	);
	expect(productIdFromPath("/_emdash/admin/content/products/new")).toBeNull();
	expect(productIdFromPath("/_emdash/admin/content/pages/abc")).toBeNull();
	expect(productIdFromPath("/_emdash/admin/content/products")).toBeNull();
});

test("on a new product it asks for a save first and reads nothing", async () => {
	window.history.replaceState(null, "", "/_emdash/admin/content/products/new");
	mounted = await mount(<PricingStockField value={null} />);
	expect(mounted.container.textContent).toContain(
		"Save this product first, then set its price and stock here.",
	);
	expect(apiFetch).not.toHaveBeenCalled();
});

test("on a saved product it mounts the editor for that product", async () => {
	window.history.replaceState(null, "", "/_emdash/admin/content/products/p_tee");
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const node = <PricingStockField value={null} />;
	mounted = await mount(node);
	for (let i = 0; i < 3; i++) await mounted.rerender(node);
	expect(sent()[0]).toMatchObject({ resource: "products.detail", productId: "p_tee" });
	expect(input(mounted.container, "Price").value).toBe("32.00");
});

function seedPricingEditor(): typeof PricingStockField {
	const seed = JSON.parse(
		readFileSync(new NodeURL("../../../sites/store/seed/seed.json", import.meta.url), "utf8"),
	) as {
		collections: Array<{
			slug: string;
			fields: Array<{ slug: string; type: string; widget?: string }>;
		}>;
	};
	const field = seed.collections
		.find((collection) => collection.slug === "products")
		?.fields.find((entry) => entry.slug === "pricing");
	const registration = createPlugin();
	const widget = registration.admin?.fieldWidgets?.find(
		(entry) => `${registration.id}:${entry.name}` === field?.widget,
	);
	expect(widget?.fieldTypes).toContain(field?.type);
	const editors: Record<string, typeof PricingStockField> = admin.fields;
	const Editor = editors[widget?.name ?? ""];
	if (Editor === undefined) throw new Error("seed widget is missing from the native admin entry");
	return Editor;
}

test.each([
	{ currency: "USD", initial: "32.00", invalid: "29,99", valid: "29.99" },
	{ currency: "JPY", initial: "3200", invalid: "29.99", valid: "29" },
	{ currency: "KWD", initial: "3.200", invalid: "29.0123", valid: "29.012" },
])(
	"seed-bound pricing editor validates and saves in $currency after the product exists",
	async ({ currency, initial, invalid, valid }) => {
		const Editor = seedPricingEditor();
		const legacyValue = { price: 1 };
		window.history.replaceState(null, "", "/_emdash/admin/content/products/new");
		mounted = await mount(<Editor value={legacyValue} />);
		expect(mounted.container.textContent).toContain("Save this product first");
		expect(apiFetch).not.toHaveBeenCalled();

		window.history.replaceState(null, "", "/_emdash/admin/content/products/p_tee");
		apiFetch.mockImplementation((_url, init) => {
			const body = JSON.parse(String(init?.body)) as { action_id?: string };
			return Promise.resolve(
				body.action_id === "products:save"
					? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
					: detail({
							currency,
							compareAtCents: null,
							compareAtCurrency: null,
							unitCostCents: null,
							unitCostCurrency: null,
						}),
			);
		});
		for (let i = 0; i < 4; i++) await mounted.rerender(<Editor value={legacyValue} />);
		const container = mounted.container;
		const price = input(container, "Price");
		expect(price.value).toBe(initial);
		expect(sent()[0]).toMatchObject({ resource: "products.detail", productId: BASE.productId });

		await type(price, invalid);
		expect(price.getAttribute("aria-invalid")).toBe("true");
		await fire(button(container, "Save pricing & stock"), "click");
		expect(writes()).toEqual([]);

		await type(price, valid);
		expect(price.getAttribute("aria-invalid")).toBe("false");
		await fire(button(container, "Save pricing & stock"), "click");
		for (let i = 0; i < 4; i++) await mounted.rerender(<Editor value={legacyValue} />);
		expect(writes()).toHaveLength(1);
		expect(writes()[0]).toMatchObject({
			action_id: "products:save",
			value: {
				productId: BASE.productId,
				currency,
				price: valid,
				expectedUpdatedAt: BASE.updatedAt,
			},
		});
		expect(container.textContent).toContain("Saved");
	},
);

function priceText(minorUnits: number, scale: number): string {
	const digits = String(minorUnits).padStart(scale + 1, "0");
	if (scale === 0) return digits;
	return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

test("seed-bound pricing editor validates and canonicalizes generated minor-unit prices", async () => {
	const Editor = seedPricingEditor();
	const lanes = [
		{
			currency: "JPY",
			scale: 0,
			seed: 806210,
			anchors: [
				[1, 2],
				[9, 10],
			],
		},
		{
			currency: "USD",
			scale: 2,
			seed: 806212,
			anchors: [
				[1, 2],
				[99, 100],
			],
		},
		{
			currency: "KWD",
			scale: 3,
			seed: 806213,
			anchors: [
				[1, 2],
				[999, 1000],
			],
		},
	] satisfies Array<{
		currency: string;
		scale: number;
		seed: number;
		anchors: [number, number][];
	}>;
	const minorUnits = fc.integer({ min: 1, max: 250_000 });
	const distinctPrices = fc
		.tuple(minorUnits, minorUnits)
		.filter(([initial, next]) => initial !== next);

	for (const { currency, scale, seed, anchors } of lanes) {
		await fc.assert(
			fc.asyncProperty(distinctPrices, async ([initial, next]) => {
				const context = `${currency}, seed ${seed}, minor units ${initial} → ${next}`;
				const canonical = priceText(next, scale);
				const invalid = scale === 0 ? `${canonical}.1` : `${canonical}1`;
				// Whole major units omit the zero fraction. Other amounts carry a leading zero.
				const accepted = canonical.endsWith(`.${"0".repeat(scale)}`)
					? canonical.slice(0, -(scale + 1))
					: `0${canonical}`;
				const before = { state: window.history.state, url: window.location.href };
				let trial: Mounted | undefined;
				apiFetch.mockReset();
				try {
					window.history.replaceState(
						null,
						"",
						`/_emdash/admin/content/products/${BASE.productId}`,
					);
					apiFetch.mockImplementation((_url, init) => {
						const body = JSON.parse(String(init?.body)) as { action_id?: string };
						return Promise.resolve(
							body.action_id === "products:save"
								? json({
										ok: true,
										notice: { variant: "default", title: "Saved", description: "" },
									})
								: detail({
										priceCents: initial,
										currency,
										compareAtCents: null,
										compareAtCurrency: null,
										unitCostCents: null,
										unitCostCurrency: null,
									}),
						);
					});
					const node = <Editor value={{ price: 1 }} />;
					trial = await mount(<></>);
					await trial.rerender(node);
					for (let i = 0; i < 4; i++) await trial.rerender(node);
					const { container } = trial;
					const price = input(container, "Price");
					const save = button(container, "Save pricing & stock");
					expect(price.value, `${context}: loaded price`).toBe(priceText(initial, scale));
					expect(sent()[0], `${context}: read the seeded editor's product`).toMatchObject({
						resource: "products.detail",
						productId: BASE.productId,
					});
					await type(price, invalid);
					expect(price.getAttribute("aria-invalid"), `${context}: excess precision`).toBe("true");
					await fire(save, "click");
					expect(writes(), `${context}: invalid Save writes nothing`).toEqual([]);

					await type(price, accepted);
					expect(price.getAttribute("aria-invalid"), `${context}: accepted spelling`).toBe("false");
					await fire(save, "click");
					for (let i = 0; i < 4; i++) await trial.rerender(node);
					expect(writes(), `${context}: one canonical Save`).toEqual([
						expect.objectContaining({
							action_id: "products:save",
							value: expect.objectContaining({
								productId: BASE.productId,
								currency,
								price: canonical,
								expectedUpdatedAt: BASE.updatedAt,
							}),
						}),
					]);
					const receipt = container.querySelector('[role="status"][data-tone="ok"]');
					expect(receipt?.textContent?.trim(), `${context}: save receipt`).toBe("Saved");
				} finally {
					try {
						await trial?.unmount();
					} finally {
						window.history.replaceState(before.state, "", before.url);
						apiFetch.mockReset();
					}
				}
			}),
			// fast-check counts supplied examples toward numRuns.
			{ seed, numRuns: 8 + anchors.length, examples: anchors.map((pair) => [pair]) },
		);
	}
});

test("a store admin's 403 is not an alarm: a non-admin sees a quiet note, once", async () => {
	apiFetch.mockImplementation(() =>
		Promise.resolve(
			new Response(
				JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }),
				{
					status: 403,
					headers: { "Content-Type": "application/json" },
				},
			),
		),
	);
	const c = await mountPanel();
	expect(c.textContent).toContain("Only store admins can change price and stock.");
	expect(c.querySelector('[role="alert"]')).toBeNull();
	expect(c.textContent).not.toContain("Try again");
});

test("Enter in a card saves the cards, never the CMS form around them; in the stock quantity it adds", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
				: detail(),
		);
	});
	const submitted = vi.fn((event: React.FormEvent) => {
		event.preventDefault();
	});
	const node = (
		<form onSubmit={submitted}>
			<PricingStockEditor productId="p_tee" />
		</form>
	);
	mounted = await mount(node);
	for (let i = 0; i < 3; i++) await mounted.rerender(node);
	const c = mounted.container;
	const press = async (field: HTMLInputElement): Promise<void> => {
		await React.act(async () => {
			field.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
			);
		});
		for (let i = 0; i < 4; i++) await mounted?.rerender(node);
	};
	await type(input(c, "Price"), "29");
	await press(input(c, "Price"));
	expect(submitted).not.toHaveBeenCalled();
	expect(writes().map((w) => w["action_id"])).toEqual(["products:save"]);

	await type(input(c, "Add or remove stock"), "2");
	await press(input(c, "Add or remove stock"));
	expect(writes().map((w) => w["action_id"])).toEqual(["products:save", "products:restock"]);
	expect(submitted).not.toHaveBeenCalled();
});

test("reads the product by its CMS entry id and shows price, sale, margin and stock", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	expect(sent()[0]).toMatchObject({ resource: "products.detail", productId: "p_tee" });
	expect(input(c, "Price").value).toBe("32.00");
	expect(c.textContent).toContain("Shown as a sale: $40.00 $32.00");
	expect(c.textContent).toContain("Profit $19.50");
	expect(c.textContent).toContain("Margin 61%");
	expect(c.querySelector('[data-testid="otta-on-hand"]')?.textContent).toBe("24");
	expect(c.querySelector('[data-testid="otta-stock-badge"]')?.textContent).toBe("In stock");
	// Nothing changed yet, so there is nothing to save.
	expect(button(c, "Save pricing & stock").disabled).toBe(true);
});

test("one Save sends every field with the loaded watermark, then re-reads", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
				: detail(),
		);
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "29");
	expect(c.textContent).toContain("Price and stock changes are saved separately");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();

	expect(writes()).toEqual([
		{
			type: "otta_console_act",
			action_id: "products:save",
			value: expect.objectContaining({
				productId: "p_tee",
				expectedUpdatedAt: BASE.updatedAt,
				price: "29.00",
				currency: "USD",
				compareAt: "40.00",
				sku: "OTTA-TEE",
			}) as unknown,
		},
	]);
	expect(c.textContent).toContain("Saved");
	// Read on mount, read again just before the write, read after it.
	expect(sent().filter((b) => b["resource"] === "products.detail")).toHaveLength(3);
});

test("when someone else saved first, the panel shows the latest values, as the refusal says", async () => {
	let reads = 0;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({
					ok: true,
					notice: {
						variant: "error",
						title: "This product changed since you opened it",
						description: "Your edit was NOT applied — the latest values are shown below.",
					},
					recordMoved: true,
				}),
			);
		}
		reads += 1;
		return Promise.resolve(
			// Mount, then the save's own read; only AFTER the refused write has the
			// row moved to 35.
			detail(reads > 2 ? { priceCents: 3500, updatedAt: "2026-09-30T12:00:00.000Z" } : {}),
		);
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "29");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(input(c, "Price").value).toBe("35.00");
	expect(c.textContent).toContain("This product changed since you opened it");
});

test("a cleared SKU is refused beside the SKU, and focus goes there", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	await type(input(c, "SKU"), "");
	await fire(button(c, "Save pricing & stock"), "click");
	await React.act(async () => {
		await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
	});
	const sku = input(c, "SKU");
	expect(sku.getAttribute("aria-invalid")).toBe("true");
	expect(c.textContent).toContain("A SKU can be changed but not removed");
	expect(document.activeElement).toBe(sku);
	expect(writes()).toEqual([]);
});

test("Shipping & tax is an always-open card, and a problem in it takes focus", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	// No dropdown: EmDash shows a section as a heading over a card.
	expect(c.querySelector("details")).toBeNull();
	expect(c.querySelector("summary")).toBeNull();
	const heading = [...c.querySelectorAll("h3")].find((h) => h.textContent === "Shipping & tax");
	expect(heading).toBeDefined();
	// Its fields are on screen without a click.
	const weight = input(c, "Weight");
	await type(weight, "");
	await fire(button(c, "Save pricing & stock"), "click");
	await React.act(async () => {
		await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
	});
	expect(c.textContent).toContain("Can be changed but not removed");
	expect(document.activeElement).toBe(input(c, "Weight"));
});

test("Save pricing & stock is the screen's one primary button", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	expect(button(c, "Save pricing & stock").getAttribute("data-primary")).toBe("true");
	// The closed confirm dialog is not on screen; its buttons do not count.
	const primaries = [
		...c.querySelectorAll('[data-primary="true"], [data-variant="primary"]'),
	].filter((node) => node.closest("dialog") === null);
	expect(primaries.length).toBe(1);
});

test("an in-app link asks before leaving unsaved price changes, and stays put when told to", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	// happy-dom has no `window.confirm`; the page's real one is a blocking dialog.
	const confirm = vi.fn<(message?: string) => boolean>();
	const original = window.confirm;
	window.confirm = confirm;
	try {
		const node = (
			<>
				<a href="/_emdash/admin/content/products" data-testid="back">
					Back to Products
				</a>
				<PricingStockEditor productId="p_tee" />
			</>
		);
		mounted = await mount(node);
		for (let i = 0; i < 3; i++) await mounted.rerender(node);
		const link = mounted.container.querySelector('[data-testid="back"]') as HTMLAnchorElement;
		const click = (): MouseEvent => {
			const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			link.dispatchEvent(event);
			return event;
		};
		// Nothing typed: no question.
		expect(click().defaultPrevented).toBe(false);
		expect(confirm).not.toHaveBeenCalled();

		await type(input(mounted.container, "Price"), "29");
		confirm.mockReturnValueOnce(false);
		expect(click().defaultPrevented).toBe(true);
		confirm.mockReturnValueOnce(true);
		expect(click().defaultPrevented).toBe(false);
	} finally {
		window.confirm = original;
	}
});

test("a wrong amount is said in plain words and nothing is sent", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	await type(input(c, "Price"), "29,99");
	expect(c.textContent).toContain("Enter a price like 24.99");
	await fire(button(c, "Save pricing & stock"), "click");
	expect(writes()).toEqual([]);
	expect(c.textContent).toContain("Fix the highlighted fields to save");
});

test("a SKU the store refuses keeps what was typed, with the reason beside the SKU", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({
						ok: true,
						notice: {
							variant: "error",
							title: "That SKU is taken",
							description: 'Another product uses "MUG".',
						},
						field: "sku",
					})
				: detail(),
		);
	});
	const c = await mountPanel();
	await type(input(c, "SKU"), "MUG");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(input(c, "SKU").value).toBe("MUG");
	expect(c.textContent).toContain('Another product uses "MUG".');
});

test("a priced product with no title says it cannot be sold until the entry has one (#166)", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail({ title: null })));
	const c = await mountPanel();
	expect(c.textContent).toContain(
		"Customers can't buy this product until it has a title. Otta reads it from this entry's title field (up to 500 characters): fill it in and save.",
	);
	// Priced, so the price prompt does not show.
	expect(c.textContent).not.toContain("Add a price so customers can buy this product.");
});

// #540 item 6: EmDash 1.0.1 neither remounts a plugin field editor on the
// entry's Save nor hands it anything that changes, so the prompt offers its own
// re-read: after the merchant saves a title, one click clears it in place.
test("the title prompt re-reads on Check again, and clears once the title is saved", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail({ title: null })));
	const c = await mountPanel();
	expect(c.querySelector('[role="status"]')?.textContent).toContain("until it has a title");
	const reads = sent().length;
	// Not saved yet: the re-read says so, and the prompt stays.
	await fire(button(c, "Check again"), "click");
	await flush();
	expect(sent().length).toBe(reads + 1);
	expect(c.querySelector('[role="status"]')?.textContent).toContain("Still no title saved.");
	// The merchant saves a title in the CMS form; nothing tells the cards.
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	await fire(button(c, "Check again"), "click");
	await flush();
	expect(sent().length).toBe(reads + 2);
	expect(c.textContent).not.toContain("until it has a title");
	expect(c.textContent).not.toContain("Still no title saved.");
	// The button went with the prompt: focus lands on the price, not the page.
	expect(document.activeElement).toBe(input(c, "Price"));
});

test("a rejected-title alert re-reads on Check again, and clears once a valid title is saved", async () => {
	apiFetch.mockImplementation(() =>
		Promise.resolve(detail({ title: null, titleRejection: "The title is blank." })),
	);
	const c = await mountPanel();
	const alert = (): Element | null => c.querySelector('[role="alert"]');
	expect(alert()?.textContent).toContain("This product's title wasn't accepted");
	await fire(button(alert() as HTMLElement, "Check again"), "click");
	await flush();
	expect(alert()?.textContent).toContain("Still no title saved.");
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	await fire(button(alert() as HTMLElement, "Check again"), "click");
	await flush();
	expect(c.textContent).not.toContain("wasn't accepted");
	expect(c.textContent).not.toContain("until it has a title");
	expect(document.activeElement).toBe(input(c, "Price"));
});

test("a titled product shows no title prompt", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	expect(c.textContent).not.toContain("until it has a title");
});

test("an unpriced product asks for a price and saves it in the currency the merchant picked", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
				: detail({ priceCents: null, currency: null, compareAtCents: null, unitCostCents: null }),
		);
	});
	const c = await mountPanel();
	expect(c.textContent).toContain("Add a price so customers can buy this product.");
	const currency = input(c, "Currency") as unknown as HTMLSelectElement;
	expect(currency.value).toBe("USD");
	await type(currency, "EUR");
	await type(input(c, "Price"), "18");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes()[0]?.["value"]).toMatchObject({ price: "18.00", currency: "EUR" });
});

// Issue #112: the CMS title was rejected, so the commerce row holds no title and
// the product cannot be ordered. The panel is where a merchant sees why.
test("a rejected title is shown with its reason, as an alert at the top of the panel", async () => {
	apiFetch.mockResolvedValue(
		detail({
			title: null,
			titleRejection: "The title is 612 characters long; the most it can be is 500.",
		}),
	);
	const c = await mountPanel();
	const alert = c.querySelector('[role="alert"]');
	expect(alert?.textContent).toContain("This product's title wasn't accepted");
	expect(alert?.textContent).toContain(
		"The title is 612 characters long; the most it can be is 500.",
	);
	expect(alert?.textContent).toContain("Customers can't buy it until the entry's title is fixed");
	// One title message: the "fill in a title" prompt (#166) would contradict the
	// alert, since the entry does have a title.
	expect(c.textContent).not.toContain("until it has a title");
});

test("no rejection, no alert — including from a plugin older than the field", async () => {
	for (const over of [{}, { titleRejection: null }]) {
		apiFetch.mockResolvedValue(detail(over));
		const c = await mountPanel();
		expect(c.textContent).not.toContain("wasn't accepted");
		await mounted?.unmount();
		mounted = null;
	}
});

test("an unpriced product's currency starts on the store currency the detail read carried, and saves in it", async () => {
	const unpriced = { priceCents: null, currency: null, compareAtCents: null, unitCostCents: null };
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		return Promise.resolve(
			json({
				ok: true,
				product: { ...BASE, ...unpriced },
				taxClasses: [{ id: "standard", name: "Standard" }],
				threshold: 5,
				storeCurrency: "JPY",
				vocabulary: { statuses: [], kinds: [], any: "any", pageLimit: 25 },
			}),
		);
	});
	const c = await mountPanel();
	const currency = input(c, "Currency") as unknown as HTMLSelectElement;
	expect(currency.value).toBe("JPY");
	await type(input(c, "Price"), "1500");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes()[0]?.["value"]).toMatchObject({ price: "1500", currency: "JPY" });
});

test("when the store currency could not be read, nothing is preselected: the merchant must choose before a price saves", async () => {
	const unpriced = { priceCents: null, currency: null, compareAtCents: null, unitCostCents: null };
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		return Promise.resolve(
			json({
				ok: true,
				product: { ...BASE, ...unpriced },
				taxClasses: [{ id: "standard", name: "Standard" }],
				threshold: 5,
				storeCurrency: null,
				vocabulary: { statuses: [], kinds: [], any: "any", pageLimit: 25 },
			}),
		);
	});
	const c = await mountPanel();
	const currency = input(c, "Currency") as unknown as HTMLSelectElement;
	expect(currency.value).toBe("");
	expect(c.querySelector('[data-testid="store-currency-unknown"]')?.textContent).toBe(
		"Couldn't load your store currency — choose one.",
	);
	await type(input(c, "Price"), "18");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	// Refused in the panel: nothing written, and the reason beside the picker.
	expect(writes()).toHaveLength(0);
	expect(c.textContent).toContain("Choose a supported currency");
	await type(currency, "EUR");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes()[0]?.["value"]).toMatchObject({ price: "18.00", currency: "EUR" });
});

/** A detail answer for an UNPRICED product, carrying `storeCurrency` as given. */
function unpricedDetail(storeCurrency: string | null, over: Partial<ProductRecord> = {}): Response {
	return json({
		ok: true,
		product: {
			...BASE,
			priceCents: null,
			currency: null,
			compareAtCents: null,
			unitCostCents: null,
			...over,
		},
		taxClasses: [{ id: "standard", name: "Standard" }],
		threshold: 5,
		storeCurrency,
		vocabulary: { statuses: [], kinds: [], any: "any", pageLimit: 25 },
	});
}

test("a later re-read whose settings read failed keeps the store currency already loaded — no prompt", async () => {
	let moved = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			moved = true;
			return Promise.resolve(json({ ok: true, notice: null }));
		}
		// First read: EUR. Every read after the stock move: the settings read failed.
		return Promise.resolve(moved ? unpricedDetail(null, { onHand: 29 }) : unpricedDetail("EUR"));
	});
	const c = await mountPanel();
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("EUR");
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(c.textContent).toContain("now 29 in stock");
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("EUR");
	expect(c.querySelector('[data-testid="store-currency-unknown"]')).toBeNull();
});

test("a currency picked before typing a price survives a re-read, and the price saves in it", async () => {
	let moved = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			if ((body["action_id"] as string) === "products:restock") moved = true;
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		return Promise.resolve(unpricedDetail("EUR", moved ? { onHand: 29 } : {}));
	});
	const c = await mountPanel();
	await type(input(c, "Currency") as unknown as HTMLSelectElement, "JPY");
	// A stock movement re-reads the product (store currency still EUR).
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(c.textContent).toContain("now 29 in stock");
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("JPY");
	await type(input(c, "Price"), "1500");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	const save = writes().find((w) => w["action_id"] === "products:save");
	expect(save?.["value"]).toMatchObject({ price: "1500", currency: "JPY" });
});

test("a later read that knows the store currency hides the prompt and adopts it while nothing is picked", async () => {
	let moved = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			moved = true;
			return Promise.resolve(json({ ok: true, notice: null }));
		}
		return Promise.resolve(moved ? unpricedDetail("EUR", { onHand: 29 }) : unpricedDetail(null));
	});
	const c = await mountPanel();
	expect(c.querySelector('[data-testid="store-currency-unknown"]')).not.toBeNull();
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(c.querySelector('[data-testid="store-currency-unknown"]')).toBeNull();
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("EUR");
});

const STORE_MOVED_USD_EUR =
	"Your store currency is now EUR — this product will be priced in USD unless you choose EUR. Pick the currency to confirm, then save.";

test("a price typed under the shown default: a re-read with a switched store currency blocks the save until a currency is picked", async () => {
	let moved = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			if ((body["action_id"] as string) === "products:restock") moved = true;
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		// The operator switched the store currency to EUR between the two reads.
		return Promise.resolve(moved ? unpricedDetail("EUR", { onHand: 29 }) : unpricedDetail("USD"));
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "24.99");
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(c.textContent).toContain("now 29 in stock");
	// Frozen to USD, and the merchant is TOLD; the amount is kept.
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("USD");
	expect((input(c, "Price") as HTMLInputElement).value).toBe("24.99");
	expect(c.textContent).toContain(STORE_MOVED_USD_EUR);
	// A keystroke clears the banner, but the rule is re-evaluated at SAVE: blocked.
	await type(input(c, "Price"), "24.98");
	expect(c.textContent).not.toContain(STORE_MOVED_USD_EUR);
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes().some((w) => w["action_id"] === "products:save")).toBe(false);
	expect(c.textContent).toContain(STORE_MOVED_USD_EUR);
	// Picking the currency confirms it; the save goes through in it.
	await type(input(c, "Currency") as unknown as HTMLSelectElement, "EUR");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	const save = writes().find((w) => w["action_id"] === "products:save");
	expect(save?.["value"]).toMatchObject({ price: "24.98", currency: "EUR" });
});

test("a store-default-moved banner offers Keep USD, and the next save goes through in USD", async () => {
	let reads = 0;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		reads += 1;
		return Promise.resolve(unpricedDetail(reads === 1 ? "USD" : "EUR"));
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "24.99");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(c.textContent).toContain(STORE_MOVED_USD_EUR);
	await fire(button(c, "Keep USD"), "click");
	expect(c.textContent).not.toContain(STORE_MOVED_USD_EUR);
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	const save = writes().find((w) => w["action_id"] === "products:save");
	expect(save?.["value"]).toMatchObject({ price: "24.99", currency: "USD" });
});

test("priced elsewhere in KWD at save: the USD amounts typed are cleared, and the next save sends no cost", async () => {
	let reads = 0;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		reads += 1;
		// Mount: unpriced (USD store). Every later read: priced by someone else in
		// KWD at 12.500, with no unit cost.
		return Promise.resolve(
			reads === 1
				? unpricedDetail("USD")
				: unpricedDetail("USD", {
						priceCents: 12_500,
						currency: "KWD",
						updatedAt: "2026-07-02T00:00:00.000Z",
					}),
		);
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "24.99");
	await type(input(c, "Cost per item"), "9.50");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes().some((w) => w["action_id"] === "products:save")).toBe(false);
	expect(c.textContent).toContain(
		"This product was priced in KWD by someone else — the amounts you entered in USD were replaced with its saved ones — check every amount in KWD before saving.",
	);
	expect((input(c, "Cost per item") as HTMLInputElement).value).toBe("");
	// Saving again (now against the priced record) sends no cost — never 9.50 as KWD.
	await type(input(c, "Price"), "13.000");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	const save = writes().find((w) => w["action_id"] === "products:save");
	expect(save).toBeDefined();
	const value = save?.["value"] as Record<string, unknown>;
	expect(value["unitCost"] ?? "").toBe("");
	expect(value["price"]).toBe("13.000");
});

test("the read-before-save uses the FRESH store currency: a switch since the form loaded blocks the save", async () => {
	let reads = 0;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			return Promise.resolve(
				json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } }),
			);
		}
		reads += 1;
		// The first read (mount) says USD; the read-before-save says EUR.
		return Promise.resolve(unpricedDetail(reads === 1 ? "USD" : "EUR"));
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "24.99");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes().some((w) => w["action_id"] === "products:save")).toBe(false);
	expect(c.textContent).toContain(STORE_MOVED_USD_EUR);
	expect((input(c, "Currency") as unknown as HTMLSelectElement).value).toBe("USD");
});

test("after an initial failed read, picking a currency clears the prompt", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(unpricedDetail(null)));
	const c = await mountPanel();
	expect(c.querySelector('[data-testid="store-currency-unknown"]')).not.toBeNull();
	await type(input(c, "Currency") as unknown as HTMLSelectElement, "GBP");
	expect(c.querySelector('[data-testid="store-currency-unknown"]')).toBeNull();
});

test("Save reads the product first: it writes against the NEW watermark and keeps only the merchant's edits", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
				: detail(),
		);
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "30");
	// Meanwhile the row moved — a CMS save (new watermark) and another admin's
	// new weight the merchant never touched. Nothing tells the section; its
	// save's own read finds out.
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({ ok: true, notice: { variant: "default", title: "Saved", description: "" } })
				: detail({ weightGrams: 450, updatedAt: "2026-09-30T11:00:00.000Z" }),
		);
	});
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes()[0]?.["value"]).toMatchObject({
		expectedUpdatedAt: "2026-09-30T11:00:00.000Z",
		price: "30.00",
		// NOT the 200 the panel first loaded: the other admin's change stands.
		weightGrams: "450",
	});
});

test("a refusal that declines a value keeps what the merchant typed", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return Promise.resolve(
			body["type"] === "otta_console_act"
				? json({
						ok: true,
						notice: {
							variant: "error",
							title: "Invalid value",
							description: "Price must be greater than zero.",
						},
					})
				: detail(),
		);
	});
	const c = await mountPanel();
	await type(input(c, "Price"), "31");
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(input(c, "Price").value).toBe("31");
	expect(c.textContent).toContain("Invalid value. Price must be greater than zero.");
});

test("Add stock is one click; it sends the count the merchant saw and reports the count the store now holds", async () => {
	let added = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			added = true;
			return Promise.resolve(json({ ok: true, notice: null }));
		}
		return Promise.resolve(detail(added ? { onHand: 29 } : {}));
	});
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(writes()).toEqual([
		{
			type: "otta_console_act",
			action_id: "products:restock",
			// The nonce is the move's idempotency key, minted for this click
			// (`mintMovementNonce`: 128 random bits as hex).
			value: {
				productId: "p_tee",
				onHand: "24",
				qty: "5",
				nonce: expect.stringMatching(HEX_NONCE),
			},
		},
	]);
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
});

test("Remove asks first, and never offers to take more than there is", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail({ onHand: 3 })));
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Remove"), "click");
	expect(c.textContent).toContain("You only have 3 in stock");
	expect(writes()).toEqual([]);

	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	const dialog = c.querySelector('[data-testid="otta-confirm"]');
	expect(dialog?.textContent).toContain("Remove 2 from stock?");
	expect(dialog?.textContent).toContain("You'll have 1 left.");
	expect(writes()).toEqual([]);
});

// QA round 2: Add 100,000,000 applied with no confirm, while Remove always asks.
test("a very large Add asks first, says what the count becomes, and adds only on Yes", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act")
			return Promise.resolve(json({ ok: true, notice: null }));
		return Promise.resolve(detail({ onHand: 24 }));
	});
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "100000000");
	await fire(button(c, "Add"), "click");
	const dialog = c.querySelector('[data-testid="otta-confirm"]');
	expect(dialog?.textContent).toContain("Add 100,000,000 to stock?");
	expect(dialog?.textContent).toContain("You'll have 100,000,024");
	expect(writes()).toEqual([]);

	await fire(c.querySelector('[data-testid="otta-confirm-yes"]')!, "click");
	await flush();
	expect(writes()).toEqual([
		expect.objectContaining({
			action_id: "products:restock",
			value: expect.objectContaining({ qty: "100000000", onHand: "24" }),
		}),
	]);
});

test("the large-Add confirm is neutral, while Remove keeps the destructive weight", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail({ onHand: 24 })));
	const c = await mountPanel();
	const yes = () => c.querySelector('[data-testid="otta-confirm-yes"]');
	await type(input(c, "Add or remove stock"), "100000000");
	await fire(button(c, "Add"), "click");
	expect(yes()?.getAttribute("data-variant")).toBe("primary");
	await fire(c.querySelector('[data-testid="otta-confirm-deny"]')!, "click");

	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	expect(c.querySelector('[data-testid="otta-confirm"]')?.textContent).toContain(
		"Remove 2 from stock?",
	);
	expect(yes()?.getAttribute("data-variant")).toBe("destructive");
});

test("an ordinary Add (up to 10,000) is still one click", async () => {
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act")
			return Promise.resolve(json({ ok: true, notice: null }));
		return Promise.resolve(detail({}));
	});
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "10000");
	await fire(button(c, "Add"), "click");
	await flush();
	expect(writes()).toHaveLength(1);
});

test("a field changed elsewhere since the merchant started stops the save, and says so", async () => {
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	const c = await mountPanel();
	await type(input(c, "Price"), "30");
	await type(input(c, "SKU"), "TEE-2");
	apiFetch.mockImplementation(() =>
		Promise.resolve(detail({ priceCents: 3500, updatedAt: "2026-09-30T11:00:00.000Z" })),
	);
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
	expect(writes()).toEqual([]);
	expect(c.textContent).toContain("Someone else changed this product while you were editing.");
	// The store's price for the clashing field; the merchant's SKU edit survives.
	expect(input(c, "Price").value).toBe("35.00");
	expect(input(c, "SKU").value).toBe("TEE-2");
});

test("a product in the trash is read-only", async () => {
	apiFetch.mockImplementation(() =>
		Promise.resolve(detail({ deletedAt: "2026-09-30T12:00:00.000Z" })),
	);
	const c = await mountPanel();
	expect(c.textContent).toContain("This product is in the trash");
	expect(c.querySelector("input")).toBeNull();
});

test("a read that fails says why and offers to try again", async () => {
	apiFetch.mockImplementation(() =>
		Promise.resolve(
			json({ ok: false, title: "Product not found", description: "It may have been removed." }),
		),
	);
	const c = await mountPanel();
	expect(c.textContent).toContain("Product not found");
	apiFetch.mockImplementation(() => Promise.resolve(detail()));
	await fire(button(c, "Try again"), "click");
	await flush();
	expect(input(c, "Price").value).toBe("32.00");
});

// -- stock moves: one click, one nonce; Retry is the only re-send -------------
//
// QA T1-2: Add 2, Remove 2, Add 2 had its third move refused, because a move was
// keyed on what it looked like (`productId:direction:onHand:qty`). The cards now
// send a nonce minted per click, and re-send one only through an explicit
// "Retry this change" after an answer was lost (ADR-0015, amended 2026-10-02).

const HEX_NONCE = /^[0-9a-f]{32}$/;

type Step = "ok" | "lose-after" | "lose-before" | "refuse" | "pending";

/**
 * A store behind the cards that behaves like the plugin's ledger: a move applies
 * once per nonce, and a nonce it has seen is answered as a replay. Each write
 * takes the next scripted step: `lose-after` applies the move and then loses the
 * answer, `lose-before` loses the request before anything ran, `refuse` is the
 * plugin's own definitive `{ok:false}`.
 */
function stockServer(
	start: number,
	steps: Step[] = [],
): { onHand: () => number; release: () => Promise<void> } {
	let onHand = start;
	let release: (() => void) | null = null;
	const seen = new Set<string>();
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] !== "otta_console_act") return Promise.resolve(detail({ onHand }));
		const step = steps.shift() ?? "ok";
		if (step === "lose-before") return Promise.reject(new TypeError("Failed to fetch"));
		if (step === "refuse") {
			return Promise.resolve(
				json({ ok: false, title: "Nothing was changed", description: "Refused." }),
			);
		}
		const value = body["value"] as Record<string, string>;
		if (step === "pending") {
			// Applied when released, like a slow request that lands.
			return new Promise<Response>((resolve) => {
				release = () => {
					onHand += Number(value["qty"]) * (body["action_id"] === "products:restock" ? 1 : -1);
					resolve(
						json({
							ok: true,
							notice: { variant: "default", title: "Stock added", description: "" },
						}),
					);
				};
			});
		}
		const nonce = value["nonce"] ?? "";
		const replayed = seen.has(nonce);
		if (!replayed) {
			seen.add(nonce);
			const qty = Number(value["qty"]);
			onHand += body["action_id"] === "products:restock" ? qty : -qty;
		}
		if (step === "lose-after") return Promise.reject(new TypeError("Failed to fetch"));
		return Promise.resolve(
			json(
				replayed
					? {
							ok: true,
							notice: {
								variant: "default",
								title: "Already applied",
								description: `This change was already applied — stock is now ${String(onHand)}.`,
							},
							replayed: true,
						}
					: { ok: true, notice: { variant: "default", title: "Stock added", description: "" } },
			),
		);
	});
	return {
		onHand: () => onHand,
		release: async () => {
			await React.act(async () => {
				release?.();
			});
			await flush();
		},
	};
}

function nonces(): unknown[] {
	return writes().map((w) => (w["value"] as Record<string, unknown>)["nonce"]);
}

async function add(c: HTMLElement, qty: string): Promise<void> {
	await type(input(c, "Add or remove stock"), qty);
	await fire(button(c, "Add"), "click");
	await flush();
}

async function remove(c: HTMLElement, qty: string): Promise<void> {
	await type(input(c, "Add or remove stock"), qty);
	await fire(button(c, "Remove"), "click");
	const yes = c.querySelector('[data-testid="otta-confirm-yes"]');
	if (yes === null) throw new Error("no remove confirm");
	await fire(yes, "click");
	await flush();
}

const retryButton = (c: HTMLElement): HTMLButtonElement | null =>
	c.querySelector('[data-testid="otta-stock-retry"]');

async function retry(c: HTMLElement): Promise<void> {
	const b = retryButton(c);
	if (b === null) throw new Error("no Retry offered");
	await fire(b, "click");
	await flush();
}

const heldText = (c: HTMLElement): string =>
	c.querySelector('[data-testid="otta-stock-held"] [role="alert"]')?.textContent ?? "";

/** Enter in the quantity: the cards' keyboard Add, reachable while a confirm is
 *  open in a DOM without modal inertness. */
async function pressEnterInQty(c: HTMLElement): Promise<void> {
	const field = input(c, "Add or remove stock");
	await React.act(async () => {
		field.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
		);
	});
	await flush();
}

const onHandShown = (c: HTMLElement): string | null | undefined =>
	c.querySelector('[data-testid="otta-on-hand"]')?.textContent;

test("Add 2, Remove 2, Add 2: every click is its own move with its own nonce, and all three land", async () => {
	const server = stockServer(7);
	const c = await mountPanel();
	await add(c, "2");
	expect(c.textContent).toContain("Added 2 — now 9 in stock");
	await remove(c, "2");
	expect(c.textContent).toContain("Removed 2 — now 7 in stock");
	await add(c, "2");
	expect(c.textContent).toContain("Added 2 — now 9 in stock");
	expect(onHandShown(c)).toBe("9");
	expect(server.onHand()).toBe(9);
	const sentNonces = nonces();
	expect(sentNonces).toHaveLength(3);
	for (const n of sentNonces) expect(n).toMatch(HEX_NONCE);
	expect(new Set(sentNonces).size).toBe(3);
});

test("the same Add twice in a row is two moves: a nonce is never reused after a success", async () => {
	const server = stockServer(24);
	const c = await mountPanel();
	await add(c, "5");
	await add(c, "5");
	expect(server.onHand()).toBe(34);
	expect(c.textContent).toContain("Added 5 — now 34 in stock");
	expect(new Set(nonces()).size).toBe(2);
});

test("a re-render does not mint a nonce: only a click does", async () => {
	stockServer(24);
	const c = await mountPanel();
	await flush();
	expect(writes()).toEqual([]);
	await add(c, "1");
	expect(writes()).toHaveLength(1);
});

test("a double click on Add sends ONE move", async () => {
	const server = stockServer(24);
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "5");
	const addButton = button(c, "Add");
	// Two clicks inside one task, before React can re-render the button disabled.
	await React.act(async () => {
		addButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		addButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
	await flush();
	expect(writes()).toHaveLength(1);
	expect(server.onHand()).toBe(29);
});

test("a LOST answer says the change may have landed and offers Retry, which re-sends the SAME nonce once", async () => {
	const server = stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await add(c, "5");
	expect(heldText(c)).toContain(
		"Add 5 — the change may have been applied; check the count before trying again.",
	);
	expect(c.textContent).not.toContain("Added 5");
	expect(retryButton(c)?.textContent?.trim()).toBe("Retry: add 5");

	await retry(c);
	const moves = writes();
	expect(moves).toHaveLength(2);
	expect(moves[1]).toEqual(moves[0]); // the same move, the same nonce
	expect(server.onHand()).toBe(29); // applied once
	// The ledger answered: it is reported as already applied, never a fresh add.
	expect(c.textContent).toContain("Already applied — now 29 in stock");
	expect(c.textContent).not.toContain("Added 5");
	expect(retryButton(c)).toBeNull(); // spent
});

test("a Retry of a move that never ran applies it, once", async () => {
	const server = stockServer(24, ["lose-before"]);
	const c = await mountPanel();
	await add(c, "5");
	await retry(c);
	expect(server.onHand()).toBe(29);
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
	expect(nonces()[1]).toBe(nonces()[0]);
});

test("a NEW click after a lost answer is a new move with a fresh nonce, and the Retry goes", async () => {
	const server = stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await add(c, "5");
	expect(retryButton(c)).not.toBeNull();
	await add(c, "5");
	const keys = nonces();
	expect(keys).toHaveLength(2);
	expect(keys[1]).not.toBe(keys[0]);
	expect(server.onHand()).toBe(34);
	expect(retryButton(c)).toBeNull();
});

test("a REMOUNTED card after a lost Add shows no Retry, and its next Add carries a fresh nonce", async () => {
	// The held move is component state (`HeldMove`), and the nonce is minted per
	// click: nothing of a lost Add outlives its card (`movement-nonce.ts`). The
	// admin tears the card down when the operator navigates away and back, reloads,
	// or opens another product; Save does not remount it (see the #540 note).
	const server = stockServer(24, ["lose-after"]);
	const first = await mountPanel();
	await add(first, "5");
	expect(retryButton(first)).not.toBeNull();
	const lost = nonces()[0];
	expect(lost).toMatch(HEX_NONCE);

	// A real remount: the old tree is torn down, a new one mounted.
	await mounted?.unmount();
	mounted = null;
	expect(first.isConnected).toBe(false);
	const second = await mountPanel();
	expect(retryButton(second)).toBeNull();
	expect(heldText(second)).toBe("");
	// The lost move landed (29); the fresh card reads that count.
	expect(onHandShown(second)).toBe("29");

	await add(second, "5");
	const keys = nonces();
	expect(keys).toHaveLength(2);
	expect(keys[1]).toMatch(HEX_NONCE);
	expect(keys[1]).not.toBe(lost);
	expect(server.onHand()).toBe(34); // a new move, not a replay of the lost one
	expect(second.textContent).toContain("Added 5 — now 34 in stock");
	// A guard against a future Web Storage cache: the card persists nothing today,
	// so these loops find no entries unless someone adds one. On Node 25+ the
	// runtime's own (unconfigured) Web Storage globals can shadow happy-dom's and
	// read as undefined, so a store that isn't there is skipped, not a crash.
	const stores = [window.sessionStorage, window.localStorage].filter(
		(store): store is Storage => store !== undefined && store !== null,
	);
	for (const store of stores) {
		for (let i = 0; i < store.length; i++) {
			const key = store.key(i) ?? "";
			expect(key).not.toContain(String(lost));
			expect(store.getItem(key) ?? "").not.toContain(String(lost));
		}
	}
});

test("Cancel on the remove confirm keeps the Retry; confirming a removal replaces it", async () => {
	stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await add(c, "5");
	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	const deny = c.querySelector('[data-testid="otta-confirm-deny"]');
	if (deny === null) throw new Error("no remove confirm");
	await fire(deny, "click");
	expect(retryButton(c)).not.toBeNull(); // looking is not deciding
	await remove(c, "2");
	expect(retryButton(c)).toBeNull();
	expect(new Set(nonces()).size).toBe(2);
});

test("a definitive refusal offers no Retry — nothing ran", async () => {
	stockServer(24, ["refuse"]);
	const c = await mountPanel();
	await add(c, "5");
	expect(c.textContent).toContain("Nothing was changed");
	expect(retryButton(c)).toBeNull();
});

test("a held Retry expires ten minutes after the ORIGINAL loss, even when a Retry is lost again", async () => {
	stockServer(24, ["lose-after", "lose-after"]);
	const base = Date.now();
	let offset = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => base + offset);
	try {
		const c = await mountPanel();
		await add(c, "5"); // lost at +0
		offset = 6 * 60_000;
		await retry(c); // lost again at +6 min: still held, from +0
		expect(retryButton(c)).not.toBeNull();
		offset = 11 * 60_000;
		await retry(c); // +11 min since the original loss: too old
		expect(writes()).toHaveLength(2);
		expect(c.textContent).toContain(
			"This change is too old to retry safely — check the count before trying again.",
		);
		expect(retryButton(c)).toBeNull();
	} finally {
		clock.mockRestore();
	}
});

test("the held Retry names the move it re-sends, and sends THAT move, whatever is typed now", async () => {
	const server = stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await add(c, "5");
	const first = writes()[0];
	await type(input(c, "Add or remove stock"), "3");
	expect(heldText(c)).toContain("Add 5 —");
	expect(retryButton(c)?.textContent?.trim()).toBe("Retry: add 5");
	// The Retry button sits outside the announced text.
	expect(c.querySelector('[role="alert"] [data-testid="otta-stock-retry"]')).toBeNull();
	await retry(c);
	const moves = writes();
	expect(moves).toHaveLength(2);
	const retried = moves[1]?.["value"] as Record<string, string>;
	expect(retried["qty"]).toBe("5");
	expect(moves[1]).toEqual(first);
	expect(server.onHand()).toBe(29);
});

test("a held removal is named as one", async () => {
	stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await remove(c, "2");
	expect(heldText(c)).toContain("Remove 2 — the change may have been applied");
	expect(retryButton(c)?.textContent?.trim()).toBe("Retry: remove 2");
});

test("a LOST answer re-reads the count, so the next move is judged against the server's", async () => {
	const server = stockServer(24, ["lose-after"]);
	const c = await mountPanel();
	await add(c, "5"); // landed; only the answer was lost
	expect(onHandShown(c)).toBe("29");
	expect(retryButton(c)).not.toBeNull(); // the re-read keeps the Retry
	expect(c.textContent).not.toContain("Added 5"); // and is not a receipt
	await remove(c, "2");
	// The removal's watermark is the re-read count, not the stale 24.
	const removal = writes()[1]?.["value"] as Record<string, string>;
	expect(removal["onHand"]).toBe("29");
	expect(server.onHand()).toBe(27);
});

const confirmOpen = (c: HTMLElement): boolean =>
	c.querySelector<HTMLDialogElement>('[data-testid="otta-confirm"]')?.open === true;

test("a re-read that moves the count while the remove confirm is open closes it and says so — nothing is removed", async () => {
	stockServer(24);
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	expect(confirmOpen(c)).toBe(true);
	expect(c.querySelector('[data-testid="otta-confirm-text"]')?.textContent).toContain(
		"You'll have 22 left.",
	);
	// A move lands while the dialog is open, and the cards re-read 26: the
	// dialog's "22 left" is no longer true, so it is not left standing.
	await pressEnterInQty(c);
	expect(onHandShown(c)).toBe("26");
	expect(confirmOpen(c)).toBe(false);
	expect(c.textContent).toContain(
		"Stock changed to 26 while you were deciding — nothing was removed; check and try again.",
	);
	expect(writes().map((w) => w["action_id"])).toEqual(["products:restock"]);
});

test("a confirm left open by a lost answer that moved nothing still sends the count it showed", async () => {
	stockServer(24, ["lose-before"]);
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	await pressEnterInQty(c); // lost before it ran; the re-read still says 24
	expect(confirmOpen(c)).toBe(true);
	const yes = c.querySelector('[data-testid="otta-confirm-yes"]');
	if (yes === null) throw new Error("no remove confirm");
	await fire(yes, "click");
	await flush();
	const removal = writes()[1]?.["value"] as Record<string, string>;
	expect(removal["qty"]).toBe("2");
	expect(removal["onHand"]).toBe("24");
});

test("the remove confirm cannot be pressed while another move is in flight, says why politely, and closes when that move changes the count", async () => {
	const server = stockServer(24, ["pending"]);
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	await pressEnterInQty(c); // an Add, still in flight
	const yes = c.querySelector<HTMLButtonElement>('[data-testid="otta-confirm-yes"]');
	if (yes === null) throw new Error("no remove confirm");
	expect(yes.disabled).toBe(true);
	const status = c.querySelector('[data-testid="otta-confirm-status"]');
	expect(status?.getAttribute("aria-live")).toBe("polite");
	expect(status?.textContent).toContain("Another stock change is still running");
	await server.release();
	expect(server.onHand()).toBe(26);
	expect(confirmOpen(c)).toBe(false);
	expect(c.textContent).toContain("Added 2 — now 26 in stock");
	expect(c.textContent).toContain("Stock changed to 26 while you were deciding");
	expect(writes().map((w) => w["action_id"])).toEqual(["products:restock"]);
});

test("a STALE re-read that resolves after a Retry succeeded cannot print the receipt or release the buttons — only the Retry's own re-read does", async () => {
	// R1 is the re-read after the lost answer; R2 the one after the Retry. R1
	// resolves (with the pre-Retry count) after the Retry's answer is in but
	// before R2 runs.
	let onHand = 24;
	let writesSeen = 0;
	let releaseWrite: (() => void) | null = null;
	let releaseRead: (() => void) | null = null;
	let holdNextRead = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] !== "otta_console_act") {
			if (holdNextRead) {
				holdNextRead = false;
				const snapshot = onHand;
				return new Promise<Response>((resolve) => {
					releaseRead = () => {
						resolve(detail({ onHand: snapshot }));
					};
				});
			}
			return Promise.resolve(detail({ onHand }));
		}
		writesSeen += 1;
		if (writesSeen === 1) return Promise.reject(new TypeError("Failed to fetch"));
		return new Promise<Response>((resolve) => {
			releaseWrite = () => {
				onHand += 5;
				resolve(
					json({ ok: true, notice: { variant: "default", title: "Stock added", description: "" } }),
				);
			};
		});
	});
	const c = await mountPanel();
	holdNextRead = true;
	await add(c, "5"); // lost before it ran; R1 is now pending with 24
	expect(releaseRead).not.toBeNull();
	await retry(c); // the Retry's write is pending
	await React.act(async () => {
		releaseWrite?.();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		releaseRead?.();
		for (let i = 0; i < 10; i++) await Promise.resolve();
	});
	await flush();
	expect(c.textContent).not.toContain("now 24 in stock");
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
	expect(onHandShown(c)).toBe("29");
});

test("if the re-read after a lost answer fails, the held move and its Retry stay on the failure view", async () => {
	let onHand = 24;
	let failReads = false;
	let wrote = 0;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			wrote += 1;
			if (wrote === 1) {
				onHand += 5; // landed; the answer is lost
				failReads = true;
				return Promise.reject(new TypeError("Failed to fetch"));
			}
			return Promise.resolve(
				json({
					ok: true,
					notice: { variant: "default", title: "Already applied", description: "" },
					replayed: true,
				}),
			);
		}
		if (failReads) {
			return Promise.resolve(
				json({ ok: false, title: "Products are unavailable", description: "Try again." }),
			);
		}
		return Promise.resolve(detail({ onHand }));
	});
	const c = await mountPanel();
	await add(c, "5");
	expect(c.textContent).toContain("Products are unavailable");
	expect(heldText(c)).toContain(
		"Add 5 — the change may have been applied; check the count before trying again.",
	);
	expect(retryButton(c)?.textContent?.trim()).toBe("Retry: add 5");
	failReads = false;
	await retry(c);
	expect(writes()).toHaveLength(2);
	expect(writes()[1]).toEqual(writes()[0]);
	expect(c.textContent).toContain("Already applied — now 29 in stock");
});

// -- a newer re-read includes the move: the receipt never waits forever -----

/**
 * A server whose writes are released by hand, per action, and whose next read
 * can be held or failed. `products:save` answers "Saved"; a stock write applies
 * its quantity when released.
 */
function manualServer(start: number) {
	let onHand = start;
	const pendingWrites = new Map<string, () => void>();
	let heldRead: (() => void) | null = null;
	let holdNextRead = false;
	let failNextRead = false;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] !== "otta_console_act") {
			if (failNextRead) {
				failNextRead = false;
				return Promise.resolve(
					json({ ok: false, title: "Products are unavailable", description: "Try again." }),
				);
			}
			if (holdNextRead) {
				holdNextRead = false;
				const snapshot = onHand;
				return new Promise<Response>((resolve) => {
					heldRead = () => {
						resolve(detail({ onHand: snapshot }));
					};
				});
			}
			return Promise.resolve(detail({ onHand }));
		}
		const actionId = String(body["action_id"]);
		const value = body["value"] as Record<string, string>;
		return new Promise<Response>((resolve) => {
			pendingWrites.set(actionId, () => {
				if (actionId === "products:restock") onHand += Number(value["qty"]);
				resolve(
					json({
						ok: true,
						notice: {
							variant: "default",
							title: actionId === "products:save" ? "Saved" : "Stock added",
							description: "",
						},
					}),
				);
			});
		});
	});
	return {
		holdNextRead: () => {
			holdNextRead = true;
		},
		failNextRead: () => {
			failNextRead = true;
		},
		/** Resolve a pending write inside the current act, letting its answer run. */
		releaseWrite: async (actionId: string) => {
			pendingWrites.get(actionId)?.();
			pendingWrites.delete(actionId);
			for (let i = 0; i < 10; i++) await Promise.resolve();
		},
		releaseHeldRead: () => {
			heldRead?.();
			heldRead = null;
		},
	};
}

/** Edit the price, start an Add of 5 (in flight), then press Save (in flight). */
async function addThenSave(c: HTMLElement): Promise<void> {
	await type(input(c, "Price"), "30");
	await type(input(c, "Add or remove stock"), "5");
	await fire(button(c, "Add"), "click");
	await flush();
	await fire(button(c, "Save pricing & stock"), "click");
	await flush();
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

test("a Save's re-read that OVERTAKES the Add's own re-read still prints the Add's receipt, once, and releases the buttons", async () => {
	const server = manualServer(24);
	const c = await mountPanel();
	await addThenSave(c);
	server.holdNextRead(); // the Add's own re-read will hang
	await React.act(async () => {
		await server.releaseWrite("products:restock");
	});
	await flush();
	expect(button(c, "Add").disabled).toBe(true); // waiting for a re-read
	await React.act(async () => {
		await server.releaseWrite("products:save"); // a newer re-read, which includes the Add
	});
	await flush();
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
	expect(button(c, "Add").disabled).toBe(false);
	expect(button(c, "Remove").disabled).toBe(false);
	// The overtaken read landing late changes nothing.
	await React.act(async () => {
		server.releaseHeldRead();
	});
	await flush();
	expect(occurrences(c.textContent ?? "", "Added 5 — now")).toBe(1);
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
});

test("an Add's and a Save's re-reads asked for in ONE batch still print the receipt and release the buttons", async () => {
	const server = manualServer(24);
	const c = await mountPanel();
	await addThenSave(c);
	await React.act(async () => {
		await server.releaseWrite("products:restock");
		await server.releaseWrite("products:save");
	});
	await flush();
	expect(c.textContent).toContain("Added 5 — now 29 in stock");
	expect(button(c, "Add").disabled).toBe(false);
});

test("a NEWER re-read that fails releases the stock buttons, and Try again brings them back usable", async () => {
	const server = manualServer(24);
	const c = await mountPanel();
	await addThenSave(c);
	server.holdNextRead(); // the Add's own re-read hangs
	await React.act(async () => {
		await server.releaseWrite("products:restock");
	});
	await flush();
	server.failNextRead(); // the Save's newer re-read fails
	await React.act(async () => {
		await server.releaseWrite("products:save");
	});
	await flush();
	expect(c.textContent).toContain("Products are unavailable");
	await fire(button(c, "Try again"), "click");
	await flush();
	expect(onHandShown(c)).toBe("29");
	expect(button(c, "Add").disabled).toBe(false);
	expect(button(c, "Remove").disabled).toBe(false);
});

test("a remove confirm on a count that can no longer be read says so, never 'changed to 0'", async () => {
	let onHand: number | null = 24;
	apiFetch.mockImplementation((_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (body["type"] === "otta_console_act") {
			onHand = null; // the inventory record is gone by the re-read
			return Promise.resolve(json({ ok: true, notice: null }));
		}
		return Promise.resolve(detail({ onHand }));
	});
	const c = await mountPanel();
	await type(input(c, "Add or remove stock"), "2");
	await fire(button(c, "Remove"), "click");
	await pressEnterInQty(c);
	expect(confirmOpen(c)).toBe(false);
	expect(c.textContent).toContain(
		"Stock could not be read — nothing was removed; check and try again.",
	);
	expect(c.textContent).not.toContain("changed to 0");
});
