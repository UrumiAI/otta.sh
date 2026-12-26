/**
 * The cron tick's CADENCE and TIME BUDGET, over a real document store.
 *
 * WHY THIS SUITE EXISTS. End-to-end QA found two compounding defects in the
 * commerce sweep. The task was due every fifteen minutes while the site's Worker
 * cron fires every minute, so a fifteen-minute hold actually lasted up to thirty
 * and a queued email waited up to fifteen. And the nine legs ran back to back
 * inside ONE host hook that the host abandons after 5000 ms: the dev log showed
 * `expire-holds 18`, `expire-orders 14`, then `Hook timeout after 5000ms` — so the
 * outbox and the five completers after it never ran at all, on every tick.
 *
 * So this suite pins: the task is due every minute; the hook's timeout is
 * declared rather than inherited; the tick spends at most its budget, which sits
 * below that timeout; the customer-visible legs run first, taking turns to lead; a leg the budget did
 * not reach is reported `deferred` (not failed) and runs on the next tick; the
 * expiry legs take bounded bites so a backlog drains over several ticks; and the
 * heavy scan legs keep the fifteen-minute cadence that bounds their read cost.
 *
 * TIME IS SIMULATED, NOT SLEPT. The tick measures its budget with an injected
 * millisecond clock, and the "slow" storage below advances that clock on every
 * collection call — the same thing a slow D1 round trip does to the real one —
 * so a case can stage a five-second backlog in a few milliseconds of wall time.
 *
 * In-process rather than inside workerd because every case here needs to control
 * the tick's own clock and bookkeeping, which the isolate's boot-scoped context
 * makes impossible from outside; `cron-sweeps.sandbox.test.ts` drives the same
 * `runCommerceSweeps` through the real isolate.
 */
import {
	cents,
	currency,
	EmailSendTimeoutError,
	idempotencyKey,
	orderId as toOrderId,
	productId as toProductId,
	reservationId as toReservationId,
	sku as toSku,
	type EmailSender,
	type SendEmailInput,
} from "@urumi.ai/otta-domain";
import { CountingIdGen, FixedClock } from "@urumi.ai/otta-domain/testing";
import {
	CART_ADD_CLAIM_MAX_AGE_MS,
	CART_MUTATION_INDEX_COLLECTION,
	CARTS_COLLECTION,
	collectionOf,
	EmdashCartStore,
	EmdashInventoryStore,
	EmdashOrderStore,
	EmdashProductCommerceStore,
	INVENTORY_COLLECTION,
	ORDERS_COLLECTION,
	PRODUCT_COMMERCE_COLLECTION,
	RESERVATION_INDEX_COLLECTION,
	RESERVATION_KEYS_COLLECTION,
	systemClock,
	uuidIdGen,
	type CartDoc,
	type CartExpiryPosition,
	type InventoryDoc,
	type OrderDoc,
	type ProductCommerceDoc,
	type ReservationIndexDoc,
	type ReservationKeyDoc,
	type StorageAccess,
} from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
	ACTIVATE_SCHEDULE_BUDGET_MS,
	BOOTSTRAP_RETRY_COOLDOWN_MS,
	bootstrapSweepTask,
	createActivateHandler,
	createCronHandler,
	ensureSweepTaskScheduled,
	MAINTENANCE_LEG_INTERVAL_MS,
	MAINTENANCE_LEGS,
	resetSweepBootstrapForTest,
	withSweepBootstrap,
	runCommerceSweeps,
	SWEEP_EMAIL_SEND_TIMEOUT_MS,
	SWEEP_HOOK_TIMEOUT_MS,
	SWEEP_LEGS,
	SWEEP_SCHEDULE,
	SWEEP_TASK_NAME,
	SWEEP_TICK_BUDGET_MS,
	SWEEP_TICK_QUERY_BUDGET,
	SWEEP_TICK_RESERVE_MS,
	type CommerceSweepOptions,
	type CommerceSweepSummary,
	type SweepCursorStore,
	type SweepLeg,
	type SweepLegOutcome,
} from "../src/cron/index.js";
import {
	BACKGROUND_WORK_KEY,
	BACKGROUND_WORK_PRESETS,
	DEFAULT_BACKGROUND_WORK,
	MIN_BACKGROUND_WORK,
} from "../src/cron/background-work-setting.js";
import {
	batchesFor,
	CRITICAL_LEGS,
	INDEX_LAYOUT,
	minimumQueryBudget,
	STARVING_TICKS,
} from "../src/cron/sweeps.js";
import { LegBudget, SweepQueryCeilingError, TickBudget } from "../src/cron/tick-budget.js";
import plugin from "../src/plugin.js";
import type { PluginContext } from "../src/types.js";
import { fakeCms, memoryKv, seededRandom } from "./cron-sweep-fixtures.js";
import { bookmarkRow, optionsKv } from "./helpers/options-kv.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

let storage: StorageAccess;

beforeAll(async () => {
	({ storage } = await makeSqliteStorage(commerceStorageLayout()));
}, 120_000);

describe("the sweep's schedule and timeout are pinned", () => {
	test("the task is due every minute, matching the site's Worker cron", () => {
		// A fifteen-minute task under a one-minute trigger is what stretched a
		// fifteen-minute hold to thirty. Holds and the outbox need the trigger's
		// own resolution.
		expect(SWEEP_SCHEDULE).toBe("* * * * *");
	});

	test("the cron hook DECLARES its timeout, and the tick budget sits below it with headroom", () => {
		// Inheriting the host default made the bound invisible; declaring it is what
		// lets the budget be derived from — and tested against — the real limit.
		expect(plugin.hooks?.cron?.timeout).toBe(SWEEP_HOOK_TIMEOUT_MS);
		// The headroom between the budget and the hook's timeout must hold one whole
		// email send plus the trailing reserve: a send is the one unit whose
		// duration is set by someone else, and it is capped at exactly this.
		expect(SWEEP_HOOK_TIMEOUT_MS - SWEEP_TICK_BUDGET_MS).toBeGreaterThanOrEqual(
			SWEEP_EMAIL_SEND_TIMEOUT_MS + SWEEP_TICK_RESERVE_MS,
		);
	});

	test("the per-tick query budget fits Workers Free's 50 D1 queries per invocation", () => {
		// Cloudflare: 50 D1 queries (and 50 subrequests) per Worker invocation on
		// Free, 1000 on Paid. The host's executor, its scheduled-publishing pass and
		// the task bookkeeping share that invocation, so the sweep keeps 20 back.
		expect(SWEEP_TICK_QUERY_BUDGET).toBeLessThanOrEqual(30);
	});

	test("the critical legs come first in the summary, expiry before the coupon sweeper, and only housekeeping is on the slow cadence", () => {
		expect(SWEEP_LEGS.slice(0, 3)).toEqual([...CRITICAL_LEGS]);
		expect(SWEEP_LEGS.indexOf("expire-orders")).toBeLessThan(SWEEP_LEGS.indexOf("coupon-orphans"));
		// The nine scans, and (QA2 M2) the sign-in challenge prune — housekeeping a
		// customer never waits on.
		expect([...MAINTENANCE_LEGS].toSorted()).toEqual(
			[
				// ADR-0044: its window is days; its idle run is a due check.
				"cod-auto-cancel",
				"coupon-orphans",
				"coupon-recount",
				"order-sku-index",
				"product-orphans",
				"prune-carts",
				"product-reconcile",
				"prune-challenges",
				"reporting-heal",
				"sku-transfers",
				"stranded-holds",
			].toSorted(),
		);
		expect(MAINTENANCE_LEG_INTERVAL_MS).toBe(15 * MINUTE_MS);
	});
});

describe("the tick's time budget", () => {
	test("slow early work never starves the rest: the tick stops inside its budget and defers, and the next tick resumes", async () => {
		const suffix = `slow-${crypto.randomUUID()}`;
		// The QA shape: an expiry backlog whose per-call latency adds up to more than
		// the hook's whole timeout.
		const holds = await seedExpiredHolds(suffix, 30);
		const clock = new SimulatedClock();
		const sent: SendEmailInput[] = [];
		const options = baseOptions({
			tickClock: clock.read,
			emailSender: recordingSender(sent),
		});
		const ctx = context(slowStorage(storage, clock, 40));

		const first = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, options);
		// Within the BUDGET itself, not merely the hook: the check before each unit
		// allows for the slowest unit seen so far plus the trailing reserve.
		expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
		// The outbox ran (first, and not starved by the backlog behind it).
		expect(outcome(first, "order-emails").deferred).toBeUndefined();
		// The backlog took a bite, not the whole tick's life.
		const holdsLeg = outcome(first, "expire-holds");
		expect(holdsLeg.ok).toBe(true);
		expect(holdsLeg.incomplete).toBe(true);
		expect(holdsLeg.count).toBeGreaterThan(0);
		expect(holdsLeg.count).toBeLessThan(holds.length);
		// Whatever the budget did not reach is DEFERRED, which is not a failure.
		for (const entry of first.legs)
			expect({ leg: entry.leg, ok: entry.ok }).toEqual({ leg: entry.leg, ok: true });
		expect(first.legs.map((entry) => entry.leg)).toEqual([...SWEEP_LEGS]);

		// The next ticks pick up where this one stopped, until the backlog is gone.
		let reclaimed = holdsLeg.count;
		for (let i = 0; i < 60 && reclaimed < holds.length; i++) {
			clock.reset();
			const next = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, options);
			expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
			reclaimed += outcome(next, "expire-holds").count;
		}
		expect(reclaimed).toBe(holds.length);
		const s = stores();
		expect(await s.inventory.getOnHand(toSku(`BUDGET-${suffix}`))).toBe(holds.length);
	}, 120_000);

	test("a slow outbox is cut off BEFORE a claim, does not starve the expiries, and the unsent mail goes out on later ticks", async () => {
		const suffix = `mail-${crypto.randomUUID()}`;
		for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) await placePaidOrder(`${suffix}-${String(n)}`);
		const clock = new SimulatedClock();
		const sent: SendEmailInput[] = [];
		// Each send costs 1.5 s: the outbox's share of the tick holds a few (and the
		// second pass a few more of what the other legs left), and the rest wait for
		// the next tick rather than overrunning this one.
		const options = baseOptions({
			tickClock: clock.read,
			emailSender: recordingSender(sent, () => clock.advance(1500)),
		});

		const first = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		const firstSent = sent.filter((input) => String(input.data.orderId).includes(suffix));
		expect(firstSent.length).toBeLessThan(8);
		expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
		expect(outcome(first, "order-emails").incomplete).toBe(true);
		// A slow outbox takes its share, not the tick: the expiries still ran.
		expect(outcome(first, "expire-holds").deferred).toBeUndefined();
		expect(outcome(first, "expire-orders").deferred).toBeUndefined();

		for (let i = 0; i < 6; i++) {
			clock.reset();
			await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		}
		const allSent = sent.filter((input) => String(input.data.orderId).includes(suffix));
		expect(new Set(allSent.map((input) => input.data.orderId)).size).toBe(8);
	}, 120_000);

	test("a provider that hangs for 30 s is cut off by the send timeout, inside the budget", async () => {
		const suffix = `hang-${crypto.randomUUID()}`;
		await placePaidOrder(`${suffix}-1`);
		await placePaidOrder(`${suffix}-2`);
		const clock = new SimulatedClock();
		const timeouts: number[] = [];
		// The real sender aborts its request at `requestTimeoutMs`; this one models a
		// provider that would answer after 30 s, honouring the abort exactly.
		// No injected `emailSender`: the leg builds its sender from the factory, the
		// path production takes, and hands it the per-send timeout.
		const options: CommerceSweepOptions = {
			cursors: memoryCursors(),
			queryBudget: 100_000,
			tickClock: clock.read,
			emailSenderFactory: async (requestTimeoutMs) => ({
				async send() {
					const timeout = requestTimeoutMs();
					timeouts.push(timeout);
					clock.advance(Math.min(30_000, timeout));
					throw new EmailSendTimeoutError(timeout);
				},
			}),
		};

		const summary = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		expect(timeouts.length).toBeGreaterThan(0);
		for (const timeout of timeouts) {
			expect(timeout).toBeGreaterThan(0);
			expect(timeout).toBeLessThanOrEqual(SWEEP_EMAIL_SEND_TIMEOUT_MS);
		}
		expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
		// Not starved by the hang either.
		expect(outcome(summary, "expire-holds").deferred).toBeUndefined();
		// ADR-0031: `ctx.email` has no idempotency key, so a timed-out send may have
		// gone — it is COUNTED (one attempt), never an uncounted timeout.
		for (const entry of await outboxOf(`${suffix}-1`)) {
			expect(entry.attempts).toBe(1);
			expect(entry.timeouts ?? 0).toBe(0);
		}
	}, 120_000);

	test("expired holds are still released while the email provider hangs", async () => {
		const suffix = `hang-holds-${crypto.randomUUID()}`;
		await seedExpiredHolds(suffix, 40);
		const clock = new SimulatedClock();
		const cursors = memoryCursors();
		const start = Date.now();
		const released: number[] = [];
		for (let tick = 0; tick < 3; tick++) {
			await placePaidOrder(`${suffix}-${tick}`);
			clock.reset();
			const summary = await runCommerceSweeps(
				context(slowStorage(storage, clock, 20)),
				SWEEP_TASK_NAME,
				{
					cursors,
					queryBudget: 600,
					now: new Date(start + tick * MINUTE_MS),
					tickClock: clock.read,
					emailSenderFactory: async (requestTimeoutMs) => ({
						async send() {
							const timeout = requestTimeoutMs();
							clock.advance(Math.min(30_000, timeout));
							throw new EmailSendTimeoutError(timeout);
						},
					}),
				},
			);
			expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
			released.push(outcome(summary, "expire-holds").count);
		}
		expect(Math.min(...released)).toBeGreaterThanOrEqual(8);
	}, 120_000);

	// The floors are what a tick released before the listing kept room for each hold it found.
	test.each([
		{ emails: 5, sendMs: 1000, delay: 10, floor: 16, through: "a sender" },
		{ emails: 5, sendMs: 1000, delay: 10, floor: 16, through: "ctx.http" },
		{ emails: 10, sendMs: 400, delay: 20, floor: 3, through: "a sender" },
	])(
		"$emails sends of $sendMs ms through $through leave a tick time to release holds at $delay ms a storage call",
		async ({ emails, sendMs, delay, floor, through }) => {
			const suffix = `slow-sends-${crypto.randomUUID()}`;
			await seedExpiredHolds(suffix, 60);
			const clock = new SimulatedClock();
			const cursors = memoryCursors();
			const ctx = context(slowStorage(storage, clock, delay));
			const respond = async () => {
				clock.advance(sendMs);
				return new Response();
			};
			const host = { ...ctx, http: { ...ctx.http, fetch: respond } } as PluginContext;
			const start = Date.now();
			const released: number[] = [];
			for (let tick = 0; tick < 3; tick++) {
				for (let n = 0; n < emails; n++) await placePaidOrder(`${suffix}-${tick}-${n}`);
				clock.reset();
				const summary = await runCommerceSweeps(host, SWEEP_TASK_NAME, {
					cursors,
					queryBudget: 600,
					now: new Date(start + tick * MINUTE_MS),
					tickClock: clock.read,
					// The factory is handed the tick's own context, as the real sender is.
					emailSenderFactory: async (_requestTimeoutMs, tickCtx) => ({
						async send() {
							if (through === "ctx.http") await tickCtx.http!.fetch("https://mail.example.test/");
							else await respond();
						},
					}),
				});
				expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
				released.push(outcome(summary, "expire-holds").count);
			}
			expect(Math.min(...released)).toBeGreaterThanOrEqual(floor);
			// Drain the rest so later cases start clean.
			await runCommerceSweeps(
				context(storage),
				SWEEP_TASK_NAME,
				baseOptions({ expiryBatchLimit: 100 }),
			);
		},
		120_000,
	);

	test("a slow-but-working provider (2 s a send) DELIVERS — the send cap leaves room for it", async () => {
		const suffix = `twosec-${crypto.randomUUID()}`;
		await placePaidOrder(`${suffix}-1`);
		const clock = new SimulatedClock();
		const options: CommerceSweepOptions = {
			cursors: memoryCursors(),
			queryBudget: 100_000,
			tickClock: clock.read,
			emailSenderFactory: async (requestTimeoutMs) => ({
				async send() {
					const timeout = requestTimeoutMs();
					clock.advance(Math.min(2000, timeout));
					if (timeout < 2000) throw new EmailSendTimeoutError(timeout);
				},
			}),
		};
		for (let tick = 0; tick < 3; tick++) {
			clock.reset();
			await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
			if ((await outboxOf(`${suffix}-1`)).every((entry) => entry.status === "sent")) break;
		}
		const entries = await outboxOf(`${suffix}-1`);
		expect(entries.length).toBeGreaterThan(0);
		for (const entry of entries) expect(entry.status).toBe("sent");
	}, 120_000);

	test("a 2 s provider whose sends the TICK cuts short is COUNTED per send, never as uncounted timeouts (ADR-0031)", async () => {
		const suffix = `cutshort-${crypto.randomUUID()}`;
		await placePaidOrder(`${suffix}-1`);
		const clock = new SimulatedClock();
		const given: number[] = [];
		const options: CommerceSweepOptions = {
			cursors: memoryCursors(),
			queryBudget: 100_000,
			// A tick with little time: the outbox's share leaves < 2 s per send, so
			// every send is cut short by US, never given its full cap.
			budgetMs: 2500,
			tickClock: clock.read,
			emailSenderFactory: async (requestTimeoutMs) => ({
				async send() {
					const timeout = requestTimeoutMs();
					given.push(timeout);
					clock.advance(Math.min(2000, timeout));
					if (timeout < 2000) throw new EmailSendTimeoutError(timeout);
				},
			}),
		};
		const start = Date.now();
		for (let tick = 0; tick < 5; tick++) {
			clock.reset();
			await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, {
				...options,
				// A minute in which the outbox does not lead.
				now: new Date(start + (3 * tick + 1) * MINUTE_MS),
			});
		}
		expect(given.length).toBeGreaterThan(0);
		for (const timeout of given) expect(timeout).toBeLessThan(SWEEP_EMAIL_SEND_TIMEOUT_MS);
		// ADR-0031: a cut-short send may still have been delivered, and no provider
		// can dedupe its retry — each one spends an attempt (bounded by maxAttempts),
		// and nothing is recorded as an uncounted timeout.
		for (const entry of await outboxOf(`${suffix}-1`)) {
			expect(entry.timeouts ?? 0).toBe(0);
			expect(entry.attempts).toBe(given.length);
		}
		// Drain it with a full tick so later cases start clean.
		await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, baseOptions());
	}, 120_000);

	test("a row that ALWAYS times out does not keep a second due row from going out", async () => {
		const suffix = `stuck-${crypto.randomUUID()}`;
		await placePaidOrder(`${suffix}-a`); // first in line, and it always times out
		await placePaidOrder(`${suffix}-b`);
		const clock = new SimulatedClock();
		const options: CommerceSweepOptions = {
			cursors: memoryCursors(),
			queryBudget: 100_000,
			tickClock: clock.read,
			emailSenderFactory: async (requestTimeoutMs) => ({
				async send(input) {
					if (String(input.data.orderId).endsWith("-a")) {
						clock.advance(requestTimeoutMs());
						throw new EmailSendTimeoutError(requestTimeoutMs());
					}
				},
			}),
		};
		for (let tick = 0; tick < 2; tick++) {
			clock.reset();
			await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		}
		for (const entry of await outboxOf(`${suffix}-b`)) expect(entry.status).toBe("sent");
		// The stuck one is backed off and still unparked. ADR-0031: its timeout is a
		// COUNTED attempt (it may have been delivered), not an uncounted timeout.
		for (const entry of await outboxOf(`${suffix}-a`)) {
			expect(entry.status).toBe("pending");
			expect(entry.attempts).toBe(1);
			expect(entry.timeouts ?? 0).toBe(0);
		}
	}, 120_000);

	test("a send that hangs BEFORE its request (e.g. the host's DNS lookup, deaf to our abort) is cut off by the timer", async () => {
		const suffix = `prereq-${crypto.randomUUID()}`;
		await placePaidOrder(`${suffix}-1`);
		const clock = new SimulatedClock();
		// A small budget so the real timer is short: the outbox's share leaves
		// ~600 ms for the send.
		const options: CommerceSweepOptions = {
			cursors: memoryCursors(),
			queryBudget: 100_000,
			budgetMs: 1000,
			tickClock: clock.read,
			emailSenderFactory: async () => ({
				send: () => new Promise<void>(() => {}), // never settles, ignores every signal
			}),
		};
		const started = Date.now();
		const summary = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(outcome(summary, "order-emails").count).toBe(0);
		// ADR-0031: the cut-off send is a counted attempt; the row is backed off, not
		// parked.
		for (const entry of await outboxOf(`${suffix}-1`)) {
			expect(entry.status).toBe("pending");
			expect(entry.attempts).toBe(1);
		}
	}, 120_000);

	test("the LIST is bounded: a large, slow hold backlog never reads whole inside the hook", async () => {
		const suffix = `list-${crypto.randomUUID()}`;
		await seedExpiredHolds(suffix, 30);
		const clock = new SimulatedClock();
		// 100 ms a call: listing all 30 holds with their per-row reads would by
		// itself outlast the hook's timeout.
		const ctx = context(slowStorage(storage, clock, 100));
		await runCommerceSweeps(ctx, SWEEP_TASK_NAME, baseOptions({ tickClock: clock.read }));
		expect(clock.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
		// Drain the rest so later cases start clean.
		await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			baseOptions({ expiryBatchLimit: 100 }),
		);
	}, 120_000);

	test("the tick stays inside its query budget, and defers the rest to the next tick", async () => {
		const suffix = `queries-${crypto.randomUUID()}`;
		await seedExpiredHolds(suffix, 12);
		await placePaidOrder(`${suffix}-1`);
		const counter = { calls: 0 };
		const options = { ...baseOptions(), queryBudget: SWEEP_TICK_QUERY_BUDGET };
		const ctx = context(countingStorage(storage, counter));

		const first = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, options);
		expect(counter.calls).toBeLessThanOrEqual(SWEEP_TICK_QUERY_BUDGET);
		expect(first.legs.some((entry) => entry.deferred === true || entry.incomplete === true)).toBe(
			true,
		);
		for (const entry of first.legs) expect(entry.ok).toBe(true);

		// Bite by bite, it all drains.
		let reclaimed = outcome(first, "expire-holds").count;
		for (let i = 0; i < 30 && reclaimed < 12; i++) {
			counter.calls = 0;
			const next = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, options);
			expect(counter.calls).toBeLessThanOrEqual(SWEEP_TICK_QUERY_BUDGET);
			reclaimed += outcome(next, "expire-holds").count;
		}
		expect(reclaimed).toBe(12);
	}, 120_000);
});

describe("the query budget is an operational setting (Background work per minute)", () => {
	/** No `queryBudget` override: these cases are about where the budget comes from. */
	function settingOptions(): CommerceSweepOptions {
		return { cursors: memoryCursors(), emailSender: recordingSender([]) };
	}

	test("the default is the Workers Free preset, with Free-sized batches", async () => {
		expect(DEFAULT_BACKGROUND_WORK).toBe(30);
		expect(BACKGROUND_WORK_PRESETS.map((preset) => preset.value)).toEqual([30, 600]);
		const summary = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, settingOptions());
		expect(summary.budget).toMatchObject({
			timeMs: SWEEP_TICK_BUDGET_MS,
			queries: 30,
			expiryBatch: 1,
			emailBatch: 1,
		});
	}, 120_000);

	test("the Workers Paid preset scales the budget and the batches; the time budget still applies", async () => {
		const summary = await runCommerceSweeps(
			context(storage, { [BACKGROUND_WORK_KEY]: 600 }),
			SWEEP_TASK_NAME,
			settingOptions(),
		);
		// Sized from the MEASURED unit costs (a hold flip is ~14 calls), not hoped.
		expect(summary.budget).toMatchObject({
			timeMs: SWEEP_TICK_BUDGET_MS,
			queries: 600,
			expiryBatch: 18,
			// 12: the email unit is 14 calls (the real sender's build is two kv reads
			// plus the tax options' "Display tax totals" read, issue #422, and its first
			// delivered send one "last sent" write, ADR-0031 / PR #418 review). It was 13
			// before the tax read, and 12 while the build read four and the provider
			// resolve three.
			emailBatch: 12,
		});
	}, 120_000);

	test("a Paid budget drains a backlog the Free one only nibbles", async () => {
		const suffix = `paid-${crypto.randomUUID()}`;
		// The size of backlog QA saw due in one tick.
		await seedExpiredHolds(suffix, 15);
		const summary = await runCommerceSweeps(
			context(storage, { [BACKGROUND_WORK_KEY]: 600 }),
			SWEEP_TASK_NAME,
			settingOptions(),
		);
		expect(outcome(summary, "expire-holds").count).toBe(15);
	}, 120_000);

	test("the setting is read once per tick, and that read counts against the budget", async () => {
		const counter = { calls: 0 };
		const ctx = context(countingStorage(storage, counter), { [BACKGROUND_WORK_KEY]: 600 }, () => {
			counter.calls++;
		});
		const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, settingOptions());
		// Every storage and kv call the tick made — the setting's own read among
		// them — is in the budget's count. (The cursors here are in memory.)
		expect(summary.budget.queriesUsed).toBe(counter.calls);
		expect(summary.budget.queriesUsed).toBeGreaterThan(0);
	}, 120_000);

	test("the floor is the Free preset, and it is pinned against the leg cost table", () => {
		expect(MIN_BACKGROUND_WORK).toBe(DEFAULT_BACKGROUND_WORK);
		// The smallest budget at which each critical leg can still start with one
		// unit inside its share, the reserve kept back — from LEG_QUERY_COSTS.
		expect(MIN_BACKGROUND_WORK).toBeGreaterThanOrEqual(minimumQueryBudget());
	});

	test("at the lowest allowed setting, every critical leg makes progress through a backlog on all of them", async () => {
		const suffix = `floor-${crypto.randomUUID()}`;
		await seedExpiredHolds(suffix, 6);
		for (const n of [1, 2, 3]) await placeExpirableOrder(`${suffix}-o${String(n)}`);
		for (const n of [1, 2, 3]) await placePaidOrder(`${suffix}-p${String(n)}`);
		const ctx = context(storage, { [BACKGROUND_WORK_KEY]: MIN_BACKGROUND_WORK });
		const progressed = new Set<string>();
		const start = Date.now();
		// One cursor store across the ticks, as `ctx.kv` is in production: the
		// fairness rule ages a passed-over leg from the state it keeps there.
		const cursors = memoryCursors();
		for (let minute = 0; minute < 6; minute++) {
			const summary = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
				cursors,
				emailSender: recordingSender([]),
				now: new Date(start + minute * MINUTE_MS),
			});
			expect(summary.budget.queries).toBe(MIN_BACKGROUND_WORK);
			for (const entry of summary.legs) if (entry.count > 0) progressed.add(entry.leg);
		}
		for (const leg of CRITICAL_LEGS) expect(progressed, leg).toContain(leg);
		// Drain the rest so later cases start clean.
		await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			baseOptions({ expiryBatchLimit: 100 }),
		);
	}, 120_000);

	test("a stored value outside the bounds is ignored for the Free preset, never trusted", async () => {
		for (const stored of [5, 10, 29, 100_000, "lots", -1]) {
			const summary = await runCommerceSweeps(
				context(storage, { [BACKGROUND_WORK_KEY]: stored }),
				SWEEP_TASK_NAME,
				settingOptions(),
			);
			expect(summary.budget.queries).toBe(30);
		}
	}, 120_000);
});

function down(): never {
	throw new Error("D1_ERROR: network connection lost");
}

/** How a tick's conditional bookmark calls fail. `lost`: another tick saves first. */
type Fault = "read" | "save" | "commit then throw" | "lost";
function breakBookmarks(
	h: { readonly bookmarks: ReturnType<typeof optionsKv> },
	fault: Fault | "all" | null,
) {
	h.bookmarks.before = async (method, key) => {
		if (method === "getVersioned" && (fault === "read" || fault === "all")) down();
		if (method !== "compareAndSet") return;
		if (fault === "save" || fault === "all") down();
		if (fault === "lost") await h.bookmarks.set(key, (await h.bookmarks.get(key)) ?? "");
	};
	h.bookmarks.after = (method) => {
		if (method === "compareAndSet" && fault === "commit then throw") down();
	};
}

/** `count` carts, each with one lapsed hold on a sku of its own (`LAPSED-<n>`). */
async function lapsedHolds(
	h: {
		readonly carts: EmdashCartStore;
		readonly inventory: EmdashInventoryStore;
		reserve(sku: string, key: string): Promise<string>;
		attach(sku: string, key: string, reservationId: string, cartId: string): Promise<void>;
	},
	count: number,
): Promise<void> {
	for (let n = 0; n < count; n++) {
		const id = await h.carts.create(currency("USD"));
		const sku = `LAPSED-${n}`;
		await h.inventory.seedOnHand(toSku(sku), 1);
		await h.carts.claimMutation({ cartId: id, key: idempotencyKey(sku), kind: "add" });
		await h.attach(sku, sku, await h.reserve(sku, sku), id);
	}
}

/** `OTTA_CRON_TRACE=1` prints each tick's queries, releases and maintenance units. */
function report(run: string, trace: unknown, effects: unknown) {
	if (process.env.OTTA_CRON_TRACE === "1")
		process.stdout.write(JSON.stringify({ run, effects, trace }) + "\n");
}

describe("multi-line cart expiry on the default Workers Free budget", () => {
	async function fixture(
		kv: "healthy" | "throws" | "stale" | number = "healthy",
		wrap?: (storage: StorageAccess) => StorageAccess,
		queries = DEFAULT_BACKGROUND_WORK,
	) {
		const db = await makeSqliteStorage(commerceStorageLayout());
		const now = new Date();
		const clock = new FixedClock(new Date(now.getTime() - HOUR_MS));
		const expired = new Date(now.getTime() - 30 * MINUTE_MS).toISOString();
		const inventory = new EmdashInventoryStore({ storage: db.storage, idGen: uuidIdGen, clock });
		const carts = new EmdashCartStore({
			storage: db.storage,
			inventory,
			idGen: new CountingIdGen("expiry-cart"),
			clock,
		});
		const cartId = await carts.create(currency("USD"));
		const counter = { calls: 0 };
		const cms = fakeCms();
		// The bookmarks: the host's conditional calls over real `options` rows. The
		// schedule below fails only the ordinary `get` and `set`.
		const bookmarks = optionsKv(db.db);
		const cursorKvCalls: string[] = [];
		const kvValues = new Map<string, unknown>([
			["cron:sweep:cursor:state", JSON.stringify({ cartExpiryPosition: { cartId: "stale" } })],
			...(queries === DEFAULT_BACKGROUND_WORK ? [] : [[BACKGROUND_WORK_KEY, queries] as const]),
		]);
		const random = typeof kv === "number" ? seededRandom(kv) : undefined;
		const freshContext = () => {
			const ctx = context(countingStorage(wrap?.(db.storage) ?? db.storage, counter));
			const mode =
				random === undefined
					? kv
					: (["healthy", "throws", "stale"] as const)[Math.floor(random() * 3)];
			return {
				...ctx,
				content: cms.access(() => counter.calls++),
				kv: {
					...ctx.kv,
					async get<T>(key: string): Promise<T | null> {
						counter.calls++;
						if (key.startsWith("cron:sweep:cursor:")) cursorKvCalls.push(key);
						if (mode === "throws") throw new Error("KV read unavailable");
						return (kvValues.get(key) as T | undefined) ?? null;
					},
					async set(key: string, value: unknown) {
						counter.calls++;
						if (key.startsWith("cron:sweep:cursor:")) cursorKvCalls.push(key);
						if (mode === "throws") throw new Error("KV write unavailable");
						if (mode === "healthy") kvValues.set(key, value);
					},
					async getVersioned<T>(key: string) {
						counter.calls++;
						return await bookmarks.getVersioned<T>(key);
					},
					async compareAndSet(key: string, revision: string | null, value: unknown) {
						counter.calls++;
						return await bookmarks.compareAndSet(key, revision, value);
					},
				},
			};
		};
		const shared = freshContext();
		let tickNumber = 0;
		async function tickSummary(ctx: "fresh" | "shared" = "fresh", tickClock?: () => number) {
			counter.calls = 0;
			const from = ctx === "fresh" ? freshContext() : shared;
			const summary = await runCommerceSweeps(from, SWEEP_TASK_NAME, {
				emailSender: recordingSender([]),
				now: new Date(now.getTime() + tickNumber++ * MINUTE_MS),
				...(tickClock === undefined ? {} : { tickClock }),
			});
			clock.advance(MINUTE_MS);
			expect(summary.budget.queries).toBe(queries);
			expect(summary.budget.queriesUsed).toBe(counter.calls);
			expect(counter.calls).toBeLessThanOrEqual(queries);
			return summary;
		}
		const tick = async () => outcome(await tickSummary(), "expire-holds");
		async function attach(sku: string, key: string, reservationId: string, id = cartId) {
			await carts.upsertLine({
				cartId: id,
				sku,
				productId: null,
				qty: 1,
				reservationId,
				expiresAt: expired,
				key: idempotencyKey(key),
			});
		}
		async function reserve(sku: string, key: string) {
			const held = await inventory.reserve(toSku(sku), 1, idempotencyKey(key));
			if (!held.ok) throw new Error(held.reason);
			return held.reservationId;
		}
		return {
			db,
			now,
			clock,
			expired,
			inventory,
			carts,
			cartId,
			tick,
			tickSummary,
			attach,
			reserve,
			cms,
			bookmarks,
			cursorKvCalls,
		};
	}

	const stateKey = "cron:sweep:cursor:state";

	async function displacedFixture(config: {
		queries?: number;
		aged?: boolean;
		waiting?: number;
		secondCandidate?: boolean;
		refused?: boolean;
		ceiling?: "due" | "flip" | "second-pass";
		throwFromA?: boolean;
		slowSettings?: boolean;
		slowSettingsRead?: number;
		knownDue?: boolean;
		rejectOutgoing?: boolean;
		rejectSecondBoundary?: boolean;
		interruptAfterRejection?: "first-call" | "after-token";
		flipErrorAfterRejection?: boolean;
	}) {
		const db = await makeSqliteStorage(commerceStorageLayout());
		const now = new Date("2026-09-01T12:00:00Z");
		const clock = new FixedClock(new Date(now.getTime() - HOUR_MS));
		const inventory = new EmdashInventoryStore({ storage: db.storage, idGen: uuidIdGen, clock });
		const carts = new EmdashCartStore({
			storage: db.storage,
			inventory,
			idGen: new CountingIdGen("fair-cart"),
			clock,
		});
		const docs = collectionOf<CartDoc>(db.storage, CARTS_COLLECTION);
		const aliases = new Map<string, string>();
		const keys = new Map<string, string>();
		const addCart = async (alias: string) => {
			const id = await carts.create(currency("USD"));
			await db.db
				.updateTable("_plugin_storage")
				.set({ created_at: new Date(clock.now().getTime() + aliases.size * 1000).toISOString() })
				.where("collection", "=", CARTS_COLLECTION)
				.where("id", "=", id)
				.execute();
			aliases.set(id, alias);
			return id;
		};
		const hold = async (cartId: string, key: string, line = false) => {
			const sku = toSku(key);
			await inventory.seedOnHand(sku, 1);
			await carts.claimMutation({ cartId, key: idempotencyKey(key), kind: "add" });
			const res = await inventory.reserve(sku, 1, idempotencyKey(key));
			if (!res.ok) throw new Error(res.reason);
			keys.set(res.reservationId, key);
			if (line)
				await carts.upsertLine({
					cartId,
					sku,
					productId: null,
					qty: 1,
					reservationId: res.reservationId,
					key: idempotencyKey(key),
					expiresAt: clock.now().toISOString(),
				});
		};
		const older = [];
		for (let n = 0; n < (config.waiting === undefined ? 1 : 2); n++) {
			const id = await addCart(`older-${n}`);
			await hold(id, `older-${n}`, true);
			const doc = (await docs.get(id))!;
			older.push({ id, doc });
			await docs.put(id, { ...doc, holdExpiresAt: null });
		}
		const w = config.waiting === undefined ? undefined : await addCart("waiting");
		if (w !== undefined) {
			for (let n = 0; n < (config.waiting ?? 0); n++) {
				await carts.claimMutation({
					cartId: w,
					key: idempotencyKey(`wait-${String(n).padStart(2, "0")}`),
					kind: "add",
				});
			}
		}
		const a = await addCart("A");
		const b = await addCart("B");
		await hold(a, "A1", w !== undefined);
		if (config.secondCandidate === true) {
			await hold(a, "A2");
			if (config.queries === undefined) {
				// Two pending claims use one probe each. Both fit before Free's attempt
				// loop and neither needs a new expiry token.
				const doc = (await docs.get(a))!;
				const mutations = { ...doc.mutations };
				for (const key of ["A1", "A2"]) {
					mutations[key] = { ...mutations[key]!, expiring: { at: now.toISOString(), token: key } };
				}
				await docs.put(a, { ...doc, mutations });
			}
		}
		await hold(b, "B1");
		const tail = await addCart("tail");
		// The page this budget's tick asks for. B, the tail and the later carts fill one
		// after A, with a cart to spare.
		const pageSize = batchesFor(config.queries ?? DEFAULT_BACKGROUND_WORK).expiry + 1;
		if (config.rejectSecondBoundary === true) {
			const later = [tail];
			while (later.length < pageSize) later.push(await addCart(`later-${later.length}`));
			for (const id of later) {
				await docs.put(id, { ...(await docs.get(id))!, holdExpiresAt: clock.now().toISOString() });
			}
		} else await hold(tail, "tail");
		const source = await docs.query({
			where: { holdExpiresAt: { lte: now.toISOString() } },
			limit: w === undefined ? 2 : 3,
		});
		expect(source.items.map(({ id }) => aliases.get(id))).toEqual(
			w === undefined ? ["A", "B"] : ["waiting", "A", "B"],
		);
		expect(source.cursor).toBeTypeOf("string");
		const afterA =
			config.rejectSecondBoundary === true
				? (await carts.readExpiryPage(now.toISOString(), 1)).cursor
				: undefined;
		const rejected =
			config.rejectSecondBoundary === true
				? (await carts.readExpiryPage(now.toISOString(), pageSize, afterA)).cursor
				: source.cursor;
		if (config.rejectSecondBoundary === true) {
			expect(afterA).toBeTypeOf("string");
			expect(rejected).toBeTypeOf("string");
		}
		for (const { id, doc } of older) await docs.put(id, doc);

		const kv = optionsKv(db.db);
		const trace: string[] = [];
		let ms = 0;
		let settingsReads = 0;
		let rejectedCount = 0;
		let refuseNextCall = false;
		let refusedCall = false;
		const countQuery = TickBudget.prototype.countQuery;
		// Exhaust the real counter at the chosen call, before the host sees it.
		const counter =
			config.interruptAfterRejection === undefined
				? undefined
				: vi
						.spyOn(TickBudget.prototype, "countQuery")
						.mockImplementation(function (this: TickBudget) {
							if (!refuseNextCall) return countQuery.call(this);
							refuseNextCall = false;
							refusedCall = true;
							const ceiling = vi.spyOn(this, "ceiling").mockReturnValue(this.queriesUsed());
							try {
								countQuery.call(this);
							} finally {
								ceiling.mockRestore();
							}
						});
		kv.before = (method, key) => {
			trace.push(`kv.${method} ${key}`);
		};
		if (config.queries !== undefined) await kv.set(BACKGROUND_WORK_KEY, config.queries);
		const ids = source.items.map(({ id }) => id);
		const initial: CartExpiryPosition = {
			cartId: ids[0],
			suffix: { ids, next: source.cursor },
		};
		const seed = async (
			position: CartExpiryPosition,
			savedAt: string | null = now.toISOString(),
		) => {
			await kv.set(
				stateKey,
				JSON.stringify({
					savedAt,
					cartExpiryPosition: position,
					indexLayout: INDEX_LAYOUT,
					lastRun: Object.fromEntries(MAINTENANCE_LEGS.map((leg) => [leg, now.toISOString()])),
					deferrals: config.knownDue === true ? { "expire-holds": 1 } : {},
					waits: config.aged === true ? { "expire-holds": STARVING_TICKS } : {},
				}),
			);
		};
		await seed(initial);
		const wrapped: StorageAccess = {};
		for (const [name, collection] of Object.entries(db.storage)) {
			wrapped[name] = new Proxy(collection, {
				get(target, property, receiver) {
					const method: unknown = Reflect.get(target, property, receiver);
					if (typeof method !== "function") return method;
					return async (...args: unknown[]) => {
						const label =
							typeof args[0] === "string"
								? (aliases.get(args[0]) ?? keys.get(args[0]) ?? args[0])
								: "";
						trace.push(`${name}.${String(property)}${label ? ` ${label}` : ""}`);
						if (name === "settings") {
							settingsReads++;
							// Past the leg's half of the tick, which only its second pass may go beyond.
							if (settingsReads === 1 && config.slowSettings === true) ms += 4800;
							if (settingsReads === config.slowSettingsRead) ms += 9600;
						}
						if (
							name === CARTS_COLLECTION &&
							property === "query" &&
							config.rejectOutgoing === true &&
							(args[0] as { cursor?: string }).cursor === rejected
						) {
							rejectedCount++;
							if (config.interruptAfterRejection === "first-call") refuseNextCall = true;
							throw Object.assign(new Error("test cursor rejection"), {
								name: "InvalidCursorError",
							});
						}
						if (name === CARTS_COLLECTION && property === "query" && config.ceiling === "due") {
							throw new SweepQueryCeilingError(29, "expire-holds");
						}
						if (name === CART_MUTATION_INDEX_COLLECTION && property === "get") {
							if (config.refused === true && label === "A1") return null;
							if (
								(config.throwFromA === true && label === "A1") ||
								(rejectedCount > 0 && config.flipErrorAfterRejection === true && label === "A1")
							)
								throw new Error("cart lookup unavailable");
							if (
								(config.ceiling === "flip" && label === "A2") ||
								(config.ceiling === "second-pass" && label === "tail")
							) {
								throw new SweepQueryCeilingError(95, "expire-holds");
							}
						}
						const result = await (method as (...args: unknown[]) => Promise<unknown>).apply(
							target,
							args,
						);
						if (
							rejectedCount === 1 &&
							!refusedCall &&
							config.interruptAfterRejection === "after-token" &&
							name === CARTS_COLLECTION &&
							property === "compareAndSet" &&
							label === "A" &&
							(args[2] as CartDoc).mutations.A1?.expiring !== undefined
						)
							refuseNextCall = true;
						return result;
					};
				},
			});
		}
		let n = 0;
		const run = async () => {
			trace.length = 0;
			ms = 0;
			const summary = await runCommerceSweeps({ ...context(wrapped), kv }, SWEEP_TASK_NAME, {
				now: new Date(now.getTime() + n++ * MINUTE_MS),
				emailSender: recordingSender([]),
				tickClock: () => ms,
			});
			expect(summary.budget.queriesUsed).toBe(trace.length);
			const end = JSON.parse((await kv.get<string>(stateKey)) ?? "{}") as {
				cartExpiryPosition?: CartExpiryPosition;
			};
			const position = end.cartExpiryPosition;
			report("displaced expiry", trace.slice(0, -1), {
				budget: summary.budget,
				direct: position?.direct,
				cart: aliases.get(position?.cartId ?? ""),
				entry: position?.claim ?? position?.line,
				expiry: summary.legs.find((leg) => leg.leg === "expire-holds"),
				ms,
			});
			return {
				position,
				trace: trace.slice(0, -1),
				expiry: summary.legs.find((leg) => leg.leg === "expire-holds")!,
				rejectedCount,
			};
		};
		const close = async () => {
			counter?.mockRestore();
			await db.close();
		};
		return { db, now, docs, inventory, run, seed, initial, a, b, tail, afterA, close };
	}

	test.each([
		{ aged: false, refused: false, dueCall: 8 },
		{ aged: true, refused: true, dueCall: 4 },
	])(
		"Free saves displaced B when A takes the last reserve ($dueCall-call prefix)",
		async ({ aged, refused, dueCall }) => {
			const h = await displacedFixture({ aged, refused });
			try {
				const first = await h.run();
				expect(first.trace.indexOf("carts.query") + 1).toBe(dueCall);
				expect(first.trace.slice(dueCall, dueCall + 4)).toEqual([
					"settings.get store",
					"reservation_keys.get A1",
					"reservation_index.get A1",
					"inventory.get A1",
				]);
				expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
					"cart_mutation_index.get A1",
				]);
				expect(first.trace).not.toContain("carts.get B");
				expect(first.expiry).toMatchObject({ count: refused ? 0 : 1, incomplete: true });
				expect(first.position).toMatchObject({
					cartId: h.b,
					direct: true,
					suffix: { ids: [h.b], next: h.initial.suffix?.next },
				});
				const second = await h.run();
				expect(second.trace).toContain("carts.get B");
				expect(second.trace).not.toContain("carts.query");
				expect(second.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
					"cart_mutation_index.get B1",
				]);
				expect(await h.inventory.getOnHand(toSku("B1"))).toBe(1);
				expect(await h.inventory.getOnHand(toSku("A1"))).toBe(refused ? 0 : 1);
			} finally {
				await h.db.close();
			}
		},
	);

	test("a second Free candidate in A wins the position ahead of missing B", async () => {
		const h = await displacedFixture({ secondCandidate: true, aged: true });
		try {
			const first = await h.run();
			expect(first.trace).not.toContain("carts.get B");
			expect(first.position).toMatchObject({ cartId: h.a, claim: "A2", suffix: h.initial.suffix });
			expect(first.position?.after).toBeUndefined();
			expect(first.trace).toContain("reservation_keys.get A2");
			expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
				"cart_mutation_index.get A1",
			]);
			expect(first.expiry.count).toBe(0); // a replay finished a token already minted
			expect(await h.inventory.getOnHand(toSku("A1"))).toBe(1);
			expect(await h.inventory.getOnHand(toSku("A2"))).toBe(0);
		} finally {
			await h.db.close();
		}
	});

	test.each([28, 27])(
		"the 100-call share keeps 17 calls before a rescued cart with %i waiting adds",
		async (waiting) => {
			const h = await displacedFixture({ waiting, queries: 100, aged: true });
			try {
				const first = await h.run();
				const reads = first.trace.filter((call) => call === "carts.get B");
				const start = first.trace.indexOf("carts.query");
				expect(
					first.trace
						.slice(start + 1, start + 4 + waiting)
						.filter((call) => call.startsWith("reservation_keys.get wait-")),
				).toHaveLength(waiting);
				const a = first.trace.indexOf("cart_mutation_index.get A1");
				expect(a).toBeGreaterThan(start);
				if (waiting === 28) expect(first.trace.indexOf("carts.get B")).toBeGreaterThan(a);
				else expect(first.trace.indexOf("carts.get B")).toBeLessThan(a);
				expect(reads).toHaveLength(waiting === 28 ? 1 : 2);
				expect(first.expiry.count).toBeGreaterThanOrEqual(1);
			} finally {
				await h.db.close();
			}
		},
	);

	test("a learned gate that clamps the rescue hint cannot spend the reserved call", async () => {
		const h = await displacedFixture({ waiting: 28, queries: 100, aged: true });
		const gate = LegBudget.prototype.gate;
		const clamped = vi.spyOn(LegBudget.prototype, "gate").mockImplementation(function (
			this: LegBudget,
			minMs?: number,
			minCalls?: number,
		) {
			const start = gate.call(this, minMs, minCalls);
			return (hint) => start(hint === 18 ? Math.min(hint, this.remainingQueries()) : hint);
		});
		try {
			const first = await h.run();
			expect(first.trace.indexOf("carts.get B")).toBeGreaterThan(
				first.trace.indexOf("cart_mutation_index.get A1"),
			);
			expect(first.expiry.count).toBe(3);
		} finally {
			clamped.mockRestore();
			await h.db.close();
		}
	});

	test("an ordinary throw retains the first untried entry on the same source page", async () => {
		const h = await displacedFixture({
			throwFromA: true,
			secondCandidate: true,
			queries: 100,
			aged: true,
		});
		try {
			const first = await h.run();
			expect(first.expiry).toMatchObject({ ok: false, count: 0, error: "cart lookup unavailable" });
			expect(first.position).toMatchObject({ cartId: h.a, claim: "A2" });
			expect(first.position?.after).toBeUndefined();
			expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
				"cart_mutation_index.get A1",
			]);
		} finally {
			await h.db.close();
		}
	});

	test("a ceiling refusal in pass two reports progress from both passes", async () => {
		const h = await displacedFixture({
			waiting: 28,
			queries: 100,
			aged: true,
			ceiling: "second-pass",
		});
		try {
			const first = await h.run();
			expect(first.expiry).toMatchObject({ ok: true, count: 2, incomplete: true });
			expect(first.position).toMatchObject({ claim: "tail" });
			expect(first.position?.after).toBeUndefined();
			expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
				"cart_mutation_index.get A1",
				"cart_mutation_index.get B1",
				"cart_mutation_index.get tail",
			]);
		} finally {
			await h.db.close();
		}
	});

	test.each(["duplicate", "oversized", "legacy"] as const)(
		"a %s suffix safely uses the legacy entry",
		async (kind) => {
			const h = await displacedFixture({});
			try {
				const extra: Pick<CartExpiryPosition, "suffix" | "direct"> =
					kind === "duplicate"
						? { suffix: { ids: [h.a, h.a], terminal: true }, direct: true }
						: kind === "oversized"
							? {
									suffix: {
										ids: [h.a, ...Array.from({ length: 20 }, (_, n) => `${n}${"界".repeat(400)}`)],
										terminal: true,
									},
									direct: true,
								}
							: {};
				await h.seed({ cartId: h.a, claim: "A1", ...extra });
				const first = await h.run();
				expect(first.trace).not.toContain("carts.get A");
				expect(first.trace).toContain("cart_mutation_index.get A1");
				expect(first.expiry).toMatchObject({ ok: true, count: 1 });
			} finally {
				await h.db.close();
			}
		},
	);

	test("a ceiling refusal at the cart due hook retains the saved position", async () => {
		const h = await displacedFixture({ ceiling: "due", aged: true });
		try {
			const first = await h.run();
			expect(first.expiry).toMatchObject({ count: 0, queries: 1, incomplete: true });
			expect(first.position).toEqual(h.initial);
			expect(first.trace.filter((call) => call === "carts.query")).toHaveLength(1);
			expect(first.trace.some((call) => call.startsWith("cart_mutation_index.get"))).toBe(false);
		} finally {
			await h.db.close();
		}
	});

	test("a cart flip interrupted by the ceiling keeps its position and earlier successes", async () => {
		const h = await displacedFixture({
			ceiling: "flip",
			secondCandidate: true,
			queries: 100,
			aged: true,
		});
		try {
			const first = await h.run();
			expect(first.expiry).toMatchObject({ count: 1, incomplete: true });
			expect(first.position).toMatchObject({ cartId: h.a, claim: "A2" });
			expect(first.position?.after).toBeUndefined();
			expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
				"cart_mutation_index.get A1",
				"cart_mutation_index.get A2",
			]);
		} finally {
			await h.db.close();
		}
	});

	test("zero-candidate pass one can retry a direct slot in the default 100-call pass two", async () => {
		const h = await displacedFixture({ queries: 100, aged: true, slowSettings: true });
		try {
			for (const { id, data } of (await h.docs.query({ limit: 100 })).items) {
				if (id === h.a) await h.docs.delete(id);
				else await h.docs.put(id, { ...data, holdExpiresAt: null });
			}
			const first = await h.run();
			expect(first.expiry).toMatchObject({ count: 0 });
			// The slow settings read leaves pass one no time for A. Pass two reads it, then B.
			expect(
				first.trace.filter((call) => call.startsWith("carts.") || call.startsWith("settings.")),
			).toEqual([
				"carts.query",
				"settings.get store",
				"settings.get store",
				"carts.get A",
				"carts.get B",
				"carts.query",
			]);
			expect(first.position).toBeUndefined();
		} finally {
			await h.db.close();
		}
	});

	test.each([undefined, 100])(
		"slow settings prevent a direct first read at budget %s",
		async (queries) => {
			const h = await displacedFixture({ queries, slowSettingsRead: 1 });
			try {
				await h.docs.delete(h.a);
				const position = { ...h.initial, claim: "A1", direct: true as const };
				await h.seed(position);
				const first = await h.run();
				expect(first.trace).toContain("settings.get store");
				expect(first.trace.filter((call) => call.startsWith("carts."))).toEqual([]);
				expect(first.expiry).toMatchObject({ count: 0, queries: 1, incomplete: true });
				expect(first.position).toEqual(position);
				const healthy = await h.run();
				expect(healthy.trace.find((call) => call.startsWith("carts."))).toBe("carts.get A");
			} finally {
				await h.close();
			}
		},
	);

	test("slow settings prevent a fresh first page when expiry is already due", async () => {
		const h = await displacedFixture({ queries: 100, knownDue: true, slowSettingsRead: 1 });
		try {
			const first = await h.run();
			expect(first.trace).toContain("settings.get store");
			expect(first.trace).not.toContain("carts.query");
			expect(first.expiry).toMatchObject({ count: 0, queries: 1, incomplete: true });
			expect(first.position).toEqual(h.initial);
			const healthy = await h.run();
			expect(healthy.trace.find((call) => call.startsWith("carts."))).toBe("carts.query");
			expect(await h.inventory.getOnHand(toSku("A1"))).toBe(1);
		} finally {
			await h.close();
		}
	});

	test("slow settings in pass two preserve the first pass's outgoing page", async () => {
		const h = await displacedFixture({
			queries: 100,
			waiting: 28,
			aged: true,
			slowSettingsRead: 2,
		});
		try {
			const next = h.initial.suffix!.next!;
			await h.seed({ ...h.initial, suffix: { ids: h.initial.suffix!.ids.slice(0, 2), next } });
			const first = await h.run();
			expect(first.trace.filter((call) => call === "settings.get store")).toHaveLength(2);
			expect(first.trace.filter((call) => call === "carts.query")).toHaveLength(1);
			expect(first.expiry).toMatchObject({ count: 1, incomplete: true });
			expect(first.position).toEqual({ page: next });
			const healthy = await h.run();
			expect(healthy.trace).toContain("cart_mutation_index.get tail");
			expect(await h.inventory.getOnHand(toSku("tail"))).toBe(1);
		} finally {
			await h.close();
		}
	});

	test.each(["first-call", "after-token"] as const)(
		"a rejected outgoing cursor keeps an inclusive replay at a ceiling %s",
		async (interruptAfterRejection) => {
			const h = await displacedFixture({
				queries: 100,
				secondCandidate: true,
				rejectOutgoing: true,
				interruptAfterRejection,
			});
			try {
				await h.seed({
					cartId: h.a,
					direct: true,
					suffix: { ids: [h.a], next: h.initial.suffix!.next! },
				});
				const first = await h.run();
				expect(first.rejectedCount).toBe(1);
				expect(first.expiry).toMatchObject({ ok: true, count: 0, incomplete: true });
				expect(Boolean((await h.docs.get(h.a))?.mutations.A1?.expiring)).toBe(
					interruptAfterRejection === "after-token",
				);
				expect(await h.inventory.getOnHand(toSku("A1"))).toBe(0);
				expect(await h.inventory.getOnHand(toSku("A2"))).toBe(0);
				expect(first.position).toEqual({
					cartId: h.a,
					claim: "A1",
					direct: true,
					suffix: { ids: [h.a], terminal: true },
				});
				const healthy = await h.run();
				expect(healthy.rejectedCount).toBe(1);
				expect(healthy.trace.find((call) => call.startsWith("carts."))).toBe("carts.get A");
				expect(
					healthy.trace.filter((call) => call.startsWith("cart_mutation_index.get")).slice(0, 2),
				).toEqual(["cart_mutation_index.get A1", "cart_mutation_index.get A2"]);
				expect((await h.docs.get(h.a))?.mutations.A1?.abandoned).toBe(true);
				expect(await h.inventory.getOnHand(toSku("A1"))).toBe(1);
				expect((await h.run()).rejectedCount).toBe(1);
				expect(await h.inventory.getOnHand(toSku("A1"))).toBe(1);
			} finally {
				await h.close();
			}
		},
	);

	test("an ordinary flip error after cursor rejection resets when no candidate can resume", async () => {
		const h = await displacedFixture({
			queries: 100,
			rejectOutgoing: true,
			flipErrorAfterRejection: true,
			secondCandidate: true,
		});
		try {
			await h.seed({
				cartId: h.a,
				direct: true,
				suffix: { ids: [h.a], next: h.initial.suffix!.next! },
			});
			const first = await h.run();
			expect(first.rejectedCount).toBe(1);
			expect(first.expiry).toMatchObject({ ok: false, count: 0, error: "cart lookup unavailable" });
			expect(first.position).toBeUndefined();
			const healthy = await h.run();
			expect(healthy.trace.find((call) => call.startsWith("cart_mutation_index.get "))).toBe(
				"cart_mutation_index.get older-0",
			);
		} finally {
			await h.close();
		}
	});

	test("the next page waits when the holds already found need the calls left", async () => {
		const h = await displacedFixture({
			queries: 100,
			secondCandidate: true,
			rejectSecondBoundary: true,
		});
		try {
			await h.seed({ cartId: h.a, direct: true, suffix: { ids: [h.a], next: h.afterA } });
			const first = await h.run();
			const listed = first.trace.slice(0, first.trace.indexOf("cart_mutation_index.get A1"));
			// A1, A2 and B1 are found in one page read. A second would leave too few calls for them.
			expect(listed).toContain("reservation_keys.get B1");
			expect(listed.filter((call) => call === "carts.query")).toHaveLength(1);
			expect(first.expiry.count).toBe(3);
		} finally {
			await h.close();
		}
	});

	test("cursor rejection leaves the earlier untried candidate's valid continuation intact", async () => {
		const h = await displacedFixture({
			// Room to read a second page with three holds found.
			queries: 140,
			secondCandidate: true,
			rejectOutgoing: true,
			rejectSecondBoundary: true,
			flipErrorAfterRejection: true,
		});
		try {
			const suffix = { ids: [h.a], next: h.afterA };
			await h.seed({ cartId: h.a, direct: true, suffix });
			const first = await h.run();
			expect(first.rejectedCount).toBe(1);
			expect(first.expiry).toMatchObject({ ok: false, count: 0, error: "cart lookup unavailable" });
			expect(first.trace).toContain("reservation_keys.get B1");
			expect(first.trace.filter((call) => call.startsWith("cart_mutation_index.get"))).toEqual([
				"cart_mutation_index.get A1",
			]);
			expect(first.position).toEqual({ cartId: h.a, direct: true, claim: "A2", suffix });
			expect(await h.inventory.getOnHand(toSku("B1"))).toBe(0);
			const healthy = await h.run();
			expect(healthy.trace.find((call) => call.startsWith("cart_mutation_index.get"))).toBe(
				"cart_mutation_index.get A2",
			);
			expect(await h.inventory.getOnHand(toSku("A2"))).toBe(1);
		} finally {
			await h.close();
		}
	});

	test.each([4, 15])(
		"a cart with %i expired holds drains across ticks",
		async (size) => {
			const h = await fixture();
			try {
				const skus = Array.from({ length: size }, (_, i) => toSku(`MULTI-${String(i)}`));
				for (const sku of skus) {
					await h.inventory.seedOnHand(sku, 1);
					await h.attach(sku, sku, await h.reserve(sku, sku));
				}

				let released = 0;
				for (let tick = 0; tick < size * 5 + 1 && released < size; tick++) {
					const result = await h.tick();
					expect(result.count).toBeLessThanOrEqual(1);
					if (result.count === 1) expect(result.queries).toBeLessThanOrEqual(20);
					released += result.count;
				}
				expect(released).toBe(size);
				expect((await h.carts.get(h.cartId))?.lines).toHaveLength(0);
				for (const sku of skus) expect(await h.inventory.getOnHand(sku)).toBe(1);
				expect((await h.tick()).count).toBe(0);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	// A release needs all an idle Free tick has left. A budget just above 30 that kept the
	// whole commit window back left the legs less than 30 does, and released a hold only
	// on the ticks a leg led: 80 ticks for these 20 holds.
	test.each([30, 31, 32, 33, 34, 35, 60])(
		"a budget of %i releases a backlog no slower than the Free preset does",
		async (queries) => {
			const h = await fixture("healthy", undefined, queries);
			try {
				await lapsedHolds(h, 20);
				let released = 0;
				let ticks = 0;
				for (; ticks < 90 && released < 20; ticks++) released += (await h.tick()).count;
				report(`20 holds at ${String(queries)}`, [], { ticks, released });
				expect(released).toBe(20);
				expect(ticks).toBeLessThanOrEqual(26);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	// Adds that stopped before taking stock are looked at on every lap. Forgotten once they
	// are a day old, they cannot go on piling up ahead of the holds behind them.
	test("adds that waited a day leave the scan, and the store is idle again", async () => {
		const h = await fixture();
		try {
			const docs = collectionOf<CartDoc>(h.db.storage, CARTS_COLLECTION);
			const old = new EmdashCartStore({
				storage: h.db.storage,
				inventory: h.inventory,
				idGen: new CountingIdGen("waiting-cart"),
				clock: new FixedClock(new Date(h.now.getTime() - CART_ADD_CLAIM_MAX_AGE_MS)),
			});
			const waiting: string[] = [];
			for (let cart = 0; cart < 4; cart++) {
				const id = await old.create(currency("USD"));
				waiting.push(id);
				for (let n = 0; n < 10; n++) {
					const key = idempotencyKey(`waiting-${cart}-${n}`);
					await old.claimMutation({ cartId: id, key, kind: "add" });
				}
			}
			await lapsedHolds(h, 1);
			const behind = toSku("LAPSED-0");
			const due = async () =>
				(await Promise.all(waiting.map((id) => docs.get(id)))).filter(
					(doc) => doc?.holdExpiresAt !== null,
				).length;
			let ticks = 0;
			while (ticks < 60 && ((await due()) > 0 || (await h.inventory.getOnHand(behind)) === 0)) {
				await h.tick();
				ticks++;
			}
			report("40 adds a day old", [], { ticks });
			expect(await due()).toBe(0);
			expect(await h.inventory.getOnHand(behind)).toBe(1);
			for (const id of waiting) expect((await docs.get(id))?.mutations).toEqual({});
			// Nothing is due, so the leg asks once a tick and no tick moves the saved place.
			await h.tick();
			expect(await h.tick()).toMatchObject({ count: 0, queries: 1 });
			const state = JSON.parse(String(await h.bookmarks.get(stateKey))) as object;
			expect(state).not.toHaveProperty("cartExpiryPosition");
		} finally {
			await h.db.close();
		}
	}, 120_000);

	describe("how old a saved position may be", () => {
		// The saved place is past a waiting cart, at a hold on its own. A tick that trusts it
		// starts with that cart; one that drops it reads the first page.
		const FIVE = 5 * MINUTE_MS;
		test.each([
			{ savedAt: "just now", ago: 0, kept: true },
			{ savedAt: "just under five minutes ago", ago: FIVE - 1, kept: true },
			{ savedAt: "five minutes ago", ago: FIVE, kept: false },
			{ savedAt: "an hour ago", ago: HOUR_MS, kept: false },
			// Another isolate's clock, or a scheduled minute replayed.
			{ savedAt: "just under five minutes ahead", ago: 1 - FIVE, kept: true },
			{ savedAt: "five minutes ahead", ago: -FIVE, kept: false },
			{ savedAt: "a day ahead", ago: -DAY_MS, kept: false },
			{ savedAt: "never", ago: null, kept: false },
			{ savedAt: "at no date", ago: "yesterday", kept: false },
		])("saved $savedAt: kept $kept", async ({ ago, kept }) => {
			const h = await displacedFixture({});
			try {
				const position: CartExpiryPosition = {
					cartId: h.b,
					direct: true,
					suffix: { ids: [h.b], terminal: true },
				};
				await h.seed(
					position,
					typeof ago === "number" ? new Date(h.now.getTime() - ago).toISOString() : ago,
				);
				const { trace } = await h.run();
				expect(trace.includes("carts.query")).toBe(!kept);
				expect(await h.inventory.getOnHand(toSku("B1"))).toBe(kept ? 1 : 0);
			} finally {
				await h.close();
			}
		});
	});

	// The floors are what a tick released before the listing also read each hold's SKU.
	// Listing more holds than the tick has time to release costs releases.
	test.each([
		{ delay: 40, first: 40, floor: 13 },
		{ delay: 60, first: 60, floor: 7 },
		{ delay: 80, first: 80, floor: 4 },
		// A cold database. One slow read must not set the price of the reads after it.
		{ delay: 20, first: 2000, floor: 16 },
	])(
		"a paid tick releases what it lists when each storage call takes $delay ms, the first $first ms",
		async ({ delay, first, floor }) => {
			const time = new SimulatedClock();
			const slow = () => time.advance(time.elapsed() === 0 ? first : delay);
			const h = await fixture("healthy", (base) => wrapCollections(base, slow), 600);
			try {
				for (let n = 0; n < 60; n++) {
					const id = await h.carts.create(currency("USD"));
					const sku = `PLAIN-${n}`;
					await h.inventory.seedOnHand(toSku(sku), 1);
					await h.carts.claimMutation({ cartId: id, key: idempotencyKey(sku), kind: "add" });
					await h.attach(sku, sku, await h.reserve(sku, sku), id);
				}
				const released: number[] = [];
				for (let n = 0; n < 3; n++) {
					time.reset();
					const summary = await h.tickSummary("fresh", time.read);
					expect(time.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
					released.push(outcome(summary, "expire-holds").count);
				}
				// The first tick also runs the maintenance scans.
				expect(Math.min(...released.slice(1))).toBeGreaterThanOrEqual(floor);
			} finally {
				await h.db.close();
			}
		},
	);

	test("a paid tick releases every hold it found ahead of a long run of waiting adds", async () => {
		const h = await fixture("healthy", undefined, 600);
		try {
			for (let n = 0; n < 12; n++) {
				const id = await h.carts.create(currency("USD"));
				const sku = `AHEAD-${n}`;
				await h.inventory.seedOnHand(toSku(sku), 1);
				await h.carts.claimMutation({ cartId: id, key: idempotencyKey(sku), kind: "add" });
				await h.attach(sku, sku, await h.reserve(sku, sku), id);
			}
			const waiting = await h.carts.create(currency("USD"));
			for (let n = 0; n < 400; n++) {
				const key = idempotencyKey(`waiting-${n}`);
				await h.carts.claimMutation({ cartId: waiting, key, kind: "add" });
			}
			expect(await h.tick()).toMatchObject({ count: 12, incomplete: true });
		} finally {
			await h.db.close();
		}
	});

	test("a run of displaced carts does not hold a paid tick to one cart", async () => {
		const h = await fixture("healthy", undefined, 600);
		try {
			const ids: string[] = [];
			for (let n = 0; n < 6; n++) {
				const id = await h.carts.create(currency("USD"));
				ids.push(id);
				for (const line of ["a", "b"]) {
					const sku = `DISPLACED-${n}-${line}`;
					const key = `displaced-${n}-${line}`;
					await h.inventory.seedOnHand(toSku(sku), 1);
					await h.carts.claimMutation({ cartId: id, key: idempotencyKey(key), kind: "add" });
					await h.attach(sku, key, await h.reserve(sku, key), id);
				}
			}
			await h.bookmarks.set(
				stateKey,
				JSON.stringify({
					savedAt: h.now.toISOString(),
					cartExpiryPosition: { cartId: ids[0], direct: true, suffix: { ids, terminal: true } },
				}),
			);
			expect(await h.tick()).toMatchObject({ count: 12 });
		} finally {
			await h.db.close();
		}
	});

	test("a lookup that fails behind a released hold is logged with its error", async () => {
		const broken = new Error("reservation index unavailable");
		let unreadable: string | undefined;
		const h = await fixture(
			"healthy",
			(base) => ({
				...base,
				[RESERVATION_INDEX_COLLECTION]: new Proxy(base[RESERVATION_INDEX_COLLECTION]!, {
					get(target, property) {
						const method: unknown = Reflect.get(target, property, target);
						if (typeof method !== "function") return method;
						return async (...args: unknown[]) => {
							if (property === "get" && args[0] === unreadable) throw broken;
							return await (method as (...args: unknown[]) => Promise<unknown>).apply(target, args);
						};
					},
				}),
			}),
			600,
		);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const sku of ["LOGGED-1", "LOGGED-2"]) {
				await h.inventory.seedOnHand(toSku(sku), 1);
				const key = idempotencyKey(sku);
				await h.carts.claimMutation({ cartId: h.cartId, key, kind: "add" });
				const id = await h.reserve(sku, sku);
				await h.attach(sku, sku, id);
				if (sku === "LOGGED-2") unreadable = id;
			}
			expect(await h.tick()).toMatchObject({ count: 1, incomplete: true });
			expect(logged).toHaveBeenCalledWith(expect.stringContaining("expire-holds"), broken);
		} finally {
			logged.mockRestore();
			await h.db.close();
		}
	});

	test("a checked-out cart with many stale lines eventually reaches its live sibling and another cart", async () => {
		const h = await fixture();
		try {
			const quiet = toSku("MIXED-THEN-LIVE");
			const tail = toSku("MIXED-NEXT-PAGE");
			for (let i = 0; i < 26; i++) {
				const sku = toSku(`MIXED-STALE-${String(i)}`);
				await h.inventory.seedOnHand(sku, 1);
				const id = await h.reserve(sku, sku);
				await h.attach(sku, sku, id);
				await h.inventory.commit(id);
			}
			await h.inventory.seedOnHand(quiet, 1);
			await h.attach(quiet, quiet, await h.reserve(quiet, quiet));
			expect(await h.carts.checkout(h.cartId, toOrderId("checked-out"))).toBe(true);
			const tailCart = await h.carts.create(currency("USD"));
			await h.inventory.seedOnHand(tail, 1);
			await h.attach(tail, tail, await h.reserve(tail, tail), tailCart);

			let released = 0;
			for (let tick = 0; tick < 16 && released < 2; tick++) {
				released += (await h.tick()).count;
			}
			expect(released).toBe(2);
			expect(await h.inventory.getOnHand(quiet)).toBe(1);
			expect(await h.inventory.getOnHand(tail)).toBe(1);
			const doc = await collectionOf<CartDoc>(h.db.storage, CARTS_COLLECTION).get(h.cartId);
			expect(doc?.holdExpiresAt).toBeNull();
			expect(Object.values(doc?.lines ?? {})).toHaveLength(26);
		} finally {
			await h.db.close();
		}
	}, 120_000);

	async function interruptedAdds(h: Awaited<ReturnType<typeof fixture>>, lateTail = false) {
		// The last cart sits beyond the first storage page at the Free batch size.
		for (let i = 0; i < 4; i++) {
			const cartId = await h.carts.create(currency("USD"));
			await h.carts.claimMutation({ cartId, key: idempotencyKey(`other-${i}`), kind: "add" });
		}
		const tailCart = await h.carts.create(currency("USD"));
		const early = toSku("BEFORE-RESERVE-KEY");
		const indexedLater = toSku("BEFORE-RESERVE-INDEX");
		const heldLater = toSku("BEFORE-RESERVE-DEBIT");
		const dangling = toSku("AFTER-INCOMPLETE-CLAIMS");
		const tail = toSku("OTHER-CART");
		const tailSku = toSku("LATE-OTHER-CART");
		if (lateTail) {
			await h.inventory.seedOnHand(tailSku, 1);
			await h.carts.claimMutation({ cartId: tailCart, key: idempotencyKey(tailSku), kind: "add" });
		}
		const indexCrash = new EmdashInventoryStore({
			storage: interruptWrite(h.db.storage, RESERVATION_INDEX_COLLECTION, "create"),
			idGen: uuidIdGen,
			clock: h.clock,
		});
		const debitCrash = new EmdashInventoryStore({
			storage: interruptWrite(h.db.storage, INVENTORY_COLLECTION, "update"),
			idGen: uuidIdGen,
			clock: h.clock,
		});
		const keys = collectionOf<ReservationKeyDoc>(h.db.storage, RESERVATION_KEYS_COLLECTION);
		const indexes = collectionOf<ReservationIndexDoc>(h.db.storage, RESERVATION_INDEX_COLLECTION);
		for (const sku of [early, indexedLater, heldLater]) await h.inventory.seedOnHand(sku, 1);
		for (let i = 0; i < 48; i++) {
			const key = idempotencyKey(`interrupted-${String(i).padStart(2, "0")}`);
			await h.carts.claimMutation({ cartId: h.cartId, key, kind: "add" });
			if (i % 3 === 0) {
				expect(await keys.get(key)).toBeNull();
			} else {
				const beforeIndex = i % 3 === 1;
				const reserveCall = beforeIndex
					? indexCrash.reserve(indexedLater, 1, key)
					: debitCrash.reserve(heldLater, 1, key);
				await expect(reserveCall).rejects.toThrow("interrupted write");
				const reserve = await keys.get(key);
				expect(reserve?.state).toBe("claimed");
				const index = await indexes.get(reserve!.reservationId!);
				if (beforeIndex) expect(index).toBeNull();
				else expect(index).toMatchObject({ sku: heldLater, idempotencyKey: key });
			}
		}
		await h.inventory.seedOnHand(dangling, 1);
		const danglingKey = "interrupted-99-dangling";
		await h.carts.claimMutation({
			cartId: h.cartId,
			key: idempotencyKey(danglingKey),
			kind: "add",
		});
		await h.reserve(dangling, danglingKey);
		await h.inventory.seedOnHand(tail, 1);
		await h.attach(tail, tail, await h.reserve(tail, tail), tailCart);

		const beforeDebit = (await keys.get("interrupted-02"))!.reservationId!;
		// An unbounded listing still offers this claim, and its expiry would retire the
		// add. The sweep's own scan leaves it outstanding until the SKU debit lands.
		expect(await h.carts.listExpired(h.now.toISOString(), h.expired)).toContainEqual({
			reservationId: beforeDebit,
		});
		const docs = collectionOf<CartDoc>(h.db.storage, CARTS_COLLECTION);
		const before = await docs.getVersioned(h.cartId);
		expect((await h.tick()).count).toBe(0);
		expect((await docs.getVersioned(h.cartId))?.revision).toBe(before?.revision);

		// The scan is now past these keys. Resume their original reserves, and
		// interrupt the adds again before attach so expiry still owes the stock.
		const late = [
			await h.reserve(early, "interrupted-00"),
			await h.reserve(indexedLater, "interrupted-01"),
			await h.reserve(heldLater, "interrupted-02"),
		];
		expect(late[2]).toBe(beforeDebit);
		if (lateTail) late.push(await h.reserve(tailSku, tailSku));
		const listed = await h.carts.listExpired(h.now.toISOString(), h.expired);
		expect(listed.map((hold) => hold.reservationId)).toEqual(expect.arrayContaining(late));

		return { early, indexedLater, heldLater, dangling, tail, tailSku, late, docs, indexes };
	}

	test("interrupted adds leave room for later holds and are retried when their writes land", async () => {
		const h = await fixture();
		try {
			const { early, indexedLater, heldLater, dangling, tail, late, docs, indexes } =
				await interruptedAdds(h);
			const counts: number[] = [];
			for (let tick = 0; tick < 24 && (await h.inventory.getOnHand(tail)) === 0; tick++) {
				counts.push((await h.tick()).count);
			}
			expect(
				counts.reduce((sum, count) => sum + count, 0),
				counts.join(", "),
			).toBe(2);
			expect(await h.inventory.getOnHand(dangling)).toBe(1);
			expect(await h.inventory.getOnHand(tail)).toBe(1);
			let released = 0;
			for (let tick = 0; tick < 24 && released < late.length; tick++)
				released += (await h.tick()).count;
			expect(released).toBe(late.length);
			for (const id of late)
				expect(await indexes.get(id)).toHaveProperty("terminalState", "released");
			const after = await docs.getVersioned(h.cartId);
			for (let tick = 0; tick < 12; tick++) expect((await h.tick()).count).toBe(0);
			expect((await docs.getVersioned(h.cartId))?.revision).toBe(after?.revision);
			for (const sku of [early, indexedLater, heldLater])
				expect(await h.inventory.getOnHand(sku)).toBe(1);
		} finally {
			await h.db.close();
		}
	}, 120_000);

	/** One due unit for each maintenance scan, beside the interrupted adds. */
	async function interruptedAddsAndMaintenance(h: Awaited<ReturnType<typeof fixture>>) {
		h.cms.gone.add("lost-delete");
		h.cms.updatedAt.set("listed", new Date(h.now.getTime() - HOUR_MS).toISOString());
		const oldClock = new FixedClock(new Date(h.now.getTime() - 45 * DAY_MS));
		const abandoned = await new EmdashCartStore({
			storage: h.db.storage,
			inventory: h.inventory,
			idGen: uuidIdGen,
			clock: oldClock,
		}).create(currency("USD"));
		const products = collectionOf<ProductCommerceDoc>(h.db.storage, PRODUCT_COMMERCE_COLLECTION);
		await new EmdashProductCommerceStore({ storage: h.db.storage, clock: oldClock }).upsert(
			{
				productId: toProductId("lost-delete"),
				sku: toSku("LOST-DELETE"),
				price: { amount: cents(100), currency: currency("USD") },
			},
			idempotencyKey("lost-delete"),
		);
		const adds = await interruptedAdds(h, true);
		const { dangling, tail, tailSku, late, docs, indexes } = adds;
		const trace: { queries: number; expiry: number; maintenance: number[] }[] = [];
		return {
			...adds,
			trace,
			async tick(ctx?: "fresh" | "shared") {
				const summary = await h.tickSummary(ctx);
				trace.push({
					queries: summary.budget.queriesUsed,
					expiry: summary.legs.find((leg) => leg.leg === "expire-holds")!.count,
					maintenance: [
						outcome(summary, "product-orphans").count,
						outcome(summary, "product-reconcile").count,
						outcome(summary, "prune-carts").count,
					],
				});
				return summary;
			},
			released: (from = 0, to?: number) =>
				trace.slice(from, to).reduce((sum, tick) => sum + tick.expiry, 0),
			effects: async () => ({
				dangling: await h.inventory.getOnHand(dangling),
				tail: await h.inventory.getOnHand(tail),
				lateTail: await h.inventory.getOnHand(tailSku),
				late: await Promise.all(late.map(async (id) => (await indexes.get(id))?.terminalState)),
				orphan: (await products.get("lost-delete"))?.lifecycle,
				reconcile: (await products.get("listed"))?.active,
				pruned: (await docs.get(abandoned)) === null,
			}),
		};
	}
	/** Everything the interrupted adds and the maintenance scans owe, done. */
	const ALL_DONE = {
		dangling: 1,
		tail: 1,
		lateTail: 1,
		late: ["released", "released", "released", "released"],
		orphan: "deleted",
		reconcile: true,
		pruned: true,
	};
	test.each(["healthy", "throws", "stale", 7, 29] as const)(
		"interrupted adds and due maintenance make progress with KV schedule %s",
		async (kv) => {
			const h = await fixture(kv);
			try {
				const work = await interruptedAddsAndMaintenance(h);
				for (let tick = 0; tick < 96; tick++) await work.tick();
				const effects = { ...(await work.effects()), released: work.released() };
				report(`kv ${String(kv)}`, work.trace, effects);
				expect(effects).toEqual({ ...ALL_DONE, released: 6 });
				expect(work.released(0, 32)).toBe(6);
				expect(h.cursorKvCalls).toEqual([]);
				const { docs, early, indexedLater, heldLater } = work;
				const after = await docs.getVersioned(h.cartId);
				for (let tick = 0; tick < 12; tick++) expect((await h.tick()).count).toBe(0);
				expect((await docs.getVersioned(h.cartId))?.revision).toBe(after?.revision);
				for (const sku of [early, indexedLater, heldLater])
					expect(await h.inventory.getOnHand(sku)).toBe(1);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	const FAULTS: readonly Fault[] = ["read", "save", "commit then throw", "lost"];
	const CONTEXTS = ["shared", "fresh"] as const;

	test.each(CONTEXTS)(
		"every fourth tick losing its bookmarks delays the same work, and stops none of it (%s context)",
		async (ctx) => {
			const h = await fixture();
			try {
				const work = await interruptedAddsAndMaintenance(h);
				for (let tick = 0; tick < 96; tick++) {
					breakBookmarks(h, tick % 4 === 3 ? FAULTS[Math.floor(tick / 4) % 4]! : null);
					await work.tick(ctx);
				}
				const effects = { ...(await work.effects()), released: work.released() };
				report(`every fourth tick, ${ctx}`, work.trace, effects);
				expect(effects).toEqual({ ...ALL_DONE, released: 6 });
				expect(h.cursorKvCalls).toEqual([]);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	const OUTAGE_TICKS = 30;
	test.each(
		CONTEXTS.flatMap((ctx) =>
			(["all", "save"] as const).flatMap((fault) =>
				[0, 5].map((healthyFirst) => ({ ctx, fault, healthyFirst })),
			),
		),
	)(
		"an outage of $fault bookmark calls after $healthyFirst ticks: reachable holds expire, and the rest recovers ($ctx context)",
		async ({ ctx, fault, healthyFirst }) => {
			const h = await fixture();
			try {
				const work = await interruptedAddsAndMaintenance(h);
				for (let tick = 0; tick < healthyFirst; tick++) await work.tick(ctx);
				const state = async () => await bookmarkRow(h.db.db, "state");
				const saved = await state();

				// Reachable from the first page: a line of the oldest cart, which a scan with
				// no saved position reads ahead of that cart's 49 interrupted adds.
				const near = toSku("REACHABLE");
				await h.inventory.seedOnHand(near, 1);
				await h.attach(near, near, await h.reserve(near, near));
				breakBookmarks(h, fault);
				for (let tick = 0; tick < OUTAGE_TICKS; tick++) {
					const summary = await work.tick(ctx);
					if (fault !== "all") continue;
					for (const leg of MAINTENANCE_LEGS)
						expect(outcome(summary, leg), leg).toMatchObject({ count: 0, deferred: true });
				}
				const duringOutage = await work.effects();
				const nearDuringOutage = await h.inventory.getOnHand(near);
				expect(await state()).toEqual(saved);

				breakBookmarks(h, null);
				for (let tick = 0; tick < 96; tick++) await work.tick(ctx);
				const effects = { ...(await work.effects()), released: work.released() };
				report(`outage ${fault} after ${String(healthyFirst)}, ${ctx}`, work.trace, {
					duringOutage,
					nearDuringOutage,
					effects,
				});
				expect(effects).toEqual({ ...ALL_DONE, released: 7 });
				expect(await h.inventory.getOnHand(near)).toBe(1);
				expect(nearDuringOutage).toBe(1);
				expect(h.cursorKvCalls).toEqual([]);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	test.each(["listing", "release"] as const)(
		"a persistent %s error leaves siblings and later pages reachable until recovery",
		async (phase) => {
			const failed = toSku("00-FAILED");
			let failing = true;
			let failures = 0;
			const h = await fixture("throws", (base) => {
				const stocks = collectionOf<InventoryDoc>(base, INVENTORY_COLLECTION);
				return {
					...base,
					[INVENTORY_COLLECTION]: {
						...stocks,
						async get(id: string) {
							if (failing && phase === "listing" && id === failed) {
								failures++;
								throw new Error("unreadable stock row");
							}
							return stocks.get(id);
						},
						async compareAndSet(id: string, revision: string | null, data: InventoryDoc) {
							if (failing && phase === "release" && id === failed) {
								failures++;
								throw new Error("stock write unavailable for one SKU");
							}
							return stocks.compareAndSet(id, revision, data);
						},
					},
				};
			});
			try {
				const sibling = toSku("01-SIBLING");
				const later = toSku("02-LATER");
				for (const sku of [failed, sibling, later]) await h.inventory.seedOnHand(sku, 1);
				const failedId = await h.reserve(failed, failed);
				await h.attach(failed, failed, failedId);
				await h.attach(sibling, sibling, await h.reserve(sibling, sibling));
				for (let i = 0; i < 4; i++) {
					const cartId = await h.carts.create(currency("USD"));
					await h.carts.claimMutation({ cartId, key: idempotencyKey(`blocked-${i}`), kind: "add" });
				}
				const laterCart = await h.carts.create(currency("USD"));
				await h.attach(later, later, await h.reserve(later, later), laterCart);
				for (let i = 0; i < 24 && (await h.inventory.getOnHand(later)) === 0; i++) {
					await h.tickSummary();
				}
				expect(failures).toBeGreaterThan(0);
				expect(await h.inventory.getOnHand(failed)).toBe(0);
				expect(await h.inventory.getOnHand(sibling)).toBe(1);
				expect(await h.inventory.getOnHand(later)).toBe(1);
				failing = false;
				for (let i = 0; i < 24 && (await h.inventory.getOnHand(failed)) === 0; i++) {
					await h.tickSummary();
				}
				expect(await h.inventory.getOnHand(failed)).toBe(1);
				expect((await h.carts.get(h.cartId))?.lines).toHaveLength(0);
				const indexes = collectionOf<ReservationIndexDoc>(
					h.db.storage,
					RESERVATION_INDEX_COLLECTION,
				);
				expect(await indexes.get(failedId)).toHaveProperty("terminalState", "released");
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	test("maintenance scans kept waiting by cart expiry go ahead of it at most every fourth minute", async () => {
		const h = await fixture();
		try {
			const work = await interruptedAddsAndMaintenance(h);
			const leads = new Set<number>();
			for (let tick = 0; tick < 96; tick++) {
				await work.tick();
				const state = JSON.parse(String(await h.bookmarks.get("cron:sweep:cursor:state"))) as {
					lastMaintenanceLead?: string;
				};
				if (state.lastMaintenanceLead !== undefined)
					leads.add(Date.parse(state.lastMaintenanceLead) / MINUTE_MS);
			}
			const at = [...leads];
			expect(at.length).toBeGreaterThan(3);
			for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(4);
		} finally {
			await h.db.close();
		}
	}, 120_000);

	test("a hold that fails every time does not keep the next one waiting when both fit in one listing", async () => {
		const failed = toSku("00-FAILED");
		let failures = 0;
		// The Free preset always stops the listing behind the first hold it can flip.
		const throwing = (base: StorageAccess): StorageAccess => {
			const stocks = collectionOf<InventoryDoc>(base, INVENTORY_COLLECTION);
			return {
				...base,
				[INVENTORY_COLLECTION]: {
					...stocks,
					async compareAndSet(id: string, revision: string | null, data: InventoryDoc) {
						if (id !== failed) return stocks.compareAndSet(id, revision, data);
						failures++;
						throw new Error("stock write unavailable for one SKU");
					},
				},
			};
		};
		const h = await fixture("healthy", throwing, 600);
		try {
			const next = toSku("01-NEXT");
			for (const sku of [failed, next]) {
				await h.inventory.seedOnHand(sku, 1);
				await h.attach(sku, sku, await h.reserve(sku, sku));
			}
			for (let i = 0; i < 6; i++) await h.tickSummary();
			expect(failures).toBeGreaterThan(1); // tried again on a later lap
			expect(await h.inventory.getOnHand(failed)).toBe(0);
			expect(await h.inventory.getOnHand(next)).toBe(1);
		} finally {
			await h.db.close();
		}
	}, 120_000);

	// Above the Free preset one listing can find more holds than its tick can release:
	// here for want of queries (100), and for want of time (600, Workers Paid).
	test.each(
		(
			[
				[30, 0, 6],
				[100, 0, 30],
				[600, 40, 60],
			] as const
		).flatMap((row) =>
			(["is released", "fails", "is refused"] as const).map((second) => [...row, second] as const),
		),
	)(
		"the next tick starts with the first hold this one listed and did not try (budget %i, %i ms a call, %i holds, the second %s)",
		async (queries, callMs, holds, second) => {
			const slow = new SimulatedClock();
			let secondSku: string | undefined;
			let failing = second === "fails";
			let tries = 0;
			const h = await fixture(
				"healthy",
				(base) => {
					const stocks = collectionOf<InventoryDoc>(base, INVENTORY_COLLECTION);
					const locators = collectionOf<unknown>(base, CART_MUTATION_INDEX_COLLECTION);
					return slowStorage(
						{
							...base,
							[INVENTORY_COLLECTION]: {
								...stocks,
								async compareAndSet(id: string, revision: string | null, data: InventoryDoc) {
									if (failing && id === secondSku)
										throw new Error("stock write unavailable for one SKU");
									return stocks.compareAndSet(id, revision, data);
								},
							},
							// Each try of a hold starts by looking up the add that made it.
							[CART_MUTATION_INDEX_COLLECTION]: {
								...locators,
								async get(id: string) {
									if (id === secondSku) tries++;
									return locators.get(id);
								},
							},
						},
						slow,
						callMs,
					);
				},
				queries,
			);
			try {
				// One hold to a cart, in the order the sweep reads them.
				const skuOf = new Map<string, string>();
				for (let i = 0; i < holds; i++) {
					const sku = toSku(`QUEUED-${String(i)}`);
					await h.inventory.seedOnHand(sku, 1);
					const id = await h.reserve(sku, sku);
					await h.attach(sku, sku, id, await h.carts.create(currency("USD")));
					skuOf.set(id, sku);
				}
				const listed = await h.carts.listExpired(h.now.toISOString(), h.expired);
				const queue = listed.map(({ reservationId }) => skuOf.get(reservationId)!);
				expect(queue).toHaveLength(holds);
				secondSku = queue[1]!;
				if (second !== "is released") queue.splice(1, 1);
				// With no add to lead back to, the hold is listed and refused on every lap.
				if (second === "is refused")
					await collectionOf(h.db.storage, CART_MUTATION_INDEX_COLLECTION).delete(secondSku);

				const releasedNow = async () => {
					const skus: string[] = [];
					for (const sku of queue) if ((await h.inventory.getOnHand(sku)) === 1) skus.push(sku);
					return skus;
				};
				const trace: number[] = [];
				let released: string[] = [];
				for (let tick = 0; tick < holds * 4 && released.length < queue.length; tick++) {
					const before = released.length;
					slow.reset();
					await h.tickSummary("fresh", slow.read);
					expect(slow.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
					released = await releasedNow();
					trace.push(released.length - before);
					// Never one further back before the first one left over.
					expect(released, `tick ${String(tick)}`).toEqual(queue.slice(0, released.length));
					// On Free, other legs take some ticks.
					if (queries > DEFAULT_BACKGROUND_WORK)
						expect(released.length, `tick ${String(tick)}`).toBeGreaterThan(before);
					// Tried once, and then not again before the ones behind it.
					if (released.length > 1 && released.length < queue.length) expect(tries).toBe(1);
				}
				report(`queue at ${String(queries)}, the second ${second}`, trace, {});
				expect(released).toEqual(queue);

				if (second !== "fails") return;
				failing = false;
				for (let tick = 0; tick < 8; tick++) await h.tickSummary();
				expect(await h.inventory.getOnHand(toSku(secondSku))).toBe(1);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	// A leg its share stopped runs again in the same tick, with a smaller batch. That
	// listing has to find the place the first one saved, however few holds it may take.
	test.each(
		(
			[
				[30, 0, 1, 12, 2, 3],
				[100, 0, 0, 0, 1, 12],
				[100, 0, 1, 20, 6, 5],
				[600, 40, 14, 20, 4, 15],
			] as const
		).flatMap((row) => (["fail", "are refused"] as const).map((stuck) => [...row, stuck] as const)),
	)(
		"a leg that runs twice in a tick keeps its place: each hold is tried once a lap, in order (budget %i, %i ms a call; behind %i carts of %i waiting adds, %i of %i holds; the two holds in front %s)",
		async (queries, callMs, waiting, adds, carts, holds, stuck) => {
			const slow = new SimulatedClock();
			const failing = new Set<string>();
			const waitingAdds = new Set<string>();
			const seen: string[] = [];
			const h = await fixture(
				"healthy",
				(base) => {
					const stocks = collectionOf<InventoryDoc>(base, INVENTORY_COLLECTION);
					const locators = collectionOf<unknown>(base, CART_MUTATION_INDEX_COLLECTION);
					const keys = collectionOf<unknown>(base, RESERVATION_KEYS_COLLECTION);
					return slowStorage(
						{
							...base,
							[INVENTORY_COLLECTION]: {
								...stocks,
								async compareAndSet(id: string, revision: string | null, data: InventoryDoc) {
									if (failing.has(id)) throw new Error("stock write unavailable for one SKU");
									return stocks.compareAndSet(id, revision, data);
								},
							},
							// Each try of a hold starts by looking up the add that made it.
							[CART_MUTATION_INDEX_COLLECTION]: {
								...locators,
								async get(id: string) {
									seen.push(id);
									return locators.get(id);
								},
							},
							// Each look at an add still waiting for stock starts at its reserve key.
							[RESERVATION_KEYS_COLLECTION]: {
								...keys,
								async get(id: string) {
									if (waitingAdds.has(id)) seen.push(id);
									return keys.get(id);
								},
							},
						},
						slow,
						callMs,
					);
				},
				queries,
			);
			try {
				for (let i = 0; i < 2 + waiting + carts; i++) await h.carts.create(currency("USD"));
				// The order the sweep reads them in: the stuck carts, the waiting adds, the rest.
				const page = await collectionOf<CartDoc>(h.db.storage, CARTS_COLLECTION).query({
					limit: 100,
				});
				const ids = page.items.map(({ id }) => id).filter((id) => id !== h.cartId);
				const queue: string[] = [];
				const good: string[] = [];
				for (const [n, id] of ids.entries()) {
					if (n >= 2 && n < 2 + waiting) {
						for (let i = 0; i < adds; i++) {
							const key = idempotencyKey(`WAITING-${String(n)}-${String(i)}`);
							await h.carts.claimMutation({ key, cartId: id, kind: "add" });
							waitingAdds.add(key);
						}
						continue;
					}
					for (let i = 0; i < (n < 2 ? 1 : holds); i++) {
						const sku = toSku(`LAP-${String(n)}-${String(i).padStart(2, "0")}`);
						await h.inventory.seedOnHand(sku, 1);
						await h.attach(sku, sku, await h.reserve(sku, sku), id);
						queue.push(sku);
						if (n >= 2) good.push(sku);
						else if (stuck === "fail") failing.add(sku);
						// With no add to lead back to, the hold is listed and refused on every lap.
						else await collectionOf(h.db.storage, CART_MUTATION_INDEX_COLLECTION).delete(sku);
					}
				}

				const left = new Set(good);
				const trace: number[] = [];
				while (left.size > 0 && trace.length < 120) {
					slow.reset();
					await h.tickSummary("fresh", slow.read);
					expect(slow.elapsed()).toBeLessThanOrEqual(SWEEP_TICK_BUDGET_MS);
					const before = left.size;
					for (const sku of left) if ((await h.inventory.getOnHand(sku)) === 1) left.delete(sku);
					trace.push(before - left.size);
				}
				report(`lap at ${String(queries)}, 2 ${stuck}, ${String(waiting)} waiting`, trace, {});
				expect(left.size).toBe(0);
				const lap = seen.slice(0, seen.lastIndexOf(queue.at(-1)!) + 1);
				expect(lap.filter((id) => !waitingAdds.has(id))).toEqual(queue);
				// Every waiting add was passed on the way, and none again once a hold behind it was tried.
				expect(new Set(lap.filter((id) => waitingAdds.has(id)))).toEqual(waitingAdds);
				expect(lap.slice(lap.indexOf(good[0]!)).filter((id) => waitingAdds.has(id))).toEqual([]);
			} finally {
				await h.db.close();
			}
		},
		120_000,
	);

	test("a grouped commit crash and an interrupted dangling reserve fit alongside an in-flight expiry", async () => {
		const h = await fixture();
		try {
			const sku = toSku("GROUPED");
			const recoverySku = toSku("IN-FLIGHT");
			const group = 30;
			await h.inventory.seedOnHand(sku, group + 1);
			await h.inventory.seedOnHand(recoverySku, 1);
			const ids = [];
			for (let i = 0; i < group; i++) ids.push(await h.reserve(sku, `committing-${String(i)}`));
			await h.attach(sku, "committing-0", ids[0]!);

			const interruptedIndex = interruptWrite(h.db.storage, RESERVATION_INDEX_COLLECTION, "update");
			const commitInventory = new EmdashInventoryStore({
				storage: interruptedIndex,
				idGen: uuidIdGen,
				clock: h.clock,
			});
			await expect(commitInventory.commitMany(ids)).rejects.toThrow("interrupted write");

			const recovery = await h.reserve(recoverySku, "recover");
			await h.attach(recoverySku, "recover", recovery);
			const interruptedExpiry = new EmdashCartStore({
				storage: h.db.storage,
				inventory: commitInventory,
				idGen: uuidIdGen,
				clock: h.clock,
			});
			await expect(
				interruptedExpiry.expireHold(recovery, h.now.toISOString(), h.expired),
			).rejects.toThrow("interrupted write");
			expect(await h.inventory.getOnHand(recoverySku)).toBe(1);

			const key = idempotencyKey("dangling");
			await h.carts.claimMutation({ cartId: h.cartId, key, kind: "add" });
			const interruptedReserve = new EmdashInventoryStore({
				storage: interruptWrite(h.db.storage, RESERVATION_KEYS_COLLECTION, "update"),
				idGen: uuidIdGen,
				clock: h.clock,
			});
			await expect(interruptedReserve.reserve(sku, 1, key)).rejects.toThrow("interrupted write");
			const keys = collectionOf<ReservationKeyDoc>(h.db.storage, RESERVATION_KEYS_COLLECTION);
			const dangling = await keys.get(key);
			expect(dangling?.state).toBe("claimed");
			expect(await h.inventory.getOnHand(sku)).toBe(0);
			const stocks = collectionOf<InventoryDoc>(h.db.storage, INVENTORY_COLLECTION);
			const indexes = collectionOf<ReservationIndexDoc>(h.db.storage, RESERVATION_INDEX_COLLECTION);
			expect(await indexes.get(recovery)).not.toHaveProperty("terminalState");
			expect(Object.keys((await stocks.get(sku))?.pendingSettlements ?? {})).toHaveLength(group);

			let released = 0;
			for (let tick = 0; tick < 12 && released < 1; tick++) {
				const result = await h.tick();
				released += result.count;
				if (result.count === 1) expect(result.queries).toBeLessThanOrEqual(24);
			}
			expect(released).toBe(1);
			expect(await indexes.get(recovery)).toHaveProperty("terminalState", "released");
			expect(await indexes.get(dangling!.reservationId!)).toHaveProperty(
				"terminalState",
				"released",
			);
			// Two of the interrupted commits are recorded: this cart's own line, by the
			// scan that finds it settled, and one more by the dangling hold's release.
			expect(Object.keys((await stocks.get(sku))?.pendingSettlements ?? {})).toHaveLength(
				group - 2,
			);
			expect((await h.carts.get(h.cartId))?.lines.map((line) => line.reservationState)).toEqual([
				"committed",
			]);
			expect(await h.inventory.getOnHand(sku)).toBe(1);
			expect(await h.inventory.getOnHand(recoverySku)).toBe(1);
			expect((await h.tick()).count).toBe(0);
		} finally {
			await h.db.close();
		}
	}, 120_000);
});

function interruptWrite(
	base: StorageAccess,
	name: string,
	phase: "create" | "update",
): StorageAccess {
	const original = collectionOf<unknown>(base, name);
	const collection = new Proxy(original, {
		get(target, method, receiver) {
			if (method === "compareAndSet") {
				return async (id: string, revision: string | null, data: unknown) => {
					if ((revision === null) === (phase === "create")) throw new Error("interrupted write");
					return target.compareAndSet(id, revision, data);
				};
			}
			const value: unknown = Reflect.get(target, method, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { ...base, [name]: collection };
}

describe("dead carts at the listing step (Free budget)", () => {
	test("lapsed lines whose reservation is no longer live are healed out of the candidate set, so a live hold behind them expires", async () => {
		const suffix = `dead-${crypto.randomUUID()}`;
		const s = stores(new Date(Date.now() - HOUR_MS));
		// Dead carts FIRST, so they sort ahead of the live one: each has a lapsed
		// line whose reservation was released behind the cart's back — a hold
		// `expireHold` will refuse forever. More of them than one Free tick lists.
		for (let i = 0; i < 8; i++) {
			const sku = `DEAD-${suffix}-${String(i)}`;
			await s.inventory.seedOnHand(toSku(sku), 1);
			const key = idempotencyKey(`dead-${suffix}-${String(i)}`);
			const held = await s.inventory.reserve(toSku(sku), 1, key);
			if (!held.ok) throw new Error(held.reason);
			const cartId = await s.cartStore.create(currency("USD"));
			await s.cartStore.upsertLine({
				cartId,
				sku,
				productId: null,
				qty: 1,
				reservationId: held.reservationId,
				expiresAt: new Date(Date.now() - 30 * MINUTE_MS).toISOString(),
				key,
			});
			await s.inventory.release(held.reservationId);
		}
		await seedExpiredHolds(suffix, 1); // the live one, behind them
		const live = toSku(`BUDGET-${suffix}`);
		expect(await s.inventory.getOnHand(live)).toBe(0);

		// The default (Free) budget, as a store on Workers Free runs it.
		const ctx = context(storage);
		const start = Date.now();
		// One cursor store across the ticks, as `ctx.kv` is in production (the tick's
		// fairness state lives there).
		const cursors = memoryCursors();
		for (let tick = 0; tick < 8 && (await s.inventory.getOnHand(live)) === 0; tick++) {
			await runCommerceSweeps(ctx, SWEEP_TASK_NAME, {
				cursors,
				emailSender: recordingSender([]),
				now: new Date(start + tick * MINUTE_MS),
			});
		}
		expect(await s.inventory.getOnHand(live)).toBe(1);
	}, 120_000);
});

describe("the hook's own bookkeeping", () => {
	beforeEach(() => {
		resetSweepBootstrapForTest();
	});

	test("the budget starts at hook entry, and the task is re-affirmed once per isolate, not every tick", async () => {
		const clock = new SimulatedClock();
		let upserts = 0;
		const ctx = {
			...context(storage),
			cron: {
				async schedule() {
					upserts++;
					clock.advance(700); // a slow registration write
				},
				async cancel() {},
				async list() {
					return [];
				},
			},
		} as PluginContext;
		const handler = createCronHandler(
			baseOptions({ tickClock: clock.read, budgetMs: 600 }) as never,
		);
		const event = { name: SWEEP_TASK_NAME, scheduledAt: new Date().toISOString() };

		// The registration ate the whole (tiny) budget before any leg began.
		const first = (await handler(event, ctx)) as CommerceSweepSummary;
		expect(upserts).toBe(1);
		for (const entry of first.legs) expect(entry.deferred).toBe(true);

		clock.reset();
		const second = (await handler(event, ctx)) as CommerceSweepSummary;
		expect(upserts).toBe(1); // latched: no per-minute write, no next-run nudge
		expect(second.legs.some((entry) => entry.deferred !== true)).toBe(true);
	}, 120_000);

	test("re-affirmation writes only when the registered schedule differs", async () => {
		let upserts = 0;
		let registered = "*/15 * * * *";
		const ctx = {
			...context(storage),
			cron: {
				async schedule(_name: string, opts: { schedule: string }) {
					upserts++;
					registered = opts.schedule;
				},
				async cancel() {},
				async list() {
					return [{ name: SWEEP_TASK_NAME, schedule: registered, nextRunAt: "", lastRunAt: null }];
				},
			},
		} as PluginContext;
		await ensureSweepTaskScheduled(ctx); // old cadence → rewritten
		expect(upserts).toBe(1);
		expect(registered).toBe(SWEEP_SCHEDULE);
		await ensureSweepTaskScheduled(ctx); // already current → read only
		expect(upserts).toBe(1);
	});

	test("plugin:activate never rejects when the task cannot be registered", async () => {
		// EmDash 1.2+ runs install → activate once, at first boot, for a config-array
		// plugin with no state row, and DISABLES the plugin (and its cron) for good
		// if the hook fails. A transient cron-table error there must not take the
		// store offline: the latched bootstrap on the next request retries.
		const ctx = {
			...context(storage),
			cron: {
				async schedule() {
					throw new Error("D1_ERROR: transient");
				},
				async cancel() {},
				async list() {
					throw new Error("D1_ERROR: transient");
				},
			},
		} as PluginContext;
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const activated = await createActivateHandler()({}, ctx);
			expect(activated).toMatchObject({ scheduled: false, task: SWEEP_TASK_NAME });
			expect(logged).toHaveBeenCalled();
		} finally {
			logged.mockRestore();
		}
	});

	test("plugin:activate gives up before the host's hook timeout when the cron table stalls", async () => {
		// The host treats a hook that outruns its 5000 ms default exactly like one
		// that threw — and on first boot that disables the plugin for good.
		expect(ACTIVATE_SCHEDULE_BUDGET_MS).toBeLessThan(5_000);
		const ctx = {
			...context(storage),
			cron: {
				async schedule() {},
				async cancel() {},
				list: () => new Promise<never>(() => {}),
			},
		} as PluginContext;
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			const pending = createActivateHandler()({}, ctx);
			await vi.advanceTimersByTimeAsync(ACTIVATE_SCHEDULE_BUDGET_MS);
			// Race a sentinel so a regression fails here, not at vitest's 5 s timeout.
			const settled = await Promise.race([pending, Promise.resolve("still-pending" as const)]);
			expect(settled).toMatchObject({ scheduled: false, task: SWEEP_TASK_NAME });
			expect(logged).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			logged.mockRestore();
		}
	});

	test("the budget timer is cleared once registration finishes (activate and bootstrap)", async () => {
		const ctx = {
			...context(storage),
			cron: {
				async schedule() {},
				async cancel() {},
				async list() {
					return [
						{ name: SWEEP_TASK_NAME, schedule: SWEEP_SCHEDULE, nextRunAt: "", lastRunAt: null },
					];
				},
			},
		} as PluginContext;
		vi.useFakeTimers();
		try {
			expect(await createActivateHandler()({}, ctx)).toMatchObject({ scheduled: true });
			expect(vi.getTimerCount()).toBe(0);
			await bootstrapSweepTask(ctx);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	describe("the first-request bootstrap is bounded too", () => {
		const PENDING = Promise.resolve("still-pending" as const);
		const registered = [
			{ name: SWEEP_TASK_NAME, schedule: SWEEP_SCHEDULE, nextRunAt: "", lastRunAt: null },
		];
		// The FIRST list() stalls until the test settles it; later ones answer at once.
		function stallingFirstList() {
			const first: {
				resolve: (tasks: typeof registered | never[]) => void;
				reject: (err: Error) => void;
			} = { resolve: () => {}, reject: () => {} };
			const calls = { list: 0 };
			const ctx = {
				...context(storage),
				cron: {
					async schedule() {},
					async cancel() {},
					list: () => {
						calls.list++;
						if (calls.list > 1) return Promise.resolve(registered);
						return new Promise<typeof registered | never[]>((resolve, reject) => {
							first.resolve = resolve;
							first.reject = reject;
						});
					},
				},
			} as PluginContext;
			return { ctx, first, calls };
		}

		test("a stalled cron table does not hang the wrapped handler", async () => {
			const { ctx, calls } = stallingFirstList();
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.useFakeTimers();
			try {
				const wrapped = withSweepBootstrap(() => "handled");
				const pending = wrapped({}, ctx);
				await vi.advanceTimersByTimeAsync(ACTIVATE_SCHEDULE_BUDGET_MS);
				expect(await Promise.race([pending, PENDING])).toBe("handled");
				expect(logged).toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(0);
				expect(calls.list).toBe(1);
			} finally {
				vi.useRealTimers();
				logged.mockRestore();
			}
		});

		test("a timeout keeps the latch: a still-stalled attempt is not restarted by the next request", async () => {
			const { ctx, first: stalled, calls } = stallingFirstList();
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.useFakeTimers();
			try {
				const first = bootstrapSweepTask(ctx);
				await vi.advanceTimersByTimeAsync(ACTIVATE_SCHEDULE_BUDGET_MS);
				expect(await Promise.race([first, PENDING])).toBeUndefined();
				// At most one attempt in flight: later requests neither wait nor re-list.
				expect(await Promise.race([bootstrapSweepTask(ctx), PENDING])).toBeUndefined();
				expect(calls.list).toBe(1);
			} finally {
				stalled.resolve([]); // settle the stalled list() so nothing is left pending
				vi.useRealTimers();
				logged.mockRestore();
			}
		});

		test("a late success after the timeout keeps the latch: the next request does not list again", async () => {
			const { ctx, first, calls } = stallingFirstList();
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.useFakeTimers();
			try {
				const timedOut = bootstrapSweepTask(ctx);
				await vi.advanceTimersByTimeAsync(ACTIVATE_SCHEDULE_BUDGET_MS);
				expect(await Promise.race([timedOut, PENDING])).toBeUndefined();
				first.resolve(registered); // the abandoned attempt finishes late
				await vi.advanceTimersByTimeAsync(0);
				const listed = calls.list;
				expect(await Promise.race([bootstrapSweepTask(ctx), PENDING])).toBeUndefined();
				expect(calls.list).toBe(listed);
			} finally {
				vi.useRealTimers();
				logged.mockRestore();
			}
		});

		test("a late rejection after the timeout clears the latch, after a cooldown, with no unhandled rejection", async () => {
			const { ctx, first, calls } = stallingFirstList();
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			// The late rejection is observed in the source. This listener proves it: it
			// is asserted only after a real macrotask, which is when Node reports one.
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => unhandled.push(reason);
			process.on("unhandledRejection", onUnhandled);
			vi.useFakeTimers();
			try {
				const timedOut = bootstrapSweepTask(ctx);
				await vi.advanceTimersByTimeAsync(ACTIVATE_SCHEDULE_BUDGET_MS);
				expect(await Promise.race([timedOut, PENDING])).toBeUndefined();
				first.reject(new Error("D1_ERROR: late"));
				await vi.advanceTimersByTimeAsync(0);
				expect(calls.list).toBe(1);
				// An immediate request does not start a fresh attempt (and wait 3 s again).
				expect(await Promise.race([bootstrapSweepTask(ctx), PENDING])).toBeUndefined();
				expect(calls.list).toBe(1);
				await vi.advanceTimersByTimeAsync(BOOTSTRAP_RETRY_COOLDOWN_MS - 1);
				expect(await Promise.race([bootstrapSweepTask(ctx), PENDING])).toBeUndefined();
				expect(calls.list).toBe(1);
				// Once the cooldown has passed, a request retries.
				await vi.advanceTimersByTimeAsync(1);
				const retry = bootstrapSweepTask(ctx);
				await vi.advanceTimersByTimeAsync(0);
				expect(await Promise.race([retry, PENDING])).toBeUndefined();
				expect(calls.list).toBeGreaterThanOrEqual(2); // retried
				vi.useRealTimers();
				await new Promise((resolve) => setImmediate(resolve));
				expect(unhandled).toEqual([]);
			} finally {
				process.off("unhandledRejection", onUnhandled);
				vi.useRealTimers();
				logged.mockRestore();
			}
		});

		test("a fast failure cools down too: requests inside the cooldown do not list again", async () => {
			let listed = 0;
			const ctx = {
				...context(storage),
				cron: {
					async schedule() {},
					async cancel() {},
					list: () => {
						listed++;
						return Promise.reject(new Error("D1_ERROR: transient"));
					},
				},
			} as PluginContext;
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			// Let the (immediate) failure's promise chain settle before racing the sentinel.
			async function request() {
				const pending = bootstrapSweepTask(ctx);
				await vi.advanceTimersByTimeAsync(0);
				return Promise.race([pending, PENDING]);
			}
			vi.useFakeTimers();
			try {
				expect(await request()).toBeUndefined();
				expect(listed).toBe(1);
				expect(logged).toHaveBeenCalledTimes(1);
				expect(await request()).toBeUndefined();
				await vi.advanceTimersByTimeAsync(BOOTSTRAP_RETRY_COOLDOWN_MS - 1);
				expect(await request()).toBeUndefined();
				expect(listed).toBe(1); // no retry, no extra log line
				expect(logged).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);
				expect(await request()).toBeUndefined();
				expect(listed).toBe(2);
			} finally {
				vi.useRealTimers();
				logged.mockRestore();
			}
		});

		test("resetting the latch for a suite also clears the cooldown", async () => {
			let listed = 0;
			const ctx = {
				...context(storage),
				cron: {
					async schedule() {},
					async cancel() {},
					list: () => {
						listed++;
						return Promise.reject(new Error("D1_ERROR: transient"));
					},
				},
			} as PluginContext;
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				await bootstrapSweepTask(ctx);
				expect(listed).toBe(1);
				resetSweepBootstrapForTest();
				await bootstrapSweepTask(ctx);
				expect(listed).toBe(2);
			} finally {
				logged.mockRestore();
			}
		});
	});

	test("a failed activate leaves the bootstrap free to register the task", async () => {
		// What makes swallowing the activate failure safe: the next request's
		// latched bootstrap still runs, and succeeds once the cron table answers.
		let failing = true;
		let upserts = 0;
		const ctx = {
			...context(storage),
			cron: {
				async schedule() {
					if (failing) throw new Error("D1_ERROR: transient");
					upserts++;
				},
				async cancel() {},
				async list() {
					return [];
				},
			},
		} as PluginContext;
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await createActivateHandler()({}, ctx)).toMatchObject({ scheduled: false });
			failing = false;
			await bootstrapSweepTask(ctx);
			expect(upserts).toBe(1);
		} finally {
			logged.mockRestore();
		}
	});
});

describe("bounded expiry batches", () => {
	test("expire-holds takes at most its batch per tick, and the coupon sweeper no longer waits for a drained expire-orders", async () => {
		const suffix = `batch-${crypto.randomUUID()}`;
		await seedExpiredHolds(suffix, 3);
		await placeExpirableOrder(`${suffix}-o1`);
		await placeExpirableOrder(`${suffix}-o2`);
		const options = baseOptions({ expiryBatchLimit: 1 });

		const first = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, options);
		expect(outcome(first, "expire-holds")).toMatchObject({ ok: true, count: 1, incomplete: true });
		expect(outcome(first, "expire-orders")).toMatchObject({ ok: true, count: 1, incomplete: true });
		// QA2 M2: the coupon sweeper used to defer itself until expire-orders drained —
		// under a Free backlog, for hours. It now runs, and stops its walk at an order
		// the expiry has not reached yet instead (cron-sweeps.sandbox pins that).
		expect(outcome(first, "coupon-orphans").deferred).toBeUndefined();

		const drained = baseOptions({ expiryBatchLimit: 100 });
		const second = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, drained);
		expect(outcome(second, "expire-holds").count).toBeGreaterThanOrEqual(2);
		expect(outcome(second, "expire-holds").incomplete).toBeUndefined();
		expect(outcome(second, "expire-orders").incomplete).toBeUndefined();
		expect(outcome(second, "coupon-orphans").deferred).toBeUndefined();
	}, 120_000);

	test("the outbox reports `incomplete` when its batch ran out before the outbox did", async () => {
		const suffix = `emailbatch-${crypto.randomUUID()}`;
		for (const n of [1, 2, 3]) await placePaidOrder(`${suffix}-${String(n)}`);
		const summary = await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			baseOptions({ emailBatchLimit: 1 }),
		);
		expect(outcome(summary, "order-emails")).toMatchObject({ count: 1, incomplete: true });
		// Drain.
		await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			baseOptions({ emailBatchLimit: 25 }),
		);
	}, 120_000);

	test("a zero, negative or NaN batch limit fails its leg loudly instead of sweeping nothing forever", async () => {
		for (const expiryBatchLimit of [0, -1, Number.NaN]) {
			const summary = await runCommerceSweeps(
				context(storage),
				SWEEP_TASK_NAME,
				baseOptions({ expiryBatchLimit }),
			);
			const holds = summary.legs.find((entry) => entry.leg === "expire-holds");
			expect(holds).toMatchObject({ ok: false });
			expect(holds?.error).toMatch(/positive integer/);
		}
	}, 120_000);
});

describe("per-leg cadence", () => {
	test("the scan legs run on the first tick, are not due a minute later, and run again fifteen minutes on", async () => {
		const cursors = memoryCursors();
		const start = new Date();
		const at = (offsetMs: number) =>
			baseOptions({ cursors, now: new Date(start.getTime() + offsetMs) });

		const first = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, at(0));
		for (const leg of MAINTENANCE_LEGS) expect(outcome(first, leg).notDue).toBeUndefined();

		const next = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, at(MINUTE_MS));
		for (const leg of MAINTENANCE_LEGS) {
			expect(outcome(next, leg)).toMatchObject({ ok: true, notDue: true, count: 0 });
		}
		// The every-tick legs still ran.
		for (const leg of SWEEP_LEGS.filter((name) => !MAINTENANCE_LEGS.includes(name))) {
			expect(outcome(next, leg).notDue).toBeUndefined();
		}

		const later = await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			at(MAINTENANCE_LEG_INTERVAL_MS),
		);
		for (const leg of MAINTENANCE_LEGS) {
			// Except `product-reconcile`, which spaces its PASSES from their start (the D1
			// rows a pass reads, #657): its fifteen-minute check runs, and finds the next
			// pass not due for hours yet.
			if (leg === "product-reconcile") continue;
			expect(outcome(later, leg).notDue).toBeUndefined();
		}
		expect(outcome(later, "product-reconcile")).toMatchObject({ ok: true, notDue: true, count: 0 });
	}, 120_000);

	test("a FAILED scan is stamped: it retries at its own cadence, not every minute", async () => {
		const cursors = memoryCursors();
		const start = new Date();
		const ctx = context(failingCollection(storage, PRODUCT_COMMERCE_COLLECTION));
		const at = (offsetMs: number) =>
			baseOptions({ cursors, now: new Date(start.getTime() + offsetMs) });

		const first = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, at(0));
		expect(first.legs.find((entry) => entry.leg === "sku-transfers")).toMatchObject({ ok: false });
		const next = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, at(MINUTE_MS));
		expect(outcome(next, "sku-transfers")).toMatchObject({ notDue: true });
		const later = await runCommerceSweeps(ctx, SWEEP_TASK_NAME, at(MAINTENANCE_LEG_INTERVAL_MS));
		expect(later.legs.find((entry) => entry.leg === "sku-transfers")).toMatchObject({ ok: false });
	}, 120_000);

	test("a scan leg the budget deferred is due again on the very next tick", async () => {
		const cursors = memoryCursors();
		const clock = new SimulatedClock();
		const start = new Date();
		// A budget of zero defers everything; the stamps must not move.
		const starved = await runCommerceSweeps(context(storage), SWEEP_TASK_NAME, {
			...baseOptions({ cursors, now: start, tickClock: clock.read }),
			budgetMs: 0,
		});
		for (const leg of SWEEP_LEGS) expect(outcome(starved, leg).deferred).toBe(true);

		const next = await runCommerceSweeps(
			context(storage),
			SWEEP_TASK_NAME,
			baseOptions({ cursors, now: new Date(start.getTime() + MINUTE_MS) }),
		);
		for (const leg of MAINTENANCE_LEGS) {
			expect(outcome(next, leg).notDue).toBeUndefined();
			expect(outcome(next, leg).deferred).toBeUndefined();
		}
	}, 120_000);
});

// ── helpers ──────────────────────────────────────────────────────────────────

/** A tick clock a case moves by hand. `read` is bound so it can be passed bare. */
class SimulatedClock {
	#start = 0;
	#now = 0;
	readonly read = (): number => this.#now;
	advance(ms: number): void {
		this.#now += ms;
	}
	elapsed(): number {
		return this.#now - this.#start;
	}
	reset(): void {
		this.#start = this.#now;
	}
}

/** The real store, with every collection call costing `ms` of simulated time —
 *  what a slow database round trip does to the tick's real clock. */
function slowStorage(base: StorageAccess, clock: SimulatedClock, ms: number): StorageAccess {
	return wrapCollections(base, () => clock.advance(ms));
}

/** Fresh cursors (so a case never inherits another's window), an email sender
 *  that cannot egress, and — unless a case is ABOUT the query budget — no query
 *  cap, so a time-budget case is governed by time alone. */
function baseOptions(over: Partial<CommerceSweepOptions> = {}): CommerceSweepOptions {
	return {
		cursors: memoryCursors(),
		emailSender: recordingSender([]),
		queryBudget: 100_000,
		...over,
	};
}

/** The real store, counting every collection call — one D1 query each. */
function countingStorage(base: StorageAccess, counter: { calls: number }): StorageAccess {
	return wrapCollections(base, () => {
		counter.calls++;
	});
}

/** The real store, with one collection whose every call throws. */
function failingCollection(base: StorageAccess, name: string): StorageAccess {
	const wrapped: StorageAccess = { ...base };
	const collection = base[name];
	if (collection === undefined) throw new Error(`no collection ${name}`);
	wrapped[name] = new Proxy(collection, {
		get(target, prop, receiver) {
			const value: unknown = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			return () => Promise.reject(new Error(`${name} is down`));
		},
	});
	return wrapped;
}

function wrapCollections(base: StorageAccess, onCall: () => void): StorageAccess {
	const wrapped: StorageAccess = {};
	for (const [name, collection] of Object.entries(base)) {
		wrapped[name] = new Proxy(collection, {
			get(target, prop, receiver) {
				const value: unknown = Reflect.get(target, prop, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					onCall();
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}
	return wrapped;
}

function recordingSender(sent: SendEmailInput[], onSend?: () => void): EmailSender {
	return {
		async send(input) {
			onSend?.();
			sent.push(input);
		},
	};
}

function memoryCursors(): SweepCursorStore {
	const store = new Map<string, string>();
	return {
		async read(name) {
			return store.get(name) ?? null;
		},
		async write(name, value) {
			store.set(name, value);
		},
	};
}

function context(
	store: StorageAccess,
	seed: Record<string, unknown> = {},
	onKvCall?: () => void,
): PluginContext {
	return {
		http: {
			fetch() {
				throw new Error("a sweep must not make an HTTP request");
			},
		},
		kv: memoryKv(seed, onKvCall),
		storage: store,
		// A CMS in which every product exists, so `product-orphans` and
		// `product-reconcile` run (and are budgeted) like any scan here rather than
		// reporting themselves unwired. Its calls are counted with the kv's, charged
		// as the sweep charges them.
		content: fakeCms().access(onKvCall),
	} as unknown as PluginContext;
}

function outcome(summary: CommerceSweepSummary, name: SweepLeg): SweepLegOutcome {
	const found = summary.legs.find((entry) => entry.leg === name);
	if (found === undefined) throw new Error(`no ${name} leg in the summary`);
	if (!found.ok) throw new Error(`${name} failed: ${found.error ?? "unknown"}`);
	return found;
}

function stores(at?: Date) {
	const clock = at === undefined ? systemClock : new FixedClock(at);
	const inventory = new EmdashInventoryStore({ storage, idGen: uuidIdGen, clock });
	return {
		inventory,
		cartStore: new EmdashCartStore({ storage, inventory, idGen: uuidIdGen, clock }),
		orderStore: new EmdashOrderStore({ storage, inventory, idGen: uuidIdGen, clock }),
	};
}

/** `n` real cart holds of one unit each, on one sku seeded with exactly `n`, all
 *  past their deadline by the wall clock. */
async function seedExpiredHolds(suffix: string, n: number): Promise<string[]> {
	const s = stores(new Date(Date.now() - HOUR_MS));
	const sku = `BUDGET-${suffix}`;
	await s.inventory.seedOnHand(toSku(sku), n);
	const ids: string[] = [];
	for (let i = 0; i < n; i++) {
		const key = idempotencyKey(`line-${suffix}-${String(i)}`);
		const held = await s.inventory.reserve(toSku(sku), 1, key);
		if (!held.ok) throw new Error(`could not reserve: ${held.reason}`);
		const cartId = await s.cartStore.create(currency("USD"));
		await s.cartStore.upsertLine({
			cartId,
			sku,
			productId: null,
			qty: 1,
			reservationId: held.reservationId,
			expiresAt: new Date(Date.now() - 30 * MINUTE_MS).toISOString(),
			key,
		});
		ids.push(held.reservationId);
	}
	expect(await s.inventory.getOnHand(toSku(sku))).toBe(0);
	return ids;
}

/** A physical order over one real adopted reservation. */
async function placeOrder(suffix: string, holdExpiresAt: string): Promise<string> {
	const s = stores(new Date(Date.now() - HOUR_MS));
	const sku = `BUDGET-O-${suffix}`;
	await s.inventory.seedOnHand(toSku(sku), 10);
	const held = await s.inventory.reserve(toSku(sku), 1, idempotencyKey(`res-${suffix}`));
	if (!held.ok) throw new Error(`could not reserve: ${held.reason}`);
	await s.inventory.stampHoldDeadline(
		held.reservationId,
		new Date(Date.now() + DAY_MS).toISOString(),
	);
	const id = `order-${suffix}`;
	await s.inventory.adoptMany({
		reservationIds: [held.reservationId],
		orderId: toOrderId(id),
		holdExpiresAt,
		now: new Date(Date.now() - HOUR_MS).toISOString(),
	});
	await s.orderStore.createFromCart({
		orderId: toOrderId(id),
		cartId: `cart-${suffix}`,
		currency: currency("USD"),
		idempotencyKey: idempotencyKey(`create-${suffix}`),
		holdExpiresAt,
		buyerRef: `buyer-${suffix}@example.test`,
		paymentMethod: "stripe",
		lines: [
			{
				productId: toProductId(`prod-${suffix}`),
				sku: toSku(sku),
				title: "Budget Widget",
				unitPrice: cents(1000),
				currency: currency("USD"),
				quantity: 1,
				fulfillmentKind: "physical",
				reservationId: toReservationId(held.reservationId),
			},
		],
		totals: { subtotal: cents(1000), total: cents(1000), currency: currency("USD") },
	});
	return id;
}

async function placeExpirableOrder(suffix: string): Promise<string> {
	return await placeOrder(suffix, new Date(Date.now() - 30 * MINUTE_MS).toISOString());
}

/** The order's outbox entries, read straight from its document. */
async function outboxOf(suffix: string) {
	const doc = await collectionOf<OrderDoc>(storage, ORDERS_COLLECTION).get(`order-${suffix}`);
	return doc?.emailOutbox ?? [];
}

/** A paid order: `markPaid` enqueues the confirmation the outbox drains. */
async function placePaidOrder(suffix: string): Promise<string> {
	const id = await placeOrder(suffix, new Date(Date.now() + DAY_MS).toISOString());
	await stores().orderStore.markPaid(toOrderId(id));
	return id;
}
