import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  compactSubagentModelLabel,
  deriveSubagentPanelPresentation,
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
