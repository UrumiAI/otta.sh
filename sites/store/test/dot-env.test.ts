/**
 * .env parser guard (review item 6): astro.config.ts falls back to
 * sites/staging/.env for its build-time variables
 * (the Stripe publishable key) because Astro does NOT
 * load .env into process.env for the config module (verified: an .env-only
 * value never reached the define/allowedHosts). This pins the tiny parser
 * that closes that gap.
 */
import { describe, expect, test } from "vitest";
import { parseDotEnv } from "../src/lib/dot-env.js";

describe("parseDotEnv", () => {
	test("parses KEY=VALUE, comments, blanks, quotes", () => {
		const parsed = parseDotEnv(
			[
				"# comment",
				"",
				"SOME_URL=http://127.0.0.1:3000",
				'QUOTED="https://svc.example.com"',
				"SINGLE='v'",
				"SPACED = padded ",
				"has-dash.and.dot=x",
				"1 bad=y",
				"=novalue",
			].join("\n"),
		);
		expect(parsed).toEqual({
			SOME_URL: "http://127.0.0.1:3000",
			QUOTED: "https://svc.example.com",
			SINGLE: "v",
			SPACED: "padded",
			"has-dash.and.dot": "x",
		});
	});

	test("last occurrence wins", () => {
		expect(parseDotEnv("A=1\nA=2")).toEqual({ A: "2" });
	});
});

describe("parseDotEnv matches wrangler's dotenv (.dev.vars)", () => {
	test("an unquoted value stops at ` #` and is trimmed", () => {
		expect(parseDotEnv("OTTA_SETUP_TOKEN=abc # dev token")).toEqual({ OTTA_SETUP_TOKEN: "abc" });
		// dotenv does not need the space: any `#` starts the comment.
		expect(parseDotEnv("A=abc#frag\nB=  x  ")).toEqual({ A: "abc", B: "x" });
	});

	test("a display name holding `#` must be quoted (docs/release-notes/0.3.0.md)", () => {
		const KEY = "OTTA_EMAIL_FROM_NAME";
		expect(parseDotEnv(`${KEY}=Shop #1`)).toEqual({ [KEY]: "Shop" });
		expect(parseDotEnv(`${KEY}=Shop#1`)).toEqual({ [KEY]: "Shop" });
		expect(parseDotEnv(`${KEY}="Shop #1"`)).toEqual({ [KEY]: "Shop #1" });
		expect(parseDotEnv(`${KEY}='Shop #1'`)).toEqual({ [KEY]: "Shop #1" });
	});

	test("a leading `export ` is read, not skipped", () => {
		expect(parseDotEnv("export OTTA_SETUP_TOKEN=abc\n  export  B=2")).toEqual({
			OTTA_SETUP_TOKEN: "abc",
			B: "2",
		});
	});

	test("a quoted value keeps `#`, and a trailing comment after it is dropped", () => {
		expect(parseDotEnv("A=\"abc # not a comment\" # real comment\nB='x#y'")).toEqual({
			A: "abc # not a comment",
			B: "x#y",
		});
	});

	test("`KEY: value`, backtick quotes and `\\n` in double quotes", () => {
		expect(parseDotEnv('A: 1\nB=`b`\nC="l1\\nl2"')).toEqual({ A: "1", B: "b", C: "l1\nl2" });
	});
});
