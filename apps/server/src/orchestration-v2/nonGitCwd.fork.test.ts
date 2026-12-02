import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isDefinitelyNonGit } from "./nonGitCwd.ts";

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-nongit-" });
  const dir = (...parts: Array<string>) =>
    Effect.gen(function* () {
      const target = path.join(root, ...parts);
      yield* fs.makeDirectory(target, { recursive: true });
      return target;
    });
  return { fs, path, root, dir };
});

it.effect("a directory with no .git anywhere above it is non-git", () =>
  Effect.gen(function* () {
    const { dir } = yield* scratch;
    assert.isTrue(yield* isDefinitelyNonGit(yield* dir("plain", "nested")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a repo root, a subfolder, broken metadata and a .git file all keep linking", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* scratch;
    const repo = yield* dir("repo");
    yield* fs.makeDirectory(path.join(repo, ".git", "objects"), { recursive: true });
    assert.isFalse(yield* isDefinitelyNonGit(repo));
    assert.isFalse(yield* isDefinitelyNonGit(yield* dir("repo", "src", "deep")));

    const broken = yield* dir("broken");
    yield* fs.makeDirectory(path.join(broken, ".git"));
    assert.isFalse(yield* isDefinitelyNonGit(broken));

    const worktree = yield* dir("worktree");
    yield* fs.writeFileString(path.join(worktree, ".git"), "gitdir: /elsewhere\n");
    assert.isFalse(yield* isDefinitelyNonGit(worktree));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a missing cwd or a stat error is inconclusive", () =>
  Effect.gen(function* () {
    const { fs, path, root, dir } = yield* scratch;
    assert.isFalse(yield* isDefinitelyNonGit(path.join(root, "missing")));
    const plain = yield* dir("plain");
    const failing = {
      ...fs,
      lstat: (target: string) =>
        target.endsWith(".git") ? Effect.fail(new Error("EACCES") as never) : fs.lstat(target),
    } as FileSystem.FileSystem;
    assert.isFalse(
      yield* isDefinitelyNonGit(plain).pipe(Effect.provideService(FileSystem.FileSystem, failing)),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a dangling .git symlink and a symlinked cwd inside a repo keep linking", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* scratch;
    const dangling = yield* dir("dangling");
    yield* fs.symlink("/nonexistent-target", path.join(dangling, ".git"));
    assert.isFalse(yield* isDefinitelyNonGit(dangling));

    const repo = yield* dir("linked-repo");
    yield* fs.makeDirectory(path.join(repo, ".git"));
    const src = yield* dir("linked-repo", "src");
    const elsewhere = yield* dir("elsewhere");
    const link = path.join(elsewhere, "cwd");
    yield* fs.symlink(src, link);
    assert.isFalse(yield* isDefinitelyNonGit(link));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
