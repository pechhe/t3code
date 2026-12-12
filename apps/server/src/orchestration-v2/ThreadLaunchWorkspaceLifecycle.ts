import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ReplacedWorkspaceOutcome,
  ThreadId,
  isLeafAgentTask,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as ProjectService from "../project/ProjectService.ts";
import type * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import type * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type * as ProviderSessionWarmup from "./ProviderSessionWarmup.ts";
import type * as RunCustody from "./RunWorkspaceCustody.ts";
import type { ThreadLaunchService } from "./ThreadLaunchService.ts";
import type * as ThreadManagement from "./ThreadManagementService.ts";
import * as WorkspaceAttachments from "./WorkspaceAttachments.ts";

export const MAX_REPLACEMENT_DETAIL_CHARS = 1500;

export const attachFailureDetail = (forgeItem: number, failure: string): string =>
  `Build item #${forgeItem} is still this thread's, but SlipJay could not attach it to this checkout: ${failure.slice(0, MAX_REPLACEMENT_DETAIL_CHARS)}`;

// Only SlipJay's receipt says whether it created the checkout; a missing one is never called new.
export const replacementOutcome = (
  created: boolean | null,
): OrchestrationV2ReplacedWorkspaceOutcome =>
  created === true ? "fresh" : created === false ? "resumed" : "unconfirmed";

type Launch = ThreadLaunchService["Service"];

export function makeThreadLaunchWorkspaceLifecycle(dependencies: {
  readonly projects: ProjectService.ProjectService["Service"];
  readonly setupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  readonly providerWarmup: Option.Option<ProviderSessionWarmup.ProviderSessionWarmup["Service"]>;
  readonly workspaces: WorkspaceProvider.WorkspaceProvider["Service"];
  readonly custody: RunCustody.RunWorkspaceCustody["Service"];
  readonly path: Path.Path;
  readonly fileSystem: FileSystem.FileSystem;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly taskFolders: TaskFolders.TaskFolders["Service"];
  readonly prepareRun: Launch["prepareRun"];
  readonly isNonGitProject: Launch["isNonGitProject"];
}) {
  const {
    projects,
    setupTracker,
    providerWarmup,
    workspaces,
    custody,
    path,
    fileSystem,
    threads,
    taskFolders,
    prepareRun,
    isNonGitProject,
  } = dependencies;

  /**
   * The Build item a thread works under: its Weave link, or else the item its workspace was
   * attached to, which needs no Weave connection.
   */
  const threadForgeItem = Effect.fn("ThreadLaunchService.threadForgeItem")(function* (
    threadId: ThreadId,
  ) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    return thread.workItem?.number ?? thread.workspaceIssue ?? undefined;
  });

  /** The thread's own SlipJay workspace, when SlipJay has released it. */
  const releasedWorkspace = Effect.fn("ThreadLaunchService.releasedWorkspace")(function* (
    threadId: ThreadId,
  ) {
    // A managed task borrows its workspace; a Spec lead owns its checkout.
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || thread.worktreePath === null || isLeafAgentTask(thread.agentTask)) {
      return null;
    }
    const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
    // Released means no longer a checkout of the project: SlipJay may have
    // removed or recycled the folder, and a shell left inside can recreate
    // it empty, so the folder existing proves nothing.
    if (
      project === undefined ||
      (yield* workspaces.resolve(project.workspaceRoot)) !== "slipjay" ||
      (yield* workspaces.contains(project.workspaceRoot, thread.worktreePath))
    ) {
      return null;
    }
    // Older jj threads can carry the integration bookmark. Keep Git branch
    // recovery unless SlipJay confirms it landed this exact missing checkout.
    if (
      thread.branch !== null &&
      !(yield* workspaces.removedByLanding(project.workspaceRoot, thread.worktreePath))
    )
      return null;
    return { thread, worktreePath: thread.worktreePath, project };
  });

  const firstRunId = (threadId: ThreadId) => IdAllocator.derive.run({ threadId, ordinal: 1 });

  // A SlipJay workspace the thread was given for itself: no branch to recreate it from, not a
  // managed task's assigned workspace, and still a checkout of the project.
  const ownWorkspaceProject = Effect.fn("ThreadLaunchService.ownWorkspaceProject")(function* (
    thread: Pick<OrchestrationV2AppThread, "worktreePath" | "branch" | "agentTask" | "projectId">,
  ) {
    if (
      thread.worktreePath === null ||
      thread.branch !== null ||
      isLeafAgentTask(thread.agentTask)
    ) {
      return null;
    }
    const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
    if (
      project === undefined ||
      (yield* workspaces.resolve(project.workspaceRoot)) !== "slipjay" ||
      !(yield* workspaces.contains(project.workspaceRoot, thread.worktreePath))
    ) {
      return null;
    }
    return project;
  });

  // A thread launched before its first message gets ahead what that message's run would wait
  // on: its custody admission (the run id is the thread's first), and the provider process.
  // The first run admitted ahead never started: SlipJay keeps the checkout claimed until it ends.
  const endFirstRunAdmission = (threadId: ThreadId) =>
    custody.endAdmission(firstRunId(threadId), "never-ran").pipe(
      Effect.andThen(custody.settle(firstRunId(threadId))),
      Effect.catchCause((cause) =>
        Effect.logWarning("ending the first run's admission failed", { cause }),
      ),
    );

  const warmFirstRun = Effect.fn("ThreadLaunchService.warmFirstRun")(function* (
    threadId: ThreadId,
  ) {
    if (Option.isNone(providerWarmup)) return;
    const own = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.flatMap(({ thread }) =>
        ownWorkspaceProject(thread).pipe(
          Effect.map((project) =>
            project === null || thread.worktreePath === null
              ? null
              : { projectRoot: project.workspaceRoot, workspacePath: thread.worktreePath },
          ),
        ),
      ),
      Effect.orElseSucceed(() => null),
    );
    if (own !== null) {
      yield* custody
        .admit({ runId: firstRunId(threadId), ...own })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("custody admission ahead of the first message failed", { cause }),
          ),
        );
      // A delete during the admission released the checkout before this claim on it existed.
      const deleted = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.map(({ thread }) => thread.deletedAt !== null),
        Effect.orElseSucceed(() => true),
      );
      if (deleted) return yield* endFirstRunAdmission(threadId);
    }
    yield* providerWarmup.value.warm(threadId, { captureBaseline: own !== null });
  });

  const releaseUnusedWorkspace: Launch["releaseUnusedWorkspace"] = Effect.fn(
    "ThreadLaunchService.releaseUnusedWorkspace",
  )(function* (threadId) {
    // A preparation still running removes what it made as it stops; one that finished bound
    // its workspace to the thread, which is released below.
    yield* setupTracker.cancel(threadId);
    if (Option.isSome(providerWarmup)) yield* providerWarmup.value.release(threadId);
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    const project = yield* ownWorkspaceProject(thread);
    if (project === null || thread.worktreePath === null) return false;
    yield* endFirstRunAdmission(threadId);
    yield* workspaces.release({
      projectRoot: project.workspaceRoot,
      path: thread.worktreePath,
    });
    return true;
  });

  const prepareReleasedWorkspace: Launch["prepareReleasedWorkspace"] = Effect.fn(
    "ThreadLaunchService.prepareReleasedWorkspace",
  )(function* (input) {
    const released = yield* releasedWorkspace(input.threadId);
    if (released === null) return false;
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`${input.commandId}:workspace-replaced`),
      threadId: input.threadId,
      // Marks the replacement under way; the preparation records how it ended. Compare-and-set,
      // so a terminal that already replaced the workspace keeps the outcome it recorded.
      expectedWorktreePath: released.worktreePath,
      workspaceReplaced: { outcome: "unavailable" },
    });
    yield* threads.dispatch({
      type: "prepared-run.defer",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: input.runId,
      workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
    });
    yield* prepareRun(input);
    return true;
  });

  const replaceTerminalWorkspace = Effect.fn("ThreadLaunchService.replaceTerminalWorkspace")(
    function* (input: Parameters<Launch["terminalCwd"]>[0]) {
      const unchanged = { cwd: input.cwd, worktreePath: input.worktreePath ?? null };
      // A live Jujutsu checkout keeps its `.jj`, unlike a removed one or an empty folder left
      // in its place, so most terminals open without asking SlipJay.
      const root = input.worktreePath ?? input.cwd;
      if (yield* fileSystem.exists(path.join(root, ".jj")).pipe(Effect.orElseSucceed(() => true)))
        return unchanged;
      const threadId = ThreadId.make(input.threadId);
      const released = yield* releasedWorkspace(threadId);
      if (released === null) return unchanged;
      const relative = path.relative(released.worktreePath, input.cwd);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return unchanged;
      const forgeItem = yield* threadForgeItem(threadId);
      const {
        workspacePath: worktreePath,
        created,
        issue,
        attachFailure,
        attemptId,
      } = yield* workspaces.allocate({
        projectRoot: released.project.workspaceRoot,
        task: released.thread.title,
        owner: { kind: "terminal", ref: threadId },
        ...(released.project.weaveRepositoryKey
          ? { forgeProject: released.project.weaveRepositoryKey }
          : {}),
        ...(forgeItem === undefined ? {} : { issue: { number: forgeItem, mode: "attach" } }),
      });
      // Compare-and-set: a turn or terminal recovering the thread at the same time keeps its own.
      const bound = yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:terminal-workspace:${threadId}:${worktreePath}`),
          threadId,
          branch: null,
          worktreePath,
          expectedWorktreePath: released.worktreePath,
          workspaceReplaced: {
            outcome: replacementOutcome(created),
            ...(attachFailure === undefined || forgeItem === undefined
              ? {}
              : { detail: attachFailureDetail(forgeItem, attachFailure) }),
          },
          // The thread stays under its Build item even when it could not be attached.
          ...((issue ?? forgeItem) === undefined ? {} : { workspaceIssue: issue ?? forgeItem }),
        })
        .pipe(
          Effect.tap(() => workspaces.settled(attemptId)),
          Effect.as(worktreePath),
          // A release that fails leaves the intent for the next reconcile to settle.
          Effect.onError(() =>
            (created
              ? workspaces
                  .release({
                    projectRoot: released.project.workspaceRoot,
                    path: worktreePath,
                    attemptId,
                  })
                  .pipe(Effect.andThen(workspaces.settled(attemptId)))
              : workspaces.abandon(attemptId)
            ).pipe(Effect.ignoreCause({ log: true })),
          ),
          // The loser's own allocation is redundant: it opens where the winner bound.
          Effect.catch((error) =>
            Effect.gen(function* () {
              const current = (yield* threads.getThreadShell(threadId))?.worktreePath;
              if (
                current == null ||
                current === released.worktreePath ||
                !(yield* workspaces.contains(released.project.workspaceRoot, current))
              ) {
                return yield* error;
              }
              return current;
            }),
          ),
        );
      return { cwd: path.join(bound, relative), worktreePath: bound };
    },
  );

  const terminalCwd: Launch["terminalCwd"] = (input) =>
    replaceTerminalWorkspace(input).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not replace a released workspace for a terminal", {
          threadId: input.threadId,
          error: error.message,
        }).pipe(Effect.as({ cwd: input.cwd, worktreePath: input.worktreePath ?? null })),
      ),
    );

  const resolveClientWorkspaceStrategy: Launch["resolveClientWorkspaceStrategy"] = Effect.fn(
    "ThreadLaunchService.resolveClientWorkspaceStrategy",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree" || (strategy.repositories ?? []).length > 0) return strategy;
    if (!(yield* isNonGitProject(input.projectId))) return strategy;
    const taskPlan = yield* taskFolders
      .plan({ projectId: input.projectId })
      .pipe(Effect.orElseSucceed(() => undefined));
    return taskPlan === null ? { type: "root" } : strategy;
  });

  const childWorktreeRepositories: Launch["childWorktreeRepositories"] = Effect.fn(
    "ThreadLaunchService.childWorktreeRepositories",
  )(function* (input) {
    const parentFolder =
      input.parentWorktreePath === null ? null : yield* taskFolders.find(input.parentWorktreePath);
    const repositories = parentFolder?.repositories.map((repository) => ({
      path: repository.repositoryPath,
    }));
    yield* TaskFolders.requireSomeRepository(
      yield* taskFolders.plan({ projectId: input.projectId, repositories }),
    );
    return repositories;
  });

  return {
    threadForgeItem,
    warmFirstRun,
    releaseUnusedWorkspace,
    prepareReleasedWorkspace,
    terminalCwd,
    resolveClientWorkspaceStrategy,
    childWorktreeRepositories,
  };
}

/**
 * Lets the effect worker hand a run whose SlipJay workspace was released to
 * workspace preparation before its provider starts. Without the production
 * layer nothing is handed over, and turn start refuses the missing directory.
 */
export class ReleasedWorkspacePreparation extends Context.Reference<{
  readonly prepare: Launch["prepareReleasedWorkspace"];
}>("t3/orchestration-v2/ReleasedWorkspacePreparation", {
  defaultValue: () => ({ prepare: () => Effect.succeed(false) }),
}) {}

/** Lets the effect worker give back the workspace of a deleted thread that never ran. */
export class UnusedWorkspaceRelease extends Context.Reference<{
  readonly release: Launch["releaseUnusedWorkspace"];
}>("t3/orchestration-v2/UnusedWorkspaceRelease", {
  defaultValue: () => ({ release: () => Effect.succeed(false) }),
}) {}

export function makeWorkspaceLifecycleLayers(launchService: typeof ThreadLaunchService) {
  const layerUnusedWorkspaceRelease = Layer.effect(
    UnusedWorkspaceRelease,
    Effect.gen(function* () {
      const launch = yield* launchService;
      return { release: launch.releaseUnusedWorkspace };
    }),
  );

  const layerReleasedWorkspacePreparation = Layer.effect(
    ReleasedWorkspacePreparation,
    Effect.gen(function* () {
      const launch = yield* launchService;
      const attachments = yield* WorkspaceAttachments.WorkspaceAttachments;
      // The turn also learns which attached workspaces SlipJay has released, for example after
      // the agent's own `slipjay land`.
      return {
        prepare: Effect.fn("ReleasedWorkspacePreparation.prepare")((input) =>
          attachments
            .markReleased(input.threadId)
            .pipe(Effect.andThen(launch.prepareReleasedWorkspace(input))),
        ),
      };
    }),
  );
  return { layerUnusedWorkspaceRelease, layerReleasedWorkspacePreparation };
}
