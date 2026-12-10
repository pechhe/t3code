import type { DraftId } from "~/composerDraftStore";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { MessageSquareDashedIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useAtomValue } from "@effect/atom-react";

import { openCommandPalette } from "~/commandPaletteBus";
import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectChip } from "../ProjectChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProjectChipRow } from "./ProjectChipRow";
import { useDraftProjectChoice } from "./useDraftProjectChoice";
import { useFlip } from "./useFlip";
import { useProjectLetterShortcut } from "./useProjectLetterShortcut";

export { ProjectChipRow } from "./ProjectChipRow";

// Keys for the pieces of the question that move when the project changes. Each project
// chip is keyed by its project key, in the row or in the sentence alike.
const NO_PROJECT_KEY = "flip:no-project";
const SENTENCE_LEAD_KEY = "flip:sentence-lead";
const SENTENCE_TAIL_KEY = "flip:sentence-tail";
const ADD_PROJECT_KEY = "flip:add-project";
const MAX_VISIBLE_ROW_CHIPS = 24;

interface DraftHeroHeadlineProps {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}

export function DraftHeroHeadline({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: DraftHeroHeadlineProps) {
  const gt = useGT();
  const {
    chosenGroup,
    menuEntries,
    rowEntries,
    selectProject,
    startScratch,
    canChooseProject,
    hasResolvedProject,
    canStartWithoutProject,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
  } = useDraftProjectChoice({ draftId, activeProjectRef, activeProjectTitle });
  const openAddProject = () => openCommandPalette({ open: "add-project", draftId });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const noProjectShortcut = shortcutLabelForCommand(keybindings, "chat.newWithoutProject");
  const [showAllProjects, setShowAllProjects] = useState(false);
  const overflowButtonRef = useRef<HTMLButtonElement>(null);
  const visibleRowEntries =
    showAllProjects || rowEntries.length <= MAX_VISIBLE_ROW_CHIPS
      ? rowEntries
      : rowEntries.slice(0, MAX_VISIBLE_ROW_CHIPS);
  const hiddenRowCount = rowEntries.length - visibleRowEntries.length;
  const { refFor, capture } = useFlip(chosenGroup?.projectKey ?? NO_PROJECT_KEY);

  useProjectLetterShortcut({
    keybindings,
    menuEntries,
    chosenProjectKey: chosenGroup?.projectKey ?? null,
    capture,
    selectProject,
  });

  if (!canChooseProject && !hasResolvedProject && !canStartWithoutProject) {
    return (
      <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
        <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
          <T>Add a project to start</T>
        </h1>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      <h1
        aria-label={
          chosenGroup
            ? gt`What should we build in ${{ project: chosenGroup.displayName }}?`
            : gt`What should we build without a project?`
        }
        className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl"
      >
        <span ref={refFor(SENTENCE_LEAD_KEY)} className="inline-block">
          <T>What should we build in</T>
        </span>{" "}
        {chosenGroup ? (
          <span
            key={chosenGroup.projectKey}
            ref={refFor(chosenGroup.projectKey)}
            className="inline-flex max-w-80 align-middle"
          >
            <ProjectChip
              project={chosenGroup}
              label={chosenGroup.displayName}
              selected
              className="h-8 gap-1.5 px-2.5 text-lg sm:h-9 sm:text-xl [&>:first-child]:size-4.5"
            />
          </span>
        ) : (
          // The same dashed chip as in the row: a stand-in the user swaps for a project.
          <span ref={refFor(NO_PROJECT_KEY)} className="inline-flex align-middle">
            <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed border-border px-2.5 font-semibold text-lg text-muted-foreground sm:h-9 sm:text-xl">
              <MessageSquareDashedIcon aria-hidden className="size-4.5" />
              <T>No project</T>
            </span>
          </span>
        )}
        <span ref={refFor(SENTENCE_TAIL_KEY)} className="inline-block">
          ?
        </span>
      </h1>
      <ProjectChipRow
        className="pointer-events-auto mt-3"
        label={chosenGroup?.displayName ?? gt`No project`}
      >
        {visibleRowEntries.map(({ group, targetProject }) => (
          <ProjectChip
            key={group.projectKey}
            ref={refFor(group.projectKey)}
            project={group}
            label={group.displayName}
            deferFavicon
            className="h-6 max-w-48 px-2 text-xs"
            render={
              <button
                type="button"
                onClick={() => {
                  capture(group.projectKey);
                  selectProject(targetProject, group.projectKey);
                }}
              />
            }
          >
            {showProjectEnvironments ? (
              <ProjectEnvironmentBadge
                group={group}
                primaryEnvironmentId={primaryEnvironmentId}
                machineByEnvironmentId={environmentMachineById}
              />
            ) : null}
          </ProjectChip>
        ))}
        {hiddenRowCount > 0 ? (
          <button
            ref={overflowButtonRef}
            type="button"
            onClick={() => {
              const row = overflowButtonRef.current?.parentElement;
              flushSync(() => setShowAllProjects(true));
              row?.querySelectorAll<HTMLButtonElement>("button")[MAX_VISIBLE_ROW_CHIPS]?.focus();
            }}
            className="inline-flex h-6 cursor-pointer items-center rounded-md border border-dashed border-border px-2 font-semibold text-muted-foreground text-xs transition-[border-color,color] hover:border-foreground/30 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
          >
            <T>
              +<Var>{hiddenRowCount}</Var> more
            </T>
          </button>
        ) : null}
        {canStartWithoutProject && chosenGroup ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  ref={refFor(NO_PROJECT_KEY)}
                  type="button"
                  onClick={() => {
                    capture(NO_PROJECT_KEY);
                    void startScratch();
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-border px-2 font-semibold text-muted-foreground text-xs transition-[border-color,color] hover:border-foreground/30 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                />
              }
            >
              <MessageSquareDashedIcon aria-hidden className="size-3" />
              <T>No project</T>
            </TooltipTrigger>
            {noProjectShortcut ? (
              <TooltipPopup side="bottom">{noProjectShortcut}</TooltipPopup>
            ) : null}
          </Tooltip>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                ref={refFor(ADD_PROJECT_KEY)}
                type="button"
                aria-label={gt`Add project`}
                onClick={openAddProject}
                className="inline-flex size-6 items-center justify-center rounded-md border border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              />
            }
          >
            <PlusIcon aria-hidden className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>Add project</T>
          </TooltipPopup>
        </Tooltip>
      </ProjectChipRow>
    </div>
  );
}
