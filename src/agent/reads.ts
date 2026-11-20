// What an agent reads of a Kairos vault, shaped for asking "what's on today",
// "is that project still on", "what's in the backlog for X". Everything is read
// through the plugin's own parser, so it is what Kairos itself would show, and
// every line an agent may later pass back to a write (a task, a backlog entry,
// a block's start) is given in exactly the form the write expects.
//
// Reads only touch the files they need: a day is one note, the projects are one
// small folder each, so these are cheap enough to call before every write.

import * as fs from "node:fs";
import * as nodePath from "node:path";
import type { Association, Block, Domain, Project, TaskStatus } from "../types";
import { parseSchedule } from "../parser";
import { parseBacklog, serializeEntry } from "../backlog";
import { effectiveRecord, projectStatusOn } from "../projectFile";
import { serializeTask } from "../serializer";
import { leftovers } from "../carry";
import { Refusal, isRealDate, tagOf, type EntityKind } from "./agentWrites";
import { dailyNotePath, entityFile, read, scan, sha256, shiftDate, vaultPaths, type Paths } from "./vault";

const STATUS_NAMES: Record<TaskStatus, string> = { " ": "open", "/": "going", x: "done", "-": "cancelled" };

/** Today in the computer's own time zone, as Kairos counts days. */
export function localToday(now: Date = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** "today", "tomorrow", "yesterday", or a YYYY-MM-DD date, as a date. */
export function resolveDate(s: string | undefined, today = localToday()): string {
	const v = (s ?? "today").trim().toLowerCase();
	if (v === "today") return today;
	if (v === "tomorrow") return shiftDate(today, 1);
	if (v === "yesterday") return shiftDate(today, -1);
	if (!isRealDate(v)) throw new Refusal(`date must be YYYY-MM-DD, today, tomorrow or yesterday, not ${JSON.stringify(s)}`);
	return v;
}

function tag(a: Association | undefined): string | null {
	return a ? tagOf(a) : null;
}

function clock(m: number): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(Math.floor(m / 60))}:${p(m % 60)}`;
}

/** The handle writes take for a block: its start time, or Unscheduled. */
function blockRef(b: Block): string {
	return b.time ? clock(b.time.start) : b.title;
}

function shapeBlock(b: Block) {
	return {
		block: blockRef(b),
		time: b.time ? `${clock(b.time.start)}-${clock(b.time.end)}` : null,
		minutes: b.time ? b.time.end - b.time.start : null,
		title: b.title,
		tag: tag(b.assoc),
		...(b.metadata ? { metadata: b.metadata } : {}),
		tasks: b.tasks.map((t) => ({
			// The line exactly as a write names it: text, then its own tag if it has one.
			line: serializeTask({ ...t, status: " ", metadata: undefined }).slice(4),
			text: t.text,
			status: STATUS_NAMES[t.status],
			tag: tag(t.assoc ?? b.assoc),
			...(t.assoc ? {} : b.assoc ? { inherited: true } : {}),
			...(t.metadata ? { note: t.metadata } : {}),
		})),
		...(b.notes?.length ? { notes: b.notes.map((n) => n.text) } : {}),
	};
}

export interface DayView {
	date: string;
	path: string;
	exists: boolean;
	sha256?: string;
	blocks: ReturnType<typeof shapeBlock>[];
	counts: { open: number; going: number; done: number; cancelled: number; scheduledMinutes: number };
}

export function readDay(vault: string, date: string, paths: Paths = vaultPaths(vault)): DayView {
	const rel = dailyNotePath(vault, date);
	const abs = nodePath.join(vault, rel);
	if (!fs.existsSync(abs)) return { date, path: rel, exists: false, blocks: [], counts: { open: 0, going: 0, done: 0, cancelled: 0, scheduledMinutes: 0 } };
	const content = read(vault, rel);
	const blocks = parseSchedule(content, rel, paths.scheduleHeading);
	const counts = { open: 0, going: 0, done: 0, cancelled: 0, scheduledMinutes: 0 };
	for (const b of blocks) {
		if (b.time) counts.scheduledMinutes += b.time.end - b.time.start;
		for (const t of b.tasks) counts[STATUS_NAMES[t.status] as "open"]++;
	}
	return { date, path: rel, exists: true, sha256: sha256(content), blocks: blocks.map(shapeBlock), counts };
}

/**
 * What the most recent earlier day with a note left open or going that this
 * day doesn't already have: the "Left from <day>" list Kairos offers to carry.
 */
export function leftFrom(vault: string, date: string, paths: Paths = vaultPaths(vault)): { date: string; tasks: { line: string; status: string; block: string }[] } | null {
	const here = nodePath.join(vault, dailyNotePath(vault, date));
	const toBlocks = fs.existsSync(here) ? parseSchedule(read(vault, dailyNotePath(vault, date)), dailyNotePath(vault, date), paths.scheduleHeading) : [];
	for (let i = 1; i <= 14; i++) {
		const d = shiftDate(date, -i);
		const rel = dailyNotePath(vault, d);
		if (!fs.existsSync(nodePath.join(vault, rel))) continue;
		const from = parseSchedule(read(vault, rel), rel, paths.scheduleHeading);
		const left = leftovers(from, toBlocks);
		return {
			date: d,
			tasks: left.map(({ owner, task }) => ({
				line: serializeTask({ ...task, status: " ", metadata: undefined }).slice(4),
				status: STATUS_NAMES[task.status],
				block: blockRef(owner),
			})),
		};
	}
	return null;
}

export function readDays(vault: string, from: string, to: string): DayView[] {
	if (to < from) throw new Refusal("to is before from");
	const paths = vaultPaths(vault);
	const out: DayView[] = [];
	for (let d = from, n = 0; d <= to; d = shiftDate(d, 1), n++) {
		if (n >= 31) throw new Refusal("read at most 31 days at a time");
		out.push(readDay(vault, d, paths));
	}
	return out;
}

/** Tasks across days whose text contains `text` (any case), newest day first. */
export function findTasks(vault: string, req: { text: string; from: string; to: string; status?: string }) {
	const needle = req.text.trim().toLowerCase();
	if (needle === "") throw new Refusal("give some text to look for");
	const hits: { date: string; block: string; blockTitle: string; line: string; status: string; tag: string | null }[] = [];
	for (const day of readDays(vault, req.from, req.to).reverse()) {
		for (const b of day.blocks) {
			for (const t of b.tasks) {
				if (!t.text.toLowerCase().includes(needle)) continue;
				if (req.status && t.status !== req.status) continue;
				hits.push({ date: day.date, block: b.block, blockTitle: b.title, line: t.line, status: t.status, tag: t.tag });
			}
		}
	}
	return hits;
}

function shapeEntity(e: Project | Domain, kind: EntityKind, domains: Map<string, Domain>, today: string) {
	const rec = effectiveRecord(e.history, today);
	const domain = kind === "project" ? (e as Project).domain : undefined;
	const effective = kind === "project" ? projectStatusOn(e, domain ? domains.get(domain) : undefined, today) : rec.status;
	const latest = e.history[e.history.length - 1];
	return {
		name: e.name,
		kind,
		status: rec.status,
		...(effective !== rec.status ? { effectiveStatus: effective, becauseOfDomain: domain } : {}),
		intensity: rec.intensity,
		intention: rec.note || null,
		since: rec.since,
		...(rec.until ? { until: rec.until } : {}),
		...(latest && latest.date > today ? { scheduled: latest } : {}),
		...(domain ? { domain } : {}),
		...(e.aliases.length ? { aliases: e.aliases } : {}),
		...(e.description ? { description: e.description } : {}),
	};
}

export function listProjects(vault: string, req: { status?: string; kind?: "project" | "domain" | "all"; today?: string }) {
	const today = req.today ?? localToday();
	const known = scan(vault, vaultPaths(vault));
	const want = req.status ?? "active";
	const all = [
		...(req.kind === "domain" ? [] : [...known.projects.values()].map((p) => shapeEntity(p, "project", known.domains, today))),
		...(req.kind === "project" || req.kind === undefined ? [] : [...known.domains.values()].map((d) => shapeEntity(d, "domain", known.domains, today))),
	];
	return all
		.filter((e) => want === "all" || (e.effectiveStatus ?? e.status) === want)
		.sort((a, b) => (b.intensity ?? -1) - (a.intensity ?? -1) || a.name.localeCompare(b.name));
}

/** One project or domain: its current state, its whole status history, and its notes' sections. */
export function readProject(vault: string, req: { name: string; kind?: EntityKind; body?: boolean; today?: string }) {
	const paths = vaultPaths(vault);
	const kind = req.kind ?? "project";
	const known = scan(vault, paths);
	const map = (kind === "project" ? known.projects : known.domains) as Map<string, Project | Domain>;
	let entity = map.get(req.name);
	if (!entity) {
		const lower = req.name.toLowerCase();
		const hits = [...map.values()].filter((e) => e.name.toLowerCase() === lower || e.aliases.some((a) => a.toLowerCase() === lower));
		if (hits.length !== 1) {
			throw new Refusal(`no Kairos ${kind} is named ${JSON.stringify(req.name)}${hits.length ? ` exactly (${hits.map((h) => h.name).join(", ")} match by alias)` : ""}`);
		}
		entity = hits[0]!;
	}
	const rel = entityFile(vault, kind === "project" ? paths.projectsFolder : paths.domainsFolder, kind, entity.name);
	const content = read(vault, rel);
	const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/, "");
	return {
		...shapeEntity(entity, kind, known.domains, req.today ?? localToday()),
		path: rel,
		sha256: sha256(content),
		history: entity.history,
		sections: body.split("\n").filter((l) => /^#{2,3}\s/.test(l)).map((l) => l.trim()),
		...(req.body ? { body } : {}),
	};
}

export function readBacklog(vault: string, req: { tag?: string; text?: string; today?: string }) {
	const paths = vaultPaths(vault);
	const today = req.today ?? localToday();
	let content: string;
	try {
		content = read(vault, paths.backlogPath);
	} catch {
		throw new Refusal(`no backlog file at ${paths.backlogPath}`);
	}
	const wantTag = req.tag?.replace(/^\[|\]$/g, "").toLowerCase();
	const needle = req.text?.trim().toLowerCase();
	const entries = parseBacklog(content, paths.backlogPath)
		.map((e, i) => ({
			position: i + 1,
			line: serializeEntry(e),
			text: e.text,
			tag: tag(e.assoc),
			...(e.resurface ? { resurface: e.resurface, due: e.resurface <= today } : {}),
		}))
		.filter((e) => (!wantTag || e.tag?.toLowerCase() === wantTag) && (!needle || e.text.toLowerCase().includes(needle)));
	return { path: paths.backlogPath, sha256: sha256(content), entries };
}
