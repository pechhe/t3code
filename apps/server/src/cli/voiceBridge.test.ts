// @effect-diagnostics nodeBuiltinImport:off - The test names a saved login the way the retired agent CLI did.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command } from "effect/cli";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { voiceBridgeCommand } from "./voiceBridge.ts";

const endpoint = "https://t3.example/mcp";

it.effect("signs out a login the agent CLI saved, as a subcommand without the bridge's flags", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-bridge-cli-" });
      const name = `agent-client-${NodeCrypto.createHash("sha256").update(endpoint).digest("hex")}`;
      const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
        Effect.provide(ServerSecretStore.layerAtDirectory(directory)),
      );
      yield* secrets.set(name, new TextEncoder().encode("{}"));

      yield* Command.runWith(voiceBridgeCommand, { version: "0.0.0" })([
        "logout",
        "--endpoint",
        endpoint,
        "--credentials-dir",
        directory,
      ]);

      expect(Option.isNone(yield* secrets.get(name))).toBe(true);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer))),
);
