import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const projectId = ProjectId.make("active-work-radar-project");
const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Recording session not installed"),
};
/** Records the text each provider turn receives, then leaves the turn running. */
const recordingLayer = (
  started: Deferred.Deferred<string>,
  options: { scratch?: boolean; readError?: boolean },
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "active-work-radar" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        ...adapter,
        openSession: (sessionInput) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: sessionInput.providerSessionId,
              providerSession: {
                id: sessionInput.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
                model: sessionInput.modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              ensureThread: (threadInput: { readonly threadId: ThreadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: sessionInput.providerSessionId,
                  appThreadId: threadInput.threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native:${threadInput.threadId}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }: { readonly providerThread: unknown }) =>
                Effect.succeed(providerThread),
              startTurn: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                Deferred.succeed(started, input.message.text).pipe(Effect.asVoid),
              compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                Deferred.succeed(started, input.message.text).pipe(Effect.asVoid),
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      },
    ]),
    {
      projectServiceLayer: Layer.unwrap(
        Effect.map(ServerConfig.ServerConfig, ({ baseDir }) =>
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: "Test project",
                workspaceRoot: `${baseDir}/${options.scratch ? "scratch" : "repo"}`,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
      ...(options.readError
        ? {
            wrapProjectionStore: (store) => ({
              ...store,
              listActiveThreads: () =>
                Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId: ThreadId.make("current"),
                    cause: "database unavailable",
                  }),
                ),
            }),
          }
        : {}),
    },
  );

const createThread = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: string) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId: ThreadId.make(id),
    projectId,
    title: id,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });

const radarHeading = "Other active threads in this project (advisory — nothing is locked):";
it.effect.each([
  { name: "project prompt", radar: true },
  { name: "solo", solo: true },
  { name: "child", child: true },
  { name: "scratch", scratch: true },
  { name: "slash command", text: "/review" },
  { name: "compact", text: "/compact", compact: true },
  { name: "store read error", readError: true },
])("active-work radar: $name", (scenario) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<string>();
    const prompt = scenario.text ?? "Carry on.";
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("current");
      const siblingId = ThreadId.make("Parallel sibling");
      yield* createThread(orchestrator, threadId);
      if (!scenario.solo) {
        yield* createThread(orchestrator, siblingId);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("focus-sibling"),
          threadId: siblingId,
          workFocus: "Updating the parser",
        });
      }
      if (scenario.child) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          commandId: CommandId.make("link-child"),
          events: [
            {
              id: EventId.make("link-child-event"),
              type: "thread.metadata-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...thread,
                lineage: {
                  rootThreadId: siblingId,
                  parentThreadId: siblingId,
                  relationshipToParent: "subagent",
                },
              },
            },
          ],
        });
      }
      if (scenario.compact) {
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          commandId: CommandId.make("seed-conversation"),
          events: [
            {
              id: EventId.make("seed-conversation-event"),
              type: "message.updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: MessageId.make("prior-message"),
                threadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "Earlier work",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("ask"),
        threadId,
        messageId: MessageId.make("ask"),
        text: prompt,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const text = yield* Deferred.poll(started);
      assert(text._tag === "Some", "The provider should receive the turn");
      const delivered = yield* text.value;
      assert.isTrue(delivered.endsWith(prompt));
      if (scenario.radar) {
        assert.include(delivered, radarHeading);
        assert.include(delivered, "- Parallel sibling [idle] — touching: Updating the parser");
      } else {
        assert.notInclude(delivered, radarHeading);
      }
    }).pipe(Effect.provide(recordingLayer(started, scenario)));
  }),
);

it.effect("projects a normalized focus and clears it explicitly, on settle, and on archive", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<string>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const action of ["clear", "settle", "archive"] as const) {
        const id = `focus:${action}`;
        const threadId = ThreadId.make(id);
        yield* createThread(orchestrator, id);
        assert.isNull((yield* orchestrator.getThreadShell(threadId))?.workFocus);
        assert.isNull(
          (yield* orchestrator.getShellSnapshot({ location: "active", threadIds: [threadId] }))
            .threads[0]?.workFocus,
        );
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`set:${id}`),
          threadId,
          workFocus: `  Touching\n\t  ${"x".repeat(160)}  `,
        });
        const focus = { note: `Touching ${"x".repeat(131)}`, updatedAt: now };
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.workFocus,
          focus,
        );
        assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.workFocus, focus);
        assert.deepEqual(
          (yield* orchestrator.getShellSnapshot({ location: "active", threadIds: [threadId] }))
            .threads[0]?.workFocus,
          focus,
        );
        const commandId = CommandId.make(`clear:${id}`);
        yield* orchestrator.dispatch(
          action === "clear"
            ? { type: "thread.metadata.update", commandId, threadId, workFocus: null }
            : {
                type: action === "archive" ? "thread.archive" : "thread.settle",
                commandId,
                threadId,
              },
        );
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.workFocus);
        assert.isNull((yield* orchestrator.getThreadShell(threadId))?.workFocus);
      }
    }).pipe(Effect.provide(recordingLayer(started, {})));
  }),
);
