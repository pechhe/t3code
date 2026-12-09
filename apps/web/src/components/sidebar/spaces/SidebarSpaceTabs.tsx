import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { DraftId } from "../../../composerDraftStore";
import type { ProjectFaviconProject } from "../../ProjectFavicon";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  spacesNeedingAttention,
  type SidebarSpaceKey,
  type SidebarSpaceMembership,
} from "./sidebarSpaces.logic";
import { SidebarSpaceSwitcher } from "./SidebarSpaceSwitcher";
import { readSpaceRestoreTarget } from "./useSidebarSpaces";

/**
 * The space tiles in the sidebar header, shown once any project is a separate space. A tab switch returns to the
 * space's last thread or draft, or starts a fresh one there.
 */
export function SidebarSpaceTabs(props: {
  readonly membership: SidebarSpaceMembership;
  readonly activeSpace: SidebarSpaceKey;
  readonly projectGroups: readonly (ProjectFaviconProject & {
    readonly projectKey: string;
    readonly displayName: string;
  })[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly visitedAt: Readonly<Record<string, string>>;
  readonly now: string;
  readonly onNavigateToThread: (threadRef: ScopedThreadRef) => unknown;
  readonly onNavigateToDraft: (draftId: DraftId) => void;
  readonly onStartThread: (space: SidebarSpaceKey) => void;
}) {
  const gt = useGT();
  const { membership, activeSpace } = props;
  if (membership.separateKeys.length === 0) return null;
  const attention = spacesNeedingAttention({
    membership,
    activeSpace,
    threads: props.threads.filter((thread) => thread.archivedAt == null),
    visitedAt: props.visitedAt,
    signalOf: (thread) => ({
      status: resolveThreadListRowStatus(thread),
      wokeAt: threadWokeAt(thread, { now: props.now }),
      lastVisitedAt: thread.lastVisitedAt,
      settled: thread.settledOverride === "settled",
    }),
  });
  const groupOf = (key: string) => props.projectGroups.find((group) => group.projectKey === key);
  const select = (space: SidebarSpaceKey) => {
    const target = readSpaceRestoreTarget(membership, space);
    if (target.kind === "thread") {
      void props.onNavigateToThread(
        scopeThreadRef(
          EnvironmentId.make(target.threadRef.environmentId),
          ThreadId.make(target.threadRef.threadId),
        ),
      );
    } else if (target.kind === "draft") {
      props.onNavigateToDraft(DraftId.make(target.draftId));
    } else {
      props.onStartThread(space);
    }
  };
  return (
    <SidebarSpaceSwitcher
      activeSpace={activeSpace}
      onSelect={select}
      tabs={[
        { space: null, label: gt`Coding`, needsAttention: attention.has(null) },
        ...membership.separateKeys.map((key) => {
          const group = groupOf(key);
          return {
            space: key,
            label: group?.displayName ?? key,
            needsAttention: attention.has(key),
            project: group ?? null,
          };
        }),
      ]}
    />
  );
}
