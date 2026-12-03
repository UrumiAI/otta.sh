/**
 * .env support for astro.config.ts, integration.ts and the scripts. Astro does
 * NOT load .env into process.env for the config module itself (VERIFIED: an
 * .env-only value reached dist/server/.dev.vars but the define/allowedHosts
 * silently got the placeholder), and Vite's `loadEnv` is not resolvable from
 * this package under pnpm isolation (vite is a transitive dep). So this is a
 * small pure port of dotenv 16.3.1's parser, the one wrangler uses for
 * `.dev.vars`, with no dotenv dependency. Both `.dev.vars` and `.env` go
 * through it: an unquoted value in `.env` is cut at `#`, as Vite's does.
 */

/** wrangler's `.dev.vars` parser, dotenv 16.3.1's `LINE`, verbatim. */
const LINE =
	/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * Parse a dotenv file the way wrangler does for `.dev.vars` (dotenv 16.3.1,
 * the copy bundled in wrangler's CLI), so a script reads exactly the value the
 * dev Worker gets:
 *  - an optional leading `export `;
 *  - `KEY=value` or `KEY: value`; keys are `[\w.-]+`;
 *  - an UNQUOTED value ends at the first `#` (dotenv does not require the
 *    space before it) and is trimmed;
 *  - a single-, double- or backtick-quoted value keeps any `#` inside it and
 *    loses one layer of quotes; `\n` / `\r` in a double-quoted value are
 *    expanded;
 *  - blank lines and `#` lines are ignored; the last occurrence of a key wins.
 */
export function parseDotEnv(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	const lines = content.replace(/\r\n?/gm, "\n");
	LINE.lastIndex = 0;
	for (let match = LINE.exec(lines); match !== null; match = LINE.exec(lines)) {
		const key = match[1];
		// Unreachable (group 1 always matches); satisfies noUncheckedIndexedAccess.
		if (key === undefined) continue;
		let value = (match[2] ?? "").trim();
		const maybeQuote = value[0];
		value = value.replace(/^(['"`])([\s\S]*)\1$/gm, "$2");
		if (maybeQuote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
		out[key] = value;
	}
	return out;
}
