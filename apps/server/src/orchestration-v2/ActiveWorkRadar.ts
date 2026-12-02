/* oxlint-disable t3code/no-em-dash-copy -- model-facing prompt instructions, not UI copy */

import {
  isLeafAgentTask,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

export const ACTIVE_WORK_RADAR_MAX_THREADS = 10;
export const ACTIVE_WORK_RADAR_IDLE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ACTIVE_WORK_RADAR_FOCUS_STALE_MS = 6 * 60 * 60 * 1000;

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

export function makeWorkFocus(input: string | null, now: DateTime.Utc) {
  const note = oneLine(input ?? "")
    .slice(0, 140)
    .trimEnd();
  return note === "" ? null : { note, updatedAt: now };
}

export function isLiveRadarStatus(status: string): boolean {
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export function visibleWorkFocus(
  thread: Pick<OrchestrationV2ThreadShell, "workFocus" | "updatedAt">,
  live: boolean,
  nowMs: number,
) {
  const focus = thread.workFocus;
  return focus != null &&
    (live ||
      nowMs -
        Math.max(
          DateTime.toEpochMillis(thread.updatedAt),
          DateTime.toEpochMillis(focus.updatedAt),
        ) <=
        ACTIVE_WORK_RADAR_FOCUS_STALE_MS)
    ? focus
    : null;
}

export function formatActiveWorkRadar(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  nowMs: number,
) {
  const ranked = threads.flatMap((thread) => {
    const status =
      thread.activityRunStatus ??
      (thread.status !== "failed" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
        ? "waiting"
        : thread.status);
    const live = isLiveRadarStatus(status);
    const updatedAt = DateTime.toEpochMillis(thread.updatedAt);
    return live || nowMs - updatedAt <= ACTIVE_WORK_RADAR_IDLE_WINDOW_MS
      ? [{ thread, status, live, updatedAt }]
      : [];
  });
  if (ranked.length === 0) return "";
  ranked.sort((a, b) => Number(b.live) - Number(a.live) || b.updatedAt - a.updatedAt);
  const lines = ranked.slice(0, ACTIVE_WORK_RADAR_MAX_THREADS).map(({ thread, status, live }) => {
    const workspace = thread.branch || thread.worktreePath?.split(/[\\/]/u).filter(Boolean).at(-1);
    const details = [
      thread.workItem == null ? "" : `Forge #${thread.workItem.number}`,
      workspace ? oneLine(workspace) : "",
    ].filter(Boolean);
    const focus = visibleWorkFocus(thread, live, nowMs);
    return `- ${oneLine(thread.title)} [${status}]${details.length === 0 ? "" : ` (${details.join(", ")})`}${focus === null ? "" : ` — touching: ${focus.note}`}`;
  });
  return ["Other active threads in this project (advisory — nothing is locked):", ...lines].join(
    "\n",
  );
}

export const activeWorkRadarNote = Effect.fn("ActiveWorkRadar.note")(
  function* (
    store: Pick<
      ProjectionStoreV2["Service"],
      "listActiveThreads" | "listActiveShellIndex" | "getShellSnapshot"
    >,
    current: Pick<OrchestrationV2AppThread, "id" | "projectId" | "lineage">,
    options: { readonly isNoProject: boolean; readonly managedAgent: boolean },
  ) {
    if (options.isNoProject || options.managedAgent || current.lineage.parentThreadId != null)
      return "";
    const candidates = yield* store.listActiveThreads(current.projectId);
    const matches = (
      thread: Pick<
        OrchestrationV2ThreadShell,
        "id" | "projectId" | "lineage" | "settledOverride" | "agentTask" | "delegatedFrom"
      >,
    ) =>
      thread.projectId === current.projectId &&
      thread.id !== current.id &&
      thread.lineage.parentThreadId == null &&
      thread.delegatedFrom == null &&
      thread.settledOverride !== "settled" &&
      !isLeafAgentTask(thread.agentTask) &&
      thread.agentTask?.externalOwner === undefined;
    // The active list already excludes archived and deleted threads.
    const eligible = candidates.filter(matches);
    if (eligible.length === 0) return "";
    const nowMs = yield* Clock.currentTimeMillis;
    const recent = eligible
      .map(({ id, updatedAt }) => ({ id, updatedAtMs: DateTime.toEpochMillis(updatedAt) }))
      .filter(({ updatedAtMs }) => nowMs - updatedAtMs <= ACTIVE_WORK_RADAR_IDLE_WINDOW_MS);
    let threadIds = recent.map(({ id }) => id);
    if (recent.length < eligible.length || recent.length > ACTIVE_WORK_RADAR_MAX_THREADS) {
      const index = yield* store.listActiveShellIndex();
      const possiblyLive = new Set(
        index.flatMap(({ id, projectId, mayBeLive }) =>
          projectId === current.projectId && mayBeLive ? [id] : [],
        ),
      );
      threadIds = [
        ...eligible.filter(({ id }) => possiblyLive.has(id)).map(({ id }) => id),
        // Leave room for shell-only exclusions (managed agents and private external work).
        ...recent
          .filter(({ id }) => !possiblyLive.has(id))
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
          .slice(0, ACTIVE_WORK_RADAR_MAX_THREADS * 2)
          .map(({ id }) => id),
      ];
    }
    if (threadIds.length === 0) return "";
    const snapshot = yield* store.getShellSnapshot({ location: "active", threadIds });
    return formatActiveWorkRadar(
      snapshot.threads.filter(
        (thread) => matches(thread) && thread.archivedAt === null && thread.deletedAt === null,
      ),
      nowMs,
    );
  },
  Effect.orElseSucceed(() => ""),
  Effect.catchDefect(() => Effect.succeed("")),
);
