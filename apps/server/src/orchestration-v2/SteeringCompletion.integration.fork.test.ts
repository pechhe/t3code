import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  type OrchestrationV2DomainEvent,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as EventSink from "./EventSink.ts";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { SCHEDULED_TASK_NOTE } from "./ScheduledTaskPrompt.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]> = [],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false, runContinuationWorker: true },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return { cwd, events, started, steered, steeredSelections, interrupted, layer, startFirstTurn };
});

// T3-1079: the adapter has already finished but its terminal event has not arrived.
it.effect.each([false, true])(
  "recovers a failed completion steer and wakes for its sibling (owner wait: %s)",
  (waiting) =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const harness = yield* nextTurnSelectionHarness(
        "inactive-steer",
        false,
        true,
        Effect.void,
        true,
        undefined,
        () =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Turn is not active.",
            }),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = yield* harness.startFirstTurn;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            const providerTurn = (yield* orchestrator.getThreadProjection(
              threadId,
            )).providerTurns.find((candidate) => candidate.runAttemptId === turn.attemptId)!;
            const settled = yield* watch(
              (e) =>
                e.type === "run.updated" &&
                e.payload.id === turn.runId &&
                e.payload.status === "completed",
            );
            yield* Queue.offer(harness.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...providerTurn,
                status: "completed",
                completedAt: yield* DateTime.now,
              },
            });
            yield* Queue.offer(harness.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: providerTurn.providerThreadId,
              providerTurnId: providerTurn.id,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(settled);
            yield* worker.drain();
          });

        const origin = harness.started[0]!;
        const firstTaskId = NodeId.make("task:steered-wake-first");
        const siblingTaskId = NodeId.make("task:steered-wake-sibling");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [firstTaskId, siblingTaskId].map((taskId) => ({
            id: EventId.make(`event:seed:${taskId}`),
            type: "subagent.updated" as const,
            threadId,
            runId: origin.runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId,
              runId: origin.runId,
              parentNodeId: origin.rootNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("environment:box"),
                threadId: ThreadId.make(`thread:remote:${taskId}`),
                label: "box",
              },
              nativeTaskRef: null,
              prompt: "Do background work",
              title: null,
              model: null,
              completionWake: "always" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
              status: "running" as const,
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          })),
        });
        const completeTask = (taskId: NodeId) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make(`command:remote-complete:${taskId}`),
            parentThreadId: threadId,
            taskId,
            status: "completed",
            result: `${taskId} finished`,
            stoppedThere: "ran-out",
          });
        const question = "Keep the old column?";
        if (waiting)
          yield* orchestrator.dispatch({
            type: "thread.thread-watch",
            commandId: CommandId.make("ask-owner"),
            threadId,
            target: { kind: "owner", question },
            watching: true,
          });
        const offered = yield* watch(
          (e) => e.type === "turn-item.updated" && e.payload.type === "notification",
        );
        yield* completeTask(firstTaskId);
        yield* Fiber.join(offered);
        yield* worker.drain();
        // Exhaust the outbox while the server still sees a running provider turn.
        for (
          let retry = yield* worker.nextClaimableAt();
          Option.isSome(retry);
          retry = yield* worker.nextClaimableAt()
        ) {
          yield* TestClock.setTime(DateTime.toEpochMillis(retry.value));
          yield* worker.drain();
        }
        assert.isNotEmpty(harness.steered);
        const failed = yield* orchestrator.getThreadProjection(threadId);
        const delivery = failed.runs[0]!.delegatedCompletion!.delivery!;
        assert.deepEqual(delivery.taskIds, [firstTaskId]);
        assert.equal(failed.thread.ownerWait?.question, waiting ? question : undefined);
        assert.equal(
          failed.subagents.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "claimed",
        );
        const finishAndReceive = (ordinal: number) =>
          Effect.gen(function* () {
            const starting = yield* watch(
              (e) =>
                (e.type === "run.created" || e.type === "run.updated") &&
                e.payload.ordinal === ordinal &&
                e.payload.status === "starting",
            );
            const running = yield* watch(
              (e) =>
                e.type === "provider-turn.updated" &&
                e.payload.status === "running" &&
                e.payload.ordinal === ordinal,
            );
            yield* finishTurn(harness.started[ordinal - 2]!);
            yield* Fiber.join(starting);
            yield* worker.drain();
            yield* Fiber.join(running);
            return harness.started[ordinal - 1]!;
          });
        const firstWake = yield* finishAndReceive(2);
        assert.equal(firstWake.message.messageId, delivery.messageId);
        yield* completeTask(siblingTaskId);
        const secondWake = yield* finishAndReceive(3);
        assert.include(secondWake.message.text, siblingTaskId);
        assert.notInclude(secondWake.message.text, firstTaskId);
        const delivered = yield* watch(
          (e) =>
            e.type === "subagent.updated" &&
            e.payload.id === siblingTaskId &&
            e.payload.completionDelivery?.state === "delivered",
        );
        yield* finishTurn(secondWake);
        yield* Fiber.join(delivered);
        for (const [taskId, wake] of [
          [firstTaskId, firstWake],
          [siblingTaskId, secondWake],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read:" + taskId),
            parentThreadId: threadId,
            taskId,
            observedByRunId: wake.runId,
          });
        }
        const final = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          final.subagents.map((t) => t.completionDelivery?.state),
          ["acknowledged", "acknowledged"],
        );
        assert.lengthOf(final.runs, 3);
        assert.equal(final.thread.ownerWait?.question, waiting ? question : undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("frames a scheduled prompt steered into the running turn", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-scheduled-prompt",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled-steer"),
        threadId,
        messageId: MessageId.make("message:scheduled-steer"),
        scheduledTaskId: ScheduledTaskId.make("heartbeat"),
        text: "Check the release.",
        attachments: [],
        modelSelection: runSelection,
        dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
    }).pipe(Effect.provide(layer));

    assert.lengthOf(steered, 1);
    assert.isTrue(steered[0]!.startsWith(SCHEDULED_TASK_NOTE));
    assert.isTrue(steered[0]!.endsWith("Scheduled task prompt:\nCheck the release."));
  }),
);
