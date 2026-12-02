import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * True only when the directory exists and neither it nor any ancestor holds a `.git` entry of
 * any kind. A missing directory or any filesystem error is inconclusive and answers false.
 */
export const isDefinitelyNonGit = Effect.fn("isDefinitelyNonGit")(
  function* (cwd: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const start = path.resolve(cwd);
    if (!(yield* fs.exists(start))) return false;
    // A symlinked cwd has two ancestries; either may hold the repo.
    for (let dir of new Set([start, yield* fs.realPath(start)])) {
      while (true) {
        // lstat, not exists: a dangling `.git` symlink is still a `.git` entry.
        const entry = yield* fs.lstat(path.join(dir, ".git")).pipe(
          Effect.as(true),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
        );
        if (entry) return false;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return true;
  },
  Effect.orElseSucceed(() => false),
);
