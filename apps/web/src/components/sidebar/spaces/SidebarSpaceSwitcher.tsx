import { useGT } from "gt-react";
import { HouseIcon, TerminalIcon } from "lucide-react";

import { ProjectFavicon, type ProjectFaviconProject } from "../../ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import type { SidebarSpaceKey } from "./sidebarSpaces.logic";
import "./sidebarSpaces.css";

export interface SidebarSpaceTab {
  readonly space: SidebarSpaceKey;
  readonly label: string;
  readonly needsAttention: boolean;
  /** The separate space's project, for its icon. */
  readonly project?: ProjectFaviconProject | null;
}

/**
 * A space's tile icon. A chosen Lucide icon always shows; otherwise one separate space is a
 * house, and several fall back to their own favicons so the icon-only tiles stay distinct.
 */
function SpaceTileIcon(props: { readonly tab: SidebarSpaceTab; readonly separateCount: number }) {
  const { tab } = props;
  if (tab.space === null) return <TerminalIcon className="size-3.5" strokeWidth={2.25} />;
  const project = tab.project ?? null;
  if (project !== null && (project.projectIcon?.kind === "lucide" || props.separateCount > 1)) {
    return <ProjectFavicon project={project} className="size-3.5" />;
  }
  return <HouseIcon className="size-3.5" strokeWidth={2.25} />;
}

/** Icon-only Sculpted tiles in the sidebar header: Coding, then each separate space. */
export function SidebarSpaceSwitcher(props: {
  readonly tabs: readonly SidebarSpaceTab[];
  readonly activeSpace: SidebarSpaceKey;
  readonly onSelect: (space: SidebarSpaceKey) => void;
}) {
  const gt = useGT();
  const separateCount = props.tabs.filter((tab) => tab.space !== null).length;
  return (
    <div
      role="tablist"
      aria-label={gt("Sidebar spaces")}
      data-space-switcher=""
      data-compact={props.tabs.length > 2 ? "true" : undefined}
    >
      {props.tabs.map((tab) => {
        const selected = tab.space === props.activeSpace;
        const showsAttention = tab.needsAttention && !selected;
        return (
          <Tooltip key={tab.space ?? ""}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-label={
                    showsAttention
                      ? gt("{label}, needs attention", { label: tab.label })
                      : tab.label
                  }
                  data-space-tile=""
                  data-space-kind={tab.space === null ? "coding" : "separate"}
                  onClick={() => {
                    if (!selected) props.onSelect(tab.space);
                  }}
                />
              }
            >
              <span data-space-tile-part="icon" aria-hidden>
                <SpaceTileIcon tab={tab} separateCount={separateCount} />
              </span>
              {showsAttention ? <span data-space-tile-part="led" aria-hidden /> : null}
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {tab.label}
              {showsAttention ? (
                <span className="block text-muted-foreground">{gt("Needs attention")}</span>
              ) : null}
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** Empty tiles sized by the switcher's own styles, for the sidebar's minimum-width probe. */
export function SidebarSpaceSwitcherProbe(props: { readonly tileCount: number }) {
  return (
    <div
      className="ml-2"
      data-space-switcher=""
      data-compact={props.tileCount > 2 ? "true" : undefined}
    >
      {Array.from({ length: props.tileCount }, (_, index) => (
        <span key={index} data-space-tile="" />
      ))}
    </div>
  );
}
