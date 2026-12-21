/**
 * #790 on Postgres: a forward cursor inside a one-millisecond run resumes from the
 * host's own page cursor, and walks the run in the DATABASE's order.
 *
 * The page cursor is EmDash's `(createdAt, id)` seek, done in SQL: on Postgres the
 * `createdAt` bound is compared as jsonb and the id by the database's collation —
 * the same collation its `orderBy` sorts by, which need not be JavaScript's. The
 * order ids here mix case and punctuation so that, under a linguistic collation
 * (ICU `en-US`), the database orders them differently from JavaScript: a resume
 * that compared ids in JavaScript, or seeked by one order and sorted by another,
 * would skip rows here. The run is several pages long, so the walk resumes from
 * stored page cursors many times before it finishes.
 *
 * Postgres-only (`process.env.PG_CONNECTION_STRING`).
 */
import {
	collectionOf,
	ORDER_SKU_INDEX_COLLECTION,
	ORDERS_COLLECTION,
	orderSkuIndexId,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makePgStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { runCommerceSweeps, SWEEP_TASK_NAME } from "../src/cron/index.js";
import { BACKGROUND_WORK_KEY } from "../src/cron/background-work-setting.js";
import {
	DAY_MS,
	memoryCursors,
	MINUTE_MS,
	placeOrder,
	recordingSender,
	sweepContext,
	type CallCounter,
} from "./cron-sweep-fixtures.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const PG = process.env.PG_CONNECTION_STRING !== undefined;
const FREE = 30;
const NOW = new Date("2026-09-20T12:00:00.000Z");
const AT = new Date(NOW.getTime() - 10 * MINUTE_MS);
/** Three pages of the host's 100: the place is found again by page cursor. */
const RUN = 300;
/** Measured on SQLite: about four rows a tick. */
const WITHIN = 150;
/** Ordered differently by JavaScript and by a linguistic collation. */
const PREFIXES = ["a_", "A-", "a-", "B_", "b."] as const;

describe.skipIf(!PG)("order-sku-index over a one-millisecond run, on Postgres (#790)", () => {
	let db: Awaited<ReturnType<typeof makePgStorage>> | undefined;
	let storage: StorageAccess;

	beforeAll(async () => {
		db = await makePgStorage(commerceStorageLayout());
		storage = db.storage;
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
	}, 120_000);

	afterAll(async () => {
		vi.restoreAllMocks();
		await db?.close();
	});

	test("every order of the run is indexed, resuming from stored page cursors", async (context) => {
		const pointerIds: string[] = [];
		for (let i = 0; i < RUN; i++) {
			if (i === PREFIXES.length) {
				// The point of the case: the database orders these ids differently from
				// JavaScript. Under a bytewise collation (C, or musl's) it would pass without
				// testing that; CI's `postgres:16` image runs en_US.utf8, which does differ.
				const first = await collectionOf<{ createdAt: string }>(storage, ORDERS_COLLECTION).query({
					where: { createdAt: AT.toISOString() },
					orderBy: { createdAt: "asc" },
					limit: 100,
				});
				const inDb = first.items.map((item) => item.id);
				if (inDb.join() === inDb.toSorted().join()) {
					context.skip(
						`this database orders ${inDb.join(", ")} as JavaScript does (a bytewise collation): it cannot show collation safety — run it against a linguistic one (e.g. en_US.utf8, or ICU en-US)`,
					);
				}
			}
			const tag = `${PREFIXES[i % PREFIXES.length]!}${String(i).padStart(3, "0")}`;
			const placed = await placeOrder(storage, tag, new Date(NOW.getTime() + DAY_MS), AT);
			const pointerId = orderSkuIndexId(placed.sku.toLowerCase(), placed.id);
			await collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).delete(pointerId);
			pointerIds.push(pointerId);
		}
		const cursors = memoryCursors();
		const counter: CallCounter = { calls: 0 };
		const ctx = sweepContext(storage, counter, { [BACKGROUND_WORK_KEY]: FREE });
		const trail: string[] = [];
		const pages = new Set<string>();
		let finished = false;
		for (let tick = 0; tick < WITHIN && !finished; tick++) {
			counter.calls = 0;
			const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
				cursors,
				emailSender: recordingSender([]),
				now: new Date(NOW.getTime() + tick * MINUTE_MS),
			});
			const leg = summary.legs.find((entry) => entry.leg === "order-sku-index");
			expect(leg?.ok, leg?.error).toBe(true);
			const page = await cursors.read("order-sku-index:page");
			if (page !== null) pages.add(page);
			trail.push(
				`tick ${String(tick)}: ${String(leg?.count)}${leg?.incomplete === true ? " more" : ""} ${String(await cursors.read("order-sku-index"))} ${String(page)}`,
			);
			finished =
				leg !== undefined &&
				leg.notDue !== true &&
				leg.deferred !== true &&
				leg.incomplete !== true;
		}
		expect(finished, trail.join("\n")).toBe(true);
		// One page cursor per page of the run the walk got past (the first page needs none).
		expect(
			pages.size,
			`never resumed from a stored page cursor\n${trail.join("\n")}`,
		).toBeGreaterThan(1);
		const found = await Promise.all(
			pointerIds.map((id) => collectionOf(storage, ORDER_SKU_INDEX_COLLECTION).get(id)),
		);
		expect(pointerIds.filter((_, i) => found[i] === null)).toEqual([]);
	}, 600_000);
});
