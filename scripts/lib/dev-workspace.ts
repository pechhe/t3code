import { resolveWorkspacePath } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const resolveDevWorkspace = Effect.fn("dev-runner.resolveDevWorkspace")(function* (
  home: string | undefined,
) {
  const cwd = yield* HostProcess.WorkingDirectory;
  const explicitHome = home?.trim() || undefined;
  // An explicit --home-dir settles where state goes, so an ambiguous workspace
  // cannot make it fail; without one the ambiguity must stop the start rather
  // than fall through to the shared home.
  const workspace = resolveWorkspacePath(cwd);
  const worktreePath = yield* explicitHome === undefined
    ? workspace
    : workspace.pipe(Effect.catchTags({ AmbiguousAgentWorkspaceError: () => Effect.undefined }));
  const path = yield* Path.Path;
  const worktreeHome = worktreePath === undefined ? undefined : path.join(worktreePath, ".t3");
  return { worktreePath, worktreeHome, explicitHome };
});

export const devSeedSource = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const t3Root = path.join(yield* HostProcess.HomeDirectory, ".t3");
  const reusableSeed = path.join(t3Root, "dev-seed", "userdata", "statev2.sqlite");
  const seedExists = yield* fs.exists(reusableSeed).pipe(Effect.orElseSucceed(() => false));
  const source = seedExists ? reusableSeed : path.join(t3Root, "userdata", "statev2.sqlite");
  return { source, seedExists };
});
