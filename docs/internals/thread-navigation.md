# Thread navigation

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Role chips

- Role chips on subagent rows and the thread panel.

## Interaction checks

- (unverified full list) thread IDs copied from title/pasted/dragged into composer; copy a cited selection to paste into another thread; inline code chips copy on click, run button on command blocks; sound for settling a thread; picked Done and Needs-you sounds for thread alerts (YardSmith's synthesised cues, or upstream's recordings as Classic and always under Vanilla UI); settings search; settings save as they change, with no Save button: OpenTelemetry export saves each endpoint on leaving its field or pressing Enter, where upstream's form had Save and Discard; subagent hover cards (tokens, markdown briefs); selected sidebar row as raised card; once projects span machines, every sidebar thread row shows its machine icon in the corner, replacing upstream's machine-name line on Scratch rows.
- **Settings shortcuts.** Shift on the physical Slash key does not start type-to-search; layout-generated `/` still opens search. Check keyboard behaviour manually.
- Keep BranchToolbarEnvironmentSelector, not the deleted WorktreeBaseBranchPicker wrapper. Preserve disclosure and live-scroll anchoring, Git warning, separate response font, shortcuts and Settings restore defaults. Verify by hand on web and desktop.

## Waiting panel

Manually check pending requests, settled completions and background work.

- Sidebar: distinct activity colour, elapsed role/count/input. Descendant requests outrank work then waiting, leads break ties. Use standing for Needs you and Stalled, still lift out of Working and notify for nested/linked requests it misses.
- Single shelf attached to composer top. Leads, doers, helpers. Single-line edge mark, tinted role, topic, harness, short model without provider prefix, tokens, status and elapsed or finish, live Stop, latest message/progress hover. Count each child once. Active opens, earlier finishes behind + N earlier with divider. Respect last write and last seen: unseen recent finish opens for ten seconds then joins earlier, fold settles immediately. Persist only per viewing. Even lone settled finish retains collapsed N subagents · Last HH:MM lip; settled opens directly to finished list.
- Then watches, awaited commands/monitors and native agents, generic fallback. Inline icon/kind, compact parked timing and focusable details (IDs, notes, deadlines). Subheadings only for multiple visible sections. Exclude folded earlier from count, include amber No activity for stalled, keep You for person-blocked work visible collapsed. Legacy watches supply waitsOnPerson; without standing preserve wording plus counts.
- No duplicate live Lineage groups or footer strip. Footer only run Stop. Preserve command Details. Among waits only PR watch has individual Stop; header Stop all interrupts background work. Mobile retains upstream sheet and opens child. Parent requests first. Read child detail only while shell signals request. Last direct-child row expands for nested request naming asker, above composer if no row. Respond to actual requesting thread.
- Exercise pending requests, settled rows and background work manually. No automated DOM coverage.

Check: `threadShell.test.ts`, `SubagentPanel.logic.test.ts`.

## Timeline rounds

Open a follow-up chip and confirm the child scrolls to that round, not the previous one.

- Start card remains after settlement with live status. Timeline-order return chips (avatar, status dot, title, outcome verb, child completion time not delivery, ↑) wrap together, one per batch member. Hover highlights, click scrolls virtual list expanding parallel group then highlights; unloaded card opens child. A batch keeps a chip per known member; while any member is one the parent cannot find, the notice's own plain row stays too, since its summary alone names them. A chip with nowhere it may go (read-only view, no loaded card or openable child) has no action. Neither response nor superseded fold hides chips/cards. Mobile keeps plain rows.
- Appearance → **Open subagent updates directly** (`openSubagentUpdatesDirectly`, default off, independent of Vanilla UI) makes return chips open the child like its card does (side panel or main per the subagent opening setting, modifiers and context menu included), with ↗ and an "Open …" name, and no card highlight, group expansion or scroll; it never looks up the card, and off looks it up only when the child cannot open instead. Off keeps the jump. Check `V2LifecycleRow.logic.test.ts` (`unknownSubagentRefCount`, `subagentReturnTarget`); in a Replay client toggle the setting and confirm hover never highlights the card when on.
- One assignment card per child conversation. Later assignments same avatar/topic, Follow-up N counting initial assignment as 1. Reviewing… for reviewer else working…, elapsed while live, sent with duration after. Open child at subagent-round= task hash, first row or collapsed round proxy. Return chip names round by task before child fallback. Keep reported outcome after resume.
- Worked for N · N runs leaves last reply outside, plus newest earlier run reply ≥800 characters when last <400. No folding compaction dividers. Open folds show quiet woken by divider above wake.
- In a seeded client click a later reviewer follow-up and confirm round two opens above the end, not round one. Check malformed hashes, task/child fallback and virtual navigation.

Check: `V2LifecycleRow.logic.test.ts`, `MessagesTimeline.logic.test.ts`, `subagentRoundNavigation.test.ts`.

## Transcript export

- The thread menu, the chat header and the command palette each offer Export transcript for the same thread, and a read-only connection may export.
- The document is built from the whole-thread transcript endpoint, never from the client's bounded, wire-projected timeline, so a thread longer than the loaded window exports every message. Sub-agent threads are read from the thread's own `subagent` items (`childThreadId`, with the brief it sent and when it started), recursed and then ordered by that start time so the document follows the order the work was handed out rather than the shape of the tree, with a section whose row recorded no start anchored to its previous sibling's start, or to its parent's when it is the first, so it never precedes the thread that started it, never from the client's thread list, so a thread whose shell this client never loaded is still exported, and only rows the thread itself recorded (`visibility: "local"`) count, so a fork does not inherit the source thread's helpers; each is appended as a section headed by its own title with the brief it was given; reasoning and full tool output are off by default, with each command condensed to its exit code and first output line; a file change keeps its diff.
- A transcript over the endpoint's 50 MB cap (`thread_transcript_too_large`) fails with a message naming the limit and produces no file or clipboard text.
- The export reads the target thread's own environment, so a linked remote environment is exported from there.

Check: `threadTranscriptMarkdown.test.ts`, `ExportTranscriptDialog.logic.test.ts`, `threadActionMenu.logic.fork.test.ts`.

## Row metadata

- Branch, worktree and central truncation (`MiddleTruncate`) come from upstream's row layout tokens unchanged. Peach's only row rule: the `environment` token shows only when the thread runs off the primary environment or projects span environments (`sidebarRowMachine.logic.ts`, called once in `SidebarThreadRow`, so `Sidebar` and the row-layout preview pass only their existing environment props); the hover card always names the machine.

- Peach row presentation lives in `SidebarThreadRowChrome.tsx`: the subtitle line (parked wait, else Champion trigger and finding) and the extra line or card height it takes, the Champion accent and shield, the parked wake label, the wait clock and subagent time, and the card hover actions. `SidebarThreadRow` decides what a row shows and only places these. Its tooltip-trigger classes stay literal in the row, because `shadcn/require-static-classes` resolves only same-file constants.

Check: `sidebarRowMachine.logic.test.ts`.

## Spaces

- Project Settings → **Separate space** (per logical project group, saved on this device in `t3code:sidebar-spaces:v1`, never on the server or wire) gives the group its own sidebar tab beside **Coding**, which keeps every other project and No project.
- The tabs (icon-only Sculpted tiles in a milled tray, right-aligned in the sidebar header with the name in a tooltip, flat segmented under `vanilla-ui`) show only while a space is on, and search reads "Search {space}" inside one.
- No project never becomes a space. One membership partition runs ahead of every sidebar filter, so threads, drafts, folders, search (client-runtime `threadSearch.ts` always forwards the space's `projectIds`, with or without an older-settled cutoff, and `ThreadSearch` applies them to message hits before ranking and the limit), older-settled paging, the Champions filter and counts see only the active space; Coding's project scope and pickers (sidebar scope, draft chips) exclude separate groups; Cmd+K stays global.
- The route decides the tab (palette jumps, links, Back, delegated children by their listed ancestor); a tab switch restores that space's last thread or draft (following promotion, and reaching a closed older-settled thread by its remembered project; an archived thread, one whose project has left the space, or a discarded draft gives a fresh draft).
- A thread route confirmed missing (say, deleted while away) is forgotten from every space's memory, and when a separate space remembered it, or one is on show, `ThreadRouteView` opens a fresh draft there instead of going home.
- The sidebar and Cmd+N resolve the route's space through one helper. Rows in a space drop the redundant project chip. New thread and Cmd+N share one launch rule: a space opens a draft straight in its project (viewed thread's machine first) with a calm headline and no project chooser or Mod+letter listener; Coding ignores separate-space context.
- An inactive tab shows a dot only for needs-you, failed, or snooze-woken threads (woken clears on visit).
- The companion **Hide Git and worktree controls** (default on) removes branch, worktree, workspace-attachment chips, PR, Git actions and SlipJay landing chrome in `ThreadDetailsPanel`/`BranchToolbar`/header, and the branch line and branch menu actions on sidebar rows, while keeping the machine picker, and starts new drafts in place. Enabling writes `sidebarAutoSettleAfterDays: null` and `sidebarAutoSettleOnMerge: false` as project overrides once per machine, recording each only after its save succeeds and reserving machines while a write is pending, so overlapping passes (off and on, a second Retry) never write one twice; machines skipped or failed stay in the stored notice (with Retry, and retried on the next enable) and machines already written are never written again, so later Project → Threads edits stand. Disabling clears the notice and leaves overrides alone. Shipped mobile apps see nothing new.

Check: `sidebarSpaces.logic.test.ts`, `sidebarSpacesStore.logic.test.ts`, `applySettlementDefaults.logic.test.ts`, `ThreadSearch.spaces.test.ts`, `threadSearch.spaces.test.ts`.
