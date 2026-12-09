// @effect-diagnostics globalDate:off -- Tests exercise local calendar snooze boundaries.
import * as DateTime from "effect/DateTime";
import { RunId, RuntimeRequestId, type OrchestrationV2ParkedWait } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import { TurnId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  canSnooze,
  effectiveSnoozed,
  parkedWaitClockLabel,
  parkedWaitFacts,
  parkedWaitStageSubtitle,
  parkedWaitTimeLeft,
  parkedWaitWakesOn,
  snoozeShelfEndsAt,
  hasUnseenRunFailure,
  resolveSnoozePresets,
  threadRaisedHandWhileSnoozed,
  threadWokeAt,
  isThreadWokeUnseen,
  type ThreadSnoozeShell,
} from "./threadSettled.ts";
import { isExpiredSnoozeRestoreFailure, planThreadUndo } from "./threadUndo.ts";

const NOW = "2026-04-10T12:00:00.000Z";
const SNOOZED_AT = "2026-04-10T09:00:00.000Z";
const FUTURE_WAKE = "2026-04-11T09:00:00.000Z";
const PAST_WAKE = "2026-04-10T10:00:00.000Z";

function localDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function makeShell(input: {
  readonly snoozedUntil?: string | null;
  readonly snoozedAt?: string | null;
  readonly sessionStatus?: "starting" | "running" | "ready" | "error";
  readonly pending?: "approval" | "user-input";
  readonly pendingUserInputAt?: string | null;
  readonly turnRequestedAt?: string | null;
  readonly turnCompletedAt?: string | null;
}): ThreadSnoozeShell {
  const threadId = ThreadId.make("thread-1");
  return {
    snoozedUntil: input.snoozedUntil ?? null,
    snoozedAt: input.snoozedAt ?? (input.snoozedUntil != null ? SNOOZED_AT : null),
    hasPendingApprovals: input.pending === "approval",
    hasPendingUserInput: input.pending === "user-input",
    pendingUserInputAt: input.pendingUserInputAt ?? null,
    session:
      input.sessionStatus === undefined
        ? null
        : {
            threadId,
            status: input.sessionStatus,
            providerName: "Codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: input.sessionStatus === "error" ? "boom" : null,
            updatedAt: "2026-04-10T11:00:00.000Z",
          },
    latestTurn:
      input.turnCompletedAt === undefined
        ? null
        : {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: input.turnRequestedAt === undefined ? SNOOZED_AT : input.turnRequestedAt,
            startedAt: null,
            completedAt: input.turnCompletedAt,
            assistantMessageId: null,
          },
  };
}

describe("effectiveSnoozed", () => {
  it("defers an existing question until the timer, but wakes for a new question", () => {
    const shell = makeShell({
      snoozedUntil: FUTURE_WAKE,
      pending: "user-input",
      pendingUserInputAt: SNOOZED_AT,
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
    expect(threadWokeAt(shell, { now: NOW })).toBeNull();
    expect(effectiveSnoozed(shell, { now: FUTURE_WAKE })).toBe(false);
    expect(threadWokeAt(shell, { now: FUTURE_WAKE })).toBe(FUTURE_WAKE);

    const newQuestion = { ...shell, pendingUserInputAt: "2026-04-10T10:00:00.000Z" };
    expect(effectiveSnoozed(newQuestion, { now: NOW })).toBe(false);
    expect(threadWokeAt(newQuestion, { now: NOW })).toBe(newQuestion.pendingUserInputAt);
    expect(effectiveSnoozed({ ...shell, pendingUserInputAt: "invalid" }, { now: NOW })).toBe(false);
  });

  it.each([false])(
    "snoozes existing source questions with blocking=%s and wakes for newer ones",
    (blocking) => {
      const shell: ThreadSnoozeShell = {
        ...makeShell({ snoozedUntil: FUTURE_WAKE }),
        source: {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("question"),
            kind: "user_input",
            blocking,
            createdAt: DateTime.makeUnsafe(SNOOZED_AT),
          },
        },
      };
      expect(canSnooze(shell, { now: NOW })).toBe(true);
      expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
      const newQuestion = {
        ...shell,
        source: {
          pendingRuntimeRequest: {
            ...shell.source!.pendingRuntimeRequest!,
            createdAt: DateTime.makeUnsafe("2026-04-10T10:00:00.000Z"),
          },
        },
      };
      expect(effectiveSnoozed(newQuestion, { now: NOW })).toBe(false);
      expect(threadWokeAt(newQuestion, { now: NOW })).toBe("2026-04-10T10:00:00.000Z");
      const approval = {
        ...shell,
        source: {
          pendingRuntimeRequest: {
            ...shell.source!.pendingRuntimeRequest!,
            kind: "command" as const,
          },
        },
      };
      expect(canSnooze(approval, { now: NOW })).toBe(false);
      expect(effectiveSnoozed(approval, { now: NOW })).toBe(false);
    },
  );

  it.each([
    {
      reason: "stale failure",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: undefined,
      wokeAt: null,
    },
    {
      reason: "fresh failure",
      completedAt: "2026-04-10T10:00:00.000Z",
      pending: undefined,
      wokeAt: "2026-04-10T10:00:00.000Z",
    },
    {
      reason: "existing owner question",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: undefined,
      ownerWaitStartedAt: SNOOZED_AT,
      wokeAt: null,
    },
    {
      reason: "fresh owner question",
      completedAt: "2026-04-10T08:00:00.000Z",
      pending: undefined,
      ownerWaitStartedAt: "2026-04-10T10:00:00.000Z",
      wokeAt: "2026-04-10T10:00:00.000Z",
    },
  ] as const)("uses the wake event time for $reason despite newer metadata", (row) => {
    const { completedAt, pending, wokeAt } = row;
    const shell: ThreadSnoozeShell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE }),
      ...("ownerWaitStartedAt" in row
        ? {
            source: {
              pendingRuntimeRequest: null,
              ownerWait: { question: "Which account?", startedAt: row.ownerWaitStartedAt },
            },
          }
        : {}),
      hasPendingApprovals: pending === "approval",
      hasPendingUserInput: pending === "user-input",
      runtime: { status: "failed", updatedAt: "2026-04-10T11:00:00.000Z" },
      latestRun: { status: "failed", requestedAt: "2026-04-10T07:00:00.000Z", completedAt },
    };
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(wokeAt === null);
    expect(threadWokeAt(shell, { now: NOW })).toBe(wokeAt);
  });

  it("wakes on inferred owner attention raised after the snooze, and stays snoozed on an older one", () => {
    const older: ThreadSnoozeShell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE }),
      standing: {
        state: "needs_you",
        reason: "inferred",
        inferredAt: SNOOZED_AT,
      },
    };
    expect(effectiveSnoozed(older, { now: NOW })).toBe(true);
    expect(threadWokeAt(older, { now: NOW })).toBe(null);

    const fresher: ThreadSnoozeShell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE }),
      standing: {
        state: "needs_you",
        reason: "inferred",
        inferredAt: "2026-04-10T10:15:00.000Z",
      },
    };
    expect(effectiveSnoozed(fresher, { now: NOW })).toBe(false);
    expect(threadWokeAt(fresher, { now: NOW })).toBe("2026-04-10T10:15:00.000Z");
  });

  it("stays snoozed when a run requested after the snooze completes", () => {
    const shell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE }),
      latestRun: {
        status: "completed",
        requestedAt: "2026-04-10T09:00:00.001Z",
        startedAt: "2026-04-10T09:15:00.000Z",
        completedAt: "2026-04-10T10:30:00.000Z",
      },
    };

    expect(effectiveSnoozed(shell, { now: NOW })).toBe(true);
    expect(threadWokeAt(shell, { now: NOW })).toBe(null);
  });
});

describe("hasUnseenRunFailure", () => {
  it("dates a failure by its run, falling back to the run's start when it never completed", () => {
    const run = {
      runId: RunId.make("run-failed"),
      status: "failed" as const,
      requestedAt: "2026-04-10T09:00:00.000Z",
      startedAt: "2026-04-10T09:01:00.000Z",
      completedAt: "2026-04-10T09:05:00.000Z",
      assistantMessageId: null,
    };
    const visitedAt = "2026-04-10T09:06:00.000Z";

    expect(hasUnseenRunFailure({ latestRun: run, lastVisitedAt: null })).toBe(true);
    expect(hasUnseenRunFailure({ latestRun: run, lastVisitedAt: visitedAt })).toBe(false);
    const failedAgain = { ...run, completedAt: "2026-04-10T09:10:00.000Z" };
    expect(hasUnseenRunFailure({ latestRun: failedAgain, lastVisitedAt: visitedAt })).toBe(true);

    const undated = { ...run, completedAt: null };
    expect(hasUnseenRunFailure({ latestRun: undated, lastVisitedAt: visitedAt })).toBe(false);
    expect(
      hasUnseenRunFailure({ latestRun: undated, lastVisitedAt: "2026-04-10T09:00:30.000Z" }),
    ).toBe(true);
  });
});

describe("threadRaisedHandWhileSnoozed with a wait standing", () => {
  const snoozed = makeShell({ snoozedUntil: FUTURE_WAKE });
  const flagged = (flaggedAt: string): ThreadSnoozeShell => ({
    ...snoozed,
    standing: {
      state: "needs_you",
      reason: "check_wait",
      waitReview: {
        waitId: "w",
        title: "Deploy",
        kind: "time",
        startedAt: SNOOZED_AT,
        flaggedAt,
        reason: "long_wait",
      },
    },
  });

  it("wakes for a wait flagged after the snooze, not before", () => {
    expect(threadRaisedHandWhileSnoozed(flagged("2026-04-10T10:00:00.000Z"))).toBe(true);
    expect(threadRaisedHandWhileSnoozed(flagged("2026-04-10T08:00:00.000Z"))).toBe(false);
  });

  it("wakes for a release approval and a blocked wait target", () => {
    for (const reason of ["release", "wait_target_blocked"] as const) {
      expect(
        threadRaisedHandWhileSnoozed({ ...snoozed, standing: { state: "needs_you", reason } }),
      ).toBe(true);
    }
    expect(
      threadRaisedHandWhileSnoozed({
        ...snoozed,
        standing: { state: "needs_you", reason: "wait_gave_up" },
        parkedWaitGaveUp: { at: "2026-04-10T10:00:00.000Z" } as never,
      }),
    ).toBe(true);
  });
});

describe("parked wait labels", () => {
  const wait = (target: unknown, landingStage?: string) =>
    ({
      id: "w",
      title: "pechhe/yardsmith",
      startedAt: "2026-04-10T11:00:00.000Z",
      target,
      ...(landingStage === undefined ? {} : { landingStage }),
    }) as never;

  it("shows time left for a time wait and elapsed time for an event wait", () => {
    const nowMs = Date.parse(NOW);
    expect(
      parkedWaitClockLabel([wait({ kind: "time", at: "2026-04-10T18:00:00.000Z" })], nowMs),
    ).toBe("in 6h");
    expect(parkedWaitClockLabel([wait({ kind: "landing" })], nowMs)).toBe("1h");
  });

  it("adds the landing stage to a landing subtitle", () => {
    expect(parkedWaitStageSubtitle([wait({ kind: "landing" }, "verifying")])).toBe(
      "pechhe/yardsmith · verifying",
    );
    expect(parkedWaitStageSubtitle([wait({ kind: "production" })])).toBe("pechhe/yardsmith");
  });
});

describe("canSnooze", () => {
  it("allows deferring user input while refusing approvals and subagent requests", () => {
    expect(
      canSnooze({ ...makeShell({ pending: "approval" }), latestUserMessageAt: null }, { now: NOW }),
    ).toBe(false);
    expect(
      canSnooze(
        { ...makeShell({ pending: "user-input" }), latestUserMessageAt: null },
        { now: NOW },
      ),
    ).toBe(true);
    expect(
      canSnooze(
        { ...makeShell({}), latestUserMessageAt: null, pendingSubagentRequest: "approval" },
        { now: NOW },
      ),
    ).toBe(false);
  });
});

describe("threadWokeAt", () => {
  it("reports the timer wake even after an already-requested run completes", () => {
    expect(threadWokeAt(makeShell({ snoozedUntil: PAST_WAKE }), { now: NOW })).toBe(PAST_WAKE);
    const shell = makeShell({
      snoozedUntil: PAST_WAKE,
      turnCompletedAt: "2026-04-10T09:30:00.000Z",
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(false);
    expect(threadWokeAt(shell, { now: NOW })).toBe(PAST_WAKE);
  });

  it.each([
    { reason: "failure", sessionStatus: "error" },
    { reason: "approval", sessionStatus: "ready", pending: "approval" },
    { reason: "user input", sessionStatus: "ready", pending: "user-input" },
  ] as const)("reports $reason activity instead of an already-requested completion", (activity) => {
    const shell = makeShell({
      ...activity,
      snoozedUntil: FUTURE_WAKE,
      turnCompletedAt: "2026-04-10T10:30:00.000Z",
    });
    expect(effectiveSnoozed(shell, { now: NOW })).toBe(false);
    expect(threadWokeAt(shell, { now: NOW })).toBe("2026-04-10T11:00:00.000Z");
  });
});

describe("resolveSnoozePresets", () => {
  const formatTime = (date: Date) =>
    `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  const menu = (now: Date, presets?: ReadonlyArray<SnoozePresetSetting>) =>
    resolveSnoozePresets(now, { formatTime, ...(presets ? { presets } : {}) })
      .filter((preset) => preset.id !== "indefinite")
      .map((preset) => `${preset.label} ${preset.whenLabel}`);

  it("lists custom presets soonest first and names the day when the label does not", () => {
    // Wednesday 20:00.
    expect(
      menu(localDate(2026, 4, 8, 20), [
        { kind: "at", day: "monday", time: "18:00" },
        { kind: "at", day: "tomorrow", time: "21:00" },
        { kind: "after", minutes: 360 },
        { kind: "after", minutes: 180 },
      ]),
    ).toEqual(["In 3 hours 23:00", "In 6 hours Thu 2:00", "Tomorrow 21:00", "Next week Mon 18:00"]);
  });

  it("drops a today preset once its time passes and moves a weekday on that day to next week", () => {
    // Monday 18:30.
    const now = localDate(2026, 4, 13, 18, 30);
    const presets = resolveSnoozePresets(now, {
      presets: [
        { kind: "at", day: "today", time: "18:00" },
        { kind: "at", day: "monday", time: "09:00" },
      ],
    });
    expect(presets.map((preset) => preset.id)).toEqual(["at:monday:09:00", "indefinite"]);
    expect(new Date(presets[0]!.snoozedUntil)).toEqual(localDate(2026, 4, 20, 9));
  });
});

it("dismisses a wake at its timestamp without hiding a later wake", () => {
  const firstWake = "2026-04-10T10:00:00.000Z";
  const state = {
    wokeAt: firstWake,
    settled: false,
    lastVisitedAt: null,
    latestRunCompletedAt: null,
  };
  expect(isThreadWokeUnseen(state)).toBe(true);
  expect(isThreadWokeUnseen({ ...state, lastVisitedAt: firstWake })).toBe(false);
  expect(isThreadWokeUnseen({ ...state, lastVisitedAt: firstWake, wokeAt: NOW })).toBe(true);
});

describe("parked waits", () => {
  const STARTED = "2026-04-10T10:00:00.000Z";
  const GIVES_UP = "2026-04-11T10:00:00.000Z";
  const production = {
    id: "w1",
    title: "YS-1256",
    startedAt: STARTED,
    target: { kind: "production", commitId: "c8556cc" },
    expectedAt: "2026-04-10T22:00:00.000Z",
    givesUpAt: GIVES_UP,
  } as unknown as OrchestrationV2ParkedWait;
  const timeWait = {
    id: "w2",
    title: "check search latency",
    startedAt: STARTED,
    target: { kind: "time", at: "2026-04-11T06:00:00.000Z" },
  } as unknown as OrchestrationV2ParkedWait;
  const parkedShell = (input: {
    readonly lastVisitedAt?: string | null;
    readonly turnCompletedAt?: string | null;
    readonly waits?: ReadonlyArray<OrchestrationV2ParkedWait>;
    readonly sessionStatus?: "running" | "ready";
  }): ThreadSnoozeShell => ({
    ...makeShell({
      turnCompletedAt: input.turnCompletedAt ?? STARTED,
      ...(input.sessionStatus === undefined ? {} : { sessionStatus: input.sessionStatus }),
    }),
    parkedWaits: input.waits ?? [production],
    lastVisitedAt: input.lastVisitedAt ?? null,
  });

  it("never snoozes a wait merely because the thread was seen", () => {
    const seen = parkedShell({ lastVisitedAt: "2026-04-10T10:05:00.000Z" });
    expect(effectiveSnoozed(seen, { now: NOW })).toBe(false);
    expect(effectiveSnoozed({ ...seen, snoozedUntil: FUTURE_WAKE }, { now: NOW })).toBe(true);
  });

  it("names what it wakes on and how long is left", () => {
    expect(parkedWaitWakesOn(production, Date.parse(NOW))).toBe(
      "Wakes when YS-1256 reaches Production",
    );
    expect(parkedWaitTimeLeft([production], Date.parse(NOW))).toBe("gives up in 22h");
    expect(parkedWaitTimeLeft([timeWait], Date.parse(NOW))).toBe("in 18h");
    expect(parkedWaitTimeLeft([production, timeWait], Date.parse(NOW))).toBe("in 18h");
    expect(snoozeShelfEndsAt({ ...makeShell({}), parkedWaits: [production, timeWait] })).toBe(
      "2026-04-11T06:00:00.000Z",
    );
    expect(parkedWaitFacts(production, Date.parse(NOW))).toEqual([
      "Waiting 2h",
      "expected within 12 hours",
      expect.stringMatching(/^gives up /),
    ]);
  });
});

describe("planThreadUndo snooze restoration", () => {
  it("unsnoozes instead of restoring snooze when a snoozed thread woke early on a question or failure", () => {
    const newQuestion = makeShell({
      snoozedUntil: FUTURE_WAKE,
      snoozedAt: SNOOZED_AT,
      pending: "user-input",
      pendingUserInputAt: "2026-04-10T10:00:00.000Z",
    });
    expect(planThreadUndo("snooze", newQuestion, { now: NOW })).toEqual([{ action: "unsnooze" }]);
    expect(planThreadUndo("unpin", newQuestion, { now: NOW })).toEqual([
      { action: "pin", orderKey: null },
    ]);

    const sourceQuestion: ThreadSnoozeShell = {
      ...makeShell({ snoozedUntil: FUTURE_WAKE, snoozedAt: SNOOZED_AT }),
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("question"),
          kind: "user_input",
          blocking: false,
          createdAt: DateTime.makeUnsafe("2026-04-10T10:00:00.000Z"),
        },
      },
    };
    expect(planThreadUndo("snooze", sourceQuestion, { now: NOW })).toEqual([
      { action: "unsnooze" },
    ]);

    const failedRun = makeShell({
      snoozedUntil: FUTURE_WAKE,
      snoozedAt: SNOOZED_AT,
      sessionStatus: "error",
    });
    expect(planThreadUndo("snooze", failedRun, { now: NOW })).toEqual([{ action: "unsnooze" }]);

    const snoozedExistingQuestion = makeShell({
      snoozedUntil: FUTURE_WAKE,
      snoozedAt: SNOOZED_AT,
      pending: "user-input",
      pendingUserInputAt: SNOOZED_AT,
    });
    expect(planThreadUndo("snooze", snoozedExistingQuestion, { now: NOW })).toEqual([
      { action: "snooze", snoozedUntil: FUTURE_WAKE },
    ]);

    const expired = makeShell({ snoozedUntil: PAST_WAKE, snoozedAt: SNOOZED_AT });
    expect(planThreadUndo("snooze", expired, { now: NOW })).toEqual([{ action: "unsnooze" }]);
  });

  it("restores a pinned thread's active order before its pin when undoing settle", () => {
    const pinned = {
      pinnedAt: SNOOZED_AT,
      pinOrderKey: "p1",
      activeOrderKey: "a1",
      unsettledAt: null,
    };
    // The server rejects active reorders on pinned threads, so the order must precede the pin.
    expect(planThreadUndo("settle", pinned, { now: NOW })).toEqual([
      { action: "unsettle", restoreUnsettledAt: null },
      { action: "reorderActive", orderKey: "a1" },
      { action: "pin", orderKey: "p1" },
    ]);
  });

  it("detects expired snooze restore rejections from server errors or elapsed deadlines", () => {
    expect(
      isExpiredSnoozeRestoreFailure(
        new Error("Thread t-1 snooze wake time 2099-01-01T00:00:00.000Z is not in the future."),
        "2099-01-01T00:00:00.000Z",
      ),
    ).toBe(true);
    expect(
      isExpiredSnoozeRestoreFailure(new Error("Network error"), "2099-01-01T00:00:00.000Z"),
    ).toBe(false);
    expect(isExpiredSnoozeRestoreFailure(new Error("Network error"), PAST_WAKE)).toBe(true);
  });
});
