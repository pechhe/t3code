import {
  CommandId,
  type GitCommandError,
  type TaskFolderError,
  MessageId,
  type ProjectId,
  type ThreadId,
  WorktreeMcpFailure,
  type WorktreeMcpAttachInput,
  type WorktreeMcpAttachResult,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpDetachInput,
  type WorktreeMcpDetachResult,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpSetupScriptStatus,
  type WorktreeMcpStatusResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { liveWorkspaceAttachments } from "@t3tools/shared/workspaceAttachments";
import type * as PlatformError from "effect/PlatformError";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceAttachments from "../orchestration-v2/WorkspaceAttachments.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
    readonly attach: (
      scope: McpInvocationScope,
      input: WorktreeMcpAttachInput,
    ) => Effect.Effect<WorktreeMcpAttachResult, WorktreeMcpFailure>;
    readonly detach: (
      scope: McpInvocationScope,
      input: WorktreeMcpDetachInput,
    ) => Effect.Effect<WorktreeMcpDetachResult, WorktreeMcpFailure>;
    readonly listRefs: (
      input: Omit<VcsListRefsInput, "cwd"> & {
        readonly worktreePath: string | null;
        readonly workspaceRoot: string;
      },
    ) => Effect.Effect<VcsListRefsResult, GitCommandError | PlatformError.PlatformError>;
  }
>()("t3/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/** How the handoff creates the thread's new checkout, and undoes it on failure. */
interface CheckoutPlan {
  readonly baseRef: string | null;
  readonly startedFromOrigin: boolean;
  /** Set when a repository the project only contains could not get its worktree. */
  readonly leftOutDetail?: string | undefined;
  readonly create: Effect.Effect<
    { readonly path: string; readonly branch: string | null },
    WorktreeMcpFailure
  >;
  /** Best effort: a failed removal is logged and leaves the checkout on disk. */
  readonly remove: (path: string) => Effect.Effect<void>;
  /** The thread is bound to the created checkout, so no allocation is left unsettled. */
  readonly bound?: Effect.Effect<void>;
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const workspaces = yield* WorkspaceProvider.WorkspaceProvider;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const attachments = yield* WorkspaceAttachments.WorkspaceAttachments;

  // Serializes handoffs per thread: two concurrent calls could otherwise both
  // pass the binding check and each create a worktree, leaving one untracked
  // on disk.
  const handoffThreadsInFlight = new Set<string>();
  // Serializes adoptions across threads, so two cannot both find a checkout unheld and attach it.
  const adoptions = yield* Semaphore.make(1);

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree tools act as the calling T3 thread, so they need an agent running inside T3 Code.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoffIds = (scope: McpThreadInvocationScope) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => {
        const part = (kind: string, operation: string) =>
          [kind, "mcp", encodeURIComponent(scope.thread.providerSessionId), operation, uuid].join(
            ":",
          );
        return {
          commandId: CommandId.make(part("command", "worktree-handoff")),
          continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
        };
      }),
      Effect.orDie,
    );

  const performHandoff = Effect.fn("WorktreeMcpService.performHandoff")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpHandoffInput,
  ) {
    const projection = yield* loadThread(scope);
    // The binding the handoff replaces. A thread may leave any workspace,
    // including one SlipJay has since released; the swap is compare-and-set
    // so a concurrent re-point (for example from the UI) is not overwritten.
    const previousWorktreePath = projection.thread.worktreePath;
    const bindingChanged = failure(
      "handoff_in_progress",
      `Thread '${scope.thread.threadId}' moved to another workspace during the handoff; the handoff was rolled back.`,
    );
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be handed off to a worktree.`,
      );
    }

    const project = yield* loadProject(scope, projection.thread.projectId);
    const projectCwd = project.workspaceRoot;

    if (input.worktreePath !== undefined && input.worktreePath === previousWorktreePath) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' already works in '${input.worktreePath}'.`,
      );
    }
    // A SlipJay workspace starts from the integration branch and is named after
    // the requested branch; it has no git branch of its own to check or create.
    const slipjay = (yield* workspaces.resolve(projectCwd)) === "slipjay";
    const { branch } = input;
    let checkout: CheckoutPlan;
    if (input.worktreePath !== undefined) {
      checkout = existingCheckout(
        projectCwd,
        input.worktreePath,
        slipjay,
        project.weaveRepositoryKey ?? null,
      );
    } else if (branch === undefined) {
      return yield* failure(
        "invalid_request",
        "Pass branch to create a workspace, or worktreePath to attach an existing one.",
      );
    } else {
      checkout = slipjay
        ? slipjayCheckout(
            projectCwd,
            branch,
            scope.thread.threadId,
            project.weaveRepositoryKey ?? null,
          )
        : yield* prepareGitCheckout(
            projectCwd,
            project.id,
            { ...input, branch },
            projectCommandsNowFor(scope),
          );
    }

    const ids = yield* handoffIds(scope);

    // Only creation stays interruptible. After success, protect rollback arming, binding,
    // continuation and setup from cancellation, including session detach after binding commits.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const created = yield* restore(checkout.create);
        const worktreePath = created.path;

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            const detail = errorMessage(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        // suspend: build the rollback only if cleanup actually runs.
        const removeCreatedWorktree = Effect.suspend(() => checkout.remove(worktreePath));

        const recheckAndBind = Effect.gen(function* () {
          // The projection was read before the potentially slow git work
          // above; a concurrent binding (for example from the UI) could have
          // attached the thread in the meantime. Re-check before committing so
          // the race cannot leave a second, untracked worktree.
          const recheck = yield* loadThread(scope);
          if (recheck.thread.worktreePath !== previousWorktreePath) {
            return yield* bindingChanged;
          }
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              `Thread '${scope.thread.threadId}' was archived while the worktree was being created; the handoff was rolled back.`,
            );
          }
          return yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              branch: created.branch,
              worktreePath,
              expectedWorktreePath: previousWorktreePath,
              ...(input.continuationPrompt === undefined
                ? {}
                : {
                    continuation: {
                      messageId: ids.continuationMessageId,
                      text: input.continuationPrompt,
                    },
                  }),
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause as Cause.Cause<never>)
                  : Effect.fail(
                      failure(
                        "operation_failed",
                        `Unable to re-point the thread at the worktree: ${errorMessage(Cause.squash(cause))}`,
                      ),
                    ),
              ),
            );
        }).pipe(
          // Interrupt-only causes skip the removal: the binding may have
          // committed, and force-deleting a worktree the thread now points at
          // would be worse than leaking one.
          Effect.onError((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : removeCreatedWorktree,
          ),
        );

        const bound = yield* recheckAndBind;
        yield* checkout.bound ?? Effect.void;
        const continuation: WorktreeMcpContinuationStatus =
          input.continuationPrompt === undefined
            ? { status: "skipped" }
            : {
                status: "scheduled",
                delivery: bound.storedEvents.some(
                  ({ event }) => event.type === "run.created" && event.payload.status !== "queued",
                )
                  ? "started"
                  : "queued",
              };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const runSetup = input.runSetupScript ?? input.worktreePath === undefined;
        const setupPermission = runSetup ? yield* projectCommandsNowFor(scope) : null;
        if (setupPermission === "permitted") {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              canWriteCommand: projectCommandsNowFor(scope).pipe(
                Effect.map((policy) => policy === "permitted"),
              ),
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : { status: "no-script" },
              ),
              reportFailed("worktree handoff setup script failed"),
            );
        }

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: created.branch,
          baseRef: checkout.baseRef,
          startedFromOrigin: checkout.startedFromOrigin,
          setupScript,
          continuation,
          note: `${
            continuation.status === "scheduled"
              ? "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the queued continuation prompt then starts the next turn inside the worktree with the conversation preserved. The worktree is not removed automatically when the thread is deleted."
              : "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the conversation continues inside the worktree when the thread receives its next message. Pass continuationPrompt to resume automatically. The worktree is not removed automatically when the thread is deleted."
          }${
            setupPermission === "agent-below-full-access"
              ? " Project setup scripts do not run for a handoff from a thread below Full access."
              : ""
          }${checkout.leftOutDetail === undefined ? "" : ` ${checkout.leftOutDetail}`}`,
        };
        return result;
      }),
    );
  });

  // The agent asks, so its thread's modes decide what of the project's own code runs for it:
  // as they are when each piece is about to run, since the fetch in between can take a while.
  const projectCommandsNowFor = (scope: McpThreadInvocationScope) =>
    loadThread(scope).pipe(
      Effect.map(({ thread }) =>
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
      ),
      // A thread that cannot be read might be below Full access.
      Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
    );

  const prepareGitCheckout = Effect.fn("WorktreeMcpService.prepareGitCheckout")(function* (
    projectCwd: string,
    projectId: ProjectId,
    input: WorktreeMcpHandoffInput & { readonly branch: string },
    projectCommandsNow: Effect.Effect<TaskFolders.ProjectCommands>,
  ) {
    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one.
    const taskPlan = yield* taskFolders
      .plan({ projectId })
      .pipe(asOperationFailed("Unable to read the project's repositories"));
    yield* TaskFolders.requireSomeRepository(taskPlan).pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    );
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    // The repo check runs regardless of whether baseRef was supplied, so a
    // non-repository workspace fails with an actionable error instead of an
    // opaque git failure further down.
    const localStatus = yield* gitWorkflow
      .localStatus({ cwd: projectCwd })
      .pipe(asOperationFailed("Unable to read git status"));
    if (projectIsRepository && !localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    // The git driver's errors omit stderr, so reject existing branches with an actionable error.
    // Use the complete branch list for exact existence; paginated search only adds checkout location.
    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed("Unable to list branches"))
      : [];
    if (localBranchNames.includes(input.branch)) {
      const existingRef = yield* gitWorkflow
        .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
        .pipe(
          Effect.map((result) =>
            result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      const checkoutPath = existingRef?.worktreePath ?? null;
      return yield* failure(
        "invalid_request",
        `Branch '${input.branch}' already exists${
          checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
        }. Choose a different branch name, or delete the existing branch${
          checkoutPath === null ? "" : " and its worktree"
        } first.`,
      );
    }

    let baseRef = input.baseRef;
    if (baseRef === undefined && !projectIsRepository) {
      // Each repository starts from its own default branch.
      baseRef = "HEAD";
    } else if (baseRef === undefined) {
      if (localStatus.refName === null) {
        return yield* failure(
          "invalid_request",
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = localStatus.refName;
    }

    const startFromOrigin = input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(projectId));

    let worktreeBaseRef = baseRef;
    let baseRefName = baseRef;
    let startedFromOrigin = false;
    if (startFromOrigin && projectIsRepository) {
      const remote = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(asOperationFailed(`Unable to fetch the remote base of '${baseRef}'`));
      if (remote !== null) {
        worktreeBaseRef = remote.commitSha;
        baseRefName = `refs/remotes/${remote.remoteRefName}`;
        startedFromOrigin = true;
      }
    }

    let createdTaskFolder: string | null = null;
    let leftOutDetail: string | undefined;
    return {
      baseRef,
      get startedFromOrigin() {
        return startedFromOrigin;
      },
      get leftOutDetail() {
        return leftOutDetail;
      },
      create: Effect.suspend(
        (): Effect.Effect<
          { readonly path: string; readonly branch: string | null },
          WorktreeMcpFailure
        > =>
          taskPlan === null
            ? gitWorkflow
                .createWorktree({
                  cwd: projectCwd,
                  refName: worktreeBaseRef,
                  newRefName: input.branch,
                  baseRefName,
                  path: null,
                })
                .pipe(
                  Effect.map(({ worktree }) => ({ path: worktree.path, branch: worktree.refName })),
                  asOperationFailed("Unable to create the worktree"),
                )
            : taskFolders
                .create({
                  plan: taskPlan,
                  branch: input.branch,
                  projectStart: { refName: worktreeBaseRef, baseRefName },
                  baseBranch: input.baseRef,
                  startFromOrigin,
                  projectCommands: projectCommandsNow,
                })
                .pipe(
                  Effect.map((created) => {
                    // A layout command is handed the branch name, not the fetched commit.
                    startedFromOrigin =
                      !created.laidOutByProject &&
                      (startedFromOrigin || created.repositoriesStartedFromOrigin);
                    createdTaskFolder = created.taskFolder.root;
                    leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                      created.skippedRepositories,
                    );
                    return { path: created.taskFolder.projectPath, branch: created.branch };
                  }),
                  asOperationFailed("Unable to create the worktree"),
                ),
      ),
      // Removing the worktree must succeed before deleting its freshly created
      // branch; otherwise the branch may still be checked out there.
      remove: (worktreePath: string): Effect.Effect<void> =>
        Effect.suspend((): Effect.Effect<unknown, GitCommandError | TaskFolderError> =>
          createdTaskFolder === null
            ? gitWorkflow.removeWorktree({ cwd: projectCwd, path: worktreePath, force: true }).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    gitWorkflow.deleteLocalBranch({
                      cwd: projectCwd,
                      refName: input.branch,
                      force: true,
                    }),
                  ),
                ),
              )
            : taskFolders.remove({
                root: createdTaskFolder,
                force: true,
                forget: true,
                projectCommands: projectCommandsNow,
                deleteBranch: input.branch,
              }),
        ).pipe(Effect.ignoreCause({ log: true })),
    } satisfies CheckoutPlan;
  });

  // An existing checkout already belongs to whoever made it, so a failed
  // handoff leaves it in place.
  const existingCheckout = (
    projectCwd: string,
    worktreePath: string,
    slipjay: boolean,
    forgeProject: string | null,
  ): CheckoutPlan => ({
    baseRef: null,
    startedFromOrigin: false,
    create: Effect.gen(function* () {
      if (!(yield* workspaces.contains(projectCwd, worktreePath))) {
        return yield* failure(
          "invalid_request",
          `'${worktreePath}' is not a checkout of the project's repository.`,
        );
      }
      // A SlipJay workspace has no branch of its own, like one allocated here.
      if (slipjay) {
        // Refused rather than adopted: the workspace may still hold another project's record.
        yield* workspaces
          .recordForgeProject({
            projectRoot: projectCwd,
            workspacePath: worktreePath,
            forgeProject,
          })
          .pipe(Effect.mapError((error) => failure("operation_failed", error.message)));
        return { path: worktreePath, branch: null };
      }
      const status = yield* gitWorkflow
        .localStatus({ cwd: worktreePath })
        .pipe(asOperationFailed("Unable to read the worktree's status"));
      return { path: worktreePath, branch: status.refName };
    }),
    remove: () => Effect.void,
  });

  const slipjayCheckout = (
    projectCwd: string,
    task: string,
    threadId: ThreadId,
    forgeProject: string | null,
  ): CheckoutPlan => {
    let attemptId: string | null = null;
    const settled = Effect.suspend(() =>
      attemptId === null ? Effect.void : workspaces.settled(attemptId),
    );
    return {
      baseRef: null,
      startedFromOrigin: false,
      create: workspaces
        .allocate({
          projectRoot: projectCwd,
          task,
          owner: { kind: "mcp", ref: threadId },
          ...(forgeProject ? { forgeProject } : {}),
        })
        .pipe(
          Effect.map((allocation) => {
            attemptId = allocation.attemptId;
            return { path: allocation.workspacePath, branch: null };
          }),
          Effect.mapError((error) => failure("operation_failed", error.message)),
        ),
      // A release that fails leaves the intent for the next reconcile to settle.
      remove: (workspacePath) =>
        workspaces
          .release({ projectRoot: projectCwd, path: workspacePath })
          .pipe(Effect.andThen(settled), Effect.ignoreCause({ log: true })),
      bound: settled,
    };
  };

  // uninterruptibleMask: the guard acquisition and the registration of the releasing finalizer
  // happen with no interruptible gap in between. An interrupt landing between a bare add() and
  // the start of an ensured effect would otherwise leak the guard entry and block every future
  // workspace change for this thread until restart.
  const oneAtATime = <A>(
    scope: McpThreadInvocationScope,
    effect: Effect.Effect<A, WorktreeMcpFailure>,
  ): Effect.Effect<A, WorktreeMcpFailure> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (handoffThreadsInFlight.has(scope.thread.threadId)) {
          return Effect.fail(
            failure(
              "handoff_in_progress",
              `A workspace change is already in progress for thread '${scope.thread.threadId}'.`,
            ),
          );
        }
        handoffThreadsInFlight.add(scope.thread.threadId);
        return restore(effect).pipe(
          Effect.ensuring(Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId))),
        );
      }),
    );

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      return yield* oneAtATime(scope, performHandoff(scope, input));
    },
  );

  // An adopted checkout's project, when the agent names only its path: the registered project
  // whose repository holds it.
  const projectHolding = Effect.fn("WorktreeMcpService.projectHolding")(function* (
    worktreePath: string,
  ) {
    const all = yield* projects.listShells().pipe(asOperationFailed("Unable to read projects"));
    const matches = yield* Effect.filter(all, (project) =>
      workspaces.contains(project.workspaceRoot, worktreePath),
    );
    if (matches.length === 0)
      return yield* failure(
        "invalid_request",
        `'${worktreePath}' is not a checkout of any registered project's repository.`,
      );
    if (matches.length > 1)
      return yield* failure(
        "invalid_request",
        `'${worktreePath}' is in a repository several projects are registered in (${matches.map((project) => project.id).join(", ")}); pass projectId.`,
      );
    return matches[0]!.id;
  });

  const performAttach = Effect.fn("WorktreeMcpService.performAttach")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpAttachInput,
  ) {
    const projection = yield* loadThread(scope);
    if (projection.thread.archivedAt !== null)
      return yield* failure("invalid_request", `Thread '${scope.thread.threadId}' is archived.`);
    const projectId =
      input.projectId ??
      (input.worktreePath === undefined
        ? yield* failure("invalid_request", "Pass projectId, or worktreePath to adopt a checkout.")
        : yield* projectHolding(input.worktreePath));
    const project = yield* loadProject(scope, projectId);
    if (projectId === projection.thread.projectId)
      return yield* failure(
        "invalid_request",
        "That is this thread's own project; use t3_worktree_handoff to change its primary workspace.",
      );
    // A workspace SlipJay released since the last turn frees its project's slot.
    yield* attachments.markReleased(scope.thread.threadId);
    const held = liveWorkspaceAttachments((yield* loadThread(scope)).thread).find(
      (attachment) => attachment.projectId === projectId,
    );
    if (held !== undefined)
      return yield* failure(
        "invalid_request",
        `This thread already holds ${held.workspacePath} in project ${projectId}; detach it first.`,
      );
    const projectCwd = project.workspaceRoot;
    const slipjay = (yield* workspaces.resolve(projectCwd)) === "slipjay";
    const adopted = input.worktreePath ?? (input.root === true ? projectCwd : undefined);
    let checkout: CheckoutPlan;
    if (adopted !== undefined) {
      checkout =
        adopted === projectCwd
          ? {
              baseRef: null,
              startedFromOrigin: false,
              create: gitWorkflow.localStatus({ cwd: projectCwd }).pipe(
                Effect.map((status) => ({ path: projectCwd, branch: status.refName })),
                asOperationFailed("Unable to read the project checkout's status"),
              ),
              remove: () => Effect.void,
            }
          : existingCheckout(projectCwd, adopted, slipjay, project.weaveRepositoryKey ?? null);
    } else if (input.branch === undefined) {
      return yield* failure(
        "invalid_request",
        "Pass branch to create a workspace, worktreePath to adopt a checkout, or root to adopt the project's main checkout.",
      );
    } else {
      checkout = slipjay
        ? slipjayCheckout(
            projectCwd,
            input.branch,
            scope.thread.threadId,
            project.weaveRepositoryKey ?? null,
          )
        : yield* prepareGitCheckout(
            projectCwd,
            project.id,
            { ...input, branch: input.branch },
            projectCommandsNowFor(scope),
          );
    }
    const ids = yield* handoffIds(scope);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const record = Effect.gen(function* () {
          if (adopted !== undefined) {
            const holders = yield* attachments.holders({
              workspacePath: adopted,
              threadId: scope.thread.threadId,
            });
            if (holders.length > 0)
              return yield* failure(
                "invalid_request",
                `'${adopted}' is attached to another thread (${holders.join(", ")}).`,
              );
          }
          const created = yield* restore(checkout.create);
          yield* threadManagement
            .dispatch({
              type: "thread.workspace-attachment.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              change: {
                action: "attach",
                attachment: {
                  projectId,
                  workspacePath: created.path,
                  branch: created.branch,
                  origin: adopted === undefined ? "allocated" : "adopted",
                },
              },
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "invalid_request",
                  `Unable to attach the workspace: ${errorMessage(error)}`,
                ),
              ),
              Effect.onError((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.suspend(() => checkout.remove(created.path)),
              ),
            );
          yield* checkout.bound ?? Effect.void;
          return created;
        });
        const created = yield* adopted === undefined ? record : adoptions.withPermits(1)(record);
        yield* vcsStatusBroadcaster
          .refreshStatus(created.path)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);
        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const runSetup = input.runSetupScript ?? adopted === undefined;
        const setupPermission = runSetup ? yield* projectCommandsNowFor(scope) : null;
        if (setupPermission === "permitted") {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId,
              projectCwd,
              worktreePath: created.path,
              canWriteCommand: projectCommandsNowFor(scope).pipe(
                Effect.map((policy) => policy === "permitted"),
              ),
              project: { id: project.id, workspaceRoot: projectCwd, scripts: project.scripts },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : result.status === "skipped-for-link"
                    ? { status: "skipped" }
                    : { status: "no-script" },
              ),
              Effect.catchCause((cause) =>
                Effect.succeed<WorktreeMcpSetupScriptStatus>({
                  status: "failed",
                  detail: errorMessage(Cause.squash(cause)),
                }),
              ),
            );
        }
        const attachment = liveWorkspaceAttachments((yield* loadThread(scope)).thread).find(
          (candidate) => candidate.workspacePath === created.path,
        );
        if (attachment === undefined)
          return yield* failure("operation_failed", "The attachment was not recorded.");
        return { attachment, setupScript } satisfies WorktreeMcpAttachResult;
      }),
    );
  });

  const attach: WorktreeMcpService["Service"]["attach"] = Effect.fn("WorktreeMcpService.attach")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      return yield* oneAtATime(scope, performAttach(scope, input));
    },
  );

  const detach: WorktreeMcpService["Service"]["detach"] = Effect.fn("WorktreeMcpService.detach")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const before = (yield* loadThread(scope)).thread.workspaceAttachments?.find(
        (attachment) => attachment.workspacePath === input.workspacePath,
      );
      yield* oneAtATime(
        scope,
        attachments
          .detach({ threadId: scope.thread.threadId, workspacePath: input.workspacePath })
          .pipe(
            Effect.mapError((error) =>
              failure(
                error.reason === "failed" ? "operation_failed" : "invalid_request",
                error.message,
              ),
            ),
          ),
      );
      return {
        released: before?.origin === "allocated" && before.releasedAt === null,
      } satisfies WorktreeMcpDetachResult;
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(project.id);
      const { worktreePath, branch: recordedBranch } = projection.thread;
      // The record follows HEAD only while a client watches it or at turn end; ask Git instead.
      const checkedOutBranch =
        worktreePath === null
          ? null
          : yield* gitWorkflow.currentBranch(worktreePath).pipe(Effect.orElseSucceed(() => null));
      if (
        worktreePath !== null &&
        checkedOutBranch !== null &&
        checkedOutBranch !== recordedBranch
      ) {
        // Publishing the branch lets WorktreeBranchSync update every thread on this worktree.
        yield* vcsStatusBroadcaster.refreshAfterCheckout(worktreePath);
      }

      const result: WorktreeMcpStatusResult = {
        attached: worktreePath !== null,
        worktreePath,
        branch: checkedOutBranch ?? recordedBranch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
        attachments: projection.thread.workspaceAttachments ?? [],
      };
      return result;
    },
  );

  const listRefs: WorktreeMcpService["Service"]["listRefs"] = Effect.fn(
    "WorktreeMcpService.listRefs",
  )(function* ({ worktreePath, workspaceRoot, ...refs }) {
    // Storage cleanup removes a worktree but keeps its path on the thread.
    const cwd =
      worktreePath !== null && (yield* fileSystem.exists(worktreePath))
        ? worktreePath
        : workspaceRoot;
    return yield* gitWorkflow.listRefs({ ...refs, cwd });
  });

  return WorktreeMcpService.of({ handoff, status, listRefs, attach, detach });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
  | WorkspaceProvider.WorkspaceProvider
  | WorkspaceAttachments.WorkspaceAttachments
> = Layer.effect(WorktreeMcpService, make);
