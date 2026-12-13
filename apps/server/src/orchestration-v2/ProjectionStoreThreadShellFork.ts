import { pendingGuestMessageCount, RuntimeRequestId } from "@t3tools/contracts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ReleaseApprovalCardSummary,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { deriveBlockedOnThreadWait } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { deriveThreadStanding } from "@t3tools/shared/threadStanding";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { liveParkedWaitWoke } from "./parkedWait.ts";
import type { ShellThreadState } from "./ProjectionStore.ts";
import { hasUndeliveredDelegatedResult } from "./ProjectionStoreDelegation.ts";

export function secretRequestAsPendingInput(
  item: OrchestrationV2TurnItem | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if ((item?.type !== "secret_request" && item?.type !== "link_request") || item.nodeId === null)
    return null;
  return {
    id: RuntimeRequestId.make(item.id),
    kind: "user_input",
    createdAt: item.startedAt ?? item.updatedAt,
    blocking: true,
    userOnly: true,
  };
}

export function releaseApprovalCards(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<ReleaseApprovalCardSummary> {
  return items
    .flatMap((item) =>
      item.type === "release_approval_request" && item.approvalStatus === "pending"
        ? [
            {
              approvalId: item.approvalId,
              repository: item.repository,
              candidate: item.candidate,
              base: item.base,
              summary: item.summary,
              requestedAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
            },
          ]
        : [],
    )
    .toSorted(
      (left, right) =>
        left.requestedAt.localeCompare(right.requestedAt) ||
        left.approvalId.localeCompare(right.approvalId),
    );
}
/**
 * A secret card is answered while its agent waits in the run. A link card's
 * agent asked without waiting, so the card waits on the user after its run,
 * until the user writes in the thread again or a later run completes, either of
 * which moves past it. The shell SQL checks the later run in its link queries.
 */
export const waitsOnUser = (
  item: OrchestrationV2TurnItem,
  liveRunIds: ReadonlySet<RunId>,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
  latestCompletedRunRequestedAt: DateTime.Utc | null,
) =>
  (item.type === "link_request" &&
    linkCardStillAsks(item, latestUserAuthoredMessageAt) &&
    linkCardStillAsks(item, latestCompletedRunRequestedAt)) ||
  (item.type === "secret_request" && item.runId !== null && liveRunIds.has(item.runId));

export const linkCardStillAsks = (item: OrchestrationV2TurnItem, movedOnAt: DateTime.Utc | null) =>
  movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

/**
 * Whether a live delegated thread below this one waits on an approval. The relay's push names the
 * same wait through `subagentAwaitsApproval`, which leaves questions to the coordinator.
 */
export const descendantApprovalExists = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
) => sql`EXISTS (
  WITH RECURSIVE below(child_id) AS (
    SELECT task.child_thread_id FROM orchestration_v2_projection_subagents task
    WHERE task.thread_id = ${threadId} AND task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
    UNION
    SELECT task.child_thread_id FROM orchestration_v2_projection_subagents task
    JOIN below ON task.thread_id = below.child_id
    WHERE task.origin = 'app_owned' AND task.child_thread_id IS NOT NULL
  )
  SELECT 1 FROM below
  JOIN orchestration_v2_projection_runtime_requests request ON request.thread_id = below.child_id
  WHERE request.status = 'pending' AND request.kind NOT IN ('user_input', 'auth_refresh')
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs run
      WHERE run.thread_id = below.child_id
        AND run.status IN ('preparing', 'starting', 'running', 'waiting')
    )
)`;

/** Delegated children that ended their turn and only wait now, as a JSON array of thread ids. */
export const waitingChildThreadIds = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  landingOnly = false,
) => sql`(
  SELECT json_group_array(task.child_thread_id)
  FROM orchestration_v2_projection_subagents task
  JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
  WHERE task.thread_id = ${threadId} AND task.origin = 'app_owned'
    AND json_array_length(child.payload_json, '$.parkedWaits') > 0
    ${
      landingOnly
        ? sql`AND NOT EXISTS (
      SELECT 1 FROM json_each(child.payload_json, '$.parkedWaits') wait
      WHERE json_extract(wait.value, '$.target.kind') NOT IN ('landing', 'production')
    )`
        : sql``
    }
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs run
      WHERE run.thread_id = child.thread_id
        AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
    )
)`;

export const decodeChildThreadIds = (json: string): ReadonlyArray<string> => {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
};

/** The input `threadShellFromProjection` takes for descendants, read with the same SQL the shell snapshot uses. */
export const hasDescendantApproval = Effect.fn("ProjectionStore.hasDescendantApproval")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly found: number;
  }>`SELECT ${descendantApprovalExists(sql, sql`${threadId}`)} AS found`;
  return rows[0]?.found === 1;
});

export type ProjectionShellOptions = {
  readonly descendantApprovalPending?: boolean;
  readonly waitingChildThreadIds?: ReadonlySet<string>;
  readonly waitingChildLandingThreadIds?: ReadonlySet<string>;
};

export function projectionShellCardStanding(
  projection: OrchestrationV2ThreadProjection,
  input: Pick<ShellThreadState, "pendingRuntimeRequest" | "pendingBackgroundTasks"> & {
    readonly latestRun: OrchestrationV2Run | null;
    readonly activeRun: OrchestrationV2Run | null;
  },
  options: ProjectionShellOptions,
) {
  const { latestRun, activeRun, pendingRuntimeRequest, pendingBackgroundTasks } = input;
  const blockedOnThreadWait = deriveBlockedOnThreadWait({
    activeRun,
    turnItems: projection.turnItems,
  });
  const pendingReleaseApprovals = releaseApprovalCards(
    projection.turnItems.filter(
      (item) => item.type === "release_approval_request" && item.status === "waiting",
    ),
  );
  const latestRunFailedAt =
    latestRun?.status === "failed" ? (latestRun.completedAt ?? latestRun.requestedAt) : null;
  const standing = deriveThreadStanding({
    status: latestRun?.status ?? "idle",
    activeRunId: activeRun?.id ?? null,
    interactionMode: projection.thread.interactionMode,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingRuntimeRequest,
    blockedOnThreadWait,
    pendingReleaseApprovals,
    pendingGuestMessageCount: pendingGuestMessageCount(projection.thread.guestShare),
    pendingBackgroundTasks,
    parkedWaits: projection.thread.parkedWaits,
    lastVisitedAt:
      projection.thread.lastVisitedAt == null
        ? null
        : DateTime.formatIso(projection.thread.lastVisitedAt),
    latestRunFailedAt: latestRunFailedAt == null ? null : DateTime.formatIso(latestRunFailedAt),
    parkedWaitGaveUp: projection.thread.parkedWaitGaveUp,
    ownerWait: projection.thread.ownerWait,
    inferredOwnerAttention: projection.thread.inferredOwnerAttention,
    latestRunId: latestRun?.id ?? null,
    stalled: projection.thread.stalled,
    undeliveredDelegatedResult: hasUndeliveredDelegatedResult(projection.subagents ?? []),
    descendantApprovalPending: options.descendantApprovalPending === true,
    ...(options.waitingChildThreadIds === undefined
      ? {}
      : { waitingChildThreadIds: options.waitingChildThreadIds }),
    ...(options.waitingChildLandingThreadIds === undefined
      ? {}
      : { waitingChildLandingThreadIds: options.waitingChildLandingThreadIds }),
  });
  return { blockedOnThreadWait, pendingReleaseApprovals, standing };
}

export function shellStateStanding(state: ShellThreadState) {
  return deriveThreadStanding({
    status: state.latestRunStatus,
    activeRunId: state.activeRunId,
    interactionMode: state.thread.interactionMode,
    hasActionableProposedPlan: state.hasActionableProposedPlan,
    pendingRuntimeRequest: state.pendingRuntimeRequest,
    blockedOnThreadWait: state.blockedOnThreadWait,
    pendingReleaseApprovals: state.pendingReleaseApprovals,
    pendingGuestMessageCount: pendingGuestMessageCount(state.thread.guestShare),
    lastErrorClass: state.lastErrorClass,
    pendingBackgroundTasks: state.pendingBackgroundTasks,
    parkedWaits: state.thread.parkedWaits,
    lastVisitedAt:
      state.thread.lastVisitedAt == null ? null : DateTime.formatIso(state.thread.lastVisitedAt),
    latestRunFailedAt: state.latestRunFailedAt,
    parkedWaitGaveUp: state.thread.parkedWaitGaveUp,
    ownerWait: state.thread.ownerWait,
    inferredOwnerAttention: state.thread.inferredOwnerAttention,
    latestRunId: state.latestRunId,
    stalled: state.thread.stalled,
    undeliveredDelegatedResult: state.hasUndeliveredDelegatedResult,
    descendantApprovalPending: state.hasDescendantApproval,
    waitingChildThreadIds: state.waitingChildThreadIds,
    waitingChildLandingThreadIds: state.waitingChildLandingThreadIds,
  });
}

export function forkThreadShellFields(
  thread: OrchestrationV2AppThread,
  latestRun: Parameters<typeof liveParkedWaitWoke>[1],
) {
  const parkedWaitWoke = liveParkedWaitWoke(thread.parkedWaitWoke, latestRun);
  return {
    ...(thread.stanceChoice === undefined ? {} : { stanceChoice: thread.stanceChoice }),
    ...(thread.followupSourceRevision === undefined
      ? {}
      : { followupSourceRevision: thread.followupSourceRevision }),
    ...(thread.advisorClosedAt === undefined ? {} : { advisorClosedAt: thread.advisorClosedAt }),
    ...(thread.agentTask === undefined ? {} : { agentTask: thread.agentTask }),
    readOnCompletionRunId: thread.readOnCompletionRunId ?? null,
    workItem: thread.workItem ?? null,
    compactAt: thread.compactAt ?? null,
    ...(thread.ownerWait === undefined ? {} : { ownerWait: thread.ownerWait }),
    ...(thread.endedThreadWatches === undefined
      ? {}
      : { endedThreadWatches: thread.endedThreadWatches }),
    ...(thread.arcRun === undefined ? {} : { arcRun: thread.arcRun }),
    ...(thread.autonomousRun === undefined ? {} : { autonomousRun: thread.autonomousRun }),
    ...(thread.persistent === true ? { persistent: true as const } : {}),
    ...(thread.awayOptOut === true ? { awayOptOut: true as const } : {}),
    ...(thread.parkedWaits === undefined ? {} : { parkedWaits: thread.parkedWaits }),
    ...(thread.parkedWaitGaveUp === undefined ? {} : { parkedWaitGaveUp: thread.parkedWaitGaveUp }),
    ...(parkedWaitWoke === undefined ? {} : { parkedWaitWoke }),
    ...(thread.workspaceAttachments === undefined
      ? {}
      : { workspaceAttachments: thread.workspaceAttachments }),
  };
}
