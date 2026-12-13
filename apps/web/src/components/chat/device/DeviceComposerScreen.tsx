import {
  compactAtBounds as contractsCompactAtBounds,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { readEnvironmentSupportsCompactAt } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import type { ChatComposerProps } from "../ChatComposer";
import { providerSupportsManualCompaction } from "../compaction.logic";
import { providerHasBlackhole } from "./blackholeStatus.logic";
import { DeviceContextBar } from "./DeviceContextBar";

/**
 * The device's lit screen under the prompt: context use, the compact-at line, compact-on-send
 * and the Pi Blackhole glyph, wired to the composer's thread.
 */
export function DeviceComposerScreen(props: {
  composer: ChatComposerProps;
  selectedProvider: ProviderDriverKind;
  selectedProviderEntry: ProviderInstanceEntry | undefined;
  selectedProviderStatus: ServerProvider | null;
  selectedProviderSlashCommands: ServerProvider["slashCommands"];
  providerInstanceId: ProviderInstanceId | undefined;
  noProviderAvailable: boolean;
  compactDisabled: boolean;
  onCompact: () => void;
  compactBeforeSendTokens: number | null;
}) {
  const { composer, noProviderAvailable } = props;
  const routeThreadRef: ScopedThreadRef = composer.routeThreadRef;
  const navigate = useNavigate();
  const setCompactAt = useOrchestrationCommand(threadEnvironment.setCompactAt, {
    label: "thread compact-at point",
  });
  const usage = composer.contextWindow ?? null;
  const compactDisabledReason =
    composer.compactDisabledReason ??
    (noProviderAvailable ? "Compacting is unavailable right now" : null);
  const compactCommandAvailable = providerSupportsManualCompaction(props.selectedProviderEntry);
  const onCompactAtChange =
    composer.routeKind === "server" &&
    readEnvironmentSupportsCompactAt(routeThreadRef.environmentId)
      ? (compactAt: number | null) =>
          void setCompactAt({
            environmentId: routeThreadRef.environmentId,
            input: { threadId: routeThreadRef.threadId, compactAt },
          })
      : undefined;
  const onOpenProviderSettings = () => {
    const instanceId = props.providerInstanceId;
    void navigate({
      to: "/settings/providers",
      search: {
        environmentId: routeThreadRef.environmentId,
        ...(instanceId ? { instanceId } : {}),
      },
    });
  };
  return (
    <DeviceContextBar
      threadKey={`${routeThreadRef.environmentId}:${routeThreadRef.threadId}`}
      thread={routeThreadRef}
      usage={usage}
      extensionStatuses={composer.extensionStatuses}
      blackholeInstalled={providerHasBlackhole(
        props.selectedProviderStatus?.driver,
        props.selectedProviderSlashCommands,
      )}
      compactionSavings={composer.blackholeCompactionSavings}
      onRunBlackholeCommand={
        props.selectedProviderStatus?.driver === "pi" ? composer.onRunBlackholeCommand : undefined
      }
      threadCompactAt={composer.activeThreadShell?.compactAt ?? null}
      compactAtBounds={
        usage ? contractsCompactAtBounds(props.selectedProvider, usage.maxTokens) : null
      }
      onCompactAtChange={onCompactAtChange}
      onOpenProviderSettings={onOpenProviderSettings}
      compacting={composer.isCompacting}
      compactDisabled={props.compactDisabled}
      compactDisabledReason={compactDisabledReason}
      {...(compactCommandAvailable ? { onCompact: props.onCompact } : {})}
      compactBeforeSendTokens={props.compactBeforeSendTokens}
      compactionModelName={composer.resumeCompactionModelName}
      keepFullHistory={composer.keepFullHistory}
      onToggleKeepFullHistory={composer.onToggleKeepFullHistory}
      canOperateThread={composer.canOperateThread}
    />
  );
}
