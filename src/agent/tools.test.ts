import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { callTool, type Options } from "./tools";

// A throwaway vault set up the way a real vault might be: Kairos's folders, a "## 📆 Schedule"
// heading, and daily notes named "YYYY-MM-DD ddd" in their own folder from a template.
let vault: string;
const K = "Kairos";
const D = "Daily";
const TODAY = "2026-11-18";
const opts: Options = { today: TODAY };

const project = (id: string, extra = "") => `---
tags:
  - kairos/project
id: ${id}
aliases: []
description: ""
domain_id: null
status:
  2026-09-01:
    status: active
    intensity: 3
---

## Where I stopped

He said this, in his own words.
${extra}`;

const DOMAIN = `---
tags:
  - kairos/domain
id: life
aliases: []
description: ""
order: 0
color: "#888888"
status:
  2026-09-01:
    status: active
---
`;

const DAY_18 = `---
tags:
  - periodic/daily
---
## 📆 Schedule

- 09:00 - 10:30 Deep work [Alpha]
	- [ ] Write the parser
	- [x] Read the spec [Beta]
- 13:00 - 14:00 Gym [D:Life]
- Unscheduled
	- [ ] Clear the freezer [D:Life]
	- [/] Draft the post [Beta] (#12)

## 📔 Logs

Something he wrote.
`;

const DAY_19 = `---
tags:
  - periodic/daily
---
## 📆 Schedule

- 10:00 - 11:00 Calls [Beta]

## 📔 Logs
`;

const BACKLOG = `- Fix the export [Alpha]
- Call the dentist [D:Life] 📅 2026-11-10
- Try the tour on a phone [Beta]
`;

function put(rel: string, text: string): void {
	fs.mkdirSync(nodePath.dirname(nodePath.join(vault, rel)), { recursive: true });
	fs.writeFileSync(nodePath.join(vault, rel), text);
}
const get = (rel: string) => fs.readFileSync(nodePath.join(vault, rel), "utf8");
const has = (rel: string) => fs.existsSync(nodePath.join(vault, rel));
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const day = (date: string, wd: string) => `${D}/${date} ${wd}.md`;

// What the tests read of a tool's JSON answer.
interface Task { line: string; status: string; tag: string | null }
interface Res {
	summary: string;
	refused: string;
	receipt: string;
	done: boolean;
	path: string;
	sha256: string;
	counts: Record<string, number>;
	files: { path: string; diff: string; created?: boolean }[];
	blocks: { block: string; tasks: Task[] }[];
	leftFrom: { date: string; tasks: Task[] };
	entries: unknown[];
	sections: string[];
}

function call(name: string, args: Record<string, unknown> = {}, o: Options = opts): { ok: boolean; result: Res } {
	return callTool(vault, name, args, o) as { ok: boolean; result: Res };
}

function rows(name: string, args: Record<string, unknown> = {}): Record<string, unknown>[] {
	return callTool(vault, name, args, opts).result as Record<string, unknown>[];
}

/** Every file in the vault, path → content, for "nothing else changed" checks. */
function snapshot(): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (rel: string) => {
		for (const d of fs.readdirSync(nodePath.join(vault, rel), { withFileTypes: true })) {
			const child = rel ? `${rel}/${d.name}` : d.name;
			if (d.isDirectory()) walk(child);
			else out[child] = get(child);
		}
	};
	walk("");
	return out;
}

beforeEach(() => {
	vault = fs.mkdtempSync(nodePath.join(os.tmpdir(), "kairos-tools-"));
	put(".obsidian/plugins/kairos/data.json", JSON.stringify({ projectsFolder: `${K}/Projects`, domainsFolder: `${K}/Domains`, backlogPath: `${K}/Backlog.md`, scheduleHeading: "## 📆 Schedule" }));
	put(".obsidian/daily-notes.json", JSON.stringify({ format: "YYYY-MM-DD ddd", folder: D, template: "Templates/periodicDaily" }));
	put("Templates/periodicDaily.md", "---\ntags:\n  - periodic/daily\n---\n## 📆 Schedule\n\n## 📔 Logs\n");
	put(`${K}/Projects/Alpha.md`, project("alpha"));
	put(`${K}/Projects/Beta.md`, project("beta"));
	put(`${K}/Domains/Life.md`, DOMAIN);
	put(`${K}/Backlog.md`, BACKLOG);
	put(day("2026-11-18", "Wed"), DAY_18);
	put(day("2026-11-19", "Thu"), DAY_19);
});

afterEach(() => {
	fs.rmSync(vault, { recursive: true, force: true });
});

describe("reads", () => {
	it("reads a day with the handles writes take", () => {
		const r = call("day", { date: "today" });
		expect(r.ok).toBe(true);
		expect(r.result.path).toBe(day("2026-11-18", "Wed"));
		expect(r.result.blocks.map((b) => b.block)).toEqual(["09:00", "13:00", "Unscheduled"]);
		expect(r.result.blocks[0]!.tasks[1]).toMatchObject({ line: "Read the spec [Beta]", status: "done", tag: "Beta" });
		expect(r.result.blocks[0]!.tasks[0]).toMatchObject({ line: "Write the parser", tag: "Alpha", inherited: true });
		expect(r.result.blocks[2]!.tasks[1]).toMatchObject({ line: "Draft the post [Beta]", status: "going", note: "#12" });
		expect(r.result.counts).toMatchObject({ open: 2, going: 1, done: 1, scheduledMinutes: 150 });
		expect(r.result.sha256).toBe(sha(DAY_18));
	});

	it("says a day with no note has none, and lists what an earlier day left", () => {
		expect(call("day", { date: "2026-11-25" }).result).toMatchObject({ exists: false, blocks: [] });
		const r = call("day", { date: "tomorrow", left_from: true });
		expect(r.result.leftFrom.date).toBe("2026-11-18");
		expect(r.result.leftFrom.tasks.map((t) => t.line)).toEqual(["Write the parser", "Clear the freezer [D:Life]", "Draft the post [Beta]"]);
	});

	it("lists projects with status and intensity, and the backlog with exact lines", () => {
		expect(rows("projects").map((x) => [x.name, x.status, x.intensity])).toEqual([["Alpha", "active", 3], ["Beta", "active", 3]]);
		const b = call("backlog", { tag: "D:Life" });
		expect(b.result.entries).toEqual([{ position: 2, line: "Call the dentist [D:Life] 📅 2026-11-10", text: "Call the dentist", tag: "D:Life", resurface: "2026-11-10", due: true }]);
		expect(call("project", { name: "Alpha" }).result.sections).toEqual(["## Where I stopped"]);
	});

	it("finds a task across days", () => {
		expect(rows("find_tasks", { text: "freezer" })).toEqual([{ date: "2026-11-18", block: "Unscheduled", blockTitle: "Unscheduled", line: "Clear the freezer [D:Life]", status: "open", tag: "D:Life" }]);
	});
});

describe("day tasks", () => {
	it("ticks a task without being told its block, and leaves the rest of the note alone", () => {
		const r = call("task_set", { line: "Write the parser", status: "done" });
		expect(r.ok).toBe(true);
		expect(r.result.summary).toBe("09:00 Deep work: [ ] → [x] Write the parser");
		expect(get(day("2026-11-18", "Wed"))).toBe(DAY_18.replace("[ ] Write the parser", "[x] Write the parser"));
		expect(r.result.files[0]!.diff).toContain("+ \t- [x] Write the parser");
		expect(r.result.receipt).toMatch(/^k/);
	});

	it("unticks on an earlier day, and refuses a task that isn't there", () => {
		expect(call("task_set", { date: "2026-11-18", line: "Read the spec [Beta]", block: "09:00", status: "open" }).ok).toBe(true);
		const r = call("task_set", { line: "Walk the dog", status: "done" });
		expect(r.ok).toBe(false);
		expect(r.result.refused).toMatch(/no task "Walk the dog"/);
	});

	it("adds a task to a block, dropping the tag the block already carries", () => {
		const r = call("task_add", { line: "Fix the lexer [Alpha]", block: "09:00", status: "open" });
		expect(r.ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).toContain("\t- [x] Read the spec [Beta]\n\t- [ ] Fix the lexer\n- 13:00");
	});

	it("defers a task to the next day, keeping its status, note and project", () => {
		const r = call("task_move", { line: "Draft the post [Beta]", to_date: "tomorrow", to_block: "10:00" });
		expect(r.ok).toBe(true);
		expect(r.result.files.map((f) => f.path)).toEqual([day("2026-11-18", "Wed"), day("2026-11-19", "Thu")]);
		expect(get(day("2026-11-18", "Wed"))).not.toContain("Draft the post");
		// Calls is a [Beta] block, so the tag is inherited and not written.
		expect(get(day("2026-11-19", "Thu"))).toContain("- 10:00 - 11:00 Calls [Beta]\n\t- [/] Draft the post (#12)\n");
	});

	it("moves a task into another block of the same day, writing the project it inherited", () => {
		const r = call("task_move", { line: "Write the parser", to_block: "13:00" });
		expect(r.ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).toContain("- 13:00 - 14:00 Gym [D:Life]\n\t- [ ] Write the parser [Alpha]\n");
	});

	it("makes a missing day from the template only when allowed", () => {
		const target = day("2026-11-21", "Sat");
		const refused = call("task_move", { line: "Clear the freezer [D:Life]", to_date: "2026-11-21" });
		expect(refused.result.refused).toMatch(/no daily note for 2026-11-21/);
		expect(has(target)).toBe(false);
		const r = call("task_move", { line: "Clear the freezer [D:Life]", to_date: "2026-11-21" }, { ...opts, createDays: true });
		expect(r.ok).toBe(true);
		expect(r.result.files.find((f) => f.path === target)).toMatchObject({ created: true });
		expect(get(target)).toBe("---\ntags:\n  - periodic/daily\n---\n## 📆 Schedule\n\n- Unscheduled\n\t- [ ] Clear the freezer [D:Life]\n\n## 📔 Logs\n");
	});

	it("sends a task back to the backlog with its project and note", () => {
		const r = call("task_to_backlog", { line: "Draft the post [Beta]" });
		expect(r.ok).toBe(true);
		expect(get(`${K}/Backlog.md`)).toBe(`${BACKLOG}- Draft the post (#12) [Beta]\n`);
		expect(get(day("2026-11-18", "Wed"))).not.toContain("Draft the post");
	});

	it("removes a task for good", () => {
		expect(call("task_remove", { line: "Clear the freezer [D:Life]" }).ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).not.toContain("freezer");
	});
});

describe("blocks", () => {
	it("adds a block, refusing one that overlaps", () => {
		expect(call("block_add", { time: "10:00-11:00", title: "Overlap" }).result.refused).toMatch(/overlaps 09:00 Deep work/);
		const r = call("block_add", { time: "15:00-16:00", title: "Review [Beta]" });
		expect(r.ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).toContain("- 13:00 - 14:00 Gym [D:Life]\n- 15:00 - 16:00 Review [Beta]\n- Unscheduled");
	});

	it("retimes a block to when it really was, and moves one to another day", () => {
		expect(call("block_move", { block: "13:00", time: "17:00-18:15" }).ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).toContain("- 17:00 - 18:15 Gym [D:Life]");
		const r = call("block_move", { block: "09:00", to_date: "tomorrow", time: "13:00-14:30" });
		expect(r.ok).toBe(true);
		expect(get(day("2026-11-19", "Thu"))).toContain("- 13:00 - 14:30 Deep work [Alpha]\n\t- [ ] Write the parser\n\t- [x] Read the spec [Beta]\n");
		expect(get(day("2026-11-18", "Wed"))).not.toContain("Deep work");
	});

	it("deletes a block, moving its tasks to Unscheduled", () => {
		const r = call("block_delete", { block: "09:00" });
		expect(r.ok).toBe(true);
		expect(r.result.summary).toMatch(/2 tasks moved to Unscheduled/);
		expect(get(day("2026-11-18", "Wed"))).toContain("\t- [ ] Write the parser [Alpha]\n\t- [x] Read the spec [Beta]\n");
	});

	it("notes what happened in a block", () => {
		expect(call("block_note", { block: "13:00", text: "Only did legs, knee hurt" }).ok).toBe(true);
		expect(get(day("2026-11-18", "Wed"))).toContain("- 13:00 - 14:00 Gym [D:Life]\n\t- Only did legs, knee hurt\n");
		expect(call("block_note", { block: "13:00", text: "[ ] sneaky" }).ok).toBe(false);
	});
});

describe("backlog", () => {
	it("adds at the top, moves, edits and removes", () => {
		expect(call("backlog_add", { line: "Book flights [D:Life]", to: "top" }).ok).toBe(true);
		expect(get(`${K}/Backlog.md`).split("\n")[0]).toBe("- Book flights [D:Life]");
		expect(call("backlog_move", { line: "Book flights [D:Life]", after: "Try the tour on a phone [Beta]" }).ok).toBe(true);
		expect(get(`${K}/Backlog.md`)).toBe(`${BACKLOG}- Book flights [D:Life]\n`);
		expect(call("backlog_edit", { line: "Call the dentist [D:Life] 📅 2026-11-10", new_line: "Call the dentist [D:Life] 📅 2026-11-24" }).ok).toBe(true);
		expect(get(`${K}/Backlog.md`)).toContain("- Call the dentist [D:Life] 📅 2026-11-24\n- Try the tour");
		expect(call("backlog_remove", { line: "Book flights [D:Life]" }).ok).toBe(true);
		expect(call("backlog_add", { line: "Tagged wrong [Nobody]" }).result.refused).toMatch(/names no Kairos project/);
	});

	it("schedules an entry into a day, both files together", () => {
		const r = call("backlog_schedule", { line: "Fix the export [Alpha]", block: "09:00", status: "done" });
		expect(r.ok).toBe(true);
		expect(get(`${K}/Backlog.md`)).not.toContain("Fix the export");
		expect(get(day("2026-11-18", "Wed"))).toContain("\t- [x] Fix the export\n- 13:00");
	});
});

describe("projects", () => {
	it("changes intensity alone, keeping the status, and refuses a record before the latest", () => {
		const r = call("project_status", { name: "Alpha", intensity: 1, why: "exams" });
		expect(r.ok).toBe(true);
		expect(get(`${K}/Projects/Alpha.md`)).toContain("  2026-11-18:\n    status: active\n    intensity: 1\n    why: exams\n");
		expect(get(`${K}/Projects/Alpha.md`)).toContain("He said this, in his own words.");
		expect(call("project_status", { name: "Alpha", date: "2026-10-01", status: "inactive" }).ok).toBe(false);
	});

	it("appends to a section, and won't replace his own words", () => {
		const r = call("project_section", { name: "Alpha", section: "Where I stopped", text: "Parser half done.", by: "Claude Opus 5.5" });
		expect(r.ok).toBe(true);
		const text = get(`${K}/Projects/Alpha.md`);
		expect(text).toMatch(/He said this, in his own words\.\n\n%% 🤖 Written by Claude Opus 5\.5 · \d{4}-\d{2}-\d{2} \d{2}:\d{2} %%\nParser half done\.\n%% 🤖 End of Claude's writing %%\n$/);
		expect(text.startsWith(project("alpha").split("## Where")[0]!)).toBe(true);
		expect(call("project_section", { name: "Alpha", section: "Where I stopped", text: "x", mode: "replace" }).result.refused).toMatch(/outside the AI markers/);
		expect(call("project_section", { name: "Alpha", section: "Next", text: "- Ship it" }).ok).toBe(true);
		expect(get(`${K}/Projects/Alpha.md`)).toMatch(/\n## Next\n- Ship it\n$/);
	});
});

describe("every write", () => {
	it("writes nothing on a dry run, and still says what it would do", () => {
		const before = snapshot();
		const r = call("task_move", { line: "Draft the post [Beta]", to_date: "tomorrow", dry_run: true });
		expect(r.ok).toBe(true);
		expect(r.result.done).toBe(false);
		expect(r.result.receipt).toBeUndefined();
		expect(r.result.files).toHaveLength(2);
		expect(snapshot()).toEqual(before);
	});

	it("refuses when a file changed since it was read", () => {
		const path = day("2026-11-18", "Wed");
		const stale = call("task_set", { line: "Write the parser", status: "done", expect_sha256: { [path]: sha("old") } });
		expect(stale.result.refused).toMatch(/changed since it was last read/);
		expect(get(path)).toBe(DAY_18);
		expect(call("task_set", { line: "Write the parser", status: "done", expect_sha256: { [path]: sha(DAY_18) } }).ok).toBe(true);
	});

	it("refuses an argument it doesn't take, rather than ignoring it", () => {
		expect(call("task_set", { line: "Write the parser", status: "done", project: "Alpha" }).result.refused).toMatch(/takes no project/);
	});

	it("leaves both files as they were when the second half of a two-file write is refused", () => {
		const before = snapshot();
		// Tomorrow already has a Beta task by this name, so the arrival is refused after the removal was computed.
		put(day("2026-11-19", "Thu"), DAY_19.replace("Calls [Beta]\n", "Calls [Beta]\n\t- [ ] Draft the post\n"));
		const mid = snapshot();
		const r = call("task_move", { line: "Draft the post [Beta]", to_date: "tomorrow" });
		expect(r.ok).toBe(false);
		expect(snapshot()).toEqual(mid);
		expect(mid).not.toEqual(before);
	});

	it("undoes a write byte for byte, including a day it made, and refuses once a file has moved on", () => {
		const before = snapshot();
		const o = { ...opts, createDays: true, journal: nodePath.join(vault, "..", `${nodePath.basename(vault)}-journal.jsonl`) };
		const r = call("task_move", { line: "Clear the freezer [D:Life]", to_date: "2026-11-22" }, o);
		expect(r.ok).toBe(true);
		const u = call("undo", { receipt: r.result.receipt }, o);
		expect(u.ok).toBe(true);
		expect(snapshot()).toEqual(before);

		const t = call("task_set", { line: "Write the parser", status: "done" }, o);
		call("task_set", { line: "Write the parser", status: "going" }, o);
		expect(call("undo", { receipt: t.result.receipt }, o).result.refused).toMatch(/has changed since/);
		fs.rmSync(o.journal, { force: true });
	});
});

describe("git", () => {
	const g = (...a: string[]) => execFileSync("git", ["-C", vault, ...a], { encoding: "utf8" }).trim();

	beforeEach(() => {
		g("init", "-q");
		g("config", "user.email", "test@example.com");
		g("config", "user.name", "Test");
		g("add", "-A");
		g("commit", "-q", "-m", "start");
	});

	it("makes each write one commit of only its files, with the receipt as the message", () => {
		put("Elsewhere.md", "not ours\n");
		const r = call("task_move", { line: "Draft the post [Beta]", to_date: "tomorrow" }, { ...opts, gitCommit: true });
		expect(r.ok).toBe(true);
		expect(r.result).toHaveProperty("commit");
		expect(g("log", "-1", "--format=%B")).toContain(`Receipt: ${r.result.receipt}`);
		expect(g("show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([day("2026-11-18", "Wed"), day("2026-11-19", "Thu")]);
		expect(g("status", "--porcelain")).toBe("?? Elsewhere.md");
	});

	it("commits his own uncommitted edits to the file first, so reverting the write keeps them", () => {
		const path = day("2026-11-18", "Wed");
		put(path, get(path).replace("Something he wrote.", "Something he wrote, and more."));
		const r = call("task_set", { line: "Write the parser", status: "done" }, { ...opts, gitCommit: true });
		expect(r.ok).toBe(true);
		expect(g("log", "-2", "--format=%s").split("\n")).toEqual(["Kairos: 09:00 Deep work: [ ] → [x] Write the parser", "Edits before a Kairos write"]);
		g("revert", "--no-edit", "HEAD");
		expect(get(path)).toBe(DAY_18.replace("Something he wrote.", "Something he wrote, and more."));
	});

	it("commits nothing on a dry run, and commits an undo", () => {
		const head = g("rev-parse", "HEAD");
		call("task_set", { line: "Write the parser", status: "done", dry_run: true }, { ...opts, gitCommit: true });
		expect(g("rev-parse", "HEAD")).toBe(head);
		const r = call("task_set", { line: "Write the parser", status: "done" }, { ...opts, gitCommit: true });
		const u = call("undo", { receipt: r.result.receipt }, { ...opts, gitCommit: true });
		expect(u.ok).toBe(true);
		expect(g("log", "-1", "--format=%s")).toBe(`Kairos: undo ${r.result.receipt}`);
		expect(get(day("2026-11-18", "Wed"))).toBe(DAY_18);
	});
});
