import * as Effect from "effect/Effect";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import type {
  McpCapability,
  McpInvocationScope,
  McpThreadInvocationScope,
} from "./McpInvocationContext.ts";

export interface BrowserGrants {
  /**
   * Minted for a thread that may run bounded browser tasks (`ManagedBrowserAccess.ts`). It lists
   * the `browser_task` tool; each call still rechecks the live thread, task and project.
   */
  readonly boundedBrowser?: true;
  /**
   * Set only on the derived scope bounded tools or a browser run act with, so their tabs have
   * their own owner. A run's lane also names the run, so each run owns its tabs and context.
   */
  readonly browserLane?: "bounded" | "run";
  readonly browserRunId?: string;
  /**
   * Minted beside a bounded-browser thread credential for `t3 browser run` in the agent's shell
   * (`BrowserRuns.ts`). It reaches only the browser-run endpoint, which refuses every other
   * credential of a thread.
   */
  readonly browserRunCredential?: true;
}

export const listsBounded = (scope?: McpInvocationScope) =>
  scope?.boundedBrowser === true && scope.thread !== undefined && scope.client === undefined;

export const listsBrowser = (scope?: McpInvocationScope) =>
  scope === undefined || scope.endpointKey !== "reader" || scope.boundedBrowser === true;

/**
 * The owner of a session's integrated tabs. Codex/OpenCode share sessions across threads, so
 * the thread id isolates them; the bounded lane keeps bounded tabs apart from the same
 * session's own preview tools.
 */
export const browserOwnerKey = (
  scope: Pick<
    McpThreadInvocationScope,
    "environmentId" | "thread" | "browserLane" | "browserRunId"
  >,
): string =>
  `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}${
    scope.browserLane === undefined ? "" : `\u0000${scope.browserLane}`
  }${scope.browserLane === "run" ? `\u0000${scope.browserRunId ?? ""}` : ""}`;

/** A trusted touch can revive an expired session, never a revoked one. */
export const credentialState = <
  A extends { readonly scope: McpThreadInvocationScope; readonly expired: boolean },
>(
  records: Iterable<A>,
  providerSessionId: string,
  isLive: (record: A) => boolean,
) => {
  let result: "expired" | "revoked" = "revoked";
  for (const record of records) {
    if (record.scope.thread.providerSessionId !== providerSessionId) continue;
    if (!record.expired && isLive(record)) return "live" as const;
    result = "expired";
  }
  return result;
};

export const integratedOwners = (scope: McpThreadInvocationScope, integrated: boolean) => [
  ...(integrated ? [browserOwnerKey(scope)] : []),
  ...(scope.boundedBrowser ? [browserOwnerKey({ ...scope, browserLane: "bounded" })] : []),
];

/** What a browser-run credential carries: the thread's identity and its bounded-browser grant. */
const browserRunScope = (scope: McpThreadInvocationScope): McpThreadInvocationScope => {
  const { endpointKey: _endpointKey, ...rest } = scope;
  return {
    ...rest,
    capabilities: new Set<McpCapability>(["preview"]),
    boundedBrowser: true,
    browserRunCredential: true,
  };
};

// The agent's own commands get a second credential that reaches only the browser-run
// endpoint, so a token in its shell cannot call any other T3 tool. It shares the provider
// session, so revoking the session revokes it too.
export const issueBrowserRun = Effect.fn("BrowserSession.issueBrowserRun")(function* (
  scope: McpThreadInvocationScope,
  endpoint: string,
  mint: Effect.Effect<{ raw: string; hash: string }>,
) {
  const token = scope.boundedBrowser ? yield* mint : undefined;
  return {
    credential: token && { tokenHash: token.hash, scope: browserRunScope(scope) },
    // Always mark an agent's shell so it can't fall back to signing in as the machine owner.
    environment: {
      [McpProviderSession.BROWSER_RUN_URL_ENV]: endpoint,
      ...(token && { [McpProviderSession.BROWSER_RUN_TOKEN_ENV]: token.raw }),
    },
  };
});

export const onRightEndpoint = (
  invocation: McpInvocationScope,
  endpoint: string,
  sessionEndpoint: string | undefined,
) =>
  endpoint === "browser-run"
    ? invocation.browserRunCredential === true ||
      (invocation.thread === undefined && invocation.client !== undefined)
    : invocation.browserRunCredential !== true &&
      (endpoint === "managed-browser"
        ? invocation.managedBrowser === true
        : endpoint === "general"
          ? invocation.managedBrowser !== true && invocation.endpointKey === undefined
          : invocation.managedBrowser !== true && invocation.endpointKey === sessionEndpoint);

export const withRunId = (
  invocation: McpInvocationScope,
  endpoint: string,
  runId: string | undefined,
) =>
  endpoint !== "browser-run" || !runId || runId.length > 128
    ? invocation
    : { ...invocation, browserRunId: runId };
