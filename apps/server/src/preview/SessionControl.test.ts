import { describe, expect, it } from "vite-plus/test";

import {
  BrowserControlInterrupted,
  BrowserTaskLeaseHeld,
  SessionControl,
} from "./SessionControl.ts";

describe("SessionControl task lease", () => {
  it("reserves at once, then waits for running work to drain before the holder acts", async () => {
    const control = new SessionControl("agent");
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const started = Promise.withResolvers<void>();
    const running = control.agent("agent", async () => {
      started.resolve();
      await finish.promise;
      events.push("running done");
    });
    await started.promise;
    const acquired = control.acquireTaskLease("agent", "lease").then(() => {
      events.push("acquired");
    });
    await expect(control.agent("agent", async () => "late")).rejects.toThrow(BrowserTaskLeaseHeld);
    finish.resolve();
    await Promise.all([running, acquired]);
    expect(events).toEqual(["running done", "acquired"]);
  });

  it("waits for a snapshot already running, since it regenerates refs, and refuses a new one", async () => {
    const control = new SessionControl("agent");
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.observe(async () => {
      await finish.promise;
      events.push("snapshot done");
    });
    const acquired = control.acquireTaskLease("agent", "lease").then(() => {
      events.push("acquired");
    });
    expect(() => control.observe(async () => "late")).toThrow(BrowserTaskLeaseHeld);
    await Promise.resolve();
    expect(events).toEqual([]);
    finish.resolve();
    await Promise.all([running, acquired]);
    expect(events).toEqual(["snapshot done", "acquired"]);
  });

  it("does not let a failed snapshot hold the lease back", async () => {
    const control = new SessionControl("agent");
    const failed = control.observe(() => Promise.reject(new Error("page changed")));
    await expect(failed).rejects.toThrow("page changed");
    await expect(control.acquireTaskLease("agent", "lease")).resolves.toBeUndefined();
  });

  it("refuses everyone but the holder, including observers and a human taking control", async () => {
    const control = new SessionControl("agent");
    await control.acquireTaskLease("agent", "lease");
    await expect(control.agent("agent", async () => "other")).rejects.toThrow(BrowserTaskLeaseHeld);
    await expect(control.agent("agent", async () => "wrong", undefined, "stale")).rejects.toThrow(
      BrowserTaskLeaseHeld,
    );
    expect(() => control.observe(async () => "read")).toThrow(BrowserTaskLeaseHeld);
    await expect(control.take("viewer")).rejects.toThrow(BrowserTaskLeaseHeld);
    await expect(control.agent("agent", async () => "mine", undefined, "lease")).resolves.toBe(
      "mine",
    );
  });

  it("refuses a second lease, another agent's lease and a tab a human holds", async () => {
    const control = new SessionControl("agent");
    await expect(control.acquireTaskLease("someone-else", "lease")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await control.acquireTaskLease("agent", "lease");
    await expect(control.acquireTaskLease("agent", "second")).rejects.toThrow(BrowserTaskLeaseHeld);
    control.abandonTaskLease("lease");
    await control.take("viewer");
    await expect(control.acquireTaskLease("agent", "third")).rejects.toThrow(
      BrowserControlInterrupted,
    );
  });

  it("releases only after dispatched work quiesces, and can demand inspection first", async () => {
    const control = new SessionControl("agent");
    await control.acquireTaskLease("agent", "lease");
    const finish = Promise.withResolvers<void>();
    const dispatched = control.agent("agent", () => finish.promise, undefined, "lease");
    let released = false;
    const release = control.releaseTaskLease("lease", { inspectFirst: true }).then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);
    await expect(control.agent("agent", async () => "other")).rejects.toThrow(BrowserTaskLeaseHeld);
    finish.resolve();
    await Promise.all([dispatched, release]);
    expect(control.inspectionRequired).toBe(true);
    await expect(control.agent("agent", async () => "next")).resolves.toBe("next");
    control.markInspected();
    expect(control.inspectionRequired).toBe(false);
  });

  it("does not let a released lease's token keep acting", async () => {
    const control = new SessionControl("agent");
    await control.acquireTaskLease("agent", "lease");
    await control.releaseTaskLease("lease", { inspectFirst: false });
    await control.acquireTaskLease("agent", "next");
    await expect(control.agent("agent", async () => "old", undefined, "lease")).rejects.toThrow(
      BrowserTaskLeaseHeld,
    );
  });
});

describe("SessionControl", () => {
  it.each(["human", "system", "modifiers"] as const)(
    "does not merge waiting hover work across a %s action",
    async (barrier) => {
      const control = new SessionControl("agent");
      await control.take("viewer");
      const finish = Promise.withResolvers<void>();
      const events: string[] = [];
      const running = control.human("viewer", () => finish.promise);
      const before = control.humanLatest("viewer", "hover:0", undefined, async () => {
        events.push("before");
      });
      const recordBarrier = async () => {
        events.push("barrier");
      };
      const between =
        barrier === "modifiers"
          ? control.humanLatest("viewer", "hover:2", undefined, recordBarrier)
          : barrier === "system"
            ? control.system(recordBarrier)
            : control.human("viewer", recordBarrier);
      const after = control.humanLatest("viewer", "hover:0", undefined, async () => {
        events.push("after");
      });
      finish.resolve();
      await Promise.all([running, before, between, after]);
      expect(events).toEqual(["before", "barrier", "after"]);
    },
  );

  it("returns an action result before tracked navigation but drains it before already queued actions", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    const events: string[] = [];
    const navigation = control.agent("agent", async () => {
      control.track(committed.promise.then(() => events.push("navigation committed")));
      return "started";
    });
    const next = control.agent("agent", async () => events.push("next action"));
    await expect(navigation).resolves.toBe("started");
    expect(events).toEqual([]);
    committed.resolve();
    await next;
    expect(events).toEqual(["navigation committed", "next action"]);
  });

  it("handles tracked navigation failures without poisoning the next action", async () => {
    const control = new SessionControl("agent");
    const committed = Promise.withResolvers<void>();
    await control.agent("agent", async () => control.track(committed.promise));
    committed.reject(new Error("navigation failed"));
    await expect(control.agent("agent", async () => "resumed")).resolves.toBe("resumed");
  });

  it("only lets the assigned agent act and restores that agent after human control", async () => {
    const control = new SessionControl("agent-a");
    await expect(control.agent("agent-b", async () => "wrong agent")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.agent("agent-a", async () => "first")).resolves.toBe("first");
    await control.take("viewer-a");
    await expect(control.agent("agent-a", async () => "racing")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.human("viewer-a", async () => "typed")).resolves.toBe("typed");
    await control.release("viewer-a");
    await expect(control.agent("agent-a", async () => "resumed")).resolves.toBe("resumed");
    await expect(control.agent("agent-b", async () => "wrong agent")).rejects.toThrow(
      BrowserControlInterrupted,
    );
  });

  it("drains running work before takeover and cancels previously queued agent actions", async () => {
    const control = new SessionControl("agent");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.agent("agent", async () => {
      events.push("agent started");
      started.resolve();
      await finish.promise;
      events.push("agent finished");
    });
    await started.promise;
    const queued = expect(
      control.agent("agent", async () => events.push("stale agent action")),
    ).rejects.toThrow(BrowserControlInterrupted);
    const takeover = control.take("viewer");
    const typing = control.human("viewer", async () => events.push("human typed"));
    await expect(control.agent("agent", async () => "late action")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    expect(events).toEqual(["agent started"]);
    finish.resolve();
    await Promise.all([running, queued, takeover, typing]);
    expect(events).toEqual(["agent started", "agent finished", "human typed"]);
  });

  it("does not let a second viewer steal, type, release, or disconnect the owner", async () => {
    const control = new SessionControl("agent");
    const takeover = control.take("viewer-a");
    await expect(control.take("viewer-b")).rejects.toThrow("Another viewer");
    await takeover;
    await expect(control.human("viewer-b", async () => "wrong viewer")).rejects.toThrow(
      BrowserControlInterrupted,
    );
    await expect(control.release("viewer-b")).rejects.toThrow("Only the controlling viewer");
    await control.disconnect("viewer-b");
    expect(control.controller).toBe("viewer-a");
    await expect(control.human("viewer-a", async () => "still controlled")).resolves.toBe(
      "still controlled",
    );
  });

  it("invalidates queued human actions and refs when a viewer disconnects", async () => {
    let invalidations = 0;
    const control = new SessionControl("agent", () => invalidations++);
    await control.take("viewer");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const running = control.human("viewer", async () => {
      started.resolve();
      await finish.promise;
      events.push("human finished");
    });
    await started.promise;
    const queued = expect(
      control.human("viewer", async () => events.push("stale human action")),
    ).rejects.toThrow(BrowserControlInterrupted);
    const disconnected = control.disconnect("viewer");
    const resumed = control.agent("agent", async () => events.push("agent resumed"));
    expect(control.generation).toBe(2);
    expect(invalidations).toBe(2);
    finish.resolve();
    await Promise.all([running, queued, disconnected, resumed]);
    expect(events).toEqual(["human finished", "agent resumed"]);
  });
});
