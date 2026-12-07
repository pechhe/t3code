import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as PiVccHybrid from "./PiVccHybridService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const makeLayer = (instances: Readonly<Record<string, { readonly agentDir?: string }>>) =>
  PiVccHybrid.layer.pipe(
    Layer.provide(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: (instanceId) => {
          const entry = instances[instanceId];
          if (entry === undefined) return Effect.undefined;
          return Effect.succeed(
            (entry.agentDir !== undefined
              ? {
                  piCredentials: {
                    binaryPath: "pi",
                    environment: { PI_CODING_AGENT_DIR: entry.agentDir },
                  },
                }
              : {}) as never,
          );
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

describe("PiVccHybridService", () => {
  it.effect("reads and updates Hybrid VCC settings for a Pi instance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const agentDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        `${agentDir}/settings.json`,
        JSON.stringify({
          packages: ["/home/u/.agents/pi/vcc-hybrid"],
          vccHybrid: { model: "openai-codex/gpt-6-luna", thinking: "low" },
        }),
      );

      const pi = ProviderInstanceId.make("pi");
      const claude = ProviderInstanceId.make("claude");
      const missing = ProviderInstanceId.make("missing");

      const service = yield* PiVccHybrid.PiVccHybridService.pipe(
        Effect.provide(makeLayer({ [pi]: { agentDir }, [claude]: {} })),
      );

      expect(yield* service.get({ instanceId: pi })).toEqual({
        instanceId: pi,
        installed: true,
        model: "openai-codex/gpt-6-luna",
        thinking: "low",
        recallRerank: true,
      });

      expect(
        yield* service.update({
          instanceId: pi,
          model: "antigravity/gemini-4-neon",
          thinking: "high",
          recallRerank: false,
        }),
      ).toEqual({
        instanceId: pi,
        installed: true,
        model: "antigravity/gemini-4-neon",
        thinking: "high",
        recallRerank: false,
      });

      const nonPiError = yield* Effect.flip(service.get({ instanceId: claude }));
      expect(nonPiError._tag).toBe("PiVccHybridError");
      expect(nonPiError.detail).toContain("not Pi");

      const missingError = yield* Effect.flip(service.get({ instanceId: missing }));
      expect(missingError._tag).toBe("PiVccHybridError");
      expect(missingError.detail).toContain("no longer available");

      yield* fs.writeFileString(`${agentDir}/settings.json`, "{not valid json");
      const fileError = yield* Effect.flip(service.update({ instanceId: pi, thinking: "medium" }));
      expect(fileError._tag).toBe("PiVccHybridError");
      expect(fileError.detail).toContain("valid JSON");
      expect(yield* fs.readFileString(`${agentDir}/settings.json`)).toBe("{not valid json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
