import { describe, expect, it } from "vitest";
import {
	Refusal,
	addBacklogLine,
	addBlock,
	addDayTask,
	editInfo,
	editStatus,
	moveBlock,
	removeStatus,
	setDayTask,
	formatDailyName,
	scheduleBacklogLine,
	addStatus,
	checkBacklogFile,
	checkEntityFile,
	removeBacklogLine,
	type Known,
} from "./agentWrites";
import { parseDomain, parseProject } from "../projectFile";
import type { Domain, Project } from "../types";

const P = "Projects/Alpha.md";

// A project file exactly as the plugin writes it.
const ALPHA = `---
tags:
  - kairos/project
id: abc123
aliases: []
description: ""
domain_id: null
status:
  2026-09-01:
    status: active
    intensity: 2
---

# Alpha

My own notes.
`;

const DOMAIN = `---
tags:
  - kairos/domain
id: d1
aliases:
  - Living
description: ""
order: 0
color: ""
status:
  2026-08-01:
    status: active
---

# Life
`;

function refusal(fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		if (e instanceof Refusal) return e.message;
		throw e;
	}
	throw new Error("expected a refusal");
}

describe("addStatus", () => {
	it("appends a record the way the plugin writes it and leaves the body alone", () => {
		const c = addStatus(ALPHA, P, "project", {
			date: "2026-11-02",
			status: "inactive",
			why: "pausing it: exams",
		});
		expect(c.after).toBe(ALPHA.replace(
			"    intensity: 2\n---",
			"    intensity: 2\n  2026-11-02:\n    status: inactive\n    why: \"pausing it: exams\"\n---",
		));
		expect(c.reformatted).toBe(false);
		expect(c.summary).toBe('Alpha: inactive from 2026-11-02, why "pausing it: exams"');
		const back = parseProject(c.after, P)!;
		expect(back.history.at(-1)).toEqual({ date: "2026-11-02", status: "inactive", why: "pausing it: exams" });
	});

	it("keeps intensity 0 and the note", () => {
		const c = addStatus(ALPHA, P, "project", { date: "2026-10-01", status: "active", intensity: 0, note: "background" });
		expect(parseProject(c.after, P)!.history.at(-1)).toEqual({ date: "2026-10-01", status: "active", intensity: 0, note: "background" });
	});

	it("re-lays out long strings but says so, and changes no value", () => {
		const long = "a description long enough that the YAML writer wraps it at eighty columns, as it does";
		const file = ALPHA.replace('description: ""', `description: ${long}`);
		const c = addStatus(file, P, "project", { date: "2026-10-01", status: "inactive" });
		expect(c.reformatted).toBe(true);
		expect(parseProject(c.after, P)!.description).toBe(long);
	});

	it("writes a domain record", () => {
		const c = addStatus(DOMAIN, "Domains/Life.md", "domain", { date: "2026-11-01", status: "inactive" });
		expect(parseDomain(c.after, "Domains/Life.md")!.history).toHaveLength(2);
	});

	it.each([
		["a file that isn't a project", () => addStatus("# Just a note\n", P, "project", { date: "2026-11-02", status: "active" }), /not a Kairos project/],
		["a date that doesn't exist", () => addStatus(ALPHA, P, "project", { date: "2026-02-30", status: "active" }), /real YYYY-MM-DD/],
		["a status outside the lifecycle", () => addStatus(ALPHA, P, "project", { date: "2026-11-02", status: "paused" }), /must be one of/],
		["an archived domain", () => addStatus(DOMAIN, "Domains/Life.md", "domain", { date: "2026-11-02", status: "archived" }), /never archived/],
		["intensity 6", () => addStatus(ALPHA, P, "project", { date: "2026-11-02", status: "active", intensity: 6 }), /0 to 5/],
		["intensity 2.5", () => addStatus(ALPHA, P, "project", { date: "2026-11-02", status: "active", intensity: 2.5 }), /0 to 5/],
		["a two-line note", () => addStatus(ALPHA, P, "project", { date: "2026-11-02", status: "active", note: "one\ntwo" }), /one line/],
		["a second record on the same day", () => addStatus(ALPHA, P, "project", { date: "2026-09-01", status: "inactive" }), /already has a record on 2026-09-01/],
		["a record before the latest", () => addStatus(ALPHA, P, "project", { date: "2026-08-01", status: "inactive" }), /before the latest/],
		["the same record again", () => addStatus(ALPHA, P, "project", { date: "2026-11-02", status: "active", intensity: 2 }), /nothing to add/],
	])("refuses %s", (_label, fn, message) => {
		expect(refusal(fn)).toMatch(message);
	});

	it("refuses a file with a flat status the plugin would normalise", () => {
		const flat = ALPHA.replace("  2026-09-01:\n    status: active\n    intensity: 2\n", "  2026-09-01: active\n");
		expect(refusal(() => addStatus(flat, P, "project", { date: "2026-11-02", status: "inactive" }))).toMatch(/would rewrite \(2026-09-01\)/);
	});

	it("refuses a file with a frontmatter key the plugin would drop", () => {
		const extra = ALPHA.replace("id: abc123\n", "id: abc123\ncreated: 2026-09-01\n");
		expect(refusal(() => addStatus(extra, P, "project", { date: "2026-11-02", status: "inactive" }))).toMatch(/besides this record/);
	});

	it("keeps a status entry it can't read, verbatim", () => {
		const odd = ALPHA.replace("---\n\n# Alpha", "  someday: draft\n---\n\n# Alpha");
		const c = addStatus(odd, P, "project", { date: "2026-11-02", status: "inactive" });
		expect(c.after).toContain("  someday: draft\n");
		expect(parseProject(c.after, P)!.anomalies).toEqual([{ kind: "bad-date", key: "someday", raw: "draft" }]);
	});
});

function known(): Known {
	const projects = new Map<string, Project>([["Alpha", parseProject(ALPHA, P)!]]);
	const domains = new Map<string, Domain>([["Life", parseDomain(DOMAIN, "Domains/Life.md")!]]);
	return { projects, domains };
}

const B = "Backlog.md";
const BACKLOG = "- Try the tour on a phone [Alpha]\n- Call the clinic [D:Life] 📅 2026-11-10\n";

describe("addBacklogLine", () => {
	it("appends one line and moves nothing else", () => {
		const c = addBacklogLine(BACKLOG, B, "- Book the dentist [D:Living]", known());
		expect(c.after).toBe(BACKLOG + "- Book the dentist [D:Living]\n");
	});

	it("keeps lines the plugin's own write would drop", () => {
		const prose = "Some notes up top.\n\n" + BACKLOG + "\n\n";
		const c = addBacklogLine(prose, B, "Untagged idea", known());
		expect(c.after).toBe("Some notes up top.\n\n" + BACKLOG + "- Untagged idea\n");
	});

	it("starts an empty backlog", () => {
		expect(addBacklogLine("", B, "First [Alpha]", known()).after).toBe("- First [Alpha]\n");
	});

	it.each([
		["a tag that names nothing", "Do it [Beta]", /names no Kairos project/],
		["a checkbox", "[ ] Do it [Alpha]", /no checkbox/],
		["a line Kairos would write differently", "Do it  [Alpha]", /Kairos would write this line as "Do it \[Alpha\]"/],
		["a line already there, in other case", "try the tour on a phone [Alpha]", /already in the backlog/],
		["a resurface date that doesn't exist", "Do it [Alpha] 📅 2026-13-01", /not a real date/],
		["two lines", "one\n- two", /one line/],
		["no text", "[Alpha]", /needs some text/],
	])("refuses %s", (_label, line, message) => {
		expect(refusal(() => addBacklogLine(BACKLOG, B, line, known()))).toMatch(message);
	});
});

describe("removeBacklogLine", () => {
	it("cuts exactly that line", () => {
		const c = removeBacklogLine("Notes\n" + BACKLOG, B, "- Try the tour on a phone [Alpha]");
		expect(c.after).toBe("Notes\n- Call the clinic [D:Life] 📅 2026-11-10\n");
	});

	it("refuses when nothing matches exactly", () => {
		expect(refusal(() => removeBacklogLine(BACKLOG, B, "Try the tour on a phone"))).toMatch(/0 backlog lines/);
	});

	it("refuses when two lines match", () => {
		expect(refusal(() => removeBacklogLine(BACKLOG + "- Call the clinic [D:Life] 📅 2026-11-10\n", B, "Call the clinic [D:Life] 📅 2026-11-10"))).toMatch(/2 backlog lines/);
	});
});

describe("check", () => {
	it("finds nothing in a file the plugin wrote", () => {
		expect(checkEntityFile(ALPHA, P, "project").findings).toEqual([]);
	});

	it("flags a status entry the plugin would normalise or can't read", () => {
		const odd = ALPHA.replace("  2026-09-01:\n    status: active\n    intensity: 2\n", "  2026-09-01: active\n  2026-10-01: draft\n");
		const kinds = checkEntityFile(odd, P, "project").findings.map((f) => `${f.level}:${f.kind}`);
		expect(kinds).toEqual(["problem:status-bare-string", "problem:status-unknown-state"]);
	});

	it("flags an unreadable frontmatter as a problem and an untagged note as a warning", () => {
		expect(checkEntityFile("---\ntags: [kairos/project\n---\n", P, "project").findings[0]).toMatchObject({ level: "problem", kind: "unreadable-frontmatter" });
		expect(checkEntityFile("# Notes\n", P, "project").findings[0]).toMatchObject({ level: "warning", kind: "not-kairos" });
	});

	it("warns about backlog lines the plugin would change or drop", () => {
		const text = "Heading\n- [ ] Boxed [Alpha]\n- Lost [Gamma]\n" + BACKLOG;
		const kinds = checkBacklogFile(text, B, known()).map((f) => `${f.line}:${f.kind}`);
		expect(kinds).toEqual(["2:backlog-reformat", "3:backlog-unknown-tag", "1:backlog-not-a-list-item"]);
	});
});

const D = "Daily/2026-11-03 Tue.md";
const H = "## Schedule";
const DAY = `# Tue

## Schedule

- 10:00 - 10:45 Kairos work [Alpha]
	- [x] Fix the drag
- 11:00 - 12:00 Errands [D:Life]

## Logs

Wrote things.
`;
const nowhere = () => [];

describe("addDayTask", () => {
	it("drops a tag the block already carries, and touches nothing outside the section", () => {
		const c = addDayTask(DAY, D, H, { line: "Try the tour [Alpha]", block: "10:00", status: "/" }, known(), nowhere);
		expect(c.after).toBe(DAY.replace("\t- [x] Fix the drag\n", "\t- [x] Fix the drag\n\t- [/] Try the tour\n"));
		expect(c.summary).toBe("10:00 Kairos work: [/] Try the tour");
	});

	it("keeps a tag that differs from the block's", () => {
		const c = addDayTask(DAY, D, H, { line: "Call the clinic [D:Life]", block: "10:00", status: "x" }, known(), nowhere);
		expect(c.after).toContain("\t- [x] Fix the drag\n\t- [x] Call the clinic [D:Life]\n");
	});

	it("adds an Unscheduled block when the day has none", () => {
		const c = addDayTask(DAY, D, H, { line: "Loose end", block: "Unscheduled", status: " " }, known(), nowhere);
		expect(c.after).toContain("- 11:00 - 12:00 Errands [D:Life]\n- Unscheduled\n\t- [ ] Loose end\n\n## Logs");
	});

	it.each([
		["a block that isn't there", { line: "X [Alpha]", block: "09:00", status: "x" }, /0 blocks start at 09:00/],
		["a block that isn't a time", { line: "X [Alpha]", block: "morning", status: "x" }, /start time like 09:30/],
		["a cancelled status", { line: "X [Alpha]", block: "10:00", status: "-" }, /status must be/],
		["a checkbox in the text", { line: "[x] X [Alpha]", block: "10:00", status: "x" }, /without its checkbox/],
		["a tag that names nothing", { line: "X [Beta]", block: "10:00", status: "x" }, /names no Kairos project/],
		["a task the day already has", { line: "Fix the drag [Alpha]", block: "10:00", status: "/" }, /already has "Fix the drag"/],
		["a form Kairos would write differently", { line: "X (note) [Alpha]", block: "10:00", status: "x" }, /would write this task as "X \[Alpha\] \(note\)"/],
	])("refuses %s", (_label, req, message) => {
		expect(refusal(() => addDayTask(DAY, D, H, req, known(), nowhere))).toMatch(message);
	});

	it("refuses a second live copy of a task open on another day", () => {
		const open = (text: string, assoc: string) => (text === "Try the tour" && assoc === "project:Alpha" ? ["2026-11-01"] : []);
		expect(refusal(() => addDayTask(DAY, D, H, { line: "Try the tour [Alpha]", block: "10:00", status: "/" }, known(), open))).toMatch(/still open on 2026-11-01/);
	});

	it("refuses when Kairos's write would drop prose in the section, or there is no section", () => {
		const prose = DAY.replace("## Schedule\n\n", "## Schedule\n\nA thought I typed here.\n");
		expect(refusal(() => addDayTask(prose, D, H, { line: "X [Alpha]", block: "10:00", status: "x" }, known(), nowhere))).toMatch(/isn't a list item/);
		expect(refusal(() => addDayTask("# Tue\n", D, H, { line: "X [Alpha]", block: "Unscheduled", status: "x" }, known(), nowhere))).toMatch(/no "## Schedule" section/);
	});
});

describe("scheduleBacklogLine", () => {
	it("moves the entry: the line leaves the backlog and the task joins the block", () => {
		const backlog = "- Fix the timeline (#74) [Alpha] 📅 2026-11-10\n- Other [Alpha]\n";
		const [task, removal] = scheduleBacklogLine({ content: backlog, path: B }, { content: DAY, path: D, heading: H }, { line: "Fix the timeline (#74) [Alpha] 📅 2026-11-10", block: "10:00", status: "/" }, known(), nowhere);
		expect(removal!.after).toBe("- Other [Alpha]\n");
		expect(task!.after).toContain("\t- [x] Fix the drag\n\t- [/] Fix the timeline (#74)\n");
	});

	it("changes neither file when the line isn't in the backlog", () => {
		expect(refusal(() => scheduleBacklogLine({ content: BACKLOG, path: B }, { content: DAY, path: D, heading: H }, { line: "Missing [Alpha]", block: "10:00", status: "x" }, known(), nowhere))).toMatch(/0 backlog lines/);
	});
});

describe("formatDailyName", () => {
	it.each([
		["YYYY-MM-DD ddd", "2026-11-03 Tue"],
		["YYYY-MM-DD", "2026-11-03"],
		["YYYY/MMMM/D dddd", "2026/November/3 Tuesday"],
		["[Day] DD.MM.YY", "Day 03.11.26"],
	])("writes %s", (format, name) => {
		expect(formatDailyName("2026-11-03", format)).toBe(name);
	});

	it("refuses a token it doesn't know rather than guess", () => {
		expect(refusal(() => formatDailyName("2026-11-03", "gggg-[W]ww"))).toMatch(/uses g/);
	});
});

// ─── edits ────────────────────────────────────────────────────

const TWO = ALPHA.replace("    intensity: 2\n---", "    intensity: 2\n  2026-10-01:\n    status: inactive\n    note: exams\n---");

describe("editInfo", () => {
	it("sets the description and adds an alias, leaving the body alone", () => {
		const c = editInfo(ALPHA, P, "project", { description: "a small thing", addAliases: ["Al"] }, known());
		const back = parseProject(c.after, P)!;
		expect(back.description).toBe("a small thing");
		expect(back.aliases).toEqual(["Al"]);
		expect(c.after.endsWith("# Alpha\n\nMy own notes.\n")).toBe(true);
		expect(c.summary).toBe('Alpha: description "a small thing", alias + Al');
	});

	it("keeps a project's own color through an edit", () => {
		const colored = ALPHA.replace("domain_id: null\n", 'domain_id: null\ncolor: "#3a7bd5"\n');
		const c = editInfo(colored, P, "project", { description: "x" }, known());
		expect(parseProject(c.after, P)!.color).toBe("#3a7bd5");
	});

	it("points a project at a domain by alias, and clears it", () => {
		const c = editInfo(ALPHA, P, "project", { domain: "Living" }, known());
		expect(parseProject(c.after, P)!.domain).toBe("d1");
		const back = editInfo(c.after, P, "project", { domain: null }, known());
		expect(parseProject(back.after, P)!.domain).toBeUndefined();
	});

	it.each([
		["an alias another entity has", () => editInfo(ALPHA, P, "project", { addAliases: ["Living"] }, known()), /already Life/],
		["an unknown domain", () => editInfo(ALPHA, P, "project", { domain: "Nowhere" }, known()), /no Kairos domain/],
		["removing an alias it doesn't have", () => editInfo(ALPHA, P, "project", { removeAliases: ["Zed"] }, known()), /no alias/],
		["a domain on a domain", () => editInfo(DOMAIN, "Domains/Life.md", "domain", { domain: "Life" }, known()), /only a project/],
		["nothing at all", () => editInfo(ALPHA, P, "project", {}, known()), /nothing to change/],
		["the same description", () => editInfo(ALPHA, P, "project", { description: "" }, known()), /nothing to change/],
	])("refuses %s", (_name, fn, msg) => {
		expect(refusal(fn)).toMatch(msg);
	});
});

describe("editStatus and removeStatus", () => {
	it("corrects a past record's intensity and keeps its note", () => {
		const c = editStatus(TWO, P, "project", { date: "2026-09-01", intensity: 3 });
		expect(parseProject(c.after, P)!.history).toEqual([
			{ date: "2026-09-01", status: "active", intensity: 3 },
			{ date: "2026-10-01", status: "inactive", note: "exams" },
		]);
	});

	it("moves a record's date and clears its note", () => {
		const c = editStatus(TWO, P, "project", { date: "2026-10-01", newDate: "2026-10-03", note: "" });
		expect(parseProject(c.after, P)!.history.at(-1)).toEqual({ date: "2026-10-03", status: "inactive" });
	});

	it("removes a record", () => {
		const c = removeStatus(TWO, P, "project", "2026-10-01");
		expect(parseProject(c.after, P)!.history).toHaveLength(1);
	});

	it.each([
		["a date with no record", () => editStatus(TWO, P, "project", { date: "2026-09-02", intensity: 1 }), /no record on/],
		["a move onto another record", () => editStatus(TWO, P, "project", { date: "2026-10-01", newDate: "2026-09-01" }), /already has a record/],
		["an edit that merges into the one before", () => editStatus(TWO, P, "project", { date: "2026-10-01", status: "active", intensity: 2, note: "" }), /merge/],
		["the only record", () => removeStatus(ALPHA, P, "project", "2026-09-01"), /only record/],
		["no change", () => editStatus(TWO, P, "project", { date: "2026-09-01", intensity: 2 }), /nothing to change/],
	])("refuses %s", (_name, fn, msg) => {
		expect(refusal(fn)).toMatch(msg);
	});
});

describe("addBlock, moveBlock and setDayTask", () => {
	const DD = "Daily/2026-11-04.md";

	it("adds a block in time order and keeps everything outside the section", () => {
		const c = addBlock(DAY, DD, H, { time: "10:45-11:00", title: "Walk [D:Life]" }, known());
		expect(c.after).toContain("- 10:45 - 11:00 Walk [D:Life]\n- 11:00 - 12:00 Errands");
		expect(c.after.endsWith("## Logs\n\nWrote things.\n")).toBe(true);
	});

	it("moves a block", () => {
		const c = moveBlock(DAY, DD, H, { block: "11:00", time: "13:00-14:30" });
		expect(c.after).toContain("- 13:00 - 14:30 Errands [D:Life]");
		expect(c.summary).toBe("block Errands: 11:00–12:00 → 13:00–14:30");
	});

	it("ticks an existing task back open", () => {
		const c = setDayTask(DAY, DD, H, { line: "Fix the drag", block: "10:00", status: " " });
		expect(c.after).toContain("\t- [ ] Fix the drag");
	});

	it.each([
		["an overlapping block", () => addBlock(DAY, DD, H, { time: "10:30-11:30", title: "Gym" }, known()), /overlaps/],
		["a bad time", () => addBlock(DAY, DD, H, { time: "10:30", title: "Gym" }, known()), /Write the time/],
		["an unknown tag", () => addBlock(DAY, DD, H, { time: "14:00-15:00", title: "Gym [Nope]" }, known()), /names no Kairos/],
		["a move onto another block", () => moveBlock(DAY, DD, H, { block: "11:00", time: "10:15-10:30" }), /overlaps/],
		["a task that isn't there", () => setDayTask(DAY, DD, H, { line: "Something else", block: "10:00", status: "x" }), /has no task/],
		["the status it already has", () => setDayTask(DAY, DD, H, { line: "Fix the drag", block: "10:00", status: "x" }), /already/],
	])("refuses %s", (_name, fn, msg) => {
		expect(refusal(fn)).toMatch(msg);
	});
});
