import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type ForgeWorkItemSummary,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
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
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { moveBlocker } from "../peer/handoff/ThreadHandoff.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ArcRunReactor from "./ArcRunReactor.ts";
import * as ForgeWatchReactor from "./ForgeWatchReactor.ts";
import * as StalledChildReactor from "./StalledChildReactor.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";
import {
  ARC_RUN_ANSWER,
  ARC_RUN_NO_PROGRESS_CAP,
  ARC_RUN_STALL_IDLE_MINUTES,
  decideArcRunWake,
  arcRunWakeMessage,
  arcRunStallMessage,
  arcRunAttentionMessage,
  resolveUnattendedTurnNote,
} from "./arcRun.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ARC_RUN_WAKE_MESSAGE_PREFIX, isServerContinuationRun } from "./serverContinuation.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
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
const makeTestLayer = (
  layerDatabase: NonNullable<
    NonNullable<Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]>["databaseLayer"]
  >,
) =>
  Layer.mergeAll(
    ArcRunReactor.layer,
    ThreadWatchReactor.layer,
    UnattendedReactor.layer,
    DelegatedTaskQuestionReactor.layer,
    StalledChildReactor.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        NodeCrypto.layer,
        ServerSettings.ServerSettingsService.layerTest(),
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        ProviderReplayHarness.layerWithRegistry(
          { name: "arc-run" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  );

const layerTest = makeTestLayer(SqlitePersistence.layerMemory);

let arcNumbers = 7000;
let eventIds = 0;

const createThread = Effect.fn(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId: ProjectId.make("project:arc-run"),
    title: name,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

const send = Effect.fn(function* (
  threadId: ThreadId,
  id: string,
  from: "client" | "server" | "agent" = "client",
  dispatchMode: { readonly type: "queue_after_active" } | { readonly type: "start_immediately" } = {
    type: "queue_after_active",
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const createdBy = from === "agent" ? "agent" : "user";
  const creationSource = from === "client" ? "web" : from === "server" ? "server" : "mcp";
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}:${id}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}:${id}`),
    text: `message ${id}`,
    attachments: [],
    dispatchMode,
    createdBy,
    creationSource,
    ...(from === "agent" ? { senderThreadId: threadId } : {}),
  });
});

const arcRunCommand = Effect.fn(function* (
  threadId: ThreadId,
  id: string,
  body: {
    readonly op: "start" | "checkpoint" | "pause" | "end";
    readonly arc?: { readonly number: number; readonly ref?: string };
    readonly specs?: ReadonlyArray<number>;
    readonly phase?: string;
    readonly plan?: ReadonlyArray<number>;
    readonly current?: number | null;
    readonly deadlineAt?: string;
    readonly durationMinutes?: number;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "thread.arc-run",
    commandId: CommandId.make(`arc:${threadId}:${id}`),
    threadId,
    ...(body as { op: "start" }),
  } as never);
});

/** A thread that holds a run of its own Arc, with its first turn in progress. */
const setup = Effect.fn(function* (name: string, options: { readonly arc?: boolean } = {}) {
  const threadId = yield* createThread(name);
  const number = (arcNumbers += 1);
  if (options.arc !== false) {
    yield* arcRunCommand(threadId, "start", {
      op: "start",
      arc: { number, ref: `YS-ARC-${number}` },
    });
  }
  yield* send(threadId, "start");
  return { threadId, number, run: yield* latestRun(threadId) };
});

const records = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadRecords(threadId, ["runs", "messages"]),
  );

const latestRun = Effect.fn(function* (threadId: ThreadId) {
  const { runs } = yield* records(threadId);
  return runs.toSorted((a, b) => a.ordinal - b.ordinal).at(-1)!;
});

const wakes = (threadId: ThreadId) =>
  Effect.map(records(threadId), ({ messages }) =>
    messages.filter((message) => message.id.startsWith(ARC_RUN_WAKE_MESSAGE_PREFIX)),
  );

const arcRunOf = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    Effect.map(projections.getThread(threadId), (thread) => thread.arcRun),
  );

/** Records the run as ended and returns the event the reactor sees. */
const finish = Effect.fn(function* (
  run: OrchestrationV2Run,
  status: "completed" | "failed" | "interrupted" = "completed",
) {
  const now = yield* DateTime.now;
  const event = {
    id: EventId.make(`event:finish:${run.id}:${(eventIds += 1)}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
  } satisfies OrchestrationV2DomainEvent;
  yield* (yield* EventSink.EventSinkV2).write({ events: [event] });
  return event;
});

/** Makes `childId` a Spec lead delegated by `parentId`, as T3's own delegation would record. */
const delegateTo = Effect.fn(function* (parentId: ThreadId, childId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const child = yield* projections.getThread(childId);
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:lineage:${childId}`),
        type: "thread.metadata-updated",
        threadId: childId,
        occurredAt: now,
        payload: {
          ...child,
          lineage: { ...child.lineage, parentThreadId: parentId, relationshipToParent: "subagent" },
          agentTask: {
            role: "lead",
            taskClass: "non-ui",
            workId: "T3-1",
            attemptId: "1",
            workspacePath: "/fixture/lead",
            sourceRevision: "revision-one",
            requestFingerprint: "a".repeat(64),
            policyHash: "b".repeat(64),
            policyRevision: "test",
            briefHash: "c".repeat(64),
            sourceAccess: "scoped-write",
            toolProfile: "implementation",
            requested: modelSelection,
            assigned: null,
            effective: modelSelection,
          },
        } as never,
      },
    ],
  });
});

/** Starts a real delegated task from the parent's run and marks it working. */
const delegateSpec = Effect.fn(function* (
  parentId: ThreadId,
  parentRun: OrchestrationV2Run,
  name: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const before = (yield* projections.getThreadRecords(parentId, ["subagents"])).subagents;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate:${parentId}:${name}`),
    parentThreadId: parentId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: `Lead ${name}`,
    completionWake: "always",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const { subagents } = yield* projections.getThreadRecords(parentId, ["subagents"]);
  const task = subagents.find(
    (candidate) =>
      candidate.childThreadId !== null && !before.some((known) => known.id === candidate.id),
  )!;
  const { runs } = yield* projections.getThreadRecords(task.childThreadId!, ["runs"]);
  const childRun = runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1)!;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:task-run:${task.id}`),
        type: "run.updated",
        threadId: task.childThreadId!,
        runId: childRun.id,
        occurredAt: yield* DateTime.now,
        payload: { ...childRun, delegatedTaskId: task.id },
      },
    ],
  });
  return yield* settleTask(task, "running");
});

const settleTask = Effect.fn(function* (
  task: OrchestrationV2Subagent,
  status: "running" | "completed" | "failed",
  delivery?: "pending" | "acknowledged",
) {
  const now = yield* DateTime.now;
  const updated = {
    ...task,
    status,
    ...(status === "running"
      ? {}
      : { result: `Result ${status}`, completedAt: now, updatedAt: now }),
    ...(delivery === undefined
      ? {}
      : { completionDelivery: { state: delivery, observedByRunId: null } }),
  } as OrchestrationV2Subagent;
  const parent = yield* Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThreadRecords(task.threadId, ["turnItems"], {
      turnItemTypes: ["subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    }),
  );
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      ...(status === "running"
        ? []
        : parent.turnItems.map(
            (item) =>
              ({
                id: EventId.make(`event:task-item:${item.id}:${(eventIds += 1)}`),
                type: "turn-item.updated",
                threadId: task.threadId,
                runId: item.runId,
                occurredAt: now,
                payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
              }) as never,
          )),
      {
        id: EventId.make(`event:task:${task.id}:${(eventIds += 1)}`),
        type: "subagent.updated",
        threadId: task.threadId,
        occurredAt: now,
        payload: updated,
      } as never,
    ],
  });
  return updated;
});

const writeArcRunState = Effect.fn(function* (threadId: ThreadId, state: "paused" | "attention") {
  const thread = yield* Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.getThread(threadId),
  );
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:arc-state:${threadId}:${(eventIds += 1)}`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: { ...thread, arcRun: { ...thread.arcRun!, state } },
      },
    ],
  });
});

const watchForgeItem = (threadId: ThreadId, number: number) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.thread-watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      watching: true,
      target: { kind: "build_item", number, until: "unblocked" },
    }),
  );

/** The real Forge watch reactor, reading a Forge item from `read`; `null` is an unreadable item. */
const forgeWatchReactor = (read: () => Pick<ForgeWorkItemSummary, "waits"> | null) =>
  Effect.service(ForgeWatchReactor.ForgeWatchReactor).pipe(
    Effect.provide(
      ForgeWatchReactor.layer.pipe(
        Layer.fresh,
        Layer.provide(
          Layer.mock(ForgeWorkItems.ForgeWorkItems)({
            mentions: ({ numbers }) =>
              Effect.sync(() => {
                const item = read();
                return {
                  items: numbers.map((number) => ({
                    number,
                    unavailable: item === null,
                    url: `#${number}`,
                    readAt: null,
                    item:
                      item === null
                        ? null
                        : { title: "Dependency", ref: null, status: "ready", holds: [], ...item },
                  })),
                } as never;
              }),
          }),
        ),
      ),
    ),
  );

const buildWakes = (threadId: ThreadId) =>
  Effect.map(records(threadId), ({ messages }) =>
    messages.filter((message) => message.notification?.source.kind === "build_item"),
  );

it.effect(
  "reopens the store after expiry, wraps up once and still delivers a parked wake and held message",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filename = `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`;
      const server = () =>
        makeTestLayer(
          SqlitePersistence.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer)),
        );
      const { threadId, deadlineAt, at, heldId } = yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const threadId = yield* createThread("deadline-restart");
        const now = yield* DateTime.now;
        const deadlineAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        const at = DateTime.formatIso(DateTime.add(now, { minutes: 3 }));
        yield* arcRunCommand(threadId, "start", { op: "start", arc: { number: 9910 }, deadlineAt });
        yield* arcRunCommand(threadId, "start-again", {
          op: "start",
          arc: { number: 9910 },
          durationMinutes: 99,
        });
        yield* arcRunCommand(threadId, "checkpoint", { op: "checkpoint", phase: "Test" });
        assert.equal((yield* arcRunOf(threadId))?.deadlineAt, deadlineAt);
        yield* send(threadId, "start");
        const lead = yield* latestRun(threadId);
        yield* engine.dispatch({
          type: "thread.thread-watch",
          commandId: CommandId.make("deadline-restart:watch"),
          threadId,
          target: { kind: "time", at },
          watching: true,
          requestedByAgent: true,
        });
        yield* TestClock.adjust("1 minute");
        yield* reactor.sweep("watchdog");
        assert.equal((yield* arcRunOf(threadId))?.state, "active");
        assert.lengthOf(yield* wakes(threadId), 0);
        yield* send(threadId, "pending-result", "agent");
        const held = yield* latestRun(threadId);
        assert.isTrue(held.queueHeld);
        yield* reactor.handle(yield* finish(lead));
        assert.equal((yield* arcRunOf(threadId))?.state, "attention");
        assert.lengthOf(yield* wakes(threadId), 1);
        const wrapUp = yield* latestRun(threadId);
        yield* reactor.handle(yield* finish(wrapUp));
        return { threadId, deadlineAt, at, heldId: held.id };
      }).pipe(Effect.provide(server()));

      yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const watches = yield* ThreadWatchReactor.ThreadWatchReactor;
        yield* reactor.sweep("startup");
        yield* watches.sweep;
        assert.lengthOf(yield* wakes(threadId), 1);
        assert.include((yield* wakes(threadId))[0]!.text, "deadline wrap-up");
        const wakeEvent = yield* engine.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.threadId === threadId &&
              event.type === "message.updated" &&
              event.payload.notification?.parked === "woke",
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* TestClock.adjust("2 minutes");
        const [event] = yield* Fiber.join(wakeEvent);
        assert.equal(DateTime.formatIso(event!.occurredAt), at);
        const { thread, runs, messages } = yield* records(threadId);
        assert.equal(thread.arcRun?.state, "active");
        assert.equal(thread.arcRun?.deadlineAt, deadlineAt);
        assert.notEqual(runs.find((run) => run.id === heldId)?.queueHeld, true);
        const parkedMessage = messages.find((message) => message.notification?.parked === "woke")!;
        const note = yield* resolveUnattendedTurnNote({
          thread,
          messageId: parkedMessage.id,
          slashCommand: false,
          goalCommand: false,
          getAway: Effect.succeed(false),
          getThread: () => Effect.succeed(thread),
        });
        assert.match(note, /run deadline .* has passed/);
        for (const run of runs.filter(
          (run) => run.id === heldId || run.userMessageId === parkedMessage.id,
        )) {
          yield* reactor.handle(yield* finish(run));
        }
        yield* reactor.sweep("watchdog");
        assert.equal((yield* arcRunOf(threadId))?.deadlineAt, deadlineAt);
        assert.equal((yield* arcRunOf(threadId))?.state, "attention");
        assert.lengthOf(yield* wakes(threadId), 1);
      }).pipe(Effect.provide(server()));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(layerTest)("ArcRunReactor", (it) => {
  it.effect("wakes a completed Arc run with Away off, naming the Arc and its role", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, number, run } = yield* setup("wake");
      const event = yield* finish(run);
      yield* reactor.handle(event);
      const sent = yield* wakes(threadId);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, `YS-ARC-${number}`);
      assert.include(sent[0]!.text, "Arc lead");
      assert.include(sent[0]!.text, "not a new request");
      assert.include(sent[0]!.text, "No plan is recorded");
      assert.include(sent[0]!.text, "No current Spec is recorded");
      // A second look at the same ended turn changes nothing.
      yield* reactor.handle(event);
      assert.equal((yield* wakes(threadId)).length, 1);
    }),
  );

  it.effect(
    "stores the plan and current Spec, preserves omissions and removes the ended run from shells",
    () =>
      Effect.gen(function* () {
        const threadId = yield* createThread("planned");
        const arc = { number: (arcNumbers += 1) };
        yield* arcRunCommand(threadId, "start", {
          op: "start",
          arc,
          specs: [101, 102],
          plan: [102, 101],
          current: 102,
        });
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        assert.deepEqual((yield* arcRunOf(threadId))?.plan, [102, 101]);
        assert.equal((yield* projections.getThreadShell(threadId))?.arcRun?.current, 102);
        const projectionShell = Effect.map(
          projections.getThreadProjection(threadId),
          ProjectionStore.threadShellFromProjection,
        );
        assert.deepEqual((yield* projectionShell).arcRun, yield* arcRunOf(threadId));
        yield* arcRunCommand(threadId, "checkpoint", {
          op: "checkpoint",
          phase: "Implementing",
          plan: [101, 102],
          current: 101,
        });
        yield* arcRunCommand(threadId, "same", { op: "checkpoint", phase: "Implementing" });
        assert.deepEqual((yield* arcRunOf(threadId))?.plan, [101, 102]);
        assert.equal((yield* arcRunOf(threadId))?.current, 101);
        yield* arcRunCommand(threadId, "start-again", { op: "start", arc, specs: [101, 102] });
        assert.equal((yield* arcRunOf(threadId))?.current, 101);
        yield* arcRunCommand(threadId, "clear", {
          op: "checkpoint",
          phase: "Implementing",
          current: null,
        });
        assert.notProperty((yield* projections.getThreadShell(threadId))!.arcRun!, "current");
        yield* arcRunCommand(threadId, "end", { op: "end" });
        assert.notProperty((yield* projections.getThreadShell(threadId))!, "arcRun");
        assert.notProperty(yield* projectionShell, "arcRun");
      }),
  );

  it.effect(
    "refuses duplicate or out-of-scope plans and current Specs on start and checkpoint",
    () =>
      Effect.gen(function* () {
        for (const op of ["start", "checkpoint"] as const) {
          for (const [index, invalid] of [
            { plan: [101, 101], current: 101 },
            { plan: [101], current: 101 },
            { plan: [101, 103], current: 101 },
            { plan: [101, 102], current: 103 },
            { current: 103 },
          ].entries()) {
            const threadId = yield* createThread(`invalid-${op}-${index}`);
            const arc = { number: (arcNumbers += 1) };
            if (op === "checkpoint") {
              yield* arcRunCommand(threadId, "start", { op: "start", arc, specs: [101, 102] });
            }
            const result = yield* arcRunCommand(threadId, "invalid", {
              op,
              arc,
              specs: [101, 102],
              phase: "Implementing",
              ...invalid,
            }).pipe(Effect.exit);
            assert.equal(result._tag, "Failure");
          }
        }
        const threadId = yield* createThread("whole-plan");
        const arc = { number: (arcNumbers += 1) };
        yield* arcRunCommand(threadId, "start", {
          op: "start",
          arc,
          plan: [201, 202],
          current: 201,
        });
        const invalidCurrent = yield* arcRunCommand(threadId, "outside-plan", {
          op: "checkpoint",
          phase: "Implementing",
          current: 203,
        }).pipe(Effect.exit);
        assert.equal(invalidCurrent._tag, "Failure");
        const invalidPlan = yield* arcRunCommand(threadId, "drops-current", {
          op: "checkpoint",
          phase: "Implementing",
          plan: [202, 203],
        }).pipe(Effect.exit);
        assert.equal(invalidPlan._tag, "Failure");
        yield* arcRunCommand(threadId, "new-current", {
          op: "checkpoint",
          phase: "Implementing",
          plan: [203, 202],
          current: 203,
        });
        assert.deepEqual((yield* arcRunOf(threadId))?.plan, [203, 202]);
      }),
  );

  it.effect("only a changed phase or a different current Spec advances progress", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("plan-progress");
      yield* arcRunCommand(threadId, "start", {
        op: "start",
        arc: { number: (arcNumbers += 1) },
        plan: [101, 102],
        current: 101,
      });
      yield* arcRunCommand(threadId, "phase", { op: "checkpoint", phase: "Implementing" });
      const initial = (yield* arcRunOf(threadId))!.progressAt;
      yield* TestClock.adjust("1 minute");
      yield* arcRunCommand(threadId, "reorder", {
        op: "checkpoint",
        phase: "Implementing",
        plan: [102, 101],
      });
      assert.equal((yield* arcRunOf(threadId))?.progressAt, initial);
      yield* arcRunCommand(threadId, "clear", {
        op: "checkpoint",
        phase: "Implementing",
        current: null,
      });
      assert.equal((yield* arcRunOf(threadId))?.progressAt, initial);
      yield* arcRunCommand(threadId, "next", {
        op: "checkpoint",
        phase: "Implementing",
        current: 102,
      });
      const advanced = (yield* arcRunOf(threadId))!.progressAt;
      assert.notEqual(advanced, initial);
      yield* TestClock.adjust("1 minute");
      yield* arcRunCommand(threadId, "same", {
        op: "checkpoint",
        phase: "Implementing",
        current: 102,
      });
      assert.equal((yield* arcRunOf(threadId))?.progressAt, advanced);
      yield* arcRunCommand(threadId, "different", {
        op: "checkpoint",
        phase: "Implementing",
        current: 101,
      });
      assert.notEqual((yield* arcRunOf(threadId))?.progressAt, advanced);
    }),
  );

  it.effect("wake, stalled-child and attention notes describe the same plan and current Spec", () =>
    Effect.gen(function* () {
      const { threadId } = yield* setup("plan-notes");
      yield* arcRunCommand(threadId, "plan", {
        op: "checkpoint",
        phase: "Implementing",
        plan: [102, 101],
        current: 102,
      });
      const arcRun = (yield* arcRunOf(threadId))!;
      const messages = [
        arcRunWakeMessage({ arcRun, decision: { kind: "continue" }, answersQuestion: false }),
        arcRunStallMessage({
          arcRun,
          stall: { childThreadId: "child", title: "Spec lead", quietMinutes: 30, openWork: false },
        }),
        arcRunAttentionMessage({ arcRun, reason: "no-progress" }),
      ];
      for (const { text } of messages) {
        assert.include(text, "Arc lead");
        assert.include(text, "#102 → #101");
        assert.include(text, "current Spec: #102");
        assert.include(text, "last checkpoint: Implementing");
      }
    }),
  );

  it.effect("leaves a thread with no Arc run alone", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("no-arc", { arc: false });
      yield* reactor.handle(yield* finish(run));
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 0);
    }),
  );

  it.effect("waits for an active managed child continuation and wakes when it ends", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* setup("active-child-continuation");
      const task = yield* delegateSpec(parent.threadId, parent.run, "active-child-continuation");
      const childId = task.childThreadId!;

      const original = yield* latestRun(childId);
      assert.equal(original.delegatedTaskId, task.id);
      yield* finish(original);
      const continuation = {
        ...original,
        id: RunId.make(`run:${childId}:browser-result-continuation`),
        ordinal: original.ordinal + 1,
        userMessageId: MessageId.make(`message:${childId}:browser-result-continuation`),
        status: "queued" as const,
        requestedAt: yield* DateTime.now,
        startedAt: null,
        completedAt: null,
      };
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:browser-result-continuation-queued"),
            type: "run.updated",
            threadId: childId,
            runId: continuation.id,
            occurredAt: continuation.requestedAt,
            payload: continuation,
          },
        ],
      });
      yield* settleTask(task, "completed", "acknowledged");
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`ack:${task.id}`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        observedByRunId: parent.run.id,
      });
      const historicalTask = yield* delegateSpec(
        parent.threadId,
        parent.run,
        "historical-managed-result",
      );
      yield* finish(yield* latestRun(historicalTask.childThreadId!));
      yield* settleTask(historicalTask, "completed", "acknowledged");
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`ack:${historicalTask.id}`),
        parentThreadId: parent.threadId,
        taskId: historicalTask.id,
        observedByRunId: parent.run.id,
      });
      assert.include(
        ["queued", "preparing", "starting", "running", "waiting"],
        continuation.status,
      );
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const currentTask = (yield* projections.getThreadRecords(parent.threadId, [
        "subagents",
      ])).subagents.find((candidate) => candidate.id === task.id)!;
      assert.equal(currentTask.status, "completed");
      assert.equal(currentTask.completionDelivery?.state, "acknowledged");
      const continuations = yield* projections.getManagedChildContinuations(parent.threadId);
      assert.lengthOf(continuations, 1);
      assert.equal(continuations[0]!.task.id, task.id);
      assert.equal(continuations[0]!.resultRun.id, original.id);
      assert.equal(continuations[0]!.run.id, continuation.id);
      const parentState = yield* projections.getThreadRecords(parent.threadId, ["turnItems"]);
      const openItems = parentState.turnItems.filter((item) =>
        ["pending", "running", "waiting"].includes(item.status),
      );
      assert.lengthOf(openItems, 0);

      const parentCompletion = yield* finish(parent.run);
      yield* reactor.handle(parentCompletion);
      assert.lengthOf(yield* wakes(parent.threadId), 0);
      yield* orchestrator.dispatch({
        type: "thread.arc-run.wake",
        commandId: CommandId.make("authoritative-child-continuation-wake-check"),
        threadId: parent.threadId,
        trigger: "watchdog",
      });
      assert.lengthOf(yield* wakes(parent.threadId), 0);

      const completed = yield* finish(continuation);
      yield* reactor.handle(completed);
      assert.lengthOf(yield* wakes(parent.threadId), 1);
      yield* reactor.handle(completed);
      assert.lengthOf(yield* wakes(parent.threadId), 1);
    }),
  );

  it.effect(
    "a child can finish before its managed task while the Arc parent is paused or absent",
    () =>
      Effect.gen(function* () {
        const reactor = yield* ArcRunReactor.ArcRunReactor;

        const paused = yield* setup("paused-running-child");
        const pausedTask = yield* delegateSpec(paused.threadId, paused.run, "paused-running-child");
        yield* writeArcRunState(paused.threadId, "paused");
        const pausedChildFinished = yield* finish(yield* latestRun(pausedTask.childThreadId!));
        yield* reactor.handle(pausedChildFinished);
        assert.equal((yield* wakes(paused.threadId)).length, 0);
        assert.equal((yield* arcRunOf(paused.threadId))?.state, "paused");

        const inactive = yield* setup("inactive-running-child", { arc: false });
        const inactiveTask = yield* delegateSpec(
          inactive.threadId,
          inactive.run,
          "inactive-running-child",
        );
        const inactiveChildFinished = yield* finish(yield* latestRun(inactiveTask.childThreadId!));
        yield* reactor.handle(inactiveChildFinished);
        assert.equal((yield* wakes(inactive.threadId)).length, 0);
        assert.isUndefined(yield* arcRunOf(inactive.threadId));
      }),
  );

  it.effect.each(["preparing", "starting", "running", "waiting"] as const)(
    "the watchdog reports a stalled %s continuation after the result was delivered",
    (status) =>
      Effect.gen(function* () {
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* setup(`stalled-child-continuation-${status}`);
        const task = yield* delegateSpec(
          parent.threadId,
          parent.run,
          `stalled-child-continuation-${status}`,
        );
        const childId = task.childThreadId!;
        const resultRun = yield* latestRun(childId);
        yield* finish(resultRun);
        const continuation = {
          ...resultRun,
          id: RunId.make(`run:${childId}:stalled-continuation`),
          ordinal: resultRun.ordinal + 1,
          userMessageId: MessageId.make(`message:${childId}:stalled-continuation`),
          status,
          requestedAt: yield* DateTime.now,
          startedAt: yield* DateTime.now,
          completedAt: null,
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make(`event:stalled-continuation-started-${status}`),
              type: "run.updated",
              threadId: childId,
              runId: continuation.id,
              occurredAt: continuation.requestedAt,
              payload: continuation,
            },
          ],
        });
        yield* settleTask(task, "completed", "acknowledged");
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`ack-stalled:${task.id}`),
          parentThreadId: parent.threadId,
          taskId: task.id,
          observedByRunId: parent.run.id,
        });
        yield* reactor.handle(yield* finish(parent.run));

        const stalls = Effect.map(wakes(parent.threadId), (sent) =>
          sent.filter((message) => message.id.includes(":stall:")),
        );
        yield* TestClock.adjust("2 hours");
        yield* reactor.sweep("startup");
        assert.equal((yield* stalls).length, 0);
        yield* reactor.sweep("watchdog");
        assert.equal((yield* stalls).length, 1);
        assert.include((yield* stalls)[0]!.text, "silent for");
        yield* reactor.sweep("watchdog");
        assert.equal((yield* stalls).length, 1);

        yield* reactor.handle(yield* finish(continuation));
        assert.equal((yield* stalls).length, 1);
        assert.equal((yield* wakes(parent.threadId)).length, 1);
      }),
  );

  it.effect(
    "reports a stale queued continuation while an earlier continuation holds the queue",
    () =>
      Effect.gen(function* () {
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parent = yield* setup("stalled-queued-child-continuation");
        const task = yield* delegateSpec(
          parent.threadId,
          parent.run,
          "stalled-queued-child-continuation",
        );
        const childId = task.childThreadId!;
        const resultRun = yield* latestRun(childId);
        yield* finish(resultRun);
        yield* settleTask(task, "completed", "acknowledged");
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`ack-stalled-queued:${task.id}`),
          parentThreadId: parent.threadId,
          taskId: task.id,
          observedByRunId: parent.run.id,
        });

        const blockerMessageId = `stalled-queued-blocker:${childId}`;
        const blockerCommandId = CommandId.make(`send:${childId}:${blockerMessageId}`);
        yield* send(childId, blockerMessageId, "agent", { type: "start_immediately" });
        const blocker = yield* latestRun(childId);
        assert.include(["starting", "running"], blocker.status);
        assert.equal(
          blocker.userMessageId,
          MessageId.make(`message:${childId}:${blockerMessageId}`),
        );
        const blockerEffects = yield* outbox.listByCommandId(blockerCommandId);
        const pendingLaunch = blockerEffects.find(
          (effect) =>
            effect.request.type === "provider-turn.start" && effect.request.runId === blocker.id,
        );
        assert.equal(pendingLaunch?.status, "pending");

        const queuedMessageId = `stalled-queued-continuation:${childId}`;
        yield* send(childId, queuedMessageId, "agent");
        const queued = yield* latestRun(childId);
        assert.equal(queued.status, "queued");
        assert.equal(queued.userMessageId, MessageId.make(`message:${childId}:${queuedMessageId}`));
        assert.isTrue(
          (yield* projections.getThreadRecords(childId, ["messages"])).messages.some(
            (message) => message.id === queued.userMessageId,
          ),
        );
        const hasQueuedContinuation = Effect.map(
          projections.getManagedChildContinuations(parent.threadId),
          (continuations) =>
            continuations.some((continuation) => continuation.run.id === queued.id),
        );
        assert.isTrue(yield* hasQueuedContinuation);

        const parentCompletion = yield* finish(parent.run);
        yield* reactor.handle(parentCompletion);
        assert.lengthOf(yield* wakes(parent.threadId), 0);
        const stalls = Effect.map(wakes(parent.threadId), (sent) =>
          sent.filter((message) => message.id.includes(":stall:")),
        );

        yield* TestClock.adjust("29 minutes");
        assert.equal((yield* latestRun(childId)).status, "queued");
        assert.isTrue(yield* hasQueuedContinuation);
        yield* reactor.sweep("watchdog");
        assert.lengthOf(yield* stalls, 0);
        assert.equal(
          (yield* outbox.listByCommandId(blockerCommandId)).find(
            (effect) =>
              effect.request.type === "provider-turn.start" && effect.request.runId === blocker.id,
          )?.status,
          "pending",
        );

        yield* TestClock.adjust("1 minute");
        assert.equal((yield* latestRun(childId)).status, "queued");
        assert.isTrue(yield* hasQueuedContinuation);
        yield* reactor.sweep("watchdog");
        assert.lengthOf(yield* stalls, 1);
        assert.include((yield* stalls)[0]!.text, "silent for");
        assert.include((yield* stalls)[0]!.text, "30 minutes with nothing open");
        assert.equal((yield* latestRun(childId)).status, "queued");
        assert.equal(
          (yield* outbox.listByCommandId(blockerCommandId)).find(
            (effect) =>
              effect.request.type === "provider-turn.start" && effect.request.runId === blocker.id,
          )?.status,
          "pending",
        );
        yield* reactor.sweep("watchdog");
        assert.lengthOf(yield* stalls, 1);

        yield* reactor.handle(yield* finish(blocker));
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`resume-stalled-queued:${childId}`),
          threadId: childId,
        });
        const startedQueued = yield* latestRun(childId);
        assert.equal(startedQueued.id, queued.id);
        assert.equal(startedQueued.status, "starting");
        assert.isTrue(yield* hasQueuedContinuation);
        yield* reactor.handle(yield* finish(startedQueued));
        assert.lengthOf(yield* wakes(parent.threadId), 1);
      }),
  );

  it.effect("resumes the Arc on its normal sweep when a continuation fails", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* setup("failed-child-continuation");
      const task = yield* delegateSpec(parent.threadId, parent.run, "failed-child-continuation");
      const childId = task.childThreadId!;
      const resultRun = yield* latestRun(childId);
      yield* finish(resultRun);
      yield* settleTask(task, "completed", "acknowledged");
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`ack-failed-queued:${task.id}`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        observedByRunId: parent.run.id,
      });

      yield* send(childId, "failed-continuation-after-result", "agent", {
        type: "start_immediately",
      });
      const continuation = yield* latestRun(childId);
      assert.include(["starting", "running"], continuation.status);
      yield* reactor.handle(yield* finish(parent.run));
      assert.lengthOf(yield* wakes(parent.threadId), 0);

      yield* finish(continuation, "failed");
      const child = yield* projections.getThreadRecords(childId, ["runs", "turnItems"]);
      assert.equal(child.runs.find((run) => run.id === continuation.id)?.status, "failed");
      assert.lengthOf(
        yield* (yield* ProjectionStore.ProjectionStoreV2).getManagedChildContinuations(
          parent.threadId,
        ),
        0,
      );

      yield* reactor.sweep("watchdog");
      const sent = yield* wakes(parent.threadId);
      assert.lengthOf(sent, 1);
      assert.isFalse(sent[0]!.id.includes(":stall:"));
    }),
  );

  it.effect("does not report a continuation that is waiting for a pending permission", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* setup("permission-waiting-child-continuation");
      const task = yield* delegateSpec(
        parent.threadId,
        parent.run,
        "permission-waiting-child-continuation",
      );
      const childId = task.childThreadId!;
      yield* finish(yield* latestRun(childId));
      yield* settleTask(task, "completed", "acknowledged");
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`ack-permission-wait:${task.id}`),
        parentThreadId: parent.threadId,
        taskId: task.id,
        observedByRunId: parent.run.id,
      });

      yield* send(childId, "permission-waiting-continuation", "agent", {
        type: "start_immediately",
      });
      const continuation = yield* latestRun(childId);
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make(`request:permission-wait:${childId}`);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make(`event:permission-wait:run:${childId}`),
            type: "run.updated",
            threadId: childId,
            runId: continuation.id,
            occurredAt: now,
            payload: { ...continuation, status: "waiting", startedAt: now },
          },
          {
            id: EventId.make(`event:permission-wait:request:${childId}`),
            type: "runtime-request.updated",
            threadId: childId,
            runId: continuation.id,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: continuation.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      const parentCompletion = yield* finish(parent.run);
      yield* reactor.handle(parentCompletion);
      assert.lengthOf(yield* wakes(parent.threadId), 0);

      yield* TestClock.adjust("6 hours");
      yield* reactor.sweep("watchdog");
      assert.equal((yield* projections.getRuntimeRequest(childId, requestId))?.status, "pending");
      assert.equal((yield* latestRun(childId)).status, "waiting");
      assert.lengthOf(yield* wakes(parent.threadId), 0);
    }),
  );

  it.effect(
    "a paused run keeps its named deadline, declines new agent waits after it, and resets for its owner",
    () =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const threadId = yield* createThread("paused-at-deadline");
        const start = yield* DateTime.now;
        yield* arcRunCommand(threadId, "start", {
          op: "start",
          arc: { number: 9911 },
          durationMinutes: 2,
        });
        const deadlineAt = DateTime.formatIso(DateTime.add(start, { minutes: 2 }));
        assert.equal((yield* arcRunOf(threadId))?.deadlineAt, deadlineAt);
        yield* TestClock.adjust("1 minute");
        yield* send(threadId, "first-owner-message");
        assert.equal((yield* arcRunOf(threadId))?.deadlineAt, deadlineAt);
        yield* finish(yield* latestRun(threadId));
        yield* arcRunCommand(threadId, "pause", { op: "pause" });
        yield* TestClock.adjust("1 minute");
        yield* reactor.sweep("watchdog");
        assert.equal((yield* arcRunOf(threadId))?.state, "paused");
        assert.lengthOf(yield* wakes(threadId), 0);

        const watch = {
          type: "thread.thread-watch",
          threadId,
          watching: true,
        } as const;
        const declined = yield* engine
          .dispatch({
            ...watch,
            commandId: CommandId.make("paused-at-deadline:agent-watch"),
            target: {
              kind: "time",
              at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
            },
            requestedByAgent: true,
          })
          .pipe(Effect.result);
        assert.equal(declined._tag, "Failure");
        if (declined._tag === "Failure") {
          assert.equal(declined.failure._tag, "OrchestratorDispatchError");
          assert.include(String(declined.failure.cause), "deadline has passed");
        }
        assert.isEmpty((yield* records(threadId)).thread.parkedWaits ?? []);
        yield* engine.dispatch({
          ...watch,
          commandId: CommandId.make("paused-at-deadline:owner-watch"),
          target: { kind: "owner", question: "Can I continue?" },
          requestedByAgent: true,
        });
        assert.equal((yield* records(threadId)).thread.ownerWait?.question, "Can I continue?");

        const now = yield* DateTime.now;
        yield* send(threadId, "second-owner-message");
        assert.equal(
          (yield* arcRunOf(threadId))?.deadlineAt,
          DateTime.formatIso(DateTime.add(now, { days: 7 })),
        );
        assert.equal((yield* arcRunOf(threadId))?.state, "active");
      }),
  );

  it.effect("a child stall notice cannot bypass the Arc deadline", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* setup("deadline-stalled-child");
      yield* finish(parent.run);
      yield* TestClock.adjust("7 days");

      yield* orchestrator.dispatch({
        type: "thread.arc-run.wake",
        commandId: CommandId.make("deadline:stall-must-yield-to-attention"),
        threadId: parent.threadId,
        trigger: "watchdog",
        stall: {
          childThreadId: ThreadId.make("thread:deadline-stalled-child"),
          title: "A silent child",
          lastEventSequence: 1,
          quietMinutes: ARC_RUN_STALL_IDLE_MINUTES + 1,
          openWork: false,
        },
      });
      assert.equal((yield* wakes(parent.threadId)).length, 0);

      yield* reactor.sweep("watchdog");
      const sent = yield* wakes(parent.threadId);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "stopped waking");
      assert.isFalse(sent[0]!.id.includes(":stall:"));
    }),
  );

  it.effect("waits while a queued message or a watch will bring the thread back", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const queued = yield* setup("queued");
      yield* send(queued.threadId, "follow-up", "server");
      yield* reactor.handle(yield* finish(queued.run));
      assert.equal((yield* wakes(queued.threadId)).length, 0);

      const watching = yield* setup("watching");
      const other = yield* createThread("watched");
      yield* orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("watch:watching"),
        threadId: watching.threadId,
        watching: true,
        target: { kind: "thread", threadId: other },
      });
      yield* reactor.handle(yield* finish(watching.run));
      assert.equal((yield* wakes(watching.threadId)).length, 0);
    }),
  );

  it.effect("the watchdog stays quiet over a waiting run, then wakes it once that changes", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const engine = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("quiet");
      yield* send(threadId, "behind", "server");
      const queued = yield* latestRun(threadId);
      const started = yield* engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.runId === queued.id &&
            event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* finish(run);
      yield* Fiber.join(started);
      const before = (yield* records(threadId)).runs.length;
      yield* reactor.sweep("watchdog");
      assert.equal((yield* records(threadId)).runs.length, before);
      assert.equal((yield* wakes(threadId)).length, 0);

      yield* finish(yield* latestRun(threadId));
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 1);
    }),
  );

  it.effect("a failed run waits for the watchdog, and a startup pass finds an idle run", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const failed = yield* setup("failed");
      const event = yield* finish(failed.run, "failed");
      yield* reactor.handle(event);
      assert.equal((yield* wakes(failed.threadId)).length, 0);
      yield* reactor.sweep("watchdog");
      const sent = yield* wakes(failed.threadId);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "failed");

      const idle = yield* setup("idle-through-restart");
      yield* finish(idle.run);
      yield* reactor.sweep("startup");
      assert.equal((yield* wakes(idle.threadId)).length, 1);
    }),
  );

  it.effect("a non-time parked wait holds an Arc wake until it fires", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("parked-build-trigger");
      yield* orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("park:arc-build-trigger"),
        threadId,
        target: { kind: "build_item", number: 7497, until: "unblocked" },
        watching: true,
        expectedMs: 5_700 * 60_000,
        note: "Continue once #7497 unblocks.",
      });

      const finishEvent = yield* finish(run);
      yield* reactor.handle(finishEvent);
      assert.lengthOf(yield* wakes(threadId), 0);

      yield* reactor.sweep("watchdog");
      assert.lengthOf(yield* wakes(threadId), 0);
    }),
  );

  it.effect(
    "delivers a parked wake queued before expiry without starting ordinary queued work",
    () =>
      Effect.gen(function* () {
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const watches = yield* ThreadWatchReactor.ThreadWatchReactor;
        const engine = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* createThread("queued-parked-wake-at-deadline");
        const now = yield* DateTime.now;
        const deadlineAt = DateTime.formatIso(DateTime.add(now, { minutes: 2 }));
        const at = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        yield* arcRunCommand(threadId, "start", { op: "start", arc: { number: 9912 }, deadlineAt });
        yield* send(threadId, "start");
        const lead = yield* latestRun(threadId);
        yield* send(threadId, "ordinary", "agent");
        const ordinary = yield* latestRun(threadId);
        assert.equal(ordinary.status, "queued");
        assert.notEqual(ordinary.queueHeld, true);
        yield* engine.dispatch({
          type: "thread.thread-watch",
          commandId: CommandId.make("queued-parked-wake:watch"),
          threadId,
          target: { kind: "time", at },
          watching: true,
        });
        yield* TestClock.adjust("1 minute");
        yield* watches.sweep;
        const queuedWake = yield* latestRun(threadId);
        assert.equal(queuedWake.status, "queued");
        assert.equal(
          (yield* records(threadId)).messages.find(
            (message) => message.id === queuedWake.userMessageId,
          )?.notification?.parked,
          "woke",
        );

        yield* TestClock.adjust("1 minute");
        const started = yield* engine.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.runId === queuedWake.id &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* reactor.handle(yield* finish(lead));
        const [event] = yield* Fiber.join(started);
        assert.lengthOf(yield* wakes(threadId), 0);
        assert.equal(
          (yield* records(threadId)).runs.find((run) => run.id === ordinary.id)?.status,
          "queued",
        );
        if (event?.type !== "run.updated") throw new Error("Expected the parked wake to start");
        yield* reactor.handle(yield* finish(event.payload));
        yield* reactor.sweep("watchdog");
        assert.equal((yield* arcRunOf(threadId))?.state, "attention");
        assert.equal((yield* arcRunOf(threadId))?.deadlineAt, deadlineAt);
        assert.lengthOf(yield* wakes(threadId), 1);
        assert.isTrue(
          (yield* records(threadId)).runs.find((run) => run.id === ordinary.id)?.queueHeld,
        );
      }),
  );

  it.effect("a parked time wait holds an Arc wake until its timer fires once", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const threadWatchReactor = yield* ThreadWatchReactor.ThreadWatchReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("parked-time-trigger");
      const at = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
      const parked = yield* orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("park:arc-time-trigger"),
        threadId,
        target: { kind: "time", at },
        watching: true,
        note: "Resume the Arc when this wait is due.",
      });
      for (const stored of parked.storedEvents) {
        yield* threadWatchReactor.handle(stored.event);
      }

      const finishEvent = yield* finish(run);
      yield* reactor.handle(finishEvent);
      assert.lengthOf(yield* wakes(threadId), 0);

      const waitForTimerWake = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === threadId &&
            event.type === "message.updated" &&
            event.payload.id.startsWith(`message:${threadId}:wait:`),
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("59 seconds");
      assert.lengthOf(yield* wakes(threadId), 0);
      assert.lengthOf(
        (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter((message) =>
          message.id.startsWith(`message:${threadId}:wait:`),
        ),
        0,
      );

      yield* TestClock.adjust("1 second");
      yield* Fiber.join(waitForTimerWake);
      const messages = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages;
      assert.lengthOf(yield* wakes(threadId), 0);
      assert.lengthOf(
        messages.filter((message) => message.id.startsWith(`message:${threadId}:wait:`)),
        1,
      );
      yield* threadWatchReactor.sweep;
      assert.lengthOf(
        (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter((message) =>
          message.id.startsWith(`message:${threadId}:wait:`),
        ),
        1,
      );
    }),
  );

  it.effect("needs attention after repeated wakes with no advancing checkpoint", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("cap");
      yield* arcRunCommand(threadId, "first", {
        op: "checkpoint",
        phase: "Implementing",
        plan: [101, 102],
        current: 101,
      });
      let current = run;
      for (let wake = 0; wake < ARC_RUN_NO_PROGRESS_CAP; wake += 1) {
        yield* reactor.handle(yield* finish(current));
        current = yield* latestRun(threadId);
        yield* TestClock.adjust("1 minute");
        // Checkpointing the same phase is not progress.
        yield* arcRunCommand(threadId, `same:${wake}`, {
          op: "checkpoint",
          phase: "Implementing",
          plan: wake % 2 === 0 ? [102, 101] : [101, 102],
        });
      }
      assert.equal((yield* wakes(threadId)).length, ARC_RUN_NO_PROGRESS_CAP);
      assert.equal((yield* arcRunOf(threadId))?.state, "active");
      yield* reactor.handle(yield* finish(current));
      assert.equal((yield* arcRunOf(threadId))?.state, "attention");
      const sent = yield* wakes(threadId);
      assert.equal(sent.length, ARC_RUN_NO_PROGRESS_CAP + 1);
      assert.isTrue(
        sent.some((message) => message.text.includes("last turn until the owner replies")),
      );
      // The report turn ends and nothing follows, from an event or the watchdog.
      yield* reactor.handle(yield* finish(yield* latestRun(threadId)));
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, ARC_RUN_NO_PROGRESS_CAP + 1);
      // The owner's message puts it back to work.
      yield* send(threadId, "owner");
      assert.equal((yield* arcRunOf(threadId))?.state, "active");
    }),
  );

  it.effect("an advancing checkpoint resets the no-progress count", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("advancing");
      let current = run;
      for (let wake = 0; wake < ARC_RUN_NO_PROGRESS_CAP + 2; wake += 1) {
        yield* reactor.handle(yield* finish(current));
        current = yield* latestRun(threadId);
        yield* TestClock.adjust("1 minute");
        yield* arcRunCommand(threadId, `phase:${wake}`, {
          op: "checkpoint",
          phase: `Spec ${wake}`,
        });
      }
      assert.equal((yield* arcRunOf(threadId))?.state, "active");
    }),
  );

  it.effect("Stop pauses the run through later events, and only the owner resumes it", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("stop");
      const finished = yield* finish(run);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:stop"),
        threadId,
      });
      assert.equal((yield* arcRunOf(threadId))?.state, "paused");
      yield* reactor.handle(finished);
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 0);

      // A server message marked as the user's is not the owner speaking.
      yield* send(threadId, "failover", "server");
      assert.equal((yield* arcRunOf(threadId))?.state, "paused");

      yield* send(threadId, "resume");
      const resumed = yield* arcRunOf(threadId);
      assert.equal(resumed?.state, "active");
      assert.equal(resumed?.resumed, true);
    }),
  );

  it.effect("Stop pauses a run whose turn is still going, and holds it through a sweep", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId } = yield* setup("stop-live");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:stop-live"),
        threadId,
      });
      assert.equal((yield* arcRunOf(threadId))?.state, "paused");
      yield* reactor.sweep("startup");
      assert.equal((yield* wakes(threadId)).length, 0);
    }),
  );

  it.effect("Stop and the owner's message both cancel a queued wake", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("stale-wake");
      yield* reactor.handle(yield* finish(run));
      const wakeRun = yield* latestRun(threadId);
      assert.isTrue(wakeRun.userMessageId.startsWith(ARC_RUN_WAKE_MESSAGE_PREFIX));
      yield* send(threadId, "owner");
      const { runs } = yield* records(threadId);
      const cancelled = runs.find((candidate) => candidate.id === wakeRun.id);
      assert.notEqual(cancelled?.status, "queued");

      const stopped = yield* setup("stale-wake-stop");
      yield* reactor.handle(yield* finish(stopped.run));
      const staleRun = yield* latestRun(stopped.threadId);
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:stale-wake-stop"),
        threadId: stopped.threadId,
      });
      const after = (yield* records(stopped.threadId)).runs.find(
        (candidate) => candidate.id === staleRun.id,
      );
      assert.notEqual(after?.status, "queued");
    }),
  );

  it.effect("only an explicit end finishes a run, and a Forge hold's watch keeps it quiet", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("end");
      // A final-sounding turn still gets woken.
      yield* reactor.handle(yield* finish(run));
      assert.equal((yield* wakes(threadId)).length, 1);
      yield* arcRunCommand(threadId, "end", { op: "end" });
      assert.isUndefined(yield* arcRunOf(threadId));
      yield* reactor.handle(yield* finish(yield* latestRun(threadId)));
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 1);
    }),
  );

  it.effect("a second thread cannot start a run on an Arc that has one", () =>
    Effect.gen(function* () {
      const first = yield* setup("owner-thread");
      const second = yield* createThread("second-thread");
      const refused = yield* Effect.exit(
        arcRunCommand(second, "start", { op: "start", arc: { number: first.number } }),
      );
      assert.isTrue(refused._tag === "Failure");
      assert.isUndefined(yield* arcRunOf(second));
    }),
  );

  it.effect("settling or archiving ends the run, and unsettling does not restart it", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("settle");
      const finished = yield* finish(run);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle:settle"),
        threadId,
      });
      assert.isUndefined(yield* arcRunOf(threadId));
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("unsettle:settle"),
        threadId,
        reason: "user",
      });
      yield* reactor.handle(finished);
      assert.isUndefined(yield* arcRunOf(threadId));
      assert.equal((yield* wakes(threadId)).length, 0);
    }),
  );

  it.effect("automatic settlement leaves a thread with an Arc run alone", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, run } = yield* setup("no-auto-settle");
      yield* finish(run);
      assert.lengthOf(yield* projections.getSettlementCandidates(threadId), 0);
      yield* arcRunCommand(threadId, "end", { op: "end" });
      assert.lengthOf(yield* projections.getSettlementCandidates(threadId), 1);
    }),
  );

  it.effect("a running Arc blocks moving the thread until it is paused", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* setup("move");
      assert.include(moveBlocker(yield* projections.getThread(threadId), null) ?? "", "Arc");
      yield* arcRunCommand(threadId, "pause", { op: "pause" });
      assert.isNull(moveBlocker(yield* projections.getThread(threadId), null));
    }),
  );

  it.effect("a Spec lead's turn-end goes to its Arc lead, with Away on, not back to itself", () =>
    Effect.gen(function* () {
      const unattended = yield* UnattendedReactor.UnattendedReactor;
      const parent = yield* setup("arc-parent");
      const child = yield* setup("spec-lead", { arc: false });
      yield* delegateTo(parent.threadId, child.threadId);
      yield* unattended.setAway(true);
      yield* unattended.handle(yield* finish(child.run));
      const { messages } = yield* records(child.threadId);
      assert.isFalse(messages.some((message) => message.id.includes("unattended-continuation")));
      yield* unattended.setAway(false);
    }),
  );

  it.effect("an Arc lead's own question is answered in words true with the owner present", () =>
    Effect.gen(function* () {
      const unattended = yield* UnattendedReactor.UnattendedReactor;
      const { threadId, run } = yield* setup("own-question");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const requestId = RuntimeRequestId.make("request:own-question");
      const sessionId = ProviderSessionId.make("session:own-question");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:session:own-question"),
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
      const requestEvent = {
        id: EventId.make("event:request:own-question"),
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
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* (yield* EventSink.EventSinkV2).write({ events: [requestEvent] });
      const item = {
        id: EventId.make("event:item:own-question"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          type: "user_input_request",
          id: TurnItemId.make("item:own-question"),
          threadId,
          runId: run.id,
          nodeId: NodeId.make("node:own-question"),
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
          questions: [{ id: "Which?", header: "Which", question: "Which?", options: [] }],
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* (yield* EventSink.EventSinkV2).write({ events: [item] });
      yield* unattended.handle(requestEvent);
      const updated = yield* projections.getRuntimeRequest(threadId, requestId);
      assert.notEqual(updated?.status, "pending");
      assert.notInclude(ARC_RUN_ANSWER, "away");
    }),
  );

  it.effect("a Spec lead's question reaches the Arc lead, told to decide rather than ask", () =>
    Effect.gen(function* () {
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* setup("asking-parent");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:asking"),
        parentThreadId: parent.threadId,
        parentRunId: parent.run.id,
        parentNodeId: parent.run.rootNodeId!,
        task: "Run the Spec",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { subagents } = yield* projections.getThreadRecords(parent.threadId, ["subagents"]);
      const task = subagents.find((candidate) => candidate.childThreadId !== null)!;
      const childId = task.childThreadId!;
      yield* delegateTo(parent.threadId, childId);
      const childRun = yield* latestRun(childId);
      const now = yield* DateTime.now;
      const requestEvent = (kind: "user_input" | "command") =>
        ({
          id: EventId.make(`event:request:child:${kind}`),
          type: "runtime-request.updated",
          threadId: childId,
          runId: childRun.id,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(`request:child:${kind}`),
            nodeId: childRun.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        }) satisfies Extract<OrchestrationV2DomainEvent, { type: "runtime-request.updated" }>;
      const question = requestEvent("user_input");
      yield* (yield* EventSink.EventSinkV2).write({ events: [question] });
      yield* reactor.handle(question);
      const afterQuestion = (yield* records(parent.threadId)).messages;
      const wake = afterQuestion.find((message) => message.id.includes("delegated-task-question"));
      assert.include(wake?.text ?? "", "You answer for this Arc");
      assert.notInclude(wake?.text ?? "", "otherwise ask the user");

      const approval = requestEvent("command");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          approval,
          {
            id: EventId.make("event:item:child-approval"),
            type: "turn-item.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: {
              type: "approval_request",
              id: TurnItemId.make("item:child-approval"),
              threadId: childId,
              runId: childRun.id,
              nodeId: childRun.rootNodeId!,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "waiting",
              title: null,
              requestKind: "command",
              prompt: "Run rm in the scratch folder?",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId: RuntimeRequestId.make("request:child:command"),
            },
          } as never,
        ],
      });
      yield* reactor.handle(approval);
      const told = (yield* records(parent.threadId)).messages.filter((message) =>
        message.text.includes("Only the owner can answer this"),
      );
      assert.equal(told.length, 1);
      assert.include(told[0]!.text, "Run rm in the scratch folder?");
      assert.equal(
        (yield* projections.getRuntimeRequest(childId, approval.payload.id))?.status,
        "pending",
      );
      const approvalWake = (yield* records(parent.threadId)).runs.find(
        (run) => run.userMessageId === told[0]!.id,
      )!;
      assert.equal(approvalWake.status, "queued");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            ...approval,
            id: EventId.make("event:request:child:command:resolved"),
            payload: { ...approval.payload, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* finish(parent.run);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:asking-parent:resolved-approval"),
        threadId: parent.threadId,
      });
      assert.equal(
        (yield* records(parent.threadId)).runs.find((run) => run.id === approvalWake.id)?.status,
        "cancelled",
      );
    }),
  );

  it.effect("the watchdog tells the lead once about a silent child, and never touches it", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* setup("stall-parent");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:stall"),
        parentThreadId: parent.threadId,
        parentRunId: parent.run.id,
        parentNodeId: parent.run.rootNodeId!,
        task: "Run the Spec",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { subagents } = yield* projections.getThreadRecords(parent.threadId, ["subagents"]);
      const task = subagents.find((candidate) => candidate.childThreadId !== null)!;
      const childId = task.childThreadId!;
      const childRun = yield* latestRun(childId);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:child:running"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make("event:task:running"),
            type: "subagent.updated",
            threadId: parent.threadId,
            runId: parent.run.id,
            occurredAt: now,
            payload: { ...task, status: "running" },
          } as never,
        ],
      });
      const stalls = Effect.map(wakes(parent.threadId), (sent) =>
        sent.filter((message) => message.id.includes(":stall:")),
      );
      yield* reactor.sweep("watchdog");
      assert.equal((yield* stalls).length, 0);

      yield* TestClock.adjust("2 hours");
      yield* reactor.sweep("startup");
      assert.equal((yield* stalls).length, 0);
      yield* reactor.sweep("watchdog");
      const reported = yield* stalls;
      assert.equal(reported.length, 1);
      assert.include(reported[0]!.text, "silent for");
      // Nothing changed in the child, so the next pass has nothing new to say.
      yield* reactor.sweep("watchdog");
      assert.equal((yield* stalls).length, 1);
      assert.equal((yield* latestRun(childId)).status, "running");
    }),
  );

  it.effect(
    "takes an Arc across two Specs, a failure, a restart and a dependency with no human",
    () =>
      Effect.gen(function* () {
        const reactor = yield* ArcRunReactor.ArcRunReactor;
        const { threadId, run } = yield* setup("journey");
        const humanMessages = Effect.map(records(threadId), ({ messages }) =>
          messages.filter((message) => message.role === "user" && message.createdBy === "user"),
        );
        const humansAtStart = (yield* humanMessages).length;
        const looks = { blocked: true };
        const forge = yield* forgeWatchReactor(() => ({
          waits: looks.blocked
            ? [{ number: 100, title: "Prerequisite", status: "in_progress", required: "landed" }]
            : [],
        }));

        // Spec 1's lead is out, so the Arc lead's turn ending and the watchdog both stay quiet.
        const spec1 = yield* delegateSpec(threadId, run, "spec-1");
        yield* reactor.handle(yield* finish(run));
        yield* reactor.sweep("watchdog");
        assert.equal((yield* wakes(threadId)).length, 0);

        // Spec 1's lead fails. Its result is owed, then delivered, and only then is the lead woken.
        yield* settleTask(spec1, "failed", "pending");
        yield* reactor.sweep("watchdog");
        assert.equal((yield* wakes(threadId)).length, 0);
        yield* settleTask(spec1, "failed", "acknowledged");
        yield* reactor.sweep("watchdog");
        assert.equal((yield* wakes(threadId)).length, 1);

        // The lead re-reads, retries with a Spec 2 lead, and the provider's turn fails: no retry
        // storm from the event, and the watchdog is what brings it back.
        yield* TestClock.adjust("1 minute");
        yield* arcRunCommand(threadId, "spec-2", { op: "checkpoint", phase: "Spec 2" });
        const failing = yield* latestRun(threadId);
        const spec2 = yield* delegateSpec(threadId, failing, "spec-2");
        yield* settleTask(spec2, "completed", "acknowledged");
        yield* reactor.handle(yield* finish(failing, "failed"));
        assert.equal((yield* wakes(threadId)).length, 1);
        yield* reactor.sweep("watchdog");
        assert.equal((yield* wakes(threadId)).length, 2);

        // The server restarts with that turn just ended: a fresh reactor carries it on from durable
        // state alone.
        yield* finish(yield* latestRun(threadId));
        const restarted = yield* Effect.service(ArcRunReactor.ArcRunReactor).pipe(
          Effect.provide(Layer.fresh(ArcRunReactor.layer)),
        );
        yield* restarted.sweep("startup");
        assert.equal((yield* wakes(threadId)).length, 3);

        // Only a work dependency remains: its watch keeps the run quiet without a model call.
        yield* TestClock.adjust("1 minute");
        yield* arcRunCommand(threadId, "dependency", {
          op: "checkpoint",
          phase: "Waiting on a prerequisite",
        });
        yield* watchForgeItem(threadId, 99);
        yield* restarted.handle(yield* finish(yield* latestRun(threadId)));
        yield* restarted.sweep("watchdog");
        yield* forge.sweep;
        assert.equal((yield* wakes(threadId)).length, 3);
        assert.equal((yield* buildWakes(threadId)).length, 0);

        // The dependency lands: Forge's own check wakes it, and it proves the outcome and ends the run.
        looks.blocked = false;
        yield* TestClock.adjust("1 minute");
        yield* forge.sweep;
        assert.equal((yield* buildWakes(threadId)).length, 1);
        yield* arcRunCommand(threadId, "done", { op: "end" });
        yield* restarted.sweep("watchdog");
        assert.isUndefined(yield* arcRunOf(threadId));
        assert.equal((yield* wakes(threadId)).length, 3);
        assert.equal((yield* humanMessages).length, humansAtStart);
      }),
  );

  it.effect(
    "a quiet child marks its top-level thread stalled, never touches it, and clears when it speaks",
    () =>
      Effect.gen(function* () {
        const reactor = yield* StalledChildReactor.StalledChildReactor;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* setup("stalled-parent", { arc: false });
        const task = yield* delegateSpec(parent.threadId, parent.run, "quiet");
        const childId = task.childThreadId!;
        const childRun = yield* latestRun(childId);
        const sink = yield* EventSink.EventSinkV2;
        const started = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:stalled:running"),
              type: "run.updated",
              threadId: childId,
              runId: childRun.id,
              occurredAt: started,
              payload: { ...childRun, status: "running", startedAt: started },
            },
          ],
        });
        // The parent's own turn ends with the child still working.
        yield* finish(parent.run);
        const standing = Effect.map(orchestrator.getThreadShell(parent.threadId), (shell) => shell);

        yield* TestClock.adjust("29 minutes");
        yield* reactor.sweep;
        assert.equal((yield* standing)?.standing?.state, "working");

        // The server's own bookkeeping on the child is not the provider speaking.
        yield* orchestrator.dispatch({
          type: "thread.visit",
          commandId: CommandId.make("stalled:bookkeeping"),
          threadId: childId,
          visitedAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        const marked = yield* standing;
        assert.equal(marked?.standing?.state, "stalled");
        assert.equal(marked?.standing?.stalled?.childThreadId, childId);
        assert.equal(DateTime.formatIso(started), marked?.standing?.stalled?.since);
        assert.equal((yield* latestRun(childId)).status, "running");
        const marks = Effect.map(
          Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
            projections.getThread(parent.threadId),
          ),
          (thread) => thread.stalled,
        );

        // A pass with nothing new changes nothing.
        const before = yield* orchestrator.getThreadEventSequence(parent.threadId);
        yield* reactor.sweep;
        assert.equal(yield* orchestrator.getThreadEventSequence(parent.threadId), before);

        // The child produces a provider event: the mark clears.
        const spoke = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:stalled:spoke"),
              type: "run.updated",
              threadId: childId,
              runId: childRun.id,
              occurredAt: spoke,
              payload: { ...childRun, status: "running", startedAt: started },
            },
          ],
        });
        yield* reactor.sweep;
        assert.isUndefined(yield* marks);
        assert.equal((yield* standing)?.standing?.state, "working");
      }),
  );

  it.effect(
    "a parent stays working between a child finishing and its result being delivered, in both shell builders",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const parent = yield* setup("delivery-gap-parent", { arc: false });
        const first = yield* delegateSpec(parent.threadId, parent.run, "first");
        const second = yield* delegateSpec(parent.threadId, parent.run, "second");
        yield* finish(parent.run);
        const standings = Effect.gen(function* () {
          const sql = (yield* orchestrator.getThreadShell(parent.threadId))?.standing?.state;
          const memory = ProjectionStore.threadShellFromProjection(
            yield* projections.getThreadProjection(parent.threadId),
          ).standing?.state;
          return [sql, memory];
        });
        assert.deepEqual(yield* standings, ["working", "working"]);

        // A follow-up task starts with completionDelivery "pending" while still running/waiting;
        // that must not count as an undelivered result before the task itself is terminal.
        const parkedNow = DateTime.formatIso(yield* DateTime.now);
        for (const task of [first, second]) {
          const childThread = yield* projections.getThread(task.childThreadId!);
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make(`event:parked-child:${task.id}`),
                type: "thread.metadata-updated",
                threadId: childThread.id,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...childThread,
                  agentTask: {
                    role: "implementer",
                    taskClass: "non-ui",
                    workId: "arc",
                    attemptId: "1",
                    workspacePath: "/tmp",
                    executionBoundary: "workspace-sandbox",
                    requestFingerprint: "a".repeat(64),
                    policyHash: "b".repeat(64),
                    policyRevision: "1",
                    briefHash: "c".repeat(64),
                    sourceAccess: "scoped-write",
                    toolProfile: "implementation",
                    requested: { instanceId, model: "gpt-5", pinned: true, options: [] },
                    assigned: null,
                    effective: { instanceId, model: "gpt-5", pinned: true, options: [] },
                    browserTasks: true,
                  },
                  parkedWaits: [
                    {
                      id: `wait:${task.id}`,
                      title: "Build #7497",
                      startedAt: parkedNow,
                      expectedAt: parkedNow,
                      givesUpAt: parkedNow,
                      target: { kind: "build_item", number: 7497, until: "unblocked" },
                    },
                  ],
                },
              },
            ],
          });
          const childRun = yield* latestRun(task.childThreadId!);
          yield* finish(childRun);
          yield* settleTask(task, "running", "pending");
        }
        yield* orchestrator.recoverDelegatedTasks;
        const afterSweep = (yield* projections.getThreadRecords(parent.threadId, ["subagents"]))
          .subagents;
        assert.isNull(afterSweep.find((task) => task.id === first.id)?.result ?? null);
        assert.equal(afterSweep.find((task) => task.id === first.id)?.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadShell(parent.threadId))?.standing?.state,
          "waiting",
        );

        yield* settleTask(first, "completed", "pending");
        assert.deepEqual(yield* standings, ["working", "working"]);

        // The last child is done and the parent's turn is over, but its result is not delivered.
        yield* settleTask(second, "completed", "pending");
        assert.deepEqual(yield* standings, ["working", "working"]);

        yield* settleTask(first, "completed", "acknowledged");
        assert.deepEqual(yield* standings, ["working", "working"]);
        yield* settleTask(second, "completed", "acknowledged");
        assert.deepEqual(yield* standings, ["finished", "finished"]);
      }),
  );

  it.effect(
    "continues an open follow-up across subagent wakes and advice answers, and recovers superseded follow-up tasks without leaving the parent working",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* setup("followup-wake-advice-parent", { arc: false });
        const original = yield* delegateSpec(parent.threadId, parent.run, "spec-lead");
        const childId = original.childThreadId!;
        yield* finish(yield* latestRun(childId));
        yield* settleTask(original, "completed", "acknowledged");

        // Start follow-up F1 on the child thread.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:followup-f1"),
          threadId: childId,
          senderThreadId: parent.threadId,
          messageId: MessageId.make("message:followup-f1"),
          text: "Land the Spec after review.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const f1Run = yield* latestRun(childId);
        const f1TaskId = f1Run.delegatedTaskId!;
        assert.isDefined(f1TaskId);
        assert.notEqual(f1TaskId, original.id);

        // F1 spawns a reviewer subagent on the child thread, then F1's turn ends.
        const reviewerTask = yield* delegateSpec(childId, f1Run, "reviewer");
        yield* finish(f1Run);
        yield* finish(yield* latestRun(reviewerTask.childThreadId!));

        // The reviewer's completion wakes the child thread (delegatedCompletion.parentRunId = f1Run.id),
        // and that wake run asks blocking advice before completing.
        const now = yield* DateTime.now;
        const wakeRunId = RunId.make(`run:${childId}:reviewer-wake`);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO advice_consultations (
          worker_thread_id, worker_run_id, request_id, parent_thread_id, fingerprint, payload_json, status, request_delivered, answer_delivered
        ) VALUES (
          ${childId}, ${wakeRunId}, 'quota-advice', ${parent.threadId}, 'fp', '{"blocking":true}', 'pending', 1, 0
        )`;
        yield* settleTask(reviewerTask, "completed", "acknowledged");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:reviewer-wake-msg"),
              type: "message.updated",
              threadId: childId,
              runId: wakeRunId,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:reviewer-wake"),
                threadId: childId,
                runId: wakeRunId,
                nodeId: null,
                role: "user",
                text: "Reviewer finished.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: {
                  parentRunId: f1Run.id,
                  generation: 1,
                  taskIds: [reviewerTask.id],
                },
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:reviewer-wake-run"),
              type: "run.updated",
              threadId: childId,
              runId: wakeRunId,
              occurredAt: now,
              payload: {
                ...f1Run,
                id: wakeRunId,
                ordinal: f1Run.ordinal + 1,
                userMessageId: MessageId.make("message:reviewer-wake"),
                delegatedTaskId: undefined,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });

        // Parent answers advice while F1 is still open (result === null): it must continue F1
        // rather than minting a competing follow-up subagent row.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:answer:advice:f1"),
          threadId: childId,
          senderThreadId: parent.threadId,
          messageId: MessageId.make("message:answer:advice:f1"),
          text: "Advice from parent: proceed with Opus.",
          attachments: [],
          adviceDelivery: {
            workerThreadId: childId,
            runId: wakeRunId,
            blocking: true,
          },
          dispatchMode: { type: "queue_after_active" },
        });
        // An earlier answered-but-undelivered consultation on F1's initial run (whose wake dispatch
        // failed before the child moved on) is overtaken by the later run and must not hold F1.
        yield* sql`INSERT INTO advice_consultations (
          worker_thread_id, worker_run_id, request_id, parent_thread_id, fingerprint, payload_json, status, request_delivered, answer_delivered
        ) VALUES (
          ${childId}, ${f1Run.id}, 'undelivered-advice', ${parent.threadId}, 'fp-old', '{"blocking":true}', 'answered', 1, 0
        )`;
        yield* sql`UPDATE advice_consultations SET status = 'answered', answer_delivered = 1 WHERE worker_thread_id = ${childId} AND request_id = 'quota-advice'`;
        const adviceRun = yield* latestRun(childId);
        assert.equal(adviceRun.delegatedTaskId, f1TaskId);
        const tasksAfterAdvice = (yield* projections.getThreadRecords(parent.threadId, [
          "subagents",
        ])).subagents.filter((task) => task.childThreadId === childId);
        assert.equal(tasksAfterAdvice.length, 2);

        // Even if a later follow-up F2 was already recorded and completed after F1's untagged wake
        // run, recovery finalizes F1 (and its turn item) with disposed delivery so the parent
        // neither stays stuck in WORKING nor receives a stale wake.
        const f2TaskId = NodeId.make("node:delegated-task:command:followup-f2");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:advice-run-returns-untagged"),
              type: "run.updated",
              threadId: childId,
              runId: adviceRun.id,
              occurredAt: now,
              payload: {
                ...adviceRun,
                delegatedTaskId: f2TaskId,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
            {
              id: EventId.make("event:f2-subagent"),
              type: "subagent.updated",
              threadId: parent.threadId,
              runId: parent.run.id,
              nodeId: f2TaskId,
              driver: original.driver,
              providerInstanceId: original.providerInstanceId,
              occurredAt: now,
              payload: {
                ...original,
                id: f2TaskId,
                status: "completed",
                result: "Landed.",
                completionDelivery: { state: "acknowledged", observedByRunId: parent.run.id },
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* finish(parent.run);
        yield* orchestrator.recoverDelegatedTasks;

        const settledParent = yield* projections.getThreadProjection(parent.threadId);
        const settledF1 = settledParent.subagents.find((task) => task.id === f1TaskId)!;
        assert.equal(settledF1.status, "completed");
        assert.isNotNull(settledF1.result);
        assert.equal(settledF1.completionDelivery?.state, "disposed");
        const f1TurnItem = settledParent.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === f1TaskId,
        );
        assert.equal(f1TurnItem?.status, "completed");

        const parentShell = yield* orchestrator.getThreadShell(parent.threadId);
        assert.deepEqual(parentShell?.pendingBackgroundTasks, []);
        assert.equal(parentShell?.standing?.state, "finished");
      }),
  );

  it.effect(
    "an approval pending on a grandchild makes the top-level thread need the owner until it is answered",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* setup("grandchild-parent", { arc: false });
        const child = yield* delegateSpec(parent.threadId, parent.run, "child");
        const childRun = yield* latestRun(child.childThreadId!);
        const grandchild = yield* delegateSpec(child.childThreadId!, childRun, "grandchild");
        const grandId = grandchild.childThreadId!;
        const grandRun = yield* latestRun(grandId);
        yield* finish(parent.run);
        const standings = Effect.gen(function* () {
          const sql = (yield* orchestrator.getThreadShell(parent.threadId))?.standing?.state;
          const memory = ProjectionStore.threadShellFromProjection(
            yield* projections.getThreadProjection(parent.threadId),
            {
              descendantApprovalPending: yield* ProjectionStore.hasDescendantApproval(
                parent.threadId,
              ),
            },
          ).standing?.state;
          return [sql, memory];
        });
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:grand:running"),
              type: "run.updated",
              threadId: grandId,
              runId: grandRun.id,
              occurredAt: now,
              payload: { ...grandRun, status: "running", startedAt: now },
            },
          ],
        });
        assert.deepEqual(yield* standings, ["working", "working"]);

        const request = (status: "pending" | "resolved") =>
          sink.write({
            events: [
              {
                id: EventId.make(`event:grand:request:${status}`),
                type: "runtime-request.updated",
                threadId: grandId,
                runId: grandRun.id,
                occurredAt: now,
                payload: {
                  id: RuntimeRequestId.make("request:grand"),
                  nodeId: grandRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status,
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: status === "pending" ? null : now,
                },
              } as never,
            ],
          });
        yield* request("pending");
        assert.deepEqual(yield* standings, ["needs_you", "needs_you"]);
        yield* request("resolved");
        assert.deepEqual(yield* standings, ["working", "working"]);
      }),
  );

  it.effect("an open command is not reported at the short threshold", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("open-command");
      const task = yield* delegateSpec(threadId, run, "busy");
      const childId = task.childThreadId!;
      const childRun = yield* latestRun(childId);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:child:open-command"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make("event:item:open-command"),
            type: "turn-item.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: {
              type: "command_execution",
              id: TurnItemId.make("item:open-command"),
              threadId: childId,
              runId: childRun.id,
              nodeId: childRun.rootNodeId!,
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
              input: "long-build",
            },
          } as never,
        ],
      });
      const stalls = Effect.map(wakes(threadId), (sent) =>
        sent.filter((message) => message.id.includes(":stall:")),
      );
      yield* TestClock.adjust("2 hours");
      yield* reactor.sweep("watchdog");
      assert.equal((yield* stalls).length, 0);
      yield* TestClock.adjust("5 hours");
      yield* reactor.sweep("watchdog");
      const reported = yield* stalls;
      assert.equal(reported.length, 1);
      assert.include(reported[0]!.text, "still open");
    }),
  );

  it.effect(
    "a held run keeps what it is sent until the owner replies or its parked wait wakes it",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        for (const held of ["paused", "attention"] as const) {
          for (const resumer of ["owner", "parked-wake"] as const) {
            const { threadId, run } = yield* setup(`held-${held}-${resumer}`);
            yield* finish(run);
            yield* writeArcRunState(threadId, held);
            const before = (yield* arcRunOf(threadId))!;
            yield* send(threadId, "from-server", "server");
            const heldRun = yield* latestRun(threadId);
            assert.equal(heldRun.status, "queued");
            assert.isTrue(heldRun.queueHeld);

            yield* TestClock.adjust("1 minute");
            if (resumer === "owner") {
              yield* send(threadId, "from-owner");
            } else {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`wake:${threadId}`),
                threadId,
                messageId: MessageId.make(`message:${threadId}:parked-wait:wake`),
                text: "It is time.",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
                notification: {
                  source: { kind: "system" },
                  outcome: "completed",
                  summary: "Woke to check",
                  parked: "woke",
                },
              });
            }
            const after = (yield* records(threadId)).runs.find((item) => item.id === heldRun.id)!;
            assert.notEqual(after.queueHeld, true);
            const arcRun = (yield* arcRunOf(threadId))!;
            assert.equal(arcRun.state, "active");
            if (resumer === "parked-wake") {
              assert.equal(arcRun.progressAt, before.progressAt);
              assert.equal(arcRun.deadlineAt, before.deadlineAt);
              assert.isUndefined(arcRun.resumed);
              yield* send(threadId, "after-wake", "server");
              assert.notEqual((yield* latestRun(threadId)).queueHeld, true);
            }
          }
        }
      }),
  );

  it.effect("reaching a limit still gets the one report to the owner", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const { threadId, run } = yield* setup("held-report");
      yield* finish(run);
      for (let index = 0; index < ARC_RUN_NO_PROGRESS_CAP + 1; index += 1) {
        yield* reactor.sweep("watchdog");
        yield* finish(yield* latestRun(threadId));
      }
      assert.equal((yield* arcRunOf(threadId))?.state, "attention");
      const sent = yield* wakes(threadId);
      assert.isTrue(sent.some((message) => message.text.includes("stopped waking")));
      // Durable across a restart: a fresh reactor adds nothing, whatever the trigger.
      yield* finish(yield* latestRun(threadId));
      const restarted = yield* Effect.service(ArcRunReactor.ArcRunReactor).pipe(
        Effect.provide(Layer.fresh(ArcRunReactor.layer)),
      );
      yield* restarted.sweep("startup");
      assert.equal((yield* arcRunOf(threadId))?.state, "attention");
      assert.equal((yield* wakes(threadId)).length, sent.length);
      yield* send(threadId, "late-question", "server");
      assert.isTrue((yield* latestRun(threadId)).queueHeld);
      assert.equal((yield* wakes(threadId)).length, sent.length);
    }),
  );

  it.effect("a limit failure wakes the lead only when recovery is switched off", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const settings = yield* ServerSettings.ServerSettingsService;
      const { threadId, run } = yield* setup("limit");
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:limit-error"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              type: "error",
              id: TurnItemId.make("item:limit-error"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId!,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: { class: "usage_limit", message: "Limited.", code: null, retryable: null },
            },
          } as never,
        ],
      });
      yield* finish(run, "failed");
      yield* settings.updateSettings({ autoResumeLimitedThreads: true });
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 0);
      yield* settings.updateSettings({ autoResumeLimitedThreads: false });
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 1);
    }),
  );

  it.effect("a fixed-choice dialog is a hold: the lead is not woken to answer it", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, run } = yield* setup("fixed-choice");
      const requestId = RuntimeRequestId.make("request:fixed-choice");
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:request:fixed-choice"),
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
          },
          {
            id: EventId.make("event:item:fixed-choice"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              type: "user_input_request",
              id: TurnItemId.make("item:fixed-choice"),
              threadId,
              runId: run.id,
              nodeId: NodeId.make("node:fixed-choice"),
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
                  id: "Resume?",
                  header: "Resume",
                  question: "Resume?",
                  options: [],
                  allowCustomAnswer: false,
                },
              ],
            },
          },
        ],
      });
      yield* reactor.handle(yield* finish(run));
      assert.equal((yield* wakes(threadId)).length, 0);
      assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "pending");
    }),
  );

  it.effect("a snoozed run hears nothing from the watchdog until the snooze ends", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, run } = yield* setup("snooze");
      yield* finish(run, "failed");
      const until = DateTime.add(yield* DateTime.now, { hours: 1 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze:arc"),
        threadId,
        snoozedUntil: DateTime.formatIso(until),
      } as never);
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 0);
      yield* TestClock.adjust("61 minutes");
      yield* reactor.sweep("watchdog");
      assert.equal((yield* wakes(threadId)).length, 1);
    }),
  );

  it.effect("a delegated task cannot run an Arc, and ending no run is not an error", () =>
    Effect.gen(function* () {
      const { threadId, run } = yield* setup("delegated-refusal");
      const childId = yield* delegateSpec(threadId, run, "refused").pipe(
        Effect.map((task) => task.childThreadId!),
      );
      const refused = yield* Effect.exit(
        arcRunCommand(childId, "start", { op: "start", arc: { number: 9_999 } }),
      );
      assert.isTrue(refused._tag === "Failure");
      const plain = yield* setup("no-run", { arc: false });
      const ended = yield* Effect.exit(arcRunCommand(plain.threadId, "end", { op: "end" }));
      assert.isTrue(ended._tag === "Success");
    }),
  );

  it.effect("starting again cannot re-arm a held run, or reset an active run's progress", () =>
    Effect.gen(function* () {
      const { threadId, number } = yield* setup("restart-held");
      const arc = { number };
      const before = (yield* arcRunOf(threadId))!;
      yield* TestClock.adjust("1 minute");
      yield* arcRunCommand(threadId, "again", { op: "start", arc });
      assert.equal((yield* arcRunOf(threadId))?.progressAt, before.progressAt);
      for (const held of ["paused", "attention"] as const) {
        yield* writeArcRunState(threadId, held);
        const refused = yield* Effect.exit(
          arcRunCommand(threadId, `re-arm-${held}`, { op: "start", arc }),
        );
        assert.isTrue(refused._tag === "Failure");
        assert.equal((yield* arcRunOf(threadId))?.state, held);
      }
    }),
  );

  it.effect("wakes from different turns run strictly one at a time, in order", () =>
    Effect.gen(function* () {
      const { threadId } = yield* setup("one-at-a-time");
      yield* send(threadId, "result-of-turn-1", "server");
      yield* send(threadId, "result-of-turn-2", "server");
      const { runs } = yield* records(threadId);
      const queued = runs.filter((run) => run.status === "queued");
      assert.equal(runs.length - queued.length, 1);
      const order = queued
        .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
        .map((run) => run.userMessageId)
        .filter((id) => id.includes("result-of-turn"));
      assert.deepEqual(
        order.map((id) => id.split(":").at(-1)),
        ["result-of-turn-1", "result-of-turn-2"],
      );
    }),
  );

  it.effect("threads can run separate Specs of one Arc, but not the same Specs or the whole", () =>
    Effect.gen(function* () {
      const reactor = yield* ArcRunReactor.ArcRunReactor;
      const number = (arcNumbers += 1);
      const first = yield* createThread("scope-first");
      const start = (threadId: ThreadId, id: string, specs?: ReadonlyArray<number>) =>
        Effect.exit(
          arcRunCommand(threadId, id, {
            op: "start",
            arc: { number, ref: `YS-ARC-${number}` },
            ...(specs === undefined ? {} : { specs }),
          }),
        );
      assert.equal((yield* start(first, "start", [101, 102]))._tag, "Success");

      const second = yield* createThread("scope-second");
      assert.equal((yield* start(second, "overlap", [102, 103]))._tag, "Failure");
      assert.equal((yield* start(second, "whole"))._tag, "Failure");
      assert.equal((yield* start(second, "separate", [103]))._tag, "Success");

      // A run's scope never changes silently: widening it means ending it first.
      assert.equal((yield* start(first, "same", [101, 102]))._tag, "Success");
      assert.equal((yield* start(first, "widen"))._tag, "Failure");
      assert.deepEqual((yield* arcRunOf(first))?.specs, [101, 102]);

      yield* send(first, "start");
      yield* reactor.handle(yield* finish(yield* latestRun(first)));
      const [wake] = yield* wakes(first);
      assert.include(wake!.text, "You lead Specs #101, #102 within Arc");
      assert.include(wake!.text, "not the rest of the Arc");
    }),
  );

  it.effect("two threads racing to start one Arc leave it one owner", () =>
    Effect.gen(function* () {
      const number = (arcNumbers += 1);
      const threads = yield* Effect.forEach(["race-a", "race-b"], createThread);
      const results = yield* Effect.forEach(
        threads,
        (threadId) =>
          Effect.exit(arcRunCommand(threadId, "start", { op: "start", arc: { number } })),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
    }),
  );

  it("an undelivered result suppresses continuation, but neither it nor turn count controls the deadline", () => {
    const now = DateTime.makeUnsafe("2026-11-08T12:00:00Z");
    const iso = DateTime.formatIso(now);
    const run = (ordinal: number, userMessageId = `message:${ordinal}`) =>
      ({
        id: `run:${ordinal}`,
        threadId: "thread:pure",
        ordinal,
        status: "completed",
        userMessageId,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
      }) as unknown as OrchestrationV2Run;
    const thread: OrchestrationV2AppThread = {
      id: ThreadId.make("thread:pure"),
      projectId: ProjectId.make("project:pure"),
      title: "Arc lead",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: null,
      lineage: {
        rootThreadId: ThreadId.make("thread:pure"),
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      activeProviderThreadId: null,
      arcRun: {
        arc: { number: 1 },
        state: "active",
        startedAt: iso,
        progressAt: iso,
        ceilingSince: iso,
      },
    };
    const state = {
      thread,
      runs: [run(1)],
      subagents: [] as ReadonlyArray<OrchestrationV2Subagent>,
      providerThreads: [],
      turnItems: [],
    };
    assert.deepEqual(decideArcRunWake(state, "event", now), { kind: "continue" });
    assert.isUndefined(
      decideArcRunWake(
        {
          ...state,
          thread: {
            ...thread,
            parkedWaits: [
              {
                id: "wait:future",
                title: "check the nightly",
                startedAt: iso,
                target: { kind: "time", at: "2026-11-08T13:00:00.000Z" },
              },
            ],
          },
        },
        "event",
        now,
      ),
      "a future parked time wait already promises to wake the Arc lead",
    );
    assert.isUndefined(
      decideArcRunWake(
        {
          ...state,
          thread: {
            ...thread,
            parkedWaits: [
              {
                id: "wait:build",
                title: "Build #7497",
                startedAt: iso,
                expectedAt: "2026-11-12T11:00:00.000Z",
                givesUpAt: "2026-11-16T10:00:00.000Z",
                target: { kind: "build_item", number: 7497, until: "unblocked" },
              },
            ],
          },
        },
        "event",
        now,
      ),
      "a parked Build wait already promises to wake the Arc lead",
    );
    assert.isUndefined(
      decideArcRunWake(
        {
          ...state,
          subagents: [
            {
              origin: "app_owned",
              status: "completed",
              completionDelivery: { state: "pending", observedByRunId: null },
            } as never,
          ],
        },
        "event",
        now,
      ),
    );
    // Idle compaction is neither a turn to continue from nor one that counts.
    assert.deepEqual(
      decideArcRunWake(
        { ...state, runs: [run(1), run(2, "idle-compact:thread:pure:run:1")] },
        "event",
        now,
      ),
      { kind: "continue" },
    );
    assert.deepEqual(
      decideArcRunWake(
        {
          ...state,
          runs: Array.from({ length: 201 }, (_, index) => run(index + 1)),
        },
        "event",
        now,
      ),
      { kind: "continue" },
    );
    assert.deepEqual(
      decideArcRunWake(
        {
          ...state,
          subagents: [{ origin: "app_owned", status: "running" } as never],
        },
        "event",
        DateTime.add(now, { days: 7 }),
      ),
      { kind: "attention", reason: "deadline" },
    );
  });

  it("an Arc wake does not count towards the restart continuation chain", () => {
    assert.isFalse(
      isServerContinuationRun({
        userMessageId: MessageId.make(`${ARC_RUN_WAKE_MESSAGE_PREFIX}continue:run:1`),
      }),
    );
  });
});
