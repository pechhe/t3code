import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { idleCompactionWindow, type IdleCompactionRecords } from "./IdleCompaction.ts";
import {
  PI_AFTER_CACHE_GRACE_MS,
  PI_ANTIGRAVITY_IDLE_MS,
  PI_IDLE_COMPACTION_MIN_TOKENS,
  PI_NO_CACHE_IDLE_MS,
} from "./PiIdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("pi-idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("pi");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-subscription-hfpetch/claude-opus-5-5" };

function piRecords(
  usage: {
    readonly usedTokens?: number;
    readonly cacheExpiresInMs?: number;
    readonly model?: string;
  } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  const selection = { instanceId, model: usage.model ?? modelSelection.model };
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Pi idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: selection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("pi"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? PI_IDLE_COMPACTION_MIN_TOKENS,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

function toProjection(base: ReturnType<typeof piRecords>): OrchestrationV2ThreadProjection {
  return {
    ...base,
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    visibleTurnItems: [],
    updatedAt: at(),
  };
}

describe("Pi idle compaction window", () => {
  it("schedules Pi compaction after prompt cache expiry rather than before", () => {
    const window = idleCompactionWindow(piRecords({ cacheExpiresInMs: 60 * MINUTE_MS }), NOW_MS);
    expect(window).toEqual({
      runId,
      startMs: NOW_MS + 60 * MINUTE_MS + PI_AFTER_CACHE_GRACE_MS,
      endMs: Number.POSITIVE_INFINITY,
    });
    // Still eligible once the cache has already expired.
    const afterExpiry = idleCompactionWindow(
      piRecords({ cacheExpiresInMs: 60 * MINUTE_MS }),
      NOW_MS + 65 * MINUTE_MS,
    );
    expect(afterExpiry?.runId).toBe(runId);
  });

  it("falls back to 15m idle for Pi Antigravity models and 30m for other no-cache models (codex)", () => {
    const agyWindow = idleCompactionWindow(
      piRecords({ model: "antigravity/gemini-4-neon" }),
      NOW_MS,
    );
    expect(agyWindow).toEqual({
      runId,
      startMs: NOW_MS + PI_ANTIGRAVITY_IDLE_MS,
      endMs: Number.POSITIVE_INFINITY,
    });
    const codexWindow = idleCompactionWindow(
      piRecords({ model: "openai-codex/gpt-6.2-sol" }),
      NOW_MS,
    );
    expect(codexWindow).toEqual({
      runId,
      startMs: NOW_MS + PI_NO_CACHE_IDLE_MS,
      endMs: Number.POSITIVE_INFINITY,
    });
  });

  it("enforces Pi's 80K token floor and skips settled or already-compacted threads", () => {
    expect(
      idleCompactionWindow(
        piRecords({
          usedTokens: PI_IDLE_COMPACTION_MIN_TOKENS - 1,
          cacheExpiresInMs: 60 * MINUTE_MS,
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      idleCompactionWindow(
        piRecords({ usedTokens: PI_IDLE_COMPACTION_MIN_TOKENS, cacheExpiresInMs: 60 * MINUTE_MS }),
        NOW_MS,
      ),
    ).not.toBeNull();
    const settled = piRecords({ cacheExpiresInMs: 60 * MINUTE_MS });
    settled.thread = { ...settled.thread, settledAt: at() };
    expect(idleCompactionWindow(settled, NOW_MS)).toBeNull();
    const compacted = piRecords({ cacheExpiresInMs: 60 * MINUTE_MS });
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
  });
});

describe("IdleCompactionService for Pi", () => {
  it.effect(
    "waits until after cache expiry before dispatching /compact on a Pi Claude thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const data = toProjection(piRecords({ cacheExpiresInMs: 60 * MINUTE_MS }));
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("pi-idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            findSettled: () => Effect.succeed(null),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getMessagesById: () => Effect.succeed(new Map()),
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "beforeCacheExpires",
              providerInstances: {
                pi: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: true,
                  config: { idleCompaction: "default" },
                },
              },
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          // At 58m and 60m (before expiry + grace), it must not compact yet.
          yield* TestClock.adjust(Duration.minutes(60));
          expect(dispatches).toBe(0);
          // At 60m30s (after expiry + grace), it dispatches once.
          yield* TestClock.adjust(Duration.millis(PI_AFTER_CACHE_GRACE_MS));
          yield* Deferred.await(done);
          expect(dispatches).toBe(1);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      }),
  );

  it.effect(
    "compacts an idle Pi Antigravity thread after 15 minutes when no cache lifetime is reported",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const data = toProjection(piRecords({ model: "antigravity/gemini-4-neon" }));
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("pi-agy-idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            findSettled: () => Effect.succeed(null),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getMessagesById: () => Effect.succeed(new Map()),
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "beforeCacheExpires",
              providerInstances: {
                pi: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: true,
                  config: { idleCompaction: "default" },
                },
              },
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* TestClock.adjust(Duration.minutes(14));
          expect(dispatches).toBe(0);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* Deferred.await(done);
          expect(dispatches).toBe(1);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      }),
  );

  it.effect(
    "compacts a thread on a renamed provider instance when global idle compaction is off and the target instance sets beforeCacheExpires",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const oldInstanceId = ProviderInstanceId.make("pi-old");
        const newInstanceId = ProviderInstanceId.make("pi-new");
        const base = toProjection(piRecords({ model: "antigravity/gemini-4-neon" }));
        const data: typeof base = {
          ...base,
          thread: { ...base.thread, providerInstanceId: oldInstanceId },
          runs: base.runs.map((run) => ({ ...run, providerInstanceId: oldInstanceId })),
          providerThreads: base.providerThreads.map((pt) => ({
            ...pt,
            providerInstanceId: oldInstanceId,
          })),
        };
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("pi-renamed-idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            findSettled: () => Effect.succeed(null),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getMessagesById: () => Effect.succeed(new Map()),
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "off",
              providerInstanceAliases: {
                [oldInstanceId]: newInstanceId,
              },
              providerInstances: {
                [newInstanceId]: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: true,
                  config: { idleCompaction: "beforeCacheExpires" },
                },
              },
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* TestClock.adjust(Duration.minutes(14));
          expect(dispatches).toBe(0);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* Deferred.await(done);
          expect(dispatches).toBe(1);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      }),
  );
});
