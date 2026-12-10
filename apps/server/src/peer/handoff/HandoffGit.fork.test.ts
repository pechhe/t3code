import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";

// The fork's jj handoffs: work packed from a jj workspace, and work applied in a
// SlipJay workspace as a new jj change on the moved tip. The harness is copied from
// HandoffGit.test.ts, which importing would run twice.

const layer = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.fork.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

const jj = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.fork.test",
        command: "jj",
        cwd,
        args,
        env: { ...process.env, JJ_USER: "Test", JJ_EMAIL: "test@example.com" },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

/** An origin with one commit on main, and the laptop's and the box's clones of it. */
const repos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-git-fork-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* fileSystem.writeFileString(path.join(seed, "old.ts"), "export const gone = true;\n");
  yield* sh(seed, ["add", "."]);
  yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
  yield* sh(seed, ["remote", "add", "origin", origin]);
  yield* sh(seed, ["push", "--quiet", "origin", "main"]);
  const laptop = path.join(root, "laptop");
  const box = path.join(root, "box");
  yield* sh(root, ["clone", "--quiet", origin, laptop]);
  yield* sh(root, ["clone", "--quiet", origin, box]);
  const outDir = path.join(root, "out");
  yield* fileSystem.makeDirectory(outDir);
  return { root, origin, laptop, box, outDir };
});

/** The laptop's thread: an unpushed commit on a branch, then uncommitted work. */
const workOnLaptop = (laptop: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 2;\n");
    yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 3;\n");
    yield* fileSystem.remove(path.join(laptop, "old.ts"));
    yield* fileSystem.writeFileString(path.join(laptop, "new.ts"), "export const fresh = true;\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".env"), "SECRET=1\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), ".env\n");
    yield* sh(laptop, ["add", "new.ts"]);
  });

it.layer(layer)("handing a thread's jj work to another checkout", (it) => {
  it.effect("packs a jj workspace's latest change even when its git HEAD trails jj", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // A SlipJay workspace on the laptop: a secondary jj workspace that is also a git worktree.
        yield* jj(laptop, ["git", "init", "--colocate"]);
        const workspace = path.join(root, "laptop-workspace");
        yield* jj(laptop, ["workspace", "add", "--colocate", workspace]);
        yield* fileSystem.writeFileString(
          path.join(workspace, "app.ts"),
          "export const version = 2;\n",
        );
        yield* jj(workspace, ["commit", "-m", "unpushed: bump version"]);
        // Rewritten from the repository's own workspace: git's HEAD there still names the old commit.
        yield* jj(laptop, ["describe", "-r", "laptop-workspace@-", "-m", "unpushed: version 2"]);
        yield* fileSystem.writeFileString(
          path.join(workspace, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(
          path.join(workspace, "new.ts"),
          "export const fresh = true;\n",
        );
        const rewritten = yield* jj(laptop, [
          "log",
          "--no-graph",
          "-r",
          "laptop-workspace@-",
          "-T",
          "commit_id",
        ]);
        assert.notEqual(yield* sh(workspace, ["rev-parse", "HEAD"]), rewritten);

        const packed = yield* handoff.pack({ cwd: workspace, handoffId: "h7", outDir });
        assert.equal(packed.tip, rewritten);
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h7",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(yield* sh(worktree, ["log", "-1", "--format=%s"]), "unpushed: version 2");
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "new.ts")),
          "export const fresh = true;\n",
        );
      }),
    ),
  );

  // jj imports git's refs by itself only in a workspace that is also a git worktree.
  it.effect.each([
    ["a git worktree", "--colocate"],
    ["not a git worktree", "--no-colocate"],
  ] as const)(
    "in a SlipJay workspace that is %s, puts the work in a new change on the tip",
    ([, colocation]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { laptop, box, outDir, root } = yield* repos;
          yield* workOnLaptop(laptop);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h6", outDir });
          // A SlipJay workspace: a secondary jj workspace of the box's colocated repository.
          yield* jj(box, ["git", "init", "--colocate"]);
          const workspace = path.join(root, "box-workspace");
          yield* jj(box, ["workspace", "add", colocation, workspace]);

          yield* handoff.applyInWorkspace({
            repoRoot: box,
            workspacePath: workspace,
            handoffId: "h6",
            bundlePath: packed.bundlePath,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });
          // The committed work is the parent; the edits are the working-copy change.
          assert.equal(
            yield* jj(workspace, ["log", "--no-graph", "-r", "@-", "-T", "commit_id"]),
            packed.tip,
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(workspace, "app.ts")),
            "export const version = 3;\n",
          );
          assert.isFalse(yield* fileSystem.exists(path.join(workspace, "old.ts")));
          assert.isTrue(yield* fileSystem.exists(path.join(workspace, "new.ts")));
          assert.deepEqual((yield* jj(workspace, ["diff", "--name-only"])).split("\n").sort(), [
            ".gitignore",
            "app.ts",
            "new.ts",
            "old.ts",
          ]);
          // The box's own checkout is untouched.
          assert.isFalse(yield* fileSystem.exists(path.join(box, "new.ts")));
          // The temporary branch jj read the snapshot from is gone, from git and jj.
          assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/t3code-handoff-h6"]), "");
          assert.notInclude(yield* jj(box, ["bookmark", "list", "--all"]), "t3code-handoff");
        }),
      ),
  );
});
