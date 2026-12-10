// Fork cases for HandoffImport (see fork/README.md): a thread moved into a SlipJay project gets
// a SlipJay workspace allocated to the thread, so a resent import adopts its first attempt's.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as WorkspaceProvider from "../../project/WorkspaceProvider.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

const importInto = (applied: Effect.Effect<void, HandoffGit.HandoffGitError>) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (all) => [...all, call]);
    const layer = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
      Layer.provide(
        Layer.mock(HandoffGit.HandoffGit)({
          applyInWorkspace: (input) =>
            record(`apply ${input.workspacePath} ${input.tip}`).pipe(Effect.andThen(applied)),
        }),
      ),
      Layer.provide(
        Layer.mock(WorkspaceProvider.WorkspaceProvider)({
          resolve: () => Effect.succeed("slipjay"),
          allocate: (input) =>
            record(`allocate ${input.owner.kind} ${input.owner.ref}`).pipe(
              Effect.as({
                workspacePath: "/repo/.workspaces/moved",
                created: true,
                issue: null,
                attemptId: "attempt-1",
              }),
            ),
          settled: (attemptId) => record(`settled ${attemptId}`),
          abandon: (attemptId) => record(`abandon ${attemptId}`),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
      Layer.provideMerge(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const handoffs = yield* HandoffImport.HandoffImport;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentId = createPendingAttachmentId("bundle");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(`${attachmentsDir}/${attachmentId}.bundle`, "bundle");
      yield* owners.record(attachmentId, "client:box");
      const result = yield* handoffs
        .applyBundle({
          projectId: ProjectId.make("project-1"),
          repoRoot: "/repo",
          handoffId: "handoff-1",
          uploadOwner: "client:box",
          fenced: false,
          bundle: { attachmentId, branch: null, tip: "abc123", snapshot: "def456" },
          threadId: "thread:moved",
        })
        .pipe(Effect.result);
      return {
        result,
        calls: yield* Ref.get(calls),
        uploadKept: owners.owns(attachmentId, "client:box"),
      };
    }).pipe(Effect.provide(layer));
  });

it.effect("a thread moved into a SlipJay project works in a workspace allocated to it", () =>
  Effect.gen(function* () {
    const { result, calls, uploadKept } = yield* importInto(Effect.void);
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success).toMatchObject({ worktreePath: "/repo/.workspaces/moved", branch: null });
    expect(calls).toEqual([
      "allocate thread-launch thread:moved",
      "apply /repo/.workspaces/moved abc123",
      "settled attempt-1",
    ]);
    expect(uploadKept).toBe(false);
  }),
);

it.effect("a SlipJay workspace the bundle cannot apply in is abandoned", () =>
  Effect.gen(function* () {
    const { result, calls, uploadKept } = yield* importInto(
      Effect.fail(new HandoffGit.HandoffGitStepError({ step: "jj git import" })),
    );
    expect(result._tag).toBe("Failure");
    expect(calls).toEqual([
      "allocate thread-launch thread:moved",
      "apply /repo/.workspaces/moved abc123",
      "abandon attempt-1",
    ]);
    expect(uploadKept).toBe(false);
  }),
);
