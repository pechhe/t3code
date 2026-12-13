import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2Command,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import {
  activeRunOf,
  arcRunHasNextTrigger,
  hasCheckpointMarker,
  hasDoneStatusMarker,
  hasOwnerHoldMarker,
  isPersistentThread,
  latestArcRunTurn,
  persistentEligible,
} from "./arcRun.ts";
import {
  isServerContinuationRun,
  MAX_CONTINUATION_CHAIN,
  unattendedContinuationChainLength,
  UNATTENDED_CONTINUATION_MESSAGE_PREFIX,
} from "./serverContinuation.ts";

type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

/** Admission is stamped once, not inferred later from wall clocks or a replayed completion. */
export function admission(
  { thread, runs }: { thread: OrchestrationV2AppThread; runs: readonly OrchestrationV2Run[] },
  command: Dispatch,
) {
  if (
    thread.persistent !== true ||
    thread.persistentActivation === undefined ||
    !persistentEligible(thread) ||
    activeRunOf(thread) !== undefined ||
    isNativeMaintenanceCommand(command) ||
    command.idleCompaction !== undefined
  )
    return {};
  const sourceId =
    command.restartContinuationOfRunId ??
    command.usageLimitContinuationOfRunId ??
    command.steerFollowUpOfRunId;
  if (
    sourceId !== undefined &&
    runs.find((run) => run.id === sourceId)?.persistentActivation !== thread.persistentActivation
  )
    return {};
  return { persistentActivation: thread.persistentActivation };
}

export function revokedContinuation(
  { thread, runs }: { thread: OrchestrationV2AppThread; runs: readonly OrchestrationV2Run[] },
  source: OrchestrationV2Run,
) {
  if (
    thread.persistent === true &&
    source.persistentActivation !== undefined &&
    source.persistentActivation === thread.persistentActivation &&
    persistentEligible(thread) &&
    activeRunOf(thread) === undefined
  )
    return false;
  // A restart retry of a mode wake still belongs to that activation. Independent user turns
  // keep their own restart policy, including when the owner turned Persistent off mid-turn.
  let run: OrchestrationV2Run | undefined = source;
  for (let remaining = runs.length; run !== undefined && remaining >= 0; remaining--) {
    if (run.userMessageId?.startsWith(UNATTENDED_CONTINUATION_MESSAGE_PREFIX)) return true;
    const previous: OrchestrationV2Run["id"] | undefined =
      run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
    if (previous === undefined) break;
    run = runs.find((candidate) => candidate.id === previous);
  }
  return false;
}

/** Recheck under the dispatch lock: a Stop, new message or objective can beat a completion event. */
export const persistentRecoverySource = Effect.fn("Persistent.recoverySource")(function* (
  projections: ProjectionStoreV2Shape,
  threadId: ThreadId,
  expected?: string,
) {
  const records = yield* projections.getThreadRecords(
    threadId,
    ["runs", "subagents", "runtimeRequests", "providerThreads", "turnItems"],
    {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent", "secret_request"],
      turnItemStatuses: ["pending", "running", "waiting"],
    },
  );
  const { thread, runs } = records;
  const source = latestArcRunTurn(runs);
  if (
    source?.status !== "completed" ||
    (expected !== undefined && expected !== source.id) ||
    !isPersistentThread(thread, yield* DateTime.now) ||
    source.persistentActivation === undefined ||
    source.persistentActivation !== thread.persistentActivation ||
    thread.inferredOwnerAttention?.runId === source.id ||
    records.runtimeRequests.some((request) => request.status === "pending") ||
    records.turnItems.some(
      (item) => item.type === "secret_request" && item.secretStatus === "pending",
    ) ||
    arcRunHasNextTrigger(records) ||
    runs.some(
      (run) => run.userMessageId === `${UNATTENDED_CONTINUATION_MESSAGE_PREFIX}${source.id}`,
    ) ||
    unattendedContinuationChainLength(runs, source) >= MAX_CONTINUATION_CHAIN
  )
    return;
  const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
    messageRoles: ["assistant"],
    messageRunIds: [source.id],
  });
  if (messages.some(({ text }) => hasDoneStatusMarker(text) || hasOwnerHoldMarker(text))) return;
  // A final text-only reply can precede inferred owner attention. Don't nudge it just
  // because the model omitted a status line. A repeated wake still needs actual work.
  const reply = messages.findLast((message) => message.text.trim() !== "");
  const plainReply = reply !== undefined && !reply.streaming && !hasCheckpointMarker(reply.text);
  if (plainReply || isServerContinuationRun(source)) {
    const { nodes } = yield* projections.getThreadRecords(threadId, ["nodes"], {
      nodeRunId: source.id,
    });
    if (
      !nodes.some(
        (node) =>
          node.runId === source.id && (node.kind === "tool_call" || node.kind === "subagent"),
      )
    )
      return;
  }
  if ((yield* projections.getManagedChildContinuations(threadId)).length > 0) return;
  return source;
});

export function isStaleWake(projections: ProjectionStoreV2Shape, command: Dispatch) {
  if (!command.messageId.startsWith(UNATTENDED_CONTINUATION_MESSAGE_PREFIX))
    return Effect.succeed(false);
  return persistentRecoverySource(
    projections,
    command.threadId,
    command.messageId.slice(UNATTENDED_CONTINUATION_MESSAGE_PREFIX.length),
  ).pipe(Effect.map((source) => source === undefined));
}
