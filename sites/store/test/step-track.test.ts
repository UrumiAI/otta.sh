/**
 * StepTrack (docs/theme/TEMPERED.md §4) — Cart → Details → Payment → Order.
 *
 * Checkout is the one real sequence on the site, and it is the one place the
 * theme numbers anything. An ordered list rather than the mockup's row of
 * spans: the sequence IS the meaning, and `aria-current="step"` is the only way
 * a screen reader gets the same thing the straw dot gives everyone else.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { experimental_AstroContainer as AstroContainer } from "astro/container";
import { beforeAll, describe, expect, test } from "vitest";
import StepTrack, { CHECKOUT_STEPS } from "../src/components/StepTrack.astro";

let container: AstroContainer;

beforeAll(async () => {
	container = await AstroContainer.create();
});

const track = (current: string): Promise<string> =>
	container.renderToString(StepTrack, { props: { current } });

/** The `data-state` of each step, in order — `undefined` for a future step. */
function states(html: string): (string | undefined)[] {
	return [...html.matchAll(/<li([^>]*)>/g)].map((m) => /data-state="(\w+)"/.exec(m[1] ?? "")?.[1]);
}

describe("StepTrack — the four steps", () => {
	test("always renders all four, in order", async () => {
		const html = await track("cart");
		for (const step of CHECKOUT_STEPS) expect(html).toContain(step.label);
		expect(states(html)).toHaveLength(4);
	});

	test("everything before the current step is done, everything after is neither", async () => {
		expect(states(await track("payment"))).toEqual(["done", "done", "now", undefined]);
	});

	test.each(["cart", "details", "payment", "order"] as const)(
		"at %s, exactly one step is current",
		async (current) => {
			const html = await track(current);
			expect(states(html).filter((state) => state === "now")).toHaveLength(1);
		},
	);

	test("the first step is current at the start, and nothing is done yet", async () => {
		expect(states(await track("cart"))).toEqual(["now", undefined, undefined, undefined]);
	});

	test("the last step is current at the end, and everything else is done", async () => {
		expect(states(await track("order"))).toEqual(["done", "done", "done", "now"]);
	});
});

describe("StepTrack — the sequence is in the markup, not only in the styling", () => {
	test("is an ordered list with a name", async () => {
		const html = await track("details");
		expect(html).toMatch(/^<ol /);
		expect(html).toContain('aria-label="Checkout progress"');
	});

	test("keeps its list semantics in WebKit, which drops them for list-style: none", async () => {
		// Redundant markup that is not redundant in practice — without it
		// VoiceOver announces four loose spans instead of a four-step list.
		expect(await track("details")).toContain('role="list"');
	});

	test("a completed step SAYS so — ink versus grey does not survive being read aloud", async () => {
		const html = await track("payment");
		expect(html.match(/completed/g) ?? []).toHaveLength(2); // cart + details
	});

	test("the current and future steps do not claim completion", async () => {
		expect((await track("cart")).match(/completed/g) ?? []).toHaveLength(0);
	});

	test("the current step carries aria-current, and only that one", async () => {
		const html = await track("details");
		expect(html.match(/aria-current="step"/g) ?? []).toHaveLength(1);
	});

	test("the dots are decoration and are hidden from a screen reader", async () => {
		const html = await track("details");
		expect(html.match(/class="dot"[^>]*aria-hidden="true"/g) ?? []).toHaveLength(4);
	});
});

describe("StepTrack — a journey that stopped (QA U-13)", () => {
	const halted = (current: string): Promise<string> =>
		container.renderToString(StepTrack, { props: { current, halted: true } });

	test("the step it stopped at is marked halted, not current-and-in-progress", async () => {
		expect(states(await halted("payment"))).toEqual(["done", "done", "halted", undefined]);
	});

	test("it SAYS the step was not completed, and claims completion only for the steps before it", async () => {
		const html = await halted("payment");
		expect(html.match(/, completed/g) ?? []).toHaveLength(2); // cart + details
		expect(html).toContain(", not completed");
	});

	test("it is still the step the shopper is on, for a screen reader", async () => {
		expect((await halted("payment")).match(/aria-current="step"/g) ?? []).toHaveLength(1);
	});

	test("without `halted`, nothing changes", async () => {
		expect(await track("payment")).not.toContain("not completed");
	});
});

describe("StepTrack — a halted step is quiet, not crossed out", () => {
	test("its label is muted; no line-through (the open ring and the words carry it)", () => {
		const source = readFileSync(
			path.resolve(
				path.dirname(fileURLToPath(import.meta.url)),
				"../src/components/StepTrack.astro",
			),
			"utf8",
		);
		const halted = /li\[data-state="halted"\] \.label \{[^}]*\}/.exec(source)?.[0] ?? "";
		expect(halted).toContain("var(--u-mute)");
		expect(source).not.toMatch(/line-through/);
	});
});

test.skipIf(process.env.OTTA_TEST_STEP_TRACK_BROWSER !== "1")(
	"checkout progress keeps all labels and dots in view at narrow widths and larger text",
	async () => {
		// Astro's test container renders the real markup and omits component CSS.
		// Apply that CSS alongside the theme stylesheet for Chromium's layout pass.
		const component = readFileSync(
			new URL("../src/components/StepTrack.astro", import.meta.url),
			"utf8",
		);
		const theme = readFileSync(
			new URL("../src/themes/tempered/theme.css", import.meta.url),
			"utf8",
		);
		const style = component.match(/<style>([\s\S]+)<\/style>/)?.[1];
		expect(style).toBeDefined();
		const markup = await Promise.all(CHECKOUT_STEPS.map((step) => track(step.id)));
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.setContent(
				`<!doctype html><style>${theme}\n${style}</style><main style="padding-inline: 16px">${markup.join("")}</main>`,
			);

			for (const fontSize of [16, 24, 32]) {
				await page.evaluate((size) => {
					document.documentElement.style.fontSize = `${size}px`;
				}, fontSize);
				await page.evaluate(() => document.fonts.ready.then(() => undefined));
				for (const width of [195, 319, 320, 390, 415, 416, 417, 768]) {
					await page.setViewportSize({ width, height: 900 });
					const layouts = await page
						.getByRole("list", { name: "Checkout progress" })
						.evaluateAll((tracks) =>
							tracks.map((element) => {
								const bounds = element.getBoundingClientRect().toJSON();
								const boxes = Array.from(element.querySelectorAll(".label, .dot"), (part) => {
									const range = document.createRange();
									range.selectNodeContents(part);
									return (
										part.classList.contains("label")
											? range.getBoundingClientRect()
											: part.getBoundingClientRect()
									).toJSON();
								});
								return { bounds, boxes };
							}),
						);
					expect(layouts, `${width}px viewport, ${fontSize}px root text`).toHaveLength(4);
					for (const { bounds, boxes } of layouts) {
						const context = `${width}px viewport, ${fontSize}px root text`;
						expect(boxes, context).toHaveLength(8);
						expect(bounds.left, context).toBeGreaterThanOrEqual(0);
						expect(bounds.right, context).toBeLessThanOrEqual(width);
						for (const [index, box] of boxes.entries()) {
							expect(box.width, context).toBeGreaterThan(0);
							expect(box.height, context).toBeGreaterThan(0);
							expect(box.left, context).toBeGreaterThanOrEqual(bounds.left);
							expect(box.right, context).toBeLessThanOrEqual(bounds.right + 0.5);
							expect(box.top, context).toBeGreaterThanOrEqual(bounds.top);
							expect(box.bottom, context).toBeLessThanOrEqual(bounds.bottom + 0.5);
							for (const other of boxes.slice(index + 1)) {
								expect(
									box.right <= other.left ||
										other.right <= box.left ||
										box.bottom <= other.top ||
										other.bottom <= box.top,
									context,
								).toBe(true);
							}
						}
					}
				}
			}
		} finally {
			await browser.close();
		}
	},
	30_000,
);
