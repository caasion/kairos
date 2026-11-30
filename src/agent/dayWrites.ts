// The writes an agent asks for most that agentWrites.ts didn't have yet: moving
// a task to another block or day, sending one back to the backlog, deleting a
// block or moving it to another day, noting what happened in a block, putting a
// backlog entry somewhere else in the list or rewording it, and writing a
// section of a project note's body.
//
// Same rules as agentWrites.ts: pure (text in, text out), built on the plugin's
// own parser, serializer and writer, every result read back through the parser,
// and a refusal rather than a guess whenever a request is uncertain.

import type { Block, Domain, Project, Task, TimeRange } from "../types";
import { parseBacklog, parseEntry, serializeEntry } from "../backlog";
import { extractFrontmatter } from "../projectFile";
import { formatTimeRange, parseSchedule, stripMetadata } from "../parser";
import { addTaskToBlock, addTaskToUnscheduled, deleteBlock, notesWithAdded, withoutTask } from "../writer";
import { resolveAssociation } from "../association";
import {
	addBacklogLine,
	assocKey,
	blockLabel,
	canonical,
	editableEntity,
	findBlock,
	looseKey,
	ordered,
	overlapping,
	parseRange,
	rawBody,
	refuse,
	requestedLine,
	sameEntries,
	tagOf,
	writeDay,
	type Change,
	type EntityKind,
	type Known,
} from "./agentWrites";

/** A day's note as a write needs it. */
export interface DayFile {
	content: string;
	path: string;
}

// ─── finding a task ───────────────────────────────────────────

/** The day's Unscheduled list, if it has one. */
function unscheduledOf(blocks: Block[]): Block | undefined {
	return blocks.find((b) => !b.time && b.title === "Unscheduled");
}

/**
 * The one task a request names: by its text (with its `[Assoc]` tag when two
 * tasks share the text), in the block named by start time or "Unscheduled", or
 * anywhere in the day when no block is given.
 */
export function findTask(blocks: Block[], path: string, line: string, block?: string): { owner: Block; task: Task } {
	if (/[\r\n]/.test(line)) refuse("a task must be one line");
	const body = line.trim().replace(/^[-*+]\s+/, "").replace(/^\[.\]\s+/, "");
	const { title, assoc } = stripMetadata(body);
	if (title === "") refuse("name the task by its text");
	let owners: Block[];
	if (block === undefined || block.trim() === "") owners = blocks;
	else {
		const spec = findBlock(blocks, block, path);
		const owner = spec === "unscheduled" ? unscheduledOf(blocks) : spec;
		if (!owner) refuse(`${path} has no Unscheduled list`);
		owners = [owner];
	}
	const hits = owners.flatMap((owner) =>
		owner.tasks.filter((t) => t.text === title && (!assoc || assocKey(t.assoc ?? owner.assoc) === assocKey(assoc))).map((task) => ({ owner, task })),
	);
	const where = owners.length === 1 ? blockLabel(owners[0]!) : path;
	if (hits.length === 0) refuse(`${where} has no task ${JSON.stringify(title)}`);
	if (hits.length > 1) refuse(`${hits.length} tasks in ${where} read ${JSON.stringify(title)}; name the block, or add its [tag], to say which`);
	return hits[0]!;
}

function sameTask(a: Block, b: Block): boolean {
	return a.source.path === b.source.path && a.source.line === b.source.line;
}

/** `blocks` with `task` (carrying its status and note) added to the block a spec names. */
function withTaskIn(blocks: Block[], path: string, spec: string, task: Task, effective: string, assoc: Task["assoc"]): { blocks: Block[]; where: string; tagged: boolean } {
	const target = findBlock(blocks, spec, path);
	const owner = target === "unscheduled" ? undefined : target;
	const same = blocks.flatMap((b) => b.tasks.map((t) => ({ t, b }))).find(({ t, b }) => t.text === task.text && assocKey(t.assoc ?? b.assoc) === effective && t !== task);
	if (same) refuse(`${path} already has ${JSON.stringify(task.text)} (in ${blockLabel(same.b)}, [${same.t.status}]); change that one instead`);
	// The tag is dropped when the block carries the same association (the task
	// inherits it) and written otherwise, so the plain text stays true (spec §4.3).
	const inherited = owner?.assoc && assocKey(owner.assoc) === effective;
	const written = inherited ? undefined : assoc;
	const added = owner ? addTaskToBlock(blocks, owner, task.text, written) : addTaskToUnscheduled(blocks, path, task.text, written);
	const next = added.map((b) => ({
		...b,
		tasks: b.tasks.map((t) => (t.source.line < 0 && t.text === task.text ? { ...t, status: task.status, ...(task.metadata ? { metadata: task.metadata } : {}) } : t)),
	}));
	return { blocks: next, where: owner ? blockLabel(owner) : "Unscheduled", tagged: !!written };
}

// ─── moving tasks ─────────────────────────────────────────────

export interface MoveTaskRequest {
	line: string;
	/** The block it is in now (start time or Unscheduled); optional when its text is unique in the day. */
	block?: string;
	/** The block it goes to on the target day: a start time, or Unscheduled (the default). */
	toBlock?: string;
}

/**
 * Move a task to another block of the same day, or to another day (deferring
 * it: Kairos's carry and cross-day drag both move, never copy). Status and note
 * travel with it, and so does its association, written on the task unless the
 * target block carries the same one. Two days are two changes, made together.
 */
export function moveDayTask(from: DayFile, to: DayFile | null, heading: string, req: MoveTaskRequest): Change[] {
	const fromBlocks = parseSchedule(from.content, from.path, heading);
	const { owner, task } = findTask(fromBlocks, from.path, req.line, req.block);
	const assoc = task.assoc ?? owner.assoc;
	const effective = assocKey(assoc);
	const toSpec = req.toBlock?.trim() || "Unscheduled";
	const label = `${JSON.stringify(task.text)} [${task.status}]`;

	if (!to || to.path === from.path) {
		const target = findBlock(fromBlocks, toSpec, from.path);
		const targetBlock = target === "unscheduled" ? unscheduledOf(fromBlocks) : target;
		if (targetBlock && sameTask(targetBlock, owner)) refuse(`${label} is already in ${blockLabel(owner)}`);
		const removed = fromBlocks.map((b) => (sameTask(b, owner) ? withoutTask(b, task.source) : b));
		const { blocks, where } = withTaskIn(removed, from.path, toSpec, task, effective, assoc);
		const { after, reformatted } = writeDay(from.content, from.path, heading, blocks);
		return [{ path: from.path, summary: `${label}: ${blockLabel(owner)} → ${where}`, before: from.content, after, reformatted }];
	}

	const removed = fromBlocks.map((b) => (sameTask(b, owner) ? withoutTask(b, task.source) : b));
	const left = writeDay(from.content, from.path, heading, removed);
	const toBlocks = parseSchedule(to.content, to.path, heading);
	const { blocks, where } = withTaskIn(toBlocks, to.path, toSpec, task, effective, assoc);
	const arrived = writeDay(to.content, to.path, heading, blocks);
	const summary = `${label}: ${from.path} ${blockLabel(owner)} → ${to.path} ${where}`;
	return [
		{ path: from.path, summary, before: from.content, after: left.after, reformatted: left.reformatted },
		{ path: to.path, summary, before: to.content, after: arrived.after, reformatted: arrived.reformatted },
	];
}

/** Take a task out of a day for good. Its block stays. */
export function removeDayTask(day: DayFile, heading: string, req: { line: string; block?: string }): Change {
	const blocks = parseSchedule(day.content, day.path, heading);
	const { owner, task } = findTask(blocks, day.path, req.line, req.block);
	const next = blocks.map((b) => (sameTask(b, owner) ? withoutTask(b, task.source) : b));
	const { after, reformatted } = writeDay(day.content, day.path, heading, next);
	return { path: day.path, summary: `${blockLabel(owner)}: − [${task.status}] ${task.text}`, before: day.content, after, reformatted };
}

/**
 * Send a day task back to the backlog (spec §2.6, "Move to backlog"): it leaves
 * its block and becomes an entry with its text and association, the inherited
 * one pinned on (§4.3). A task's note goes back into the text as "(…)", the
 * form the backlog keeps it in, so scheduling it again restores it.
 */
export function unscheduleDayTask(day: DayFile, backlog: DayFile, heading: string, req: { line: string; block?: string }, known: Known): Change[] {
	const blocks = parseSchedule(day.content, day.path, heading);
	const { owner, task } = findTask(blocks, day.path, req.line, req.block);
	const assoc = task.assoc ?? owner.assoc;
	const text = task.metadata ? `${task.text} (${task.metadata})` : task.text;
	const line = `${text}${assoc ? ` [${tagOf(assoc)}]` : ""}`;
	const added = addBacklogLine(backlog.content, backlog.path, line, known);
	const next = blocks.map((b) => (sameTask(b, owner) ? withoutTask(b, task.source) : b));
	const { after, reformatted } = writeDay(day.content, day.path, heading, next);
	const summary = `${JSON.stringify(task.text)}: ${blockLabel(owner)} → backlog`;
	return [
		{ path: day.path, summary, before: day.content, after, reformatted },
		{ ...added, summary },
	];
}

// ─── blocks ───────────────────────────────────────────────────

/**
 * Delete a block. As in Kairos (#69), its tasks aren't lost: they move to the
 * day's Unscheduled list, each keeping its association. Its notes go with it,
 * and the summary says how many.
 */
export function deleteDayBlock(day: DayFile, heading: string, req: { block: string }): Change {
	const blocks = parseSchedule(day.content, day.path, heading);
	const target = findBlock(blocks, req.block, day.path);
	if (target === "unscheduled") refuse("Unscheduled is Kairos's own list, not a block to delete");
	const { after, reformatted } = writeDay(day.content, day.path, heading, deleteBlock(blocks, target));
	const kept = target.tasks.length ? `; ${target.tasks.length} task${target.tasks.length === 1 ? "" : "s"} moved to Unscheduled` : "";
	const notes = target.notes?.length ? `; ${target.notes.length} note${target.notes.length === 1 ? "" : "s"} removed with it` : "";
	return { path: day.path, summary: `block − ${formatTimeRange(target.time!)} ${target.title}${kept}${notes}`, before: day.content, after, reformatted };
}

/** Move a whole block, tasks and notes, to another day, at the same time or a new one. */
export function moveBlockToDay(from: DayFile, to: DayFile, heading: string, req: { block: string; time?: string }): Change[] {
	if (from.path === to.path) refuse("that's the same day; retime the block instead");
	const fromBlocks = parseSchedule(from.content, from.path, heading);
	const target = findBlock(fromBlocks, req.block, from.path);
	if (target === "unscheduled") refuse("Unscheduled has no time to move");
	const time: TimeRange = req.time ? parseRange(req.time) : target.time!;
	const toBlocks = parseSchedule(to.content, to.path, heading);
	const clash = overlapping(toBlocks, time);
	if (clash) refuse(`${formatTimeRange(time)} overlaps ${blockLabel(clash)} (${formatTimeRange(clash.time!)}) in ${to.path}`);
	let draft = -1;
	const moved: Block = {
		...target,
		source: { path: to.path, line: draft-- },
		time,
		tasks: target.tasks.map((t) => ({ ...t, source: { path: to.path, line: draft-- } })),
	};
	const left = writeDay(from.content, from.path, heading, fromBlocks.filter((b) => !sameTask(b, target)));
	const arrived = writeDay(to.content, to.path, heading, ordered([...toBlocks, moved]));
	const summary = `block ${target.title}: ${from.path} ${formatTimeRange(target.time!)} → ${to.path} ${formatTimeRange(time)}`;
	return [
		{ path: from.path, summary, before: from.content, after: left.after, reformatted: left.reformatted },
		{ path: to.path, summary, before: to.content, after: arrived.after, reformatted: arrived.reformatted },
	];
}

/**
 * Note what happened in a block (decision 96): a bullet with no checkbox under
 * it, after its tasks. A record, not something to do.
 */
export function addBlockNote(day: DayFile, heading: string, req: { block: string; text: string }): Change {
	if (/[\r\n]/.test(req.text)) refuse("a note must be one line");
	const text = req.text.trim().replace(/^[-*+]\s+/, "");
	if (text === "") refuse("a note needs some text");
	if (/^\[.\]\s/.test(text)) refuse("that reads as a task, not a note; add it as a task instead");
	const blocks = parseSchedule(day.content, day.path, heading);
	const spec = findBlock(blocks, req.block, day.path);
	const owner = spec === "unscheduled" ? unscheduledOf(blocks) : spec;
	if (!owner) refuse(`${day.path} has no Unscheduled list`);
	if ((owner.notes ?? []).some((n) => n.text === text)) refuse(`${blockLabel(owner)} already has that note`);
	const next = blocks.map((b) => (sameTask(b, owner) ? { ...b, notes: notesWithAdded(b, text) } : b));
	const { after, reformatted } = writeDay(day.content, day.path, heading, next);
	return { path: day.path, summary: `${blockLabel(owner)}: note + ${text}`, before: day.content, after, reformatted };
}

// ─── backlog ──────────────────────────────────────────────────

/** The index (into the file's lines) of the one backlog line that reads exactly `line`. */
function backlogLineIndex(content: string, path: string, line: string): number {
	const body = requestedLine(line);
	const lines = content.split("\n");
	const hits = parseBacklog(content, path).filter((e) => rawBody(lines[e.source.line] ?? "") === body);
	if (hits.length !== 1) refuse(`${hits.length} backlog lines match exactly: ${JSON.stringify(body)}`);
	return hits[0]!.source.line;
}

export interface BacklogPlace {
	/** "top" or "bottom" of the list. */
	to?: "top" | "bottom";
	/** Or next to another entry, named by its line exactly. */
	before?: string;
	after?: string;
}

/** Put one backlog entry somewhere else in the list. Nothing else in the file changes. */
export function moveBacklogLine(content: string, path: string, req: { line: string } & BacklogPlace): Change {
	const places = [req.to, req.before, req.after].filter((v) => v !== undefined);
	if (places.length !== 1) refuse("say where it goes: one of to (top or bottom), before or after");
	const entries = parseBacklog(content, path);
	const from = backlogLineIndex(content, path, req.line);
	const lines = content.split("\n");
	const moving = lines[from]!;
	const rest = lines.filter((_, i) => i !== from);
	const restContent = rest.join("\n");
	let at: number;
	if (req.to === "top" || req.to === "bottom") {
		const left = parseBacklog(restContent, path);
		if (left.length === 0) refuse("it's the only entry in the backlog");
		at = req.to === "top" ? left[0]!.source.line : left[left.length - 1]!.source.line + 1;
	} else if (req.to !== undefined) {
		refuse(`to is top or bottom, not ${JSON.stringify(req.to)}`);
	} else {
		const anchor = backlogLineIndex(restContent, path, (req.before ?? req.after)!);
		at = req.before !== undefined ? anchor : anchor + 1;
	}
	const after = [...rest.slice(0, at), moving, ...rest.slice(at)].join("\n");
	if (after === content) refuse("it's already there");
	const moved = entries.find((e) => e.source.line === from)!;
	const expected = parseBacklog(after, path);
	if (!sameEntries([...expected].sort(byText), [...entries].sort(byText)) || !expected.some((e) => e.text === moved.text)) {
		refuse(`the written ${path} would not read back identically through Kairos's parser`);
	}
	const where = req.to ?? (req.before !== undefined ? `before ${JSON.stringify(req.before)}` : `after ${JSON.stringify(req.after)}`);
	return { path, summary: `backlog ↕ ${rawBody(moving)} → ${where}`, before: content, after, reformatted: false };
}

function byText(a: { text: string }, b: { text: string }): number {
	return a.text < b.text ? -1 : a.text > b.text ? 1 : 0;
}

/**
 * Reword a backlog entry, retag it, or change or clear its resurface date: the
 * line is replaced where it stands by a new one in the form Kairos writes.
 */
export function editBacklogLine(content: string, path: string, req: { line: string; newLine: string }, known: Known): Change {
	const at = backlogLineIndex(content, path, req.line);
	const body = requestedLine(req.newLine);
	if (/^\[.\]\s/.test(body)) refuse("backlog entries are not tasks: no checkbox");
	const entry = parseEntry(body, { path, line: 0 });
	if (entry.text === "") refuse("a backlog line needs some text");
	const written = serializeEntry(entry);
	if (written !== body) refuse(`Kairos would write this line as ${JSON.stringify(written)}; pass it in that form`);
	if (entry.assoc && !resolveAssociation(entry.assoc, known.projects, known.domains).resolved) {
		refuse(`[${tagOf(entry.assoc)}] names no Kairos ${entry.assoc.kind} (by name or alias)`);
	}
	const lines = content.split("\n");
	const old = lines[at]!;
	if (rawBody(old) === written) refuse("the line already reads exactly that");
	const entries = parseBacklog(content, path);
	if (entries.some((e) => e.source.line !== at && looseKey(serializeEntry(e)) === looseKey(written))) refuse(`already in the backlog: ${JSON.stringify(written)}`);
	const indent = /^[ \t]*[-*+]\s+/.exec(old)![0];
	lines[at] = `${indent}${written}`;
	const after = lines.join("\n");
	const expected = entries.map((e) => (e.source.line === at ? entry : e));
	if (!sameEntries(parseBacklog(after, path), expected)) refuse(`the written ${path} would not read back identically through Kairos's parser`);
	return { path, summary: `backlog ✎ ${rawBody(old)} → ${written}`, before: content, after, reformatted: false };
}

// ─── project and domain notes ─────────────────────────────────

const OPENING = "%% 🤖 Written by";
const ENDING = "%% 🤖 End of Claude's writing %%";

export interface SectionRequest {
	/** The section's heading text, without its #s. */
	section: string;
	/** The `##` heading it sits under, making it a `###` section. */
	under?: string;
	text: string;
	/** append (default) adds after what is there; replace swaps the section's text. */
	mode?: "append" | "replace";
	/**
	 * Who wrote it, for the AI-writing marker that wraps the text in an Obsidian
	 * comment pair. Without it, the text is written bare. A replace only ever
	 * replaces a section that holds nothing but marked text.
	 */
	by?: string;
	/** The local date and time for the marker, "YYYY-MM-DD HH:MM". */
	stamp?: string;
}

/** [start, end) of the heading of `level` named `title` within lines[lo, hi), or null. */
function span(lines: string[], level: number, title: string, lo: number, hi: number): [number, number] | null {
	const want = `${"#".repeat(level)} ${title}`;
	const hits: number[] = [];
	for (let i = lo; i < hi; i++) if (lines[i]!.trimEnd() === want) hits.push(i);
	if (hits.length > 1) refuse(`${hits.length} sections read ${JSON.stringify(want)}; name the one it's under`);
	if (hits.length === 0) return null;
	const start = hits[0]!;
	for (let j = start + 1; j < hi; j++) {
		const m = /^(#+)\s/.exec(lines[j]!);
		if (m && m[1]!.length <= level) return [start, j];
	}
	return [start, hi];
}

/** The index after the last non-blank line in lines[lo, hi). */
function trimEnd(lines: string[], lo: number, hi: number): number {
	let end = hi;
	while (end > lo && lines[end - 1]!.trim() === "") end--;
	return end;
}

/**
 * Write one section of a project's or domain's notes (the body under the
 * frontmatter, which Kairos keeps but never reads): "## section", or
 * "### section" under "## under", made if missing. The frontmatter is left
 * byte for byte, and the file must still be one Kairos reads as before.
 */
export function writeEntitySection(content: string, path: string, kind: EntityKind, req: SectionRequest): Change {
	const entity: Project | Domain = editableEntity(content, path, kind);
	const section = req.section.trim();
	const under = req.under?.trim() || undefined;
	for (const h of [section, under ?? ""]) {
		if (h.startsWith("#") || /[\r\n]/.test(h)) refuse(`${JSON.stringify(h)} is not a section name; give the heading's text without its #s`);
	}
	if (section === "") refuse("name the section");
	const mode = req.mode ?? "append";
	if (mode !== "append" && mode !== "replace") refuse(`mode is append or replace, not ${JSON.stringify(mode)}`);
	const text = req.text.replace(/^\n+|\n+$/g, "");
	if (text.trim() === "") refuse("no text to write");
	const level = under ? 3 : 2;
	for (const ln of text.split("\n")) {
		const m = /^(#+)[ \t]/.exec(ln);
		if (m && m[1]!.length <= level) refuse(`the text holds a heading that would end the section: ${JSON.stringify(ln.slice(0, 60))}`);
		if (ln.trim() === "---") refuse("the text holds a --- line, which could read as frontmatter");
	}
	let block = text.split("\n");
	if (req.by !== undefined) {
		const by = req.by.trim();
		if (by === "" || /[\r\n%]/.test(by)) refuse("by is the writer's name, one line, no %");
		if (!req.stamp || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(req.stamp)) refuse("a marked write needs its stamp as YYYY-MM-DD HH:MM");
		block = [`${OPENING} ${by} · ${req.stamp} %%`, ...block, ENDING];
	}

	const fm = /^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/.exec(content);
	if (!fm) refuse(`${path} has no frontmatter`);
	const head = content.slice(0, fm[0].length);
	const lines = content.slice(fm[0].length).split("\n");

	let lo = 0;
	let hi = lines.length;
	if (under) {
		const parent = span(lines, 2, under, 0, lines.length);
		if (parent === null) {
			const end = trimEnd(lines, 0, lines.length);
			lines.splice(end, lines.length - end, ...(end ? [""] : []), `## ${under}`, "");
			lo = lines.length - 1;
			hi = lines.length;
		} else {
			[lo, hi] = [parent[0] + 1, parent[1]];
		}
	}
	const found = span(lines, level, section, lo, hi);
	const title = `${"#".repeat(level)} ${section}`;
	let did: string;
	if (found === null) {
		const end = trimEnd(lines, lo, hi);
		lines.splice(end, hi - end, ...(end ? [""] : []), title, ...block, "");
		did = "wrote";
	} else {
		const [start, stop] = found;
		const end = trimEnd(lines, start + 1, stop);
		const inner = lines.slice(start + 1, end).filter((l) => l.trim() !== "");
		if (mode === "replace") {
			if (inner.length && !(inner[0]!.trim().startsWith(OPENING) && inner[inner.length - 1]!.trim() === ENDING)) {
				refuse(`${JSON.stringify(section)} in ${path} holds text outside the AI markers, which is the user's own; append instead, or leave it`);
			}
			lines.splice(start + 1, stop - (start + 1), ...block, "");
			did = "replaced";
		} else {
			lines.splice(end, stop - end, ...(inner.length ? [""] : []), ...block, "");
			did = "added to";
		}
	}
	const after = head + lines.join("\n").replace(/\n+$/, "") + "\n";
	if (extractFrontmatter(after) !== extractFrontmatter(content)) refuse(`writing the section would change ${path}'s frontmatter`);
	const reread = editableEntity(after, path, kind);
	if (canonical(reread) !== canonical(entity)) refuse(`the written ${path} would not read back identically through Kairos's parser`);
	return { path, summary: `${entity.name}: ${did} ${under ? `${under} / ` : ""}${section}`, before: content, after, reformatted: false };
}
