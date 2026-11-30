import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { run } from "./cli";

// A throwaway vault with Kairos's folders set the way a real vault might have them, so the
// settings lookup is exercised too.
let vault: string;
const K = "Kairos";

const PROJECT = `---
tags:
  - kairos/project
id: abc123
aliases: []
description: ""
domain_id: null
status:
  2026-09-01:
    status: active
---

# Alpha
`;

function put(rel: string, text: string): void {
	fs.mkdirSync(nodePath.dirname(nodePath.join(vault, rel)), { recursive: true });
	fs.writeFileSync(nodePath.join(vault, rel), text);
}

function get(rel: string): string {
	return fs.readFileSync(nodePath.join(vault, rel), "utf8");
}

beforeEach(() => {
	vault = fs.mkdtempSync(nodePath.join(os.tmpdir(), "kairos-cli-"));
	put(".obsidian/plugins/kairos/data.json", JSON.stringify({
		projectsFolder: `${K}/Projects`,
		domainsFolder: `${K}/Domains`,
		backlogPath: `${K}/Backlog.md`,
	}));
	put(`${K}/Projects/Alpha.md`, PROJECT);
	put(`${K}/Backlog.md`, "- Old line [Alpha]\n");
});

afterEach(() => {
	fs.rmSync(vault, { recursive: true, force: true });
});

describe("kairos-cli", () => {
	it("adds a status record and reports both versions", () => {
		const r = run(["status", "add", "--vault", vault, "--project", "Alpha", "--date", "2026-11-02", "--status", "inactive", "--intensity", "1"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatchObject({ ok: true, file: `${K}/Projects/Alpha.md`, dryRun: false, before: PROJECT });
		expect(get(`${K}/Projects/Alpha.md`)).toBe(r.out.after);
		expect(get(`${K}/Projects/Alpha.md`)).toContain("  2026-11-02:\n    status: inactive\n    intensity: 1\n");
		expect(fs.readdirSync(nodePath.join(vault, K, "Projects"))).toEqual(["Alpha.md"]);
	});

	it("writes nothing on a dry run", () => {
		const r = run(["status", "add", "--vault", vault, "--project", "Alpha", "--date", "2026-11-02", "--status", "inactive", "--dry-run"]);
		expect(r.code).toBe(0);
		expect(r.out.dryRun).toBe(true);
		expect(get(`${K}/Projects/Alpha.md`)).toBe(PROJECT);
	});

	it("refuses when the file changed since the caller read it", () => {
		const r = run(["backlog", "add", "--vault", vault, "--line", "New [Alpha]", "--expect-sha256", "0".repeat(64)]);
		expect(r).toMatchObject({ code: 1, out: { ok: false } });
		expect(r.out.refused).toMatch(/changed since/);
		const sha = createHash("sha256").update("- Old line [Alpha]\n").digest("hex");
		expect(run(["backlog", "add", "--vault", vault, "--line", "New [Alpha]", "--expect-sha256", sha]).code).toBe(0);
		expect(get(`${K}/Backlog.md`)).toBe("- Old line [Alpha]\n- New [Alpha]\n");
	});

	it("removes a backlog line", () => {
		const r = run(["backlog", "remove", "--vault", vault, "--line", "- Old line [Alpha]"]);
		expect(r.code).toBe(0);
		expect(get(`${K}/Backlog.md`)).toBe("");
	});

	it("refuses with exit 1 and writes nothing", () => {
		const r = run(["status", "add", "--vault", vault, "--project", "Beta", "--date", "2026-11-02", "--status", "inactive"]);
		expect(r).toMatchObject({ code: 1, out: { ok: false } });
		expect(r.out.refused).toMatch(/no Kairos project file named "Beta"/);
		const bad = run(["status", "add", "--vault", vault, "--project", "Alpha", "--date", "2026-11-02", "--status", "inactive", "--intensity", "high"]);
		expect(bad.code).toBe(1);
		expect(get(`${K}/Projects/Alpha.md`)).toBe(PROJECT);
	});

	it.each([
		[["check"]],
		[["check", "--vault", "/no/such/vault"]],
		[["status", "add", "--vault", "VAULT", "--project", "Alpha", "--domain", "Life", "--date", "2026-11-02", "--status", "active"]],
		[["frobnicate", "--vault", "VAULT"]],
		[["check", "--vault", "VAULT", "--colour", "red"]],
	])("exits 2 on a malformed command %j", (argv) => {
		const r = run(argv.map((a) => (a === "VAULT" ? vault : a)));
		expect(r.code).toBe(2);
		expect(r.out.ok).toBe(false);
	});

	it("checks a vault and fails on what the plugin flags", () => {
		const ok = run(["check", "--vault", vault]);
		expect(ok).toMatchObject({ code: 0, out: { ok: true, projects: 1, domains: 0, files: 2, problems: [] } });
		put(`${K}/Projects/Flat.md`, PROJECT.replace("  2026-09-01:\n    status: active\n", "  2026-09-01: active\n"));
		const bad = run(["check", "--vault", vault]);
		expect(bad.code).toBe(1);
		expect(bad.out.problems).toEqual([expect.objectContaining({ path: `${K}/Projects/Flat.md`, kind: "status-bare-string" })]);
	});
});

describe("kairos-cli on daily notes", () => {
	const NOTE = (day: string) => `Daily/${day}.md`;
	const DAY = "## 📆 Schedule\n\n- 10:00 - 11:00 Work [Alpha]\n\t- [x] Earlier thing\n";

	beforeEach(() => {
		put(".obsidian/daily-notes.json", JSON.stringify({ folder: "Daily", format: "YYYY-MM-DD ddd" }));
		const data = JSON.parse(get(".obsidian/plugins/kairos/data.json")) as Record<string, unknown>;
		put(".obsidian/plugins/kairos/data.json", JSON.stringify({ ...data, scheduleHeading: "## 📆 Schedule" }));
		put(NOTE("2026-11-03 Tue"), DAY);
	});

	it("schedules a backlog line into a block, writing both files", () => {
		const r = run(["schedule", "--vault", vault, "--line", "Old line [Alpha]", "--date", "2026-11-03", "--block", "10:00", "--status", "going"]);
		expect(r.code).toBe(0);
		expect(r.out.files).toHaveLength(2);
		// Kairos's own section write drops the final newline when the schedule ends the note.
		expect(get(NOTE("2026-11-03 Tue"))).toBe(DAY + "\t- [/] Old line");
		expect(get(`${K}/Backlog.md`)).toBe("");
	});

	it("adds a done task", () => {
		const r = run(["task", "add", "--vault", vault, "--date", "2026-11-03", "--block", "10:00", "--line", "New thing [Alpha]", "--status", "done"]);
		expect(r.code).toBe(0);
		expect(get(NOTE("2026-11-03 Tue"))).toBe(DAY + "\t- [x] New thing");
	});

	it("refuses a day with no note, and leaves the backlog alone", () => {
		const r = run(["schedule", "--vault", vault, "--line", "Old line [Alpha]", "--date", "2026-11-04", "--block", "10:00", "--status", "x"]);
		expect(r.code).toBe(1);
		expect(r.out.refused).toMatch(/no daily note for 2026-11-04 at Daily\/2026-11-04 Wed.md/);
		expect(get(`${K}/Backlog.md`)).toBe("- Old line [Alpha]\n");
	});

	it("refuses a second live copy on another day", () => {
		put(NOTE("2026-11-01 Sun"), "## 📆 Schedule\n\n- 09:00 - 10:00 Work [Alpha]\n\t- [/] Old line\n");
		const r = run(["schedule", "--vault", vault, "--line", "Old line [Alpha]", "--date", "2026-11-03", "--block", "10:00", "--status", "going"]);
		expect(r.code).toBe(1);
		expect(r.out.refused).toMatch(/still open on 2026-11-01/);
		expect(get(NOTE("2026-11-03 Tue"))).toBe(DAY);
		expect(get(`${K}/Backlog.md`)).toBe("- Old line [Alpha]\n");
	});
});
