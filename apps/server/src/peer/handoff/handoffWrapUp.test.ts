import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import {
  carryOnMessage,
  WRAP_UP_BOUND,
  workingTasks,
  wrapUpOverdue,
  wrapUpRequest,
} from "./handoffWrapUp.ts";

type Task = Parameters<typeof workingTasks>[0][number];

const task = (id: string, overrides: Partial<Task> = {}): Task => ({
  id: NodeId.make(id),
  origin: "app_owned",
  status: "running",
  childThreadId: ThreadId.make(`thread:${id}`),
  ...overrides,
});

describe("workingTasks", () => {
  it("asks only the app's own delegated tasks still at work, here or on a linked machine", () => {
    const remote = task("remote", {
      childThreadId: null,
      remoteChild: {
        environmentId: EnvironmentId.make("environment-box"),
        threadId: ThreadId.make("thread:on-box"),
        label: "Box",
      },
    });
    const tasks = [
      task("running"),
      task("pending", { status: "pending" }),
      task("waiting", { status: "waiting" }),
      remote,
      task("done", { status: "completed" }),
      task("failed", { status: "failed" }),
      task("stopped", { status: "interrupted" }),
      task("cancelled", { status: "cancelled" }),
      task("idle", { status: "idle" }),
      // A provider's own subagent runs inside the turn: the turn ending ends it.
      task("native", { origin: "provider_native" }),
      // No thread to tell, here or there.
      task("unlaunched", { childThreadId: null }),
    ];
    expect(workingTasks(tasks).map((each) => each.id)).toEqual([
      "running",
      "pending",
      "waiting",
      "remote",
    ]);
  });
});

describe("wrapUpRequest", () => {
  it("names where the thread is going and asks for a handoff the agent there can act on", () => {
    const request = wrapUpRequest("Box");
    expect(request).toContain("is moving to Box");
    expect(request).toContain("Wrap up now");
    expect(request).toContain("end your turn with a handoff");
  });
});

describe("carryOnMessage", () => {
  it("tells a task the move is off and to carry on", () => {
    expect(carryOnMessage).toContain("The move is off");
    expect(carryOnMessage).toContain("Carry on with your task");
  });
});

describe("wrapUpOverdue", () => {
  const requestedAt = "2026-12-01T10:00:00.000Z";
  const wrapUp = { requestedAt, taskIds: [NodeId.make("task")] };
  const after = (duration: Duration.Duration) =>
    DateTime.addDuration(DateTime.makeUnsafe(requestedAt), duration);

  it("waits ten minutes for handoffs by default", () => {
    expect(Duration.toMillis(WRAP_UP_BOUND)).toBe(10 * 60 * 1000);
    expect(wrapUpOverdue(wrapUp, after(Duration.seconds(599)))).toBe(false);
    expect(wrapUpOverdue(wrapUp, after(Duration.minutes(10)))).toBe(true);
  });

  it("honours a shorter bound, and a zero bound is over at once", () => {
    expect(wrapUpOverdue(wrapUp, after(Duration.minutes(1)), Duration.seconds(30))).toBe(true);
    expect(wrapUpOverdue(wrapUp, after(Duration.seconds(10)), Duration.seconds(30))).toBe(false);
    expect(wrapUpOverdue(wrapUp, DateTime.makeUnsafe(requestedAt), Duration.zero)).toBe(true);
  });
});
