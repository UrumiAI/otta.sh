/**
 * Bulk session revoke stays inside a bounded query budget (issue #827).
 *
 * The document store has no multi-row update (ADR-0019), so a per-session
 * compare-and-set loop would spend two writes per live session and blow
 * Workers Free's 50 D1 queries for a customer with many sessions. The adapter
 * writes one watermark document instead.
 */
import { customerId } from "@urumi.ai/otta-domain";
import { expect, test } from "vitest";
import { describeEachDialect } from "./describe-each-dialect.js";
import { IDENTITY_LAYOUT } from "./identity-collections.js";
import { makeIdentityHarness } from "./identity-harness.js";
import type { StorageAccess, StorageCollection } from "../src/index.js";

const CUST = customerId("cust-revoke-all");
const MANY = 25;

function countingStorage(storage: StorageAccess): { storage: StorageAccess; ops: string[] } {
	const ops: string[] = [];
	const wrapped: StorageAccess = {};
	for (const [name, collection] of Object.entries(storage)) {
		wrapped[name] = new Proxy(collection as StorageCollection, {
			get(target, method, receiver) {
				const value = Reflect.get(target, method, receiver) as unknown;
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					ops.push(`${name}.${String(method)}`);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}
	return { storage: wrapped, ops };
}

describeEachDialect("session bulk revoke budget", (ctx) => {
	const bound = ctx.useStorage(IDENTITY_LAYOUT);

	test("revokeAllForCustomer writes one watermark, not one row per session", async () => {
		const counted = countingStorage(bound.storage);
		const h = makeIdentityHarness(bound.storage, { storageForStore: counted.storage });
		const tokens: string[] = [];
		for (let i = 0; i < MANY; i++) {
			tokens.push((await h.sessionStore.create(CUST)).token);
			h.advance(1);
		}
		counted.ops.length = 0;

		expect(await h.sessionStore.revokeAllForCustomer(CUST)).toBe(MANY);

		const sessionWrites = counted.ops.filter(
			(op) =>
				op === "sessions.compareAndSet" || op === "sessions.updateIf" || op === "sessions.put",
		);
		expect(sessionWrites, "bulk revoke must not write each session document").toEqual([]);
		expect(
			counted.ops.filter((op) => op.startsWith("session_revocations.")).length,
		).toBeGreaterThan(0);
		expect(counted.ops.length).toBeLessThan(50);

		for (const token of tokens) {
			expect(await h.sessionStore.validate(token)).toBeNull();
		}
	});
});
