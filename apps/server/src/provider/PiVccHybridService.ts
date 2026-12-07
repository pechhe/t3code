/**
 * Settings → Providers Hybrid VCC service (fork/differences.md `pi-vcc-hybrid-settings`).
 * Resolves a Pi instance's agent directory and delegates reads/writes to `@t3tools/provider-pi/server/vccHybrid`.
 */
import {
  PiVccHybridError,
  type PiVccHybridGetInput,
  type PiVccHybridState,
  type PiVccHybridUpdateInput,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  piAgentDirectory,
  readPiVccHybridSettings,
  updatePiVccHybridSettings,
} from "@t3tools/provider-pi/server/vccHybrid";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

export class PiVccHybridService extends Context.Service<
  PiVccHybridService,
  {
    readonly get: (input: PiVccHybridGetInput) => Effect.Effect<PiVccHybridState, PiVccHybridError>;
    readonly update: (
      input: PiVccHybridUpdateInput,
    ) => Effect.Effect<PiVccHybridState, PiVccHybridError>;
  }
>()("t3/provider/PiVccHybridService") {}

const isPiVccHybridError = Schema.is(PiVccHybridError);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const makePiVccHybridService = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const fileSystem = yield* FileSystem.FileSystem;

  const fail = (instanceId: ProviderInstanceId, operation: string) => (detail: string) =>
    new PiVccHybridError({ instanceId, operation, detail });

  const resolveAgentDir = Effect.fn("PiVccHybrid.resolveAgentDir")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const credentials = instance?.piCredentials;
    const agentDir = credentials === undefined ? null : piAgentDirectory(credentials.environment);
    if (credentials === undefined || agentDir === null) {
      return yield* fail(
        instanceId,
        operation,
      )(
        instance === undefined
          ? "This Pi instance is no longer available."
          : "This provider is not Pi.",
      );
    }
    return agentDir;
  });

  const withSafeErrors =
    (instanceId: ProviderInstanceId, operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((error) =>
          isPiVccHybridError(error)
            ? error
            : new PiVccHybridError({
                instanceId,
                operation,
                detail:
                  isRecord(error) &&
                  error["_tag"] === "PiVccHybridFileError" &&
                  typeof error["detail"] === "string"
                    ? error["detail"]
                    : "T3 could not update Pi's Hybrid VCC settings.",
                cause: error,
              }),
        ),
      );

  const get = Effect.fn("PiVccHybrid.get")(function* (input: PiVccHybridGetInput) {
    const agentDir = yield* resolveAgentDir(input.instanceId, "get");
    const settings = yield* readPiVccHybridSettings(agentDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      withSafeErrors(input.instanceId, "get"),
    );
    return {
      instanceId: input.instanceId,
      ...settings,
    } satisfies PiVccHybridState;
  });

  const update = Effect.fn("PiVccHybrid.update")(function* (input: PiVccHybridUpdateInput) {
    const agentDir = yield* resolveAgentDir(input.instanceId, "update");
    const settings = yield* updatePiVccHybridSettings(agentDir, {
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
      ...(input.recallRerank !== undefined ? { recallRerank: input.recallRerank } : {}),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      withSafeErrors(input.instanceId, "update"),
    );
    return {
      instanceId: input.instanceId,
      ...settings,
    } satisfies PiVccHybridState;
  });

  return PiVccHybridService.of({
    get,
    update,
  });
});

export const layer = Layer.effect(PiVccHybridService, makePiVccHybridService);
