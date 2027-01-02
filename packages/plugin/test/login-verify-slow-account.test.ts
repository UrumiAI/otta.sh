/**
 * Two sign-in links for one new address, redeemed at once while the first one's
 * account write is slow (#647, ADR-0049), through the route a storefront calls and
 * over a real document store whose every call is counted.
 *
 * Two promises are pinned here. `BUSY` says `retryable: true`, so the same link must
 * still work on the next click. And Workers Free allows 50 queries per invocation, so
 * a redeem that waits as long as it may has to leave room for the host's own queries: a
 * wait that ran the budget out would be cut off by the platform instead of answering.
 */
import { email } from "@urumi.ai/otta-domain";
import { CUSTOMERS_COLLECTION, type StorageAccess } from "@urumi.ai/otta-store-emdash";
import { makeSqliteStorage } from "@urumi.ai/otta-store-emdash/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createInProcessCommerceStores } from "../src/commerce/in-process-commerce-stores.js";
import {
	createAccountLoginVerifyHandler,
	type AccountLoginVerifyResult,
} from "../src/storefront/account-routes.js";
import type { PluginContext } from "../src/types.js";
import { commerceStorageLayout } from "./sandbox/storage-layout.js";

/**
 * The most calls one redeem may make, whatever the race does: 36 of Workers Free's 50.
 * The dearest is a redeem that waited the whole time for a peer that failed, then
 * created the account itself. It is 33 calls below, and three more if the redeem first
 * lost the address claim to that peer. Session mint also reads the customer's
 * bulk-revoke watermark (issue #827), which is one of those calls.
 */
const WORST_CASE_CALLS = 36;

type Hold = (collection: string, method: string, args: unknown[]) => Promise<void> | undefined;

interface Deferred {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

function deferred(): Deferred {
	let settle: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		settle = resolve;
	});
	return { promise, resolve: () => settle?.() };
}

/** Run `wait` on the winner's account write, the one that creates the document. */
function holdAccountWrite(wait: () => Promise<void>): Hold {
	return (collection, method, args) =>
		collection === CUSTOMERS_COLLECTION && method === "compareAndSet" && args[1] === null
			? wait()
			: undefined;
}

/** A context over `storage` counting each storage and kv call (one query each). */
function countedContext(storage: StorageAccess, hold?: Hold) {
	const counts = { total: 0 };
	const wrapped: StorageAccess = {};
	for (const [name, collection] of Object.entries(storage)) {
		wrapped[name] = new Proxy(collection, {
			get(target, prop, receiver) {
				const value: unknown = Reflect.get(target, prop, receiver);
				if (typeof value !== "function") return value;
				return async (...args: unknown[]) => {
					counts.total++;
					await hold?.(name, String(prop), args);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}
	const kv = <T>(answer: T) => {
		return async (): Promise<T> => {
			counts.total++;
			return answer;
		};
	};
	const ctx = {
		http: {
			fetch() {
				throw new Error("no egress");
			},
		},
		kv: { get: kv(null), set: kv(undefined), delete: kv(false), list: kv([]) },
		storage: wrapped,
	} as unknown as PluginContext;
	return { ctx, counts };
}

let db: Awaited<ReturnType<typeof makeSqliteStorage>>;
beforeEach(async () => {
	db = await makeSqliteStorage(commerceStorageLayout());
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
}, 60_000);
afterEach(async () => {
	vi.restoreAllMocks();
	await db.close();
});

async function links(count: number): Promise<Array<{ challengeId: string; token: string }>> {
	const { credentialVerifier } = createInProcessCommerceStores(countedContext(db.storage).ctx);
	const issued = [];
	for (let i = 0; i < count; i++) {
		const link = await credentialVerifier.issueChallenge(email("new@example.test"));
		if (!link.ok) throw new Error("the request must be admitted");
		issued.push({ challengeId: link.challengeId, token: link.token });
	}
	return issued;
}

async function verify(
	ctx: PluginContext,
	link: { challengeId: string; token: string } | undefined,
): Promise<AccountLoginVerifyResult> {
	if (link === undefined) throw new Error("no link");
	return (await createAccountLoginVerifyHandler()(
		{ input: link, request: { method: "POST", url: "/", headers: {} } },
		ctx,
	)) as AccountLoginVerifyResult;
}

test("BUSY is a promise kept: the link behind it still signs in", async () => {
	const [first, second] = await links(2);
	const writing = deferred();
	const gate = deferred();
	const slow = countedContext(
		db.storage,
		holdAccountWrite(() => {
			writing.resolve();
			return gate.promise;
		}),
	);
	const winner = verify(slow.ctx, first);
	await writing.promise;

	// The account never lands while this redeem waits, so it spends its whole wait.
	const waiting = countedContext(db.storage);
	expect(await verify(waiting.ctx, second)).toEqual({ ok: false, error: "BUSY", retryable: true });
	expect(waiting.counts.total).toBe(22);

	gate.resolve();
	expect(await winner).toMatchObject({ ok: true });
	const retry = countedContext(db.storage);
	expect(await verify(retry.ctx, second)).toMatchObject({ ok: true });
	// Still single use.
	expect(await verify(retry.ctx, second)).toEqual({ ok: false, reason: "CONSUMED" });
}, 30_000);

test("a redeem that waited and then signed in stays within Workers Free's queries", async () => {
	const [first, second] = await links(2);
	const writing = deferred();
	const slow = countedContext(
		db.storage,
		holdAccountWrite(() => {
			writing.resolve();
			return new Promise((resolve) => setTimeout(resolve, 600));
		}),
	);
	const winner = verify(slow.ctx, first);
	await writing.promise;
	const waiting = countedContext(db.storage);
	expect(await verify(waiting.ctx, second)).toMatchObject({ ok: true });
	expect(await winner).toMatchObject({ ok: true });
	expect(waiting.counts.total).toBeLessThanOrEqual(WORST_CASE_CALLS);
}, 30_000);

test("a redeem that waited for a peer that failed creates the account itself, within budget", async () => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	const [first, second] = await links(2);
	const writing = deferred();
	const gate = deferred();
	const failing = countedContext(
		db.storage,
		holdAccountWrite(async () => {
			writing.resolve();
			await gate.promise;
			throw new Error("the account write failed");
		}),
	);
	const peer = verify(failing.ctx, first);
	await writing.promise;
	// The peer fails once this redeem is waiting: its first attempt looks for the account
	// twice (its own lookup, then the refused registration's), so the third look is a wait.
	let looks = 0;
	const waiting = countedContext(db.storage, (collection, method) => {
		if (collection === CUSTOMERS_COLLECTION && method === "get" && ++looks === 3) gate.resolve();
		return undefined;
	});
	expect(await verify(waiting.ctx, second)).toMatchObject({ ok: true });
	expect(await peer).toEqual({ ok: false, error: "RENDER_FAILED" });
	expect(waiting.counts.total).toBe(33);
	// The failed peer's link was not spent either.
	expect(await verify(countedContext(db.storage).ctx, first)).toMatchObject({ ok: true });
}, 30_000);

test("a sign-in nobody races costs 21 calls for a new account and 12 for an existing one", async () => {
	const [first, second] = await links(2);
	const created = countedContext(db.storage);
	expect(await verify(created.ctx, first)).toMatchObject({ ok: true });
	expect(created.counts.total).toBe(21);
	const existing = countedContext(db.storage);
	expect(await verify(existing.ctx, second)).toMatchObject({ ok: true });
	expect(existing.counts.total).toBe(12);
});
