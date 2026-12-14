import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";

import { NodeId, ThreadId } from "@t3tools/contracts";

import {
  notificationSubagentRefs,
  subagentFollowUpRound,
  subagentFollowUpVerb,
  subagentReturnStatus,
  subagentReturnTarget,
  subagentReturnVerb,
  subagentSummaryLine,
  unknownSubagentRefCount,
} from "./V2LifecycleRow.logic";

const reviewerTaskId = NodeId.make("node:delegated-task:followup-2");
const reviewerThreadId = ThreadId.make("thread:reviewer");

describe("subagent summary line", () => {
  it("reads a markdown report as plain text on one line and keeps identifiers intact", () => {
    expect(
      subagentSummaryLine(
        "## Result\n**YS-884 falls outside the limits.**\n- see [the run](https://x.test/1)\n- `max_slip_days` is 3",
      ),
    ).toBe("Result YS-884 falls outside the limits. see the run max_slip_days is 3");
  });
});

describe("subagent return chip refs", () => {
  it("names the round a delegated task reports, not the whole child conversation", () => {
    expect(
      notificationSubagentRefs({
        kind: "delegated_task",
        taskIds: [reviewerTaskId],
        childThreadId: reviewerThreadId,
      }),
    ).toEqual([{ subagentId: reviewerTaskId, childThreadId: reviewerThreadId }]);
  });

  it("shows one chip per named task when a batch names no child conversation", () => {
    const otherTaskId = NodeId.make("node:delegated-task:other");
    expect(
      notificationSubagentRefs({ kind: "delegated_task", taskIds: [reviewerTaskId, otherTaskId] }),
    ).toEqual([{ subagentId: reviewerTaskId }, { subagentId: otherTaskId }]);
  });

  it("keeps one chip for a batch that also names its child conversation", () => {
    expect(
      notificationSubagentRefs({
        kind: "delegated_task",
        taskIds: [reviewerTaskId, NodeId.make("node:delegated-task:other")],
        childThreadId: reviewerThreadId,
      }),
    ).toEqual([{ childThreadId: reviewerThreadId }]);
  });

  it("counts only the batch members the parent cannot find, so each known one keeps its chip", () => {
    const knownTaskId = NodeId.make("node:delegated-task:known");
    const missingTaskId = NodeId.make("node:delegated-task:missing");
    const refs = notificationSubagentRefs({
      kind: "delegated_task",
      taskIds: [knownTaskId, missingTaskId, reviewerTaskId],
    });
    const subagents = [
      { id: knownTaskId, childThreadId: "thread:known" },
      { id: reviewerTaskId, childThreadId: reviewerThreadId },
    ];
    expect(unknownSubagentRefCount(refs, subagents)).toBe(1);
    expect(unknownSubagentRefCount(refs, [])).toBe(refs.length);
    expect(
      unknownSubagentRefCount(
        notificationSubagentRefs({ kind: "subagent", childThreadId: reviewerThreadId }),
        subagents,
      ),
    ).toBe(0);
  });

  describe("subagentReturnTarget", () => {
    // The card lookup scans the timeline, so a path that must not locate the card fails loudly.
    const noLookup = () => {
      throw new Error("looked up the launch card");
    };
    const base = {
      direct: false,
      known: true,
      canOpen: true,
      findCard: noLookup,
      hasLocalChild: true,
      hasRemoteOpener: false,
    };

    it("jumps by default, highlighting the card, without a lookup when the child can open", () => {
      expect(subagentReturnTarget(base)).toEqual({ action: "jump", highlight: true });
    });

    it("looks for the card only where the view cannot fall back to opening the child", () => {
      const readOnly = { ...base, canOpen: false };
      expect(subagentReturnTarget({ ...readOnly, findCard: () => true })).toEqual({
        action: "jump",
        highlight: true,
      });
      expect(subagentReturnTarget({ ...readOnly, findCard: () => false }).action).toBeNull();
      expect(
        subagentReturnTarget({
          ...base,
          hasLocalChild: false,
          hasRemoteOpener: true,
          findCard: () => false,
        }).action,
      ).toBeNull();
    });

    it("opens the child directly under the trial without ever locating the card", () => {
      const direct = { ...base, direct: true };
      expect(subagentReturnTarget(direct)).toEqual({ action: "open", highlight: false });
      expect(
        subagentReturnTarget({ ...direct, hasLocalChild: false, hasRemoteOpener: true }),
      ).toEqual({ action: "open", highlight: false });
      expect(subagentReturnTarget({ ...direct, canOpen: false })).toEqual({
        action: null,
        highlight: false,
      });
      expect(subagentReturnTarget({ ...direct, hasLocalChild: false }).action).toBeNull();
    });

    it("gives a subagent the parent cannot find no action in either mode", () => {
      expect(subagentReturnTarget({ ...base, known: false })).toEqual({
        action: null,
        highlight: false,
      });
      expect(subagentReturnTarget({ ...base, known: false, direct: true }).action).toBeNull();
    });
  });

  it("uses the child conversation for a background subagent", () => {
    expect(notificationSubagentRefs({ kind: "subagent", childThreadId: reviewerThreadId })).toEqual(
      [{ childThreadId: reviewerThreadId }],
    );
  });
});

const at = (minute: string) => DateTime.makeUnsafe(`2026-10-23T09:${minute}:00.000Z`);

function task(
  id: string,
  overrides: Partial<Parameters<typeof subagentFollowUpRound>[0][number]> = {},
) {
  return {
    id,
    origin: "app_owned" as const,
    childThreadId: "thread:reviewer",
    startedAt: at("00"),
    updatedAt: at("00"),
    ...overrides,
  };
}

describe("subagent return outcomes", () => {
  it.each([
    { outcome: "completed", verb: "returned", status: "completed" },
    { outcome: "failed", verb: "failed", status: "failed" },
    { outcome: "cancelled", verb: "stopped", status: "cancelled" },
    { outcome: "updated", verb: "sent an update", status: null },
    { outcome: "unknown", verb: "returned", status: null },
  ] as const)(
    "describes a $outcome return with its verb and status",
    ({ outcome, verb, status }) => {
      expect(subagentReturnVerb(outcome)).toBe(verb);
      expect(subagentReturnStatus(outcome)).toBe(status);
    },
  );
});

describe("subagent follow-up rounds", () => {
  it("keeps the assignment that started a child conversation as the card", () => {
    expect(subagentFollowUpRound([task("task:first")], "task:first")).toBeNull();
  });

  it("numbers later tasks in the same child conversation as follow-up rounds", () => {
    const rounds = [
      task("task:first", { startedAt: at("00") }),
      task("task:second", { startedAt: at("05") }),
      task("task:third", { startedAt: at("10") }),
    ];
    expect(subagentFollowUpRound(rounds, "task:first")).toBeNull();
    expect(subagentFollowUpRound(rounds, "task:second")).toBe(2);
    expect(subagentFollowUpRound(rounds, "task:third")).toBe(3);
  });

  it("counts rounds by when they started, even out of projection order", () => {
    const rounds = [
      task("task:second", { startedAt: at("05") }),
      task("task:first", { startedAt: at("00") }),
    ];
    expect(subagentFollowUpRound(rounds, "task:second")).toBe(2);
  });

  it("does not treat another conversation or a provider-native task as a follow-up", () => {
    const rounds = [
      task("task:first"),
      task("task:other-thread", { childThreadId: "thread:other" }),
      task("task:native", { origin: "provider_native" }),
      task("task:native-second", { origin: "provider_native" }),
    ];
    expect(subagentFollowUpRound(rounds, "task:other-thread")).toBeNull();
    expect(subagentFollowUpRound(rounds, "task:native-second")).toBeNull();
  });

  it("numbers later tasks in the same linked-environment child conversation as follow-up rounds", () => {
    const rounds = [
      task("task:remote-1", { childThreadId: null, remoteChild: { threadId: "thread:remote-a" } }),
      task("task:remote-2", {
        childThreadId: null,
        remoteChild: { threadId: "thread:remote-a" },
        startedAt: at("05"),
      }),
      task("task:remote-other", {
        childThreadId: null,
        remoteChild: { threadId: "thread:remote-b" },
        startedAt: at("10"),
      }),
    ];
    expect(subagentFollowUpRound(rounds, "task:remote-1")).toBeNull();
    expect(subagentFollowUpRound(rounds, "task:remote-2")).toBe(2);
    expect(subagentFollowUpRound(rounds, "task:remote-other")).toBeNull();
  });

  it("treats a task the projection does not know as no follow-up", () => {
    expect(subagentFollowUpRound([task("task:first")], "task:missing")).toBeNull();
  });
});

describe("follow-up verbs", () => {
  it.each([
    { status: "running", reviewing: true, verb: "reviewing…" },
    { status: "waiting", reviewing: false, verb: "working…" },
    { status: "pending", reviewing: false, verb: "working…" },
    { status: "completed", reviewing: true, verb: "sent" },
    { status: "failed", reviewing: true, verb: "sent" },
    { status: "cancelled", reviewing: false, verb: "sent" },
    { status: "interrupted", reviewing: false, verb: "sent" },
  ] as const)("describes a $status follow-up as $verb", ({ status, reviewing, verb }) => {
    expect(subagentFollowUpVerb(status, reviewing)).toBe(verb);
  });
});
