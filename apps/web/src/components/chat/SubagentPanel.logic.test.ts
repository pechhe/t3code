import { describe, expect, it } from "vite-plus/test";
import { type OrchestrationV2ParkedWait, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  compactOperationId,
  compactSubagentModelLabel,
  deriveSubagentPanelPresentation,
  deriveSubagentPanelSections,
  formatParkedWaitRow,
  inferSubagentRoleFromTitle,
  initialSubagentPanelFoldState,
  isSubagentRecentTimerVisible,
  latestFinishedCompletedAt,
  panelRowThreadIds,
  panelSummaryParts,
  panelWaitKind,
  panelWaitsOnYou,
  reconcileSubagentPanelFoldState,
  stalledChildWithoutRow,
  toggleFinishedSubagentsDrawer,
  toggleSubagentPanelOpen,
  waitsOnYouText,
} from "./SubagentPanel.logic";

const counts = { subagents: 0, working: 0, stalled: 0, watches: 0, commands: 0, hasStanding: true };
const words = (input: Parameters<typeof panelSummaryParts>[0]) =>
  panelSummaryParts(input)
    .map((part) => part.text)
    .join(" · ");

describe("panel header", () => {
  it("counts what the thread waits on, with a stall apart from the working", () => {
    expect(
      panelSummaryParts({
        ...counts,
        subagents: 4,
        working: 2,
        stalled: 1,
        watches: 1,
        commands: 1,
      }),
    ).toEqual([
      { text: "2 subagents working", tone: "default" },
      { text: "1 stalled", tone: "stalled" },
      { text: "1 watch", tone: "quiet" },
      { text: "1 command", tone: "quiet" },
    ]);
    expect(words({ ...counts, watches: 2, commands: 1 })).toBe("2 watches · 1 command");
  });

  it("ends a lone stalled child's header in the amber stall, not a second subagent", () => {
    expect(panelSummaryParts({ ...counts, subagents: 1, stalled: 1 })).toEqual([
      { text: "1 stalled", tone: "stalled" },
    ]);
    expect(words({ ...counts, subagents: 3, working: 1, stalled: 1 })).toBe(
      "1 subagent working · 1 stalled",
    );
  });

  it("counts parked waits quietly, never as the thread working", () => {
    expect(panelSummaryParts({ ...counts, parked: 2 })).toEqual([
      { text: "2 waiting", tone: "parked" },
    ]);
    expect(words({ ...counts, subagents: 1, working: 1, commands: 1, parked: 1 })).toBe(
      "1 subagent working · 1 command · 1 waiting",
    );
  });

  it("keeps today's wording when the server sends no standing", () => {
    expect(words({ ...counts, hasStanding: false, subagents: 3, working: 2, watches: 1 })).toBe(
      "3 subagents · 2 working · 1 watch",
    );
  });

  it("surfaces approval, input, and just-finished counts cleanly", () => {
    expect(panelSummaryParts({ ...counts, subagents: 6, working: 1, approval: 1 })).toEqual([
      { text: "1 subagent working", tone: "default" },
      { text: "1 needs approval", tone: "attention" },
    ]);
    expect(panelSummaryParts({ ...counts, subagents: 1, approval: 1 })).toEqual([
      { text: "1 needs approval", tone: "attention" },
    ]);
    expect(panelSummaryParts({ ...counts, subagents: 5, recent: 1 })).toEqual([
      { text: "5 subagents", tone: "default" },
      { text: "1 just finished", tone: "quiet" },
    ]);
    expect(panelSummaryParts({ ...counts, subagents: 5, working: 1, recent: 1 })).toEqual([
      { text: "1 subagent working", tone: "default" },
    ]);
  });
});

describe("compactSubagentModelLabel", () => {
  it("strips redundant provider-slug prefixes while preserving plain names", () => {
    expect(compactSubagentModelLabel("openai-codex/GPT-6.2-Sol")).toBe("GPT-6.2-Sol");
    expect(compactSubagentModelLabel("google-antigravity/Gemini 4 Hydrogen")).toBe(
      "Gemini 4 Hydrogen",
    );
    expect(compactSubagentModelLabel("openrouter/anthropic/Claude Sonnet 4.5")).toBe(
      "Claude Sonnet 4.5",
    );
    expect(compactSubagentModelLabel("Claude Sonnet 4.5")).toBe("Claude Sonnet 4.5");
    expect(compactSubagentModelLabel("Not reported")).toBe("Not reported");
    expect(compactSubagentModelLabel("provider/")).toBe("provider/");
  });
});

describe("latestFinishedCompletedAt", () => {
  it("picks the newest completedAt timestamp across finished subagents", () => {
    expect(latestFinishedCompletedAt([])).toBeNull();
    expect(latestFinishedCompletedAt([{ completedAt: null }])).toBeNull();
    expect(
      latestFinishedCompletedAt([
        { completedAt: DateTime.makeUnsafe("2026-12-02T10:43:00.000Z") },
        { completedAt: DateTime.makeUnsafe("2026-12-02T11:43:00.000Z") },
        { completedAt: null },
        { completedAt: DateTime.makeUnsafe("2026-12-02T10:54:00.000Z") },
      ]),
    ).toBe("2026-12-02T11:43:00.000Z");
  });
});

describe("what waits on the person", () => {
  it("reads the standing without inferring a person wait on older servers", () => {
    const standing = {
      state: "needs_you",
      waitsOnPerson: { kind: "build_item", number: 949, ref: "YS-949", need: "acceptance" },
    } as const;
    const you = panelWaitsOnYou({ standing });
    expect(you && waitsOnYouText(you)).toBe("YS-949 awaits your acceptance");
    expect(panelWaitsOnYou({ standing: { state: "waiting" } })).toBeNull();
    expect(panelWaitsOnYou({ standing: undefined })).toBeNull();
  });
});

describe("panel rows", () => {
  it("files every kind of wait under a section", () => {
    expect(
      (
        [
          "thread",
          "pull_request",
          "build_item",
          "landing",
          "subagent",
          "command",
          "monitor",
          "background_task",
        ] as const
      ).map(panelWaitKind),
    ).toEqual(["watch", "watch", "watch", "watch", "agent", "command", "command", "command"]);
  });

  it("adds a row for a stalled child the panel does not list", () => {
    const stalled = {
      childThreadId: ThreadId.make("deep"),
      title: "Review",
      since: "2026-11-10T00:00:00.000Z",
    };
    expect(stalledChildWithoutRow(stalled, [ThreadId.make("a")])).toBe(stalled);
    expect(stalledChildWithoutRow(stalled, [ThreadId.make("deep")])).toBeNull();
  });
});

describe("a stalled child shown as an agent wait", () => {
  const stalled = {
    childThreadId: ThreadId.make("child"),
    title: "Review",
    since: "2026-11-10T00:00:00.000Z",
  };
  const wait = (childThreadId: string | undefined) =>
    ({ item: { childThreadId: childThreadId as never } }) as never;

  it("is one row: the wait that names the child is its row", () => {
    const ids = panelRowThreadIds([ThreadId.make("a")], [wait("child"), wait(undefined)]);
    expect(ids).toEqual(["a", "child"]);
    expect(stalledChildWithoutRow(stalled, ids)).toBeNull();
    expect(stalledChildWithoutRow(stalled, panelRowThreadIds([], []))).toBe(stalled);
  });
});

describe("panel fold state", () => {
  const baseInput = {
    hasActiveWork: false,
    hasRecentFinished: false,
    subagentRows: 0,
    finishedCount: 0,
    watchCount: 0,
    parkedCount: 0,
    hasStalled: false,
    manualOpen: null as boolean | null,
  };

  it("opens active threads by default and collapses settled-only threads by default", () => {
    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        hasActiveWork: true,
        subagentRows: 4,
        finishedCount: 1,
      }),
    ).toEqual({
      header: true,
      defaultOpen: true,
      open: true,
      finishedUnfolded: false,
    });

    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        subagentRows: 5,
        finishedCount: 5,
      }),
    ).toEqual({
      header: true,
      defaultOpen: false,
      open: false,
      finishedUnfolded: false,
    });

    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        subagentRows: 1,
        finishedCount: 1,
      }),
    ).toEqual({
      header: true,
      defaultOpen: false,
      open: false,
      finishedUnfolded: false,
    });
  });

  it("keeps a lone active subagent compact without a header", () => {
    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        hasActiveWork: true,
        subagentRows: 1,
      }),
    ).toEqual({
      header: false,
      defaultOpen: true,
      open: true,
      finishedUnfolded: false,
    });
  });

  it("pauses the recent-finished timer only when a headed panel is manually collapsed", () => {
    expect(
      isSubagentRecentTimerVisible({
        ...baseInput,
        subagentRows: 2,
        finishedCount: 1,
        manualOpen: null,
      }),
    ).toBe(true);
    expect(
      isSubagentRecentTimerVisible({
        ...baseInput,
        subagentRows: 2,
        finishedCount: 1,
        manualOpen: false,
      }),
    ).toBe(false);
    expect(
      isSubagentRecentTimerVisible({
        ...baseInput,
        subagentRows: 1,
        manualOpen: false,
      }),
    ).toBe(true);
  });

  it("shows recently finished rows briefly, then collapses cleanly without unfolding history", () => {
    let fold = initialSubagentPanelFoldState("env:thread-a", true);
    const duringHold = deriveSubagentPanelPresentation({
      ...baseInput,
      hasRecentFinished: true,
      subagentRows: 5,
      finishedCount: 5,
      manualOpen: fold.manualOpen,
    });
    expect(duringHold.open).toBe(true);
    expect(duringHold.finishedUnfolded).toBe(false);

    fold = reconcileSubagentPanelFoldState(fold, {
      threadKey: "env:thread-a",
      defaultOpen: false,
    });
    const afterHold = deriveSubagentPanelPresentation({
      ...baseInput,
      subagentRows: 5,
      finishedCount: 5,
      manualOpen: fold.manualOpen,
    });
    expect(afterHold.open).toBe(false);
    expect(afterHold.finishedUnfolded).toBe(false);
  });

  it("unfolds settled history only when the user opens it, and keeps it unfolded while closing", () => {
    let fold = initialSubagentPanelFoldState("env:thread-a", false);
    fold = toggleSubagentPanelOpen(fold, true);
    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        subagentRows: 5,
        finishedCount: 5,
        manualOpen: fold.manualOpen,
      }),
    ).toMatchObject({ open: true, finishedUnfolded: true });

    fold = toggleSubagentPanelOpen(fold, false);
    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        subagentRows: 5,
        finishedCount: 5,
        manualOpen: fold.manualOpen,
      }),
    ).toMatchObject({ open: false, finishedUnfolded: true });
  });

  it("keeps the panel open when the recent hold expires while the user is reading the finished drawer", () => {
    let fold = initialSubagentPanelFoldState("env:thread-a", true);
    fold = toggleFinishedSubagentsDrawer(fold);
    fold = reconcileSubagentPanelFoldState(fold, {
      threadKey: "env:thread-a",
      defaultOpen: false,
    });
    expect(fold).toMatchObject({ manualOpen: true, finishedDrawerOpen: false });
    expect(
      deriveSubagentPanelPresentation({
        ...baseInput,
        subagentRows: 5,
        finishedCount: 5,
        manualOpen: fold.manualOpen,
      }),
    ).toMatchObject({ open: true, finishedUnfolded: true });
  });

  it("resets manual collapse on thread switch and when new active work starts", () => {
    let fold = initialSubagentPanelFoldState("env:thread-a", true);
    fold = toggleSubagentPanelOpen(fold, false);
    expect(fold.manualOpen).toBe(false);

    const switched = reconcileSubagentPanelFoldState(fold, {
      threadKey: "env:thread-b",
      defaultOpen: true,
    });
    expect(switched).toEqual({
      threadKey: "env:thread-b",
      defaultOpen: true,
      manualOpen: null,
      finishedDrawerOpen: false,
    });

    let settledClosed = initialSubagentPanelFoldState("env:thread-a", false);
    settledClosed = toggleSubagentPanelOpen(settledClosed, true);
    settledClosed = toggleSubagentPanelOpen(settledClosed, false);
    const restarted = reconcileSubagentPanelFoldState(settledClosed, {
      threadKey: "env:thread-a",
      defaultOpen: true,
    });
    expect(restarted).toEqual({
      threadKey: "env:thread-a",
      defaultOpen: true,
      manualOpen: null,
      finishedDrawerOpen: false,
    });
  });
});

describe("inferSubagentRoleFromTitle", () => {
  it("recovers known agent roles from prefixed titles when child shells are unloaded", () => {
    expect(inferSubagentRoleFromTitle("Scout · Loose-ends audit")).toBe("scout");
    expect(inferSubagentRoleFromTitle("Reviewer · Review · Subagent panel")).toBe("reviewer");
    expect(inferSubagentRoleFromTitle("Ticket reviewer · Smoke edit")).toBe("reviewer");
    expect(inferSubagentRoleFromTitle("Spec lead: Deliver YS-12")).toBe("lead");
    expect(inferSubagentRoleFromTitle("Advisor")).toBe("advisor");
    expect(inferSubagentRoleFromTitle("Scout-led migration")).toBeUndefined();
    expect(inferSubagentRoleFromTitle("Plain thread title")).toBeUndefined();
  });
});

describe("deriveSubagentPanelSections", () => {
  it("hides the subagent section and subheadings when settled rows are folded beside a parked wait", () => {
    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 0,
        recentFinishedCount: 0,
        settledFinishedCount: 1,
        watchCount: 0,
        parkedCount: 1,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: false,
      }),
    ).toEqual({
      hasPrimarySubagentRows: false,
      settledOpen: false,
      visibleSubagentRows: 0,
      subagentHeadingCount: 0,
      hasVisibleSubagentSection: false,
      sectioned: false,
      showSubagentsHeading: false,
      showEarlierToggle: true,
      headerFinishedCount: 0,
      showInlineEarlierDivider: false,
    });
  });

  it("reveals the earlier-finished section cleanly without a second inline divider when opened beside a wait", () => {
    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 0,
        recentFinishedCount: 0,
        settledFinishedCount: 1,
        watchCount: 0,
        parkedCount: 1,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: true,
      }),
    ).toEqual({
      hasPrimarySubagentRows: false,
      settledOpen: true,
      visibleSubagentRows: 1,
      subagentHeadingCount: 1,
      hasVisibleSubagentSection: true,
      sectioned: true,
      showSubagentsHeading: true,
      showEarlierToggle: true,
      headerFinishedCount: 0,
      showInlineEarlierDivider: false,
    });
  });

  it("includes settled subagents in the collapsed header count when + N earlier is absent", () => {
    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 0,
        recentFinishedCount: 0,
        settledFinishedCount: 1,
        watchCount: 0,
        parkedCount: 1,
        open: false,
        finishedUnfolded: false,
        finishedDrawerOpen: false,
      }),
    ).toMatchObject({
      showEarlierToggle: false,
      headerFinishedCount: 1,
    });
  });

  it("counts only visible rows in the subagents section and separates settled rows beneath active ones", () => {
    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 2,
        recentFinishedCount: 0,
        settledFinishedCount: 3,
        watchCount: 0,
        parkedCount: 1,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: false,
      }),
    ).toEqual({
      hasPrimarySubagentRows: true,
      settledOpen: false,
      visibleSubagentRows: 2,
      subagentHeadingCount: 2,
      hasVisibleSubagentSection: true,
      sectioned: true,
      showSubagentsHeading: true,
      showEarlierToggle: true,
      headerFinishedCount: 0,
      showInlineEarlierDivider: true,
    });

    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 2,
        recentFinishedCount: 0,
        settledFinishedCount: 3,
        watchCount: 0,
        parkedCount: 1,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: true,
      }),
    ).toMatchObject({
      visibleSubagentRows: 5,
      subagentHeadingCount: 2,
      sectioned: true,
      showSubagentsHeading: true,
      showInlineEarlierDivider: true,
    });
  });

  it("shows the Subagents heading when primary and earlier rows are split with no watches or waits", () => {
    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 1,
        recentFinishedCount: 0,
        settledFinishedCount: 1,
        watchCount: 0,
        parkedCount: 0,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: false,
      }),
    ).toMatchObject({
      sectioned: false,
      showSubagentsHeading: false,
      showInlineEarlierDivider: true,
      subagentHeadingCount: 1,
    });

    expect(
      deriveSubagentPanelSections({
        activeSubagentCount: 1,
        recentFinishedCount: 0,
        settledFinishedCount: 1,
        watchCount: 0,
        parkedCount: 0,
        open: true,
        finishedUnfolded: false,
        finishedDrawerOpen: true,
      }),
    ).toMatchObject({
      sectioned: false,
      showSubagentsHeading: true,
      showInlineEarlierDivider: true,
      subagentHeadingCount: 1,
    });
  });
});

describe("compactOperationId", () => {
  it("shortens SlipJay operation hashes while leaving human titles intact", () => {
    expect(compactOperationId("op_00mx6eppgt_125dcdcff327ad10cabba987654")).toBe("op_00mx6eppgt…");
    expect(compactOperationId("op_125dcdcff327ad10cabba")).toBe("op_125dcdcf…");
    expect(compactOperationId("op_short")).toBe("op_short");
    expect(compactOperationId("pechhe/yardsmith")).toBe("pechhe/yardsmith");
  });
});

describe("formatParkedWaitRow", () => {
  const NOW_MS = Date.parse("2026-12-02T17:44:00.000Z");
  const makeWait = (
    overrides: Partial<OrchestrationV2ParkedWait> & Pick<OrchestrationV2ParkedWait, "target">,
  ): OrchestrationV2ParkedWait =>
    ({
      id: "watch-1",
      title: "Landing op_00mx6eppgt_125dcdcff327ad10cabba987654",
      startedAt: "2026-12-02T17:36:00.000Z",
      ...overrides,
    }) as OrchestrationV2ParkedWait;

  it("strips redundant Landing prefixes, shortens op IDs, and keeps inline timing compact", () => {
    const wait = makeWait({
      target: { kind: "landing", operationId: "op_00mx6eppgt_125dcdcff327ad10cabba987654" },
      expectedAt: "2026-12-02T17:56:00.000Z",
      givesUpAt: "2026-12-02T18:16:00.000Z",
      note: "  Install into Nightly once landed  ",
    });

    const formatted = formatParkedWaitRow(wait, NOW_MS, {
      formatUpcomingTime: () => "18:16",
    });

    expect(formatted).toEqual({
      kind: "Landing",
      kindLabel: "Landing",
      primary: "op_00mx6eppgt…",
      secondary: null,
      timing: ["8m", "until 18:16"],
      tooltipTitle:
        "Wakes when the landing of op_00mx6eppgt_125dcdcff327ad10cabba987654 has an outcome",
      tooltipFacts: ["Waiting 8m", "expected within 20 minutes", "gives up 18:16"],
      tooltipNote: "Install into Nightly once landed",
    });
  });

  it("surfaces the landing stage and keeps full operation IDs in tooltip facts for named waits", () => {
    const opWait = makeWait({
      target: { kind: "landing", operationId: "op_00mx6eppgt_125dcdcff327ad10cabba987654" },
      landingStage: "verifying",
    });
    expect(formatParkedWaitRow(opWait, NOW_MS)).toMatchObject({
      kind: "Landing",
      kindLabel: "Landing",
      primary: "verifying",
      secondary: "op_00mx6eppgt…",
      timing: ["8m"],
      tooltipFacts: ["Waiting 8m"],
    });

    const namedWait = makeWait({
      title: "Build #5255",
      target: { kind: "landing", operationId: "op_00mx6eppgt_125dcdcff327ad10cabba987654" },
      landingStage: "promoting",
    });
    expect(formatParkedWaitRow(namedWait, NOW_MS)).toMatchObject({
      kind: "Landing",
      kindLabel: "Landing",
      primary: "Build #5255",
      secondary: "promoting",
      tooltipTitle: "Wakes when the landing of Build #5255 has an outcome",
      tooltipFacts: ["op_00mx6eppgt_125dcdcff327ad10cabba987654", "Waiting 8m"],
    });
  });

  it("formats time, release, thread, and Forge waits concisely and honours clock formatting", () => {
    const timeWait = makeWait({
      title: "check canary rollout",
      target: { kind: "time", at: "2026-12-02T18:14:00.000Z" },
    });
    expect(
      formatParkedWaitRow(timeWait, NOW_MS, { formatUpcomingTime: () => "6:14 PM" }),
    ).toMatchObject({
      kind: "Time",
      kindLabel: "Time",
      primary: "check canary rollout",
      secondary: null,
      timing: ["in 30m", "6:14 PM"],
      tooltipTitle: "Wakes 6:14 PM to check canary rollout",
      tooltipFacts: ["Waiting 8m", "in 30m"],
    });

    const dueWait = makeWait({
      title: "check canary rollout",
      target: { kind: "time", at: "2026-12-02T17:40:00.000Z" },
    });
    expect(formatParkedWaitRow(dueWait, NOW_MS)).toMatchObject({
      timing: ["waking now"],
      tooltipFacts: ["Waiting 8m", "waking now"],
    });

    const releaseWait = makeWait({
      title: "YS-1256",
      target: { kind: "production", commitId: "abcdef1234" },
    });
    expect(formatParkedWaitRow(releaseWait, NOW_MS)).toMatchObject({
      kind: "Release",
      kindLabel: "Release",
      primary: "YS-1256",
      secondary: "Production",
    });

    const threadWait = makeWait({
      title: "Fix sidebar focus",
      target: { kind: "thread", threadId: ThreadId.make("thread-2") },
    });
    expect(
      formatParkedWaitRow(threadWait, NOW_MS, { remoteEnvironmentLabel: "peach-box" }),
    ).toMatchObject({
      kind: "Thread",
      kindLabel: "Thread",
      primary: "Fix sidebar focus",
      secondary: "on peach-box",
    });

    const unblockedForgeWait = makeWait({
      title: "YS-42",
      target: { kind: "build_item", number: 42, until: "unblocked" },
    });
    expect(formatParkedWaitRow(unblockedForgeWait, NOW_MS)).toMatchObject({
      kind: "Forge",
      kindLabel: "Forge",
      primary: "YS-42",
      secondary: "until unblocked",
    });

    const closedForgeWait = makeWait({
      title: "YS-42",
      target: { kind: "build_item", number: 42, until: "closed" },
    });
    expect(formatParkedWaitRow(closedForgeWait, NOW_MS)).toMatchObject({
      kind: "Forge",
      kindLabel: "Forge",
      primary: "YS-42",
      secondary: "until landed or accepted",
    });
  });

  it("routes wait kind, countdown, and tooltip facts through the message resolver", () => {
    const timeWait = makeWait({
      title: "check canary rollout",
      target: { kind: "time", at: "2026-12-02T18:14:00.000Z" },
    });
    const resolve = ((entry: string) => `[${entry}]`) as unknown as Parameters<
      typeof formatParkedWaitRow
    >[2] extends { readonly resolve?: infer R }
      ? NonNullable<R>
      : never;
    const formatted = formatParkedWaitRow(timeWait, NOW_MS, {
      formatUpcomingTime: () => "18:14",
      resolve,
    });
    expect(formatted.kindLabel).not.toBe("Time");
    expect(formatted.timing[0]).not.toBe("in 30m");
    expect(formatted.tooltipFacts[0]).not.toBe("Waiting 8m");
  });
});
