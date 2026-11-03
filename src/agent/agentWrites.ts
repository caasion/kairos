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

import type { BacklogEntry, Domain, LifecycleState, Project } from "../types";
import {
	INTENSITY_MAX,
	extractFrontmatter,
	isFixable,
	needsNormalizing,
	parseDomain,
	parseProject,
	appendStatus,
	replaceFrontmatter,
	serializeDomainFrontmatter,
	serializeProjectFrontmatter,
} from "../projectFile";
import { parse as parseYaml } from "yaml";
import { parseBacklog, parseEntry, serializeEntry } from "../backlog";
import { resolveAssociation } from "../association";

/** A change an agent asked for that Kairos won't make. The message says why. */
export class Refusal extends Error {}

function refuse(message: string): never {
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
function canonical(v: unknown): string {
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

function parseEntity(content: string, path: string, kind: EntityKind): Project | Domain | null {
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
function bodyOf(content: string): string {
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

function sameEntries(a: BacklogEntry[], b: BacklogEntry[]): boolean {
	return canonical(a.map(entryShape)) === canonical(b.map(entryShape));
}

function looseKey(s: string): string {
	return s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** A backlog line as an agent passes it: one line, with or without the `- `. */
function requestedLine(line: string): string {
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
function rawBody(line: string): string {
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
