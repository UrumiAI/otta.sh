/** The operator scripts under `scripts/` are Python, so the tests that run them need it. */
import { spawnSync } from "node:child_process";

/** Fail with the reason, not with a parse error on empty output, when it is missing. */
export function requirePython3(command = "python3"): void {
	const probe = spawnSync(
		command,
		["-c", "import sqlite3, sys; sys.exit(sys.version_info < (3, 9))"],
		{ encoding: "utf8", timeout: 10_000 },
	);
	if (probe.status === 0) return;
	const detail = probe.error?.message ?? (probe.stderr.trim() || "it is older than 3.9");
	throw new Error(
		`This test runs a script from scripts/ and needs Python 3.9 or newer as \`${command}\` on the PATH ` +
			`(see DEVELOPMENT.md §6): ${detail}`,
	);
}
