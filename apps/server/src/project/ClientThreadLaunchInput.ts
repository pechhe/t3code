import type { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts";

import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";

/** A client's launch request as the launch service reads it. */
export function clientThreadLaunchInput(
  input: OrchestrationV2ThreadLaunchInput,
  workspaceStrategy: OrchestrationV2ThreadLaunchInput["workspaceStrategy"] = input.workspaceStrategy,
): ThreadLaunchService.ThreadLaunchInput {
  return {
    commandId: input.commandId,
    ...(input.stanceChoice === undefined ? {} : { stanceChoice: input.stanceChoice }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.reuseExistingThread === undefined
      ? {}
      : { reuseExistingThread: input.reuseExistingThread }),
    projectId: input.projectId,
    title: input.title,
    ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    workspaceStrategy,
    // Clients offer no checkout choice in a SlipJay project.
    rootIsDefault: true,
    ...(input.group === undefined ? {} : { group: input.group }),
    ...(input.initialMessage === undefined
      ? {}
      : {
          initialMessage: {
            ...(input.initialMessage.messageId === undefined
              ? {}
              : { messageId: input.initialMessage.messageId }),
            text: input.initialMessage.text,
            attachments: input.initialMessage.attachments,
            ...(input.initialMessage.context === undefined
              ? {}
              : { context: input.initialMessage.context }),
          },
        }),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
  };
}
