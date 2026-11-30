// The vault side of Kairos's agent tools: where the vault keeps each Kairos
// file, reading them, and writing a set of changes all or none. Shared by the
// CLI (cli.ts) and the MCP server (mcp.ts); the rules for what may be written
// are in agentWrites.ts and dayWrites.ts, which never touch the disk.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import type { Domain, Project } from "../types";
import { DEFAULT_SETTINGS } from "../settingDefinitions";
import { Refusal, checkEntityFile, dayTasks, formatDailyName, isRealDate, type Change, type EntityKind, type Finding, type Known } from "./agentWrites";

export interface Paths {
	projectsFolder: string;
	domainsFolder: string;
	backlogPath: string;
	scheduleHeading: string;
}

/** The folders the vault's Kairos is set to, falling back to the plugin's defaults. */
export function vaultPaths(vault: string): Paths {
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
export function dailyNotePath(vault: string, date: string): string {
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

export function shiftDate(date: string, days: number): string {
	const d = new Date(`${date}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

// How far around the target day to look for another live copy of a task:
// carry only ever offers the most recent earlier note, so two months back and
// two weeks ahead covers every copy an agent could collide with.
export const LIVE_WINDOW = { back: 60, ahead: 14 };

/** Days other than `date` where a task with this text and association is still open or going. */
export function liveCopies(vault: string, heading: string, date: string): (text: string, assoc: string) => string[] {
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
export function markdownUnder(vault: string, folder: string): string[] {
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

export function read(vault: string, rel: string): string {
	return fs.readFileSync(nodePath.join(vault, rel), "utf8");
}

export function sha256(s: string): string {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Every project and domain Kairos would index, plus what check says about each file. */
export function scan(vault: string, paths: Paths): Known & { findings: Finding[]; files: number } {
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
export function entityFile(vault: string, folder: string, kind: EntityKind, name: string): string {
	if (name.trim() === "" || /[/\\]/.test(name)) throw new Refusal(`${JSON.stringify(name)} is not a ${kind} name`);
	const hits = markdownUnder(vault, folder).filter((rel) => nodePath.posix.basename(rel, ".md") === name);
	if (hits.length === 0) throw new Refusal(`no Kairos ${kind} file named ${JSON.stringify(name)} under ${folder}`);
	if (hits.length > 1) throw new Refusal(`${hits.length} files are named ${JSON.stringify(name)} under ${folder}`);
	return hits[0]!;
}

/** Write a file beside itself and rename it over, so a reader never sees half a file. */
export function writeAtomic(vault: string, rel: string, text: string): void {
	const abs = nodePath.join(vault, rel);
	// The dot-name keeps Obsidian from indexing the temp file.
	const tmp = nodePath.join(nodePath.dirname(abs), `.${nodePath.basename(abs)}.kairos-cli.tmp`);
	fs.writeFileSync(tmp, text, "utf8");
	fs.renameSync(tmp, abs);
	if (read(vault, rel) !== text) throw new Error(`${rel} did not read back as written`);
}

/** The day's note, which must already exist: making one from its template is Kairos's job. */
export function dayNote(vault: string, date: string): { rel: string; content: string } {
	if (!isRealDate(date)) throw new Refusal(`date must be a real YYYY-MM-DD date, not ${JSON.stringify(date)}`);
	const rel = dailyNotePath(vault, date);
	if (!fs.existsSync(nodePath.join(vault, rel))) throw new Refusal(`no daily note for ${date} at ${rel}; open that day in Kairos first`);
	return { rel, content: read(vault, rel) };
}

/**
 * Write a set of changes all or none, after checking each file still holds what
 * the change was computed from. When a later write fails, the files already
 * written are put back as they were. `expect` maps a file to the sha256 the
 * caller last read it at; a file that has moved on since is refused.
 */
export function writeChanges(vault: string, changes: Change[], opts: { dryRun?: boolean; expect?: Record<string, string> } = {}): void {
	for (const [rel, hash] of Object.entries(opts.expect ?? {})) {
		const c = changes.find((x) => x.path === rel);
		if (!c) throw new Refusal(`expected a hash for ${rel}, which this change doesn't touch`);
		if (hash !== sha256(c.before)) throw new Refusal(`${rel} changed since it was last read`);
	}
	if (opts.dryRun) return;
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

// ─── git ──────────────────────────────────────────────────────
//
// When the vault is a git repository and the caller asks, each write is one
// commit holding only the files it touched, with its receipt as the message, so
// any write can be reverted on its own. Edits already sitting uncommitted in
// those files (the user's, or another tool's) are committed first by themselves, so a
// write's commit never carries anyone else's change.

function git(vault: string, args: string[]): { ok: boolean; out: string } {
	for (let attempt = 0; ; attempt++) {
		try {
			return { ok: true, out: execFileSync("git", ["-C", vault, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
		} catch (e) {
			const err = (e as { stderr?: string }).stderr ?? String(e);
			// Another writer (another tool, a session) holds the index: wait a moment and try again.
			if (/index\.lock/.test(err) && attempt < 10) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
				continue;
			}
			return { ok: false, out: err.trim() };
		}
	}
}

/** Whether `vault` is the top of a git work tree. */
export function isGitVault(vault: string): boolean {
	const r = git(vault, ["rev-parse", "--show-toplevel"]);
	return r.ok && nodePath.resolve(r.out.trim()) === fs.realpathSync(vault);
}

/** Commit what is already uncommitted in these files, on its own. Returns the commit, or null if there was nothing. */
export function commitPending(vault: string, rels: string[]): string | null {
	const status = git(vault, ["-c", "core.quotepath=false", "status", "--porcelain", "--", ...rels]);
	const dirty = status.ok ? status.out.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("??")) : [];
	if (dirty.length === 0) return null;
	const tracked = rels.filter((r) => dirty.some((l) => l.slice(3) === r || l.slice(3).replace(/^"|"$/g, "") === r));
	const r = git(vault, ["commit", "-q", "-m", "Edits before a Kairos write", "--", ...(tracked.length ? tracked : rels)]);
	return r.ok ? git(vault, ["rev-parse", "HEAD"]).out.trim() : null;
}

/** Commit exactly these files with this message. Returns the commit, or the reason it couldn't be made. */
export function commitFiles(vault: string, rels: string[], message: string): { commit: string } | { commitError: string } {
	const add = git(vault, ["add", "--", ...rels]);
	if (!add.ok) return { commitError: add.out.slice(0, 300) };
	const r = git(vault, ["commit", "-q", "-m", message, "--", ...rels]);
	if (!r.ok) return { commitError: r.out.slice(0, 300) };
	return { commit: git(vault, ["rev-parse", "HEAD"]).out.trim() };
}
