import { describe, expect, it } from "vite-plus/test";
import {
  dismissThreadHygieneForSession,
  formatThreadHygieneSummary,
  isThreadHygieneDismissedForSession,
  isThreadHygieneEligible,
  resolveThreadHygieneBannerState,
  resolveThreadHygieneMetrics,
  THREAD_HYGIENE_COMPACTION_THRESHOLD,
  THREAD_HYGIENE_HUMAN_TURN_THRESHOLD,
  threadHygieneDismissKey,
  type ThreadHygieneEligibilityInput,
  type ThreadHygieneRunInput,
  type ThreadHygieneTurnItem,
} from "./threadHygiene.logic";

function makeHumanTurns(count: number, prefix = "u"): ThreadHygieneTurnItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx + 1}`,
    runId: `run-${prefix}-${idx + 1}`,
    messageId: `msg-${prefix}-${idx + 1}`,
    type: "user_message",
    createdBy: "user",
  }));
}

function makeRuns(count: number, prefix = "u"): ThreadHygieneRunInput[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `run-${prefix}-${idx + 1}`,
    ordinal: idx + 1,
    userMessageId: `msg-${prefix}-${idx + 1}`,
  }));
}

const eligibleDefaults: ThreadHygieneEligibilityInput = {
  isServerThread: true,
  freshSessionPending: false,
  hasPendingApproval: false,
  relationshipToParent: null,
  sideChat: false,
};

describe("threadHygiene.logic", () => {
  it("stays quiet below both human-turn and compaction thresholds", () => {
    const metrics = resolveThreadHygieneMetrics({
      turnItems: [
        ...makeHumanTurns(THREAD_HYGIENE_HUMAN_TURN_THRESHOLD - 1),
        { id: "c-1", type: "compaction", status: "completed" },
        { id: "c-2", type: "compaction", status: "running" },
      ],
    });
    expect(metrics.humanTurns).toBe(THREAD_HYGIENE_HUMAN_TURN_THRESHOLD - 1);
    expect(metrics.compactionCount).toBe(1);
    expect(metrics.shouldNudge).toBe(false);
  });

  it("nudges at the human-turn threshold", () => {
    const metrics = resolveThreadHygieneMetrics({
      turnItems: makeHumanTurns(THREAD_HYGIENE_HUMAN_TURN_THRESHOLD),
    });
    expect(metrics.shouldNudge).toBe(true);
    expect(formatThreadHygieneSummary(metrics)).toBe(
      `Long thread (${THREAD_HYGIENE_HUMAN_TURN_THRESHOLD} turns)`,
    );
  });

  it("nudges at the compaction threshold including compactionSummary when no /clear occurred", () => {
    const metrics = resolveThreadHygieneMetrics({
      compactionSummary: {
        compactionCount: THREAD_HYGIENE_COMPACTION_THRESHOLD,
        freedTokens: 120_000,
      },
      turnItems: makeHumanTurns(4),
    });
    expect(metrics.shouldNudge).toBe(true);
    expect(metrics.compactionCount).toBe(THREAD_HYGIENE_COMPACTION_THRESHOLD);
    expect(formatThreadHygieneSummary(metrics)).toBe(
      `Long thread (${THREAD_HYGIENE_COMPACTION_THRESHOLD} compactions)`,
    );
  });

  it("formats both turns and compactions when both thresholds are exceeded", () => {
    const metrics = resolveThreadHygieneMetrics({
      turnItems: [
        ...makeHumanTurns(24),
        { id: "c-1", type: "compaction", status: "completed" },
        { id: "c-2", type: "compaction", status: "completed" },
        { id: "c-3", type: "compaction", status: "completed" },
      ],
    });
    expect(formatThreadHygieneSummary(metrics)).toBe("Long thread (24 turns, 3 compactions)");
  });

  it("excludes scheduled, agent-sent, linked-sender, and idle-compaction user_message items", () => {
    const metrics = resolveThreadHygieneMetrics({
      turnItems: [
        ...makeHumanTurns(18),
        { id: "sched-1", type: "user_message", createdBy: "system", scheduledTaskId: "task-1" },
        { id: "agent-1", type: "user_message", createdBy: "agent", senderThreadId: "thread-2" },
        { id: "linked-1", type: "user_message", linkedSender: { environmentId: "env-2" } },
        { id: "idle-1", type: "user_message", idleCompaction: "beforeCacheExpires" },
        { id: "agent-2", type: "user_message", createdBy: "agent" },
      ],
    });
    expect(metrics.humanTurns).toBe(18);
    expect(metrics.shouldNudge).toBe(false);
  });

  it("counts long threads accurately on windowed projections via unwindowed runs", () => {
    const allRuns: ThreadHygieneRunInput[] = [
      ...makeRuns(21, "w"),
      { id: "run-auto-1", ordinal: 22, restartContinuationOfRunId: "run-w-21" },
      { id: "run-auto-2", ordinal: 23, delegatedCompletion: { cohortId: "c1" } },
    ];
    // Window only keeps the most recent 5 turn items; 16 earlier runs scrolled off turnItems.
    const recentTurnItems: ThreadHygieneTurnItem[] = [
      ...makeHumanTurns(4, "w").map((item, idx) => ({
        ...item,
        id: `w-${idx + 17}`,
        runId: `run-w-${idx + 17}`,
        messageId: `msg-w-${idx + 17}`,
      })),
      {
        id: "w-21",
        runId: "run-w-21",
        messageId: "msg-w-21",
        type: "user_message",
        createdBy: "system",
        scheduledTaskId: "sched-1",
      },
    ];
    const metrics = resolveThreadHygieneMetrics({
      runs: allRuns,
      turnItems: recentTurnItems,
    });
    // 21 user runs minus the 1 visible scheduled task run = 20 human turns; automated runs ignored.
    expect(metrics.humanTurns).toBe(20);
    expect(metrics.shouldNudge).toBe(true);
  });

  it("resets counts and ignores stale compactionSummary when /clear happened outside the turnItems window", () => {
    const runs: ThreadHygieneRunInput[] = [
      ...makeRuns(25, "old"),
      { id: "run-clear", ordinal: 26, userMessageId: "msg-clear", freshContext: true },
      { id: "run-after-1", ordinal: 27, userMessageId: "msg-after-1" },
      { id: "run-after-2", ordinal: 28, userMessageId: "msg-after-2" },
    ];
    // Suppose the window only starts at run-after-1 so run-clear is outside turnItems.
    const metrics = resolveThreadHygieneMetrics({
      runs,
      compactionSummary: { compactionCount: 4, freedTokens: 300_000 },
      turnItems: [
        {
          id: "u-after-1",
          runId: "run-after-1",
          messageId: "msg-after-1",
          type: "user_message",
          createdBy: "user",
        },
        {
          id: "u-after-2",
          runId: "run-after-2",
          messageId: "msg-after-2",
          type: "user_message",
          createdBy: "user",
        },
      ],
    });
    expect(metrics.sessionEpoch).toBe("run-clear");
    expect(metrics.humanTurns).toBe(3);
    expect(metrics.compactionCount).toBe(0);
    expect(metrics.shouldNudge).toBe(false);
  });

  it("resets counts and sessionEpoch at the latest /clear freshContext boundary in turnItems", () => {
    const metrics = resolveThreadHygieneMetrics({
      compactionSummary: { compactionCount: 3, freedTokens: 200_000 },
      turnItems: [
        ...makeHumanTurns(22, "old"),
        { id: "c-1", type: "compaction", status: "completed" },
        { id: "c-2", type: "compaction", status: "completed" },
        { id: "fresh-1", type: "user_message", createdBy: "user", freshContext: true },
        ...makeHumanTurns(3, "new"),
      ],
    });
    expect(metrics.sessionEpoch).toBe("fresh-1");
    expect(metrics.humanTurns).toBe(4);
    expect(metrics.compactionCount).toBe(0);
    expect(metrics.shouldNudge).toBe(false);
  });

  it("suppresses the banner for drafts, armed /clear, pending approvals, subagents, and side chats", () => {
    expect(isThreadHygieneEligible(eligibleDefaults)).toBe(true);
    expect(isThreadHygieneEligible({ ...eligibleDefaults, isServerThread: false })).toBe(false);
    expect(isThreadHygieneEligible({ ...eligibleDefaults, freshSessionPending: true })).toBe(false);
    expect(isThreadHygieneEligible({ ...eligibleDefaults, hasPendingApproval: true })).toBe(false);
    expect(isThreadHygieneEligible({ ...eligibleDefaults, relationshipToParent: "subagent" })).toBe(
      false,
    );
    expect(isThreadHygieneEligible({ ...eligibleDefaults, sideChat: true })).toBe(false);
  });

  it("resolves banner state with dismissal per session epoch and optional Start fresh action", () => {
    const store = new Set<string>();
    const longProjection = { turnItems: makeHumanTurns(20) };

    const active = resolveThreadHygieneBannerState({
      threadKey: "env-1:thread-1",
      eligibility: eligibleDefaults,
      projection: longProjection,
      localDismissedKey: null,
      hasFreshSessionAction: false,
      dismissedKeys: store,
    });
    expect(active).not.toBeNull();
    expect(active?.showFreshSessionAction).toBe(false);
    expect(active?.summary).toBe("Long thread (20 turns)");

    // Local dismissal suppresses immediately.
    expect(
      resolveThreadHygieneBannerState({
        threadKey: "env-1:thread-1",
        eligibility: eligibleDefaults,
        projection: longProjection,
        localDismissedKey: active?.dismissKey ?? null,
        hasFreshSessionAction: true,
        dismissedKeys: store,
      }),
    ).toBeNull();

    // Session store dismissal survives component remount (localDismissedKey = null) for that epoch.
    const keyInitial = threadHygieneDismissKey("env-1:thread-1", "initial");
    dismissThreadHygieneForSession(keyInitial, store);
    expect(isThreadHygieneDismissedForSession(keyInitial, store)).toBe(true);
    expect(
      resolveThreadHygieneBannerState({
        threadKey: "env-1:thread-1",
        eligibility: eligibleDefaults,
        projection: longProjection,
        localDismissedKey: null,
        hasFreshSessionAction: true,
        dismissedKeys: store,
      }),
    ).toBeNull();

    // After /clear starts a new epoch and reaches threshold again, the banner re-arms.
    const nextEpoch = resolveThreadHygieneBannerState({
      threadKey: "env-1:thread-1",
      eligibility: eligibleDefaults,
      projection: {
        turnItems: [
          { id: "fresh-2", type: "user_message", createdBy: "user", freshContext: true },
          ...makeHumanTurns(19, "post"),
        ],
      },
      localDismissedKey: keyInitial,
      hasFreshSessionAction: true,
      dismissedKeys: store,
    });
    expect(nextEpoch?.dismissKey).toBe("env-1:thread-1:fresh-2");
    expect(nextEpoch?.showFreshSessionAction).toBe(true);
  });
});
