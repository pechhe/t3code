import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { InfinityIcon } from "lucide-react";
import { useState } from "react";

import { playKeyClick } from "~/lib/interfaceSounds";
import { cn } from "~/lib/utils";
import { useThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { persistentStatus, threadOwnsItsWork } from "./threadPersistent.logic";

/**
 * The header's ∞ Persistent toggle, applied from the thread's next turn. It shows only the shell's
 * state: a press stays busy until the shell shows it or the connection drops, so presses can't race
 * and another device's change shows as it arrives. Key it by thread so no press carries over.
 */
export function ThreadPersistentButton(props: { threadRef: ScopedThreadRef; canOperate: boolean }) {
  const gt = useGT();
  const shell = useThreadShell(props.threadRef);
  const setPersistent = useOrchestrationCommand(threadEnvironment.setPersistent, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);

  // Children, side chats and moved threads answer to someone else, so the server refuses them.
  if (shell == null || !threadOwnsItsWork(shell)) return null;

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

  return (
    <SharedTooltipTrigger
      side="bottom"
      render={
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={gt`Persistent`}
          aria-pressed={on}
          aria-busy={sending || undefined}
          disabled={!props.canOperate}
          onClick={() => void toggle()}
          className={cn(
            "shrink-0 [-webkit-app-region:no-drag]",
            on &&
              status !== "held" &&
              // oxlint-disable-next-line shadcn/no-restyle -- The approved pressed treatment, as the Unattended button had.
              "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
            status === "held" &&
              // oxlint-disable-next-line shadcn/no-restyle, shadcn/no-raw-colors -- The held treatment the paused run button had.
              "border-amber-500/40 bg-amber-500/10 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400",
          )}
        />
      }
      label={
        <span className="flex max-w-64 flex-col gap-0.5">
          <span>
            <span className="font-medium">{stateLabel}</span>
            {" · "}
            {hint}
          </span>
          <span className="text-muted-foreground">{detail}</span>
        </span>
      }
    >
      <InfinityIcon aria-hidden="true" />
      {gt`Persistent`}
    </SharedTooltipTrigger>
  );
}
