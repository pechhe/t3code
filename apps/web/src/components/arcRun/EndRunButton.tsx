import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Ends the thread's bounded run, Arc or task, before its deadline. Persistent is unaffected. */
export function EndRunButton(props: { threadRef: ScopedThreadRef; canOperate: boolean }) {
  const gt = useGT();
  const setAutonomousRun = useOrchestrationCommand(threadEnvironment.setAutonomousRun, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);
  const end = async () => {
    setSending(true);
    const result = await setAutonomousRun({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, op: "end" },
    });
    setSending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't end this run`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
    }
  };
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={!props.canOperate || sending}
      onClick={() => void end()}
    >
      {gt`End run`}
    </Button>
  );
}
