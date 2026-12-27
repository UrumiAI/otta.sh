/**
 * `waitsMs`: the retry loop's fixed schedule, for a step that waits for a peer to
 * finish (#647). The jittered backoff is covered by every race suite; what is pinned
 * here is that a schedule replaces both the backoff and the attempt ceiling.
 */
import { expect, test } from "vitest";
import {
	CAS_RETRY,
	casDone,
	isStorageContentionError,
	withCasRetry,
	type CasStep,
} from "../src/index.js";

async function run(step: (attempt: number) => Promise<CasStep<number>>) {
	const slept: number[] = [];
	const depths: number[] = [];
	const outcome = await withCasRetry("wait", step, {
		waitsMs: [50, 100, 1500],
		// Neither applies to a step that sets its own schedule.
		maxAttempts: 1,
		random: () => 0,
		sleep: async (ms) => {
			slept.push(ms);
		},
		onAttempts: (_operation, attempts) => depths.push(attempts),
	}).catch((err: unknown) => err);
	return { outcome, slept, depths };
}

test("a step that never finishes sleeps the whole schedule, looks once more, and gives up", async () => {
	const { outcome, slept, depths } = await run(async () => CAS_RETRY);
	expect(isStorageContentionError(outcome)).toBe(true);
	expect(slept).toEqual([50, 100, 1500]);
	expect(depths).toEqual([4]);
});

test("a step that finishes on the last look is a success", async () => {
	const { outcome, slept } = await run(async (attempt) =>
		attempt === 4 ? casDone(attempt) : CAS_RETRY,
	);
	expect(outcome).toBe(4);
	expect(slept).toEqual([50, 100, 1500]);
});
