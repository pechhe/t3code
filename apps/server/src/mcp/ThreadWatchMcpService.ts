import type {
  CommandId,
  OrchestrationV2ParkedWaitTarget,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadTimelineItem,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { parseForgeReference } from "@t3tools/shared/forgeLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RUN_WAIT_DEADLINE_REFUSAL, runWaitDeadlineRefusal } from "../orchestration-v2/arcRun.ts";
import { DEFAULT_WAIT_MS, parkedWaitTargetsEqual } from "../orchestration-v2/parkedWait.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  decideThreadWatch,
  queuedThreadWatchWakes,
  threadWatchRefusal,
  watchedThreadRecords,
} from "../orchestration-v2/threadWatch.ts";
import * as SlipJayLandings from "../project/SlipJayLandings.ts";
import type * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import { type McpInvocationScope, requireThreadScope } from "./McpInvocationContext.ts";
import type { OrchestratorMcpServiceShape } from "./OrchestratorMcpService.ts";

interface Dependencies {
  readonly threadManagement: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadShell" | "getThreadRecords" | "dispatch"
  >;
  readonly forgeWorkItems: ForgeWorkItems.ForgeWorkItems["Service"];
  readonly slipJay: Option.Option<SlipJayLandings.SlipJayLandings["Service"]>;
  readonly failure: (
    code: OrchestratorMcpFailure["code"],
    message: string,
  ) => OrchestratorMcpFailure;
  readonly errorMessage: (error: unknown) => string;
  readonly isThreadManagementError: (error: unknown) => boolean;
  readonly threadManagementFailure: (error: unknown) => OrchestratorMcpFailure;
  readonly loadWatchWakeRecords: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRecords<"runs" | "messages">, OrchestratorMcpFailure>;
  readonly pageIncludesRunResult: (input: {
    readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
    readonly target: ProjectionRecords<"messages" | "turnItems" | "providerTurns">;
    readonly run: OrchestrationV2Run;
  }) => boolean;
  readonly requireCapability: (
    scope: McpInvocationScope,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly requireProject: (
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly workspaceRoot: string }, OrchestratorMcpFailure>;
  readonly requestKey: (clientRequestId: string | undefined) => Effect.Effect<string>;
  readonly stableCommandId: (input: {
    readonly scope: McpInvocationScope;
    readonly requestKey: string;
    readonly operation: string;
  }) => CommandId;
}

export const make = ({
  threadManagement,
  forgeWorkItems,
  slipJay,
  failure,
  errorMessage,
  isThreadManagementError,
  threadManagementFailure,
  loadWatchWakeRecords,
  pageIncludesRunResult,
  requireCapability,
  requireProject,
  requestKey,
  stableCommandId,
}: Dependencies) => {
  /** Why T3 cannot tell when `target` reaches Production, if it cannot. */
  const productionRefusal = Effect.fn("OrchestratorMcpService.productionRefusal")(function* (
    watcher: { readonly projectId: ProjectId; readonly worktreePath: string | null },
    target: Extract<OrchestrationV2ParkedWaitTarget, { readonly kind: "production" }>,
  ) {
    if (!/^[0-9a-f]{7,64}$/i.test(target.commitId)) {
      return "Name the published commit by its hexadecimal id.";
    }
    const projectId = target.projectId ?? watcher.projectId;
    const project = yield* requireProject(projectId);
    return yield* SlipJayLandings.productionWaitRefusal(slipJay, {
      projectId,
      checkouts: [
        ...(projectId === watcher.projectId && watcher.worktreePath !== null
          ? [watcher.worktreePath]
          : []),
        project.workspaceRoot,
      ],
    });
  });

  /** The Build item a landing published `commitId` for, as clients name it; else none. */
  const productionSubject = Effect.fn("OrchestratorMcpService.productionSubject")(function* (
    threadId: ThreadId,
    commitId: string,
  ) {
    if (Option.isNone(slipJay)) return undefined;
    const landings = yield* slipJay.value.landings;
    const spec = landings.find(
      (landing) =>
        landing.commitId !== undefined &&
        (landing.commitId.startsWith(commitId) || commitId.startsWith(landing.commitId)),
    )?.spec;
    if (spec === undefined) return undefined;
    const found = yield* forgeWorkItems.mentions({ threadId, numbers: [spec] }).pipe(Effect.option);
    const ref = Option.getOrUndefined(found)?.items.find((view) => view.number === spec)?.item?.ref;
    return ref ?? `Build #${spec}`;
  });

  const acknowledgeRead = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    watcher: Pick<OrchestrationV2ThreadProjection["thread"], "parkedWaits"> | undefined,
    watchedThreadId: ThreadId,
    input: OrchestratorMcpThreadReadInput,
    items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  ) {
    // Reading the result a wait would wake the caller with ends the wait, so the wake cannot
    // arrive after the caller has moved on.
    const callerWatches = watcher?.parkedWaits ?? [];
    const callerWatchesTarget = callerWatches.some(
      (watch) => watch.target.kind === "thread" && watch.target.threadId === watchedThreadId,
    );
    if (
      watcher !== undefined &&
      scope.thread !== undefined &&
      (input.textOffset ?? 0) === 0 &&
      (callerWatchesTarget ||
        (callerWatches.length > 0 &&
          queuedThreadWatchWakes(
            yield* loadWatchWakeRecords(scope.thread.threadId),
            watchedThreadId,
          ).length > 0))
    ) {
      const watched = yield* threadManagement
        .getThreadRecords(watchedThreadId, watchedThreadRecords.fields, watchedThreadRecords.filter)
        .pipe(Effect.mapError(threadManagementFailure));
      const decision = decideThreadWatch(watched);
      if (decision !== undefined && "resultRun" in decision) {
        const resultRecords = yield* threadManagement
          .getThreadRecords(watchedThreadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [decision.resultRun.id],
            turnItemRunIds: [decision.resultRun.id],
            turnItemTypes: ["assistant_message", "error"],
            providerTurnAttemptIds:
              decision.resultRun.activeAttemptId === null
                ? []
                : [decision.resultRun.activeAttemptId],
          })
          .pipe(Effect.mapError(threadManagementFailure));
        if (
          pageIncludesRunResult({
            items,
            target: resultRecords,
            run: decision.resultRun,
          })
        ) {
          yield* threadManagement
            .dispatch({
              type: "thread.thread-watch",
              commandId: stableCommandId({
                scope,
                requestKey: yield* requestKey(undefined),
                operation: "thread-read-unwatch",
              }),
              threadId: scope.thread.threadId,
              watchedThreadId: watchedThreadId,
              watching: false,
            })
            .pipe(
              Effect.mapError((error) =>
                isThreadManagementError(error)
                  ? threadManagementFailure(error)
                  : failure(
                      "orchestration_error",
                      `Unable to end the watch on thread ${watchedThreadId}: ${errorMessage(error)}`,
                    ),
              ),
            );
        }
      }
    }
  });

  const watchThread: OrchestratorMcpServiceShape["watchThread"] = Effect.fn(
    "OrchestratorMcpService.watchThread",
  )(function* (scope, input, watching, remote) {
    yield* requireCapability(scope);
    const { thread } = yield* requireThreadScope(scope, watching ? "watch" : "unwatch");
    const watcher = yield* threadManagement
      .getThreadShell(thread.threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (watcher === null || watcher.deletedAt !== null) {
      return yield* failure("thread_not_found", `Thread ${thread.threadId} was not found.`);
    }
    const watchCommandId = stableCommandId({
      scope,
      requestKey: yield* requestKey(undefined),
      operation: watching ? "watch" : "unwatch",
    });
    const dispatchWatch = (command: Parameters<typeof threadManagement.dispatch>[0]) =>
      threadManagement.dispatch(command).pipe(
        Effect.mapError((error) => {
          if (
            error._tag === "OrchestratorDispatchError" &&
            error.cause === RUN_WAIT_DEADLINE_REFUSAL
          )
            return failure("invalid_request", RUN_WAIT_DEADLINE_REFUSAL);
          return isThreadManagementError(error)
            ? threadManagementFailure(error)
            : failure("orchestration_error", `Unable to update watch: ${errorMessage(error)}`);
        }),
      );
    if (input.target.kind === "owner") {
      const question = input.target.question;
      yield* dispatchWatch({
        type: "thread.thread-watch",
        commandId: watchCommandId,
        threadId: watcher.id,
        target: { kind: "owner", ...(question === undefined ? {} : { question }) },
        watching,
      });
      return {
        target: { kind: "owner" as const, ...(question === undefined ? {} : { question }) },
        watching,
        wasWatching: watcher.ownerWait !== undefined,
      };
    }
    if (watching) {
      const refusal = runWaitDeadlineRefusal(watcher, yield* DateTime.now);
      if (refusal !== undefined) return yield* failure("invalid_request", refusal);
    }
    // A watch keeps the canonical number, however the agent named the item.
    const named = input.target;
    const resolveNumber = (reference: string) =>
      forgeWorkItems.resolve(reference).pipe(
        Effect.map((item) => item.number),
        Effect.mapError((error) => failure("invalid_request", error.message)),
      );
    // Stopping a watch never needs Weave for a number, and a ref is matched against the
    // watched items' cached refs first.
    const unwatchNumber = Effect.fnUntraced(function* (reference: string) {
      const parsed = parseForgeReference(reference);
      if (parsed?.kind === "number") return parsed.number;
      const watched = (watcher.parkedWaits ?? []).flatMap((watch) =>
        watch.target.kind === "build_item" ? [watch.target.number] : [],
      );
      if (parsed?.kind === "ref" && watched.length > 0) {
        const found = yield* forgeWorkItems
          .mentions({ threadId: watcher.id, numbers: watched })
          .pipe(Effect.option);
        const match = Option.getOrUndefined(found)?.items.find(
          (view) => view.item?.ref?.toUpperCase() === parsed.ref,
        );
        if (match !== undefined) return match.number;
      }
      return yield* resolveNumber(reference);
    });
    const target: OrchestrationV2ParkedWaitTarget =
      named.kind === "thread"
        ? {
            kind: "thread",
            threadId: named.threadId,
            // Naming this environment is naming no other.
            ...(named.environmentId === undefined || named.environmentId === scope.environmentId
              ? {}
              : { environmentId: named.environmentId }),
          }
        : named.kind !== "build_item"
          ? named
          : {
              kind: "build_item",
              until: named.until,
              number:
                typeof named.number === "number"
                  ? named.number
                  : watching
                    ? yield* resolveNumber(named.number)
                    : yield* unwatchNumber(named.number),
            };
    const wasWatching = (watcher.parkedWaits ?? []).some((wait) =>
      parkedWaitTargetsEqual(wait.target, target),
    );
    let title: string | undefined;
    let label: string | undefined;
    if (watching) {
      const refusal = threadWatchRefusal(
        watcher,
        target.kind === "thread" && target.environmentId === undefined
          ? target.threadId
          : undefined,
      );
      if (refusal !== undefined) return yield* failure("invalid_request", refusal);
      if (target.kind === "production") {
        const refusalOfProduction = yield* productionRefusal(watcher, target);
        if (refusalOfProduction !== undefined) {
          return yield* failure("invalid_request", refusalOfProduction);
        }
        title = yield* productionSubject(watcher.id, target.commitId);
      } else if (target.kind === "landing") {
        title = `Landing ${target.operationId}`;
      } else if (target.kind === "thread" && target.environmentId !== undefined) {
        if (remote === undefined)
          return yield* failure(
            "invalid_request",
            "A thread in another environment is watched through the watch tool.",
          );
        title = remote.title;
      } else if (target.kind === "thread") {
        const watched = yield* threadManagement
          .getThreadShell(target.threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (watched === null || watched.deletedAt !== null) {
          return yield* failure(
            "thread_not_found",
            `Thread ${target.threadId} is not in this environment. To watch a thread in a linked environment, name it with environmentId.`,
          );
        }
      } else if (target.kind === "build_item") {
        const connection = yield* forgeWorkItems.connected.pipe(
          Effect.mapError((error) => failure("invalid_request", error.message)),
        );
        if (!connection.connected)
          return yield* failure(
            "invalid_request",
            "T3 is not connected to Weave, so it cannot watch Build items.",
          );
        // A mistyped number would otherwise wait forever; an unreachable Weave is retried by the sweep.
        const found = yield* forgeWorkItems
          .mentions({ threadId: watcher.id, numbers: [target.number] })
          .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
        const view = found.items.find((candidate) => candidate.number === target.number);
        label = view?.item?.ref ?? `#${target.number}`;
        if (view === undefined && found.unavailable !== true)
          return yield* failure(
            "invalid_request",
            `Build ${label} is not a Spec or Ticket T3's Weave can see.`,
          );
        title = view?.item?.title.trim() || `Build #${target.number}`;
        // A wait's title is a subject clients set in "{title} is unblocked".
        if (view?.item?.ref != null) title = view.item.ref;
      }
    }
    const expectedMinutes =
      target.kind === "time" ? undefined : (input.expectedMinutes ?? DEFAULT_WAIT_MS / 60_000);
    yield* dispatchWatch({
      type: "thread.thread-watch",
      commandId: watchCommandId,
      threadId: watcher.id,
      target,
      ...(title === undefined ? {} : { title }),
      watching,
      ...(watching ? { requestedByAgent: true as const } : {}),
      ...(watching && expectedMinutes !== undefined
        ? { expectedMs: expectedMinutes * 60_000 }
        : {}),
      ...(watching && input.note !== undefined ? { note: input.note } : {}),
    });
    if (!watching) {
      return { target, ...(label === undefined ? {} : { label }), watching, wasWatching };
    }
    const after = yield* threadManagement
      .getThreadShell(watcher.id)
      .pipe(Effect.mapError(threadManagementFailure));
    const started = after?.parkedWaits?.find((wait) => parkedWaitTargetsEqual(wait.target, target));
    return {
      target,
      ...(label === undefined ? {} : { label }),
      watching,
      wasWatching,
      ...(started?.givesUpAt === undefined ? {} : { givesUpAt: started.givesUpAt }),
    };
  });

  return { acknowledgeRead, watchThread };
};
