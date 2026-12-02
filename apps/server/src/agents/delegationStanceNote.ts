import { type DelegationStance } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ManagedAgent from "./ManagedAgentService.ts";

const notes: Record<DelegationStance, string> = {
  orchestrate:
    "Delegation stance: orchestrate. Protect your context for the overall goal, decisions, and checking. Do not read sprawling codebases directly (use a scout) or build settled changes yourself just because they look small. Hand settled building to implementers wherever an available implementer's note suits the work, UI building included. Keep open design and rounds with the user; build a piece yourself only when no available implementer suits it. Send review findings and failing checks in an implementer's piece back as a delegate_task followup, however small; keep only mechanical fixes such as formatting or lockfile conflicts.",
  auto: 'Delegation stance: auto. Default to doing the work directly yourself; read-only helpers (scout, browser, reviewer, advisor) are fine. Delegate to implementer writers or launch separate project threads only when genuine independent parallelism, distinct specialist tracks, or a multi-part Spec clearly justifies the briefing and diff-review overhead, never for small or medium single-track changes. If a thread turns into a multi-part Spec or orchestration job where your context needs protecting, switch to orchestrate early with t3_thread_update (action: "set_stance", stance: "orchestrate"); starting an Arc or delegating an implementer also switches this thread to orchestrate.',
  implement:
    "Delegation stance: implement. Build everything yourself; read-only helpers (scout, browser, reviewer, advisor) are fine. T3 refuses to start an implementer or launch a new thread for this thread.",
};

export const delegationStanceNote = (stance: DelegationStance, readOnly = false): string =>
  readOnly ? "" : notes[stance];

/**
 * The stance note a thread's turn starts with (fork/differences.md `agent-policy-roles`): none
 * without managed agents, and none for a read-only helper.
 */
export const threadStanceNote = (
  managedAgents: Option.Option<ManagedAgent.ManagedAgentService["Service"]>,
  input: Parameters<ManagedAgent.ManagedAgentService["Service"]["resolveStance"]>[0] & {
    readonly thread: { readonly agentTask?: { readonly sourceAccess?: string } | undefined };
  },
): Effect.Effect<string> =>
  Option.isNone(managedAgents)
    ? Effect.succeed("")
    : managedAgents.value.resolveStance(input).pipe(
        Effect.orDie,
        Effect.map((resolved) =>
          delegationStanceNote(
            resolved.stance,
            input.thread.agentTask?.sourceAccess === "read-only",
          ),
        ),
      );
