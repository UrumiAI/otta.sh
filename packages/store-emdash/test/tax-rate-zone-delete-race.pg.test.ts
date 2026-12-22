/**
 * Guarded tax-rate creates racing the delete of the zone they name, on Postgres.
 * The zone half of `tax-rate-class-delete-race.pg.test.ts` (#742).
 *
 * **Postgres-required**: better-sqlite3 serializes writes in-process, so it can
 * verify the statements but cannot lose a race.
 *
 * A rate lives in its CLASS document, so the zone delete's compare-and-delete
 * cannot see one land. Instead each create registers the class revision it will
 * embed against on the zone document, and the delete moves that revision before
 * it scans for rates. So in every round exactly one of two worlds holds:
 *
 * - **the delete won**: the zone is GONE, every create was refused
 *   `TAX_RATE_REFERENCE`, no rate and no id claim of theirs is left;
 * - **a create won first**: the delete answered `in_use_by_tax_rates`, the zone
 *   still exists, and every create landed.
 *
 * Without the fence both sides can succeed, leaving a rate on a deleted zone.
 */
import { describe, expect, test } from "vitest";
import { CAS_MAX_ATTEMPTS } from "../src/index.js";
import { makePgStorage, PG_ENABLED } from "./describe-each-dialect.js";
import { RULES_LAYOUT } from "./rules-collections.js";
import { makeShippingRulesHarness, makeTaxRulesHarness } from "./rules-harness.js";

/** Creators per round. Each has its own class, so none is a duplicate of another
 *  and only the shared zone document orders them. */
const CREATORS = 8;
const ROUNDS = 48;
/** The delete starts at one of this many points before the first create lands. */
const DELETE_STEPS = 8;

const rateId = (round: number, i: number): string => `r-${String(round)}-${String(i)}`;

describe.skipIf(!PG_ENABLED)("tax-rate create vs zone delete race [postgres]", () => {
	test("the zone is gone XOR it exists and every rate was created", async () => {
		const db = await makePgStorage(RULES_LAYOUT, CREATORS + 6);
		const deepest = { createTaxRate: 0, deleteShippingZone: 0 };
		const onCasAttempts = (operation: string, attempts: number): void => {
			if (operation === "createTaxRate" || operation === "deleteShippingZone") {
				deepest[operation] = Math.max(deepest[operation], attempts);
			}
		};
		const tax = makeTaxRulesHarness(db.storage, { onCasAttempts });
		const shipping = makeShippingRulesHarness(db.storage, { onCasAttempts });
		const outcomes = { deleteWon: 0, createWon: 0 };
		try {
			for (let i = 0; i < CREATORS; i++) {
				await tax.store.createClass({ id: `c-${String(i)}`, name: "Racing" });
			}
			const createsFor = (round: number, zoneId: string): (() => Promise<unknown>)[] =>
				Array.from(
					{ length: CREATORS },
					(_unused, i) => () =>
						tax.store.createRate(
							{
								id: rateId(round, i),
								taxClassId: `c-${String(i)}`,
								zoneId,
								rateBps: 700 + i,
								appliesToShipping: false,
								requireDeclaredClass: true,
							},
							shipping.store,
						),
				);
			// Only a delete that starts before the first rate lands can win, so measure
			// that window on this database rather than guess it. The first pass opens
			// the pool's connections; the second is the one timed.
			let windowMs = 0;
			for (const round of [-2, -1]) {
				const zoneId = `z-warm${String(round)}`;
				await shipping.store.createZone({ id: zoneId, name: "Warm", regions: null });
				const startedAt = performance.now();
				const creates = createsFor(round, zoneId).map((run) => run());
				await Promise.race(creates);
				windowMs = performance.now() - startedAt;
				await Promise.all(creates);
			}

			for (let round = 0; round < ROUNDS; round++) {
				const zoneId = `z-${String(round)}`;
				await shipping.store.createZone({ id: zoneId, name: "Racing", regions: null });
				const tasks = createsFor(round, zoneId);
				const at = round % (CREATORS + 1);
				const delayMs = (windowMs * (round % DELETE_STEPS)) / DELETE_STEPS;
				tasks.splice(at, 0, async () => {
					if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
					return shipping.store.deleteZone(zoneId, tax.store);
				});
				const settled = await Promise.allSettled(tasks.map((run) => run()));
				const deleted = settled[at];
				const created = settled.filter((_s, i) => i !== at);

				expect(deleted?.status, `round ${String(round)}: delete settles`).toBe("fulfilled");
				const deleteResult = deleted?.status === "fulfilled" ? deleted.value : undefined;
				const won = created.filter((s) => s.status === "fulfilled");
				for (const lost of created.filter((s) => s.status === "rejected")) {
					expect(lost.reason, `round ${String(round)}: a refused create`).toMatchObject({
						code: "TAX_RATE_REFERENCE",
						zoneId,
					});
				}

				const stored = (await tax.store.listRatesForZone(zoneId)).map((rate) => rate.id);
				if ((deleteResult as { ok?: boolean } | undefined)?.ok === true) {
					outcomes.deleteWon++;
					expect(stored, `round ${String(round)}: no rate on a deleted zone`).toEqual([]);
					expect(won, `round ${String(round)}: delete won, no create landed`).toHaveLength(0);
					expect(await shipping.zones.get(zoneId)).toBeNull();
					for (let i = 0; i < CREATORS; i++) {
						expect(
							await tax.rateOwners.get(rateId(round, i)),
							`claim ${rateId(round, i)} given back`,
						).toBeNull();
					}
				} else {
					outcomes.createWon++;
					expect(deleteResult).toMatchObject({ ok: false, reason: "in_use_by_tax_rates" });
					expect(await shipping.zones.get(zoneId)).not.toBeNull();
					// The zone never left, so no create could have been refused.
					expect(won).toHaveLength(CREATORS);
					expect(stored).toHaveLength(CREATORS);
				}
			}
			// Both worlds, and a lost compare-and-set on each side, must have occurred,
			// or this proved nothing.
			expect(outcomes.deleteWon).toBeGreaterThan(0);
			expect(outcomes.createWon).toBeGreaterThan(0);
			expect(deepest.createTaxRate).toBeGreaterThan(1);
			expect(deepest.deleteShippingZone).toBeGreaterThan(1);
			expect(deepest.createTaxRate).toBeLessThanOrEqual(CAS_MAX_ATTEMPTS);
			console.log(
				`[tax-rate-zone-delete-race] delete won ${String(outcomes.deleteWon)}, ` +
					`create won ${String(outcomes.createWon)} of ${String(ROUNDS)} rounds; ` +
					`max CAS attempts create ${String(deepest.createTaxRate)}, ` +
					`delete ${String(deepest.deleteShippingZone)}`,
			);
		} finally {
			await db.close();
		}
	}, 120_000);
});
