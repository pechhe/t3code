import "./ThreadManagementService.ts";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as Release from "../slipJayRelease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ChatAttachment, ForgeWorkItemSummary } from "@t3tools/contracts";
import * as ProcessRunner from "../processRunner.ts";
import * as VideoFrames from "../videoFrames/VideoFrames.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProjectId,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProvider,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedAgent from "../agents/ManagedAgentService.ts";
import { delegationStanceNote } from "../agents/delegationStanceNote.ts";
import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { describe } from "vite-plus/test";
import { ClaudeSettings, type AgentRole } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { withInlineContext } from "./ContextHandoffDelivery.ts";

const CLAUDE_INSTANCE = "claudeAgent";

const claudeCompactSettings = (
  config: {
    compactModel?: string;
    compactModelInstanceId?: string;
    compactOnlyWhenCold?: boolean;
  },
  expiresAtIso?: string,
) => ({
  settings: {
    providerInstances: {
      [CLAUDE_INSTANCE]: { driver: "claudeAgent", config },
    },
  } as never,
  usages: [
    {
      usedTokens: 150_000,
      updatedAt: "2026-09-04T10:00:00.000Z",
      ...(expiresAtIso === undefined ? {} : { promptCacheExpiresAt: expiresAtIso }),
    },
  ],
});

// The cache either expired an hour before the test clock's 2026-09-04T12:00Z or has an hour left.
const setClaudeClock = TestClock.setTime(Date.parse("2026-09-04T12:00:00Z"));

const CACHE_EXPIRED = "2026-09-04T11:00:00.000Z";

const CACHE_WARM = "2026-09-04T13:00:00.000Z";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const claudeResumeLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
);

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
const layerWorktreeLocation = (
  worktreesDir = managedWorktreesDir,
  config: Partial<ServerConfig.ServerConfig["Service"]> = {},
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Layer.mergeAll(
    Path.layer,
    NodeCrypto.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      baseDir: "/tmp/provider-turn-start-data",
      stateDir: "/tmp/provider-turn-start-state",
      ...config,
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(settings),
  );

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly attachmentsDir?: string;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly projectRoot?: string;
  readonly baseDir?: string;
  /** Defaults to a git branch whenever a worktree is bound; null is a SlipJay workspace. */
  readonly branch?: string | null;
  /** The thread is a delegated task, whose workspace belongs to the work that assigned it. */
  readonly delegated?: boolean;
  readonly deliverTurn?: boolean;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly recreatedBeforeDispatch?: boolean;
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  /** Runs the turn on a Claude conversation with these server settings and prior token usage. */
  readonly claude?: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly usages: ReadonlyArray<OrchestrationV2ProviderTurnTokenUsage>;
    /** The Claude instance the thread is routed to; defaults to the built-in default instance. */
    readonly instanceId?: string;
  };
  readonly createdBy?: "agent" | "system";
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  /** Runs the turn on Pi with this model slug, whose prefix names the account. */
  readonly piModel?: string;
  /** The opened provider session, whose resume decides between native resume and a fallback. */
  readonly resumeSession?: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  /** The thread's stored history; a resume fallback summarises it into a handoff. */
  readonly history?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterV2Error;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly failFramePreparation?: boolean;
  /** The conversation already has a native session, which a compaction can replace. */
  readonly nativeSession?: boolean;
  readonly nativeResumeFails?: boolean;
  readonly agentMcpRegistration?: "canonical" | "legacy";
  /** The thread's session is replaced by another turn while the summariser writes. */
  readonly sessionMovedDuringSummary?: boolean;
  readonly backgroundTasks?: number;
  /** What the Forge cache holds for the thread's linked item; absent runs without Forge links. */
  readonly forgeSummary?: ForgeWorkItemSummary | null;
  /** Delegated roles the thread saw unavailable that can start again. */
  readonly recoveredRoles?: ReadonlyArray<AgentRole>;
  /** The Champion brief the store holds for this thread, when it is an escalation thread. */
  readonly escalationBrief?: string;
  /** Another account that can summarise this thread's compaction. */
  readonly summariser?: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly summary?: string;
    readonly failure?: unknown;
    readonly contextWindowTokens?: number;
  };
  /** The chore worker's next model, which writes the summary when `summariser` fails. */
  readonly fallbackSummariser?: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly summary: string;
  };
  /** Merged provider snapshots exposed through ProviderRegistry for compaction model lookup. */
  readonly registryProviders?: ReadonlyArray<ServerProvider>;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const warmedForgeItems: Array<number> = [];
  const pendingRecovery = new Set(input.recoveredRoles);
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make(
    input.piModel !== undefined
      ? "pi"
      : input.claude
        ? (input.claude.instanceId ?? "claudeAgent")
        : "codex-personal",
  );
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: {
      instanceId: newInstanceId,
      model: input.piModel ?? (input.claude ? "claude-sonnet-5-5" : "gpt-5.4"),
    },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.claude
        ? "claudeAgent"
        : input.nativeGoals === undefined
          ? "codex"
          : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef:
      input.nativeSession === true
        ? {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: "existing-session",
            strength: "strong",
          }
        : null,
    nativeConversationHeadRef: null,
    ...(input.backgroundTasks === undefined
      ? {}
      : {
          pendingBackgroundTasks: Array.from({ length: input.backgroundTasks }, (_, index) => ({
            kind: "command" as const,
            taskId: `background-${index}`,
            description: `Background ${index}`,
          })),
        }),
    status: input.nativeSession === true ? ("idle" as const) : ("not_loaded" as const),
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    ...(input.agentMcpRegistration === undefined
      ? {}
      : { nativeMetadata: { agentMcpRegistration: input.agentMcpRegistration } }),
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: input.attachments ?? [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch:
        input.branch !== undefined
          ? input.branch
          : input.worktreePath === undefined
            ? null
            : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      ...(input.delegated === true ? { agentTask: { role: "implementer" } } : {}),
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: (input.claude?.usages ?? []).map((tokenUsage, index) => ({
      id: ProviderTurnId.make(`claude-usage-turn-${index}`),
      providerThreadId,
      nodeId: NodeId.make(`claude-usage-node-${index}`),
      runAttemptId: RunAttemptId.make(`claude-usage-attempt-${index}`),
      ordinal: index + 1,
      nativeTurnRef: null,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
      tokenUsage,
    })),
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilitiesV2,
      threads: {
        ...CodexProviderCapabilitiesV2.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilitiesV2.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilitiesV2.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const startTurn = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>(
    () => Effect.void,
  );
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
  };

  const open = vi.fn<ProviderSessionManager.ProviderSessionManagerV2Shape["open"]>((openInput) =>
    input.sideChat !== undefined
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : input.resumeSession !== undefined
          ? Effect.succeed(input.resumeSession as never)
          : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
            ? Effect.succeed(resumeFallbackSession as never)
            : "ensureThreadFailure" in input
              ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
              : "openFailure" in input
                ? Effect.sync(() => {
                    if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ProviderSessionManager.ProviderSessionOpenError({
                          instanceId: newInstanceId,
                          providerSessionId,
                          cause: input.openFailure,
                        }),
                      ),
                    ),
                  )
                : input.deliverTurn === true ||
                    input.failReadsAfterRunning === true ||
                    input.previousTurn !== undefined
                  ? Effect.succeed({
                      driver: providerThread.driver,
                      startTurn,
                      compactThread: startTurn,
                      providerSession: {
                        id: providerSessionId,
                        driver: providerThread.driver,
                        providerInstanceId: newInstanceId,
                        status: "ready",
                        cwd: "/tmp/native-account-command",
                        model: null,
                        capabilities: CodexProviderCapabilitiesV2,
                        createdAt: now,
                        updatedAt: now,
                        lastError: null,
                      },
                      ensureThread: () =>
                        Effect.succeed(
                          input.nativeResumeFails !== true
                            ? providerThread
                            : {
                                ...providerThread,
                                nativeThreadRef: {
                                  driver: providerThread.driver,
                                  nativeId: "fresh-session",
                                  strength: "strong" as const,
                                },
                                nativeMetadata: {
                                  agentMcpRegistration:
                                    openInput.agentMcpRegistration ?? "canonical",
                                },
                              },
                        ),
                      resumeThread: () =>
                        input.nativeResumeFails === true
                          ? Effect.fail(
                              new ProviderAdapter.ProviderAdapterResumeThreadError({
                                driver: providerThread.driver,
                                providerSessionId,
                                providerThreadId,
                                cause: "missing native session",
                              }),
                            )
                          : Effect.succeed(projection.providerThreads[0]),
                    } as never)
                  : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((started) =>
    input.sideChat !== undefined
      ? (started.resume
          ? started.session.resumeTurn!({
              ...started,
              messageId: started.message.messageId,
            } as never)
          : started.session.startTurn(started as never)
        ).pipe(Effect.orDie)
      : input.deliverTurn === true
        ? (started.message.attachments.length === 0 &&
            started.message.text.trim().toLowerCase() === "/compact"
            ? started.session.compactThread!
            : started.session.startTurn)({
            appThread: started.appThread,
            threadId: started.run.threadId,
            runId: started.run.id,
            runOrdinal: started.run.ordinal,
            providerTurnOrdinal: started.providerTurnOrdinal,
            attemptId: started.attemptId,
            rootNodeId: started.rootNode.id,
            providerThread: started.providerThread,
            message: started.message,
            modelSelection: started.modelSelection,
            runtimePolicy: started.runtimePolicy,
          }).pipe(Effect.orDie)
        : input.failReadsAfterRunning === true || input.previousTurn !== undefined
          ? Effect.suspend(() =>
              providerBusy
                ? Effect.die("The previous provider turn is still running.")
                : Effect.void,
            )
          : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? // A Claude conversation's /compact is no account command; the provider runs it.
        Effect.succeed(input.claude === undefined)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
        managedAgent: input.delegated === true,
      } as never),
  );
  const updateWorktreeSubmodules = vi.fn<
    GitWorkflow.GitWorkflowService["Service"]["updateWorktreeSubmodules"]
  >(() => Effect.void);
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(
      id === parentThreadId
        ? parentRecords
        : input.sessionMovedDuringSummary === true
          ? {
              ...projection,
              providerThreads: projection.providerThreads.map((candidate) =>
                candidate.id === providerThreadId
                  ? {
                      ...candidate,
                      nativeThreadRef: {
                        driver: candidate.driver,
                        nativeId: "another-session",
                        strength: "strong" as const,
                      },
                    }
                  : candidate,
              ),
            }
          : projection,
    ),
  );
  const generateCompactionSummary = vi.fn((_request: { readonly transcript: string }) =>
    input.summariser?.failure === undefined
      ? Effect.succeed({
          summary: input.summariser?.summary ?? "Summarised conversation.",
        })
      : Effect.fail(input.summariser.failure),
  );
  const summariserInstances = new Map(
    [input.summariser, input.fallbackSummariser].flatMap((account) =>
      account === undefined
        ? []
        : [
            [
              account.instanceId,
              {
                instanceId: account.instanceId,
                snapshot: {
                  getSnapshot: Effect.succeed({
                    models: [
                      {
                        slug: account.model,
                        ...(!("contextWindowTokens" in account) ||
                        account.contextWindowTokens === undefined
                          ? {}
                          : { contextWindowTokens: account.contextWindowTokens }),
                      },
                    ],
                  }),
                },
                textGeneration: {
                  generateCompactionSummary:
                    account === input.summariser
                      ? generateCompactionSummary
                      : () => Effect.succeed({ summary: account.summary ?? "Summarised." }),
                },
              } as never,
            ] as const,
          ],
    ),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      routableSubagents: (projection.subagents ?? [])
        .filter(
          (subagent) => subagent.origin === "provider_native" && subagent.status === "completed",
        )
        .map(({ childThreadId, providerThreadId }) => ({
          childThreadId,
          providerThreadId,
        })),
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >((params) =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(
          failReadIfRunning,
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: params.threadId,
            currentProviderThreadId: params.currentProviderThreadId,
            currentRunOrdinal: params.currentRunOrdinal,
            runs: projection.runs,
            turnItems: projection.turnItems,
          }),
        ),
  );
  const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
    Effect.as(failReadIfRunning, projection.thread),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const recreatedBeforeDispatch = { pending: input.recreatedBeforeDispatch === true };
  const markSetupPending = vi.fn(() => Effect.void);
  const setupDone = vi.fn<ThreadWorktreeRestore["Service"]["setupDone"]>(() => Effect.void);
  let sawRegistryWithoutScan = false;
  const rankedTextModelProviders: Array<ReadonlyArray<ServerProvider>> = [];
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      input.failFramePreparation === true
        ? Layer.mock(VideoFrames.VideoFrames)({
            framesForMessage: () => Effect.die(new Error("frame preparation unavailable")),
          })
        : VideoFrames.layerLive,
    ),
    Layer.provide(
      Layer.mergeAll(
        input.sideChat?.nativeForkFrom !== undefined
          ? Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
              prepareProviderHandoff,
            })
          : // A cross-account compaction writes a real handoff; the other scenarios never do.
            input.summariser === undefined && input.history === undefined
            ? Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
                prepareProviderHandoff,
              })
            : ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          // A resume fallback records its handoff unconditionally.
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        Layer.succeed(HostProcess.Environment, input.processEnvironment ?? process.env),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
          allocate: () => Effect.succeed(0),
        }),
        NodeChildProcessSpawner.layer.pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          markSetupPending,
          setupDone,
          runSetupOnce: (_worktreePath, setup) => setup,
          pendingSetup: () =>
            Effect.sync(() => {
              if (!recreatedBeforeDispatch.pending || input.worktreePath === undefined) return;
              recreatedBeforeDispatch.pending = false;
              return {
                project: {
                  workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
                } as never,
                worktreePath: input.worktreePath,
              };
            }),
        }),
        layerWorktreeLocation(
          input.worktreesDir,
          {
            ...(input.attachmentsDir === undefined ? {} : { attachmentsDir: input.attachmentsDir }),
            ...(input.baseDir === undefined ? {} : { baseDir: input.baseDir }),
          },
          input.serverSettings ?? input.claude?.settings,
        ),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              updateWorktreeSubmodules,
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot:
                input.projectRoot ?? input.workspaceRoot ?? "/tmp/native-account-project",
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getTurnStartContext,
          getTurnItem: () => Effect.succeed(null),
          getInheritedBackgroundTurnItems,
          getThread,
          getRun,
          getChampionEscalationBrief: () => Effect.succeed(input.escalationBrief ?? ""),
          getTurnStartHistory: () =>
            input.sideChat !== undefined || input.previousTurn !== undefined
              ? Effect.succeed([])
              : input.history !== undefined
                ? Effect.succeed(input.history)
                : Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({
                      threadId,
                      cause: input.historyReadFailureAfterFallback,
                    }),
                  ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          forgetLoadedProviderThread: () => Effect.void,
          isLive: () => Effect.succeed(false),
          get: () =>
            Effect.succeed(
              input.previousTurn?.liveSession === false
                ? Option.none()
                : Option.some({
                    driver: providerThread.driver,
                    providerSessionId,
                    interruptTurn,
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: (requested) => Effect.succeed(summariserInstances.get(requested)),
          listInstances: Effect.succeed([...summariserInstances.values()]),
        }),
        input.registryProviders === undefined
          ? Layer.empty
          : Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.gen(function* () {
                sawRegistryWithoutScan = yield* ProviderRegistry.ProviderUsageWithoutScan;
                return input.registryProviders!;
              }),
            }),
        input.forgeSummary === undefined
          ? Layer.empty
          : Layer.mock(ForgeWorkItems.ForgeWorkItems)({
              cachedSummary: () => Effect.succeed(Option.fromNullishOr(input.forgeSummary)),
              // The background read fails; the turn must neither wait on it nor fail with it.
              warmSummary: (workItem) =>
                Effect.sync(() => warmedForgeItems.push(workItem.number)).pipe(
                  Effect.andThen(Effect.die("Weave unreachable")),
                ),
            }),
        Layer.mock(ManagedAgent.ManagedAgentService)({
          recoveredRoles: () => Effect.sync(() => [...pendingRecovery].toSorted()),
          acknowledgeRecoveredRoles: (_threadId, roles) =>
            Effect.sync(() => {
              for (const role of roles) pendingRecovery.delete(role);
            }),
          resolveStance: ({ thread }) =>
            Effect.succeed({
              stance: thread?.stanceChoice?.stance ?? "auto",
              source: thread?.stanceChoice?.chosenBy ?? "fallback",
            }),
          rankedTextModels: ({ providers }) =>
            Effect.sync(() => {
              rankedTextModelProviders.push(providers);
              return input.fallbackSummariser === undefined
                ? []
                : [
                    {
                      instanceId: input.fallbackSummariser.instanceId,
                      model: input.fallbackSummariser.model,
                    },
                  ];
            }),
        }),
      ),
    ),
  );
  return {
    layer,
    interruptRun,
    settledRuns,
    warmedForgeItems,
    pendingRecovery,
    getThreadRecords,
    getTurnStartContext,
    generateCompactionSummary,
    rankedTextModelProviders,
    sawRegistryWithoutScan: () => sawRegistryWithoutScan,
    getInheritedBackgroundTurnItems,
    getThread,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    updateWorktreeSubmodules,
    markSetupPending,
    setupDone,
    open,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect("uses the current stance on each turn of a thread with native history", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      previousNativeSession: true,
      previousMessages: ["Earlier work"],
      deliverTurn: true,
    });
    const initial = harness.projection();
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
      'action: "set_stance", stance: "orchestrate"',
    );
    harness.setProjection({
      ...initial,
      thread: { ...initial.thread, stanceChoice: { stance: "orchestrate", chosenBy: "agent" } },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[1]?.[0].message.text).toContain(
      "Protect your context for the overall goal, decisions, and checking.",
    );
    harness.setProjection({
      ...initial,
      thread: { ...initial.thread, stanceChoice: { stance: "implement", chosenBy: "owner" } },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[2]?.[0].message.text).toContain(
      "Delegation stance: implement",
    );
    expect(harness.startTurn.mock.calls[2]?.[0].message.text).not.toContain("set_stance");
  }),
);

effectIt.effect.each([
  { delegated: true, attached: false, files: ["AGENTS.md", "CLAUDE.md"] },
  { delegated: true, attached: false, files: ["AGENTS.md"] },
  { delegated: true, attached: false, files: [] },
  { delegated: false, attached: false, files: ["AGENTS.md", "CLAUDE.md"] },
  { delegated: true, attached: true, files: ["AGENTS.md", "CLAUDE.md"] },
])(
  "delivers workspace instruction pointers without changing attached turns: %j",
  ({ delegated, attached, files }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-instructions-",
      });
      for (const file of files) {
        yield* fileSystem.writeFileString(path.join(worktreePath, file), "Workspace guidance.");
      }
      const harness = makeLocalCommandHarness({
        text: "Continue",
        delegated,
        deliverTurn: true,
        worktreePath,
        branch: null,
        fileSystem,
      });
      if (attached) {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            workspaceAttachments: [
              {
                projectId: ProjectId.make("attached-project"),
                workspacePath: path.join(worktreePath, "attached"),
                branch: null,
                origin: "adopted",
                attachedAt: "2026-09-04T12:00:00Z",
                releasedAt: null,
              },
            ],
          },
        });
      }

      yield* harness.start;

      expect(harness.startTurn).toHaveBeenCalledOnce();
      const text = harness.startTurn.mock.calls[0]![0].message.text;
      if (delegated) {
        expect(text).toContain(worktreePath);
        for (const file of ["AGENTS.md", "CLAUDE.md"]) {
          expect(text.includes(file)).toBe(files.includes(file));
        }
        expect(text.includes("land each repository")).toBe(attached);
      } else {
        expect(text).toBe(`${delegationStanceNote("auto")}\n\nUser message:\nContinue`);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

effectIt.effect(
  "fails a starting run when its last start attempt is refused by runtime policy",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue" });
      harness.resolveRuntimePolicy.mockReturnValue(
        Effect.fail(
          new RuntimePolicy.RuntimePolicyResolveError({
            projectId: "project" as never,
            providerInstanceId: "codex" as never,
            cause: new Error("The workspace is not at the stated sourceRevision."),
          }),
        ) as never,
      );

      yield* harness.start;

      expect(harness.open).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
      expect(projection.turnItems).toMatchObject([
        {
          type: "error",
          title: "Provider turn failed to start",
          failure: { message: "The workspace is not at the stated sourceRevision." },
        },
      ]);
    }),
);

effectIt.effect.each([
  { name: "a first message", previousMessages: undefined, framed: true },
  { name: "a later message", previousMessages: ["Earlier reply"], framed: false },
])(
  "frames $name in a Champion escalation thread with the Champion's brief",
  ({ previousMessages, framed }) =>
    Effect.gen(function* () {
      const brief =
        "Champion escalation context:\nQuality opened this because: Decision requested.";
      const harness = makeLocalCommandHarness({
        text: "Approved",
        previousNativeSession: true,
        deliverTurn: true,
        escalationBrief: brief,
        ...(previousMessages === undefined ? {} : { previousMessages }),
      });
      yield* harness.start;
      const text = harness.startTurn.mock.calls[0]![0].message.text;
      expect(text.includes(brief)).toBe(framed);
      expect(text.endsWith("User message:\nApproved")).toBe(true);
    }),
);

effectIt.effect("leaves the run starting when a runtime policy refusal will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue" });
    harness.resolveRuntimePolicy.mockReturnValue(
      Effect.fail(
        new RuntimePolicy.RuntimePolicyResolveError({
          projectId: "project" as never,
          providerInstanceId: "codex" as never,
        }),
      ) as never,
    );

    yield* harness.startWithRetry.pipe(Effect.flip);

    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect.each(["released", "uncertain"] as const)(
  "respects SlipJay custody at provider start: %s",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const worktreePath = home + "/.slipjay/workspaces/task";
      if (state === "uncertain") yield* fs.makeDirectory(worktreePath, { recursive: true });
      // The command boundary is Promise-based; create only the checkout it actually restores.
      const restore = Promise.withResolvers<void>();
      const restored = Promise.withResolvers<void>();
      yield* Effect.promise(() => restore.promise).pipe(
        Effect.andThen(fs.makeDirectory(worktreePath, { recursive: true })),
        Effect.match({ onSuccess: restored.resolve, onFailure: restored.reject }),
        Effect.forkChild,
      );
      const runner = vi
        .spyOn(Release, "hostReleaseRunner")
        .mockImplementation(async (_command, args) => {
          if (args[0] === "restore") {
            restore.resolve();
            await restored.promise;
          }
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              state: args[0] === "restore" ? "restored" : state,
              workspacePath: worktreePath,
            }),
          };
        });
      try {
        const harness = makeLocalCommandHarness({
          text: "Continue",
          deliverTurn: true,
          worktreePath,
          branch: null,
          fileSystem: fs,
          workspaceRoot: home,
          baseDir: home,
        });
        yield* harness.start.pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        expect(runner.mock.calls).toEqual([
          ...(state === "released"
            ? [["slipjay", ["restore", "--latest", "--path", worktreePath]]]
            : []),
          ["slipjay", ["retire-result", "--path", worktreePath]],
        ]);
        expect(harness.createWorktree).not.toHaveBeenCalled();
        if (state === "uncertain") {
          expect(harness.open).not.toHaveBeenCalled();
          expect(harness.projection().turnItems).toMatchObject([
            { type: "error", failure: { code: "release_unresolved" } },
          ]);
        } else {
          expect(harness.open).toHaveBeenCalledTimes(1);
          expect(harness.open.mock.calls[0]?.[0].runtimePolicy.cwd).toBe(worktreePath);
        }
      } finally {
        runner.mockRestore();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("says a delegated task's removed workspace is not replaced", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath: "/tmp/released-slipjay-workspace",
      branch: null,
      delegated: true,
      fileSystem: FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    });

    yield* harness.start;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    const [item] = harness.projection().turnItems;
    expect(item).toMatchObject({ type: "error", title: "Workspace missing" });
    expect(item?.type === "error" ? item.failure.message : "").toContain(
      "T3 does not replace a delegated task's workspace",
    );
  }),
);

const boundWorkspaceFixture = Effect.fn("test.boundWorkspaceFixture")(function* (
  kind:
    | "git"
    | "git-subdirectory"
    | "git-subdirectory-root"
    | "jj"
    | "jj-git"
    | "scratch"
    | "non-repository",
) {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const root = yield* fs.makeTempDirectoryScoped();
  const projectRoot = kind === "scratch" ? `${root}/scratch` : `${root}/project`;
  const worktreePath = kind === "scratch" ? `${projectRoot}/child` : `${root}/workspace`;
  const run = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
    runner
      .run({ command, args, cwd })
      .pipe(Effect.tap((result) => Effect.sync(() => expect(result.code).toBe(0))));
  if (kind === "git-subdirectory" || kind === "git-subdirectory-root") {
    // A project rooted in a subdirectory of its repository, bound to the same subdirectory or,
    // as a workspace allocation binds it, to the root of the checkout.
    const repository = `${root}/repository`;
    yield* run("git", ["init", repository]);
    yield* fs.makeDirectory(`${repository}/apps/web`, { recursive: true });
    yield* fs.writeFileString(`${repository}/apps/web/README.md`, "web\n");
    yield* run("git", ["add", "."], repository);
    yield* run(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"],
      repository,
    );
    yield* run("git", ["worktree", "add", "-b", "task", `${root}/workspace`], repository);
    return {
      fs,
      projectRoot: `${repository}/apps/web`,
      worktreePath:
        kind === "git-subdirectory" ? `${root}/workspace/apps/web` : `${root}/workspace`,
      baseDir: root,
    };
  }
  if (kind === "git" || kind === "jj-git") {
    yield* run("git", ["init", projectRoot]);
    yield* run(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      projectRoot,
    );
    if (kind === "jj-git") yield* run("jj", ["git", "init", "--colocate", projectRoot]);
    yield* run("git", ["worktree", "add", "-b", "task", worktreePath], projectRoot);
  } else if (kind === "jj") {
    yield* run("jj", ["git", "init", projectRoot]);
    yield* run("jj", ["workspace", "add", worktreePath], projectRoot);
  } else {
    yield* fs.makeDirectory(projectRoot);
    yield* fs.makeDirectory(worktreePath);
  }
  return { fs, projectRoot, worktreePath, baseDir: root };
});

effectIt.effect.each([
  { state: "empty", continuation: false },
  { state: "empty", continuation: true },
  { state: "absent", continuation: false },
  { state: "absent", continuation: true },
  { state: "foreign", continuation: false },
  { state: "subdirectory", continuation: false },
])(
  "refuses a delegated invalid checkout ($state, continuation: $continuation)",
  ({ state, continuation }) =>
    Effect.gen(function* () {
      const { fs, projectRoot, worktreePath } = yield* boundWorkspaceFixture("git");
      const harness = makeLocalCommandHarness({
        text: continuation ? "Continue" : "Start",
        projectRoot,
        worktreePath,
        delegated: true,
        fileSystem: fs,
        failReadsAfterRunning: true,
        ...(continuation
          ? { previousTurn: { runStatus: "completed", turnStatus: "completed" } as const }
          : {}),
      });
      yield* fs.remove(worktreePath, { recursive: true });
      if (state !== "absent") yield* fs.makeDirectory(worktreePath);
      if (state === "foreign") {
        const runner = yield* ProcessRunner.ProcessRunner;
        expect((yield* runner.run({ command: "git", args: ["init", worktreePath] })).code).toBe(0);
      } else if (state === "subdirectory") {
        yield* fs.remove(worktreePath, { recursive: true });
        yield* fs.makeDirectory(`${projectRoot}/empty`);
        yield* fs.symlink(`${projectRoot}/empty`, worktreePath);
      }

      yield* harness.start;

      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      const [item] = harness.projection().turnItems;
      expect(item).toMatchObject({
        type: "error",
        title: state === "absent" ? "Workspace missing" : "Workspace invalid",
      });
      expect(item?.type === "error" ? item.failure.message : "").toContain(
        "ask its lead to assign the work again",
      );
      expect(harness.projection().thread.worktreePath).toBe(worktreePath);
      if (state === "empty") expect(yield* fs.readDirectory(worktreePath)).toEqual([]);
      if (state === "absent") expect(yield* fs.exists(worktreePath)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

effectIt.effect.each([
  "git",
  "git-subdirectory",
  "git-subdirectory-root",
  "jj",
  "jj-git",
  "scratch",
  "non-repository",
] as const)("starts a delegated task in its valid %s workspace", (kind) =>
  Effect.gen(function* () {
    const { fs, projectRoot, worktreePath, baseDir } = yield* boundWorkspaceFixture(kind);
    const harness = makeLocalCommandHarness({
      text: "Start",
      baseDir,
      projectRoot,
      worktreePath,
      branch: null,
      delegated: true,
      fileSystem: fs,
      failReadsAfterRunning: true,
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.createWorktree).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: expect.objectContaining({ worktreePath }),
      }),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ProcessRunner.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

effectIt.effect("refuses a subdirectory project's task bound to a different folder", () =>
  Effect.gen(function* () {
    const { fs, projectRoot, worktreePath, baseDir } =
      yield* boundWorkspaceFixture("git-subdirectory-root");
    const elsewhere = `${worktreePath}/packages/other`;
    yield* fs.makeDirectory(elsewhere, { recursive: true });
    const harness = makeLocalCommandHarness({
      text: "Start",
      baseDir,
      projectRoot,
      worktreePath: elsewhere,
      branch: null,
      delegated: true,
      fileSystem: fs,
      failReadsAfterRunning: true,
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.projection().turnItems[0]).toMatchObject({
      type: "error",
      title: "Workspace invalid",
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

effectIt.effect.each([
  { kind: "git-subdirectory-root", folder: "apps/web" },
  { kind: "git-subdirectory", folder: null },
  { kind: "git", folder: null },
] as const)("names the project's folder from the checkout root: $kind", ({ kind, folder }) =>
  Effect.gen(function* () {
    const { fs, projectRoot, worktreePath, baseDir } = yield* boundWorkspaceFixture(kind);
    const harness = makeLocalCommandHarness({
      text: "Continue",
      deliverTurn: true,
      baseDir,
      projectRoot,
      worktreePath,
      branch: null,
      fileSystem: fs,
    });

    yield* harness.start;

    const text = harness.startTurn.mock.calls[0]![0].message.text;
    if (folder === null)
      expect(text).toBe(`${delegationStanceNote("auto")}\n\nUser message:\nContinue`);
    else expect(text).toContain(`\`${folder}\``);
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

effectIt.effect("injects Persistent only for an opted-in thread and skips slash commands", () =>
  Effect.gen(function* () {
    const ordinary = makeLocalCommandHarness({
      text: "Finish the refactor",
      deliverTurn: true,
    });
    const initial = ordinary.projection();
    ordinary.setProjection({ ...initial, thread: { ...initial.thread, persistent: true } });
    yield* ordinary.start;
    const ordinaryText = ordinary.startTurn.mock.calls[0]![0].message.text;
    expect(ordinaryText).toContain("Persistent mode is on");
    expect(ordinaryText).toContain("Production deploys or migrations");
    expect(ordinaryText).toContain("op decision");

    const slash = makeLocalCommandHarness({
      text: "/review",
      deliverTurn: true,
      claude: { usages: [] },
    });
    const before = slash.projection();
    slash.setProjection({ ...before, thread: { ...before.thread, persistent: true } });
    yield* slash.start;
    const delivered =
      slash.startTurn.mock.calls[0]?.[0]?.message?.text ??
      slash.startRootRun.mock.calls[0]?.[0]?.message?.text;
    expect(delivered).toBe("/review");
  }).pipe(Effect.scoped),
);

effectIt.effect(
  "forwards providerThread conversationCwd as initialNativeThreadCwd on resume and drops it when reopening fresh",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        claude: { usages: [] },
        nativeSession: true,
        deliverTurn: true,
        nativeResumeFails: true,
        agentMcpRegistration: "legacy",
        history: [],
      });
      const current = harness.projection();
      harness.setProjection({
        ...current,
        providerThreads: current.providerThreads.map((thread, index) =>
          index === 0
            ? {
                ...thread,
                nativeMetadata: {
                  ...thread.nativeMetadata,
                  conversationCwd: "/workspaces/pinned-a",
                },
              }
            : thread,
        ),
      });

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledTimes(2);
      expect(harness.open.mock.calls[0]![0]).toMatchObject({
        initialNativeThreadId: "existing-session",
        initialNativeThreadCwd: "/workspaces/pinned-a",
      });
      expect(harness.open.mock.calls[1]![0]).not.toHaveProperty("initialNativeThreadId");
      expect(harness.open.mock.calls[1]![0]).not.toHaveProperty("initialNativeThreadCwd");
    }),
);

effectIt.effect(
  "omits initialNativeThreadCwd when opening a broken native thread without initialNativeThreadId",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        claude: { usages: [] },
        nativeSession: true,
        deliverTurn: true,
      });
      const current = harness.projection();
      harness.setProjection({
        ...current,
        providerThreads: current.providerThreads.map((thread, index) =>
          index === 0
            ? {
                ...thread,
                status: "error",
                nativeMetadata: {
                  ...thread.nativeMetadata,
                  conversationCwd: "/workspaces/pinned-a",
                },
              }
            : thread,
        ),
      });

      yield* harness.start;

      expect(harness.open).toHaveBeenCalledTimes(1);
      expect(harness.open.mock.calls[0]![0]).not.toHaveProperty("initialNativeThreadId");
      expect(harness.open.mock.calls[0]![0]).not.toHaveProperty("initialNativeThreadCwd");
    }),
);

effectIt.effect(
  "passes ProviderRegistry's merged snapshots to rankedTextModels without scanning usage during Claude compaction",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00Z"));
      const summariserInstanceId = ProviderInstanceId.make("antigravity");
      const mergedAntigravity = {
        instanceId: summariserInstanceId,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking Level",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          },
        ],
      } as unknown as ServerProvider;
      const at = DateTime.makeUnsafe("2026-09-04T10:00:00.000Z");
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Earlier work"],
        nativeSession: true,
        history: [
          {
            id: TurnItemId.make("item-compaction-user"),
            threadId: ThreadId.make("thread-compaction"),
            runId: RunId.make("run-compaction-prev"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "user_message",
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            messageId: MessageId.make("message-compaction-user"),
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Earlier work",
            attachments: [],
          },
        ],
        claude: {
          usages: [
            {
              usedTokens: 150_000,
              updatedAt: "2026-09-04T10:00:00.000Z",
              promptCacheExpiresAt: "2026-09-04T11:00:00.000Z",
            },
          ],
        },
        fallbackSummariser: {
          instanceId: summariserInstanceId,
          model: "gemini-4-hydrogen",
          summary: "Compacted summary.",
        },
        registryProviders: [mergedAntigravity],
      });

      yield* harness.start;

      expect(harness.sawRegistryWithoutScan()).toBe(true);
      expect(harness.rankedTextModelProviders).toEqual([[mergedAntigravity]]);
    }),
);

describe("Claude compaction model", () => {
  effectIt.effect.each([
    {
      name: "cold, Haiku chosen: Haiku summarises while the run stays on the conversation's model",
      config: { compactModel: "claude-haiku-4-5" },
      expires: CACHE_EXPIRED,
      expected: "claude-haiku-4-5",
    },
    {
      name: "warm: the conversation's model summarises",
      config: { compactModel: "claude-haiku-4-5" },
      expires: CACHE_WARM,
      expected: undefined,
    },
    {
      name: "warm with the cold-only switch off: Haiku summarises",
      config: { compactModel: "claude-haiku-4-5", compactOnlyWhenCold: false },
      expires: CACHE_WARM,
      expected: "claude-haiku-4-5",
    },
    {
      name: "no model chosen: today's behaviour",
      config: {},
      expires: CACHE_EXPIRED,
      expected: undefined,
    },
    {
      name: "cache expiry unknown: the conversation's model summarises",
      config: { compactModel: "claude-haiku-4-5" },
      expires: undefined,
      expected: undefined,
    },
  ] as const)("$name", ({ config, expires, expected }) =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Hello"],
        failReadsAfterRunning: true,
        claude: claudeCompactSettings(config, expires),
      });

      yield* harness.start;

      const started = harness.startRootRun.mock.calls[0]?.[0];
      // Neither the run nor the thread ever takes the summarising model.
      expect(started?.run.modelSelection.model).toBe("claude-sonnet-5-5");
      expect(started?.compaction?.modelSelection?.model).toBe(expected);
      expect(harness.events.some((event) => event.type === "thread.model-selection-updated")).toBe(
        false,
      );
    }),
  );

  effectIt.effect("leaves a Haiku-sized window out when the thread is bigger than it", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const claude = claudeCompactSettings({ compactModel: "claude-haiku-4-5" }, CACHE_EXPIRED);
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Hello"],
        failReadsAfterRunning: true,
        claude: { ...claude, usages: [{ ...claude.usages[0]!, usedTokens: 300_000 }] },
      });

      yield* harness.start;

      const started = harness.startRootRun.mock.calls[0]?.[0];
      expect(started?.compaction).toEqual({ windowTooSmall: true });
    }),
  );

  effectIt.effect("treats a hand-typed /compact like any other", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "  /COMPACT ",
        previousMessages: ["Hello"],
        failReadsAfterRunning: true,
        claude: claudeCompactSettings({ compactModel: "claude-haiku-4-5" }, CACHE_EXPIRED),
      });

      yield* harness.start;

      expect(harness.startRootRun.mock.calls[0]?.[0].compaction?.modelSelection?.model).toBe(
        "claude-haiku-4-5",
      );
    }),
  );

  effectIt.effect("ignores the setting for an ordinary message", () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        previousMessages: ["Hello"],
        failReadsAfterRunning: true,
        claude: claudeCompactSettings({ compactModel: "claude-haiku-4-5" }, CACHE_EXPIRED),
      });

      yield* harness.start;

      expect(harness.startRootRun.mock.calls[0]?.[0].compaction).toBeUndefined();
    }),
  );
});

describe("Claude compaction on another account", () => {
  const SUMMARISER_INSTANCE = ProviderInstanceId.make("pi-personal");
  const historyItem = (
    id: string,
    runId: string,
    fields: Record<string, unknown>,
  ): OrchestrationV2TurnItem => {
    const at = DateTime.makeUnsafe("2026-09-04T11:00:00Z");
    return {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread-native-account-command"),
      runId: RunId.make(runId),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      ...fields,
    } as unknown as OrchestrationV2TurnItem;
  };
  // Earlier runs of the thread, as the projection store holds them, and this run's `/compact`.
  const threadHistory = [
    historyItem("earlier-request", "run-earlier-1", {
      type: "user_message",
      messageId: MessageId.make("message-earlier-request"),
      text: "Fix the login redirect",
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      attachments: [],
    }),
    historyItem("earlier-tool", "run-earlier-2", {
      type: "dynamic_tool",
      toolName: "mcp__t3-code__task_status",
      input: { taskId: "review-task-42" },
      output: "still running",
    }),
    historyItem("earlier-reply", "run-earlier-2", {
      type: "assistant_message",
      messageId: MessageId.make("message-earlier-reply"),
      text: "The redirect fix is waiting on review.",
      createdBy: "agent",
      creationSource: "provider",
    }),
    historyItem("compact-request", "run-native-account-command", {
      type: "user_message",
      messageId: MessageId.make("message-compact-request"),
      text: "/compact",
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      attachments: [],
    }),
  ];
  const otherAccountSettings = (
    config: {
      compactModel?: string;
      compactModelInstanceId?: string;
      compactOnlyWhenCold?: boolean;
    },
    expiresAtIso?: string,
  ) => claudeCompactSettings(config, expiresAtIso);

  effectIt.effect("the other account summarises and the conversation opens a fresh session", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        claude: otherAccountSettings(
          {
            compactModel: "deepseek-v4.1-flash",
            compactModelInstanceId: SUMMARISER_INSTANCE,
          },
          CACHE_EXPIRED,
        ),
        summariser: {
          instanceId: SUMMARISER_INSTANCE,
          model: "deepseek-v4.1-flash",
          summary: "The user is fixing the login redirect.",
        },
        history: threadHistory,
      });

      yield* harness.start;

      // The summariser reads every earlier run, tool calls included, but not the `/compact` itself.
      const transcript = harness.generateCompactionSummary.mock.calls[0]?.[0].transcript ?? "";
      expect(transcript).toContain("Fix the login redirect");
      expect(transcript).toContain("review-task-42");
      expect(transcript).toContain("The redirect fix is waiting on review.");
      expect(transcript).not.toContain("/compact");
      // The thread's own provider never sees this compaction: T3 wrote the summary.
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("completed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "compaction",
          status: "completed",
          model: "deepseek-v4.1-flash",
          summary: "The user is fixing the login redirect.",
          beforeTokenCount: 150_000,
        },
      ]);
      // The summary is the next session's whole conversation, and the old session is dropped.
      const [handoff] = harness.projection().contextHandoffs;
      expect(handoff).toMatchObject({
        strategy: "full_thread_summary",
        summaryText: "The user is fixing the login redirect.",
      });
      const thread = harness
        .projection()
        .providerThreads.find((candidate) => candidate.nativeThreadRef === null);
      expect(thread).toMatchObject({ nativeThreadRef: null, contextUsage: null });
      expect(thread?.handoffIds).toEqual([handoff?.id]);
    }),
  );

  effectIt.effect("fails the compaction, keeping the conversation's session, when it errors", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        claude: otherAccountSettings(
          {
            compactModel: "deepseek-v4.1-flash",
            compactModelInstanceId: SUMMARISER_INSTANCE,
          },
          CACHE_EXPIRED,
        ),
        summariser: {
          instanceId: SUMMARISER_INSTANCE,
          model: "deepseek-v4.1-flash",
          failure: new Error("the summariser is offline"),
        },
        history: threadHistory,
      });

      yield* harness.start;

      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", title: "Compacting context with deepseek-v4.1-flash failed" },
      ]);
      expect(harness.projection().contextHandoffs).toEqual([]);
      expect(harness.projection().providerThreads[0]?.nativeThreadRef).not.toBeNull();
    }),
  );

  effectIt.effect(
    "the chore worker's next model writes the summary when the chosen one fails",
    () =>
      Effect.gen(function* () {
        yield* setClaudeClock;
        const FALLBACK_INSTANCE = ProviderInstanceId.make("pi-spare");
        const harness = makeLocalCommandHarness({
          text: "/compact",
          previousMessages: ["Fix the login redirect"],
          nativeSession: true,
          history: threadHistory,
          claude: otherAccountSettings(
            {
              compactModel: "deepseek-v4.1-flash",
              compactModelInstanceId: SUMMARISER_INSTANCE,
            },
            CACHE_EXPIRED,
          ),
          summariser: {
            instanceId: SUMMARISER_INSTANCE,
            model: "deepseek-v4.1-flash",
            failure: new Error("out of allowance"),
          },
          fallbackSummariser: {
            instanceId: FALLBACK_INSTANCE,
            model: "gpt-5.5-mini",
            summary: "Fallback summary.",
          },
        });

        yield* harness.start;

        expect(harness.projection().runs.at(-1)?.status).toBe("completed");
        expect(harness.projection().turnItems).toMatchObject([
          { type: "compaction", model: "gpt-5.5-mini", summary: "Fallback summary." },
        ]);
      }),
  );

  effectIt.effect(
    "refuses when another turn replaced the session while the summary was written",
    () =>
      Effect.gen(function* () {
        yield* setClaudeClock;
        const harness = makeLocalCommandHarness({
          text: "/compact",
          previousMessages: ["Fix the login redirect"],
          nativeSession: true,
          sessionMovedDuringSummary: true,
          claude: otherAccountSettings(
            {
              compactModel: "deepseek-v4.1-flash",
              compactModelInstanceId: SUMMARISER_INSTANCE,
            },
            CACHE_EXPIRED,
          ),
          summariser: { instanceId: SUMMARISER_INSTANCE, model: "deepseek-v4.1-flash" },
          history: threadHistory,
        });

        yield* harness.start;

        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          { type: "error", failure: { class: "validation_error" } },
        ]);
        expect(harness.projection().contextHandoffs).toEqual([]);
      }),
  );

  effectIt.effect("keeps the session when the thread has nothing to summarise", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        claude: otherAccountSettings(
          {
            compactModel: "deepseek-v4.1-flash",
            compactModelInstanceId: SUMMARISER_INSTANCE,
          },
          CACHE_EXPIRED,
        ),
        summariser: { instanceId: SUMMARISER_INSTANCE, model: "deepseek-v4.1-flash" },
        history: threadHistory.filter((item) => item.runId === "run-native-account-command"),
      });

      yield* harness.start;

      expect(harness.generateCompactionSummary).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", title: "Compacting context with deepseek-v4.1-flash failed" },
      ]);
      expect(harness.projection().contextHandoffs).toEqual([]);
      expect(harness.projection().providerThreads[0]?.nativeThreadRef).not.toBeNull();
    }),
  );

  effectIt.effect("refuses while the thread's own work is still running", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        backgroundTasks: 1,
        claude: otherAccountSettings(
          {
            compactModel: "deepseek-v4.1-flash",
            compactModelInstanceId: SUMMARISER_INSTANCE,
          },
          CACHE_EXPIRED,
        ),
        summariser: { instanceId: SUMMARISER_INSTANCE, model: "deepseek-v4.1-flash" },
      });

      yield* harness.start;

      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", failure: { class: "validation_error" } },
      ]);
      expect(harness.projection().providerThreads[0]?.nativeThreadRef).not.toBeNull();
    }),
  );

  effectIt.effect(
    "with no model set, a cold compaction goes to the chore worker's first model",
    () =>
      Effect.gen(function* () {
        yield* setClaudeClock;
        const harness = makeLocalCommandHarness({
          text: "/compact",
          previousMessages: ["Fix the login redirect"],
          nativeSession: true,
          history: threadHistory,
          claude: otherAccountSettings({}, CACHE_EXPIRED),
          fallbackSummariser: {
            instanceId: ProviderInstanceId.make("pi-spare"),
            model: "gpt-5.5-mini",
            summary: "Chore worker summary.",
          },
        });

        yield* harness.start;

        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().turnItems).toMatchObject([
          { type: "compaction", model: "gpt-5.5-mini", summary: "Chore worker summary." },
        ]);
      }),
  );

  effectIt.effect("with no model set and no chore worker model, the conversation compacts", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        failReadsAfterRunning: true,
        claude: otherAccountSettings({}, CACHE_EXPIRED),
      });

      yield* harness.start;

      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun.mock.calls[0]?.[0].compaction).toBeUndefined();
    }),
  );

  effectIt.effect("the conversation's own account still compacts in place while warm", () =>
    Effect.gen(function* () {
      yield* setClaudeClock;
      const harness = makeLocalCommandHarness({
        text: "/compact",
        previousMessages: ["Fix the login redirect"],
        nativeSession: true,
        failReadsAfterRunning: true,
        claude: otherAccountSettings(
          {
            compactModel: "deepseek-v4.1-flash",
            compactModelInstanceId: SUMMARISER_INSTANCE,
          },
          CACHE_WARM,
        ),
        summariser: { instanceId: SUMMARISER_INSTANCE, model: "deepseek-v4.1-flash" },
      });

      yield* harness.start;

      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun.mock.calls[0]?.[0].compaction).toBeUndefined();
      expect(harness.projection().contextHandoffs).toEqual([]);
    }),
  );
});

describe("Claude resume without a transcript", () => {
  const earlierTurn = (text: string): OrchestrationV2TurnItem => {
    const now = DateTime.makeUnsafe("2026-09-04T11:00:00Z");
    return {
      id: TurnItemId.make("turn-item-earlier"),
      threadId: ThreadId.make("thread-native-account-command"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      messageId: MessageId.make("message-earlier"),
      text,
      createdBy: "user",
      creationSource: "server",
      type: "user_message",
      inputIntent: "turn_start",
      attachments: [],
    };
  };

  /** Starts the next turn of a Claude thread whose native session is `existing-session`. */
  const startClaudeContinuation = Effect.fn("test.startClaudeContinuation")(function* (
    prepareConfigDir: (
      configDir: string,
    ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-pruned-" });
    // The CLI behind whichever native session the turn opens: what it was sent, and its replies.
    const prompts: Array<string> = [];
    const replies = yield* Queue.unbounded<ClaudeAgentSdk.SDKMessage>();
    yield* prepareConfigDir(configDir);
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CLAUDE_SETTINGS,
      environment: { CLAUDE_CONFIG_DIR: configDir },
      attachmentsDir: configDir,
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed("replacement-session"),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(replies),
            offer: (message) =>
              Effect.sync(() => {
                prompts.push(JSON.stringify(message.message.content));
              }),
            setModel: () => Effect.void,
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.void,
            close: Queue.shutdown(replies),
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/tmp/native-account-command",
    });
    const resumeSession = yield* adapter.openSession({
      threadId: ThreadId.make("thread-native-account-command"),
      providerSessionId: ProviderSessionId.make("new-provider-session"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-5-5",
      },
      runtimePolicy,
    });
    const terminal = yield* resumeSession.events.pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
      Effect.forkScoped,
    );
    const harness = makeLocalCommandHarness({
      text: "Continue",
      claude: { usages: [] },
      nativeSession: true,
      deliverTurn: true,
      resumeSession,
      history: [earlierTurn("Remember the launch codename is Bluebird.")],
    });
    yield* harness.start;
    // The CLI answers the turn it was sent.
    const nativeSessionId =
      harness.startRootRun.mock.calls[0]?.[0].providerThread.nativeThreadRef?.nativeId;
    yield* Queue.offer(replies, {
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: false,
      num_turns: 1,
      result: "Bluebird.",
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: {},
      permission_denials: [],
      uuid: "00000000-0000-4000-8000-000000000308",
      session_id: nativeSessionId,
      terminal_reason: "completed",
    } as unknown as ClaudeAgentSdk.SDKMessage);
    return { harness, prompts, terminal: Option.getOrUndefined(yield* Fiber.join(terminal)) };
  });

  const writeTranscript = (configDir: string, sessionId: string) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectDir = path.join(configDir, "projects", "-tmp-native-account-command");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(projectDir, `${sessionId}.jsonl`),
        `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${sessionId}"}\n`,
      );
    });

  for (const [name, prepare] of [
    // Claude's cleanup removed this session's transcript; other sessions' remain.
    ["the transcript is gone", (dir: string) => writeTranscript(dir, "another-session")],
    ["the account has no projects folder", () => Effect.void],
  ] as const) {
    effectIt.effect(`starts a fresh session with the thread's history when ${name}`, () =>
      Effect.gen(function* () {
        const { harness, prompts, terminal } = yield* startClaudeContinuation(prepare);

        const transfer = harness.events.find((event) => event.type === "context-transfer.updated");
        expect(transfer?.payload).toMatchObject({
          type: "provider_handoff",
          status: "resolved_portable",
        });
        expect(String(transfer?.payload.id)).toContain("provider_resume_fallback");
        const handoff = harness.projection().contextHandoffs[0];
        expect(handoff).toMatchObject({
          strategy: "full_thread_summary",
          transferId: transfer?.payload.id,
        });
        expect(JSON.stringify(handoff)).toContain("Bluebird");
        expect(harness.startRootRun).toHaveBeenCalledTimes(1);
        const started = harness.startRootRun.mock.calls[0]![0];
        expect(started.providerThread.nativeThreadRef?.nativeId).toBe("replacement-session");
        // The replacement session's first prompt carries the earlier turn, and the turn completes.
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("Bluebird");
        expect(prompts[0]).toContain("Continue");
        expect(terminal).toMatchObject({ status: "completed", failure: null });
      }).pipe(Effect.scoped, Effect.provide(claudeResumeLayer)),
    );
  }

  effectIt.effect("resumes the native session with no handoff while its transcript remains", () =>
    Effect.gen(function* () {
      const { harness, prompts, terminal } = yield* startClaudeContinuation((dir) =>
        writeTranscript(dir, "existing-session"),
      );

      expect(harness.events.some((event) => event.type === "context-transfer.updated")).toBe(false);
      expect(harness.projection().contextHandoffs).toEqual([]);
      const started = harness.startRootRun.mock.calls[0]![0];
      expect(started.providerThread.nativeThreadRef?.nativeId).toBe("existing-session");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain("Bluebird");
      expect(terminal).toMatchObject({ status: "completed", failure: null });
    }).pipe(Effect.scoped, Effect.provide(claudeResumeLayer)),
  );
});

effectIt.effect.each([
  {
    name: "a linked item T3 has read",
    linked: true,
    forgeSummary: {
      kind: "spec",
      ref: "T3-712",
      title: "Role policy hides tools",
      status: "in_progress",
      holds: [],
      waits: [],
    },
    line: 'This thread is linked to Spec T3-712 "Role policy hides tools" (In progress).',
  },
  {
    name: "a linked item without a ref",
    linked: true,
    forgeSummary: { kind: "arc", title: "Roles", status: "open", holds: [], waits: [] },
    line: 'This thread is linked to Arc #1000712 "Roles" (Open).',
  },
  {
    name: "a linked item T3 holds no read of",
    linked: true,
    forgeSummary: null,
    line: "This thread is linked to Forge item #1000712.",
    warmed: [1_000_712],
  },
  {
    name: "a linked item without Forge links",
    linked: true,
    line: "This thread is linked to Forge item #1000712.",
  },
  { name: "no linked item", linked: false, forgeSummary: null, line: null },
] as const satisfies ReadonlyArray<{
  name: string;
  linked: boolean;
  forgeSummary?: ForgeWorkItemSummary | null;
  line: string | null;
  warmed?: ReadonlyArray<number>;
}>)("states the linked Forge item after the stance: $name", ({ linked, line, warmed, ...forge }) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", deliverTurn: true, ...forge });
    const initial = harness.projection();
    const workItem = {
      itemId: "item-712",
      number: 1_000_712,
      origin: "https://weave.example.test",
    };
    harness.setProjection({
      ...initial,
      thread: { ...initial.thread, ...(linked ? { workItem } : {}) },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe(
      [delegationStanceNote("auto"), line, "User message:\nContinue"]
        .filter((part) => part !== null)
        .join("\n\n"),
    );
    // Only a cold cache starts a background read, and its failure leaves the short form.
    expect(harness.warmedForgeItems).toEqual(warmed ?? []);
  }),
);

effectIt.effect("leaves the linked Forge item out of a native slash command", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/review the diff",
      deliverTurn: true,
      forgeSummary: null,
    });
    harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
    const initial = harness.projection();
    harness.setProjection({
      ...initial,
      thread: {
        ...initial.thread,
        workItem: { itemId: "item-712", number: 1_000_712, origin: "https://weave.example.test" },
      },
    });
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe("/review the diff");
  }),
);

effectIt.effect("tells a thread once that a role it saw unavailable is back", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Carry on",
      deliverTurn: true,
      recoveredRoles: ["scout", "browser"],
    });
    harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
    yield* harness.start;
    expect(harness.startTurn.mock.calls[0]?.[0].message.text).toContain(
      "Roles available again: browser, scout",
    );
    expect(harness.pendingRecovery.size).toBe(0);
  }),
);

effectIt.effect.each(["/review the diff", "/compact"])(
  "keeps the role-recovery note for %s",
  (text) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text,
        deliverTurn: true,
        recoveredRoles: ["scout"],
      });
      harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
      yield* harness.start;
      expect(harness.startTurn.mock.calls[0]?.[0].message.text ?? text).toBe(text);
      expect([...harness.pendingRecovery]).toEqual(["scout"]);
    }),
);

effectIt.effect("keeps the role-recovery note when the turn does not start", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Carry on",
      deliverTurn: true,
      recoveredRoles: ["scout"],
    });
    harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
    harness.startTurn.mockImplementationOnce(() => Effect.die("provider refused"));
    yield* Effect.exit(harness.start);
    expect([...harness.pendingRecovery]).toEqual(["scout"]);
  }),
);

effectIt.effect(
  "sends a continuation message instead of failing when native resume is unavailable",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue where you left off.",
        manualContinuation: true,
        nativeResumeUnsupported: true,
        sideChat: { contextRun: "delivered" },
      });
      yield* harness.start;
      expect(harness.settledRuns).toEqual([]);
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun.mock.calls[0]?.[0].resume).toBe(false);
      expect(harness.startTurn.mock.calls[0]?.[0].message.text).toBe(
        withInlineContext(delegationStanceNote("auto"), "Continue where you left off."),
      );
    }),
);

effectIt.effect.each(["failure", "preparation", "interruption", "stale"] as const)(
  "settles a post-transition startup %s without resending the prompt",
  (scenario) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        failReadsAfterRunning: true,
        failFramePreparation: scenario === "preparation",
      });
      harness.startRootRun.mockImplementation(() =>
        Effect.gen(function* () {
          if (scenario === "interruption") return yield* Effect.interrupt;
          if (scenario === "stale") {
            const projection = harness.projection();
            harness.setProjection({
              ...projection,
              runs: projection.runs.map((run) => ({ ...run, status: "interrupted" })),
            });
          }
          return yield* Effect.die(new Error("execution subscription unavailable"));
        }),
      );
      const result = yield* Effect.exit(harness.startWithRetry);
      if (scenario === "interruption") {
        expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
        expect(harness.projection().runs.at(-1)?.status).toBe("running");
        expect(harness.settledRuns).toEqual([]);
        return;
      }
      expect(Exit.isSuccess(result)).toBe(true);
      expect(harness.projection().runs.at(-1)?.status).toBe(
        scenario === "stale" ? "interrupted" : "failed",
      );
      expect(harness.settledRuns).toEqual(scenario === "stale" ? [] : ["failed"]);
      yield* harness.startWithRetry;
      expect(harness.startRootRun).toHaveBeenCalledTimes(scenario === "preparation" ? 0 : 1);
      if (scenario === "failure" || scenario === "preparation") {
        const projection = harness.projection();
        expect(projection.runs.at(-1)?.startedAt).not.toBeNull();
        expect(projection.attempts[0]?.status).toBe("failed");
        expect(projection.nodes[0]?.status).toBe("failed");
        expect(projection.turnItems).toMatchObject([{ type: "error", status: "failed" }]);
      }
    }),
);

effectIt.effect("fails a run whose workspace is gone without starting a provider", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath: "/tmp/released-slipjay-workspace",
      branch: null,
      fileSystem: FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Workspace missing",
        failure: {
          class: "validation_error",
          message: "The thread's workspace /tmp/released-slipjay-workspace no longer exists.",
        },
      },
    ]);
  }),
);

effectIt.effect.each(["legacy", "canonical"] as const)(
  "resume failure replaces a %s native session with canonical registration",
  (registration) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        claude: { usages: [] },
        nativeSession: true,
        deliverTurn: true,
        nativeResumeFails: true,
        agentMcpRegistration: registration,
        history: [],
      });
      yield* harness.start;
      expect(harness.open.mock.calls.map(([input]) => input.agentMcpRegistration)).toEqual(
        registration === "legacy" ? ["legacy", "canonical"] : ["canonical"],
      );
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun.mock.calls[0]![0].providerThread).toMatchObject({
        nativeThreadRef: { nativeId: "fresh-session" },
        nativeMetadata: { agentMcpRegistration: "canonical" },
      });
      if (registration === "legacy")
        expect(harness.open.mock.calls[1]![0]).not.toHaveProperty("initialNativeThreadId");
    }),
);

effectIt.effect("same-choice native resume opens once without creating a replacement", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      claude: { usages: [] },
      nativeSession: true,
      deliverTurn: true,
      agentMcpRegistration: "legacy",
    });
    yield* harness.start;
    expect(harness.open).toHaveBeenCalledTimes(1);
    expect(harness.open.mock.calls[0]![0].agentMcpRegistration).toBe("legacy");
    expect(harness.startRootRun.mock.calls[0]![0].providerThread.nativeThreadRef?.nativeId).toBe(
      "existing-session",
    );
  }),
);

effectIt.effect("a native fork resolves legacy source registration before runtime launch", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      claude: { usages: [] },
      deliverTurn: true,
    });
    const projection = harness.projection();
    const sourceThreadId = ThreadId.make("legacy-fork-source");
    const sourceRunId = RunId.make("legacy-source-run");
    const source = {
      ...projection.providerThreads[0]!,
      id: ProviderThreadId.make("legacy-source-provider"),
      appThreadId: sourceThreadId,
      nativeThreadRef: {
        driver: projection.providerThreads[0]!.driver,
        nativeId: "legacy-source",
        strength: "strong" as const,
      },
    };
    const target = projection.providerThreads[0]!;
    harness.setProjection({
      ...projection,
      providerThreads: [...projection.providerThreads, source],
      runs: [
        ...projection.runs,
        {
          ...projection.runs[0]!,
          id: sourceRunId,
          threadId: sourceThreadId,
          providerThreadId: source.id,
          status: "completed",
          completedAt: projection.updatedAt,
        },
      ],
      contextTransfers: [
        {
          id: ContextTransferId.make("legacy-fork"),
          type: "fork",
          sourceThreadId,
          targetThreadId: projection.thread.id,
          sourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
          basePoint: null,
          sourceProviderInstanceId: source.providerInstanceId,
          targetProviderInstanceId: target.providerInstanceId,
          targetRunId: projection.runs[0]!.id,
          status: "pending",
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: projection.updatedAt,
          updatedAt: projection.updatedAt,
          consumedAt: null,
        },
      ],
    });
    const open = harness.open.getMockImplementation()!;
    harness.open.mockImplementation((input) =>
      open(input).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          forkThread: () =>
            Effect.succeed({
              ...target,
              nativeThreadRef: {
                driver: target.driver,
                nativeId: "forked-native",
                strength: "strong" as const,
              },
              nativeMetadata: { agentMcpRegistration: input.agentMcpRegistration },
            }),
        })),
      ),
    );
    yield* harness.start;
    expect(harness.open.mock.calls[0]![0].agentMcpRegistration).toBe("legacy");
    expect(harness.open.mock.calls[0]![0]).not.toHaveProperty("initialNativeThreadId");
    expect(
      harness.startRootRun.mock.calls[0]![0].providerThread.nativeMetadata?.agentMcpRegistration,
    ).toBe("legacy");
  }),
);

effectIt.effect(
  "cancellation during canonical reopening keeps queued input and does not start the replacement",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        claude: { usages: [] },
        nativeSession: true,
        deliverTurn: true,
        nativeResumeFails: true,
        agentMcpRegistration: "legacy",
        history: [],
      });
      const projection = harness.projection();
      const queued = {
        ...projection.runs[0]!,
        id: RunId.make("queued-after-registration-transition"),
        status: "queued" as const,
      };
      const queuedMessage = {
        ...projection.messages[0]!,
        id: MessageId.make("queued-input-after-transition"),
        runId: queued.id,
        text: "Keep this queued input",
      };
      harness.setProjection({
        ...projection,
        runs: [...projection.runs, queued],
        messages: [...projection.messages, queuedMessage],
      });
      const open = harness.open.getMockImplementation()!;
      let opened = 0;
      harness.open.mockImplementation((input) =>
        open(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (++opened !== 2) return;
              const current = harness.projection();
              harness.setProjection({
                ...current,
                runs: current.runs.map((run) =>
                  run.id === projection.runs[0]!.id
                    ? { ...run, status: "interrupted", completedAt: projection.updatedAt }
                    : run,
                ),
              });
            }),
          ),
        ),
      );
      yield* harness.start;
      expect(harness.open).toHaveBeenCalledTimes(2);
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.find((run) => run.id === queued.id)).toEqual(queued);
      expect(
        harness.projection().messages.find((message) => message.id === queuedMessage.id),
      ).toEqual(queuedMessage);
    }),
);

effectIt.effect.each([true, false])(
  "samples video at turn start when ffmpeg availability is %s",
  (available) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      if (available && !(yield* VideoFrames.ffmpegAvailable)) {
        yield* Effect.logWarning("Skipping real turn video fixture: ffmpeg is absent from PATH");
        return;
      }
      const attachment: ChatAttachment = {
        type: "file",
        id: "thread-00000000-0000-4000-8000-000000000001-mp4",
        name: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 10,
      };
      if (available) {
        const generated = yield* runner.run({
          command: "ffmpeg",
          args: [
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=32x32:r=25:d=1",
            "-c:v",
            "mpeg4",
            "-y",
            path.join(config.attachmentsDir, `${attachment.id}.mp4`),
          ],
        });
        expect(generated.code).toBe(0);
      }
      const worktree = yield* fs.makeTempDirectoryScoped();
      const harness = makeLocalCommandHarness({
        text: "Describe this video",
        worktreePath: worktree,
        fileSystem: fs,
        attachments: [attachment],
        attachmentsDir: config.attachmentsDir,
        failReadsAfterRunning: true,
        ...(available ? {} : { processEnvironment: { PATH: "" } }),
      });
      yield* harness.start;
      const message = harness.startRootRun.mock.calls[0]?.[0].message;
      expect(message?.attachments).toEqual([attachment]);
      if (available) expect(message?.videoFrames).toHaveLength(12);
      else expect(message).not.toHaveProperty("videoFrames");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "turn-video-test-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

for (const kind of ["ordinary", "wake", "compact", "goal"] as const) {
  effectIt.effect(
    `Arc context and its deadline reach the provider message when applicable: ${kind}`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({
          text:
            kind === "compact" ? "/compact" : kind === "goal" ? "/goal Finish the Arc" : "Continue",
          deliverTurn: true,
          previousMessages: ["Earlier work"],
          ...(kind === "compact" ? { nativeSession: true } : {}),
        });
        const projection = harness.projection();
        const messageId =
          kind === "wake"
            ? MessageId.make("message:arc-run-wake:continue:earlier-run")
            : projection.runs.at(-1)!.userMessageId;
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            arcRun: {
              arc: { number: 12, ref: "T3-ARC-12" },
              plan: [102, 101],
              current: 102,
              state: "active",
              startedAt: "2026-09-04T10:00:00.000Z",
              progressAt: "2026-09-04T10:00:00.000Z",
              ceilingSince: "2026-09-04T10:00:00.000Z",
              deadlineAt: "2099-09-04T10:00:00.000Z",
              checkpoint: { phase: "Implementing", at: "2026-09-04T10:00:00.000Z" },
            },
          },
          messages: projection.messages.map((message) =>
            message.id === projection.runs.at(-1)!.userMessageId
              ? { ...message, id: messageId }
              : message,
          ),
          runs: projection.runs.map((run) =>
            run.id === projection.runs.at(-1)!.id ? { ...run, userMessageId: messageId } : run,
          ),
        });
        harness.tryHandlePromptCommand.mockReturnValue(Effect.succeed(false));
        yield* harness.start;
        expect(harness.startTurn).toHaveBeenCalledOnce();
        const text = harness.startTurn.mock.calls[0]![0].message.text;
        if (kind === "ordinary" || kind === "wake") {
          expect(text).toContain("Run deadline: 4 Sept 2099");
          expect(text).toContain("Time remaining:");
        } else {
          expect(text).not.toContain("Run deadline:");
        }
        if (kind === "ordinary") {
          expect(text).toContain("Arc lead for T3-ARC-12");
          expect(text).toContain("#102 → #101");
          expect(text).toContain("current Spec: #102");
          expect(text).toContain("last checkpoint: Implementing");
        } else {
          expect(text).not.toContain("Arc lead for T3-ARC-12");
          expect(text).not.toContain("Your plan, in order");
        }
      }),
  );
}
