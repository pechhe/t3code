import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import { isActiveRun } from "./CommandPolicy.ts";
import { isEligibleForInferredOwnerAttention } from "./inferredOwnerAttention.ts";
import { isCompletionStall } from "./stalledChildren.ts";
import {
  OrchestratorProjectionError,
  type OrchestrationDispatchDeps,
} from "./OrchestrationDispatchSupport.ts";

export function withoutThreadAttention(
  thread: OrchestrationV2AppThread,
  acknowledgement?: "reply" | "settle",
  message?: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
) {
  // A child result resumes work, but cannot answer a separate question for the owner.
  const keepQuestion = message?.delegatedCompletion !== undefined;
  if (
    (keepQuestion || thread.ownerWait === undefined) &&
    thread.inferredOwnerAttention === undefined &&
    (acknowledgement === undefined || thread.parkedWaitGaveUp === undefined) &&
    (acknowledgement !== "reply" || thread.parkedWaitWoke === undefined) &&
    !isCompletionStall(thread.stalled)
  )
    return thread;
  const {
    ownerWait: _ownerWait,
    inferredOwnerAttention: _inferredOwnerAttention,
    parkedWaitGaveUp,
    parkedWaitWoke,
    stalled,
    ...rest
  } = thread;
  return {
    ...rest,
    ...(keepQuestion && thread.ownerWait !== undefined ? { ownerWait: thread.ownerWait } : {}),
    ...(acknowledgement === undefined && parkedWaitGaveUp !== undefined
      ? { parkedWaitGaveUp }
      : {}),
    ...(acknowledgement !== "reply" && parkedWaitWoke !== undefined ? { parkedWaitWoke } : {}),
    ...(stalled !== undefined && !isCompletionStall(stalled) ? { stalled } : {}),
  };
}

export function withDismissedInferredAttention(
  thread: OrchestrationV2AppThread,
  latestRunId: RunId | null | undefined,
  latestRunCompletedAt: DateTime.Utc | null | undefined,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  if (latestRunId == null) return thread;
  if (
    thread.inferredOwnerAttention?.runId === latestRunId &&
    thread.inferredOwnerAttention.dismissedAt !== undefined
  ) {
    return thread;
  }
  return {
    ...thread,
    inferredOwnerAttention: {
      runId: latestRunId,
      at:
        thread.inferredOwnerAttention?.runId === latestRunId
          ? thread.inferredOwnerAttention.at
          : DateTime.formatIso(latestRunCompletedAt ?? now),
      dismissedAt: DateTime.formatIso(now),
    },
  };
}

export function makeThreadAttentionDispatch({ projectionStore, emit }: OrchestrationDispatchDeps) {
  const dispatchThreadStalled = Effect.fn("orchestrationV2.dispatch.threadStalled")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stalled.set" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) return;
    if (
      thread.stalled?.childThreadId === command.stalled?.childThreadId &&
      thread.stalled?.since === command.stalled?.since &&
      thread.stalled?.title === command.stalled?.title
    ) {
      return;
    }
    const { stalled: _previous, ...rest } = thread;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: command.stalled === undefined ? rest : { ...rest, stalled: command.stalled },
    });
  });

  const dispatchThreadInferredAttentionSet = Effect.fn(
    "orchestrationV2.dispatch.threadInferredAttentionSet",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.inferred-attention.set" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { thread, runs } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) return;
    const next = command.inferredOwnerAttention;
    if (next === undefined) {
      if (thread.inferredOwnerAttention === undefined) return;
      const { inferredOwnerAttention: _previous, ...rest } = thread;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...rest, updatedAt: now },
      });
      return;
    }
    if (thread.archivedAt !== null || thread.settledOverride === "settled") return;
    if (runs.some((run) => isActiveRun(run) || run.status === "queued")) return;
    const latestRun = runs.findLast((run) => run.status !== "queued");
    if (latestRun?.id !== next.runId || latestRun.status !== "completed") return;
    // Never overwrite an already-recorded or user-dismissed/settled flag for the same run.
    if (thread.inferredOwnerAttention?.runId === next.runId) return;
    const shell = yield* projectionStore
      .getThreadShell(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (shell === null || !isEligibleForInferredOwnerAttention(shell, next.runId)) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...thread, inferredOwnerAttention: next, updatedAt: now },
    });
  });

  const dispatchThreadInferredAttentionDismiss = Effect.fn(
    "orchestrationV2.dispatch.threadInferredAttentionDismiss",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.inferred-attention.dismiss" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (
      thread.deletedAt !== null ||
      thread.inferredOwnerAttention === undefined ||
      thread.inferredOwnerAttention.dismissedAt !== undefined ||
      thread.inferredOwnerAttention.runId !== command.runId
    ) {
      return;
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        ...thread,
        inferredOwnerAttention: {
          ...thread.inferredOwnerAttention,
          dismissedAt: DateTime.formatIso(now),
        },
        updatedAt: now,
      },
    });
  });

  // Ending the watch and queueing its wake share one transaction, and the wake's message id comes
  // from the watch, so a crash or a replay cannot lose the wake or send it twice. The decision is
  // made here from stored state, so the reactor only says when to look.

  return {
    dispatchThreadStalled,
    dispatchThreadInferredAttentionSet,
    dispatchThreadInferredAttentionDismiss,
  };
}
