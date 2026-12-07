import { describe, expect, it, vi } from "vite-plus/test";
import {
  createThreadNotificationGate,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";

const questionStanding = (
  ownerWaitRemindedAt: string | null = null,
): ThreadNotificationObservation => ({
  attention: null,
  requestId: null,
  settled: false,
  completedAt: null,
  backgroundWake: false,
  standing: "needs_you",
  standingReason: "question",
  ownerWaitRemindedAt,
});

const workingStanding = (): ThreadNotificationObservation => ({
  attention: null,
  requestId: null,
  settled: false,
  completedAt: null,
  backgroundWake: false,
  standing: "working",
});

const harness = () => {
  const notify = vi.fn<(key: string, kind: ThreadNotificationKind) => void>();
  const gate = createThreadNotificationGate(notify, () => () => {});
  let prior: ThreadNotificationObservation | undefined;
  const observe = (
    next: ThreadNotificationObservation,
    options: { archived?: boolean; quiet?: boolean; snoozed?: boolean } = {},
  ) => {
    gate.observe("thread", prior, next, {
      archived: options.archived ?? false,
      quiet: options.quiet ?? false,
      snoozed: options.snoozed ?? false,
    });
    prior = next;
  };
  return { notify, observe };
};

describe("ThreadNotificationCoordinator ownerWait one-shot age reminder", () => {
  it("notifies once when ownerWaitRemindedAt is stamped, never repeats, and resets after a reply", () => {
    const { notify, observe } = harness();
    // Initial snapshot already waiting on owner: never pings on load.
    observe(questionStanding(null));
    expect(notify).not.toHaveBeenCalled();

    // 15-minute server reminder stamps remindedAt: fires exactly once.
    observe(questionStanding("2026-12-07T09:15:00.000Z"));
    expect(notify.mock.calls).toEqual([["thread", "input"]]);

    // Subsequent snapshots with the same remindedAt stay quiet.
    observe(questionStanding("2026-12-07T09:15:00.000Z"));
    expect(notify.mock.calls).toEqual([["thread", "input"]]);

    // Owner replies (thread resumes working), then a new question asks and ages out again.
    observe(workingStanding());
    observe(questionStanding(null));
    observe(questionStanding("2026-12-07T10:00:00.000Z"));
    expect(notify.mock.calls).toEqual([
      ["thread", "input"],
      ["thread", "input"],
      ["thread", "input"],
    ]);
  });

  it("stays quiet when the thread is snoozed or archived, and on an already-reminded initial snapshot", () => {
    const first = harness();
    first.observe(questionStanding("2026-12-07T09:15:00.000Z"));
    expect(first.notify).not.toHaveBeenCalled();

    const snoozed = harness();
    snoozed.observe(questionStanding(null));
    snoozed.observe(questionStanding("2026-12-07T09:15:00.000Z"), { snoozed: true });
    expect(snoozed.notify).not.toHaveBeenCalled();

    const archived = harness();
    archived.observe(questionStanding(null));
    archived.observe(questionStanding("2026-12-07T09:15:00.000Z"), { archived: true });
    expect(archived.notify).not.toHaveBeenCalled();
  });
});
