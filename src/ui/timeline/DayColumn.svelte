<script lang="ts">
	import { TFile } from "obsidian";
	import type { App } from "obsidian";
	import { onMount } from "svelte";
	import type { Unsubscriber } from "svelte/store";
	import { resolveBlocks } from "../../resolver";
	import type {
		Association,
		Block,
		Day,
		ISODate,
		ResolvedTask,
		Task,
		TaskStatus,
		TimeRange,
	} from "../../types";
	import { addTaskToUnscheduled, deleteBlock, deleteBlocks, makeBlock, nestTaskUnderBlock, notesWithAdded, notesWithText, splitBlockTitleText, splitTaskText } from "../../writer";
	import { moveTaskToBacklog } from "../../backlogActions";
	import { formatTimeRange } from "../../parser";
	import { daySignature, type KairosIndex, type Resolver } from "../../index";
	import { navigateToAssociation } from "../../navigate";
	import {
		hitTestTimeline,
		type IncomingBlock,
		type TaskDragState,
		type UnscheduledItem,
	} from "./taskDrag";
	import { startDragScroll, type DragScroll } from "../dragScroll";
	import { newBlockLabel, type TimelineDrop } from "../../taskDrop";
	import { dropTaskOnTimeline, duplicateTask } from "./dropTask";
	import { pressOnBlockChild, pressOnMoveGrip, startAfterHold } from "../actions/touchHold";
	import type { DragPreview, HoverTarget, ViewLinks } from "../../viewLinks";
	import {
		dateFromISO,
		ensureNoteForDate,
		notePathForDate,
		todayISO,
	} from "../../dayNote";
	import { nextDraftLine } from "../../draftLine";
	import TimelineBlock from "./TimelineBlock.svelte";
	import TaskRow from "../task/Task.svelte";
	import { requestRepeat } from "../../routines/repeat";
	import {
		type Gesture,
		beginBlockGesture,
		beginCreateGesture,
		updateGesture,
	} from "./interactions";
	import {
		type TimelineGeometry,
		gridHeight,
		layoutBlocks,
		minutesToOffset,
	} from "./layout";

	// A single day's timeline column. Owns everything vertical for its date:
	// the day-store subscription, in-place write-back, and move/resize/create
	// gestures. The shared hour geometry (and gutter) live in the parent, so a
	// week of columns share one time axis.
	//
	// Cross-day drag is the parent's job: this column reports the start of a
	// block move via `onCrossDayGrab`, and the parent decides on drop whether the
	// block landed on another column. So a move gesture here is committed locally
	// only when the parent tells us the drop stayed in-column (default).

	interface Props {
		app: App;
		index: KairosIndex;
		date: ISODate;
		geo: TimelineGeometry;
		resolve: Resolver;
		// Opening the shared, parent-owned association picker.
		onEditAssoc: (date: ISODate, block: Block, anchor: DOMRect) => void;
		onEditTaskAssoc: (
			date: ISODate,
			block: Block,
			task: Task,
			anchor: DOMRect,
		) => void;
		// Forward a nest-under-block request up to the week-level block picker
		// (which escapes the column clip). The date routes the pick back here.
		onNestTask: (
			date: ISODate,
			owner: Block,
			task: Task,
			anchor: DOMRect,
		) => void;
		// The vault path of the global backlog file, for "move to backlog".
		backlogPath: string;
		// A block move gesture began on this column. The parent begins tracking
		// the pointer's X to detect a cross-day drop; it calls back into
		// `takeBlock`/`isDropTarget` as needed. Returns nothing — the column keeps
		// previewing vertically until `onPointerUp` resolves the drop.
		onCrossDayGrab?: (date: ISODate, block: Block, event: PointerEvent) => void;
		/** Select mode (touch): a tap adds or removes a block (spec decision 138). */
		selectMode?: boolean;
		// Open the association picker on a block the moment it is created
		// (settings.askAssocOnBlockCreate). The parent owns the picker, so this is
		// just the flag telling us to ask for it.
		askAssocOnCreate?: boolean;
		// When false, the component skips rendering its own unscheduled section.
		// The parent is then responsible for rendering it (e.g. WeekView).
		showUnscheduled?: boolean;
		// Called whenever the unscheduled task list changes, so the parent can
		// render it outside this component (used by WeekView).
		onUnscheduledChange?: (date: ISODate, items: UnscheduledItem[]) => void;
		// The Grid ↔ timeline bridge: shared drag preview and hover (viewLinks.ts).
		links: ViewLinks;
		// The title for a block made by dropping a task on empty time (a setting;
		// empty: the task's project or domain).
		dropBlockTitle?: string;
		// A block moving here from another Week column: drawn where it would land.
		incoming?: IncomingBlock | null;
		// This column's block that is moving to another column: it stays put,
		// dimmed, while the other column draws where it lands.
		leaving?: Block | null;
	}

	let {
		app,
		index,
		date,
		geo,
		resolve,
		onEditAssoc,
		onEditTaskAssoc,
		onNestTask,
		backlogPath,
		onCrossDayGrab,
		selectMode = false,
		askAssocOnCreate = false,
		showUnscheduled = true,
		onUnscheduledChange,
		links,
		dropBlockTitle = "",
		incoming = null,
		leaving = null,
	}: Props = $props();

	// Mirrors of the cross-view stores (subscribed on mount, like the resolver):
	// the live task drag from any view, and the item under the pointer.
	let dragPreview = $state<DragPreview | null>(null);
	let hovered = $state<HoverTarget | null>(null);

	function onNavigate(assoc: Association) {
		navigateToAssociation(app, resolve(assoc));
	}

	const bodyHeight = $derived(gridHeight(geo));

	let blocks = $state<Block[]>([]);
	let notePath = $state<string | null>(null);

	// Resolved tasks derive from `blocks`, so an in-place edit flows to render.
	const resolved = $derived(resolveBlocks(blocks, date));

	let unsubscribeDay: Unsubscriber | null = null;

	// (Re)point the column at `date`: resolve its note path and subscribe. Called
	// on mount and whenever `date` changes (a week-window shift reuses columns).
	function retarget(forDate: ISODate) {
		unsubscribeDay?.();
		unsubscribeDay = null;
		selection = new Set();
		preview = new Map();
		draft = null;
		notePath = notePathForDate(forDate);
		blocks = [];
		unsubscribeDay = index.day(forDate).subscribe((day) => adoptDay(day));
	}

	// Re-subscribe when the parent hands this column a new date.
	let lastDate = "";
	$effect(() => {
		if (date !== lastDate) {
			lastDate = date;
			retarget(date);
		}
	});

	function adoptDay(day: Day | undefined) {
		if (gesture) return;
		const incoming = day?.blocks ?? [];
		if (daySignature(incoming) === daySignature(blocks)) return;
		blocks = incoming;
	}

	// ── Write-back (identical model to DayView: mutate in place, then persist) ──

	function ownerFor(owner: Block): Block | undefined {
		return blocks.find((b) => b.source.line === owner.source.line);
	}

	function realTask(owner: Block, target: Task): Task | undefined {
		return owner.tasks.find((t) => t.source.line === target.source.line);
	}

	function writeToDisk() {
		if (notePath !== null) {
			index.applyDayEdit(date, notePath, blocks);
			return;
		}
		const forDate = date;
		void ensureNoteForDate(forDate).then((path) => {
			if (date === forDate) notePath = path;
			index.applyDayEdit(forDate, path, blocks);
		});
	}

	function handleBlockDelete(blockToDelete: Block) {
		const real = ownerFor(blockToDelete);
		if (!real) return;
		selection = new Set();
		blocks = deleteBlock(blocks, real);
		writeToDisk();
	}

	// Send a nested task back to the backlog. Needs a note to write the removal
	// into, so an unsaved day creates one first, like every other write here.
	async function handleMoveTaskToBacklog(owner: Block, task: Task) {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date === forDate) notePath = path;
		moveTaskToBacklog(index, backlogPath, forDate, path, owner, task);
	}

	function handleSetTaskStatus(owner: Block, task: Task, status: TaskStatus) {
		const real = ownerFor(owner);
		if (!real) return;
		const t = realTask(real, task);
		if (!t) return;
		t.status = status;
		writeToDisk();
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
		writeToDisk();
	}

	function handleDeleteTask(owner: Block, task: Task) {
		const real = ownerFor(owner);
		if (!real) return;
		real.tasks = real.tasks.filter((t) => t.source.line !== task.source.line);
		writeToDisk();
	}

	function handleSetBlockTitle(block: Block, title: string) {
		const real = ownerFor(block);
		if (!real) return;
		// The typed text may end in the block's "(…)" note; split it back off.
		const parts = splitBlockTitleText(title);
		real.title = parts.title;
		if (parts.metadata) real.metadata = parts.metadata;
		else delete real.metadata;
		writeToDisk();
	}

	function handleSetBlockTime(block: Block, time: TimeRange) {
		const real = ownerFor(block);
		if (!real) return;
		real.time = time;
		writeToDisk();
	}

	function handleAddTask(block: Block, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		const task: Task = {
			source: { path: real.source.path, line: nextDraftLine() },
			text,
			status: " ",
		};
		real.tasks = [...real.tasks, task];
		writeToDisk();
	}

	// The Week view's Unscheduled "+" for this column: a new task in the day's
	// Unscheduled, as the Grid's does. A day with no note gets one first.
	export async function addUnscheduledTask() {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date !== forDate) return;
		notePath = path;
		blocks = addTaskToUnscheduled(blocks, path, "New task", undefined, nextDraftLine());
		writeToDisk();
	}

	function handleAddNote(block: Block, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		real.notes = notesWithAdded(real, text);
		writeToDisk();
	}

	// Blank text deletes the note.
	function handleSetNoteText(block: Block, index: number, text: string) {
		const real = ownerFor(block);
		if (!real) return;
		real.notes = notesWithText(real, index, text);
		writeToDisk();
	}

	// The picker is parent-owned (so it isn't clipped by a column); we just
	// forward requests up with our date attached.
	function openAssocPicker(block: Block, anchor: DOMRect) {
		onEditAssoc(date, block, anchor);
	}
	function openTaskAssocPicker(block: Block, task: Task, anchor: DOMRect) {
		onEditTaskAssoc(date, block, task, anchor);
	}
	function openBlockPicker(owner: Block, task: Task, anchor: DOMRect) {
		onNestTask(date, owner, task, anchor);
	}

	// Nest a task under `destination` at `index` (materialize-on-move lives in the
	// writer). Reassigns `blocks` from the whole-array transform, then persists.
	// Reached from drag-drop here and from the week-level block picker (which
	// routes back via the exported `applyNest`).
	function handleNestTask(
		owner: Block,
		task: Task,
		destination: Block,
		index?: number,
	) {
		const next = nestTaskUnderBlock(blocks, owner, task, destination, index);
		if (next === blocks) return;
		blocks = next;
		writeToDisk();
	}

	// The week-level block picker calls this after a pick (it holds the picker,
	// like applyBlockAssoc). Appends the task to the chosen block.
	export function applyNest(owner: Block, task: Task, destination: Block) {
		handleNestTask(owner, task, destination);
	}

	// Snapshot of this column's blocks as picker options, excluding an owner line.
	// Exported so the week view can build its block picker for our date.
	export function currentBlocksArray(): Block[] {
		return blocks;
	}

	// The parent applies association edits back through these (it holds the
	// picker). Exposed via the component's `takeBlock`-style API below.
	export function applyBlockAssoc(block: Block, assoc: Association | null) {
		const real = ownerFor(block);
		if (!real) return;
		if (assoc) real.assoc = assoc;
		else delete real.assoc;
		writeToDisk();
	}
	export function applyTaskAssoc(
		owner: Block,
		task: Task,
		assoc: Association | null,
	) {
		const real = ownerFor(owner);
		if (!real) return;
		const t = realTask(real, task);
		if (!t) return;
		if (assoc) t.assoc = assoc;
		else delete t.assoc;
		writeToDisk();
	}

	const tasksBySource = $derived.by(() => {
		const map = new Map<number, ResolvedTask[]>();
		for (const block of blocks) map.set(block.source.line, []);
		for (const task of resolved) map.get(task.block.source.line)?.push(task);
		return map;
	});

	// The flat unscheduled list this column surfaces to WeekView. Derived (not an
	// effect) so it recomputes purely from `blocks`; the effect below only pushes
	// it up when its *content* actually changes, which breaks the render→effect→
	// render loop a naive effect would create.
	const unscheduledItems = $derived.by(() => {
		const items: UnscheduledItem[] = [];
		for (const block of unscheduled) {
			for (const task of tasksBySource.get(block.source.line) ?? []) {
				items.push({ block, task });
			}
		}
		return items;
	});

	// A stable string over just the fields WeekView renders (prefixed with the
	// date so a week-window shift always looks changed), so we notify the parent
	// only on a genuine change — not on every re-derive that produces a fresh
	// array of the same content.
	const unscheduledSig = $derived(
		date +
			"\n" +
			unscheduledItems
				.map(
					({ task }) =>
						`${task.source.line}:${task.status}:${task.text}:${task.assoc?.id ?? task.owner?.id ?? ""}`,
				)
				.join("|"),
	);

	let lastUnscheduledSig = "";
	$effect(() => {
		// Read the signature to subscribe; guard on it so the effect is inert once
		// the content is unchanged (avoids the update-depth-exceeded loop).
		const sig = unscheduledSig;
		if (!onUnscheduledChange || sig === lastUnscheduledSig) return;
		lastUnscheduledSig = sig;
		onUnscheduledChange(date, unscheduledItems);
	});

	// ── Interaction state (vertical gestures within this day) ──

	let selection = $state<Set<Block>>(new Set());
	let gesture = $state<Gesture | null>(null);
	let preview = $state<Map<Block, TimeRange>>(new Map());
	let draft = $state<TimeRange | null>(null);
	let canvasEl = $state<HTMLDivElement>();

	// Task drag. This column owns a drag that starts here, but the drop can land
	// on any timeline: this day, another Week column, or the Day view. See
	// taskDrag.ts for the hit-test contract and taskDrop.ts for what a drop writes.
	let taskDrag = $state<TaskDragState | null>(null);
	// Scrolls the Week timeline when the drag nears its edge (see dragScroll.ts).
	let dragScroll: DragScroll | undefined;
	let taskDrop = $state<TimelineDrop | null>(null);

	// What this column draws for the live task drag, whichever view started it:
	// the drop line in a block, the dimmed origin row, the new-block preview.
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

	const incomingRect = $derived.by(() => {
		if (!incoming || incoming.date !== date) return null;
		const top = minutesToOffset(incoming.time.start, geo);
		return {
			top,
			height: minutesToOffset(incoming.time.end, geo) - top,
			label: incoming.label,
			timeLabel: formatTimeRange(incoming.time),
		};
	});

	// The range a single-block move is previewing, for the Week view to draw on
	// another day while the pointer is over it. Null for any other gesture.
	export function movePreview(): TimeRange | null {
		if (!gesture || gesture.mode !== "move" || gesture.grips.length !== 1 || !gestureMoved) return null;
		return preview.get(gesture.grips[0]!.block) ?? null;
	}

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

	const displayBlocks = $derived.by(() => {
		if (preview.size === 0) return blocks;
		return blocks.map((b) => {
			if (leaving && b.source.line === leaving.source.line) return b;
			const time = preview.get(b);
			return time ? { ...b, time } : b;
		});
	});

	const placements = $derived(layoutBlocks(displayBlocks, geo));

	const selectedLines = $derived(
		new Set([...selection].map((b) => b.source.line)),
	);
	function isSelected(b: Block): boolean {
		return selectedLines.has(b.source.line);
	}

	const draftRect = $derived(
		draft
			? {
					top: minutesToOffset(draft.start, geo),
					height:
						minutesToOffset(draft.end, geo) -
						minutesToOffset(draft.start, geo),
				}
			: null,
	);

	const unscheduled = $derived(blocks.filter((b) => !b.scheduled));
	let unscheduledOpen = $state(true);

	// "now" needle only on today's column.
	const isToday = $derived(date === todayISO());
	let nowMinutes = $state(currentMinutes());
	function currentMinutes(): number {
		const d = new Date();
		return d.getHours() * 60 + d.getMinutes();
	}
	const needleTop = $derived(minutesToOffset(nowMinutes, geo));
	const needleVisible = $derived(
		isToday &&
			nowMinutes >= geo.startHour * 60 &&
			nowMinutes <= geo.endHour * 60,
	);

	// ── Gesture lifecycle ──

	function canvasOffset(event: PointerEvent): number {
		const rect = canvasEl?.getBoundingClientRect();
		return event.clientY - (rect?.top ?? 0);
	}

	const DRAG_THRESHOLD_PX = 3;
	let gestureOriginY = 0;
	let gestureMoved = false;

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

		const targets =
			mode === "move" && selection.size > 0 ? [...selection] : [block];
		// The canvas sees this press next (it bubbles); it isn't empty time.
		blockPressed = true;
		const begin = () => {
			started = true;
			gesture = beginBlockGesture(mode, targets, canvasOffset(event), geo);
			gestureOriginY = event.clientY;
			gestureMoved = false;

			// A single-block move is the only gesture that can leave the column, so
			// only then do we hand the parent a chance to track a cross-day drop.
			if (mode === "move" && targets.length === 1) {
				onCrossDayGrab?.(date, block, event);
			}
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

	// Set by a block press, so the canvas leaves that press alone.
	let blockPressed = false;

	// On touch the create waits for a hold (startAfterHold).
	function onCanvasPointerDown(event: PointerEvent) {
		const onBlock = blockPressed;
		blockPressed = false;
		if (event.button !== 0) return;
		if (onBlock || gesture) return;
		selection = new Set();
		startAfterHold(event, () => {
			gesture = beginCreateGesture(canvasOffset(event), geo);
			gestureOriginY = event.clientY;
			gestureMoved = false;
		});
	}

	// ── Task drag-to-nest ──
	// Long-press on a task body starts it. Clears any block gesture so the two
	// can't run at once. Move/up are driven by the parent's window listeners
	// (via handlePointerMove/handlePointerUp), which route to the drag first.
	function onTaskGrab(owner: Block, task: Task, event: PointerEvent) {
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
		taskDrop = hitTestTimeline(event);
		publishDrag();
		dragScroll?.stop();
		dragScroll = startDragScroll(event, (last) => handlePointerMove(last));
	}

	// What a drop applies: the drag's modifiers plus the block-name setting.
	function dropMods(drag: TaskDragState) {
		return { duplicate: drag.duplicate, blockTitle: dropBlockTitle };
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

	// Only clears the shared preview when this column owned the drag, so the
	// Week view's Escape (sent to every column) can't cancel another view's.
	export function cancelTaskDrag() {
		if (!taskDrag) return;
		taskDrag = null;
		taskDrop = null;
		dragScroll?.stop();
		dragScroll = undefined;
		links.setDrag(null);
	}

	// The browser took the pointer (a touch that turned into a scroll, a system
	// gesture) or the window lost focus: drop any task drag or block gesture
	// without writing. Left live, the next pointerup would commit it.
	export function cancelPointer() {
		cancelTaskDrag();
		gesture = null;
		preview = new Map();
		draft = null;
	}

	// Parent forwards window pointer moves so a drag keeps tracking across
	// columns. Returns whether this column is handling a live gesture.
	export function handlePointerMove(event: PointerEvent): boolean {
		// A live task drag takes precedence over a block gesture (grabbing a task
		// clears any block gesture, so only one is ever live here).
		if (taskDrag) {
			taskDrag = {
				...taskDrag,
				ghostX: event.clientX,
				ghostY: event.clientY,
				duplicate: event.ctrlKey || event.metaKey,
			};
			taskDrop = hitTestTimeline(event);
			publishDrag();
			dragScroll?.update(event);
			return true;
		}
		if (!gesture) return false;
		if (
			!gestureMoved &&
			Math.abs(event.clientY - gestureOriginY) < DRAG_THRESHOLD_PX
		) {
			return true;
		}
		gestureMoved = true;
		const p = updateGesture(gesture, canvasOffset(event), notePath ?? "");
		preview = p.ranges;
		draft = p.draft ?? null;
		return true;
	}

	// The parent resolves pointer-up. If `crossDayDrop` is provided, this column
	// gives up the moved block instead of committing it locally. Returns the
	// block + its previewed range so the parent can hand it to the target day.
	export function handlePointerUp(): {
		block: Block;
		time: TimeRange;
	} | null {
		// Resolve a task drag first: it and a block gesture can't be live together.
		if (taskDrag) {
			const drag = taskDrag;
			const drop = taskDrop;
			cancelTaskDrag();
			// Same day, another column, or the Day view: the planner decides what
			// the drop writes, and the index publishes it back to every column.
			if (drop) {
				void dropTaskOnTimeline(index, date, drag.owner, drag.task, drop, dropMods(drag));
			}
			return null;
		}

		if (!gesture) return null;
		const g = gesture;
		const committedPreview = preview;
		const committedDraft = draft;
		const moved = gestureMoved;

		gesture = null;
		preview = new Map();
		draft = null;

		if (!moved) return null;

		if (g.mode === "create") {
			if (committedDraft) void commitCreate(committedDraft);
			return null;
		}

		// A single-block move is the cross-day candidate: return it (and its
		// previewed range) rather than committing, so the parent can decide.
		if (g.mode === "move" && g.grips.length === 1) {
			const grip = g.grips[0]!;
			const range = committedPreview.get(grip.block) ?? {
				start: grip.start,
				end: grip.end,
			};
			return { block: grip.block, time: range };
		}

		// Multi-move / resize always commit locally.
		if (committedPreview.size > 0) void commitRetime(committedPreview);
		return null;
	}

	// The parent calls this when a returned block's drop stayed in this column
	// (no cross-day move), to commit the vertical retime it deferred.
	export function commitLocalMove(block: Block, time: TimeRange) {
		const real = ownerFor(block);
		if (real) real.time = time;
		writeToDisk();
	}

	// The parent calls this on the SOURCE column to drop a block that moved to
	// another day: remove it locally and persist. The insertion into the target
	// day is applied atomically by the parent via index.applyCrossDayMove, so we
	// don't write here — we only update our local mirror so the block vanishes.
	export function removeBlockLocally(block: Block) {
		selection = new Set();
		blocks = blocks.filter((b) => b.source.line !== block.source.line);
	}

	// Snapshot for the parent's cross-day commit (it needs both days' arrays).
	export function currentBlocks(): Block[] {
		return blocks;
	}
	export function currentPath(): string | null {
		return notePath;
	}
	export async function ensurePath(): Promise<string> {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date === forDate) notePath = path;
		return path;
	}

	async function commitCreate(range: TimeRange) {
		const forDate = date;
		const path = notePath ?? (await ensureNoteForDate(forDate));
		if (date !== forDate) return;
		notePath = path;
		// A unique negative line so nothing created before the reparse collides on
		// the source line the writer matches by and the keyed `{#each}` renders by.
		// The allocator is plugin-wide: another view can have already put an unsaved
		// Unscheduled block into this same day, and a shared line would make every
		// later edit to this block land on that one instead.
		const block = makeBlock(range, path, undefined, nextDraftLine());
		blocks = [...blocks, block];
		writeToDisk();
		if (askAssocOnCreate) askAssocFor(block);
	}

	// Open the (parent-owned) association picker on a block that was just created,
	// anchored to its element — which only exists once the create has rendered.
	function askAssocFor(block: Block) {
		window.requestAnimationFrame(() => {
			const el = canvasEl?.querySelector<HTMLElement>(
				`[data-block-line="${block.source.line}"]`,
			);
			if (el) openAssocPicker(block, el.getBoundingClientRect());
		});
	}

	async function commitRetime(ranges: Map<Block, TimeRange>) {
		for (const [previewBlock, time] of ranges) {
			const real = ownerFor(previewBlock);
			if (real) real.time = time;
		}
		writeToDisk();
	}

	async function deleteSelected() {
		if (selection.size === 0) return;
		const doomed = [...selection];
		selection = new Set();
		blocks = deleteBlocks(blocks, doomed);
		writeToDisk();
	}

	// Exposed so the parent's key handler can delete the focused column's
	// selection (the parent tracks which column is focused).
	export function deleteSelection() {
		void deleteSelected();
	}
	export function clearSelection() {
		selection = new Set();
	}
	export function hasSelection(): boolean {
		return selection.size > 0;
	}

	async function openDayNote() {
		const path = await ensureNoteForDate(date);
		const file = app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			void app.workspace.getLeaf("tab").openFile(file);
		}
	}
	export function openNote() {
		void openDayNote();
	}

	// ── Unscheduled data surface (for week-level rendering) ──────────────
	// WeekView suppresses the inline section (showUnscheduled=false) and calls
	// these to build its own per-column unscheduled strip above the scroll area.

	export function getUnscheduledBlocks(): Block[] {
		return unscheduled;
	}

	export function getUnscheduledTasks(blockLine: number): ResolvedTask[] {
		return tasksBySource.get(blockLine) ?? [];
	}

	export function resolveAssoc(assoc: Association) {
		return resolve(assoc);
	}

	export function setTaskStatus(owner: Block, task: Task, status: TaskStatus) {
		handleSetTaskStatus(owner, task, status);
	}

	export function setTaskText(owner: Block, task: Task, text: string) {
		handleSetTaskText(owner, task, text);
	}

	export function deleteTask(owner: Block, task: Task) {
		handleDeleteTask(owner, task);
	}

	export function grabTask(owner: Block, task: Task, event: PointerEvent) {
		onTaskGrab(owner, task, event);
	}

	export function editTaskAssoc(owner: Block, task: Task, anchor: DOMRect) {
		openTaskAssocPicker(owner, task, anchor);
	}

	export function nestTask(owner: Block, task: Task, anchor: DOMRect) {
		openBlockPicker(owner, task, anchor);
	}

	export function moveToBacklog(owner: Block, task: Task) {
		void handleMoveTaskToBacklog(owner, task);
	}

	export function navigateAssoc(assoc: Association) {
		onNavigate(assoc);
	}

	// Portal the drag ghost to <body> so `position: fixed` escapes any transformed
	// leaf-container ancestor (same reason the pickers portal).
	function portal(node: HTMLElement) {
		document.body.appendChild(node);
		return {
			destroy() {
				node.remove();
			},
		};
	}

	onMount(() => {
		lastDate = date;
		retarget(date);
		const unsubscribeDrag = links.drag$.subscribe((p) => {
			dragPreview = p;
		});
		const unsubscribeHover = links.hover$.subscribe((h) => {
			hovered = h;
		});
		const tick = window.setInterval(() => {
			nowMinutes = currentMinutes();
		}, 60_000);
		return () => {
			unsubscribeDay?.();
			unsubscribeDrag();
			unsubscribeHover();
			cancelTaskDrag();
			window.clearInterval(tick);
		};
	});

	void dateFromISO; // retained import parity with DayView; harmless
</script>

{#if showUnscheduled && unscheduled.length > 0}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div class="col-unscheduled">
		<div
			class="us-header"
			class:open={unscheduledOpen}
			onclick={() => (unscheduledOpen = !unscheduledOpen)}
		>
			<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="us-chevron"><path d="m6 9 6 6 6-6"/></svg>
			<span>Unscheduled</span>
			<span class="kairos-count">{unscheduled.reduce((n, b) => n + (tasksBySource.get(b.source.line) ?? []).length, 0)}</span>
		</div>
		{#if unscheduledOpen}
			{#each unscheduled as block (block.source.line)}
				{@const tasks = tasksBySource.get(block.source.line) ?? []}
				{#each tasks as task (task.source.line)}
					{@const r = task.owner ? resolve(task.owner) : undefined}
					<TaskRow
						{task}
						color={r?.color}
						association={task.assoc ?? task.owner}
						inherited={task.assoc === undefined && task.owner !== undefined}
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
			{/each}
		{/if}
	</div>
{/if}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="col-canvas-wrap" style={`height: ${bodyHeight}px;`}>
	<div
		class="col-canvas"
		class:creating={gesture?.mode === "create"}
		data-tl-date={date}
		data-tl-start-hour={geo.startHour}
		data-tl-end-hour={geo.endHour}
		data-tl-hour-height={geo.hourHeight}
		data-tl-top-pad={geo.topPad}
		bind:this={canvasEl}
		onpointerdown={onCanvasPointerDown}
	>
		{#if needleVisible}
			<div class="col-needle" style={`top: ${needleTop}px;`}></div>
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
				muted={leaving?.source.line === p.block.source.line}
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
				onEditAssoc={openAssocPicker}
				onEditTaskAssoc={openTaskAssocPicker}
				onNestTask={openBlockPicker}
				onMoveTaskToBacklog={(owner: Block, task: Task) =>
					void handleMoveTaskToBacklog(owner, task)}
				onDuplicateTask={(owner: Block, task: Task) => void duplicateTask(index, date, owner, task)}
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
				class="col-draft"
				style={`top: ${draftRect.top}px; height: ${draftRect.height}px;`}
			></div>
		{/if}

		{#if incomingRect}
			<!-- Where a block moved here from another day would land. -->
			<div
				class="kairos-drop-preview"
				style={`top: ${incomingRect.top}px; height: ${incomingRect.height}px;`}
			>
				<span class="kairos-drop-preview-label">{incomingRect.label}</span>
				<span class="kairos-drop-preview-time">{incomingRect.timeLabel}</span>
			</div>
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

{#if taskDrag}
	<!-- Drag ghost, portaled to body so fixed positioning matches the viewport. -->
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
	/* Portaled drag ghost — global so it's styled outside the component subtree. */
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

	.col-canvas-wrap {
		position: relative;
	}

	.col-canvas {
		position: relative;
		height: 100%;
		cursor: crosshair;
	}

	.col-draft {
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

	.col-needle {
		position: absolute;
		left: 0;
		right: 0;
		height: 2px;
		background: var(--color-red, var(--interactive-accent));
		z-index: 3;
		pointer-events: none;
	}

	.col-needle::before {
		content: "";
		position: absolute;
		left: -3px;
		top: -3px;
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-red, var(--interactive-accent));
	}

	/* ── Unscheduled (per column) ── */
	.col-unscheduled {
		border-bottom: 1px solid var(--background-modifier-border);
	}

	.us-header {
		display: flex;
		align-items: center;
		gap: 5px;
		padding: 4px 6px;
		font-size: 11px;
		font-weight: 600;
		color: var(--text-muted);
		cursor: pointer;
		user-select: none;
	}

	.us-header:hover {
		background: var(--background-modifier-hover);
		color: var(--text-normal);
	}

	.us-chevron {
		transition: transform 0.15s;
		transform: rotate(-90deg);
		flex-shrink: 0;
	}

	.us-header.open .us-chevron {
		transform: rotate(0deg);
	}

</style>
