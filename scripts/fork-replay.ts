#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PreparedMerge } from "./fork-reconcile.ts";

class ReplayError extends Schema.TaggedError<ReplayError, { readonly brand: unique symbol }>()(
  "ReplayError",
  {
    message: Schema.String,
  },
) {}
const fail = (message: string) => Effect.fail(new ReplayError({ message }));

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const manifest = "fork/removed-upstream-paths.json";
const modules = [
  "fork-reconcile.ts",
  "fork-upstream-receipt.ts",
  "lib/fork-removed-paths.ts",
  "lib/fork-lockfile-audit.ts",
];

function commands(root: string, scratch: string) {
  const env = {
    HOME: scratch,
    TMPDIR: scratch,
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Replay",
    GIT_AUTHOR_EMAIL: "offline@example.invalid",
    GIT_COMMITTER_NAME: "Replay",
    GIT_COMMITTER_EMAIL: "offline@example.invalid",
  };

  const run = Effect.fn("Replay.run")(function* (
    command: string,
    args: string[],
    input?: string,
    merge = false,
    cwd = root,
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd,
        env,
        extendEnv: false,
        stdin: input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input)),
      }),
    );
    const [out, err, status] = yield* Effect.all(
      [Stream.runCollect(child.stdout), Stream.runCollect(child.stderr), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (status !== 0 && !(merge && status === 1))
      return yield* fail(`${command} ${args[0]} failed: ${Buffer.concat(err)}`);
    const output = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(out)),
      catch: () => new ReplayError({ message: "Invalid UTF-8 in command output" }),
    });
    return { status, output };
  }, Effect.scoped);
  const git = (...args: string[]) => run("git", args).pipe(Effect.map((r) => r.output));
  return { run, git };
}
type Git = ReturnType<typeof commands>["git"];
const records = (output: string) => output.split("\0").filter(Boolean);

const unmerged = Effect.fn("Replay.unmerged")(function* (git: Git) {
  const stages = new Map<string, string[]>();
  for (const entry of records(yield* git("ls-files", "-u", "-z"))) {
    const file = entry.slice(entry.indexOf("\t") + 1);
    stages.set(file, [...(stages.get(file) ?? []), entry.slice(0, 6)]);
  }
  const paths = [...stages.keys()].sort();
  const diff = records(yield* git("diff", "--name-only", "--diff-filter=U", "-z")).sort();
  if (paths.length !== diff.length || paths.some((file, i) => file !== diff[i]))
    return yield* fail("Unmerged index and diff disagree");
  return { paths, stages };
});

function verifyRemovals(text: string, index: string) {
  // Git materializes links as inert text. Still reject traversal through one, rather than
  // measuring a drop that would be unsafe (or silently skipped) on a normal checkout.
  const links = new Set<string>();
  for (const entry of records(index)) {
    if (entry.startsWith("120000 ")) links.add(entry.slice(entry.indexOf("\t") + 1).toLowerCase());
  }
  function validate(pattern: unknown) {
    if (typeof pattern !== "string" || /[\\:\0]/.test(pattern))
      throw new Error("Unsafe removal pattern");
    let prefix = "";
    for (const part of pattern.toLowerCase().split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!part || part === "." || part === ".." || part === ".git" || links.has(prefix))
        throw new Error(`Unsafe removal path: ${pattern}`);
    }
  }
  validate(manifest);
  const data = JSON.parse(text) as {
    paths: unknown[];
  };
  if (!Array.isArray(data.paths)) throw new Error("Invalid removal manifest");
  data.paths.forEach(validate);
}

const count = Effect.fn("Replay.count")(function* (root: string, file: string, modes: string[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (modes.some((mode) => !mode.startsWith("100"))) return { file, reason: "non-regular stage" };
  const location = path.join(root, file);
  if (!(yield* fs.exists(location)) || (yield* fs.lstat(location)).type !== "File")
    return { file, reason: "no regular worktree file" };
  const bytes = yield* fs.readFile(location);
  if (bytes.includes(0)) return { file, reason: "binary" };
  return countBlocks(file, bytes);
});
function countBlocks(file: string, bytes: Uint8Array) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { file, reason: "non-UTF8" };
  }
  let hunks = 0;
  let state = 0;
  for (const line of text.split(/\r?\n/)) {
    const token = /^(<{7,}|={7,}|>{7,})(?: .*)?$/.exec(line)?.[1];
    if (!token) continue;
    if (token.length !== 7 || token[0] !== "<=>"[state])
      return { file, reason: "ambiguous markers" };
    state = (state + 1) % 3;
    if (!state) hunks++;
  }
  return state || !hunks ? { file, reason: "no complete markers" } : { file, hunks };
}

export const replay = Effect.fn("Replay.measure")(function* (
  objects: string,
  fork: string,
  upstream: string,
  trust: string,
  expectedBase?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: `fork-replay-${process.pid}-scratch-`,
  });
  const root = path.join(scratch, "work");
  yield* fs.makeDirectory(root);
  const { run, git } = commands(root, scratch);
  yield* git("init", "--quiet", "--template=", ".");
  yield* fs.writeFileString(path.join(root, ".git/objects/info/alternates"), objects + "\n");
  for (const [key, value] of Object.entries({
    "core.hooksPath": "/dev/null",
    "core.symlinks": "false",
    "rerere.enabled": "false",
    "gc.auto": "0",
  }))
    yield* git("config", key, value);
  for (const id of [fork, upstream, trust]) {
    if (!/^[a-f0-9]{40}$/.test(id) || (yield* git("cat-file", "-t", id)).trim() !== "commit")
      return yield* fail(`Expected full commit: ${id}`);
  }
  const base = (yield* git("merge-base", "--all", fork, upstream)).trim();
  if (
    base.length !== 40 ||
    base === upstream ||
    base === fork ||
    (expectedBase && expectedBase !== base)
  )
    return yield* fail(`Incomparable merge base: ${base}`);
  // Some preparation probes intentionally tolerate absent paths. An absent object must
  // never masquerade as one of those skips, even on the unselected side of a conflict.
  for (const id of [base, fork, upstream]) {
    const ids = (yield* git("ls-tree", "-r", "--format=%(objecttype) %(objectname)", id))
      .split("\n")
      .filter((row) => row.startsWith("blob "))
      .map((row) => row.slice(5));
    if (
      (yield* run("git", ["cat-file", "--batch-check=%(objecttype)"], ids.join("\n") + "\n")).output
        .trim()
        .split("\n")
        .some((kind) => kind !== "blob")
    )
      return yield* fail(`Missing blob in ${id}`);
  }
  const tools = path.join(scratch, "tools");
  yield* fs.makeDirectory(path.join(tools, "lib"), { recursive: true });
  yield* fs.writeFileString(path.join(tools, "package.json"), '{"type":"module"}');
  for (const file of modules) {
    if (yield* git("ls-tree", trust, "--", `scripts/${file}`))
      yield* fs.writeFileString(
        path.join(tools, file),
        yield* git("cat-file", "blob", `${trust}:scripts/${file}`),
      );
  }
  yield* git("checkout", "-q", "--detach", fork);
  const merge = yield* run("git", ["merge", "--no-commit", "--no-ff", upstream], undefined, true);
  const raw = (yield* unmerged(git)).paths;
  if (
    merge.status !== Number(raw.length > 0) ||
    (yield* git("rev-parse", "MERGE_HEAD")).trim() !== upstream
  )
    return yield* fail("Merge failed");
  const text = yield* fs.readFileString(path.join(root, manifest));
  const index = yield* git("ls-files", "-s", "-z");
  yield* Effect.try({
    try: () => verifyRemovals(text, index),
    catch: (e) => new ReplayError({ message: String(e) }),
  });
  const code = `import {prepareMerge} from './fork-reconcile.ts'; process.stdout.write(JSON.stringify(prepareMerge(process.argv[1])));`;
  const json = (yield* run(
    process.execPath,
    ["--input-type=module", "-e", code, root],
    undefined,
    false,
    tools,
  )).output;
  const prepared = (yield* decodeJson(json)) as PreparedMerge;
  if (prepared.upstream !== upstream) return yield* fail("Preparation skipped");
  const remaining = yield* unmerged(git);
  const settled = raw.filter((file) => !remaining.stages.has(file));
  const files = yield* Effect.forEach(remaining.paths, (file) =>
    count(root, file, remaining.stages.get(file)!),
  );
  return {
    fork,
    upstream,
    base,
    trust,
    git: (yield* git("--version")).trim(),
    node: process.version,
    raw,
    settled,
    remaining: files,
    totals: {
      raw: raw.length,
      settled: settled.length,
      remaining: files.length,
      hunks: files.reduce((sum, f) => sum + (f.hunks ?? 0), 0),
      uncountable: files.filter((f) => f.reason).length,
    },
    prepared,
  };
}, Effect.scoped);

const commit = (name: string) =>
  Flag.String(name).pipe(Flag.withSchema(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))));
const command = Command.make(
  "fork-replay",
  {
    objects: Flag.String("objects"),
    fork: commit("fork"),
    upstream: commit("upstream"),
    trust: commit("trust"),
    after: commit("after").pipe(Flag.optional),
    trustAfter: commit("trust-after").pipe(Flag.optional),
  },
  Effect.fn("Replay.compare")(function* ({
    objects,
    fork,
    upstream,
    trust,
    after: second,
    trustAfter: next,
  }) {
    const fs = yield* FileSystem.FileSystem;
    const after = Option.getOrUndefined(second);
    const trustAfter = Option.getOrUndefined(next);
    if (!objects || trust === upstream || trustAfter === upstream)
      return yield* fail(
        "Specify the local object store and trusted Peach tools, not incoming code",
      );
    if (after && (trust !== fork || trustAfter !== after || fork === after))
      return yield* fail("Structural comparison requires each distinct fork's own trusted tools");
    const store = yield* fs.realPath(objects);
    if (/[\n\r]/.test(store)) return yield* fail("Unsafe object directory");
    const before = yield* replay(store, fork, upstream, trust);
    const candidate = trustAfter
      ? yield* replay(store, after ?? fork, upstream, trustAfter, before.base)
      : undefined;

    yield* Console.log(
      yield* encodeJson({
        comparison: after ? "structural" : candidate ? "automation" : "single",
        before,
        candidate,
      }),
    );
  }),
);
if (import.meta.main)
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.tapError((error) => Console.error(String(error))),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
