import { describe, expect, it } from "vitest";
import { resolveAssociation } from "./association";
import {
	blockDropAssociation,
	blockGroups,
	buildRows,
	cellGroups,
	cellTasks,
	dayStatus,
	dropAssociation,
	gridDropLine,
	intensityChange,
	isNoOpGroupDrop,
	intensityOn,
	intentionChange,
	ownerRowKey,
	rolledUpProjects,
	rolledUpProjectOf,
	rowAssociation,
} from "./gridModel";
import type { GridDay, GridSnapshot } from "./index";
import type {
	Association,
	Domain,
	Project,
	ResolvedTask,
} from "./types";

// Reference "today" for row-label status derivation. The fixtures' histories are
// mostly empty (→ active default), so the exact value rarely matters, but a fixed
// date keeps the label info deterministic.
const AS_OF = "2026-08-01";

// ─── fixtures ──────────────────────────────────────────────────

function domain(over: Partial<Domain> = {}): Domain {
	return {
		id: "d-health",
		name: "Health",
		aliases: [],
		description: "",
		order: 0,
		color: "#e58334",
		history: [],
		archived: false,
		source: { path: "Domains/Health.md", line: 0 },
		...over,
	};
}

function project(over: Partial<Project> = {}): Project {
	return {
		id: "p-alpha",
		name: "Alpha",
		aliases: [],
		description: "",
		history: [],
		archived: false,
		source: { path: "Projects/Alpha.md", line: 0 },
		...over,
	};
}

let line = 0;
function task(
	over: Partial<ResolvedTask> & { owner?: Association },
): ResolvedTask {
	return {
		source: { path: "2026-08-01.md", line: line++ },
		text: "t",
		status: " ",
		date: "2026-08-01",
		block: {
			source: { path: "2026-08-01.md", line: -1 },
			title: "Unscheduled",
			tasks: [],
			scheduled: false,
		},
		scheduled: false,
		...over,
	};
}

function snap(
	projects: Project[],
	domains: Domain[],
	tasks: ResolvedTask[],
	dates: string[] = ["2026-08-01"],
): GridSnapshot {
	const projectMap = new Map(projects.map((p) => [p.name, p]));
	const domainMap = new Map(domains.map((d) => [d.name, d]));
	const byDomainProjects = new Map<string, Project[]>();
	for (const d of domains) {
		byDomainProjects.set(
			d.id,
			projects.filter((p) => p.domain === d.id),
		);
	}
	const days: GridDay[] = dates.map((date) => ({
		date,
		path: `${date}.md`,
		blocks: [],
		tasks: tasks.filter((t) => t.date === date),
	}));
	return {
		days,
		projects: projectMap,
		domains: domainMap,
		byDomainProjects,
		resolve: (a) => resolveAssociation(a, projectMap, domainMap),
	};
}

const proj = (id: string): Association => ({ kind: "project", id });
const dom = (id: string): Association => ({ kind: "domain", id });

// ─── rows ──────────────────────────────────────────────────────

// The project/domain rows alone. The Unassigned row always closes the list; it
// has a test of its own, so the ordering tests can leave it out.
const entityRows = (s: GridSnapshot) =>
	buildRows(s, AS_OF).filter((r) => r.kind !== "unassigned");

describe("buildRows", () => {
	it("emits top-level projects, then domains (always expanded), in order", () => {
		const s = snap([project({ name: "Alpha" })], [domain()], []);
		const rows = entityRows(s);
		expect(rows.map((r) => r.kind)).toEqual(["project", "domain"]);
		expect(rows[0]!.name).toBe("Alpha");
		expect(rows[1]!.name).toBe("Health");
	});

	it("always expands a domain into its child project rows", () => {
		const s = snap(
			[project({ name: "Alpha", domain: "d-health" })],
			[domain()],
			[],
		);
		const rows = entityRows(s);
		expect(rows.map((r) => [r.kind, r.name])).toEqual([
			["domain", "Health"],
			["project", "Alpha"],
		]);
	});

	it("draws a project row in its own color, and its domain's row in the domain's", () => {
		const s = snap(
			[
				project({ name: "Alpha", domain: "d-health", color: "#3a7bd5" }),
				project({ id: "p-beta", name: "Beta", domain: "d-health", source: { path: "Projects/Beta.md", line: 0 } }),
				project({ id: "p-solo", name: "Solo", color: "#00aa00", source: { path: "Projects/Solo.md", line: 0 } }),
			],
			[domain()],
			[],
		);
		const color = Object.fromEntries(entityRows(s).map((r) => [r.name, r.color]));
		expect(color).toEqual({ Solo: "#00aa00", Health: "#e58334", Alpha: "#3a7bd5", Beta: "#e58334" });
	});

	it("always ends with an Unassigned row, even with no unowned task", () => {
		const withNone = snap([], [], [task({})]);
		expect(buildRows(withNone, AS_OF).at(-1)?.kind).toBe("unassigned");

		const owned = snap([project()], [], [task({ owner: proj("Alpha") })]);
		expect(buildRows(owned, AS_OF).at(-1)?.kind).toBe("unassigned");

		expect(buildRows(snap([], [], []), AS_OF).map((r) => r.kind)).toEqual([
			"unassigned",
		]);
	});

	it("omits projects/domains that were never active and carry no task in the window", () => {
		// Archived before the window, no tasks in it → nothing historic to show.
		const archived = [
			{ date: "2026-07-01", status: "archived" as const },
		];
		const s = snap(
			[project({ name: "Old", archived: true, history: archived })],
			[domain({ name: "Gone", archived: true, history: archived })],
			[],
			["2026-08-01"],
		);
		expect(entityRows(s)).toHaveLength(0);
	});

	it("keeps an archived project for days it was active earlier in the window", () => {
		// Active through Aug 2, archived from Aug 3. Window spans Aug 1–3, so the
		// project earns a row (active on Aug 1–2) even though it's archived today.
		const p = project({
			name: "Wrapped",
			archived: true,
			history: [
				{ date: "2026-07-01", status: "active" },
				{ date: "2026-08-03", status: "archived" },
			],
		});
		const s = snap([p], [], [], ["2026-08-01", "2026-08-02", "2026-08-03"]);
		expect(entityRows(s).map((r) => r.name)).toEqual(["Wrapped"]);
	});

	it("files a task tagged with a project that doesn't exist under Unassigned", () => {
		// `[Learning]` written for what is really a domain: no project row exists,
		// so the task must still show somewhere rather than vanish.
		const d = domain({ name: "Learning" });
		const t = task({ owner: proj("Learning"), date: "2026-08-01" });
		const s = snap([], [d], [t], ["2026-08-01"]);
		const rows = buildRows(s, AS_OF);
		const unassigned = rows.find((r) => r.kind === "unassigned");
		expect(unassigned).toBeDefined();
		expect(cellTasks(unassigned!, [t], s)).toEqual([t]);
		const learning = rows.find((r) => r.name === "Learning")!;
		expect(cellTasks(learning, [t], s)).toEqual([]);
	});

	it("files a task whose project sits under a missing domain under Unassigned", () => {
		const p = project({ name: "Stray", domain: "d-gone" });
		const t = task({ owner: proj("Stray"), date: "2026-08-01" });
		const s = snap([p], [domain()], [t], ["2026-08-01"]);
		const rows = buildRows(s, AS_OF);
		const unassigned = rows.find((r) => r.kind === "unassigned")!;
		expect(cellTasks(unassigned, [t], s)).toEqual([t]);
		expect(ownerRowKey(proj("Stray"), s)).toBe("unassigned");
	});

	it("keeps an archived project that still carries a task in the window", () => {
		// Archived across the whole window, but a task is tagged to it → keep the
		// row so that historic instance doesn't vanish.
		const p = project({
			name: "Ghost",
			archived: true,
			history: [{ date: "2026-07-01", status: "archived" }],
		});
		const t = task({ owner: proj("Ghost"), date: "2026-08-01" });
		const s = snap([p], [], [t], ["2026-08-01"]);
		expect(entityRows(s).map((r) => r.name)).toEqual(["Ghost"]);
	});

	it("keeps a domain header when a child project is visible in the window", () => {
		// The domain is archived today, but a child project is active in the
		// window — the header stays so the child row isn't orphaned.
		const d = domain({
			name: "Health",
			archived: true,
			history: [{ date: "2026-07-01", status: "archived" }],
		});
		const child = project({ name: "Alpha", domain: "d-health" });
		const s = snap([child], [d], [], ["2026-08-01"]);
		expect(entityRows(s).map((r) => [r.kind, r.name])).toEqual([
			["domain", "Health"],
			["project", "Alpha"],
		]);
	});
});

describe("dayStatus", () => {
	it("reports the row entity's effective status per day", () => {
		const p = project({
			name: "Wrapped",
			archived: true,
			history: [
				{ date: "2026-07-01", status: "active" },
				{ date: "2026-08-03", status: "archived" },
			],
		});
		const s = snap([p], [], [], ["2026-08-02", "2026-08-03"]);
		const row = buildRows(s, AS_OF)[0]!;
		expect(dayStatus(row, "2026-08-02", s)).toBe("active");
		expect(dayStatus(row, "2026-08-03", s)).toBe("archived");
	});

	it("treats the unassigned row as always active", () => {
		const s = snap([], [], [task({})]);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "unassigned")!;
		expect(dayStatus(row, "2026-08-01", s)).toBe("active");
	});
});

describe("intensityOn / intensityChange", () => {
	const p = project({
		history: [
			{ date: "2026-08-01", status: "active", intensity: 2 },
			{ date: "2026-08-04", status: "active", intensity: 4, note: "push" },
			{ date: "2026-08-06", status: "active", note: "unrated now" },
			{ date: "2026-08-08", status: "inactive", intensity: 3 },
			{ date: "2026-08-10", status: "active", intensity: 1 },
		],
	});
	const s = snap([p], [], []);
	const row = buildRows(s, AS_OF)[0]!;

	it("reads the level in effect on a day, null when unrated or not active", () => {
		expect(intensityOn(row, "2026-07-31", s)).toBeNull(); // before any record
		expect(intensityOn(row, "2026-08-02", s)).toBe(2);
		expect(intensityOn(row, "2026-08-05", s)).toBe(4);
		expect(intensityOn(row, "2026-08-07", s)).toBeNull(); // unrated
		expect(intensityOn(row, "2026-08-09", s)).toBeNull(); // inactive, level ignored
	});

	it("marks a change only on the day a record moves the level", () => {
		expect(intensityChange(row, "2026-08-04", s)).toEqual({ from: 2, to: 4 });
		expect(intensityChange(row, "2026-08-05", s)).toBeNull(); // no record that day
		expect(intensityChange(row, "2026-08-06", s)).toBeNull(); // to unrated
		expect(intensityChange(row, "2026-08-08", s)).toBeNull(); // to inactive
		expect(intensityChange(row, "2026-08-10", s)).toEqual({ from: null, to: 1 });
	});

	it("ignores a record that keeps the level", () => {
		const q = project({
			history: [
				{ date: "2026-08-01", status: "active", intensity: 3 },
				{ date: "2026-08-04", status: "active", intensity: 3, note: "new intention" },
			],
		});
		const t = snap([q], [], []);
		expect(intensityChange(buildRows(t, AS_OF)[0]!, "2026-08-04", t)).toBeNull();
	});

	it("marks a new intention on the day its record starts, not a kept or cleared one", () => {
		// Fixture notes: 08-04 "push", 08-06 "unrated now", others none.
		expect(intentionChange(row, "2026-08-04", s)).toEqual({ from: null, to: "push" });
		expect(intentionChange(row, "2026-08-05", s)).toBeNull(); // no record that day
		expect(intentionChange(row, "2026-08-06", s)?.to).toBe("unrated now");
		expect(intentionChange(row, "2026-08-08", s)).toBeNull(); // cleared
		const q = project({
			history: [
				{ date: "2026-08-01", status: "active", note: "same" },
				{ date: "2026-08-04", status: "active", intensity: 5, note: "same" },
			],
		});
		const t = snap([q], [], []);
		const r = buildRows(t, AS_OF)[0]!;
		expect(intentionChange(r, "2026-08-01", t)).toEqual({ from: null, to: "same" }); // first record counts
		expect(intentionChange(r, "2026-08-04", t)).toBeNull(); // kept
		const v = project({
			history: [
				{ date: "2026-08-01", status: "active", note: "explore" },
				{ date: "2026-08-04", status: "active", note: "ship it" },
			],
		});
		const w = snap([v], [], []);
		// The card shows what the new intention replaces.
		expect(intentionChange(buildRows(w, AS_OF)[0]!, "2026-08-04", w)).toEqual({
			from: "explore",
			to: "ship it",
		});
	});

	it("gives the unassigned row no intensity", () => {
		const t = snap([], [], [task({})]);
		const u = buildRows(t, AS_OF).find((r) => r.kind === "unassigned")!;
		expect(intensityOn(u, "2026-08-01", t)).toBeNull();
	});
});

// ─── cell task matching ────────────────────────────────────────

describe("cellTasks", () => {
	it("routes a task to its project row", () => {
		const t = task({ owner: proj("Alpha") });
		const s = snap([project({ name: "Alpha" })], [], [t]);
		const projRow = buildRows(s, AS_OF)[0]!;
		expect(cellTasks(projRow, s.days[0]!.tasks, s)).toEqual([t]);
	});

	it("domain row holds direct tasks; child project rows hold project tasks", () => {
		const child = task({ owner: proj("Alpha") });
		const direct = task({ owner: dom("Health") });
		const s = snap(
			[project({ name: "Alpha", domain: "d-health" })],
			[domain()],
			[child, direct],
		);
		const rows = buildRows(s, AS_OF);
		const domRow = rows.find((r) => r.kind === "domain")!;
		const projRow = rows.find((r) => r.kind === "project")!;
		expect(cellTasks(domRow, s.days[0]!.tasks, s)).toEqual([direct]);
		expect(cellTasks(projRow, s.days[0]!.tasks, s)).toEqual([child]);
	});

	it("matches by canonical name so an aliased tag lands in the right row", () => {
		const t = task({ owner: proj("OldAlpha") });
		const s = snap([project({ name: "Alpha", aliases: ["OldAlpha"] })], [], [t]);
		const projRow = buildRows(s, AS_OF)[0]!;
		expect(cellTasks(projRow, s.days[0]!.tasks, s)).toEqual([t]);
	});
});

describe("rowAssociation", () => {
	it("gives the create-in-cell association per row kind", () => {
		const s = snap(
			[project({ name: "Alpha", domain: "d-health" })],
			[domain()],
			[task({})],
		);
		const rows = buildRows(s, AS_OF);
		const byKind = Object.fromEntries(
			rows.map((r) => [r.kind, rowAssociation(r)]),
		);
		expect(byKind["project"]).toEqual({ kind: "project", id: "Alpha" });
		expect(byKind["domain"]).toEqual({ kind: "domain", id: "Health" });
		expect(byKind["unassigned"]).toBeUndefined();
	});
});

// ─── rollup (#11) ──────────────────────────────────────────────

describe("rollup: a project rendered on its domain's row", () => {
	// Life holds three projects: two rolled up (Laundry, Groceries) and one that
	// keeps its own row (Move house). Inactive history keeps visibility explicit.
	const life = domain({ id: "d-life", name: "Life", order: 1 });
	const groceries = project({ id: "p-g", name: "Groceries", domain: "d-life", rollup: true });
	const laundry = project({ id: "p-l", name: "Laundry", domain: "d-life", rollup: true });
	const moving = project({ id: "p-m", name: "Move house", domain: "d-life" });

	it("rolled-up projects contribute no row; the others keep theirs", () => {
		const s = snap([groceries, laundry, moving], [life], []);
		expect(entityRows(s).map((r) => [r.kind, r.name])).toEqual([
			["domain", "Life"],
			["project", "Move house"],
		]);
	});

	it("routes rolled-up tasks to the domain row, and the rest to their own rows", () => {
		const g = task({ owner: proj("Groceries") });
		const m = task({ owner: proj("Move house") });
		const s = snap([groceries, laundry, moving], [life], [g, m]);
		const rows = buildRows(s, AS_OF);
		const lifeRow = rows.find((r) => r.kind === "domain")!;
		const moveRow = rows.find((r) => r.name === "Move house")!;
		expect(cellTasks(lifeRow, s.days[0]!.tasks, s)).toEqual([g]);
		expect(cellTasks(moveRow, s.days[0]!.tasks, s)).toEqual([m]);
		expect(ownerRowKey(proj("Groceries"), s)).toBe("domain:Life");
		expect(ownerRowKey(proj("Move house"), s)).toBe("project:Move house");
	});

	it("a rolled-up project with no domain ignores the flag and keeps its row", () => {
		const solo = project({ name: "Solo", rollup: true });
		const t = task({ owner: proj("Solo") });
		const s = snap([solo], [life], [t]);
		const rows = buildRows(s, AS_OF);
		const soloRow = rows.find((r) => r.name === "Solo")!;
		expect(soloRow.kind).toBe("project");
		expect(cellTasks(soloRow, s.days[0]!.tasks, s)).toEqual([t]);
	});

	it("shows a domain whose only activity in the window is a rolled-up project's task", () => {
		// Life and Groceries were both inactive across the window; only a task
		// tagged to Groceries keeps Life on screen.
		const quiet = [{ date: "2026-07-01", status: "inactive" as const }];
		const d = domain({ id: "d-life", name: "Life", history: quiet });
		const p = project({ name: "Groceries", domain: "d-life", rollup: true, history: quiet });
		const t = task({ owner: proj("Groceries") });

		const without = snap([p], [d], []);
		expect(entityRows(without)).toHaveLength(0);

		const s = snap([p], [d], [t]);
		const rows = entityRows(s);
		expect(rows.map((r) => [r.kind, r.name])).toEqual([["domain", "Life"]]);
		expect(cellTasks(rows[0]!, s.days[0]!.tasks, s)).toEqual([t]);
	});

	it("shows a domain whose rolled-up project is active in the window", () => {
		const quiet = [{ date: "2026-07-01", status: "inactive" as const }];
		const d = domain({ id: "d-life", name: "Life", history: quiet });
		const p = project({ name: "Groceries", domain: "d-life", rollup: true });
		expect(entityRows(snap([p], [d], [])).map((r) => r.name)).toEqual(["Life"]);
	});

	it("puts the domain's own tasks first, then one group per project, by name", () => {
		const own1 = task({ owner: dom("Life") });
		const l1 = task({ owner: proj("Laundry") });
		const g1 = task({ owner: proj("Groceries") });
		const own2 = task({ owner: dom("Life") });
		const g2 = task({ owner: proj("Groceries") });
		const m = task({ owner: proj("Move house") });
		const s = snap([groceries, laundry, moving], [life], [own1, l1, g1, own2, g2, m]);
		const lifeRow = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;

		const { own, groups } = cellGroups(lifeRow, s.days[0]!.tasks, s);
		expect(own).toEqual([own1, own2]);
		expect(groups).toEqual([
			{ name: "Groceries", tasks: [g1, g2] },
			{ name: "Laundry", tasks: [l1] },
		]);
		// The flat list keeps the same display order.
		expect(cellTasks(lifeRow, s.days[0]!.tasks, s)).toEqual([own1, own2, g1, g2, l1]);
	});

	it("still gives a single group its header (a group, not the domain's own tasks)", () => {
		const g = task({ owner: proj("Groceries") });
		const s = snap([groceries, moving], [life], [g]);
		const lifeRow = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		expect(cellGroups(lifeRow, s.days[0]!.tasks, s)).toEqual({
			own: [],
			groups: [{ name: "Groceries", tasks: [g] }],
		});
	});

	it("groups an alias-tagged task under the project's canonical name", () => {
		const p = project({ name: "Groceries", aliases: ["Shopping"], domain: "d-life", rollup: true });
		const t = task({ owner: proj("Shopping") });
		const s = snap([p], [life], [t]);
		const lifeRow = buildRows(s, AS_OF)[0]!;
		expect(cellGroups(lifeRow, s.days[0]!.tasks, s).groups).toEqual([
			{ name: "Groceries", tasks: [t] },
		]);
	});

	it("non-domain rows never have groups", () => {
		const t = task({ owner: proj("Move house") });
		const s = snap([moving], [life], [t]);
		const row = buildRows(s, AS_OF).find((r) => r.name === "Move house")!;
		expect(cellGroups(row, s.days[0]!.tasks, s)).toEqual({ own: [t], groups: [] });
	});

	it("dims a domain row's cells by the domain's own status", () => {
		const d = domain({
			id: "d-life",
			name: "Life",
			history: [
				{ date: "2026-07-01", status: "active" },
				{ date: "2026-08-02", status: "inactive" },
			],
		});
		const s = snap([groceries], [d], [], ["2026-08-01", "2026-08-02"]);
		const row = buildRows(s, AS_OF)[0]!;
		expect(dayStatus(row, "2026-08-01", s)).toBe("active");
		expect(dayStatus(row, "2026-08-02", s)).toBe("inactive");
	});

	it("lists a domain's rolled-up projects by name", () => {
		const s = snap([moving, laundry, groceries], [life], []);
		expect(rolledUpProjects(life, s).map((p) => p.name)).toEqual(["Groceries", "Laundry"]);
	});
});

describe("dropAssociation", () => {
	const life = domain({ id: "d-life", name: "Life" });
	const groceries = project({ name: "Groceries", domain: "d-life", rollup: true });
	const moving = project({ name: "Move house", domain: "d-life" });
	const s = snap([groceries, moving], [life], [task({})]);
	const rows = buildRows(s, AS_OF);
	const lifeRow = rows.find((r) => r.kind === "domain")!;
	const moveRow = rows.find((r) => r.name === "Move house")!;
	const unassigned = rows.find((r) => r.kind === "unassigned")!;

	it("keeps a rolled-up task's project when it stays on its domain row", () => {
		expect(dropAssociation(lifeRow, proj("Groceries"), s)).toEqual({
			assoc: proj("Groceries"),
			sameRow: true,
		});
	});

	it("assigns the domain when a task from another row lands on a rolled-up domain row", () => {
		expect(dropAssociation(lifeRow, proj("Move house"), s)).toEqual({
			assoc: dom("Life"),
			sameRow: false,
		});
	});

	it("re-files a rolled-up task dragged out to another row", () => {
		expect(dropAssociation(moveRow, proj("Groceries"), s)).toEqual({
			assoc: proj("Move house"),
			sameRow: false,
		});
		expect(dropAssociation(unassigned, proj("Groceries"), s)).toEqual({
			assoc: null,
			sameRow: false,
		});
	});

	it("is undefined with no target row", () => {
		expect(dropAssociation(undefined, proj("Groceries"), s)).toBeUndefined();
	});
});

describe("gridDropLine: where a Grid drag draws its drop line (#71)", () => {
	const TUE = "2026-11-03";
	const WED = "2026-11-04";
	// A task in the block on line 5 of Tuesday's note.
	const from = { date: TUE, group: 5, duplicate: false };

	it("lines a block group on another day", () => {
		expect(gridDropLine(from, { kind: "group", date: WED, group: 9, sameRow: true })).toBe(9);
	});

	it("lines another block, or Unscheduled, on the task's own day", () => {
		expect(gridDropLine(from, { kind: "group", date: TUE, group: 12, sameRow: true })).toBe(12);
		expect(
			gridDropLine(from, { kind: "group", date: TUE, group: "unscheduled", sameRow: true }),
		).toBe("unscheduled");
	});

	it("draws nothing on the task's own group, where a drop changes nothing", () => {
		expect(gridDropLine(from, { kind: "group", date: TUE, group: 5, sameRow: true })).toBeUndefined();
	});

	it("lines its own group when the drop re-files it to another row, or copies it", () => {
		expect(gridDropLine(from, { kind: "group", date: TUE, group: 5, sameRow: false })).toBe(5);
		expect(
			gridDropLine({ ...from, duplicate: true }, { kind: "group", date: TUE, group: 5, sameRow: true }),
		).toBe(5);
	});

	it("lines the Unscheduled of a cell on another day, where a cell drop lands", () => {
		expect(gridDropLine(from, { kind: "cell", date: WED })).toBe("unscheduled");
	});

	it("lines a cell on its own day only for a copy: a move just re-files the task in its block", () => {
		expect(gridDropLine(from, { kind: "cell", date: TUE })).toBeUndefined();
		expect(gridDropLine({ ...from, duplicate: true }, { kind: "cell", date: TUE })).toBe("unscheduled");
	});

	it("isNoOpGroupDrop matches the group a Grid drop skips writing", () => {
		const own = { date: TUE, group: 5, sameRow: true };
		expect(isNoOpGroupDrop(from, own)).toBe(true);
		expect(isNoOpGroupDrop({ ...from, group: "unscheduled" }, { ...own, group: "unscheduled" })).toBe(true);
		expect(isNoOpGroupDrop(from, { ...own, date: WED })).toBe(false);
		expect(isNoOpGroupDrop(from, { ...own, group: "unscheduled" })).toBe(false);
	});
});

describe("blockDropAssociation", () => {
	const life = domain({ id: "d-life", name: "Life" });
	const groceries = project({ name: "Groceries", domain: "d-life" });
	const moving = project({ name: "Move house", domain: "d-life" });
	const s = snap([groceries, moving], [life], [task({})]);
	const rows = buildRows(s, AS_OF);
	const groceriesRow = rows.find((r) => r.name === "Groceries")!;
	const moveRow = rows.find((r) => r.name === "Move house")!;
	const unassigned = rows.find((r) => r.kind === "unassigned")!;

	it("keeps the block's own association when dropped back on the label row it was lifted from", () => {
		// A Move house block shown in the Groceries row for one of its tasks.
		expect(blockDropAssociation(groceriesRow, groceriesRow.key, proj("Move house"), s)).toEqual({
			assoc: proj("Move house"),
			sameRow: true,
		});
		expect(blockDropAssociation(groceriesRow, groceriesRow.key, undefined, s)).toEqual({
			assoc: null,
			sameRow: true,
		});
	});

	it("re-files a block dropped on another row, as a task drop does", () => {
		expect(blockDropAssociation(unassigned, groceriesRow.key, proj("Move house"), s)).toEqual({
			assoc: null,
			sameRow: false,
		});
		expect(blockDropAssociation(moveRow, groceriesRow.key, proj("Move house"), s)).toEqual({
			assoc: proj("Move house"),
			sameRow: true,
		});
	});

	it("falls back to dropAssociation without a source row", () => {
		expect(blockDropAssociation(groceriesRow, undefined, proj("Move house"), s)).toEqual({
			assoc: proj("Groceries"),
			sameRow: false,
		});
		expect(blockDropAssociation(undefined, groceriesRow.key, proj("Move house"), s)).toBeUndefined();
	});
});

describe("dayStatus: a domain bounds its projects", () => {
	it("an active project row is inactive on the days its domain is inactive", () => {
		const d = domain({
			history: [
				{ date: "2026-07-01", status: "active" },
				{ date: "2026-08-02", status: "inactive" },
			],
		});
		const p = project({ name: "Alpha", domain: "d-health" });
		const s = snap([p], [d], [], ["2026-08-01", "2026-08-02"]);
		const row = buildRows(s, AS_OF).find((r) => r.name === "Alpha")!;
		expect(dayStatus(row, "2026-08-01", s)).toBe("active");
		expect(dayStatus(row, "2026-08-02", s)).toBe("inactive");
	});

	it("leaves a domain-less project on its own status", () => {
		const d = domain({ history: [{ date: "2026-07-01", status: "inactive" }] });
		const p = project({ name: "Solo" });
		const s = snap([p], [d], []);
		const row = buildRows(s, AS_OF).find((r) => r.name === "Solo")!;
		expect(dayStatus(row, "2026-08-01", s)).toBe("active");
	});
});

describe("domain row label names its rolled-up projects", () => {
	it("lists live rolled-up projects by name, leaving out archived ones", () => {
		const life = domain({ id: "d-life", name: "Life" });
		const s = snap(
			[
				project({ name: "Laundry", domain: "d-life", rollup: true }),
				project({ name: "Groceries", domain: "d-life", rollup: true }),
				project({ name: "Old", domain: "d-life", rollup: true, archived: true }),
				project({ name: "Move house", domain: "d-life" }),
			],
			[life],
			[],
		);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		expect(row.kind === "domain" && row.info.rolledUp).toEqual(["Groceries", "Laundry"]);
	});

	it("omits the list when nothing is rolled up", () => {
		const s = snap([project({ name: "Alpha", domain: "d-health" })], [domain()], []);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		expect(row.kind === "domain" && row.info.rolledUp).toBeUndefined();
	});
});

// ─── block groups ──────────────────────────────────────────────

describe("blockGroups", () => {
	const path = "2026-08-01.md";
	const deepWork = {
		source: { path, line: 10 },
		title: "Deep work",
		assoc: dom("Health"),
		tasks: [],
		scheduled: true,
		time: { start: 600, end: 720 },
	};
	const gym = {
		source: { path, line: 4 },
		title: "Gym",
		assoc: dom("Health"),
		tasks: [],
		scheduled: true,
		time: { start: 420, end: 480 },
	};
	const inbox = {
		source: { path, line: 20 },
		title: "Unscheduled",
		tasks: [],
		scheduled: false,
	};

	it("orders groups by start time with Unscheduled last", () => {
		const tasks = [
			task({ text: "Draft", block: deepWork, owner: dom("Health"), scheduled: true }),
			task({ text: "Edit", block: deepWork, owner: dom("Health"), scheduled: true }),
			// A task read from a legacy checkbox block line shares the block's line.
			task({ source: gym.source, text: "Gym", block: gym, owner: dom("Health"), scheduled: true }),
			task({ text: "Stretch", block: gym, owner: dom("Health"), scheduled: true }),
			task({ text: "Book physio", block: inbox, owner: dom("Health") }),
		];
		const s = snap([], [domain()], tasks);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		const groups = blockGroups(row, tasks, s);
		expect(groups.map((g) => g.block.title)).toEqual(["Gym", "Deep work", "Unscheduled"]);
		expect(groups[0]!.tasks.map((t) => t.text)).toEqual(["Gym", "Stretch"]);
		expect(groups[1]!.tasks.map((t) => t.text)).toEqual(["Draft", "Edit"]);
		expect(groups[2]!.tasks.map((t) => t.text)).toEqual(["Book physio"]);
	});

	it("shows a block in every row it has tasks in", () => {
		const school = domain({ id: "d-school", name: "School" });
		const syde = project({ id: "p-syde", name: "SYDE 223", domain: "d-school" });
		const lecture = { ...gym, title: "Lecture", assoc: dom("School") };
		const tasks = [
			task({ text: "Take notes", block: lecture, owner: dom("School"), scheduled: true }),
			task({ text: "Problem set", block: lecture, assoc: proj("SYDE 223"), owner: proj("SYDE 223"), scheduled: true }),
		];
		const s = snap([syde], [school], tasks);
		const rows = buildRows(s, AS_OF);
		const schoolRow = rows.find((r) => r.name === "School")!;
		const sydeRow = rows.find((r) => r.name === "SYDE 223")!;

		const inSchool = blockGroups(schoolRow, tasks, s);
		expect(inSchool).toHaveLength(1);
		expect(inSchool[0]!.tasks.map((t) => t.text)).toEqual(["Take notes"]);

		const inSyde = blockGroups(sydeRow, tasks, s);
		expect(inSyde).toHaveLength(1);
		expect(inSyde[0]!.key).toBe(inSchool[0]!.key);
		expect(inSyde[0]!.tasks.map((t) => t.text)).toEqual(["Problem set"]);
	});

	it("shows a timed block in its own row even with no tasks, but not an empty inbox", () => {
		const rehearsal = { ...deepWork, source: { path, line: 30 }, title: "Rehearsal", time: { start: 1140, end: 1260 } };
		const s = snap([], [domain()], []);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		const groups = blockGroups(row, [], s, [rehearsal, inbox]);
		expect(groups.map((g) => g.block.title)).toEqual(["Rehearsal"]);
		expect(groups[0]!.tasks).toEqual([]);
	});

	it("shows a block in its own row when all its tasks are in other rows", () => {
		const school = domain({ id: "d-school", name: "School" });
		const syde = project({ id: "p-syde", name: "SYDE 223", domain: "d-school" });
		const lecture = { ...deepWork, title: "Lecture", assoc: dom("School") };
		const tasks = [
			task({ text: "Problem set", block: lecture, assoc: proj("SYDE 223"), owner: proj("SYDE 223"), scheduled: true }),
		];
		const s = snap([syde], [school], tasks);
		const rows = buildRows(s, AS_OF);
		const inSchool = blockGroups(rows.find((r) => r.name === "School")!, tasks, s, [lecture]);
		const inSyde = blockGroups(rows.find((r) => r.name === "SYDE 223")!, tasks, s, [lecture]);
		expect(inSchool.map((g) => [g.block.title, g.tasks.length])).toEqual([["Lecture", 0]]);
		expect(inSyde.map((g) => [g.block.title, g.tasks.length])).toEqual([["Lecture", 1]]);
	});

	it("puts a timed block with no association on the Unassigned row", () => {
		const lunch = { ...deepWork, title: "Lunch" };
		delete (lunch as { assoc?: Association }).assoc;
		const s = snap([], [domain()], []);
		s.days[0]!.blocks = [lunch, inbox];
		const unassigned = buildRows(s, AS_OF).find((r) => r.kind === "unassigned");
		expect(unassigned).toBeDefined();
		expect(blockGroups(unassigned!, [], s, s.days[0]!.blocks).map((g) => g.block.title)).toEqual(["Lunch"]);
	});

	it("names a rolled-up task's project for the chip, and nothing else", () => {
		const groceries = project({ id: "p-groc", name: "Groceries", domain: "d-health", rollup: true });
		const own = task({ text: "Walk", owner: dom("Health") });
		const rolled = task({ text: "Buy oats", assoc: proj("Groceries"), owner: proj("Groceries") });
		const s = snap([groceries], [domain()], [own, rolled]);
		const row = buildRows(s, AS_OF).find((r) => r.kind === "domain")!;
		expect(rolledUpProjectOf(row, rolled, s)).toBe("Groceries");
		expect(rolledUpProjectOf(row, own, s)).toBeUndefined();
		// Grouped by block, the rolled-up task shares the domain's Unscheduled group.
		expect(blockGroups(row, [own, rolled], s)[0]!.tasks).toHaveLength(2);
	});
});
