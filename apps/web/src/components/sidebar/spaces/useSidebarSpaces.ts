import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { DraftId, useComposerDraftStore } from "../../../composerDraftStore";
import { getClientSettings } from "../../../hooks/useSettings";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../../sidebarProjectGrouping";
import { readProjects, readThreadShells } from "../../../state/entities";
import { primaryEnvironmentIdAtom } from "../../../state/primaryEnvironment";
import {
  resolveActiveSpaceKey,
  resolveMissingThreadSpace,
  resolveSpaceMembership,
  resolveSpaceProjectKeys,
  resolveSpaceLaunch,
  resolveSpaceRestoreTarget,
  spaceMemoryKey,
  type SidebarSpaceKey,
  type SidebarSpaceMembership,
  type SpaceGroup,
  type SpaceLaunchContext,
  type SpaceProjectGroup,
  type SpaceProjectRef,
  type SpaceRestoreTarget,
  type SpaceRouteMemory,
} from "./sidebarSpaces.logic";
import { selectSpaceConfigs, useSidebarSpacesStore } from "./sidebarSpacesStore";
import { resolveLaunchRouteProject, resolveRouteSpaceProject } from "./spaceRoute.logic";

function readSpaceMembership(groups: readonly SpaceProjectGroup[]): SidebarSpaceMembership {
  return resolveSpaceMembership(groups, useSidebarSpacesStore.getState().configs);
}

/** The space a shortcut acts in, read outside React: the route's, else the last one shown. */
function readActiveSpace(
  membership: SidebarSpaceMembership,
  routeProject: SpaceProjectRef | null,
): SidebarSpaceKey {
  return resolveActiveSpaceKey({
    membership,
    routeProject,
    storedSpace: useSidebarSpacesStore.getState().selectedSpace,
  });
}

/**
 * The one launch rule for New thread and Cmd+N, given the grouped projects the sidebar lists.
 * The sidebar passes the tab it shows; a shortcut reads it from the route.
 */
export function readNewThreadSpaceLaunch<
  TRef extends SpaceProjectRef,
  TContext extends SpaceLaunchContext<TRef> & Parameters<typeof resolveLaunchRouteProject>[0],
>(groups: readonly SpaceGroup<TRef>[], context: TContext, space?: SidebarSpaceKey) {
  const membership = readSpaceMembership(groups);
  return resolveSpaceLaunch({
    membership,
    space:
      space === undefined
        ? readActiveSpace(membership, resolveLaunchRouteProject(context, readThreadShells()))
        : space,
    groups,
    context,
  });
}

/** Where a tab switch goes, from the space's memory, re-checked against current threads. */
export function readSpaceRestoreTarget(
  membership: SidebarSpaceMembership,
  space: SidebarSpaceKey,
): SpaceRestoreTarget<SpaceThreadRef> {
  const drafts = useComposerDraftStore.getState();
  return resolveSpaceRestoreTarget({
    membership,
    space,
    remembered: useSidebarSpacesStore.getState().memory[spaceMemoryKey(space)],
    readThread: (ref) => {
      const threads = readThreadShells();
      const shell = threads.find(
        (thread) => thread.id === ref.threadId && thread.environmentId === ref.environmentId,
      );
      return shell === undefined
        ? null
        : {
            archivedAt: shell.archivedAt,
            spaceProject: resolveRouteSpaceProject({ draft: null, thread: ref, threads }),
          };
    },
    readDraft: (draftId) => drafts.getDraftSession(DraftId.make(draftId)) ?? null,
  });
}

type SpaceThreadRef = { readonly environmentId: string; readonly threadId: string };

/**
 * For a thread route confirmed missing, such as a remembered thread deleted while away: forgets
 * it in every space, and when it belonged to a separate space starts a fresh draft there through
 * `startDraft` (null while the route only shows in the background). True when it started one.
 */
export function openMissingThreadSpace(
  threadRef: SpaceThreadRef,
  startDraft: ((projectRef: ScopedProjectRef) => unknown) | null,
): boolean {
  const store = useSidebarSpacesStore.getState();
  const rememberedBy = store.forgetRememberedThread(threadRef);
  if (startDraft === null) return false;
  const groups = buildSidebarProjectSnapshots({
    projects: readProjects(),
    groupScratchProjects: true,
    settings: selectProjectGroupingSettings(getClientSettings()),
    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    resolveEnvironmentLabel: () => null,
  });
  const space = resolveMissingThreadSpace({
    membership: readSpaceMembership(groups),
    rememberedBy,
    selectedSpace: store.selectedSpace,
  });
  if (space === null) return false;
  const launch = readNewThreadSpaceLaunch(groups, { defaultProjectRef: null }, space);
  if (launch?.kind !== "space") return false;
  startDraft(launch.projectRef);
  return true;
}

/**
 * The sidebar's space: membership of the grouped projects, the tab the route decides, and the
 * project keys it lists. Also keeps the store's chosen tab, route memory and visits current.
 */
export function useSidebarSpace(input: {
  readonly groups: readonly SpaceProjectGroup[];
  readonly routeProject: SpaceProjectRef | null;
  readonly routeMemory: SpaceRouteMemory | null;
}) {
  const configs = useSidebarSpacesStore(selectSpaceConfigs);
  const storedSpace = useSidebarSpacesStore((state) => state.selectedSpace);
  const visitedAt = useSidebarSpacesStore((state) => state.visitedAt);
  const membership = resolveSpaceMembership(input.groups, configs);
  const activeSpace = resolveActiveSpaceKey({
    membership,
    routeProject: input.routeProject,
    storedSpace,
  });
  const hasSpaces = membership.separateKeys.length > 0;
  const { routeMemory } = input;
  const memoryKind = routeMemory?.kind ?? null;
  const memoryId =
    routeMemory === null
      ? null
      : routeMemory.kind === "draft"
        ? routeMemory.draftId
        : `${routeMemory.environmentId}\n${routeMemory.threadId}\n${routeMemory.projectId ?? ""}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the route decides the tab, and Cmd+N and other routes read the persisted choice outside React
  useEffect(() => {
    if (!hasSpaces) return;
    const store = useSidebarSpacesStore.getState();
    const previous = store.selectedSpace;
    if (previous !== activeSpace) {
      const now = new Date().toISOString();
      store.visitSpace(previous, now);
      store.visitSpace(activeSpace, now);
      store.selectSpace(activeSpace);
    }
    if (memoryKind === null || memoryId === null) return;
    const [environmentId = "", threadId = "", projectId = ""] = memoryId.split("\n");
    store.rememberRoute(
      activeSpace,
      memoryKind === "draft"
        ? { kind: "draft", draftId: memoryId }
        : { kind: "thread", environmentId, threadId, ...(projectId ? { projectId } : {}) },
    );
  }, [activeSpace, hasSpaces, memoryId, memoryKind]);
  return {
    membership,
    activeSpace,
    hasSpaces,
    visitedAt,
    configs,
    spaceProjectKeys: resolveSpaceProjectKeys(membership, activeSpace),
  };
}
