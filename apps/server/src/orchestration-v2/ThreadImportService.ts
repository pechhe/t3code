import {
  CommandId,
  EventId,
  MessageId,
  threadMoveMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

/** An import whose project here is already resolved, a No project (`scratch`) one included. */
export type ThreadImportInput = Omit<OrchestratorMcpThreadImportInput, "projectId" | "scratch"> & {
  readonly projectId: ProjectId;
};

type ThreadWaitCommand = Extract<
  Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
  { readonly type: "thread.thread-watch" | "thread.pull-request.watch" }
>;

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: <E = never>(
      input: ThreadImportInput & {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: Effect.Effect<ImportedWorkspace, E>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError | E>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

/**
 * The thread an import of `source` creates here, the same on every retry and on either side of
 * a move, so the moving side can ask whether it landed.
 */
export const importedThreadId = Effect.fn("ThreadImportService.importedThreadId")(function* (
  source: OrchestratorMcpThreadImportInput["source"],
) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${source.environmentId}\n${source.threadId}\n${source.handoffId}`),
    )
    .pipe(Effect.orDie);
  return ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`);
});

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const imports = yield* KeyedLock.make<ThreadId>();

  const historyEvents = (
    threadId: ThreadId,
    messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>,
    /** How many messages the history already holds. */
    offset = 0,
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, position) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index: offset + position,
        message,
      }),
    );

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source).pipe(
      Effect.provideService(Digest.Digest, crypto),
    );
    // A resend waits for an import still running and reuses its thread and workspace.
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let landed = existing;
        if (existing === null) {
          const workspace = input.workspace === undefined ? undefined : yield* input.workspace;
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            ...(input.group ? { group: input.group } : {}),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          landed = yield* sink
            .write({
              events: [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: input.modelSelection.instanceId,
                  occurredAt: now,
                  payload: thread,
                },
                ...historyEvents(threadId, input.messages),
              ],
            })
            .pipe(
              Effect.as(null),
              // A concurrent retry may have written the same events first.
              Effect.catchCause((cause) =>
                threads.getThreadShell(threadId).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (raced): raced is NonNullable<typeof raced> => raced !== null,
                    () => Effect.failCause(cause),
                  ),
                  // The thread that won keeps its own checkout; this attempt's is undone.
                  Effect.tap(() => workspace?.undo ?? Effect.void),
                ),
              ),
              // The checkout was made for a thread that now does not exist.
              Effect.tapError(() => workspace?.undo ?? Effect.void),
              // An interrupt can land after the write committed; the thread then owns the checkout.
              Effect.onInterrupt(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) =>
                    written === null ? (workspace?.undo ?? Effect.void) : Effect.void,
                  ),
                  // A lookup that fails says nothing about the write: keep the checkout.
                  Effect.ignore,
                ),
              ),
              Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
            );
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        return landed === null;
      }),
    );
    const skipped = yield* keepWaits(threadId, input);
    // A wait this environment could not recreate is the agent's to set up again, so it is told.
    const told = (text: string) =>
      skipped.length === 0
        ? text
        : `${text}\n\nThese waits could not move with the thread and need setting up again: ${skipped.join("; ")}.`;
    // The notice closes the history once the waits are known and starts no run. A resend after a
    // lost answer writes it if the first attempt did not get that far.
    if (input.notice !== undefined) {
      const noticeId = MessageId.make(
        `${threadId}:${String(input.messages.length).padStart(6, "0")}`,
      );
      const written = yield* threads.getThreadRecords(threadId, ["messages"]).pipe(
        Effect.map((records) => records.messages.some((message) => message.id === noticeId)),
        Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
      );
      if (!written) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sink
          .write({
            events: historyEvents(
              threadId,
              [{ role: "user", text: told(input.notice), createdAt: at, byAgent: true }],
              input.messages.length,
            ),
          })
          .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
      }
    }
    const runId = yield* startContinuation(threadId, {
      ...input,
      ...(input.continuationPrompt === undefined
        ? {}
        : { continuationPrompt: told(input.continuationPrompt) }),
    });
    return { threadId, projectId: input.projectId, created, runId };
  });

  /**
   * Recreates the waits that moved with the thread. Each command id derives from the thread and
   * the wait, so a resent import adds none twice. A wait the thread cannot take (its target gone
   * here) is logged and skipped rather than failing a move that already landed.
   */
  const keepWaits = Effect.fn("ThreadImportService.keepWaits")(function* (
    threadId: ThreadId,
    input: ThreadImportInput,
  ) {
    const skipped: Array<string> = [];
    const dispatch = (commandId: string, name: string, command: ThreadWaitCommand) =>
      threads.dispatch(command).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-import.wait-skipped", { threadId, commandId, cause }).pipe(
            Effect.andThen(Effect.sync(() => skipped.push(name))),
          ),
        ),
      );
    for (const watch of input.watches ?? []) {
      const commandId = `command:thread-import:${threadId}:watch:${watch.id}`;
      yield* dispatch(commandId, `watching ${watch.title}`, {
        type: "thread.thread-watch",
        commandId: CommandId.make(commandId),
        threadId,
        target: watch.target,
        title: watch.title,
        watching: true,
      });
    }
    const now = yield* Clock.currentTimeMillis;
    for (const wait of input.parkedWaits ?? []) {
      const commandId = `command:thread-import:${threadId}:parked:${wait.id}`;
      // The wait keeps the moment it gives up, not the time it was given.
      const remaining = wait.givesUpAt === undefined ? undefined : Date.parse(wait.givesUpAt) - now;
      yield* dispatch(commandId, `waiting on ${wait.title}`, {
        type: "thread.thread-watch",
        commandId: CommandId.make(commandId),
        threadId,
        target: wait.target,
        title: wait.title,
        watching: true,
        ...(wait.target.kind === "time" || remaining === undefined
          ? {}
          : { expectedMs: Math.max(1_000, Math.floor(remaining / 2)) }),
        ...(wait.note === undefined ? {} : { note: wait.note }),
      });
    }
    if (input.ownerWait !== undefined) {
      const commandId = `command:thread-import:${threadId}:owner`;
      yield* dispatch(commandId, `waiting on the owner`, {
        type: "thread.thread-watch",
        commandId: CommandId.make(commandId),
        threadId,
        target: { kind: "owner", question: input.ownerWait.question },
        watching: true,
      });
    }
    for (const link of input.pullRequestWatches ?? []) {
      const commandId = `command:thread-import:${threadId}:pull-request:${link.host}/${link.repository}#${link.number}`;
      yield* dispatch(commandId, `watching pull request #${link.number}`, {
        type: "thread.pull-request.watch",
        commandId: CommandId.make(commandId),
        threadId,
        host: link.host,
        repository: link.repository,
        number: link.number,
        watching: true,
        link: {
          url: link.url,
          source: "agent",
          ...(link.repositoryWebUrl === undefined
            ? {}
            : { repositoryWebUrl: link.repositoryWebUrl }),
        },
      });
    }
    return skipped;
  });

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread });
});

export const layer = Layer.effect(ThreadImportService, make);
