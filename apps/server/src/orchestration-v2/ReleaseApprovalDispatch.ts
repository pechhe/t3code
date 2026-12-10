import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  type OrchestrationDispatchDeps,
  type NextTurnItemOrdinal,
} from "./OrchestrationDispatchSupport.ts";

interface ReleaseApprovalDispatchDeps extends OrchestrationDispatchDeps {
  readonly nextTurnItemOrdinal: NextTurnItemOrdinal;
  readonly providerTurnForRun: (
    projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
    run: OrchestrationV2Run,
  ) => OrchestrationV2ProviderTurn | undefined;
}

export function makeReleaseApprovalDispatch({
  projectionStore,
  nextTurnItemOrdinal,
  emit,
  providerTurnForRun,
}: ReleaseApprovalDispatchDeps) {
  const dispatchReleaseApprovalRecord = Effect.fn("orchestrationV2.dispatch.releaseApprovalRecord")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "release_approval.record" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(
          command.threadId,
          ["runs", "nodes", "turnItems", "attempts", "providerTurns"],
          { turnItemTypes: ["release_approval_request"], messageRoles: [] },
        )
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      // The run may have ended: the owner usually answers long after the asking turn, and the
      // card is updated in place under the run that asked.
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined || run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (
        existing !== undefined &&
        (existing.type !== "release_approval_request" || existing.runId !== command.runId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not this run's release approval.`,
        });
      }
      const now = yield* DateTime.now;
      const pending = command.approvalStatus === "pending";
      const turnItem: OrchestrationV2TurnItem = {
        id: command.turnItemId,
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: existing?.providerTurnId ?? providerTurnForRun(projection, run)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
        status: pending
          ? "waiting"
          : command.approvalStatus === "approved"
            ? "completed"
            : "cancelled",
        title: `Release ${command.repository}`,
        startedAt: existing?.startedAt ?? now,
        completedAt: pending ? null : now,
        updatedAt: now,
        type: "release_approval_request",
        approvalId: command.approvalId,
        repository: command.repository,
        candidate: command.candidate,
        base: command.base,
        summary: command.summary,
        details: command.details,
        approvalStatus: command.approvalStatus,
        ...(command.answer === undefined ? {} : { answer: command.answer }),
        ...(command.supersededBy === undefined ? {} : { supersededBy: command.supersededBy }),
      };
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  return dispatchReleaseApprovalRecord;
}
