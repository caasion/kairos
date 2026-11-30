# Kairos

Kairos is an Obsidian community plugin for planning a day in time blocks. It's written in TypeScript and Svelte 5 and bundled by esbuild into `main.js`. Everything it shows is derived from markdown in the vault: the `## Schedule` section of daily notes, project and domain files, `Backlog.md` and `Routines.md`. The [Reference](docs/reference.md) has the full format.

Human contributors start with [`CONTRIBUTING.md`](CONTRIBUTING.md). This file is the same ground for coding agents, plus the rules the code follows.

## Commands

| Command | What it does |
|---|---|
| `npm install` | Install dependencies |
| `npm run dev` | Build `main.js` and rebuild on change |
| `npm run demo-vault` | Build a vault in `demo-vault/` dated around today, linked to this build. `-- --reset` rebuilds it |
| `npm run check` | Everything CI runs: build with type checking, ESLint, Stylelint, unit tests, `svelte-check` |
| `npm test` | Unit tests only (Vitest) |
| `npm run build` | Type check and production build |
| `npm run build:cli` | Build `dist/kairos-cli.cjs` and `dist/kairos-mcp.cjs`, the agent tools (see Writing Kairos files below and `docs/agents.md`). They run in Node, outside the plugin |

Run `npm run check` before calling a change done. ESLint warnings don't fail it; don't add new ones.

## Where things are

The engine is plain TypeScript with no Obsidian dependency, so it can be unit tested in Node. The views sit on top of it.

- **Markdown in and out:** `parser.ts` reads a daily note's schedule into blocks and tasks, `serializer.ts` writes them back, and `writer.ts` is the only module that changes daily notes. `section.ts` finds the schedule heading. `backlog.ts`, `projectFile.ts` and `routines/routinesFile.ts` do the same for the other files.
- **The index:** `index.ts` keeps everything parsed in memory and is what every view reads. `indexAdapter.ts` is the only place it touches the real vault. `resolver.ts` works out what a task belongs to (its own association, else its block's).
- **Features:** `backlog*.ts`, `carry.ts` (unfinished tasks offered to the next day), `routines/` (repeating blocks and tasks), `gantt/` (the Timeline view's spans), `onboarding/` (the guided tour), `taskDrop.ts` (where a dragged task lands).
- **Views:** `Kairos*View.ts` are Obsidian `ItemView`s that mount Svelte components from `src/ui/`. The Day view is `KairosView.ts`.
- **UI:** `src/ui/<view>/` holds each view's components, `src/ui/components/` the shared design-system components, and `src/ui/actions/` Svelte actions for pointer, touch and hover handling.
- **Plugin lifecycle:** `main.ts` registers views, commands and settings. Settings are declared once in `settingDefinitions.ts` and rendered by `settings.ts`.
- **Agent tools:** `src/agent/` is a Node program, not plugin code: the rules for what an agent may write (`agentWrites.ts`, `dayWrites.ts`), the tools (`tools.ts`), and the CLI and MCP server built from them by `npm run build:cli`.
- **Tests:** `*.test.ts` next to the code they test. `src/demoVault.test.ts` reads the demo vault from `scripts/demo-vault.mjs` with the real parsers.

The folder layout is under discussion in [#141](https://github.com/caasion/kairos/pull/141). Until that's settled, put new code beside the code it works with.

Some comments cite a numbered decision ("decision 73") or a spec section. Those are in the maintainer's design notes, which aren't public yet ([#142](https://github.com/caasion/kairos/issues/142)). The comment around the number says what was decided; follow it.

## Rules the code follows

- **Markdown is the source of truth.** Plans, tasks and history live in the vault's notes, never only in plugin data. A write changes the schedule section and leaves the rest of the note (frontmatter, other headings, prose) untouched, and Kairos never rewrites frontmatter it didn't write.
- **Writes go through the write layer.** Change daily notes through `writer.ts`, not by editing file text in a view.
- **Keep the engine free of Obsidian.** Modules that tests import must not import `obsidian`. Pass what they need in. Tests resolve `obsidian` to `src/testing/obsidianStub.ts`, which only covers a few helpers.
- **Test the logic.** A change to parsing, writing, the index or a view model comes with a unit test. If it changes the markdown Kairos writes, update `docs/reference.md` and `scripts/demo-vault.mjs` too.
- **Build UI from the design system.** Read [`DESIGN.md`](DESIGN.md) before adding or changing UI, and use its components (`IconButton`, `AssocGroup`, …) and tokens instead of copying another view's CSS. `src/designSystem.test.ts` fails on new hex colours, pixel font sizes or radii, pasted SVG icons and hand-made frameless buttons.
- **Work on touch.** Kairos runs on phones and tablets (`isDesktopOnly` is false). No Node or Electron APIs in plugin code. Anything done by hover or right-click needs a touch path too; see [Use Kairos on mobile](docs/guide.md#use-kairos-on-mobile).
- **Popout windows.** Use `window.setTimeout`, `window.requestAnimationFrame` and the like, so timers run in the right window.
- **Clean up.** Register DOM events, intervals and workspace events with the plugin's `register*` helpers, so disabling Kairos leaves nothing behind.
- **Stable IDs.** Never rename a command ID, a view type, a setting key or the plugin ID (`kairos`). People's hotkeys and saved data depend on them.
- **Local only.** No network requests, telemetry or remote code. Kairos reads and writes only the files it manages in the vault.

## Writing UI text and docs

- Sentence case for headings, buttons and commands.
- Name UI labels in **bold** and say "select" for clicking or tapping: select **Add all**.
- Navigation uses arrows: **Settings → Community plugins**.
- Write modifier keys as Ctrl/Cmd.
- Keep in-app text short and free of jargon. A user-visible change gets a line in the [Guide](docs/guide.md) or the [Reference](docs/reference.md).

## Pull requests

PRs go against `main`, one change each, and say how the change was tried in Obsidian (see [`CONTRIBUTING.md`](CONTRIBUTING.md#pull-requests)). Name commits by what they do, starting with the area: `Week view: Show where a moved block lands (#71)`. Don't commit `main.js`, `data.json` or `demo-vault/`.

## Releases

The maintainer cuts releases. Each one gets a `release/x.y.z` branch, `npm version x.y.z` bumps `package.json`, `manifest.json` and `versions.json`, and pushing a tag with exactly that version (no leading `v`) makes `.github/workflows/release.yml` build a draft GitHub release with `main.js`, `manifest.json` and `styles.css`. The release branch is then merged into `main`. Keep `minAppVersion` in `manifest.json` accurate when using newer Obsidian APIs.

## Writing Kairos files (for agents)

This section is for an agent changing a user's Kairos data in a vault (a project's status, the backlog, the tasks in a day), not for one changing this plugin's code. **Use the CLI. Never edit these files by hand.**

### Where things live

- Projects and domains: one file each in the projects and domains folders. The frontmatter holds the status history; the body is the user's notes.
- `Backlog.md`: intentions not yet given a day. Not tasks: no checkbox.
- `Routines.md`: the repeating blocks Kairos lays into days. Kairos's to manage.
- Each daily note's schedule section (the `scheduleHeading` setting, `## Schedule` by default): **blocks** are time (`- 10:00 - 10:45 Title [Assoc]`), and the **tasks** under them are what was done in that time (`\t- [x] Text`). Time belongs to blocks; tasks never carry minutes.

### Work it the way a person does

1. **Read the backlog first.** Before writing any task, match the work to an existing backlog entry. Most work was already written down there; inventing a new task beside it leaves two records of one intention.
2. **Scheduling an entry is a move**, not a copy (spec §2.6, decision 32): the backlog line goes, and a task with the same text goes into the day's block. `schedule` does both in one step. The tag is dropped when the block already carries that association, since the task inherits it, and kept otherwise.
3. **Status says how far it got:** `x` done, `/` still going, ` ` (open) planned and not started. Put a still-going task on the **most recent** day it was worked on, because carry only offers leftovers from the most recent earlier note (`carry.ts`). There is only ever one live copy of a task (open or still going): the CLI refuses a second one on any day two months back or two weeks ahead. To continue it on a later day, the person carries it forward in Kairos.
4. **Only new work with no backlog entry gets a new task** (`task add`).
5. **Blocks are the time record.** `block add` makes a timed block and `block move` retimes one, both only when the person said when the time was; neither will overlap another block. `task set` ticks a task that is already in a day (done, going, open) instead of adding a second copy.
6. A project's **status** changes only when the person says it did: paused, dropped, back on, more or less time, a new intention (`status add`). A past record is corrected with `status edit` or taken out with `status remove` only when the person says it was wrong; neither will merge two records. `project set` changes a description, aliases, domain or rollup; a rename is a file move and isn't done here.

```bash
npm run build:cli    # → dist/kairos-cli.cjs, self-contained; copy it anywhere
node dist/kairos-cli.cjs check --vault <vault>
node dist/kairos-cli.cjs status add --vault <vault> --project <name> --date YYYY-MM-DD --status inactive [--intensity 0-5] [--note <text>] [--why <text>]
node dist/kairos-cli.cjs backlog add --vault <vault> --line "Text [Project] 📅 YYYY-MM-DD"
node dist/kairos-cli.cjs backlog remove --vault <vault> --line "<the line exactly as it is>"
node dist/kairos-cli.cjs schedule --vault <vault> --line "<backlog line exactly>" --date YYYY-MM-DD --block HH:MM --status done|going|open
node dist/kairos-cli.cjs task add --vault <vault> --date YYYY-MM-DD --block HH:MM --line "Text [Project]" --status done|going|open
node dist/kairos-cli.cjs task set --vault <vault> --date YYYY-MM-DD --block HH:MM --line "Text" --status done|going|open
node dist/kairos-cli.cjs block add --vault <vault> --date YYYY-MM-DD --time 09:00-10:30 --title "Title [Project]"
node dist/kairos-cli.cjs block move --vault <vault> --date YYYY-MM-DD --block 09:00 --time 13:00-14:30
node dist/kairos-cli.cjs status edit --vault <vault> --project <name> --date <its date> [--new-date YYYY-MM-DD] [--status ...] [--intensity 0-5|none] [--note <text>|""] [--why <text>|""]
node dist/kairos-cli.cjs status remove --vault <vault> --project <name> --date <its date>
node dist/kairos-cli.cjs project set --vault <vault> --project <name> [--description <text>] [--add-alias <a>] [--remove-alias <a>] [--set-domain <domain>|none] [--rollup on|off]
```

`--block` is the block's start time, or `Unscheduled`. The day's note must already exist (Kairos makes notes from the user's template); its path comes from the Daily Notes settings in `.obsidian/daily-notes.json`.

`--domain <name>` takes the place of `--project` for a domain. Writes take `--dry-run`, and those that touch one file take `--expect-sha256 <hash of the file as you read it>`; `schedule` writes its two files together or not at all. Output is one JSON object (`before` and `after` hold the whole file, for an undo); exit 0 is done, 1 is refused or check found problems, 2 is a malformed command. Run `check` first: it lists what the plugin itself flags (status entries it would normalise or can't read, unreadable frontmatter) as `problems`, and things it reads fine but would re-lay out or drop on its next edit as `warnings`. Folders come from the vault's `.obsidian/plugins/kairos/data.json`, or the plugin's defaults.

The CLI goes through the plugin's own parser and serializer (`src/projectFile.ts`, `src/backlog.ts`; the rules are in `src/agent/agentWrites.ts`) and reads every write back through them. It refuses rather than guesses: a new record on or before the latest one (`status add` only adds; `status edit` and `status remove` change the past and refuse an edit that would merge two records), one identical to the latest, a file whose rewrite would change anything but its layout (a key Kairos doesn't write, a flat `date: status` entry, the body), a backlog line not in the form Kairos writes or tagged with a name no project or domain has, a removal that matches zero lines or more than one, a block that isn't there, a block that would overlap another, an alias another project or domain already has, a task the day already has, a second live copy, or a schedule section with prose in it (Kairos's section write keeps only list items). When a change is uncertain, don't make it, and don't work around a refusal by editing the file.

The shapes, for reading:

- A project file (`<projectsFolder>/<Name>.md`, the filename is the name) has frontmatter `tags: [kairos/project]`, `id`, `aliases`, `description`, `domain_id` (a domain's `id`, or null), optional `rollup: true`, and `status`, a map from `YYYY-MM-DD` to `{status, intensity?, note?, why?}`. `status` is `active`, `inactive` or `archived`. The body is the user's own notes. A domain file is the same with `tags: [kairos/domain]`, `order` and `color` instead of `domain_id` and `rollup`, and is never `archived`.
- The backlog is one flat list, one entry per line: `- text [Project] 📅 YYYY-MM-DD`, or `[D:Domain]`, both trailing parts optional, no checkbox. A tag matches a name or an alias.
- A day task is `\t- [s] text [Assoc] (note)` under its block, tag and note optional. A trailing `(…)` is the task's note, not its text, so a backlog entry "Fix it (#74)" becomes the task "Fix it" with the note "#74", as when Kairos moves it.

Which fields are the user's words: a status record's `note` (the intention for that stretch, shown as the Timeline bar's label), its `why` (what moved the project into this state), a backlog entry's text, and a new task's text. Write them only from what the user said, in their words. `intensity` is a level only the user sets; leave it out unless they gave one, since a missing intensity means no claim was made, not a default. `date` is the day the change took effect. `id`, `domain_id`, `tags` and `aliases` are Kairos's; never change them.

The same rules, and more of them, are also an MCP server and a `call` subcommand: `npm run build:cli` writes `dist/kairos-mcp.cjs` beside the CLI, and `docs/agents.md` says how to add it to Claude Code. Its tools read a day, a run of days, the projects and the backlog, and find a task across days; and they move a task to another block or day (a move, as carry does), send one back to the backlog or delete it, delete a block (its tasks go to Unscheduled) or move it to another day, note what happened in a block, reorder or reword a backlog entry, and write a section of a project's notes inside AI markers, never replacing text outside them. Each write is all-or-none, returns a receipt with a short diff, can be undone, and is one commit when the vault is a git repository. The rules for those are in `src/agent/dayWrites.ts`, the tools in `src/agent/tools.ts`.

Neither creates, renames or deletes projects and domains, sets a task to cancelled, or writes the routines file. Those are done in Kairos by the user.

## References

- Obsidian API docs: https://docs.obsidian.md
- Plugin guidelines: https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines
- Developer policies: https://docs.obsidian.md/Developer+policies
