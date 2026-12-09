import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { threadHandoffEnvironment } from "../state/threadHandoff";
import { parseHandoffChoice } from "./chat/threadMoveDialog.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * Starts the move a move-dialog choice asked for (`handoffChoiceId`); the thread's banner shows
 * how it goes. `stopTurn` stops a running turn first.
 */
export async function startThreadHandoff(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  choice: string,
  options: { readonly stopTurn?: boolean } = {},
): Promise<void> {
  const target = parseHandoffChoice(choice);
  const result = await runAtomCommand(appAtomRegistry, threadHandoffEnvironment.start, {
    environmentId,
    input: {
      threadId,
      environmentId: target.environmentId as EnvironmentId,
      ...(target.projectId === undefined ? {} : { projectId: target.projectId as ProjectId }),
      ...(options.stopTurn === true ? { stopTurn: true } : {}),
    },
  });
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not move the thread")),
        description: String(squashAtomCommandFailure(result)),
      }),
    );
  }
}
