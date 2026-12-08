# Guide

How to do things in Kairos, grouped by what you're trying to do. If you haven't used Kairos before, start with [Getting started](getting-started.md).

Tasks and blocks keep their actions in their top-right corner. Point at a task or block, and a small colored fold appears in that corner, growing as you get closer. Move to the fold to see the actions. You can also right-click any task or block.

## Plan a day (Day and Week views)

The Day view shows one day and opens in the right sidebar. The Week view shows several days side by side: as many as fit the view, up to seven. To choose the number yourself, set **Days before today** and **Days after today** with the gear in the tab's header. The date navigator and the gear sit in the tab's header in the Week, Grid and Timeline views.

**Move through dates**

The date navigators in the Week, Grid and Timeline views have two pairs of arrows around the date. The outer pair (« ») takes a big step and the inner pair (‹ ›) a small one. The Day view has only ‹ ›. Point at an arrow to see how far it goes.

| View | « » | ‹ › |
|---|---|---|
| Day | – | A day |
| Week, Grid | The whole window (all the days shown) | A day |
| Timeline, Week | A week | A day |
| Timeline, Month | A month | A week |
| Timeline, Quarter | A quarter | A month |
| Timeline, Year | A year | A quarter |

Select the date to pick one from a calendar. Once you've moved away, **Today** takes you back.

**Blocks**

- **Make a block:** drag down on empty time. It snaps to 5 minutes. A plain click doesn't make one.
- **Rename it:** select its title.
- **Change its time:** select the time and type a range, like `14:00-15:30`. A block can end at `24:00`.
- **Move it:** drag an empty part of the block. In the Week view you can drag it to another day.
- **Resize it:** drag its top or bottom edge.
- **Select several:** Shift+click or Ctrl/Cmd+click them, then drag any one to move them all.
- **Delete it:** point at its top-right corner and select **Delete block**, or select it and press **Delete**. Deleting a block deletes its notes; its tasks move to Unscheduled.
- **Associate it with a project or domain:** point at its top-right corner, or right-click it, and select **Add association**. Type a name that doesn't exist yet to create it: select **Create project** or **Create domain**.

**Tasks**

- **Add a task:** point at the block's top-right corner and select **Add task**, or right-click the block, then type its name. **Enter** adds it and leaves the field open for the next one; **Esc** closes it. A short block grows while you type.
- **Rename it:** select its text. **Enter** saves, **Esc** cancels.
- **Check it off:** select its checkbox. Each click moves it along: open → half-done → done → open.
- **Cancel it:** press and hold its checkbox, or right-click and select **Mark cancelled**.
- **Move it:** press and hold its text, then drag it to another block. Drop it on **Unscheduled** to take its time away, or on empty time to make a new 30-minute block around it. Hold **Ctrl/Cmd** to drop a copy instead.
- **Move it to another block without dragging:** point at its top-right corner, or right-click it, and select **Move to another block** (**Nest under block** for an unscheduled task).
- **Give it its own association:** point at its top-right corner and select **Add association**. Without one, a task belongs to its block's project or domain.

**Notes**

A note records what happened in a block, like "Ran late, skipped the review".

- **Add a note:** point at the block's top-right corner and select **Add note**.
- **Edit it:** select it. Clear the text to delete it.

**When a block is too small for its tasks**, its last row says "N more". Point at it or tap it, and the block grows to show everything.

Above the timeline, a row of pills holds what isn't on it yet: **Unscheduled** (tasks without a time), the **Inbox** (tasks left open on an earlier day, and backlog items resurfacing today) and missing routines. The Inbox pill turns amber while tasks are left open (see [Carry unfinished tasks forward](#carry-unfinished-tasks-forward)). Point at a pill to peek at its list. Select it to open the list above the timeline, and select it again to close it. To schedule a task, drag it from the list onto the timeline. The **Unscheduled** pill also shows whenever you're dragging a task; drop on it to take a task out of its block.

Lists are grouped by project or domain. To add a task to **Unscheduled**, select the **+** on a group and type its name. **Enter** adds it and leaves the field open for the next one; **Esc** closes it.

In the Week view, each day's header has the same **Unscheduled** and **Inbox** badges. Point at one to see its list. While you drag a task, an Unscheduled strip shows under the headers; drop on a day's part of it to take the task out of its block.

## Triage in the Grid

The Grid has one row per project and domain, and one column per day. Use it to see what you're working on and when, and to move things around.

- **Rows:** projects without a domain come first, then each domain followed by its projects. **Unassociated** at the bottom holds tasks with no project or domain.
- **Cells:** tasks are grouped under their block's time and title. Tasks with no time are under **Unscheduled**, last. To keep them out of the cells, turn off **Show unscheduled tasks in the grid** in the Grid's gear menu; they're then listed behind the **Unscheduled** badge on each date.
- **Inbox:** each date has an **Inbox** badge, the same as in the Week view.
- **Dimmed cells** are days when that project or domain wasn't active. You can't add to them.

**Adding and moving**

- **Add a task to a block:** point at the top-right corner of the block's header and select **Add task**, then type its name, as in a cell. A block header has the same corner actions as a block in the Day view.
- **Add a task without a time:** select the **+** in the cell's corner, or the **+** on its Unscheduled header, and type its name. **Enter** adds it and leaves the field open for the next one; **Esc** closes it.
- **Move a task:** press and hold its text, then drag.
  - Onto a block in the same cell: it moves into that block.
  - Onto another row: it changes project or domain.
  - Onto another day: it moves to that day.
  - Onto the Day or Week view: it's scheduled there, the same as a drag inside the timeline.
  - Hold **Ctrl/Cmd** to drop a copy.
- **Move a whole block:** press and hold its header, then drag it to another day or row.
- **Switch the Day view to another day mid-drag:** hold the dragged task over that day's column header for a moment.

**Linking to the timelines**

- **Select a column header** to show that day in the Day view. Ctrl/Cmd+click it to open the day's note.
- **Ctrl/Cmd+click a block's header** to see it in the Day view.
- **Follow the grid** (on by default): when you work on a day in the Grid, the Day view shows that day. Toggle it with the button in the Day view's header.
- **Highlight across views** (on by default): pointing at a block or task lights it up in every open view.

**Rolling a project into its domain**

Some projects are worth naming but not worth a row of their own, like "Groceries" under "Life". Right-click the project's row label and select **Show on domain's row**. Its tasks then show on the domain's row. To undo, right-click the domain's row label, pick the project, and select **Give its own row**.

Right-click a project's row label and select **Change domain** to move it to another domain.

## Keep a backlog

The backlog holds things you mean to do but haven't given a day. It lives in one file, `Backlog.md`. The Backlog view opens in the right sidebar.

- **Add an item:** select the **+** on a group. Items are grouped by project or domain; **Unassociated** holds the rest.
- **Edit an item:** select its text. Clear the text to delete it.
- **Bring it back on a date:** point at the item's right edge and select **Set a resurface date**.

On that date the item appears in that day's **Inbox**: under the Inbox pill in the Day view, and behind the date's Inbox badge in the Week and Grid views. Select its **arrow** to schedule it into that day as a task. Point at its corner and select **Resurface later** to push it back.

To send a task back to the backlog, right-click it and select **Move to backlog**.

## Set up routines

Routines are blocks and tasks that repeat, like a morning routine on weekdays or the gym on Tuesdays and Thursdays. They live in one file, `Routines.md`.

**Make a routine**

- Right-click a task or a block in any view and select **Repeat…**. Choose when it repeats. The one you right-clicked stays where it is as the first occurrence.
- Or open the **Routines** view from the hourglass menu and select **New routine**.
- Or write `Routines.md` yourself, or have an AI assistant write it. [Routines.md](reference.md#routinesmd) in the reference describes the whole format, so you can point the assistant there.

**Add routines to a day**

Kairos doesn't fill your days by itself. When a day is missing routines, it tells you:

- In the Day view, a pill above the timeline shows the count.
- In the Week and Grid views, a small pill on the day's header shows the count.

Point at the pill to see the list. Select a routine's arrow to add it, or **Add all**. If you delete a routine from a day after that, Kairos won't offer it again for that day.

You can also run **Apply routines to this day** from the command palette. To add routines automatically whenever a daily note is created, turn on **Settings → Kairos → Add routines to new daily notes**.

**Update a day after changing routines**

Adding routines only adds what's missing. A block that's already in the day keeps its project or domain and its time when you change the routine. To bring a day in line with `Routines.md` again, open the day's menu (the **⋯** on its header in the Day, Week or Grid view, or right-click the header) and select **Regenerate routines…**, or run **Regenerate routines for this day** from the command palette.

It shows the day as it would be, beside a list of what differs. Checking or unchecking a change updates the day, with what changes outlined. Nothing changes until you select **Apply**:

- A block or task whose project or domain is different from its routine.
- Routine tasks missing from a block, and routines missing from the day.
- A block at a different time from its routine. These start unchecked, since you may have moved the block on purpose.

Uncheck what you want to keep as it is. Nothing is removed: tasks you added to a routine block stay, and done tasks stay done. Past days can't be regenerated, so they keep the record of what happened.

**Edit routines**

The Routines view groups routines by when they repeat. Select a time or title to edit it, or point at a block's top-right corner to add a task, change its association or when it repeats, or delete it. Unscheduled has only a **+**, to add a task. Select **Open file** to edit `Routines.md` by hand.

A routine that belongs to an inactive project or domain is paused, and shows as **Paused**. It comes back when the project is active again.

## Carry unfinished tasks forward

Open and half-done tasks from your most recent earlier note wait in today's **Inbox**. In the Day view, a line under the pills says **Left open** and how many, or **Left open on Fri** when they're from before yesterday. Select **Review** to see them. In the Week and Grid views, they're behind today's Inbox badge. Nothing moves until you choose:

- **Mark it done:** select the checkbox. The task is ticked on the day you left it, for something you did but forgot to tick. Long-press to cancel it instead.
- **Cancel it:** select its **✕**.
- **Bring it to today:** select the arrow. The task moves into today's **Unscheduled**.
- **Bring all** (the stacked arrows) moves every task in the list.
- **Leave the rest** (the struck-through list) keeps the remaining tasks open where they are and hides the list for today.

Done and cancelled tasks are never listed. A task that today already has, such as a routine task, isn't listed either.

## Manage projects and domains

Open **Projects & domains** from the hourglass menu.

- **New project or domain:** select **New project** or **New domain** in the header. To make a project inside a domain, right-click the domain and select **Add project**.
- **Or create one as you go:** in any association picker, type a new name and select **Create project** or **Create domain**.
- **Rename:** select the name. Kairos keeps the old name as an alias, so old notes still point to it.
- **Open the note:** Ctrl/Cmd+click the name. Add whatever you like below the frontmatter.
- **Color:** select the round swatch on a row, or the one under **Color** in the details pane. A project takes its domain's color (a ring) until you give it its own (a filled dot). A project's own color shows only in this view; the Grid, Week, Day and Timeline keep its domain's. To go back, select **Use <domain>'s color** beside the swatch or in the right-click menu.
- **Domain order:** select **Reorder domains**.
- **More:** right-click, or select **⋯**, for **Change domain**, **Set inactive**, **Archive**, **Status history…**, and **Delete**.
- **Filter:** the **Active**, **Inactive** and **Archived** buttons in the header.

**Focus over time**

A project is never done. Instead it's active, inactive or archived, and Kairos keeps a dated history of each change. When you set something inactive or archived, Kairos asks why; you can skip it.

Each active stretch can carry:

- an **intention**: what you mean to do with the project for now, like "sprint prep for the hackathon".
- an **intensity** from 0 to 5: how hard you're pushing it. 0 means active but no time going in; 5 means all in.

Edit these in **Status history…**, or in the Timeline view.

## See your focus over time (Timeline view)

The Timeline view draws each project's active stretches as bars. Switch between **Week**, **Month**, **Quarter** and **Year** in the header.

The view always spans one week, month, quarter or year. The small arrows can start it partway through one: in **Month**, select › once to see 8 Oct – 7 Nov. **Today**, the calendar and switching interval line it up with whole units again.

- **Add an active stretch:** drag across an empty part of a row. It covers every day you drag over, including the one you let go on. A single click starts an open-ended one.
- **Select a bar:** click it. A selected bar gets a handle outside each end, so you can grab its edges even when it's thin.
- **Move a stretch:** drag the bar. It keeps its length and stops when it meets the stretch next to it.
- **Change its start or end:** drag one of its edges. Only the bar you're dragging changes. If it grows into the next stretch, that stretch gets shorter (it always keeps at least a day). If it shrinks away from one, a gap opens and the other stretch stays where it was.
- **Nudge it a day:** select it and press **←** or **→** to move it. Hold **Shift** to move its end, or **Alt/Option** to move its start. This works when an edge is outside the period you're looking at.
- **Set its intensity:** three small lines on the bar show the level, lighting from the bottom: 1 lights the bottom line, 2 adds a dim one above it, and 5 lights all three. Select a line to light up to it (select the top lit line again to dim it), select the bar and press **0** to **5**, or right-click it and choose **Intensity**.
- **Edit its intention:** double-click the bar.
- **Split or merge:** right-click a bar on a day and choose **Split on** that day; the second half gets a new intention for you to rename. Choose **Merge with next** to run it through the next stretch, keeping its own intention.
- **More:** right-click the bar for exact dates, **Remove end date** and **Delete**. Deleting a stretch leaves the stretches beside it as they were.
- **Rolled-up projects:** a project you chose to show on its domain's row in the Grid keeps its own row here, marked with a small icon beside its name. Right-click its label to switch between **Show on domain's row** and **Give its own row**.

In the Grid, each row's label shows its current intensity, and a small marker shows on days where it changes.

## Use Kairos on mobile

Kairos works with touch on phones and tablets. It has been tested on Android; iOS and iPadOS haven't been tested yet, so tell us what you find there.

### Touch gestures

| To | On touch |
|---|---|
| Select a task or block | Tap it. Its actions appear just above it. |
| Edit its text | Tap it again. |
| Open its menu (right-click on desktop) | Tap **⋯** at the end of its actions. |
| Make a block | Press and hold empty time in the Day or Week view, then drag down. |
| Move a block | Tap it and drag the round handle on its right edge, or press and hold its title and drag. |
| Resize a block | Tap it, then drag the handle above or below it. |
| Move a task | Press and hold it, then drag it into another block, or onto empty time to make a block holding it. |
| Copy a task instead of moving it (Ctrl/Cmd on desktop) | **⋯** → **Duplicate**, then drag the copy. |
| Open a project's or domain's note (Ctrl/Cmd+click on desktop) | **⋯** → **Open note**. |
| Open a day's note | Tap **⋯** beside the date → **Open daily note**. |
| Change a task's status | Tap its checkbox; press and hold it to cancel the task. |
| Move to the next or previous day | Swipe sideways on the Week view or the Grid, or use the arrows. |

When a hold is long enough to drag, the phone buzzes (on Android) and the block lifts, so you know you can move. A quick swipe that starts on a block scrolls, and never moves it.

### Select several blocks

Shift and Ctrl/Cmd don't exist on touch. Instead, open the gear in the Day or Week view's header and turn on **Select several blocks**. Tap blocks to add them to the selection or take them out, and press and hold one to move them all. The bar under the header deletes them, and **Done** ends it.

### How the views fit a phone

- The Day view opens in the right sidebar, which is a drawer on a phone.
- With **Fit days to the width** on (the default), the Week view and the Grid show as many days as fit. On a portrait phone, the Week view shows two days and the Grid one or two.
- Hours are drawn at least 120px tall on touch, so a 15-minute block is big enough to tap.
- In the Grid and the Timeline, the project and domain labels become narrow tabs with the name running up the side. Tap one for its details.
- Tapping the Day view's date opens the calendar over the view.

### The Timeline on touch

Tap a bar to select it. Its edges become handles you can drag, and **⋯** above it opens its menu: intention, intensity, the dates, split and delete. A tap on an empty row doesn't start a stretch on touch; to start one, tap **⋯** on the row's label → **Add a stretch from today**. On a narrow screen the Week, Month, Quarter and Year choices are one dropdown in the header.

### Take the tour

Open the command palette and run **Kairos: Start tour**. On a phone the tour opens the Day view for you, and its card sits at the top of the Day view, out of the way of what it points at. While you type, the card shrinks to one line.

### Not on touch yet

The Grid's row menus (Change domain, Show on domain's row) are still right-click only.

