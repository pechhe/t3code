// Fork cases for ClaudeAdapterV2 live here; upstream's own cases stay in ClaudeAdapterV2.test.ts.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { beforeEach, vi } from "vite-plus/test";
import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CLAUDE_COMPACT_RESERVE,
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as AgentMcpServers from "@t3tools/provider-core/server/AgentMcpServers";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as SlipJayGuard from "../../project/SlipJayGuard.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import { PROVIDER_TEXT_FLUSH_INTERVAL_MS } from "./ProviderTextDeltaCoalescer.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeSdk>()),
  resolveSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ClaudeSdk.resolveSettings).mockReset().mockResolvedValue({
    effective: {},
    provenance: {},
    sources: [],
  });
});

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const AUTO_COMPACT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  autoCompactWindow: "300000",
});

const CLAUDE_TEST_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;

const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["attachments"];
  readonly videoFrames?: ProviderAdapter.ProviderAdapterV2TurnMessage["videoFrames"];
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["createdBy"];
  readonly messageCreationSource?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly compaction?: ProviderAdapter.ProviderAdapterV2TurnInput["compaction"];
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
      videoFrames: input.videoFrames,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    ...(input.compaction === undefined ? {} : { compaction: input.compaction }),
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

describe("ClaudeAdapterV2 runtime query policy", () => {
  it("lets a managed web-research agent search and fetch without approval", () => {
    const queryPolicy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        managedAgent: true,
        webResearch: true,
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      }),
    );

    assert.deepEqual(queryPolicy, {
      permissionMode: "dontAsk",
      tools: [
        ...ClaudeAdapterV2.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        "WebSearch",
        "WebFetch",
        "ToolSearch",
      ],
      allowedTools: ["WebSearch", "WebFetch"],
      installPermissionCallback: false,
    });
  });
});

describe("ClaudeAdapterV2 MCP query overrides", () => {
  const mcpSessionFor = (
    threadId: ThreadId,
    authorizationHeader = "Bearer secret-claude-token",
  ): McpProviderSession.McpProviderSessionConfig => ({
    environmentId: EnvironmentId.make(`environment-${threadId}`),
    threadId,
    providerSessionId: `mcp-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader,
    browserToolsAvailable: true,
  });

  it("attaches a managed task's own T3 endpoint, whichever class it is", () => {
    const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession: {
        ...mcpSessionFor(ThreadId.make("thread-claude-mcp-managed")),
        endpoint: "http://127.0.0.1:43123/mcp/reader",
        delegated: true,
        listsPreview: false,
      },
      readOnlySandbox: true,
      managedAgent: true,
      allowedTools: ["Read"],
    });

    assert.deepEqual(overrides.allowedTools, ["Read", ClaudeAdapterV2.CLAUDE_T3_MCP_TOOL_WILDCARD]);
    assert.equal(
      overrides.mcpServers?.["t3-code"]?.type === "http"
        ? overrides.mcpServers["t3-code"].url
        : undefined,
      "http://127.0.0.1:43123/mcp/reader",
    );
  });

  it("keeps a delegated browser child's preview endpoint", () => {
    for (const session of [
      { endpoint: "http://127.0.0.1:43123/mcp/child-preview" },
      { endpoint: "http://127.0.0.1:43123/mcp/child-preview", listsDevice: true },
    ]) {
      const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
        mcpSession: {
          ...mcpSessionFor(ThreadId.make("thread-claude-mcp-preview-child")),
          delegated: true,
          listsPreview: true,
          ...session,
        },
        readOnlySandbox: true,
        managedAgent: true,
        allowedTools: ["Read"],
      });

      // Its credential reaches one child endpoint, whose own registry decides the tools, so the
      // wildcard pre-approves that endpoint and nothing else.
      assert.deepEqual(overrides.allowedTools, ["Read", "mcp__t3-code__*"]);
      assert.deepEqual(overrides.mcpServers, {
        "t3-code": {
          type: "http",
          url: session.endpoint,
          headers: { Authorization: "Bearer secret-claude-token" },
          timeout: ClaudeAdapterV2.CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
        },
      });
    }
  });

  it("gives a managed browser task only its endpoint's tools, never the wildcard", () => {
    const overrides = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession: {
        ...mcpSessionFor(ThreadId.make("thread-claude-mcp-managed-browser")),
        endpoint: "http://127.0.0.1:43123/mcp/browser",
        managedBrowser: true,
      },
      readOnlySandbox: true,
      managedAgent: true,
      allowedTools: ["Read"],
    });

    assert.deepEqual(overrides.allowedTools, [
      "Read",
      ...ClaudeAdapterV2.CLAUDE_MANAGED_BROWSER_MCP_ALLOWED_TOOLS,
    ]);
    assert.notInclude(overrides.allowedTools ?? [], ClaudeAdapterV2.CLAUDE_T3_MCP_TOOL_WILDCARD);
    assert.notInclude(overrides.allowedTools ?? [], "mcp__t3-code__preview_evaluate");
    assert.deepEqual(Object.keys(overrides.mcpServers ?? {}), ["t3-code"]);
  });

  it("adds the bounded tools to a managed browser task granted them", () => {
    // A UI worker keeps its browser's tools and adds the bounded task.
    const uiWorker = ClaudeAdapterV2.claudeMcpQueryOverrides({
      mcpSession: {
        ...mcpSessionFor(ThreadId.make("thread-claude-mcp-bounded-ui")),
        endpoint: "http://127.0.0.1:43123/mcp/browser",
        managedBrowser: true,
        boundedBrowser: true,
      },
      readOnlySandbox: false,
      managedAgent: true,
    });
    assert.deepEqual(uiWorker.allowedTools, [
      ...ClaudeAdapterV2.CLAUDE_MANAGED_BROWSER_MCP_ALLOWED_TOOLS,
      "mcp__t3-code__browser_task",
    ]);
  });
});

describe("ClaudeAdapterV2 native protocol logging", () => {
  it("gives admitted trusted writers native edit and shell tools but no native delegation or inherited configuration", () => {
    const policy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/managed-workspace",
      managedAgent: true,
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    const options = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "trusted-session",
      resume: true,
      cwd: "/managed-workspace",
      managedAgent: true,
      ...policy,
      settings: {
        ...DEFAULT_CLAUDE_SETTINGS,
        launchArgs:
          "--permission-mode plan --mcp-config /inherited/config --settings /inherited/settings",
      },
      mcpServers: {},
      sdkSettings: {
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "unsafe" }] }] },
      } as never,
    });
    // A managed writer keeps the coding set; T3's own tools reach it through ToolSearch.
    assert.deepEqual(options.tools, [
      "Read",
      "Glob",
      "Grep",
      "Write",
      "Edit",
      "Bash",
      "ToolSearch",
    ]);
    assert.notProperty(options, "disallowedTools");
    assert.notProperty(options.settings, "hooks");
    assert.equal(options.permissionMode, "bypassPermissions");
    assert.isTrue(options.allowDangerouslySkipPermissions);
    assert.equal(options.resume, "trusted-session");
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.plugins, []);
    assert.deepEqual(options.skills, []);
    assert.deepEqual(options.mcpServers, {});
    assert.isTrue(options.strictMcpConfig);
    assert.include(options.settings, { disableAllHooks: true });
    assert.isUndefined(options.extraArgs?.settings);
    assert.isUndefined(options.extraArgs?.["mcp-config"]);
  });

  it("refuses managed workspace-write and mismatched trusted modes before an SDK process opens", () => {
    for (const [runtimeMode, sandboxPolicy] of [
      [
        "full-access",
        { type: "workspaceWrite", writableRoots: ["/managed-workspace"], networkAccess: false },
      ],
      ["auto", { type: "dangerFullAccess" }],
      ["full-access", { type: "externalSandbox" }],
    ] as const) {
      assert.throws(
        () =>
          ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy({
            runtimeMode,
            interactionMode: "default",
            cwd: "/managed-workspace",
            managedAgent: true,
            approvalPolicy: "never",
            sandboxPolicy,
          }),
        /Managed Claude requires/,
      );
    }
  });

  it("keeps managed readonly SDK options isolated from conflicting launch permissions", () => {
    const policy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/managed-workspace",
      managedAgent: true,
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    const options = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "managed-claude-native",
      resume: false,
      cwd: "/managed-workspace",
      managedAgent: true,
      settings: {
        ...DEFAULT_CLAUDE_SETTINGS,
        launchArgs:
          "--permission-mode bypassPermissions --dangerously-skip-permissions --mcp-config /unsafe/config.json",
      },
      ...policy,
      mcpServers: {},
    });
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.skills, []);
    assert.deepEqual(options.plugins, []);
    assert.isTrue(options.strictMcpConfig);
    assert.equal(options.permissionMode, "dontAsk");
    assert.isUndefined(options.allowDangerouslySkipPermissions);
    assert.deepEqual(options.tools, ["Read", "Glob", "Grep", "ToolSearch"]);
    assert.deepEqual(options.mcpServers, {});
    assert.isUndefined(options.extraArgs?.["permission-mode"]);
    assert.isUndefined(options.extraArgs?.["dangerously-skip-permissions"]);
    assert.isUndefined(options.extraArgs?.["mcp-config"]);
  });
});

describe("ClaudeAdapterV2 background wake turns", () => {
  const WAKE_NATIVE_SESSION = "native-thread-claude-wake";
  const WAKE_TASK_ID = "bdqirlcyw";
  const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
  const WAKE_TASK_DESCRIPTION = "Background sleep test";
  const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';
  const WAKE_ASSISTANT_TEXT = "WAKE_DONE";
  const WAKE_RESULT_TEXT = "WAKE_DONE";

  function claudeSdkFrame(frame: unknown): SDKMessage {
    if (
      typeof frame !== "object" ||
      frame === null ||
      typeof Reflect.get(frame, "type") !== "string"
    ) {
      throw new Error("Frame is not a Claude Agent SDK message.");
    }
    return frame as SDKMessage;
  }

  const makeResultFrame = (input: {
    readonly uuid: string;
    readonly result: string;
    readonly numTurns?: number;
    readonly origin?: { readonly kind: "task-notification" };
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    // null omits the field, as the CLI does on a zero-turn result.
    readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
    readonly usage?: {
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly cache_creation_input_tokens: number;
      readonly cache_read_input_tokens: number;
    };
    readonly modelUsage?: SDKResultMessage["modelUsage"];
  }) =>
    claudeSdkFrame({
      type: "result",
      subtype: input.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: input.isError ?? false,
      num_turns: input.numTurns ?? 1,
      result: input.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: input.usage ?? {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: input.modelUsage ?? {},
      permission_denials: [],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.errors === undefined ? {} : { errors: input.errors }),
      ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
      ...(input.terminalReason === null
        ? {}
        : { terminal_reason: input.terminalReason ?? "completed" }),
    });

  const wakeTurnInit = claudeSdkFrame({
    type: "system",
    subtype: "init",
    uuid: "00000000-0000-4000-8000-000000000110",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    description: WAKE_TASK_DESCRIPTION,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: WAKE_NATIVE_SESSION,
  });
  const makeAssistantTextFrame = (input: {
    readonly uuid: string;
    readonly text: string;
    readonly model?: string;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: input.model ?? "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: null,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const turnOneResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000102",
    result: "Kicked off the build in the background.",
  });
  const wakeNotification = claudeSdkFrame({
    type: "system",
    subtype: "task_notification",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    status: "completed",
    output_file: `/tmp/claude-replay/tasks/${WAKE_TASK_ID}.output`,
    summary: WAKE_SUMMARY,
    uuid: "00000000-0000-4000-8000-000000000103",
    session_id: WAKE_NATIVE_SESSION,
  });
  const wakeAssistant = makeAssistantTextFrame({
    uuid: "00000000-0000-4000-8000-000000000107",
    text: WAKE_ASSISTANT_TEXT,
  });
  const wakeResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000104",
    result: WAKE_RESULT_TEXT,
    origin: { kind: "task-notification" },
  });

  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });

  const makeWakeHarnessWithOptions = (options?: {
    readonly retainedTranscript?: boolean;
    readonly close?: (sdkMessages: Queue.Queue<SDKMessage>) => Effect.Effect<void>;
    readonly interrupt?: Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly setPermissionMode?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["setPermissionMode"];
    readonly setModel?: (
      model: string,
      offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly renameSession?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["renameSession"];
    readonly applyFlagSettings?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["applyFlagSettings"];
    readonly stopTask?: (
      taskId: string,
    ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly backgroundTasks?: (
      toolUseId: string,
    ) => Effect.Effect<boolean, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
    readonly mcp?: Pick<
      ClaudeAdapterV2.ClaudeAgentSdkQuerySession,
      "mcpServerStatus" | "readMcpResource" | "callMcpTool"
    > &
      Partial<Pick<ClaudeAdapterV2.ClaudeAgentSdkQuerySession, "listPermissionRules">>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
    readonly subagentLaunchToolUseId?: string;
    readonly subagentModel?: string;
    readonly nativeSessionId?: string;
    readonly settings?: ClaudeSettings;
    readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
    readonly freshQueueOnReopen?: boolean;
    readonly forkSession?: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["forkSession"];
    readonly allocateSessionId?: Effect.Effect<string>;
    readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
    readonly promptSuggestions?: boolean;
    readonly routeModelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["routeModelCatalog"];
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-claude-v2-wake-",
      });
      const claudeHome = `${attachmentsDir}/claude`;
      if (options?.retainedTranscript) {
        yield* fileSystem.makeDirectory(`${claudeHome}/projects/wake`, { recursive: true });
        for (const nativeId of [
          options?.nativeSessionId ?? WAKE_NATIVE_SESSION,
          "forked-native-session",
        ])
          yield* fileSystem.writeFileString(
            `${claudeHome}/projects/wake/${nativeId}.jsonl`,
            '{"type":"user","message":{"content":"Previous turn"}}\n',
          );
      }
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const processQueues: Array<Queue.Queue<SDKMessage>> = [];
      const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
      const offerAndWait = Effect.fnUntraced(function* (
        message: SDKMessage,
        offered?: Deferred.Deferred<void>,
      ) {
        const processed = yield* Deferred.make<void>();
        processedMessages.set(message, processed);
        yield* Queue.offer(processQueues.at(-1) ?? sdkMessages, message);
        if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
        yield* Deferred.await(processed);
      });
      const changes = yield* makeChangeSignal;
      const offeredMessages: Array<SDKUserMessage> = [];
      const permissionModeChanges: Array<string> = [];
      const renameCalls: Array<string> = [];
      const liveSelectionChanges: Array<unknown> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationReceipts =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
        >();
      const subagentReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }>
        >();
      const systemNoticeReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>
        >();
      const runtimeRequestReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "runtime_request.updated" }>
        >();
      const planReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "plan.updated" }>
        >();
      const providerThreadReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "provider_thread.updated" }>
        >();
      let openedOptions: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
        ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
        environment: {
          ...options?.environment,
          ...(options?.retainedTranscript ? { CLAUDE_CONFIG_DIR: claudeHome } : {}),
        },
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
        ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(
              Effect.andThen(Queue.offer(continuationReceipts, request)),
              Effect.andThen(changes.notify),
            ),
        },
        queryRunner: {
          allocateSessionId:
            options?.allocateSessionId ??
            Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
          open: (input) =>
            Effect.gen(function* () {
              openedOptions = input.options;
              const processMessages =
                options?.freshQueueOnReopen === true && processQueues.length > 0
                  ? yield* Queue.unbounded<SDKMessage>()
                  : sdkMessages;
              const messages = Stream.fromQueue(processMessages).pipe(
                Stream.flatMap((message) =>
                  Stream.make(message).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.suspend(() => {
                          const processed = processedMessages.get(message);
                          return processed === undefined
                            ? Effect.void
                            : Deferred.succeed(processed, undefined);
                        }),
                      ).pipe(Stream.drain),
                    ),
                  ),
                ),
              );
              if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
                processQueues.push(processMessages);
                return {
                  messages,
                  offer: (message: SDKUserMessage) =>
                    Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(Effect.andThen(changes.notify)),
                  setModel: () => Effect.void,
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: (mode) =>
                    Effect.sync(() => {
                      permissionModeChanges.push(mode);
                    }).pipe(
                      Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void),
                    ),
                  renameSession: (title) =>
                    Effect.sync(() => {
                      renameCalls.push(title);
                    }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                  backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: options?.stopTask ?? (() => Effect.void),
                  interrupt: Effect.void,
                  close: Queue.shutdown(processMessages),
                };
              }
              processQueues.push(sdkMessages);
              return {
                messages,
                offer: (message) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(
                    Effect.andThen(changes.notify),
                    Effect.andThen(options?.offer?.(message) ?? Effect.void),
                  ),
                setModel: (model) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push({ model });
                  }).pipe(
                    Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                  ),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                applyFlagSettings: (settings) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push(settings);
                  }).pipe(
                    Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                  ),
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.void)),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                readMcpResource:
                  options?.mcp?.readMcpResource ??
                  (() => Effect.die("unexpected MCP resource read")),
                callMcpTool:
                  options?.mcp?.callMcpTool ?? (() => Effect.die("unexpected MCP tool call")),
                listPermissionRules: options?.mcp?.listPermissionRules ?? Effect.succeed([]),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: options?.interrupt ?? Effect.void,
                close: options?.close?.(sdkMessages) ?? Effect.void,
              };
            }),
          forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
          subagentLaunchToolUseId: () => Effect.succeed(options?.subagentLaunchToolUseId ?? null),
          subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-wake");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-wake"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const assistantItemReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
        >();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
              yield* Queue.offer(assistantItemReceipts, event.turnItem);
            }
            if (event.type === "subagent.updated") {
              yield* Queue.offer(subagentReceipts, event);
            }
            if (event.type === "turn.terminal") {
              yield* Queue.offer(terminalReceipts, event);
            }
            if (event.type === "runtime_request.updated") {
              yield* Queue.offer(runtimeRequestReceipts, event);
            }
            if (event.type === "plan.updated") {
              yield* Queue.offer(planReceipts, event);
            }
            if (event.type === "provider_thread.updated") {
              yield* Queue.offer(providerThreadReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
              yield* Queue.offer(systemNoticeReceipts, event);
            }
            yield* changes.notify;
          }),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      return {
        adapter,
        attachmentsDir,
        runtime,
        providerThread,
        threadId,
        sdkMessages,
        processQueues,
        offerAndWait,
        offeredMessages,
        promptUuid: (index: number) => {
          const uuid = offeredMessages[index]?.uuid;
          if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
          return uuid;
        },
        permissionModeChanges,
        renameCalls,
        liveSelectionChanges,
        continuationRequests,
        continuationReceipts,
        events,
        assistantItemReceipts,
        terminalReceipts,
        subagentReceipts,
        systemNoticeReceipts,
        runtimeRequestReceipts,
        planReceipts,
        providerThreadReceipts,
        getOpenedOptions: () => openedOptions,
        terminalEvents,
        hasPendingBackgroundWork,
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
        awaitContinuation: (count: number) =>
          changes.until(() => continuationRequests.length >= count),
      };
    });
  const makeWakeHarness = makeWakeHarnessWithOptions();

  const usageSnapshotFrame = (id: string, uuid: string, usage: unknown) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Working." }],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
      parent_tool_use_id: null,
      uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const zeroUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  const providerThreadRosterEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "provider_thread.updated" }
      > => event.type === "provider_thread.updated",
    );

  const publishedTaskIds = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
    (providerThreadRosterEvents(events).at(-1)?.providerThread.pendingBackgroundTasks ?? []).map(
      (task) => task.taskId,
    );

  describe("compaction on another model", () => {
    const CONVERSATION = {
      instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
      model: "claude-sonnet-5-5",
    } satisfies ModelSelection;
    const CHEAP = {
      instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
      model: "claude-haiku-4-5",
    } satisfies ModelSelection;
    const COMPACT_AT = 300_000;
    const compactionItems = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "compaction"
          ? [event.turnItem]
          : [],
      );
    const startCompaction = (
      harness: Effect.Success<typeof makeWakeHarness>,
      ordinal: number,
      compaction: ProviderAdapter.ProviderAdapterV2TurnInput["compaction"],
      text = "/compact",
    ) =>
      harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: DateTime.makeUnsafe(0),
          attemptId: RunAttemptId.make(`attempt-cheap-compaction-${ordinal}`),
          text,
          attachments: [],
          providerTurnOrdinal: ordinal,
          modelSelection: CONVERSATION,
          ...(compaction === undefined ? {} : { compaction }),
          runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, compactAt: COMPACT_AT },
        }),
      );
    const finishCompaction = Effect.fnUntraced(function* (
      harness: Effect.Success<typeof makeWakeHarness>,
      ordinal: number,
      outcome: "success" | "failed" = "success",
    ) {
      yield* harness.offerAndWait(claudeSdkFrame(wakeTurnInit));
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: `00000000-0000-4000-8000-0000000c0${ordinal}01`,
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.offerAndWait(
        outcome === "success"
          ? claudeSdkFrame({
              type: "system",
              subtype: "compact_boundary",
              compact_metadata: { trigger: "manual", pre_tokens: 251_000, post_tokens: 12_000 },
              uuid: `00000000-0000-4000-8000-0000000c0${ordinal}02`,
              session_id: WAKE_NATIVE_SESSION,
            })
          : claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: null,
              compact_result: "failed",
              compact_error: "Not enough messages to compact.",
              uuid: `00000000-0000-4000-8000-0000000c0${ordinal}02`,
              session_id: WAKE_NATIVE_SESSION,
            }),
      );
      yield* Queue.offer(
        harness.processQueues.at(-1)!,
        claudeSdkFrame({
          ...makeResultFrame({
            uuid: `00000000-0000-4000-8000-0000000c0${ordinal}03`,
            result: "",
            numTurns: 0,
            terminalReason: null,
          }),
          local_command: "compact",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
    });
    const provide = Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      ),
    );

    it.effect(
      "summarises on the chosen model while the thread's window, compact point and usage stay the conversation's",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          yield* startCompaction(harness, 1, { modelSelection: CHEAP });
          const opened = harness.getOpenedOptions();
          assert.equal(opened?.model, "claude-haiku-4-5");
          // The conversation's 1M window bounds the point; Haiku's 200k window would clamp it.
          assert.equal(
            (opened?.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow,
            COMPACT_AT + CLAUDE_COMPACT_RESERVE,
          );
          yield* finishCompaction(harness, 1);

          const [, settled] = compactionItems(harness.events);
          assert.equal(settled?.status, "completed");
          assert.equal(settled?.model, "claude-haiku-4-5");
          assert.equal(settled?.beforeTokenCount, 251_000);
          assert.equal(settled?.afterTokenCount, 12_000);
          const usages = harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
              ? [event.providerTurn.tokenUsage]
              : [],
          );
          assert.isNotEmpty(usages);
          for (const usage of usages) {
            assert.equal(usage.maxTokens, 1_000_000);
            assert.equal(usage.autoCompactThreshold, COMPACT_AT);
            assert.equal(usage.compactedWith, "claude-haiku-4-5");
          }
        }).pipe(Effect.scoped, provide),
    );

    it.effect("names the chosen model on a compaction that fails after it starts", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* startCompaction(harness, 1, { modelSelection: CHEAP });
        yield* finishCompaction(harness, 1, "failed");
        const items = compactionItems(harness.events);
        assert.deepEqual(
          items.map((item) => [item.status, item.model]),
          [
            ["running", "claude-haiku-4-5"],
            ["failed", "claude-haiku-4-5"],
          ],
        );
        // The failure never retries on the conversation's model.
        assert.lengthOf(harness.processQueues, 1);
        assert.equal(harness.getOpenedOptions()?.model, "claude-haiku-4-5");
      }).pipe(Effect.scoped, provide),
    );

    it.effect(
      "summarises on the conversation's model and says so when the window is too small",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          yield* startCompaction(harness, 1, { windowTooSmall: true });
          assert.equal(harness.getOpenedOptions()?.model, "claude-sonnet-5-5");
          yield* finishCompaction(harness, 1);
          const [, settled] = compactionItems(harness.events);
          assert.equal(settled?.windowTooSmall, true);
          assert.isUndefined(settled?.model);
        }).pipe(Effect.scoped, provide),
    );

    it.effect("opens for the conversation's model as always when nothing is chosen", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* startCompaction(harness, 1, undefined);
        assert.equal(harness.getOpenedOptions()?.model, "claude-sonnet-5-5");
        yield* finishCompaction(harness, 1);
        const [, settled] = compactionItems(harness.events);
        assert.isUndefined(settled?.model);
        assert.isUndefined(settled?.windowTooSmall);
        for (const event of harness.events) {
          if (event.type === "provider_turn.updated") {
            assert.isUndefined(event.providerTurn.tokenUsage?.compactedWith);
          }
        }
      }).pipe(Effect.scoped, provide),
    );

    const finishNormalTurn = Effect.fnUntraced(function* (
      harness: Effect.Success<typeof makeWakeHarness>,
      ordinal: number,
    ) {
      yield* harness.offerAndWait(claudeSdkFrame(wakeTurnInit));
      yield* Queue.offer(
        harness.processQueues.at(-1)!,
        makeResultFrame({
          uuid: `00000000-0000-4000-8000-0000000c0${ordinal}99`,
          result: "Done.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
    });
    const modelChanges = (harness: Effect.Success<typeof makeWakeHarness>) =>
      harness.liveSelectionChanges.flatMap((change) =>
        typeof change === "object" && change !== null && "model" in change ? [change.model] : [],
      );

    it.effect("switches the live session to the chosen model and back for the next turn", () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const OPUS = { ...CONVERSATION, model: "claude-opus-5-5" };
        yield* startCompaction(harness, 1, undefined, "Continue.");
        yield* finishNormalTurn(harness, 1);
        yield* startCompaction(harness, 2, { modelSelection: OPUS });
        yield* finishCompaction(harness, 2);
        yield* startCompaction(harness, 3, undefined, "Next message.");
        assert.deepEqual(modelChanges(harness), ["claude-opus-5-5", "claude-sonnet-5-5"]);
        assert.lengthOf(harness.processQueues, 1);
      }).pipe(Effect.scoped, provide),
    );

    it.effect(
      "leaves the thread on the conversation's model when a compaction on the chosen model is interrupted",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarnessWithOptions({
            close: (sdkMessages) => Queue.shutdown(sdkMessages),
            freshQueueOnReopen: true,
          });
          const OPUS = { ...CONVERSATION, model: "claude-opus-5-5" };
          yield* startCompaction(harness, 1, undefined, "Continue.");
          yield* finishNormalTurn(harness, 1);
          yield* startCompaction(harness, 2, { modelSelection: OPUS });
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: "compacting",
              uuid: "00000000-0000-4000-8000-0000000c0201",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
              nativeTurnId: "turn:attempt-cheap-compaction-2",
            }),
          });
          assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
          assert.deepEqual(
            compactionItems(harness.events).map((item) => [item.status, item.model]),
            [
              ["running", "claude-opus-5-5"],
              ["interrupted", "claude-opus-5-5"],
            ],
          );

          // The next turn goes back to the conversation's model, never the interrupted one.
          yield* startCompaction(harness, 3, undefined, "Next message.");
          assert.equal(harness.getOpenedOptions()?.model, "claude-sonnet-5-5");
        }).pipe(Effect.scoped, provide),
    );

    it.effect(
      "reopens the session for a chosen model that cannot be applied live, keeping the conversation's compact window",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarnessWithOptions({ freshQueueOnReopen: true });
          const openedWindow = () =>
            (harness.getOpenedOptions()?.settings as { autoCompactWindow?: number } | undefined)
              ?.autoCompactWindow;
          yield* startCompaction(harness, 1, undefined, "Continue.");
          yield* finishNormalTurn(harness, 1);
          assert.lengthOf(harness.processQueues, 1);

          yield* startCompaction(harness, 2, { modelSelection: CHEAP });
          assert.lengthOf(harness.processQueues, 2);
          assert.equal(harness.getOpenedOptions()?.model, "claude-haiku-4-5");
          assert.equal(openedWindow(), COMPACT_AT + CLAUDE_COMPACT_RESERVE);
          yield* finishCompaction(harness, 2);

          // Switching back to the conversation's model needs no second process.
          yield* startCompaction(harness, 3, undefined, "Next message.");
          assert.lengthOf(harness.processQueues, 2);
        }).pipe(Effect.scoped, provide),
    );
  });

  it.effect.each([1, 2])(
    "streams and completes %i text blocks under the same message and item IDs",
    (blockCount) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("streamed-text-attempt"),
            text: "Explain the result",
            attachments: [],
          }),
        );
        const stream = (event: unknown) =>
          harness.offerAndWait(
            claudeSdkFrame({
              type: "stream_event",
              event,
              parent_tool_use_id: null,
              session_id: WAKE_NATIVE_SESSION,
              uuid: "text-stream-frame",
            }),
          );
        const nextAssistantItem = (text: string) =>
          Stream.fromQueue(harness.assistantItemReceipts).pipe(
            Stream.filter((item) => item.type === "assistant_message"),
            Stream.filter((item) => item.text === text),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        yield* stream({ type: "message_start", message: { id: "streamed-message" } });
        const runningItems = [];
        for (let index = 0; index < blockCount; index++) {
          // Native indices also count thinking/tool blocks; text identity counts text blocks.
          const nativeIndex = index * 2 + 1;
          yield* stream({
            type: "content_block_start",
            index: nativeIndex,
            content_block: { type: "text", text: `Block ${index}: ` },
          });
          yield* stream({
            type: "content_block_delta",
            index: nativeIndex,
            delta: { type: "text_delta", text: "growing" },
          });
          yield* Effect.yieldNow;
          yield* TestClock.adjust(PROVIDER_TEXT_FLUSH_INTERVAL_MS);
          assert.isTrue(
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === `Block ${index}: growing`,
            ),
          );
          const item = yield* nextAssistantItem(`Block ${index}: growing`);
          assert.equal(item.text, `Block ${index}: growing`);
          assert.equal(item.status, "running");
          assert.isTrue(item.streaming);
          assert.equal(item.nativeItemRef?.nativeId, `streamed-message:text:${index}`);
          const message = harness.events.find(
            (event) => event.type === "message.updated" && event.message.id === item.messageId,
          );
          assert.isDefined(message);
          if (message?.type === "message.updated") {
            assert.equal(message.message.text, item.text);
            assert.isTrue(message.message.streaming);
          }
          runningItems.push(item);
          yield* stream({ type: "content_block_stop", index: nativeIndex });
          const stopped = yield* nextAssistantItem(`Block ${index}: growing`);
          assert.equal(stopped.id, item.id);
          assert.equal(stopped.status, "completed");
          assert.isFalse(stopped.streaming);
        }
        for (let index = 0; index < blockCount; index++) {
          // The SDK emits one completed assistant snapshot per text block.
          const snapshot = makeAssistantTextFrame({
            uuid: `text-snapshot-${index}`,
            text: `Block ${index}: growing and complete`,
          });
          assert.equal(snapshot.type, "assistant");
          if (snapshot.type !== "assistant") throw new Error("Expected assistant snapshot");
          yield* harness.offerAndWait({
            ...snapshot,
            message: { ...snapshot.message, id: "streamed-message" },
          });
          const completed = yield* nextAssistantItem(`Block ${index}: growing and complete`);
          assert.equal(completed.id, runningItems[index]!.id);
          assert.equal(completed.messageId, runningItems[index]!.messageId);
          assert.equal(completed.status, "completed");
          assert.isFalse(completed.streaming);
          assert.equal(completed.text, `Block ${index}: growing and complete`);
          // A late delta cannot reopen or overwrite the completed snapshot.
          yield* stream({
            type: "content_block_delta",
            index: index * 2 + 1,
            delta: { type: "text_delta", text: " stale delta" },
          });
        }
        yield* TestClock.adjust(PROVIDER_TEXT_FLUSH_INTERVAL_MS);
        yield* harness.offerAndWait(makeResultFrame({ uuid: "streamed-text-result", result: "" }));
        yield* Queue.take(harness.terminalReceipts);
        const messages = new Map(
          harness.events.flatMap((event) =>
            event.type === "message.updated" && event.message.role === "assistant"
              ? [[event.message.id, event.message] as const]
              : [],
          ),
        );
        const items = new Map(
          harness.events.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
              ? [[event.turnItem.id, event.turnItem] as const]
              : [],
          ),
        );
        assert.equal(messages.size, blockCount);
        assert.equal(items.size, blockCount);
        assert.equal(new Set(runningItems.map((item) => item.id)).size, blockCount);
        for (const [index, running] of runningItems.entries()) {
          assert.isAtMost(
            harness.events.filter(
              (event) => event.type === "message.updated" && event.message.id === running.messageId,
            ).length,
            3,
          );
          assert.isAtMost(
            harness.events.filter(
              (event) => event.type === "turn_item.updated" && event.turnItem.id === running.id,
            ).length,
            3,
          );
          const message = messages.get(running.messageId);
          assert.equal(message?.text, `Block ${index}: growing and complete`);
          assert.equal(message?.streaming, false);
          assert.equal(items.get(running.id)?.status, "completed");
          assert.equal(items.get(running.id)?.streaming, false);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            ProviderInstallationGate.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );

  it.effect("matches a streamed block to its snapshot when an empty text block came first", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("empty-block-attempt"),
          text: "Explain the result",
          attachments: [],
        }),
      );
      const stream = (event: unknown) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "stream_event",
            event,
            parent_tool_use_id: null,
            session_id: WAKE_NATIVE_SESSION,
            uuid: "empty-block-frame",
          }),
        );
      yield* stream({ type: "message_start", message: { id: "empty-block-message" } });
      yield* stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      yield* stream({ type: "content_block_stop", index: 0 });
      yield* stream({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "Real " },
      });
      yield* stream({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "text" },
      });
      yield* Effect.yieldNow;
      yield* TestClock.adjust(PROVIDER_TEXT_FLUSH_INTERVAL_MS);
      const running = yield* Queue.take(harness.assistantItemReceipts);
      const snapshot = makeAssistantTextFrame({
        uuid: "empty-block-snapshot",
        text: "Real text, final",
      });
      if (snapshot.type !== "assistant") throw new Error("Expected assistant snapshot");
      yield* harness.offerAndWait({
        ...snapshot,
        message: { ...snapshot.message, id: "empty-block-message" },
      });
      const completed = yield* Queue.take(harness.assistantItemReceipts);
      assert.equal(completed.id, running.id);
      assert.equal(completed.status, "completed");
      assert.equal(
        completed.type === "assistant_message" ? completed.text : null,
        "Real text, final",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("completes a streamed text block when the turn ends before its snapshot", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("unfinished-text-attempt"),
          text: "Explain the result",
          attachments: [],
        }),
      );
      const stream = (event: unknown) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "stream_event",
            event,
            parent_tool_use_id: null,
            session_id: WAKE_NATIVE_SESSION,
            uuid: "unfinished-text-frame",
          }),
        );
      yield* stream({ type: "message_start", message: { id: "unfinished-message" } });
      yield* stream({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "Half of " },
      });
      yield* stream({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "an answer" },
      });
      yield* Effect.yieldNow;
      yield* TestClock.adjust(PROVIDER_TEXT_FLUSH_INTERVAL_MS);
      const running = yield* Queue.take(harness.assistantItemReceipts);
      assert.isTrue(running.type === "assistant_message" && running.streaming);
      yield* TestClock.adjust("2 seconds");

      yield* harness.offerAndWait(makeResultFrame({ uuid: "unfinished-text-result", result: "" }));
      yield* Queue.take(harness.terminalReceipts);

      const items = harness.events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem]
          : [],
      );
      const final = items.at(-1);
      assert.equal(new Set(items.map((item) => item.id)).size, 1);
      assert.equal(final?.id, running.id);
      assert.equal(final?.status, "completed");
      assert.isFalse(final?.type === "assistant_message" && final.streaming);
      assert.equal(final?.type === "assistant_message" ? final.text : null, "Half of an answer");
      // The completed block keeps the time it started streaming.
      assert.equal(String(final?.startedAt), String(running.startedAt));
      const messages = harness.events.flatMap((event) =>
        event.type === "message.updated" && event.message.role === "assistant"
          ? [event.message]
          : [],
      );
      assert.equal(new Set(messages.map((message) => message.id)).size, 1);
      assert.equal(String(messages.at(-1)?.createdAt), String(messages[0]?.createdAt));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("does not stream text from subagent stream events", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("subagent-text-stream-attempt"),
          text: "Delegate the check",
          attachments: [],
        }),
      );
      for (const event of [
        { type: "message_start", message: { id: "child-message" } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "Child " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "narration" } },
      ]) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "stream_event",
            event,
            parent_tool_use_id: "child-tool",
            session_id: WAKE_NATIVE_SESSION,
            uuid: "child-text-stream-frame",
          }),
        );
      }
      yield* TestClock.adjust(PROVIDER_TEXT_FLUSH_INTERVAL_MS);
      yield* harness.offerAndWait(makeResultFrame({ uuid: "child-stream-result", result: "" }));
      yield* Queue.take(harness.terminalReceipts);
      assert.isFalse(
        harness.events.some(
          (event) =>
            (event.type === "message.updated" && event.message.role === "assistant") ||
            (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("keeps a finished background task pending until its wake turn runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-owed-1"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);

        // Between the task ending and its wake run, the thread must not read as finished, or a
        // watch on it would quote the turn before the wake.
        yield* harness.offerAndWait(wakeNotification);
        assert.deepEqual(publishedTaskIds(harness.events), [WAKE_TASK_ID]);
        yield* harness.offerAndWait(wakeTurnInit);
        assert.lengthOf(harness.continuationRequests, 1);
        assert.deepEqual(publishedTaskIds(harness.events), [WAKE_TASK_ID]);

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-owed-2"),
            text: "Background task completed.",
            attachments: [],
            providerTurnOrdinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        );
        yield* harness.offerAndWait(wakeAssistant);
        yield* harness.offerAndWait(wakeResult);
        yield* harness.until(() => harness.terminalEvents().length === 2);
        const wakeTerminal = harness.events.indexOf(harness.terminalEvents()[1]!);
        assert.deepEqual(publishedTaskIds(harness.events.slice(0, wakeTerminal)), []);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            ProviderInstallationGate.layer,
          ),
        ),
      ),
    ),
  );

  it.effect("a Stop releases a finished background task Claude never wakes for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        const now = yield* DateTime.now;

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-wake-owed-unwoken"),
            text: "Run the build in the background.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, wakeTaskStarted);
        yield* Queue.offer(harness.sdkMessages, turnOneResult);
        yield* harness.until(() => harness.terminalEvents().length === 1);
        yield* harness.offerAndWait(wakeNotification);
        assert.deepEqual(publishedTaskIds(harness.events), [WAKE_TASK_ID]);

        yield* harness.runtime.interruptTurn({
          providerThread:
            providerThreadRosterEvents(harness.events).at(-1)?.providerThread ??
            harness.providerThread,
          providerTurnId: harness.terminalEvents()[0]!.providerTurnId,
          requestRuntimeRestart: true,
        });
        yield* harness.until(() => publishedTaskIds(harness.events).length === 0);
        assert.lengthOf(harness.continuationRequests, 0);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            ProviderInstallationGate.layer,
          ),
        ),
      ),
    ),
  );

  it.effect("reopens the session in the thread's new workspace after it moves", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        freshQueueOnReopen: true,
        retainedTranscript: true,
      });
      const runTurn = Effect.fnUntraced(function* (ordinal: number, cwd: string) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: DateTime.makeUnsafe(0),
            attemptId: RunAttemptId.make(`attempt-cwd-${ordinal}`),
            text: "Continue.",
            attachments: [],
            providerTurnOrdinal: ordinal,
            runtimePolicy: { ...CLAUDE_TEST_RUNTIME_POLICY, cwd },
          }),
        );
        yield* harness.offerAndWait(claudeSdkFrame(wakeTurnInit));
        yield* Queue.offer(
          harness.processQueues.at(-1)!,
          makeResultFrame({
            uuid: `00000000-0000-4000-8000-0000000c0${ordinal}00`,
            result: "Done.",
          }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });

      yield* runTurn(1, "/workspaces/first");
      assert.equal(harness.processQueues.length, 1);
      assert.equal(harness.getOpenedOptions()?.cwd, "/workspaces/first");

      yield* runTurn(2, "/workspaces/second");
      assert.equal(harness.processQueues.length, 2, "a moved thread gets a new process");
      assert.equal(harness.getOpenedOptions()?.cwd, "/workspaces/second");

      yield* runTurn(3, "/workspaces/second");
      assert.equal(harness.processQueues.length, 2, "an unchanged workspace keeps its process");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("reopens the session with a changed point at the next turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "150000" },
        freshQueueOnReopen: true,
      });
      const runTurn = Effect.fnUntraced(function* (
        ordinal: number,
        compactAt?: number,
        startBackgroundWork = false,
      ) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: DateTime.makeUnsafe(0),
            attemptId: RunAttemptId.make(`attempt-compact-at-${ordinal}`),
            text: "Continue.",
            attachments: [],
            providerTurnOrdinal: ordinal,
            runtimePolicy: {
              ...CLAUDE_TEST_RUNTIME_POLICY,
              ...(compactAt === undefined ? {} : { compactAt }),
            },
          }),
        );
        yield* harness.offerAndWait(claudeSdkFrame(wakeTurnInit));
        if (startBackgroundWork) yield* harness.offerAndWait(wakeTaskStarted);
        yield* harness.offerAndWait(
          usageSnapshotFrame(
            `msg_compact_at_${ordinal}`,
            `00000000-0000-4000-8000-0000000b0${ordinal}00`,
            { ...zeroUsage, input_tokens: 1_000, output_tokens: 10 },
          ),
        );
        yield* Queue.offer(
          harness.processQueues.at(-1)!,
          makeResultFrame({
            uuid: `00000000-0000-4000-8000-0000000a0${ordinal}00`,
            result: "Done.",
          }),
        );
        yield* Queue.take(harness.terminalReceipts);
        return harness.events
          .flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
              ? [event.providerTurn.tokenUsage.autoCompactThreshold]
              : [],
          )
          .at(-1);
      });
      const openedWindow = () =>
        (harness.getOpenedOptions()?.settings as { autoCompactWindow?: number } | undefined)
          ?.autoCompactWindow;

      assert.equal(yield* runTurn(1), 117_000);
      assert.equal(harness.processQueues.length, 1);
      assert.equal(openedWindow(), 150_000);

      assert.equal(yield* runTurn(2, 120_000), 120_000);
      assert.equal(harness.processQueues.length, 2);
      assert.equal(openedWindow(), 153_000);

      // Reopening would kill background work, so the process keeps its point until it ends.
      assert.equal(yield* runTurn(3, 120_000, true), 120_000);
      assert.equal(harness.processQueues.length, 2);
      assert.equal(yield* runTurn(4, 100_000), 120_000);
      assert.equal(harness.processQueues.length, 2);
      assert.equal(openedWindow(), 153_000);
      assert.deepEqual(harness.liveSelectionChanges, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );
});

const decodeProviderTurnTokenUsage = Schema.decodeSync(OrchestrationV2ProviderTurnTokenUsage);

describe("ClaudeAdapterV2 context usage", () => {
  it("dates cache expiry from the request start, not the response end", () => {
    const usage = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 300 },
      },
      null,
      "2026-08-29T00:03:00.000Z",
      {},
      DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
    );
    assert.strictEqual(usage.promptCacheExpiresAt, "2026-08-29T00:05:00.000Z");
  });

  it("counts missing, negative, or non-finite usage fields as zero", () => {
    const partialUsage = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      {
        input_tokens: 1_200,
        cache_creation_input_tokens: Number.NaN,
        cache_read_input_tokens: -5,
        output_tokens: undefined,
      },
      200_000,
      "2026-08-29T00:03:00.000Z",
    );
    assert.deepEqual(decodeProviderTurnTokenUsage(partialUsage), {
      usedTokens: 1_200,
      maxTokens: 200_000,
      // The fork reports the point Claude Code compacts at, even with no setting.
      autoCompactThreshold: 200_000 - CLAUDE_COMPACT_RESERVE,
      inputTokens: 1_200,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      updatedAt: "2026-08-29T00:03:00.000Z",
    });
  });
});

describe("ClaudeAdapterV2 full access environment", () => {
  const optionsFor = (runtimeMode: "full-access" | "approval-required") =>
    ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "full-access-session",
      resume: false,
      cwd: "/workspace",
      environment: { PATH: "/bin" },
      mcpServers: {},
      ...ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy({
        runtimeMode,
        interactionMode: "default",
        cwd: "/workspace",
      }),
    });

  it("tells the CLI to skip even its own risky-command prompts in full access only", () => {
    assert.deepEqual(optionsFor("full-access").env, {
      PATH: "/bin",
      CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "1",
    });
    assert.deepEqual(optionsFor("approval-required").env, { PATH: "/bin" });
  });
});

describe("ClaudeAdapterV2 agent MCP servers", () => {
  it.effect.each(["canonical", "legacy"] as const)(
    "launches with %s agent MCP registration",
    (registration) =>
      Effect.scoped(
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-agent-mcp");
          const url = "https://agent-mcp.example.test/mcp";
          const authorizationHeader = "Bearer fixture-token";
          const agentMcp = Layer.succeed(AgentMcpServers.AgentMcpServers, {
            read: (id, mode) =>
              Effect.succeed(
                id === threadId
                  ? (mode === "legacy" ? ["fixture", "fixture-legacy"] : ["fixture"]).map(
                      (name) => ({ name, url, authorizationHeader }),
                    )
                  : [],
              ),
          });

          const fileSystem = yield* FileSystem.FileSystem;
          const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-weave-",
          });
          const opened: Array<unknown> = [];
          const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            settings: DEFAULT_CLAUDE_SETTINGS,
            environment: { PATH: "/usr/bin" },
            attachmentsDir,
            fileSystem,
            path: yield* Path.Path,
            random: yield* SecureRandom.SecureRandom,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            queryRunner: {
              allocateSessionId: Effect.succeed("native-thread-claude-weave"),
              open: (input) =>
                Effect.sync(() => {
                  opened.push(input);
                  return {
                    messages: Stream.never,
                    offer: () => Effect.void,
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
                    close: Effect.void,
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          }).pipe(Effect.provide(agentMcp));
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-claude-weave"),
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection: CLAUDE_TEST_MODEL_SELECTION,
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          });
          yield* runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-claude-weave"),
              text: "Log a note in Weave.",
              attachments: [],
            }),
          );

          assert.lengthOf(opened, 1);
          const options = (opened[0] as { options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions })
            .options;
          assert.deepEqual(
            Object.keys(options.mcpServers ?? {}),
            registration === "legacy" ? ["fixture", "fixture-legacy"] : ["fixture"],
          );
          assert.deepEqual(options.mcpServers?.["fixture"], {
            type: "http",
            url,
            headers: {
              Authorization: authorizationHeader,
            },
          });
          assert.include(options.allowedTools ?? [], "mcp__fixture__*");
          if (registration === "legacy")
            assert.include(options.allowedTools ?? [], "mcp__fixture-legacy__*");
        }).pipe(
          Effect.provideService(AgentMcpServers.CurrentRegistration, registration),
          Effect.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              McpProviderSessions.layer,
              Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
              ProviderInstallationGate.layer,
            ),
          ),
        ),
      ),
  );
});

const openClaudeResumeRuntime = Effect.fn("test.openClaudeResumeRuntime")(function* (
  configDir: string,
  queryRunner: Partial<ClaudeAdapterV2.ClaudeAdapterV2Options["queryRunner"]> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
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
      allocateSessionId: Effect.succeed("native-thread-empty"),
      open: () => Effect.die("unused"),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
      ...queryRunner,
    },
  });
  const threadId = ThreadId.make("thread-claude-empty-session");
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-empty-session"),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
  });
  const resume = (nativeId: string) =>
    runtime.resumeThread({
      providerThread: {
        ...providerThread,
        nativeThreadRef: { driver: ClaudeAdapterV2.CLAUDE_PROVIDER, nativeId, strength: "strong" },
      },
    });
  return { runtime, providerThread, threadId, resume };
});

describe("ClaudeAdapterV2 resumeThread", () => {
  it.effect("fails when this account has no projects folder at all", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-claude-no-projects-",
        });
        const { resume, runtime, providerThread } = yield* openClaudeResumeRuntime(configDir);
        const missing = {
          ...providerThread,
          nativeThreadRef: {
            driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
            nativeId: "native-thread-missing",
            strength: "strong" as const,
          },
        };

        const error = yield* Effect.flip(resume("native-thread-pruned"));
        assert.equal(error._tag, "ProviderAdapterResumeThreadError");
        assert.equal(missing.nativeThreadRef?.nativeId, "native-thread-missing");

        // An imported session's history lives only in its transcript.
        const missingImport = yield* Effect.flip(
          runtime.resumeThread({
            providerThread: { ...missing, id: providerThread.id },
            importedNativeSession: true,
          }),
        );
        assert.equal(missingImport._tag, "ProviderAdapterResumeThreadError");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("leaves the resume to the CLI when the projects folder cannot be read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-unreadable-projects-",
        });
        const projectsDir = path.join(configDir, "projects");
        yield* fileSystem.makeDirectory(path.join(projectsDir, "-workspace"), { recursive: true });
        yield* fileSystem.chmod(projectsDir, 0o000);
        yield* Effect.addFinalizer(() => fileSystem.chmod(projectsDir, 0o700).pipe(Effect.ignore));
        // Root reads any folder, so the denial this test needs cannot happen.
        if (Exit.isSuccess(yield* Effect.exit(fileSystem.readDirectory(projectsDir)))) return;
        const { resume } = yield* openClaudeResumeRuntime(configDir);

        const resumed = yield* resume("native-thread-unreadable");
        assert.equal(resumed.nativeThreadRef?.nativeId, "native-thread-unreadable");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  );

  it.effect("resumes the live query's conversation before it has saved a transcript", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-claude-live-query-",
        });
        const { runtime, providerThread, threadId } = yield* openClaudeResumeRuntime(configDir, {
          open: () =>
            Effect.succeed({
              messages: Stream.never,
              offer: () => Effect.void,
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
              close: Effect.void,
            }),
        });
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-live-query"),
            text: "hello",
            attachments: [],
          }),
        );

        const resumed = yield* runtime.resumeThread({ providerThread });
        assert.equal(resumed.nativeThreadRef?.nativeId, "native-thread-empty");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          ProviderInstallationGate.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
  );
});

describe("ClaudeAdapterV2 per-thread compact-at", () => {
  it("maps a thread's compact-at point to a window a reserve above it, within Claude's limits", () => {
    const window = ClaudeAdapterV2.claudeAutoCompactWindow;
    assert.equal(window({ compactAt: 120_000 }, 200_000), 153_000);
    // Below the 100k floor and above the model's window the point is clamped.
    assert.equal(window({ compactAt: 20_000 }, 200_000), 100_000);
    assert.equal(window({ compactAt: 190_000 }, 200_000), 200_000);
    assert.equal(window({ compactAt: 990_000 }, null), 1_000_000);
    // Without a thread point the instance setting stands, blank meaning Claude's default.
    assert.equal(window({ instanceWindow: "150000" }, 200_000), 150_000);
    assert.equal(window({ instanceWindow: "150000", compactAt: null }, 200_000), 150_000);
    assert.isUndefined(window({ instanceWindow: "" }, 200_000));
    assert.equal(window({ instanceWindow: "150000", compactAt: 120_000 }, 200_000), 153_000);
  });

  it("opens the query with the thread's window instead of the instance setting", () => {
    const options = ClaudeAdapterV2.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-thread-compact-at",
      resume: false,
      cwd: "/workspace",
      settings: AUTO_COMPACT_CLAUDE_SETTINGS,
      compactAt: 120_000,
    });
    assert.equal((options.settings as { autoCompactWindow?: number }).autoCompactWindow, 153_000);
  });

  it("reports the actual compaction point, a reserve below the window", () => {
    const usage = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      { input_tokens: 10, output_tokens: 1 },
      1_000_000,
      "2026-08-29T00:00:00.000Z",
      { instanceWindow: "150000", compactAt: 120_000 },
    );
    assert.equal(usage.autoCompactThreshold, 120_000);
  });

  it("reports Claude's default point, a reserve below the model's window, when nothing is set", () => {
    const usage = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      { input_tokens: 10, output_tokens: 1 },
      1_000_000,
      "2026-08-29T00:00:00.000Z",
      { instanceWindow: "" },
    );
    assert.isNumber(usage.maxTokens);
    assert.equal(usage.autoCompactThreshold, usage.maxTokens! - CLAUDE_COMPACT_RESERVE);
  });
});

describe("ClaudeAdapterV2 SlipJay guard", () => {
  const withGuard = (check: SlipJayGuard.SlipJayGuard["Service"]["check"]) =>
    Layer.succeed(SlipJayGuard.SlipJayGuard, { check, governs: () => Effect.succeed(true) });

  it.effect("refuses a guarded command in full access, where canUseTool is never asked", () => {
    const seen: Array<SlipJayGuard.SlipJayGuardInput> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-guard-",
        });
        let openedOptions: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-claude-guard"),
            open: (input) =>
              Effect.sync(() => {
                openedOptions = input.options;
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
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
                  close: Effect.void,
                };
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
          cwd: "/workspace",
        });
        const threadId = ThreadId.make("thread-claude-guard");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-guard"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-guard"),
            text: "Push the branch.",
            attachments: [],
            runtimePolicy,
          }),
        );
        // The mode that runs agents: canUseTool is never asked, so the hook is the guard.
        assert.equal(openedOptions?.permissionMode, "bypassPermissions");
        const hook = openedOptions?.hooks?.PreToolUse?.[0]?.hooks[0];
        assert.isFunction(hook);

        const result = yield* Effect.promise(() =>
          hook!(
            {
              hook_event_name: "PreToolUse",
              session_id: "native-thread-claude-guard",
              transcript_path: "/tmp/transcript.jsonl",
              cwd: "/workspace",
              tool_name: "Bash",
              tool_input: { command: "git push origin main" },
              tool_use_id: "tool-bash-guard",
            },
            "tool-bash-guard",
            { signal: new AbortController().signal },
          ),
        );

        assert.deepStrictEqual(seen, [{ cwd: "/workspace", command: "git push origin main" }]);
        assert.deepStrictEqual(result, {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "Use `slipjay land` instead.",
          },
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            ProviderInstallationGate.layer,
            withGuard((input) =>
              Effect.sync(() => {
                seen.push(input);
                return { allowed: false, reason: "Use `slipjay land` instead." };
              }),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("lets a command through when the guard allows it", () => {
    const seen: Array<SlipJayGuard.SlipJayGuardInput> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-guard-allowed-",
        });
        let openedOptions: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-claude-guard-allowed"),
            open: (input) =>
              Effect.sync(() => {
                openedOptions = input.options;
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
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
                  close: Effect.void,
                };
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
          cwd: "/workspace",
        });
        const threadId = ThreadId.make("thread-claude-guard-allowed");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-guard-allowed"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-guard-allowed"),
            text: "Check the status.",
            attachments: [],
            runtimePolicy,
          }),
        );
        const hook = openedOptions?.hooks?.PreToolUse?.[0]?.hooks[0];
        assert.isFunction(hook);

        const result = yield* Effect.promise(() =>
          hook!(
            {
              hook_event_name: "PreToolUse",
              session_id: "native-thread-claude-guard-allowed",
              transcript_path: "/tmp/transcript.jsonl",
              cwd: "/workspace",
              tool_name: "Bash",
              tool_input: { command: "git status" },
              tool_use_id: "tool-bash-guard-allowed",
            },
            "tool-bash-guard-allowed",
            { signal: new AbortController().signal },
          ),
        );

        assert.deepStrictEqual(seen, [{ cwd: "/workspace", command: "git status" }]);
        assert.deepStrictEqual(result, { continue: true });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
            ProviderInstallationGate.layer,
            withGuard((input) =>
              Effect.sync(() => {
                seen.push(input);
                return { allowed: true, reason: null };
              }),
            ),
          ),
        ),
      ),
    );
  });
});
