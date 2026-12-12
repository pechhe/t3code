import { layerNonSlipJay } from "./testkit/runWorkspaceCustody.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as RunCustody from "./RunWorkspaceCustody.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { assert, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  AgentTaskBinding,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ProviderSessionWarmup from "./ProviderSessionWarmup.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerConfig from "../config.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  ChatAttachmentId,
  type ChatAttachment,
  GitCommandError,
  ScheduledTaskId,
  ServerSettingsError,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ReleaseApprovals from "../releases/ReleaseApprovals.ts";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const decodeAgentTaskBinding = Schema.decodeSync(AgentTaskBinding);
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

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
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
  /** Overrides individual custody operations; every other one succeeds. */
  readonly custody?: Partial<RunCustody.RunWorkspaceCustody["Service"]>;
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
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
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
  const landedPaths = new Set<string>();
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
      finishClone: () => Effect.die("unused"),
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
      topologyRevision: Effect.succeed(0),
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
      removedByLanding: (_, path) => Effect.succeed(landedPaths.has(path)),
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
  const custodyLog = options.custodyCalls ?? [];
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      options.custodyCalls === undefined && options.custody === undefined
        ? layerNonSlipJay
        : Layer.succeed(RunCustody.RunWorkspaceCustody, {
            admit: ({ runId }) =>
              Effect.sync(() => void custodyLog.push(`admit:${runId}`)).pipe(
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
              Effect.sync(() => void custodyLog.push(`settle:${runId}`)).pipe(
                Effect.andThen(options.onSettle ?? Effect.void),
              ),
            endAdmission: (runId) => Effect.sync(() => void custodyLog.push(`end:${runId}`)),
            recover: () => Effect.void,
            reconcileDeliveries: Effect.void,
            ...options.custody,
          }),
    ),
    Layer.provide(
      Layer.mergeAll(
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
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
    landedPaths,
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
  readonly workItem?: ThreadLaunch.ThreadLaunchInput["workItem"];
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
    ...(input.workItem === undefined ? {} : { workItem: input.workItem }),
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

const forgeItemStrategy = { type: "worktree", baseRef: "HEAD", forgeItem: 42 } as const;

// The contract kept `buildItem` as the older name of `forgeItem`, so a saved client still sends it.
const legacyBuildItemStrategy = { type: "worktree", baseRef: "HEAD", buildItem: 42 } as const;

it.effect("reads a saved client's older buildItem as the Forge item it launches in", () => {
  const harness = makeHarness({
    slipjay: true,
    allocateWorkspace: allocateInTurn("/slipjay/workspaces/legacy-item"),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:legacy-build-item",
        thread: "thread:launch:legacy-build-item",
        message: "Work on the item",
        workspace: legacyBuildItemStrategy,
      }),
    );
    yield* waitForThreadProjection(threads, launched.threadId, () =>
      threads
        .getThreadProjection(launched.threadId)
        .pipe(Effect.map(({ thread }) => thread.worktreePath !== null)),
    );
    assert.deepEqual(
      harness.allocateWorkspace.mock.calls.map(([input]) => input.issue),
      [{ number: 42, mode: "resume" }],
    );
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.equal(thread.workspaceIssue, 42);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("refuses a saved client's older buildItem outside a SlipJay project", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const error = yield* launches
      .launch(
        launchInput({
          command: "command:launch:legacy-build-item-plain",
          thread: "thread:launch:legacy-build-item-plain",
          workspace: legacyBuildItemStrategy,
        }),
      )
      .pipe(Effect.flip);
    assert.ok(error._tag === "ThreadLaunchForgeItemError");
    // The legacy key names the item T3 refuses to place.
    assert.equal(error.forgeItem, 42);
    assert.isNull(
      yield* threads.getThreadShell(ThreadId.make("thread:launch:legacy-build-item-plain")),
    );
    assert.isEmpty(harness.allocateWorkspace.mock.calls);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "gives a managed reader sent to a Scratch project's root the folder the launch allocated as its workspace",
  () => {
    const folder = "/scratch/folder";
    const harness = makeHarness({
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(id === projectId),
        folderForThread: () => Effect.succeedSome(folder),
      }),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:scratch-reader",
          thread: "thread:launch:scratch-reader",
          message: "Explore only",
          agentTask: decodeAgentTaskBinding({
            ...managedTaskBinding(project.workspaceRoot),
            role: "advisor",
            sourceAccess: "read-only",
            toolProfile: "source-reader",
          }),
          workspace: { type: "root" },
        }),
      );
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.thread.worktreePath, folder);
      assert.equal(projection.thread.agentTask?.workspacePath, folder);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("leaves a managed reader sent to a named project's root bound to that root", () => {
  const harness = makeHarness({});
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:root-reader",
        thread: "thread:launch:root-reader",
        message: "Explore only",
        agentTask: decodeAgentTaskBinding({
          ...managedTaskBinding(project.workspaceRoot),
          role: "advisor",
          sourceAccess: "read-only",
          toolProfile: "source-reader",
        }),
        workspace: { type: "root" },
      }),
    );
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.isNull(projection.thread.worktreePath);
    assert.equal(projection.thread.agentTask?.workspacePath, project.workspaceRoot);
  }).pipe(Effect.provide(harness.layer));
});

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

it.effect.each([true, false])(
  "recovers a landed jj workspace with a saved integration bookmark (allocation succeeds: %s)",
  (succeeds) =>
    Effect.gen(function* () {
      const landed = "/slipjay/workspaces/landed";
      const fresh = "/slipjay/workspaces/fresh";
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: allocateInTurn(landed, succeeds ? fresh : null, fresh),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const run = yield* launchSlipJayRun("thread:launch:landed-with-bookmark");
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:saved-bookmark"),
          threadId: run.threadId,
          branch: "develop",
          workItem: forgeItem,
        });
        const workspacePath = "/other-repo/released";
        yield* threads.dispatch({
          type: "thread.workspace-attachment.update",
          commandId: CommandId.make("command:attach-other"),
          threadId: run.threadId,
          change: {
            action: "attach",
            attachment: {
              projectId: otherProjectId,
              workspacePath,
              branch: null,
              origin: "allocated",
            },
          },
        });
        yield* threads.dispatch({
          type: "thread.workspace-attachment.update",
          commandId: CommandId.make("command:release-other"),
          threadId: run.threadId,
          change: { action: "release", workspacePath },
        });
        assert.isFalse(yield* launches.prepareReleasedWorkspace(run));
        harness.releasedPaths.add(landed);
        // A missing Git worktree in a colocated project is not a landed jj checkout.
        assert.isFalse(yield* launches.prepareReleasedWorkspace(run));
        harness.landedPaths.add(landed);
        assert.isTrue(yield* launches.prepareReleasedWorkspace(run));
        yield* waitForThreadProjection(threads, run.threadId, () =>
          threads
            .getThreadProjection(run.threadId)
            .pipe(
              Effect.map(
                ({ thread, runs }) =>
                  runs[0]?.status === "failed" ||
                  (thread.worktreePath !== landed && runs[0]?.status === "starting"),
              ),
            ),
        );
        const projection = yield* threads.getThreadProjection(run.threadId);
        assert.deepEqual(
          projection.runs.map((r) => r.id),
          [run.runId],
        );
        assert.equal(projection.thread.worktreePath, succeeds ? fresh : landed);
        assert.equal(projection.thread.workItem?.number, forgeItem.number);
        assert.isDefined(projection.thread.workspaceAttachments?.[0]?.releasedAt);
        assert.isNotNull(projection.thread.workspaceAttachments?.[0]?.releasedAt);
        assert.equal(
          harness.allocateWorkspace.mock.calls[1]?.[0].projectRoot,
          project.workspaceRoot,
        );
        assert.equal(
          projection.messages.filter((m) => m.id === projection.runs[0]?.userMessageId).length,
          1,
        );
        if (!succeeds) {
          assert.equal(projection.runs[0]?.status, "failed");
          assert.include(JSON.stringify(projection.turnItems), "SlipJay could not allocate");
          yield* launches.retryPreparation({
            ...run,
            commandId: CommandId.make("command:retry-landed"),
          });
          yield* waitForThreadProjection(threads, run.threadId, () =>
            threads
              .getThreadProjection(run.threadId)
              .pipe(
                Effect.map(
                  ({ runs }) => runs[0]?.status === "starting" || runs[0]?.status === "failed",
                ),
              ),
          );
        }
        const ready = yield* threads.getThreadProjection(run.threadId);
        assert.equal(ready.thread.worktreePath, fresh);
        assert.isNull(ready.thread.branch);
        assert.equal(ready.runs[0]?.id, run.runId);
        assert.isFalse(yield* launches.prepareReleasedWorkspace(run));
        assert.equal(harness.allocateWorkspace.mock.calls.length, succeeds ? 2 : 3);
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

it.effect("opens a terminal that lost the recovery race in the checkout the turn bound", () =>
  Effect.gen(function* () {
    const terminalAllocating = yield* Deferred.make<void>();
    const terminalAllocated = yield* Deferred.make<void>();
    let calls = 0;
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: (input) => {
        const call = calls++;
        const issue = input.issue?.number ?? null;
        if (call === 0) return Effect.succeed(allocated("/slipjay/workspaces/first", true, issue));
        if (call === 1)
          return Deferred.succeed(terminalAllocating, undefined).pipe(
            Effect.andThen(Deferred.await(terminalAllocated)),
            Effect.as(allocated("/slipjay/workspaces/terminal", true, issue)),
          );
        return Effect.succeed(allocated("/slipjay/workspaces/turn", true, issue));
      },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* idleSlipJayThread("thread:launch:terminal-loses-race");
      harness.releasedPaths.add("/slipjay/workspaces/first");
      harness.releasedPaths.add("/slipjay/workspaces/first/.jj");

      const terminal = yield* Effect.forkChild(
        launches.terminalCwd({
          threadId,
          cwd: "/slipjay/workspaces/first/apps/web",
          worktreePath: "/slipjay/workspaces/first",
        }),
      );
      yield* Deferred.await(terminalAllocating);
      // The turn recovers the same workspace and binds the thread first.
      yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:terminal-loses-race:next"),
        threadId,
        messageId: MessageId.make("message:terminal-loses-race:next"),
        text: "Next turn",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      const next = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
      assert.isTrue(
        yield* launches.prepareReleasedWorkspace({
          commandId: CommandId.make("command:terminal-loses-race:released"),
          threadId,
          runId: next.id,
        }),
      );
      yield* waitForThreadProjection(threads, threadId, () =>
        threads
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ thread }) => thread.worktreePath === "/slipjay/workspaces/turn")),
      );
      yield* Deferred.succeed(terminalAllocated, undefined);

      assert.deepEqual(yield* Fiber.join(terminal), {
        cwd: "/slipjay/workspaces/turn/apps/web",
        worktreePath: "/slipjay/workspaces/turn",
      });
      // The loser releases only its own redundant allocation, and settles it.
      assert.deepEqual(
        harness.releaseWorkspace.mock.calls.map(([input]) => input.path),
        ["/slipjay/workspaces/terminal"],
      );
      assert.sameMembers(
        harness.settleWorkspace.mock.calls.map(([attemptId]) => attemptId),
        [
          "attempt:/slipjay/workspaces/first",
          "attempt:/slipjay/workspaces/terminal",
          "attempt:/slipjay/workspaces/turn",
        ],
      );
      assert.equal(
        (yield* threads.getThreadProjection(threadId)).thread.worktreePath,
        "/slipjay/workspaces/turn",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([true, false, null])(
  "returns an allocation receipt before rolling back cancellation during SlipJay preparation, releasing only a workspace it created: %s",
  (created) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const allowReceipt = yield* Deferred.make<void>();
      const harness = makeHarness({
        slipjay: true,
        allocateWorkspace: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, yield* Effect.fiber);
            yield* Deferred.await(allowReceipt);
            return allocated("/slipjay/workspaces/build-the-feature", created);
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:cancel-slipjay-during-allocation",
            thread: "thread:cancel-slipjay-during-allocation",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const preparing = yield* Deferred.await(entered);
        yield* Effect.sync(() => preparing.interruptUnsafe());
        yield* Deferred.succeed(allowReceipt, undefined);
        yield* Fiber.await(preparing);
        assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
        // A resumed Build item workspace predates the launch, so it stays.
        assert.deepEqual(
          harness.releaseWorkspace.mock.calls.map(([input]) => input.path),
          created === true ? ["/slipjay/workspaces/build-the-feature"] : [],
        );
        // A checkout the launch did not make for certain goes back through its attempt, where
        // SlipJay keeps one it resumed; one it removed by path is already settled.
        const attemptId = "attempt:/slipjay/workspaces/build-the-feature";
        assert.deepEqual(
          harness.abandonWorkspace.mock.calls.map(([id]) => id),
          created === true ? [] : [attemptId],
        );
        assert.deepEqual(
          harness.settleWorkspace.mock.calls.map(([id]) => id),
          created === true ? [attemptId] : [],
        );
        assert.isEmpty(harness.createWorktree.mock.calls);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "binds a managed Spec lead to its allocated Spec checkout before its provider turn starts",
  () => {
    const assigned = "/slipjay/workspaces/spec-42";
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: () => Effect.succeed(allocated(assigned, true, 42)),
      runSetup: () => Effect.die("A managed Spec lead must not run shared-root setup"),
    });
    const agentTask = { ...managedTaskBinding(project.workspaceRoot), role: "lead" as const };
    return Effect.gen(function* () {
      const launch = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const result = yield* launch.launch(
        launchInput({
          command: "champion:spec-lead",
          thread: "champion:spec-thread",
          message: "Run Spec 42",
          workspace: forgeItemStrategy,
          agentTask,
        }),
      );
      yield* waitForThreadProjection(threads, result.threadId, () =>
        threads
          .getThreadProjection(result.threadId)
          .pipe(Effect.map((p) => p.runs[0]?.status === "starting")),
      );
      const projection = yield* threads.getThreadProjection(result.threadId);
      assert.equal(projection.thread.worktreePath, assigned);
      assert.equal(projection.thread.agentTask?.workspacePath, assigned);
      assert.notEqual(projection.thread.agentTask?.workspacePath, project.workspaceRoot);
      const allocation = harness.allocateWorkspace.mock.calls[0]?.[0];
      assert.isDefined(allocation);
      assert.equal(allocation!.issue?.number, 42);
    }).pipe(Effect.provide(harness.layer));
  },
);

const failedRun = (threads: ThreadManagement.ThreadManagementService["Service"], id: ThreadId) =>
  waitForThreadProjection(threads, id, () =>
    threads
      .getThreadProjection(id)
      .pipe(Effect.map((projection) => projection.runs[0]?.status === "failed")),
  );

it.effect(
  "retries a preparation whose custody admission failed, under the retry's own command",
  () => {
    const admissions: Array<string | undefined> = [];
    const recovered: Array<string> = [];
    const harness = makeHarness({
      slipjay: true,
      allocateWorkspace: allocateInTurn("/slipjay/workspaces/first", "/slipjay/workspaces/second"),
      custody: {
        admit: ({ admissionId }) => {
          admissions.push(admissionId);
          return admissions.length === 1
            ? Effect.fail(
                new RunCustody.RunWorkspaceCustodyError({
                  runId: "run",
                  operation: "admit",
                  cause: "SlipJay refused",
                }),
              )
            : Effect.void;
        },
        recover: (_runId, reason) => Effect.sync(() => void recovered.push(reason)),
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:admit-retry",
          thread: "thread:launch:admit-retry",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* failedRun(threads, launched.threadId);
      // The abandoned checkout is released through its attempt, so SlipJay sees no live claim.
      assert.deepEqual(
        harness.releaseWorkspace.mock.calls.map(([input]) => [input.path, input.attemptId]),
        [["/slipjay/workspaces/first", "attempt:/slipjay/workspaces/first"]],
      );
      harness.releasedPaths.add("/slipjay/workspaces/first");
      const failed = yield* threads.getThreadProjection(launched.threadId);
      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:admit-retry:1"),
        threadId: launched.threadId,
        runId: failed.runs[0]!.id,
      });
      yield* waitForThreadProjection(threads, launched.threadId, () =>
        threads
          .getThreadProjection(launched.threadId)
          .pipe(Effect.map((projection) => projection.runs[0]?.status === "starting")),
      );
      assert.deepEqual(admissions, ["command:launch:admit-retry", "command:launch:admit-retry:1"]);
      // Nothing was registered before the admission failed, so nothing needs stop proof.
      assert.isEmpty(recovered);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  { name: "stopped", completion: Effect.succeed({ exitCode: 1, durationMs: 1 }) },
  { name: "unproven", completion: Effect.die("lost completion") },
])("fails preparation when the setup script is $name", ({ name, completion }) => {
  const calls: Array<string> = [];
  const harness = makeHarness({
    slipjay: true,
    runSetup: () =>
      Effect.succeed({
        status: "started" as const,
        async: false,
        scriptId: "setup",
        scriptName: "Setup",
        scriptCommand: "vp install",
        terminalId: "setup",
        cwd: "/slipjay/workspaces/build-the-feature",
        completion,
      }),
    custody: {
      acknowledge: (_runId, id) => Effect.sync(() => void calls.push(`ack:${id.split(":")[0]}`)),
      settle: () => Effect.sync(() => void calls.push("settle")),
      recover: (_runId, reason) => Effect.sync(() => void calls.push(`recover:${reason}`)),
    },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: `command:launch:setup-${name}`,
        thread: `thread:launch:setup-${name}`,
        message: "Start",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    yield* failedRun(threads, launched.threadId);
    // Proof the script stopped settles the run's custody; without it protection stays.
    assert.deepEqual(
      calls,
      name === "stopped"
        ? ["ack:preparation", "ack:admission", "settle"]
        : ["recover:workspace-preparation-stop-proof-unavailable"],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("links a workItem on thread creation without provisioning a forgeItem workspace", () => {
  const harness = makeHarness({
    slipjay: true,
    allocateWorkspace: allocateInTurn("/slipjay/workspaces/arc-normal"),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const arcWorkItem = {
      itemId: "arc-7601",
      number: 7601,
      origin: "https://weave.example",
    };
    const launched = yield* launches.launch(
      launchInput({
        command: "command:launch:work-item-normal",
        thread: "thread:launch:work-item-normal",
        message: "Review Arc #7601",
        workItem: arcWorkItem,
      }),
    );
    yield* waitForThreadProjection(threads, launched.threadId, () =>
      threads
        .getThreadProjection(launched.threadId)
        .pipe(Effect.map(({ thread }) => thread.worktreePath !== null)),
    );
    assert.deepEqual(
      harness.allocateWorkspace.mock.calls.map(([input]) => input.issue),
      [{ number: 7601, mode: "attach" }],
    );
    const { thread } = yield* threads.getThreadProjection(launched.threadId);
    assert.deepEqual(thread.workItem, arcWorkItem);
    assert.equal(thread.workspaceIssue, 7601);
  }).pipe(Effect.provide(harness.layer));
});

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

const raceTerminalRecovery = (branch: string | null) =>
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
      yield* threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:turn-and-terminal-recover:bookmark"),
        threadId,
        branch,
      });
      if (branch !== null) harness.landedPaths.add("/slipjay/workspaces/first");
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
  });

it.effect.each([null, "develop"])(
  "keeps the checkout a terminal opened while the same thread's turn was recovering (branch %s)",
  raceTerminalRecovery,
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
      // The launch holds its workspace, so the message waits for it before it becomes a run.
      const sent = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:warm-send:first"),
          threadId,
          messageId: MessageId.make("message:warm-send:first"),
          text: "First",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.forkChild);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(sent);
      const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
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
