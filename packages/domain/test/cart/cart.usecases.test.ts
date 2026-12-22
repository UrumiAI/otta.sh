import fc from "fast-check";
import {
	addLine,
	cartMutationKey,
	createCart,
	getCart,
	removeLine,
	updateLine,
} from "@urumi.ai/otta-domain";
import { currency, idempotencyKey, sku } from "@urumi.ai/otta-domain";
import { describe, expect, test } from "vitest";
import { makeFakeCartHarness } from "./fake-harness.js";

const USD = currency("USD");

// #608, #609. Each request hits both carts with the same key,
// then replays. Only the first accepted add per cart may move inventory.
test("two carts independently merge, cap, replay and release one SKU", async () => {
	const qty = fc.integer({ min: 1, max: 6 });
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 20 }),
			fc.array(fc.tuple(qty, qty), { minLength: 2, maxLength: 8 }),
			fc.constantFrom("physical" as const, "digital" as const),
			async (maxLineQty, rounds, kind) => {
				const h = makeFakeCartHarness();
				const deps = { ...h.deps, maxLineQty };
				const stock = 2 * maxLineQty;
				await h.seedStock("sku", stock);
				const carts = [await createCart(deps, USD), await createCart(deps, USD)] as const;
				const held = [0, 0] as [number, number];
				for (const [index, quantities] of rounds.entries()) {
					const key = idempotencyKey("shared-" + String(index));
					for (const i of [0, 1] as const) {
						const cartId = carts[i];
						const add = () => addLine(deps, cartId, sku("sku"), null, quantities[i], key, kind);
						const merged = held[i] + quantities[i];
						const result = await add();
						if (merged > maxLineQty) {
							expect(result).toEqual({ ok: false, reason: "QTY_TOO_LARGE" });
							expect(await h.cartStore.recordedMutation(cartMutationKey(cartId, key))).toBeNull();
						} else {
							held[i] = merged;
							expect(result).toMatchObject({ ok: true, line: { cartId, qty: merged } });
						}
						expect(await add()).toEqual(result);
						const lines = (await getCart(deps, cartId))?.lines;
						expect(lines?.map((l) => l.qty)).toEqual(held[i] ? [held[i]] : []);
						expect(await h.onHand("sku")).toBe(
							stock - (kind === "physical" ? held[0] + held[1] : 0),
						);
					}
				}
				for (const cartId of carts) {
					const line = (await getCart(deps, cartId))?.lines[0];
					if (line)
						expect(await removeLine(deps, cartId, line.lineId, idempotencyKey("remove"))).toEqual({
							ok: true,
						});
					expect((await getCart(deps, cartId))?.lines).toEqual([]);
				}
				expect(await h.onHand("sku")).toBe(stock);
			},
		),
	);
});

// B1 extras beyond the shared contract: the not-found guards the HTTP layer
// reflects and the price-free line shape.
describe("cart use-cases (fake)", () => {
	test("a mutation on an unknown cart is CART_NOT_FOUND", async () => {
		const h = makeFakeCartHarness();
		const res = await addLine(h.deps, "no-such-cart", sku("SKU-1"), null, 1, idempotencyKey("k1"));
		expect(res).toEqual({ ok: false, reason: "CART_NOT_FOUND" });
	});

	test("updating an unknown line is LINE_NOT_FOUND", async () => {
		const h = makeFakeCartHarness();
		const cartId = await createCart(h.deps, USD);
		const res = await updateLine(h.deps, cartId, "no-such-line", 2, idempotencyKey("k1"));
		expect(res).toEqual({ ok: false, reason: "LINE_NOT_FOUND" });
	});

	test("removing an unknown line is an idempotent no-op", async () => {
		const h = makeFakeCartHarness();
		const cartId = await createCart(h.deps, USD);
		const res = await removeLine(h.deps, cartId, "no-such-line", idempotencyKey("k1"));
		expect(res).toEqual({ ok: true });
	});

	test("an add DECIDED out of stock retires its own claim — and only that one (QA U-16)", async () => {
		const h = makeFakeCartHarness();
		await h.seedStock("SKU-1", 1);
		const cartId = await createCart(h.deps, USD);
		const retired: Array<[string, string]> = [];
		const original = h.cartStore.abandonClaim.bind(h.cartStore);
		h.cartStore.abandonClaim = async (cart, key) => {
			retired.push([cart, key]);
			return original(cart, key);
		};

		const oos = await addLine(h.deps, cartId, sku("SKU-1"), null, 2, idempotencyKey("k-oos"));
		const ok = await addLine(h.deps, cartId, sku("SKU-1"), null, 1, idempotencyKey("k-ok"));

		expect(oos).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
		expect(ok.ok).toBe(true);
		expect(retired).toEqual([[cartId, cartMutationKey(cartId, idempotencyKey("k-oos"))]]);
	});

	test("retiring the claim is BEST-EFFORT: if it throws, the add still answers OUT_OF_STOCK", async () => {
		// The refusal is already decided; the retirement only spares the sweep a
		// read. A contended or failed write must not turn a clean "not enough
		// stock" into a 500 or a BUSY.
		const h = makeFakeCartHarness();
		await h.seedStock("SKU-1", 1);
		const cartId = await createCart(h.deps, USD);
		h.cartStore.abandonClaim = async () => {
			throw new Error("storage contended");
		};
		{
			const oos = await addLine(h.deps, cartId, sku("SKU-1"), null, 2, idempotencyKey("k1"));
			expect(oos).toEqual({ ok: false, reason: "OUT_OF_STOCK" });
			expect(h.logger.entries).toHaveLength(1);
			expect(h.logger.entries[0]).toMatchObject({
				level: "warn",
				fields: { error: { name: "Error", message: "storage contended" } },
			});
			expect(await h.onHand("SKU-1")).toBe(1);
		}
	});

	test("a line snapshots no price and carries its live reservation state", async () => {
		const h = makeFakeCartHarness();
		await h.seedStock("SKU-1", 5);
		const cartId = await createCart(h.deps, USD);
		const res = await addLine(h.deps, cartId, sku("SKU-1"), "prod-1", 3, idempotencyKey("k1"));
		if (!res.ok) throw new Error("add must succeed");
		expect(res.line).toMatchObject({ sku: "SKU-1", productId: "prod-1", qty: 3 });
		expect(res.line.reservationState).toBe("held");
		expect(res.line).not.toHaveProperty("price");
		expect(res.line).not.toHaveProperty("unitPriceCents");
	});
});
