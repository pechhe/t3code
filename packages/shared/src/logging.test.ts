// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeAsyncRotatingFileSink } from "./logging.ts";

const tempDirectories: string[] = [];

const makeTempDirectory = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-logging-"));
  tempDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

effectIt.layer(NodeServices.layer)("rotating file sinks", (it) => {
  it.effect("serializes concurrent appends across rotation and resumes an existing file", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "async.log");
      NodeFS.writeFileSync(`${filePath}.50`, "obsolete");
      const lines = Array.from(
        { length: 100 },
        (_, index) => `${index.toString().padStart(3, "0")}\n`,
      );
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* Effect.forEach(lines, (line) => sink.write(line), {
        concurrency: "unbounded",
        discard: true,
      });
      const resumed = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* resumed.write("100\n");
      expect(NodeFS.existsSync(`${filePath}.50`)).toBe(false);
      const backups = NodeFS.readdirSync(directory)
        .filter((name) => name.startsWith("async.log."))
        .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)));
      const contents = [...backups, "async.log"].map((name) =>
        NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      );
      expect(contents.every((chunk) => Buffer.byteLength(chunk) <= 32)).toBe(true);
      expect(contents.join("")).toBe(lines.join("") + "100\n");
    }),
  );

  it.effect("gzips rotated files and ages out plain backups left from before", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "trace.ndjson");
      NodeFS.writeFileSync(`${filePath}.2`, "older\n");
      NodeFS.writeFileSync(`${filePath}.1`, "old\n");
      const readBackups = () =>
        NodeFS.readdirSync(directory)
          .filter((name) => name !== "trace.ndjson")
          .sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]))
          .map((name) => {
            const bytes = NodeFS.readFileSync(NodePath.join(directory, name));
            return name.endsWith(".gz") ? NodeZlib.gunzipSync(bytes).toString() : bytes.toString();
          });
      const sink = yield* makeAsyncRotatingFileSink({
        filePath,
        maxBytes: 16,
        maxFiles: 50,
        compressRotated: true,
      });
      const lines = Array.from({ length: 40 }, (_, index) => `${index}\n`);
      yield* Effect.forEach(lines, (line) => sink.write(line), { discard: true });

      expect([...readBackups(), NodeFS.readFileSync(filePath, "utf8")].join("")).toBe(
        ["older\n", "old\n", ...lines].join(""),
      );

      const small = yield* makeAsyncRotatingFileSink({
        filePath,
        maxBytes: 16,
        maxFiles: 3,
        compressRotated: true,
      });
      yield* Effect.forEach(lines, (line) => small.write(line), { discard: true });
      expect(
        NodeFS.readdirSync(directory)
          .filter((name) => name !== "trace.ndjson")
          .sort(),
      ).toEqual(["trace.ndjson.1.gz", "trace.ndjson.2.gz", "trace.ndjson.3.gz"]);
    }),
  );

  it.effect("touches only the backups that exist when rotating with many slots", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "trace.ndjson");
      const fs = yield* FileSystem.FileSystem;
      let fileOperations = 0;
      const counted =
        <A extends ReadonlyArray<unknown>, R>(operation: (...args: A) => R) =>
        (...args: A) => {
          fileOperations++;
          return operation(...args);
        };
      const sink = yield* makeAsyncRotatingFileSink({
        filePath,
        maxBytes: 4,
        maxFiles: 360,
        compressRotated: true,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: counted(fs.exists),
          rename: counted(fs.rename),
          remove: counted(fs.remove),
        }),
      );
      const lines = ["aaa\n", "bbb\n", "ccc\n", "ddd\n"];
      yield* Effect.forEach(lines, (line) => sink.write(line), { discard: true });

      expect(NodeFS.readdirSync(directory).sort()).toEqual([
        "trace.ndjson",
        "trace.ndjson.1.gz",
        "trace.ndjson.2.gz",
        "trace.ndjson.3.gz",
      ]);
      // Three rotations shift 0, 1 and 2 backups; probing every slot would take hundreds.
      expect(fileOperations).toBeLessThan(20);
    }),
  );
});
