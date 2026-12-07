# Kairos for agents

Kairos ships two small Node programs for AI agents (Claude Code, scripts) that read and change a vault's Kairos data: `kairos-mcp`, an [MCP](https://modelcontextprotocol.io) server, and `kairos-cli`, the same tools on the command line. Both go through the plugin's own parser and serializer, so every edit is one Kairos reads exactly as it would have written it, and neither needs Obsidian running.

## Build

```bash
npm install
npm run build:cli
```

This writes `dist/kairos-mcp.cjs` and `dist/kairos-cli.cjs`. Each is a single self-contained file (Node 18 or later); copy them anywhere.

## Add it to Claude Code

The server talks over stdio, so Claude Code starts it when a session starts and nothing listens on a port. Register it once for all your projects:

```bash
claude mcp add --scope user kairos -- node /path/to/kairos-mcp.cjs --vault "/path/to/your vault"
```

Or by hand in `~/.claude.json` (user scope) or a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "kairos": {
      "command": "node",
      "args": ["/path/to/kairos-mcp.cjs", "--vault", "/path/to/your vault"]
    }
  }
}
```

Run `/mcp` in a session to see it connected. Its tools appear as `mcp__kairos__day`, `mcp__kairos__task_set` and so on. To let sessions read without asking each time, allow the reads in your settings' `permissions.allow`: `mcp__kairos__day`, `mcp__kairos__days`, `mcp__kairos__find_tasks`, `mcp__kairos__projects`, `mcp__kairos__project`, `mcp__kairos__backlog`, `mcp__kairos__check`.

Options:

| Flag | What it does |
|---|---|
| `--vault <path>` | The vault folder. Required. Kairos's folders and schedule heading come from its `.obsidian/plugins/kairos/data.json`, daily notes from `.obsidian/daily-notes.json`. |
| `--no-git` | Don't commit. By default, when the vault is a git repository, each write is one commit of only the files it touched, with its receipt as the message; uncommitted edits already in those files are committed first on their own, so reverting a write never takes them with it. |
| `--no-create-days` | Refuse a write to a day with no note. By default the note is made from the Daily Notes template first; a template with fields only Obsidian can fill (Templater) is refused. |
| `--journal <file>` | Where receipts are kept for `undo`. Default `~/.local/state/kairos-mcp/journal.jsonl`. |
| `--read-only` | List only the reads. |

## The tools

Reads: `day` (one day's blocks, tasks and notes, and optionally what the last day left open), `days` (up to 31), `find_tasks` (which day and block a task is on), `projects` (status today, intensity, intention), `project` (one project's history and notes), `backlog`, `check`.

Writes: `task_add`, `task_set` (tick or untick on any day), `task_move` (another block, or defer to another day), `task_remove`, `task_to_backlog`; `block_add`, `block_move` (retime, resize, or move to another day), `block_delete` (its tasks go to Unscheduled), `block_note` (what happened in that time); `backlog_add`, `backlog_remove`, `backlog_schedule` (give an entry a day), `backlog_move` (reorder), `backlog_edit`; `project_status`, `project_status_edit`, `project_info`, `project_section` (a section of a project's notes); and `undo`.

A read returns each task's `line` and each block's `block` (its start time, or `Unscheduled`) in exactly the form a write takes. Every write computes all its file changes first, writes them all or none, and returns a receipt: a one-line summary, a short diff and the hashes per file, the commit, and an id for `undo`. Every write takes `dry_run` (report, write nothing) and `expect_sha256` (`{path: hash}` from a read; refused if the file changed since). A write refuses rather than guesses, and says why: a task that isn't there or is ambiguous, an overlapping block, a backlog line that doesn't match exactly once, a tag naming no project, a status record dated before the latest, a second live copy of a task.

How to work Kairos as an agent (read the backlog first, scheduling is a move, one live copy of a task, status only when the person says so) is in `AGENTS.md`, "Writing Kairos files (for agents)", and the server sends the short version to every session as its instructions.

## From a script

`kairos-cli call` runs any of these tools with the same rules and receipt, for a script that shouldn't speak MCP:

```bash
node kairos-cli.cjs call list --vault <vault>                       # the tools and their argument schemas
node kairos-cli.cjs call day --vault <vault> --json '{"date":"today"}'
node kairos-cli.cjs call task_set --vault <vault> --json '{"line":"Write the parser","status":"done","dry_run":true}'
```

It takes `--create-days` and `--journal <file>`, and commits nothing (a script that keeps a git history commits for itself). Exit 0 is done, 1 is refused, 2 a malformed command; the output is the tool's JSON.
