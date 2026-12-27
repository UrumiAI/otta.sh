/**
 * Email uniqueness under real concurrency — what the `customers.email` UNIQUE
 * constraint gave for free, now assembled out of a claim document and a
 * compare-and-set.
 *
 * It is **Postgres-required** and stays that way: better-sqlite3 serializes writes
 * in-process, so it can verify the statements but cannot lose a race. Three things
 * are being proven, and the third is the one a claim design can get wrong:
 *
 * 1. Of N concurrent registrations of one address exactly one succeeds and the rest
 *    raise the domain's own `DuplicateCustomerEmailError` — the error the login
 *    use-case already re-reads on.
 * 2. A loser leaves NOTHING: one customer document, one claim, and the claim names
 *    the winner. The claim is taken before any customer write, so a loser never
 *    wrote one; and the compensating release cannot take the winner's claim away,
 *    because it is pinned to a revision and to its own customer id.
 * 3. The verifier's get-or-create resolves N concurrent redeems of one address to
 *    ONE customer id. That path races `create` against itself deliberately — it is
 *    the only caller that expects the duplicate error — so it is the one that would
 *    expose a claim which refused without the account being reachable.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { email, DuplicateCustomerEmailError } from "@urumi.ai/otta-domain";
import { describe, expect, test } from "vitest";
import { CUSTOMERS_COLLECTION, type StorageAccess, type StorageCollection } from "../src/index.js";
import { makePgStorage, PG_ENABLED } from "./describe-each-dialect.js";
import { IDENTITY_LAYOUT } from "./identity-collections.js";
import { makeIdentityHarness, type IdentityHarness } from "./identity-harness.js";
import { delegatingCollection, settleOne, withCollection } from "./helpers/fault-injection.js";

/**
 * The hand-set attempt budget the registration stampede is held to — tighter than
 * `CAS_MAX_ATTEMPTS`, so raising the package ceiling cannot turn a passing shape
 * green by accident.
 *
 * The bound is a property of the claim document: an attempt is lost only when a peer
 * wrote the claim, and a claim a live account holds refuses every later caller with
 * no write at all. So the depth tracks the takeovers, not the crowd — by
 * construction at most 2 (lose the create-if-absent to the one peer that took it,
 * then be refused), measured at 1 at N=30.
 *
 * The get-or-create shape is NOT held to this number; see its own bounds below.
 */
const CAS_ATTEMPT_BUDGET = 12;

/**
 * The redeemer's get-or-create re-read. It is a WAIT, not a compare-and-set
 * contention depth: a redeemer that finds the address claimed but the account not
 * yet readable looks again, on a fixed schedule, until the winner's account write
 * lands. No peer's progress is what it loses to — it is the winner's own few
 * statements still in flight — so its attempt count says how long that write took,
 * not how many callers there were (#636), and the suite holds it to no depth. That a
 * redeemer waits at all is not left to the runner's speed: see
 * {@link gateAccountWrite}.
 */
const RESOLVE_WAIT_OPERATION = "verifyChallenge.resolveCustomer";

/**
 * The most times a redeemer's FIRST attempt can read the winner's account and miss:
 * the step's `getByEmail`, and the `create`'s own claim-step lookup before it is
 * refused. Any miss past these is a wait attempt looking for the account.
 */
const MISSES_IN_FIRST_ATTEMPT = 2;

/** The account write the issue measured: 9 of 12 redeems failed behind it (#647). */
const SLOW_ACCOUNT_WRITE_MS = 600;

/** A gate that is never opened by a wait fails the loop instead of hanging it. */
const GATE_TIMEOUT_MS = 10_000;

/** Which redeemer a storage call belongs to, so a wait attempt is attributable. */
const redeemer = new AsyncLocalStorage<number>();

interface AccountWriteGate {
	readonly storage: StorageAccess;
	/** Re-arm for the next loop: the next account write is held again. */
	arm(): void;
	/** How many account writes the gate held this loop. */
	held(): number;
	/** Whether the held write was let go by a redeemer's retry, not by the timeout. */
	releasedByWait(): boolean;
}

/**
 * Hold the winner's account write until a peer is provably WAITING for it.
 *
 * This takes the runner's speed out of the get-or-create race. The write is let go
 * once one redeemer has read the unwritten account more often than a first attempt
 * can ({@link MISSES_IN_FIRST_ATTEMPT}), so a retry is guaranteed rather than hoped
 * for. The peers go on looking while the write lands: their wait is bounded by time
 * (#647), so a slow landing does not run it out.
 *
 * `onCasAttempts` cannot be the release signal: it reports a step's depth when the
 * step FINISHES, and no waiting step can finish while the account write is held.
 */
function gateAccountWrite(storage: StorageAccess): AccountWriteGate {
	const raw = storage[CUSTOMERS_COLLECTION] as StorageCollection;
	let held = 0;
	let released = false;
	let byWait = false;
	let open: (() => void) | undefined;
	let gate = Promise.resolve();
	const misses = new Map<number, number>();
	const release = (fromWait: boolean): void => {
		if (released) return;
		released = true;
		byWait = fromWait;
		open?.();
	};
	const collection = delegatingCollection(raw, {
		compareAndSet(id, expectedRevision, data) {
			// The create-if-absent of an account document; only the winner reaches one.
			if (expectedRevision !== null || held > 0) {
				return raw.compareAndSet(id, expectedRevision, data);
			}
			held++;
			const timer = setTimeout(() => release(false), GATE_TIMEOUT_MS);
			return gate
				.then(() => raw.compareAndSet(id, expectedRevision, data))
				.finally(() => clearTimeout(timer));
		},
		async get(id) {
			const account = await raw.get(id);
			const who = redeemer.getStore();
			if (who !== undefined && account === null) {
				const missed = (misses.get(who) ?? 0) + 1;
				misses.set(who, missed);
				if (held > 0 && missed > MISSES_IN_FIRST_ATTEMPT) release(true);
			}
			return account;
		},
	});
	return {
		storage: withCollection(storage, CUSTOMERS_COLLECTION, collection),
		arm() {
			held = 0;
			released = false;
			byWait = false;
			misses.clear();
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
		},
		held: () => held,
		releasedByWait: () => byWait,
	};
}

interface Fixture {
	harness: IdentityHarness;
	maxAttempts(): number;
	maxAttemptsFor(operation: string): number;
	/** The deepest attempt count over every operation except the ones named. */
	maxAttemptsExcept(...operations: string[]): number;
	reset(): Promise<void>;
	close(): Promise<void>;
}

/** The deepest attempt count among the given per-operation maxima. */
function deepestOf(operations: Iterable<[string, number]>): number {
	let deepest = 0;
	for (const [, attempts] of operations) deepest = Math.max(deepest, attempts);
	return deepest;
}

async function fresh(
	poolMax: number,
	cap?: number,
	wrap?: (storage: StorageAccess) => StorageAccess,
): Promise<Fixture> {
	const db = await makePgStorage(IDENTITY_LAYOUT, poolMax);
	const perOperation = new Map<string, number>();
	const harness = makeIdentityHarness(db.storage, {
		maxActiveChallenges: cap,
		storageForStore: wrap?.(db.storage),
		onCasAttempts: (operation, attempts) => {
			perOperation.set(operation, Math.max(perOperation.get(operation) ?? 0, attempts));
		},
	});
	return {
		harness,
		maxAttempts: () => deepestOf(perOperation),
		maxAttemptsFor: (operation) => perOperation.get(operation) ?? 0,
		maxAttemptsExcept: (...operations) =>
			deepestOf([...perOperation].filter(([operation]) => !operations.includes(operation))),
		reset: () => db.reset(),
		close: () => db.close(),
	};
}

describe.skipIf(!PG_ENABLED)("customer email claim [postgres]", () => {
	test("fires N concurrent create() for one address; exactly one wins and the losers leave nothing", async () => {
		const N = 30;
		const LOOPS = 15;
		const fx = await fresh(N + 4);
		try {
			for (let loop = 0; loop < LOOPS; loop++) {
				await fx.reset();
				const results = await Promise.all(
					Array.from({ length: N }, () =>
						settleOne(fx.harness.customerStore.create({ email: email("RACE@Example.com") })),
					),
				);
				const winners = results.filter((r) => !(r instanceof Error));
				const duplicates = results.filter((r) => r instanceof DuplicateCustomerEmailError);
				expect(winners, `loop ${String(loop)}: winners`).toHaveLength(1);
				expect(duplicates, `loop ${String(loop)}: duplicates`).toHaveLength(N - 1);
				// One account document, and NO half-registered losers: a caller that did not
				// take the claim never reached a customer write at all.
				expect(await fx.harness.customers.count(), `loop ${String(loop)}: documents`).toBe(1);
				const claim = await fx.harness.emailClaims.get("race@example.com");
				const winner = await fx.harness.customerStore.getByEmail(email("race@example.com"));
				expect(claim?.customerId, `loop ${String(loop)}: the claim names the winner`).toBe(
					winner?.id,
				);
				// And nothing else is claimed: the losers' compensating releases removed their
				// own claims and could not touch the winner's.
				expect(await fx.harness.emailClaims.count(), `loop ${String(loop)}: claims`).toBe(1);
			}
			expect(fx.maxAttempts()).toBeLessThanOrEqual(CAS_ATTEMPT_BUDGET);
		} finally {
			await fx.close();
		}
	}, 180_000);

	test("N concurrent redeems of one address resolve to ONE customer (get-or-create race)", async () => {
		const N = 12;
		const LOOPS = 8;
		const EMAIL = email("getorcreate@example.com");
		let gate: AccountWriteGate | undefined;
		const fx = await fresh(N + 4, N, (storage) => {
			gate = gateAccountWrite(storage);
			return gate.storage;
		});
		if (gate === undefined) throw new Error("the gate was not installed");
		try {
			for (let loop = 0; loop < LOOPS; loop++) {
				await fx.reset();
				gate.arm();
				const issued = [];
				for (let i = 0; i < N; i++) {
					const result = await fx.harness.verifier.issueChallenge(EMAIL);
					if (!result.ok) throw new Error("the cap was widened for this shape");
					issued.push(result);
				}
				const verified = await Promise.all(
					issued.map((challenge, i) =>
						redeemer.run(i, () =>
							settleOne(
								fx.harness.verifier.verifyChallenge(challenge.challengeId, challenge.token),
							),
						),
					),
				);
				// One account write, held until a peer was waiting for it.
				expect(gate.held(), `loop ${String(loop)}: account writes held`).toBe(1);
				expect(gate.releasedByWait(), `loop ${String(loop)}: released by a waiting peer`).toBe(
					true,
				);
				const ids = new Set<string>();
				for (const result of verified) {
					// A StorageContentionError here is the wait for the account running out (#647).
					expect(result, `loop ${String(loop)}: redeem (see #647)`).toMatchObject({ ok: true });
					const answer = result as { ok: true; customerId: string };
					ids.add(answer.customerId);
				}
				// One id for every redeem, and one document behind it.
				expect(ids.size, `loop ${String(loop)}: distinct customer ids`).toBe(1);
				expect(await fx.harness.customers.count(), `loop ${String(loop)}: documents`).toBe(1);
				expect(await fx.harness.emailClaims.count(), `loop ${String(loop)}: claims`).toBe(1);
			}
			// The contention in this shape is the N slot releases on ONE throttle document:
			// a release loses only when a peer's release committed, and each peer commits
			// exactly once, so no release loses more than N - 1 times. Every other
			// compare-and-set here is on a document no peer writes, or is refused after one
			// loss. Measured at 5–7 at N=12.
			expect(fx.maxAttemptsExcept(RESOLVE_WAIT_OPERATION)).toBeLessThanOrEqual(N);
			// Both depths were actually recorded — a broken observer cannot pass at 0 — and
			// the gate guaranteed at least one redeemer waited and retried.
			expect(fx.maxAttemptsFor("releaseChallengeSlot")).toBeGreaterThanOrEqual(1);
			expect(fx.maxAttemptsFor(RESOLVE_WAIT_OPERATION)).toBeGreaterThanOrEqual(2);
		} finally {
			await fx.close();
		}
	}, 180_000);

	test("N concurrent redeems outlast a slow account write, and none loses its link (#647)", async () => {
		const EMAIL = email("slowaccount@example.com");
		// 3 is the most production admits per address; 12 is the crowd the issue measured.
		for (const N of [3, 12]) {
			let slowed = 0;
			const fx = await fresh(N + 4, N, (storage) => {
				const raw = storage[CUSTOMERS_COLLECTION] as StorageCollection;
				return withCollection(
					storage,
					CUSTOMERS_COLLECTION,
					delegatingCollection(raw, {
						async compareAndSet(id, expectedRevision, data) {
							if (expectedRevision === null) {
								slowed++;
								await new Promise((resolve) => setTimeout(resolve, SLOW_ACCOUNT_WRITE_MS));
							}
							return raw.compareAndSet(id, expectedRevision, data);
						},
					}),
				);
			});
			try {
				const issued = [];
				for (let i = 0; i < N; i++) {
					const result = await fx.harness.verifier.issueChallenge(EMAIL);
					if (!result.ok) throw new Error("the cap was widened for this shape");
					issued.push(result);
				}
				const verified = await Promise.all(
					issued.map((link) =>
						settleOne(fx.harness.verifier.verifyChallenge(link.challengeId, link.token)),
					),
				);
				const account = await fx.harness.customerStore.getByEmail(EMAIL);
				expect(slowed, `N=${String(N)}: account writes slowed`).toBe(1);
				expect(verified, `N=${String(N)}: every redeem`).toEqual(
					issued.map(() => ({ ok: true, customerId: account?.id })),
				);
				expect(await fx.harness.customers.count(), `N=${String(N)}: documents`).toBe(1);
			} finally {
				await fx.close();
			}
		}
	}, 60_000);
});
