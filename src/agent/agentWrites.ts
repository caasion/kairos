// The writes an agent (a Claude Code session, a filing script) may make to the
// Kairos files, and the check it runs first.
//
// Everything here goes through the same pure modules the plugin uses —
// projectFile.ts for the frontmatter, backlog.ts for the backlog — so an agent
// writes exactly what the plugin would, and nothing a second YAML dialect
// invented. On top of the plugin's own invariants an agent gets one more rule:
// when a change is uncertain, it is refused rather than guessed at. Concretely,
// a write is refused when
//   • writing it would change anything besides the one change asked for: a
//     frontmatter value or key, a status entry the plugin would normalise, a
//     line of the body. (Layout alone may change — the plugin's YAML writer
//     wraps long strings at 80 columns, and its own next edit would do the same
//     — and the result says so in `reformatted`.)
//   • it would rewrite history (a record on or before the latest one);
//   • it adds nothing (the same record as the latest, a backlog line already there);
//   • the result doesn't read back through the plugin's parser as what was meant.
//
// Pure and vault-free, like the modules it wraps: text in, text out. The Node
// wrapper that reads and writes files is cli.ts.

import type { Association, BacklogEntry, Block, Domain, LifecycleState, Project, StatusRecord, TaskStatus, TimeRange } from "../types";
import {
	INTENSITY_MAX,
	extractFrontmatter,
	isFixable,
	needsNormalizing,
	parseDomain,
	parseProject,
	appendStatus,
	editStatusRecord,
	removeStatusRecord,
	renameGuard,
	setDescription,
	setDomain,
	setRollup,
	replaceFrontmatter,
	serializeDomainFrontmatter,
	serializeProjectFrontmatter,
} from "../projectFile";
import { parse as parseYaml } from "yaml";
import { parseBacklog, parseEntry, serializeEntry } from "../backlog";
import { resolveAssociation } from "../association";
import { formatTimeRange, parseSchedule, parseStartClock, parseTimeRangeText, stripMetadata } from "../parser";
import { serialize, serializeTask } from "../serializer";
import { sectionBounds, spliceSection } from "../section";
import { addTaskToBlock, addTaskToUnscheduled, retimeBlock, setTaskStatus } from "../writer";

/** A change an agent asked for that Kairos won't make. The message says why. */
export class Refusal extends Error {}

export function refuse(message: string): never {
	throw new Refusal(message);
}

export type EntityKind = "project" | "domain";

/** A change ready to write: the file as it is and as it will be. */
export interface Change {
	path: string;
	summary: string;
	before: string;
	after: string;
	/** Whether lines besides the change were re-laid-out (never changed in content). */
	reformatted: boolean;
}

const LIFECYCLE: readonly LifecycleState[] = ["active", "inactive", "archived"];

/** A real calendar date in `YYYY-MM-DD`, not just the shape of one. */
export function isRealDate(s: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** JSON with sorted keys, so two values compare by content rather than key order. */
export function canonical(v: unknown): string {
	return JSON.stringify(v, (_k, value: unknown) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
				Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
					a < b ? -1 : a > b ? 1 : 0,
				),
			)
			: value,
	);
}

// ─── projects and domains ─────────────────────────────────────

export function parseEntity(content: string, path: string, kind: EntityKind): Project | Domain | null {
	return kind === "project" ? parseProject(content, path) : parseDomain(content, path);
}

function serializeEntity(entity: Project | Domain, kind: EntityKind): string {
	return kind === "project"
		? serializeProjectFrontmatter(entity)
		: serializeDomainFrontmatter(entity as Domain);
}

/** The file as the plugin would write it back with nothing changed. */
function rewritten(content: string, entity: Project | Domain, kind: EntityKind): string {
	return replaceFrontmatter(content, serializeEntity(entity, kind));
}

/**
 * Whether Kairos writing this entity back unchanged leaves the file exactly as
 * it is, byte for byte.
 */
export function isCanonical(content: string, entity: Project | Domain, kind: EntityKind): boolean {
	return rewritten(content, entity, kind) === content;
}

/** Everything after the frontmatter's closing `---` line. */
export function bodyOf(content: string): string {
	const m = /^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/.exec(content);
	return m ? content.slice(m[0].length) : content;
}

/**
 * Whether Kairos writing this entity back unchanged keeps every frontmatter
 * value and the whole body, whatever it does to the layout. When it doesn't, any
 * edit would also change something nobody asked about (a key the plugin doesn't
 * emit dropped, a flat status normalised), so an agent's write is refused there.
 */
export function keepsContent(content: string, entity: Project | Domain, kind: EntityKind): boolean {
	const out = rewritten(content, entity, kind);
	const yamlOf = (c: string) => canonical(parseYaml(extractFrontmatter(c) ?? "") as unknown);
	return bodyOf(out) === bodyOf(content) && yamlOf(out) === yamlOf(content);
}

export interface StatusRequest {
	date: string;
	status: string;
	intensity?: number;
	note?: string;
	why?: string;
}

/** One line of free text from the user: trimmed, never multi-line. */
function oneLine(field: string, v: string | undefined): string | undefined {
	if (v === undefined) return undefined;
	if (/[\r\n]/.test(v)) refuse(`${field} must be one line`);
	const t = v.trim();
	return t === "" ? undefined : t;
}

/**
 * Append a status record to a project or domain file. History is only added
 * to: the new record must be dated after the latest one, since a record on the
 * same day would replace it and an earlier one rewrites the past.
 */
export function addStatus(
	content: string,
	path: string,
	kind: EntityKind,
	req: StatusRequest,
): Change {
	const entity = parseEntity(content, path, kind);
	if (!entity) refuse(`${path} is not a Kairos ${kind} file (no kairos/${kind} tag, or its frontmatter doesn't parse)`);

	if (!isRealDate(req.date)) refuse(`date must be a real YYYY-MM-DD date, not ${JSON.stringify(req.date)}`);
	const status = req.status as LifecycleState;
	if (!LIFECYCLE.includes(status)) refuse(`status must be one of ${LIFECYCLE.join(", ")}, not ${JSON.stringify(req.status)}`);
	if (kind === "domain" && status === "archived") refuse("domains are never archived");
	const intensity = req.intensity;
	if (intensity !== undefined && !(Number.isInteger(intensity) && intensity >= 0 && intensity <= INTENSITY_MAX)) {
		refuse(`intensity must be a whole number from 0 to ${INTENSITY_MAX}, not ${JSON.stringify(intensity)}`);
	}
	const note = oneLine("note", req.note);
	const why = oneLine("why", req.why);

	if (needsNormalizing(entity)) {
		const keys = (entity.anomalies ?? []).filter(isFixable).map((a) => a.key);
		refuse(`${path} has status entries Kairos would rewrite (${keys.join(", ")}); open it in Obsidian with Kairos on so it normalises them, then try again`);
	}
	if (!keepsContent(content, entity, kind)) {
		refuse(`writing ${path} the way Kairos does would also change something besides this record; run check and fix it first`);
	}
	const latest = entity.history.at(-1);
	if (latest && req.date <= latest.date) {
		refuse(latest.date === req.date
			? `${entity.name} already has a record on ${req.date}; history is only added to`
			: `${req.date} is before the latest record (${latest.date}); history is only added to`);
	}

	const next = appendStatus(entity, req.date, status, note, why, intensity);
	if (next.history.length === entity.history.length) {
		refuse(`${entity.name}'s latest record already says exactly this; nothing to add`);
	}
	const after = rewritten(content, next, kind);

	// Read it back the way the plugin will, and refuse anything that doesn't come
	// back as what was meant or that the plugin would rewrite on its next edit.
	const reread = parseEntity(after, path, kind);
	if (!reread || canonical(reread) !== canonical(next) || !isCanonical(after, reread, kind)) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}

	const parts = [
		...(intensity !== undefined ? [`intensity ${intensity}`] : []),
		...(note ? [`note ${JSON.stringify(note)}`] : []),
		...(why ? [`why ${JSON.stringify(why)}`] : []),
	];
	return {
		path,
		summary: `${entity.name}: ${status} from ${req.date}${parts.length ? ", " + parts.join(", ") : ""}`,
		before: content,
		after,
		reformatted: !isCanonical(content, entity, kind),
	};
}

// ─── backlog ──────────────────────────────────────────────────

/** The parts of an entry that a write owns; its line number is re-derived. */
function entryShape(e: BacklogEntry): unknown {
	return { text: e.text, assoc: e.assoc, resurface: e.resurface };
}

export function sameEntries(a: BacklogEntry[], b: BacklogEntry[]): boolean {
	return canonical(a.map(entryShape)) === canonical(b.map(entryShape));
}

export function looseKey(s: string): string {
	return s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** A backlog line as an agent passes it: one line, with or without the `- `. */
export function requestedLine(line: string): string {
	if (/[\r\n]/.test(line)) refuse("a backlog line must be one line");
	return line.trim().replace(/^[-*+]\s+/, "");
}

export interface Known {
	projects: Map<string, Project>;
	domains: Map<string, Domain>;
}

/**
 * Add one entry to the end of the backlog. The line must already be in the form
 * Kairos writes (`text [Assoc] 📅 YYYY-MM-DD`, both tokens optional), any tag
 * must name a project or domain that exists, and the entry can't already be
 * there. The new line is spliced onto the end, so nothing else in the file moves.
 */
export function addBacklogLine(content: string, path: string, line: string, known: Known): Change {
	const body = requestedLine(line);
	if (/^\[.\]\s/.test(body)) refuse("backlog entries are not tasks: no checkbox");
	const entry = parseEntry(body, { path, line: 0 });
	if (entry.text === "") refuse("a backlog line needs some text");
	const written = serializeEntry(entry);
	if (written !== body) refuse(`Kairos would write this line as ${JSON.stringify(written)}; pass it in that form`);
	if (entry.resurface && !isRealDate(entry.resurface)) refuse(`resurface date ${entry.resurface} is not a real date`);
	if (entry.assoc && !resolveAssociation(entry.assoc, known.projects, known.domains).resolved) {
		const tag = entry.assoc.kind === "domain" ? `D:${entry.assoc.id}` : entry.assoc.id;
		refuse(`[${tag}] names no Kairos ${entry.assoc.kind} (by name or alias)`);
	}

	const entries = parseBacklog(content, path);
	if (entries.some((e) => looseKey(serializeEntry(e)) === looseKey(written))) {
		refuse(`already in the backlog: ${JSON.stringify(written)}`);
	}

	const trimmed = content.replace(/(\r?\n)+$/, "");
	const after = `${trimmed}${trimmed ? "\n" : ""}- ${written}\n`;
	if (!sameEntries(parseBacklog(after, path), [...entries, entry])) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}
	return { path, summary: `backlog + ${written}`, before: content, after, reformatted: false };
}

/** The entry body of a list line exactly as typed, after its `- ` marker. */
export function rawBody(line: string): string {
	return line.replace(/^[ \t]*[-*+]\s+/, "").trim();
}

/**
 * Remove the one backlog line whose text is exactly `line`. Zero matches or
 * more than one is a refusal: deleting the wrong intention is worse than
 * leaving one behind. Only that line is cut; the rest of the file is untouched.
 */
export function removeBacklogLine(content: string, path: string, line: string): Change {
	const body = requestedLine(line);
	const entries = parseBacklog(content, path);
	const lines = content.split("\n");
	const hits = entries.filter((e) => rawBody(lines[e.source.line] ?? "") === body);
	if (hits.length !== 1) refuse(`${hits.length} backlog lines match exactly: ${JSON.stringify(body)}`);
	const hit = hits[0]!;

	const after = lines.filter((_, i) => i !== hit.source.line).join("\n");
	if (!sameEntries(parseBacklog(after, path), entries.filter((e) => e !== hit))) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}
	return { path, summary: `backlog − ${body}`, before: content, after, reformatted: false };
}

// ─── check ────────────────────────────────────────────────────

/**
 * One thing worth knowing about a file. A `problem` is something the plugin
 * itself flags or can't read; a `warning` is something it reads fine but that
 * an agent's write would refuse, or that the plugin's next edit would change.
 */
export interface Finding {
	level: "problem" | "warning";
	path: string;
	kind: string;
	detail: string;
	line?: number;
}

/** What `check` reports about one project or domain file. */
export function checkEntityFile(content: string, path: string, kind: EntityKind): {
	entity: Project | Domain | null;
	findings: Finding[];
} {
	const entity = parseEntity(content, path, kind);
	if (!entity) {
		const fm = /^---\r?\n/.test(content);
		return {
			entity: null,
			findings: [fm && content.includes(`kairos/${kind}`)
				? { level: "problem", path, kind: "unreadable-frontmatter", detail: `tagged kairos/${kind} but its frontmatter doesn't parse, so Kairos ignores it` }
				: { level: "warning", path, kind: "not-kairos", detail: `in the ${kind}s folder but not tagged kairos/${kind}, so Kairos ignores it` }],
		};
	}
	const findings: Finding[] = [];
	for (const a of entity.anomalies ?? []) {
		findings.push({
			level: "problem",
			path,
			kind: `status-${a.kind}`,
			detail: isFixable(a)
				? `status entry ${a.key} is not in the form Kairos writes; the plugin rewrites it on its next load`
				: `status entry ${a.key} can't be read (${a.kind}); Kairos keeps it as written and ignores it`,
		});
	}
	if (!needsNormalizing(entity)) {
		if (!keepsContent(content, entity, kind)) {
			findings.push({ level: "warning", path, kind: "would-change", detail: "Kairos writing this file back would change more than its layout (a key it doesn't write, or the body); agent writes to it are refused" });
		} else if (!isCanonical(content, entity, kind)) {
			findings.push({ level: "warning", path, kind: "reformat", detail: "laid out differently from how Kairos writes it (wrapping or quoting); Kairos's next edit, or an agent's, re-lays it out without changing any value" });
		}
	}
	return { entity, findings };
}

/** What `check` reports about the backlog, given the projects and domains found. */
export function checkBacklogFile(content: string, path: string, known: Known): Finding[] {
	const findings: Finding[] = [];
	const lines = content.split("\n");
	const listed = new Set<number>();
	for (const e of parseBacklog(content, path)) {
		listed.add(e.source.line);
		const raw = lines[e.source.line] ?? "";
		const line = e.source.line + 1;
		const written = `- ${serializeEntry(e)}`;
		if (raw.replace(/\r$/, "") !== written) {
			findings.push({ level: "warning", path, line, kind: "backlog-reformat", detail: `Kairos's next backlog edit writes this line as ${JSON.stringify(written)}` });
		}
		if (e.assoc && !resolveAssociation(e.assoc, known.projects, known.domains).resolved) {
			const tag = e.assoc.kind === "domain" ? `D:${e.assoc.id}` : e.assoc.id;
			findings.push({ level: "warning", path, line, kind: "backlog-unknown-tag", detail: `[${tag}] names no Kairos ${e.assoc.kind}` });
		}
		if (e.resurface && !isRealDate(e.resurface)) {
			findings.push({ level: "warning", path, line, kind: "backlog-bad-date", detail: `resurface date ${e.resurface} is not a real date` });
		}
	}
	lines.forEach((raw, i) => {
		if (!listed.has(i) && raw.trim() !== "") {
			findings.push({ level: "warning", path, line: i + 1, kind: "backlog-not-a-list-item", detail: "not a list item; Kairos's next backlog edit drops it" });
		}
	});
	return findings;
}

/** A project whose `domain_id` names no domain. */
export function checkDomainLinks(known: Known): Finding[] {
	const ids = new Set([...known.domains.values()].map((d) => d.id));
	return [...known.projects.values()]
		.filter((p) => p.domain && !ids.has(p.domain))
		.map((p) => ({ level: "warning" as const, path: p.source.path, kind: "unknown-domain-id", detail: `domain_id ${p.domain} names no domain` }));
}

// ─── daily notes ──────────────────────────────────────────────
//
// A day's `Schedule` section holds blocks (time) and the tasks under them (what
// was done). Agents add tasks, never blocks or minutes, and never two live
// copies of one task: an open or half-done task is the one copy until it is
// finished or moved, which is what carry (carry.ts) relies on.

/** The statuses an agent writes: open, half-done (still going), done. */
export const AGENT_STATUSES: readonly TaskStatus[] = [" ", "/", "x"];

export function assocKey(a: Association | undefined): string {
	return a ? `${a.kind}:${a.id}` : "";
}

export function tagOf(a: Association): string {
	return a.kind === "domain" ? `D:${a.id}` : a.id;
}

/** A task as the day sees it: its text and the association it counts toward. */
export interface DayTask {
	text: string;
	assoc: string;
	status: TaskStatus;
	block: string;
}

export function blockLabel(b: Block): string {
	if (!b.time) return b.title;
	const p = (n: number) => String(n).padStart(2, "0");
	const clock = (m: number) => `${p(Math.floor(m / 60))}:${p(m % 60)}`;
	return `${clock(b.time.start)} ${b.title}`;
}

/** Every task in a day's Schedule section, with its effective association. */
export function dayTasks(content: string, path: string, heading: string): DayTask[] {
	return parseSchedule(content, path, heading).flatMap((b) =>
		b.tasks.map((t) => ({ text: t.text, assoc: assocKey(t.assoc ?? b.assoc), status: t.status, block: blockLabel(b) })),
	);
}

/** The parts of a day a write owns; line numbers are re-derived on the next read. */
function dayShape(blocks: Block[]): unknown {
	return blocks.map((b) => ({
		title: b.title,
		assoc: b.assoc,
		metadata: b.metadata,
		scheduled: b.scheduled,
		time: b.time,
		notes: b.notes,
		tasks: b.tasks.map((t) => ({ text: t.text, status: t.status, assoc: t.assoc, metadata: t.metadata })),
	}));
}

const LIST_LINE = /^[ \t]*[-*+]\s+/;

/**
 * Rewrite a day the way the plugin does (serialize the blocks, splice them over
 * the section), refusing when that would lose anything: prose inside the
 * section (the serializer only writes list items), or anything at all outside
 * it. Layout inside the section may change, and the result says so.
 */
export function writeDay(content: string, path: string, heading: string, blocks: Block[]): { after: string; reformatted: boolean } {
	const lines = content.split(/\r?\n/);
	const bounds = sectionBounds(lines, heading);
	if (!bounds) refuse(`${path} has no "${heading}" section`);
	const prose = lines.slice(bounds.headingLine + 1, bounds.end).find((l) => l.trim() !== "" && !LIST_LINE.test(l));
	if (prose !== undefined) refuse(`${path}'s schedule section has a line that isn't a list item (${JSON.stringify(prose.trim().slice(0, 60))}); Kairos's write would drop it`);

	const untouched = spliceSection(content, serialize(parseSchedule(content, path, heading), heading), heading);
	const outside = (text: string) => {
		const ls = text.split(/\r?\n/);
		const b = sectionBounds(ls, heading)!;
		return canonical([ls.slice(0, b.headingLine), ls.slice(b.end)]);
	};
	if (canonical(dayShape(parseSchedule(untouched, path, heading))) !== canonical(dayShape(parseSchedule(content, path, heading))) || outside(untouched) !== outside(content)) {
		refuse(`writing ${path} the way Kairos does would change more than this task; fix the note by hand first`);
	}

	const after = spliceSection(content, serialize(blocks, heading), heading);
	if (canonical(dayShape(parseSchedule(after, path, heading))) !== canonical(dayShape(blocks)) || outside(after) !== outside(content)) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}
	return { after, reformatted: untouched !== content };
}

/** The block a request names: a start time ("09:30") or "Unscheduled". */
export function findBlock(blocks: Block[], spec: string, path: string): Block | "unscheduled" {
	if (/^unscheduled$/i.test(spec.trim())) return "unscheduled";
	const start = parseStartClock(spec);
	if (start === undefined) refuse(`block must be a start time like 09:30, or Unscheduled, not ${JSON.stringify(spec)}`);
	const hits = blocks.filter((b) => b.time?.start === start);
	if (hits.length !== 1) refuse(`${hits.length} blocks start at ${spec} in ${path}`);
	return hits[0]!;
}

export interface DayTaskRequest {
	/** The task text, optionally ending in an `[Assoc]` tag, as it would be written. */
	line: string;
	block: string;
	status: string;
}

/**
 * Add one task to a block of a day. The tag is dropped when the block already
 * carries that association (the task inherits it); otherwise it is written on
 * the task. `elsewhere` lists live copies of the same task on other days, for
 * the one-live-copy rule.
 */
export function addDayTask(
	content: string,
	path: string,
	heading: string,
	req: DayTaskRequest,
	known: Known,
	elsewhere: (text: string, assoc: string) => string[],
): Change {
	const status = req.status as TaskStatus;
	if (!AGENT_STATUSES.includes(status)) refuse(`status must be " " (open), "/" (still going) or "x" (done), not ${JSON.stringify(req.status)}`);
	if (/[\r\n]/.test(req.line)) refuse("a task must be one line");
	const body = req.line.trim().replace(/^[-*+]\s+/, "");
	if (/^\[.\]\s/.test(body)) refuse("pass the task without its checkbox; --status sets it");
	const { title, assoc, metadata } = stripMetadata(body);
	if (title === "") refuse("a task needs some text");
	const asWritten = serializeTask({ source: { path, line: 0 }, text: title, status, ...(assoc ? { assoc } : {}), ...(metadata ? { metadata } : {}) }).slice(4);
	if (asWritten !== body) refuse(`Kairos would write this task as ${JSON.stringify(asWritten)}; pass it in that form`);
	if (assoc && !resolveAssociation(assoc, known.projects, known.domains).resolved) {
		refuse(`[${tagOf(assoc)}] names no Kairos ${assoc.kind} (by name or alias)`);
	}

	const blocks = parseSchedule(content, path, heading);
	const target = findBlock(blocks, req.block, path);
	const owner = target === "unscheduled" ? undefined : target;
	const inherited = owner?.assoc && assocKey(owner.assoc) === assocKey(assoc);
	const effective = assocKey(assoc ?? owner?.assoc);

	const same = dayTasks(content, path, heading).find((t) => t.text === title && t.assoc === effective);
	if (same) refuse(`this day already has ${JSON.stringify(title)} (in ${same.block}, [${same.status}]); change that one instead`);
	const other = elsewhere(title, effective);
	if (other.length) refuse(`${JSON.stringify(title)} is still open on ${other.join(", ")}; finish or move that copy instead of adding a second`);

	const writtenAssoc = inherited ? undefined : assoc;
	const added = owner
		? addTaskToBlock(blocks, owner, title, writtenAssoc)
		: addTaskToUnscheduled(blocks, path, title, writtenAssoc);
	const next = added.map((b) => ({
		...b,
		tasks: b.tasks.map((t) => (t.source.line < 0 && t.text === title ? { ...t, status, ...(metadata ? { metadata } : {}) } : t)),
	}));
	const { after, reformatted } = writeDay(content, path, heading, next);
	const where = owner ? blockLabel(owner) : "Unscheduled";
	return { path, summary: `${where}: [${status}] ${title}${writtenAssoc ? ` [${tagOf(writtenAssoc)}]` : ""}`, before: content, after, reformatted };
}

/**
 * Schedule a backlog entry into a block of a day (spec §2.6, decision 32): the
 * backlog line goes and a task with the same text goes into the block, carrying
 * the association forward unless the block already has it. A resurface date
 * doesn't travel; it belonged to the entry. Two changes, made together or not at all.
 */
export function scheduleBacklogLine(
	backlog: { content: string; path: string },
	day: { content: string; path: string; heading: string },
	req: { line: string; block: string; status: string },
	known: Known,
	elsewhere: (text: string, assoc: string) => string[],
): Change[] {
	const removal = removeBacklogLine(backlog.content, backlog.path, req.line);
	const entry = parseEntry(requestedLine(req.line), { path: backlog.path, line: 0 });
	// The day's grammar reads a trailing "(…)" as a note on the task where the
	// backlog's keeps it in the text, so "Fix it (#74)" becomes the task "Fix it"
	// with the note "#74": the form a day reads back, as when Kairos moves it.
	const { title, metadata } = stripMetadata(entry.text);
	const taskLine = serializeTask({
		source: { path: day.path, line: 0 },
		text: title,
		status: " ",
		...(entry.assoc ? { assoc: entry.assoc } : {}),
		...(metadata ? { metadata } : {}),
	}).slice(4);
	const task = addDayTask(day.content, day.path, day.heading, { line: taskLine, block: req.block, status: req.status }, known, elsewhere);
	return [task, removal];
}

// ─── edits: project and domain info, status history ───────────
//
// The same guards as addStatus: the file must already be what Kairos writes
// (no entries it would normalise, nothing a rewrite would drop), the result
// must read back through the parser as exactly what was meant, and a change
// that changes nothing is refused rather than written.

/** The entity in a file an agent may edit, or a refusal saying why not. */
export function editableEntity(content: string, path: string, kind: EntityKind): Project | Domain {
	const entity = parseEntity(content, path, kind);
	if (!entity) refuse(`${path} is not a Kairos ${kind} file (no kairos/${kind} tag, or its frontmatter doesn't parse)`);
	if (needsNormalizing(entity)) {
		const keys = (entity.anomalies ?? []).filter(isFixable).map((a) => a.key);
		refuse(`${path} has status entries Kairos would rewrite (${keys.join(", ")}); open it in Obsidian with Kairos on so it normalises them, then try again`);
	}
	if (!keepsContent(content, entity, kind)) {
		refuse(`writing ${path} the way Kairos does would also change something besides this edit; run check and fix it first`);
	}
	return entity;
}

/** The written file, refused unless it reads back as `next` and Kairos would leave it as written. */
function entityChange(content: string, path: string, kind: EntityKind, entity: Project | Domain, next: Project | Domain, summary: string): Change {
	if (canonical(next) === canonical(entity)) refuse(`${entity.name} already says exactly this; nothing to change`);
	const after = rewritten(content, next, kind);
	const reread = parseEntity(after, path, kind);
	if (!reread || canonical(reread) !== canonical(next) || !isCanonical(after, reread, kind)) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}
	return { path, summary, before: content, after, reformatted: !isCanonical(content, entity, kind) };
}

export interface InfoRequest {
	/** The new description ("" clears it). */
	description?: string;
	addAliases?: string[];
	removeAliases?: string[];
	/** Projects only: a domain by name or alias, or null to clear it. */
	domain?: string | null;
	/** Projects only: show on the domain's row. */
	rollup?: boolean;
}

/**
 * Change a project's or domain's description, aliases, domain or rollup. Its
 * name is its filename and isn't changed here: a rename is a file move.
 * An alias that is already another project's or domain's name or alias is
 * refused, since a daily-note tag would then be ambiguous.
 */
export function editInfo(content: string, path: string, kind: EntityKind, req: InfoRequest, known: Known): Change {
	const entity = editableEntity(content, path, kind);
	let next: Project | Domain = entity;
	const parts: string[] = [];

	if (req.description !== undefined) {
		if (/[\r\n]/.test(req.description)) refuse("description must be one line");
		next = setDescription(next, req.description);
		parts.push(next.description ? `description ${JSON.stringify(next.description)}` : "description cleared");
	}
	for (const raw of req.removeAliases ?? []) {
		const a = raw.trim();
		if (!next.aliases.includes(a)) refuse(`${entity.name} has no alias ${JSON.stringify(a)}`);
		next = { ...next, aliases: next.aliases.filter((x) => x !== a) };
		parts.push(`alias − ${a}`);
	}
	for (const raw of req.addAliases ?? []) {
		const a = oneLine("alias", raw);
		if (!a) refuse("an alias needs some text");
		if (a === next.name || next.aliases.includes(a)) refuse(`${entity.name} is already called ${JSON.stringify(a)}`);
		const clash = renameGuard(a, known.projects, known.domains, entity);
		if (clash) refuse(`${JSON.stringify(a)} is already ${clash}'s name or alias; a tag would be ambiguous`);
		next = { ...next, aliases: [...next.aliases, a] };
		parts.push(`alias + ${a}`);
	}
	if (req.domain !== undefined || req.rollup !== undefined) {
		if (kind !== "project") refuse("only a project has a domain or a rollup flag");
		let project = next as Project;
		if (req.domain !== undefined) {
			if (req.domain === null) {
				project = setDomain(project, undefined);
				parts.push("domain cleared");
			} else {
				const want = req.domain.trim().toLowerCase();
				const hits = [...known.domains.values()].filter((d) => d.name.toLowerCase() === want || d.aliases.some((x) => x.toLowerCase() === want));
				if (hits.length !== 1) refuse(hits.length ? `${JSON.stringify(req.domain)} names ${hits.length} domains` : `no Kairos domain is named ${JSON.stringify(req.domain)}`);
				project = setDomain(project, hits[0]!.id);
				parts.push(`domain ${hits[0]!.name}`);
			}
		}
		if (req.rollup !== undefined) {
			project = setRollup(project, req.rollup);
			parts.push(`rollup ${req.rollup ? "on" : "off"}`);
		}
		next = project;
	}
	if (parts.length === 0) refuse("nothing to change: give a description, an alias, a domain or rollup");
	return entityChange(content, path, kind, entity, next, `${entity.name}: ${parts.join(", ")}`);
}

export interface StatusEditRequest {
	/** The date of the record to edit, as it is now. */
	date: string;
	newDate?: string;
	status?: string;
	/** A number replaces it, null clears it, absent keeps it. */
	intensity?: number | null;
	/** Text replaces it, "" clears it, absent keeps it. */
	note?: string;
	why?: string;
}

function recordText(r: StatusRecord): string {
	return [r.status, ...(r.intensity !== undefined ? [`intensity ${r.intensity}`] : []), ...(r.note ? [`note ${JSON.stringify(r.note)}`] : []), ...(r.why ? [`why ${JSON.stringify(r.why)}`] : [])].join(", ");
}

/**
 * Correct one past status record: its date, status, intensity, note or why.
 * Refused when it would collide with or merge into another record, since
 * Kairos would then quietly drop one; remove that one first if that's meant.
 */
export function editStatus(content: string, path: string, kind: EntityKind, req: StatusEditRequest): Change {
	const entity = editableEntity(content, path, kind);
	const original = entity.history.find((r) => r.date === req.date);
	if (!original) refuse(`${entity.name} has no record on ${req.date}`);
	const date = req.newDate ?? original.date;
	if (!isRealDate(date)) refuse(`new date must be a real YYYY-MM-DD date, not ${JSON.stringify(date)}`);
	if (date !== original.date && entity.history.some((r) => r.date === date)) refuse(`${entity.name} already has a record on ${date}`);
	const status = (req.status ?? original.status) as LifecycleState;
	if (!LIFECYCLE.includes(status)) refuse(`status must be one of ${LIFECYCLE.join(", ")}, not ${JSON.stringify(req.status)}`);
	if (kind === "domain" && status === "archived") refuse("domains are never archived");
	if (req.intensity !== undefined && req.intensity !== null && !(Number.isInteger(req.intensity) && req.intensity >= 0 && req.intensity <= INTENSITY_MAX)) {
		refuse(`intensity must be a whole number from 0 to ${INTENSITY_MAX}, not ${JSON.stringify(req.intensity)}`);
	}
	const note = req.note === undefined ? original.note : oneLine("note", req.note);
	const edit = {
		date,
		status,
		...(note ? { note } : {}),
		...(req.why !== undefined ? { why: oneLine("why", req.why) ?? "" } : {}),
		...(req.intensity !== undefined ? { intensity: req.intensity ?? undefined } : {}),
	};
	const next = editStatusRecord(entity, original.date, edit);
	if (next.history.length !== entity.history.length) {
		refuse(`that edit would merge the record into its neighbour (Kairos drops a record that repeats the one before it); remove one instead`);
	}
	const changed = next.history.find((r) => r.date === date)!;
	return entityChange(content, path, kind, entity, next, `${entity.name}: record ${original.date} (${recordText(original)}) → ${date} (${recordText(changed)})`);
}

/** Remove one past record. Refused when its neighbours would then merge, for the same reason. */
export function removeStatus(content: string, path: string, kind: EntityKind, date: string): Change {
	const entity = editableEntity(content, path, kind);
	const original = entity.history.find((r) => r.date === date);
	if (!original) refuse(`${entity.name} has no record on ${date}`);
	if (entity.history.length === 1) refuse(`${date} is ${entity.name}'s only record; a project always has one`);
	const next = removeStatusRecord(entity, date);
	if (next.history.length !== entity.history.length - 1) {
		refuse(`removing ${date} would also merge the records either side of it; edit them instead`);
	}
	return entityChange(content, path, kind, entity, next, `${entity.name}: record ${date} removed (${recordText(original)})`);
}

// ─── edits: blocks and task status in a day ───────────────────

export function parseRange(text: string): TimeRange {
	const r = parseTimeRangeText(text);
	if (!r.ok) refuse(`time ${JSON.stringify(text)}: ${r.error}`);
	return r.range;
}

/** Timed blocks in start order, then the untimed ones as they were (the order Kairos writes). */
export function ordered(blocks: Block[]): Block[] {
	const timed = blocks.filter((b) => b.time).sort((a, b) => a.time!.start - b.time!.start || a.time!.end - b.time!.end);
	return [...timed, ...blocks.filter((b) => !b.time)];
}

export function overlapping(blocks: Block[], range: TimeRange, except?: Block): Block | undefined {
	return blocks.find((b) => b !== except && b.time && b.time.start < range.end && range.start < b.time.end);
}

export interface BlockRequest {
	/** "09:00-10:30". */
	time: string;
	/** The block's text, optionally ending in an `[Assoc]` tag and a `(note)`. */
	title: string;
}

/**
 * Add a timed block to a day. Refused when it overlaps another block: two
 * blocks sharing time is something to decide, not to guess.
 */
export function addBlock(content: string, path: string, heading: string, req: BlockRequest, known: Known): Change {
	const time = parseRange(req.time);
	if (/[\r\n]/.test(req.title)) refuse("a block title must be one line");
	const { title, assoc, metadata } = stripMetadata(req.title.trim().replace(/^[-*+]\s+/, ""));
	if (title === "") refuse("a block needs a title");
	if (/^unscheduled$/i.test(title)) refuse("Unscheduled is Kairos's own list, not a block to add");
	if (assoc && !resolveAssociation(assoc, known.projects, known.domains).resolved) {
		refuse(`[${tagOf(assoc)}] names no Kairos ${assoc.kind} (by name or alias)`);
	}
	const blocks = parseSchedule(content, path, heading);
	const clash = overlapping(blocks, time);
	if (clash) refuse(`${formatTimeRange(time)} overlaps ${blockLabel(clash)} (${formatTimeRange(clash.time!)}) in ${path}`);
	const block: Block = {
		source: { path, line: -1 },
		title,
		...(assoc ? { assoc } : {}),
		...(metadata ? { metadata } : {}),
		tasks: [],
		scheduled: true,
		time,
	};
	const { after, reformatted } = writeDay(content, path, heading, ordered([...blocks, block]));
	return { path, summary: `block + ${formatTimeRange(time)} ${title}${assoc ? ` [${tagOf(assoc)}]` : ""}`, before: content, after, reformatted };
}

/** Move or resize the block that starts at `block` to `time`. */
export function moveBlock(content: string, path: string, heading: string, req: { block: string; time: string }): Change {
	const blocks = parseSchedule(content, path, heading);
	const target = findBlock(blocks, req.block, path);
	if (target === "unscheduled") refuse("Unscheduled has no time to move");
	const time = parseRange(req.time);
	if (time.start === target.time!.start && time.end === target.time!.end) refuse(`${blockLabel(target)} is already ${formatTimeRange(time)}`);
	const clash = overlapping(blocks, time, target);
	if (clash) refuse(`${formatTimeRange(time)} overlaps ${blockLabel(clash)} (${formatTimeRange(clash.time!)}) in ${path}`);
	const { after, reformatted } = writeDay(content, path, heading, ordered(retimeBlock(blocks, target, time)));
	return { path, summary: `block ${target.title}: ${formatTimeRange(target.time!)} → ${formatTimeRange(time)}`, before: content, after, reformatted };
}

/**
 * Set an existing task's status: open, still going or done. The task is named
 * by its block and its text (with its `[Assoc]` tag when two tasks in the block
 * share the text).
 */
export function setDayTask(content: string, path: string, heading: string, req: { line: string; block: string; status: string }): Change {
	const status = req.status as TaskStatus;
	if (!AGENT_STATUSES.includes(status)) refuse(`status must be " " (open), "/" (still going) or "x" (done), not ${JSON.stringify(req.status)}`);
	if (/[\r\n]/.test(req.line)) refuse("a task must be one line");
	const body = req.line.trim().replace(/^[-*+]\s+/, "").replace(/^\[.\]\s+/, "");
	const { title, assoc } = stripMetadata(body);
	if (title === "") refuse("name the task by its text");
	const blocks = parseSchedule(content, path, heading);
	const spec = findBlock(blocks, req.block, path);
	const owner = spec === "unscheduled" ? blocks.find((b) => !b.time && b.title === "Unscheduled") : spec;
	if (!owner) refuse(`${path} has no Unscheduled list`);
	const hits = owner.tasks.filter((t) => t.text === title && (!assoc || assocKey(t.assoc ?? owner.assoc) === assocKey(assoc)));
	if (hits.length !== 1) refuse(hits.length ? `${hits.length} tasks in ${blockLabel(owner)} read ${JSON.stringify(title)}; add its [tag] to say which` : `${blockLabel(owner)} has no task ${JSON.stringify(title)}`);
	const task = hits[0]!;
	if (task.status === status) refuse(`${JSON.stringify(title)} is already [${status}]`);
	const { after, reformatted } = writeDay(content, path, heading, setTaskStatus(blocks, owner, task, status));
	return { path, summary: `${blockLabel(owner)}: [${task.status}] → [${status}] ${title}`, before: content, after, reformatted };
}

// ─── daily note paths ─────────────────────────────────────────

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * A date written in a Daily Notes `format` (moment tokens), for the tokens a
 * daily note name uses: YYYY YY MMMM MMM MM M DD D dddd ddd dd, and [literal]
 * text. Any other letter is refused rather than guessed at.
 */
export function formatDailyName(date: string, format: string): string {
	if (!isRealDate(date)) refuse(`not a real date: ${JSON.stringify(date)}`);
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
	const p = (n: number) => String(n).padStart(2, "0");
	const tokens: Record<string, string> = {
		YYYY: String(y), YY: String(y).slice(2), MMMM: MONTHS[m - 1]!, MMM: MONTHS[m - 1]!.slice(0, 3), MM: p(m), M: String(m),
		DD: p(d), D: String(d), dddd: WEEKDAYS[wd]!, ddd: WEEKDAYS[wd]!.slice(0, 3), dd: WEEKDAYS[wd]!.slice(0, 2),
	};
	return format.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|dd|[A-Za-z]/g, (tok, literal: string | undefined) => {
		if (literal !== undefined) return literal;
		const v = tokens[tok];
		if (v === undefined) refuse(`the daily note format ${JSON.stringify(format)} uses ${tok}, which kairos-cli can't write`);
		return v;
	});
}
