import { describe, expect, it } from "vitest";
import {
	addTaskToUnscheduled,
	copyBlockIntoDay,
	deleteBlock,
	makeBlock,
	notesWithAdded,
	notesWithText,
	moveBlockAcrossDays,
	nestTaskUnderBlock,
	retimeBlock,
	deleteTask,
	setBlockTitle,
	blockTitleText,
	splitBlockTitleText,
	splitTaskText,
	taskText,
	setTaskStatus,
	setTaskText,
	unnestTask,
} from "./writer";
import { parseSchedule } from "./parser";
import { serialize } from "./serializer";
import type { Block, Task } from "./types";

// A timed block with an explicit project association and two child tasks: one
// with its own association, one inheriting the block's.
function sampleBlock(path: string): Block {
	return {
		source: { path, line: 3 },
		title: "Deep work",
		assoc: { kind: "project", id: "Kairos" },
		scheduled: true,
		time: { start: 540, end: 600 },
		tasks: [
			{ source: { path, line: 4 }, text: "Design", status: " " },
			{
				source: { path, line: 5 },
				text: "Emails",
				status: " ",
				assoc: { kind: "domain", id: "Admin" },
			},
		],
	};
}

describe("moveBlockAcrossDays", () => {
	it("removes the block from the source day", () => {
		const block = sampleBlock("mon.md");
		const other: Block = {
			source: { path: "mon.md", line: 8 },
			title: "Lunch",
			scheduled: true,
			time: { start: 720, end: 780 },
			tasks: [],
		};
		const { from } = moveBlockAcrossDays(
			[other, block],
			[],
			block,
			"tue.md",
		);
		expect(from).toHaveLength(1);
		expect(from[0]?.title).toBe("Lunch");
	});

	it("inserts the block into the target day, repointed at the target path", () => {
		const block = sampleBlock("mon.md");
		const { to } = moveBlockAcrossDays([block], [], block, "tue.md");
		expect(to).toHaveLength(1);
		const moved = to[0]!;
		expect(moved.source.path).toBe("tue.md");
		// Child tasks route to the target file too.
		expect(moved.tasks.every((t) => t.source.path === "tue.md")).toBe(true);
	});

	it("preserves association inheritance across the move (nothing to materialize)", () => {
		const block = sampleBlock("mon.md");
		const { to } = moveBlockAcrossDays([block], [], block, "tue.md");
		const moved = to[0]!;
		// Block keeps its own explicit association …
		expect(moved.assoc).toEqual({ kind: "project", id: "Kairos" });
		// … so the inheriting task still has no explicit assoc (inherits block),
		// and the explicitly-associated task keeps its own.
		expect(moved.tasks[0]?.assoc).toBeUndefined();
		expect(moved.tasks[1]?.assoc).toEqual({ kind: "domain", id: "Admin" });
	});

	it("retimes the block when a new range is given, else keeps its time", () => {
		const block = sampleBlock("mon.md");
		const retimed = moveBlockAcrossDays([block], [], block, "tue.md", {
			start: 600,
			end: 660,
		}).to[0]!;
		expect(retimed.time).toEqual({ start: 600, end: 660 });

		const kept = moveBlockAcrossDays([block], [], block, "tue.md").to[0]!;
		expect(kept.time).toEqual({ start: 540, end: 600 });
	});

	it("appends to an existing target day without disturbing its blocks", () => {
		const block = sampleBlock("mon.md");
		const existing: Block = {
			source: { path: "tue.md", line: 3 },
			title: "Standup",
			scheduled: true,
			time: { start: 570, end: 585 },
			tasks: [],
		};
		const { to } = moveBlockAcrossDays([block], [existing], block, "tue.md");
		expect(to).toHaveLength(2);
		expect(to[0]?.title).toBe("Standup");
		expect(to[1]?.title).toBe("Deep work");
	});

	it("does not mutate the input arrays", () => {
		const block = sampleBlock("mon.md");
		const from = [block];
		const to: Block[] = [];
		moveBlockAcrossDays(from, to, block, "tue.md");
		expect(from).toHaveLength(1);
		expect(to).toHaveLength(0);
	});
});

describe("deleteBlock", () => {
	it("moves the block's tasks to Unscheduled instead of deleting them", () => {
		const block = sampleBlock("mon.md");
		const out = deleteBlock([block], block);

		expect(out).toHaveLength(1);
		const inbox = out[0]!;
		expect(inbox.title).toBe("Unscheduled");
		expect(inbox.time).toBeUndefined();
		expect(inbox.tasks.map((t) => t.text)).toEqual(["Design", "Emails"]);
		// An inheriting task keeps its block's association; an explicit one keeps its own.
		expect(inbox.tasks.map((t) => t.assoc)).toEqual([
			{ kind: "project", id: "Kairos" },
			{ kind: "domain", id: "Admin" },
		]);
	});

	it("appends to an existing Unscheduled block", () => {
		const block = sampleBlock("mon.md");
		const day = addTaskToUnscheduled([block], "mon.md", "Buy milk", undefined);
		const out = deleteBlock(day, block);

		expect(out.map((b) => b.title)).toEqual(["Unscheduled"]);
		expect(out[0]!.tasks.map((t) => t.text)).toEqual(["Buy milk", "Design", "Emails"]);
	});

	it("deletes an empty block outright", () => {
		const empty = makeBlock({ start: 540, end: 600 }, "mon.md", "Gym");
		expect(deleteBlock([empty], empty)).toEqual([]);
	});

	it("deletes the Unscheduled block with its tasks", () => {
		const day = addTaskToUnscheduled([], "mon.md", "Buy milk", undefined);
		expect(deleteBlock(day, day[0]!)).toEqual([]);
	});
});

describe("unnestTask", () => {
	// The nested tasks of sampleBlock: line 4 "Design" (inherits the block's
	// [Kairos] project), line 5 "Emails" (its own [D:Admin] domain).
	const inheritingTask = (path: string): Task =>
		sampleBlock(path).tasks[0]!;
	const explicitTask = (path: string): Task => sampleBlock(path).tasks[1]!;

	it("moves a nested task into a newly-created Unscheduled block", () => {
		const block = sampleBlock("mon.md");
		const out = unnestTask([block], block, inheritingTask("mon.md"), "mon.md");

		const source = out.find((b) => b.title === "Deep work")!;
		const inbox = out.find((b) => b.title === "Unscheduled")!;
		expect(source.tasks.map((t) => t.text)).toEqual(["Emails"]); // Design left
		expect(inbox.time).toBeUndefined();
		expect(inbox.scheduled).toBe(false);
		expect(inbox.tasks.map((t) => t.text)).toEqual(["Design"]);
	});

	it("materializes the inherited association onto the moved task", () => {
		const block = sampleBlock("mon.md");
		const out = unnestTask([block], block, inheritingTask("mon.md"), "mon.md");
		const moved = out.find((b) => b.title === "Unscheduled")!.tasks[0]!;
		// "Design" inherited [Kairos] from the block; now it carries it explicitly.
		expect(moved.assoc).toEqual({ kind: "project", id: "Kairos" });
	});

	it("leaves an explicitly-associated task's association unchanged", () => {
		const block = sampleBlock("mon.md");
		const out = unnestTask([block], block, explicitTask("mon.md"), "mon.md");
		const moved = out.find((b) => b.title === "Unscheduled")!.tasks[0]!;
		expect(moved.assoc).toEqual({ kind: "domain", id: "Admin" });
	});

	it("appends into an existing Unscheduled block rather than making a new one", () => {
		const block = sampleBlock("mon.md");
		const inbox: Block = {
			source: { path: "mon.md", line: 20 },
			title: "Unscheduled",
			scheduled: false,
			tasks: [{ source: { path: "mon.md", line: 21 }, text: "Old", status: " " }],
		};
		const out = unnestTask(
			[block, inbox],
			block,
			inheritingTask("mon.md"),
			"mon.md",
		);
		const inboxes = out.filter((b) => b.title === "Unscheduled");
		expect(inboxes).toHaveLength(1); // no duplicate inbox
		expect(inboxes[0]!.tasks.map((t) => t.text)).toEqual(["Old", "Design"]);
	});

	it("gives the new inbox a line no other block in the day can hold", () => {
		// The inbox line used to be derived as `task.line - 1`, which for a task
		// sitting directly under its block IS that block's own line — and two
		// blocks sharing a source line make every later edit to one land on the
		// other. It must come from the draft-line allocator instead.
		const block = sampleBlock("mon.md");
		const out = unnestTask([block], block, inheritingTask("mon.md"), "mon.md");

		const lines = out.map((b) => b.source.line);
		expect(new Set(lines).size).toBe(lines.length);
		const inbox = out.find((b) => b.title === "Unscheduled")!;
		expect(inbox.source.line).toBeLessThan(0); // not yet on disk
	});

	it("does not mutate the input array", () => {
		const block = sampleBlock("mon.md");
		const input = [block];
		unnestTask(input, block, inheritingTask("mon.md"), "mon.md");
		expect(input).toHaveLength(1);
		expect(input[0]!.tasks).toHaveLength(2);
	});
});

describe("nestTaskUnderBlock", () => {
	// The nested tasks of sampleBlock: line 4 "Design" (inherits [Kairos]),
	// line 5 "Emails" (its own [D:Admin]).
	const inheritingTask = (path: string): Task => sampleBlock(path).tasks[0]!;
	const explicitTask = (path: string): Task => sampleBlock(path).tasks[1]!;

	// A second timed block with its own association and one existing task, to
	// nest into.
	function otherBlock(path: string): Block {
		return {
			source: { path, line: 10 },
			title: "Meetings",
			assoc: { kind: "domain", id: "Work" },
			scheduled: true,
			time: { start: 780, end: 840 },
			tasks: [{ source: { path, line: 11 }, text: "Standup", status: " " }],
		};
	}

	it("moves a nested task out of its block and into the destination", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const out = nestTaskUnderBlock(
			[source, dest],
			source,
			inheritingTask("mon.md"),
			dest,
		);
		const outSource = out.find((b) => b.title === "Deep work")!;
		const outDest = out.find((b) => b.title === "Meetings")!;
		expect(outSource.tasks.map((t) => t.text)).toEqual(["Emails"]); // Design left
		expect(outDest.tasks.map((t) => t.text)).toEqual(["Standup", "Design"]);
	});

	it("materializes the inherited association onto the moved task", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const out = nestTaskUnderBlock(
			[source, dest],
			source,
			inheritingTask("mon.md"),
			dest,
		);
		const moved = out
			.find((b) => b.title === "Meetings")!
			.tasks.find((t) => t.text === "Design")!;
		// "Design" inherited [Kairos] from its old block; it now carries it
		// explicitly, so nesting under [Work] doesn't silently re-own it.
		expect(moved.assoc).toEqual({ kind: "project", id: "Kairos" });
	});

	it("leaves an explicitly-associated task's association unchanged", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const out = nestTaskUnderBlock(
			[source, dest],
			source,
			explicitTask("mon.md"),
			dest,
		);
		const moved = out
			.find((b) => b.title === "Meetings")!
			.tasks.find((t) => t.text === "Emails")!;
		expect(moved.assoc).toEqual({ kind: "domain", id: "Admin" });
	});

	it("inserts at the given index among the destination's tasks", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const out = nestTaskUnderBlock(
			[source, dest],
			source,
			inheritingTask("mon.md"),
			dest,
			0, // before "Standup"
		);
		const outDest = out.find((b) => b.title === "Meetings")!;
		expect(outDest.tasks.map((t) => t.text)).toEqual(["Design", "Standup"]);
	});

	it("clamps an out-of-range index to an append", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const out = nestTaskUnderBlock(
			[source, dest],
			source,
			inheritingTask("mon.md"),
			dest,
			99,
		);
		const outDest = out.find((b) => b.title === "Meetings")!;
		expect(outDest.tasks.map((t) => t.text)).toEqual(["Standup", "Design"]);
	});

	it("reorders within the same block (drain then re-insert at the slot)", () => {
		const block = sampleBlock("mon.md"); // ["Design", "Emails"]
		// Move "Design" (index 0) to the end of its own block.
		const out = nestTaskUnderBlock(
			[block],
			block,
			inheritingTask("mon.md"),
			block,
			1,
		);
		const outBlock = out.find((b) => b.title === "Deep work")!;
		expect(outBlock.tasks.map((t) => t.text)).toEqual(["Emails", "Design"]);
	});

	it("is a no-op when the destination block isn't in the array", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const input = [source]; // dest absent
		expect(
			nestTaskUnderBlock(input, source, inheritingTask("mon.md"), dest),
		).toBe(input);
	});

	it("does not mutate the input arrays", () => {
		const source = sampleBlock("mon.md");
		const dest = otherBlock("mon.md");
		const input = [source, dest];
		nestTaskUnderBlock(input, source, inheritingTask("mon.md"), dest);
		expect(input[0]!.tasks).toHaveLength(2);
		expect(input[1]!.tasks).toHaveLength(1);
	});
});

// ─── draft-line uniqueness ─────────────────────────────────────
//
// Every unsaved block and task carries a negative placeholder line until the
// note is rewritten and reparsed. Views key their `{#each}` by that line, and
// writes are debounced, so several drafts coexist routinely — two of them
// sharing a line is the duplicate-key error that freezes a view. These pin the
// invariant on the two cross-day primitives, which are the ones that land a
// whole block (plus its children) in a day the user is already looking at.

/** Every source line in `blocks`, including each block's child tasks. */
function allLines(blocks: Block[]): number[] {
	return blocks.flatMap((b) => [
		b.source.line,
		...b.tasks.map((t) => t.source.line),
	]);
}

describe("draft lines are unique across the cross-day primitives", () => {
	it("gives a moved block and each of its tasks a distinct negative line", () => {
		const { to } = moveBlockAcrossDays(
			[sampleBlock("mon.md")],
			[],
			sampleBlock("mon.md"),
			"tue.md",
		);
		const lines = allLines(to);
		expect(lines).toHaveLength(3); // block + two tasks
		expect(lines.every((l) => l < 0)).toBe(true);
		expect(new Set(lines).size).toBe(lines.length);
	});

	it("never reuses a line when two blocks move into the same day", () => {
		// Two drops inside the debounce window: the second reads the first's
		// optimistic array, so both drafts are live in one keyed list.
		const first = moveBlockAcrossDays(
			[sampleBlock("mon.md")],
			[],
			sampleBlock("mon.md"),
			"wed.md",
		).to;
		const both = moveBlockAcrossDays(
			[sampleBlock("tue.md")],
			first,
			sampleBlock("tue.md"),
			"wed.md",
		).to;

		const lines = allLines(both);
		expect(both).toHaveLength(2);
		expect(new Set(lines).size).toBe(lines.length);
	});

	it("never reuses a line when one block is duplicated twice into a day", () => {
		const block = sampleBlock("mon.md");
		const once = copyBlockIntoDay([], block, "wed.md");
		const twice = copyBlockIntoDay(once, block, "wed.md");

		const lines = allLines(twice);
		expect(twice).toHaveLength(2);
		expect(new Set(lines).size).toBe(lines.length);
	});

	it("never collides with a block created by makeBlock in the same day", () => {
		const fresh = makeBlock({ start: 540, end: 600 }, "wed.md");
		const to = copyBlockIntoDay([fresh], sampleBlock("mon.md"), "wed.md");

		const lines = allLines(to);
		expect(new Set(lines).size).toBe(lines.length);
	});
});

// ─── the Unscheduled inbox vs. the day's first block ───────────
//
// Issue #4: creating the first timed block in a day could replace that day's
// Unscheduled section instead of sitting beside it. The fault was never in the
// serializer — both blocks are always emitted. It was two blocks sharing a
// `SourceRef.line`, which is the only handle `isOwner` has: every edit aimed at
// one then lands on the other, and a delete takes both. So the invariant to pin
// is that no two blocks in a day carry the same line, and that an edit aimed at
// the new block leaves the inbox alone.

describe("a new block alongside the Unscheduled inbox", () => {
	// A day whose note already has an Unscheduled section with two entries. Its
	// lines are real (>= 0) because it was read off disk.
	function savedInbox(path: string): Block {
		return {
			source: { path, line: 4 },
			title: "Unscheduled",
			scheduled: false,
			tasks: [
				{ source: { path, line: 5 }, text: "Buy milk", status: " " },
				{ source: { path, line: 6 }, text: "Call bank", status: " " },
			],
		};
	}

	/** The same day's inbox, but drafted this session and not yet written. */
	function draftedInbox(path: string): Block[] {
		let blocks = addTaskToUnscheduled([], path, "Buy milk", undefined);
		blocks = addTaskToUnscheduled(blocks, path, "Call bank", undefined);
		return blocks;
	}

	function expectDistinctLines(blocks: Block[]): void {
		const lines = blocks.map((b) => b.source.line);
		expect(new Set(lines).size).toBe(lines.length);
	}

	function expectInboxIntact(blocks: Block[]): void {
		const inboxes = blocks.filter((b) => b.title === "Unscheduled");
		expect(inboxes).toHaveLength(1);
		expect(inboxes[0]!.time).toBeUndefined();
		expect(inboxes[0]!.scheduled).toBe(false);
		expect(inboxes[0]!.tasks.map((t) => t.text)).toEqual([
			"Buy milk",
			"Call bank",
		]);
	}

	it("leaves a saved inbox untouched when the first block is created", () => {
		const day = [
			savedInbox("mon.md"),
			makeBlock({ start: 540, end: 600 }, "mon.md", "Deep work"),
		];
		const block = day[1]!;

		expectDistinctLines(day);
		expectInboxIntact(day);
		expect(block.time).toEqual({ start: 540, end: 600 });
	});

	it("leaves an inbox this session drafted untouched too", () => {
		// The case that actually bit: the Grid files a task into a day with no
		// inbox yet, so the inbox is unsaved and carries a negative line — the
		// same shape of line a brand-new block carries.
		const day = [
			...draftedInbox("mon.md"),
			makeBlock({ start: 540, end: 600 }, "mon.md", "Deep work"),
		];

		expectDistinctLines(day);
		expectInboxIntact(day);
	});

	it("aims a retime, a rename and a delete at the block, never the inbox", () => {
		const day = [
			...draftedInbox("mon.md"),
			makeBlock({ start: 540, end: 600 }, "mon.md", "Deep work"),
		];
		const block = day.at(-1)!;

		expectInboxIntact(retimeBlock(day, block, { start: 600, end: 660 }));
		expectInboxIntact(setBlockTitle(day, block, "Renamed"));

		// The reported symptom in its bluntest form: removing the new block used
		// to remove the Unscheduled section with it.
		const afterDelete = deleteBlock(day, block);
		expect(afterDelete.map((b) => b.title)).toEqual(["Unscheduled"]);
		expectInboxIntact(afterDelete);
	});

	it("keeps the block when the inbox is created after it (reverse order)", () => {
		// The Day view draws the first block, then the Grid files a task into the
		// same day — so the inbox is the second unsaved object, not the first.
		const block = makeBlock({ start: 540, end: 600 }, "mon.md", "Deep work");
		let day = addTaskToUnscheduled([block], "mon.md", "Buy milk", undefined);
		day = addTaskToUnscheduled(day, "mon.md", "Call bank", undefined);

		expectDistinctLines(day);
		expectInboxIntact(day);

		// Deleting the inbox leaves the block with its time and its title.
		const inbox = day.find((b) => b.title === "Unscheduled")!;
		const afterDelete = deleteBlock(day, inbox);
		expect(afterDelete).toHaveLength(1);
		expect(afterDelete[0]!.title).toBe("Deep work");
		expect(afterDelete[0]!.time).toEqual({ start: 540, end: 600 });
	});

	it("gives an empty day's first block and first inbox distinct lines", () => {
		// A day with no note at all: everything in it is unsaved, so the allocator
		// is the only thing keeping the two apart.
		const day = [
			...addTaskToUnscheduled([], "mon.md", "Buy milk", undefined),
			makeBlock({ start: 540, end: 600 }, "mon.md", "Deep work"),
		];

		expect(day).toHaveLength(2);
		expectDistinctLines(day);
		// The inbox's own entry must not share the inbox's line either, or
		// patching the task would fold onto the block.
		const inbox = day.find((b) => b.title === "Unscheduled")!;
		expect(inbox.tasks[0]!.source.line).not.toBe(inbox.source.line);
		expect(day.every((b) => b.source.line < 0)).toBe(true);
	});

	it("gives a block arriving from another day a line the inbox can't hold", () => {
		// A block dragged into the day is a first block too. Its line used to be a
		// fixed -1, which is exactly the first line the allocator hands out — so a
		// day whose inbox was the session's first draft collided with it.
		const arriving = sampleBlock("sun.md");
		const inbox: Block = {
			source: { path: "mon.md", line: -1 },
			title: "Unscheduled",
			scheduled: false,
			tasks: [
				{ source: { path: "mon.md", line: -2 }, text: "Buy milk", status: " " },
				{ source: { path: "mon.md", line: -3 }, text: "Call bank", status: " " },
			],
		};

		const { to } = moveBlockAcrossDays([arriving], [inbox], arriving, "mon.md");
		expectDistinctLines(to);
		expectInboxIntact(to);

		const moved = to.find((b) => b.title === "Deep work")!;
		const afterDelete = deleteBlock(to, moved);
		expect(afterDelete.map((b) => b.title)).toEqual(["Unscheduled"]);

		// The copy (Ctrl-drag) path draws from the same allocator.
		expectDistinctLines(copyBlockIntoDay([inbox], arriving, "mon.md"));
	});

	it("gives two blocks arriving into the same day distinct lines", () => {
		// Both drops land before either reparse, so nothing but the allocator
		// separates them — a shared line would freeze the keyed `{#each}`.
		const first = sampleBlock("sun.md");
		const second: Block = { ...sampleBlock("sat.md"), title: "Review" };

		let day = moveBlockAcrossDays([first], [], first, "mon.md").to;
		day = moveBlockAcrossDays([second], day, second, "mon.md").to;

		expectDistinctLines(day);
		const taskLines = day.flatMap((b) => b.tasks.map((t) => t.source.line));
		expect(new Set(taskLines).size).toBe(taskLines.length);
		// No task shares a line with a block either.
		const all = [...day.map((b) => b.source.line), ...taskLines];
		expect(new Set(all).size).toBe(all.length);
	});
});

describe("notes", () => {
	const block: Block = {
		source: { path: "mon.md", line: 3 },
		title: "Lunch",
		scheduled: true,
		time: { start: 720, end: 780 },
		tasks: [{ source: { path: "mon.md", line: 4 }, text: "Book the room", status: " " }],
		notes: [{ text: "Ran into Sam", at: 0 }],
	};

	it("adds a note after the block's tasks", () => {
		expect(notesWithAdded(block, "Ate outside")).toEqual([
			{ text: "Ran into Sam", at: 0 },
			{ text: "Ate outside", at: 1 },
		]);
	});

	it("edits a note's text, and deletes it when cleared", () => {
		expect(notesWithText(block, 0, "Ran into Sam and Ana")).toEqual([{ text: "Ran into Sam and Ana", at: 0 }]);
		expect(notesWithText(block, 0, "  ")).toEqual([]);
	});

	it("leaves notes behind when a block is copied to another day", () => {
		const [copy] = copyBlockIntoDay([], block, "tue.md");
		expect(copy?.notes).toBeUndefined();
	});
});

// A legacy checkbox block line ("- [x] 07:00 - 08:00 Gym") reads as a block
// holding a task that shares the block's line. Every task edit must reach only
// that task, never the block.
describe("a task read from a legacy checkbox block line", () => {
	const md = "## Schedule\n\n- [ ] 07:00 - 08:00 Gym [Fitness] (legs)\n\t- [ ] Stretch\n- 09:00 - 10:00 Deep work\n";
	const day = () => parseSchedule(md, "mon.md");
	const gymOf = (blocks: Block[]) => blocks.find((b) => b.time?.start === 420)!;
	const blockFields = (b: Block) => ({ title: b.title, time: b.time, assoc: b.assoc, metadata: b.metadata });

	it("sets its status and text without touching the block", () => {
		const blocks = day();
		const gym = gymOf(blocks);
		const legacy = gym.tasks[0]!;
		const done = gymOf(setTaskStatus(blocks, gym, legacy, "x"));
		expect(done.tasks.map((t) => [t.text, t.status])).toEqual([["Gym", "x"], ["Stretch", " "]]);
		expect(blockFields(done)).toEqual(blockFields(gym));
		const renamed = gymOf(setTaskText(blocks, gym, legacy, "Leg day"));
		expect(renamed.tasks.map((t) => t.text)).toEqual(["Leg day", "Stretch"]);
		expect(blockFields(renamed)).toEqual(blockFields(gym));
	});

	it("deletes it and keeps the block", () => {
		const blocks = day();
		const gym = gymOf(blocks);
		const next = gymOf(deleteTask(blocks, gym, gym.tasks[0]!));
		expect(next.tasks.map((t) => t.text)).toEqual(["Stretch"]);
		expect(blockFields(next)).toEqual(blockFields(gym));
	});

	it("nests it under another block, carrying the association it inherited", () => {
		const blocks = day();
		const gym = gymOf(blocks);
		const deep = blocks[1]!;
		const next = nestTaskUnderBlock(blocks, gym, gym.tasks[0]!, deep);
		expect(gymOf(next).tasks.map((t) => t.text)).toEqual(["Stretch"]);
		expect(blockFields(gymOf(next))).toEqual(blockFields(gym));
		expect(next[1]!.tasks).toEqual([
			{ source: gym.source, text: "Gym", status: " ", assoc: { kind: "project", id: "Fitness" } },
		]);
	});

	it("unnests it to Unscheduled, carrying the association it inherited", () => {
		const blocks = day();
		const gym = gymOf(blocks);
		const next = unnestTask(blocks, gym, gym.tasks[0]!, "mon.md");
		expect(blockFields(gymOf(next))).toEqual(blockFields(gym));
		expect(gymOf(next).tasks.map((t) => t.text)).toEqual(["Stretch"]);
		const inbox = next.find((b) => b.title === "Unscheduled")!;
		expect(inbox.tasks).toMatchObject([{ text: "Gym", assoc: { kind: "project", id: "Fitness" } }]);
	});
});

// A note's `at` counts the tasks before it, so moving a task in or out of a
// block must keep every note beside the tasks it was written next to.
describe("notes when a task leaves or joins a block", () => {
	const md = [
		"## Schedule",
		"- 07:00 - 08:00 Gym",
		"\t- [ ] Warm up",
		"\t- felt tired",
		"\t- [x] Stretch",
		"\t- done by eight",
		"- 09:00 - 10:00 Work",
		"\t- [ ] Email",
		"\t- inbox zero",
		"",
	].join("\n");
	const day = () => parseSchedule(md, "mon.md");
	const section = (blocks: Block[]) => serialize(blocks).split("\n").slice(2).join("\n");

	it("keeps a note under the task before it when a task is deleted", () => {
		const blocks = day();
		const gym = blocks[0]!;
		expect(section(deleteTask(blocks, gym, gym.tasks[0]!))).toBe(
			"- 07:00 - 08:00 Gym\n\t- felt tired\n\t- [x] Stretch\n\t- done by eight\n" +
				"- 09:00 - 10:00 Work\n\t- [ ] Email\n\t- inbox zero\n",
		);
	});

	it("keeps notes in place when a task moves to another block or to Unscheduled", () => {
		const blocks = day();
		const [gym, work] = blocks as [Block, Block];
		const nested = nestTaskUnderBlock(blocks, gym, gym.tasks[0]!, work, 0);
		expect(section(nested)).toBe(
			"- 07:00 - 08:00 Gym\n\t- felt tired\n\t- [x] Stretch\n\t- done by eight\n" +
				"- 09:00 - 10:00 Work\n\t- [ ] Warm up\n\t- [ ] Email\n\t- inbox zero\n",
		);
		const unnested = unnestTask(blocks, gym, gym.tasks[0]!, "mon.md");
		expect(unnested[0]!.notes).toEqual([
			{ text: "felt tired", at: 0 },
			{ text: "done by eight", at: 1 },
		]);
	});

	it("keeps a note after its task when another task is reordered past it", () => {
		const blocks = day();
		const gym = blocks[0]!;
		const next = nestTaskUnderBlock(blocks, gym, gym.tasks[0]!, gym, 1);
		expect(section(next).split("\n- 09:00")[0]).toBe(
			"- 07:00 - 08:00 Gym\n\t- felt tired\n\t- [x] Stretch\n\t- done by eight\n\t- [ ] Warm up",
		);
	});
});

describe("setBlockTitle with a trailing note", () => {
	const make = (metadata?: string) =>
		({ title: "Old", ...(metadata ? { metadata } : {}), tasks: [], notes: [], source: { path: "d.md", line: 1 } }) as unknown as Block;

	it("splits the typed note off into the block's note", () => {
		const b = make();
		const [out] = setBlockTitle([b], b, "Meeting (Sam)");
		expect(out).toMatchObject({ title: "Meeting", metadata: "Sam" });
	});

	it("drops the old note when the typed text has none", () => {
		const b = make("Sam");
		const [out] = setBlockTitle([b], b, "Meeting");
		expect(out!.title).toBe("Meeting");
		expect(out!.metadata).toBeUndefined();
	});
});

describe("block title text with a trailing note", () => {
	it("shows the note on the end of the title", () => {
		expect(blockTitleText({ title: "Meeting", metadata: "Sam" })).toBe("Meeting (Sam)");
		expect(blockTitleText({ title: "Meeting" })).toBe("Meeting");
	});

	it("splits typed text the way the parser reads the line back", () => {
		expect(splitBlockTitleText("Meeting (Sam)")).toEqual({ title: "Meeting", metadata: "Sam" });
		expect(splitBlockTitleText("Call (Mom) today")).toEqual({ title: "Call (Mom) today" });
		expect(splitBlockTitleText("A (b) (c)")).toEqual({ title: "A (b)", metadata: "c" });
		expect(splitBlockTitleText("(solo)")).toEqual({ title: "(solo)" });
	});

	it("round-trips what was typed through the file, with an association", () => {
		for (const typed of ["Meeting (Sam)", "A (b) (c)", "Call (Mom) today", "Plain"]) {
			const parts = splitBlockTitleText(typed);
			const md = serialize([
				{ ...parts, time: { start: 540, end: 600 }, assoc: { kind: "project", id: "Work" }, tasks: [], notes: [], source: { path: "d.md", line: 1 } } as unknown as Block,
			]);
			const [back] = parseSchedule(md, "d.md");
			expect(blockTitleText(back!)).toBe(typed);
		}
	});
});

describe("task text with a trailing note", () => {
	it("shows the note on the end of the text", () => {
		expect(taskText({ text: "Call", metadata: "Mom" })).toBe("Call (Mom)");
		expect(taskText({ text: "Call" })).toBe("Call");
	});

	it("splits typed text the way the parser reads the line back", () => {
		expect(splitTaskText("Fix it (#74)")).toEqual({ text: "Fix it", metadata: "#74" });
		expect(splitTaskText("Call (Mom) today")).toEqual({ text: "Call (Mom) today" });
	});

	it("setTaskText splits the note off, and drops an old one the text no longer has", () => {
		const md = "## Schedule\n\n- 09:00 - 10:00 Work [Proj]\n\t- [ ] Old (note)\n";
		const blocks = parseSchedule(md, "d.md");
		const owner = blocks[0]!;
		const task = owner.tasks[0]!;
		expect(task).toMatchObject({ text: "Old", metadata: "note" });

		const typed = setTaskText(blocks, owner, task, "Fix it (#74)");
		const back = parseSchedule(serialize(typed), "d.md")[0]!.tasks[0]!;
		expect(taskText(back)).toBe("Fix it (#74)");

		const plain = setTaskText(blocks, owner, task, "Fix it");
		expect(plain[0]!.tasks[0]!.metadata).toBeUndefined();
		expect(parseSchedule(serialize(plain), "d.md")[0]!.tasks[0]!.text).toBe("Fix it");
	});
});
