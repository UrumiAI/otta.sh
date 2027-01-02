/**
 * Merchant-side returns on the Orders console (issue #826).
 *
 * A shipped order can record returned units, restock them, and refund from the
 * same action. The spec ships a paid seeded order, records a return, and checks
 * History names what came back.
 */
import type { Page } from "@playwright/test";
import {
	ADMIN_SHELL_TIMEOUT_MS,
	consoleScreenUrl,
	expect,
	skipWithoutOrders,
	test,
} from "./harness.js";

async function openOrders(page: Page): Promise<void> {
	await page.goto(consoleScreenUrl("/orders"));
	await expect(page.getByTestId("orders-intro")).toBeVisible({ timeout: ADMIN_SHELL_TIMEOUT_MS });
	await expect(page.getByText("Loading orders…")).toHaveCount(0, {
		timeout: ADMIN_SHELL_TIMEOUT_MS,
	});
}

test.describe("recording a return on the Orders console", () => {
	test.slow();

	test("a shipped order can record a return, and History shows it", async ({ adminPage }, info) => {
		await openOrders(adminPage);
		const links = adminPage.getByTestId("order-link");
		await skipWithoutOrders(info, await links.count());

		const count = Math.min(await links.count(), 12);
		let shipped = false;
		for (let index = 0; index < count; index++) {
			await openOrders(adminPage);
			await adminPage.getByTestId("order-link").nth(index).click();
			await expect(adminPage.getByTestId("detail-heading")).toBeVisible();

			const process = adminPage.getByTestId("transition-processing");
			if ((await process.count()) > 0) {
				await process.click();
				await expect(adminPage.getByTestId("detail-state-pill")).toContainText("processing", {
					timeout: 15_000,
				});
			}

			await adminPage.getByTestId("tab-fulfilment").click();
			const carrier = adminPage.getByTestId("fulfil-carrier");
			if ((await carrier.count()) === 0) continue;
			await carrier.fill("UPS");
			await adminPage.getByTestId("fulfil-tracking").fill("1Z-RETURN");
			await adminPage.getByTestId("fulfil-submit").click();
			await expect(adminPage.getByTestId("detail-fulfilment")).toBeVisible({ timeout: 15_000 });
			shipped = true;
			break;
		}
		if (!shipped) {
			await skipWithoutOrders(info, 0);
			return;
		}

		await adminPage.getByTestId("tab-order").click();
		const returnGroup = adminPage.getByTestId("detail-record-return");
		await expect(returnGroup).toBeVisible({ timeout: 15_000 });
		const qty = adminPage.locator("[data-testid^='return-qty-']").first();
		await qty.fill("1");
		await adminPage.getByTestId("return-reason").fill("too small");
		await adminPage.getByTestId("record-return").click();
		await adminPage.getByTestId("otta-confirm-yes").click();
		await expect(adminPage.getByTestId("detail-returns")).toBeVisible({ timeout: 15_000 });

		await adminPage.getByTestId("tab-history").click();
		await expect(adminPage.getByTestId("detail-timeline")).toContainText("Items returned");
		await expect(adminPage.getByTestId("detail-timeline")).toContainText("too small");
	});
});
