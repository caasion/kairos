// The Kairos MCP server: the tools in tools.ts over stdio, for Claude Code.
//
//   node dist/kairos-mcp.cjs --vault <path> [--no-git] [--no-create-days]
//        [--journal <file>] [--read-only]
//
// Claude Code starts it per session (see docs/agents.md). By
// default each write is one commit in the vault's git when the vault is a git
// repository, a write to a day with no note makes it from the Daily Notes
// template, and receipts for undo are kept in ~/.local/state/kairos-mcp/.
// --read-only lists only the reads, for a caller that should look but not touch.

import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { TOOLS, callTool, type Options } from "./tools";

declare const KAIROS_VERSION: string;

// What every session is told about working Kairos, before it calls anything.
// The longer version is AGENTS.md, "Writing Kairos files (for agents)".
const INSTRUCTIONS = `Kairos is the user's plan: days of time blocks with tasks under them, projects with a status history, and a backlog of intentions without a day. These tools read and change it through Kairos's own parser, so every edit is one Kairos reads as it would have written it.

Work it the way they do. Read before writing: a write names a task, block or backlog entry by the exact \`line\` or \`block\` a read returned. Before adding a task, read the backlog: most work already has an entry, and backlog_schedule moves it into the day. Time belongs to blocks and work to tasks: "I did X" is task_set; "it was really 2 to 4" is block_move; what happened in that time is block_note. Deferring is task_move with to_date, never a second copy. A project's status, intensity, intention and why change only when they said so, in their words; leave intensity out unless they gave one.

Writes refuse rather than guess, with a sentence saying why; don't work around a refusal by editing the file. Each write returns a receipt (what changed, a short diff, a commit) and can be put back with undo. dry_run shows a change without making it.`;

interface Flags {
	vault?: string;
	git: boolean;
	createDays: boolean;
	journal: string;
	readOnly: boolean;
}

function parse(argv: string[]): Flags {
	const flags: Flags = { git: true, createDays: true, journal: nodePath.join(os.homedir(), ".local", "state", "kairos-mcp", "journal.jsonl"), readOnly: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--vault") flags.vault = argv[++i];
		else if (a === "--journal") flags.journal = argv[++i] ?? flags.journal;
		else if (a === "--no-git") flags.git = false;
		else if (a === "--no-create-days") flags.createDays = false;
		else if (a === "--read-only") flags.readOnly = true;
		else throw new Error(`unknown argument ${a}`);
	}
	return flags;
}

export async function main(argv: string[]): Promise<void> {
	const flags = parse(argv);
	const vault = flags.vault ? nodePath.resolve(flags.vault.replace(/^~(?=\/|$)/, os.homedir())) : undefined;
	if (!vault || !fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) {
		process.stderr.write(`kairos-mcp: give the vault folder with --vault (got ${JSON.stringify(flags.vault)})\n`);
		process.exit(2);
	}
	const opts: Options = { createDays: flags.createDays, gitCommit: flags.git, journal: flags.journal };
	const tools = flags.readOnly ? TOOLS.filter((t) => !t.write) : TOOLS;

	const server = new Server({ name: "kairos", version: typeof KAIROS_VERSION === "string" ? KAIROS_VERSION : "dev" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: tools.map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema as { type: "object"; properties?: Record<string, object> },
			annotations: { readOnlyHint: !t.write, destructiveHint: t.write && /remove|delete/.test(t.name), idempotentHint: !t.write, openWorldHint: false },
		})),
	}));

	server.setRequestHandler(CallToolRequestSchema, (req) => {
		const name = req.params.name;
		if (!tools.some((t) => t.name === name)) {
			return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, refused: `no tool ${name}${flags.readOnly ? " (this server is read-only)" : ""}` }) }], isError: true };
		}
		const { ok, result } = callTool(vault, name, req.params.arguments ?? {}, opts);
		return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(ok ? {} : { isError: true }) };
	});

	await server.connect(new StdioServerTransport());
}
