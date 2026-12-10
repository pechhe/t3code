import { NodeHttpServer } from "@effect/platform-node";
import * as EnvironmentAdvice from "../../agents/AdviceService.ts";
import * as ForgeWorkItems from "../../weave/ForgeWorkItems.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ReleaseApprovals from "../../releases/ReleaseApprovals.ts";
import * as WeaveAgentConnections from "../../weave/WeaveAgentConnections.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { FetchHttpClient } from "effect/http";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import { awaitOrchestratorState } from "../../orchestration-v2/testkit/OrchestratorWait.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as WorkspaceProvider from "../../project/WorkspaceProvider.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import { carryOnMessage } from "./handoffWrapUp.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";

// The fork's extensions to moving a thread: its waits move with it, work that
// cannot follow it keeps it here, its delegated tasks wrap up before it moves,
// and a running turn can be stopped to move it. The harness is copied from
// ThreadHandoff.test.ts, which importing would run twice.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Projects whose repository identity is read from their real checkouts, as the service does. */
const layerProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      return ProjectService.ProjectService.of({
        getById: (id: ProjectId) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        snapshot: Effect.succeed({ projects, updatedAt: projects[0]!.updatedAt }),
        listShells: () => Effect.succeed([]),
        listPage: () =>
          Effect.forEach(projects, (project) =>
            identities
              .resolve(project.workspaceRoot)
              .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ).pipe(Effect.map((listed) => ({ projects: listed, nextCursor: null }))),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  );

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase },
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/** What the box's tools ask of its links and its Weave connection when a move carries waits. */
interface BoxServices {
  readonly links?: Partial<PeerLinks.PeerLinks["Service"]>;
  readonly forge?: Partial<ForgeWorkItems.ForgeWorkItems["Service"]>;
}

const unusedServices = (box: BoxServices) =>
  Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    Layer.mock(PeerLinks.PeerLinks)(box.links ?? {}),
    // The box takes moves; it never starts one.
    Layer.mock(ThreadHandoff.ThreadHandoff)({}),
    Layer.mock(ForgeWorkItems.ForgeWorkItems)(box.forge ?? {}),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
    Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
    Layer.mock(WeaveAgentConnections.WeaveAgentConnections)({}),
  );

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  services: BoxServices = {},
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit.pipe(Layer.provide(EnvironmentAdvice.layer)),
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(
        layerProjects([projectAt("project:box", boxRepo)]).pipe(
          Layer.provideMerge(RepositoryIdentityResolver.layer),
        ),
      ),
      Layer.provide(WorkspaceProvider.layerGitWorktree),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(unusedServices(services)),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(box, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerCore, layerUploads)),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: {
    readonly holdTurn?: Effect.Effect<void>;
    readonly wrapUpBound?: Duration.Duration;
  } = {},
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, options.holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-laptop-" }),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provideMerge(PeerForwarding.layer),
      Layer.provide(HandoffGit.layer),
      Layer.provide(
        options.wrapUpBound === undefined
          ? Layer.empty
          : Layer.succeed(ThreadHandoff.WrapUpBound, options.wrapUpBound),
      ),
      Layer.provide(Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) })),
      Layer.provide(
        layerProjects([projectAt("project:laptop", laptopRepo)]).pipe(
          Layer.provideMerge(RepositoryIdentityResolver.layer),
        ),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      sink: Context.get(core, EventSink.EventSinkV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, laptopRepo: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-login"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Flaky login test",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: laptopRepo,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read now and after each event. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) => awaitOrchestratorState(orchestrator, orchestrator.getThreadProjection(id), done);

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

describe("moveBlocker", () => {
  const thread: Parameters<typeof ThreadHandoff.moveBlocker>[0] = {
    agentTask: undefined,
    lineage: { relationshipToParent: null } as never,
    parkedWaits: [],
  };
  const waiting = (kind: string, title: string) =>
    ({ id: title, title, startedAt: "2026-12-01T10:00:00.000Z", target: { kind } }) as never;
  const backgroundTasks = (
    tasks: ReadonlyArray<{ kind: string; taskId: string; description?: string }>,
  ) => ({ pendingBackgroundTasks: tasks as never });

  it("lets a thread with nothing that wakes it here move", () => {
    expect(ThreadHandoff.moveBlocker(thread, backgroundTasks([]))).toBe(null);
    expect(ThreadHandoff.moveBlocker(thread, null)).toBe(null);
  });

  it("keeps a delegated task's thread with the thread waiting on it", () => {
    for (const task of [
      { ...thread, lineage: { relationshipToParent: "subagent" } as never },
      { ...thread, agentTask: {} as never },
    ]) {
      expect(ThreadHandoff.moveBlocker(task, null)).toContain("delegated task's thread");
    }
  });

  it("keeps a thread an Arc or autonomous run wakes here until that run is paused", () => {
    expect(
      ThreadHandoff.moveBlocker({ ...thread, arcRun: { state: "running" } as never }, null),
    ).toContain("running an Arc");
    expect(
      ThreadHandoff.moveBlocker({ ...thread, arcRun: { state: "paused" } as never }, null),
    ).toBe(null);
    expect(
      ThreadHandoff.moveBlocker({ ...thread, autonomousRun: { state: "running" } as never }, null),
    ).toContain("active autonomous run");
    expect(
      ThreadHandoff.moveBlocker({ ...thread, autonomousRun: { state: "paused" } as never }, null),
    ).toBe(null);
  });

  it("moves with its waits and delegated tasks, and names only the work that cannot follow", () => {
    const pullRequestMirror = {
      kind: "monitor",
      taskId: "pull-request-watch:github.com/acme/app#12",
      description: "Watching pull request #12",
    };
    const delegated = { kind: "subagent", taskId: "t2", description: "review the diff" };
    const waits = {
      ...thread,
      parkedWaits: [waiting("thread", "deploy"), waiting("time", "tonight")],
    };
    expect(ThreadHandoff.moveBlocker(waits, backgroundTasks([pullRequestMirror, delegated]))).toBe(
      null,
    );

    const blocked = ThreadHandoff.moveBlocker(
      { ...waits, parkedWaits: [...waits.parkedWaits!, waiting("landing", "SlipJay landing")] },
      backgroundTasks([
        pullRequestMirror,
        delegated,
        { kind: "command", taskId: "t1", description: "vp test" },
      ]),
    );
    expect(blocked).toContain("background command vp test");
    expect(blocked).toContain('landing "SlipJay landing"');
    expect(blocked).not.toContain("review the diff");
    expect(blocked).not.toContain("pull request");
    expect(blocked).not.toContain("deploy");
    expect(blocked).not.toContain("tonight");
  });
});

/** The box links back to the laptop, so it can keep a wait on one of the laptop's threads. */
const linkedBack: BoxServices["links"] = {
  get: (environmentId) =>
    Effect.succeed(
      environmentId === laptop.environmentId ? Option.some({} as never) : Option.none(),
    ),
};

const watch = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  id: string,
  target: Extract<
    Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
    { readonly type: "thread.thread-watch" }
  >["target"],
  title?: string,
  extra: { readonly note?: string; readonly expectedMs?: number } = {},
) =>
  a.orchestrator.dispatch({
    type: "thread.thread-watch",
    commandId: CommandId.make(`command:watch:${id}`),
    threadId,
    target,
    ...(title === undefined ? {} : { title }),
    watching: true,
    ...extra,
  });

/**
 * The laptop's thread waits on another laptop thread, a time, the owner and a pull request:
 * every kind of wait a move carries.
 */
const startWaiting = (a: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  Effect.gen(function* () {
    const watched = ThreadId.make("thread:laptop-deploy");
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-deploy"),
      threadId: watched,
      projectId: ProjectId.make("project:laptop"),
      title: "Deploy the fix",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* watch(a, "deploy", { kind: "thread", threadId: watched });
    yield* watch(a, "tonight", { kind: "time", at: "2099-01-01T00:00:00.000Z" }, undefined, {
      note: "Check the nightly.",
    });
    yield* watch(a, "owner", { kind: "owner", question: "Ship it tonight?" });
    yield* a.orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make("command:watch:pull-request"),
      threadId,
      host: "github.com",
      repository: "acme/app",
      number: 12,
      watching: true,
      link: { url: "https://github.com/acme/app/pull/12", source: "agent" },
    });
    return watched;
  });

const flakyThreadsOn = (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  orchestrator
    .getShellSnapshot()
    .pipe(
      Effect.map((snapshot) => snapshot.threads.filter((shell) => shell.title.includes("Flaky"))),
    );

it.live("a move carries the thread's waits, and ends them on the copy left behind", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, {
        links: linkedBack,
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const watched = yield* startWaiting(a);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");

      // There: the same waits, the thread here now a thread in another environment.
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.parkedWaits?.map((wait) => wait.target)).toEqual([
        { kind: "thread", threadId: watched, environmentId: laptop.environmentId },
        { kind: "time", at: "2099-01-01T00:00:00.000Z" },
      ]);
      expect(there.thread.parkedWaits?.[1]?.note).toBe("Check the nightly.");
      expect(
        there.thread.pullRequests?.map((link) => [link.number, link.watch !== undefined]),
      ).toEqual([[12, true]]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain("Its waits moved with it");
      expect(first?.text).toContain("waiting on Deploy the fix");
      expect(first?.text).toContain("waiting on the owner");
      expect(first?.text).toContain("watching pull request #12");

      // Here: nothing left to wake the read-only copy.
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "departed" });
      expect(here.thread.parkedWaits ?? []).toEqual([]);
      expect(here.thread.ownerWait).toBeUndefined();
      expect(here.thread.pullRequests?.some((link) => link.watch !== undefined)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a wait the box cannot keep ends the move naming it, and the thread keeps its waits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // The box has no link back to the laptop, so it cannot watch the laptop's thread.
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, {
        links: { get: () => Effect.succeedNone },
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* startWaiting(a);

      const failed = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain(`not linked to ${laptop.environmentId}`);
      expect(failed.message).toContain("Deploy the fix");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "failed" });
      expect(here.thread.parkedWaits).toHaveLength(2);
      expect(here.thread.ownerWait).toBeDefined();
      expect(yield* flakyThreadsOn(b.orchestrator)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a Build item wait moves with the thread, and one the box cannot read ends the move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const connected = yield* Ref.make(false);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, {
        forge: {
          connected: Ref.get(connected).pipe(Effect.map((on) => ({ connected: on }) as never)),
        },
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* watch(a, "build", { kind: "build_item", number: 7, until: "closed" }, "Build #7");

      // A box with no Weave connection cannot keep it: the move fails and the thread keeps it.
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("no Weave connection");
      expect(refused.message).toContain("Build #7");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.parkedWaits).toHaveLength(
        1,
      );

      // Connected, the same move carries it, and ends it here.
      yield* Ref.set(connected, true);
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.parkedWaits?.map((wait) => wait.target)).toEqual([
        { kind: "build_item", number: 7, until: "closed" },
      ]);
      expect(
        (yield* a.orchestrator.getThreadProjection(threadId)).thread.parkedWaits ?? [],
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a wait on a third environment or on Production the box cannot follow ends the move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, {
        links: linkedBack,
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const elsewhere = {
        kind: "thread",
        threadId: ThreadId.make("thread:elsewhere"),
        environmentId: EnvironmentId.make("environment-third"),
      } as const;

      yield* watch(a, "third", elsewhere, "Deploy there");
      const thirdRefused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(thirdRefused.message).toContain("not linked to environment-third");
      expect(thirdRefused.message).toContain("Deploy there");
      yield* a.orchestrator.dispatch({
        type: "thread.thread-watch",
        commandId: CommandId.make("command:unwatch:third"),
        threadId,
        target: elsewhere,
        watching: false,
      });

      yield* watch(a, "production", { kind: "production", commitId: "abc1234" }, "commit abc1234", {
        expectedMs: 600_000,
      });
      const productionRefused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(productionRefused.message).toContain("commit abc1234");
      expect(productionRefused.message).toContain("SlipJay");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.parkedWaits).toHaveLength(
        1,
      );
      expect(yield* flakyThreadsOn(b.orchestrator)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a wait on the box's own thread it could not recreate is named in the first message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, {
        links: linkedBack,
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // A thread of the box's, local once the wait moves there, and gone there: it cannot be kept.
      yield* watch(
        a,
        "gone-on-box",
        {
          kind: "thread",
          threadId: ThreadId.make("thread:gone-on-box"),
          environmentId: box.environmentId,
        },
        "Fix the login on the box",
      );
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      yield* idle(b.orchestrator, moved.threadId);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(
        "could not move with the thread and need setting up again: waiting on Fix the login on the box",
      );
      expect(
        (yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.parkedWaits ?? [],
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a landing wait keeps the thread here, naming it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* watch(a, "landing", { kind: "landing", operationId: "op-1" }, "Land the fix");

      const [option] = yield* a.handoff.options(threadId);
      expect(option?.reason).toContain('landing "Land the fix"');
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain('landing "Land the fix"');
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      expect(yield* flakyThreadsOn(b.orchestrator)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const sendTo = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  id: string,
  dispatchMode: { readonly type: "start_immediately" | "queue_after_active" } = {
    type: "start_immediately",
  },
) =>
  a.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:send:${id}`),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text: `Work on ${id}.`,
    attachments: [],
    dispatchMode,
  });

it.live(
  "a provider's own background subagent keeps the thread here, even once its item settled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        const seeded = yield* a.orchestrator.getThreadProjection(threadId);
        const providerThread = seeded.providerThreads[0]!;
        const run = seeded.runs.at(-1)!;
        // The provider still reports its subagent at work after the turn marked its item settled.
        const taskId = "native-review";
        yield* a.sink.write({
          events: [
            {
              type: "subagent.updated",
              threadId,
              id: EventId.make("event:native-review"),
              occurredAt: providerThread.updatedAt,
              payload: {
                id: NodeId.make(taskId),
                threadId,
                runId: run.id,
                parentNodeId: run.rootNodeId!,
                origin: "provider_native",
                createdBy: "agent",
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                providerThreadId: providerThread.id,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Review the diff",
                title: null,
                model: null,
                status: "completed",
                result: null,
                startedAt: null,
                completedAt: providerThread.updatedAt,
                updatedAt: providerThread.updatedAt,
              },
            },
            {
              type: "provider-thread.updated",
              threadId,
              id: EventId.make("event:native-review:pending"),
              occurredAt: providerThread.updatedAt,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: [
                  { taskId, kind: "subagent", description: "Review the diff" },
                ],
              },
            },
          ],
        });

        const refused = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(refused.message).toContain("Background subagents are still working");
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
        expect(yield* flakyThreadsOn(b.orchestrator)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a running thread moves once the user stops its turn to move it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // The turn is never released: only the stop ends it.
      const a = yield* makeLaptop(laptopRepo, turns, { holdTurn: Effect.never });
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* sendTo(a, "turn-1");
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("running a turn");

      const pending = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        stopTurn: true,
      });
      expect(pending.state).toBe("pending");
      const projection = yield* until(
        a.orchestrator,
        threadId,
        (current) => current.thread.handoff?.state === "departed",
      );
      expect(projection.runs.map((run) => run.status)).toEqual(["interrupted"]);
      expect(yield* flakyThreadsOn(b.orchestrator)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("stopping a turn to move refuses while a message waits behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns, { holdTurn: Effect.never });
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* sendTo(a, "turn-1");
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      // Newer instructions wait behind the turn: they would cancel the move once it stops.
      yield* sendTo(a, "queued-turn", { type: "queue_after_active" });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "queued"),
      );

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId, stopTurn: true })
        .pipe(Effect.flip);
      expect(refused.message).toContain("Messages are queued behind this turn");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toBeUndefined();
      expect(here.runs.map((run) => run.status)).toEqual(["running", "queued"]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** Holds each thread's turns until that thread's gate opens: a steered turn waits on it again. */
const makeGates = (turns: Ref.Ref<ReadonlyArray<CapturedTurn>>) => {
  const gates = new Map<string, Deferred.Deferred<void>>();
  const gate = (id: string) =>
    Effect.gen(function* () {
      const existing = gates.get(id);
      if (existing !== undefined) return existing;
      const made = yield* Deferred.make<void>();
      gates.set(id, made);
      return made;
    });
  return {
    // The adapter records a turn just before holding it, so the last one recorded is this one.
    hold: Effect.gen(function* () {
      const id = (yield* Ref.get(turns)).at(-1)?.threadId ?? "";
      yield* Deferred.await(yield* gate(id));
    }),
    release: (id: ThreadId) =>
      Effect.flatMap(gate(id), (opened) => Deferred.succeed(opened, undefined)),
  };
};

/** The laptop's thread delegated tasks mid-turn, then its own turn ended with them still working. */
const delegateThenIdle = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  gates: ReturnType<typeof makeGates>,
  titles: ReadonlyArray<string> = ["Review the login fix"],
) =>
  Effect.gen(function* () {
    yield* createThread(a, laptopRepo);
    yield* sendTo(a, "delegate");
    const live = yield* until(a.orchestrator, threadId, (projection) =>
      projection.providerTurns.some((turn) => turn.status === "running"),
    );
    const parentRun = live.runs.at(-1)!;
    for (const title of titles) {
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`command:delegate:${title}`),
        parentThreadId: threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: `${title}.`,
        title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.subagents.some((task) => task.title === title && task.status === "running"),
      );
    }
    // A task's turn takes a message only once its provider turn is running.
    for (const task of (yield* a.orchestrator.getThreadProjection(threadId)).subagents) {
      if (task.childThreadId === null) continue;
      yield* until(a.orchestrator, task.childThreadId, (child) =>
        child.providerTurns.some((turn) => turn.status === "running"),
      );
    }
    yield* gates.release(threadId);
    const idleNow = yield* until(a.orchestrator, threadId, (projection) =>
      projection.runs.every((run) => run.status === "completed"),
    );
    return titles.map((title) => {
      const task = idleNow.subagents.find((each) => each.title === title)!;
      return { task, childThreadId: task.childThreadId! };
    });
  });

const textsOf = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  orchestrator
    .getThreadProjection(id)
    .pipe(Effect.map((projection) => projection.messages.map((message) => message.text)));

it.live(
  "a thread moves once its working delegated tasks have wrapped up, carrying their handoffs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const gates = makeGates(turns);
        const a = yield* makeLaptop(laptopRepo, turns, { holdTurn: gates.hold });
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        const [review, retries] = yield* delegateThenIdle(a, laptopRepo, gates, [
          "Review the login fix",
          "Check the flaky retries",
        ]);

        const [option] = yield* a.handoff.options(threadId);
        expect(option?.wrapsUp).toBe(2);
        const pending = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        expect(pending.state === "pending" ? pending.wrapUp?.taskIds : undefined).toEqual([
          review!.task.id,
          retries!.task.id,
        ]);
        for (const task of [review!, retries!]) {
          expect((yield* textsOf(a.orchestrator, task.childThreadId)).at(-1)).toContain(
            "is moving to Box. Wrap up now",
          );
        }

        // One handoff is not enough: the move waits for every task.
        yield* gates.release(review!.childThreadId);
        yield* until(a.orchestrator, threadId, (current) =>
          current.subagents.some(
            (task) => task.id === review!.task.id && task.status === "completed",
          ),
        );
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
          "pending",
        );
        yield* gates.release(retries!.childThreadId);
        // Their results are held for the notice there, so they must not hold the move here.
        const projection = yield* until(
          a.orchestrator,
          threadId,
          (current) =>
            current.thread.handoff?.state !== "pending" &&
            current.thread.handoff?.state !== "departing",
        );
        const moved = projection.thread.handoff;
        expect(moved).toMatchObject({ state: "departed" });
        if (moved?.state !== "departed") return;
        const there = yield* idle(b.orchestrator, moved.threadId);
        // Each task's handoff is its report there.
        const reports = there.messages.find((message) => message.text.includes("## Review"));
        expect(reports?.text).toContain("## Review the login fix (completed)");
        expect(reports?.text).toContain("## Check the flaky retries (completed)");
        expect(reports?.text).toContain("laptop replied.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a delegated task that has not handed off when the wait runs out is stopped, and the thread moves",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const gates = makeGates(turns);
        const a = yield* makeLaptop(laptopRepo, turns, {
          holdTurn: gates.hold,
          wrapUpBound: Duration.zero,
        });
        yield* linkTo(a.links, b, "full-access");
        const [working] = yield* delegateThenIdle(a, laptopRepo, gates);
        const pending = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        expect(pending.state).toBe("pending");
        // The next check finds the wait already over.
        yield* a.handoff.settle(threadId);
        const projection = yield* until(
          a.orchestrator,
          threadId,
          (current) => current.thread.handoff?.state === "departed",
        );
        const child = yield* until(a.orchestrator, working!.childThreadId, (current) =>
          current.runs.every((run) => run.status !== "running"),
        );
        expect(child.runs.map((run) => run.status)).toEqual(["interrupted"]);
        const moved = projection.thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        const there = yield* idle(b.orchestrator, moved.threadId);
        const report = there.messages.find((message) => message.text.includes("## Review"));
        expect(report?.text).toContain("## Review the login fix (interrupted)");
        expect(report?.text).toContain("moved before it handed off");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "keeping a thread here tells its delegated task to carry on, and its result comes back here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const gates = makeGates(turns);
        const a = yield* makeLaptop(laptopRepo, turns, { holdTurn: gates.hold });
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        const [working] = yield* delegateThenIdle(a, laptopRepo, gates);
        const { childThreadId } = working!;
        yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        yield* a.handoff.cancel({ threadId });
        expect((yield* textsOf(a.orchestrator, childThreadId)).at(-1)).toBe(carryOnMessage);
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();

        // Its result comes back to the thread here, which no longer waits to move.
        yield* gates.release(childThreadId);
        const projection = yield* until(a.orchestrator, threadId, (current) =>
          current.subagents.some(
            (task) => task.id === working!.task.id && task.status === "completed",
          ),
        );
        expect(projection.subagents[0]?.result).toContain("laptop replied.");
        expect(projection.thread.handoff).toBeUndefined();
        expect(yield* flakyThreadsOn(b.orchestrator)).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
