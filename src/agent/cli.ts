// kairos-cli: the one way an agent writes Kairos files.
//
//   node dist/kairos-cli.cjs status add --vault <path> (--project <name> | --domain <name>)
//        --date YYYY-MM-DD --status active|inactive|archived
//        [--intensity 0-5] [--note <text>] [--why <text>]
//   node dist/kairos-cli.cjs backlog add    --vault <path> --line "<text [Assoc] 📅 date>"
//   node dist/kairos-cli.cjs backlog remove --vault <path> --line "<the line exactly>"
//   node dist/kairos-cli.cjs check --vault <path>
//
// Writes also take --dry-run (report, write nothing) and --expect-sha256 <hex>
// (refuse unless the file still hashes to what the caller last read).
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
	addStatus,
	checkBacklogFile,
	checkDomainLinks,
	checkEntityFile,
	removeBacklogLine,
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
}

/** The folders the vault's Kairos is set to, falling back to the plugin's defaults. */
function vaultPaths(vault: string): Paths {
	const paths: Paths = {
		projectsFolder: DEFAULT_SETTINGS.projectsFolder,
		domainsFolder: DEFAULT_SETTINGS.domainsFolder,
		backlogPath: DEFAULT_SETTINGS.backlogPath,
	};
	try {
		const raw = fs.readFileSync(nodePath.join(vault, ".obsidian", "plugins", "kairos", "data.json"), "utf8");
		const data = JSON.parse(raw) as Record<string, unknown>;
		for (const key of Object.keys(paths) as (keyof Paths)[]) {
			const v = data[key];
			if (typeof v === "string" && v.trim() !== "") paths[key] = v.replace(/^\/+|\/+$/g, "");
		}
	} catch {
		// No settings file, or one that doesn't parse: the defaults are what Kairos uses then too.
	}
	return paths;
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

const VALUE_FLAGS = new Set(["vault", "project", "domain", "date", "status", "intensity", "note", "why", "line", "expect-sha256"]);
const BOOL_FLAGS = new Set(["dry-run"]);

function parseArgs(argv: string[]): { words: string[]; flags: Map<string, string | true> } {
	const words: string[] = [];
	const flags = new Map<string, string | true>();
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

function commit(vault: string, change: Change, action: string, flags: Map<string, string | true>): Result {
	const dryRun = flags.get("dry-run") === true;
	const expect = str(flags, "expect-sha256");
	if (expect && expect !== sha256(change.before)) {
		throw new Refusal(`${change.path} changed since it was last read`);
	}
	if (!dryRun) {
		const abs = nodePath.join(vault, change.path);
		// Write beside the file and rename over it, so a reader never sees half a file.
		// The dot-name keeps Obsidian from indexing the temp file.
		const tmp = nodePath.join(nodePath.dirname(abs), `.${nodePath.basename(abs)}.kairos-cli.tmp`);
		fs.writeFileSync(tmp, change.after, "utf8");
		fs.renameSync(tmp, abs);
		if (read(vault, change.path) !== change.after) throw new Error(`${change.path} did not read back as written`);
	}
	return {
		code: 0,
		out: {
			ok: true,
			action,
			dryRun,
			file: change.path,
			summary: change.summary,
			reformatted: change.reformatted,
			beforeSha256: sha256(change.before),
			afterSha256: sha256(change.after),
			before: change.before,
			after: change.after,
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
	return commit(vault, change, "status add", flags);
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
		return commit(vault, addBacklogLine(content, paths.backlogPath, line, known), "backlog add", flags);
	}
	if (verb === "remove") {
		return commit(vault, removeBacklogLine(content, paths.backlogPath, line), "backlog remove", flags);
	}
	throw new UsageError(`unknown backlog command ${JSON.stringify(verb)}`);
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
		throw new UsageError(`unknown command ${JSON.stringify(words.join(" "))}`);
	} catch (e) {
		if (e instanceof Refusal) return { code: 1, out: { ok: false, refused: e.message } };
		if (e instanceof UsageError) return { code: 2, out: { ok: false, usage: e.message } };
		return { code: 1, out: { ok: false, error: e instanceof Error ? e.message : String(e) } };
	}
}
