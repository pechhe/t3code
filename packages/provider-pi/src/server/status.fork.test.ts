// Fork-only cases for Pi-Bolt's google-ai-ultra catalog: see the
// pi-bolt-google-ai-ultra-catalog entry in fork/differences.md. The RPC
// harness below is copied from status.test.ts (importing it would run the
// upstream tests twice); keep the two in step when the harness changes.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkPiProviderStatus } from "./status.ts";

const encoder = new TextEncoder();
const decodeRpcRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, type: Schema.String })),
);
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function processHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_001),
    exitCode: Effect.as(Effect.void, ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: Effect.as(Effect.void, {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: bytes(input.stdout),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const piRpcProcess = (
  inventory: unknown,
  onModelRequest: Effect.Effect<void> = Effect.void,
  state: unknown = {},
) =>
  Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let stdinBuffer = "";
    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        stdinBuffer += new TextDecoder().decode(chunk);
        while (true) {
          const newline = stdinBuffer.indexOf("\n");
          if (newline === -1) return;
          const line = stdinBuffer.slice(0, newline);
          stdinBuffer = stdinBuffer.slice(newline + 1);
          if (line.length === 0) continue;
          const request = decodeRpcRequest(line);
          if (request.type === "get_available_models") {
            yield* onModelRequest;
            if (inventory === null) continue;
          }
          const data =
            request.type === "get_available_models"
              ? inventory
              : request.type === "get_commands"
                ? { commands: [] }
                : request.type === "get_state"
                  ? state
                  : {};
          yield* Queue.offer(
            stdout,
            encoder.encode(
              `${encodeJsonLine({ type: "response", id: request.id, command: request.type, success: true, data })}\n`,
            ),
          );
        }
      }),
    );
    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });

const piDiscoverySpawner = (
  inventory: unknown,
  options: {
    readonly version?: string;
    readonly state?: unknown;
  } = {},
) =>
  Effect.succeed(
    ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      if (args.includes("--version")) {
        return Effect.succeed(processHandle({ stdout: `pi ${options.version ?? "1.5.2"}\n` }));
      }
      return piRpcProcess(inventory, Effect.void, options.state);
    }),
  );

const settings = {
  enabled: true,
  binaryPath: "pi",
  launchArgs: "",
  customModels: [],
  autoCompactWindow: "",
} as const;

describe("Pi-Bolt google-ai-ultra catalog (fork)", () => {
  it.effect.each([
    {
      label: "Pi-Bolt without its Google AI Ultra client",
      version: "1.9.0 (Pi-Bolt 1.4.1, linux-x64, JIT off)",
      clientEnv: {},
      models: ["default", "antigravity/gemini-4-neon"],
    },
    {
      label: "Pi-Bolt with only half of its Google AI Ultra client",
      version: "1.9.0 (Pi-Bolt 1.4.1, linux-x64, JIT off)",
      clientEnv: { PI_BOLT_GOOGLE_AI_ULTRA_CLIENT_ID: "client-id" },
      models: ["default", "antigravity/gemini-4-neon"],
    },
    {
      label: "Pi-Bolt with its Google AI Ultra client",
      version: "1.9.0 (Pi-Bolt 1.4.1, linux-x64, JIT off)",
      clientEnv: {
        PI_BOLT_GOOGLE_AI_ULTRA_CLIENT_ID: "client-id",
        PI_BOLT_GOOGLE_AI_ULTRA_CLIENT_SECRET: "client-secret",
      },
      models: ["default", "google-ai-ultra/gemini-4-neon", "antigravity/gemini-4-neon"],
    },
    {
      label: "upstream Pi, whose own client Google approved",
      version: "1.9.1",
      clientEnv: {},
      models: ["default", "google-ai-ultra/gemini-4-neon", "antigravity/gemini-4-neon"],
    },
  ])("does not catalog google-ai-ultra models Pi-Bolt cannot sign in to ($label)", (row) =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(
        {
          models: [
            { provider: "google-ai-ultra", id: "gemini-4-neon" },
            { provider: "antigravity", id: "gemini-4-neon" },
          ],
        },
        { version: row.version },
      );
      const environment = { ...process.env };
      delete environment["PI_BOLT_GOOGLE_AI_ULTRA_CLIENT_ID"];
      delete environment["PI_BOLT_GOOGLE_AI_ULTRA_CLIENT_SECRET"];
      const snapshot = yield* checkPiProviderStatus(settings, {
        ...environment,
        ...row.clientEnv,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.equal(snapshot.auth.status, "authenticated");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        row.models,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
