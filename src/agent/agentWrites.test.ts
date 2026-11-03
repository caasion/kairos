import { describe, expect, it } from "vitest";
import {
	Refusal,
	addBacklogLine,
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
