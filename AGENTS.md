# Obsidian community plugin

## Project overview

- Target: Obsidian Community Plugin (TypeScript → bundled JavaScript).
- Entry point: `src/main.ts` compiled to `main.js` and loaded by Obsidian.
- Required release artifacts: `main.js`, `manifest.json`, and optional `styles.css`.

## UI and the design system

Read `DESIGN.md` before adding or changing UI. Build from its components (`IconButton`, `AssocGroup`, …) and tokens instead of copying another view's CSS. `src/designSystem.test.ts` fails if a change adds hex colours, pixel font sizes or radii, pasted SVG icons or hand-made frameless buttons.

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

## Environment & tooling

- Node.js: use current LTS (Node 18+ recommended).
- **Package manager: npm** (required for this sample - `package.json` defines npm scripts and dependencies).
- **Bundler: esbuild** (required for this sample - `esbuild.config.mjs` and build scripts depend on it). Alternative bundlers like Rollup or webpack are acceptable for other projects if they bundle all external dependencies into `main.js`.
- Types: `obsidian` type definitions.

**Note**: This sample project has specific technical dependencies on npm and esbuild. If you're creating a plugin from scratch, you can choose different tools, but you'll need to replace the build configuration accordingly.

### Install

```bash
npm install
```

### Dev (watch)

```bash
npm run dev
```

### Production build

```bash
npm run build
```

## Linting

- ESLint is preconfigured with `eslint-plugin-obsidianmd` for Obsidian-specific rules.
- Run `npm run lint` to lint the project.
- A GitHub Action automatically lints every commit on all branches.

## File & folder conventions

- **Organize code into multiple files**: Split functionality across separate modules rather than putting everything in `main.ts`.
- Source lives in `src/`. Keep `main.ts` small and focused on plugin lifecycle (loading, unloading, registering commands).
- **Example file structure**:
    ```
    src/
      main.ts           # Plugin entry point, lifecycle management
      settings.ts       # Settings interface and defaults
      commands/         # Command implementations
        command1.ts
        command2.ts
      ui/              # UI components, modals, views
        modal.ts
        view.ts
      utils/           # Utility functions, helpers
        helpers.ts
        constants.ts
      types.ts         # TypeScript interfaces and types
    ```
- **Do not commit build artifacts**: Never commit `node_modules/`, `main.js`, or other generated files to version control.
- Keep the plugin small. Avoid large dependencies. Prefer browser-compatible packages.
- Generated output should be placed at the plugin root or `dist/` depending on your build setup. Release artifacts must end up at the top level of the plugin folder in the vault (`main.js`, `manifest.json`, `styles.css`).

## Manifest rules (`manifest.json`)

- Must include (non-exhaustive):
    - `id` (plugin ID; for local dev it should match the folder name)
    - `name`
    - `version` (Semantic Versioning `x.y.z`)
    - `minAppVersion`
    - `description`
    - `isDesktopOnly` (boolean)
    - Optional: `author`, `authorUrl`, `fundingUrl` (string or map)
- Never change `id` after release. Treat it as stable API.
- Keep `minAppVersion` accurate when using newer APIs.
- Canonical requirements are coded here: https://github.com/obsidianmd/obsidian-releases/blob/master/.github/workflows/validate-plugin-entry.yml

## Testing

- Manual install for testing: copy `main.js`, `manifest.json`, `styles.css` (if any) to:
    ```
    <Vault>/.obsidian/plugins/<plugin-id>/
    ```
- Reload Obsidian and enable the plugin in **Settings → Community plugins**.

## Commands & settings

- Any user-facing commands should be added via `this.addCommand(...)`.
- If the plugin has configuration, provide a settings tab and sensible defaults.
- Persist settings using `this.loadData()` / `this.saveData()`.
- Use stable command IDs; avoid renaming once released.

## Versioning & releases

- Bump `version` in `manifest.json` (SemVer) and update `versions.json` to map plugin version → minimum app version.
- Create a GitHub release whose tag exactly matches `manifest.json`'s `version`. Do not use a leading `v`.
- Attach `manifest.json`, `main.js`, and `styles.css` (if present) to the release as individual assets.
- After the initial release, follow the process to add/update your plugin in the community catalog as required.

## Security, privacy, and compliance

Follow Obsidian's **Developer Policies** and **Plugin Guidelines**. In particular:

- Default to local/offline operation. Only make network requests when essential to the feature.
- No hidden telemetry. If you collect optional analytics or call third-party services, require explicit opt-in and document clearly in `README.md` and in settings.
- Never execute remote code, fetch and eval scripts, or auto-update plugin code outside of normal releases.
- Minimize scope: read/write only what's necessary inside the vault. Do not access files outside the vault.
- Clearly disclose any external services used, data sent, and risks.
- Respect user privacy. Do not collect vault contents, filenames, or personal information unless absolutely necessary and explicitly consented.
- Avoid deceptive patterns, ads, or spammy notifications.
- Register and clean up all DOM, app, and interval listeners using the provided `register*` helpers so the plugin unloads safely.

## UX & copy guidelines (for UI text, commands, settings)

- Prefer sentence case for headings, buttons, and titles.
- Use clear, action-oriented imperatives in step-by-step copy.
- Use **bold** to indicate literal UI labels. Prefer "select" for interactions.
- Use arrow notation for navigation: **Settings → Community plugins**.
- Keep in-app strings short, consistent, and free of jargon.

## Performance

- Keep startup light. Defer heavy work until needed.
- Avoid long-running tasks during `onload`; use lazy initialization.
- Batch disk access and avoid excessive vault scans.
- Debounce/throttle expensive operations in response to file system events.

## Coding conventions

- TypeScript with `"strict": true` preferred.
- **Keep `main.ts` minimal**: Focus only on plugin lifecycle (onload, onunload, addCommand calls). Delegate all feature logic to separate modules.
- **Split large files**: If any file exceeds ~200-300 lines, consider breaking it into smaller, focused modules.
- **Use clear module boundaries**: Each file should have a single, well-defined responsibility.
- Bundle everything into `main.js` (no unbundled runtime deps).
- Avoid Node/Electron APIs if you want mobile compatibility; set `isDesktopOnly` accordingly.
- Prefer `async/await` over promise chains; handle errors gracefully.

## Mobile

- Where feasible, test on iOS and Android.
- Don't assume desktop-only behavior unless `isDesktopOnly` is `true`.
- Avoid large in-memory structures; be mindful of memory and storage constraints.

## Agent do/don't

**Do**

- Add commands with stable IDs (don't rename once released).
- Provide defaults and validation in settings.
- Write idempotent code paths so reload/unload doesn't leak listeners or intervals.
- Use `this.register*` helpers for everything that needs cleanup.

**Don't**

- Introduce network calls without an obvious user-facing reason and documentation.
- Ship features that require cloud services without clear disclosure and explicit opt-in.
- Store or transmit vault contents unless essential and consented.

## Common tasks

### Organize code across multiple files

**main.ts** (minimal, lifecycle only):

```ts
import { Plugin } from 'obsidian';
import { MySettings, DEFAULT_SETTINGS } from './settings';
import { registerCommands } from './commands';

export default class MyPlugin extends Plugin {
	settings!: MySettings;

	async onload() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<MySettings>,
		);
		registerCommands(this);
	}
}
```

**settings.ts**:

```ts
export interface MySettings {
	enabled: boolean;
	apiKey: string;
}

export const DEFAULT_SETTINGS: MySettings = {
	enabled: true,
	apiKey: '',
};
```

**commands/index.ts**:

```ts
import { Plugin } from 'obsidian';
import { doSomething } from './my-command';

export function registerCommands(plugin: Plugin) {
	plugin.addCommand({
		id: 'do-something',
		name: 'Do something',
		callback: () => doSomething(plugin),
	});
}
```

### Add a command

```ts
this.addCommand({
	id: 'your-command-id',
	name: 'Do the thing',
	callback: () => this.doTheThing(),
});
```

### Persist settings

```ts
interface MySettings { enabled: boolean }
const DEFAULT_SETTINGS: MySettings = { enabled: true };

async onload() {
  this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData() as Partial<MySettings>);
  await this.saveData(this.settings);
}
```

### Register listeners safely

```ts
this.registerEvent(
	this.app.workspace.on('file-open', (f) => {
		/* ... */
	}),
);
this.registerDomEvent(activeWindow, 'resize', () => {
	/* ... */
});
this.registerInterval(
	window.setInterval(() => {
		/* ... */
	}, 1000),
);
```

## Troubleshooting

- Plugin doesn't load after build: ensure `main.js` and `manifest.json` are at the top level of the plugin folder under `<Vault>/.obsidian/plugins/<plugin-id>/`.
- Build issues: if `main.js` is missing, run `npm run build` or `npm run dev` to compile your TypeScript source code.
- Commands not appearing: verify `addCommand` runs after `onload` and IDs are unique.
- Settings not persisting: ensure `loadData`/`saveData` are awaited and you re-render the UI after changes.
- Mobile-only issues: confirm you're not using desktop-only APIs; check `isDesktopOnly` and adjust.

## References

- Obsidian sample plugin: https://github.com/obsidianmd/obsidian-sample-plugin
- API documentation: https://docs.obsidian.md
- Developer policies: https://docs.obsidian.md/Developer+policies
- Plugin guidelines: https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines
- Style guide: https://help.obsidian.md/style-guide
