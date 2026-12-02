import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../../sidebarProjectGrouping";
import { useEnvironments } from "../../../state/environments";
import { useEnvironmentsWithScope } from "../../../state/session";
import { planScopedSettingsPatch } from "../../settings/scopedSettings";
import { SettingsRow } from "../../settings/settingsLayout";
import type { ResolvedSettingsScope } from "../../settings/settingsScope";
import { useRunScopedPlan } from "../../settings/useScopedSettings";
import { Alert, AlertAction, AlertDescription } from "../../ui/alert";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { applySettlementDefaults } from "./applySettlementDefaults";
import { SEPARATE_SPACE_SETTLEMENT_DEFAULTS } from "./sidebarSpaces.logic";
import { useSidebarSpacesStore } from "./sidebarSpacesStore";

/**
 * Project Settings rows for a Separate space (fork: `sidebar-separate-spaces`). The choice is
 * this device's; only the one-shot auto-settlement defaults reach the project's servers.
 */
export function ProjectSpaceSetting({
  group,
  members: allMembers,
}: {
  readonly group: SidebarProjectSnapshot;
  /** Every checkout of the logical project, whichever machine the panel is showing. */
  readonly members: readonly SidebarProjectGroupMember[];
}) {
  const gt = useGT();
  const config = useSidebarSpacesStore((state) => state.configs[group.projectKey]);
  const setSpaceEnabled = useSidebarSpacesStore((state) => state.setSpaceEnabled);
  const setHideGitControls = useSidebarSpacesStore((state) => state.setHideGitControls);
  const recordSettlementOutcome = useSidebarSpacesStore((state) => state.recordSettlementOutcome);
  const { environments } = useEnvironments();
  const writableIds = useEnvironmentsWithScope(allMembers, AuthSettingsWriteScope);
  const runScopedPlan = useRunScopedPlan();

  // No project hosts threads without a project; it always stays in Coding.
  if (group.isScratch) return null;
  const enabled = config?.enabled === true;
  const unapplied = config?.settlementUnapplied ?? [];

  // Results go to the store, not this component, so a notice outlives leaving Settings.
  const applyDefaults = () => {
    const environmentById = new Map(
      environments.map((environment) => [environment.environmentId, environment]),
    );
    return applySettlementDefaults({
      projectKey: group.projectKey,
      checkouts: allMembers.map((member) => {
        const environment = environmentById.get(member.environmentId);
        return {
          environmentId: member.environmentId,
          label: member.environmentLabel ?? environment?.label ?? member.environmentId,
          connected:
            environment?.connection.phase === "connected" && environment.serverConfig != null,
          writable: writableIds.has(member.environmentId),
        };
      }),
      readConfig: () => useSidebarSpacesStore.getState().configs[group.projectKey],
      write: async (environmentIds) => {
        const writable = new Set<string>(environmentIds);
        const members = allMembers.filter((member) => writable.has(member.environmentId));
        const outcome = await runScopedPlan(
          environments.filter((environment) => writable.has(environment.environmentId)),
          (current) =>
            planScopedSettingsPatch(
              {
                kind: "project",
                group,
                environmentId: null,
                label: group.displayName,
                members,
                environmentIds: [...new Set(members.map((member) => member.environmentId))],
              } satisfies ResolvedSettingsScope,
              current,
              SEPARATE_SPACE_SETTLEMENT_DEFAULTS,
            ),
        );
        return outcome?.failedEnvironments.map(({ environmentId, label }) => ({
          environmentId,
          label,
        }));
      },
      record: (outcome) => recordSettlementOutcome(group.projectKey, outcome),
    });
  };

  const toggle = (checked: boolean) => {
    setSpaceEnabled(group.projectKey, checked);
    if (checked) void applyDefaults();
  };

  return (
    <>
      <SettingsRow
        title={gt("Separate space")}
        description={gt(
          "Gives this project its own sidebar tab on this device and keeps it out of Coding and project pickers. The first time, it turns auto-settlement off for this project.",
        )}
        control={
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => toggle(Boolean(checked))}
            aria-label={gt("Separate space")}
          />
        }
      >
        {enabled && unapplied.length > 0 ? (
          <Alert variant="warning" className="mt-3">
            <AlertDescription>
              {gt(
                "Auto-settlement is still on for {checkouts}. Connect them and turn it off under Threads, or leave it.",
                { checkouts: unapplied.map((checkout) => checkout.label).join(", ") },
              )}
            </AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => void applyDefaults()}>
                {gt("Retry")}
              </Button>
            </AlertAction>
          </Alert>
        ) : null}
      </SettingsRow>
      {enabled ? (
        <SettingsRow
          className="ps-6"
          title={gt("Hide Git and worktree controls")}
          description={gt(
            "Tucks away branch, worktree and landing controls in this space. The machine picker stays, and new threads work in place.",
          )}
          control={
            <Switch
              checked={config.hideGitControls}
              onCheckedChange={(checked) => setHideGitControls(group.projectKey, Boolean(checked))}
              aria-label={gt("Hide Git and worktree controls")}
            />
          }
        />
      ) : null}
    </>
  );
}
