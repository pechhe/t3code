import { withModelDefaultOptions } from "../../modelDefaultOptions";
import type { DraftId } from "~/composerDraftStore";
import {
  composerDraftHasUserContent,
  draftThreadHasOpenPreview,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { resolveEnvironmentMachineKind, type ScopedProjectRef } from "@t3tools/contracts";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { newThreadId } from "~/lib/utils";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useEffect, useRef, useState } from "react";

import { useDraftProjectChoiceStore, useDraftProjectUnchosen } from "~/draftProjectChoiceStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useClientSettings } from "~/hooks/useSettings";
import { hasExplicitComposerModelSelection } from "~/lib/chatThreadActions";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  projectGroupsSpanEnvironments,
} from "~/sidebarProjectGrouping";
import { readThreadShell, useProjects, useThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { sortLogicalProjectsByRecentUse } from "../Sidebar.logic";
import { useSeparateSpaceKeys } from "../sidebar/spaces/useProjectSpaceConfig";

/**
 * The projects a new chat can start in, in the order they were last used, and the ways to
 * move the draft between them: into a project, or back to no project. Shared by the new-chat
 * question and the SnapShot overlay's project chip.
 */
export function useDraftProjectChoice({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}) {
  const projects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const setModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const projectUnchosen = useDraftProjectUnchosen(draftId);

  const environmentLabelById = (() =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.label] as const),
    ))();
  // The 30-day window is measured from when the screen opened, so the order holds still.
  const [openedAt] = useState(() => Date.now());
  // A separate space's project starts from its own tab, so Coding never offers it.
  const separateSpaceKeys = useSeparateSpaceKeys();
  const projectGroups = (() =>
    sortLogicalProjectsByRecentUse(
      buildSidebarProjectSnapshots({
        projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }).filter((group) => !separateSpaceKeys.has(group.projectKey)),
      threads,
      openedAt,
    ))();
  const showProjectEnvironments = (() => projectGroupsSpanEnvironments(projectGroups))();
  const environmentMachineById = (() =>
    new Map(
      environments.map(
        (environment) =>
          [
            environment.environmentId,
            resolveEnvironmentMachineKind(environment.serverConfig),
          ] as const,
      ),
    ))();
  const projectPickerEntries = (() =>
    buildSidebarProjectPickerEntries({
      groups: projectGroups,
      preferredProjectRef: activeProjectRef,
    }))();

  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const hasResolvedProject = activeProjectTitle !== null;
  const canChooseProject = projectPickerEntries.length > 0;
  // The project that hosts threads without a project is not a chip of its own:
  // the "No project" chip is the way into it. Chips keep the usage order rather
  // than the picker's chosen-first order, so choosing one never moves the row.
  const menuEntries = (() => {
    const position = new Map(projectGroups.map((group, index) => [group.projectKey, index]));
    return projectPickerEntries
      .filter(
        ({ targetProject }) =>
          !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
      )
      .toSorted(
        (left, right) =>
          (position.get(left.group.projectKey) ?? 0) - (position.get(right.group.projectKey) ?? 0),
      );
  })();
  const activeProject =
    activeProjectRef === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === activeProjectRef.environmentId &&
            project.id === activeProjectRef.projectId,
        ) ?? null);
  const scratchTargetEnvironmentId = scratchEnvironmentId(
    activeProjectRef?.environmentId ?? primaryEnvironmentId,
  );
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(scratchTargetEnvironmentId);
  const isScratchDraft =
    activeProject !== null && isScratchProject(activeProject, scratchWorkspaceRoot);

  // A chip can change the draft's target while the no-project home is
  // still being opened; a stale continuation must not retarget it again.
  const latestTargetRef = useRef({ draftId, activeProjectKey, scratchTargetEnvironmentId });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps pending scratch-project creation aligned with the latest composer destination
  useEffect(() => {
    latestTargetRef.current = { draftId, activeProjectKey, scratchTargetEnvironmentId };
  }, [activeProjectKey, scratchTargetEnvironmentId, draftId, latestTargetRef]);
  // An empty draft instead opens the chosen project's own draft, like starting a new thread there:
  // moving it would replace that draft and strand whatever it holds, such as the browser tabs of
  // the no-project draft.
  const selectProject = (project: (typeof projects)[number], logicalProjectKey: string) => {
    if (!draftId) {
      return;
    }
    latestTargetRef.current = {
      draftId,
      activeProjectKey: logicalProjectKey,
      scratchTargetEnvironmentId: project.environmentId,
    };
    const currentDraft = getComposerDraft(draftId);
    if (!composerDraftHasUserContent(currentDraft)) {
      // A draft holding open browser tabs keeps them where they are; the project's own
      // draft opens instead.
      const keepsOpenPages = draftThreadHasOpenPreview(getDraftSession(draftId) ?? undefined);
      // The draft counts as chosen once it moved, so its thread launches for this project.
      void openProjectDraft(
        scopeProjectRef(project.environmentId, project.id),
        keepsOpenPages ? undefined : { retargetDraftId: draftId },
      ).then((opened) => {
        if (opened !== null && !keepsOpenPages) {
          useDraftProjectChoiceStore.getState().markChosen(draftId);
        }
      });
      return;
    }
    const session = getDraftSession(draftId);
    // A thread launched for the old project is given back; the draft takes a new one.
    const launchedThread =
      session !== null &&
      session !== undefined &&
      readThreadShell(scopeThreadRef(session.environmentId, session.threadId)) !== null;
    setLogicalProjectDraftThreadId(
      logicalProjectKey,
      scopeProjectRef(project.environmentId, project.id),
      draftId,
      launchedThread ? { threadId: newThreadId() } : undefined,
    );
    useDraftProjectChoiceStore.getState().markChosen(draftId);
    if (!hasExplicitComposerModelSelection(currentDraft)) {
      const environmentSettings = environments.find(
        (environment) => environment.environmentId === project.environmentId,
      )?.serverConfig?.settings;
      // The draft keeps the model it carries into the project; only the project's own default
      // replaces it. A new draft already took the composer's first slot when it was made.
      const defaultModelSelection = environmentSettings
        ? resolveProjectSettings(environmentSettings, project.id, project).settings
            .defaultModelSelection
        : project.defaultModelSelection;
      if (defaultModelSelection) {
        setModelSelection(
          draftId,
          environmentSettings
            ? withModelDefaultOptions(defaultModelSelection, environmentSettings)
            : defaultModelSelection,
          { replaceOptions: true },
        );
      }
    }
  };
  const startScratch = async (): Promise<boolean> => {
    if (isScratchDraft && projectUnchosen && draftId) {
      useDraftProjectChoiceStore.getState().markChosen(draftId);
      return true;
    }
    if (scratchTargetEnvironmentId === null || isScratchDraft) {
      return false;
    }
    const requested = { draftId, activeProjectKey, scratchTargetEnvironmentId };
    const project = await openScratchProject(scratchTargetEnvironmentId);
    const latest = latestTargetRef.current;
    if (
      !project ||
      latest.draftId !== requested.draftId ||
      latest.activeProjectKey !== requested.activeProjectKey ||
      latest.scratchTargetEnvironmentId !== requested.scratchTargetEnvironmentId
    ) {
      return false;
    }
    selectProject(project, deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings));
    return true;
  };

  const canStartWithoutProject = scratchWorkspaceRoot !== null;
  // The chosen project shows on its own; the row offers the others.
  const chosenGroup = isScratchDraft ? null : activeProjectGroup;
  const rowEntries = menuEntries.filter(
    ({ group }) => group.projectKey !== chosenGroup?.projectKey,
  );

  return {
    chosenGroup,
    menuEntries,
    rowEntries,
    selectProject,
    startScratch,
    projectUnchosen,
    canChooseProject,
    hasResolvedProject,
    canStartWithoutProject,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
  };
}
