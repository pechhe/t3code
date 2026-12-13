import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_AUTONOMOUS_RUN_DURATION_MS } from "@t3tools/contracts";

import {
  boundedRunLabel,
  buildThreadActionMenuItems,
  threadCanStartBoundedRun,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

function ids(state: ThreadActionMenuState): string[] {
  return buildThreadActionMenuItems(state).map((item) => item.id);
}

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("preserves local actions and restores mutations after a grant", () => {
    const denied = buildThreadActionMenuItems({ ...baseState, canOperate: false, branch: "main" });
    expect(denied.filter((item) => !item.disabled).map((item) => item.id)).toEqual([
      "new-thread-on-branch",
      "mark-read",
      "mark-unread",
      "copy-thread-id",
      "export-transcript",
      "copy",
      "project-settings",
    ]);
    const allowed = buildThreadActionMenuItems({ ...baseState, canOperate: true });
    expect(allowed.every((item) => !item.disabled)).toBe(true);
  });

  it("copies the thread id from the top level, not the Copy submenu", () => {
    const items = buildThreadActionMenuItems({ ...baseState, branch: "main" });
    expect(items.map((item) => item.id)).toContain("copy-thread-id");
    const copy = items.find((item) => item.id === "copy");
    expect(copy?.children?.map((item) => item.id)).toEqual([
      "copy-path",
      "copy-branch",
      "copy-thread",
    ]);
  });

  it("offers Link Forge item only for a project connected to Weave, and only to operators", () => {
    expect(ids(baseState)).not.toContain("link-build-item");
    expect(ids({ ...baseState, canLinkForgeItem: true })).toContain("link-build-item");
    const readOnly = buildThreadActionMenuItems({
      ...baseState,
      canLinkForgeItem: true,
      canOperate: false,
    }).find((item) => item.id === "link-build-item");
    expect(readOnly?.disabled).toBe(true);
  });

  it("offers transcript export to a read-only client, since reading a transcript is a read", () => {
    expect(ids(baseState)).toContain("export-transcript");
    const readOnly = buildThreadActionMenuItems({ ...baseState, canOperate: false }).find(
      (item) => item.id === "export-transcript",
    );
    expect(readOnly?.disabled ?? false).toBe(false);
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("shows Dismiss Needs you only when inferred owner attention is active", () => {
    const without = buildThreadActionMenuItems(baseState);
    expect(without.map((item) => item.id)).not.toContain("dismiss-inferred-attention");

    const withFlag = buildThreadActionMenuItems({
      ...baseState,
      canDismissInferredAttention: true,
    });
    expect(withFlag.find((item) => item.id === "dismiss-inferred-attention")).toMatchObject({
      label: "Dismiss Needs you",
      icon: "bell-off",
    });
  });

  it("offers Start bounded run with its default deadline, behind the operate permission", () => {
    expect(ids(baseState)).not.toContain("start-bounded-run");
    const start = buildThreadActionMenuItems({ ...baseState, canStartBoundedRun: true }).find(
      (item) => item.id === "start-bounded-run",
    );
    // The detail promises the deadline a run started without one gets.
    expect(DEFAULT_AUTONOMOUS_RUN_DURATION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(start).toMatchObject({
      label: "Start bounded run",
      detail: "Keeps working until done, for up to 7 days",
    });
    expect(start?.disabled ?? false).toBe(false);
    const readOnly = buildThreadActionMenuItems({
      ...baseState,
      canStartBoundedRun: true,
      canOperate: false,
    }).find((item) => item.id === "start-bounded-run");
    expect(readOnly?.disabled).toBe(true);
  });
});

describe("threadCanStartBoundedRun", () => {
  type Thread = Parameters<typeof threadCanStartBoundedRun>[0];
  const lineage = (relationshipToParent: "fork" | "subagent" | null) =>
    ({ relationshipToParent }) as Thread["lineage"];
  const thread: Thread = {
    isDelegatedTask: false,
    lineage: lineage(null),
    delegatedFrom: null,
    handoff: null,
    arcRun: null,
    autonomousRun: null,
    archivedAt: null,
    settledOverride: null,
  };
  const run = {
    state: "paused",
    startedAt: "2026-05-01T09:00:00.000Z",
    progressAt: "2026-05-01T09:00:00.000Z",
    ceilingSince: "2026-05-01T09:00:00.000Z",
  } as const;

  it("lets a live top-level thread or listed fork without a run start one", () => {
    expect(threadCanStartBoundedRun(thread)).toBe(true);
    expect(threadCanStartBoundedRun({ ...thread, lineage: lineage("fork") })).toBe(true);
  });

  it("refuses side chats and threads that moved to another machine", () => {
    expect(
      threadCanStartBoundedRun({
        ...thread,
        lineage: { ...lineage("fork"), sideChat: true },
      }),
    ).toBe(false);
    expect(
      threadCanStartBoundedRun({
        ...thread,
        handoff: { state: "departed" } as NonNullable<Thread["handoff"]>,
      }),
    ).toBe(false);
  });

  it("refuses delegated, subagent, archived and settled threads", () => {
    expect(threadCanStartBoundedRun({ ...thread, isDelegatedTask: true })).toBe(false);
    expect(
      threadCanStartBoundedRun({
        ...thread,
        lineage: lineage("subagent"),
      }),
    ).toBe(false);
    expect(threadCanStartBoundedRun({ ...thread, archivedAt: "2026-05-01T10:00:00.000Z" })).toBe(
      false,
    );
    expect(threadCanStartBoundedRun({ ...thread, settledOverride: "settled" })).toBe(false);
  });

  it("refuses a thread that already holds a run, even a paused one", () => {
    expect(threadCanStartBoundedRun({ ...thread, autonomousRun: { kind: "task", ...run } })).toBe(
      false,
    );
    expect(threadCanStartBoundedRun({ ...thread, arcRun: { arc: { number: 7 }, ...run } })).toBe(
      false,
    );
  });
});

describe("boundedRunLabel", () => {
  it("names the run after the thread, or Task run when the title is blank", () => {
    expect(boundedRunLabel({ title: "  Fix login  " })).toBe("Fix login");
    expect(boundedRunLabel({ title: "" })).toBe("Task run");
    expect(boundedRunLabel({ title: "   " })).toBe("Task run");
  });
});
