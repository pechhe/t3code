import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { getClientSettings, useClientSettings } from "../../../hooks/useSettings";
import {
  enabledSpaceKeys,
  type SidebarSpaceConfig,
  type SidebarSpaceConfigs,
} from "./sidebarSpaces.logic";
import { selectSpaceConfigs, useSidebarSpacesStore } from "./sidebarSpacesStore";

// Kept apart from useSidebarSpaces, which groups projects like the sidebar, so the new-thread
// path and chat chrome can read a project's space without loading the sidebar's grouping.

type SpaceConfigProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
>;

function enabledConfigFor(
  configs: SidebarSpaceConfigs,
  project: SpaceConfigProject | null | undefined,
  settings: ProjectGroupingSettings,
): SidebarSpaceConfig | undefined {
  // No project stays in Coding, whatever its group is called.
  if (!project || project.isScratch) return undefined;
  const config = configs[deriveLogicalProjectKeyFromSettings(project, settings)];
  return config?.enabled ? config : undefined;
}

/** The separate space a project belongs to, or undefined when it lives in Coding. */
export function useProjectSpaceConfig(
  project: SpaceConfigProject | null | undefined,
): SidebarSpaceConfig | undefined {
  const settings = useClientSettings(selectProjectGroupingSettings);
  const configs = useSidebarSpacesStore(selectSpaceConfigs);
  return enabledConfigFor(configs, project, settings);
}

export function readProjectSpaceConfig(
  project: SpaceConfigProject | null | undefined,
): SidebarSpaceConfig | undefined {
  return enabledConfigFor(
    useSidebarSpacesStore.getState().configs,
    project,
    selectProjectGroupingSettings(getClientSettings()),
  );
}

export function useSeparateSpaceKeys(): ReadonlySet<string> {
  return enabledSpaceKeys(useSidebarSpacesStore(selectSpaceConfigs));
}
