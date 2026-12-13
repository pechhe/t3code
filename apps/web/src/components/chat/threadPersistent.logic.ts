import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { isListedThreadLineage } from "@t3tools/contracts";

/**
 * A thread that answers for its own work, as the server's `persistentEligible` decides: a listed
 * thread (not a side chat, workflow step or subagent, though an independent fork is), not a
 * delegated or managed task, and not moved or moving to another machine.
 */
export function threadOwnsItsWork(
  thread: Pick<EnvironmentThreadShell, "lineage" | "isDelegatedTask" | "delegatedFrom" | "handoff">,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.isDelegatedTask !== true &&
    thread.delegatedFrom == null &&
    (thread.handoff == null || thread.handoff.state === "failed")
  );
}

/** What a thread's ∞ Persistent mode is doing now, as the composer shows it. */
export type PersistentStatus = "off" | "working" | "held" | "resting";

/**
 * Off unless the thread itself is Persistent. A paused bounded run or anything waiting on the
 * owner holds it, since neither its run nor Persistent continues past that; it works while a turn
 * runs, and otherwise rests without model calls.
 */
export function persistentStatus(
  shell: Pick<
    EnvironmentThreadShell,
    | "persistent"
    | "standing"
    | "runtime"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingReleaseApprovals"
    | "arcRun"
    | "autonomousRun"
  >,
): PersistentStatus {
  if (shell.persistent !== true) return "off";
  const run = shell.arcRun ?? shell.autonomousRun ?? null;
  const standing = shell.standing?.state;
  if (
    (run !== null && run.state !== "active") ||
    standing === "needs_you" ||
    standing === "stalled" ||
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingReleaseApprovals?.length ?? 0) > 0
  ) {
    return "held";
  }
  if (standing === "working" || (standing === undefined && threadRuntimeIsActive(shell.runtime))) {
    return "working";
  }
  return "resting";
}
