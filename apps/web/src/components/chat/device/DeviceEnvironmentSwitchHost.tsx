import { useAtomValue } from "@effect/atom-react";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isDelegatedTaskThread, type EnvironmentId } from "@t3tools/contracts";
import { useState, type ComponentProps } from "react";

import { environmentOption } from "../../../hooks/useLogicalProjectEnvironments";
import { useClientSettings } from "../../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../../state/environments";
import { threadHandoffEnvironment } from "../../../state/threadHandoff";
import type { EnvironmentOption } from "../../BranchToolbar.logic";
import { ThreadMoveDialog } from "../ThreadMoveDialog";
import { DeviceEnvironmentSwitch } from "./DeviceEnvironmentSwitch";
import { leverEnvironments } from "./leverEnvironments.logic";

type SwitchProps = ComponentProps<typeof DeviceEnvironmentSwitch>;
type MoveDialogProps = ComponentProps<typeof ThreadMoveDialog>;

export function DeviceEnvironmentSwitchHost({
  moveDialog,
  ...switchProps
}: SwitchProps & { moveDialog: MoveDialogProps | null }) {
  return (
    <>
      <DeviceEnvironmentSwitch {...switchProps} />
      {moveDialog ? <ThreadMoveDialog {...moveDialog} /> : null}
    </>
  );
}

/**
 * The machine lever leading the device composer's controls, with its move dialog; null when
 * the project has one machine, on phones, in side panels and in vanilla mode.
 */
export function useDeviceEnvironmentSwitch(
  input: Parameters<typeof useDeviceEnvironmentSwitchProps>[0],
) {
  const vanillaUi = useClientSettings((settings) => settings.vanillaUi);
  const props = useDeviceEnvironmentSwitchProps({ ...input, hidden: input.hidden || vanillaUi });
  return props ? <DeviceEnvironmentSwitchHost {...props} /> : null;
}

function useDeviceEnvironmentSwitchProps({
  hidden,
  switchLocked,
  logicalProjectEnvironments,
  environments,
  primaryEnvironmentId,
  leverEnvironmentId,
  loadBalancingSettings,
  canAutoBalanceEnvironments,
  balancedEnvironmentId,
  environmentBalanceState,
  activeThreadShell,
  supportsPeerLinks,
  routeThreadKey,
  onEnvironmentChange,
}: {
  hidden: boolean;
  switchLocked: boolean;
  logicalProjectEnvironments: readonly EnvironmentOption[];
  environments: readonly EnvironmentPresentation[];
  primaryEnvironmentId: EnvironmentId | null;
  leverEnvironmentId: EnvironmentId | null | undefined;
  loadBalancingSettings: {
    loadBalancingEnabled: boolean;
    loadBalancingWeights: Readonly<Record<string, number>>;
  };
  canAutoBalanceEnvironments: boolean;
  balancedEnvironmentId: EnvironmentId | null;
  environmentBalanceState: SwitchProps["balanceState"];
  activeThreadShell: EnvironmentThreadShell | null;
  supportsPeerLinks: boolean;
  routeThreadKey: string;
  onEnvironmentChange: SwitchProps["onChange"];
}) {
  // A started thread retains a locked readout even if its project lives on just one machine.
  const switchEnvironments = (() => {
    if (hidden) return null;
    const candidates =
      logicalProjectEnvironments.length >= 2 || !switchLocked
        ? logicalProjectEnvironments
        : environments.map((environment) =>
            environmentOption(environment, environment.environmentId, null, primaryEnvironmentId),
          );
    return leverEnvironments(
      candidates,
      leverEnvironmentId,
      loadBalancingSettings.loadBalancingWeights,
    );
  })();
  const autoBalanceOnSwitch =
    !!switchEnvironments &&
    !switchLocked &&
    canAutoBalanceEnvironments &&
    loadBalancingSettings.loadBalancingEnabled;
  const balanceTarget = autoBalanceOnSwitch ? balancedEnvironmentId : null;
  const balanceState = autoBalanceOnSwitch ? environmentBalanceState : undefined;
  const balancedEnvironmentLabel =
    balanceState === "override"
      ? (switchEnvironments?.find((environment) => environment.environmentId === balanceTarget)
          ?.label ?? null)
      : null;
  // Keep the dialog key with ChatView when the composer or lever is hidden.
  const canStartMove = useAtomValue(
    threadHandoffEnvironment.start.permissionAtom(activeThreadShell?.environmentId ?? null),
  );
  const [moveDialogThreadKey, setMoveDialogThreadKey] = useState<string | null>(null);
  const leverSource = switchEnvironments?.find(
    (environment) => environment.environmentId === leverEnvironmentId,
  );
  const leverOther = switchEnvironments?.find(
    (environment) => environment.environmentId !== leverEnvironmentId,
  );
  const movableShell =
    switchLocked &&
    canStartMove &&
    activeThreadShell != null &&
    supportsPeerLinks &&
    !isDelegatedTaskThread(activeThreadShell) &&
    (activeThreadShell.handoff == null || activeThreadShell.handoff.state === "failed")
      ? activeThreadShell
      : null;
  return switchEnvironments && leverEnvironmentId
    ? {
        environments: switchEnvironments,
        environmentId: leverEnvironmentId,
        locked: switchLocked,
        ...(balanceState ? { balanceState } : {}),
        ...(balancedEnvironmentLabel ? { balancedEnvironmentLabel } : {}),
        onChange: onEnvironmentChange,
        ...(movableShell && leverOther
          ? { onMove: () => setMoveDialogThreadKey(routeThreadKey) }
          : {}),
        moveDialog:
          movableShell && leverOther && moveDialogThreadKey === routeThreadKey
            ? {
                environmentId: movableShell.environmentId,
                threadId: movableShell.id,
                sourceLabel: leverSource?.label ?? movableShell.environmentId,
                target: leverOther,
                running: threadRuntimeIsActive(movableShell.runtime),
                onClose: () => setMoveDialogThreadKey(null),
              }
            : null,
      }
    : null;
}
