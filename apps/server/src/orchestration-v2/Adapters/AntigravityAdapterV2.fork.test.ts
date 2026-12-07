// Fork cases for AntigravityAdapterV2 live here; upstream's own cases stay in AntigravityAdapterV2.test.ts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
);

describe("AntigravityAdapterV2 auto-compaction", () => {
  it.effect(
    "passes AGY_CLI_AUTO_COMPACT_OVERRIDE from runtimePolicy.compactAt or autoCompactWindow and reports autoCompactThreshold on contextUsage",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-compact-" });
        const observedOverrides: Array<string | undefined> = [];

        const runCase = (options: {
          readonly autoCompactWindow?: string;
          readonly compactAt?: number;
          readonly used: number;
          readonly size: number;
        }) =>
          Effect.gen(function* () {
            let sessionUpdateHandler:
              | ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>)
              | undefined;
            const instanceId = ProviderInstanceId.make("antigravity-compact-test");
            const adapter = yield* makeAntigravityAdapterV2({
              instanceId,
              selfInvocation: yield* resolveSelfInvocation(),
              autoCompactWindow: options.autoCompactWindow,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.undefined,
              makeRuntime: (input) => {
                observedOverrides.push(input.processEnvironment?.["AGY_CLI_AUTO_COMPACT_OVERRIDE"]);
                return makeAntigravityAcpRuntime({
                  ...input,
                  childProcessSpawner,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    cwd: input.cwd,
                    env: { T3_ACP_ANTIGRAVITY: "1" },
                  },
                }).pipe(
                  Effect.map((runtime): AcpSessionRuntime.AcpSessionRuntime["Service"] => ({
                    ...runtime,
                    handleSessionUpdate: (handler) => {
                      sessionUpdateHandler = (notification) =>
                        handler(notification).pipe(Effect.ignore);
                      return runtime.handleSessionUpdate(handler);
                    },
                  })),
                  Effect.provideService(SecureRandom.SecureRandom, crypto),
                );
              },
            });
            const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: workspace,
              ...(options.compactAt === undefined ? {} : { compactAt: options.compactAt }),
            });
            const threadId = ThreadId.make("thread-ag-compact");
            const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
            const runtime = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("session-ag-compact"),
              modelSelection,
              runtimePolicy: policy,
            });
            const thread = yield* runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy: policy,
            });
            const sessionId = thread.nativeThreadRef?.nativeId;
            assert.isString(sessionId);
            assert.isDefined(sessionUpdateHandler);
            yield* sessionUpdateHandler!({
              sessionId: sessionId!,
              update: {
                sessionUpdate: "usage_update",
                used: options.used,
                size: options.size,
              },
            });
            const usageEvent = yield* runtime.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider_thread.updated" &&
                  event.providerThread.contextUsage?.usedTokens === options.used,
              ),
              Stream.runHead,
            );
            assert.isTrue(Option.isSome(usageEvent));
            return Option.isSome(usageEvent) && usageEvent.value.type === "provider_thread.updated"
              ? usageEvent.value.providerThread.contextUsage
              : null;
          }).pipe(Effect.scoped);

        // 1. Instance autoCompactWindow applies when thread/model compactAt is unset.
        const fromInstance = yield* runCase({
          autoCompactWindow: "220000",
          used: 50_000,
          size: 1_048_576,
        });
        assert.equal(fromInstance?.autoCompactThreshold, 220_000);

        // 2. Thread/model compactAt overrides instance autoCompactWindow and clamps to maxTokens.
        const fromPolicy = yield* runCase({
          autoCompactWindow: "220000",
          compactAt: 350_000,
          used: 60_000,
          size: 300_000,
        });
        assert.equal(fromPolicy?.autoCompactThreshold, 300_000);

        // 3. Unset or malformed autoCompactWindow passes no override and leaves autoCompactThreshold undefined.
        const unset = yield* runCase({
          used: 70_000,
          size: 1_048_576,
        });
        assert.isUndefined(unset?.autoCompactThreshold);

        const malformed = yield* runCase({
          autoCompactWindow: "220abc",
          used: 75_000,
          size: 1_048_576,
        });
        assert.isUndefined(malformed?.autoCompactThreshold);

        assert.deepEqual(observedOverrides, ["220000", "350000", undefined, undefined]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
