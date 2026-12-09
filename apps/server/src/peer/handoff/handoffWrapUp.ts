import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadHandoffWrapUp,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

/** How long a move waits for its delegated tasks to hand off before it stops the rest. */
export const WRAP_UP_BOUND = Duration.minutes(10);

type Task = Pick<
  OrchestrationV2Subagent,
  "id" | "origin" | "status" | "childThreadId" | "remoteChild"
>;

/** The thread's delegated tasks still working: each is asked to wrap up before the thread moves. */
export const workingTasks = <T extends Task>(subagents: ReadonlyArray<T>): ReadonlyArray<T> =>
  subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      (task.childThreadId !== null || task.remoteChild !== undefined),
  );

/** What a working task is told when the thread that delegated it is about to move. */
export const wrapUpRequest = (label: string) =>
  [
    `The thread that delegated this task is moving to ${label}. Wrap up now: stop at a safe point, and wrap up or stop any subagents of your own.`,
    "Then end your turn with a handoff the agent there can act on without you: what you did, what is left, where your work is (workspace, commit or branch, and whether it is pushed or landed), and anything it needs to know or decide.",
  ].join("\n\n");

/** What a task still working is told when the move it was wrapping up for is off. */
export const carryOnMessage =
  "The move is off: the thread that delegated this task is staying here. Carry on with your task as before.";

export const wrapUpOverdue = (
  wrapUp: OrchestrationV2ThreadHandoffWrapUp,
  now: DateTime.Utc,
  bound: Duration.Duration = WRAP_UP_BOUND,
) =>
  Duration.isGreaterThanOrEqualTo(
    DateTime.distance(DateTime.makeUnsafe(wrapUp.requestedAt), now),
    bound,
  );
