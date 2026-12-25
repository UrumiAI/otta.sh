/**
 * `.github/workflows/pack-build.yml` builds the template at `TEMPLATE_REF`. A pin
 * (a commit SHA) is meant for one PR, to rule the template out of a red build. Left
 * in after merge it freezes the template: every later Pack build stays green while
 * the template drifts, which is the job's whole purpose to catch. The workflow only
 * warns about a pin, and a warning does not stop a merge, so this test (run by the
 * required `unit` job) turns a pinned PR red there while Pack build still runs and
 * gives its comparison (#699).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

const workflowPath = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../.github/workflows/pack-build.yml",
);

/** The value of `TEMPLATE_REF` in the workflow's top-level `env:` block. */
function templateRef(workflow: string): string | undefined {
	const env = /^env:[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n|#.*\n)*)/m.exec(workflow);
	const value = /^[ \t]+TEMPLATE_REF:[ \t]*["']?([^"'\s#]*)["']?/m.exec(env?.[1] ?? "");
	return value?.[1];
}

/** The `with.ref` of every step, in any job, that checks out the template repository. */
function templateCheckoutRefs(workflow: string): unknown[] {
	type Step = { uses?: string; with?: Record<string, unknown> };
	const { jobs } = parse(workflow) as { jobs: Record<string, { steps?: Step[] }> };
	return Object.values(jobs)
		.flatMap((job) => job.steps ?? [])
		.filter(
			(step) =>
				step.uses?.startsWith("actions/checkout@") &&
				step.with?.repository === "UrumiAI/otta-store-template",
		)
		.map((step) => step.with?.ref);
}

/** A workflow whose second checkout step has these `with:` lines. */
function workflowWith(...inputs: string[]): string {
	return [
		"jobs:",
		"  a:",
		"    steps:",
		"      - uses: actions/checkout@v4",
		"      - uses: actions/checkout@v4",
		"        with:",
		...inputs.map((input) => `          ${input}`),
		"      - run: echo",
	].join("\n");
}

describe("pack-build.yml TEMPLATE_REF (#699)", () => {
	test("is `main`: a pin is for one PR and must be reverted before merging", () => {
		expect(
			templateRef(readFileSync(workflowPath, "utf8")),
			"TEMPLATE_REF is pinned: set it back to `main` before merging, or Pack build stops catching template drift",
		).toBe("main");
	});

	test("the template checkout takes its ref from TEMPLATE_REF, so a pin cannot bypass the guard", () => {
		expect(templateCheckoutRefs(readFileSync(workflowPath, "utf8"))).toEqual([
			"${{ env.TEMPLATE_REF }}",
		]);
	});

	test("TEMPLATE_REF is set only once, so a job- or step-level env cannot pin it past the check", () => {
		const workflow = readFileSync(workflowPath, "utf8");
		expect(workflow.match(/^[ \t]*TEMPLATE_REF:/gm)).toHaveLength(1);
	});

	test("the parser reads a pin and ignores a same-named key outside the top-level env", () => {
		const pinned = "name: x\nenv:\n  # c\n  TEMPLATE_REF: 0123abc\n\njobs:\n  a:\n    env:\n";
		expect(templateRef(pinned)).toBe("0123abc");
		expect(templateRef("env:\n# c\n  TEMPLATE_REF: abc\n")).toBe("abc");
		expect(templateRef('env:\n  TEMPLATE_REF: "main" # why\n')).toBe("main");
		expect(templateRef("jobs:\n  a:\n    env:\n      TEMPLATE_REF: abc\n")).toBeUndefined();
	});

	test("the checkout is read by structure: key order, quotes and comments do not matter (#764)", () => {
		const ref = "ref: ${{ env.TEMPLATE_REF }}";
		const repository = "repository: UrumiAI/otta-store-template";
		expect(templateCheckoutRefs(workflowWith(repository, ref))).toEqual([
			"${{ env.TEMPLATE_REF }}",
		]);
		expect(
			templateCheckoutRefs(
				workflowWith(ref, "path: t", "# why", 'repository: "UrumiAI/otta-store-template"'),
			),
		).toEqual(["${{ env.TEMPLATE_REF }}"]);
		// Still fails closed: a pinned or missing ref, or no template checkout at all.
		expect(templateCheckoutRefs(workflowWith("ref: 0123abc", repository))).toEqual(["0123abc"]);
		expect(templateCheckoutRefs(workflowWith(repository))).toEqual([undefined]);
		expect(templateCheckoutRefs(workflowWith("path: t"))).toEqual([]);
	});
});
