import { layerNonSlipJay, layerSyntheticWorkspaces } from "./testkit/runWorkspaceCustody.ts";
import * as ManagedAgent from "../agents/ManagedAgentService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AgentTaskBinding,
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";

import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  makeRecoverDelegatedRun,
  DELEGATED_RETRY_DELAY_MS,
  delegatedRecoveryEffectId,
} from "./DelegatedTaskRecovery.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as RunCustody from "./RunWorkspaceCustody.ts";
import * as CustodyJournal from "../persistence/WorkspaceCustody.ts";
import * as WorkspaceCustody from "../workspace/WorkspaceCustody.ts";
import * as Workspaces from "../project/WorkspaceProvider.ts";
import { fixture as custodyFixture } from "../workspace/workspaceCustody.testkit.ts";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSyntheticWorkspaces),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTestWithCustody = (
  custodyLayer: Parameters<typeof RuntimeLayer.layerWithCustody>[0],
  database:
    | typeof SqlitePersistence.layerMemory
    | ReturnType<typeof SqlitePersistence.layerFromPath> = SqlitePersistence.layerMemory,
) =>
  Layer.mergeAll(
    RuntimeLayer.layerWithCustody(custodyLayer),
    RuntimeLayer.layerEventSink,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
    EffectOutbox.layer,
  ).pipe(
    Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        request: () => Effect.void,
        readRepositoryIdentity: () => Effect.succeed(null),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
        refreshRepositoryIdentity: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(database),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(
      Layer.mock(ManagedAgent.ManagedAgentService)({
        repositoryRoots: () => Effect.succeed([]),
        validate: (input) =>
          Effect.sync(() => {
            assert.equal(input.binding.sourceRevision, "revision-two");
          }),
      }),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(layerTestProviderInstanceRegistry),
    Layer.provide(layerPlatformTest),
  );

const layerTest = layerTestWithCustody(layerNonSlipJay);

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly workspaceRoot?: string;
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: input.workspaceRoot ?? `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.effect("recovers one failed follow-up across two restarts and wakes the parent once", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const runtime = ProviderContinuationService.layer.pipe(
      Layer.provide(IdAllocator.layer),
      Layer.provideMerge(
        layerTestWithCustody(
          layerNonSlipJay,
          SqlitePersistence.layerFromPath(directory + "/test.sqlite"),
        ),
      ),
      Layer.provide(ProviderContinuationRequests.layer),
    );
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("retry-parent");
    const projectId = ProjectId.make("retry-project");
    const runId = RunId.make("retry-parent-run");
    const rootNodeId = NodeId.make("retry-parent-root");
    const followup = NodeId.make("retry-followup");
    const sourceRunId = RunId.make("retry-failed");
    const effectId = delegatedRecoveryEffectId(sourceRunId);
    const childId = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("retry-earlier"),
        deliveryState: "acknowledged",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "retry-child",
        completionWake: "settled_only",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const original = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (task) => task.id === child.taskId,
      )!;
      assert.equal(original.status, "completed");
      const failed = runEvent({
        threadId: child.childThreadId,
        runId: sourceRunId,
        ordinal: 2,
        status: "failed",
        now,
      });
      const taskEvent = {
        type: "subagent.updated" as const,
        threadId,
        runId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
      };
      yield* sink.write({
        events: [
          {
            ...taskEvent,
            id: EventId.make("followup-started"),
            nodeId: followup,
            payload: {
              ...original,
              id: followup,
              completionWake: "always",
              completionDelivery: { state: "pending", observedByRunId: null },
              status: "running",
              result: null,
              completedAt: null,
            },
          },
          { ...failed, payload: { ...failed.payload, delegatedTaskId: followup } },
          {
            id: EventId.make("retry-error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("retry-error"),
              type: "error",
              threadId: child.childThreadId,
              runId: sourceRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Disconnected",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "transport_error",
                message: "Disconnected",
                code: null,
                retryable: true,
              },
            },
          },
        ],
      });
      yield* outbox.awaitAvailable;
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
      return child.childThreadId;
    }).pipe(Effect.provide(runtime));

    for (const workerId of ["restart-one", "restart-two"]) {
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const held = Effect.gen(function* () {
          yield* orchestrator.recoverDelegatedTasks;
          const parent = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(parent.subagents.find((task) => task.id === followup)?.status, "running");
          assert.lengthOf(
            parent.messages.filter((m) => m.delegatedCompletion),
            0,
          );
        });
        assert.equal(
          Option.getOrThrow(yield* outbox.get(effectId)).status,
          workerId === "restart-one" ? "pending" : "running",
        );
        yield* outbox.reconcileAfterProcessLoss;
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
        yield* held;
        const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        assert.equal(claim.id, effectId);
        assert.equal(claim.status, "running");
        yield* held;
        if (workerId === "restart-one") return;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const recover = yield* makeRecoverDelegatedRun;
        const planning = yield* Deferred.make<void>();
        const retry = yield* recover(
          threads,
          {
            ...settings,
            getSettings: settings.getSettings.pipe(
              Effect.tap(() => Deferred.succeed(planning, undefined)),
            ),
          },
          { threadId: childId, sourceRunId },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(planning);
        yield* TestClock.adjust(DELEGATED_RETRY_DELAY_MS);
        yield* Fiber.join(retry);
        assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
        yield* held;
        const runs = (yield* orchestrator.getThreadProjection(childId)).runs;
        assert.deepEqual(
          runs.map((r) => r.status),
          ["completed", "failed", "starting"],
        );
        const resumed = runs[2]!;
        assert.equal(resumed.manualContinuationOfRunId, sourceRunId);
        assert.equal(resumed.delegatedTaskId, followup);
        const end = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              id: EventId.make("retry-ended"),
              type: "run.updated",
              threadId: childId,
              runId: resumed.id,
              occurredAt: end,
              payload: { ...resumed, status: "completed", startedAt: end, completedAt: end },
            },
          ],
        });
        yield* sinkStream(followup, afterSequence);
        yield* sink.stream({ afterSequence, eventType: "message.updated" }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "message.updated" &&
              event.payload.delegatedCompletion?.parentRunId === runId,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(parent.subagents.find((task) => task.id === followup)?.status, "completed");
        assert.deepEqual(
          parent.messages.flatMap((m) =>
            m.delegatedCompletion ? [m.delegatedCompletion.parentRunId] : [],
          ),
          [runId],
        );
      }).pipe(Effect.provide(runtime));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const seedDelegatedChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly name: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const run = runEvent({
      threadId: childThreadId,
      runId: RunId.make(`run:${input.name}`),
      ordinal: 1,
      status: "running",
      now: input.now,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            agentTask: {
              role: "implementer",
              taskClass: "ui",
              workId: input.name,
              attemptId: "1",
              workspacePath: `/fixture/${input.name}`,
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
            } as AgentTaskBinding,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.parentNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: "always",
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
        run,
      ],
    });
    return { taskId, childThreadId, run: run.payload };
  });

const rosterEvent = (input: {
  readonly childThreadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly tasks: ReadonlyArray<{
    readonly taskId: string;
    readonly description?: string;
    readonly awaited?: true;
    readonly kind: "command" | "monitor" | "subagent" | "background_task";
  }>;
  readonly key: string;
}) => ({
  id: EventId.make(`event:${input.key}:roster`),
  type: "provider-thread.updated" as const,
  threadId: input.childThreadId,
  driver,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: ProviderThreadId.make(`provider-thread:${input.key}`),
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: null,
    appThreadId: input.childThreadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    pendingBackgroundTasks: input.tasks,
  },
});

const childEnded = (
  child: {
    readonly childThreadId: ThreadId;
    readonly run: { readonly id: RunId; readonly ordinal: number };
  },
  now: DateTime.Utc,
) => {
  const event = runEvent({
    threadId: child.childThreadId,
    runId: child.run.id,
    ordinal: child.run.ordinal,
    status: "completed",
    now,
  });
  return {
    ...event,
    payload: { ...event.payload, status: "completed" as const, startedAt: now, completedAt: now },
  };
};

const sinkStream = (taskId: NodeId, afterSequence: number) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    return yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
  });

const seedLingeringParent = (threadId: ThreadId, projectId: ProjectId) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const runId = RunId.make(`${threadId}:run`);
    const rootNodeId = NodeId.make(`${threadId}:root`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId,
      runId,
      rootNodeId,
      taskId: NodeId.make(`${threadId}:seed-task`),
      deliveryState: "acknowledged",
      now,
    });
    return { now, runId, rootNodeId };
  });

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect(
      "holds a managed follow-up's result while its awaited command runs, then publishes it once the command ends",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make("thread:followup-grace-parent");
          const projectId = ProjectId.make("project:followup-grace");
          const parentRunId = RunId.make("run:followup-grace-parent");
          const rootNodeId = NodeId.make("node:followup-grace-parent");
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make("node:followup-grace-seed"),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: "followup-grace-child",
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          assert.equal(original.status, "completed");
          const { thread } = yield* orchestrator.getThreadProjection(child.childThreadId);
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:followup-grace-pin"),
                type: "thread.metadata-updated",
                threadId: child.childThreadId,
                occurredAt: now,
                payload: {
                  ...thread,
                  agentTask: {
                    role: "advisor",
                    taskClass: "non-ui",
                    workId: "advisor-work",
                    attemptId: "1",
                    workspacePath: "/fixture/advisor",
                    sourceRevision: "revision-one",
                    requestFingerprint: "a".repeat(64),
                    policyHash: "b".repeat(64),
                    policyRevision: "test",
                    briefHash: "c".repeat(64),
                    sourceAccess: "read-only",
                    toolProfile: "source-reader",
                    requested: thread.modelSelection,
                    assigned: null,
                    effective: thread.modelSelection,
                  },
                },
              },
            ],
          });

          const messageId = MessageId.make("message:followup-grace");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:followup-grace"),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId,
            followupSourceRevision: "revision-two",
            text: "Check the same work again.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const followupRun = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((run) => run.userMessageId === messageId)!;
          const followupTaskId = followupRun.delegatedTaskId!;
          assert.notEqual(followupTaskId, child.taskId);
          yield* sink.write({
            events: [
              rosterEvent({
                childThreadId: child.childThreadId,
                now,
                key: "followup-grace",
                tasks: [
                  {
                    taskId: "bmtw1af16",
                    description:
                      'while pgrep -f "check_changed_static" >/dev/null; do sleep 5; done',
                    awaited: true,
                    kind: "command",
                  },
                ],
              }),
            ],
          });
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId: child.childThreadId,
                  runId: followupRun.id,
                  ordinal: followupRun.ordinal,
                  status: "completed",
                  now,
                }),
                payload: {
                  ...followupRun,
                  status: "completed" as const,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          const held = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          )!;
          assert.isNull(held.result);
          assert.notEqual(held.status, "completed");

          yield* TestClock.adjust("2 hours");
          yield* orchestrator.sweepDelegatedTaskResults;
          const stillHeld = (yield* orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === followupTaskId)!;
          assert.isNull(stillHeld.result);

          yield* sink.write({
            events: [
              {
                ...rosterEvent({
                  childThreadId: child.childThreadId,
                  now,
                  key: "followup-grace",
                  tasks: [],
                }),
                id: EventId.make("event:followup-grace:roster-ended"),
              },
            ],
          });
          yield* orchestrator.sweepDelegatedTaskResults;
          const published = (yield* orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((task) => task.id === followupTaskId)!;
          assert.equal(published.status, "completed");
          assert.notInclude(published.result ?? "", "Abandoned background work");
        }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect("wakes a parent when the restart cap stops continuing its child", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-cap-parent");
      const projectId = ProjectId.make("project:restart-cap-parent");
      const runId = RunId.make("run:restart-cap-parent");
      const rootNodeId = NodeId.make("node:restart-cap-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-cap-parent-settled"),
        deliveryState: "delivered",
        parentRunStatus: "completed",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-cap-child",
        completionWake: "settled_only",
        continuationPending: false,
        now,
      });
      const first = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
      const chain = [2, 3, 4].map((ordinal) => ({
        ...first,
        id: RunId.make(`run:restart-cap-child:${ordinal}`),
        ordinal,
        userMessageId: MessageId.make(`message:restart-cap-child:${ordinal}`),
        requestedAt: DateTime.add(now, { seconds: ordinal }),
      }));
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make("command:restart-cap-child:chain"),
        events: chain.map((run, index) => ({
          id: EventId.make(`event:restart-cap-child:${run.id}`),
          type: "run.updated" as const,
          threadId: child.childThreadId,
          runId: run.id,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...run,
            restartContinuationOfRunId: index === 0 ? child.childRunId : chain[index - 1]!.id,
          },
        })),
        effects: [
          {
            id: `effect:restart-continuation:${chain[chain.length - 1]!.id}`,
            commandId: CommandId.make("command:restart-cap-child:chain"),
            threadId: child.childThreadId,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: chain[chain.length - 1]!.id,
            },
          },
        ],
      });

      const source = chain[chain.length - 1]!;
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");
      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: source.id,
      }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })));

      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.map((run) => run.id),
        [child.childRunId, ...chain.map((run) => run.id)],
      );
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.completionDelivery?.state, "claimed");
      assert.equal(
        task?.result,
        "Child task ended with status cancelled.\n\nStopped after T3 Code restarted this task too many times in a row, so it needs a follow-up.",
      );
    }),
  );

  it.effect("settles a failed child with a stale tool and queued wakes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:failed-hold-parent");
      const projectId = ProjectId.make("project:failed-hold-parent");
      const runId = RunId.make("run:failed-hold-parent");
      const rootNodeId = NodeId.make("node:failed-hold-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:failed-hold-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "failed-hold-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const activeRun = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:2"),
        ordinal: 2,
        status: "running",
        now,
      });
      const queued = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:3"),
        ordinal: 3,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:resumed"),
        events: [
          activeRun,
          {
            id: EventId.make("event:failed-hold-child:tool"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:failed-hold-child:tool"),
              type: "dynamic_tool",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "running",
              title: "read",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              toolName: "read",
              input: { path: "/tmp/image.png" },
              output: null,
            },
          },
          { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
        ],
      });
      const afterSequence = yield* eventSink.latestSequence();
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          {
            id: EventId.make("event:failed-hold-child:error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider failed.",
                code: "provider_failed",
                retryable: null,
              },
            },
          },
          {
            ...activeRun,
            id: EventId.make("event:failed-hold-child:failed"),
            payload: { ...activeRun.payload, status: "failed", completedAt: now },
          },
        ],
      });

      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = recovered.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "failed");
      assert.include(task?.result ?? "", "Provider failed.");
      yield* orchestrator.recoverDelegatedTasks;
      const woken = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(
        woken.runs.filter((run) => run.delegatedCompletion !== undefined),
        1,
      );
      assert.lengthOf(
        woken.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
        1,
      );
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect(
    "holds a managed child's result for an awaited command however long it runs, and publishes it once the command ends",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("grace-expired-parent");
        const parent = yield* seedLingeringParent(
          threadId,
          ProjectId.make("grace-expired-project"),
        );
        const blocked = yield* seedDelegatedChild({
          parentThreadId: threadId,
          projectId: ProjectId.make("grace-expired-project"),
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          name: "grace-expired-blocked",
          now: parent.now,
        });
        const barrier = yield* seedDelegatedChild({
          parentThreadId: threadId,
          projectId: ProjectId.make("grace-expired-project"),
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          name: "grace-expired-barrier",
          now: parent.now,
        });
        const beforeEnd = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            rosterEvent({
              childThreadId: blocked.childThreadId,
              now: parent.now,
              key: "grace-expired-blocked",
              tasks: [
                {
                  taskId: "bmtw1af16",
                  description: 'while pgrep -f "check_changed_static" >/dev/null; do sleep 5; done',
                  awaited: true,
                  kind: "command",
                },
              ],
            }),
          ],
        });
        yield* sink.write({ events: [childEnded(blocked, parent.now)] });
        yield* sink.write({ events: [childEnded(barrier, parent.now)] });
        yield* sinkStream(barrier.taskId, beforeEnd);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === blocked.taskId,
          )?.status,
          "running",
        );

        yield* TestClock.adjust("2 hours");
        yield* orchestrator.sweepDelegatedTaskResults;
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === blocked.taskId,
          )?.status,
          "running",
        );

        // The command ends, so nothing is left running to hold the result.
        yield* sink.write({
          events: [
            {
              ...rosterEvent({
                childThreadId: blocked.childThreadId,
                now: parent.now,
                key: "grace-expired-blocked",
                tasks: [],
              }),
              id: EventId.make("event:grace-expired-blocked:roster-ended"),
            },
          ],
        });
        yield* orchestrator.sweepDelegatedTaskResults;
        const published = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === blocked.taskId,
        );
        assert.equal(published?.status, "completed");
        assert.notInclude(published?.result ?? "", "Abandoned background work");
        assert.isNotNull(published?.completionDelivery);
      }),
  );

  it.effect(
    "publishes at once for a command the managed child did not await, naming it abandoned",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("dev-server-parent");
        const parent = yield* seedLingeringParent(threadId, ProjectId.make("dev-server-project"));
        const blocked = yield* seedDelegatedChild({
          parentThreadId: threadId,
          projectId: ProjectId.make("dev-server-project"),
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          name: "dev-server-blocked",
          now: parent.now,
        });
        const beforeEnd = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            rosterEvent({
              childThreadId: blocked.childThreadId,
              now: parent.now,
              key: "dev-server-blocked",
              tasks: [{ taskId: "web", description: "vp run dev", kind: "command" }],
            }),
          ],
        });
        yield* sink.write({ events: [childEnded(blocked, parent.now)] });
        yield* sinkStream(blocked.taskId, beforeEnd);
        const published = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === blocked.taskId,
        );
        assert.equal(published?.status, "completed");
        assert.include(published?.result ?? "", "Abandoned background work: web (vp run dev).");
      }),
  );
});

// ProviderContinuationService consumes the orchestrator's continuation queue, as in production.
const layerContinuationWorkerTest = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
  Layer.provideMerge(layerTest),
);

// Parent spawned two always-wake tasks: the incoming one's completion wake is queued behind a busy
// run while the sibling's child run is still going.
const queueCompletionWakeBesideRunningSibling = (key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`${key}-parent`);
    const originRunId = RunId.make(`${key}-origin`);
    const originRootId = NodeId.make(`${key}-origin-root`);
    const incomingTaskId = NodeId.make(`${key}-incoming`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`${key}-project`),
      runId: originRunId,
      rootNodeId: originRootId,
      taskId: incomingTaskId,
      deliveryState: "claimed",
      deliveryTaskIds: [incomingTaskId],
      completionWake: "always",
      now,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:${key}-origin-root`),
          type: "node.updated",
          threadId,
          runId: originRunId,
          nodeId: originRootId,
          occurredAt: now,
          payload: {
            id: originRootId,
            threadId,
            runId: originRunId,
            parentNodeId: null,
            rootNodeId: originRootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`${key}-sibling`),
      parentThreadId: threadId,
      parentRunId: originRunId,
      parentNodeId: originRootId,
      task: "Keep working",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const seeded = yield* orchestrator.getThreadProjection(threadId);
    const origin = seeded.runs.find((run) => run.id === originRunId)!;
    const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
    // The coordinator finished its spawning turn but is busy with another run, so the wake queues.
    yield* sink.write({
      events: [
        {
          ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
          payload: { ...origin, status: "completed", completedAt: now },
        },
        runEvent({
          threadId,
          runId: RunId.make(`${key}-busy`),
          ordinal: 2,
          status: "running",
          now,
        }),
      ],
    });
    const delivery = origin.delegatedCompletion!.delivery!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`${key}-wake`),
      threadId,
      messageId: delivery.messageId,
      text: "Delegated task completed",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: {
        parentRunId: originRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      },
    });
    const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === delivery.messageId,
    )!;
    assert.equal(wake.status, "queued");
    const completeSibling = Effect.gen(function* () {
      const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const afterSequence = yield* sink.latestSequence();
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId: sibling.childThreadId!,
              runId: childRun.id,
              ordinal: childRun.ordinal,
              status: "completed",
              now,
            }),
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      return afterSequence;
    });
    return {
      orchestrator,
      sink,
      now,
      threadId,
      originRunId,
      incomingTaskId,
      sibling,
      delivery,
      wake,
      completeSibling,
    };
  });

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect("cancelling a queued completion wake keeps its other siblings", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        threadId,
        originRunId,
        incomingTaskId,
        sibling,
        delivery,
        wake,
        completeSibling,
      } = yield* queueCompletionWakeBesideRunningSibling("sibling-queued-cancel");
      const cancelled = yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("sibling-queued-cancel-cancel"),
        threadId,
        runId: wake.id,
      });
      const cancelDelivery = new Map(
        cancelled.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated"
            ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
            : [],
        ),
      );
      assert.equal(cancelDelivery.get(incomingTaskId), "disposed");
      assert.notEqual(
        cancelDelivery.get(sibling.id),
        "disposed",
        "cancelling the wake must not dispose a still-running sibling it did not carry",
      );
      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterCancel.runs.find((run) => run.id === originRunId)?.delegatedCompletion?.disposition,
        "open",
      );

      const afterSequence = yield* completeSibling;
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const successor = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === originRunId,
      )?.delegatedCompletion?.delivery;
      assert.deepEqual(successor?.taskIds, [sibling.id]);
      assert.notEqual(successor?.messageId, delivery.messageId);
    }),
  );

  it.effect("settling with a queued completion wake disposes its running siblings", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, now, threadId, originRunId, sibling, wake, completeSibling } =
        yield* queueCompletionWakeBesideRunningSibling("sibling-settle");
      const busy = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      )!;
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId,
              runId: busy.id,
              ordinal: busy.ordinal,
              status: "cancelled",
              now,
            }),
            payload: { ...busy, status: "cancelled", completedAt: now },
          },
          {
            ...runEvent({ threadId, runId: wake.id, ordinal: wake.ordinal, status: "queued", now }),
            payload: { ...wake, queueHeld: true },
          },
        ],
      });

      // The fork waits for a running subagent; only a person who confirms may settle over it.
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("sibling-settle-refused"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");
      assert.include(refused.cause, "has background work running");

      const settled = yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("sibling-settle-settle"),
        threadId,
        stopBackgroundWork: true,
      });
      assert.deepEqual(
        settled.storedEvents.flatMap(({ event }) =>
          event.type === "run.updated" && event.payload.id === wake.id
            ? [event.payload.status]
            : [],
        ),
        ["cancelled"],
      );
      const afterSettle = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterSettle.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "disposed",
      );

      const afterSequence = yield* completeSibling;
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const afterLateResult = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterLateResult.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "disposed",
      );
      assert.deepEqual(
        afterLateResult.runs.map((run) => run.id),
        afterSettle.runs.map((run) => run.id),
      );
      assert.equal(
        afterLateResult.runs.find((run) => run.id === originRunId)?.delegatedCompletion
          ?.disposition,
        "disposed",
      );
      assert.equal(afterLateResult.thread.settledOverride, "settled");
    }),
  );
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    // The child's follow-up run sends `t3_thread_send` to its own thread before it ends.
    const startSelfQueuedFollowup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:${name}-parent`);
        const projectId = ProjectId.make(`project:${name}`);
        const parentRunId = RunId.make(`run:${name}-parent`);
        const rootNodeId = NodeId.make(`node:${name}-parent`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `${name}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        let firstWake = yield* requests.take;
        while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:${name}-ack`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-parent-finished`),
          events: [
            {
              id: EventId.make(`event:${name}-parent-finished`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            },
          ],
        });
        const followupMessageId = MessageId.make(`message:${name}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId: followupMessageId,
          text: "Check the same work again.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === followupMessageId,
        )!;
        const followupTaskId = queuedRun.delegatedTaskId;
        assert.isDefined(followupTaskId);
        const followupRun = { ...queuedRun, status: "running" as const, startedAt: now };
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-running`),
          events: [
            {
              id: EventId.make(`event:${name}-running`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: followupRun,
            },
          ],
        });
        const selfQueuedMessageId = MessageId.make(`message:${name}-self-send`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:${name}-self-send`),
          threadId: child.childThreadId,
          senderThreadId: child.childThreadId,
          messageId: selfQueuedMessageId,
          text: "Finish the work after this turn.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const selfQueuedRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((row) => row.userMessageId === selfQueuedMessageId)!;
        assert.equal(selfQueuedRun.status, "queued");
        const finishRun = (step: string, run: OrchestrationV2Run, text: string) =>
          eventSink.write({
            commandId: reconcileCommandId(`${name}-${step}`),
            events: [
              {
                id: EventId.make(`event:${name}-${step}:result`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:${name}-${step}:result`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:${name}-${step}:finished`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        const removeSelfQueuedRun = orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:${name}-remove-self-send`),
          threadId: child.childThreadId,
          runId: selfQueuedRun.id,
        });
        const readFollowup = Effect.gen(function* () {
          yield* orchestrator.recoverDelegatedTasks;
          return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          )!;
        });
        return {
          parentThreadId,
          parentRunId,
          childThreadId: child.childThreadId,
          firstWake,
          followupRun,
          selfQueuedRun,
          finishRun,
          removeSelfQueuedRun,
          readFollowup,
        };
      });

    it.effect("keeps a follow-up running when the run its child queued is removed early", () =>
      Effect.gen(function* () {
        const followup = yield* startSelfQueuedFollowup("self-queued-removed-early-followup");
        yield* followup.removeSelfQueuedRun;
        const running = yield* followup.readFollowup;
        assert.isNull(running.result);
        assert.equal(running.status, "running");

        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "HANDOFF-C");
      }),
    );

    it.effect.each(["removed", "held"] as const)(
      "settles a follow-up on its last turn when the run it queued is %s",
      (ending) =>
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const followup = yield* startSelfQueuedFollowup(`self-queued-${ending}-followup`);
          if (ending === "held") {
            yield* eventSink.write({
              commandId: reconcileCommandId("self-queued-held-followup-hold"),
              events: [
                {
                  id: EventId.make("event:self-queued-held-followup-hold"),
                  type: "run.updated",
                  threadId: followup.childThreadId,
                  runId: followup.selfQueuedRun.id,
                  occurredAt: now,
                  payload: { ...followup.selfQueuedRun, queueHeld: true },
                },
              ],
            });
          }
          yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
          if (ending === "removed") yield* followup.removeSelfQueuedRun;
          const finished = yield* followup.readFollowup;
          assert.equal(finished.status, "completed");
          assert.equal(finished.result, "HANDOFF-C");
        }),
    );

    it.effect("waits for every run its child queued when a later one is moved ahead", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const followup = yield* startSelfQueuedFollowup("self-queued-reordered-followup");
        const laterMessageId = MessageId.make("message:self-queued-reordered-followup-later");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:self-queued-reordered-followup-later"),
          threadId: followup.childThreadId,
          senderThreadId: followup.childThreadId,
          messageId: laterMessageId,
          text: "Do this part first.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const later = (yield* orchestrator.getThreadProjection(followup.childThreadId)).runs.find(
          (run) => run.userMessageId === laterMessageId,
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("command:self-queued-reordered-followup-reorder"),
          threadId: followup.childThreadId,
          runId: later.id,
          beforeRunId: followup.selfQueuedRun.id,
        });
        assert.equal((yield* followup.readFollowup).status, "running");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        yield* followup.finishRun("later", later, "PART-ONE");
        const waiting = yield* followup.readFollowup;
        assert.isNull(waiting.result, "the follow-up settled while an earlier queued run waited");

        // Promotion moves a queued run after the runs that started ahead of it.
        const promoted = { ...followup.selfQueuedRun, ordinal: later.ordinal + 1 };
        yield* followup.finishRun("final", promoted, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
      }),
    );

    it.effect(
      "a managed child that parks returns its result at once, and its wake's reply later",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make("thread:parked-child-parent");
          const projectId = ProjectId.make("project:parked-child");
          const parentRunId = RunId.make("run:parked-child-parent");
          const rootNodeId = NodeId.make("node:parked-child-parent");
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make("node:parked-child-seed"),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: "parked-child",
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          // A managed task: a held watch here would keep its result back.
          const { thread } = yield* orchestrator.getThreadProjection(child.childThreadId);
          yield* eventSink.write({
            commandId: reconcileCommandId("parked-child-managed"),
            events: [
              {
                id: EventId.make("event:parked-child-managed"),
                type: "thread.metadata-updated",
                threadId: thread.id,
                occurredAt: now,
                payload: {
                  ...thread,
                  agentTask: {
                    role: "ui-verifier",
                    taskClass: "ui",
                    workId: "parked-child-work",
                    attemptId: "1",
                    workspacePath: "/fixture/parked-child",
                    sourceRevision: "revision-two",
                    requestFingerprint: "a".repeat(64),
                    policyHash: "b".repeat(64),
                    policyRevision: "test",
                    briefHash: "c".repeat(64),
                    sourceAccess: "read-only",
                    toolProfile: "phi",
                    requested: thread.modelSelection,
                    assigned: null,
                    effective: thread.modelSelection,
                  },
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.thread-watch",
            commandId: CommandId.make("command:parked-child-park"),
            threadId: child.childThreadId,
            target: { kind: "time", at: DateTime.formatIso(DateTime.add(now, { hours: 1 })) },
            watching: true,
            note: "Report the release.",
          });
          const [wait] =
            (yield* orchestrator.getThreadShell(child.childThreadId))?.parkedWaits ?? [];
          assert.isDefined(wait);

          yield* orchestrator.recoverDelegatedTasks;
          let firstWake = yield* requests.take;
          while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
          const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          assert.equal(original.status, "completed");
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("command:parked-child-ack"),
            parentThreadId,
            taskId: child.taskId,
            observedByRunId: parentRunId,
          });
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId("parked-child-parent-finished"),
            events: [
              {
                id: EventId.make("event:parked-child-parent-finished"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              },
            ],
          });

          // The deadline timer's fire, at the wait's time.
          yield* TestClock.adjust("1 hour");
          yield* orchestrator.dispatch({
            type: "thread.thread-watch.fire",
            commandId: CommandId.make("command:parked-child-fire"),
            threadId: child.childThreadId,
            watchId: wait!.id,
          });
          const wakeMessageId = MessageId.make(`message:${child.childThreadId}:${wait!.id}`);
          const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
            (row) => row.userMessageId === wakeMessageId,
          )!;
          assert.isDefined(run.delegatedTaskId);
          yield* eventSink.write({
            commandId: reconcileCommandId("parked-child-wake-finished"),
            events: [
              {
                id: EventId.make("event:parked-child-wake-result"),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make("message:parked-child-wake-result"),
                  threadId: child.childThreadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text: "The release is live.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("event:parked-child-wake-finished"),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === run.delegatedTaskId,
          )!;
          assert.equal(followup.result, "The release is live.");
          assert.equal(followup.completionDelivery?.state, "claimed");
          let wake = yield* requests.take;
          while (
            wake.threadId !== parentThreadId ||
            wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
          ) {
            wake = yield* requests.take;
          }
          assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
        }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect("holds a delegated child's failure while its recovery is pending", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:recovery-parent");
      const projectId = ProjectId.make("project:recovery-parent");
      const runId = RunId.make("run:recovery-parent");
      const rootNodeId = NodeId.make("node:recovery-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:recovery-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "recovery-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const failedRunId = RunId.make("run:recovery-child:2");
      const commandId = CommandId.make("command:recovery-child:failed");
      yield* eventSink.writeWithEffects({
        commandId,
        events: [
          runEvent({
            threadId: child.childThreadId,
            runId: failedRunId,
            ordinal: 2,
            status: "failed",
            now,
          }),
        ],
        effects: [
          {
            id: delegatedRecoveryEffectId(failedRunId),
            commandId,
            threadId: child.childThreadId,
            request: { type: "delegated-task.recover", sourceRunId: failedRunId },
          },
        ],
      });

      // While the recovery may still continue the task, the parent hears nothing.
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));

      // A recovery that gives up reports the failure.
      yield* orchestrator.recoverDelegatedTask(child.childThreadId, failedRunId);
      const reported = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(reported.subagents.find((row) => row.id === child.taskId)?.status, "failed");
    }),
  );

  it.effect(
    "closes a managed child's open task on the next sweep once its last watch has ended",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("watch-held-parent");
        const parent = yield* seedLingeringParent(threadId, ProjectId.make("watch-held-project"));
        const child = yield* seedDelegatedChild({
          parentThreadId: threadId,
          projectId: ProjectId.make("watch-held-project"),
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          name: "watch-held-child",
          now: parent.now,
        });
        const childThread = (yield* orchestrator.getThreadProjection(child.childThreadId)).thread;
        const withWatches = (parkedWaits: NonNullable<typeof childThread.parkedWaits>) => ({
          id: EventId.make(`event:watch-held-child:watches:${parkedWaits.length}`),
          type: "thread.metadata-updated" as const,
          threadId: child.childThreadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: parent.now,
          payload: { ...childThread, parkedWaits },
        });
        // The run ended and the record was left open by writing events directly.
        yield* sink.write({
          events: [
            withWatches([
              {
                id: "thread-watch:server:landing-watch:op_1:thread:parent",
                target: { kind: "landing", operationId: "op_1" },
                title: "Build #1",
                startedAt: DateTime.formatIso(parent.now),
              },
            ]),
            childEnded(child, parent.now),
          ],
        });
        yield* orchestrator.sweepDelegatedTaskResults;
        const open = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === child.taskId,
        );
        assert.equal(open?.status, "running");

        yield* sink.write({ events: [withWatches([])] });
        yield* orchestrator.sweepDelegatedTaskResults;
        const closed = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === child.taskId,
        );
        assert.equal(closed?.status, "completed");
        assert.isNotNull(closed?.completionDelivery);
      }),
  );

  it.effect("stops a parent waiting on a managed child whose thread was deleted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("deleted-child-parent");
      const parent = yield* seedLingeringParent(threadId, ProjectId.make("deleted-child-project"));
      const child = yield* seedDelegatedChild({
        parentThreadId: threadId,
        projectId: ProjectId.make("deleted-child-project"),
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        name: "deleted-child",
        now: parent.now,
      });
      const childThread = (yield* orchestrator.getThreadProjection(child.childThreadId)).thread;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:deleted-child:watch"),
            type: "thread.metadata-updated",
            threadId: child.childThreadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: parent.now,
            payload: {
              ...childThread,
              parkedWaits: [
                {
                  id: "thread-watch:server:landing-watch:op_1:thread:parent",
                  target: { kind: "landing", operationId: "op_1" },
                  title: "Build #1",
                  startedAt: DateTime.formatIso(parent.now),
                },
              ],
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-deleted-child"),
        threadId: child.childThreadId,
      });
      yield* orchestrator.sweepDelegatedTaskResults;
      const closed = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (task) => task.id === child.taskId,
      );
      assert.notEqual(closed?.status, "running");
      assert.isNotNull(closed?.completionDelivery);
    }),
  );
});

it.effect.each(["accept", "finalize", "cancelled", "restart"] as const)(
  "settles only consumed delegated delivery custody through %s and restart",
  (route) =>
    Effect.gen(function* () {
      const f = yield* custodyFixture;
      const custodyLayer = RunCustody.layer.pipe(
        Layer.provide(f.layer),
        Layer.provide(
          Layer.mock(Workspaces.WorkspaceProvider)({ resolve: () => Effect.succeed("slipjay") }),
        ),
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const custody = yield* RunCustody.RunWorkspaceCustody;
        const journal = yield* CustodyJournal.WorkspaceCustody;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`custody-${route}`);
        const runId = RunId.make(`custody-parent-${route}`);
        const taskId = NodeId.make(`node:custody-task-${route}`);
        const owner = `delivery:${taskId}`;
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId: NodeId.make(`custody-earlier-task-${route}`),
          now,
          projectId: ProjectId.make(`custody-project-${route}`),
          rootNodeId: NodeId.make(`custody-root-${route}`),
          workspaceRoot: root,
          deliveryState: "delivered",
          parentRunStatus: "completed",
        });
        const child = yield* seedDelegatedChild({
          parentThreadId: threadId,
          projectId: ProjectId.make(`custody-project-${route}`),
          parentRunId: runId,
          parentNodeId: NodeId.make(`custody-root-${route}`),
          name: `custody-task-${route}`,
          now,
        });
        yield* custody.admit({
          runId: owner,
          projectRoot: root,
          workspacePath: root,
          admissionId: "child-start",
        });
        yield* custody.register(owner, { id: "delivery", kind: "delivery" });
        yield* custody.acknowledge(owner, "admission", `delivery-registered:${taskId}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`custody-child-ended-${route}`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: child.run.id,
              occurredAt: now,
              payload: { ...child.run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const task = projection.subagents.find((task) => task.id === taskId)!;
        assert.equal(task.status, "completed");
        assert.equal(task.completionDelivery?.state, "claimed");
        const delivery = projection.runs.find((run) => run.id === runId)!.delegatedCompletion!
          .delivery!;
        const messageId = delivery.messageId;
        const wakeId = route === "accept" ? runId : RunId.make(`custody-wake-${route}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`custody-message-${route}`),
              type: "message.updated",
              threadId,
              runId: wakeId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId: wakeId,
                nodeId: null,
                role: "user",
                text: "Child finished",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
                delegatedCompletion: {
                  parentRunId: runId,
                  generation: delivery.generation,
                  taskIds: [taskId],
                },
              },
            },
            ...(route === "accept"
              ? []
              : [
                  runEvent({
                    threadId,
                    runId: wakeId,
                    ordinal: 2,
                    status: route === "cancelled" ? "cancelled" : "completed",
                    now,
                    userMessageId: messageId,
                  }),
                ]),
          ],
        });
        if (route === "accept") {
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("custody-accept"),
            threadId,
            messageId,
          });
        } else if (route === "restart") {
          // The delivery committed, but the server died before publishing custody settlement.
          yield* sink.write({
            events: [
              {
                id: EventId.make("custody-missed-settlement"),
                type: "subagent.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...task,
                  completionDelivery: { state: "delivered", observedByRunId: null },
                },
              },
            ],
          });
        } else {
          if (route === "cancelled") {
            const parent = projection.runs[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("custody-stopped-cohort"),
                  type: "run.updated",
                  threadId,
                  runId,
                  occurredAt: now,
                  payload: {
                    ...parent,
                    delegatedCompletion: { ...parent.delegatedCompletion!, disposition: "stopped" },
                  },
                },
              ],
            });
          }
          yield* orchestrator.recoverDelegatedTasks;
        }
        if (route !== "restart") {
          assert.equal(
            (yield* journal.list)[0]!.phase,
            route === "cancelled" ? "open" : "released",
          );
        }
        yield* Ref.set(f.controllerStart, "after-restart");
        yield* orchestrator.recoverDelegatedTasks;
        if (route === "restart") {
          assert.equal((yield* journal.list)[0]!.phase, "closing");
          assert.equal(yield* Ref.get(f.releases), 0);
        }
        // Restart reconciliation with an empty controller cache and the same journal.
        yield* WorkspaceCustody.WorkspaceCustody.use((custody) => custody.reconcile).pipe(
          Effect.provide(Layer.fresh(WorkspaceCustody.layer)),
        );
        const remaining = (yield* journal.list)[0]!;
        assert.equal(remaining.phase, route === "cancelled" ? "recovery-required" : "released");
        assert.equal(yield* Ref.get(f.releases), route === "cancelled" ? 0 : 1);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.subagents.find((task) => task.id === taskId)!.completionDelivery?.state,
          route === "cancelled" ? "pending" : "delivered",
        );
        if (route === "accept") {
          const followupMessageId = MessageId.make("custody-followup");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("custody-followup"),
            threadId: child.childThreadId,
            senderThreadId: threadId,
            messageId: followupMessageId,
            text: "Continue the task.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            followupSourceRevision: "revision-two",
          });
          const followup = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
            (run) => run.userMessageId === followupMessageId,
          )!;
          assert.notEqual(followup.delegatedTaskId, taskId);
          const claims = yield* journal.list;
          assert.isTrue(
            claims.some(
              (epoch) =>
                epoch.phase === "open" &&
                epoch.ownerRef.startsWith(`run:${followup.id}:workspace:`),
            ),
          );
          assert.isTrue(
            claims.some(
              (epoch) =>
                epoch.phase === "open" &&
                epoch.ownerRef.startsWith(`run:delivery:${followup.delegatedTaskId}:workspace:`),
            ),
          );
        }
      }).pipe(
        Effect.provide(Layer.mergeAll(layerTestWithCustody(custodyLayer), custodyLayer, f.layer)),
      );
    }),
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect(
    "queues a managed task's browser release at once when cancelled, after a grace period when completed, and for no other subagent",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:browser-release-parent");
        const projectId = ProjectId.make("project:browser-release-parent");
        const runId = RunId.make("run:browser-release-parent");
        const rootNodeId = NodeId.make("node:browser-release-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:browser-release-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const seedChild = (name: string, runStatus: "cancelled" | "completed", managed: boolean) =>
          Effect.gen(function* () {
            const child = yield* seedRestartCancelledChild({
              parentThreadId: threadId,
              projectId,
              parentRunId: runId,
              rootNodeId,
              name,
              completionWake: "always",
              continuationPending: false,
              runStatus,
              now,
            });
            if (!managed) return child;
            const { thread } = yield* orchestrator.getThreadProjection(child.childThreadId);
            yield* eventSink.write({
              commandId: reconcileCommandId(`${name}-pin`),
              events: [
                {
                  id: EventId.make(`event:${name}-pin`),
                  type: "thread.metadata-updated",
                  threadId: thread.id,
                  occurredAt: now,
                  payload: {
                    ...thread,
                    agentTask: {
                      role: "ui-verifier",
                      taskClass: "ui",
                      workId: `${name}-work`,
                      attemptId: "1",
                      workspacePath: "/fixture/verifier",
                      sourceRevision: "revision-one",
                      requestFingerprint: "a".repeat(64),
                      policyHash: "b".repeat(64),
                      policyRevision: "test",
                      briefHash: "c".repeat(64),
                      sourceAccess: "read-only",
                      toolProfile: "phi",
                      requested: thread.modelSelection,
                      assigned: null,
                      effective: thread.modelSelection,
                    },
                  },
                },
              ],
            });
            return child;
          });
        const completed = yield* seedChild("browser-release-completed", "completed", true);
        const cancelled = yield* seedChild("browser-release-cancelled", "cancelled", true);
        const plain = yield* seedChild("browser-release-plain", "completed", false);

        yield* orchestrator.recoverDelegatedTasks;

        const release = (child: { readonly childRunId: RunId }) =>
          outbox.get(`effect:system:browser-sessions.release:${child.childRunId}`);
        const availableInMinutes = (queued: Option.Option<EffectOutbox.OrchestrationEffectV2>) =>
          Option.match(queued, {
            onNone: () => undefined,
            onSome: (effect) =>
              (DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)) -
                DateTime.toEpochMillis(now)) /
              60_000,
          });
        const afterCompletion = availableInMinutes(yield* release(completed));
        assert.isTrue(afterCompletion !== undefined && afterCompletion > 5);
        const afterCancel = availableInMinutes(yield* release(cancelled));
        assert.isTrue(afterCancel !== undefined && afterCancel < 1);
        assert.isTrue(Option.isNone(yield* release(plain)));
      }),
  );
});
