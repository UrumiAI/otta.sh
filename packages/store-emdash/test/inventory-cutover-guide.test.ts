import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { CartMutationRecord } from "../src/cart-documents.js";

const GUIDE = readFileSync(
	new URL("../../../docs/store-emdash/inventory-cutover.md", import.meta.url),
	"utf8",
);
const SKU = `${"LONG-SKU-".repeat(30)}A`;
const OTHER_SKU = `${SKU.slice(0, -1)}B`;
const REQUEST = "long-request-".repeat(20);
const QTY = 2;
const SOLD = "sold-reservation";
const UNOWNED = "unowned-reservation";
const RELEASED = "released-reservation";
const ORDER = "paid-order";
const OUT_OF_SCOPE = "not applicable: not committed";
const LEADS_SQL = "json_extract(found.data, '$.state') AS state";
const SOLD_SQL = "AS result";
const SHELF_SQL = "AS on_hand";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	db.exec(`
		CREATE TABLE _plugin_storage (
			plugin_id TEXT NOT NULL,
			collection TEXT NOT NULL,
			id TEXT NOT NULL,
			data TEXT NOT NULL,
			PRIMARY KEY (plugin_id, collection, id)
		)
	`);
});

afterEach(() => {
	db.close();
});

function put(collection: string, id: string, data: object | string) {
	db.prepare("INSERT INTO _plugin_storage VALUES ('otta', ?, ?, ?)").run(
		collection,
		id,
		typeof data === "string" ? data : JSON.stringify(data),
	);
}

function request(reservation: string) {
	return `${REQUEST}${reservation.replaceAll("-", "_")}`;
}

function index(reservation: string, terminalState?: string, sku = SKU) {
	put("reservation_index", reservation, {
		sku,
		idempotencyKey: request(reservation),
		terminalState,
	});
}

function hold(reservationId: string, orderId: string | null = null, qty: number | null = QTY) {
	return { reservationId, qty, orderId };
}

function stock(holds: Record<string, ReturnType<typeof hold>>, sku = SKU) {
	put("inventory", sku, { sku, onHand: 8, holds });
}

function item(reservationId: string) {
	return { reservationId, sku: SKU, quantity: QTY, fulfillmentKind: "physical" };
}

function order(fields: object = {}) {
	put("orders", ORDER, { state: "paid", refunds: [], items: [item(SOLD)], ...fields });
}

function query(column: string, ...reservations: string[]) {
	const commands = [...GUIDE.matchAll(/^```bash\r?\n(npx wrangler d1 execute [\s\S]*?)^```$/gm)]
		.map((match) => match[1] ?? "")
		.filter((block) => block.includes(column));
	expect(commands).toHaveLength(1);
	const sql = commands[0]?.match(/--command \\\r?\n\s*"([^"]+)"\s*$/)?.[1] ?? "";
	const list = "'<reservation>', '<reservation>'";
	expect(sql.match(/IN \('<reservation>', '<reservation>'\)/g)).toHaveLength(1);
	expect(sql.match(/<reservation>/g)).toHaveLength(2);
	expect(reservations.length).toBeGreaterThan(0);

	db.pragma("query_only = ON");
	const statement = db.prepare(sql.replace(list, reservations.map(() => "?").join(", ")));
	expect(statement.reader).toBe(true);
	return statement.all(...reservations);
}

function lead(
	reservation: string,
	terminal_state: string | null,
	details: Record<string, unknown> = {},
) {
	return {
		reservation,
		sku: SKU,
		request_key: request(reservation),
		terminal_state,
		hold_count: 1,
		held_quantity: QTY,
		hold_request_key: request(reservation),
		hold_order: null,
		collection: null,
		id: null,
		state: null,
		...details,
	};
}

test("a mixed batch marks the unowned hold out of scope for Sold", () => {
	index(SOLD, "committed");
	index(UNOWNED);
	stock({ [request(SOLD)]: hold(SOLD, ORDER), [request(UNOWNED)]: hold(UNOWNED) });
	order();
	const ids = [SOLD, UNOWNED];
	const sold = {
		reservation: SOLD,
		sku: SKU,
		qty: QTY,
		order_id: ORDER,
		state: "paid",
		result: "sold",
	};

	const mixed = query(SOLD_SQL, ...ids);
	expect(mixed).toContainEqual(
		expect.objectContaining({ reservation: UNOWNED, result: OUT_OF_SCOPE }),
	);
	expect(mixed).toEqual([
		expect.objectContaining({ ...sold, terminal_state: "committed" }),
		expect.objectContaining({
			reservation: UNOWNED,
			sku: SKU,
			qty: QTY,
			terminal_state: null,
			result: OUT_OF_SCOPE,
		}),
	]);
	expect(query(LEADS_SQL, ...ids)).toEqual([
		lead(SOLD, "committed", { hold_order: ORDER, collection: "orders", id: ORDER, state: "paid" }),
		lead(UNOWNED, null),
	]);
	expect(query(SOLD_SQL, SOLD)).toEqual([{ ...sold, terminal_state: "committed" }]);
	const shelf = query(SHELF_SQL, ...ids);
	expect(shelf).toEqual([{ sku: SKU, on_hand: 8, held: 4 }]);
	// The paid sale is still unshipped. Both holds count, with only the proved sale deducted.
	const [{ on_hand, held }] = shelf as [{ on_hand: number; held: number }];
	expect(on_hand + held - sold.qty + QTY).toBe(12);
});

test("a retry with only absent and released terminal states has no Sold input", () => {
	index(UNOWNED);
	index(RELEASED, "released");
	stock({ [request(UNOWNED)]: hold(UNOWNED), [request(RELEASED)]: hold(RELEASED) });
	const list = [
		{ reservation: UNOWNED, code: "hold_without_deadline", state: null },
		{ reservation: RELEASED, code: "terminal_hold_residue", state: "released" },
	];
	expect(query(LEADS_SQL, ...list.map(({ reservation }) => reservation))).toEqual([
		lead(RELEASED, "released"),
		lead(UNOWNED, null),
	]);
	expect(
		list.filter(({ code, state }) => code === "terminal_hold_residue" && state === "committed"),
	).toEqual([]);
	expect(query(SHELF_SQL, UNOWNED, RELEASED)).toEqual([{ sku: SKU, on_hand: 8, held: 4 }]);
});

test("an extra released row reports its live state, sku and quantity", () => {
	index(SOLD, "committed");
	index(RELEASED, "released");
	stock({ [request(SOLD)]: hold(SOLD, ORDER), [request(RELEASED)]: hold(RELEASED) });
	order();
	expect(query(SOLD_SQL, SOLD, RELEASED)).toEqual([
		{
			reservation: RELEASED,
			sku: SKU,
			qty: QTY,
			terminal_state: "released",
			order_id: null,
			state: null,
			result: OUT_OF_SCOPE,
		},
		expect.objectContaining({ reservation: SOLD, terminal_state: "committed", result: "sold" }),
	]);
});

test.each([
	{ listed: null, live: "committed", result: "not proven: no order, or several" },
	{ listed: "committed", live: "released", result: OUT_OF_SCOPE },
])(
	"index state drift from $listed to $live is visible even without an owner lead",
	({ listed, live, result }) => {
		index(UNOWNED, live);
		stock({ [request(UNOWNED)]: hold(UNOWNED) });
		const leads = query(LEADS_SQL, UNOWNED);
		expect(leads).toEqual([lead(UNOWNED, live)]);
		expect(leads).not.toContainEqual(expect.objectContaining({ terminal_state: listed }));
		expect(query(SOLD_SQL, UNOWNED)).toEqual([
			expect.objectContaining({ reservation: UNOWNED, terminal_state: live, result }),
		]);
	},
);

test("a missing index drops the requested reservation even when its hold exists", () => {
	stock({ [request(UNOWNED)]: hold(UNOWNED) });
	expect(query(LEADS_SQL, UNOWNED)).toEqual([]);
	expect(query(SOLD_SQL, UNOWNED)).toEqual([]);
});

test("a missing hold and a hold missing quantity are distinguishable", () => {
	index(SOLD, "committed");
	index(UNOWNED);
	stock({ [request(UNOWNED)]: hold(UNOWNED, null, null) });
	expect(query(LEADS_SQL, SOLD, UNOWNED)).toEqual([
		lead(SOLD, "committed", { hold_count: 0, held_quantity: null, hold_request_key: null }),
		lead(UNOWNED, null, { held_quantity: null }),
	]);
	expect(query(SOLD_SQL, SOLD)).toEqual([
		expect.objectContaining({ reservation: SOLD, result: "not proven: hold not found" }),
	]);
});

test("a similar full SKU, a different hold key and a different quantity are visible", () => {
	index(UNOWNED, undefined, OTHER_SKU);
	stock({ [request(UNOWNED)]: hold(UNOWNED) });
	stock({ "wrong-request": hold(UNOWNED, null, 3) }, OTHER_SKU);
	expect(query(LEADS_SQL, UNOWNED)).toEqual([
		lead(UNOWNED, null, { sku: OTHER_SKU, hold_request_key: "wrong-request", held_quantity: 3 }),
	]);
});

const incompleteAdd: CartMutationRecord = {
	kind: "add",
	lineId: null,
	resultingQty: null,
	completed: false,
	claimedAt: "2026-12-01T12:00:00.000Z",
};

function putMutationCart(key: string, mutation: object, withReservationText = false) {
	const payload = JSON.stringify({
		state: "active",
		lines: {},
		mutations: { [key]: mutation },
		note: withReservationText ? UNOWNED : undefined,
	});
	expect(key).not.toContain(UNOWNED);
	if (withReservationText) {
		expect(payload).toContain(UNOWNED);
	} else {
		expect(payload).not.toContain(UNOWNED);
	}
	put("carts", "mutation-cart", payload);
}

const mutationCart = { collection: "carts", id: "mutation-cart", state: "active" };

test("finds an incomplete cart mutation with explicit abandoned false by its full request key", () => {
	index(UNOWNED);
	stock({ [request(UNOWNED)]: hold(UNOWNED) });
	putMutationCart(request(UNOWNED), { ...incompleteAdd, abandoned: false });

	expect(query(LEADS_SQL, UNOWNED)).toEqual([lead(UNOWNED, null, mutationCart)]);
});

test.each([
	{ name: "missing flag", fields: {}, found: true },
	{ name: "JSON null flag", fields: { abandoned: null }, found: true },
	{ name: "boolean true", fields: { abandoned: true }, found: false },
	// Valid JSON values outside the stored type conservatively surface possible leads.
	{ name: "numeric one", fields: { abandoned: 1 }, found: true },
	{ name: "string true", fields: { abandoned: "true" }, found: true },
	{ name: "completed without flag", fields: { completed: true }, found: false },
	{ name: "completed with false", fields: { completed: true, abandoned: false }, found: false },
	{ name: "different full key", fields: { abandoned: false }, keySuffix: "x", found: false },
	{
		name: "boolean true with independent text",
		fields: { abandoned: true },
		text: true,
		found: true,
	},
])("looks up a cart mutation with $name", ({ fields, keySuffix = "", text, found }) => {
	index(UNOWNED);
	stock({ [request(UNOWNED)]: hold(UNOWNED) });
	putMutationCart(request(UNOWNED) + keySuffix, { ...incompleteAdd, ...fields }, text);

	expect(query(LEADS_SQL, UNOWNED)).toEqual([lead(UNOWNED, null, found ? mutationCart : {})]);
});

test("multiple lead rows still describe one hold, including a cart with the full mutation key", () => {
	index(UNOWNED);
	stock({ [request(UNOWNED)]: hold(UNOWNED) });
	put("carts", "first-cart", { state: "active", title: UNOWNED });
	putMutationCart(request(UNOWNED), { ...incompleteAdd, abandoned: false });
	put("orders", "possible-order", { title: UNOWNED });
	const rows = query(LEADS_SQL, UNOWNED);
	expect(rows).toEqual(
		expect.arrayContaining([
			lead(UNOWNED, null, { collection: "carts", id: "first-cart", state: "active" }),
			lead(UNOWNED, null, mutationCart),
			lead(UNOWNED, null, { collection: "orders", id: "possible-order" }),
		]),
	);
	expect(rows).toHaveLength(3);
});

test("two matching holds are ambiguous even without any lead rows", () => {
	index(SOLD, "committed");
	stock({ [request(SOLD)]: hold(SOLD, ORDER), "duplicate-key": hold(SOLD, ORDER) });
	expect(query(LEADS_SQL, SOLD)).toEqual([
		lead(SOLD, "committed", { hold_count: 2, hold_request_key: null, held_quantity: null }),
	]);
	expect(query(SOLD_SQL, SOLD)).toHaveLength(2);
});

test("two physical items repeating the reservation produce duplicate unproven Sold results", () => {
	index(SOLD, "committed");
	stock({ [request(SOLD)]: hold(SOLD, ORDER) });
	order({ items: [item(SOLD), item(SOLD)] });
	expect(query(SOLD_SQL, SOLD)).toEqual([
		expect.objectContaining({ reservation: SOLD, result: "not proven: no item, or several" }),
		expect.objectContaining({ reservation: SOLD, result: "not proven: no item, or several" }),
	]);
});

test.each([
	{
		name: "a title-only hit with the same SKU and quantity",
		fields: { items: [{ ...item("someone-else"), title: SOLD }] },
		owner: ORDER,
		result: "not proven: no item, or several",
	},
	{
		name: "a nonvoid refund",
		fields: { refunds: [{ status: "succeeded" }] },
		owner: ORDER,
		result: "not proven: refund on the order",
	},
	{
		name: "a hold naming another order",
		fields: {},
		owner: "missing-order",
		result: "not proven: the hold does not name this order",
	},
])("$name cannot prove Sold", ({ fields, owner, result }) => {
	index(SOLD, "committed");
	stock({ [request(SOLD)]: hold(SOLD, owner) });
	order(fields);
	expect(query(LEADS_SQL, SOLD)).toEqual([
		lead(SOLD, "committed", { collection: "orders", id: ORDER, state: "paid", hold_order: owner }),
	]);
	expect(query(SOLD_SQL, SOLD)).toEqual([
		expect.objectContaining({ reservation: SOLD, terminal_state: "committed", result }),
	]);
});

test("an unreadable matching order aborts the Sold query", () => {
	index(SOLD, "committed");
	stock({ [request(SOLD)]: hold(SOLD, ORDER) });
	put("orders", ORDER, `{"items": ["${SOLD}"`);
	expect(() => query(SOLD_SQL, SOLD)).toThrow("malformed JSON");
});
