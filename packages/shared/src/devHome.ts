/** A linked worktree or SlipJay's secondary jj workspace keeps its own gitignored `.t3`, so feature
 * work never shares the live app's database; an ambient T3CODE_HOME cannot override that here. */

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  type AmbiguousAgentWorkspaceError,
  isSecondaryWorkspace,
  missingWorkspace,
} from "./agentWorkspace.ts";
export { AmbiguousAgentWorkspaceError } from "./agentWorkspace.ts";

// Match worktrees/<name>; bare repos and GIT_COMMON_DIR need not use a directory named .git.
const pointsAtLinkedWorktree = (gitFileContents: string, path: Path.Path): boolean => {
  const gitdir = gitFileContents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("gitdir:"))
    ?.slice("gitdir:".length)
    .trim();
  if (gitdir === undefined || gitdir.length === 0) {
    return false;
  }
  const segments = path
    .normalize(gitdir.replaceAll("\\", "/"))
    .split(/[/\\]/)
    .filter((segment) => segment.length > 0);
  return segments.length >= 3 && segments.at(-2) === "worktrees";
};

export const resolveWorkspacePath = Effect.fn("devHome.resolveWorkspacePath")(function* (
  cwd: string,
): Effect.fn.Return<
  string | undefined,
  AmbiguousAgentWorkspaceError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const start = path.resolve(cwd);

  let directory = start;
  for (;;) {
    const gitPath = path.join(directory, ".git");
    const gitInfo = yield* fileSystem.stat(gitPath).pipe(Effect.option);
    if (Option.isSome(gitInfo) && gitInfo.value.type === "File") {
      const contents = yield* fileSystem
        .readFileString(gitPath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (pointsAtLinkedWorktree(contents, path)) {
        return directory;
      }
    }
    if (yield* isSecondaryWorkspace(start, directory)) return directory;
    if (Option.isSome(gitInfo)) return yield* missingWorkspace(start);
    const parent = path.dirname(directory);
    if (parent === directory) return yield* missingWorkspace(start);
    directory = parent;
  }
});

/**
 * Deliberately does not require the directory to exist yet: falling back
 * because it is missing would send callers at the shared home.
 */
export const resolveWorkspaceT3Home = Effect.fn("devHome.resolveWorkspaceT3Home")(function* (
  cwd: string,
): Effect.fn.Return<
  string | undefined,
  AmbiguousAgentWorkspaceError,
  FileSystem.FileSystem | Path.Path
> {
  const workspacePath = yield* resolveWorkspacePath(cwd);
  if (workspacePath === undefined) {
    return undefined;
  }
  const path = yield* Path.Path;
  return path.join(workspacePath, ".t3");
});
