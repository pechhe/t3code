import type { OrchestrationV2ThreadAutonomousRun } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { persistentStatus, threadOwnsItsWork } from "./threadPersistent.logic";

type Shell = Parameters<typeof persistentStatus>[0];

const idle: Shell = {
  persistent: true,
  runtime: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingReleaseApprovals: [],
  arcRun: null,
  autonomousRun: null,
};

const running = {
  status: "running",
  activeRunId: null,
  providerInstanceId: "codex",
  providerName: null,
  lastError: null,
  updatedAt: "2026-05-01T10:00:00.000Z",
} as unknown as NonNullable<Shell["runtime"]>;

const run = (state: OrchestrationV2ThreadAutonomousRun["state"]) =>
  ({
    kind: "task",
    state,
    startedAt: "2026-05-01T09:00:00.000Z",
    progressAt: "2026-05-01T09:00:00.000Z",
    ceilingSince: "2026-05-01T09:00:00.000Z",
  }) satisfies OrchestrationV2ThreadAutonomousRun;

describe("persistentStatus", () => {
  it("is off unless the thread itself is Persistent, whatever it is doing", () => {
    expect(persistentStatus({ ...idle, persistent: false, runtime: running })).toBe("off");
    // An older server omits the flag.
    const { persistent: _omitted, ...olderServer } = idle;
    expect(persistentStatus({ ...olderServer, standing: { state: "working" } })).toBe("off");
  });

  it("is held by a paused bounded run or anything waiting on the owner, even mid-turn", () => {
    expect(persistentStatus({ ...idle, autonomousRun: run("paused") })).toBe("held");
    expect(persistentStatus({ ...idle, autonomousRun: run("attention") })).toBe("held");
    expect(persistentStatus({ ...idle, runtime: running, hasPendingApprovals: true })).toBe("held");
    expect(persistentStatus({ ...idle, hasPendingUserInput: true })).toBe("held");
    expect(
      persistentStatus({ ...idle, standing: { state: "needs_you", reason: "question" } }),
    ).toBe("held");
    expect(persistentStatus({ ...idle, standing: { state: "stalled" } })).toBe("held");
  });

  it("works while a turn runs and otherwise rests", () => {
    expect(persistentStatus({ ...idle, standing: { state: "working" } })).toBe("working");
    // Servers that predate standing: the runtime says whether a turn runs.
    expect(persistentStatus({ ...idle, runtime: running })).toBe("working");
    expect(persistentStatus({ ...idle, autonomousRun: run("active"), runtime: running })).toBe(
      "working",
    );
    expect(persistentStatus({ ...idle, standing: { state: "waiting" } })).toBe("resting");
    expect(persistentStatus({ ...idle, standing: { state: "finished" }, runtime: running })).toBe(
      "resting",
    );
    expect(persistentStatus(idle)).toBe("resting");
  });
});

describe("threadOwnsItsWork", () => {
  type Thread = Parameters<typeof threadOwnsItsWork>[0];
  const ROOT = "root" as Thread["lineage"]["rootThreadId"];
  const topLevel: Thread = {
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ROOT },
    isDelegatedTask: false,
    delegatedFrom: null,
    handoff: null,
  };
  const child = (lineage: Partial<Thread["lineage"]>): Thread => ({
    ...topLevel,
    lineage: { ...topLevel.lineage, parentThreadId: ROOT, ...lineage },
  });
  const handoff = (state: "pending" | "departing" | "departed" | "failed") =>
    ({ state }) as NonNullable<Thread["handoff"]>;

  it("lets a top-level thread and an independent listed fork own their work", () => {
    expect(threadOwnsItsWork(topLevel)).toBe(true);
    expect(threadOwnsItsWork(child({ relationshipToParent: "fork" }))).toBe(true);
  });

  it("keeps children out: subagents, side chats, workflow steps and delegated tasks", () => {
    expect(threadOwnsItsWork(child({ relationshipToParent: "subagent" }))).toBe(false);
    expect(threadOwnsItsWork(child({ relationshipToParent: "fork", sideChat: true }))).toBe(false);
    expect(threadOwnsItsWork(child({ workflowStep: true }))).toBe(false);
    expect(threadOwnsItsWork({ ...topLevel, isDelegatedTask: true })).toBe(false);
    // A task another environment delegated here answers to that environment's thread.
    expect(
      threadOwnsItsWork({
        ...topLevel,
        delegatedFrom: { environmentId: "remote" } as NonNullable<Thread["delegatedFrom"]>,
      }),
    ).toBe(false);
  });

  it("keeps a thread out while it moves or after it moved, but not after a failed move", () => {
    for (const state of ["pending", "departing", "departed"] as const) {
      expect(threadOwnsItsWork({ ...topLevel, handoff: handoff(state) })).toBe(false);
    }
    expect(threadOwnsItsWork({ ...topLevel, handoff: handoff("failed") })).toBe(true);
  });
});
