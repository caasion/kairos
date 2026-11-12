// kairos-cli: the one way an agent writes Kairos files.
//
//   node dist/kairos-cli.cjs status add --vault <path> (--project <name> | --domain <name>)
//        --date YYYY-MM-DD --status active|inactive|archived
//        [--intensity 0-5] [--note <text>] [--why <text>]
//   node dist/kairos-cli.cjs backlog add    --vault <path> --line "<text [Assoc] 📅 date>"
//   node dist/kairos-cli.cjs backlog remove --vault <path> --line "<the line exactly>"
//   node dist/kairos-cli.cjs schedule --vault <path> --line "<backlog line exactly>"
//        --date YYYY-MM-DD --block HH:MM|Unscheduled --status open|/|x
//   node dist/kairos-cli.cjs task add --vault <path> --date YYYY-MM-DD
//        --block HH:MM|Unscheduled --line "<text [Assoc]>" --status open|/|x
//   node dist/kairos-cli.cjs project set --vault <path> (--project <name> | --domain <name>)
//        [--description <text>] [--add-alias <a>] [--remove-alias <a>]
//        [--set-domain <domain name or alias> | --set-domain none] [--rollup on|off]
//   node dist/kairos-cli.cjs status edit --vault <path> (--project | --domain) --date <its date>
//        [--new-date YYYY-MM-DD] [--status ...] [--intensity 0-5|none] [--note <text>|""] [--why <text>|""]
//   node dist/kairos-cli.cjs status remove --vault <path> (--project | --domain) --date <its date>
//   node dist/kairos-cli.cjs block add  --vault <path> --date YYYY-MM-DD --time HH:MM-HH:MM --title "<text [Assoc]>"
//   node dist/kairos-cli.cjs block move --vault <path> --date YYYY-MM-DD --block HH:MM --time HH:MM-HH:MM
//   node dist/kairos-cli.cjs task set   --vault <path> --date YYYY-MM-DD --block HH:MM|Unscheduled
//        --line "<task text [Assoc]>" --status open|/|x
//   node dist/kairos-cli.cjs check --vault <path>
//
// Writes also take --dry-run (report, write nothing) and, when they touch one
// file, --expect-sha256 <hex> (refuse unless the file still hashes to what the
// caller last read). `schedule` touches two files and writes both or neither.
//
// Output is one JSON object on stdout. Exit 0 when the change was made (or would
// be, under --dry-run) or check found no problems; 1 when it was refused or
// check found problems; 2 for a malformed command. The rules themselves live in
// agentWrites.ts; this file only finds the files, reads and writes them.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import type { Domain, Project } from "../types";
import { DEFAULT_SETTINGS } from "../settingDefinitions";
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
	addStatus,
	checkBacklogFile,
	checkDomainLinks,
	checkEntityFile,
	dayTasks,
	formatDailyName,
	isRealDate,
	removeBacklogLine,
	scheduleBacklogLine,
	type Change,
	type EntityKind,
	type Finding,
	type Known,
} from "./agentWrites";

/** Thrown for a command that can't be run as typed (exit 2, not a refusal). */
class UsageError extends Error {}

interface Paths {
	projectsFolder: string;
	domainsFolder: string;
	backlogPath: string;
	scheduleHeading: string;
}

/** The folders the vault's Kairos is set to, falling back to the plugin's defaults. */
function vaultPaths(vault: string): Paths {
	const paths: Paths = {
		projectsFolder: DEFAULT_SETTINGS.projectsFolder,
		domainsFolder: DEFAULT_SETTINGS.domainsFolder,
		backlogPath: DEFAULT_SETTINGS.backlogPath,
		scheduleHeading: DEFAULT_SETTINGS.scheduleHeading,
	};
	try {
		const raw = fs.readFileSync(nodePath.join(vault, ".obsidian", "plugins", "kairos", "data.json"), "utf8");
		const data = JSON.parse(raw) as Record<string, unknown>;
		for (const key of Object.keys(paths) as (keyof Paths)[]) {
			const v = data[key];
			if (typeof v === "string" && v.trim() !== "") paths[key] = key === "scheduleHeading" ? v.trim() : v.replace(/^\/+|\/+$/g, "");
		}
	} catch {
		// No settings file, or one that doesn't parse: the defaults are what Kairos uses then too.
	}
	return paths;
}

/** Where the Daily Notes plugin keeps a day's note, by its folder and name format. */
function dailyNotePath(vault: string, date: string): string {
	let folder = "";
	let format = "YYYY-MM-DD";
	try {
		const data = JSON.parse(fs.readFileSync(nodePath.join(vault, ".obsidian", "daily-notes.json"), "utf8")) as Record<string, unknown>;
		if (typeof data.folder === "string") folder = data.folder.replace(/^\/+|\/+$/g, "");
		if (typeof data.format === "string" && data.format.trim() !== "") format = data.format.trim();
	} catch {
		// No Daily Notes settings: its defaults, a YYYY-MM-DD note at the vault root.
	}
	const name = `${formatDailyName(date, format)}.md`;
	return folder ? `${folder}/${name}` : name;
}

function shiftDate(date: string, days: number): string {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

// How far around the target day to look for another live copy of a task:
// carry only ever offers the most recent earlier note, so two months back and
// two weeks ahead covers every copy an agent could collide with.
const LIVE_WINDOW = { back: 60, ahead: 14 };

/** Days other than `date` where a task with this text and association is still open or going. */
function liveCopies(vault: string, heading: string, date: string): (text: string, assoc: string) => string[] {
	const days: [string, ReturnType<typeof dayTasks>][] = [];
	for (let i = -LIVE_WINDOW.back; i <= LIVE_WINDOW.ahead; i++) {
		if (i === 0) continue;
		const d = shiftDate(date, i);
		const rel = dailyNotePath(vault, d);
		if (!fs.existsSync(nodePath.join(vault, rel))) continue;
		days.push([d, dayTasks(read(vault, rel), rel, heading)]);
	}
	return (text, assoc) =>
		days
			.filter(([, tasks]) => tasks.some((t) => t.text === text && t.assoc === assoc && (t.status === " " || t.status === "/")))
			.map(([d]) => d);
}

/** Every `.md` file under a vault folder, as vault-relative paths, sorted. */
function markdownUnder(vault: string, folder: string): string[] {
	const out: string[] = [];
	const walk = (rel: string) => {
		let names: fs.Dirent[];
		try {
			names = fs.readdirSync(nodePath.join(vault, rel), { withFileTypes: true });
		} catch {
			return;
		}
		for (const d of names) {
			if (d.name.startsWith(".")) continue;
			const child = `${rel}/${d.name}`;
			if (d.isDirectory()) walk(child);
			else if (d.isFile() && d.name.endsWith(".md")) out.push(child);
		}
	};
	walk(folder);
	return out.sort();
}

function read(vault: string, rel: string): string {
	return fs.readFileSync(nodePath.join(vault, rel), "utf8");
}

function sha256(s: string): string {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Every project and domain Kairos would index, plus what check says about each file. */
function scan(vault: string, paths: Paths): Known & { findings: Finding[]; files: number } {
	const projects = new Map<string, Project>();
	const domains = new Map<string, Domain>();
	const findings: Finding[] = [];
	let files = 0;
	for (const [kind, folder] of [["project", paths.projectsFolder], ["domain", paths.domainsFolder]] as [EntityKind, string][]) {
		for (const rel of markdownUnder(vault, folder)) {
			files++;
			const { entity, findings: f } = checkEntityFile(read(vault, rel), rel, kind);
			findings.push(...f);
			if (!entity) continue;
			const map = (kind === "project" ? projects : domains) as Map<string, Project | Domain>;
			if (map.has(entity.name)) {
				findings.push({ level: "problem", path: rel, kind: "duplicate-name", detail: `another ${kind} file is also named ${entity.name}` });
			}
			map.set(entity.name, entity);
		}
	}
	return { projects, domains, findings, files };
}

/** The one file for a project or domain name. Aliases are not followed: a write names the file. */
function entityFile(vault: string, folder: string, kind: EntityKind, name: string): string {
	if (name.trim() === "" || /[/\\]/.test(name)) throw new Refusal(`${JSON.stringify(name)} is not a ${kind} name`);
	const hits = markdownUnder(vault, folder).filter((rel) => nodePath.posix.basename(rel, ".md") === name);
	if (hits.length === 0) throw new Refusal(`no Kairos ${kind} file named ${JSON.stringify(name)} under ${folder}`);
	if (hits.length > 1) throw new Refusal(`${hits.length} files are named ${JSON.stringify(name)} under ${folder}`);
	return hits[0]!;
}

// ─── argv ─────────────────────────────────────────────────────

const VALUE_FLAGS = new Set(["vault", "project", "domain", "date", "status", "intensity", "note", "why", "line", "block", "expect-sha256",
	"description", "add-alias", "remove-alias", "set-domain", "rollup", "new-date", "time", "title"]);
// Flags that may be given more than once; every value is kept.
const REPEAT_FLAGS = new Set(["add-alias", "remove-alias"]);
const BOOL_FLAGS = new Set(["dry-run"]);

const repeated = new Map<string, string[]>();

function parseArgs(argv: string[]): { words: string[]; flags: Map<string, string | true> } {
	const words: string[] = [];
	const flags = new Map<string, string | true>();
	repeated.clear();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (!a.startsWith("--")) {
			words.push(a);
			continue;
		}
		const name = a.slice(2);
		if (BOOL_FLAGS.has(name)) flags.set(name, true);
		else if (VALUE_FLAGS.has(name)) {
			const v = argv[++i];
			if (v === undefined) throw new UsageError(`--${name} needs a value`);
			if (REPEAT_FLAGS.has(name)) repeated.set(name, [...(repeated.get(name) ?? []), v]);
			else if (flags.has(name)) throw new UsageError(`--${name} is given twice`);
			flags.set(name, v);
		} else throw new UsageError(`unknown flag --${name}`);
	}
	return { words, flags };
}

function str(flags: Map<string, string | true>, name: string): string | undefined {
	const v = flags.get(name);
	return typeof v === "string" ? v : undefined;
}

function need(flags: Map<string, string | true>, name: string): string {
	const v = str(flags, name);
	if (v === undefined) throw new UsageError(`--${name} is required`);
	return v;
}

// ─── commands ─────────────────────────────────────────────────

type Result = { code: number; out: Record<string, unknown> };

/** Write a file beside itself and rename it over, so a reader never sees half a file. */
function writeAtomic(vault: string, rel: string, text: string): void {
	const abs = nodePath.join(vault, rel);
	// The dot-name keeps Obsidian from indexing the temp file.
	const tmp = nodePath.join(nodePath.dirname(abs), `.${nodePath.basename(abs)}.kairos-cli.tmp`);
	fs.writeFileSync(tmp, text, "utf8");
	fs.renameSync(tmp, abs);
	if (read(vault, rel) !== text) throw new Error(`${rel} did not read back as written`);
}

/**
 * Make one or more changes, all or none: when a later write fails, the files
 * already written are put back as they were.
 */
function commit(vault: string, changes: Change[], action: string, flags: Map<string, string | true>): Result {
	const dryRun = flags.get("dry-run") === true;
	const expect = str(flags, "expect-sha256");
	if (expect && changes.length !== 1) throw new UsageError("--expect-sha256 is for commands that touch one file");
	if (expect && expect !== sha256(changes[0]!.before)) {
		throw new Refusal(`${changes[0]!.path} changed since it was last read`);
	}
	if (!dryRun) {
		const done: Change[] = [];
		try {
			for (const c of changes) {
				if (read(vault, c.path) !== c.before) throw new Refusal(`${c.path} changed while this ran`);
				writeAtomic(vault, c.path, c.after);
				done.push(c);
			}
		} catch (e) {
			for (const c of done.reverse()) writeAtomic(vault, c.path, c.before);
			throw e;
		}
	}
	const files = changes.map((c) => ({
		file: c.path,
		summary: c.summary,
		reformatted: c.reformatted,
		beforeSha256: sha256(c.before),
		afterSha256: sha256(c.after),
		before: c.before,
		after: c.after,
	}));
	return {
		code: 0,
		out: {
			ok: true,
			action,
			dryRun,
			summary: changes.map((c) => c.summary).join("; "),
			reformatted: changes.some((c) => c.reformatted),
			// A one-file change also carries its file at the top, for simple callers.
			...(files.length === 1 ? files[0] : {}),
			files,
		},
	};
}

function runStatusAdd(vault: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const project = str(flags, "project");
	const domain = str(flags, "domain");
	if ((project === undefined) === (domain === undefined)) throw new UsageError("give exactly one of --project or --domain");
	const kind: EntityKind = project !== undefined ? "project" : "domain";
	const rel = entityFile(vault, kind === "project" ? paths.projectsFolder : paths.domainsFolder, kind, (project ?? domain)!);

	const rawIntensity = str(flags, "intensity");
	let intensity: number | undefined;
	if (rawIntensity !== undefined) {
		if (!/^\d+$/.test(rawIntensity)) throw new Refusal(`intensity must be a whole number from 0 to 5, not ${JSON.stringify(rawIntensity)}`);
		intensity = Number(rawIntensity);
	}
	const change = addStatus(read(vault, rel), rel, kind, {
		date: need(flags, "date"),
		status: need(flags, "status"),
		...(intensity !== undefined ? { intensity } : {}),
		...(str(flags, "note") !== undefined ? { note: str(flags, "note") } : {}),
		...(str(flags, "why") !== undefined ? { why: str(flags, "why") } : {}),
	});
	return commit(vault, [change], "status add", flags);
}

function runBacklog(vault: string, verb: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const line = need(flags, "line");
	let content: string;
	try {
		content = read(vault, paths.backlogPath);
	} catch {
		throw new Refusal(`no backlog file at ${paths.backlogPath}`);
	}
	if (verb === "add") {
		const known = scan(vault, paths);
		return commit(vault, [addBacklogLine(content, paths.backlogPath, line, known)], "backlog add", flags);
	}
	if (verb === "remove") {
		return commit(vault, [removeBacklogLine(content, paths.backlogPath, line)], "backlog remove", flags);
	}
	throw new UsageError(`unknown backlog command ${JSON.stringify(verb)}`);
}

/** `open`, `going` and `done` are easier to pass on a command line than " ", "/" and "x". */
function statusFlag(flags: Map<string, string | true>): string {
	const v = need(flags, "status");
	return ({ open: " ", going: "/", done: "x" } as Record<string, string>)[v] ?? v;
}

/** The day's note, which must already exist: making one from its template is Kairos's job. */
function dayNote(vault: string, date: string): { rel: string; content: string } {
	if (!isRealDate(date)) throw new Refusal(`date must be a real YYYY-MM-DD date, not ${JSON.stringify(date)}`);
	const rel = dailyNotePath(vault, date);
	if (!fs.existsSync(nodePath.join(vault, rel))) throw new Refusal(`no daily note for ${date} at ${rel}; open that day in Kairos first`);
	return { rel, content: read(vault, rel) };
}

function runSchedule(vault: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const date = need(flags, "date");
	const day = dayNote(vault, date);
	let backlog: string;
	try {
		backlog = read(vault, paths.backlogPath);
	} catch {
		throw new Refusal(`no backlog file at ${paths.backlogPath}`);
	}
	const changes = scheduleBacklogLine(
		{ content: backlog, path: paths.backlogPath },
		{ content: day.content, path: day.rel, heading: paths.scheduleHeading },
		{ line: need(flags, "line"), block: need(flags, "block"), status: statusFlag(flags) },
		scan(vault, paths),
		liveCopies(vault, paths.scheduleHeading, date),
	);
	return commit(vault, changes, "schedule", flags);
}

function runTaskAdd(vault: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const date = need(flags, "date");
	const day = dayNote(vault, date);
	const change = addDayTask(
		day.content,
		day.rel,
		paths.scheduleHeading,
		{ line: need(flags, "line"), block: need(flags, "block"), status: statusFlag(flags) },
		scan(vault, paths),
		liveCopies(vault, paths.scheduleHeading, date),
	);
	return commit(vault, [change], "task add", flags);
}

/** The project or domain a command names, and its file. */
function namedEntity(vault: string, flags: Map<string, string | true>): { kind: EntityKind; rel: string } {
	const paths = vaultPaths(vault);
	const project = str(flags, "project");
	const domain = str(flags, "domain");
	if ((project === undefined) === (domain === undefined)) throw new UsageError("give exactly one of --project or --domain");
	const kind: EntityKind = project !== undefined ? "project" : "domain";
	return { kind, rel: entityFile(vault, kind === "project" ? paths.projectsFolder : paths.domainsFolder, kind, (project ?? domain)!) };
}

function runProjectSet(vault: string, flags: Map<string, string | true>): Result {
	const { kind, rel } = namedEntity(vault, flags);
	const setDomain = str(flags, "set-domain");
	const rollup = str(flags, "rollup");
	if (rollup !== undefined && rollup !== "on" && rollup !== "off") throw new UsageError("--rollup is on or off");
	const change = editInfo(read(vault, rel), rel, kind, {
		...(str(flags, "description") !== undefined ? { description: str(flags, "description") } : {}),
		...(repeated.has("add-alias") ? { addAliases: repeated.get("add-alias") } : {}),
		...(repeated.has("remove-alias") ? { removeAliases: repeated.get("remove-alias") } : {}),
		...(setDomain !== undefined ? { domain: setDomain === "none" ? null : setDomain } : {}),
		...(rollup !== undefined ? { rollup: rollup === "on" } : {}),
	}, scan(vault, vaultPaths(vault)));
	return commit(vault, [change], "project set", flags);
}

function runStatusEdit(vault: string, verb: string, flags: Map<string, string | true>): Result {
	const { kind, rel } = namedEntity(vault, flags);
	const date = need(flags, "date");
	if (verb === "remove") return commit(vault, [removeStatus(read(vault, rel), rel, kind, date)], "status remove", flags);
	const raw = str(flags, "intensity");
	let intensity: number | null | undefined;
	if (raw === "none") intensity = null;
	else if (raw !== undefined) {
		if (!/^\d+$/.test(raw)) throw new Refusal(`intensity must be a whole number from 0 to 5, or none, not ${JSON.stringify(raw)}`);
		intensity = Number(raw);
	}
	const change = editStatus(read(vault, rel), rel, kind, {
		date,
		...(str(flags, "new-date") !== undefined ? { newDate: str(flags, "new-date") } : {}),
		...(str(flags, "status") !== undefined ? { status: str(flags, "status") } : {}),
		...(intensity !== undefined ? { intensity } : {}),
		...(str(flags, "note") !== undefined ? { note: str(flags, "note") } : {}),
		...(str(flags, "why") !== undefined ? { why: str(flags, "why") } : {}),
	});
	return commit(vault, [change], "status edit", flags);
}

function runBlock(vault: string, verb: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const day = dayNote(vault, need(flags, "date"));
	if (verb === "add") {
		const change = addBlock(day.content, day.rel, paths.scheduleHeading, { time: need(flags, "time"), title: need(flags, "title") }, scan(vault, paths));
		return commit(vault, [change], "block add", flags);
	}
	if (verb === "move") {
		return commit(vault, [moveBlock(day.content, day.rel, paths.scheduleHeading, { block: need(flags, "block"), time: need(flags, "time") })], "block move", flags);
	}
	throw new UsageError(`unknown block command ${JSON.stringify(verb)}`);
}

function runTaskSet(vault: string, flags: Map<string, string | true>): Result {
	const paths = vaultPaths(vault);
	const day = dayNote(vault, need(flags, "date"));
	const change = setDayTask(day.content, day.rel, paths.scheduleHeading, { line: need(flags, "line"), block: need(flags, "block"), status: statusFlag(flags) });
	return commit(vault, [change], "task set", flags);
}

function runCheck(vault: string): Result {
	const paths = vaultPaths(vault);
	const known = scan(vault, paths);
	const findings = [...known.findings, ...checkDomainLinks(known)];
	let backlog = false;
	try {
		findings.push(...checkBacklogFile(read(vault, paths.backlogPath), paths.backlogPath, known));
		backlog = true;
	} catch {
		findings.push({ level: "warning", path: paths.backlogPath, kind: "no-backlog", detail: "no backlog file" });
	}
	const problems = findings.filter((f) => f.level === "problem");
	return {
		code: problems.length ? 1 : 0,
		out: {
			ok: problems.length === 0,
			action: "check",
			paths,
			projects: known.projects.size,
			domains: known.domains.size,
			files: known.files + (backlog ? 1 : 0),
			problems,
			warnings: findings.filter((f) => f.level === "warning"),
		},
	};
}

/** Run one command. Never throws and never exits: the caller prints and exits. */
export function run(argv: string[]): Result {
	try {
		const { words, flags } = parseArgs(argv);
		const vault = need(flags, "vault");
		if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) throw new UsageError(`no vault folder at ${vault}`);
		const [noun, verb] = words;
		if (noun === "check" && verb === undefined) return runCheck(vault);
		if (noun === "status" && verb === "add") return runStatusAdd(vault, flags);
		if (noun === "backlog" && verb) return runBacklog(vault, verb, flags);
		if (noun === "schedule" && verb === undefined) return runSchedule(vault, flags);
		if (noun === "task" && verb === "add") return runTaskAdd(vault, flags);
		if (noun === "task" && verb === "set") return runTaskSet(vault, flags);
		if (noun === "project" && verb === "set") return runProjectSet(vault, flags);
		if (noun === "status" && (verb === "edit" || verb === "remove")) return runStatusEdit(vault, verb, flags);
		if (noun === "block" && verb) return runBlock(vault, verb, flags);
		throw new UsageError(`unknown command ${JSON.stringify(words.join(" "))}`);
	} catch (e) {
		if (e instanceof Refusal) return { code: 1, out: { ok: false, refused: e.message } };
		if (e instanceof UsageError) return { code: 2, out: { ok: false, usage: e.message } };
		return { code: 1, out: { ok: false, error: e instanceof Error ? e.message : String(e) } };
	}
}
