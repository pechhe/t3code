import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { InfinityIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { playKeyClick } from "~/lib/interfaceSounds";
import { cn } from "~/lib/utils";
import type { ThreadShell } from "~/types";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { DeviceLeverTrack } from "./device/DeviceLever";
import { persistentStatus, threadOwnsItsWork } from "./threadPersistent.logic";
import { useClientSettings } from "../../hooks/useSettings";
import type { ChatComposerProps } from "./ChatComposer";
import { shouldUseDeviceComposer } from "./device/deviceComposerMode.logic";

export function useComposerSwitches(
  props: Pick<
    ChatComposerProps,
    | "routeKind"
    | "activeThreadShell"
    | "routeThreadRef"
    | "canOperateThread"
    | "embedded"
    | "deviceEnvironmentSwitch"
  >,
  isMobileViewport: boolean,
  composerWidth: number | null,
) {
  const { routeKind, routeThreadRef, canOperateThread } = props;
  const vanillaUi = useClientSettings((settings) => settings.vanillaUi);
  const persistentShell =
    routeKind === "server" && props.activeThreadShell && threadOwnsItsWork(props.activeThreadShell)
      ? props.activeThreadShell
      : null;
  const deviceComposer = shouldUseDeviceComposer({
    hasPersistentSwitch: persistentShell !== null,
    vanillaUi,
    isMobileViewport,
    embedded: props.embedded,
    composerWidth,
    hasEnvironmentSwitch: Boolean(props.deviceEnvironmentSwitch),
  });
  const persistentControl = persistentShell ? (
    <ThreadPersistentButton
      key={`${routeThreadRef.environmentId}:${routeThreadRef.threadId}`}
      threadRef={routeThreadRef}
      shell={persistentShell}
      canOperate={canOperateThread}
      device={deviceComposer}
    />
  ) : null;
  return { deviceComposer, persistentControl };
}

/**
 * The composer's ∞ Persistent toggle, applied from the thread's next turn. It shows only the shell's
 * state: a press stays busy until the shell shows it or the connection drops, so presses can't race
 * and another device's change shows as it arrives. Key it by thread so no press carries over.
 */
function ThreadPersistentButton(props: {
  threadRef: ScopedThreadRef;
  shell: ThreadShell;
  canOperate: boolean;
  device: boolean;
}) {
  const gt = useGT();
  const { shell } = props;
  const setPersistent = useOrchestrationCommand(threadEnvironment.setPersistent, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);

  const on = shell.persistent === true;
  const status = persistentStatus(shell);

  const toggle = async () => {
    if (sending || !props.canOperate) return;
    const to = !on;
    playKeyClick(to ? "down" : "up");
    setSending(true);
    const result = await setPersistent({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, persistent: to },
    });
    setSending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: to ? gt`Couldn't turn Persistent on` : gt`Couldn't turn Persistent off`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
    }
  };

  const stateLabel =
    status === "working"
      ? gt({ context: "Persistent thread state" })`Working`
      : status === "held"
        ? gt({ context: "Persistent thread state" })`Held`
        : status === "resting"
          ? gt({ context: "Persistent thread state" })`Resting`
          : gt({ context: "Persistent thread state" })`Off`;
  const hint =
    status === "working"
      ? gt`Continuing its unfinished work.`
      : status === "held"
        ? gt`Waiting for you or a paused run before it continues.`
        : status === "resting"
          ? gt`Waiting for a task or a watched event.`
          : gt`Normal thread behaviour.`;
  const detail = on
    ? gt`Persistent stays on for this thread. Resting uses no model tokens.`
    : gt`Keep working across turns. May use more tokens.`;

  const timing = shell.arcRun
    ? gt`Changes apply next turn. The Arc controls continuation.`
    : shell.autonomousRun
      ? gt`Changes apply next turn. The run controls continuation.`
      : gt`Changes apply next turn.`;
  const control = {
    "aria-label": gt`Persistent`,
    "aria-description": `${stateLabel}. ${timing}`,
    "aria-busy": sending || undefined,
    "aria-disabled": !props.canOperate || undefined,
    "data-composer-persistent": status,
    onClick: () => void toggle(),
  };
  const icon = sending ? (
    <LoaderCircleIcon aria-hidden="true" className="motion-safe:animate-spin" />
  ) : (
    <InfinityIcon aria-hidden="true" />
  );

  return (
    <SharedTooltipTrigger
      render={
        props.device ? (
          <button
            {...control}
            type="button"
            role="switch"
            aria-checked={on}
            onPointerDown={(event) => event.preventDefault()}
            className={cn("device-switch device-persistent", !on && "device-switch--lower")}
          />
        ) : (
          <Button
            {...control}
            type="button"
            size="icon-xs"
            variant={on ? "default" : "ghost-muted"}
            aria-pressed={on}
            className={cn(
              status === "held" &&
                // oxlint-disable-next-line shadcn/no-restyle, shadcn/no-raw-colors -- Match the held amber lamp on the console.
                "border-amber-500 bg-amber-400 text-black hover:bg-amber-300",
            )}
          />
        )
      }
      label={
        <span className="flex max-w-64 flex-col gap-0.5">
          <span className="font-medium">
            {gt`Persistent`} · {sending ? gt`Saving…` : stateLabel}
          </span>
          <span>
            {hint} {detail}
          </span>
          <span className="text-muted-foreground">{timing}</span>
        </span>
      }
    >
      {props.device ? (
        <>
          {icon}
          <DeviceLeverTrack
            trackClassName="device-switch__track"
            thumbClassName="device-switch__thumb"
          />
        </>
      ) : (
        icon
      )}
    </SharedTooltipTrigger>
  );
}
