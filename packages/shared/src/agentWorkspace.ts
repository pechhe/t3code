import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/**
 * Thrown instead of answering "not a workspace" when the shared home would be
 * the silent fallback for something that looks like an agent workspace.
 */
export class AmbiguousAgentWorkspaceError extends Schema.TaggedError<AmbiguousAgentWorkspaceError>()(
  "AmbiguousAgentWorkspaceError",
  { cwd: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Cannot tell where the isolated .t3 belongs for ${this.cwd}: ${this.reason}. Name the directory explicitly: --home-dir for the dev runner, --base-dir for migrate-dev-db and pair.`;
  }
}

/** SlipJay allocates every agent workspace under `<slipjay home>/workspaces/<name>`. */
const isUnderSlipJayWorkspaces = (directory: string, path: Path.Path) => {
  const segments = directory.split(path.sep);
  const at = segments.indexOf(".slipjay");
  return at !== -1 && segments[at + 1] === "workspaces" && segments.length > at + 2;
};

/**
 * A jj workspace's root is the directory holding `.jj`. A secondary workspace
 * (every SlipJay one) stores `.jj/repo` as a pointer *file* to the shared
 * store; the primary workspace has a `repo` directory and is a main checkout.
 */
const classifyJjDirectory = Effect.fn("devHome.classifyJjDirectory")(function* (
  jjPath: string,
): Effect.fn.Return<
  "secondary" | "primary" | "unrecognised",
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fileSystem.stat(path.join(jjPath, "repo")).pipe(Effect.option);
  if (Option.isNone(info)) {
    return "unrecognised";
  }
  return info.value.type === "File" ? "secondary" : "primary";
});

export const isSecondaryWorkspace = Effect.fn("devHome.isSecondaryWorkspace")(function* (
  start: string,
  directory: string,
) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const jjPath = path.join(directory, ".jj");
  const jjInfo = yield* fileSystem.stat(jjPath).pipe(Effect.option);
  if (Option.isSome(jjInfo)) {
    const kind = yield* classifyJjDirectory(jjPath);
    if (kind === "secondary") {
      return true;
    }
    // A primary workspace is a main checkout, but a `.jj` nested inside a
    // secondary workspace (a fixture, a vendored clone) must not hide the
    // workspace around it, so keep climbing.
    if (kind === "unrecognised") {
      return yield* new AmbiguousAgentWorkspaceError({
        cwd: start,
        reason: `${jjPath} is not a recognisable jj workspace`,
      });
    }
  }
  return false;
});

export const missingWorkspace = Effect.fn("devHome.missingWorkspace")(function* (start: string) {
  const path = yield* Path.Path;
  if (isUnderSlipJayWorkspaces(start, path)) {
    return yield* new AmbiguousAgentWorkspaceError({
      cwd: start,
      reason:
        "it is inside a SlipJay workspace directory but no git worktree or jj workspace root was found",
    });
  }
  return undefined;
});
