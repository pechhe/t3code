import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as PhiBrowser from "../preview/PhiBrowser.ts";
import * as Settings from "../serverSettings.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { pooledModelOfBinding, pooledModels } from "@t3tools/shared/accountPools";
import { resolveRoleModelEntries } from "@t3tools/shared/agentPolicyList";
import { RUNNABLE_CANDIDATE_REASONS, roleModelAvailability } from "./roleModelAvailability.ts";
import { defaultChildMode, exceedsCaller } from "./delegationRuntime.ts";
import { checkWriterWorkspace } from "./writerWorkspacePreflight.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import {
  AGENT_ROLE_GUIDANCE,
  type RunSetupRouting,
  type AgentRole,
  type AgentTaskBrowser,
  type AgentTaskClass,
  type AgentTaskRequest,
  type OrchestrationV2AppThread,
  type ResolvedDelegationStance,
  DEFAULT_DELEGATION_STANCE,
  OrchestrationV2GetThreadProjectionError,
  type AgentRolesInput,
  type AgentRolesResult,
  AgentExternalSession,
  type AgentPolicySnapshot,
  AuthSessionId,
  type AgentTaskBinding,
  type AgentTaskHandoff,
  type AgentPolicyManifest,
  type ModelSelection,
  type ProjectId,
  type RunId,
  type RuntimeMode,
  isProviderTextGenerationCapable,
  type ServerProvider,
  type ThreadId,
  grantsBrowserTasks,
  isLeafAgentTask,
  isListedOnlyModel,
  isReviewerRole,
  managedExecution,
  type AccountBlock,
  readOnlyToolProfile,
  resolveProjectProviderInstanceEnabled,
  usesPhi,
  type AgentToolProfile,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { agentPolicyRoot } from "./agentPolicyRoot.ts";
import * as Policy from "./AgentPolicyService.ts";
import * as Store from "./AgentPolicyStore.ts";
import * as Resolver from "./AgentRoleResolver.ts";
import * as AccountAvailability from "../provider/AccountAvailability.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  checkoutRoot,
  containingRepositoryStore,
  handoffRevision,
  repositoryStore,
  repositoryWriteRoots,
} from "./workspaceIdentity.ts";
import { isAbbreviatedRevision } from "./followup.ts";

const sourceRevisionHowTo =
  "Pass the full commit id of the checkout: `jj log -r @ --no-graph -T commit_id` in a jj workspace, or `git rev-parse HEAD` in a clean git checkout. To review a past commit such as a published one, make a fresh workspace and move it there first (`jj new <commit>`, or `git checkout --detach <commit>`).";

export const sourceRevisionGuidance = `The workspace is not at the stated sourceRevision, or its git tree is not clean. ${sourceRevisionHowTo}`;

interface PinnableRevisionState {
  readonly vcs: "jj" | "git";
  readonly current?: string;
  readonly emptyParent?: string;
  readonly dirtyPaths?: ReadonlyArray<string>;
  readonly readError?: string;
}

const revisionReadError = ({ code, stderr }: ProcessRunner.ProcessRunOutput) =>
  stderr.split(/\r?\n/, 1)[0] || `process exited with code ${code}`;

const isAgentRoleError = Schema.is(Resolver.AgentRoleError);
const isPolicyLoadError = Schema.is(Policy.AgentPolicyLoadError);
const isPolicyStoreError = Schema.is(Store.AgentPolicyStoreError);
/** A policy failure states which file, field or snapshot it did not meet. */
const isPolicyError = (cause: unknown): cause is { readonly message: string } =>
  isPolicyLoadError(cause) || isPolicyStoreError(cause);

/** The rule or policy a refusal did not meet, so the caller can report what to fix. */
const refusalDetail = (cause: unknown, detail: string | undefined): string => {
  if (isAgentRoleError(cause))
    return `: ${cause.reason}${
      cause.detail !== undefined
        ? `: ${cause.detail}`
        : cause.candidates === undefined
          ? ""
          : ` (${[...new Set(cause.candidates.map((candidate) => candidate.reason))].join(", ")})`
    }`;
  if (isPolicyError(cause)) return `: ${cause.message}`;
  return detail === undefined ? "" : `: ${detail}`;
};

export class ManagedAgentError extends Schema.TaggedError<ManagedAgentError>()(
  "ManagedAgentError",
  {
    reason: Schema.Literals([
      "policy",
      "workspace",
      "source",
      "selection",
      "revoked",
      "hard-link",
      "stance",
    ]),
    path: Schema.optional(Schema.String),
    /** Which workspace rule refused, so the caller can correct the request. */
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "stance")
      return "Delegation stance is implement: do the work yourself, or ask the owner to switch this thread to Auto or Orchestrate before handing it to an implementer or a new thread.";
    if (this.reason === "hard-link")
      return `Managed writer refused: regular file has multiple hard links: ${this.path}.`;
    const refusal = `Managed agent dispatch refused (${this.reason}${refusalDetail(this.cause, this.detail)}).`;
    if (this.reason !== "source") return refusal;
    return `${refusal} ${this.detail === undefined ? sourceRevisionGuidance : sourceRevisionHowTo}`;
  }
}
/** Only an isolated writer hands back source for the lead to adopt. */
const handsBack = (binding: AgentTaskBinding) =>
  binding.workspaceAssignment === "isolated" && binding.sourceAccess === "scoped-write";

/** A writer shares its workspace's store, so it needs to write it to commit. */
const writesStore = (binding: AgentTaskBinding) => binding.sourceAccess === "scoped-write";

/** A thread bound to some workspace; unmanaged threads count as writers. */
export type WorkspaceOccupant = {
  readonly threadId: ThreadId;
  readonly workspacePath: string;
  /** When the thread last asked for a run, in epoch milliseconds; null before its first. */
  readonly lastRunRequestedAt: number | null;
  /** The accountable lead: its root thread, or the external session key. */
  readonly owner: string;
  readonly workId: string | null;
  readonly attemptId: string | null;
  readonly writes: boolean;
  readonly running: boolean;
};
type Authority = {
  /** The calling project, whose browser settings decide whether a Phi role may start. */
  readonly projectId?: ProjectId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly ceiling: RuntimeMode;
  readonly runtimeMode?: RuntimeMode;
  /** The accountable lead's own workspace. */
  readonly workspacePath: string | null;
  /** The project's main checkout, which an isolated helper never uses. */
  readonly projectRoot?: string;
  /**
   * The task works in another registered project's repository, where the caller holds no
   * checkout: pinned readers, isolated writers and a Spec lead, whose item's own workspace the
   * launch allocates in the item's own project, go there, and even that project's main checkout
   * is checked for live writers.
   */
  readonly foreignProject?: boolean;
  /** Threads bound to workspaces, so an isolated one has one owner and one writer. */
  readonly occupants?: ReadonlyArray<WorkspaceOccupant>;
  /** The accountable lead requesting the work, in the same terms as an occupant's owner. */
  readonly owner?: string;
  /**
   * The binding continues in the workspace its task was already given, so the caller's
   * current checkout does not have to be it.
   */
  readonly retainsWorkspace?: boolean;
  /** Admission only: ThreadLaunch will allocate the named Spec's workspace before any turn. */
  readonly allocatesWorkspace?: boolean;
};
/** The discovery context a role was last seen unavailable in, to re-check it as accurately. */
export type BlockedRoleObservation = {
  readonly projectId: ProjectId;
  readonly taskClass: AgentTaskClass;
  readonly ceiling: RuntimeMode;
  readonly runtimeMode?: RuntimeMode;
  readonly readOnly?: boolean;
  readonly browser?: AgentTaskBrowser;
  readonly callerModel?: string;
  readonly caller?: ModelSelection;
};
const MAX_TRACKED_BLOCKED_THREADS = 500;
/** Candidate reasons for a model an account can start now, whichever the resolver chose. */
const decodeExternalSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentExternalSession),
);
/** What a `ui` or `mixed` task class changes: the implementer checks its result as a user sees it. */
export const UI_TASK_INSTRUCTION =
  "This task changes what a user sees. Check your work in a browser with browser_* before handing it back, and keep screenshots of the finished result to report with it.";

export class ManagedAgentService extends Context.Service<
  ManagedAgentService,
  {
    readonly snapshot: () => Effect.Effect<AgentPolicySnapshot, ManagedAgentError>;
    readonly resolveStance: (input: {
      readonly threadId?: ThreadId | undefined;
      readonly thread?:
        | Pick<OrchestrationV2AppThread, "stanceChoice" | "agentTask" | "arcRun" | "modelSelection">
        | undefined;
      readonly modelSelection?: ModelSelection | undefined;
    }) => Effect.Effect<ResolvedDelegationStance, OrchestrationV2GetThreadProjectionError>;
    readonly assertDelegationAllowed: (input: {
      readonly thread: Pick<
        OrchestrationV2AppThread,
        "stanceChoice" | "agentTask" | "arcRun" | "modelSelection"
      >;
      readonly request: AgentTaskRequest;
    }) => Effect.Effect<void, ManagedAgentError>;
    /** Refuses a thread on Implement the launch of a separate thread. */
    readonly assertLaunchAllowed: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, ManagedAgentError>;
    readonly roles: (
      input: Omit<Authority, "workspacePath"> & {
        readonly request: AgentRolesInput;
        readonly callerModel?: string;
        readonly caller?: ModelSelection;
        readonly selection?: Resolver.RequestedModel;
      },
    ) => Effect.Effect<Omit<AgentRolesResult, "environmentId">, ManagedAgentError>;
    /**
     * Records what a thread saw of its roles: an unavailable one is remembered with its context,
     * an available one forgotten, so a later recovery is told once and only to a thread that saw the block.
     */
    readonly observeRoleAvailability: (input: {
      readonly threadId: ThreadId;
      readonly context: BlockedRoleObservation;
      readonly roles: ReadonlyArray<{ readonly role: AgentRole; readonly available: boolean }>;
    }) => Effect.Effect<void>;
    /** The roles this thread saw unavailable that can start now; no reads for a thread that saw none. */
    readonly recoveredRoles: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<AgentRole>>;
    /** Forgets recovered roles once a turn that told the thread has started. */
    readonly acknowledgeRecoveredRoles: (
      threadId: ThreadId,
      roles: ReadonlyArray<AgentRole>,
    ) => Effect.Effect<void>;
    /** One role's selections that can start now, in the order a delegation would try them. */
    readonly ranked: (
      input: Omit<Authority, "workspacePath"> & {
        readonly request: AgentRolesInput;
        readonly role: AgentTaskRequest["role"];
      },
    ) => Effect.Effect<ReadonlyArray<ModelSelection>, ManagedAgentError>;
    /**
     * Whether one role can start `selection` now: on its list, or off it on `offPolicyReason`.
     * Undefined when it cannot start, so a caller falls back to `ranked`.
     */
    readonly startable: (
      input: Omit<Authority, "workspacePath"> & {
        readonly request: AgentRolesInput;
        readonly role: AgentTaskRequest["role"];
        readonly selection: ModelSelection;
        readonly offPolicyReason: string;
      },
    ) => Effect.Effect<"listed" | "off-list" | undefined, ManagedAgentError>;
    /**
     * The chore worker's models in the order its role would try them, for work that only needs
     * text written (a compaction summary), so no workspace, sandbox or browser rule applies.
     */
    /**
     * The models other than `model` a running task's role could start on now, as a relaunch
     * would rank them: none when a trial pins the task's model or nothing else can run.
     */
    readonly otherModels: (input: {
      readonly binding: AgentTaskBinding;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly runtimeMode: RuntimeMode;
      readonly model: string;
    }) => Effect.Effect<ReadonlyArray<ModelSelection>>;
    readonly rankedTextModels: (input: {
      readonly providers: ReadonlyArray<ServerProvider>;
    }) => Effect.Effect<ReadonlyArray<ModelSelection>, ManagedAgentError>;
    readonly prepare: (
      input: Authority & {
        readonly request: AgentTaskRequest;
        readonly requestFingerprint: string;
        readonly recordedBinding?: AgentTaskBinding;
        readonly policyHash?: string;
        readonly callerModel?: string;
        readonly caller?: ModelSelection;
        readonly selection?: Resolver.RequestedModel;
        readonly requireExplicitSelection?: boolean;
        /** Only for callers that always validate before dispatch. */
        readonly deferWriterWorkspacePreflight?: boolean;
      },
    ) => Effect.Effect<
      { binding: AgentTaskBinding; brief: string; routing?: RunSetupRouting },
      ManagedAgentError
    >;
    readonly validate: (
      input: Authority & {
        readonly binding: AgentTaskBinding;
        readonly selection: ModelSelection;
        /** A running trial's assignment for this task, which replaces the role's list. */
        readonly treatment?: ModelSelection;
      },
    ) => Effect.Effect<void, ManagedAgentError>;
    /**
     * The registered project whose repository holds a task's workspace: the named one, else the
     * caller's own when the path is in its repository, else the one registered project whose
     * repository holds it. A path in no registered repository stays with the caller, whose
     * workspace rules then refuse it; a path several projects share needs an explicit project.
     */
    readonly targetProject: <E>(input: {
      readonly request: Pick<AgentTaskRequest, "workspacePath" | "projectId">;
      readonly callerProjectId: ProjectId;
      /** The caller's own checkout, which settles the common case without listing projects. */
      readonly callerCheckout: string | null;
      readonly projects: Effect.Effect<
        ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>,
        E
      >;
    }) => Effect.Effect<ProjectId, ManagedAgentError | E>;
    /** Whether this environment names a policy, readable or not. */
    readonly configured: () => Effect.Effect<boolean>;
    /**
     * Why an unmanaged off-list delegation may not start on `model`: the policy keeps it to its
     * lists, or a named policy cannot be read. `undefined` when it may.
     */
    readonly offListRefusal: (model: string) => Effect.Effect<string | undefined>;
    /** Serialises workspace occupancy checks with the launch they authorise, across routes. */
    readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * What a sandboxed writer's sandbox may write besides its workspace: the repository store
     * shared by all workspaces, so it can commit and read its own history. None for readers,
     * and none when the workspace has no readable store.
     */
    readonly repositoryRoots: (binding: AgentTaskBinding) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * Records the source an isolated scoped-write task's run hands back as the run ends.
     * The first record stands, so a repeated finalisation cannot replace it.
     */
    readonly recordHandoff: (
      binding: AgentTaskBinding,
      run: { readonly threadId: ThreadId; readonly runId: RunId },
    ) => Effect.Effect<void, ManagedAgentError>;
    /**
     * The source an isolated scoped-write task's run handed back, or none for other tasks.
     * A run that recorded nothing, as one that failed before it started, has no revision.
     */
    readonly handoff: (
      binding: AgentTaskBinding,
      run: { readonly threadId: ThreadId; readonly runId: RunId },
    ) => Effect.Effect<AgentTaskHandoff | undefined, ManagedAgentError>;
    /**
     * The commit a pinned task's workspace now shows, when it no longer shows the pin:
     * none while the pin still holds or the checkout has no clean commit to pin.
     */
    readonly movedRevision: (
      binding: AgentTaskBinding & { readonly sourceRevision: string },
    ) => Effect.Effect<string | undefined, ManagedAgentError>;
  }
>()("t3/agents/ManagedAgentService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const policy = yield* Policy.AgentPolicyService;
  const projections = yield* Projections.ProjectionStoreV2;
  const store = yield* Store.AgentPolicyStore;
  const resolver = yield* Resolver.AgentRoleResolver;
  // Optional so a layer without failure memory resolves as if no account had failed.
  const availability = yield* Effect.serviceOption(AccountAvailability.AccountAvailability);
  const currentBlocks = Option.match(availability, {
    onNone: () => Effect.succeed<ReadonlyArray<AccountBlock>>([]),
    onSome: (memory) => Effect.map(memory.state, (state) => state.blocks),
  });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ProcessRunner.ProcessRunner;
  const currentPolicy = Effect.gen(function* () {
    // Explicit environment-local configuration; installing this feature activates no policy.
    const root = yield* agentPolicyRoot;
    if (Option.isNone(root))
      return yield* new ManagedAgentError({
        reason: "policy",
        detail:
          "T3CODE_AGENT_POLICY_ROOT is not set, so this environment reads no role policy; set it to the agent-config checkout to enable managed delegation",
      });
    return yield* policy
      .snapshot(root.value)
      .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause })));
  });
  const configuredModelSettings = Effect.gen(function* () {
    const settings = yield* Effect.serviceOption(Settings.ServerSettingsService);
    if (Option.isNone(settings)) return { routing: undefined, favorites: undefined };
    return yield* settings.value.getSettings.pipe(
      Effect.map((current) => ({
        routing: {
          pooledModelKeys: current.pooledModelKeys ?? [],
          modelRouting: current.modelRouting,
          accountReserves: current.accountReserves,
          modelAccounts: current.modelAccounts,
          modelLinks: current.modelLinks,
          providerModelPreferences: current.providerModelPreferences,
        },
        favorites: current.favorites ?? undefined,
      })),
      Effect.orElseSucceed(() => ({ routing: undefined, favorites: undefined })),
    );
  });
  const configuredRouting = configuredModelSettings.pipe(Effect.map((value) => value.routing));
  const execution = Effect.fn(function* (
    input: { ceiling: RuntimeMode; runtimeMode?: RuntimeMode },
    request: AgentTaskRequest,
    legacy = false,
    readOnly = request.readOnly === true,
  ) {
    const settings = yield* Effect.serviceOption(Settings.ServerSettingsService);
    const configured = Option.isSome(settings)
      ? yield* settings.value.getSettings.pipe(
          Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause })),
        )
      : undefined;
    const mode =
      input.runtimeMode ??
      defaultChildMode(input.ceiling, configured?.delegation.defaultChildRuntimeMode ?? "inherit");
    if (exceedsCaller(mode, input.ceiling))
      return yield* new ManagedAgentError({ reason: "policy" });
    const trustedEnabled = configured?.delegation.allowTrustedClaudeWriters === true;
    // Boundary-less historical bindings never carry consent to the broader route.
    const requirement = managedExecution({
      readOnly,
      requested:
        request.role === "lead"
          ? request.executionRequirement
          : legacy && (!("executionBoundary" in request) || request.executionBoundary === undefined)
            ? "sandbox-required"
            : legacy
              ? (request.executionRequirement ?? "sandbox-required")
              : request.executionRequirement,
    });

    return {
      ceiling: input.ceiling,
      runtimeMode: mode,
      allowTrustedClaudeWriters: trustedEnabled,
      request: { ...request, executionRequirement: requirement.executionRequirement },
    };
  });
  /** Phi availability is checked only for Phi selections; task tools recheck project access on every call. */
  const browserRoute = Effect.fn("ManagedAgentService.browserRoute")(function* (
    toolProfile: AgentToolProfile,
    projectId: ProjectId | undefined,
    when: "discovery" | "launch" | "resume",
    request: Pick<AgentTaskRequest, "browser">,
  ) {
    if (!usesPhi(toolProfile)) return undefined;

    const settings = yield* Effect.serviceOption(Settings.ServerSettingsService);
    const configured = Option.isSome(settings)
      ? yield* settings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    if (configured === undefined) return { refusal: "browser-access-off" as const };
    const effective =
      projectId === undefined
        ? {
            enableAgentBrowserAccess: configured.enableAgentBrowserAccess,
            agentBrowserBackends: configured.agentBrowserBackends,
          }
        : resolveProjectSettings(configured, projectId).settings;
    if (!effective.enableAgentBrowserAccess) return { refusal: "browser-access-off" as const };
    const backend = request.browser?.backend ?? "integrated";
    if (backend === "integrated")
      return {
        refusal: effective.agentBrowserBackends.enabled.includes("integrated")
          ? null
          : ("integrated-disabled" as const),
      };
    if (when === "resume") return { refusal: null };
    if (!effective.agentBrowserBackends.enabled.includes("phi"))
      return { refusal: "phi-disabled" as const };
    const phi = yield* Effect.serviceOption(PhiBrowser.PhiBrowser);
    if (Option.isNone(phi)) return { refusal: "phi-unreachable" as const };
    const availability = yield* phi.value.availability({
      skillDirectory: configured.phiBrowserSkillDirectory,
      probe: when === "launch",
    });
    return {
      refusal:
        availability === "skill-missing"
          ? ("phi-skill-missing" as const)
          : availability === "unreachable"
            ? ("phi-unreachable" as const)
            : null,
    };
  });
  const refuse = (detail: string, cause?: unknown) =>
    new ManagedAgentError({ reason: "workspace", detail, cause });
  const local = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, processes),
    );
  const workspace = Effect.fn("ManagedAgentService.workspace")(function* (
    request: AgentTaskRequest,
    authority: Authority,
    writes: boolean,
    deferWriterWorkspacePreflight = false,
  ) {
    const assignment = request.workspaceAssignment ?? "lead";
    // A pinned reader cannot change a checkout and is proven below to see exactly the pinned
    // source, so it may use any workspace of the lead's repository, including one a
    // root-bound lead allocated for itself. Writers and unpinned readers keep the binding.
    const pinnedReader = !writes && request.sourceRevision !== undefined;
    const retained = authority.retainsWorkspace === true;
    const expected = request.workspacePath;
    // A follow-up keeps the workspace its task was assigned, even after the lead moves to a
    // fresh checkout; the thread's own turn start restores or replaces a released one.
    const lead = retained
      ? expected
      : (authority.workspacePath ??
        (assignment === "isolated" ||
        (authority.allocatesWorkspace === true && request.role === "lead") ||
        (!writes && (pinnedReader || assignment === "lead"))
          ? authority.projectRoot
          : undefined));
    if (!path.isAbsolute(expected))
      return yield* refuse(`workspacePath must be absolute, got ${expected}`);
    // Another project holds no checkout of the caller's, so only pinned readers and isolated
    // writers go there.
    if (
      authority.foreignProject === true &&
      assignment === "lead" &&
      !pinnedReader &&
      !retained &&
      !(authority.allocatesWorkspace === true && request.role === "lead")
    )
      return yield* refuse(
        'this thread has no workspace of its own in that project; pin sourceRevision for read-only work there, or pass workspaceAssignment "isolated" with a separately allocated workspace',
      );
    if (lead === undefined)
      return yield* refuse(
        'this thread has no workspace of its own for a writer to share; pass workspaceAssignment "isolated" with a separately allocated workspace',
      );
    const notInRepository = `${expected} is not a checkout of the project's repository`;
    const sameRepository = Effect.fn("ManagedAgentService.sameRepository")(function* () {
      // The project, not the lead's current checkout, decides the repository: SlipJay may
      // have released the lead's workspace while the lead still works from it.
      const [projectStore, childStore] = yield* local(
        // A project may be registered in a repository subdirectory.
        Effect.all([
          containingRepositoryStore(authority.projectRoot ?? lead),
          repositoryStore(expected),
        ]),
      ).pipe(Effect.mapError((cause) => refuse(notInRepository, cause)));
      if (projectStore !== childStore) return yield* refuse(notInRepository);
    });
    const occupied = `another thread is working in ${expected}`;
    if (pinnedReader) {
      // In another workspace, a live writer would change the files under the reader after the
      // pin was checked. The lead's own checkout is always occupied by the lead, which may read
      // it beside its own work exactly as an unpinned reader does; another project's main
      // checkout is never the lead's.
      if (expected !== lead || authority.foreignProject === true) {
        yield* sameRepository();
        if (
          (authority.occupants ?? []).some(
            (occupant) =>
              occupant.workspacePath === expected && occupant.running && occupant.writes,
          )
        )
          return yield* refuse(occupied);
      }
    } else if (assignment === "lead") {
      // A Spec lead runs in its Forge item's own workspace, which the launch allocates or
      // resumes, so the path it names only has to be in the task's project.
      const allocatesLead = authority.allocatesWorkspace === true && request.role === "lead";
      if (expected !== lead && !retained) {
        if (!allocatesLead)
          return yield* refuse(
            `a task sharing the lead's workspace must use ${lead}; pin sourceRevision for read-only work elsewhere, or pass workspaceAssignment "isolated" with a separately allocated workspace`,
          );
        yield* sameRepository();
      }
    } else {
      // An isolated helper gets its own registered workspace of the lead's repository on
      // this host: never the lead's checkout, the main checkout, a subdirectory, another
      // repository, or a workspace another thread is already writing in.
      const ownCheckout =
        "an isolated task needs its own allocated workspace, not the lead's or the project's main checkout";
      if (!retained) {
        if (expected === lead || expected === authority.projectRoot)
          return yield* refuse(ownCheckout);
        // A lead or project registered in a subdirectory still owns the checkout containing it.
        // A root in no resolvable checkout contains none; the repository check below still holds.
        const owned = yield* local(
          Effect.forEach(
            authority.projectRoot === undefined ? [lead] : [lead, authority.projectRoot],
            (root) => checkoutRoot(root).pipe(Effect.orElseSucceed(() => undefined)),
          ),
        );
        if (owned.includes(expected)) return yield* refuse(ownCheckout);
      }
      yield* sameRepository();
      // Only live work holds a workspace: SlipJay reassigns workspaces whose earlier threads
      // stay unarchived. Another lead's live thread keeps it; under this lead, only the same
      // attempt may continue beside a live writer, and a new attempt waits for it.
      if (
        (authority.occupants ?? []).some(
          (occupant) =>
            occupant.workspacePath === expected &&
            occupant.running &&
            (occupant.owner !== authority.owner ||
              ((writes || occupant.writes) &&
                (occupant.workId !== request.workId || occupant.attemptId !== request.attemptId))),
        )
      )
        return yield* refuse(occupied);
    }
    const missing = `${expected} does not exist`;
    if (retained && !isLeafAgentTask(request)) {
      const exists = yield* fs.exists(expected).pipe(Effect.orElseSucceed(() => true));
      // A released SlipJay workspace comes back at turn start; only a leaf refuses it here.
      if (!exists) return;
    }
    const actual = yield* fs
      .realPath(expected)
      .pipe(Effect.mapError((cause) => refuse(missing, cause)));
    if (actual !== expected)
      return yield* refuse(`workspacePath must be the real path ${actual}, without symlinks`);
    const stat = yield* fs.stat(actual).pipe(Effect.mapError((cause) => refuse(missing, cause)));
    if (stat.type !== "Directory") return yield* refuse(`${expected} is not a directory`);
    if (writes && !deferWriterWorkspacePreflight)
      yield* local(checkWriterWorkspace(actual)).pipe(
        Effect.mapError((cause) =>
          cause.reason === "hard-link"
            ? new ManagedAgentError({ reason: "hard-link", path: cause.path, cause })
            : refuse(`could not read ${cause.path} to check the workspace for a writer`, cause),
        ),
      );
    if (request.sourceRevision !== undefined) {
      const stated = request.sourceRevision;
      const state = yield* pinnableRevisions(actual);
      const { current, emptyParent, readError, dirtyPaths } = state;
      let detail: string;
      if (isAbbreviatedRevision(stated)) {
        const full = [current, emptyParent].find((revision) =>
          revision?.startsWith(stated.toLowerCase()),
        );
        detail = `sourceRevision is abbreviated; state the full commit id${full === undefined ? "" : ` (${actual}'s working copy is ${full})`}`;
      } else if (readError !== undefined) {
        detail = `could not read the revision of ${actual}: ${readError}`;
      } else if (dirtyPaths !== undefined) {
        detail = `${actual} has uncommitted changes (${dirtyPaths.length} ${dirtyPaths.length === 1 ? "path" : "paths"}, e.g. ${dirtyPaths[0]})`;
      } else {
        if (yield* matchesSourceRevision(actual, state, stated)) return;
        detail = `${actual} is at ${current}${emptyParent === undefined ? "" : `, an empty change on ${emptyParent}`}, not the stated sourceRevision`;
      }
      return yield* new ManagedAgentError({ reason: "source", detail });
    }
  });
  const pinnableRevisions = Effect.fn("ManagedAgentService.pinnableRevisions")(
    function* (actual: string) {
      const jj = yield* fs.exists(path.join(actual, ".jj"));
      const state: PinnableRevisionState = { vcs: jj ? "jj" : "git" };
      const output = yield* processes.run({
        command: state.vcs,
        args: jj
          ? [
              "log",
              "-r",
              "@",
              "--no-graph",
              "-T",
              'commit_id ++ if(empty, " " ++ parents.map(|c| c.commit_id()).join(" "))',
            ]
          : ["rev-parse", "HEAD"],
        cwd: actual,
        timeout: "10 seconds",
        maxOutputBytes: 4096,
      });
      if (output.code !== 0) return { ...state, readError: revisionReadError(output) };
      const [current = "", ...parents] = output.stdout.trim().split(" ");
      if (!jj) {
        const dirty = yield* processes.run({
          command: "git",
          args: ["status", "--porcelain", "--untracked-files=normal"],
          cwd: actual,
          timeout: "10 seconds",
          maxOutputBytes: 4096,
        });
        if (dirty.code !== 0) return { ...state, current, readError: revisionReadError(dirty) };
        if (dirty.stdout.trim() !== "") {
          const dirtyPaths = dirty.stdout
            .trimEnd()
            .split(/\r?\n/)
            .map((line) => line.slice(3));
          return { ...state, current, dirtyPaths };
        }
      }
      const [emptyParent] = parents;
      return {
        ...state,
        current,
        ...(parents.length === 1 && emptyParent !== undefined ? { emptyParent } : {}),
      };
    },
    Effect.mapError((cause) => new ManagedAgentError({ reason: "source", cause })),
  );
  const matchesSourceRevision = Effect.fn("ManagedAgentService.matchesSourceRevision")(
    function* (actual: string, state: PinnableRevisionState, stated: string | undefined) {
      if (stated === undefined || isAbbreviatedRevision(stated)) return false;
      if (stated === state.current || stated === state.emptyParent) return true;
      if (!/^[0-9a-f]+$/i.test(stated) || stated.length !== state.current?.length) return false;
      const jj = state.vcs === "jj";
      const diff = yield* processes.run({
        command: state.vcs,
        args: jj
          ? ["diff", "--from", stated, "--to", "@", "--summary"]
          : ["diff", "--quiet", `${stated}^{commit}`, "HEAD", "--"],
        cwd: actual,
        timeout: "10 seconds",
        maxOutputBytes: 4096,
        outputMode: "truncate",
      });
      return diff.code === 0 && (!jj || (!diff.stdoutTruncated && diff.stdout.trim() === ""));
    },
    Effect.mapError((cause) => new ManagedAgentError({ reason: "source", cause })),
  );
  /**
   * A review that records an earlier report's change against another base or source claims the
   * two diffs are one change. Never trust the claim: both must resolve here and match exactly.
   */
  const verifyRecordedReview = Effect.fn("ManagedAgentService.verifyRecordedReview")(function* (
    request: AgentTaskRequest,
  ) {
    const review = request.review;
    const prior = review?.priorReview;
    if (review === undefined || prior?.baseRevision === undefined) return;
    const unverified = (why: string) =>
      refuse(
        `review.priorReview.baseRevision is set, so the earlier review's diff (${prior.baseRevision}..${prior.sourceRevision}) must equal this one (${review.baseRevision}..${request.sourceRevision}), but ${why}`,
      );
    const revisions = [
      prior.baseRevision,
      prior.sourceRevision,
      review.baseRevision,
      request.sourceRevision ?? "",
    ];
    if (!revisions.every((revision) => /^[0-9a-f]{7,64}$/i.test(revision)))
      return yield* unverified("each of the four revisions must be a commit id in hex");
    // Exact text with only the blob ids and hunk positions removed, which a different base
    // shifts: `git patch-id` also ignores whitespace, which changes behaviour in some files.
    const changeText = Effect.fn("ManagedAgentService.changeText")(
      function* (from: string, to: string) {
        const jujutsu = yield* fs.exists(path.join(request.workspacePath, ".jj"));
        const diff = yield* processes.run({
          command: jujutsu ? "jj" : "git",
          args: jujutsu
            ? ["diff", "--from", from, "--to", to, "--git", "--color", "never"]
            : ["diff", "--binary", "--no-color", "--no-ext-diff", from, to],
          cwd: request.workspacePath,
          timeout: "30 seconds",
          maxOutputBytes: 16 * 1024 * 1024,
        });
        if (
          diff.code !== 0 ||
          diff.stdoutInvalidUtf8 ||
          diff.stdoutTruncated ||
          (jujutsu && /^Binary files(?: .*)? differ$/m.test(diff.stdout)) ||
          diff.stdout.trim() === ""
        )
          return undefined;
        return diff.stdout
          .split("\n")
          .filter((line) => !line.startsWith("index "))
          .map((line) => line.replace(/^@@ -\S+ \+\S+ @@/, "@@"))
          .join("\n");
      },
      Effect.orElseSucceed(() => undefined),
    );
    const [earlier, recorded] = yield* Effect.all([
      changeText(prior.baseRevision, prior.sourceRevision),
      changeText(review.baseRevision, request.sourceRevision ?? ""),
    ]);
    if (earlier === undefined || recorded === undefined)
      return yield* unverified("a diff could not be read here, or is empty or too large");
    if (earlier !== recorded)
      return yield* unverified(
        "the diffs differ beyond line positions, so this is not the same change: review the delta as a new review",
      );
  });
  const isolatedLaunches = yield* Semaphore.make(1);
  const blockedRoles = yield* Ref.make<
    ReadonlyMap<ThreadId, ReadonlyMap<AgentRole, BlockedRoleObservation>>
  >(new Map());
  const updateBlocked = (
    threadId: ThreadId,
    change: (roles: Map<AgentRole, BlockedRoleObservation>) => void,
  ) =>
    Ref.update(blockedRoles, (current) => {
      const next = new Map(current);
      const roles = new Map(current.get(threadId));
      change(roles);
      if (roles.size === 0) next.delete(threadId);
      else {
        if (!next.has(threadId) && next.size >= MAX_TRACKED_BLOCKED_THREADS) {
          const oldest = next.keys().next();
          if (oldest.done !== true) next.delete(oldest.value);
        }
        next.set(threadId, roles);
      }
      return next;
    });
  /** Only the roles a policy configures; an optional role it leaves out is not offered. */
  const configuredRoles = (snapshot: AgentPolicySnapshot) =>
    Object.entries(snapshot.manifest.roles).flatMap(([name, policy]) => {
      const role = name as AgentTaskRequest["role"];
      const brief = snapshot.briefs[role];
      return policy === undefined || brief === undefined ? [] : [{ role, policy, brief }];
    });
  /** How one configured role resolves for a discovery request, and its ranked choices. */
  const discover = Effect.fn("ManagedAgentService.discover")(function* (
    input: Parameters<ManagedAgentService["Service"]["roles"]>[0],
    snapshot: AgentPolicySnapshot,
    role: AgentTaskRequest["role"],
    policy: ReturnType<typeof configuredRoles>[number]["policy"],
    brief: ReturnType<typeof configuredRoles>[number]["brief"],
    requireExplicitSelection = true,
  ) {
    const context = yield* execution(
      {
        ...input,
        ...(input.request.runtimeMode === undefined
          ? {}
          : { runtimeMode: input.request.runtimeMode }),
      },
      {
        ...input.request,
        role,
        workId: "capability-discovery",
        attemptId: "capability-discovery",
        workspacePath: "/capability-discovery",
      },
      false,
      policy.sourceAccess === "read-only" || input.request.readOnly === true,
    );
    const browser = yield* browserRoute(
      policy.toolProfile,
      input.projectId,
      "discovery",
      context.request,
    );
    const reviewScope = input.request.reviewScope ?? "change";
    const unpinnedReview = isReviewerRole(role) && context.request.sourceRevision === undefined;
    const { routing, favorites } = yield* configuredModelSettings;
    const result = yield* resolver.preview({
      ...context,
      snapshot,
      blocks: yield* currentBlocks,
      ...(browser === undefined ? {} : { browser }),
      providers: input.providers,
      ...(routing === undefined ? {} : { routing }),
      ...(favorites === undefined ? {} : { favorites }),
      ...(input.selection === undefined ? {} : { selection: input.selection }),
      requireExplicitSelection,
      ...(input.callerModel === undefined ? {} : { callerModel: input.callerModel }),
      ...(input.caller === undefined ? {} : { caller: input.caller }),
      request: {
        ...context.request,
        ...(!isReviewerRole(role)
          ? {}
          : {
              // A missing pin is reported below; it says nothing about which models can start.
              sourceRevision: context.request.sourceRevision ?? "capability-discovery",
              review: {
                scope: reviewScope,
                baseRevision: "capability-discovery",
                includedChanges: ["capability-discovery"],
                specRef: "capability-discovery",
                specRevision: "capability-discovery",
                coverage: "complete" as const,
              },
            }),
      },
    });
    const sourceAccess =
      input.request.readOnly === true ? ("read-only" as const) : policy.sourceAccess;
    const toolProfile =
      input.request.readOnly === true
        ? readOnlyToolProfile(policy.toolProfile)
        : policy.toolProfile;
    const pools = pooledModels(input.providers, routing ?? {});
    const entries = resolveRoleModelEntries({
      list: snapshot.manifest.lists[policy.list],
      manifest: snapshot.manifest,
      providers: input.providers,
      routing,
      pools,
      favorites,
    });
    // Out of allowance, or ruled out for this role, is not a model that can start now.
    const runnable = result.candidates.filter((candidate) =>
      RUNNABLE_CANDIDATE_REASONS.has(candidate.reason),
    );
    const startable = new Set(runnable.map((candidate) => candidate.alias));
    const models = roleModelAvailability({
      entries,
      manifest: snapshot.manifest,
      providers: input.providers,
      pools,
      settings: routing ?? {},
      candidates: result.candidates,
      startable,
    });
    const entry = {
      role,
      guidance: policy.guidance ?? AGENT_ROLE_GUIDANCE[role],
      ...(input.request.role === role ? { instructions: brief.text } : {}),
      briefHash: brief.hash,
      sourceAccess,
      permissionClass: sourceAccess === "read-only" ? ("read-only" as const) : ("editor" as const),
      ...(toolProfile === "phi" || toolProfile === "web-research" ? { toolProfile } : {}),
      executionRequirement: context.request.executionRequirement,
      ...(grantsBrowserTasks(role, policy) ? { browserTasks: true } : {}),
      ...(result.executionBoundary === undefined
        ? {}
        : { executionBoundary: result.executionBoundary }),
      selection: unpinnedReview ? null : result.selection,
      refusal: unpinnedReview ? "source-pin-required" : result.refusal,
      models: models.map(({ unavailable: _unavailable, ...model }) => model),
      ...(models.some((model) => model.unavailable !== undefined)
        ? { usageLimited: models.flatMap((model) => model.unavailable ?? []) }
        : {}),
    };
    const ranked = result.ranked.filter((selection) =>
      runnable.some(
        (candidate) =>
          candidate.providerInstanceId === selection.instanceId &&
          candidate.model === selection.model,
      ),
    );
    return { entry, ranked, preview: result };
  });
  // A routed model's entry gives its default to every account's copy of it.
  const pooledDefaultStance = Effect.fn("ManagedAgentService.pooledDefaultStance")(function* (
    defaults: ReadonlyArray<AgentPolicyManifest["models"][string]>,
    selection: ModelSelection,
  ) {
    if (defaults.length === 0) return undefined;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const routing = yield* configuredRouting;
    if (Option.isNone(registry) || routing === undefined) return undefined;
    const pools = pooledModels(yield* registry.value.getProviders, routing);
    const pool = pools.find((candidate) =>
      candidate.accounts.some(
        (account) =>
          account.provider.instanceId === selection.instanceId && account.model === selection.model,
      ),
    );
    if (pool === undefined) return undefined;
    return defaults.find(
      (binding) => pooledModelOfBinding(pools, routing, binding)?.key === pool.key,
    )?.defaultStance;
  });
  const resolveStance: ManagedAgentService["Service"]["resolveStance"] = Effect.fn(
    "ManagedAgentService.resolveStance",
  )(function* (input) {
    const thread =
      input.thread ??
      (input.threadId === undefined
        ? undefined
        : yield* projections.getThread(input.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId!,
                  message: "Unable to resolve the thread's delegation stance.",
                  cause,
                }),
            ),
          ));
    if (thread?.stanceChoice !== undefined)
      return { stance: thread.stanceChoice.stance, source: thread.stanceChoice.chosenBy };
    // Every writer handed work, a delegated Spec lead included, builds it unless its parent says otherwise.
    if (thread?.agentTask?.sourceAccess === "scoped-write")
      return { stance: "implement", source: "role" };
    if (thread?.arcRun !== undefined) return { stance: "orchestrate", source: "arc" };
    const selection = input.modelSelection ?? thread?.modelSelection;
    if (selection !== undefined) {
      const snapshot = yield* currentPolicy.pipe(Effect.option);
      if (Option.isSome(snapshot)) {
        const defaults = Object.values(snapshot.value.manifest.models).filter(
          (binding) => binding.defaultStance !== undefined,
        );
        const stance =
          defaults.find((binding) => binding.model === selection.model)?.defaultStance ??
          (yield* pooledDefaultStance(defaults, selection));
        if (stance !== undefined) return { stance, source: "model" };
      }
    }
    return { stance: DEFAULT_DELEGATION_STANCE, source: "fallback" };
  });
  return ManagedAgentService.of({
    targetProject: Effect.fn("ManagedAgentService.targetProject")(function* ({
      request,
      callerProjectId,
      callerCheckout,
      projects: listProjects,
    }) {
      if (request.projectId !== undefined) {
        if (!(yield* listProjects).some((project) => project.id === request.projectId))
          return yield* new ManagedAgentError({
            reason: "workspace",
            detail: `project ${request.projectId} is not registered`,
          });
        return request.projectId;
      }
      const store = (directory: string) =>
        local(containingRepositoryStore(directory)).pipe(Effect.orElseSucceed(() => undefined));
      const target = yield* store(request.workspacePath);
      if (target === undefined) return callerProjectId;
      if (callerCheckout !== null && (yield* store(callerCheckout)) === target)
        return callerProjectId;
      const projects = yield* listProjects;
      const caller = projects.find((project) => project.id === callerProjectId);
      if (caller !== undefined && (yield* store(caller.workspaceRoot)) === target)
        return callerProjectId;
      const matches = yield* Effect.filter(
        projects.filter((project) => project.id !== callerProjectId),
        (project) => store(project.workspaceRoot).pipe(Effect.map((found) => found === target)),
      );
      if (matches.length > 1)
        return yield* new ManagedAgentError({
          reason: "workspace",
          detail: `${request.workspacePath} is in a repository several projects are registered in (${matches.map((project) => project.id).join(", ")}); pass agentTask.projectId`,
        });
      return matches[0]?.id ?? callerProjectId;
    }),
    configured: Effect.fn("ManagedAgentService.configured")(() =>
      agentPolicyRoot.pipe(
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      ),
    ),
    offListRefusal: Effect.fn("ManagedAgentService.offListRefusal")(function* (model: string) {
      const root = yield* agentPolicyRoot.pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(root)) return undefined;
      // An outage must not open free choice.
      const current = yield* currentPolicy.pipe(Effect.option);
      if (Option.isNone(current))
        return "The role policy cannot be read, so no off-list model may start; wait for it to be fixed.";
      return isListedOnlyModel(current.value.manifest, model)
        ? `The policy never uses ${model} off a list; wait for a listed model instead.`
        : undefined;
    }),
    exclusive: Effect.fn("ManagedAgentService.exclusive")((effect) =>
      isolatedLaunches.withPermit(effect),
    ),
    repositoryRoots: Effect.fn("ManagedAgentService.repositoryRoots")((binding) =>
      writesStore(binding)
        ? local(repositoryWriteRoots(binding.workspacePath)).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Unable to resolve a writer's repository store.", {
                cause,
              }),
            ),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )
        : Effect.succeed([]),
    ),
    recordHandoff: Effect.fn("ManagedAgentService.recordHandoff")(
      function* (binding, run) {
        if (!handsBack(binding)) return;
        const source = yield* local(handoffRevision(binding.workspacePath));
        yield* sql`INSERT INTO agent_task_handoffs (thread_id, run_id, revision, quiescent)
          VALUES (${run.threadId}, ${run.runId}, ${source.revision}, ${source.quiescent ? 1 : 0})
          ON CONFLICT DO NOTHING`;
      },
      Effect.mapError((cause) => new ManagedAgentError({ reason: "source", cause })),
    ),
    handoff: Effect.fn("ManagedAgentService.handoff")(
      function* (binding, run) {
        if (!handsBack(binding)) return undefined;
        const [row] = yield* sql<{
          revision: string | null;
          quiescent: number;
        }>`SELECT revision, quiescent FROM agent_task_handoffs WHERE thread_id = ${run.threadId} AND run_id = ${run.runId}`;
        return {
          workspacePath: binding.workspacePath,
          revision: row?.revision ?? null,
          quiescent: row?.quiescent === 1,
        };
      },
      Effect.mapError((cause) => new ManagedAgentError({ reason: "source", cause })),
    ),
    movedRevision: Effect.fn("ManagedAgentService.movedRevision")(function* (binding) {
      const state = yield* pinnableRevisions(binding.workspacePath);
      if (state.readError !== undefined || state.dirtyPaths !== undefined) return undefined;
      if (yield* matchesSourceRevision(binding.workspacePath, state, binding.sourceRevision))
        return undefined;
      // An empty jj working copy's id changes on every snapshot; its parent is the commit.
      return state.emptyParent ?? state.current;
    }),
    resolveStance,
    assertDelegationAllowed: Effect.fn("ManagedAgentService.assertDelegationAllowed")(
      function* (input) {
        const stance = yield* resolveStance({ thread: input.thread }).pipe(Effect.orDie);
        if (stance.stance !== "implement") return;
        const snapshot = yield* currentPolicy;
        if (snapshot.manifest.roles[input.request.role]?.sourceAccess === "scoped-write")
          return yield* new ManagedAgentError({ reason: "stance" });
      },
    ),
    assertLaunchAllowed: Effect.fn("ManagedAgentService.assertLaunchAllowed")(function* (input) {
      const stance = yield* resolveStance({ threadId: input.threadId }).pipe(Effect.orDie);
      if (stance.stance === "implement") return yield* new ManagedAgentError({ reason: "stance" });
    }),
    snapshot: Effect.fn("ManagedAgentService.snapshot")(() =>
      currentPolicy.pipe(
        Effect.tap((snapshot) =>
          store
            .save(snapshot)
            .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause }))),
        ),
      ),
    ),
    roles: Effect.fn("ManagedAgentService.roles")(function* (input) {
      const snapshot = yield* currentPolicy;
      const presets = configuredRoles(snapshot).filter(
        ({ role }) => input.request.role === undefined || input.request.role === role,
      );
      const roles = yield* Effect.forEach(presets, ({ role, policy, brief }) =>
        discover(input, snapshot, role, policy, brief).pipe(Effect.map(({ entry }) => entry)),
      );
      return { policyHash: snapshot.hash, policyRevision: snapshot.sourceRevision, roles };
    }),
    observeRoleAvailability: Effect.fn("ManagedAgentService.observeRoleAvailability")(function* ({
      threadId,
      context,
      roles,
    }) {
      const observed = roles.filter(({ role }) => role !== "lead");
      if (observed.length === 0) return;
      yield* updateBlocked(threadId, (tracked) => {
        for (const { role, available } of observed) {
          if (available) tracked.delete(role);
          else tracked.set(role, context);
        }
      });
    }),
    recoveredRoles: Effect.fn("ManagedAgentService.recoveredRoles")(
      function* (threadId) {
        const tracked = (yield* Ref.get(blockedRoles)).get(threadId);
        if (tracked === undefined) return [];
        const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
        if (Option.isNone(registry)) return [];
        const providers = yield* registry.value.getProviders;
        const settings = yield* Effect.serviceOption(Settings.ServerSettingsService);
        const configured = Option.isSome(settings) ? yield* settings.value.getSettings : undefined;
        const snapshot = yield* currentPolicy;
        const presets = configuredRoles(snapshot);
        const recovered = yield* Effect.forEach([...tracked], ([role, observed]) =>
          Effect.gen(function* () {
            const preset = presets.find((candidate) => candidate.role === role);
            if (preset === undefined) return undefined;
            const { entry } = yield* discover(
              {
                projectId: observed.projectId,
                providers:
                  configured === undefined
                    ? providers
                    : providers.filter((provider) =>
                        resolveProjectProviderInstanceEnabled(
                          configured,
                          observed.projectId,
                          provider.instanceId,
                        ),
                      ),
                ceiling: observed.ceiling,
                request: {
                  role,
                  taskClass: observed.taskClass,
                  ...(observed.runtimeMode === undefined
                    ? {}
                    : { runtimeMode: observed.runtimeMode }),
                  ...(observed.readOnly === undefined ? {} : { readOnly: observed.readOnly }),
                  ...(observed.browser === undefined ? {} : { browser: observed.browser }),
                },
                ...(observed.callerModel === undefined
                  ? {}
                  : { callerModel: observed.callerModel }),
                ...(observed.caller === undefined ? {} : { caller: observed.caller }),
              },
              snapshot,
              role,
              preset.policy,
              preset.brief,
            );
            return entry.models.some((model) => model.available) ? role : undefined;
          }),
        );
        return recovered.filter((role): role is AgentRole => role !== undefined).toSorted();
      },
      // A turn start must never fail from a recovery check.
      Effect.orElseSucceed((): ReadonlyArray<AgentRole> => []),
    ),
    acknowledgeRecoveredRoles: Effect.fn("ManagedAgentService.acknowledgeRecoveredRoles")(
      function* (threadId, roles) {
        yield* updateBlocked(threadId, (tracked) => {
          for (const role of roles) tracked.delete(role);
        });
      },
    ),
    ranked: Effect.fn("ManagedAgentService.ranked")(function* (input) {
      const snapshot = yield* currentPolicy;
      const configured = configuredRoles(snapshot).find(({ role }) => role === input.role);
      if (configured === undefined) return [];
      const { policy, brief } = configured;
      return (yield* discover(input, snapshot, input.role, policy, brief, false)).ranked;
    }),
    startable: Effect.fn("ManagedAgentService.startable")(function* (input) {
      const snapshot = yield* currentPolicy;
      const configured = configuredRoles(snapshot).find(({ role }) => role === input.role);
      if (configured === undefined) return undefined;
      const { selection, offPolicyReason, ...rest } = input;
      // The reason rides on the request as a delegation's would, so the resolver judges an off-list model as it launches one.
      const request = { ...rest.request, offPolicyReason } as AgentRolesInput;
      const { preview } = yield* discover(
        { ...rest, request, selection },
        snapshot,
        input.role,
        configured.policy,
        configured.brief,
        false,
      );
      // The resolver's own choice, not its diagnostics: a named account at its reserve still starts,
      // and an eligible account whose stated options the role refuses does not.
      const chosen = preview.selection;
      if (
        chosen === null ||
        chosen.model !== selection.model ||
        chosen.instanceId !== selection.instanceId
      )
        return undefined;
      // The resolver takes its off-list path, under its own alias, only for a model no list entry serves.
      return preview.candidates.some(
        (candidate) =>
          candidate.model === chosen.model && candidate.alias === `off-policy:${chosen.model}`,
      )
        ? "off-list"
        : "listed";
    }),
    otherModels: Effect.fn("ManagedAgentService.otherModels")(
      function* (input) {
        if (input.binding.assigned != null) return [];
        const snapshot = yield* store.get(input.binding.policyHash);
        const context = yield* execution(
          { ceiling: input.runtimeMode, runtimeMode: input.runtimeMode },
          input.binding,
          true,
          input.binding.sourceAccess === "read-only",
        );
        const { routing, favorites } = yield* configuredModelSettings;
        const result = yield* resolver.preview({
          ...context,
          snapshot,
          blocks: yield* currentBlocks,
          providers: input.providers,
          ...(routing === undefined ? {} : { routing }),
          ...(favorites === undefined ? {} : { favorites }),
        });
        // An overloaded or exhausted model is no model to pass to.
        return result.candidates.flatMap((candidate) => {
          const selection = result.selection;
          return candidate.model !== input.model &&
            (candidate.reason === "selected" || candidate.reason === "lower-preference") &&
            candidate.providerInstanceId !== undefined
            ? [
                {
                  instanceId: candidate.providerInstanceId,
                  model: candidate.model,
                  ...(selection?.model === candidate.model ? { options: selection.options } : {}),
                },
              ]
            : [];
        });
      },
      Effect.orElseSucceed((): ReadonlyArray<ModelSelection> => []),
    ),
    rankedTextModels: Effect.fn("ManagedAgentService.rankedTextModels")(function* (input) {
      const snapshot = yield* currentPolicy;
      const { routing, favorites } = yield* configuredModelSettings;
      return yield* resolver
        .rank({
          snapshot,
          blocks: yield* currentBlocks,
          providers: input.providers.filter(isProviderTextGenerationCapable),
          ...(routing === undefined ? {} : { routing }),
          ...(favorites === undefined ? {} : { favorites }),
          ceiling: "full-access",
          runtimeMode: "full-access",
          allowTrustedClaudeWriters: true,
          request: {
            role: "implementer",
            taskClass: "non-ui",
            workId: "text-generation",
            attemptId: "text-generation",
            workspacePath: "/text-generation",
            executionRequirement: "trusted-host-allowed",
          },
        })
        .pipe(Effect.catchTags({ AgentRoleError: () => Effect.succeed([]) }));
    }),
    prepare: Effect.fn("ManagedAgentService.prepare")(function* (input) {
      if (
        input.recordedBinding !== undefined &&
        input.recordedBinding.requestFingerprint !== input.requestFingerprint
      )
        return yield* new ManagedAgentError({ reason: "policy" });
      const snapshot =
        input.recordedBinding === undefined && input.policyHash === undefined
          ? yield* currentPolicy
          : yield* store
              .get(input.recordedBinding?.policyHash ?? input.policyHash!)
              .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause })));
      const role = snapshot.manifest.roles[input.request.role];
      const brief = snapshot.briefs[input.request.role];
      if (role === undefined || brief === undefined)
        return yield* new ManagedAgentError({
          reason: "selection",
          cause: new Resolver.AgentRoleError({
            reason: "role-not-configured",
            detail: `the agent policy does not configure ${input.request.role}`,
          }),
        });
      yield* workspace(
        input.request,
        input,
        input.request.readOnly !== true && role.sourceAccess === "scoped-write",
        input.deferWriterWorkspacePreflight,
      );
      if (input.recordedBinding === undefined) yield* verifyRecordedReview(input.request);
      const context = yield* execution(
        input,
        input.recordedBinding ?? input.request,
        input.recordedBinding !== undefined,
        role.sourceAccess === "read-only" || input.request.readOnly === true,
      );
      const browser = yield* browserRoute(
        role.toolProfile,
        input.projectId,
        input.recordedBinding === undefined ? "launch" : "resume",
        context.request,
      );
      const { routing, favorites } = yield* configuredModelSettings;
      const { selection, routing: decision } = yield* resolver
        .decide({
          ...input,
          ...context,
          snapshot,
          providers: input.providers,
          ...(routing === undefined ? {} : { routing }),
          ...(favorites === undefined ? {} : { favorites }),
          blocks: yield* currentBlocks,
          ignoreAvailability: input.recordedBinding !== undefined,
          ...(browser === undefined ? {} : { browser }),
          ...(input.recordedBinding === undefined
            ? {}
            : { selection: input.recordedBinding.requested }),
          requireExplicitSelection:
            input.requireExplicitSelection === true && input.recordedBinding === undefined,
        })
        .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "selection", cause })));
      yield* store
        .save(snapshot)
        .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause })));
      const admission = managedExecution({
        readOnly: context.request.readOnly === true || role.sourceAccess === "read-only",
        requested: context.request.executionRequirement,
      });
      // Only the role policy grants bounded browser tasks, whatever the request object carries.
      const { browserTasks: _requested, ...requestFields } =
        context.request as typeof context.request & {
          readonly browserTasks?: unknown;
        };
      return {
        binding: input.recordedBinding ?? {
          ...requestFields,
          ...(context.request.role === "browser" || context.request.role === "ui-verifier"
            ? { browser: context.request.browser ?? { backend: "integrated" as const } }
            : {}),
          executionBoundary: admission.executionBoundary,
          requestFingerprint: input.requestFingerprint,
          policyHash: snapshot.hash,
          policyRevision: snapshot.sourceRevision,
          briefHash: brief.hash,
          sourceAccess: input.request.readOnly === true ? "read-only" : role.sourceAccess,
          toolProfile:
            input.request.readOnly === true
              ? readOnlyToolProfile(role.toolProfile)
              : role.toolProfile,
          requested: selection,
          assigned: null,
          effective: selection,
          ...(grantsBrowserTasks(context.request.role, role)
            ? { browserTasks: true as const }
            : {}),
        },
        brief:
          context.request.role === "implementer" && context.request.taskClass !== "non-ui"
            ? `${brief.text}\n\n${UI_TASK_INSTRUCTION}`
            : brief.text,
        // A resumed task keeps its accepted selection; only a fresh choice is a routing decision.
        ...(input.recordedBinding === undefined && decision !== undefined
          ? { routing: decision }
          : {}),
      };
    }),
    validate: Effect.fn("ManagedAgentService.validate")(function* (input) {
      // A trial's assignment stays the task's treatment for every later round and restart.
      const treatment = input.treatment ?? input.binding.assigned ?? undefined;
      yield* workspace(input.binding, input, input.binding.sourceAccess === "scoped-write");
      const owner = input.binding.externalOwner;
      if (owner !== undefined) {
        const auth = yield* Effect.serviceOption(AuthSessions.AuthSessionRepository);
        if (Option.isNone(auth)) return yield* new ManagedAgentError({ reason: "revoked" });
        const session = yield* auth.value
          .getById({ sessionId: AuthSessionId.make(owner.clientSessionId) })
          .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "revoked", cause })));
        const now = yield* DateTime.now;
        if (
          Option.isNone(session) ||
          session.value.subject !== "mcp-client" ||
          session.value.revokedAt !== null ||
          session.value.expiresAt.epochMilliseconds <= now.epochMilliseconds ||
          !session.value.scopes.includes("orchestration:operate")
        )
          return yield* new ManagedAgentError({ reason: "revoked" });
        const rows = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM external_agent_sessions WHERE session_key = ${owner.externalSessionKey}`.pipe(
          Effect.mapError((cause) => new ManagedAgentError({ reason: "revoked", cause })),
        );
        if (rows[0] === undefined) return yield* new ManagedAgentError({ reason: "revoked" });
        const registered = yield* decodeExternalSession(rows[0].payload_json).pipe(
          Effect.mapError((cause) => new ManagedAgentError({ reason: "revoked", cause })),
        );
        if (
          registered.clientSessionId !== owner.clientSessionId ||
          registered.environmentId !== owner.environmentId ||
          registered.projectId !== owner.projectId ||
          registered.ceiling !== owner.ceiling ||
          registered.workspacePath !== input.workspacePath ||
          exceedsCaller(input.ceiling, owner.ceiling)
        )
          return yield* new ManagedAgentError({ reason: "revoked" });
      }
      const snapshot = yield* store
        .get(input.binding.policyHash)
        .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "policy", cause })));
      const recordedRole = snapshot.manifest.roles[input.binding.role];
      if (
        recordedRole === undefined ||
        input.binding.sourceAccess !==
          (input.binding.readOnly === true ? "read-only" : recordedRole.sourceAccess) ||
        input.binding.toolProfile !==
          (input.binding.readOnly === true
            ? readOnlyToolProfile(recordedRole.toolProfile)
            : recordedRole.toolProfile)
      )
        return yield* new ManagedAgentError({ reason: "policy" });
      // A task bound under a retired writer name kept that brief's hash.
      const briefs =
        input.binding.role === "implementer"
          ? [
              snapshot.briefs.implementer,
              snapshot.briefs["chore-worker"],
              snapshot.briefs["implementation-worker"],
              snapshot.briefs["ui-worker"],
            ]
          : [snapshot.briefs[input.binding.role]];
      if (!briefs.some((brief) => brief?.hash === input.binding.briefHash))
        return yield* new ManagedAgentError({ reason: "policy" });
      const context = yield* execution(
        input,
        input.binding,
        true,
        input.binding.sourceAccess === "read-only",
      );
      const provider = input.providers.find((p) => p.instanceId === input.selection.instanceId);
      const boundary = managedExecution({
        readOnly: input.binding.sourceAccess === "read-only",
        requested: input.binding.executionRequirement,
      }).executionBoundary;
      // A task accepted inside a workspace sandbox keeps it: a recorded boundary narrower than
      // today's default still validates, and only a broader one than policy allows is refused.
      const keepsNarrowerSandbox =
        input.binding.executionBoundary === "workspace-sandbox" &&
        boundary === "trusted-host-access";
      if (
        input.binding.executionBoundary !== undefined &&
        input.binding.executionBoundary !== boundary &&
        !keepsNarrowerSandbox
      )
        return yield* new ManagedAgentError({ reason: "selection" });
      const browser = yield* browserRoute(
        recordedRole.toolProfile,
        input.projectId,
        "resume",
        input.binding,
      );
      const { routing, favorites } = yield* configuredModelSettings;
      yield* resolver
        .resolve({
          ...input,
          ...context,
          snapshot,
          ...(routing === undefined ? {} : { routing }),
          ...(favorites === undefined ? {} : { favorites }),
          ignoreAvailability: true,
          ...(treatment === undefined ? {} : { treatment }),
          ...(browser === undefined ? {} : { browser }),
        })
        .pipe(Effect.mapError((cause) => new ManagedAgentError({ reason: "selection", cause })));
      // Preserve the original effort and brief; current policy can revoke authority,
      // but a preference edit cannot rewrite the treatment of an accepted task.
      const current = yield* currentPolicy;
      // The browser role took over the retired ui-verifier's work, and its authority with it.
      const role =
        current.manifest.roles[input.binding.role] ??
        (input.binding.role === "ui-verifier" ? current.manifest.roles.browser : undefined);
      if (role === undefined) return yield* new ManagedAgentError({ reason: "revoked" });
      const pools = routing === undefined ? [] : pooledModels(input.providers, routing);
      const allowedEntries = resolveRoleModelEntries({
        list: current.manifest.lists[role.list],
        manifest: current.manifest,
        providers: input.providers,
        routing,
        pools,
        favorites,
      });
      const selectionAllowedByEntry = (entry: (typeof allowedEntries)[number]) => {
        const model = entry.binding;
        if (model.driverKind === provider?.driver && model.model === input.selection.model)
          return true;
        const pool =
          entry.pooledModel ??
          (routing === undefined ? undefined : pooledModelOfBinding(pools, routing, model));
        return (
          pool?.accounts.some(
            (account) =>
              account.tier !== "off" &&
              account.provider.instanceId === input.selection.instanceId &&
              account.model === input.selection.model,
          ) === true
        );
      };
      const offPolicyAllowed =
        input.binding.offPolicyReason !== undefined &&
        input.selection.model === input.binding.requested.model &&
        provider?.models.some((candidate) => candidate.slug === input.selection.model) === true;
      if (
        !role.taskClasses.includes(input.binding.taskClass) ||
        (input.binding.sourceAccess === "scoped-write" && role.sourceAccess === "read-only") ||
        (treatment?.model !== input.selection.model &&
          !offPolicyAllowed &&
          !allowedEntries.some(selectionAllowedByEntry))
      )
        return yield* new ManagedAgentError({ reason: "revoked" });
    }),
  });
});
export const layer = Layer.effect(ManagedAgentService, make).pipe(
  Layer.provide(Policy.layer),
  Layer.provide(Projections.layer),
  Layer.provide(Store.layer),
  Layer.provide(Resolver.layer),
);
