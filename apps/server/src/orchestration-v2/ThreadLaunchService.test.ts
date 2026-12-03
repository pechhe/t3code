import { layerNonSlipJay } from "./testkit/runWorkspaceCustody.ts";
import * as RunCustody from "./RunWorkspaceCustody.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ChatAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  AgentTaskBinding,
  EnvironmentId,
  GitCommandError,
  MessageId,
  RunId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  OrchestrationV2ThreadProjectionJson,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  TextGenerationError,
  ServerSettingsError,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ReleaseApprovals from "../releases/ReleaseApprovals.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ProviderSessionWarmup from "./ProviderSessionWarmup.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const decodeAgentTaskBinding = Schema.decodeSync(AgentTaskBinding);
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

interface HarnessOptions {
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  /** The project allocates its workspaces through SlipJay. */
  readonly slipjay?: boolean;
  readonly allocateWorkspace?: WorkspaceProvider.WorkspaceProvider["Service"]["allocate"];
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  /** Records the provider warm-up a launch asks for, in order. */
  readonly warmupCalls?: Array<string>;
  /** Records custody admissions and endings, in order. */
  readonly custodyCalls?: Array<string>;
  /** Signals each custody admission as it starts, and holds it until `gate` opens. */
  readonly admitHold?: {
    readonly started: Deferred.Deferred<void>;
    readonly gate: Deferred.Deferred<void>;
  };
  /** Runs after each recorded custody settle. */
  readonly onSettle?: Effect.Effect<void>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

type AllocateInput = Parameters<WorkspaceProvider.WorkspaceProvider["Service"]["allocate"]>[0];

const allocated = (
  workspacePath: string,
  created: boolean | null = true,
  issue: number | null = null,
) => ({
  workspacePath,
  created,
  issue,
  attemptId: `attempt:${workspacePath}`,
});

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const allocateWorkspace = vi.fn(
    options.allocateWorkspace ??
      ((_input: Parameters<WorkspaceProvider.WorkspaceProvider["Service"]["allocate"]>[0]) =>
        Effect.succeed(allocated("/slipjay/workspaces/build-the-feature"))),
  );
  const releaseWorkspace = vi.fn(
    (_input: Parameters<WorkspaceProvider.WorkspaceProvider["Service"]["release"]>[0]) =>
      Effect.void,
  );
  const recordForgeProjectMock = vi.fn(
    (_input: { projectRoot: string; workspacePath: string; forgeProject: string | null }) =>
      Effect.void,
  );
  const settleWorkspace = vi.fn((_attemptId: string) => Effect.void);
  const abandonWorkspace = vi.fn((_attemptId: string) => Effect.void);
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  // Workspaces exist unless a test releases them.
  const releasedPaths = new Set<string>();
  const recreatedPaths = new Set<string>();
  const layerExternalServices = Layer.mergeAll(
    FileSystem.layerNoop({
      exists: (path) => Effect.sync(() => recreatedPaths.has(path) || !releasedPaths.has(path)),
    }),
    Path.layer,
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      recordWeaveSync: () => Effect.die("unused"),
      recordWeaveUnregistered: () => Effect.die("unused"),
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.warmupCalls === undefined
      ? Layer.empty
      : Layer.succeed(ProviderSessionWarmup.ProviderSessionWarmup, {
          warm: (threadId, { captureBaseline }) =>
            Effect.sync(
              () =>
                void options.warmupCalls!.push(
                  `warm:${threadId}${captureBaseline ? ":with-baseline" : ""}`,
                ),
            ),
          release: (threadId) =>
            Effect.sync(() => void options.warmupCalls!.push(`release:${threadId}`)),
        }),
    Layer.succeed(WorkspaceProvider.WorkspaceProvider, {
      resolve: () => Effect.succeed(options.slipjay === true ? "slipjay" : "git-worktree"),
      allocate: allocateWorkspace,
      recordForgeProject: recordForgeProjectMock,
      settled: settleWorkspace,
      abandon: abandonWorkspace,
      reconcile: () => Effect.void,
      release: releaseWorkspace,
      contains: (_, workspacePath) => Effect.succeed(!releasedPaths.has(workspacePath)),
      remove: removeWorktree,
    }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        scratchRoot: Effect.succeedNone,
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      options.custodyCalls === undefined
        ? layerNonSlipJay
        : Layer.succeed(RunCustody.RunWorkspaceCustody, {
            admit: ({ runId }) =>
              Effect.sync(() => void options.custodyCalls!.push(`admit:${runId}`)).pipe(
                Effect.andThen(
                  options.admitHold === undefined
                    ? Effect.void
                    : Deferred.succeed(options.admitHold.started, undefined).pipe(
                        Effect.andThen(Deferred.await(options.admitHold.gate)),
                      ),
                ),
              ),
            register: () => Effect.void,
            acknowledge: () => Effect.void,
            settle: (runId) =>
              Effect.sync(() => void options.custodyCalls!.push(`settle:${runId}`)).pipe(
                Effect.andThen(options.onSettle ?? Effect.void),
              ),
            endAdmission: (runId) =>
              Effect.sync(() => void options.custodyCalls!.push(`end:${runId}`)),
            recover: () => Effect.void,
            reconcileDeliveries: Effect.void,
          }),
    ),
    Layer.provide(
      Layer.mergeAll(
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerOrchestrator,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ),
    createWorktree,
    removeWorktree,
    allocateWorkspace,
    releaseWorkspace,
    settleWorkspace,
    abandonWorkspace,
    releasedPaths,
    recreatedPaths,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
  readonly agentTask?: AgentTaskBinding;
}) {
  return {
    commandId: CommandId.make(input.command),
    threadId: ThreadId.make(input.thread),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    // A client draft's root only means no checkout was chosen.
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    rootIsDefault: input.workspace === undefined,
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
    ...(input.agentTask === undefined ? {} : { agentTask: input.agentTask }),
  };
}

function managedTaskBinding(workspacePath: string) {
  return decodeAgentTaskBinding({
    role: "implementer",
    taskClass: "non-ui",
    workId: "launch-managed-work",
    attemptId: "launch-managed-attempt",
    workspacePath,
    requestFingerprint: "a".repeat(64),
    policyHash: "b".repeat(64),
    policyRevision: "test-policy",
    briefHash: "c".repeat(64),
    sourceAccess: "scoped-write",
    toolProfile: "implementation",
    requested: modelSelection,
    assigned: modelSelection,
    effective: modelSelection,
  });
}

function waitForThreadProjection<E, R>(
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
  predicate: () => Effect.Effect<boolean, E, R>,
) {
  return Effect.gen(function* () {
    if (yield* predicate()) return;
    yield* threads
      .streamStoredEventsFrom({ threadId })
      .pipe(Stream.mapEffect(predicate), Stream.filter(Boolean), Stream.runHead);
  });
}

it.effect.each(
  (["new", "existing"] as const).flatMap((target) =>
    (["user", "agent"] as const).map((createdBy) => ({ target, createdBy })),
  ),
)(
  "attributes $createdBy-configured automations in $target threads without changing their prompt",
  ({ target, createdBy }) => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const existing =
        target === "existing"
          ? yield* launches.launch(
              launchInput({ command: "command:existing", thread: "thread:existing" }),
            )
          : null;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:attribution"),
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: existing?.threadId ?? null,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "succeeded");
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      const thread =
        projectThreads.find((candidate) => candidate.id === existing?.threadId) ??
        projectThreads[0];
      assert.isDefined(thread);
      assert.equal(result.threadId, thread!.id);
      const projection = yield* threads.getThreadProjection(thread!.id);
      const wire = yield* encodeThreadProjection(projection);
      assert.equal(wire.messages[0]?.text, task.prompt);
      assert.equal(wire.messages[0]?.scheduledTaskId, task.id);
      assert.equal(wire.messages[0]?.createdBy, createdBy);
      const turnItem = wire.turnItems.find(
        (item): item is Extract<typeof item, { type: "user_message" }> =>
          item.type === "user_message",
      );
      assert.equal(turnItem?.text, task.prompt);
      assert.equal(turnItem?.scheduledTaskId, task.id);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect("runs a scheduled root task on a SlipJay project's root without a workspace", () => {
  const harness = makeHarness({ slipjay: true });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:slipjay-root"),
      title: "Hourly audit",
      prompt: "Audit the main checkout.",
      enabled: false,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    });
    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.isDefined(thread);
    assert.isNull((yield* threads.getThreadProjection(thread!.id)).thread.worktreePath);
    assert.isEmpty(harness.allocateWorkspace.mock.calls);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(harness.layer, layerScheduledTasks).pipe(
        Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest())),
      ),
    ),
  );
});

const forgeItemStrategy = { type: "worktree", baseRef: "HEAD", forgeItem: 42 } as const;

function scheduledForgeItemHarness(options: { readonly slipjay: boolean }) {
  const harness = makeHarness(options);
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
      ),
    ),
  );
  const upsert = Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    return (yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:build-item"),
      title: "Item audit",
      prompt: "Audit the item.",
      enabled: false,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId: null,
      workspaceStrategy: forgeItemStrategy,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    })).task;
  });
  return { harness, layer: Layer.mergeAll(harness.layer, layerScheduledTasks), upsert };
}

it.effect("refuses a Build item launch outside a SlipJay project before creating anything", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const error = yield* launches
      .launch(
        launchInput({
          command: "command:launch:build-item-plain",
          thread: "thread:launch:build-item-plain",
          message: "Work on the item",
          workspace: forgeItemStrategy,
        }),
      )
      .pipe(Effect.flip);
    assert.equal(error._tag, "ThreadLaunchForgeItemError");
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:build-item-plain")));
    assert.isEmpty(harness.createWorktree.mock.calls);
    assert.isEmpty(harness.allocateWorkspace.mock.calls);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "refuses a Build item launch in a Scratch project instead of starting a plain thread",
  () => {
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(id === projectId),
        folderForThread: () => Effect.succeedSome("/scratch/folder"),
      }),
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const error = yield* launches
        .launch(
          launchInput({
            command: "command:launch:build-item-scratch",
            thread: "thread:launch:build-item-scratch",
            workspace: forgeItemStrategy,
          }),
        )
        .pipe(Effect.flip);
      assert.equal(error._tag, "ThreadLaunchForgeItemError");

      // Saving keeps the Build item, so a run is refused too.
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:build-item-scratch"),
        title: "Item audit",
        prompt: "Audit the item.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        workspaceStrategy: forgeItemStrategy,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      assert.deepEqual(task.workspaceStrategy, forgeItemStrategy);
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isEmpty(yield* threads.listProjectThreads({ projectId, includeSubagents: false }));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(harness.layer, layerScheduledTasks).pipe(
          Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest())),
        ),
      ),
    );
  },
);

it.effect("releases attachments claimed for a launch the Build item check refuses", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-build-item-intake-",
  }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const error = yield* ThreadMessageIntake.launchThread({
      ...launchInput({
        command: "intake-build-item",
        thread: "intake-build-item-thread",
        workspace: forgeItemStrategy,
      }),
      initialMessage: {
        messageId: MessageId.make("intake-build-item-first"),
        text: "Work on the item",
        attachments: [attachment],
      },
    }).pipe(Effect.flip);
    assert.equal(error._tag, "ThreadLaunchForgeItemError");
    // Only the upload remains: the durable copy made for the launch is gone.
    assert.deepEqual(yield* fs.readDirectory(config.attachmentsDir), [
      pendingPath.slice(config.attachmentsDir.length + 1),
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(harness.layer, layerFiles).pipe(
        Layer.provideMerge(
          Layer.mergeAll(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
        ),
      ),
    ),
  );
});

it.effect("leaves delegated tasks and workflow agent steps out of the top-level list", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* launches.launch(
      launchInput({ command: "command:top-level", thread: "thread:top-level" }),
    );
    const delegated = yield* launches.launch({
      ...launchInput({ command: "command:delegated", thread: "thread:delegated" }),
      createdBy: "agent",
      creationSource: "mcp",
      linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:linked"),
        threadId: ThreadId.make("thread:remote-parent"),
        title: "Remote parent",
      },
    });
    const workflowStep = yield* launches.launch({
      ...launchInput({ command: "command:workflow-step", thread: "thread:workflow-step" }),
      createdBy: "system",
      creationSource: "server",
      workflowRun: {
        environmentId: EnvironmentId.make("environment:local"),
        runId: "run:1",
        workflow: "review",
        step: "agent",
      },
    });
    const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.deepEqual(
      listed.map((thread) => thread.id),
      [ThreadId.make("thread:top-level")],
    );
    const all = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
    assert.includeMembers(
      all.map((thread) => thread.id),
      [delegated.threadId, workflowStep.threadId],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:switched", thread: "thread:switched" }),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:switched"),
      title: "Hourly check",
      prompt: "Check on the delegated workers.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:switch-selection"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });

    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    const run = projection.runs.find((item) => item.id === message?.runId);
    assert.deepStrictEqual(run?.modelSelection, claudeModelSelection);
    assert.deepStrictEqual(projection.thread.modelSelection, claudeModelSelection);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
});

it.effect(
  "refuses a scheduled Build item run outside a SlipJay project with the same error",
  () => {
    const scheduled = scheduledForgeItemHarness({ slipjay: false });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const task = yield* scheduled.upsert;
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.include(
        result.task.lastRunError,
        "forgeItem picks the item's SlipJay workspace: use it in a project with slipjay.json.",
      );
      assert.isNull(result.threadId);
      assert.isEmpty(yield* threads.listProjectThreads({ projectId, includeSubagents: false }));
      assert.isEmpty(scheduled.harness.createWorktree.mock.calls);
      assert.isEmpty(scheduled.harness.allocateWorkspace.mock.calls);
    }).pipe(
      Effect.provide(
        scheduled.layer.pipe(Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest()))),
      ),
    );
  },
);

it.effect("runs a scheduled Build item task in that item's SlipJay workspace", () => {
  const scheduled = scheduledForgeItemHarness({ slipjay: true });
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const task = yield* scheduled.upsert;
    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    // Preparation runs after the launch is accepted.
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* waitForThreadProjection(threads, result.threadId!, () =>
      Effect.succeed(scheduled.harness.allocateWorkspace.mock.calls.length > 0),
    );
    assert.deepEqual(
      scheduled.harness.allocateWorkspace.mock.calls.map(([input]) => input.issue),
      [{ number: 42, mode: "resume" }],
    );
  }).pipe(
    Effect.provide(
      scheduled.layer.pipe(Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest()))),
    ),
  );
});

it.effect.each(["slipjay", "git", "scratch"] as const)(
  "starts an unbound scheduled run in a %s project where a new thread does, with no main branch",
  (kind) => {
    const folder = "/scratch/folder";
    const harness = makeHarness({
      slipjay: kind === "slipjay",
      ...(kind === "scratch"
        ? {
            managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: (id) => Effect.succeed(id === projectId),
              folderForThread: () => Effect.succeedSome(folder),
            }),
          }
        : {}),
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:unbound-default"),
        title: "Agent audit",
        prompt: "Audit the project.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        // What schedule_task stores for an unbound task.
        workspaceStrategy: { type: "root", rootIsDefault: true },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "succeeded");
      const direct = yield* launches.launch(
        launchInput({ command: "command:unbound-default:direct", thread: "thread:direct" }),
      );
      const worktreeOf = (threadId: ThreadId) =>
        threads.getThreadProjection(threadId).pipe(Effect.map(({ thread }) => thread.worktreePath));
      if (kind === "slipjay") {
        for (const threadId of [result.threadId!, direct.threadId]) {
          yield* waitForThreadProjection(threads, threadId, () =>
            worktreeOf(threadId).pipe(Effect.map((path) => path !== null)),
          );
        }
      }
      assert.deepEqual(
        [yield* worktreeOf(result.threadId!), yield* worktreeOf(direct.threadId)],
        kind === "slipjay"
          ? ["/slipjay/workspaces/build-the-feature", "/slipjay/workspaces/build-the-feature"]
          : kind === "scratch"
            ? [folder, folder]
            : [null, null],
      );
      assert.isEmpty(harness.createWorktree.mock.calls);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(harness.layer, layerScheduledTasks).pipe(
          Layer.provideMerge(Layer.mergeAll(ManagedPolicy.layerTest())),
        ),
      ),
    );
  },
);

it.effect(
  "returns no dispatched thread when sending an automation to a missing thread fails",
  () => {
    const harness = makeHarness();
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
          ManagedPolicy.layerTest(),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:missing", thread: "thread:missing" }),
      );
      const { task } = yield* tasks.upsert({
        title: "Daily audit",
        prompt: "Audit performance and crashes.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:missing:delete"),
        threadId,
      });
      const result = yield* tasks.runNow({ id: task.id });
      assert.equal(result.task.lastRunStatus, "failed");
      assert.isNull(result.threadId);
      assert.equal(result.task.threadId, threadId);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:switched", thread: "thread:switched" }),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("scheduled-task:switched"),
      title: "Hourly check",
      prompt: "Check on the delegated workers.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("command:switch-selection"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });

    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    const run = projection.runs.find((item) => item.id === message?.runId);
    assert.deepStrictEqual(run?.modelSelection, claudeModelSelection);
    assert.deepStrictEqual(projection.thread.modelSelection, claudeModelSelection);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
});

it.effect("retains automation and sender attribution while a message waits in the queue", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:automation:queue",
        thread: "thread:automation:queue",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const scheduledTaskId = ScheduledTaskId.make("scheduled-task:queued");
    const senderThreadId = ThreadId.make("thread:agent-sender");
    const queued = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued"),
      scheduledTaskId,
      senderThreadId,
      text: "Run the audit",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(queued.delivery, "queued");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.id === queued.message.id);
    assert.equal(message?.scheduledTaskId, scheduledTaskId);
    assert.equal(message?.senderThreadId, senderThreadId);
    assert.equal(message?.text, "Run the audit");
    // A fresh send queues instead of steering, so it needs no steerable run.
    const fresh = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:automation:queued-fresh"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:automation:queued-fresh"),
      text: "Start over",
      attachments: [],
      mode: "steer",
      freshContext: true,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(fresh.delivery, "queued");
    assert.isTrue(fresh.run.freshContext);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a run asked for a result stores what its agent submits once it fits the schema", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  const outputSchema = {
    type: "object",
    properties: { verdict: { enum: ["merge", "fix-first"] } },
    required: ["verdict"],
  };
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput({
      command: "command:output:launch",
      thread: "thread:output",
      message: "Review it",
      workspace: { type: "worktree", baseRef: "main" },
    });
    const launched = yield* launches.launch({
      ...input,
      initialMessage: { ...input.initialMessage!, outputSchema },
    });
    const submit = (command: string, json: string) =>
      threads.submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make(command),
        json,
      });

    const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
    assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
    // What did not fit is kept as the cause, for the agent that wrote it and nobody's logs.
    assert.equal(rejected.message, "The result does not match the schema.");
    assert.include(
      String((rejected as { cause?: { message?: string } }).cause?.message),
      "verdict",
    );
    const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
    assert.include(unparsed.message, "not valid JSON");

    const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
    const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
      (run) => run.id === accepted.runId,
    );
    assert.deepStrictEqual(stored?.outputSchema, outputSchema);
    // Kept as submitted, including what the schema does not name.
    assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

    // Asking for a result never joins the running turn, and a plain turn has nothing to submit to.
    const next = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make("command:output:next"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:output:next"),
      text: "Review it again",
      attachments: [],
      mode: "steer",
      outputSchema,
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.equal(next.delivery, "queued");
    assert.deepStrictEqual(next.run.outputSchema, outputSchema);
    assert.isUndefined(next.run.output);
    const unusable = yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make("command:output:unusable"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:unusable"),
        text: "Review it again",
        attachments: [],
        mode: "queue",
        outputSchema: { $ref: "#/$defs/Missing" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(unusable));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a run that was not asked for a result rejects a submission", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:no-output:launch",
        thread: "thread:no-output",
        message: "Just talk",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    const rejected = yield* threads
      .submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make("command:no-output:submit"),
        json: "{}",
      })
      .pipe(Effect.flip);
    assert.include(rejected.message, "not asked for a result");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("records its launcher's watch before the first message", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const lead = yield* launches.launch(
      launchInput({ command: "command:watch:lead", thread: "thread:watch:lead" }),
    );
    const worker = yield* launches.launch({
      ...launchInput({
        command: "command:watch:worker",
        thread: "thread:watch:worker",
        message: "Fix it",
      }),
      watchedBy: lead.threadId,
    });
    const shell = yield* threads.getThreadShell(lead.threadId);
    assert.deepEqual(
      shell?.parkedWaits?.map((watch) =>
        watch.target.kind === "thread" ? watch.target.threadId : undefined,
      ),
      [worker.threadId],
    );
    const [launchedWait] = shell?.parkedWaits ?? [];
    assert.isDefined(launchedWait?.givesUpAt);
    assert.isDefined(launchedWait?.expectedAt);
    assert.isTrue(worker.projection.runs.length > 0);

    // A launch whose first message is refused never runs, so it leaves no watch behind. The
    // worker runs above its caller's limit, so its message is refused after the watch is recorded.
    const limited = yield* launches.launch({
      ...launchInput({ command: "command:watch:limited", thread: "thread:watch:limited" }),
      runtimeMode: "approval-required",
    });
    const refused = yield* launches
      .launch({
        ...launchInput({
          command: "command:watch:refused",
          thread: "thread:watch:refused",
          message: "Fix it",
        }),
        watchedBy: limited.threadId,
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        }),
        Effect.exit,
      );
    assert.isTrue(Exit.isFailure(refused));
    assert.isEmpty((yield* threads.getThreadShell(limited.threadId))?.parkedWaits ?? []);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("provisions independent launches concurrently instead of behind a global semaphore", () =>
  Effect.gen(function* () {
    const setupCount = yield* Ref.make(0);
    const bothEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Ref.updateAndGet(setupCount, (count) => count + 1).pipe(
          Effect.tap((count) =>
            count === 2 ? Deferred.succeed(bothEntered, undefined) : Effect.void,
          ),
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const results = yield* Effect.all(
        [
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-a",
              thread: "thread:launch:concurrent-a",
              message: "First",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
          launches.launch(
            launchInput({
              command: "command:launch:concurrent-b",
              thread: "thread:launch:concurrent-b",
              message: "Second",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        results.map((result) => result.projection.runs[0]?.status),
        ["preparing", "preparing"],
      );
      yield* Deferred.await(bothEntered);
      assert.equal(yield* Ref.get(setupCount), 2);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([" /COMPACT "])(
  "uses the first conversation message for a title after %s",
  (nativeCommand) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const launched = yield* launches.launch({
          ...launchInput({
            command: "compact-title",
            thread: "compact-title-thread",
            message: nativeCommand,
          }),
          generateTitle: true,
        });
        assert.isUndefined(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration,
        );
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.lastVisitedAt);
        assert.isFalse(
          (yield* outbox.listByCommandId(CommandId.make("compact-title"))).some(
            (effect) => effect.request.type === "thread-title.generate",
          ),
        );
        const commandId = CommandId.make("compact-title-conversation");
        const messageId = MessageId.make("compact-title-conversation-message");
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId,
          createdBy: "user",
          creationSource: "web",
          text: "Fix the failing parser",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).thread.titleRegeneration
            ?.requestId,
          commandId,
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId))
            .filter((effect) => effect.request.type === "thread-title.generate")
            .map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "initial", messageId } }],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps native maintenance commands out of steering and restart messages", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      for (const scenario of [
        {
          name: "compact-steer",
          first: "Fix the parser",
          next: " /COMPACT ",
          mode: "steer_active",
        },
        {
          name: "compact-restart",
          first: "Fix the parser",
          next: "/compact",
          mode: "restart_active",
        },
        {
          name: "logout-steer",
          first: "Fix the parser",
          next: "/logout",
          mode: "steer_active",
        },
        {
          name: "logout-restart",
          first: "Fix the parser",
          next: "/logout",
          mode: "restart_active",
        },
        {
          name: "steer-logout",
          first: "/logout",
          next: "Continue with the parser",
          mode: "steer_active",
        },
        {
          name: "steer-compaction",
          first: "/compact",
          next: "Continue with the parser",
          mode: "steer_active",
        },
      ] as const) {
        const launched = yield* launches.launch(
          launchInput({
            command: `${scenario.name}:launch`,
            thread: scenario.name,
            message: scenario.first,
          }),
        );
        const before = yield* threads.getThreadProjection(launched.threadId);
        const targetRun = before.runs[0];
        if (targetRun === undefined) return yield* Effect.die("Launch must create a run");
        const commandId = CommandId.make(`${scenario.name}:message`);
        const dispatch = threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId: launched.threadId,
          messageId: MessageId.make(`${scenario.name}:message`),
          createdBy: "user",
          creationSource: "web",
          text: scenario.next,
          attachments: [],
          dispatchMode: { type: scenario.mode, targetRunId: targetRun.id },
        });
        if (scenario.mode === "steer_active") {
          yield* dispatch;
          const queued = (yield* threads.getThreadProjection(launched.threadId)).runs[1];
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.userMessageId, MessageId.make(`${scenario.name}:message`));
          continue;
        }
        const failure = yield* dispatch.pipe(Effect.flip);
        assert.include(
          String(failure.cause).toLowerCase(),
          scenario.name.includes("logout") ? "sign" : "context compaction",
        );
        const after = yield* threads.getThreadProjection(launched.threadId);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.thread.titleRegeneration, before.thread.titleRegeneration);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("arms durable title generation after accepting the first message", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateTitle: (input) =>
        Effect.succeed({
          title: input.previousTitle === undefined ? "Generated title" : "Regenerated title",
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const input = {
        ...launchInput({
          command: "command:launch:title-generation",
          thread: "thread:launch:title-generation",
          message: "Generate my title",
        }),
        title: "Generate my title",
        generateTitle: true,
      };
      const launched = yield* launches.launch(input);
      const generationCommandId = input.commandId;

      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.title, "Generate my title");
      assert.equal(projection.thread.titleRegeneration?.requestId, generationCommandId);
      assert.deepEqual(
        (yield* outbox.listByCommandId(generationCommandId)).map((effect) => effect.request),
        [
          {
            type: "thread-title.generate",
            kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
          },
        ],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: generationCommandId,
        kind: { type: "initial", messageId: MessageId.make("Generate my title:id") },
      });
      const generated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(generated.thread.title, "Generated title");
      assert.deepEqual(
        harness.generateThreadTitle.mock.calls[0]?.[0]?.modelSelection,
        DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      );

      const manualRequestId = CommandId.make("command:title-generation:manual");
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: manualRequestId,
        threadId: launched.threadId,
        regenerateTitle: true,
      });
      assert.deepEqual(
        (yield* outbox.listByCommandId(manualRequestId)).map((effect) => effect.request),
        [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
      );
      yield* titleRegeneration.execute({
        threadId: launched.threadId,
        requestId: manualRequestId,
        kind: { type: "regenerate" },
      });
      const regenerated = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(regenerated.thread.title, "Regenerated title");
      assert.equal(
        harness.generateThreadTitle.mock.calls[1]?.[0]?.previousTitle,
        "Generated title",
      );

      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:title-generation:user-rename"),
        threadId: launched.threadId,
        title: "Keep my title",
      });
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        Effect.map(
          threads.getThreadProjection(launched.threadId),
          (projection) => projection.runs[0]?.status !== "preparing",
        ),
      );
      const renamed = yield* threads.getThreadProjection(launched.threadId);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* threads.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("command:title-generation:stale-completion"),
        threadId: launched.threadId,
        requestId: generationCommandId,
        title: "Stale generated title",
      });
      const afterStaleCompletion = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(afterStaleCompletion.thread.title, "Keep my title");
      assert.equal(
        DateTime.toEpochMillis(afterStaleCompletion.thread.updatedAt),
        DateTime.toEpochMillis(renamed.thread.updatedAt),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a rejected initial message leaves no title change and no new thread", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:launch:reused-title-failure");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:launch:reused-title-failure:create"),
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const commandId = CommandId.make("command:launch:reused-title-failure");
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: commandId,
            thread: threadId,
            message: "Generate a provisional title",
          }),
          reuseExistingThread: true,
          title: "Generate a provisional title",
          generateTitle: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("missing-provider"),
            model: "missing-model",
          },
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(failed));
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Original title");
      assert.isUndefined(projection.thread.titleRegeneration);
      assert.isEmpty(projection.messages);
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${commandId}:initial-message`)));

      // The orchestrator refuses this goal command, after the launch's own checks pass.
      const newThreadId = ThreadId.make("thread:launch:rejected-new-thread");
      const rejected = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:rejected-new-thread",
            thread: newThreadId,
            message: "/goal pause",
          }),
          modelSelection: claudeModelSelection,
        })
        .pipe(Effect.flip);
      if (rejected._tag !== "ThreadLaunchError") {
        assert.fail(`expected ThreadLaunchError, got ${rejected._tag}`);
      }
      assert.equal(rejected.operation, "create-thread");
      assert.isNull(yield* threads.getThreadShell(newThreadId));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// Stands `projectId` in for a plain folder, not a Git repository, so Git fails
// there with the error a real one raises. It is the Scratch project unless
// `scratch` is false.
function scratchHarness({ scratch = true }: { readonly scratch?: boolean } = {}) {
  const claimed: Array<ThreadId> = [];
  const scratchRoot = project.workspaceRoot;
  const notARepository = (operation: string, cwd: string) =>
    new GitCommandError({
      operation,
      command: "vcs-route",
      cwd,
      detail: "Failed to resolve the VCS driver for this Git command.",
    });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(scratch && id === projectId),
      folderForThread: (input) =>
        Effect.sync(() => {
          if (!scratch || input.projectId !== projectId) return Option.none();
          claimed.push(input.threadId);
          return Option.some(`/scratch/folder-${claimed.length}`);
        }),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === scratchRoot ? null : cwd) },
    // The other project is a repository Git cannot read, which must not count as none.
    isGitRepository: (cwd) =>
      cwd === scratchRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.probeWorkTree",
              command: "git rev-parse",
              cwd,
              exitCode: 128,
              detail: "fatal: bad config line 1",
            }),
          ),
    remoteExists: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.remoteExists", input.cwd))
        : Effect.succeed(true),
    createWorktree: (input) =>
      input.cwd === scratchRoot
        ? Effect.fail(notARepository("GitWorkflowService.createWorktree", input.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  const layerScheduledTasks = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return {
    ...harness,
    claimed,
    layer: Layer.mergeAll(harness.layer, layerScheduledTasks),
  };
}

const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.effect.each([
  { prefix: "my-prefix", collision: null, expected: /^my-prefix\/[0-9a-f]{8}$/ },
  { prefix: "my-prefix", collision: "my-prefix", expected: /^my-prefix-[0-9a-f]{8}$/ },
  { prefix: "team/topic", collision: "team", expected: /^team-topic-[0-9a-f]{8}$/ },
])("keeps prefix '$prefix' with collision '$collision' when naming fails", (scenario) =>
  Effect.gen(function* () {
    const namingAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      serverSettings: {
        branchNamePrefix: "global-prefix",
        projectSettingsOverrides: {
          [projectId]: { branchNamingMode: "static", branchNamePrefix: scenario.prefix },
        },
      },
      hasCommit: ({ refName }) => Effect.succeed(refName === `refs/heads/${scenario.collision}`),
      generateBranchName: () =>
        Deferred.succeed(namingAttempted, undefined).pipe(
          Effect.andThen(
            Effect.fail(
              new TextGenerationError({ operation: "generateBranchName", detail: "Unavailable" }),
            ),
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "prefix-launch",
          thread: "prefix-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.match(projection.thread.branch!, scenario.expected);
      yield* Deferred.await(namingAttempted);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "starts a worktree with the default temporary name when settings secrets cannot be read",
  () => {
    const harness = makeHarness({
      getLaunchSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "/settings.json", operation: "read-secret" }),
      ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "settings-fallback",
          thread: "settings-fallback-thread",
          message: "Fix the parser",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.match(projection.thread.branch!, /^t3\/[0-9a-f]{8}$/);
      assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.newRefName, projection.thread.branch);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.isUndefined(harness.runSetup.mock.calls[0]?.[0]?.workspaceDepsReady);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("renames a temporary branch with a configured prefix when generation succeeds", () => {
  const harness = makeHarness({
    serverSettings: { branchNamingMode: "static", branchNamePrefix: "my-prefix" },
    generateBranchName: () => Effect.succeed({ branch: "my-prefix/fix-parser" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "prefix-rename",
        thread: "prefix-rename-thread",
        message: "Fix the parser",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "prefix-rename:branch-rename"),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.thread.branch, "my-prefix/fix-parser");
    assert.match(
      harness.renameBranch.mock.calls[0]?.[0]?.oldBranch ?? "",
      /^my-prefix\/[0-9a-f]{8}$/,
    );
  }).pipe(Effect.provide(harness.layer));
});

function scheduledTaskInput(id: string, targetProjectId: ProjectId) {
  return {
    id: ScheduledTaskId.make(id),
    title: "Daily summary",
    prompt: "Summarize the day.",
    enabled: false,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: targetProjectId,
    threadId: null,
    workspaceStrategy: worktreeStrategy,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };
}

it.effect("records the checkout's branch on a root launch that names none", () => {
  const harness = makeHarness({
    git: { currentBranch: () => Effect.succeed("fix/checkout-total") },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({ command: "command:launch:root-branch", thread: "thread:launch:root-branch" }),
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(thread.branch, "fix/checkout-total");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy });
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:scratch-worktree",
        thread: "thread:launch:scratch-worktree",
        message: "Tidy my notes",
        workspace: worktreeStrategy,
      }),
    );
    const scratch = yield* preparationSettled(launched.threadId);
    assert.equal(scratch.thread.worktreePath, "/scratch/folder-1");
    // Released past preparation; provider execution is disabled here.
    assert.equal(scratch.runs[0]?.status, "starting");
    assert.deepEqual(scratch.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);

    // A Git project still gets the worktree it asked for.
    const other = yield* launches.launch({
      ...launchInput({
        command: "command:launch:git-worktree",
        thread: "thread:launch:git-worktree",
        message: "Build the feature",
        workspace: worktreeStrategy,
      }),
      projectId: otherProjectId,
    });
    const git = yield* preparationSettled(other.threadId);
    assert.equal(git.runs[0]?.status, "starting");
    assert.equal(git.runs[0]?.workspacePreparation?.type, "worktree");
    assert.equal(git.thread.worktreePath, "/other-repo-worktrees/feature");
    assert.equal(harness.createWorktree.mock.calls[0]?.[0]?.cwd, "/other-repo");
    assert.deepEqual(harness.claimed, [launched.threadId]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("stores a Scratch scheduled task at the root and keeps worktrees elsewhere", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const scratch = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:scratch-upsert", projectId),
    );
    assert.deepEqual(scratch.task.workspaceStrategy, { type: "root" });
    const git = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
    );
    assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("runs a Scratch scheduled task saved with a worktree in its own folder", () => {
  const harness = scratchHarness();
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const { task } = yield* tasks.upsert(
      scheduledTaskInput("scheduled-task:scratch-stored", projectId),
    );
    // Tasks saved before Scratch was coerced still hold a worktree strategy.
    yield* sql`
      UPDATE scheduled_tasks
      SET workspace_strategy_json = ${JSON.stringify(worktreeStrategy)}
      WHERE task_id = ${task.id}
    `;
    const ran = yield* tasks.runNow({ id: task.id });
    assert.equal(ran.task.lastRunStatus, "succeeded");
    const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    assert.isDefined(thread);
    const projection = yield* preparationSettled(thread!.id);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.equal(projection.thread.worktreePath, "/scratch/folder-1");
    assert.deepEqual(projection.runs[0]?.workspacePreparation, {
      type: "existing_worktree",
      worktreePath: "/scratch/folder-1",
    });
    assert.equal(harness.runSetup.mock.calls[0]?.[0]?.worktreePath, "/scratch/folder-1");
    assert.equal(harness.createWorktree.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "automatically allocates once for a SlipJay root conversation and reuses its receipt",
  () =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const harness = makeHarness({
        slipjay: true,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:automatic-slipjay",
          thread: "thread:launch:automatic-slipjay",
          message: "Explain the repository",
        });
        const launched = yield* launches.launch(input);
        yield* Deferred.await(setupEntered);
        assert.isTrue(harness.runSetup.mock.calls[0]?.[0]?.workspaceDepsReady);
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, "/slipjay/workspaces/build-the-feature");
        assert.equal(projection.runs[0]?.status, "preparing");
        yield* launches.launch(input);
        assert.equal(harness.allocateWorkspace.mock.calls.length, 1);
        assert.isEmpty(harness.createWorktree.mock.calls);
        assert.isEmpty(harness.generateBranchName.mock.calls);
        yield* Deferred.succeed(allowSetup, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("replays a preparing Git worktree launch onto its bound worktree", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:git-replay",
        thread: "thread:launch:git-replay",
        message: "Build it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(setupEntered);
      const bound = (yield* threads.getThreadProjection(launched.threadId)).thread;
      yield* launches.launch(input);
      const replayed = (yield* threads.getThreadProjection(launched.threadId)).thread;
      assert.equal(replayed.worktreePath, bound.worktreePath);
      assert.equal(harness.createWorktree.mock.calls.length, 1);
      assert.isEmpty(harness.allocateWorkspace.mock.calls);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("allocates a SlipJay workspace when an empty conversation is launched", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ slipjay: true });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:empty-slipjay",
          thread: "thread:launch:empty-slipjay",
        }),
      );
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        threads
          .getThreadProjection(launched.threadId)
          .pipe(
            Effect.map(
              (projection) =>
                projection.thread.worktreePath === "/slipjay/workspaces/build-the-feature",
            ),
          ),
      );
      assert.equal(harness.allocateWorkspace.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("keeps an explicit root launch on a SlipJay project's root", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ slipjay: true });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:explicit-root-slipjay",
          thread: "thread:launch:explicit-root-slipjay",
          message: "Work on the main checkout",
          workspace: { type: "root" },
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting",
        ),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.isNull(projection.thread.worktreePath);
      assert.isEmpty(harness.allocateWorkspace.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "keeps a managed SlipJay reader on its borrowed checkout without allocation or setup",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness({ slipjay: true });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const agentTask = decodeAgentTaskBinding({
          ...managedTaskBinding(project.workspaceRoot),
          role: "advisor",
          sourceAccess: "read-only",
          toolProfile: "source-reader",
        });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:slipjay-reader",
            thread: "thread:launch:slipjay-reader",
            message: "Explore only",
            agentTask,
            workspace: { type: "existing_worktree", worktreePath: project.workspaceRoot },
          }),
        );
        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status === "starting",
          ),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, project.workspaceRoot);
        assert.equal(projection.thread.agentTask?.sourceAccess, "read-only");
        assert.isEmpty(harness.allocateWorkspace.mock.calls);
        assert.isEmpty(harness.runSetup.mock.calls);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("reuses a branchless SlipJay allocation when setup is retried", () =>
  Effect.gen(function* () {
    let setups = 0;
    const harness = makeHarness({
      slipjay: true,
      runSetup: () =>
        ++setups === 1
          ? Effect.fail(new Error("setup failed") as never)
          : Effect.succeed({ status: "no-script" as const }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:branchless-retry",
          thread: "thread:launch:branchless-retry",
          message: "Start",
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const failed = yield* threads.getThreadProjection(launched.threadId);
      const run = failed.runs[0]!;
      assert.isNull(failed.thread.branch);
      assert.equal(failed.thread.worktreePath, "/slipjay/workspaces/build-the-feature");
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:branchless-retry:retry"),
        threadId: launched.threadId,
        runId: run.id,
      });
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting",
        ),
        Stream.runHead,
      );
      assert.equal(harness.allocateWorkspace.mock.calls.length, 1);
      assert.equal(harness.runSetup.mock.calls.length, 2);
      assert.isEmpty(harness.releaseWorkspace.mock.calls);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports the nested cause of a failed preparation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      slipjay: true,
      runSetup: () =>
        Effect.fail(
          new Error("Failed to dispatch", { cause: new Error("the real reason") }) as never,
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:nested-cause",
          thread: "thread:launch:nested-cause",
          message: "Start",
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const failed = yield* threads.getThreadProjection(launched.threadId);
      const output = failed.turnItems.find((item) => item.type === "command_execution")?.output;
      assert.include(output, "Failed to dispatch Caused by: the real reason");
    }).pipe(Effect.provide(harness.layer));
  }),
);

const launchSlipJayRun = (thread: string, workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: `command:${thread}`,
        thread,
        message: "Start",
        ...(workspace === undefined ? {} : { workspace }),
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status === "starting",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    return {
      commandId: CommandId.make(`command:${thread}:released`),
      threadId: launched.threadId,
      runId: projection.runs[0]!.id,
    };
  });

const allocateInTurn = (...outcomes: ReadonlyArray<string | null>) => {
  let calls = 0;
  return (input: AllocateInput) => {
    const outcome = outcomes[calls++];
    return outcome === null || outcome === undefined
      ? Effect.fail(
          new WorkspaceProvider.WorkspaceProviderError({
            operation: "allocate",
            projectRoot: project.workspaceRoot,
          }),
        )
      : Effect.succeed(allocated(outcome, true, input.issue?.number ?? null));
  };
};

it.effect.each([false, true])(
  "gives a released SlipJay workspace a fresh checkout even when its folder was recreated: %s",
  (recreated) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: allocateInTurn(
          "/slipjay/workspaces/landed",
          "/slipjay/workspaces/fresh",
        ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const run = yield* launchSlipJayRun("thread:launch:released-slipjay");
        harness.releasedPaths.add("/slipjay/workspaces/landed");
        if (recreated) harness.recreatedPaths.add("/slipjay/workspaces/landed");

        assert.isTrue(yield* launches.prepareReleasedWorkspace(run));
        yield* waitForThreadProjection(threads, run.threadId, () =>
          threads
            .getThreadProjection(run.threadId)
            .pipe(
              Effect.map(
                (projection) =>
                  projection.thread.worktreePath === "/slipjay/workspaces/fresh" &&
                  projection.runs[0]?.status === "starting",
              ),
            ),
        );
        const projection = yield* threads.getThreadProjection(run.threadId);
        assert.equal(harness.allocateWorkspace.mock.calls.length, 2);
        assert.isFalse(yield* launches.prepareReleasedWorkspace(run));
        // Earlier checkpoints are read through the thread's root scope, which now
        // reads the shared store from the fresh workspace.
        assert.equal(
          projection.checkpointScopes.find((scope) => scope.kind === "root_run")?.cwd,
          "/slipjay/workspaces/fresh",
        );
        assert.isTrue(
          projection.turnItems.some(
            (item) => item.type === "command_execution" && item.title === "Workspace ready",
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

const forgeItem = { itemId: "build-item:42", number: 42, origin: "https://weave.example" };

/**
 * A SlipJay thread working on Build item 42 whose first run ended, so it is idle: linked to
 * the item in Weave, or launched for it in a project without a Weave server connection.
 */
const idleSlipJayThread = (thread: string, via: "link" | "launch" = "link") =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const first = yield* launchSlipJayRun(
      thread,
      via === "launch" ? { type: "worktree", baseRef: "HEAD", forgeItem: 42 } : undefined,
    );
    if (via === "link")
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`command:${thread}:work-item`),
        threadId: first.threadId,
        workItem: forgeItem,
      });
    yield* threads.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`command:${thread}:interrupt`),
      threadId: first.threadId,
      runId: first.runId,
    });
    yield* waitForThreadProjection(threads, first.threadId, () =>
      threads
        .getThreadProjection(first.threadId)
        .pipe(Effect.map((projection) => projection.runs[0]?.status === "interrupted")),
    );
    return first.threadId;
  });

it.effect.each(["link", "launch"] as const)(
  "runs the next turn in a fresh checkout under the thread's Build item (%s)",
  (via) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: allocateInTurn("/slipjay/workspaces/first", "/slipjay/workspaces/fresh"),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* idleSlipJayThread(
          `thread:launch:removed-between-turns:${via}`,
          via,
        );
        // SlipJay housekeeping removes the idle workspace.
        harness.releasedPaths.add("/slipjay/workspaces/first");

        yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make(`command:removed-between-turns:${via}:next`),
          threadId,
          messageId: MessageId.make(`message:removed-between-turns:${via}:next`),
          text: "Next turn",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        const next = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
        assert.equal(next.status, "starting");

        assert.isTrue(
          yield* launches.prepareReleasedWorkspace({
            commandId: CommandId.make(`command:removed-between-turns:${via}:released`),
            threadId,
            runId: next.id,
          }),
        );
        yield* waitForThreadProjection(threads, threadId, () =>
          threads
            .getThreadProjection(threadId)
            .pipe(
              Effect.map(
                (projection) =>
                  projection.thread.worktreePath === "/slipjay/workspaces/fresh" &&
                  projection.runs.at(-1)?.status === "starting",
              ),
            ),
        );
        // A new checkout that takes the item only when no other workspace holds it: resuming
        // the item's workspace could move this thread into another thread's checkout.
        assert.deepInclude(harness.allocateWorkspace.mock.calls[1]![0], {
          issue: { number: 42, mode: "attach" },
        });
        assert.isFalse(harness.releasedPaths.has("/slipjay/workspaces/fresh"));
        assert.isNotNull((yield* threads.getThreadProjection(threadId)).thread.workspaceReplacedAt);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["link", "launch"] as const)(
  "opens a terminal of a thread whose workspace was removed in a fresh checkout (%s)",
  (via) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: allocateInTurn("/slipjay/workspaces/first", "/slipjay/workspaces/fresh"),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* idleSlipJayThread(`thread:launch:terminal-removed:${via}`, via);
        const open = {
          threadId,
          cwd: "/slipjay/workspaces/first/apps/web",
          worktreePath: "/slipjay/workspaces/first",
        };
        // A terminal of a kept workspace opens where it asked.
        assert.deepEqual(yield* launches.terminalCwd(open), {
          cwd: open.cwd,
          worktreePath: open.worktreePath,
        });

        // SlipJay removed the checkout, and an empty folder was left in its place.
        harness.releasedPaths.add("/slipjay/workspaces/first");
        harness.releasedPaths.add("/slipjay/workspaces/first/.jj");
        harness.recreatedPaths.add("/slipjay/workspaces/first");
        assert.deepEqual(yield* launches.terminalCwd(open), {
          cwd: "/slipjay/workspaces/fresh/apps/web",
          worktreePath: "/slipjay/workspaces/fresh",
        });
        assert.equal(
          (yield* threads.getThreadProjection(threadId)).thread.worktreePath,
          "/slipjay/workspaces/fresh",
        );
        // A new checkout that takes the item only when no other workspace holds it: resuming
        // the item's workspace could move this thread into another thread's checkout.
        assert.deepInclude(harness.allocateWorkspace.mock.calls[1]![0], {
          issue: { number: 42, mode: "attach" },
        });
        assert.isNotNull((yield* threads.getThreadProjection(threadId)).thread.workspaceReplacedAt);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { created: true, outcome: "fresh" },
  { created: false, outcome: "resumed" },
  { created: null, outcome: "unconfirmed" },
] as const)(
  "records a terminal's replacement from SlipJay's receipt: created $created is $outcome",
  ({ created, outcome }) =>
    Effect.gen(function* () {
      let calls = 0;
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: (input) =>
          Effect.succeed(
            allocated(
              calls++ === 0 ? "/slipjay/workspaces/first" : "/slipjay/workspaces/second",
              calls === 1 ? true : created,
              input.issue?.number ?? null,
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* idleSlipJayThread(`thread:launch:terminal-receipt:${outcome}`);
        harness.releasedPaths.add("/slipjay/workspaces/first");
        harness.releasedPaths.add("/slipjay/workspaces/first/.jj");
        harness.recreatedPaths.add("/slipjay/workspaces/first");
        yield* launches.terminalCwd({
          threadId,
          cwd: "/slipjay/workspaces/first",
          worktreePath: "/slipjay/workspaces/first",
        });
        assert.equal(
          (yield* threads.getThreadProjection(threadId)).thread.workspaceReplacement?.outcome,
          outcome,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps the checkout a terminal opened while the same thread's turn was recovering", () =>
  Effect.gen(function* () {
    const turnAllocating = yield* Deferred.make<void>();
    const turnAllocated = yield* Deferred.make<void>();
    const setupStarted = yield* Deferred.make<void>();
    let calls = 0;
    const harness = makeHarness({
      slipjay: true,
      // The thread's first run also sets up, in its own checkout.
      runSetup: (setup) =>
        (setup.worktreePath === "/slipjay/workspaces/terminal"
          ? Deferred.succeed(setupStarted, undefined)
          : Effect.void
        ).pipe(Effect.as({ status: "no-script" as const })),
      allocateWorkspace: (input) => {
        const call = calls++;
        const issue = input.issue?.number ?? null;
        if (call === 0) return Effect.succeed(allocated("/slipjay/workspaces/first", true, issue));
        if (call === 2)
          return Effect.succeed(allocated("/slipjay/workspaces/terminal", true, issue));
        return Deferred.succeed(turnAllocating, undefined).pipe(
          Effect.andThen(Deferred.await(turnAllocated)),
          Effect.as(allocated("/slipjay/workspaces/turn", true, issue)),
        );
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* idleSlipJayThread("thread:launch:turn-and-terminal-recover");
      harness.releasedPaths.add("/slipjay/workspaces/first");
      harness.releasedPaths.add("/slipjay/workspaces/first/.jj");

      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:turn-and-terminal-recover:next"),
        threadId,
        messageId: MessageId.make("message:turn-and-terminal-recover:next"),
        text: "Next turn",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      const next = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
      assert.isTrue(
        yield* launches.prepareReleasedWorkspace({
          commandId: CommandId.make("command:turn-and-terminal-recover:released"),
          threadId,
          runId: next.id,
        }),
      );
      // The turn is still allocating when a terminal opens and recovers the same workspace.
      yield* Deferred.await(turnAllocating);
      assert.deepEqual(
        yield* launches.terminalCwd({
          threadId,
          cwd: "/slipjay/workspaces/first",
          worktreePath: "/slipjay/workspaces/first",
        }),
        { cwd: "/slipjay/workspaces/terminal", worktreePath: "/slipjay/workspaces/terminal" },
      );
      yield* Deferred.succeed(turnAllocated, undefined);

      yield* Deferred.await(setupStarted);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.thread.worktreePath, "/slipjay/workspaces/terminal");
      assert.equal(projection.thread.workspaceIssue, 42);
      assert.deepEqual(
        harness.releaseWorkspace.mock.calls.map(([input]) => input.path),
        ["/slipjay/workspaces/turn"],
      );
      assert.equal(
        harness.runSetup.mock.calls.at(-1)![0].worktreePath,
        "/slipjay/workspaces/terminal",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("does not unbind a terminal's checkout when the cancelled turn cleans up its own", () =>
  Effect.gen(function* () {
    const turnAllocating = yield* Deferred.make<void>();
    const turnAllocated = yield* Deferred.make<void>();
    let calls = 0;
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: (input) => {
        const call = calls++;
        const issue = input.issue?.number ?? null;
        if (call === 0) return Effect.succeed(allocated("/slipjay/workspaces/first", true, issue));
        if (call === 2)
          return Effect.succeed(allocated("/slipjay/workspaces/terminal", true, issue));
        return Deferred.succeed(turnAllocating, undefined).pipe(
          Effect.andThen(Deferred.await(turnAllocated)),
          Effect.as(allocated("/slipjay/workspaces/turn", true, issue)),
        );
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* idleSlipJayThread("thread:launch:turn-cancelled-terminal-recovers");
      harness.releasedPaths.add("/slipjay/workspaces/first");
      harness.releasedPaths.add("/slipjay/workspaces/first/.jj");

      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:turn-cancelled-terminal-recovers:next"),
        threadId,
        messageId: MessageId.make("message:turn-cancelled-terminal-recovers:next"),
        text: "Next turn",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      const next = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
      yield* launches.prepareReleasedWorkspace({
        commandId: CommandId.make("command:turn-cancelled-terminal-recovers:released"),
        threadId,
        runId: next.id,
      });
      yield* Deferred.await(turnAllocating);
      yield* launches.terminalCwd({
        threadId,
        cwd: "/slipjay/workspaces/first",
        worktreePath: "/slipjay/workspaces/first",
      });
      // Cancelling waits for the turn's uninterruptible allocation to finish.
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const cancelling = yield* Effect.forkChild(tracker.cancel(threadId));
      yield* Deferred.succeed(turnAllocated, undefined);
      yield* Fiber.join(cancelling);
      assert.deepEqual(
        harness.releaseWorkspace.mock.calls.map(([input]) => input.path),
        ["/slipjay/workspaces/turn"],
      );
      assert.equal(
        (yield* threads.getThreadProjection(threadId)).thread.worktreePath,
        "/slipjay/workspaces/terminal",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("keeps a Build item launched without a message through its workspace's removal", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: allocateInTurn("/slipjay/workspaces/first", "/slipjay/workspaces/fresh"),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:build-item-no-message",
          thread: "thread:launch:build-item-no-message",
          workspace: { type: "worktree", baseRef: "HEAD", forgeItem: 42 },
        }),
      );
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        threads
          .getThreadProjection(launched.threadId)
          .pipe(Effect.map(({ thread }) => thread.worktreePath === "/slipjay/workspaces/first")),
      );
      harness.releasedPaths.add("/slipjay/workspaces/first");
      harness.releasedPaths.add("/slipjay/workspaces/first/.jj");
      assert.deepEqual(
        yield* launches.terminalCwd({
          threadId: launched.threadId,
          cwd: "/slipjay/workspaces/first",
          worktreePath: "/slipjay/workspaces/first",
        }),
        { cwd: "/slipjay/workspaces/fresh", worktreePath: "/slipjay/workspaces/fresh" },
      );
      assert.deepEqual(
        harness.allocateWorkspace.mock.calls.map(([input]) => input.issue),
        [
          { number: 42, mode: "resume" },
          { number: 42, mode: "attach" },
        ],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("prepares the project's workspace for a moved chat's next run", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: allocateInTurn(
        "/slipjay/workspaces/first",
        "/slipjay/workspaces/moved",
        "/slipjay/workspaces/again",
      ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const run = yield* launchSlipJayRun("thread:launch:moved");
      yield* threads.dispatch({
        type: "thread.project-move.record",
        commandId: CommandId.make("command:thread:launch:moved:move"),
        threadId: run.threadId,
        change: {
          action: "apply",
          fromProjectId: projectId,
          projectId: otherProjectId,
          worktreePath: null,
          branch: null,
          workspaceIssue: null,
          pendingWorkspace: true,
        },
      });

      assert.isTrue(yield* launches.prepareReleasedWorkspace(run));
      yield* waitForThreadProjection(threads, run.threadId, () =>
        threads
          .getThreadProjection(run.threadId)
          .pipe(
            Effect.map(
              (projection) =>
                projection.thread.worktreePath === "/slipjay/workspaces/moved" &&
                projection.runs[0]?.status === "starting",
            ),
          ),
      );
      assert.equal(harness.allocateWorkspace.mock.calls[1]?.[0].projectRoot, "/other-repo");
      const { thread } = yield* threads.getThreadProjection(run.threadId);
      assert.isUndefined(thread.workspaceReplacedAt ?? undefined);
      assert.isFalse(yield* launches.prepareReleasedWorkspace(run));

      // A cancelled preparation unbinds the checkout it made; the next run prepares again.
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:thread:launch:moved:cancel"),
        threadId: run.threadId,
        worktreePath: null,
        branch: null,
        expectedWorktreePath: "/slipjay/workspaces/moved",
      });
      assert.isTrue(
        yield* launches.prepareReleasedWorkspace({
          ...run,
          commandId: CommandId.make("command:thread:launch:moved:again"),
        }),
      );
      yield* waitForThreadProjection(threads, run.threadId, () =>
        threads
          .getThreadProjection(run.threadId)
          .pipe(
            Effect.map(
              (projection) => projection.thread.worktreePath === "/slipjay/workspaces/again",
            ),
          ),
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("leaves a run alone when SlipJay kept its workspace", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ slipjay: true });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const run = yield* launchSlipJayRun("thread:launch:kept-slipjay");

      assert.isFalse(yield* launches.prepareReleasedWorkspace(run));
      const projection = yield* threads.getThreadProjection(run.threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.equal(harness.allocateWorkspace.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts on the project checkout when a released workspace cannot be replaced", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: allocateInTurn("/slipjay/workspaces/landed", null),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const run = yield* launchSlipJayRun("thread:launch:released-slipjay-fails");
      harness.releasedPaths.add("/slipjay/workspaces/landed");

      assert.isTrue(yield* launches.prepareReleasedWorkspace(run));
      yield* waitForThreadProjection(threads, run.threadId, () =>
        threads
          .getThreadProjection(run.threadId)
          .pipe(Effect.map((projection) => projection.runs[0]?.status === "starting")),
      );
      const projection = yield* threads.getThreadProjection(run.threadId);
      assert.isNull(projection.thread.worktreePath);
      assert.isNotNull(projection.thread.workspaceReplacedAt);
      assert.isFalse(projection.turnItems.some((item) => item.type === "error"));
    }).pipe(Effect.provide(harness.layer));
  }),
);

/**
 * Sends the next turn of an idle Build item thread through workspace replacement, after SlipJay
 * removed its checkout.
 */
const replaceIdleWorkspace = (
  harness: ReturnType<typeof makeHarness>,
  thread: string,
  via: "link" | "launch",
) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = yield* idleSlipJayThread(thread, via);
    harness.releasedPaths.add("/slipjay/workspaces/first");
    yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make(`command:${thread}:next`),
      threadId,
      messageId: MessageId.make(`message:${thread}:next`),
      text: "Next turn",
      attachments: [],
      mode: "auto",
      createdBy: "user",
      creationSource: "web",
    });
    const next = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
    assert.isTrue(
      yield* launches.prepareReleasedWorkspace({
        commandId: CommandId.make(`command:${thread}:released`),
        threadId,
        runId: next.id,
      }),
    );
    yield* waitForThreadProjection(threads, threadId, () =>
      threads
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(
            ({ thread: current, runs }) =>
              runs.at(-1)?.status === "starting" &&
              current.workspaceReplacement?.outcome !== undefined &&
              current.worktreePath !== "/slipjay/workspaces/first",
          ),
        ),
    );
    return (yield* threads.getThreadProjection(threadId)).thread;
  });

it.effect.each(["link", "launch"] as const)(
  "keeps the Build item and records why when a removed workspace cannot be replaced (%s)",
  (via) =>
    Effect.gen(function* () {
      let calls = 0;
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: (input) =>
          calls++ === 0
            ? Effect.succeed(
                allocated("/slipjay/workspaces/first", true, input.issue?.number ?? null),
              )
            : Effect.fail(
                new WorkspaceProvider.WorkspaceProviderError({
                  operation: "allocate",
                  projectRoot: project.workspaceRoot,
                  exitCode: 1,
                  detail: "the spare pool is empty",
                }),
              ),
      });
      yield* Effect.gen(function* () {
        const thread = yield* replaceIdleWorkspace(
          harness,
          `thread:launch:fallback-keeps-item:${via}`,
          via,
        );
        assert.isNull(thread.worktreePath);
        assert.equal(thread.workspaceIssue, 42);
        assert.equal(thread.workspaceReplacement?.outcome, "unavailable");
        assert.include(thread.workspaceReplacement?.detail, "the spare pool is empty");
        // The agent allocates its own workspace and hands the thread over to it, as the turn
        // note says; the handoff names no item, and the thread still keeps its own.
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:fallback-keeps-item:${via}:handoff`),
          threadId: thread.id,
          branch: null,
          worktreePath: "/slipjay/workspaces/agent-chosen",
          expectedWorktreePath: null,
        });
        assert.equal((yield* threads.getThreadProjection(thread.id)).thread.workspaceIssue, 42);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["link", "launch"] as const)(
  "keeps the Build item and records why when a fresh checkout cannot take it (%s)",
  (via) =>
    Effect.gen(function* () {
      let calls = 0;
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: (input) =>
          calls++ === 0
            ? Effect.succeed(
                allocated("/slipjay/workspaces/first", true, input.issue?.number ?? null),
              )
            : Effect.succeed({
                ...allocated("/slipjay/workspaces/fresh", true, null),
                attachFailure: "item 42 is held by another workspace",
              }),
      });
      yield* Effect.gen(function* () {
        const thread = yield* replaceIdleWorkspace(
          harness,
          `thread:launch:attach-fails-keeps-item:${via}`,
          via,
        );
        assert.equal(thread.worktreePath, "/slipjay/workspaces/fresh");
        assert.equal(thread.workspaceIssue, 42);
        assert.equal(thread.workspaceReplacement?.outcome, "fresh");
        assert.include(thread.workspaceReplacement?.detail, "item 42 is held by another workspace");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each([
  { created: true, outcome: "fresh" },
  { created: false, outcome: "resumed" },
  { created: null, outcome: "unconfirmed" },
] as const)(
  "describes a replacement from SlipJay's receipt: created $created is $outcome",
  ({ created, outcome }) =>
    Effect.gen(function* () {
      let calls = 0;
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: (input) =>
          Effect.succeed(
            calls++ === 0
              ? allocated("/slipjay/workspaces/first", true, input.issue?.number ?? null)
              : allocated("/slipjay/workspaces/second", created, input.issue?.number ?? null),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const thread = yield* replaceIdleWorkspace(
          harness,
          `thread:launch:receipt-${outcome}`,
          "launch",
        );
        assert.equal(thread.worktreePath, "/slipjay/workspaces/second");
        assert.equal(thread.workspaceReplacement?.outcome, outcome);
        // A retried recovery finds the thread already bound to a live workspace, so it records
        // nothing and the classification stays as the first response set it.
        const next = (yield* threads.getThreadProjection(thread.id)).runs.at(-1)!;
        assert.isFalse(
          yield* launches.prepareReleasedWorkspace({
            commandId: CommandId.make(`command:receipt-${outcome}:retry`),
            threadId: thread.id,
            runId: next.id,
          }),
        );
        const after = (yield* threads.getThreadProjection(thread.id)).thread;
        assert.equal(after.workspaceReplacement?.outcome, outcome);
        assert.equal(after.worktreePath, "/slipjay/workspaces/second");
        assert.equal(calls, 2);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("binds a thread launched for a Build item to that item's workspace", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: () => Effect.succeed(allocated("/slipjay/workspaces/item-42", true, 42)),
    });
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const run = yield* launchSlipJayRun("thread:launch:build-item", {
        type: "worktree",
        baseRef: "HEAD",
        forgeItem: 42,
      });
      // Bound before the provider turn starts, so the agent never runs elsewhere.
      assert.equal(
        (yield* threads.getThreadProjection(run.threadId)).thread.worktreePath,
        "/slipjay/workspaces/item-42",
      );
      assert.deepEqual(harness.settleWorkspace.mock.calls, [
        ["attempt:/slipjay/workspaces/item-42"],
      ]);
      assert.deepEqual(
        harness.allocateWorkspace.mock.calls.map(([input]) => input),
        [
          {
            projectRoot: project.workspaceRoot,
            task: "Start",
            owner: { kind: "thread-launch", ref: "thread:launch:build-item" },
            issue: { number: 42, mode: "resume" },
          },
        ],
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("allocates a SlipJay project's worktree through SlipJay", () =>
  Effect.gen(function* () {
    const harness = makeHarness({ slipjay: true });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:slipjay",
          thread: "thread:launch:slipjay",
          message: "Build the feature\nwith details",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        threads
          .getThreadProjection(launched.threadId)
          .pipe(
            Effect.map(
              (projection) =>
                projection.thread.worktreePath === "/slipjay/workspaces/build-the-feature",
            ),
          ),
      );
      assert.deepEqual(
        harness.allocateWorkspace.mock.calls.map(([input]) => input),
        [
          {
            projectRoot: project.workspaceRoot,
            task: "Build the feature",
            owner: { kind: "thread-launch", ref: "thread:launch:slipjay" },
          },
        ],
      );
      assert.isEmpty(harness.createWorktree.mock.calls);
      assert.isEmpty(harness.generateBranchName.mock.calls);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.branch);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("releases a SlipJay workspace when its setup is cancelled", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const harness = makeHarness({
      slipjay: true,
      runSetup: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:slipjay-cancel",
          thread: "thread:launch:slipjay-cancel",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(entered);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.deepEqual(
        harness.releaseWorkspace.mock.calls.map(([input]) => input.path),
        ["/slipjay/workspaces/build-the-feature"],
      );
      assert.deepEqual(harness.settleWorkspace.mock.calls, [
        ["attempt:/slipjay/workspaces/build-the-feature"],
      ]);
      assert.isEmpty(harness.removeWorktree.mock.calls);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "keeps a managed task on its exact existing worktree without running project setup",
  () => {
    const worktreePath = "/repo-worktrees/managed-exact";
    const agentTask = managedTaskBinding(worktreePath);
    const harness = makeHarness({ runSetup: () => Effect.die("managed work must skip setup") });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:managed-existing-worktree",
          thread: "thread:launch:managed-existing-worktree",
          message: "Implement in the assigned workspace",
          workspace: { type: "existing_worktree", worktreePath },
          agentTask,
        }),
      );
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        threads
          .getThreadProjection(launched.threadId)
          .pipe(Effect.map((projection) => projection.runs[0]?.status === "starting")),
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.worktreePath, worktreePath);
      assert.deepEqual(projection.thread.agentTask, agentTask);
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("keeps the managed setup skip when preparation is retried", () => {
  let fetchFailures = 1;
  const worktreePath = "/repo-worktrees/retried-managed";
  const agentTask = managedTaskBinding(worktreePath);
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchFailures-- > 0
        ? Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "The first preparation attempt failed.",
              exitCode: 1,
            }),
          )
        : Effect.succeed(null),
    runSetup: () => Effect.die("managed retry must skip setup"),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:managed-retry",
        thread: "thread:launch:managed-retry",
        message: "Retry assigned managed work",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        agentTask,
      }),
    );
    yield* waitForThreadProjection(threads, launched.threadId, () =>
      threads
        .getThreadProjection(launched.threadId)
        .pipe(Effect.map((projection) => projection.runs[0]?.status === "failed")),
    );
    const failed = yield* threads.getThreadProjection(launched.threadId);
    assert.deepEqual(failed.thread.agentTask, agentTask);
    assert.equal(harness.runSetup.mock.calls.length, 0);

    yield* launches.retryPreparation({
      commandId: CommandId.make("command:launch:managed-retry:1"),
      threadId: launched.threadId,
      runId: failed.runs[0]!.id,
    });
    yield* waitForThreadProjection(threads, launched.threadId, () =>
      outbox
        .listByCommandId(CommandId.make("command:launch:managed-retry:1:release"))
        .pipe(Effect.map((effects) => effects.length === 1)),
    );

    const retried = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(retried.runs[0]?.status, "starting");
    assert.equal(retried.thread.worktreePath, "/repo-worktrees/feature");
    assert.deepEqual(retried.thread.agentTask, agentTask);
    assert.equal(harness.runSetup.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([true, false])(
  "stores a non-Git scheduled task at the root and keeps worktrees elsewhere (Scratch: %s)",
  (scratch) => {
    const harness = scratchHarness({ scratch });
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const plain = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:plain-upsert", projectId),
      );
      assert.deepEqual(plain.task.workspaceStrategy, { type: "root" });
      const git = yield* tasks.upsert(
        scheduledTaskInput("scheduled-task:git-upsert", otherProjectId),
      );
      assert.deepEqual(git.task.workspaceStrategy, worktreeStrategy);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each(["stable", "upstream/release"])(
  "launches from %s with the fetched commit and remote PR base",
  (baseRef) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
      const cwd = `${directory}/repo`;
      const remote = `${directory}/remote.git`;
      const worktreePath = `${directory}/worktree`;
      yield* fs.makeDirectory(cwd);
      const command = (at: string, args: string[]) =>
        git.execute({ operation: "launch-test", cwd: at, args });
      yield* command(cwd, ["init", "-b", "stable"]);
      yield* command(cwd, ["config", "user.name", "Test"]);
      yield* command(cwd, ["config", "user.email", "test@example.test"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      const localHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "upstream", remote]);
      yield* command(cwd, ["push", "-u", "upstream", "stable:release"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "remote advance"]);
      yield* command(cwd, ["push", "upstream", "stable:release"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["reset", "--hard", localHead]);
      yield* command(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);

      const setupStarted = yield* Deferred.make<void>();
      const harness = makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          listLocalBranchNames: () => git.listLocalBranchNames(cwd),
        },
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, options) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, options),
        runSetup: () =>
          Deferred.succeed(setupStarted, undefined).pipe(
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const workspace = {
          type: "worktree" as const,
          baseRef,
          branch: "feature",
          startFromOrigin: true,
        };
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:remote-base",
            thread: "thread:launch:remote-base",
            workspace,
          }),
        );
        yield* Deferred.await(setupStarted);
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.thread.worktreePath, worktreePath);
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
          remoteHead,
        );
        const preview = yield* git.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          (yield* command(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`])).stdout.trim(),
          remoteHead,
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-remote-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

const withRealGitRepo = <A, E, R>(
  run: (repo: {
    readonly directory: string;
    readonly cwd: string;
    readonly worktreePath: string;
    readonly command: (
      at: string,
      args: string[],
    ) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>;
    readonly harness: (options?: HarnessOptions) => ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-base-fallback-" });
    const cwd = `${directory}/repo`;
    const worktreePath = `${directory}/worktree`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "beta"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    const harness = (options: HarnessOptions = {}) =>
      makeHarness({
        hasCommit: ({ refName }) =>
          command(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
        createWorktree: (input, progress) =>
          git.createWorktree({ ...input, cwd, path: worktreePath }, progress),
        ...options,
        git: {
          resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
          resolvePrimaryRemoteName: () => git.resolvePrimaryRemoteName(cwd),
          resolveDefaultBranchName: (_cwd, remoteName) =>
            git.resolveDefaultBranchName(cwd, remoteName),
          currentBranch: () =>
            command(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
              Effect.map((result) => result.stdout.trim() || null),
              Effect.orElseSucceed(() => null),
            ),
          hasRefNamed: () => Effect.succeed(false),
          ...options.git,
        },
      });
    return yield* run({ directory, cwd, worktreePath, command, harness });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-base-git-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const launchFromBase = (harness: ReturnType<typeof makeHarness>, baseRef: string) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:base-fallback",
        thread: "thread:launch:base-fallback",
        message: "Build the feature",
        workspace: { type: "worktree", baseRef, branch: "feature", startFromOrigin: true },
      }),
    );
    const projection = yield* preparationSettled(launched.threadId);
    assert.equal(projection.runs[0]?.status, "starting");
  }).pipe(Effect.provide(harness.layer));

it.effect("re-bases a stored base that no longer exists on the remote default branch", () =>
  withRealGitRepo(({ directory, cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      const remote = `${directory}/remote.git`;
      yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(cwd, ["init", "--bare", remote]);
      yield* command(cwd, ["remote", "add", "origin", remote]);
      yield* command(cwd, ["push", "-u", "origin", "beta"]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/beta"]);
      const remoteHead = (yield* command(cwd, ["rev-parse", "beta"])).stdout.trim();
      yield* command(cwd, ["checkout", "--detach"]);
      yield* command(cwd, ["commit", "--allow-empty", "-m", "local only"]);

      // Tasks saved before the base followed the default branch still record "main".
      yield* launchFromBase(harness(), "main");
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
    }),
  ),
);

it.effect("keeps a `:/` commit-search base instead of re-basing", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "searched base"]);
      const searchedHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "later work"]);

      yield* launchFromBase(harness(), ":/searched");
      assert.equal(
        (yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(),
        searchedHead,
      );
    }),
  ),
);

it.effect("skips a stale tracking ref when the remote reports the base branch is gone", () =>
  withRealGitRepo(({ cwd, worktreePath, command, harness }) =>
    Effect.gen(function* () {
      yield* command(cwd, ["commit", "--allow-empty", "-m", "stale point"]);
      const staleHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(cwd, ["commit", "--allow-empty", "-m", "current work"]);
      const betaHead = (yield* command(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      // The deleted remote branch leaves its tracking ref (and origin/HEAD) behind.
      yield* command(cwd, ["update-ref", "refs/remotes/origin/gone", staleHead]);
      yield* command(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);

      yield* launchFromBase(
        harness({
          // A completed fetch that found no branch, as when the branch was deleted.
          fetchWorktreeBaseCommit: () => Effect.succeed(null),
          git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
        }),
        "main",
      );
      assert.equal((yield* command(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), betaHead);
    }),
  ),
);

it.effect("fetches the origin base from the remote it already resolved", () => {
  let fetchInput: Deferred.Deferred<unknown> | null = null;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: (input) => Deferred.succeed(fetchInput!, input).pipe(Effect.as(null)),
  });
  return Effect.gen(function* () {
    fetchInput = yield* Deferred.make<unknown>();
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.launch(
      launchInput({
        command: "command:launch:resolved-remote",
        thread: "thread:launch:resolved-remote",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    assert.deepEqual(yield* Deferred.await(fetchInput), {
      cwd: project.workspaceRoot,
      refName: "main",
      remote: { remoteName: "origin", branchName: "main" },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shows the fetch diagnosis when preparing a worktree from origin fails", () => {
  const detail =
    "Git could not authenticate with the remote. Check Git credentials or SSH access on the server, then retry.";
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.fetchRemote",
          command: "git",
          cwd: project.workspaceRoot,
          detail,
          exitCode: 128,
        }),
      ),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:fetch-failure",
        thread: "thread:launch:fetch-failure",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" && stored.event.payload.status === "failed",
      ),
      Stream.runHead,
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(projection.messages[0]?.text, "Start from origin");
    assert.equal(projection.runs[0]?.status, "failed");
    assert.equal(projection.thread.worktreePath, null);
    assert.equal(
      projection.turnItems.find((item) => item.type === "command_execution")?.status,
      "failed",
    );
    assert.include(
      projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
      detail,
    );
    assert.equal(harness.createWorktree.mock.calls.length, 0);
    assert.equal(harness.runSetup.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("names the missing base branch when a worktree cannot be created from it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-missing-base-" });
    const cwd = `${directory}/repo`;
    const remote = `${directory}/remote.git`;
    yield* fs.makeDirectory(cwd);
    const command = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    yield* command(cwd, ["init", "-b", "dev"]);
    yield* command(cwd, ["config", "user.name", "Test"]);
    yield* command(cwd, ["config", "user.email", "test@example.test"]);
    yield* command(cwd, ["commit", "--allow-empty", "-m", "initial"]);
    yield* command(cwd, ["init", "--bare", remote]);
    yield* command(cwd, ["remote", "add", "origin", remote]);
    yield* command(cwd, ["push", "-u", "origin", "dev"]);

    const harness = makeHarness({
      git: {
        resolveWorktreeBaseRemote: (input) => git.resolveWorktreeBaseRemote({ ...input, cwd }),
      },
      fetchWorktreeBaseCommit: (input) => git.fetchWorktreeBaseCommit({ ...input, cwd }),
      createWorktree: (input, options) =>
        git.createWorktree({ ...input, cwd, path: `${directory}/worktree` }, options),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:missing-base",
          thread: "thread:launch:missing-base",
          message: "Start from master",
          workspace: { type: "worktree", baseRef: "master", startFromOrigin: true },
        }),
      );
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        `Base ref "master" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-missing-base-git-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("rejects a preparation retry after the project disables its provider", () => {
  let fetchAttempts = 0;
  const harness = makeHarness({
    fetchWorktreeBaseCommit: () =>
      fetchAttempts++ === 0
        ? Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Git could not reach the remote.",
              exitCode: 128,
            }),
          )
        : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:disabled-preparation-retry",
        thread: "thread:launch:disabled-preparation-retry",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      }),
    );
    yield* preparationSettled(launched.threadId);
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const error = yield* launches
      .retryPreparation({
        commandId: CommandId.make("command:launch:disabled-preparation-retry:retry"),
        threadId: launched.threadId,
        runId: launched.projection.runs[0]!.id,
      })
      .pipe(Effect.flip);

    assert.equal(error._tag, "ThreadManagementProviderInstanceDisabledError");
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status, "failed");
    assert.equal(fetchAttempts, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not release a prepared run after the project disables its provider", () => {
  return Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:disable-during-preparation",
          thread: "thread:launch:disable-during-preparation",
          message: "Prepare a worktree",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
        },
      });
      yield* Deferred.succeed(allowSetup, undefined);
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("command:launch:disable-during-preparation:release"),
      );
      assert.isFalse(
        effects.some(
          (effect) =>
            effect.request.type === "provider-turn.start" &&
            effect.request.runId === launched.projection.runs[0]?.id,
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  });
});

it.effect.each(["fails", "is interrupted"] as const)(
  "holds a message queued during setup when the workspace preparation %s",
  (ending) =>
    Effect.gen(function* () {
      const fetchEntered = yield* Deferred.make<void>();
      const allowFetch = yield* Deferred.make<void>();
      let fetchFailures = 1;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- <= 0
            ? Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })
            : Deferred.succeed(fetchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowFetch)),
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.fetchRemote",
                      command: "git",
                      cwd: project.workspaceRoot,
                      detail: "Git could not reach the remote.",
                      exitCode: 128,
                    }),
                  ),
                ),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: `command:launch:queued-setup-${ending}`,
            thread: `thread:launch:queued-setup-${ending}`,
            message: "First message",
            workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
          }),
        );
        yield* Deferred.await(fetchEntered);
        const queued = yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make(`command:launch:queued-setup-${ending}:follow-up`),
          threadId: launched.threadId,
          messageId: MessageId.make(`message:launch:queued-setup-${ending}:follow-up`),
          text: "Sent during setup",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(queued.delivery, "queued");
        if (ending === "fails") {
          yield* Deferred.succeed(allowFetch, undefined);
        } else {
          yield* threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("command:launch:queued-setup-interrupt"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
        }

        yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
        );
        const projection = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(projection.runs.at(-1)?.status, "queued");
        assert.equal(projection.thread.worktreePath, null);

        if (ending === "fails") {
          yield* launches.retryPreparation({
            commandId: CommandId.make("command:launch:queued-setup-retry"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
          const retried = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(retried.runs.at(-1)?.queueHeld, false);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("returns from prepareRun without retrying a scheduling failure", () =>
  Effect.gen(function* () {
    const rejected = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    const harness = makeHarness({
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              rejectedWrites += 1;
              return Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(Effect.die("SQLITE_FULL: database or disk is full")),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.prepareRun({
        commandId: CommandId.make("command:prepare:missing-thread"),
        threadId: ThreadId.make("thread:prepare:missing-thread"),
        runId: RunId.make("run:prepare:missing-thread"),
      });
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 second");
      assert.equal(rejectedWrites, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("fails a run whose preparation failure could not be stored until storage recovers", () =>
  Effect.gen(function* () {
    const storageFull = yield* Deferred.make<void>();
    let rejectedWrites = 0;
    let preparations = 0;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        Effect.sync(() => preparations++).pipe(
          Effect.andThen(
            Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
          ),
        ),
      dispatch: (command, dispatch) =>
        command.type !== "prepared-run.fail"
          ? dispatch(command)
          : Effect.suspend(() => {
              if (rejectedWrites >= 2) return dispatch(command);
              rejectedWrites += 1;
              return Deferred.succeed(storageFull, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("SQLITE_FULL: database or disk is full"),
                    }),
                  ),
                ),
              );
            }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:launch:storage-full",
        thread: "thread:launch:storage-full",
        message: "First message",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(storageFull);
      yield* TestClock.adjust("0 seconds");
      yield* launches.launch(input);
      yield* TestClock.adjust("0 seconds");
      assert.equal(preparations, 1);
      yield* TestClock.adjust("1 second");
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "failed",
        ),
        Stream.runHead,
      );
      assert.equal(rejectedWrites, 2);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["failed", "interrupted"] as const)(
  "holds every message that arrives after the setup %s without a worktree",
  (ending) => {
    let fetchEntered: Deferred.Deferred<void> | null = null;
    const harness = makeHarness({
      fetchWorktreeBaseCommit: () =>
        ending === "interrupted"
          ? Deferred.succeed(fetchEntered!, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.fetchRemote",
                command: "git",
                cwd: project.workspaceRoot,
                detail: "Git could not reach the remote.",
                exitCode: 128,
              }),
            ),
    });
    return Effect.gen(function* () {
      fetchEntered = yield* Deferred.make<void>();
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:late-queued-follow-up-${ending}`,
          thread: `thread:launch:late-queued-follow-up-${ending}`,
          message: "First message",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      if (ending === "interrupted") {
        yield* Deferred.await(fetchEntered);
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:launch:late-queued-follow-up:interrupt"),
          threadId: launched.threadId,
          runId: launched.projection.runs[0]!.id,
        });
      }
      yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
        Stream.filter(
          (stored) => stored.event.type === "run.updated" && stored.event.payload.status === ending,
        ),
        Stream.runHead,
      );

      const queued = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:send`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:send`),
        text: "Sent during setup",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(queued.delivery, "queued");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const held = projection.runs.at(-1)!;
      assert.equal(held.status, "queued");
      assert.equal(held.queueHeld, true);

      // A message sent fresh after the setup ended waits behind it too, rather
      // than starting in the project checkout with no worktree.
      const sentAfter = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:start`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:start`),
        text: "Sent after setup",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAfter.delivery, "queued");
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:wake`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:wake`),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const wake = (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)!;
      assert.equal(wake.status, "queued");
      assert.isTrue(wake.queueHeld);

      const sentAgain = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make(`command:launch:late-queued-follow-up-${ending}:again`),
        threadId: launched.threadId,
        messageId: MessageId.make(`message:launch:late-queued-follow-up-${ending}:again`),
        text: "Sent after that",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(sentAgain.delivery, "queued");
      const after = yield* threads.getThreadProjection(launched.threadId);
      assert.isTrue(after.runs.find((run) => run.id === held.id)?.queueHeld);
      assert.deepStrictEqual(
        after.runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
        [
          ["queued", true],
          ["queued", true],
          ["queued", true],
          ["queued", true],
        ],
      );
      assert.equal(after.thread.worktreePath, null);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("replays a server-allocated launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const stanceChoice = { stance: "auto", chosenBy: "owner" } as const;
      const { threadId: _unusedThreadId, ...rest } = {
        ...launchInput({
          command: "command:launch:allocated-retry",
          thread: "unused",
          message: "Only once",
          workspace: { type: "worktree", baseRef: "main" },
        }),
        stanceChoice,
      };
      const first = yield* launches.launch(rest);
      assert.deepEqual(first.projection.thread.stanceChoice, stanceChoice);
      assert.deepEqual((yield* threads.getThreadShell(first.threadId))?.stanceChoice, stanceChoice);
      // One commit holds the thread and its first run, so no client sees the thread idle between.
      const launchCommits = yield* threads
        .streamStoredEventsFrom({ threadId: first.threadId })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.created" || stored.event.type === "run.created",
          ),
          Stream.take(2),
          Stream.runCollect,
        );
      assert.deepEqual(
        Array.from(launchCommits, (stored) => stored.commandId),
        [rest.commandId, rest.commandId],
      );
      yield* Deferred.await(setupEntered);
      const retry = yield* launches.launch(rest);
      assert.equal(first.threadId, retry.threadId);
      assert.isFalse(first.resumed);
      assert.isTrue(retry.resumed);
      // Clients drop their pending copy once the thread reaches the message's commit.
      assert.isNumber(first.sequence);
      assert.equal(retry.sequence, first.sequence);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      assert.equal(retry.projection.messages.length, 1);
      assert.equal(retry.projection.runs.length, 1);
      assert.equal(retry.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(retry.projection.runs[0]?.id, first.projection.runs[0]?.id);
      yield* Deferred.succeed(allowSetup, undefined);
      yield* threads.streamStoredEventsFrom({ threadId: first.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.commandId === CommandId.make(`${rest.commandId}:release`) &&
            stored.event.type === "run.updated",
        ),
        Stream.runHead,
      );
      const settled = yield* launches.launch(rest);
      assert.equal(settled.threadId, first.threadId);
      assert.isTrue(settled.resumed);
      assert.equal(settled.projection.messages[0]?.id, first.projection.messages[0]?.id);
      assert.equal(settled.projection.runs[0]?.id, first.projection.runs[0]?.id);
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted launch after the project disables the instance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const input = launchInput({
      command: "command:launch:retry-after-disable",
      thread: "thread:launch:retry-after-disable",
      message: "Hello",
    });
    const first = yield* launches.launch(input);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* launches.launch(input);
    assert.equal(retry.threadId, first.threadId);
    assert.isTrue(retry.resumed);

    const fresh = yield* launches
      .launch(
        launchInput({
          command: "command:launch:fresh-after-disable",
          thread: "thread:launch:fresh-after-disable",
          message: "Hello",
        }),
      )
      .pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an agent's launch never starts work above the modes it asks for", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The first launch, at full access, creates the thread without a message.
    const created = yield* launches.launch(
      launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
    );
    // The same key comes back from a narrower agent, now carrying a message,
    // as a retry or a concurrent launch that lost the create would.
    const failed = yield* launches
      .launch({
        ...launchInput({
          command: "command:launch:narrowed-retry",
          thread: "thread:narrowed",
          message: "Run this",
        }),
        runtimeMode: "approval-required",
        interactionMode: "plan",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "dispatch-message");
    const projection = yield* threads.getThreadProjection(created.threadId);
    assert.equal(projection.runs.length, 0);
    assert.equal(projection.messages.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rejects a server-allocated launch replay with a mismatching thread id", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:allocated-mismatch",
      thread: "unused",
      message: "Mismatch",
    });
    const first = yield* launches.launch(rest);
    const failed = yield* launches
      .launch({
        ...rest,
        threadId: ThreadId.make("thread:launch:allocated-mismatch"),
      })
      .pipe(Effect.flip);
    assert.notEqual(first.threadId, ThreadId.make("thread:launch:allocated-mismatch"));
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("does not treat an unrelated accepted command receipt as a launch", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make("thread:launch:unrelated-receipt");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:launch:unrelated-receipt:create"),
      threadId,
      projectId,
      title: "Existing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:launch:unrelated-receipt"),
      threadId,
      expectedEmpty: true,
    });
    const { threadId: _unusedThreadId, ...rest } = launchInput({
      command: "command:launch:unrelated-receipt",
      thread: "unused",
      message: "Should not become a launch",
    });
    const failed = yield* launches.launch(rest).pipe(Effect.flip);
    if (failed._tag !== "ThreadLaunchError") {
      assert.fail(`expected ThreadLaunchError, got ${failed._tag}`);
    }
    assert.equal(failed.operation, "create-thread");
    assert.include(String(failed.cause), "cannot be replayed");
    const projection = yield* threads.getThreadProjection(threadId);
    assert.equal(projection.messages.length, 0);
    assert.equal(projection.runs.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("bounds concurrent first launches to one thread per command", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId: _unusedThreadId, ...rest } = launchInput({
        command: "command:launch:concurrent-allocated",
        thread: "unused",
        message: "Race me",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const results = yield* Effect.all(
        [launches.launch(rest).pipe(Effect.exit), launches.launch(rest).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const winner = results.find(Exit.isSuccess);
      assert.isDefined(winner);
      const threadId = winner!.value.threadId;
      for (const result of results) {
        if (Exit.isSuccess(result)) {
          assert.equal(result.value.threadId, threadId);
          continue;
        }
        const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
        if (error._tag !== "ThreadLaunchError") {
          assert.fail(`expected ThreadLaunchError, got ${error._tag}`);
        }
        assert.equal(error.operation, "create-thread");
        assert.include(String(error.cause), "cannot be replayed");
        const retried = yield* launches.launch(rest);
        assert.equal(retried.threadId, threadId);
      }
      const projectThreads = yield* threads.listProjectThreads({
        projectId,
        includeSubagents: false,
      });
      assert.equal(projectThreads.length, 1);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.equal(projection.messages.length, 1);
      assert.equal(projection.runs.length, 1);
      yield* Deferred.await(setupEntered);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("does not let a failing same-command caller strand a concurrent durable launch", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const command = "command:launch:failed-owner-race";
      const [failed, launched] = yield* Effect.all(
        [
          launches
            .launch({
              ...launchInput({
                command,
                thread: "thread:launch:failed-owner-race",
                message: "This invalid reuse fails",
                workspace: { type: "worktree", baseRef: "main" },
              }),
              reuseExistingThread: true,
            })
            .pipe(Effect.exit),
          launches.launch(
            launchInput({
              command,
              thread: "thread:launch:successful-peer",
              message: "This peer persists",
              workspace: { type: "worktree", baseRef: "main" },
            }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.equal(launched.projection.runs[0]?.status, "preparing");
      const entered = yield* Deferred.await(setupEntered).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      assert.isTrue(Option.isSome(entered));
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports one concurrent same-command launch as new and the rest as resumed", () =>
  Effect.gen(function* () {
    // Both launches read no receipt before either one claims the thread.
    const arrived = yield* Ref.make(0);
    const bothRead = yield* Deferred.make<void>();
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () =>
          Ref.updateAndGet(arrived, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(bothRead)),
            Effect.as(Option.none()),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "command:launch:concurrent-resumed",
        thread: "thread:launch:concurrent-resumed",
      });
      const results = yield* Effect.all([launches.launch(input), launches.launch(input)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map((result) => result.resumed).sort(), [false, true]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "does not report a retry as resumed when the earlier attempt only claimed the thread",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:claimed-only",
          thread: "thread:launch:claimed-only",
          message: "Counted once",
        });
        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const retried = yield* launches.launch(input);
        assert.isFalse(retried.resumed);
        assert.isTrue((yield* launches.launch(input)).resumed);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "schedules an accepted preparing message exactly once, from its accepted worktree base",
  () =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fetched: Array<string> = [];
      const harness = makeHarness({
        fetchWorktreeBaseCommit: ({ refName }) =>
          Effect.sync(() => {
            fetched.push(refName);
            return null;
          }),
        hasCommit: ({ refName }) => Effect.succeed(refName === "main"),
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "command:launch:accepted-before-fork",
          thread: "thread:launch:accepted-before-fork",
          message: "Resume preparation",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const messageId = MessageId.make("message:launch:accepted-before-fork");

        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${input.commandId}:initial-message`),
          threadId: input.threadId,
          messageId,
          text: "Resume preparation",
          attachments: [],
          modelSelection: input.modelSelection,
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          },
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        const preparing = yield* threads.getThreadProjection(input.threadId);
        assert.equal(preparing.runs[0]?.status, "preparing");

        const [first, second] = yield* Effect.all(
          [launches.launch(input), launches.launch(input)],
          {
            concurrency: "unbounded",
          },
        );
        yield* Deferred.await(setupEntered);
        assert.isTrue(first.resumed);
        assert.isTrue(second.resumed);
        assert.equal(harness.runSetup.mock.calls.length, 1);
        assert.deepEqual(fetched, ["main"]);
        yield* Deferred.succeed(allowSetup, undefined);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("prepares a launch whose caller goes away after its first message commits", () =>
  Effect.gen(function* () {
    const messageCommitted = yield* Deferred.make<void>();
    const finishDispatch = yield* Deferred.make<void>();
    const setupEntered = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(Effect.as({ status: "no-script" as const })),
      dispatch: (command, dispatch) =>
        dispatch(command).pipe(
          Effect.tap((result) =>
            result.storedEvents.some((stored) => stored.event.type === "run.created")
              ? Deferred.succeed(messageCommitted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishDispatch)),
                )
              : Effect.void,
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launch = yield* Effect.forkChild(
        launches.launch(
          launchInput({
            command: "command:launch:caller-gone",
            thread: "thread:launch:caller-gone",
            message: "Prepare without the caller",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        ),
      );
      yield* Deferred.await(messageCommitted);
      yield* Effect.sync(() => launch.interruptUnsafe());
      yield* Deferred.succeed(finishDispatch, undefined);
      yield* Fiber.await(launch);
      yield* Deferred.await(setupEntered);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("creates a strong provider-thread mapping for an imported native session", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = {
      ...launchInput({
        command: "command:launch:imported-native-session",
        thread: "thread:launch:imported-native-session",
      }),
      importedNativeThread: {
        ref: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-session-42",
          strength: "strong" as const,
        },
        metadata: {
          title: "Native session",
          updatedAt: "2026-08-23T00:00:00Z",
        },
      },
    };

    const launched = yield* launches.launch(input);

    assert.deepInclude(launched.projection.providerThreads[0], {
      id: IdAllocator.deriveProviderThread({
        driver: input.importedNativeThread.ref.driver,
        providerInstanceId: modelSelection.instanceId,
        nativeThreadId: input.importedNativeThread.ref.nativeId,
      }),
      driver: input.importedNativeThread.ref.driver,
      providerInstanceId: modelSelection.instanceId,
      appThreadId: input.threadId,
      nativeThreadRef: input.importedNativeThread.ref,
      status: "not_loaded",
      nativeMetadata: input.importedNativeThread.metadata,
    });
    assert.equal(
      launched.projection.thread.activeProviderThreadId,
      launched.projection.providerThreads[0]?.id,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("shared intake preserves durable attachment bytes after a lost launch result", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-message-intake-" }).pipe(
    Layer.provideMerge(
      DocumentText.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const input = {
      ...launchInput({ command: "intake-launch", thread: "intake-thread" }),
      initialMessage: {
        messageId: MessageId.make("intake-first"),
        text: "First [file](t3-context://v1/file/intake-file)",
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("intake-file"),
              kind: "file" as const,
              label: attachment.name,
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          ],
        },
        attachments: [attachment],
      },
    };
    const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        launch: (request) =>
          launches.launch(request).pipe(
            Effect.andThen(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: request.commandId,
                projectId,
                cause: "lost result after acceptance",
              }),
            ),
          ),
        checkWorktreeBase: launches.checkWorktreeBase,
        isNonGitProject: launches.isNonGitProject,
        retryPreparation: launches.retryPreparation,
        prepareRun: launches.prepareRun,
        prepareReleasedWorkspace: launches.prepareReleasedWorkspace,
        terminalCwd: launches.terminalCwd,
        releaseUnusedWorkspace: launches.releaseUnusedWorkspace,
      }),
      Effect.flip,
    );
    assert.equal(failed._tag, "ThreadLaunchError");
    const accepted = yield* threads.getThreadProjection(input.threadId);
    const stored = accepted.messages.find(
      (message) => message.id === input.initialMessage.messageId,
    );
    assert.isDefined(stored);
    assert.notEqual(stored.attachments[0]?.id, attachment.id);
    const record = stored.context?.records[0];
    assert.isDefined(record);
    assert.equal((record as { attachmentId: string }).attachmentId, stored.attachments[0]?.id);
    const userItem = accepted.turnItems.find(
      (item) => item.type === "user_message" && item.messageId === stored.id,
    );
    assert.ok(userItem?.type === "user_message");
    assert.deepEqual(userItem.context, stored.context);
    const storedPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: stored.attachments[0]!,
    });
    assert.isNotNull(storedPath);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const replayed = yield* ThreadMessageIntake.launchThread(input);
    assert.equal(replayed.projection.messages[0]?.id, stored.id);
    assert.deepEqual(replayed.projection.messages[0]?.attachments, stored.attachments);
    const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
      files.filter((name) => !name.startsWith("pending-")),
    );
    assert.equal((yield* claimedFiles).length, 1);

    const duplicate = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-duplicate-create"),
      initialMessage: { ...input.initialMessage, messageId: MessageId.make("intake-duplicate") },
    }).pipe(Effect.result);
    assert.ok(Result.isFailure(duplicate));
    assert.ok(duplicate.failure._tag === "ThreadLaunchError");
    assert.equal(duplicate.failure.operation, "create-thread");
    assert.propertyVal(duplicate.failure.cause, "_tag", "OrchestratorThreadAlreadyExistsError");
    assert.equal((yield* claimedFiles).length, 1);
    assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

    const missingProject = yield* ThreadMessageIntake.launchThread({
      ...input,
      commandId: CommandId.make("intake-no-project"),
      projectId: ProjectId.make("missing-project"),
    }).pipe(Effect.flip);
    assert.equal(missingProject._tag, "ThreadLaunchError");
    assert.equal((yield* claimedFiles).length, 1);
    const missingThread = yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-no-thread"),
      threadId: ThreadId.make("missing-thread"),
      messageId: MessageId.make("intake-missing"),
      text: "Missing",
      attachments: [attachment],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.flip);
    assert.equal(missingThread._tag, "OrchestratorProjectionError");
    assert.equal((yield* claimedFiles).length, 1);

    const dispatch = dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-dispatch"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-second"),
      text: "Second",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* dispatch;
    yield* dispatch;
    const queuedProjection = yield* threads.getThreadProjection(input.threadId);
    const queuedRun = queuedProjection.runs.find(
      (run) => run.userMessageId === MessageId.make("intake-second"),
    );
    assert.isDefined(queuedRun);
    assert.equal(queuedRun.status, "queued");
    const queuedMessage = queuedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(queuedMessage);
    const file: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make(createPendingAttachmentId("pdf")),
      name: "queued.pdf",
      mimeType: "application/pdf",
      sizeBytes: 4,
    };
    const filePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: file,
    });
    assert.isNotNull(filePath);
    yield* fs.writeFile(filePath, new Uint8Array([5, 6, 7, 8]));
    const edit = dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "Edited with a file",
      attachments: [...queuedMessage.attachments, file],
    });
    yield* edit;
    yield* edit;
    const editedProjection = yield* threads.getThreadProjection(input.threadId);
    const editedMessage = editedProjection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    assert.isDefined(editedMessage);
    assert.equal(editedMessage.attachments.length, 2);
    assert.deepEqual(editedMessage.attachments[0], queuedMessage.attachments[0]);
    assert.notEqual(editedMessage.attachments[1]?.id, file.id);
    const durableFilePath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: editedMessage.attachments[1]!,
    });
    assert.isNotNull(durableFilePath);
    assert.deepEqual(yield* fs.readFile(durableFilePath), new Uint8Array([5, 6, 7, 8]));
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const beforeRejectedEdit = (yield* claimedFiles).length;
    const rejectedEdit = yield* dispatchIntakeCommand({
      type: "queued-run.edit",
      commandId: CommandId.make("intake-edit-rejected"),
      threadId: input.threadId,
      runId: queuedRun.id,
      text: "",
      attachments: [file],
    }).pipe(Effect.flip);
    assert.equal(rejectedEdit._tag, "OrchestratorCommandRejectedError");
    assert.equal((yield* claimedFiles).length, beforeRejectedEdit);
    assert.deepEqual(yield* fs.readFile(filePath), new Uint8Array([5, 6, 7, 8]));
    const send = ThreadMessageIntake.sendToThread({
      commandId: CommandId.make("intake-send"),
      projectId,
      threadId: input.threadId,
      messageId: MessageId.make("intake-third"),
      text: "Third",
      attachments: [attachment],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* send;
    yield* send;
    assert.equal((yield* claimedFiles).length, 4);
    const final = yield* threads.getThreadProjection(input.threadId);
    assert.equal(final.messages.length, 3);
    for (const message of final.messages) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: message.attachments[0]!,
      });
      assert.isNotNull(path);
      assert.deepEqual(yield* fs.readFile(path), new Uint8Array([1, 2, 3, 4]));
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.effect("cancels tracked setup before provider work is released", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const renamed = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renamed, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () =>
        Deferred.await(renamed).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:cancel-tracked",
        thread: "thread:cancel-tracked",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(entered);
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.isNull(projection.thread.worktreePath);
      assert.deepEqual(harness.deleteLocalBranch.mock.calls[0]?.[0], {
        cwd: "/repo",
        refName: "generated-branch",
        force: true,
      });
      assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
    }).pipe(Effect.provide(harness.layer));
  }),
);

// A project whose approved layout command leaves a line in `ran` each time it runs.
const withLayoutProject = <A, E>(
  test: (context: {
    readonly ran: Effect.Effect<string>;
    readonly harness: ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
  options: Omit<HarnessOptions, "taskFolders"> = {},
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-layout-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    const ran = path.join(tmp, "ran");
    yield* fileSystem.makeDirectory(shop);
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "launch@example.test"],
      ["config", "user.name", "Launch"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd: shop, args });
    }
    yield* fileSystem.writeFileString(
      path.join(shop, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
        },
      }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const harness = makeHarness({
        ...options,
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fileSystem.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
        harness,
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerGit)), Effect.scoped);
};

it.live(
  "a thread started through a link below full access gets no worktree from a project's layout command",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = Effect.fnUntraced(function* (
          name: string,
          access: "full-access" | "auto-accept-edits",
        ) {
          const launched = yield* launches.launch({
            ...launchInput({
              command: `launch:${name}`,
              thread: `thread:${name}`,
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access },
          });
          return yield* preparationSettled(launched.threadId);
        });

        const limited = yield* launch("limited", "auto-accept-edits");
        assert.equal(limited.runs[0]?.status, "failed");
        assert.isNull(limited.thread.worktreePath);
        assert.equal(yield* ran, "");

        // Preparing the same run again reads the link from the thread, not from a request.
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:limited:retry"),
          threadId: limited.thread.id,
          runId: limited.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: limited.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A first message sent into an empty thread the link started names no link; the
        // thread's own link still decides.
        const emptyThreadId = ThreadId.make("thread:limited-empty");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("launch:limited-empty:create"),
          threadId: emptyThreadId,
          projectId,
          title: "Linked",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin: {
            sessionId: "mcp-session:linked",
            label: "Linked laptop",
            access: "auto-accept-edits",
          },
        });
        yield* launches.launch({
          ...launchInput({
            command: "launch:limited-empty",
            thread: emptyThreadId,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-empty" },
          }),
          reuseExistingThread: true,
        });
        const reused = yield* preparationSettled(emptyThreadId);
        assert.equal(reused.runs[0]?.status, "failed");
        assert.isNull(reused.thread.worktreePath);
        assert.equal(yield* ran, "");

        const full = yield* launch("full", "full-access");
        assert.equal(full.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live(
  "an agent's launch runs a project's approved layout command only when the thread that asked is in Full access",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const asker = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
        ) {
          const threadId = ThreadId.make(`thread:asker-${name}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`asker:${name}`),
            threadId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          return threadId;
        });
        const launch = Effect.fnUntraced(function* (
          name: string,
          runtimeMode: "full-access" | "auto",
          senderThreadId?: ThreadId,
        ) {
          const input = launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          });
          const launched = yield* launches.launch({
            ...input,
            runtimeMode,
            initialMessage: {
              ...input.initialMessage!,
              ...(senderThreadId === undefined ? {} : { senderThreadId }),
            },
            createdBy: "agent",
            creationSource: "mcp",
          });
          return yield* preparationSettled(launched.threadId);
        });

        // No thread asked, so the new thread's own modes stand in for whoever did.
        const unnamed = yield* launch("unnamed", "auto");
        assert.equal(unnamed.runs[0]?.status, "failed");
        assert.isNull(unnamed.thread.worktreePath);
        assert.equal(yield* ran, "");

        // The thread that asked decides, whatever modes it gave the new one.
        const below = yield* launch("below", "full-access", yield* asker("below", "auto"));
        assert.equal(below.runs[0]?.status, "failed");
        assert.equal(yield* ran, "");

        // Preparing the run again is still that thread's request.
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:below:retry"),
          threadId: below.thread.id,
          runId: below.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: below.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A thread that asked and can no longer be read is not replaced by the new one.
        const gone = yield* launch("gone", "full-access", ThreadId.make("thread:asker-gone"));
        assert.equal(gone.runs[0]?.status, "failed");
        assert.equal(yield* ran, "");

        // A Full access thread may start a narrower one in a worktree.
        const above = yield* launch("above", "auto", yield* asker("above", "full-access"));
        assert.equal(above.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);

it.live("a repeated launch is prepared for the thread that asked for the accepted one", () =>
  withLayoutProject(({ ran }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const asker = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "auto",
      ) {
        const threadId = ThreadId.make(`thread:asker-${name}`);
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`asker:${name}`),
          threadId,
          projectId,
          title: "Asker",
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return threadId;
      });
      const below = yield* asker("below", "auto");
      const above = yield* asker("above", "full-access");
      const input = launchInput({
        command: "launch:repeated",
        thread: "thread:repeated",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/repeated" },
      });
      // The launch as it was accepted, its run still waiting to be prepared: what a
      // server that stopped before preparing it holds when it starts again.
      yield* threads.dispatch({
        type: "thread.create",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/repeated",
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
        initialMessage: {
          ...input.initialMessage!,
          senderThreadId: below,
          workspaceStrategy: input.workspaceStrategy,
        },
      });

      const repeated = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, senderThreadId: above },
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.isTrue(repeated.resumed);

      const settled = yield* preparationSettled(repeated.threadId);
      assert.equal(settled.messages[0]?.senderThreadId, below);
      assert.equal(settled.runs[0]?.status, "failed");
      assert.isNull(settled.thread.worktreePath);
      assert.equal(yield* ran, "");
    }),
  ),
);

it.live(
  "an agent's launch leaves a project's layout command unrun when the thread that asked leaves Full access before the worktree is made",
  () => {
    // Runs once the launch is being prepared, before its worktree is made.
    let whilePreparing: Effect.Effect<void> = Effect.void;
    return withLayoutProject(
      ({ ran }) =>
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const askerId = ThreadId.make("thread:asker");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("asker:create"),
            threadId: askerId,
            projectId,
            title: "Asker",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          whilePreparing = threads
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("asker:lower"),
              threadId: askerId,
              runtimeMode: "auto",
            })
            .pipe(Effect.orDie);
          const input = launchInput({
            command: "launch:lowered",
            thread: "thread:lowered",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
          });
          const launched = yield* launches.launch({
            ...input,
            initialMessage: { ...input.initialMessage!, senderThreadId: askerId },
            createdBy: "agent",
            creationSource: "mcp",
          });

          const settled = yield* preparationSettled(launched.threadId);
          assert.equal(settled.runs[0]?.status, "failed");
          assert.isNull(settled.thread.worktreePath);
          assert.equal(yield* ran, "");
        }),
      { hasCommit: () => Effect.suspend(() => whilePreparing).pipe(Effect.as(false)) },
    );
  },
);

it.effect(
  "an agent's launch leaves the project's setup script unrun when its thread leaves Full access while the worktree is made",
  () => {
    let whileCreating: Effect.Effect<void> = Effect.void;
    const harness = makeHarness({
      createWorktree: (input) =>
        Effect.suspend(() => whileCreating).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const input = launchInput({
        command: "launch:lowered",
        thread: "thread:lowered",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/lowered" },
      });
      whileCreating = threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("launch:lowered:lower"),
          threadId: input.threadId,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.orDie);
      const launched = yield* launches.launch({
        ...input,
        createdBy: "agent",
        creationSource: "mcp",
      });

      yield* preparationSettled(launched.threadId);
      assert.equal(
        (yield* tracker.get(launched.threadId))?.stages.find((stage) => stage.id === "setup-script")
          ?.status,
        "skipped",
      );
      assert.equal(harness.runSetup.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "an agent's launch from a thread below Full access leaves the project's setup script unrun",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launch = Effect.fnUntraced(function* (
        name: string,
        runtimeMode: "full-access" | "approval-required",
      ) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `launch:${name}`,
            thread: `thread:${name}`,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
          }),
          runtimeMode,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* preparationSettled(launched.threadId);
        return (yield* tracker.get(launched.threadId))?.stages.find(
          (stage) => stage.id === "setup-script",
        )?.status;
      });

      assert.equal(yield* launch("supervised", "approval-required"), "skipped");
      assert.equal(harness.runSetup.mock.calls.length, 0);

      yield* launch("full", "full-access");
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("launches into a task folder and leaves nothing behind when its setup is cancelled", () => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-folders-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "launch-test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    // A project folder that is not a repository, holding two that are.
    const shop = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
    );
    const repositories = [path.join(shop, "api"), path.join(shop, "web")];
    for (const folder of repositories) {
      yield* fileSystem.makeDirectory(folder);
      yield* run(folder, "init", "-b", "main");
      yield* run(folder, "config", "user.email", "launch@example.test");
      yield* run(folder, "config", "user.name", "Launch");
      yield* fileSystem.writeFileString(path.join(folder, "README.md"), "start\n");
      yield* run(folder, "add", ".");
      yield* run(folder, "commit", "-m", "initial");
    }
    state.workspaceRoot = shop;
    state.trackedFolders = repositories.map((folder) => ({
      path: folder,
      name: path.basename(folder),
    }));
    const entered = yield* Deferred.make<void>();
    const harness = makeHarness({
      taskFolders: layerTaskFolders,
      runSetup: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:task-folder",
          thread: "thread:task-folder",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
        }),
      );
      yield* Deferred.await(entered);

      const { thread } = yield* threads.getThreadProjection(launched.threadId);
      const taskFolder = yield* taskFolders.find(thread.worktreePath!);
      assert.equal(thread.worktreePath, taskFolder?.projectPath);
      assert.equal(thread.branch, "feature/launch");
      assert.sameMembers(
        taskFolder!.repositories.map((repository) => repository.repositoryPath),
        repositories,
      );
      for (const repository of taskFolder!.repositories) {
        assert.equal(
          yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature/launch",
        );
      }
      const stages = (yield* tracker.get(launched.threadId))!.stages;
      assert.deepEqual(
        stages.map((stage) => [stage.id, stage.status]),
        [
          ["fetch", "skipped"],
          ["checkout", "done"],
          ["submodules", "skipped"],
          ["setup-script", "running"],
          ["agent", "pending"],
        ],
      );
      assert.match(stages[1]?.detail ?? "", /\(2 of 2\)$/);

      assert.isTrue(yield* tracker.cancel(launched.threadId));

      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.isNull(yield* taskFolders.find(taskFolder!.root));
      assert.isFalse(yield* fileSystem.exists(taskFolder!.root));
      for (const folder of repositories) {
        assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
        assert.notInclude(yield* run(folder, "worktree", "list", "--porcelain"), taskFolder!.root);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit), Effect.scoped);
});

it.effect(
  "deletes a claimed worktree's branch when setup is cancelled before checkout returns",
  () =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.make<void>();
      const harness = makeHarness({
        createWorktree: (_input, options) =>
          (options?.progress?.onWorktreeClaimed?.("/repo-worktrees/feature") ?? Effect.void).pipe(
            Effect.andThen(Deferred.succeed(claimed, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:cancel-claimed",
            thread: "thread:cancel-claimed",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(claimed);
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.equal(harness.removeWorktree.mock.calls[0]?.[0].path, "/repo-worktrees/feature");
        assert.equal(
          harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
          harness.createWorktree.mock.calls[0]?.[0].newRefName,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("stops an in-flight branch rename when tracked setup is cancelled", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const branchNameInterrupted = yield* Deferred.make<void>();
    const renameAttempted = yield* Deferred.make<void>();
    const harness = makeHarness({
      renameBranch: (input) =>
        Deferred.succeed(renameAttempted, undefined).pipe(Effect.as({ branch: input.newBranch })),
      runSetup: () => Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
          Effect.onInterrupt(() => Deferred.succeed(branchNameInterrupted, undefined)),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:cancel-renaming",
          thread: "thread:cancel-renaming",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(setupEntered);
      yield* Deferred.await(branchNameStarted);
      assert.isTrue(yield* tracker.cancel(launched.threadId));
      yield* Deferred.succeed(allowBranchName, undefined);
      yield* Effect.raceFirst(
        Deferred.await(branchNameInterrupted),
        Deferred.await(renameAttempted),
      );
      assert.isTrue(
        yield* Deferred.isDone(branchNameInterrupted),
        "the cancelled setup's branch rename kept running",
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
      assert.equal(
        harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
        harness.createWorktree.mock.calls[0]?.[0].newRefName,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent of a new worktree thread only after its branch is renamed", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const releasedAtRename = yield* Deferred.make<boolean>();
    let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
      renameBranch: (input) =>
        Effect.suspend(() => releaseEffects).pipe(
          Effect.flatMap((effects) => Deferred.succeed(releasedAtRename, effects.length > 0)),
          Effect.as({ branch: input.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput({
        command: "launch:release-after-rename",
        thread: "thread:release-after-rename",
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      });
      releaseEffects = outbox
        .listByCommandId(CommandId.make(`${input.commandId}:release`))
        .pipe(Effect.orDie);
      const launched = yield* launches.launch(input);
      yield* Deferred.await(branchNameStarted);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some(
              (stage) => stage.id === "setup-script" && stage.status === "skipped",
            ) === true,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(allowBranchName, undefined);
      assert.isFalse(
        yield* Deferred.await(releasedAtRename),
        "the agent's run was released while its branch still had the temporary name",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("names a new worktree thread's branch while its worktree is being created", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const renamedTo = yield* Deferred.make<string>();
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.as({ branch: "generated-branch" }),
        ),
      createWorktree: (input) =>
        Deferred.await(branchNameStarted).pipe(
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
      renameBranch: (input) =>
        Deferred.succeed(renamedTo, input.newBranch).pipe(Effect.as({ branch: input.newBranch })),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(
        launchInput({
          command: "launch:name-during-checkout",
          thread: "thread:name-during-checkout",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      assert.equal(yield* Deferred.await(renamedTo), "generated-branch");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("tells the thread when its worktree branch could not be renamed", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      generateBranchName: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateBranchName",
            detail: "Failed to spawn Codex CLI process",
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-fails",
          thread: "thread:rename-fails",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.equal(notice?.type === "system_notice" ? notice.runId : null, projection.runs[0]?.id);
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Failed to spawn Codex CLI process`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("starts the agent on the temporary branch when branch naming hangs", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      // A rate-limited provider retries until the CLI's own timeout, minutes later.
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:rename-hangs",
          thread: "thread:rename-hangs",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      yield* TestClock.adjust("20 seconds");
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.include(
        notice?.type === "system_notice" ? notice.message : "",
        `stays ${projection.thread.branch}. Text generation failed in generateBranchName: Timed out after 20 seconds.`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("reports submodule downloads as their own setup step", () =>
  Effect.gen(function* () {
    const progressReady =
      yield* Deferred.make<
        NonNullable<
          NonNullable<
            Parameters<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>[1]
          >["progress"]
        >
      >();
    const release = yield* Deferred.make<void>();
    const harness = makeHarness({
      createWorktree: (input, options) =>
        Deferred.succeed(progressReady, options?.progress ?? {}).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            worktree: {
              path: "/repo-worktrees/feature",
              refName: input.newRefName,
              headSha: "abc",
            },
          } as never),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:submodule-progress",
          thread: "thread:submodule-progress",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const stage = (id: string) =>
        tracker
          .get(launched.threadId)
          .pipe(Effect.map((snapshot) => snapshot?.stages.find((entry) => entry.id === id)));
      const progress = yield* Deferred.await(progressReady);
      const line = (text: string) => progress.onSubmoduleLine?.(text) ?? Effect.void;

      yield* progress.onSubmodulesStarted?.() ?? Effect.void;
      yield* line("Receiving objects:  20% (2/10), 4.00 MiB | 1.50 MiB/s");
      yield* line("Receiving objects:  30% (3/10), 6.00 MiB | 1.50 MiB/s");
      assert.equal((yield* stage("checkout"))?.status, "done");
      assert.deepInclude(yield* stage("submodules"), {
        status: "running",
        detail: "Receiving objects: 20% (2/10), 4.00 MiB | 1.50 MiB/s",
      });

      yield* TestClock.adjust("1 second");
      yield* line("Receiving objects:  60% (6/10), 12.00 MiB | 1.50 MiB/s");
      assert.equal(
        (yield* stage("submodules"))?.detail,
        "Receiving objects: 60% (6/10), 12.00 MiB | 1.50 MiB/s",
      );

      yield* line("Submodule path 'vendor/o'hare': checked out 'abc'");
      yield* progress.onSubmodulesFinished?.({ ok: true, detail: null }) ?? Effect.void;
      yield* Deferred.succeed(release, undefined);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase !== "running"),
        Stream.runHead,
      );
      assert.deepInclude(yield* stage("submodules"), {
        status: "done",
        detail: "vendor/o'hare",
      });
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([0, 1])("releases an async setup before its completion with exit %s", (exitCode) =>
  Effect.gen(function* () {
    const completion = yield* Deferred.make<{ exitCode: number | null; durationMs: number }>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Deferred.await(completion),
        }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: `command:launch:async-${exitCode}`,
          thread: `thread:launch:async-${exitCode}`,
          message: "Start during setup",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (snapshot) =>
            snapshot?.stages.some((stage) => stage.id === "agent" && stage.status === "done") ===
            true,
        ),
        Stream.runHead,
      );
      const running = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(running.runs[0]?.status, "starting");
      assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
      yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter((snapshot) => snapshot?.phase === "done"),
        Stream.runHead,
      );
      const settled = yield* tracker.get(launched.threadId);
      assert.equal(
        settled?.stages.find((stage) => stage.id === "setup-script")?.status,
        exitCode === 0 ? "done" : "failed",
      );
      assert.deepInclude(
        settled?.stages.find((stage) => stage.id === "submodules"),
        { status: "skipped", detail: "none" },
      );
      assert.equal(
        (yield* threads.getThreadProjection(launched.threadId)).runs[0]?.status,
        "starting",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shows an async setup as done while the agent still waits for its branch name", () =>
  Effect.gen(function* () {
    const branchNameStarted = yield* Deferred.make<void>();
    const allowBranchName = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Effect.succeed({
          status: "started" as const,
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup",
          cwd: "/repo-worktrees/feature",
          completion: Effect.succeed({ exitCode: 0, durationMs: 1 }),
        }),
      generateBranchName: () =>
        Deferred.succeed(branchNameStarted, undefined).pipe(
          Effect.andThen(Deferred.await(allowBranchName)),
          Effect.as({ branch: "generated-branch" }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:async-setup-before-name",
          thread: "thread:async-setup-before-name",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* Deferred.await(branchNameStarted);
      const snapshot = yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (current) =>
            current?.stages.some(
              (stage) =>
                (stage.id === "setup-script" &&
                  (stage.status === "done" || stage.status === "failed")) ||
                (stage.id === "agent" && stage.status === "done"),
            ) === true,
        ),
        Stream.runHead,
      );
      const stages = Option.getOrUndefined(snapshot)?.stages ?? [];
      const setupStage = stages.find((stage) => stage.id === "setup-script");
      assert.equal(setupStage?.status, "done");
      assert.isNotNull(setupStage?.endedAt ?? null);
      assert.notEqual(stages.find((stage) => stage.id === "agent")?.status, "done");
      yield* Deferred.succeed(allowBranchName, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["origin/master", ":/initial"])(
  "refuses a worktree in a non-Git project before checking base %s",
  (baseRef) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        git: { repositoryRoot: () => Effect.succeed(null) },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const result = yield* launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: true },
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, ThreadLaunch.ThreadLaunchNotRepositoryError);
          assert.deepInclude(result.failure, {
            projectId,
            projectTitle: project.title,
            workspaceRoot: project.workspaceRoot,
          });
        }
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: { type: "root" } });
        yield* launches.checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "existing_worktree", worktreePath: "/existing-worktree" },
        });
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("leaves uncertain Git detection failures to workspace preparation", () =>
  Effect.gen(function* () {
    const harness = makeHarness({
      git: {
        repositoryRoot: () =>
          Effect.fail(
            new GitCommandError({
              operation: "detect-repository",
              command: "git",
              cwd: project.workspaceRoot,
              detail: "Detection failed.",
            }),
          ),
      },
      hasCommit: () => Effect.succeed(true),
    });
    yield* ThreadLaunch.ThreadLaunchService.pipe(
      Effect.flatMap((launches) =>
        launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy }),
      ),
      Effect.provide(harness.layer),
    );
  }),
);

it.effect.each([
  { name: "is missing", baseRef: "t3/renamed", startFromOrigin: false, origin: true },
  {
    name: "has no origin to come from",
    baseRef: "t3/renamed",
    startFromOrigin: true,
    origin: false,
  },
  {
    name: "was deleted on its remote",
    baseRef: "origin/development",
    startFromOrigin: true,
    origin: true,
  },
  {
    name: "is a previous checkout there never was",
    baseRef: "-",
    startFromOrigin: false,
    origin: true,
  },
])("refuses a new worktree whose base ref $name", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
      fetchWorktreeBaseCommit: () => Effect.succeed(null),
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed(testCase.origin ? { remoteName: "origin", branchName: "main" } : null),
        hasRefNamed: () => Effect.succeed(false),
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const error = yield* launches
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: testCase.baseRef,
            startFromOrigin: testCase.startFromOrigin,
          },
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBaseRefError",
        projectId,
        baseRef: testCase.baseRef,
      });
      assert.equal(
        error.message,
        `Base ref "${testCase.baseRef}" does not resolve to a commit in project "Project" (/repo).`,
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("refuses a new worktree whose explicit branch already exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-branch-exists-" });
    const cwd = `${directory}/repo`;
    const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
    yield* fs.makeDirectory(cwd);
    const command = (args: string[]) => git.execute({ operation: "launch-test", cwd, args });
    yield* command(["init", "-b", "main"]);
    yield* command(["config", "user.name", "Test"]);
    yield* command(["config", "user.email", "test@example.test"]);
    yield* command(["commit", "--allow-empty", "-m", "initial"]);
    yield* command(["branch", "feature/idle"]);
    yield* command(["branch", temporaryBranch]);
    // Resolves as `refs/heads/feature/tagged` although no such branch exists.
    yield* command(["tag", "refs/heads/feature/tagged"]);
    yield* command(["worktree", "add", "-b", "feature/taken", `${directory}/taken`]);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        command(["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: { listLocalBranchNames: () => git.listLocalBranchNames(cwd) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const check = (branch: string, baseRef = "main") =>
        launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (error) => [branch, error._tag],
            }),
          );
      assert.deepEqual(
        yield* Effect.forEach(
          ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
          (branch) => check(branch),
        ),
        [
          ["feature/idle", "ThreadLaunchBranchExistsError"],
          ["feature/taken", "ThreadLaunchBranchExistsError"],
          [temporaryBranch, "ThreadLaunchBranchExistsError"],
          ["feature/fresh", "accepted"],
          ["feature/tagged", "accepted"],
        ],
      );
      // A `:/text` base skips the base check but not the branch check.
      assert.deepEqual(yield* check("feature/taken", ":/initial"), [
        "feature/taken",
        "ThreadLaunchBranchExistsError",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-branch-exists-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  { requested: "werkstatt/baseline", blocking: "werkstatt" },
  { requested: "foo", blocking: "foo/bar" },
])("refuses a new worktree branch $requested that collides with branch $blocking", (testCase) =>
  Effect.gen(function* () {
    const harness = makeHarness({
      hasCommit: () => Effect.succeed(true),
      git: { listLocalBranchNames: () => Effect.succeed(["main", "werkstatt", "foo/bar"]) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const workspace = { type: "worktree" as const, baseRef: "main", branch: testCase.requested };
      const commandId = CommandId.make("launch:branch-conflict");
      const check = (branch: string) =>
        launches.checkWorktreeBase({
          commandId,
          projectId,
          workspaceStrategy: { ...workspace, branch },
        });
      yield* check("werkstatt-baseline");
      const error = yield* check(testCase.requested).pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ThreadLaunchBranchConflictError",
        branch: testCase.requested,
        conflictingBranch: testCase.blocking,
      });
      yield* launches.launch(
        launchInput({ command: commandId, thread: "thread:branch-conflict", workspace }),
      );
      yield* check(testCase.requested);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("replays an accepted send after the project disables the instance", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-send-retry-" }).pipe(
    Layer.provideMerge(
      DocumentText.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const created = yield* launches.launch(
      launchInput({
        command: "command:send:retry-setup",
        thread: "thread:send:retry-after-disable",
      }),
    );

    const sendInput = {
      commandId: CommandId.make("command:send:retry-after-disable"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:send:retry-after-disable"),
      text: "Hello again",
      attachments: [],
      mode: "auto" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const first = yield* ThreadMessageIntake.sendToThread(sendInput);

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    });

    const retry = yield* ThreadMessageIntake.sendToThread(sendInput);
    assert.equal(retry.message.id, first.message.id);

    const fresh = yield* ThreadMessageIntake.sendToThread({
      ...sendInput,
      commandId: CommandId.make("command:send:fresh-after-disable"),
      messageId: MessageId.make("message:send:fresh-after-disable"),
    }).pipe(Effect.flip);
    if (fresh._tag !== "ThreadManagementProviderInstanceDisabledError") {
      assert.fail(`expected ThreadManagementProviderInstanceDisabledError, got ${fresh._tag}`);
    }
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

const unusedWorkspace = "/slipjay/workspaces/build-the-feature";
const releaseEffect = { type: "thread-workspace.release" } as const;

const deleteThread = (threadId: ThreadId, commandId: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make(commandId),
      threadId,
    });
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    return (yield* outbox.listByCommandId(CommandId.make(commandId))).map(
      (effect) => effect.request,
    );
  });

it.effect("gives a deleted never-run thread's own SlipJay workspace back", () => {
  const harness = makeHarness({ slipjay: true });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch(
      launchInput({ command: "command:warm", thread: "thread:warm" }),
    );
    yield* waitForThreadProjection(threads, threadId, () =>
      threads
        .getThreadProjection(threadId)
        .pipe(Effect.map((projection) => projection.thread.worktreePath === unusedWorkspace)),
    );
    const requests = yield* deleteThread(threadId, "command:warm:delete");
    assert.deepInclude(requests, releaseEffect);
    assert.isTrue(yield* launches.releaseUnusedWorkspace(threadId));
    assert.deepEqual(
      harness.releaseWorkspace.mock.calls.map(([input]) => input),
      [{ projectRoot: "/repo", path: unusedWorkspace }],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "stops a warm thread's workspace preparation when it is deleted, and still gives it back",
  () => {
    const entered = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      slipjay: true,
      runSetup: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:preparing", thread: "thread:preparing" }),
      );
      yield* Deferred.await(entered);
      yield* deleteThread(threadId, "command:preparing:delete");
      yield* launches.releaseUnusedWorkspace(threadId);
      assert.isAbove(harness.releaseWorkspace.mock.calls.length, 0);
      assert.isTrue(
        harness.releaseWorkspace.mock.calls.every(([input]) => input.path === unusedWorkspace),
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("keeps the workspace of a deleted thread that has run", () => {
  const harness = makeHarness({ slipjay: true });
  return Effect.gen(function* () {
    const run = yield* launchSlipJayRun("thread:ran");
    const requests = yield* deleteThread(run.threadId, "command:ran:delete");
    assert.notDeepInclude(requests, releaseEffect);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("leaves a managed task's workspace alone when its never-run thread is deleted", () => {
  const harness = makeHarness({ slipjay: true });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch(
      launchInput({
        command: "command:managed",
        thread: "thread:managed",
        workspace: { type: "existing_worktree", worktreePath: unusedWorkspace },
        agentTask: managedTaskBinding(unusedWorkspace),
      }),
    );
    yield* waitForThreadProjection(threads, threadId, () =>
      threads
        .getThreadProjection(threadId)
        .pipe(Effect.map((projection) => projection.thread.worktreePath === unusedWorkspace)),
    );
    yield* deleteThread(threadId, "command:managed:delete");
    assert.isFalse(yield* launches.releaseUnusedWorkspace(threadId));
    assert.isEmpty(harness.releaseWorkspace.mock.calls);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "warms the provider once a message-less launch's workspace is ready, and frees it on delete",
  () => {
    const warmupCalls: Array<string> = [];
    const custodyCalls: Array<string> = [];
    const harness = makeHarness({ slipjay: true, warmupCalls, custodyCalls });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:warmed", thread: "thread:warmed" }),
      );
      yield* waitForThreadProjection(threads, threadId, () =>
        Effect.succeed(warmupCalls.length > 0),
      );
      // The workspace is the thread's own, so the warm-up also takes its first baseline.
      assert.deepEqual(warmupCalls, [`warm:${threadId}:with-baseline`]);
      assert.equal(
        (yield* threads.getThreadProjection(threadId)).thread.worktreePath,
        unusedWorkspace,
      );
      yield* deleteThread(threadId, "command:warmed:delete");
      yield* launches.releaseUnusedWorkspace(threadId);
      assert.deepEqual(warmupCalls, [`warm:${threadId}:with-baseline`, `release:${threadId}`]);
      // The first run was admitted ahead, and ended before its checkout went back.
      const firstRun = IdAllocator.derive.run({ threadId, ordinal: 1 });
      assert.deepEqual(custodyCalls, [
        `admit:${firstRun}`,
        `end:${firstRun}`,
        `settle:${firstRun}`,
      ]);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("a delete during the warm-up's admission ends it again once it is held", () =>
  Effect.gen(function* () {
    const warmupCalls: Array<string> = [];
    const custodyCalls: Array<string> = [];
    const admitHold = { started: yield* Deferred.make<void>(), gate: yield* Deferred.make<void>() };
    const secondSettle = yield* Deferred.make<void>();
    const harness = makeHarness({
      slipjay: true,
      warmupCalls,
      custodyCalls,
      admitHold,
      onSettle: Effect.suspend(() =>
        custodyCalls.filter((call) => call.startsWith("settle:")).length === 2
          ? Deferred.succeed(secondSettle, undefined)
          : Effect.void,
      ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:warm-deleted", thread: "thread:warm-deleted" }),
      );
      const firstRun = IdAllocator.derive.run({ threadId, ordinal: 1 });
      yield* Deferred.await(admitHold.started);
      yield* deleteThread(threadId, "command:warm-deleted:delete");
      yield* launches.releaseUnusedWorkspace(threadId);
      yield* Deferred.succeed(admitHold.gate, undefined);
      yield* Deferred.await(secondSettle);
      assert.deepEqual(custodyCalls, [
        `admit:${firstRun}`,
        `end:${firstRun}`,
        `settle:${firstRun}`,
        `end:${firstRun}`,
        `settle:${firstRun}`,
      ]);
      // Nothing is started for a thread already gone.
      assert.deepEqual(warmupCalls, [`release:${threadId}`]);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a first message sent while a warm launch prepares waits for its workspace", () =>
  Effect.gen(function* () {
    const allocating = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: () =>
        Deferred.succeed(allocating, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.as(allocated(unusedWorkspace)),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { threadId } = yield* launches.launch(
        launchInput({ command: "command:warm-send", thread: "thread:warm-send" }),
      );
      yield* Deferred.await(allocating);
      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:warm-send:first"),
        threadId,
        messageId: MessageId.make("message:warm-send:first"),
        text: "First",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
      assert.isTrue(
        yield* launches.prepareReleasedWorkspace({
          commandId: CommandId.make("command:warm-send:turn-start"),
          threadId,
          runId: run.id,
        }),
      );
      assert.equal((yield* threads.getThreadProjection(threadId)).runs[0]?.status, "preparing");

      yield* Deferred.succeed(gate, undefined);
      yield* waitForThreadProjection(threads, threadId, () =>
        threads
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ runs }) => runs[0]?.status === "starting")),
      );
      assert.equal(
        (yield* threads.getThreadProjection(threadId)).thread.worktreePath,
        unusedWorkspace,
      );
      assert.isFalse(
        yield* launches.prepareReleasedWorkspace({
          commandId: CommandId.make("command:warm-send:turn-start-again"),
          threadId,
          runId: run.id,
        }),
      );
      assert.equal(harness.allocateWorkspace.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("does not warm the provider for a launch that carries its first message", () => {
  const warmupCalls: Array<string> = [];
  const harness = makeHarness({ slipjay: true, warmupCalls });
  return Effect.gen(function* () {
    yield* launchSlipJayRun("thread:not-warmed");
    assert.isEmpty(warmupCalls);
  }).pipe(Effect.provide(harness.layer));
});
