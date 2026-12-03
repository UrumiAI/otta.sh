/**
 * What UPGRADING.md ("EmDash 1.3.1 to 1.5.0") relies on about Otta's storage
 * declaration, pinned so a later edit cannot quietly break it.
 *
 * - NO `uniqueIndexes`. EmDash's migration `095_plugin_storage_unique_scope` only
 *   touches tracked unique indexes, and its maintenance window applies only to a
 *   site that has them. Otta's once-only rules are create-if-absent documents.
 * - EVERY index name fits in 63 characters. EmDash 1.5.0's `generateIndexName`
 *   (`src/database/plugin-storage-index-name.ts`) names a declared index
 *   `idx_plugin_<plugin>_<collection>_<fields joined by _>` and HASHES any name
 *   longer than 63 characters, which renames (rebuilds) it on the next index sync.
 *   EmDash does not export the rule, so it is pinned against the installed
 *   `emdash` source (the template and the limit, as text) and checked with that
 *   source's own `generateIndexName`: an EmDash patch that changes the rule fails
 *   here instead of silently renaming Otta's indexes. The host builds a lookup
 *   index per distinct `indexes` entry (`getStorageIndexDefinitions`).
 */
import { beforeAll, describe, expect, test } from "vitest";
import {
	COMMERCE_STORAGE_COLLECTIONS,
	MCP_AUDIT_STORAGE_COLLECTIONS,
	OTTA_PLUGIN_ID,
} from "../src/index.js";
import { importEmdashSource, readEmdashSource } from "./helpers/installed-emdash.js";

const NAME_SOURCE = "src/database/plugin-storage-index-name.ts";

const MAX_UNHASHED_NAME = 63;

type GenerateIndexName = (
	pluginId: string,
	collection: string,
	fields: string[],
	options?: { unique?: boolean },
) => string;

let generateIndexName: GenerateIndexName;

beforeAll(async () => {
	({ generateIndexName } = await importEmdashSource<{ generateIndexName: GenerateIndexName }>(
		NAME_SOURCE,
	));
});

/** The readable name Otta expects for a declared, non-unique index. */
function readableIndexName(
	pluginId: string,
	collection: string,
	fields: readonly string[],
): string {
	return `idx_plugin_${pluginId}_${collection}_${fields.join("_")}`;
}

/** Every `[readable name, the host's name]` for a layout's declared indexes. */
function declaredIndexNames(
	layout: Readonly<Record<string, { readonly indexes?: readonly (string | readonly string[])[] }>>,
	pluginId: string,
): Array<[string, string]> {
	return Object.entries(layout).flatMap(([collection, declaration]) =>
		(declaration.indexes ?? []).map((entry): [string, string] => {
			const fields = typeof entry === "string" ? [entry] : [...entry];
			return [
				readableIndexName(pluginId, collection, fields),
				generateIndexName(pluginId, collection, fields),
			];
		}),
	);
}

describe("Otta's storage indexes under EmDash 1.5.0's naming", () => {
	test("the installed EmDash names an index by this template and hashes past 63 characters", () => {
		const source = readEmdashSource(NAME_SOURCE);
		expect(source).toContain('const prefix = options?.unique ? "uidx" : "idx";');
		expect(source).toContain(
			// oxlint-disable-next-line no-template-curly-in-string -- the source text, not a template
			'const name = `${prefix}_plugin_${pluginId}_${collection}_${fields.join("_")}`;',
		);
		expect(source).toContain(`name.length <= ${MAX_UNHASHED_NAME} &&`);
		expect(source).toContain(
			// oxlint-disable-next-line no-template-curly-in-string -- the source text, not a template
			"return `${prefix}_plugin_${storageIndexHash(pluginId, collection, fields)}`;",
		);
	});

	test("no collection declares uniqueIndexes", () => {
		const withUnique = Object.entries({
			...COMMERCE_STORAGE_COLLECTIONS,
			...MCP_AUDIT_STORAGE_COLLECTIONS,
		})
			.filter(([, declaration]) => (declaration.uniqueIndexes ?? []).length > 0)
			.map(([collection]) => collection);
		expect(withUnique).toEqual([]);
	});

	test("every declared index keeps its readable name (63 characters or fewer)", () => {
		const names = declaredIndexNames(
			{ ...COMMERCE_STORAGE_COLLECTIONS, ...MCP_AUDIT_STORAGE_COLLECTIONS },
			OTTA_PLUGIN_ID,
		);
		expect(names.length).toBeGreaterThan(0);
		const renamed = names.filter(([readable, host]) => readable !== host);
		expect(renamed).toEqual([]);
		const tooLong = names.filter(([readable]) => readable.length > MAX_UNHASHED_NAME);
		expect(tooLong).toEqual([]);
	});

	test("the check catches a name that would be hashed", () => {
		const names = declaredIndexNames(
			{ orders_with_a_long_collection_name: { indexes: [["customerId", "createdAt"]] } },
			OTTA_PLUGIN_ID,
		);
		const [readable, host] = names[0] ?? ["", ""];
		expect(readable.length).toBeGreaterThan(MAX_UNHASHED_NAME);
		expect(host).not.toBe(readable);
		expect(host).toMatch(/^idx_plugin_[0-9a-f]{32}$/);
	});
});
