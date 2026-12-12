import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2WorkspaceAttachment,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorktreeMcpHandoffInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceAttachments from "../orchestration-v2/WorkspaceAttachments.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";

interface ThreadFixture {
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly workspaceAttachments?: ReadonlyArray<OrchestrationV2WorkspaceAttachment>;
}

const otherProjectId = ProjectId.make("project-worktree-other");
const otherProject = {
  id: otherProjectId,
  title: "Other project",
  workspaceRoot: "/repo/other",
  scripts: [],
} as unknown as Project;

const makeProjection = (overrides: ThreadFixture = {}): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Worktree test thread",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
      ...overrides,
    },
  }) as OrchestrationV2ThreadProjection;

const project: Project = {
  id: projectId,
  title: "Worktree test project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} as Project;

interface HarnessOptions {
  /** The project allocates its workspaces through SlipJay. */
  readonly slipjay?: boolean;
  readonly thread?: ThreadFixture;
  readonly currentBranch?: string;
  readonly dispatchFails?: boolean;
  /** Whether a path is a checkout of the project's repository. */
  readonly contains?: boolean;
  /** Threads already holding the adopted path as an attachment. */
  readonly holders?: ReadonlyArray<ThreadId>;
  /** Another thread of the project that can attach through the same service. */
  readonly peerThreadId?: ThreadId;
  /** Holders are the other threads whose recorded attachments include the path. */
  readonly holdersFromAttachments?: boolean;
  /** Held open by the first holders lookup. */
  readonly holdersGate?: Effect.Effect<void>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread ?? {};
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId,
    requestNamespace: "provider-session-worktree-test",
    thread: {
      threadId,
      providerSessionId: "provider-session-worktree-test",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    },
    client: undefined,
    capabilities: new Set(["preview", "worktree"]),
    issuedAt: 1,
  };
  // Attachments each thread holds, including those this test's attach commands recorded.
  const attachmentsByThread = new Map<ThreadId, Array<OrchestrationV2WorkspaceAttachment>>([
    [threadId, [...(thread.workspaceAttachments ?? [])]],
  ]);
  const attachmentsOf = (id: ThreadId) => {
    const held = attachmentsByThread.get(id) ?? [];
    attachmentsByThread.set(id, held);
    return held;
  };
  const dispatch = vi.fn((command: unknown) =>
    Effect.sync(() => {
      const update = command as Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.workspace-attachment.update" }
      >;
      if (update.type === "thread.workspace-attachment.update" && update.change.action === "attach")
        attachmentsOf(update.threadId).push({
          ...update.change.attachment,
          attachedAt: "2026-01-02T00:00:00.000Z",
          releasedAt: null,
        });
    }).pipe(
      Effect.andThen(
        options.dispatchFails
          ? (Effect.fail("simulated dispatch failure") as never)
          : Effect.succeed({ sequence: 1, storedEvents: [] }),
      ),
    ),
  );
  const holders = vi.fn((input: { readonly workspacePath: string; readonly threadId: ThreadId }) =>
    Effect.gen(function* () {
      const found =
        options.holdersFromAttachments === true
          ? [...attachmentsByThread]
              .filter(
                ([id, held]) =>
                  id !== input.threadId &&
                  held.some((attachment) => attachment.workspacePath === input.workspacePath),
              )
              .map(([id]) => id)
          : (options.holders ?? []);
      // The first lookup answers from what it read before being held open.
      if (holders.mock.calls.length === 1) yield* options.holdersGate ?? Effect.void;
      return found;
    }),
  );
  const getThreadRecords = (id: ThreadId) => {
    const attachments = attachmentsOf(id);
    return id === threadId || id === options.peerThreadId
      ? Effect.succeed(
          makeProjection(
            attachments.length === 0 ? thread : { ...thread, workspaceAttachments: attachments },
          ),
        )
      : Effect.fail(new OrchestratorProjectionError({ threadId: id }));
  };
  const getById = (id: ProjectId) =>
    Effect.succeed(
      id === projectId
        ? Option.some(project)
        : id === otherProjectId
          ? Option.some(otherProject)
          : Option.none(),
    );
  const removeWorktree = vi.fn((_: unknown) => Effect.void);
  const deleteLocalBranch = vi.fn((_: unknown) => Effect.void);
  const createWorktree = vi.fn(
    (input: { readonly newRefName?: string | undefined; readonly path: string | null }) =>
      Effect.succeed({
        worktree: {
          path: input.path ?? `/worktrees/project/${input.newRefName}`,
          refName: input.newRefName ?? "detached",
        },
      }),
  );
  const localStatus = vi.fn((_: unknown) =>
    Effect.succeed({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: options.currentBranch ?? "dev",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    }),
  );
  const runForThread = (input: { readonly worktreePath: string }) =>
    Effect.succeed({
      status: "started",
      async: false,
      scriptId: "setup",
      scriptName: "Setup",
      scriptCommand: "vp install",
      terminalId: "setup-terminal",
      cwd: input.worktreePath,
    } as const);

  const allocateWorkspace = vi.fn(
    (_input: Parameters<WorkspaceProvider.WorkspaceProvider["Service"]["allocate"]>[0]) =>
      Effect.succeed({
        workspacePath: "/slipjay/workspaces/feature-handoff",
        created: true,
        issue: null,
        attemptId: "attempt:feature-handoff",
      }),
  );
  const recordForgeProjectMock = vi.fn(
    (_input: { projectRoot: string; workspacePath: string; forgeProject: string | null }) =>
      Effect.void,
  );
  const settleWorkspace = vi.fn((_attemptId: string) => Effect.void);
  const releaseWorkspace = vi.fn(
    (_input: Parameters<WorkspaceProvider.WorkspaceProvider["Service"]["release"]>[0]) =>
      Effect.void,
  );
  const detachAttachment = vi.fn(
    (_input: Parameters<WorkspaceAttachments.WorkspaceAttachments["Service"]["detach"]>[0]) =>
      Effect.void,
  );

  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          getThreadRecords,
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProjectService.ProjectService)({
          getById,
          listShells: () => Effect.succeed([project, otherProject] as never),
        } satisfies Partial<ProjectService.ProjectService["Service"]>),
        ServerSettings.layerTest({ newWorktreesStartFromOrigin: false }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          listRefs: (_input) =>
            Effect.succeed({
              refs: [],
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: 0,
            }),
          listLocalBranchNames: () => Effect.succeed(["dev"]),
          localStatus,
          fetchWorktreeBaseCommit: () =>
            Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
          createWorktree,
          removeWorktree,
          deleteLocalBranch,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread,
        } satisfies Partial<ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]>),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus: () => Effect.die("refreshStatus stub"),
          refreshAfterCheckout: () => Effect.void,
        } satisfies Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>),
        Layer.succeed(WorkspaceProvider.WorkspaceProvider, {
          resolve: () => Effect.succeed(options.slipjay === true ? "slipjay" : "git-worktree"),
          allocate: allocateWorkspace,
          removedByLanding: () => Effect.succeed(false),
          recordForgeProject: recordForgeProjectMock,
          settled: settleWorkspace,
          abandon: () => Effect.void,
          reconcile: () => Effect.void,
          release: releaseWorkspace,
          // Each project's repository holds the paths under its root's name.
          contains: (root, path) =>
            Effect.succeed(
              options.contains ??
                (root === otherProject.workspaceRoot) === path.startsWith("/repo/other"),
            ),
          remove: removeWorktree,
        }),
        Layer.mock(WorkspaceAttachments.WorkspaceAttachments)({
          holders,
          markReleased: () => Effect.void,
          detach: detachAttachment,
        }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

  return {
    layer,
    scope,
    dispatch,
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    localStatus,
    allocateWorkspace,
    recordForgeProjectMock,
    releaseWorkspace,
    settleWorkspace,
    detachAttachment,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

const runAttach = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["attach"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.attach(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

const runStatus = (harness: ReturnType<typeof makeHarness>) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.status(harness.scope);
  }).pipe(Effect.provide(harness.layer));

describe("t3_worktree_handoff", () => {
  it.effect("attaches a released SlipJay thread to a workspace it allocated itself", () => {
    const harness = makeHarness({
      slipjay: true,
      thread: { worktreePath: "/slipjay/workspaces/released" },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { worktreePath: "/slipjay/workspaces/ys-2333" });
      expect(result).toMatchObject({
        worktreePath: "/slipjay/workspaces/ys-2333",
        branch: null,
        setupScript: { status: "skipped" },
      });
      expect(harness.allocateWorkspace).not.toHaveBeenCalled();
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          worktreePath: "/slipjay/workspaces/ys-2333",
          branch: null,
          expectedWorktreePath: "/slipjay/workspaces/released",
        }),
      );
      // Adopted, it files under this thread's project and not whichever it served before.
      expect(harness.recordForgeProjectMock).toHaveBeenCalledWith(
        expect.objectContaining({
          workspacePath: "/slipjay/workspaces/ys-2333",
          forgeProject: null,
        }),
      );
    });
  });

  it.effect("refuses to adopt a SlipJay workspace whose old Forge project it cannot clear", () => {
    const harness = makeHarness({
      slipjay: true,
      thread: { worktreePath: "/slipjay/workspaces/released" },
    });
    harness.recordForgeProjectMock.mockImplementationOnce(
      () =>
        Effect.fail(
          new WorkspaceProvider.WorkspaceProviderError({
            operation: "allocate",
            projectRoot: "/project",
            cause: "refused",
          }),
        ) as never,
    );
    return Effect.gen(function* () {
      const exit = yield* runHandoff(harness, { worktreePath: "/slipjay/workspaces/ys-2333" }).pipe(
        Effect.exit,
      );
      expect(exit._tag).toBe("Failure");
      expect(harness.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ worktreePath: "/slipjay/workspaces/ys-2333" }),
      );
    });
  });

  it.effect("attaches an existing git worktree on its current branch", () => {
    const harness = makeHarness({ currentBranch: "feature/elsewhere" });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { worktreePath: "/worktrees/project/elsewhere" });
      expect(result.branch).toBe("feature/elsewhere");
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("refuses to attach a path outside the project's repository", () => {
    const harness = makeHarness({ contains: false });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { worktreePath: "/elsewhere/repo" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("needs a branch or an existing worktree", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, {}));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
    });
  });

  it.effect("allocates a SlipJay workspace named after the branch", () => {
    const harness = makeHarness({ slipjay: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/handoff" });

      expect(result).toMatchObject({
        worktreePath: "/slipjay/workspaces/feature-handoff",
        branch: null,
        baseRef: null,
        startedFromOrigin: false,
      });
      expect(harness.allocateWorkspace).toHaveBeenCalledWith({
        projectRoot: workspaceRoot,
        task: "feature/handoff",
        owner: { kind: "mcp", ref: "thread-worktree-test" },
      });
      // The thread is bound to the checkout, so its allocation intent is complete.
      expect(harness.settleWorkspace).toHaveBeenCalledWith("attempt:feature-handoff");
      expect(harness.releaseWorkspace).not.toHaveBeenCalled();
      expect(harness.localStatus).not.toHaveBeenCalled();
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          branch: null,
          worktreePath: "/slipjay/workspaces/feature-handoff",
        }),
      );
    });
  });

  it.effect("releases the SlipJay workspace when the thread update fails", () => {
    const harness = makeHarness({ slipjay: true, dispatchFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/handoff" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.releaseWorkspace).toHaveBeenCalledWith({
        projectRoot: workspaceRoot,
        path: "/slipjay/workspaces/feature-handoff",
      });
      expect(harness.settleWorkspace).toHaveBeenCalledWith("attempt:feature-handoff");
      expect(harness.removeWorktree).not.toHaveBeenCalled();
      expect(harness.deleteLocalBranch).not.toHaveBeenCalled();
    });
  });
});

describe("WorktreeMcpHandoffInput schema", () => {
  const decode = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

  it.effect("rejects a blank branch or a relative worktreePath", () =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* Effect.exit(decode({ branch: "   " })))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(decode({ worktreePath: "ws/x" })))).toBe(true);
    }),
  );

  describe("attached workspaces", () => {
    const held = (workspacePath: string): OrchestrationV2WorkspaceAttachment => ({
      projectId: otherProjectId,
      workspacePath,
      branch: null,
      origin: "allocated",
      attachedAt: "2026-01-01T00:00:00.000Z",
      releasedAt: null,
    });

    it.effect("allocates a SlipJay workspace in another project and attaches it", () => {
      const harness = makeHarness({ slipjay: true });
      return Effect.gen(function* () {
        const result = yield* runAttach(harness, { projectId: otherProjectId, branch: "api" });
        expect(harness.allocateWorkspace).toHaveBeenCalledWith({
          projectRoot: "/repo/other",
          task: "api",
          owner: { kind: "mcp", ref: "thread-worktree-test" },
        });
        expect(harness.settleWorkspace).toHaveBeenCalledWith("attempt:feature-handoff");
        expect(result.attachment).toMatchObject({
          projectId: otherProjectId,
          workspacePath: "/slipjay/workspaces/feature-handoff",
          origin: "allocated",
        });
        expect(result.setupScript).toMatchObject({ status: "started" });
        const status = yield* runStatus(harness);
        expect(status.attachments.map((attachment) => attachment.workspacePath)).toEqual([
          "/slipjay/workspaces/feature-handoff",
        ]);
      });
    });

    it.effect("adopts an existing checkout, finding its project from the path", () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const result = yield* runAttach(harness, { worktreePath: "/repo/other-checkout" });
        expect(result.attachment).toMatchObject({
          projectId: otherProjectId,
          workspacePath: "/repo/other-checkout",
          origin: "adopted",
        });
        expect(result.setupScript).toEqual({ status: "skipped" });
        expect(harness.createWorktree).not.toHaveBeenCalled();
      });
    });

    it.effect("refuses the thread's own project, a second live workspace, and a held one", () => {
      const own = makeHarness();
      const twice = makeHarness({ thread: { workspaceAttachments: [held("/repo/other-1")] } });
      const taken = makeHarness({ holders: [ThreadId.make("thread-other-lead")] });
      return Effect.gen(function* () {
        const home = yield* Effect.flip(runAttach(own, { projectId, branch: "x" }));
        expect(home.message).toContain("t3_worktree_handoff");
        const second = yield* Effect.flip(
          runAttach(twice, { projectId: otherProjectId, branch: "y" }),
        );
        expect(second.message).toContain("already holds /repo/other-1");
        const holder = yield* Effect.flip(runAttach(taken, { worktreePath: "/repo/other-2" }));
        expect(holder.message).toContain("attached to another thread");
        expect([...own.dispatch.mock.calls, ...twice.dispatch.mock.calls]).toEqual([]);
        expect(taken.dispatch).not.toHaveBeenCalled();
      });
    });

    it.effect("lets only one of two threads adopting a checkout at once attach it", () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const lookupStarted = yield* Deferred.make<void>();
        const peer = ThreadId.make("thread-peer-lead");
        const harness = makeHarness({
          peerThreadId: peer,
          holdersFromAttachments: true,
          holdersGate: Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
          ),
        });
        const peerScope = {
          ...harness.scope,
          thread: { ...harness.scope.thread!, threadId: peer },
        } as McpInvocationContext.McpInvocationScope;
        const input = { worktreePath: "/repo/other-2" };
        yield* Effect.gen(function* () {
          const service = yield* WorktreeMcpService.WorktreeMcpService;
          const first = yield* Effect.forkChild(Effect.exit(service.attach(harness.scope, input)), {
            startImmediately: true,
          });
          // The first adoption holds its lookup open; the peer's must not run beside it.
          yield* Deferred.await(lookupStarted);
          const second = yield* Effect.forkChild(Effect.exit(service.attach(peerScope, input)), {
            startImmediately: true,
          });
          yield* Deferred.succeed(gate, undefined);
          const exits = [yield* Fiber.join(first), yield* Fiber.join(second)];
          expect(exits.map((exit) => exit._tag)).toEqual(["Success", "Failure"]);
          expect(String(Exit.isFailure(exits[1]!) ? exits[1].cause : "")).toContain(
            "attached to another thread",
          );
        }).pipe(Effect.provide(harness.layer));
        expect(harness.dispatch).toHaveBeenCalledTimes(1);
      }),
    );

    it.effect("detaches through the attachment service and reports a release", () => {
      const harness = makeHarness({ thread: { workspaceAttachments: [held("/repo/other-1")] } });
      return Effect.gen(function* () {
        const result = yield* Effect.gen(function* () {
          const service = yield* WorktreeMcpService.WorktreeMcpService;
          return yield* service.detach(harness.scope, { workspacePath: "/repo/other-1" });
        }).pipe(Effect.provide(harness.layer));
        expect(result).toEqual({ released: true });
        expect(harness.detachAttachment).toHaveBeenCalledWith({
          threadId,
          workspacePath: "/repo/other-1",
        });
      });
    });
  });
});
