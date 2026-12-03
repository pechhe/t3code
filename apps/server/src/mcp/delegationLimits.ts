import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedAgent from "../agents/ManagedAgentService.ts";
import { unavailable } from "./threadAccess.ts";

const MAX_DELEGATION_DEPTH = 2;

/**
 * How many delegations a thread sits below a top-level thread. Counts `subagent` edges from the
 * server's lineage, starting from the depth a linked environment stated for a task it delegated
 * here; a fork sits at its source's depth. A launched thread has no parent, so it starts a fresh
 * count, visible in the sidebar.
 */
export const delegationDepth = Effect.fn("mcp.delegationDepth")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  shell: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "delegatedFrom">,
) {
  const seen = new Set<ThreadId>([shell.id]);
  let depth = 0;
  let current: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom"> = shell;
  while (true) {
    const lineage = current.lineage;
    if (lineage.parentThreadId === null) {
      depth += current.delegatedFrom?.depth ?? 0;
      break;
    }
    if (lineage.relationshipToParent === "subagent") depth += 1;
    if (depth >= MAX_DELEGATION_DEPTH || seen.has(lineage.parentThreadId)) break;
    seen.add(lineage.parentThreadId);
    const parent = yield* threads
      .getThreadShell(lineage.parentThreadId)
      .pipe(Effect.mapError(unavailable));
    if (parent === null) return yield* unavailable();
    current = parent;
  }
  return depth;
});

/** Refuses a thread already two delegations below a top-level thread, by every route that starts another agent. */
export const assertBelowDelegationLimit = Effect.fn("mcp.assertBelowDelegationLimit")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadShell">,
  shell: Pick<OrchestrationV2ThreadShell, "id" | "lineage" | "delegatedFrom">,
) {
  if ((yield* delegationDepth(threads, shell)) >= MAX_DELEGATION_DEPTH)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "This thread is at the delegation limit, two levels below a top-level thread, so it can't delegate, launch or schedule. Do the work yourself, or say in your result what is left for the thread that delegated you.",
    });
});

const NOT_DELEGATED_GUIDANCE =
  "Is this better as a delegated task? Use `delegate_task` for work this thread owns, including work in another project or repository (`target.projectId`) and a whole Spec (`implementer` with forgeItem). If delegating failed, report that rather than starting a thread.";

/** How far back the asking message may lie: wakes and notifications also start runs. */
const ASK_RUN_WINDOW = 20;
/** The user's latest messages a quote may come from, so a follow-up to the ask still counts. */
const ASK_MESSAGE_WINDOW = 2;

const comparable = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201b\u2032]/gu, "'")
    .replace(/[\u201c\u201d\u201f\u2033]/gu, '"')
    .replace(/[\u2013\u2014]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();

/** A quote the model wraps in quotes or ends with a full stop still matches the words. */
const comparableQuote = (quote: string) =>
  comparable(quote)
    .replace(/^["'`]+|["'`]+$/gu, "")
    .replace(/[.\u2026]+$/u, "")
    .trim();

/**
 * An agent inside a thread starts a top-level thread only when its user asked for one, shown by
 * quoting the user's latest message; an outside client, with no calling thread, needs no quote.
 */
export const requireUserAsked = Effect.fn("mcp.requireUserAsked")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  caller: { readonly id: ThreadId } | undefined,
  userAsked: string | undefined,
) {
  if (caller === undefined) return;
  const quote = comparableQuote(userAsked ?? "");
  if (quote === "")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${NOT_DELEGATED_GUIDANCE} A new top-level thread needs the user to ask for one: quote their words in \`userAsked\`.`,
    });
  const { runs } = yield* threads
    .getThreadRecords(caller.id, ["runs"], { latestRunLimit: ASK_RUN_WINDOW })
    .pipe(Effect.mapError(unavailable));
  const { messages } =
    runs.length === 0
      ? { messages: [] }
      : yield* threads
          .getThreadRecords(caller.id, ["messages"], {
            messageRoles: ["user"],
            messageRunIds: runs.map((run) => run.id),
          })
          .pipe(Effect.mapError(unavailable));
  const asked = messages
    .filter((message) => message.notification === undefined && !message.delegatedCompletion)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    )
    .slice(0, ASK_MESSAGE_WINDOW)
    .some((message) => comparable(message.text).includes(quote));
  if (!asked)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`userAsked\` must quote the user's latest message word for word, and those words are not there. ${NOT_DELEGATED_GUIDANCE}`,
    });
});

/**
 * A thread whose delegation stance is implement starts no separate thread either; an outside
 * client, with no calling thread, is not refused.
 */
export const refuseImplementStance = Effect.fn("mcp.refuseImplementStance")(function* (
  caller: { readonly id: ThreadId } | undefined,
  /** Whether this call only replays work already accepted, which Implement lets through. */
  replaysAccepted?: Effect.Effect<boolean, OrchestratorMcpFailure>,
) {
  if (caller === undefined) return;
  // Without managed agents a thread has no stance, as with its stance note.
  const managed = yield* Effect.serviceOption(ManagedAgent.ManagedAgentService);
  if (Option.isNone(managed)) return;
  yield* managed.value
    .assertLaunchAllowed({ threadId: caller.id })
    .pipe(
      Effect.catch((error) =>
        (replaysAccepted ?? Effect.succeed(false)).pipe(
          Effect.flatMap((replays) =>
            replays
              ? Effect.void
              : Effect.fail(
                  new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
                ),
          ),
        ),
      ),
    );
});

/** The quoted ask is logged on the server: no thread record carries it and none should. */
export const logUserAsked = (input: {
  readonly launchedFrom: ThreadId;
  readonly threadId: ThreadId;
  readonly userAsked: string | undefined;
}) =>
  input.userAsked === undefined
    ? Effect.void
    : Effect.logInfo("orchestrator-mcp.thread.launched-instead-of-delegated", {
        launchedFrom: input.launchedFrom,
        threadId: input.threadId,
        userAsked: input.userAsked,
      });
