<script lang="ts">
	import { coarsePointer } from "../actions/pickerPlace";
	import { TFile } from "obsidian";
	import type { App } from "obsidian";
	import { onMount } from "svelte";
	import type { Readable, Unsubscriber } from "svelte/store";
	import { resolveBlocks } from "../../resolver";
	import type { KairosSettings } from "../../settings";
	import type {
		BacklogEntry,
		Block,
		Day,
		ISODate,
		ResolvedTask,
		Task,
		TaskStatus,
		TimeRange,
	} from "../../types";
	import type { Routine } from "../../routines/routinesFile";
	import {
		deleteBlock,
		deleteBlocks,
		makeBlock,
		nestTaskUnderBlock,
		notesWithAdded,
		notesWithText,
		splitBlockTitleText,
		splitTaskText,
		setTaskStatus,
		addTaskToUnscheduled,
	} from "../../writer";
	import { leftovers, type Leftover } from "../../carry";
	import LeftoverBanner from "./LeftoverBanner.svelte";
	import { leftOpenLabel } from "./todayLeftovers";
	import AssocGroup from "../components/AssocGroup.svelte";
	import { groupByAssoc } from "./groupByAssoc";
	import TrayPill from "./TrayPill.svelte";
	import { surfacedOn } from "../../backlogModel";
	import {
		insertEntry,
		moveTaskToBacklog,
		resurfaceTomorrow,
		setResurface,
	} from "../../backlogActions";
	import BacklogNudge from "../backlog/BacklogNudge.svelte";
	import { blockOptions, type BlockOption } from "../../blockOptions";
	import { daySignature, type KairosIndex, type Resolver } from "../../index";
	import type { Association } from "../../types";
	import { navigateToAssociation } from "../../navigate";
	import {
		dateFromISO,
		ensureNoteForDate,
		isoFromDate,
		notePathForDate,
		shiftISO,
		todayISO,
	} from "../../dayNote";
	import { nextDraftLine } from "../../draftLine";
	import TimelineBlock from "./TimelineBlock.svelte";
	import TaskRow from "../task/Task.svelte";
	import { commitNumber } from "./numberField";
	import { requestRepeat } from "../../routines/repeat";
	import type { LeftoverActions, RoutineActions } from "../../routines/routinesFeed";
	import IconButton from "../components/IconButton.svelte";
	import { showDayMenu } from "../dayMenu";
	import { routinesToOffer } from "../../routines/preview";
	import RoutinesAlert from "../routines/RoutinesAlert.svelte";
	import { dayLabel } from "../../routines/plan";
	import AssociationPicker from "../association/AssociationPicker.svelte";
	import { createAssociation } from "../association/createAssociation";
	import BlockPicker from "./BlockPicker.svelte";
	import Datepicker from "../components/Datepicker.svelte";
	import Popover from "../components/Popover.svelte";
	import StepArrows from "../components/StepArrows.svelte";
	import { placeUnderAnchor } from "../floating";
	import {
		hitTestTimeline,
		type TaskDragState,
	} from "./taskDrag";
	import { startDragScroll, type DragScroll } from "../dragScroll";
	import { newBlockLabel, type TimelineDrop } from "../../taskDrop";
	import { dropTaskOnTimeline, duplicateTask } from "./dropTask";
	import { pressOnBlockChild, pressOnMoveGrip, startAfterHold } from "../actions/touchHold";
	import type { DragPreview, FocusRequest, HoverTarget, ViewLinks } from "../../viewLinks";
	import {
		type Gesture,
		beginBlockGesture,
		beginCreateGesture,
		updateGesture,
	} from "./interactions";
	import {
		geometryFromSettings,
		gridHeight,
		layoutBlocks,
		minutesToOffset,
		visibleHours,
	} from "./layout";

	// A request to reveal a block, pushed by the Grid's block badge. Kept minimal
	// and local to avoid importing from main.ts (which imports this view).
	interface RevealRequest {
		date: ISODate;
		blockLine: number;
		nonce: number;
	}

	interface Props {
		app: App;
		index: KairosIndex;
		// Reactive settings store: the plugin republishes it on every write, so a
		// change from here, the Week view, or the settings tab reaches us live.
		settings$: Readable<KairosSettings>;
		// Cross-view reveal channel (Grid badge → jump + scroll to a block).
		reveal$: Readable<RevealRequest | null>;
		// The one write path back to the plugin; it persists and republishes.
		updateSettings: (mutate: (s: KairosSettings) => void) => void;
		// The Grid ↔ timeline bridge: follow, drag previews, hover (viewLinks.ts).
		links: ViewLinks;
		// Reports the shown date, so commands like "Apply routines to this day"
		// can act on the day the view is showing.
		onDateChange?: (date: ISODate) => void;
		// The shown day's missing routines, folded into a bar at the top.
		routineActions: RoutineActions;
		// The previous day's open tasks, offered on today (carry.ts).
		leftoverActions: LeftoverActions;
	}

	let {
		app,
		index,
		settings$,
		reveal$,
		updateSettings,
		links,
		onDateChange,
		routineActions,
		leftoverActions,
	}: Props = $props();

	// Mirrors of the cross-view stores (subscribed on mount, like the resolver):
	// the live task drag from any view, and the item under the pointer.
	let dragPreview = $state<DragPreview | null>(null);
	let hovered = $state<HoverTarget | null>(null);

	// Local reactive view of the settings. `$store` auto-subscribes, so every
	// derived below recomputes the instant the plugin republishes.
	const settings = $derived($settings$);

	// Live association resolver: re-tints tags when a project/domain file changes.
	// Starts as a pass-through so the first render before subscription is neutral.
	let resolve = $state<Resolver>(() => ({ displayName: "", resolved: false }));

	// Ctrl-click an association tag → open its project/domain in a new tab. A tag
	// that doesn't resolve to a real file is inert (navigateToAssociation no-ops).
	function onNavigate(assoc: Association) {
		navigateToAssociation(app, resolve(assoc));
	}

	// ── Resurfaced backlog nudges ──
	// Entries with a resurface date surface as nudges on one day (max(resurface,
	// today)). They live in the backlog file, not this day, until inserted.
	let backlogEntries = $state<BacklogEntry[]>([]);

	function onNudgeInsert(entry: BacklogEntry) {
		void insertEntry(index, entry, date);
	}
	function onNudgeResurfaceTomorrow(entry: BacklogEntry) {
		resurfaceTomorrow(index, backlogEntries, entry);
	}

	// Resurface-at: a portal'd inline datepicker anchored to the nudge's snooze
	// button. Reuses the same float-at-a-rect approach as the association picker.
	let resurfaceEntry = $state<BacklogEntry | null>(null);
	let resurfaceAnchor = $state<DOMRect | null>(null);
	let resurfaceValue = $state<Date>(dateFromISO(todayISO()));
	// Placed off-screen until measured so it never flashes at the anchor before
	// being clamped into the viewport.
	let resurfacePopupEl = $state<HTMLElement>();
	let resurfaceStyle = $state("left: -9999px; top: -9999px;");
	function onNudgeResurfaceAt(entry: BacklogEntry, anchor: DOMRect) {
		resurfaceStyle = "left: -9999px; top: -9999px;"; // hide until measured
		resurfaceEntry = entry;
		resurfaceAnchor = anchor;
		resurfaceValue = dateFromISO(entry.resurface ?? todayISO());
	}
	function closeResurfaceAt() {
		resurfaceEntry = null;
		resurfaceAnchor = null;
	}
	// Once the popup renders, measure its real size and clamp it inside the
	// viewport (flipping above the anchor when a below placement would overflow).
	$effect(() => {
		const el = resurfacePopupEl;
		const anchor = resurfaceAnchor;
		if (!el || !anchor) return;
		resurfaceStyle = placeUnderAnchor(anchor, {
			width: el.offsetWidth,
			height: el.offsetHeight,
		});
	});
	function onResurfaceAtSelect(picked: Date) {
		const entry = resurfaceEntry;
		closeResurfaceAt();
		if (entry) setResurface(index, backlogEntries, entry, isoFromDate(picked));
	}

	// Geometry follows the persisted hour-range / zoom settings, live.
	// On a phone hours are drawn taller, so short blocks can be tapped.
	const geo = $derived(geometryFromSettings(settings, { coarse: coarsePointer(window) }));
	const hours = $derived(visibleHours(geo));
	const bodyHeight = $derived(gridHeight(geo));

	// Inline hour-range control (Holos-style popover in the header).
	let showControls = $state(false);
	let controlsRef = $state<HTMLDivElement>();

	// Each returns the value now in effect, for commitNumber (a cleared field
	// keeps the current value).
	function setStartHour(value: number): number {
		if (Number.isNaN(value)) return geo.startHour;
		const v = Math.max(0, Math.min(23, Math.floor(value)));
		updateSettings((s) => {
			s.timelineStartHour = v;
			if (s.timelineEndHour <= v) s.timelineEndHour = v + 1;
		});
		return v;
	}

	function setEndHour(value: number): number {
		if (Number.isNaN(value)) return geo.endHour;
		const v = Math.max(1, Math.min(24, Math.floor(value)));
		updateSettings((s) => {
			s.timelineEndHour = v;
			if (s.timelineStartHour >= v) s.timelineStartHour = v - 1;
		});
		return v;
	}

	function setHourHeight(value: number): number {
		if (Number.isNaN(value)) return geo.hourHeight;
		const v = Math.max(20, Math.min(240, Math.floor(value)));
		updateSettings((s) => {
			s.timelineHourHeight = v;
		});
		return v;
	}

	function handleClickOutside(event: MouseEvent) {
		if (
			showControls &&
			controlsRef &&
			!controlsRef.contains(event.target as Node)
		) {
			showControls = false;
		}
		if (
			showCalendar &&
			dateNavRef &&
			!dateNavRef.contains(event.target as Node)
		) {
			showCalendar = false;
		}
	}

	let blocks = $state<Block[]>([]);
	// The view owns a date, defaulting to today, independent of the active file.
	// Navigation (arrows / calendar) changes this; nothing else does.
	let date = $state<ISODate>(todayISO());
	$effect(() => {
		onDateChange?.(date);
	});
	// Backlog nudges surfacing on the shown day (declared here, after `date`).
	const surfaced = $derived(surfacedOn(backlogEntries, date, todayISO()));
	// The shown day's missing routines (preview.ts), behind the routines bar.
	// The stores are fixed for the view's lifetime, so reading them once is right.
	// svelte-ignore state_referenced_locally
	const { routines$, marks$, active$ } = routineActions;
	const offeredRoutines = $derived.by(() => {
		const recorded = $marks$(date);
		return routinesToOffer({
			date,
			today: todayISO(),
			...(recorded !== undefined ? { recorded } : {}),
			routines: $routines$.routines,
			blocks,
			active: $active$,
		});
	});
	// ── Leftovers ──
	// On today only: the open and half-done tasks still on the most recent
	// earlier note, each to bring here or mark done there. Shown in full, like
	// Unscheduled and Resurfacing, since each is an open decision. The list goes
	// away when it's empty or once "Leave the rest" records the day on today's
	// note (`kairos-carried`); `leftHidden` hides it the moment you click.
	let leftDay = $state<Day | undefined>(undefined);
	let leftHidden = $state<ISODate | null>(null);
	// Follow the day before the shown day while it is today. Keyed on `date`, so
	// a view left open past midnight picks up the new day's leftovers once it
	// moves to the new today.
	$effect(() => {
		const shown = date;
		if (shown !== todayISO()) {
			leftDay = undefined;
			return;
		}
		return index.dayBefore(shown).subscribe((d) => {
			leftDay = d;
		});
	});
	// svelte-ignore state_referenced_locally
	const { carried$ } = leftoverActions;
	const offeredLeftovers = $derived.by<Leftover[]>(() => {
		const today = todayISO();
		if (date !== today || !leftDay || leftHidden === leftDay.date) return [];
		if ($carried$(today) !== undefined) return [];
		return leftovers(leftDay.blocks, blocks);
	});
	function bringLeftover(l: Leftover) {
		if (leftDay) leftoverActions.bring(date, leftDay.date, [l.task.source]);
	}
	function bringAllLeftovers() {
		if (!leftDay) return;
		leftoverActions.bring(
			date,
			leftDay.date,
			offeredLeftovers.map((l) => l.task.source),
		);
	}
	function leaveLeftovers() {
		if (!leftDay) return;
		leftHidden = leftDay.date;
		leftoverActions.leave(date, leftDay.date);
	}
	// Mark it on the day it was left on: done or cancelled stays a record there.
	function settleLeftover(l: Leftover, status: TaskStatus) {
		const day = leftDay;
		if (!day) return;
		index.applyDayEdit(day.date, day.path, setTaskStatus(day.blocks, l.owner, l.task, status));
	}

	// The daily note backing `date`, or null when that day has no note yet. An
	// empty day still renders (an empty timeline) — the note is created lazily on
	// the first write (see `notePathForWrite`).
	let notePath = $state<string | null>(null);

	// Calendar popup (Holos Datepicker, inline mode) toggled from the date label.
	let showCalendar = $state(false);
	let calendarValue = $state<Date>(dateFromISO(todayISO()));
	let dateNavRef = $state<HTMLDivElement>();
	// The calendar is portaled over the page, under the date: inside the
	// header it was clipped, which in a phone's sidebar drawer left a sliver
	// that scrolled. Placed from the navigator, kept on screen.
	let calendarStyle = $state("");
	let calendarEl = $state<HTMLDivElement>();
	// Portaled, the calendar is outside the view, so the view's own click
	// handling can't close it: a press anywhere outside it and the date does.
	$effect(() => {
		if (!showCalendar) return;
		const doc = dateNavRef?.ownerDocument ?? document;
		const onPress = (e: PointerEvent) => {
			const t = e.target as Node | null;
			if (t && (calendarEl?.contains(t) || dateNavRef?.contains(t))) return;
			showCalendar = false;
		};
		doc.addEventListener("pointerdown", onPress, true);
		return () => doc.removeEventListener("pointerdown", onPress, true);
	});
	function placeCalendar() {
		const r = dateNavRef?.getBoundingClientRect();
		if (!r) return;
		const width = 296;
		const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
		calendarStyle = `top: ${Math.round(r.bottom + 6)}px; left: ${Math.round(left)}px;`;
	}

	// A human-friendly header label, e.g. "Thu, Jul 31". The ISO date remains the
	// source of truth; this is display only.
	const dateLabel = $derived(
		dateFromISO(date).toLocaleDateString(undefined, {
			weekday: "short",
			month: "short",
			day: "numeric",
		}),
	);

	// Resolved tasks are derived from `blocks`, so an in-place edit to a block or
	// task (see the handlers below) flows through to the render automatically —
	// no separate reassignment to keep in sync.
	const resolved = $derived(resolveBlocks(blocks, date));

	// A live-updating "now" offset, so the needle tracks real time.
	let nowMinutes = $state(currentMinutes());
	function currentMinutes(): number {
		const d = new Date();
		return d.getHours() * 60 + d.getMinutes();
	}

	// Subscription to the current date's day store. Rebuilt whenever `date`
	// changes; adopting the store's blocks is guarded (see `adoptDay`).
	let unsubscribeDay: Unsubscriber | null = null;

	// Point the view at `date`: resolve its note path (may be null if the day has
	// no note yet), subscribe to that day's store, and seed `blocks` from the
	// index. Called on mount and after every navigation.
	function retarget() {
		unsubscribeDay?.();
		unsubscribeDay = null;

		notePath = notePathForDate(date);
		calendarValue = dateFromISO(date);
		blocks = [];

		unsubscribeDay = index.day(date).subscribe((day) => adoptDay(day));
	}

	// ── Day navigation ──────────────────────────────────────────────
	// Changing `date` re-points the subscription. A mid-gesture guard isn't
	// needed here (nav controls aren't reachable during a drag), but resetting
	// interaction state keeps a stale preview from leaking across days.

	function goToDate(next: ISODate) {
		if (next === date) return;
		selection = new Set();
		preview = new Map();
		draft = null;
		date = next;
		retarget();
	}

	function goToday() {
		goToDate(todayISO());
	}

	// ── Cross-view reveal (Grid block badge → here) ──────────────────
	// A request navigates to its date (if different) and scrolls the block into
	// view + flashes it. Nonce-guarded so a repeat click on the same block still
	// fires. The scroll waits a frame so the block DOM exists after a date change.
	let lastRevealNonce = -1;
	let scrollEl = $state<HTMLDivElement>();

	function handleReveal(req: RevealRequest | null) {
		if (!req || req.nonce === lastRevealNonce) return;
		lastRevealNonce = req.nonce;
		if (req.date !== date) goToDate(req.date);
		const line = req.blockLine;
		// Two rAFs: one for the date-change render, one for layout to settle.
		window.requestAnimationFrame(() =>
			window.requestAnimationFrame(() => scrollToBlock(line)),
		);
	}

	function scrollToBlock(line: number) {
		const el = scrollEl?.querySelector<HTMLElement>(
			`[data-block-line="${line}"]`,
		);
		if (!el) return;
		el.scrollIntoView({ behavior: "smooth", block: "center" });
		el.classList.add("reveal-flash");
		window.setTimeout(() => el.classList.remove("reveal-flash"), 1200);
	}

	// ── Follow the Grid ──────────────────────────────────────────────
	// The Grid asks for focus when you act on a day there (grab, add or edit a
	// task). With "Follow the grid" on, this view shows that day. An implicit
	// request already waiting when the view opened is skipped, so opening the
	// sidebar lands on today, not on an old focus. An explicit one (a header
	// click, which may be what opened this view) is honoured either way, then
	// consumed so a view opened later doesn't replay it. Never mid-gesture: the
	// drag owns the timeline until it drops.
	let lastFocusNonce: number | null = null;
	function handleFocus(req: FocusRequest | null) {
		const initial = lastFocusNonce === null;
		if (!req || req.nonce === lastFocusNonce) {
			lastFocusNonce ??= 0;
			return;
		}
		lastFocusNonce = req.nonce;
		if (req.explicit) links.consumeFocus(req.nonce);
		else if (initial || !settings.followGrid) return;
		if (gesture || taskDrag) return;
		goToDate(req.date);
	}

	function toggleFollow() {
		updateSettings((s) => {
			s.followGrid = !s.followGrid;
		});
	}

	function stepDay(delta: number) {
		goToDate(shiftISO(date, delta));
	}

	function onCalendarSelect(picked: Date) {
		showCalendar = false;
		goToDate(isoFromDate(picked));
	}

	// Ctrl/Cmd+click the date label opens (creating if needed) that day's note.
	async function openDayNote(event: MouseEvent) {
		if (!(event.ctrlKey || event.metaKey)) {
			if (!showCalendar) placeCalendar();
			showCalendar = !showCalendar;
			return;
		}
		event.preventDefault();
		const path = await ensureNoteForDate(date);
		const file = app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			void app.workspace.getLeaf("tab").openFile(file);
		}
	}

	const isToday = $derived(date === todayISO());

	// Adopt the index's version of the day into local `blocks`. This is the read
	// side of the optimistic loop: the index pushes here on cold-load and on
	// genuine external edits, but NOT on the echo of our own write (the index
	// drops those via daySignature). Two guards keep an incoming push from
	// clobbering an in-progress edit:
	//   1. never adopt mid-gesture (a drag owns the blocks until it commits),
	//   2. skip if the incoming schedule already matches ours (nothing to do).
	// Together these preserve the in-place editing model below — the store is
	// the source and sink, not a live re-render feed during interaction.
	function adoptDay(day: Day | undefined) {
		if (gesture) return;
		const incoming = day?.blocks ?? [];
		if (daySignature(incoming) === daySignature(blocks)) return;
		blocks = incoming;
	}

	function handleBlockDelete(blockToDelete: Block) {
		const real = ownerFor(blockToDelete);
		if (!real) return;
		selection = new Set();
		// Deletion changes the array, so reassign locally (removal doesn't have
		// the reorder/identity problem an edit does), then write.
		blocks = deleteBlock(blocks, real);
		void writeToDisk();
	}

	// ── Write-back ──────────────────────────────────────────────────
	// The model: an edit mutates the live view object *in place*. `blocks` is
	// never reassigned on an edit, so nothing the render keys on changes identity
	// — no re-diff, no flicker, no lost focus/selection. The disk write is a pure
	// background side effect that reflects the state we already updated; we do
	// not read anything back from it.
	//
	// Because `blocks` is $state, Svelte 5 deep-proxies it: assigning a field on
	// a live block/task (e.g. `real.time = time`) is reactive and updates only
	// that field's DOM. `resolved` is $derived from `blocks`, so it follows too.
	//
	// In-memory array order intentionally drifts from file order: the file is
	// time-sorted on write, but the display sorts by time itself (layoutBlocks),
	// so the array's order is never observed. This is what lets a retime skip a
	// reorder — and thus skip the identity churn that a reorder would cause.

	function ownerFor(owner: Block): Block | undefined {
		return blocks.find((b) => b.source.line === owner.source.line);
	}

	function realTask(owner: Block, target: Task): Task | undefined {
		return owner.tasks.find((t) => t.source.line === target.source.line);
	}

	// Push the current `blocks` to the index. Optimistic: the index updates its
	// own memory immediately and debounces the file write; echo suppression is
	// the index's job (via daySignature), so there's nothing to track here. The
	// view is already correct — we mutated it in place — so we adopt nothing back.
	//
	// When the current day has no note yet, the first edit creates it: we resolve
	// (and if necessary create) the path, then apply. `ensureNoteForDate` is
	// idempotent, so a burst of edits before the create resolves is harmless — the
	// debounced write in the index only ever targets the final path.
	function writeToDisk() {
		if (notePath !== null) {
			index.applyDayEdit(date, notePath, blocks);
			return;
		}
		const forDate = date;
		void ensureNoteForDate(forDate).then((path) => {
			// The user may have navigated away while the note was being created;
			// only adopt the path if we're still on the same day.
			if (date === forDate) notePath = path;
			index.applyDayEdit(forDate, path, blocks);
		});
	}

	// Send a nested task back to the backlog (task context menu). The task leaves
	// the day; the entry it becomes carries its text and its explicit-or-inherited
	// association. Needs a note to write the removal into, so an unsaved day
	// creates one first — exactly like every other write here.
	async function handleMoveTaskToBacklog(owner: Block, task: Task) {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date === forDate) notePath = path;
		moveTaskToBacklog(
			index,
			settings.backlogPath,
			forDate,
			path,
			owner,
			task,
		);
	}

	function handleSetTaskStatus(owner: Block, task: Task, status: TaskStatus) {
		const real = ownerFor(owner);
		if (!real) return;
		const t = realTask(real, task);
		if (!t) return;
		t.status = status;
		void writeToDisk();
	}

	function handleSetTaskText(owner: Block, task: Task, text: string) {
		const real = ownerFor(owner);
		if (!real) return;
		const t = realTask(real, task);
		if (!t) return;
		// The typed text may end in the task's "(…)" note; split it back off.
		const parts = splitTaskText(text);
		t.text = parts.text;
		if (parts.metadata) t.metadata = parts.metadata;
		else delete t.metadata;
		void writeToDisk();
	}

	function handleDeleteTask(owner: Block, task: Task) {
		const real = ownerFor(owner);
		if (!real) return;
		real.tasks = real.tasks.filter((t) => t.source.line !== task.source.line);
		void writeToDisk();
	}

	// ── Block field write-back ──────────────────────────────────────

	function handleSetBlockTitle(block: Block, title: string) {
		const real = ownerFor(block);
		if (!real) return;
		// The typed text may end in the block's "(…)" note; split it back off.
		const parts = splitBlockTitleText(title);
		real.title = parts.title;
		if (parts.metadata) real.metadata = parts.metadata;
		else delete real.metadata;
		void writeToDisk();
	}

	function handleSetBlockTime(block: Block, time: TimeRange) {
		const real = ownerFor(block);
		if (!real) return;
		real.time = time; // in place — array position (and thus identity) unchanged
		void writeToDisk();
	}

	// A monotonically-decreasing line number for tasks created in-session, so two
	// fresh tasks don't collide on the source line the render keys on before the
	// write's reparse re-derives real lines. Any negative is a safe placeholder
	// (real lines are >= 0).


	function handleAddTask(block: Block, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		const task: Task = {
			source: { path: real.source.path, line: nextDraftLine() },
			text,
			status: " ",
		};
		real.tasks = [...real.tasks, task];
		void writeToDisk();
	}

	// A popup group's "+": a typed task in Unscheduled, filed under the group.
	async function addUnscheduled(text: string, assoc: Association | undefined) {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date !== forDate) return;
		notePath = path;
		blocks = addTaskToUnscheduled(blocks, path, text, assoc, nextDraftLine());
		writeToDisk();
	}

	function handleAddNote(block: Block, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		real.notes = notesWithAdded(real, text);
		void writeToDisk();
	}

	// Blank text deletes the note.
	function handleSetNoteText(block: Block, index: number, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		real.notes = notesWithText(real, index, text);
		void writeToDisk();
	}

	function handleSetBlockAssoc(block: Block, assoc: Association | null) {
		const real = ownerFor(block);
		if (!real) return;
		if (assoc) real.assoc = assoc;
		else delete real.assoc;
		void writeToDisk();
	}

	function handleSetTaskAssoc(owner: Block, task: Task, assoc: Association | null) {
		const real = ownerFor(owner);
		if (!real) return;
		const t = realTask(real, task);
		if (!t) return;
		if (assoc) t.assoc = assoc;
		else delete t.assoc;
		void writeToDisk();
	}

	// Nest a task under `destination` at `index`. Unlike the in-place edits above,
	// the nest is a whole-array transform (materialize-on-move lives in the
	// writer), so we reassign `blocks` from its result and persist. A no-op result
	// (same array) simply writes nothing new.
	function handleNestTask(
		owner: Block,
		task: Task,
		destination: Block,
		index?: number,
	) {
		const next = nestTaskUnderBlock(blocks, owner, task, destination, index);
		if (next === blocks) return;
		blocks = next;
		void writeToDisk();
	}

	// ── Block picker (nest-under-block) ──────────────────────────────
	// The task menu / action opens this; picking a block nests the task under it
	// (appending to that block's tasks). Owned here (like the assoc picker) so it
	// escapes the canvas clip.
	let blockPickerTarget = $state<{ owner: Block; task: Task } | null>(null);
	let blockPickerAnchor = $state<DOMRect | null>(null);

	// Offer every block except the task's current owner (nesting where it already
	// lives is a no-op the picker shouldn't advertise).
	const blockPickerOptions = $derived.by<BlockOption[]>(() =>
		blockPickerTarget
			? blockOptions(blocks, blockPickerTarget.owner.source.line)
			: [],
	);

	function openBlockPicker(owner: Block, task: Task, anchor: DOMRect) {
		blockPickerTarget = { owner, task };
		blockPickerAnchor = anchor;
	}

	function closeBlockPicker() {
		blockPickerTarget = null;
		blockPickerAnchor = null;
	}

	function onPickBlock(option: BlockOption) {
		if (blockPickerTarget) {
			handleNestTask(blockPickerTarget.owner, blockPickerTarget.task, option.block);
		}
		closeBlockPicker();
	}

	// ── Association picker ───────────────────────────────────────────
	// A single floating picker, opened from a block's or task's context menu /
	// action. DayView owns it (not the block) so it isn't clipped by the canvas.
	// The target is either a block or a (block, task) pair.
	type PickerTarget =
		| { kind: "block"; block: Block }
		| { kind: "task"; block: Block; task: Task };

	let pickerTarget = $state<PickerTarget | null>(null);
	let pickerAnchor = $state<DOMRect | null>(null);

	// The association currently on the target, to preselect / offer "Clear".
	const pickerCurrent = $derived.by(() => {
		if (!pickerTarget) return undefined;
		return pickerTarget.kind === "block"
			? pickerTarget.block.assoc
			: pickerTarget.task.assoc;
	});

	function openAssocPicker(block: Block, anchor: DOMRect) {
		pickerTarget = { kind: "block", block };
		pickerAnchor = anchor;
	}

	function openTaskAssocPicker(block: Block, task: Task, anchor: DOMRect) {
		pickerTarget = { kind: "task", block, task };
		pickerAnchor = anchor;
	}

	function closeAssocPicker() {
		pickerTarget = null;
		pickerAnchor = null;
	}

	function onPickAssoc(assoc: Association | null) {
		if (pickerTarget?.kind === "block") {
			handleSetBlockAssoc(pickerTarget.block, assoc);
		} else if (pickerTarget?.kind === "task") {
			handleSetTaskAssoc(pickerTarget.block, pickerTarget.task, assoc);
		}
		closeAssocPicker();
	}

	// Tasks keyed by their block's source line, so lookups survive the preview
	// pass (which clones blocks into new objects but keeps their source).
	const tasksBySource = $derived.by(() => {
		const map = new Map<number, ResolvedTask[]>();
		for (const block of blocks) map.set(block.source.line, []);
		for (const task of resolved) map.get(task.block.source.line)?.push(task);
		return map;
	});

	// ── Interaction state ──────────────────────────────────────────
	// A live gesture (move/resize/create) previews in local state and only
	// writes on drop, so the file isn't churned mid-drag (and the timeline
	// doesn't flicker from re-parsing under the pointer).

	let selection = $state<Set<Block>>(new Set());
	let gesture = $state<Gesture | null>(null);
	// Previewed ranges for blocks under an active move/resize, keyed by block.
	let preview = $state<Map<Block, TimeRange>>(new Map());
	// A create gesture's sketched range, positioned but not yet a real block.
	let draft = $state<TimeRange | null>(null);
	let canvasEl = $state<HTMLDivElement>();

	// ── Task drag-to-nest state ─────────────────────────────────────
	// A separate gesture from block move/resize: a task grabbed by long-press,
	// dragged over blocks, and dropped into one. Tracked here (the canvas owner)
	// because the drop target is a sibling block the task can't see. `taskDrop` is
	// the live insertion slot passed down so the hovered block draws an indicator.
	let taskDrag = $state<TaskDragState | null>(null);
	let taskDrop = $state<TimelineDrop | null>(null);
	// Scrolls the timeline when the drag nears its edge (see dragScroll.ts).
	let dragScroll: DragScroll | undefined;

	// What every timeline draws for the live task drag, whichever view started
	// it (this one, a Week column, or the Grid): the drop line in a block, the
	// dimmed origin row, and the new-block preview over empty time.
	const dropSlot = $derived.by(() => {
		const drop = dragPreview?.drop;
		return drop?.kind === "block" && drop.date === date
			? { blockLine: drop.blockLine, index: drop.index }
			: undefined;
	});
	const dragTaskLine = $derived(
		dragPreview?.from.date === date ? dragPreview.from.line : undefined,
	);
	const timePreview = $derived.by(() => {
		const p = dragPreview;
		const drop = p?.drop;
		if (!p || drop?.kind !== "time" || drop.date !== date) return null;
		const top = minutesToOffset(drop.time.start, geo);
		return {
			top,
			height: minutesToOffset(drop.time.end, geo) - top,
			label: p.label,
			duplicate: p.duplicate,
		};
	});

	// Hover link: report what's under the pointer; glow what another view points at.
	function hoverEnter(target: HoverTarget) {
		links.setHover(target);
	}
	function hoverLeave(target: HoverTarget) {
		links.clearHover(target);
	}
	function taskHover(task: Task, on: boolean) {
		// Only untimed (Unscheduled) rows report here, so the task lights alone.
		const target: HoverTarget = { kind: "task", path: task.source.path, line: task.source.line };
		if (on) hoverEnter(target);
		else hoverLeave(target);
	}
	function isLinked(task: Task): boolean {
		const h = hovered;
		return h?.kind === "task" && h.path === task.source.path && h.line === task.source.line;
	}

	// Blocks with the live preview applied, so layout math sees the dragged
	// position. Untimed blocks pass through untouched.
	const displayBlocks = $derived.by(() => {
		if (preview.size === 0) return blocks;
		return blocks.map((b) => {
			const time = preview.get(b);
			return time ? { ...b, time } : b;
		});
	});

	const placements = $derived(layoutBlocks(displayBlocks, geo));

	// Map a display block back to its selection membership. Preview produces new
	// objects, so we compare by source line (stable within a render).
	const selectedLines = $derived(
		new Set([...selection].map((b) => b.source.line)),
	);
	function isSelected(b: Block): boolean {
		return selectedLines.has(b.source.line);
	}

	// The draft rectangle, if a create gesture has covered enough distance.
	const draftRect = $derived(
		draft
			? {
					top: minutesToOffset(draft.start, geo),
					height: minutesToOffset(draft.end, geo) - minutesToOffset(draft.start, geo),
				}
			: null,
	);

	// Untimed blocks (the Unscheduled inbox and any other untimed item) have no
	// position on the timeline, so their tasks list behind the tray's Unscheduled
	// pill.
	const unscheduled = $derived(blocks.filter((b) => !b.scheduled));
	const unscheduledCount = $derived(
		unscheduled.reduce((n, b) => n + (tasksBySource.get(b.source.line) ?? []).length, 0),
	);
	// Each tray list grouped by association (groupByAssoc.ts).
	const unscheduledGroups = $derived(
		groupByAssoc(
			unscheduled.flatMap((block) =>
				(tasksBySource.get(block.source.line) ?? []).map((task) => ({ block, task })),
			),
			(i) => i.task.owner,
			resolve,
		),
	);

	// The strip of pills above the timeline, and what its peeks hang under.
	let trayEl = $state<HTMLDivElement>();
	const showUnscheduled = $derived(unscheduledCount > 0 || dragPreview !== null);
	const showLeftovers = $derived(offeredLeftovers.length > 0 && leftDay !== undefined);
	const inboxCount = $derived(surfaced.length);
	const showInbox = $derived(inboxCount > 0);
	// The Inbox — resurfacing backlog entries waiting on a decision,
	// apart from Unscheduled and grouped by association. Yesterday's open tasks
	// get the banner at the top instead.
	const inboxGroups = $derived(groupByAssoc(surfaced, (e) => e.assoc, resolve));
	const leftFrom = $derived(leftDay ? dayLabel(leftDay.date) : "");
	const hasTray = $derived(
		offeredRoutines.count > 0 || showUnscheduled || surfaced.length > 0,
	);
	// Which lists a click has toggled into the view. They push the timeline down
	// until clicked off.
	type TrayList = "unscheduled" | "inbox";
	let trayOpen = $state<Record<TrayList, boolean>>({
		unscheduled: false,
		inbox: false,
	});
	function toggleTray(list: TrayList) {
		trayOpen[list] = !trayOpen[list];
	}
	const anyTrayOpen = $derived(
		(showUnscheduled && trayOpen.unscheduled) ||
			(showInbox && trayOpen.inbox),
	);

	const needleTop = $derived(minutesToOffset(nowMinutes, geo));
	const needleVisible = $derived(
		nowMinutes >= geo.startHour * 60 && nowMinutes <= geo.endHour * 60,
	);

	// ── Gesture lifecycle ──────────────────────────────────────────

	// Pointer offset (px) from the top of the canvas body for an event.
	function canvasOffset(event: PointerEvent): number {
		const rect = canvasEl?.getBoundingClientRect();
		return event.clientY - (rect?.top ?? 0);
	}

	// A gesture only "commits" once the pointer has moved past this many pixels,
	// so a plain click selects (or does nothing) instead of nudging a block by a
	// stray pixel.
	const DRAG_THRESHOLD_PX = 3;
	let gestureOriginY = $state(0);
	let gestureMoved = $state(false);

	// Started from a block (move or resize). Selection rules follow the platform
	// convention: shift/ctrl toggles, a plain press on an unselected block makes
	// it the sole selection.
	function onBlockGestureStart(
		mode: "move" | "resize-top" | "resize-bottom",
		block: Block,
		event: PointerEvent,
	) {
		const additive = event.shiftKey || event.metaKey || event.ctrlKey;
		// Select mode (touch, spec decision 138): a tap adds a block, a tap on a
		// selected one takes it out, and a hold on one drags them all.
		let started = false;
		if (selectMode && mode === "move" && selection.has(block)) {
			untapOnRelease(event, block, () => started);
		} else if (selectMode && mode === "move") {
			selection = new Set([...selection, block]);
		} else if (additive) {
			const next = new Set(selection);
			if (next.has(block)) next.delete(block);
			else next.add(block);
			selection = next;
		} else if (!selection.has(block)) {
			selection = new Set([block]);
		}

		// Resize always acts on the single grabbed block; move acts on the whole
		// selection so a group can be dragged together.
		const targets =
			mode === "move" && selection.size > 0 ? [...selection] : [block];

		// The canvas sees this press next (it bubbles); it isn't empty time.
		blockPressed = true;
		const el = event.currentTarget as Element | null;
		const begin = () => {
			started = true;
			gesture = beginBlockGesture(mode, targets, canvasOffset(event), geo);
			gestureOriginY = event.clientY;
			gestureMoved = false;
			capturePointer(el, event);
		};
		// A resize handle shows only on a selected block and starts at once; a
		// move on touch waits for a hold, so a swipe over a block scrolls.
		// A resize handle, or the move grip, shows only on a selected block and
		// starts at once.
		if (mode !== "move" || pressOnMoveGrip(event.target)) begin();
		else if (event.pointerType === "mouse" || !pressOnBlockChild(event.target)) {
			startAfterHold(event, () => {
				// A task's own hold may have matured first and started its drag.
				if (!taskDrag) begin();
			});
		}
	}

	// In select mode, a selected block pressed and released without a drag
	// leaves the selection.
	function untapOnRelease(press: PointerEvent, block: Block, dragged: () => boolean) {
		const win = (press.target as Node | null)?.ownerDocument?.defaultView ?? window;
		const up = (e: PointerEvent) => {
			if (e.pointerId !== press.pointerId) return;
			win.removeEventListener("pointerup", up);
			win.removeEventListener("pointercancel", up);
			if (e.type === "pointerup" && !dragged()) {
				const next = new Set(selection);
				next.delete(block);
				selection = next;
			}
		};
		win.addEventListener("pointerup", up);
		win.addEventListener("pointercancel", up);
	}

	// Touch has no Shift or Ctrl/Cmd to select several blocks: the header's
	// Select toggle stands in (spec decision 138). Off clears the selection.
	let selectMode = $state(false);
	function toggleSelectMode() {
		selectMode = !selectMode;
		if (!selectMode) selection = new Set();
	}

	// Set by a block press, so the canvas leaves that press alone.
	let blockPressed = false;

	// Pressed on empty canvas: begin a create gesture and clear any selection.
	// On touch the create waits for a hold (startAfterHold).
	function onCanvasPointerDown(event: PointerEvent) {
		const onBlock = blockPressed;
		blockPressed = false;
		if (event.button !== 0) return;
		if (onBlock || gesture) return;
		selection = new Set();
		const el = event.currentTarget as Element | null;
		startAfterHold(event, () => {
			gesture = beginCreateGesture(canvasOffset(event), geo);
			gestureOriginY = event.clientY;
			gestureMoved = false;
			capturePointer(el, event);
		});
	}

	function capturePointer(el: Element | null, event: PointerEvent) {
		el?.setPointerCapture?.(event.pointerId);
	}

	function onPointerMove(event: PointerEvent) {
		if (!gesture) return;
		// Suppress sub-threshold jitter so a click isn't read as a drag.
		if (
			!gestureMoved &&
			Math.abs(event.clientY - gestureOriginY) < DRAG_THRESHOLD_PX
		) {
			return;
		}
		gestureMoved = true;
		const p = updateGesture(gesture, canvasOffset(event), notePath ?? "");
		preview = p.ranges;
		draft = p.draft ?? null;
	}

	async function onPointerUp() {
		if (!gesture) return;
		const g = gesture;
		const committedPreview = preview;
		const committedDraft = draft;
		const moved = gestureMoved;

		// Reset interaction state before persisting; the reparse from the write
		// will rebuild block identities anyway.
		gesture = null;
		preview = new Map();
		draft = null;

		if (!moved) return; // a click, not a drag — selection already handled

		if (g.mode === "create") {
			if (committedDraft) await commitCreate(committedDraft);
			return;
		}
		if (committedPreview.size > 0) await commitRetime(committedPreview);
	}

	// The browser took the pointer (a touch that turned into a scroll, a system
	// gesture) or the window lost focus: drop the gesture without writing. Left
	// live, the next pointerup anywhere would commit its stale preview.
	function cancelGesture() {
		gesture = null;
		preview = new Map();
		draft = null;
	}

	async function commitRetime(ranges: Map<Block, TimeRange>) {
		// Apply each new range in place on the live block. `ranges` is keyed by the
		// preview's block objects; match back to the live array by source line.
		for (const [previewBlock, time] of ranges) {
			const real = ownerFor(previewBlock);
			if (real) real.time = time;
		}
		// Selection is intentionally preserved — the dragged block stays selected,
		// so it keeps focus and its handles.
		writeToDisk();
	}

	async function commitCreate(range: TimeRange) {
		// Create into the current day's note, making the note if it doesn't exist
		// yet. `makeBlock` only needs the path for its SourceRef; a placeholder is
		// fine because the block's identity is re-derived on the next reparse.
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		// The create may have awaited note-creation across a navigation. If the
		// day changed underneath us, drop this block rather than land it on the
		// wrong day's timeline.
		if (date !== forDate) return;
		notePath = path;
		// A unique negative line so nothing created before the reparse collides on
		// the source line the writer matches by and the keyed `{#each}` renders by.
		// The allocator is plugin-wide: the Grid can have already put an unsaved
		// Unscheduled block into this same day, and a shared line would make every
		// later edit to this block land on that one instead.
		const block = makeBlock(range, path, undefined, nextDraftLine());
		blocks = [...blocks, block]; // growing the array doesn't reorder existing ones
		writeToDisk();
		if (settings.askAssocOnBlockCreate) askAssocFor(block);
	}

	// Open the association picker on a block that was just created. The picker is
	// anchored to the block's own element, which only exists after the create has
	// rendered — hence the frame wait. Silently skipped if the element isn't there
	// (the day was navigated away from mid-create).
	function askAssocFor(block: Block) {
		window.requestAnimationFrame(() => {
			const el = scrollEl?.querySelector<HTMLElement>(
				`[data-block-line="${block.source.line}"]`,
			);
			if (el) openAssocPicker(block, el.getBoundingClientRect());
		});
	}

	// ── Task drag-to-nest lifecycle ─────────────────────────────────
	// Long-press on a task body fires this. We enter a drag: block gestures are
	// suppressed for its duration, the window move/up listeners route to the drag
	// (see onMount), and a ghost follows the pointer. Dropping over a block nests
	// the task there; dropping elsewhere (or Escape) cancels.

	function onTaskGrab(owner: Block, task: Task, event: PointerEvent) {
		// A grabbed task shouldn't also be starting a block move; clear any gesture
		// the underlying press may have armed.
		gesture = null;
		preview = new Map();
		draft = null;
		selection = new Set();
		taskDrag = {
			owner,
			task,
			ghostX: event.clientX,
			ghostY: event.clientY,
			label: task.text,
			duplicate: event.ctrlKey || event.metaKey,
		};
		// Any timeline is a target: this one, a Week column, another Day view.
		taskDrop = hitTestTimeline(event);
		publishDrag();
		dragScroll?.stop();
		dragScroll = startDragScroll(event, onTaskDragMove);
	}

	function onTaskDragMove(event: PointerEvent) {
		if (!taskDrag) return;
		taskDrag = {
			...taskDrag,
			ghostX: event.clientX,
			ghostY: event.clientY,
			duplicate: event.ctrlKey || event.metaKey,
		};
		taskDrop = hitTestTimeline(event);
		publishDrag();
		dragScroll?.update(event);
	}

	// What a drop applies: the drag's modifiers plus the block-name setting.
	function dropMods(drag: TaskDragState) {
		return { duplicate: drag.duplicate, blockTitle: settings.dropBlockTitle };
	}

	function publishDrag() {
		const drag = taskDrag;
		links.setDrag(
			drag
				? {
						from: { date, line: drag.task.source.line },
						drop: taskDrop,
						label: newBlockLabel(drag.task, drag.owner, dropMods(drag)),
						duplicate: drag.duplicate,
					}
				: null,
		);
	}

	// Released: a block nests the task (another day moves it there), empty time
	// gives it a new block, Ctrl/Cmd drops a copy. One planner for every view
	// (taskDrop.ts); the index publishes the result back to us via adoptDay.
	function onTaskDragUp() {
		if (!taskDrag) return;
		const drag = taskDrag;
		const drop = taskDrop;
		cancelTaskDrag();
		if (!drop) return; // released off any timeline — cancel
		void dropTaskOnTimeline(index, date, drag.owner, drag.task, drop, dropMods(drag));
	}

	function cancelTaskDrag() {
		if (!taskDrag) return;
		taskDrag = null;
		taskDrop = null;
		dragScroll?.stop();
		dragScroll = undefined;
		links.setDrag(null);
	}

	// Portal the drag ghost to <body> so `position: fixed` resolves against the
	// viewport, not a transformed leaf-container ancestor (same reason the pickers
	// portal — see AssociationPicker).
	function portal(node: HTMLElement) {
		document.body.appendChild(node);
		return {
			destroy() {
				node.remove();
			},
		};
	}

	async function deleteSelected() {
		if (selection.size === 0) return;
		const doomed = [...selection];
		selection = new Set();
		blocks = deleteBlocks(blocks, doomed);
		writeToDisk();
	}

	function isEditableTarget(target: EventTarget | null): boolean {
		if (!(target instanceof HTMLElement)) return false;
		const tag = target.tagName;
		return (
			tag === "INPUT" ||
			tag === "TEXTAREA" ||
			target.isContentEditable
		);
	}

	function onKeyDown(event: KeyboardEvent) {
		// Don't hijack keys while the user is typing in a textbox/editor.
		if (isEditableTarget(event.target)) return;

		// Escape cancels a live task drag first (before clearing selection).
		const key = event.key.toLowerCase();
		if (key === "escape" && taskDrag) {
			event.preventDefault();
			cancelTaskDrag();
			return;
		}

		// X (or Delete/Backspace) removes the current selection.
		if (key === "x" || key === "delete" || key === "backspace") {
			if (selection.size === 0) return;
			event.preventDefault();
			void deleteSelected();
		} else if (key === "escape") {
			selection = new Set();
		}
	}

	onMount(() => {
		retarget();

		// Track the live resolver so tags re-tint when project/domain files change.
		const unsubscribeResolver = index.resolver().subscribe((r) => {
			resolve = r;
		});

		// Track the backlog so resurfaced entries surface as nudges (and update
		// live when the backlog file changes or an entry is inserted/snoozed).
		const unsubscribeBacklog = index.backlog().subscribe((e) => {
			backlogEntries = e;
		});

		// React to Grid block-badge clicks: jump to the date + scroll to the block.
		const unsubscribeReveal = reveal$.subscribe((req) => handleReveal(req));

		// Follow the Grid's focus (when "Follow the grid" is on).
		const unsubscribeFocus = links.focus$.subscribe((req) => handleFocus(req));
		const unsubscribeDrag = links.drag$.subscribe((p) => {
			dragPreview = p;
		});
		const unsubscribeHover = links.hover$.subscribe((h) => {
			hovered = h;
		});

		// The Day view no longer follows the active file — it owns its own date
		// (defaulting to today, navigable via the header). Genuine external edits
		// to the shown day arrive through the day store's subscription (adoptDay).
		const tick = window.setInterval(() => {
			nowMinutes = currentMinutes();
		}, 60_000);

		// Window-level so a drag keeps tracking even when the pointer leaves a
		// block or the canvas entirely. A live task drag takes precedence over a
		// block gesture (the two can't run at once — grabbing a task clears any
		// block gesture), so route to it first.
		const move = (e: PointerEvent) => {
			if (taskDrag) onTaskDragMove(e);
			else onPointerMove(e);
		};
		const up = () => {
			if (taskDrag) onTaskDragUp();
			else void onPointerUp();
		};
		const cancel = () => {
			cancelTaskDrag();
			cancelGesture();
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", cancel);
		window.addEventListener("blur", cancel);

		return () => {
			unsubscribeDay?.();
			unsubscribeResolver();
			unsubscribeBacklog();
			unsubscribeReveal();
			unsubscribeFocus();
			unsubscribeDrag();
			unsubscribeHover();
			cancelTaskDrag();
			window.clearInterval(tick);
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			window.removeEventListener("pointercancel", cancel);
			window.removeEventListener("blur", cancel);
		};
	});
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- tabindex lets the view receive the X / Delete / Escape keys for the
     current block selection. -->
<div
	class="day-view"
	tabindex="-1"
	onclick={handleClickOutside}
	onkeydown={onKeyDown}
>
	<!-- In the sidebar there's no tab header to move into, so the bar takes
	     Obsidian's header look in place (kairos-header-bar is-native). -->
	<div class="day-header kairos-header-bar is-native">
		<div class="day-nav" bind:this={dateNavRef}>
			<StepArrows small="a day" onstep={(dir: 1 | -1) => stepDay(dir)}>
				<button
					class="day-date"
					class:today={isToday}
					data-kairos-tour="day-date"
					title="Click to pick a date · Ctrl+click to open the daily note"
					onclick={(e) => {
						e.stopPropagation();
						void openDayNote(e);
					}}
					oncontextmenu={(e) => showDayMenu(e, date, routineActions, app)}
				>
					{dateLabel}
				</button>
			</StepArrows>

			{#if !isToday}
				<button
					class="today-btn"
					onclick={(e) => {
						e.stopPropagation();
						goToday();
					}}
				>
					Today
				</button>
			{/if}

			{#if showCalendar}
				<Popover placement="portal" style={calendarStyle} bind:el={calendarEl}>
					<Datepicker
						inline
						bind:value={calendarValue}
						onselect={onCalendarSelect}
					/>
				</Popover>
			{/if}
		</div>
		<!-- The day's menu, also on the date's right-click; the same one the
		     Week and Grid date headers open. -->
		<IconButton
			label="Day actions"
			icon="more-horizontal"
			size="m"
			onclick={(e: MouseEvent) => showDayMenu(e, date, routineActions, app)}
		/>

		<span class="day-header-spacer"></span>
		<span class="day-range-label">
			{String(geo.startHour).padStart(2, "0")}:00–{String(geo.endHour).padStart(2, "0")}:00
		</span>
		<button
			class="icon-btn follow-btn"
			class:on={settings.followGrid}
			aria-pressed={settings.followGrid}
			aria-label={settings.followGrid ? "Stop following the grid" : "Follow the grid"}
			title={settings.followGrid
				? "Following the grid: acting on a day there shows it here"
				: "Follow the grid"}
			onclick={(e) => {
				e.stopPropagation();
				toggleFollow();
			}}
		>
			<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/></svg>
		</button>
		<div class="controls-wrap" bind:this={controlsRef}>
			<button
				class="icon-btn"
				onclick={(e) => {
					e.stopPropagation();
					showControls = !showControls;
				}}
				aria-label="Timeline settings"
			>
				<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
			</button>

			{#if showControls}
				<Popover
					class="controls-popup"
					placement="anchored"
					padding="l"
					gap="m"
					style="top: calc(100% + 6px); right: 0; min-width: 170px;"
				>
					<!-- Touch only (pointer: coarse): select several blocks by tapping
					     them, where Shift and Ctrl/Cmd don't exist (spec decision 138). -->
					<label class="controls-field controls-touch-only">
						<span class="controls-label">Select several blocks</span>
						<input
							type="checkbox"
							checked={selectMode}
							onchange={() => {
								toggleSelectMode();
								showControls = false;
							}}
						/>
					</label>
					<label class="controls-field">
						<span class="controls-label">Start hour</span>
						<input
							type="number"
							class="controls-input"
							min="0"
							max="23"
							value={geo.startHour}
							onchange={(e) => commitNumber(e.currentTarget, setStartHour)}
						/>
					</label>
					<label class="controls-field">
						<span class="controls-label">End hour</span>
						<input
							type="number"
							class="controls-input"
							min="1"
							max="24"
							value={geo.endHour}
							onchange={(e) => commitNumber(e.currentTarget, setEndHour)}
						/>
					</label>
					<label class="controls-field">
						<span class="controls-label">Hour height</span>
						<input
							type="number"
							class="controls-input"
							min="20"
							max="240"
							step="5"
							value={geo.hourHeight}
							onchange={(e) => commitNumber(e.currentTarget, setHourHeight)}
						/>
					</label>
				</Popover>
			{/if}
		</div>
	</div>

	<!-- Select mode's bar, under the header while it's on (touch only). -->
	{#if selectMode}
		<div class="select-bar">
			<span class="select-bar-label">{selection.size === 0 ? "Tap blocks to select them" : `${selection.size} selected`}</span>
			<IconButton label="Delete selected blocks" icon="trash-2" onclick={() => void deleteSelected()} />
			<button class="select-bar-done" onclick={toggleSelectMode}>Done</button>
		</div>
	{/if}

	<!-- Each tray list, rendered in its pill's hover peek or, toggled on with a
	     click, in the view under the strip. -->
	<!-- Each list is grouped under one header per project or domain
	     (groupByAssoc.ts), so its rows drop their own association line. -->
	{#snippet unscheduledList()}
		{#each unscheduledGroups as group (group.key)}
			<AssocGroup
				assoc={group.assoc}
				resolved={group.resolved}
				count={group.items.length}
				{onNavigate}
				onAddText={(text: string) => addUnscheduled(text, group.assoc)}
				addLabel="Add a task here"
			>
			{#each group.items as { block, task } (task.source.line)}
				{@const r = task.owner ? resolve(task.owner) : undefined}
				<TaskRow
					{task}
					color={r?.color}
					association={task.assoc ?? task.owner}
					inherited={task.assoc === undefined && task.owner !== undefined}
					showAssociation={false}
					resolved={r}
					onNavigate={() => task.owner && onNavigate(task.owner)}
					onEditAssoc={(rect: DOMRect) => openTaskAssocPicker(block, task, rect)}
					onNest={(rect: DOMRect) => openBlockPicker(block, task, rect)}
					onMoveToBacklog={() =>
						void handleMoveTaskToBacklog(block, task)}
					onRepeat={() => requestRepeat(task, block)}
					onSetStatus={(_t: Task, status: TaskStatus) => handleSetTaskStatus(block, task, status)}
					onSetText={(_t: Task, text: string) => handleSetTaskText(block, task, text)}
					onDelete={(_t) => handleDeleteTask(block, task)}
					onGrab={(e: PointerEvent) => onTaskGrab(block, task, e)}
					highlight={isLinked(task) ? "task" : null}
					onHoverChange={(on: boolean) => taskHover(task, on)}
				/>
			{/each}
			</AssocGroup>
		{/each}
	{/snippet}
	{#snippet inboxList()}
		<div class="rs-list">
			{#each inboxGroups as group (group.key)}
				<AssocGroup
					assoc={group.assoc}
					resolved={group.resolved}
					count={group.items.length}
					{onNavigate}
				>
				{#each group.items as entry (entry.source.line)}
					<BacklogNudge
						{entry}
						resolved={entry.assoc ? resolve(entry.assoc) : undefined}
						showAssociation={false}
						onInsert={onNudgeInsert}
						onResurfaceTomorrow={onNudgeResurfaceTomorrow}
						onResurfaceAt={onNudgeResurfaceAt}
						{onNavigate}
					/>
				{/each}
				</AssocGroup>
			{/each}
		</div>
	{/snippet}
	{#snippet listIcon()}
		<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/></svg>
	{/snippet}
	{#snippet usIcon()}
		<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
	{/snippet}


	<!-- The tray: routines, Unscheduled, "Left from" and Resurfacing as one strip
	     of pills. Pointing at a pill peeks at its list over the timeline; a click
	     toggles the list into the view under the strip (decision 108). -->
	{#if hasTray}
		<div class="day-tray" bind:this={trayEl}>
			{#if offeredRoutines.count > 0}
				<RoutinesAlert
					list={offeredRoutines}
					variant="pill"
					size="m"
					label={dayLabel(date)}
					showAddAll={!settings.autoApplyRoutines}
					onAdd={(rs: Routine[]) => routineActions.insert(date, rs)}
					onAddAll={() => routineActions.addAll(date)}
				/>
			{/if}

			<!-- Shown during any task drag too, even when empty: dropping on it takes
			     a task out of its block. -->
			{#if showUnscheduled}
				<TrayPill
					label="Unscheduled"
					count={unscheduledCount}
					title="Unscheduled"
					expanded={trayOpen.unscheduled}
					onToggle={() => toggleTray("unscheduled")}
					anchor={() => trayEl}
					icon={listIcon}
					dropDate={date}
					dragging={dragPreview !== null}
					dropTarget={dragPreview?.drop?.kind === "unscheduled" && dragPreview.drop.date === date}
				>
					{@render unscheduledList()}
				</TrayPill>
			{/if}

			<!-- The Inbox — yesterday's open tasks and resurfacing backlog
			     entries, both waiting on a decision, as one pill. -->
			{#if showInbox}
				<TrayPill
					label="Inbox"
					count={inboxCount}
					tone={offeredLeftovers.length > 0 ? "warn" : "neutral"}
					title="Inbox"
					expanded={trayOpen.inbox}
					onToggle={() => toggleTray("inbox")}
					anchor={() => trayEl}
					icon={usIcon}
					dragging={dragPreview !== null}
				>
					{@render inboxList()}
				</TrayPill>
			{/if}
		</div>
	{/if}

	<!-- Under the tray, one quiet line while there are leftovers to answer:
	     "Left open 5", Review, and leave / bring all (LeftoverBanner.svelte). -->
	{#if showLeftovers}
		<LeftoverBanner
			items={offeredLeftovers}
			fromLabel={leftFrom}
			label={leftDay ? leftOpenLabel(leftDay.date, date) : ""}
			{resolve}
			onSettle={settleLeftover}
			onBring={bringLeftover}
			onBringAll={bringAllLeftovers}
			onLeave={leaveLeftovers}
		/>
	{/if}

	<!-- The lists toggled into the view, in the strip's order. -->
	{#if anyTrayOpen}
		<div class="day-tray-lists">
			{#if showUnscheduled && trayOpen.unscheduled}
				<!-- A drop target like its pill: dropping takes a task out of its block. -->
				<div
					class="tray-list"
					class:drop-target={dragPreview?.drop?.kind === "unscheduled" && dragPreview.drop.date === date}
					data-unscheduled-date={date}
				>
					<div class="tray-list-head">{@render listIcon()}<span>Unscheduled</span></div>
					{@render unscheduledList()}
				</div>
			{/if}
			{#if showInbox && trayOpen.inbox}
				<div class="tray-list">
					<div class="tray-list-head">
						{@render usIcon()}<span>Inbox</span>
					</div>
					{@render inboxList()}
				</div>
			{/if}
		</div>
	{/if}

	<!-- The timeline always renders, even for a day with no note yet: creating a
	     block on an empty day lazily creates the daily note (see writeToDisk). -->
	<div class="day-scroll" data-drag-scroll bind:this={scrollEl}>
		<div class="day-body" style={`height: ${bodyHeight}px;`}>
				<!-- Hour gutter -->
				<div class="day-gutter">
					{#each hours as hour (hour)}
						<div
							class="day-hour-label"
							style={`top: ${minutesToOffset(hour * 60, geo)}px;`}
						>
							{String(hour).padStart(2, "0")}:00
						</div>
					{/each}
				</div>

				<!-- Positioned blocks + grid lines. Pressing empty canvas starts a
				     create-drag; presses on a block are handled by the block. -->
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="day-canvas"
					class:creating={gesture?.mode === "create"}
					data-kairos-tour="day-canvas"
					data-tl-date={date}
					data-tl-start-hour={geo.startHour}
					data-tl-end-hour={geo.endHour}
					data-tl-hour-height={geo.hourHeight}
					data-tl-top-pad={geo.topPad}
					bind:this={canvasEl}
					onpointerdown={onCanvasPointerDown}
				>
					{#each hours as hour (hour)}
						<div
							class="day-hour-line"
							style={`top: ${minutesToOffset(hour * 60, geo)}px;`}
						></div>
					{/each}

					{#if needleVisible}
						<div class="day-needle" style={`top: ${needleTop}px;`}></div>
					{/if}

					{#each placements as p (p.block.source.line)}
						<TimelineBlock
							block={p.block}
							tasks={tasksBySource.get(p.block.source.line) ?? []}
							top={p.top}
							height={p.height}
							column={p.column}
							lanes={p.lanes}
							selected={isSelected(p.block)}
							dragging={gesture !== null && isSelected(p.block)}
							{resolve}
							{onNavigate}
							onGestureStart={onBlockGestureStart}
							onDelete={handleBlockDelete}
							onSetTaskStatus={handleSetTaskStatus}
							onSetTaskText={handleSetTaskText}
							onDeleteTask={handleDeleteTask}
							onSetBlockTitle={handleSetBlockTitle}
							onSetBlockTime={handleSetBlockTime}
							onAddTask={handleAddTask}
							onAddNote={handleAddNote}
							onSetNoteText={handleSetNoteText}
							onMoveTaskToBacklog={(owner: Block, task: Task) =>
								void handleMoveTaskToBacklog(owner, task)}
							onDuplicateTask={(owner: Block, task: Task) => void duplicateTask(index, date, owner, task)}
							onEditAssoc={openAssocPicker}
							onEditTaskAssoc={openTaskAssocPicker}
							onNestTask={openBlockPicker}
							onTaskGrab={onTaskGrab}
							{dragTaskLine}
							{dropSlot}
							dragActive={dragPreview !== null}
							hover={hovered}
							onHoverEnter={hoverEnter}
							onHoverLeave={hoverLeave}
						/>
					{/each}

					{#if draftRect}
						<div
							class="day-draft"
							style={`top: ${draftRect.top}px; height: ${draftRect.height}px;`}
						></div>
					{/if}

					{#if timePreview}
						<!-- Where a task released here would land: a new block. -->
						<div
							class="kairos-drop-preview"
							class:duplicate={timePreview.duplicate}
							style={`top: ${timePreview.top}px; height: ${timePreview.height}px;`}
						>
							<span class="kairos-drop-preview-label">{timePreview.label}</span>
						</div>
					{/if}
				</div>
			</div>

		</div>
</div>

{#if pickerTarget && pickerAnchor}
	<AssociationPicker
		options={index.associationOptions()}
		create={(kind: Association["kind"], name: string) => createAssociation(index, kind, name)}
		current={pickerCurrent}
		anchor={pickerAnchor}
		onPick={onPickAssoc}
		onClose={closeAssocPicker}
	/>
{/if}

{#if blockPickerTarget && blockPickerAnchor}
	<BlockPicker
		colorOf={(o: BlockOption) => (o.block.assoc ? resolve(o.block.assoc).color : undefined)}
		options={blockPickerOptions}
		anchor={blockPickerAnchor}
		onPick={onPickBlock}
		onClose={closeBlockPicker}
	/>
{/if}

{#if resurfaceEntry && resurfaceAnchor}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div
		class="resurface-popup"
		use:portal
		bind:this={resurfacePopupEl}
		style={resurfaceStyle}
		onclick={(e) => e.stopPropagation()}
	>
		<Datepicker inline bind:value={resurfaceValue} onselect={onResurfaceAtSelect} />
	</div>
{/if}

{#if taskDrag}
	<!-- The floating ghost that follows the pointer during a task drag. -->
	<div
		class="task-ghost"
		class:duplicating={taskDrag.duplicate}
		use:portal
		style={`left: ${taskDrag.ghostX + 12}px; top: ${taskDrag.ghostY + 8}px;`}
	>
		{#if taskDrag.duplicate}<span class="ghost-copy-badge">+</span>{/if}
		{taskDrag.label}
	</div>
{/if}

<style>
	/* The drag ghost is portaled to <body>, so it needs a global selector to be
	   styled (component-scoped rules wouldn't reach it there). */
	:global(.task-ghost) {
		position: fixed;
		z-index: 1000;
		pointer-events: none;
		max-width: 220px;
		padding: 3px 8px;
		font-size: 12px;
		color: var(--text-normal);
		background: var(--background-primary);
		border: 1px solid var(--interactive-accent);
		border-radius: 5px;
		box-shadow: var(--shadow-s);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		opacity: 0.95;
	}

	/* Ctrl-drag duplicate: green frame + a "+" badge → "drop a copy". */
	:global(.task-ghost.duplicating) {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		border-color: var(--color-green, #3aa675);
	}
	:global(.ghost-copy-badge) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: var(--color-green, #3aa675);
		color: var(--text-on-accent, #fff);
		font-size: 11px;
		font-weight: 700;
		line-height: 1;
	}

	.day-view {
		display: flex;
		flex-direction: column;
		height: 100%;
	}

	/* A brief highlight on a block revealed from the Grid's badge click. `:global`
	   because the class is toggled on a TimelineBlock's root (a child component). */
	:global(.tl-block.reveal-flash) {
		animation: reveal-flash 1.2s ease-out;
	}
	@keyframes reveal-flash {
		0%,
		40% {
			box-shadow: 0 0 0 2px var(--interactive-accent);
		}
		100% {
			box-shadow: 0 0 0 0 transparent;
		}
	}

	.day-header {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 8px 10px 6px;
		flex-shrink: 0;
	}

	/* ── Day navigation (arrows + date label + calendar) ── */
	.day-nav {
		position: relative;
		display: flex;
		align-items: center;
		gap: 4px;
	}

	.day-date {
		font-size: 12px;
		font-weight: 600;
		color: var(--text-normal);
		font-variant-numeric: tabular-nums;
		background: transparent;
		border: 1px solid transparent;
		border-radius: 6px;
		padding: 3px 8px;
		cursor: pointer;
		white-space: nowrap;
	}

	.day-date:hover {
		background: var(--background-modifier-hover);
	}

	/* When viewing today, tint the label with the accent so it's obvious. */
	.day-date.today {
		color: var(--interactive-accent);
	}

	.today-btn {
		font-size: 11px;
		font-weight: 600;
		color: var(--text-muted);
		background: var(--background-primary-alt);
		border: 1px solid var(--background-modifier-border);
		border-radius: 6px;
		padding: 3px 8px;
		cursor: pointer;
	}

	.today-btn:hover {
		background: var(--background-modifier-hover);
		color: var(--text-normal);
	}

	/* The inline calendar drops below the date label. */

	.day-header-spacer {
		flex: 1;
	}

	.day-range-label {
		font-size: 11px;
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}

	/* ── Inline controls (Holos-style icon button + popover) ── */
	.controls-wrap {
		position: relative;
		display: flex;
		align-items: center;
	}

	.icon-btn {
		border: 1px solid var(--background-modifier-border);
		border-radius: 6px;
		background: var(--background-primary-alt);
		color: var(--text-muted);
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		height: 26px;
		width: 26px;
		flex-shrink: 0;
	}

	.icon-btn:hover {
		background: var(--background-modifier-hover);
		color: var(--text-normal);
	}

	/* "Follow the grid" is on: the link icon takes the accent. */
	/* Touch only: the select-mode switch in the gear popover. On a phone the
	   hour range is in that popover too, so the header drops it for room. */
	.controls-touch-only {
		display: none;
	}
	@media (pointer: coarse) {
		.controls-touch-only {
			display: flex;
		}
		.day-range-label {
			display: none;
		}
		.day-header {
			gap: 2px;
			padding-inline: 4px;
		}
		/* The date navigator gives way (and scrolls sideways if it must), so
		   the gear stays in view when "Today" joins the header. */
		.day-header .day-nav {
			flex: 0 1 auto;
			min-width: 0;
			overflow-x: auto;
			scrollbar-width: none;
		}
		.day-header .controls-wrap {
			flex-shrink: 0;
		}
	}
	.select-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 10px;
		border-bottom: 1px solid var(--background-modifier-border);
		background: var(--background-secondary);
		flex-shrink: 0;
	}
	.select-bar-label {
		flex: 1;
		color: var(--text-muted);
	}

	.follow-btn.on {
		color: var(--interactive-accent);
		border-color: var(--interactive-accent);
	}

	/* Some themes reset `svg { width: var(--icon-size) }`, and a CSS rule beats
	   the inline width/height attributes — collapsing the icon to 0. Pin the size
	   back explicitly and stop flex from shrinking it. */
	.icon-btn svg {
		width: 14px;
		height: 14px;
		flex-shrink: 0;
	}

	.controls-field {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}

	.controls-label {
		font-size: 12px;
		color: var(--text-muted);
		white-space: nowrap;
	}

	.controls-input {
		width: 56px;
		padding: 3px 6px;
		border: 1px solid var(--background-modifier-border);
		border-radius: 4px;
		background: var(--background-primary-alt);
		color: var(--text-normal);
		font-size: 12px;
		text-align: center;
	}


	.day-scroll {
		flex: 1;
		overflow-y: auto;
		/* Reserve the scrollbar's gutter even when it isn't shown, so the timeline
		   keeps a constant width instead of shifting when content overflows. */
		scrollbar-gutter: stable;
	}

	.day-body {
		position: relative;
		display: flex;
	}

	/* ── Hour gutter ── */
	.day-gutter {
		width: 46px;
		min-width: 46px;
		position: relative;
		border-right: 1px solid var(--background-modifier-border);
	}

	.day-hour-label {
		position: absolute;
		right: 6px;
		transform: translateY(-0.5em);
		font-size: 10px;
		color: var(--text-muted);
		font-variant-numeric: tabular-nums;
	}

	/* ── Canvas ── */
	.day-canvas {
		position: relative;
		flex: 1;
		min-width: 0;
		cursor: crosshair;
	}

	/* Sketched rectangle shown while dragging out a new block. */
	.day-draft {
		position: absolute;
		left: 2px;
		width: calc(92% - 4px);
		border: 1px dashed var(--interactive-accent);
		border-radius: 5px;
		background: var(--interactive-accent);
		opacity: 0.18;
		pointer-events: none;
		z-index: 4;
	}

	.day-hour-line {
		position: absolute;
		left: 0;
		right: 0;
		border-top: 1px solid var(--background-modifier-border);
		opacity: 0.5;
	}

	.day-needle {
		position: absolute;
		left: 0;
		right: 0;
		height: 2px;
		background: var(--color-red, var(--interactive-accent));
		z-index: 3;
		pointer-events: none;
	}

	.day-needle::before {
		content: "";
		position: absolute;
		left: -3px;
		top: -3px;
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-red, var(--interactive-accent));
	}

	/* ── Unscheduled ── */
	/* A live task drag would drop here, out of its block. */






	/* ── Routines (the shown day's missing routines, folded) ── */
	.day-tray {
		flex-shrink: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		padding: 4px 8px;
		border-bottom: 1px solid var(--background-modifier-border);
	}
	/* Toggled-on lists push the timeline down, up to a little under half the
	   view; past that they scroll on their own. */
	.day-tray-lists {
		flex-shrink: 0;
		max-height: 45%;
		overflow-y: auto;
		border-bottom: 1px solid var(--background-modifier-border);
	}
	.tray-list {
		display: flex;
		flex-direction: column;
		gap: 1px;
		padding: 2px 8px 6px;
	}
	.tray-list.drop-target {
		box-shadow: inset 0 0 0 2px var(--interactive-accent);
		background: color-mix(in srgb, var(--interactive-accent) 8%, transparent);
	}
	.tray-list + .tray-list {
		border-top: 1px solid var(--background-modifier-border);
	}
	.tray-list-head {
		display: flex;
		align-items: center;
		gap: 5px;
		padding: 4px 2px;
		font-size: 11px;
		font-weight: 600;
		color: var(--text-muted);
		user-select: none;
	}
	.tray-list-head :global(svg) {
		flex-shrink: 0;
	}
	.rs-list {
		display: flex;
		flex-direction: column;
		gap: 3px;
	}

	/* ── Leftovers (the previous day's open tasks, offered on today) ── */

	/* ── Resurfacing (backlog nudges due today) ── */

	/* Places the calendar, which draws its own popover panel. */
	.resurface-popup {
		position: fixed;
		z-index: var(--layer-menu);
	}
</style>
