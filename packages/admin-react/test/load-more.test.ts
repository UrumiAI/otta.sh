/**
 * What a second page does to the first (F24), and what the count calls rows
 * drawn from more than one response.
 *
 * NO DOCUMENT HERE ON PURPOSE. Accumulation is a pure function of what is on
 * screen and what just arrived, and it is written as one so the hard part — the
 * merge, and which requests extend versus reset — can be pinned without a
 * render. The seams that genuinely need a live document (the click, the effect
 * that fires the second request, the rows the operator can count) are in
 * `load-more-dom.test.tsx`.
 */
import {
	ACCUMULATED_SUFFIX,
	ORDERS_EMPTY,
	ORDERS_NOUN,
	ORDERS_NO_MATCH,
	listOutcome,
} from "@urumi.ai/otta-admin-presentation";
import { describe, expect, test } from "vitest";
import {
	REFRESHING_LABEL,
	REFRESH_BUSY_TITLE,
	REFRESH_FAILED_TITLE,
	REFRESH_LABEL,
	REFRESH_REFUSED_NOTE,
	REFRESH_TITLE,
	continuationCursor,
	mergeById,
	refreshControl,
	refreshWalk,
	refreshedTrail,
	sameFilter,
	walkWindow,
	type PageArrival,
} from "../src/accumulate.js";
import {
	nextPage as ordersNextPage,
	ordersFailureCard,
	pageAfterFailure,
	type OrdersResponse,
} from "../src/orders/orders-list.js";

interface Row {
	readonly id: string;
	readonly label: string;
}

const identify = (row: Row): string => row.id;

const row = (id: string, label = id): Row => ({ id, label });

describe("merging a page into the rows already on screen", () => {
	test("every split of a short scan keeps first positions and latest content (F24)", () => {
		for (let mask = 0; mask < 32; mask++) {
			const scan = Array.from({ length: 5 }, (_, i) => row((mask >> i) & 1 ? "a" : "b", String(i)));
			const ids = [...new Set(scan.map(identify))];
			const expected = ids.map((id) => scan.findLast((r) => r.id === id));
			for (let split = 0; split <= scan.length; split++) {
				expect(mergeById(scan.slice(0, split), scan.slice(split), identify)).toEqual(expected);
			}
			for (const arrival of ["replace", "reset"] as const) {
				const page = ordersNextPage(null, ordersPage(scan.map(identify), null), arrival);
				expect(page.orders.map((o) => o.id)).toEqual(ids);
			}
		}
	});

	test("distinct rows APPEND, in arrival order", () => {
		const merged = mergeById([row("a"), row("b")], [row("c"), row("d")], identify);
		expect(merged.map(identify)).toEqual(["a", "b", "c", "d"]);
	});

	test("nothing accumulated yet — the incoming page IS the answer", () => {
		const incoming = [row("a")];
		expect(mergeById([], incoming, identify)).toBe(incoming);
	});

	test("an overlapping id appears ONCE, keeping its place and taking the newer read", () => {
		// The record was edited between the two requests, so page 2 carries it
		// again. Concatenating would render it twice — a duplicate row, and a
		// duplicate React key on top of it.
		const merged = mergeById(
			[row("a", "old a"), row("b", "old b")],
			[row("b", "new b"), row("c", "new c")],
			identify,
		);
		expect(merged.map(identify)).toEqual(["a", "b", "c"]);
		// LAST WRITE WINS ON CONTENT, first arrival wins on POSITION: the row is
		// the same record read more recently, and moving it would reorder the list
		// under an operator mid-scan.
		expect(merged.map((r) => r.label)).toEqual(["old a", "new b", "new c"]);
	});

	test("an overlapping id that arrives MID-PAGE keeps its place, it does not move to the end", () => {
		// THE DISCRIMINATING FIXTURE. With the repeat sitting at the page BOUNDARY —
		// last row of what is on screen, first row of what arrives — "keep the
		// first-arrival position" and "append in incoming order" produce the same
		// array, so a merge obeying only the second passes. Here they disagree: `b`
		// is in the MIDDLE of the accumulated rows, and appending would print
		// `a c b d`, reordering the list under an operator mid-scan.
		const merged = mergeById(
			[row("a", "old a"), row("b", "old b"), row("c", "old c")],
			[row("b", "new b"), row("d", "new d")],
			identify,
		);
		expect(merged.map(identify)).toEqual(["a", "b", "c", "d"]);
		// And the other rule still holds at the same time: the newer read wins on
		// CONTENT while the older read's POSITION is what is kept.
		expect(merged.map((r) => r.label)).toEqual(["old a", "new b", "old c", "new d"]);
	});

	test("a page that names one record twice resolves to its LAST occurrence", () => {
		const merged = mergeById([], [row("a", "first"), row("a", "second")], identify);
		expect(merged).toEqual([row("a", "second")]);
		expect(mergeById([row("z")], merged, identify).map((r) => r.label)).toEqual(["z", "second"]);
	});
});

const VOCABULARY = {
	statuses: ["paid"],
	statusAny: "any",
	periods: [{ key: "last30", label: "Last 30 days" }],
	cancellationReasons: [],
	oneClickCancellationReasons: [],
	reconciliationOutcomes: [],
	pageLimit: 25,
} satisfies OrdersResponse["vocabulary"];

const ordersPage = (ids: readonly string[], nextCursor: string | null, total?: number) => ({
	orders: ids.map((id) => ({ id })) as never,
	nextCursor,
	total,
	vocabulary: VOCABULARY,
});

describe("which requests EXTEND the list and which RESET it", () => {
	test.each(["reset", "replace"] as const)(
		"a %s starts a new scan whose four-page history agrees with the raw responses",
		(arrival) => {
			const shapes = [[], ["b", "a", "b"], ["c"], ["c", "b"], ["a", "d", "c"]] as const;
			for (let history = 0; history < shapes.length ** 4; history++) {
				const responses = Array.from({ length: 4 }, (_, step) => {
					const shape = Math.floor(history / shapes.length ** step) % shapes.length;
					return {
						orders: (shapes[shape] ?? []).map((id, index) => ({
							id,
							orderNumber: `#${step + 1}${index + 1}`,
						})),
						nextCursor: step === 3 ? null : `page-${step + 2}`,
						total: step % 2 === 0 ? 12 - step : undefined,
						vocabulary: { ...VOCABULARY, pageLimit: 25 + step },
					};
				});
				let current = ordersNextPage(null, ordersPage(["stale"], "old", 99), "reset");
				for (const [step, response] of responses.entries()) {
					current = ordersNextPage(
						current,
						{
							...response,
							// The scan only reads the id and preserves the display number.
							orders: response.orders as unknown as OrdersResponse["orders"],
						},
						step === 0 ? arrival : "extend",
					);
					const raw = responses.slice(0, step + 1).flatMap((page) => page.orders);
					const ids = raw.map((order) => order.id);
					const expected = ids
						.filter((id, index) => ids.indexOf(id) === index)
						.map((id) => raw[ids.lastIndexOf(id)]);
					expect(
						current.orders.map(({ id, orderNumber }) => ({ id, orderNumber })),
						`history ${history}, response ${step + 1}`,
					).toEqual(expected);
					expect(current.pages).toBe(step + 1);
					expect(current.firstPage).toBe(arrival === "reset");
					expect(current.nextCursor).toBe(response.nextCursor);
					expect(current.total).toBe(response.total);
					expect(current.vocabulary).toBe(response.vocabulary);
				}
			}
		},
	);

	test("a continuation extends, and the count follows the rows", () => {
		const first = ordersNextPage(null, ordersPage(["a", "b"], "cursor-2", 4), "reset");
		expect(first.orders).toHaveLength(2);
		expect(first.pages).toBe(1);

		const second = ordersNextPage(first, ordersPage(["c", "d"], null, 4), "extend");
		expect(second.orders.map((o) => o.id)).toEqual(["a", "b", "c", "d"]);
		// The cursor and the total take the NEW page's values...
		expect(second.nextCursor).toBeNull();
		expect(second.total).toBe(4);
		// ...while `firstPage` is inherited: the rows still START at page one, so
		// the count on the last page of the scan may claim the whole set.
		expect(second.firstPage).toBe(true);
		expect(second.pages).toBe(2);
	});

	test("a NON-continuation resets — this is the filter change, and the deep link", () => {
		const first = ordersNextPage(null, ordersPage(["a", "b"], "cursor-2"), "reset");
		const refiltered = ordersNextPage(first, ordersPage(["x"], null), "reset");
		// The previous filter's rows are not the new filter's answer. Extending
		// here is how a filtered list shows rows that do not match it.
		expect(refiltered.orders.map((o) => o.id)).toEqual(["x"]);
		expect(refiltered.pages).toBe(1);
		expect(refiltered.firstPage).toBe(true);
	});
});

function ordersLoaded() {
	return ordersNextPage(null, ordersPage(["a", "b"], "cursor-2", 12), "reset");
}

/** Four more rows, another cursor behind them, and no total — the case where
 *  the service calculated none. */
const PAGE_TWO = ordersPage(["c", "d", "e", "f"], "cursor-3");

describe("a total the service never calculated stays ABSENT through a merge", () => {
	test("`0` is a count nobody made", () => {
		// A service older than the exact count sends none. Coercing that to zero
		// inside the merge is the one place this change could invent a number, and
		// it would then be handed to the count line as fact.
		const firstOrders = ordersNextPage(null, ordersPage(["a"], "cursor-2"), "reset");
		expect(firstOrders.total).toBeUndefined();
		expect(ordersNextPage(firstOrders, ordersPage(["b"], null), "extend").total).toBeUndefined();
	});
});

describe("a cursor belongs to the filter it was issued under", () => {
	const filter = { status: "paid" };

	test("it is sent while that filter is still applied", () => {
		expect(continuationCursor({ filter, value: "cursor-2" }, filter)).toBe("cursor-2");
	});

	test("a filter change makes it not a continuation of anything", () => {
		// The pair this refuses to form: the NEW filter with the OLD filter's
		// cursor. Sending it merges rows from two different predicates into one
		// list and captions them with a single confident count.
		expect(continuationCursor({ filter, value: "cursor-2" }, { status: "failed" })).toBeUndefined();
		expect(continuationCursor(null, filter)).toBeUndefined();
	});
});

describe("a page that fails BEHIND one that succeeded", () => {
	const loaded = ordersLoaded();

	test("keeps every accumulated row, the count AND the cursor", () => {
		const after = pageAfterFailure(loaded, true);
		// Untouched: a request that failed behind one that succeeded disproves
		// nothing this page states.
		expect(after).toBe(loaded);
		expect(after?.orders).toHaveLength(2);
		expect(after?.total).toBe(12);
		// THE CURSOR IS THE REGRESSION THIS PINS. Nulling it flipped `hasNext`
		// false, which flipped the outcome to a completed scan, which dropped the
		// qualifier off the count — a whole-set claim made while another page is
		// known to be out there. `Load more` is guarded on the failure instead.
		expect(after?.nextCursor).toBe("cursor-2");
	});

	test("a FIRST page that failed still takes the answer with it (F2)", () => {
		const after = pageAfterFailure(loaded, false);
		expect(after?.orders).toEqual([]);
		expect(after?.total).toBeUndefined();
		expect(after?.nextCursor).toBeNull();
	});

	test("the count keeps its qualifier while a page is still out there", () => {
		const after = pageAfterFailure(ordersNextPage(loaded, PAGE_TWO, "extend"), true);
		expect(
			listOutcome({
				count: after?.orders.length ?? 0,
				filtered: true,
				firstPage: after?.firstPage ?? true,
				hasNext: after?.nextCursor != null,
				noun: ORDERS_NOUN,
				empty: ORDERS_EMPTY,
				noMatch: ORDERS_NO_MATCH,
				scopeSuffix: ACCUMULATED_SUFFIX,
			}).countLine,
		).toBe("6 orders loaded so far");
	});

	test("zero rows with a cursor behind them stay a SCAN, not an empty state", () => {
		// The worse half of the same defect. A filtered page holding no rows used
		// to flip to `Clear filters` when the next page failed — the scan
		// dead-ending, with the only way on a Retry above the fold.
		const emptied = pageAfterFailure({ ...loaded, orders: [] }, true);
		expect(
			listOutcome({
				count: emptied?.orders.length ?? 0,
				filtered: true,
				firstPage: true,
				hasNext: emptied?.nextCursor != null,
				noun: ORDERS_NOUN,
				empty: ORDERS_EMPTY,
				noMatch: ORDERS_NO_MATCH,
			}).kind,
		).toBe("scan");
	});
});

describe("where a failure is drawn, and what it may claim", () => {
	test("a REFRESH that re-read nothing is titled as one, and still keeps its rows", () => {
		// Same survival rules as a page move — inline, rows untouched — because the
		// window on screen was never replaced. Only the name differs, and it has to:
		// the operator pressed Refresh, not Next.
		const orders = ordersFailureCard(
			{
				title: "Orders could not be reached",
				description: "Try again.",
				paging: true,
				refresh: true,
			},
			true,
		);
		expect(orders.title).toBe(REFRESH_FAILED_TITLE);
		expect(orders.kind).toBe("partial");
		expect(orders.answerVisible).toBe(true);
		expect(orders.inline).toBe(true);
	});
});

/**
 * WHAT A REFRESH RE-READS, AND WHAT IT LEAVES OF THE WALK.
 *
 * The window is the pages ON SCREEN — `span` responses ending at the stack's last
 * entry — and the walk re-reads exactly those, anchored where the window opens.
 * These are the arithmetic; what the walk does with the answers is next door in
 * `load-more-dom.test.tsx`, where there is a document to count rows in.
 */
describe("planning a refresh of the window on screen", () => {
	test("a scan built from page one is re-walked FROM page one", () => {
		// Page 1 + two `Load more`: three responses, two cursors behind them.
		const walk = refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3);
		// No token, because page one is asked for by sending none — and that is
		// what makes its answer authoritative about the whole set.
		expect(walk.anchor).toBeUndefined();
		expect(walk.depth).toBe(3);
		expect(walk.kept).toEqual([]);
		expect(walk.grounded).toBe(true);
	});

	test("a page reached by PAGING re-reads that page alone, and keeps the walk behind it", () => {
		// Three `Next` presses: one page on screen, two cursors behind it.
		const walk = refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 1);
		expect(walk.anchor).toBe("c2");
		expect(walk.depth).toBe(1);
		// EVERYTHING UP TO AND INCLUDING THE ANCHOR SURVIVES: those pages are not
		// being re-read, so their boundaries are not being re-derived, and
		// `Previous` still has somewhere to go.
		expect(walk.kept).toEqual(["c1", "c2"]);
	});

	test("a window opened by a LINK is anchored on that link's page, never on page one", () => {
		// A deep link plus one `Load more`. Walking two pages from page one would
		// land somewhere else entirely and caption it as a refresh of these rows.
		const walk = refreshWalk({ cursors: ["cA", "cB"], grounded: false }, 2);
		expect(walk.anchor).toBe("cA");
		expect(walk.kept).toEqual(["cA"]);
		expect(walk.grounded).toBe(false);
	});

	test("an ungrounded stack is never walked back past its deepest entry", () => {
		// Arithmetic that cannot arise today, clamped rather than trusted: the
		// failure it would cause is silently relocating the operator to page one.
		const walk = refreshWalk({ cursors: ["cA"], grounded: false }, 4);
		expect(walk.anchor).toBe("cA");
		expect(walk.kept).toEqual(["cA"]);
	});

	test("a span below one is one page — a window is never zero responses wide", () => {
		expect(refreshWalk({ cursors: [], grounded: true }, 0).depth).toBe(1);
		expect(refreshWalk({ cursors: [], grounded: true }, Number.NaN).depth).toBe(1);
	});

	test("the walk's own boundaries become the stack, and a SHORT walk a short stack", () => {
		const walk = refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3);
		// Ran to the end: two fresh boundaries, so three pages and a page number of 3.
		expect(refreshedTrail(walk, ["f1", "f2"])).toEqual({ cursors: ["f1", "f2"], grounded: true });
		// Refused at its third page: two pages re-read, and a stack that says two.
		// A stack still claiming three would number the pages wrongly and offer a
		// `Previous` into a page this list never established.
		expect(refreshedTrail(walk, ["f1"])).toEqual({ cursors: ["f1"], grounded: true });
	});

	test("the pages BELOW the window keep their own cursors", () => {
		const walk = refreshWalk({ cursors: ["c1", "c2", "c3"], grounded: true }, 2);
		expect(walk.anchor).toBe("c2");
		expect(refreshedTrail(walk, ["f3"])).toEqual({ cursors: ["c1", "c2", "f3"], grounded: true });
	});
});

describe("the Refresh control", () => {
	test("says what pressing it costs, before it is pressed", () => {
		const control = refreshControl({ busy: false, refreshing: false });
		expect(control.label).toBe(REFRESH_LABEL);
		expect(control.unavailable).toBe(false);
		expect(control.title).toBe(REFRESH_TITLE);
	});

	test("ANY read in flight makes it unavailable — one at a time, across the screen", () => {
		// A refresh over a pending `Load more` would rebuild the window and then
		// have the older page land on top of it, merged against boundaries that no
		// longer exist.
		expect(refreshControl({ busy: true, refreshing: false }).unavailable).toBe(true);
		expect(refreshControl({ busy: true, refreshing: true }).label).toBe(REFRESHING_LABEL);
		// AND IT SAYS WHY IT IS DIMMED rather than keeping a sentence describing an
		// act it is currently refusing.
		expect(refreshControl({ busy: true, refreshing: true }).title).toBe(REFRESH_BUSY_TITLE);
	});
});

describe("did the predicate actually move", () => {
	test("the same fields are the same predicate, whoever built the object", () => {
		expect(sameFilter({ status: "paid" }, { status: "paid" })).toBe(true);
		expect(sameFilter({}, {})).toBe(true);
	});

	test("an explicitly absent field is an absent field", () => {
		// A filter seeded from an address and one built by the panel are built by
		// different paths; `{}` and `{ status: undefined }` are one predicate.
		expect(sameFilter({ status: undefined }, {})).toBe(true);
		expect(sameFilter({ status: undefined, search: "x" }, { search: "x" })).toBe(true);
	});

	test("a changed, added or removed field is a different predicate", () => {
		expect(sameFilter({ status: "paid" }, { status: "failed" })).toBe(false);
		expect(sameFilter({ status: "paid" }, { status: "paid", search: "x" })).toBe(false);
		expect(sameFilter({ status: "paid", search: "x" }, { status: "paid" })).toBe(false);
		// `false` is a stated value, not an absence — the low-stock checkbox is the
		// one boolean here, and unchecking it is a real change.
		expect(sameFilter({ lowStock: false }, {})).toBe(false);
	});
});

describe("what the count line calls rows drawn from more than one response", () => {
	const base = {
		filtered: false,
		firstPage: true,
		hasNext: true,
		noun: ORDERS_NOUN,
		empty: ORDERS_EMPTY,
		noMatch: ORDERS_NO_MATCH,
	} as const;

	test("one response keeps the shared page-scoped phrasing", () => {
		expect(listOutcome({ ...base, count: 25 }).countLine).toBe("25 orders on this page");
	});

	test("two responses say what is true of both", () => {
		expect(listOutcome({ ...base, count: 50, scopeSuffix: ACCUMULATED_SUFFIX }).countLine).toBe(
			"50 orders loaded so far",
		);
	});

	test("a completed scan claims the whole set, suffix or not", () => {
		// Pages one and two, with nothing behind them: `firstPage` survived the
		// merge, so the render has standing to count the collection.
		expect(
			listOutcome({ ...base, count: 40, hasNext: false, scopeSuffix: ACCUMULATED_SUFFIX })
				.countLine,
		).toBe("40 orders");
	});
});

/**
 * THE WALK ITSELF — one control flow, tested once, which is the reason it is one
 * function rather than a shape each screen writes out.
 */
interface Answer {
	readonly at: string | undefined;
	readonly arrival: PageArrival;
}

/** What the walk hands the caller, kept in arrival order so the classification of
 *  each step is readable as a value. */
const collect = (built: Answer[] | null, page: Answer, arrival: PageArrival): Answer[] => [
	...(built ?? []),
	{ ...page, arrival },
];

describe("walking a window", () => {
	/** A service over `pages`: index 0 is the anchor's own page, and each entry is
	 *  the token the NEXT step should be fetched with (`null` ends the walk). */
	function walker(pages: readonly (string | null)[], stop?: { at: number; refused?: boolean }) {
		const seen: (string | undefined)[] = [];
		let step = -1;
		return {
			seen,
			fetch: (at: string | undefined) => {
				seen.push(at);
				step += 1;
				if (stop !== undefined && step === stop.at) {
					return Promise.resolve(
						stop.refused === true
							? ({ kind: "refused" } as const)
							: ({ kind: "failure", description: "Try again." } as const),
					);
				}
				return Promise.resolve({
					kind: "answer",
					page: { at, arrival: "reset" } as Answer,
					nextCursor: pages[step] ?? null,
				} as const);
			},
		};
	}

	test("a walk that opens on page one classifies its first response as page one", async () => {
		const service = walker(["f1", "f2"]);
		const outcome = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3),
			fetch: service.fetch,
			merge: collect,
			cancelled: () => false,
		});
		// No token on the wire for the first request, then the cursors the responses
		// themselves issued — never the ones the scan was built with.
		expect(service.seen).toEqual([undefined, "f1", "f2"]);
		expect(outcome?.page?.map((p) => p.arrival)).toEqual(["reset", "extend", "extend"]);
		expect(outcome?.trail).toEqual({ cursors: ["f1", "f2"], grounded: true });
		expect(outcome?.stopped).toBeNull();
	});

	test("a walk ANCHORED on a page does not call that page the first one", async () => {
		// THE DEFECT THIS PINS: reading the arrival off `grounded` rather than off the
		// wire. This stack IS grounded — the operator walked here from page one — and
		// the window still opens on page three. Calling that response `reset` captions
		// a deep page as the start of the collection: an empty answer claims the whole
		// collection is empty, and a service sending no `total` drops the page-scoped
		// hedge and states these rows as the entire set.
		const service = walker([null]);
		const outcome = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 1),
			fetch: service.fetch,
			merge: collect,
			cancelled: () => false,
		});
		expect(service.seen).toEqual(["c2"]);
		expect(outcome?.page?.map((p) => p.arrival)).toEqual(["replace"]);
		// The pages below it are untouched, so the position is still knowable.
		expect(outcome?.trail).toEqual({ cursors: ["c1", "c2"], grounded: true });
	});

	test("each request is told which step it is, so a first-page-only fact applies once", async () => {
		const steps: number[] = [];
		await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1"], grounded: true }, 2),
			fetch: (at, step) => {
				steps.push(step);
				return Promise.resolve({
					kind: "answer",
					page: { at, arrival: "reset" } as Answer,
					nextCursor: step === 0 ? "f1" : null,
				} as const);
			},
			merge: collect,
			cancelled: () => false,
		});
		expect(steps).toEqual([0, 1]);
	});

	test("a collection that has become shorter than the window simply comes back smaller", async () => {
		const service = walker(["f1", null]);
		const outcome = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3),
			fetch: service.fetch,
			merge: collect,
			cancelled: () => false,
		});
		expect(service.seen).toEqual([undefined, "f1"]);
		expect(outcome?.page).toHaveLength(2);
		// Not a failure, and it says so by having nothing to report.
		expect(outcome?.stopped).toBeNull();
	});

	test("a service that repeats a cursor makes no progress, and cannot deepen the stack", async () => {
		// Two consecutive pages answering with the same `nextCursor` would otherwise
		// re-read one page for every remaining step and count each as another page of
		// the window — a page NUMBER quietly wrong, which is the one defect a pager
		// exists to avoid.
		const service = walker(["f1", "f1", "f1"]);
		const outcome = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 4),
			fetch: service.fetch,
			merge: collect,
			cancelled: () => false,
		});
		expect(service.seen).toEqual([undefined, "f1"]);
		expect(outcome?.trail).toEqual({ cursors: ["f1"], grounded: true });
	});

	test("a stop is reported with what it costs, and refusal is told from silence", async () => {
		const failed = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3),
			fetch: walker(["f1", "f2"], { at: 2 }).fetch,
			merge: collect,
			cancelled: () => false,
		});
		expect(failed?.page).toHaveLength(2);
		expect(failed?.stopped).toEqual({ description: "Try again.", refused: false });

		// A REFUSED token is the sharper case: the window's own `nextCursor` IS that
		// token, so the caller has to withdraw paging rather than promise it.
		const refused = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: ["c1", "c2"], grounded: true }, 3),
			fetch: walker(["f1", "f2"], { at: 1, refused: true }).fetch,
			merge: collect,
			cancelled: () => false,
		});
		expect(refused?.page).toHaveLength(1);
		expect(refused?.stopped?.refused).toBe(true);
		expect(refused?.stopped?.description).toBe(REFRESH_REFUSED_NOTE);
	});

	test("a walk the screen has moved on from commits nothing at all", async () => {
		const outcome = await walkWindow<Answer, Answer[]>({
			walk: refreshWalk({ cursors: [], grounded: true }, 2),
			fetch: walker(["f1"]).fetch,
			merge: collect,
			cancelled: () => true,
		});
		expect(outcome).toBeNull();
	});

	test("a repeated boundary cannot deepen the rebuilt stack either", () => {
		const walk = refreshWalk({ cursors: ["c1"], grounded: false }, 1);
		// `kept` ends on the anchor, and a first response handing that same token
		// back would push it twice.
		expect(refreshedTrail(walk, ["c1", "f2"])).toEqual({
			cursors: ["c1", "f2"],
			grounded: false,
		});
	});
});
