import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { LaunchOwner, SpaceProjectRef } from "./sidebarSpaces.logic";

// Fork: sidebar-separate-spaces. Apart from sidebarSpaces.logic, whose callers on the new-thread
// path must not load the thread runtime that thread lineage needs.

export type SpaceRouteThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "projectId" | "lineage" | "delegatedFrom" | "archivedAt"
>;

/**
 * The project that decides the route's space: the open draft's, or that of the thread whose row
 * the routed thread shows under, so a delegated child sits in its listed ancestor's space. The
 * sidebar and Cmd+N both resolve through here, so New thread and the shortcut always agree.
 */
export function resolveRouteSpaceProject(input: {
  readonly draft: (SpaceProjectRef & { readonly promotedTo?: unknown }) | null | undefined;
  readonly thread: { readonly environmentId: string; readonly threadId: string } | null;
  readonly threads: readonly SpaceRouteThread[];
}): SpaceProjectRef | null {
  const { draft, thread, threads } = input;
  if (draft != null && draft.promotedTo == null) {
    return { environmentId: draft.environmentId, projectId: draft.projectId };
  }
  if (thread === null) return null;
  const listed = resolveListedAncestorThreadRef(
    scopeThreadRef(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId)),
    threads,
  );
  const shell = threads.find(
    (candidate) =>
      candidate.id === listed.threadId && candidate.environmentId === listed.environmentId,
  );
  return shell === undefined
    ? null
    : { environmentId: shell.environmentId, projectId: shell.projectId };
}

/** Cmd+N's view of the route: the shown thread when there is one, else the open draft. */
export function resolveLaunchRouteProject(
  context: {
    readonly activeThread?: (LaunchOwner & { readonly id?: string }) | null | undefined;
    readonly activeDraftThread?:
      | (LaunchOwner & { readonly promotedTo?: unknown })
      | null
      | undefined;
  },
  threads: readonly SpaceRouteThread[],
): SpaceProjectRef | null {
  const active = context.activeThread;
  if (active == null) {
    return resolveRouteSpaceProject({ draft: context.activeDraftThread, thread: null, threads });
  }
  const project = { environmentId: active.environmentId, projectId: active.projectId };
  if (active.id === undefined) return project;
  return (
    resolveRouteSpaceProject({
      draft: null,
      thread: { environmentId: active.environmentId, threadId: active.id },
      threads,
    }) ?? project
  );
}
