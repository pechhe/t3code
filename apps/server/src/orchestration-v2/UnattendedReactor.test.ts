import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveUnattendedTurnNote } from "./arcRun.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  serverContinuationChainLength,
  unattendedContinuationChainLength,
} from "./serverContinuation.ts";
import * as UnattendedReactor from "./UnattendedReactor.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const serverSettingsLayer = ServerSettings.layerTest({ responseStreamingMode: "turn" }).pipe(
  Layer.orDie,
);
const layerTest = UnattendedReactor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      serverSettingsLayer,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      ProviderReplayHarness.layerWithRegistry(
        { name: "unattended" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false, serverSettingsLayer },
      ),
    ),
  ),
);

const CONTINUATION = "message:unattended-continuation:";

const setAway = Effect.fn(function* (away: boolean) {
  return yield* (yield* UnattendedReactor.UnattendedReactor).setAway(away);
});

const setup = Effect.fn(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId: ProjectId.make("project:unattended"),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`start:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: "Run the Spec",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
  return { threadId, run };
});

/** Records the run as ended and returns the event the reactor sees. */
const finish = Effect.fn(function* (
  run: OrchestrationV2Run,
  status: "completed" | "failed" | "interrupted" = "completed",
  endedAt?: DateTime.Utc,
) {
  const now = endedAt ?? (yield* DateTime.now);
  const event = {
    id: EventId.make(`event:finish:${run.id}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
  } satisfies OrchestrationV2DomainEvent;
  yield* (yield* EventSink.EventSinkV2).write({ events: [event] });
  return event;
});

/** Records a tool call in the run, which is what counts as the run having done work. */
const toolCall = Effect.fn(function* (run: OrchestrationV2Run) {
  const now = yield* DateTime.now;
  const nodeId = NodeId.make(`node:tool:${run.id}`);
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:tool:${run.id}`),
        type: "node.updated",
        threadId: run.threadId,
        runId: run.id,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId: run.threadId,
          runId: run.id,
          parentNodeId: run.rootNodeId,
          rootNodeId: run.rootNodeId!,
          kind: "tool_call",
          status: "completed",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      },
    ],
  });
});

const runs = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
  });

const continuations = (threadId: ThreadId) =>
  Effect.map(runs(threadId), ({ runs }) =>
    runs.filter((run) => run.userMessageId.startsWith(CONTINUATION)),
  );

const markPaused = Effect.fn(function* (run: OrchestrationV2Run, now: DateTime.Utc) {
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:pause:${run.id}`),
        type: "message.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: MessageId.make(`message:pause:${run.id}`),
          threadId: run.threadId,
          runId: run.id,
          nodeId: null,
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          text: "Stopped here for a review.\n\n🟡 Status: Checkpoint",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    ],
  });
});

it.layer(layerTest)("UnattendedReactor", (it) => {
  it.effect(
    "sweeps paused threads since last off, clears earlier owner waits, and respects Away holds",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 hours");
        yield* setAway(true);
        yield* setAway(false);
        yield* TestClock.adjust("2 hours");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const hourAgo = DateTime.subtract(now, { hours: 1 });
        const beforeLastOff = DateTime.subtract(now, { hours: 3 });
        const prior = yield* setup("prior-owner-wait");
        yield* orchestrator.dispatch({
          type: "thread.thread-watch",
          commandId: CommandId.make("watch:prior-owner-wait"),
          threadId: prior.threadId,
          watching: true,
          target: { kind: "owner", question: "Keep the old column?" },
        });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        assert.isFalse((yield* projections.getThread(prior.threadId)).ownerWait?.setWhileAway);
        yield* finish(prior.run, "completed", hourAgo);
        const paused = yield* setup("old-checkpoint");
        yield* markPaused(paused.run, hourAgo);
        yield* finish(paused.run, "completed", hourAgo);
        const stale = yield* setup("checkpoint-before-last-off");
        yield* markPaused(stale.run, beforeLastOff);
        yield* finish(stale.run, "completed", beforeLastOff);
        yield* setAway(true);
        assert.lengthOf(yield* continuations(prior.threadId), 1);
        const after = yield* runs(prior.threadId);
        assert.isUndefined(after.thread.ownerWait);
        assert.include(
          after.messages.find((message) => message.id.startsWith(CONTINUATION))?.text,
          "Keep the old column?",
        );
        assert.lengthOf(yield* continuations(paused.threadId), 1);
        assert.lengthOf(yield* continuations(stale.threadId), 0);

        const held = yield* setup("away-owner-wait");
        yield* orchestrator.dispatch({
          type: "thread.thread-watch",
          commandId: CommandId.make("watch:away-owner-wait"),
          threadId: held.threadId,
          watching: true,
          target: { kind: "owner", question: "Should I deploy?" },
        });
        assert.isTrue((yield* projections.getThread(held.threadId)).ownerWait?.setWhileAway);
        const reactor = yield* UnattendedReactor.UnattendedReactor;
        yield* reactor.handle(yield* finish(held.run));
        yield* reactor.sweep;
        assert.lengthOf(yield* continuations(held.threadId), 0);
      }),
  );

  it.effect("wakes expired snoozes while Away without applying the hot bucket", () =>
    Effect.gen(function* () {
      yield* setAway(true);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const now = yield* DateTime.now;
      const expiry = DateTime.formatIso(DateTime.add(now, { minutes: 2 }));
      const paused = yield* setup("snoozed-checkpoint");
      const unstructured = yield* setup("snoozed-unstructured");
      for (const { threadId, run } of [unstructured, paused]) {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${threadId}`),
          threadId,
          snoozedUntil: expiry,
        });
        if (threadId === paused.threadId) yield* markPaused(run, now);
        yield* finish(run);
      }
      yield* reactor.start();
      yield* TestClock.adjust("119 seconds");
      assert.lengthOf(yield* continuations(paused.threadId), 0);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust(0);
      assert.lengthOf(yield* continuations(paused.threadId), 1);
      assert.lengthOf(yield* continuations(unstructured.threadId), 0);
    }),
  );

  it.effect(
    "starts one scheduled cycle, protects replies inside the core and persists morning auto-off",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const settings = yield* ServerSettings.ServerSettingsService;
        const reactor = yield* UnattendedReactor.UnattendedReactor;
        yield* reactor.setAway(false);
        yield* settings.updateSettings({
          awaySchedule: {
            enabled: true,
            timezone: "UTC",
            startTime: "00:01",
            autoOffAfterTime: "00:04",
          },
        });
        yield* reactor.start();
        yield* TestClock.adjust("1 minute");
        yield* TestClock.adjust(0);
        const scheduled = yield* settings.getSettings;
        assert.isTrue(scheduled.away);
        assert.equal(scheduled.awayState.lastScheduledOnDate, "1970-01-01");
        yield* reactor.onOwnerMessage();
        assert.isTrue((yield* settings.getSettings).away);
        yield* reactor.setAway(false);
        yield* TestClock.adjust("1 minute");
        assert.isFalse((yield* settings.getSettings).away);
        yield* TestClock.adjust("1 minute");
        yield* reactor.setAway(true);
        yield* TestClock.adjust("1 minute");
        const called = yield* Deferred.make<unknown>();
        const releasePeer = yield* Deferred.make<void>();
        const environmentId = EnvironmentId.make("peer");
        yield* reactor.onOwnerMessage({
          linked: Effect.succeed([{ environmentId, label: "Peer" }]),
          callTool: (input) =>
            Deferred.succeed(called, input).pipe(
              Effect.andThen(Deferred.await(releasePeer)),
              Effect.as({ isError: false, text: "", structuredContent: {} }),
            ),
        });
        const morning = yield* settings.getSettings;
        const { threadId, run } = yield* setup("morning-message");
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        assert.equal(
          yield* resolveUnattendedTurnNote({
            thread: yield* projections.getThread(threadId),
            slashCommand: false,
            goalCommand: false,
            messageId: run.userMessageId,
            getAway: settings.getSettings.pipe(Effect.map(({ away }) => away)),
            getThread: projections.getThread,
          }),
          "",
        );
        assert.deepEqual(yield* Deferred.await(called), {
          environmentId,
          name: "t3_environment_set_away",
          arguments: { away: false },
        });
        yield* Deferred.succeed(releasePeer, undefined);
        assert.isFalse(morning.away);
        assert.equal(morning.awayState.lastOffAt, "1970-01-01T00:04:00.000Z");
        yield* settings.updateSettings({ awaySchedule: { enabled: false } });
      }),
  );

  it.effect("continues a thread once after a completed run while Away is on", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(true);
      const { threadId, run } = yield* setup("continue");
      const event = yield* finish(run);
      yield* reactor.handle(event);
      yield* reactor.handle(event);
      const queued = yield* continuations(threadId);
      assert.equal(queued.length, 1);
      const { messages } = yield* runs(threadId);
      const message = messages.find((candidate) => candidate.id === queued[0]!.userMessageId)!;
      assert.equal(message.createdBy, "agent");
      assert.include(message.text, "This automatic wake is not a new request.");
      assert.include(message.text, "continue only the remaining work");
    }),
  );

  it.effect("leaves a run while Away is off, and a failed or interrupted run", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(false);
      const attended = yield* setup("attended");
      yield* reactor.handle(yield* finish(attended.run));
      assert.equal((yield* continuations(attended.threadId)).length, 0);
      yield* setAway(true);
      const failed = yield* setup("failed");
      yield* reactor.handle(yield* finish(failed.run, "failed"));
      assert.equal((yield* continuations(failed.threadId)).length, 0);
      const stopped = yield* setup("stopped");
      yield* reactor.handle(yield* finish(stopped.run, "interrupted"));
      assert.equal((yield* continuations(stopped.threadId)).length, 0);
    }),
  );

  it.effect("keeps going while continuations do work, up to three in a row", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(true);
      const { threadId, run } = yield* setup("chain");
      yield* reactor.handle(yield* finish(run));
      for (let step = 1; step <= 3; step += 1) {
        const latest = (yield* continuations(threadId)).at(-1)!;
        yield* toolCall(latest);
        yield* reactor.handle(yield* finish(latest));
        assert.equal((yield* continuations(threadId)).length, Math.min(step + 1, 3));
      }
    }),
  );

  it.effect("leaves a snoozed thread alone", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* setAway(true);
      const { threadId, run } = yield* setup("snoozed");
      const later = DateTime.add(yield* DateTime.now, { hours: 1 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze:snoozed"),
        threadId,
        snoozedUntil: DateTime.formatIso(later),
      });
      yield* reactor.handle(yield* finish(run));
      assert.equal((yield* continuations(threadId)).length, 0);
    }),
  );

  it.effect("leaves a settled thread alone", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* setAway(true);
      const { threadId, run } = yield* setup("settled");
      const finished = yield* finish(run);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle:settled"),
        threadId,
      });
      yield* reactor.handle(finished);
      assert.equal((yield* continuations(threadId)).length, 0);
    }),
  );

  it.effect("waits while a delegated task or any wait will wake the thread", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* setAway(true);
      const delegating = yield* setup("delegating");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:delegating"),
        parentThreadId: delegating.threadId,
        parentRunId: delegating.run.id,
        parentNodeId: delegating.run.rootNodeId!,
        task: "Research the sources",
        completionWake: "settled_only",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentRun = (yield* projections.getThreadRecords(delegating.threadId, ["runs"]))
        .runs[0]!;
      yield* reactor.handle(yield* finish(parentRun));
      assert.equal((yield* continuations(delegating.threadId)).length, 0);

      const watched = yield* setup("watched");
      const watching = yield* setup("watching");
      yield* orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("watch:watching"),
        threadId: watching.threadId,
        watchedThreadId: watched.threadId,
        watching: true,
      });
      yield* reactor.handle(yield* finish(watching.run));
      assert.equal((yield* continuations(watching.threadId)).length, 0);

      // Any wait is a promised wake: a time, or the owner's answer.
      for (const target of [
        { kind: "time", at: "2099-01-01T00:00:00.000Z" },
        { kind: "owner", question: "Keep the old column?" },
      ] as const) {
        const waiting = yield* setup(`waiting-${target.kind}`);
        yield* orchestrator.dispatch({
          type: "thread.thread-watch",
          commandId: CommandId.make(`watch:waiting-${target.kind}`),
          threadId: waiting.threadId,
          target,
          watching: true,
        });
        yield* reactor.handle(yield* finish(waiting.run));
        assert.equal((yield* continuations(waiting.threadId)).length, 0, target.kind);
      }
    }),
  );

  it.effect("waits while a background command the run started is still going", () =>
    Effect.gen(function* () {
      yield* setAway(true);
      const { threadId, run } = yield* setup("background");
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:background-command"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:background-command"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId!,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: "slipjay land",
            },
          },
        ],
      });
      yield* (yield* UnattendedReactor.UnattendedReactor).handle(yield* finish(run));
      assert.equal((yield* continuations(threadId)).length, 0);
    }),
  );

  it.effect("yields to a message already queued behind the run", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* setAway(true);
      const { threadId, run } = yield* setup("queued");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue:queued"),
        threadId,
        messageId: MessageId.make("message:queued:next"),
        text: "And then this",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* reactor.handle(yield* finish(run));
      assert.equal((yield* continuations(threadId)).length, 0);
    }),
  );

  it.effect("stops after a continuation run that did no work", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(true);
      const { threadId, run } = yield* setup("idle");
      yield* reactor.handle(yield* finish(run));
      const [continuation] = yield* continuations(threadId);
      yield* reactor.handle(yield* finish(continuation!));
      assert.equal((yield* continuations(threadId)).length, 1);
    }),
  );

  it.effect("continues a run that completed while the server was down from the sweep", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(true);
      const { threadId, run } = yield* setup("restart");
      yield* finish(run);
      yield* reactor.sweep;
      yield* reactor.sweep;
      assert.equal((yield* continuations(threadId)).length, 1);
    }),
  );

  it.effect("does not sweep up a run that ended long before the restart", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      yield* setAway(true);
      const { threadId, run } = yield* setup("stale");
      yield* finish(run, "completed", DateTime.subtract(yield* DateTime.now, { hours: 2 }));
      yield* reactor.sweep;
      assert.equal((yield* continuations(threadId)).length, 0);
    }),
  );

  it.effect("answers a live question with the away answer, but not a fixed choice", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const ask = Effect.fn(function* (
        name: string,
        unattended: boolean,
        allowCustomAnswer?: false,
        kind: "user_input" | "command" = "user_input",
      ) {
        yield* setAway(unattended);
        const { threadId, run } = yield* setup(name);
        const sessionId = ProviderSessionId.make(`session:${name}`);
        yield* projections.apply({
          id: EventId.make(`event:session:${name}`),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        const requestId = RuntimeRequestId.make(`request:${name}`);
        const request = {
          id: EventId.make(`event:request:${name}`),
          type: "runtime-request.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            responseCapability: { type: "live", providerSessionId: sessionId },
            createdAt: now,
            resolvedAt: null,
          },
        } satisfies OrchestrationV2DomainEvent;
        // Claude records the request before the item holding its questions.
        yield* eventSink.write({ events: [request] });
        yield* reactor.handle(request);
        const item = {
          id: EventId.make(`event:item:${name}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            type: "user_input_request",
            id: TurnItemId.make(`item:${name}`),
            threadId,
            runId: run.id,
            nodeId: NodeId.make(`node:${name}`),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [
              {
                id: "Which database?",
                header: "Database",
                question: "Which database?",
                options: [],
                ...(allowCustomAnswer === false ? { allowCustomAnswer } : {}),
              },
            ],
          },
        } satisfies OrchestrationV2DomainEvent;
        yield* eventSink.write({ events: [item] });
        yield* reactor.handle(item);
        const { runtimeRequests } = yield* projections.getThreadRecords(threadId, [
          "runtimeRequests",
        ]);
        return runtimeRequests.find((candidate) => candidate.id === requestId)!;
      });
      const answered = yield* ask("question", true);
      assert.equal(answered.status, "resolved");
      assert.include(String(answered.answers?.["Which database?"]), "The owner is away");
      assert.equal((yield* ask("question-attended", false)).status, "pending");
      assert.equal((yield* ask("question-fixed", true, false)).status, "pending");
      assert.equal((yield* ask("approval", true, undefined, "command")).status, "pending");
    }),
  );

  it.effect(
    "dismisses a question asked after the turn ended and answers it in the continuation",
    () =>
      Effect.gen(function* () {
        const reactor = yield* UnattendedReactor.UnattendedReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        yield* setAway(true);
        const { threadId, run } = yield* setup("late-question");
        const requestId = RuntimeRequestId.make("request:late-question");
        yield* projections.apply({
          id: EventId.make("event:late-question"),
          type: "runtime-request.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        yield* reactor.handle(yield* finish(run));
        const records = yield* projections.getThreadRecords(threadId, [
          "runtimeRequests",
          "runs",
          "messages",
        ]);
        assert.notEqual(
          records.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
        const continuation = records.runs.find((candidate) =>
          candidate.userMessageId.startsWith(CONTINUATION),
        )!;
        const message = records.messages.find((m) => m.id === continuation.userMessageId)!;
        assert.include(message.text, "The owner is away");
        assert.equal(message.createdBy, "agent");
      }),
  );

  it.effect("covers a thread that older data marks as a Chat", () =>
    Effect.gen(function* () {
      const reactor = yield* UnattendedReactor.UnattendedReactor;
      const sql = yield* SqlClient.SqlClient;
      const markChat = (threadId: ThreadId) =>
        sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.workflow', json('{"kind":"chat","unattended":false}'))
          WHERE thread_id = ${threadId}`;
      yield* setAway(true);
      const handled = yield* setup("chat-handled");
      const ended = yield* finish(handled.run);
      yield* markChat(handled.threadId);
      yield* reactor.handle(ended);
      assert.equal((yield* continuations(handled.threadId)).length, 1);

      yield* setAway(false);
      const swept = yield* setup("chat-swept");
      yield* finish(swept.run);
      yield* markChat(swept.threadId);
      yield* setAway(true);
      assert.equal((yield* continuations(swept.threadId)).length, 1);
    }),
  );

  it.effect("turning Away on answers waiting questions and continues only recent runs", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* setAway(false);
      const now = yield* DateTime.now;
      const hourAgo = DateTime.subtract(now, { hours: 1 });

      const recent = yield* setup("on-recent");
      yield* finish(recent.run, "completed", DateTime.subtract(now, { minutes: 5 }));
      const old = yield* setup("on-old");
      yield* finish(old.run, "completed", DateTime.subtract(now, { minutes: 15 }));

      // A question asked after its turn ended an hour ago, answered through a continuation.
      const late = yield* setup("on-late");
      yield* finish(late.run, "completed", hourAgo);
      const lateRequest = RuntimeRequestId.make("request:on-late");
      yield* projections.apply({
        id: EventId.make("event:on-late"),
        type: "runtime-request.updated",
        threadId: late.threadId,
        runId: late.run.id,
        occurredAt: hourAgo,
        payload: {
          id: lateRequest,
          nodeId: late.run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: hourAgo,
          resolvedAt: null,
        },
      });

      // A question the running turn has waited on for an hour, answered live.
      const live = yield* setup("on-live");
      const sessionId = ProviderSessionId.make("session:on-live");
      yield* projections.apply({
        id: EventId.make("event:session:on-live"),
        type: "provider-session.attached",
        threadId: live.threadId,
        occurredAt: hourAgo,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: hourAgo,
          updatedAt: hourAgo,
          lastError: null,
        },
      });
      const liveRequest = RuntimeRequestId.make("request:on-live");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:request:on-live"),
            type: "runtime-request.updated",
            threadId: live.threadId,
            runId: live.run.id,
            occurredAt: hourAgo,
            payload: {
              id: liveRequest,
              nodeId: live.run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: hourAgo,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("event:item:on-live"),
            type: "turn-item.updated",
            threadId: live.threadId,
            runId: live.run.id,
            occurredAt: hourAgo,
            payload: {
              type: "user_input_request",
              id: TurnItemId.make("item:on-live"),
              threadId: live.threadId,
              runId: live.run.id,
              nodeId: NodeId.make("node:on-live"),
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "waiting",
              title: null,
              startedAt: hourAgo,
              completedAt: null,
              updatedAt: hourAgo,
              requestId: liveRequest,
              questions: [
                { id: "Which queue?", header: "Queue", question: "Which queue?", options: [] },
              ],
            },
          },
        ],
      });

      yield* setAway(true);
      assert.equal((yield* continuations(recent.threadId)).length, 1);
      assert.equal((yield* continuations(old.threadId)).length, 0);
      assert.equal((yield* continuations(late.threadId)).length, 1);
      const requestStatus = Effect.fn(function* (threadId: ThreadId, id: RuntimeRequestId) {
        const records = yield* projections.getThreadRecords(threadId, ["runtimeRequests"]);
        return records.runtimeRequests.find((request) => request.id === id)!;
      });
      assert.notEqual((yield* requestStatus(late.threadId, lateRequest)).status, "pending");
      const answered = yield* requestStatus(live.threadId, liveRequest);
      assert.equal(answered.status, "resolved");
      assert.include(String(answered.answers?.["Which queue?"]), "The owner is away");
    }),
  );
});

it("keeps the restart cap intact but skips restart turns in the untimed Away cap", () => {
  const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);
  const run = (ordinal: number, message: string, restart?: boolean) =>
    ({
      id: RunId.make(`run:${ordinal}`),
      ordinal,
      userMessageId: MessageId.make(message),
      startedAt: at(ordinal),
      completedAt: at(ordinal + 0.5),
      ...(restart ? { restartContinuationOfRunId: RunId.make(`run:${ordinal - 1}`) } : {}),
    }) as OrchestrationV2Run;
  const history = [
    run(1, "message:user"),
    run(2, `${CONTINUATION}run:1`),
    run(3, "message:restart-continuation:run:2", true),
    run(4, `${CONTINUATION}run:3`),
  ];
  assert.equal(serverContinuationChainLength(history, history[3]!), 3);
  assert.equal(serverContinuationChainLength(history, history[1]!), 1);
  assert.equal(serverContinuationChainLength(history, history[0]!), 0);
  assert.equal(unattendedContinuationChainLength(history, history[3]!), 2);
  assert.equal(unattendedContinuationChainLength(history, history[2]!), 1);
  const human = run(5, "message:human");
  assert.equal(unattendedContinuationChainLength([...history, human], human), 0);
});
