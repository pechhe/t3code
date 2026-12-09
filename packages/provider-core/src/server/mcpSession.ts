import type {
  EnvironmentId,
  ProviderInstanceId,
  ResolvedMcpServer,
  RunSetupComposedPrompt,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  /**
   * Set for a managed browser task. Its endpoint serves only Phi's browser operations, so a
   * managed task may attach it while no other T3 tool reaches the task.
   */
  readonly managedBrowser?: boolean;
  /**
   * The session may run bounded `browser_task` jobs: every editor while its project allows them,
   * and a read-only task whose role policy grants them.
   */
  readonly boundedBrowser?: boolean;
  /**
   * A delegated child: it gets the short child instructions instead of the parent's
   * orchestration sections, whatever its permission class lists.
   */
  readonly delegated?: boolean;
  readonly delegatedRole?: import("@t3tools/contracts").AgentRole;
  readonly agentConfigRoot?: string;
  /** The thread's listing carries the preview family. */
  readonly listsPreview?: boolean;
  /** The thread's listing carries the device family. */
  readonly listsDevice?: boolean;
  /** The thread's listing carries the html tools. */
  readonly listsHtml?: boolean;
  /** The thread's listing carries `t3_background_wait`. */
  readonly listsBackgroundWait?: boolean;
  readonly pullRequestLinking?: boolean;
  /** Capabilities the credential grants ("preview", "device"). */
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /**
   * For the agent's own commands: the browser-run endpoint (`BROWSER_RUN_URL_ENV`), and where the
   * session may run bounded browser tasks a credential that reaches only it
   * (`BROWSER_RUN_TOKEN_ENV`), so `t3 browser run` acts as this thread or refuses.
   */
  readonly browserRunEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  /**
   * Labs MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Its failed startup then gets a Sign in card, which a plain gateway refusal never shows.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
  /**
   * Records what the provider composed for the thread's running run; a provider that cannot see its
   * own prompt reports what T3 knows. Returns the run it is recorded against, or undefined when no
   * run was running; passing that id back skips the write for the same run.
   */
  readonly reportRunSetup?: (
    composed: RunSetupComposedPrompt,
    recordedRunId?: string,
  ) => Effect.Effect<string | undefined>;
}

/** Where `t3 browser run` in an agent's command reaches the server, and as whom. */
export const BROWSER_RUN_URL_ENV = "T3_BROWSER_RUN_URL";
export const BROWSER_RUN_TOKEN_ENV = "T3_BROWSER_RUN_TOKEN";
/** The server path `t3 browser run` talks to, with either credential. */
export const BROWSER_RUN_PATH = "/mcp/browser-run";

/** The variables an agent's own commands get beside the provider's environment. */
export function agentCommandEnvironment(
  config: Pick<McpProviderSessionConfig, "browserRunEnvironment"> | undefined,
): Readonly<Record<string, string>> {
  return config?.browserRunEnvironment ?? {};
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
