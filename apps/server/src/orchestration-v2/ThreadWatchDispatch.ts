import {
  type EnvironmentId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ParkedWait,
  type OrchestrationV2RemoteThreadWatchOutcome,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2WatchTarget,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Ref from "effect/Ref";
import type { ServerSettingsService } from "../serverSettings.ts";
import { runWaitDeadlineRefusal } from "./arcRun.ts";
import type { EffectOutboxError, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import {
  type NextTurnItemOrdinal,
  type OrchestrationDispatchDeps,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "./OrchestrationDispatchSupport.ts";
import type { ProjectionRecordField, ProjectionRecordFilter } from "./ProjectionStore.ts";
import {
  buildWatchWake,
  landingVerdictReachesRun,
  landingWatchWake,
  decideThreadWatch,
  queuedThreadWatchWakes,
  requestPrompt,
  sameWaitsOnPerson,
  nextOwnerWaitAfterReminder,
  threadWatchRefusal,
  threadWatchWake,
  wakeDecisionOf,
  wakeDecisionOfRemote,
  watchedThreadRecords,
} from "./threadWatch.ts";
import {
  gaveUpWake,
  parkedWaitTargetsEqual,
  parkedWaitTitle,
  productionWake,
  timeWake,
  withParkedNote,
  withParkedWaits,
} from "./parkedWait.ts";

export type OrchestratorThreadWatchStanding =
  | { readonly state: "working" }
  | {
      readonly state: "moved";
      readonly threadId: ThreadId;
      /** Absent for a watcher's own environment. */
      readonly environmentId?: EnvironmentId | undefined;
    }
  | { readonly state: "ended"; readonly outcome: OrchestrationV2RemoteThreadWatchOutcome };

interface ThreadWatchDispatchDeps<
  TMessageError,
  TCancelError,
  TFollowupError,
> extends OrchestrationDispatchDeps {
  readonly serverSettings: Pick<ServerSettingsService["Service"], "getSettings">;
  readonly nextTurnItemOrdinal: NextTurnItemOrdinal;
  readonly childAwaitsRestartContinuation: (
    runs: ReadonlyArray<OrchestrationV2Run>,
    run: OrchestrationV2Run,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly dispatchQueuedRunCancel: (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) => Effect.Effect<void, TCancelError>;
  readonly dispatchMessage: (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) => Effect.Effect<unknown, TMessageError>;
  readonly recordSubagentFollowup: (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) => Effect.Effect<void, TFollowupError>;
  readonly getProjectionWithPendingEvents: (
    threadId: ThreadId,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorProjectionError>;
}

export function makeThreadWatchDispatch<TMessageError, TCancelError, TFollowupError>({
  projectionStore,
  nextTurnItemOrdinal,
  serverSettings,
  emit,
  getProjectionWithPendingEvents,
  dispatchMessage,
  dispatchQueuedRunCancel,
  childAwaitsRestartContinuation,
  recordSubagentFollowup,
}: ThreadWatchDispatchDeps<TMessageError, TCancelError, TFollowupError>) {
  const dispatchThreadWatch = Effect.fn("orchestrationV2.dispatch.threadWatch")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.thread-watch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const readThread = (threadId: ThreadId) =>
      projectionStore
        .getThread(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const refuse = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const thread = yield* readThread(command.threadId);
    if (thread.deletedAt !== null) return yield* refuse(`Thread ${command.threadId} is deleted.`);
    const target =
      command.target ??
      (command.watchedThreadId === undefined
        ? undefined
        : { kind: "thread" as const, threadId: command.watchedThreadId });
    const waits = thread.parkedWaits ?? [];
    const now = yield* DateTime.now;
    if (command.watching && command.requestedByAgent && target?.kind !== "owner") {
      const refusal = runWaitDeadlineRefusal(thread, now);
      if (refusal !== undefined) return yield* refuse(refusal);
    }
    const emitThread = (payload: OrchestrationV2AppThread) =>
      emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload,
      });
    if (target?.kind === "owner") {
      if (!command.watching) {
        if (thread.ownerWait === undefined) return;
        const { ownerWait: _ended, ...rest } = thread;
        return yield* emitThread(rest);
      }
      const refusal = threadWatchRefusal(thread);
      if (refusal !== undefined) return yield* refuse(refusal);
      if (thread.agentTask !== undefined || thread.lineage.relationshipToParent === "subagent") {
        return yield* refuse(
          "A delegated thread cannot wait on the owner: end your turn with the question, and your parent answers it or asks the owner.",
        );
      }
      if (target.question === undefined) {
        return yield* refuse("A wait on the owner needs the question, in one line.");
      }
      return yield* emitThread({
        ...thread,
        ownerWait: {
          question: target.question,
          startedAt: DateTime.formatIso(now),
          setWhileAway: yield* serverSettings.getSettings.pipe(
            Effect.map((settings) => settings.away),
            Effect.orElseSucceed(() => false),
          ),
        },
      });
    }
    const cancelQueuedWakes = (runs: ReadonlyArray<{ readonly id: RunId }>) =>
      Effect.forEach(
        runs,
        (run) =>
          dispatchQueuedRunCancel(
            {
              type: "queued-run.cancel",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: run.id,
            },
            events,
          ),
        { discard: true },
      );
    if (!command.watching) {
      if (target === undefined && command.watchId === undefined) {
        return yield* refuse("A watch target or watch id is required.");
      }
      const ended =
        command.watchId !== undefined
          ? waits.find((wait) => wait.id === command.watchId)
          : waits.find((wait) => parkedWaitTargetsEqual(wait.target, target!));
      const watcher = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "messages"], {
          turnItemTypes: [],
          messageRoles: ["user"],
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      // A wake already queued for this target goes stale with the wait, fired or not.
      const queuedTarget = target ?? ended?.target;
      if (
        queuedTarget !== undefined &&
        queuedTarget.kind !== "production" &&
        queuedTarget.kind !== "time"
      ) {
        yield* cancelQueuedWakes(queuedThreadWatchWakes(watcher, queuedTarget));
      }
      if (ended !== undefined) {
        const wakeId = MessageId.make(`message:${thread.id}:${ended.id}`);
        yield* cancelQueuedWakes(
          watcher.runs.filter((run) => run.status === "queued" && run.userMessageId === wakeId),
        );
      }
      if (ended === undefined) return;
      return yield* emitThread(
        withParkedWaits(
          thread,
          waits.filter((wait) => wait !== ended),
          now,
        ),
      );
    }
    if (target === undefined) return yield* refuse("A watch target is required.");
    // A thread in a linked environment is the caller's to have read: its title comes in the command.
    const localTarget =
      target.kind === "thread" && target.environmentId === undefined ? target : undefined;
    const refusal = threadWatchRefusal(thread, localTarget?.threadId);
    if (refusal !== undefined) return yield* refuse(refusal);
    const watched = localTarget === undefined ? undefined : yield* readThread(localTarget.threadId);
    if (watched !== undefined && watched.deletedAt !== null) {
      return yield* refuse(`Thread ${watched.id} is deleted.`);
    }
    const title =
      watched?.title ??
      command.title ??
      parkedWaitTitle(target, command.note) ??
      (target.kind === "landing"
        ? `Landing ${target.operationId}`
        : target.kind === "thread"
          ? `Thread ${target.threadId}`
          : `Build #${target.kind === "build_item" ? target.number : ""}`);
    const expected =
      target.kind === "time" || command.expectedMs === undefined
        ? {}
        : {
            expectedAt: DateTime.formatIso(DateTime.add(now, { milliseconds: command.expectedMs })),
            givesUpAt: DateTime.formatIso(
              DateTime.add(now, { milliseconds: 2 * command.expectedMs }),
            ),
          };
    const wait: OrchestrationV2ParkedWait = {
      id: `wait:${command.commandId}`,
      title,
      startedAt: DateTime.formatIso(now),
      target,
      ...expected,
      ...(command.note === undefined || command.note.trim() === "" ? {} : { note: command.note }),
    };
    // Waiting again on a target replaces the earlier wait on it.
    yield* emitThread(
      withParkedWaits(
        thread,
        [...waits.filter((other) => !parkedWaitTargetsEqual(other.target, target)), wait],
        now,
        null,
      ),
    );
    if (target.kind === "landing") {
      yield* emitLandingRecord(events, command, thread, target.operationId, "started", {
        source: target,
        outcome: "updated",
        summary: `Landing of ${command.title ?? target.operationId} submitted`,
      });
    }
  });

  // A landing's start and silent finish are recorded on the thread without a run, so the
  // timeline keeps where it happened; a finish that wakes the thread records itself as the wake.
  const emitLandingRecord = Effect.fn("Orchestrator.emitLandingRecord")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
    thread: OrchestrationV2AppThread,
    operationId: string,
    moment: "started" | "finished",
    notification: OrchestrationV2Notification,
  ) {
    // Keyed by landing, so re-watching one already recorded leaves its first record in place.
    const id = TurnItemId.make(`turn-item:landing:${operationId}:${moment}`);
    const { turnItems } = yield* projectionStore
      .getThreadRecords(thread.id, ["turnItems"], { turnItemTypes: ["notification"] })
      .pipe(
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
      );
    if (turnItems.some((item) => item.id === id)) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: now,
      payload: {
        id,
        threadId: thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread }),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "notification",
        ...notification,
      },
    });
  });

  const dispatchThreadWatchWaitsOnPerson = Effect.fn(
    "orchestrationV2.dispatch.threadWatchWaitsOnPerson",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.thread-watch.waits-on-person" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const waits = thread.parkedWaits ?? [];
    const wait = waits.find((candidate) => candidate.id === command.watchId);
    if (wait === undefined || sameWaitsOnPerson(wait.waitsOnPerson, command.waitsOnPerson)) {
      return;
    }
    const { waitsOnPerson: _previous, ...rest } = wait;
    yield* emitParkedWaits(
      events,
      command,
      thread,
      waits.map((candidate) =>
        candidate === wait
          ? command.waitsOnPerson === undefined
            ? rest
            : { ...rest, waitsOnPerson: command.waitsOnPerson }
          : candidate,
      ),
    );
  });

  const dispatchThreadWatchUpdateStatus = Effect.fn(
    "orchestrationV2.dispatch.threadWatchUpdateStatus",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.thread-watch.update-status" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (command.ownerWaitRemindedAt !== undefined) {
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const now = yield* DateTime.now;
      const ownerWait = nextOwnerWaitAfterReminder(
        thread,
        runs,
        command.ownerWaitRemindedAt,
        now.epochMilliseconds,
      );
      if (ownerWait === undefined) return;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, ownerWait },
      });
      return;
    }
    const waits = thread.parkedWaits ?? [];
    const wait = waits.find((candidate) => candidate.id === command.watchId);
    if (wait === undefined) return;
    const overdueAt = command.overdueAt ?? wait.overdueAt;
    const landingStage = command.landingStage ?? wait.landingStage;
    if (overdueAt === wait.overdueAt && landingStage === wait.landingStage) return;
    yield* emitParkedWaits(
      events,
      command,
      thread,
      waits.map((candidate) =>
        candidate === wait
          ? {
              ...wait,
              ...(overdueAt === undefined ? {} : { overdueAt }),
              ...(landingStage === undefined ? {} : { landingStage }),
            }
          : candidate,
      ),
    );
  });

  const dispatchThreadWatchFire = Effect.fn("orchestrationV2.dispatch.threadWatchFire")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.thread-watch.fire" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const wait = (thread.parkedWaits ?? []).find((candidate) => candidate.id === command.watchId);
    if (wait === undefined || thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The wait has ended.",
      });
    }
    // A thread that is moving takes no wake here: its waits went with it, and a move that fails
    // releases it with them. The copy left behind ends them once the other side has the thread.
    if (thread.handoff?.state === "departing" || thread.handoff?.state === "departed") return;
    return yield* fireParkedWait(command, thread, wait, events, effects);
  });

  /**
   * How `watchedThreadId`, a thread here, stands for its watchers, decided from stored state:
   * working (including while it moves), moved to another environment, or ended. A read that
   * failed for a reason that may pass reads as working.
   */
  const watchedThreadStanding = Effect.fn("Orchestrator.watchedThreadStanding")(function* (
    watchedThreadId: ThreadId,
  ) {
    const readWatched = <K extends ProjectionRecordField>(
      keys: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) =>
      projectionStore
        .getThreadRecords(watchedThreadId, keys, filter)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: watchedThreadId, cause }),
          ),
        );
    const watchedRecords = yield* readWatched(
      watchedThreadRecords.fields,
      watchedThreadRecords.filter,
    ).pipe(Effect.option);
    if (Option.isNone(watchedRecords)) {
      // A target whose row is gone can never finish; any other failure may pass, so the watch stays.
      const gone = yield* projectionStore.getThread(watchedThreadId).pipe(
        Effect.as(false),
        Effect.catch((error) =>
          Effect.succeed(error._tag === "ProjectionStoreThreadNotFoundError"),
        ),
      );
      if (!gone) return { state: "working" as const };
      return {
        state: "ended" as const,
        outcome: { kind: "unreadable" as const },
      } satisfies OrchestratorThreadWatchStanding;
    }
    const watched = watchedRecords.value;
    const handoff = watched.thread.handoff;
    // A moving thread carries on elsewhere; its watchers follow it rather than see it idle.
    if (handoff?.state === "pending" || handoff?.state === "departing") {
      return { state: "working" as const };
    }
    if (handoff?.state === "departed") {
      return {
        state: "moved" as const,
        environmentId: handoff.environmentId,
        threadId: handoff.threadId,
      } satisfies OrchestratorThreadWatchStanding;
    }
    const decision = decideThreadWatch(watched);
    if (decision === undefined) return { state: "working" as const };
    if (
      decision.kind !== "archived" &&
      decision.kind !== "needs-input" &&
      decision.kind !== "idle" &&
      (yield* childAwaitsRestartContinuation(watched.runs, decision.resultRun).pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: watchedThreadId, cause }),
        ),
      ))
    ) {
      return { state: "working" as const };
    }
    let detail: string | undefined;
    if (decision.kind === "needs-input") {
      detail = decision.detail;
      const request = decision.requests[0];
      if (request !== undefined) {
        const { turnItems } = yield* readWatched(["turnItems"], {
          turnItemTypes: ["user_input_request", "approval_request"],
        });
        detail = requestPrompt(request, turnItems);
      }
    } else if (decision.kind === "idle") {
      detail = "It is idle with no active run.";
    } else if (decision.kind !== "archived") {
      const records = yield* readWatched(["messages", "turnItems", "providerTurns"], {
        messageRoles: ["assistant"],
        messageRunIds: [decision.resultRun.id],
        turnItemRunIds: [decision.resultRun.id],
        turnItemTypes: ["assistant_message", "error"],
        providerTurnAttemptIds:
          decision.resultRun.activeAttemptId === null ? [] : [decision.resultRun.activeAttemptId],
      });
      const result = subagentResultForRun(records, decision.resultRun);
      detail = result.messageId === null && result.turnItemId === null ? undefined : result.text;
    }
    const wording = wakeDecisionOf(decision);
    return {
      state: "ended" as const,
      outcome: {
        kind: wording.kind,
        title: watched.thread.title,
        ...(detail === undefined ? {} : { detail }),
        ...(wording.kind === "needs-input" && wording.count !== undefined
          ? { requestCount: wording.count }
          : {}),
        ...(wording.kind === "stopped" && wording.stoppedBackgroundWork.length > 0
          ? { stoppedBackgroundWork: wording.stoppedBackgroundWork }
          : {}),
      },
    } satisfies OrchestratorThreadWatchStanding;
  });

  /**
   * What a fired watch on a thread does: wake with the wording of how it ended, re-point at where
   * it moved, or nothing yet. A watch on a thread in a linked environment ends as that
   * environment reported in the command; one here is decided from stored state.
   */
  const threadWatchTargetResult = Effect.fn("Orchestrator.threadWatchTargetResult")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.thread-watch.fire" }>,
    target: Extract<OrchestrationV2WatchTarget, { readonly kind: "thread" }>,
    title: string,
  ) {
    let standing: OrchestratorThreadWatchStanding | { readonly state: "working" };
    if (target.environmentId === undefined) {
      standing = yield* watchedThreadStanding(target.threadId);
    } else if (command.remote === undefined) {
      return undefined;
    } else if (command.remote.kind === "moved") {
      const movedTo = command.remote.movedTo;
      if (movedTo === undefined) return undefined;
      standing = { state: "moved", ...movedTo };
    } else {
      standing = { state: "ended", outcome: command.remote };
    }
    if (standing.state === "working") return undefined;
    if (standing.state === "moved") {
      return {
        kind: "moved" as const,
        target: {
          kind: "thread" as const,
          threadId: standing.threadId,
          ...(standing.environmentId === undefined
            ? {}
            : { environmentId: standing.environmentId }),
        },
      };
    }
    const { outcome } = standing;
    return {
      kind: "wake" as const,
      wake: threadWatchWake({
        watch: {
          threadId: target.threadId,
          ...(target.environmentId === undefined ? {} : { environmentId: target.environmentId }),
        },
        title: outcome.title ?? title,
        decision: wakeDecisionOfRemote(outcome),
        detail: outcome.detail,
      }),
    };
  });

  // A wait wakes on its target, at its time, or once when it gives up. Its wake unsettles a
  // settled thread, since waiting promised to come back to it.
  const fireParkedWait = Effect.fn("Orchestrator.fireParkedWait")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.thread-watch.fire" }>,
    thread: OrchestrationV2AppThread,
    wait: OrchestrationV2ParkedWait,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const parked = thread.parkedWaits ?? [];
    const remaining = parked.filter((candidate) => candidate !== wait);
    const target = wait.target;
    let wake:
      | { readonly text: string; readonly notification: OrchestrationV2Notification }
      | undefined;
    switch (target.kind) {
      case "time":
        if (nowMs >= Date.parse(target.at)) wake = timeWake({ title: wait.title, at: target.at });
        break;
      case "production":
        if (command.production !== undefined) {
          wake = productionWake({
            title: wait.title,
            commitId: target.commitId,
            repository: command.production.repository,
            servedCommitId: command.production.servedCommitId,
          });
        }
        break;
      case "build_item": {
        const build = command.build;
        if (
          build !== undefined &&
          build.number === target.number &&
          (build.condition === "dropped" || build.condition === target.until)
        ) {
          wake = buildWatchWake({
            target,
            ref: build.ref,
            title: build.title,
            url: build.url,
            condition: build.condition,
          });
        }
        break;
      }
      case "landing": {
        const landing = command.landing;
        if (landing === undefined || landing.operationId !== target.operationId) break;
        const records = yield* projectionStore
          .getThreadRecords(thread.id, ["runs", "turnItems"], {
            turnItemTypes: ["command_execution"],
          })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: thread.id, cause }),
            ),
          );
        // The thread's own running `slipjay land` hands it the verdict.
        if (landingVerdictReachesRun(records, landing.operationId)) {
          yield* emitParkedWaits(events, command, thread, remaining);
          yield* emitLandingRecord(
            events,
            command,
            thread,
            landing.operationId,
            "finished",
            landingWatchWake(landing).notification,
          );
          return;
        }
        wake = landingWatchWake(landing);
        break;
      }
      case "thread": {
        const targeted = yield* threadWatchTargetResult(command, target, wait.title);
        if (targeted?.kind === "moved") {
          const itself =
            targeted.target.environmentId === undefined && targeted.target.threadId === thread.id;
          yield* emitParkedWaits(
            events,
            command,
            thread,
            itself
              ? remaining
              : parked.map((candidate) =>
                  candidate === wait ? { ...wait, target: targeted.target } : candidate,
                ),
          );
          return;
        }
        wake = targeted?.wake;
        break;
      }
    }
    let gaveUp: OrchestrationV2AppThread["parkedWaitGaveUp"] | undefined;
    if (wake === undefined && wait.givesUpAt !== undefined && nowMs >= Date.parse(wait.givesUpAt)) {
      wake = gaveUpWake(wait, command.lastKnown ?? wait.lastKnown);
      gaveUp = { title: wait.title, at: DateTime.formatIso(now) };
    }
    if (wake === undefined) {
      if (command.lastKnown === undefined || command.lastKnown === wait.lastKnown) return;
      yield* emitParkedWaits(
        events,
        command,
        thread,
        parked.map((candidate) =>
          candidate === wait ? { ...wait, lastKnown: command.lastKnown! } : candidate,
        ),
      );
      return;
    }
    const { parkedWaitWoke: _previousWoke, ...unwoken } = thread;
    yield* emitParkedWaits(events, command, unwoken, remaining);
    const messageId = MessageId.make(`message:${thread.id}:${wait.id}`);
    const wakeMessage = {
      type: "message.dispatch" as const,
      commandId: command.commandId,
      threadId: command.threadId,
      messageId,
      ...withParkedNote(wake, wait.note, gaveUp === undefined ? "woke" : "gave_up"),
      attachments: [],
      dispatchMode: { type: "queue_after_active" as const },
      createdBy: "agent" as const,
      creationSource: "server" as const,
    };
    yield* dispatchMessage(wakeMessage, events, effects);
    // A delegated child's result went back when it parked, so its woken turn is a follow-up.
    yield* recordSubagentFollowup(wakeMessage, events);
    if (gaveUp !== undefined) {
      const woken = yield* getProjectionWithPendingEvents(thread.id, events);
      yield* emitParkedWaits(events, command, woken.thread, woken.thread.parkedWaits ?? [], gaveUp);
      return;
    }
    // Recorded after the wake, so it names the run the wake started and the thread it unsettled.
    const woken = yield* getProjectionWithPendingEvents(thread.id, events);
    const runId = woken.runs.find((run) => run.userMessageId === messageId)?.id;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: woken.thread.providerInstanceId,
      occurredAt: now,
      payload: {
        ...woken.thread,
        parkedWaitWoke: {
          title: wait.title,
          at: DateTime.formatIso(now),
          ...(runId === undefined ? {} : { runId }),
        },
      },
    });
  });

  const emitParkedWaits = Effect.fn("Orchestrator.emitParkedWaits")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
    thread: OrchestrationV2AppThread,
    waits: ReadonlyArray<OrchestrationV2ParkedWait>,
    gaveUp?: OrchestrationV2AppThread["parkedWaitGaveUp"],
  ) {
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: withParkedWaits(thread, waits, yield* DateTime.now, gaveUp),
    });
  });

  return {
    dispatchThreadWatch,
    dispatchThreadWatchWaitsOnPerson,
    dispatchThreadWatchUpdateStatus,
    dispatchThreadWatchFire,
    watchedThreadStanding,
  };
}
