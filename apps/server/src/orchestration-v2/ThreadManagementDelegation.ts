/**
 * The fork's delegation behaviour for `ThreadManagementService`, kept out of upstream's file:
 * resuming tasks a Stop paused.
 */
import * as Effect from "effect/Effect";

import {
  CommandId,
  MessageId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";

import { PAUSED_TASK_RESUME_MESSAGE_PREFIX } from "./serverContinuation.ts";

const PAUSED_TASK_RESUME_TEXT =
  "Your parent thread was stopped, which interrupted you, and has now resumed. Before you continue, check any operation you had running when you were stopped (a landing, a background command, a delegated task) and whether it finished. Then carry on with your task.";

/** Continues each task a Stop of this thread paused, as a new task in its own conversation. */
export const resumePausedDelegatedTasks = Effect.fn("ThreadManagementService.resumeDelegatedTasks")(
  function* <E, E2>(input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly loadPausedTasks: Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, E>;
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E2>;
  }) {
    const subagents = yield* input.loadPausedTasks;
    const resumed = new Set<ThreadId>();
    for (const task of subagents) {
      if (task.origin !== "app_owned" || task.childThreadId === null) continue;
      const threadId = task.childThreadId;
      if (resumed.has(threadId)) continue;
      resumed.add(threadId);
      // A task that cannot resume keeps its mark, so the parent's next message tries again.
      yield* input
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:resume:${threadId}`),
          threadId,
          messageId: MessageId.make(
            `${PAUSED_TASK_RESUME_MESSAGE_PREFIX}${input.commandId}:${threadId}`,
          ),
          senderThreadId: input.threadId,
          text: PAUSED_TASK_RESUME_TEXT,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to resume a delegated task", {
              parentThreadId: input.threadId,
              threadId,
              error,
            }),
          ),
        );
    }
  },
);
