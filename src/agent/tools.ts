// The Kairos tools an agent calls, as one table: each has a name, what it's
// for, the JSON Schema of its arguments and a handler. The MCP server (mcp.ts)
// lists and calls them, and `kairos-cli call <tool> '<json>'` runs one, so a
// script and a Claude session make exactly the same change.
//
// Reads return what Kairos would show. Writes compute every file change through
// the rules in agentWrites.ts and dayWrites.ts, write them all or none, and
// return a short receipt: what changed, a small diff per file, and the hashes
// before and after. Every write takes dry_run (compute and report, write
// nothing) and expect_sha256 ({path: hash} from a read, refused if the file
// moved on since).

import * as fs from "node:fs";
import * as nodePath from "node:path";
import {
	Refusal,
	addBacklogLine,
	addBlock,
	addDayTask,
	addStatus,
	checkBacklogFile,
	checkDomainLinks,
	editInfo,
	editStatus,
	moveBlock,
	removeBacklogLine,
	removeStatus,
	scheduleBacklogLine,
	setDayTask,
	type Change,
	type EntityKind,
} from "./agentWrites";
import {
	addBlockNote,
	deleteDayBlock,
	editBacklogLine,
	findTask,
	moveBacklogLine,
	moveBlockToDay,
	moveDayTask,
	removeDayTask,
	unscheduleDayTask,
	writeEntitySection,
	type BacklogPlace,
} from "./dayWrites";
import { findTasks, leftFrom, listProjects, localToday, readBacklog, readDay, readDays, readProject, resolveDate } from "./reads";
import { commitFiles, commitPending, dailyNotePath, entityFile, isGitVault, liveCopies, read, scan, sha256, shiftDate, vaultPaths, writeChanges } from "./vault";
import { parseSchedule } from "../parser";

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;

export interface Options {
	/** Make a missing daily note from the Daily Notes template before writing to it. */
	createDays?: boolean;
	/** Where receipts are kept for undo; in memory only when absent. */
	journal?: string;
	/** Commit each write in the vault's git, when the vault is a git repository. */
	gitCommit?: boolean;
	/** For tests: what "today" is. */
	today?: string;
}

export interface Tool {
	name: string;
	description: string;
	inputSchema: Schema;
	write: boolean;
	run(vault: string, args: Args, opts: Options): unknown;
}

// ─── argument helpers ─────────────────────────────────────────

function str(args: Args, key: string): string | undefined {
	const v = args[key];
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new Refusal(`${key} must be text`);
	return v;
}

function need(args: Args, key: string): string {
	const v = str(args, key);
	if (v === undefined || v.trim() === "") throw new Refusal(`${key} is required`);
	return v;
}

const STATUS_CODES: Record<string, string> = { open: " ", going: "/", done: "x" };

function taskStatus(args: Args, fallback?: string): string {
	const v = str(args, "status") ?? fallback;
	if (v === undefined) throw new Refusal("status is required: open, going or done");
	const code = STATUS_CODES[v];
	if (code === undefined) throw new Refusal(`status is open, going or done, not ${JSON.stringify(v)}`);
	return code;
}

function dateArg(args: Args, key: string, opts: Options, fallback = "today"): string {
	return resolveDate(str(args, key) ?? fallback, opts.today ?? localToday());
}

function entityKind(args: Args): EntityKind {
	const k = str(args, "kind") ?? "project";
	if (k !== "project" && k !== "domain") throw new Refusal(`kind is project or domain, not ${JSON.stringify(k)}`);
	return k;
}

// ─── shared schema parts ──────────────────────────────────────

const S = {
	date: { type: "string", description: "YYYY-MM-DD, or today, tomorrow, yesterday. Defaults to today." },
	block: { type: "string", description: "A block by its start time (\"09:30\"), or \"Unscheduled\". Optional when the task's text is unique in the day." },
	taskLine: { type: "string", description: "The task as the day lists it: its text, then its own [Project] or [D:Domain] tag if it has one, no checkbox. The `line` a read returns." },
	status: { type: "string", enum: ["open", "going", "done"], description: "open (not started), going (still going, carries to the next day), done." },
	backlogLine: { type: "string", description: "A backlog entry exactly as it is written, without its \"- \": the `line` backlog returns." },
	project: { type: "string", description: "The project's (or domain's) name: its filename, not an alias." },
	kind: { type: "string", enum: ["project", "domain"], description: "Defaults to project." },
	dryRun: { type: "boolean", description: "Compute the change and report it, but write nothing." },
	expect: { type: "object", additionalProperties: { type: "string" }, description: "{vault path: sha256} from your read; the write is refused if a file changed since." },
};

function schema(props: Record<string, unknown>, required: string[] = [], write = true): Schema {
	return {
		type: "object",
		properties: write ? { ...props, dry_run: S.dryRun, expect_sha256: S.expect } : props,
		required,
		additionalProperties: false,
	};
}

// ─── the vault around a write ─────────────────────────────────

const TEMPLATE_TOKEN = /\{\{\s*(date|title|time)(?::[^}]*)?\s*\}\}/g;

/** The day's note, made from the Daily Notes template first when allowed. */
function dayFile(vault: string, date: string, opts: Options, made: Change[]): { content: string; path: string } {
	const rel = dailyNotePath(vault, date);
	const abs = nodePath.join(vault, rel);
	const pending = made.find((c) => c.path === rel);
	if (pending) return { content: pending.after, path: rel };
	if (fs.existsSync(abs)) return { content: read(vault, rel), path: rel };
	if (!opts.createDays) throw new Refusal(`no daily note for ${date} at ${rel}; open that day in Kairos first`);
	let template = "";
	try {
		const data = JSON.parse(fs.readFileSync(nodePath.join(vault, ".obsidian", "daily-notes.json"), "utf8")) as Record<string, unknown>;
		if (typeof data.template === "string" && data.template.trim() !== "") {
			const t = data.template.trim().replace(/\.md$/, "");
			template = read(vault, `${t}.md`);
		}
	} catch {
		throw new Refusal(`no daily note for ${date}, and its template couldn't be read`);
	}
	const stem = nodePath.posix.basename(rel, ".md");
	const filled = template.replace(TEMPLATE_TOKEN, (_m, k: string) => (k === "date" ? date : k === "title" ? stem : "00:00"));
	if (/\{\{|<%/.test(filled)) throw new Refusal(`the daily note template has fields only Obsidian can fill; open ${date} in Kairos first`);
	// A creation is a change from nothing; the write below makes it with the rest.
	const created: Change = { path: rel, summary: `made ${rel} from the template`, before: "", after: filled, reformatted: false };
	made.push(created);
	return { content: filled, path: rel };
}

/** Fold changes to the same file into one, in order: the last `after` wins, the first `before` stays. */
function merge(changes: Change[]): Change[] {
	const out: Change[] = [];
	for (const c of changes) {
		const prev = out.find((o) => o.path === c.path);
		if (!prev) out.push({ ...c });
		else {
			prev.after = c.after;
			prev.summary = prev.before === "" ? c.summary : `${prev.summary}; ${c.summary}`;
			prev.reformatted ||= c.reformatted;
		}
	}
	return out;
}

/** The changed lines of a file, with a line of context, short enough to read. */
export function shortDiff(before: string, after: string, max = 24): string {
	const a = before.split("\n");
	const b = after.split("\n");
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	let ja = a.length;
	let jb = b.length;
	while (ja > i && jb > i && a[ja - 1] === b[jb - 1]) {
		ja--;
		jb--;
	}
	const out: string[] = [];
	if (i > 0) out.push(`  ${a[i - 1]}`);
	for (const l of a.slice(i, ja)) out.push(`- ${l}`);
	for (const l of b.slice(i, jb)) out.push(`+ ${l}`);
	if (jb < b.length) out.push(`  ${b[jb]}`);
	if (out.length > max) return [...out.slice(0, max), `… ${out.length - max} more lines`].join("\n");
	return out.join("\n");
}

// Receipts kept for undo: in memory for this process, and in the journal file when set.
const memory = new Map<string, Change[]>();

function newId(): string {
	return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function journalWrite(opts: Options, id: string, action: string, changes: Change[]): void {
	memory.set(id, changes);
	if (!opts.journal) return;
	fs.mkdirSync(nodePath.dirname(opts.journal), { recursive: true });
	fs.appendFileSync(opts.journal, JSON.stringify({ id, at: new Date().toISOString(), action, changes }) + "\n", { mode: 0o600 });
}

function journalRead(opts: Options, id: string): Change[] | undefined {
	if (memory.has(id)) return memory.get(id);
	if (!opts.journal || !fs.existsSync(opts.journal)) return undefined;
	for (const line of fs.readFileSync(opts.journal, "utf8").split("\n").reverse()) {
		if (!line.includes(id)) continue;
		try {
			const rec = JSON.parse(line) as { id: string; changes: Change[] };
			if (rec.id === id) return rec.changes;
		} catch {
			// a torn line: skip it
		}
	}
	return undefined;
}

/** Write the changes all or none and say what changed. */
function commit(vault: string, action: string, changes: Change[], args: Args, opts: Options) {
	const merged = merge(changes);
	const dryRun = args.dry_run === true;
	const expect = args.expect_sha256 as Record<string, string> | undefined;
	if (expect !== undefined && (typeof expect !== "object" || Object.values(expect).some((v) => typeof v !== "string"))) {
		throw new Refusal("expect_sha256 is {path: sha256}");
	}
	for (const c of merged) {
		if (c.before === "" && !dryRun) {
			// A note made from the template: write it only if it still doesn't exist.
			if (fs.existsSync(nodePath.join(vault, c.path))) throw new Refusal(`${c.path} appeared while this ran`);
			fs.mkdirSync(nodePath.dirname(nodePath.join(vault, c.path)), { recursive: true });
			fs.writeFileSync(nodePath.join(vault, c.path), "", { flag: "wx" });
		}
	}
	const useGit = !dryRun && opts.gitCommit === true && isGitVault(vault);
	const before = useGit ? commitPending(vault, merged.filter((c) => c.before !== "").map((c) => c.path)) : null;
	try {
		writeChanges(vault, merged, { dryRun, ...(expect ? { expect } : {}) });
	} catch (e) {
		for (const c of merged) if (c.before === "" && !dryRun && read(vault, c.path) === "") fs.unlinkSync(nodePath.join(vault, c.path));
		throw e;
	}
	const id = dryRun ? undefined : newId();
	if (id) journalWrite(opts, id, action, merged);
	const summary = merged.map((c) => c.summary).filter((s, i, all) => all.indexOf(s) === i).join("; ");
	const git = useGit ? commitFiles(vault, merged.map((c) => c.path), `Kairos: ${summary}\n\nTool: ${action}\nReceipt: ${id}`) : undefined;
	return {
		ok: true,
		done: !dryRun,
		...(id ? { receipt: id } : {}),
		...(git ?? {}),
		...(before ? { committedFirst: before } : {}),
		action,
		summary,
		files: merged.map((c) => ({
			path: c.path,
			...(c.before === "" ? { created: true } : {}),
			...(c.reformatted ? { reformatted: true } : {}),
			beforeSha256: sha256(c.before),
			afterSha256: sha256(c.after),
			diff: shortDiff(c.before, c.after),
		})),
	};
}

/** The block ref (start time or Unscheduled) a task is in, found by its text when none is given. */
function blockOf(content: string, path: string, heading: string, line: string, block?: string): string {
	if (block !== undefined && block.trim() !== "") return block;
	const { owner } = findTask(parseSchedule(content, path, heading), path, line);
	if (!owner.time) return owner.title;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(Math.floor(owner.time.start / 60))}:${p(owner.time.start % 60)}`;
}

function backlogFile(vault: string): { content: string; path: string } {
	const p = vaultPaths(vault).backlogPath;
	try {
		return { content: read(vault, p), path: p };
	} catch {
		throw new Refusal(`no backlog file at ${p}`);
	}
}

function namedEntity(vault: string, args: Args): { kind: EntityKind; rel: string } {
	const paths = vaultPaths(vault);
	const kind = entityKind(args);
	return { kind, rel: entityFile(vault, kind === "project" ? paths.projectsFolder : paths.domainsFolder, kind, need(args, "name")) };
}

function place(args: Args): BacklogPlace {
	const to = str(args, "to");
	return {
		...(to !== undefined ? { to: to as "top" | "bottom" } : {}),
		...(str(args, "before") !== undefined ? { before: str(args, "before") } : {}),
		...(str(args, "after") !== undefined ? { after: str(args, "after") } : {}),
	};
}

function localStamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${localToday(d)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ─── the tools ────────────────────────────────────────────────

export const TOOLS: Tool[] = [
	// ── reads ──
	{
		name: "day",
		write: false,
		description:
			"Read one day's plan: its blocks (time, title, project tag) with the tasks in each (status open/going/done/cancelled) and notes, plus counts. Each task's `line` and each block's `block` are what writes take. With left_from, also lists what the most recent earlier day left open that this day doesn't have yet.",
		inputSchema: schema({ date: S.date, left_from: { type: "boolean", description: "Also list the earlier day's leftovers." } }, [], false),
		run: (vault, args, opts) => {
			const date = dateArg(args, "date", opts);
			return { ...readDay(vault, date), ...(args.left_from === true ? { leftFrom: leftFrom(vault, date) } : {}) };
		},
	},
	{
		name: "days",
		write: false,
		description: "Read a run of days (up to 31), oldest first, each as day gives it. For a week's plan or what happened over a stretch.",
		inputSchema: schema({ from: S.date, to: S.date }, ["from", "to"], false),
		run: (vault, args, opts) => readDays(vault, dateArg(args, "from", opts), dateArg(args, "to", opts)),
	},
	{
		name: "find_tasks",
		write: false,
		description: "Find tasks by words in their text across days, newest first: which day and block a task is on and its status. Defaults to two weeks back through two weeks ahead.",
		inputSchema: schema(
			{
				text: { type: "string", description: "Words the task's text contains (any case)." },
				from: S.date,
				to: S.date,
				status: { type: "string", enum: ["open", "going", "done", "cancelled"] },
			},
			["text"],
			false,
		),
		run: (vault, args, opts) => {
			const today = opts.today ?? localToday();
			return findTasks(vault, {
				text: need(args, "text"),
				from: str(args, "from") ? dateArg(args, "from", opts) : shiftDate(today, -14),
				to: str(args, "to") ? dateArg(args, "to", opts) : shiftDate(today, 14),
				...(str(args, "status") ? { status: str(args, "status") } : {}),
			});
		},
	},
	{
		name: "projects",
		write: false,
		description:
			"List projects (and domains) with their status today, intensity 0-5, intention for this stretch and since when, highest intensity first. A project under an inactive domain shows effectiveStatus. Defaults to active projects.",
		inputSchema: schema(
			{
				status: { type: "string", enum: ["active", "inactive", "archived", "all"], description: "Defaults to active." },
				kind: { type: "string", enum: ["project", "domain", "all"], description: "Defaults to project." },
			},
			[],
			false,
		),
		run: (vault, args, opts) =>
			listProjects(vault, {
				...(str(args, "status") ? { status: str(args, "status") } : {}),
				...(str(args, "kind") ? { kind: str(args, "kind") as "project" } : {}),
				...(opts.today ? { today: opts.today } : {}),
			}),
	},
	{
		name: "project",
		write: false,
		description: "Read one project or domain: its current state, its whole status history, and the headings of its notes (with body, the notes themselves). Finds it by name or alias.",
		inputSchema: schema({ name: { type: "string" }, kind: S.kind, body: { type: "boolean", description: "Include the notes under the frontmatter." } }, ["name"], false),
		run: (vault, args, opts) => readProject(vault, { name: need(args, "name"), kind: entityKind(args), body: args.body === true, ...(opts.today ? { today: opts.today } : {}) }),
	},
	{
		name: "backlog",
		write: false,
		description: "Read the backlog: intentions not yet given a day, in order, each with its exact `line`, tag and resurface date (due when it has come). Filter by tag or words. Read this before adding a task: most work already has an entry, and scheduling it moves the entry.",
		inputSchema: schema({ tag: { type: "string", description: "A project name or D:Domain." }, text: { type: "string" } }, [], false),
		run: (vault, args, opts) => readBacklog(vault, { ...(str(args, "tag") ? { tag: str(args, "tag") } : {}), ...(str(args, "text") ? { text: str(args, "text") } : {}), ...(opts.today ? { today: opts.today } : {}) }),
	},
	{
		name: "check",
		write: false,
		description: "Check the Kairos files the way the plugin reads them: problems (what Kairos flags or can't read) and warnings (what it would re-lay out on its next edit).",
		inputSchema: schema({}, [], false),
		run: (vault) => {
			const paths = vaultPaths(vault);
			const known = scan(vault, paths);
			const findings = [...known.findings, ...checkDomainLinks(known)];
			try {
				findings.push(...checkBacklogFile(read(vault, paths.backlogPath), paths.backlogPath, known));
			} catch {
				findings.push({ level: "warning", path: paths.backlogPath, kind: "no-backlog", detail: "no backlog file" });
			}
			return { ok: !findings.some((f) => f.level === "problem"), projects: known.projects.size, domains: known.domains.size, problems: findings.filter((f) => f.level === "problem"), warnings: findings.filter((f) => f.level === "warning") };
		},
	},

	// ── day tasks ──
	{
		name: "task_add",
		write: true,
		description:
			"Add a new task to a day, in a block or Unscheduled. Only for work with no backlog entry (use backlog_schedule for those). Refused if the day already has it, or it's still open on another day nearby (move that one instead).",
		inputSchema: schema({ date: S.date, block: { ...S.block, description: "A block's start time, or Unscheduled (the default)." }, line: { type: "string", description: "The task text, optionally ending in its [Project] or [D:Domain] tag." }, status: { ...S.status, description: "Defaults to open." } }, ["line"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const date = dateArg(args, "date", opts);
			const made: Change[] = [];
			const day = dayFile(vault, date, opts, made);
			const c = addDayTask(day.content, day.path, paths.scheduleHeading, { line: need(args, "line"), block: str(args, "block") || "Unscheduled", status: taskStatus(args, "open") }, scan(vault, paths), liveCopies(vault, paths.scheduleHeading, date));
			return commit(vault, "task add", [...made, c], args, opts);
		},
	},
	{
		name: "task_set",
		write: true,
		description: "Tick or untick a task already in a day, on any day: done, going (still going) or open. Use this for \"I did X\" rather than adding a second copy.",
		inputSchema: schema({ date: S.date, line: S.taskLine, block: S.block, status: S.status }, ["line", "status"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const day = dayFile(vault, dateArg(args, "date", opts), { ...opts, createDays: false }, []);
			const line = need(args, "line");
			const block = blockOf(day.content, day.path, paths.scheduleHeading, line, str(args, "block"));
			return commit(vault, "task set", [setDayTask(day.content, day.path, paths.scheduleHeading, { line, block, status: taskStatus(args) })], args, opts);
		},
	},
	{
		name: "task_move",
		write: true,
		description:
			"Move a task to another block of its day, or defer it to another day (a move, as Kairos carries, never a copy). Its status, note and project go with it. On another day it lands in Unscheduled unless to_block names a block there.",
		inputSchema: schema({ date: S.date, line: S.taskLine, block: S.block, to_date: { ...S.date, description: "The day it goes to; defaults to the same day." }, to_block: { type: "string", description: "A block's start time on the target day, or Unscheduled (the default)." } }, ["line"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const date = dateArg(args, "date", opts);
			const made: Change[] = [];
			const from = dayFile(vault, date, { ...opts, createDays: false }, made);
			const toDate = str(args, "to_date") ? dateArg(args, "to_date", opts) : date;
			if (toDate === date && !str(args, "to_block")) throw new Refusal("say where it goes: to_date, to_block, or both");
			const to = toDate === date ? null : dayFile(vault, toDate, opts, made);
			const block = str(args, "block");
			const changes = moveDayTask(from, to, paths.scheduleHeading, { line: need(args, "line"), ...(block ? { block } : {}), ...(str(args, "to_block") ? { toBlock: str(args, "to_block") } : {}) });
			return commit(vault, "task move", [...made, ...changes], args, opts);
		},
	},
	{
		name: "task_remove",
		write: true,
		description: "Delete a task from a day for good. To put it back in the backlog instead, use task_to_backlog; to defer it, task_move.",
		inputSchema: schema({ date: S.date, line: S.taskLine, block: S.block }, ["line"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const day = dayFile(vault, dateArg(args, "date", opts), { ...opts, createDays: false }, []);
			const block = str(args, "block");
			return commit(vault, "task remove", [removeDayTask(day, paths.scheduleHeading, { line: need(args, "line"), ...(block ? { block } : {}) })], args, opts);
		},
	},
	{
		name: "task_to_backlog",
		write: true,
		description: "Send a day's task back to the backlog (Kairos's Move to backlog): it leaves the day and becomes a backlog entry with its text and project.",
		inputSchema: schema({ date: S.date, line: S.taskLine, block: S.block }, ["line"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const day = dayFile(vault, dateArg(args, "date", opts), { ...opts, createDays: false }, []);
			const block = str(args, "block");
			return commit(vault, "task to backlog", unscheduleDayTask(day, backlogFile(vault), paths.scheduleHeading, { line: need(args, "line"), ...(block ? { block } : {}) }, scan(vault, paths)), args, opts);
		},
	},

	// ── blocks ──
	{
		name: "block_add",
		write: true,
		description: "Add a time block to a day: planned time, or time that already happened. Refused if it overlaps another block.",
		inputSchema: schema({ date: S.date, time: { type: "string", description: "\"09:00-10:30\"." }, title: { type: "string", description: "The block's title, optionally ending in its [Project] or [D:Domain] tag." } }, ["time", "title"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const made: Change[] = [];
			const day = dayFile(vault, dateArg(args, "date", opts), opts, made);
			return commit(vault, "block add", [...made, addBlock(day.content, day.path, paths.scheduleHeading, { time: need(args, "time"), title: need(args, "title") }, scan(vault, paths))], args, opts);
		},
	},
	{
		name: "block_move",
		write: true,
		description: "Move or resize a block: give time to retime it on its day (\"13:00-14:30\"), to_date to move it with its tasks and notes to another day, or both. Use it to make the plan say when the time really was.",
		inputSchema: schema({ date: S.date, block: { type: "string", description: "The block's start time now." }, time: { type: "string", description: "Its new time, \"HH:MM-HH:MM\"." }, to_date: S.date }, ["block"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const date = dateArg(args, "date", opts);
			const made: Change[] = [];
			const from = dayFile(vault, date, { ...opts, createDays: false }, made);
			const toDate = str(args, "to_date") ? dateArg(args, "to_date", opts) : date;
			const time = str(args, "time");
			if (toDate === date) {
				if (!time) throw new Refusal("say where it goes: time, to_date, or both");
				return commit(vault, "block move", [moveBlock(from.content, from.path, paths.scheduleHeading, { block: need(args, "block"), time })], args, opts);
			}
			const to = dayFile(vault, toDate, opts, made);
			return commit(vault, "block move", [...made, ...moveBlockToDay(from, to, paths.scheduleHeading, { block: need(args, "block"), ...(time ? { time } : {}) })], args, opts);
		},
	},
	{
		name: "block_delete",
		write: true,
		description: "Delete a block. Its tasks aren't lost: as in Kairos they move to the day's Unscheduled list. Its notes go with it.",
		inputSchema: schema({ date: S.date, block: { type: "string", description: "The block's start time." } }, ["block"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const day = dayFile(vault, dateArg(args, "date", opts), { ...opts, createDays: false }, []);
			return commit(vault, "block delete", [deleteDayBlock(day, paths.scheduleHeading, { block: need(args, "block") })], args, opts);
		},
	},
	{
		name: "block_note",
		write: true,
		description: "Note what actually happened in a block: a line with no checkbox under it, after its tasks (a record, not a to-do).",
		inputSchema: schema({ date: S.date, block: { type: "string", description: "The block's start time, or Unscheduled." }, text: { type: "string" } }, ["block", "text"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const day = dayFile(vault, dateArg(args, "date", opts), { ...opts, createDays: false }, []);
			return commit(vault, "block note", [addBlockNote(day, paths.scheduleHeading, { block: need(args, "block"), text: need(args, "text") })], args, opts);
		},
	},

	// ── backlog ──
	{
		name: "backlog_add",
		write: true,
		description: "Add an intention to the backlog, at the bottom unless to/before/after say where. Form: \"text [Project] 📅 YYYY-MM-DD\", the tag and resurface date optional.",
		inputSchema: schema({ line: { type: "string" }, to: { type: "string", enum: ["top", "bottom"] }, before: S.backlogLine, after: S.backlogLine }, ["line"]),
		run: (vault, args, opts) => {
			const b = backlogFile(vault);
			const added = addBacklogLine(b.content, b.path, need(args, "line"), scan(vault, vaultPaths(vault)));
			const where = place(args);
			const changes = [added];
			if (where.before !== undefined || where.after !== undefined || where.to === "top") {
				changes.push(moveBacklogLine(added.after, b.path, { line: need(args, "line"), ...where }));
			}
			return commit(vault, "backlog add", changes, args, opts);
		},
	},
	{
		name: "backlog_remove",
		write: true,
		description: "Remove one backlog entry, named by its line exactly. To give it a day instead, use backlog_schedule.",
		inputSchema: schema({ line: S.backlogLine }, ["line"]),
		run: (vault, args, opts) => {
			const b = backlogFile(vault);
			return commit(vault, "backlog remove", [removeBacklogLine(b.content, b.path, need(args, "line"))], args, opts);
		},
	},
	{
		name: "backlog_schedule",
		write: true,
		description: "Give a backlog entry a day: the entry leaves the backlog and becomes a task in that day's block (or Unscheduled), both files written together.",
		inputSchema: schema({ line: S.backlogLine, date: S.date, block: { type: "string", description: "A block's start time, or Unscheduled (the default)." }, status: { ...S.status, description: "Defaults to open." } }, ["line"]),
		run: (vault, args, opts) => {
			const paths = vaultPaths(vault);
			const date = dateArg(args, "date", opts);
			const made: Change[] = [];
			const day = dayFile(vault, date, opts, made);
			const changes = scheduleBacklogLine(backlogFile(vault), { ...day, heading: paths.scheduleHeading }, { line: need(args, "line"), block: str(args, "block") || "Unscheduled", status: taskStatus(args, "open") }, scan(vault, paths), liveCopies(vault, paths.scheduleHeading, date));
			return commit(vault, "backlog schedule", [...made, ...changes], args, opts);
		},
	},
	{
		name: "backlog_move",
		write: true,
		description: "Put a backlog entry somewhere else in the list: to top or bottom, or before or after another entry.",
		inputSchema: schema({ line: S.backlogLine, to: { type: "string", enum: ["top", "bottom"] }, before: S.backlogLine, after: S.backlogLine }, ["line"]),
		run: (vault, args, opts) => {
			const b = backlogFile(vault);
			return commit(vault, "backlog move", [moveBacklogLine(b.content, b.path, { line: need(args, "line"), ...place(args) })], args, opts);
		},
	},
	{
		name: "backlog_edit",
		write: true,
		description: "Reword a backlog entry, change its tag, or set or clear its resurface date, keeping its place in the list.",
		inputSchema: schema({ line: S.backlogLine, new_line: { type: "string", description: "The entry as it should read: \"text [Project] 📅 YYYY-MM-DD\"." } }, ["line", "new_line"]),
		run: (vault, args, opts) => {
			const b = backlogFile(vault);
			return commit(vault, "backlog edit", [editBacklogLine(b.content, b.path, { line: need(args, "line"), newLine: need(args, "new_line") }, scan(vault, vaultPaths(vault)))], args, opts);
		},
	},

	// ── projects and domains ──
	{
		name: "project_status",
		write: true,
		description:
			"Record a change in a project's (or domain's) state from a date on: paused (inactive), dropped (archived), back on (active), more or less time (intensity 0-5), or a new intention for this stretch. Omit status to keep the current one and change only intensity or intention. Only what the user said: intensity, intention and why are theirs.",
		inputSchema: schema(
			{
				name: S.project,
				kind: S.kind,
				date: { ...S.date, description: "The day it took effect. Defaults to today." },
				status: { type: "string", enum: ["active", "inactive", "archived"], description: "Defaults to the current status." },
				intensity: { type: "integer", minimum: 0, maximum: 5 },
				intention: { type: "string", description: "What the user means to do with it over this stretch, in their words." },
				why: { type: "string", description: "What moved it into this state, in the user's words." },
			},
			["name"],
		),
		run: (vault, args, opts) => {
			const { kind, rel } = namedEntity(vault, args);
			const date = dateArg(args, "date", opts);
			let status = str(args, "status");
			if (status === undefined) status = readProject(vault, { name: need(args, "name"), kind, today: date }).status;
			const intensity = args.intensity;
			if (intensity !== undefined && (typeof intensity !== "number" || !Number.isInteger(intensity))) throw new Refusal("intensity is a whole number from 0 to 5");
			const c = addStatus(read(vault, rel), rel, kind, {
				date,
				status,
				...(intensity !== undefined ? { intensity } : {}),
				...(str(args, "intention") !== undefined ? { note: str(args, "intention") } : {}),
				...(str(args, "why") !== undefined ? { why: str(args, "why") } : {}),
			});
			return commit(vault, "project status", [c], args, opts);
		},
	},
	{
		name: "project_status_edit",
		write: true,
		description: "Correct or remove a past status record, named by its date, when the user says it was wrong. remove: true deletes it; otherwise give the fields to change (intensity null or intention/why \"\" clears).",
		inputSchema: schema(
			{
				name: S.project,
				kind: S.kind,
				date: { type: "string", description: "The record's date as it is now (YYYY-MM-DD)." },
				remove: { type: "boolean" },
				new_date: { type: "string" },
				status: { type: "string", enum: ["active", "inactive", "archived"] },
				intensity: { type: ["integer", "null"], minimum: 0, maximum: 5 },
				intention: { type: "string" },
				why: { type: "string" },
			},
			["name", "date"],
		),
		run: (vault, args, opts) => {
			const { kind, rel } = namedEntity(vault, args);
			const date = need(args, "date");
			if (args.remove === true) return commit(vault, "project status remove", [removeStatus(read(vault, rel), rel, kind, date)], args, opts);
			const intensity = args.intensity;
			if (intensity !== undefined && intensity !== null && (typeof intensity !== "number" || !Number.isInteger(intensity))) throw new Refusal("intensity is a whole number from 0 to 5, or null");
			const c = editStatus(read(vault, rel), rel, kind, {
				date,
				...(str(args, "new_date") !== undefined ? { newDate: str(args, "new_date") } : {}),
				...(str(args, "status") !== undefined ? { status: str(args, "status") } : {}),
				...(intensity !== undefined ? { intensity: intensity } : {}),
				...(str(args, "intention") !== undefined ? { note: str(args, "intention") } : {}),
				...(str(args, "why") !== undefined ? { why: str(args, "why") } : {}),
			});
			return commit(vault, "project status edit", [c], args, opts);
		},
	},
	{
		name: "project_info",
		write: true,
		description: "Change a project's description, aliases, domain or Grid rollup (a domain's description or aliases). Its name is its filename and isn't changed here.",
		inputSchema: schema(
			{
				name: S.project,
				kind: S.kind,
				description: { type: "string", description: "\"\" clears it." },
				add_aliases: { type: "array", items: { type: "string" } },
				remove_aliases: { type: "array", items: { type: "string" } },
				domain: { type: ["string", "null"], description: "A domain by name or alias; null clears it." },
				rollup: { type: "boolean" },
			},
			["name"],
		),
		run: (vault, args, opts) => {
			const { kind, rel } = namedEntity(vault, args);
			const list = (k: string) => {
				const v = args[k];
				if (v === undefined) return undefined;
				if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Refusal(`${k} is a list of names`);
				return v as string[];
			};
			const c = editInfo(read(vault, rel), rel, kind, {
				...(str(args, "description") !== undefined ? { description: str(args, "description") } : {}),
				...(list("add_aliases") ? { addAliases: list("add_aliases") } : {}),
				...(list("remove_aliases") ? { removeAliases: list("remove_aliases") } : {}),
				...(args.domain !== undefined ? { domain: args.domain === null ? null : need(args, "domain") } : {}),
				...(typeof args.rollup === "boolean" ? { rollup: args.rollup } : {}),
			}, scan(vault, vaultPaths(vault)));
			return commit(vault, "project info", [c], args, opts);
		},
	},
	{
		name: "project_section",
		write: true,
		description:
			"Write a section of a project's notes, under its frontmatter: \"## section\", or \"### section\" under \"## under\" (made if missing), such as Where I stopped or Next. append adds after what is there; replace swaps it, and only ever replaces text that is all inside AI markers, since unmarked text is the user's own. by wraps the text in AI-writing markers (an Obsidian comment pair naming the writer).",
		inputSchema: schema(
			{
				name: S.project,
				kind: S.kind,
				section: { type: "string", description: "The heading's text, without #s." },
				under: { type: "string", description: "The ## heading it sits under, if it's a ### section." },
				text: { type: "string" },
				mode: { type: "string", enum: ["append", "replace"], description: "Defaults to append." },
				by: { type: "string", description: "The writer's name for the AI marker, e.g. \"Claude Opus 5.5\"." },
			},
			["name", "section", "text"],
		),
		run: (vault, args, opts) => {
			const { kind, rel } = namedEntity(vault, args);
			const mode = str(args, "mode");
			const c = writeEntitySection(read(vault, rel), rel, kind, {
				section: need(args, "section"),
				...(str(args, "under") ? { under: str(args, "under") } : {}),
				text: need(args, "text"),
				...(mode ? { mode: mode as "append" } : {}),
				...(str(args, "by") ? { by: str(args, "by"), stamp: localStamp() } : {}),
			});
			return commit(vault, "project section", [c], args, opts);
		},
	},

	// ── undo ──
	{
		name: "undo",
		write: true,
		description: "Undo a write by its receipt id, putting each file back as it was. Refused for any file that has changed since (undo the later write first).",
		inputSchema: schema({ receipt: { type: "string" } }, ["receipt"]),
		run: (vault, args, opts) => {
			const id = need(args, "receipt");
			const changes = journalRead(opts, id);
			if (!changes) throw new Refusal(`no receipt ${id}${opts.journal ? "" : " in this session (receipts are kept in memory; start the server with --journal to keep them)"}`);
			const back: Change[] = [];
			for (const c of changes) {
				const abs = nodePath.join(vault, c.path);
				const now = fs.existsSync(abs) ? read(vault, c.path) : null;
				if (now !== c.after) throw new Refusal(`${c.path} has changed since ${id}; undo the later change first`);
				back.push({ path: c.path, summary: `undo ${id}: ${c.summary}`, before: c.after, after: c.before, reformatted: false });
			}
			const dryRun = args.dry_run === true;
			writeChanges(vault, back.filter((c) => c.after !== ""), { dryRun });
			const removed = back.filter((c) => c.after === "");
			if (!dryRun) for (const c of removed) fs.unlinkSync(nodePath.join(vault, c.path));
			const git = !dryRun && opts.gitCommit === true && isGitVault(vault) ? commitFiles(vault, back.map((c) => c.path), `Kairos: undo ${id}\n\n${changes.map((c) => c.summary).join("; ")}`) : undefined;
			return { ok: true, done: !dryRun, undid: id, ...(git ?? {}), files: back.map((c) => ({ path: c.path, ...(c.after === "" ? { removed: true } : {}), diff: shortDiff(c.before, c.after) })) };
		},
	},
];

/** Run one tool by name. Never throws: a refusal or a bad call comes back as { ok: false }. */
export function callTool(vault: string, name: string, args: Args, opts: Options = {}): { ok: boolean; result: unknown } {
	const tool = TOOLS.find((t) => t.name === name);
	if (!tool) return { ok: false, result: { ok: false, refused: `no tool ${name}` } };
	if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) return { ok: false, result: { ok: false, error: `no vault folder at ${vault}` } };
	try {
		const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
		const extra = Object.keys(args ?? {}).filter((k) => !(k in props));
		if (extra.length) throw new Refusal(`${name} takes no ${extra.join(", ")}`);
		return { ok: true, result: tool.run(vault, args ?? {}, opts) };
	} catch (e) {
		if (e instanceof Refusal) return { ok: false, result: { ok: false, refused: e.message } };
		return { ok: false, result: { ok: false, error: e instanceof Error ? e.message : String(e) } };
	}
}
