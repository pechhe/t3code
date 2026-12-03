import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ProcessGroupLedger from "@t3tools/provider-core/server/ProcessGroupLedger";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePiRpcConnection } from "./rpc.ts";
import {
  PI_STDERR_TAIL_MAX_CHARS,
  appendPiStderrTail,
  sanitizePiStderrTail,
} from "./stderrTail.ts";

function makeStubHandle(options: {
  readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly stderr: Stream.Stream<Uint8Array>;
}): ChildProcessSpawner.ChildProcessHandle {
  return {
    pid: ChildProcessSpawner.ProcessId(4242),
    exitCode: options.exitCode,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: {
      [Symbol.for("effect/Sink")]: true,
    } as unknown as ChildProcessSpawner.ChildProcessHandle["stdin"],
    stdout: Stream.empty,
    stderr: options.stderr,
    all: Stream.empty,
    getInputFd: () => {
      throw new Error("unused");
    },
    getOutputFd: () => {
      throw new Error("unused");
    },
  } as unknown as ChildProcessSpawner.ChildProcessHandle;
}

describe("Pi stderr tail helpers", () => {
  it("bounds accumulated stderr to the trailing 4 KB", () => {
    const first = "a".repeat(PI_STDERR_TAIL_MAX_CHARS - 10);
    const tail = appendPiStderrTail(first, "b".repeat(50));
    assert.equal(tail.length, PI_STDERR_TAIL_MAX_CHARS);
    assert.isTrue(tail.endsWith("b".repeat(50)));
  });

  it("strips ANSI codes, replaces home paths, and redacts credentials", () => {
    const raw = [
      "\u001b[31mError:\u001b[0m /home/tester/app failed",
      "API_KEY=super-secret-value",
      "Authorization: Bearer tok_abc123.xyz",
      "x-api-key: key_987",
      "token=sk-proj-1234567890abcdef",
      "https://example.test/pair#secret-code",
      "https://example.test/cb?access_token=abc123&ok=1",
    ].join("\n");
    const sanitized = sanitizePiStderrTail(raw, { HOME: "/home/tester" }, "/home/tester");
    assert.isTrue(sanitized.includes("Error: ~/app failed"));
    assert.isTrue(sanitized.includes("API_KEY=[redacted]"));
    assert.isTrue(sanitized.includes("Bearer [redacted]"));
    assert.isTrue(sanitized.includes("x-api-key: [redacted]"));
    assert.isTrue(sanitized.includes("[pairing-url]"));
    assert.isTrue(sanitized.includes("access_token=[redacted]&ok=1"));
    assert.isFalse(sanitized.includes("super-secret-value"));
    assert.isFalse(sanitized.includes("tok_abc123"));
    assert.isFalse(sanitized.includes("key_987"));
    assert.isFalse(sanitized.includes("sk-proj-1234567890abcdef"));
    assert.isFalse(sanitized.includes("secret-code"));
    assert.isFalse(sanitized.includes("abc123"));
  });
});

describe("PiRpc stderr tail logging on stdout close", () => {
  it.effect("logs a sanitized stderr tail warning without leaking secrets into PiRpcError", () => {
    const warnings: Array<unknown> = [];
    const captureLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warnings.push(message);
      }
    });
    return Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeStubHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            stderr: Stream.fromIterable([
              new TextEncoder().encode(
                "wasm panic in photon_rs\nAPI_KEY=super-secret\nBearer topsecret123\n",
              ),
            ]),
          }),
        ),
      );

      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ProcessGroupLedger.ProcessGroupLedger, {
          track: () => Effect.succeed(Effect.void),
        }),
      );

      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.detail, "pi process exited with code 1");
      assert.isFalse(error.message.includes("super-secret"));

      const rendered = warnings.map((entry) => JSON.stringify(entry)).join("\n");
      assert.isTrue(rendered.includes("Pi process stdout closed with stderr."));
      assert.isTrue(rendered.includes("wasm panic in photon_rs"));
      assert.isTrue(rendered.includes("API_KEY=[redacted]"));
      assert.isTrue(rendered.includes("Bearer [redacted]"));
      assert.isFalse(rendered.includes("super-secret"));
      assert.isFalse(rendered.includes("topsecret123"));
    }).pipe(
      Effect.provide(Logger.layer([captureLogger])),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("does not emit a stderr warning when stdout closes with empty stderr", () => {
    const warnings: Array<unknown> = [];
    const captureLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warnings.push(message);
      }
    });
    return Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeStubHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            stderr: Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(ProcessGroupLedger.ProcessGroupLedger, {
          track: () => Effect.succeed(Effect.void),
        }),
      );
      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error.detail, "pi process exited with code 1");
      const rendered = warnings.map((entry) => JSON.stringify(entry)).join("\n");
      assert.isFalse(rendered.includes("Pi process stdout closed with stderr."));
    }).pipe(
      Effect.provide(Logger.layer([captureLogger])),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });
});
