// A status change recorded ahead of its date (#145). Noteworthy's last
// performance is Wed 12-09, so on 12-03 it gets `2026-12-10: inactive`. Every
// reader takes status as of a day, so until 12-10 it reads active and from 12-10
// on it reads inactive. This walks one such project file through each of them.

import { describe, expect, it } from "vitest";
import { resolveAssociation } from "./association";
import { historyToSpans } from "./gantt/spans";
import { visibleEntities } from "./gantt/rows";
import { buildRows, dayStatus } from "./gridModel";
import type { GridDay, GridSnapshot } from "./index";
import { effectiveRecord, effectiveStatus, parseProject, projectStatusOn } from "./projectFile";
import { activeRoutines, ownerActive } from "./routines/owners";
import { parseRoutines } from "./routines/routinesFile";
import { rowLabelInfo } from "./ui/components/rowLabel";
import { stretchesOf } from "./ui/projects/statusStretches";
import type { Domain, Project } from "./types";

const TODAY = "2026-12-03";
const LAST_SHOW = "2026-12-09";
const ENDS = "2026-12-10";
const AFTER = "2026-12-14";

const FILE = `---
tags:
  - kairos/project
id: p-noteworthy
status:
  2026-09-01: active
  ${ENDS}: inactive
---

# Noteworthy Acapella
`;

const noteworthy = parseProject(FILE, "Projects/Noteworthy Acapella.md") as Project;

describe("a status change dated in the future", () => {
	it("parses as a record and leaves today's status alone", () => {
		expect(noteworthy.history.map((r) => [r.date, r.status])).toEqual([
			["2026-09-01", "active"],
			[ENDS, "inactive"],
		]);
		expect(effectiveStatus(noteworthy.history, TODAY)).toBe("active");
		expect(effectiveStatus(noteworthy.history, LAST_SHOW)).toBe("active");
		expect(effectiveStatus(noteworthy.history, ENDS)).toBe("inactive");
		expect(projectStatusOn(noteworthy, undefined, AFTER)).toBe("inactive");
	});

	it("shows today's stretch with its scheduled end", () => {
		expect(effectiveRecord(noteworthy.history, TODAY)).toMatchObject({
			status: "active",
			since: "2026-09-01",
			until: ENDS,
		});
		const label = rowLabelInfo(noteworthy, false, undefined, TODAY);
		expect(label).toMatchObject({ status: "active", until: ENDS });
	});

	it("is drawn as scheduled in the Projects view's history", () => {
		const [current, scheduled] = stretchesOf(noteworthy.history, TODAY);
		expect(current).toMatchObject({ current: true, future: false, end: ENDS });
		expect(scheduled).toMatchObject({ current: false, future: true, start: ENDS });
	});

	it("pauses its routines from that date, not before", () => {
		const { routines } = parseRoutines(`# Mon, Wed, Thu
- 18:00 - 20:00 Rehearsal [Noteworthy Acapella]
- 12:00 - 13:00 Lunch
`);
		const active = ownerActive(new Map([[noteworthy.name, noteworthy]]), new Map());
		const titles = (date: string) =>
			activeRoutines(routines, date, active).map((r) => (r.kind === "block" ? r.title : r.text));
		expect(titles(TODAY)).toEqual(["Rehearsal", "Lunch"]);
		expect(titles(LAST_SHOW)).toEqual(["Rehearsal", "Lunch"]);
		expect(titles(ENDS)).toEqual(["Lunch"]);
		expect(titles(AFTER)).toEqual(["Lunch"]);
	});

	it("dims the Grid's cells from that date and keeps the row before it", () => {
		const projects = new Map([[noteworthy.name, noteworthy]]);
		const domains = new Map<string, Domain>();
		const days: GridDay[] = [TODAY, LAST_SHOW, ENDS, AFTER].map((date) => ({
			date,
			path: `${date}.md`,
			blocks: [],
			tasks: [],
		}));
		const snap: GridSnapshot = {
			days,
			projects,
			domains,
			byDomainProjects: new Map(),
			resolve: (a) => resolveAssociation(a, projects, domains),
		};
		const row = buildRows(snap, TODAY).find((r) => r.name === noteworthy.name);
		expect(row).toBeDefined();
		expect(days.map((d) => dayStatus(row!, d.date, snap))).toEqual([
			"active",
			"active",
			"inactive",
			"inactive",
		]);
	});

	it("ends the Timeline's bar on that date and keeps the row", () => {
		const spans = historyToSpans(noteworthy.history, TODAY);
		expect(spans[0]).toMatchObject({ status: "active", start: "2026-09-01", end: ENDS, open: false });
		const feed = { domains: [], projectsByDomain: new Map(), orphans: [noteworthy] };
		expect(visibleEntities(feed, "2026-12-01", "2026-12-31", TODAY).orphans).toEqual([noteworthy]);
	});
});
