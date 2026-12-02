import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ManagedAgent from "../agents/ManagedAgentService.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as DecisionRouter from "../decisionRouting/DecisionRouter.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as InferredAttentionReactor from "./InferredAttentionReactor.ts";
import { INFERRED_OWNER_ATTENTION_QUESTION_ID } from "./inferredOwnerAttention.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { isAutoSettlementCandidate, isSnoozed } from "./ThreadSettlementService.ts";
import { layerNonSlipJay, layerSyntheticWorkspaces } from "./testkit/runWorkspaceCustody.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSyntheticWorkspaces),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-inferred-attention-",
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
  openSession: () => Effect.die("sessions are not used"),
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

const layerTestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

const makeLayer = (
  classify: (reply: string, hasBackgroundWaits: boolean) => boolean | Effect.Effect<boolean>,
  onCall?: () => void,
  onReactorGetThreadShell?: (threadId: ThreadId) => void,
) => {
  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layerWithCustody(layerNonSlipJay),
    RuntimeLayer.layerEventSink,
  ).pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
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
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
        subscribeChanges: Effect.never,
        refreshRepositoryIdentity: () => Effect.succeed(null),
        readRepositoryIdentity: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(Layer.mock(ManagedAgent.ManagedAgentService)({})),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(Layer.merge(ModelManifest.layerTest, layerTestProviderInstanceRegistry)),
    Layer.provideMerge(layerPlatformTest),
  );

  const decisionLayer = Layer.mock(DecisionRouter.DecisionRouter)({
    decide: (input) => {
      onCall?.();
      const request = input as {
        readonly rule: { readonly id: string; readonly version: string };
        readonly evidence?: {
          readonly finalAssistantReply?: string;
          readonly hasBackgroundWaits?: boolean;
        };
      };
      const evidence = request.evidence ?? {};
      const decision = classify(
        evidence.finalAssistantReply ?? "",
        evidence.hasBackgroundWaits === true,
      );
      const decisionEffect = typeof decision === "boolean" ? Effect.succeed(decision) : decision;
      return decisionEffect.pipe(
        Effect.map((needsOwner) => ({
          provider: "jev" as const,
          requestedModel: "jev-1.14.0",
          resolvedModel: "jev-1.14.0",
          adapterVersion: "test",
          rule: request.rule,
          digest: "test-digest",
          digestVersion: "sha256-canonical-json-v1" as const,
          latencyMs: 5,
          usage: {
            inputTokens: 100,
            outputTokens: 1,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
          },
          cost: {
            usd: 0,
            status: "estimated" as const,
            pricingSource: "test",
            inputUsdPerMillion: 0,
          },
          answers: [
            {
              id: INFERRED_OWNER_ATTENTION_QUESTION_ID,
              type: "predicate" as const,
              status: "answered" as const,
              probability: needsOwner ? 0.91 : 0.08,
            },
          ],
        })),
      );
    },
  });

  const reactorProjectionLayer =
    onReactorGetThreadShell === undefined
      ? ProjectionStore.layer
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const inner = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...inner,
              getThreadShell: (threadId) =>
                Effect.sync(() => onReactorGetThreadShell(threadId)).pipe(
                  Effect.andThen(inner.getThreadShell(threadId)),
                ),
            });
          }),
        ).pipe(Layer.provide(ProjectionStore.layer));

  return InferredAttentionReactor.layer.pipe(
    Layer.provide(reactorProjectionLayer),
    Layer.provide(decisionLayer),
    Layer.provideMerge(layerRuntime),
    Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(layerRuntime))),
  );
};

const now = DateTime.makeUnsafe("2026-11-12T10:00:00.000Z");
const rootNodeId = NodeId.make("node:inferred-root");

const createThread = (name: string) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projectId = ProjectId.make(`project:${name}`);
    yield* projects.create({
      commandId: CommandId.make(`command:project:${name}`),
      projectId,
      title: name,
      workspaceRoot: `/workspace/${name}`,
    });
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return threadId;
  });

const seedCompletedRun = (threadId: ThreadId, ordinal: number, text: string, completedAt = now) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const runId = RunId.make(`${threadId}:run:${ordinal}`);
    const seeded: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`${threadId}:prompt:${ordinal}`),
      rootNodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: completedAt,
      startedAt: completedAt,
      completedAt,
      checkpointId: null,
      contextHandoffId: null,
    };
    const artifacts = makeSubagentConversationArtifacts({
      messageId: MessageId.make(`${runId}:answer`),
      turnItemId: TurnItemId.make(`${runId}:answer`),
      threadId,
      rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      role: "assistant",
      text,
      ordinal: 1,
      now: completedAt,
    });
    const scope = {
      threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: completedAt,
    };
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed:${runId}`),
      events: [
        {
          ...scope,
          id: EventId.make(`event:${runId}:run`),
          type: "run.updated",
          payload: seeded,
        },
        {
          ...scope,
          id: EventId.make(`event:${runId}:message`),
          type: "message.updated",
          payload: { ...artifacts.message, runId },
        },
        {
          ...scope,
          id: EventId.make(`event:${runId}:item`),
          type: "turn-item.updated",
          payload: { ...artifacts.turnItem, runId },
        },
      ],
    });
    return runId;
  });

it.effect(
  "classifies an idle reply as inferred needs_you, blocks settlement, wakes snooze, and supports dismiss",
  () => {
    let calls = 0;
    return Effect.gen(function* () {
      const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const threadId = yield* createThread("inferred-needs-you");
      const runId = yield* seedCompletedRun(
        threadId,
        1,
        "Want me to apply the migration and run the checks?",
      );

      const before = yield* projections.getThreadShell(threadId);
      assert.deepEqual(before?.standing, { state: "finished" });

      yield* reactor.classifyRun(threadId, runId);
      assert.equal(calls, 1);

      const flagged = yield* projections.getThreadShell(threadId);
      assert.deepEqual(flagged?.standing, {
        state: "needs_you",
        reason: "inferred",
        inferredAt: "2026-11-12T10:00:00.000Z",
        inferredRunId: runId,
      });

      // Active inferred attention blocks auto-settlement and wakes an earlier snooze.
      assert.equal(
        isAutoSettlementCandidate(
          {
            ...flagged!,
            lastSnoozeWakeAt: null,
          },
          Date.parse("2026-11-12T10:05:00.000Z"),
        ),
        false,
      );
      assert.equal(
        isSnoozed(
          {
            ...flagged!,
            snoozedAt: DateTime.makeUnsafe("2026-11-12T09:50:00.000Z"),
            snoozedUntil: DateTime.makeUnsafe("2026-11-12T12:00:00.000Z"),
          },
          Date.parse("2026-11-12T10:05:00.000Z"),
        ),
        false,
      );

      // Dismissing falls back to finished and suppresses re-flagging the same run.
      yield* orchestrator.dispatch({
        type: "thread.inferred-attention.dismiss",
        commandId: CommandId.make("command:dismiss:1"),
        threadId,
        runId,
      });
      const dismissed = yield* projections.getThreadShell(threadId);
      assert.deepEqual(dismissed?.standing, { state: "finished" });

      // Re-dispatching set for the same run cannot overwrite a dismissed flag.
      yield* orchestrator.dispatch({
        type: "thread.inferred-attention.set",
        commandId: CommandId.make("command:set-again:1"),
        threadId,
        inferredOwnerAttention: { runId, at: "2026-11-12T10:00:00.000Z" },
      });
      const stillDismissed = yield* projections.getThreadShell(threadId);
      assert.deepEqual(stillDismissed?.standing, { state: "finished" });
    }).pipe(
      Effect.provide(
        makeLayer(
          (reply) => reply.includes("Want me to"),
          () => {
            calls += 1;
          },
        ),
      ),
    );
  },
);

it.effect(
  "upgrades a waiting thread with parked waits and falls back to waiting when dismissed",
  () =>
    Effect.gen(function* () {
      const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const threadId = yield* createThread("inferred-with-wait");
      const runId = yield* seedCompletedRun(
        threadId,
        1,
        "Status: Waiting on you. Should we keep the timeout at 30s?",
      );
      yield* orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("command:wait:1"),
        threadId,
        watching: true,
        target: { kind: "time", at: "1970-01-01T00:10:00.000Z" },
        title: "Check later",
      });

      const waiting = yield* projections.getThreadShell(threadId);
      assert.deepEqual(waiting?.standing, { state: "waiting", waitCategory: "waiting" });

      yield* reactor.classifyRun(threadId, runId);
      const flagged = yield* projections.getThreadShell(threadId);
      assert.deepEqual(flagged?.standing, {
        state: "needs_you",
        reason: "inferred",
        inferredAt: "2026-11-12T10:00:00.000Z",
        inferredRunId: runId,
      });

      yield* orchestrator.dispatch({
        type: "thread.inferred-attention.dismiss",
        commandId: CommandId.make("command:dismiss:wait"),
        threadId,
        runId,
      });
      const afterDismiss = yield* projections.getThreadShell(threadId);
      assert.deepEqual(afterDismiss?.standing, { state: "waiting", waitCategory: "waiting" });
    }).pipe(
      Effect.provide(makeLayer((reply, hasWaits) => hasWaits && reply.includes("Waiting on you"))),
    ),
);

it.effect("ignores stale classification for an older run once a newer run has completed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const threadId = yield* createThread("inferred-stale-run");
    const run1 = yield* seedCompletedRun(threadId, 1, "Which option?");
    yield* seedCompletedRun(
      threadId,
      2,
      "Done, no action needed.",
      DateTime.makeUnsafe("2026-11-12T10:05:00.000Z"),
    );

    yield* orchestrator.dispatch({
      type: "thread.inferred-attention.set",
      commandId: CommandId.make("command:stale:1"),
      threadId,
      inferredOwnerAttention: { runId: run1, at: "2026-11-12T10:00:00.000Z" },
    });
    const shell = yield* projections.getThreadShell(threadId);
    assert.deepEqual(shell?.standing, { state: "finished" });
  }).pipe(Effect.provide(makeLayer(() => true))),
);

it.effect(
  "classifies a completed run once later background work ends on provider-thread.updated",
  () => {
    let calls = 0;
    return Effect.scoped(
      Effect.gen(function* () {
        const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* reactor.start();
        yield* Effect.yieldNow;
        const threadId = yield* createThread("inferred-late-idle");
        const providerThreadId = ProviderThreadId.make("provider-thread:late-idle");

        const baseProviderThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [
            {
              taskId: "task-1",
              kind: "background_task",
              description: "Building project",
            },
          ],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: now,
          updatedAt: now,
        };

        yield* eventSink.write({
          commandId: CommandId.make("command:bg-active:1"),
          events: [
            {
              id: EventId.make("event:bg-active:1"),
              threadId,
              nodeId: rootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              type: "provider-thread.updated",
              payload: baseProviderThread,
            },
          ],
        });

        const runId = yield* seedCompletedRun(
          threadId,
          1,
          "Which deployment target should I use once the build finishes?",
        );
        const whileBusy = yield* projections.getThreadShell(threadId);
        assert.deepEqual(whileBusy?.standing, { state: "working" });
        assert.equal(calls, 0);

        const beforeBgDone = yield* eventSink.latestSequence();
        const flaggedReady = yield* Deferred.make<void>();
        const watcher = yield* eventSink.stream({ afterSequence: beforeBgDone }).pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) =>
              event.threadId === threadId &&
              event.type === "thread.metadata-updated" &&
              event.payload.inferredOwnerAttention?.runId === runId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(Deferred.succeed(flaggedReady, undefined)),
          Effect.forkScoped,
        );

        yield* eventSink.write({
          commandId: CommandId.make("command:bg-done:1"),
          events: [
            {
              id: EventId.make("event:bg-done:1"),
              threadId,
              nodeId: rootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
              type: "provider-thread.updated",
              payload: {
                ...baseProviderThread,
                pendingBackgroundTasks: [],
                updatedAt: DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
              },
            },
          ],
        });

        yield* Deferred.await(flaggedReady);
        yield* Fiber.join(watcher);

        assert.equal(calls, 1);
        const flagged = yield* projections.getThreadShell(threadId);
        assert.deepEqual(flagged?.standing, {
          state: "needs_you",
          reason: "inferred",
          inferredAt: "2026-11-12T10:00:00.000Z",
          inferredRunId: runId,
        });
      }),
    ).pipe(
      Effect.provide(
        makeLayer(
          () => true,
          () => {
            calls += 1;
          },
        ),
      ),
    );
  },
);

it.effect(
  "does not cancel an in-flight classification when duplicate run.updated(completed) events arrive",
  () => {
    let calls = 0;
    return Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<boolean>();
        const layer = makeLayer(
          () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
          () => {
            calls += 1;
          },
        );
        yield* Effect.gen(function* () {
          const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;

          yield* reactor.start();
          yield* Effect.yieldNow;
          const threadId = yield* createThread("inferred-duplicate-completed");
          const runId = yield* seedCompletedRun(threadId, 1, "Ready to proceed with option A?");

          yield* Deferred.await(started);
          assert.equal(calls, 1);

          const beforeDuplicate = yield* eventSink.latestSequence();
          const flaggedReady = yield* Deferred.make<void>();
          const watcher = yield* eventSink.stream({ afterSequence: beforeDuplicate }).pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "thread.metadata-updated" &&
                event.payload.inferredOwnerAttention?.runId === runId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.andThen(Deferred.succeed(flaggedReady, undefined)),
            Effect.forkScoped,
          );

          yield* eventSink.write({
            commandId: CommandId.make("command:checkpoint-update:1"),
            events: [
              {
                id: EventId.make("event:checkpoint-update:1"),
                threadId,
                runId,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: DateTime.makeUnsafe("2026-11-12T10:00:05.000Z"),
                type: "run.updated",
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make(threadId + ":prompt:1"),
                  rootNodeId,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });

          yield* Deferred.succeed(release, true);
          yield* Deferred.await(flaggedReady);
          yield* Fiber.join(watcher);

          assert.equal(calls, 1);
          const flagged = yield* projections.getThreadShell(threadId);
          assert.deepEqual(flagged?.standing, {
            state: "needs_you",
            reason: "inferred",
            inferredAt: "2026-11-12T10:00:00.000Z",
            inferredRunId: runId,
          });
        }).pipe(Effect.provide(layer));
      }),
    );
  },
);

it.effect("prevents a stale classification from restoring Needs you after settle + unsettle", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const threadId = yield* createThread("inferred-settle-unsettle");
    const runId = yield* seedCompletedRun(threadId, 1, "Should I proceed?");

    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("command:settle:1"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("command:unsettle:1"),
      threadId,
      reason: "user",
    });

    yield* orchestrator.dispatch({
      type: "thread.inferred-attention.set",
      commandId: CommandId.make("command:stale-after-settle:1"),
      threadId,
      inferredOwnerAttention: { runId, at: "2026-11-12T10:00:00.000Z" },
    });

    const shell = yield* projections.getThreadShell(threadId);
    assert.deepEqual(shell?.standing, { state: "finished" });
  }).pipe(Effect.provide(makeLayer(() => true))),
);

it.effect("ignores a stale dismiss carrying an older runId when a newer run is flagged", () =>
  Effect.gen(function* () {
    const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const threadId = yield* createThread("inferred-stale-dismiss");
    const run1 = yield* seedCompletedRun(threadId, 1, "Question from run 1?");
    yield* reactor.classifyRun(threadId, run1);

    const run2 = yield* seedCompletedRun(
      threadId,
      2,
      "Question from run 2?",
      DateTime.makeUnsafe("2026-11-12T10:05:00.000Z"),
    );
    yield* reactor.classifyRun(threadId, run2);

    const beforeDismiss = yield* projections.getThreadShell(threadId);
    assert.deepEqual(beforeDismiss?.standing, {
      state: "needs_you",
      reason: "inferred",
      inferredAt: "2026-11-12T10:05:00.000Z",
      inferredRunId: run2,
    });

    yield* orchestrator.dispatch({
      type: "thread.inferred-attention.dismiss",
      commandId: CommandId.make("command:stale-dismiss:run1"),
      threadId,
      runId: run1,
    });
    const afterStaleDismiss = yield* projections.getThreadShell(threadId);
    assert.deepEqual(afterStaleDismiss?.standing, {
      state: "needs_you",
      reason: "inferred",
      inferredAt: "2026-11-12T10:05:00.000Z",
      inferredRunId: run2,
    });

    yield* orchestrator.dispatch({
      type: "thread.inferred-attention.dismiss",
      commandId: CommandId.make("command:dismiss:run2"),
      threadId,
      runId: run2,
    });
    const afterMatchingDismiss = yield* projections.getThreadShell(threadId);
    assert.deepEqual(afterMatchingDismiss?.standing, { state: "finished" });
  }).pipe(Effect.provide(makeLayer(() => true))),
);

it.effect(
  "retains a positive classification while background work interrupts eligibility and applies it when idle again",
  () => {
    let calls = 0;
    return Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<boolean>();
        const layer = makeLayer(
          () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
          () => {
            calls += 1;
          },
        );
        yield* Effect.gen(function* () {
          const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;

          yield* reactor.start();
          yield* Effect.yieldNow;
          const threadId = yield* createThread("inferred-bg-race");
          const providerThreadId = ProviderThreadId.make("provider-thread:bg-race");
          const runId = yield* seedCompletedRun(threadId, 1, "Should I ship option A or option B?");

          yield* Deferred.await(started);
          assert.equal(calls, 1);

          const baseProviderThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [
              {
                taskId: "bg-race-1",
                kind: "background_task",
                description: "Running post-turn verification",
              },
            ],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
          };

          // Background work starts on the same completed run before the classifier responds.
          yield* eventSink.write({
            commandId: CommandId.make("command:bg-race-start:1"),
            events: [
              {
                id: EventId.make("event:bg-race-start:1"),
                threadId,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: DateTime.makeUnsafe("2026-11-12T10:00:05.000Z"),
                type: "provider-thread.updated",
                payload: baseProviderThread,
              },
            ],
          });

          const whileBusy = yield* projections.getThreadShell(threadId);
          assert.deepEqual(whileBusy?.standing, { state: "working" });

          // Release the positive decision while the thread is busy; it must stay pending rather than vanish.
          yield* Deferred.succeed(release, true);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const stillBusy = yield* projections.getThreadShell(threadId);
          assert.deepEqual(stillBusy?.standing, { state: "working" });

          const beforeBgDone = yield* eventSink.latestSequence();
          const flaggedReady = yield* Deferred.make<void>();
          const watcher = yield* eventSink.stream({ afterSequence: beforeBgDone }).pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "thread.metadata-updated" &&
                event.payload.inferredOwnerAttention?.runId === runId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.andThen(Deferred.succeed(flaggedReady, undefined)),
            Effect.forkScoped,
          );

          // Background work completes without starting a new run -> pending positive applies with no second classifier call.
          yield* eventSink.write({
            commandId: CommandId.make("command:bg-race-done:1"),
            events: [
              {
                id: EventId.make("event:bg-race-done:1"),
                threadId,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
                type: "provider-thread.updated",
                payload: {
                  ...baseProviderThread,
                  pendingBackgroundTasks: [],
                  updatedAt: DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
                },
              },
            ],
          });

          yield* Deferred.await(flaggedReady);
          yield* Fiber.join(watcher);

          assert.equal(calls, 1);
          const flagged = yield* projections.getThreadShell(threadId);
          assert.deepEqual(flagged?.standing, {
            state: "needs_you",
            reason: "inferred",
            inferredAt: "2026-11-12T10:00:00.000Z",
            inferredRunId: runId,
          });
        }).pipe(Effect.provide(layer));
      }),
    );
  },
);

it.effect(
  "discards a pending positive classification if the thread is settled, archived, or gets a newer run before becoming idle",
  () => {
    const classifiedReplies: Array<string> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const started = new Map<string, Deferred.Deferred<void>>();
        const releases = new Map<string, Deferred.Deferred<boolean>>();
        const run2Classified = yield* Deferred.make<void>();
        for (const name of ["settle", "archive", "newer-run"]) {
          started.set(name, yield* Deferred.make<void>());
          releases.set(name, yield* Deferred.make<boolean>());
        }
        const layer = makeLayer((reply) => {
          classifiedReplies.push(reply);
          for (const [name, gate] of started) {
            if (reply.includes(`[${name}]`)) {
              return Deferred.succeed(gate, undefined).pipe(
                Effect.andThen(Deferred.await(releases.get(name)!)),
              );
            }
          }
          if (reply.includes("[run2-done]")) {
            return Deferred.succeed(run2Classified, undefined).pipe(Effect.as(false));
          }
          return Effect.succeed(false);
        });

        yield* Effect.gen(function* () {
          const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;

          yield* reactor.start();
          yield* Effect.yieldNow;

          const makeProviderThread = (
            threadId: ThreadId,
            suffix: string,
            pending: boolean,
            at: DateTime.Utc,
          ): OrchestrationV2ProviderThread => ({
            id: ProviderThreadId.make(`provider-thread:discard-${suffix}`),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: pending
              ? [{ taskId: `bg-${suffix}`, kind: "background_task", description: "Busy" }]
              : [],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: now,
            updatedAt: at,
          });

          const armPendingPositive = (suffix: string) =>
            Effect.gen(function* () {
              const threadId = yield* createThread(`inferred-discard-${suffix}`);
              yield* seedCompletedRun(threadId, 1, `Which option should I pick? [${suffix}]`);
              yield* Deferred.await(started.get(suffix)!);
              yield* eventSink.write({
                commandId: CommandId.make(`command:discard-bg-start:${suffix}`),
                events: [
                  {
                    id: EventId.make(`event:discard-bg-start:${suffix}`),
                    threadId,
                    nodeId: rootNodeId,
                    providerInstanceId: modelSelection.instanceId,
                    occurredAt: DateTime.makeUnsafe("2026-11-12T10:00:05.000Z"),
                    type: "provider-thread.updated",
                    payload: makeProviderThread(
                      threadId,
                      suffix,
                      true,
                      DateTime.makeUnsafe("2026-11-12T10:00:05.000Z"),
                    ),
                  },
                ],
              });
              yield* Deferred.succeed(releases.get(suffix)!, true);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              return threadId;
            });

          const endBackgroundWork = (threadId: ThreadId, suffix: string) =>
            eventSink.write({
              commandId: CommandId.make(`command:discard-bg-end:${suffix}`),
              events: [
                {
                  id: EventId.make(`event:discard-bg-end:${suffix}`),
                  threadId,
                  nodeId: rootNodeId,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
                  type: "provider-thread.updated",
                  payload: makeProviderThread(
                    threadId,
                    suffix,
                    false,
                    DateTime.makeUnsafe("2026-11-12T10:01:00.000Z"),
                  ),
                },
              ],
            });

          // 1. Settle + unsettle discards the pending positive.
          const settledThread = yield* armPendingPositive("settle");
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("command:discard-settle:1"),
            threadId: settledThread,
            stopBackgroundWork: true,
          });
          yield* orchestrator.dispatch({
            type: "thread.unsettle",
            commandId: CommandId.make("command:discard-unsettle:1"),
            threadId: settledThread,
            reason: "user",
          });
          yield* endBackgroundWork(settledThread, "settle");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.deepEqual((yield* projections.getThreadShell(settledThread))?.standing, {
            state: "finished",
          });

          // 2. Archive + unarchive discards the pending positive.
          const archivedThread = yield* armPendingPositive("archive");
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("command:discard-archive:1"),
            threadId: archivedThread,
          });
          yield* orchestrator.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("command:discard-unarchive:1"),
            threadId: archivedThread,
          });
          yield* endBackgroundWork(archivedThread, "archive");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.deepEqual((yield* projections.getThreadShell(archivedThread))?.standing, {
            state: "finished",
          });

          // 3. A newer run discards the prior run's pending positive.
          const newerRunThread = yield* armPendingPositive("newer-run");
          yield* seedCompletedRun(
            newerRunThread,
            2,
            "All done, nothing else needed. [run2-done]",
            DateTime.makeUnsafe("2026-11-12T10:02:00.000Z"),
          );
          yield* endBackgroundWork(newerRunThread, "newer-run");
          yield* Deferred.await(run2Classified);
          yield* Effect.yieldNow;
          assert.deepEqual((yield* projections.getThreadShell(newerRunThread))?.standing, {
            state: "finished",
          });
          assert.deepEqual(classifiedReplies, [
            "Which option should I pick? [settle]",
            "Which option should I pick? [archive]",
            "Which option should I pick? [newer-run]",
            "All done, nothing else needed. [run2-done]",
          ]);
        }).pipe(Effect.provide(layer));
      }),
    );
  },
);

it.effect("skips redundant shell probes during active runs and once a thread is quiescent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const classified = yield* Deferred.make<void>();
      const probedThreads: Array<ThreadId> = [];
      const layer = makeLayer(
        () => Deferred.succeed(classified, undefined).pipe(Effect.as(false)),
        undefined,
        (threadId) => {
          probedThreads.push(threadId);
        },
      );

      yield* Effect.gen(function* () {
        const reactor = yield* InferredAttentionReactor.InferredAttentionReactor;
        const eventSink = yield* EventSink.EventSinkV2;
        yield* reactor.start();
        yield* Effect.yieldNow;

        const threadId = yield* createThread("inferred-no-probe-storm");
        const runId = RunId.make(`${threadId}:run:1`);
        const run: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${threadId}:prompt:1`),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };

        yield* eventSink.write({
          commandId: CommandId.make("command:probe-storm:run-created"),
          events: [
            {
              id: EventId.make("event:probe-storm:run-created"),
              threadId,
              runId,
              nodeId: rootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              type: "run.created",
              payload: run,
            },
          ],
        });

        const makeIdleProviderThread = (idx: number): OrchestrationV2ProviderThread => ({
          id: ProviderThreadId.make("provider-thread:probe-storm"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: now,
          updatedAt: DateTime.makeUnsafe(`2026-11-12T10:00:0${idx}.000Z`),
        });

        // Emit a burst of secondary events while the run is active; none should probe SQLite.
        for (let i = 1; i <= 5; i += 1) {
          yield* eventSink.write({
            commandId: CommandId.make(`command:probe-storm:active-${i}`),
            events: [
              {
                id: EventId.make(`event:probe-storm:active-pt-${i}`),
                threadId,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: DateTime.makeUnsafe(`2026-11-12T10:00:0${i}.000Z`),
                type: "provider-thread.updated",
                payload: makeIdleProviderThread(i),
              },
            ],
          });
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(probedThreads.length, 0);

        // Complete the run; it probes and classifies once, then enters quiescent state.
        yield* seedCompletedRun(
          threadId,
          1,
          "All finished, no action needed.",
          DateTime.makeUnsafe("2026-11-12T10:00:10.000Z"),
        );
        yield* Deferred.await(classified);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const probesAfterClassification = probedThreads.length;
        assert.isAtLeast(probesAfterClassification, 1);

        // Further secondary metadata updates after classification must not re-probe SQLite.
        for (let i = 6; i <= 9; i += 1) {
          yield* eventSink.write({
            commandId: CommandId.make(`command:probe-storm:quiescent-${i}`),
            events: [
              {
                id: EventId.make(`event:probe-storm:quiescent-pt-${i}`),
                threadId,
                nodeId: rootNodeId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: DateTime.makeUnsafe(`2026-11-12T10:00:0${i}.000Z`),
                type: "provider-thread.updated",
                payload: makeIdleProviderThread(i),
              },
            ],
          });
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(probedThreads.length, probesAfterClassification);
      }).pipe(Effect.provide(layer));
    }),
  ),
);
