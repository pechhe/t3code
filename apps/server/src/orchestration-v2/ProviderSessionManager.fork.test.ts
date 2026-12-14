import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpServer } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AgentMcpServers from "@t3tools/provider-core/server/AgentMcpServers";
import {
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import * as DeviceService from "../device/DeviceService.ts";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as PortScanner from "../preview/PortScanner.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              return yield* Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly managedBrowser?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly agentTask?: Partial<NonNullable<OrchestrationV2AppThread["agentTask"]>>;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.managedBrowser || input.agentTask !== undefined
        ? {
            agentTask: {
              role: "browser" as const,
              taskClass: "ui" as const,
              ...(input.managedBrowser ? { browser: { backend: "phi" as const } } : {}),
              workId: "browser-work",
              attemptId: "1",
              workspacePath: "/fixture/browser",
              sourceRevision: "revision-one",
              requestFingerprint: "a".repeat(64),
              policyHash: "b".repeat(64),
              policyRevision: "test",
              briefHash: "c".repeat(64),
              sourceAccess: "read-only" as const,
              toolProfile: "phi" as const,
              requested: modelSelection,
              assigned: null,
              effective: modelSelection,
              ...input.agentTask,
            },
          }
        : {}),
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly initialProviderItemIdentityVersion?: 2;
    }) => Effect.Effect<void>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        return {
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "provider_session.updated") session = event.providerSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(Effect.as(threadInput.providerThread)),
          startTurn: () => options.startTurn ?? Effect.void,
          resumeTurn: () => options.startTurn ?? Effect.void,
          compactThread: () => options.startTurn ?? Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          forkThread: () => unimplemented("forkThread unused in test"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<void>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly retired?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
  readonly deviceServiceLayer?: Layer.Layer<DeviceService.DeviceService>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
    }).pipe(
      Effect.map((adapter) =>
        ProviderAdapterRegistry.layerSingle(
          input.retired === undefined
            ? adapter
            : { ...adapter, retired: Deferred.await(input.retired) },
        ),
      ),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
          ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          ...(input.projectServiceLayer === undefined ? [] : [input.projectServiceLayer]),
          ...(input.deviceServiceLayer === undefined ? [] : [input.deviceServiceLayer]),
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

function makeBrowserAccessProject(projectId: ProjectId): Project {
  return {
    id: projectId,
    title: "Browser access project",
    workspaceRoot: process.cwd(),
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride?: boolean;
  readonly otherProjectOverride?: boolean;
  readonly projectServicePresent?: boolean;
  readonly syntheticRoot?: string;
  readonly agentBrowserBackends?: import("@t3tools/contracts").AgentBrowserBackends;
  readonly deviceOverride?: boolean;
  readonly deviceConfigured?: boolean;
  readonly managedBrowser?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly projectReadFails?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly agentTask?: Partial<NonNullable<OrchestrationV2AppThread["agentTask"]>>;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");
    const layerProjectService = Layer.mock(ProjectService.ProjectService)({
      getById: (requestedProjectId) =>
        input.projectReadFails === true
          ? Effect.fail(
              new ProjectService.ProjectOperationError({
                operation: "read-project",
                projectId: requestedProjectId,
                cause: "project store unavailable",
              }),
            )
          : Effect.succeed(
              input.projectExists === false
                ? Option.none()
                : Option.some({
                    ...makeBrowserAccessProject(requestedProjectId),
                    ...(input.syntheticRoot === undefined
                      ? {}
                      : { workspaceRoot: input.syntheticRoot }),
                  }),
            ),
    });

    const resolved = yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.managedBrowser ? { managedBrowser: true } : {}),
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.agentTask === undefined ? {} : { agentTask: input.agentTask }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      yield* manager
        .open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy:
            input.syntheticRoot === undefined
              ? runtimePolicy
              : { ...runtimePolicy, cwd: input.syntheticRoot },
        })
        .pipe(Effect.ignore);
      const captured = (yield* Ref.get(mcpConfigs))[0];
      if (captured !== undefined) {
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        return yield* registry.resolve(captured.authorizationHeader.replace(/^Bearer\s+/, ""));
      }
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          deviceServiceLayer: Layer.mock(DeviceService.DeviceService)({
            state: Effect.succeed({
              devices: [],
              hosts:
                input.deviceConfigured === false
                  ? []
                  : [
                      {
                        id: "local",
                        kind: "local",
                        label: "This machine",
                        platforms: [{ platform: "ios", available: true }],
                        hubInstalled: true,
                        agentDeviceInstalled: true,
                      },
                    ],
              hostStatus: "ready",
              hostStatuses: {},
              sessions: [],
              onboardingCompleted: true,
              agentAccessEnabled: true,
              hubBasePath: "/api/device-hub",
              revision: 1,
            }),
          }),
          ...(input.projectServicePresent === false
            ? {}
            : {
                projectServiceLayer:
                  input.syntheticRoot === undefined
                    ? layerProjectService
                    : Layer.merge(
                        layerProjectService,
                        ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
                      ),
              }),
          serverSettingsLayer: (input.settingsUnreadable === true
            ? unreadableSettings
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.agentBrowserBackends === undefined
                ? {}
                : { agentBrowserBackends: input.agentBrowserBackends }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                ...(input.otherProjectOverride === undefined
                  ? {}
                  : {
                      "other-project": { enableAgentBrowserAccess: input.otherProjectOverride },
                    }),
                [projectId]: {
                  ...(input.projectOverride === undefined
                    ? {}
                    : { enableAgentBrowserAccess: input.projectOverride }),
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    const captured = (yield* Ref.get(mcpConfigs))[0];
    return captured === undefined
      ? undefined
      : {
          ...captured,
          browserBackends: resolved?.browserBackends,
          resolvedManagedBrowser: resolved?.managedBrowser,
          resolvedBoundedBrowser: resolved?.boundedBrowser,
          resolvedEndpointKey: resolved?.endpointKey,
          scope: resolved,
        };
  });
}

it.effect(
  "issues SlipJay tools only on confirmed custody and keeps failed detection non-SlipJay",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(root + "/.jj");
      yield* fs.writeFileString(
        root + "/slipjay.json",
        JSON.stringify({ integrationBranch: "main" }),
      );
      for (const projectReadFails of [false, true]) {
        const session = yield* runBrowserAccessScenario({
          syntheticRoot: root,
          projectReadFails,
          enableAgentBrowserAccess: false,
        });
        assert.isDefined(session?.scope);
        assert.equal(session!.scope!.thread?.providerInstanceId, modelSelection.instanceId);
        assert.equal(session!.scope!.slipJay, !projectReadFails);
        assert.equal(session!.scope!.nonGit === true, projectReadFails);
        assert.isFalse(session!.scope!.capabilities.has("preview"));
        assert.isFalse(session!.scope!.capabilities.has("device"));
      }
      assert.deepEqual((yield* fs.readDirectory(root)).toSorted(), [".jj", "slipjay.json"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderSessionManagerV2 gives a Spec lead top-level MCP access but a scout a reader credential",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread-provider-session-manager-arc-lead");
        const leadThreadId = ThreadId.make("thread-provider-session-manager-spec-lead");
        const parent = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId: parentThreadId,
          now,
        });
        const scoutThreadId = ThreadId.make("thread-provider-session-manager-scout");
        const child = (threadId: ThreadId, role: "lead" | "scout") =>
          makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now,
            delegatedBy: parentThreadId,
            agentTask: {
              role,
              taskClass: "non-ui",
              workId: `${role}-work`,
              workspacePath: `/fixture/${role}`,
              sourceAccess: role === "lead" ? "scoped-write" : "read-only",
              toolProfile: role === "lead" ? "implementation" : "source-reader",
            },
          });
        yield* eventSink.write({
          events: [
            parent,
            yield* child(leadThreadId, "lead"),
            yield* child(scoutThreadId, "scout"),
          ],
        });
        const listings = [];
        for (const threadId of [parentThreadId, leadThreadId, scoutThreadId]) {
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
          const config = (yield* Ref.get(mcpConfigs)).at(-1);
          assert.isDefined(config);
          const resolved = yield* registry.resolve(
            config!.authorizationHeader.replace(/^Bearer\s+/, ""),
          );
          const {
            threadId: _threadId,
            providerSessionId: _providerSessionId,
            authorizationHeader: _authorizationHeader,
            hasPendingWake,
            reportRunSetup: _reportRunSetup,
            ...listing
          } = config!;
          const scout = threadId === scoutThreadId;
          assert.equal(resolved?.thread.threadId, threadId);
          assert.equal(resolved?.thread.providerSessionId, config!.providerSessionId);
          assert.equal(resolved?.webResearchTools, !scout);
          assert.isTrue(resolved?.capabilities.has("orchestration"));
          assert.equal(resolved?.endpointKey, scout ? "reader" : "editor");
          assert.equal(resolved?.agentRole, scout ? "scout" : undefined);
          assert.equal(resolved?.toolProfile, scout ? "source-reader" : undefined);
          assert.equal(config!.delegated === true, scout);
          assert.equal(config!.delegatedRole, scout ? "scout" : undefined);
          listings.push({
            listing,
            capabilities: resolved?.capabilities,
            hasPendingWake: hasPendingWake === undefined ? undefined : yield* hasPendingWake,
          });
          yield* manager.close(providerSessionId);
        }
        assert.deepEqual(listings[1], listings[0]);
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
    }),
);

it.effect(
  "gives a granted implementer bounded tasks and never Phi, whatever its project allows",
  () =>
    Effect.gen(function* () {
      const parent = ThreadId.make("thread-bounded-ui-parent");
      const uiWorker = {
        role: "implementer" as const,
        sourceAccess: "scoped-write" as const,
        toolProfile: "implementation" as const,
        browserTasks: true as const,
      };
      for (const agentBrowserBackends of [
        { enabled: ["integrated"], default: "integrated" },
        { enabled: ["phi", "integrated"], default: "phi" },
      ] as const) {
        const captured = yield* runBrowserAccessScenario({
          enableAgentBrowserAccess: true,
          agentBrowserBackends,
          delegatedBy: parent,
          agentTask: uiWorker,
        });
        assert.isTrue(captured?.boundedBrowser);
        assert.isUndefined(captured?.resolvedManagedBrowser);
        assert.match(captured?.endpoint ?? "", /\/mcp\/editor$/);
      }
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps non-git PR-linking suppression until the thread's credential is next issued",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-psm-nongit-" });
      const scratchCwd = path.join(root, "scratch");
      yield* fs.makeDirectory(scratchCwd);
      const browser = yield* runBrowserAccessScenario({
        syntheticRoot: scratchCwd,
        enableAgentBrowserAccess: true,
        managedBrowser: true,
        agentTask: { browser: { backend: "integrated" } },
      });
      assert.isTrue(browser?.delegated);
      assert.isTrue(browser?.resolvedManagedBrowser);
      assert.isUndefined(browser?.scope?.nonGit);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const open = (threadId: ThreadId, providerSessionId: ProviderSessionId, cwd: string) =>
          Effect.gen(function* () {
            yield* manager.open({
              threadId,
              providerSessionId,
              modelSelection,
              runtimePolicy: { ...runtimePolicy, cwd },
            });
            const config = yield* sessions.read(threadId);
            assert.isDefined(config);
            const scope = yield* registry.resolve(
              config!.authorizationHeader.replace(/^Bearer\s+/, ""),
            );
            assert.equal(scope?.thread.threadId, threadId);
            assert.equal(scope?.thread.providerInstanceId, modelSelection.instanceId);
            assert.equal(scope?.thread.providerSessionId, config!.providerSessionId);
            assert.isFalse(scope?.slipJay);
            return { ...config!, nonGit: scope?.nonGit };
          });
        const newThread = (name: string) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(name);
            yield* eventSink.write({
              events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
            });
            const providerSessionId = yield* idAllocator.allocate.providerSession({
              providerInstanceId: modelSelection.instanceId,
              threadId,
            });
            return { threadId, providerSessionId };
          });

        const scratch = yield* newThread("thread-psm-scratch-linking");
        const first = yield* open(scratch.threadId, scratch.providerSessionId, scratchCwd);
        assert.isTrue(first.nonGit);
        assert.isFalse(first.pullRequestLinking);

        // The directory becomes a repository while the credential is live: it is kept.
        yield* fs.makeDirectory(path.join(scratchCwd, ".git"));
        const second = yield* open(scratch.threadId, scratch.providerSessionId, scratchCwd);
        assert.equal(second.authorizationHeader, first.authorizationHeader);
        assert.isTrue(second.nonGit);
        assert.isFalse(second.pullRequestLinking);
        assert.isDefined(
          yield* registry.resolve(first.authorizationHeader.replace(/^Bearer\s+/, "")),
        );

        // A repository keeps linking on a fresh credential.
        const repo = yield* newThread("thread-psm-repo-linking");
        const fresh = yield* open(repo.threadId, repo.providerSessionId, scratchCwd);
        assert.isUndefined(fresh.nonGit);
        assert.isTrue(fresh.pullRequestLinking);
        assert.deepEqual(yield* fs.readDirectory(scratchCwd), [".git"]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

// Every settings read fails, as when the secret store can't be read.
const unreadableSettings = (layer: ReturnType<typeof ServerSettings.layerTest>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const service = yield* ServerSettings.ServerSettingsService;
      return ServerSettings.ServerSettingsService.of({
        ...service,
        getSettings: Effect.fail(
          new ServerSettingsError({ settingsPath: "settings.json", operation: "read-secret" }),
        ),
      });
    }),
  ).pipe(Layer.provide(layer));

it.effect(
  "ProviderSessionManagerV2 fails a live subscriber with a detach error when a thread detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-detach-subscriber");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscription = yield* runtime.subscribeEvents!;
        const collected = yield* subscription.events.pipe(
          Stream.runCollect,
          Effect.exit,
          Effect.forkScoped,
        );
        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });

        const exit = yield* Fiber.join(collected);
        assert.isTrue(Exit.isFailure(exit));
        const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        assert.instanceOf(failure, ProviderAdapter.ProviderAdapterEventStreamError);
        assert.equal(
          (failure as ProviderAdapter.ProviderAdapterEventStreamError).detachedThreadId,
          threadId,
        );
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect("keeps a read-only task on the reader endpoint when its project can't be read", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      projectReadFails: true,
      agentTask: { role: "reviewer", sourceAccess: "read-only", toolProfile: "source-reader" },
    });
    assert.equal(captured?.browserToolsAvailable, false);
    assert.equal(captured?.resolvedEndpointKey, "reader");
  }),
);

it.effect(
  "keeps Phi-only browser settings when only a device override has an unresolved project",
  () =>
    Effect.gen(function* () {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        agentBrowserBackends: { enabled: ["phi"], default: "phi" },
        deviceOverride: true,
        projectExists: false,
      });
      assert.isTrue(captured?.browserToolsAvailable);
      assert.deepEqual(captured?.browserBackends, { enabled: ["phi"], default: "phi" });
      assert.isFalse(captured?.capabilities?.has("device"));
    }),
);

it.effect.each(
  [true, false].flatMap((projectServicePresent) =>
    [true, false].flatMap((backendEnabled) =>
      (["none", "other-project", "current-allow", "current-deny"] as const).map((override) => ({
        projectServicePresent,
        backendEnabled,
        override,
      })),
    ),
  ),
)(
  "resolves integrated browser credentials with ProjectService=$projectServicePresent backend=$backendEnabled override=$override",
  ({ projectServicePresent, backendEnabled, override }) =>
    Effect.gen(function* () {
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectServicePresent,
        agentBrowserBackends: backendEnabled
          ? { enabled: ["integrated", "phi"], default: "phi" }
          : { enabled: ["phi"], default: "phi" },
        managedBrowser: true,
        agentTask: { browser: { backend: "integrated" } },
        ...(override === "other-project" ? { otherProjectOverride: false } : {}),
        ...(override === "current-allow" ? { projectOverride: true } : {}),
        ...(override === "current-deny" ? { projectOverride: false } : {}),
      });
      const granted =
        backendEnabled &&
        override !== "current-deny" &&
        (projectServicePresent || override === "none");
      if (granted) {
        assert.isTrue(captured?.resolvedManagedBrowser);
        assert.match(captured?.endpoint ?? "", /\/mcp\/browser$/);
        assert.deepEqual(captured?.browserBackends, {
          enabled: ["integrated"],
          default: "integrated",
        });
      } else {
        assert.isUndefined(captured);
      }
    }),
);

it.effect("mints a Phi-only managed browser credential for a Phi-pinned task", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: { enabled: ["phi", "integrated"], default: "integrated" },
      managedBrowser: true,
      delegatedBy: ThreadId.make("thread-phi-parent"),
    });
    assert.isTrue(captured?.resolvedManagedBrowser);
    assert.deepEqual(captured?.browserBackends, { enabled: ["phi"], default: "phi" });
    assert.isFalse(captured?.capabilities?.has("orchestration"));
  }),
);

it.effect("mints no credential for a managed browser task when access or Phi is off", () =>
  Effect.gen(function* () {
    const accessOff = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      agentBrowserBackends: { enabled: ["phi"], default: "phi" },
      managedBrowser: true,
    });
    assert.isUndefined(accessOff);
    const phiOff = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: { enabled: ["integrated"], default: "integrated" },
      managedBrowser: true,
    });
    assert.isUndefined(phiOff);
  }),
);

it.effect("grants bounded browsing to editors and to readers with a recorded grant", () =>
  Effect.gen(function* () {
    const integrated = { enabled: ["integrated"], default: "integrated" } as const;
    const ordinary = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: integrated,
    });
    assert.isTrue(ordinary?.boundedBrowser);
    assert.isTrue(ordinary?.resolvedBoundedBrowser);
    assert.match(ordinary?.endpoint ?? "", /\/mcp\/editor$/);

    const parent = ThreadId.make("thread-bounded-parent");
    const reviewer = {
      role: "reviewer" as const,
      taskClass: "non-ui" as const,
      sourceAccess: "read-only" as const,
      toolProfile: "source-reader" as const,
    };
    const granted = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: integrated,
      delegatedBy: parent,
      agentTask: { ...reviewer, browserTasks: true },
    });
    assert.isTrue(granted?.boundedBrowser);
    assert.match(granted?.endpoint ?? "", /\/mcp\/reader$/);

    // Old behaviour without the recorded grant, with browsing off, or with integrated off.
    const ungranted = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: integrated,
      delegatedBy: parent,
      agentTask: reviewer,
    });
    assert.isUndefined(ungranted?.boundedBrowser);
    assert.match(ungranted?.endpoint ?? "", /\/mcp\/reader$/);
    for (const settings of [
      { enableAgentBrowserAccess: false, agentBrowserBackends: integrated },
      {
        enableAgentBrowserAccess: true,
        agentBrowserBackends: { enabled: ["phi"], default: "phi" } as const,
      },
      { enableAgentBrowserAccess: true, agentBrowserBackends: integrated, projectOverride: false },
    ]) {
      const withheld = yield* runBrowserAccessScenario({
        ...settings,
        delegatedBy: parent,
        agentTask: { ...reviewer, browserTasks: true },
      });
      // Source work keeps its credential; only the bounded endpoint is withheld.
      assert.isDefined(withheld);
      assert.isUndefined(withheld?.boundedBrowser);
      assert.match(withheld?.endpoint ?? "", /\/mcp\/reader$/);
    }

    // A subagent without a task record is not an ordinary thread.
    const unrecorded = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      agentBrowserBackends: integrated,
      delegatedBy: parent,
    });
    assert.isUndefined(unrecorded?.boundedBrowser);
  }),
);

it.effect("keeps a granted leaf's bounded credential across re-attach with device access on", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settingsLayer = ServerSettings.layerTest({
      enableAgentDeviceAccess: true,
      agentBrowserBackends: { enabled: ["integrated"], default: "integrated" },
    });
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-bounded-reuse");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now,
            delegatedBy: ThreadId.make("thread-bounded-reuse-parent"),
            agentTask: {
              role: "reviewer",
              taskClass: "non-ui",
              sourceAccess: "read-only",
              toolProfile: "source-reader",
              browserTasks: true,
            },
          }),
        ],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const original = (yield* Ref.get(mcpConfigs)).at(-1);
      assert.isTrue(original?.boundedBrowser);
      const token = original!.authorizationHeader.replace(/^Bearer\s+/, "");

      yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      assert.equal(
        (yield* mcpSessions.read(threadId))?.providerSessionId,
        original?.providerSessionId,
        "re-attach must reuse the bounded credential, not rotate it and close its tabs",
      );
      assert.isTrue((yield* registry.resolve(token))?.boundedBrowser);
      yield* manager.close(providerSessionId);
    });
    yield* effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: settingsLayer,
          }),
          settingsLayer,
        ),
      ),
    );
  }),
);

it("T3's web family goes to editors, and to a web-reading scout whose provider has no native search", () => {
  const pi = { nativeWebResearch: false };
  const claude = { nativeWebResearch: true };
  const codex = { nativeWebResearch: true };
  assert.isTrue(ProviderSessionManager.usesT3WebTools("web-research", true, pi));
  assert.isFalse(ProviderSessionManager.usesT3WebTools("web-research", true, claude));
  assert.isFalse(ProviderSessionManager.usesT3WebTools("web-research", true, codex));
  // A provider the registry cannot name declares no native tools, so the role still researches.
  assert.isTrue(ProviderSessionManager.usesT3WebTools("web-research", true, undefined));
  assert.isTrue(ProviderSessionManager.usesT3WebTools("web-research", true, {}));
  // Editors always use T3's tools, because their native ones are off; other readers get neither.
  assert.isTrue(ProviderSessionManager.usesT3WebTools("implementation", false, claude));
  assert.isTrue(ProviderSessionManager.usesT3WebTools(undefined, false, codex));
  assert.isFalse(ProviderSessionManager.usesT3WebTools("source-reader", true, pi));
});

it.effect("exclusive runtimes reopen only when managed registration changes", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const choices: AgentMcpServers.Registration[] = [];
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("registration-transition");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const open = (agentMcpRegistration: AgentMcpServers.Registration) =>
        manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          agentMcpRegistration,
        });
      const legacy = yield* open("legacy");
      assert.strictEqual(yield* open("legacy"), legacy);
      assert.deepStrictEqual(choices, ["legacy"]);
      const canonical = yield* open("canonical");
      assert.notStrictEqual(canonical, legacy);
      assert.strictEqual(yield* open("canonical"), canonical);
      assert.deepStrictEqual(choices, ["legacy", "canonical"]);
      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60000,
          capabilities: ExclusiveCapabilities,
          beforeOpen: () =>
            Effect.flatMap(AgentMcpServers.CurrentRegistration, (registration) =>
              Effect.sync(() => {
                choices.push(registration);
              }),
            ),
        }),
      ),
    );
  }),
);

it.effect("registration transitions preserve pending native work", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("registration-pending-work");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const legacy = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        agentMcpRegistration: "legacy",
      });
      const error = yield* manager
        .open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          agentMcpRegistration: "canonical",
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderSessionOpenError");
      assert.equal((yield* Ref.get(state)).closeCount, 0);
      assert.strictEqual(Option.getOrUndefined(yield* manager.get(providerSessionId)), legacy);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60000,
          capabilities: ExclusiveCapabilities,
          hasPendingBackgroundWork: Effect.succeed(true),
        }),
      ),
    );
  }),
);
