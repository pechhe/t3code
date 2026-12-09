import * as PreviewManager from "../preview/Manager.ts";
import * as PhiBrowser from "../preview/PhiBrowser.ts";
import * as Option from "effect/Option";
import {
  type AgentRole,
  type AgentToolProfile,
  ProviderInstanceId,
  SESSION_TOOL_ENDPOINTS,
  sessionEndpointKey,
  sessionToolFamilies,
  ThreadId,
  toolFamily,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { listsPullRequestLinking } from "@t3tools/provider-core/server/runtimeInstructions";
import { agentPolicyRoot } from "../agents/agentPolicyRoot.ts";
import { routineSpan } from "@t3tools/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly toolProfile?: AgentToolProfile;
  readonly agentRole?: AgentRole;
  readonly webResearchTools?: boolean;
  readonly webFetchTools?: boolean;
  readonly providerDriver?: import("@t3tools/contracts").ProviderDriverKind;
  readonly slipJay?: boolean;
  /** The thread's directory is not a git repository. */
  readonly nonGit?: boolean;
  /** The task's recorded source access is read-only, which decides its listing and its calls. */
  readonly readOnly?: boolean;
  /** A delegated child thread gets the child instructions. */
  readonly delegated?: boolean;
  readonly browserBackends?: import("@t3tools/contracts").AgentBrowserBackends;
  readonly phiBrowserSkillDirectory?: string;
  /**
   * A managed browser task's credential: the preview capability only, pinned to its selected backend, and valid
   * only on the narrow `/mcp/browser` endpoint. Nothing the task's settings say can move it.
   */
  readonly managedBrowser?: boolean;
  readonly taskBrowser?: import("@t3tools/contracts").AgentTaskBrowser;
  /** The thread may run bounded browser tasks, listed beside its other tools. */
  readonly boundedBrowser?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  /** A revoked credential never returns; an expired one can, when a trusted turn touches it. */
  readonly credentialState: (
    providerSessionId: string,
  ) => Effect.Effect<"live" | "expired" | "revoked">;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Closes the browser tabs a thread's sessions opened and leaves its credentials valid, so the
   * thread's next browser call opens a fresh tab.
   */
  readonly releaseThreadBrowser: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly browserReleased?: boolean;
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** The only endpoint a managed browser task's credential reaches. */
export const MANAGED_BROWSER_MCP_PATH = "/mcp/browser";

/** The only endpoint a browser-run credential reaches: `t3 browser run`'s, never an agent's listing. */
export const BROWSER_RUN_MCP_PATH = McpProviderSession.BROWSER_RUN_PATH;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

/** The origin provider processes on this host use to reach the server's MCP endpoints. */
const mcpEndpointOrigin = (address: HttpServer.HttpServer["Service"]["address"]): string =>
  NetAddress.isInetAddress(address)
    ? `http://${getHttpMcpEndpointHost(address.address)}:${address.port}`
    : "http://127.0.0.1";

/** What a browser-run credential carries: the thread's identity and its bounded-browser grant. */
const browserRunScope = (
  scope: McpInvocationContext.McpThreadInvocationScope,
): McpInvocationContext.McpThreadInvocationScope => {
  const { endpointKey: _endpointKey, ...rest } = scope;
  return {
    ...rest,
    capabilities: new Set<McpInvocationContext.McpCapability>(["preview"]),
    boundedBrowser: true,
    browserRunCredential: true,
  };
};

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const phi = yield* Effect.serviceOption(PhiBrowser.PhiBrowser);
  const previews = yield* Effect.serviceOption(PreviewManager.PreviewManager);
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  // Closing a session's browser resources can be slow. A credential is denied the moment it
  // leaves `state`; cleanup then runs here, off the request path, so neither a stop nor the next
  // credential waits on it. Phi keeps its journal until each close succeeds, and releases every
  // session again when the server stops, so a cancelled fiber orphans nothing.
  const cleanups = yield* FiberSet.make<void, never>();
  const releaseBrowserSessions = (
    sessions: ReadonlyArray<McpInvocationContext.McpThreadInvocationScope>,
  ) =>
    sessions.length === 0
      ? Effect.void
      : FiberSet.run(
          cleanups,
          Effect.forEach(
            sessions,
            (scope) =>
              Effect.gen(function* () {
                const session = scope.thread;
                const integrated =
                  scope.managedBrowser === true && scope.browserBackends?.default === "integrated";
                if (Option.isSome(phi) && !integrated)
                  yield* phi.value.releaseSession(session.providerSessionId);
                // Bounded tabs have their own owner, and close with the credential whatever its backend.
                const owners = [
                  ...(integrated ? [McpInvocationContext.browserOwnerKey(scope)] : []),
                  ...(scope.boundedBrowser === true
                    ? [McpInvocationContext.browserOwnerKey({ ...scope, browserLane: "bounded" })]
                    : []),
                ];
                if (Option.isSome(previews) && owners.length > 0) {
                  const { sessions: tabs } = yield* previews.value.list({
                    threadId: session.threadId,
                  });
                  yield* Effect.forEach(
                    tabs.filter(
                      (tab) =>
                        tab.automationOwner !== undefined && owners.includes(tab.automationOwner),
                    ),
                    (tab) =>
                      previews.value
                        .close({ threadId: ThreadId.make(tab.threadId), tabId: tab.tabId })
                        .pipe(Effect.ignore),
                    { discard: true },
                  );
                }
              }),
            { discard: true },
          ),
        ).pipe(Effect.asVoid);
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const origin = mcpEndpointOrigin(httpServer.address);
  const endpoint = `${origin}/mcp`;
  const managedBrowserEndpoint = `${origin}${MANAGED_BROWSER_MCP_PATH}`;
  const browserRunEndpoint = `${origin}${BROWSER_RUN_MCP_PATH}`;
  const sessionEndpoints = Object.fromEntries(
    Object.entries(SESSION_TOOL_ENDPOINTS).map(([key, endpoint]) => [
      key,
      `${origin}${endpoint.path}`,
    ]),
  ) as Record<keyof typeof SESSION_TOOL_ENDPOINTS, string>;

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  // An expired credential stays until revoked so a trusted touch can restore it, but its browser
  // resources are released once it expires. A touch that restores it clears the mark.
  const expireDead = Effect.fn("McpSessionRegistry.expireDead")(function* (alive: AliveMark) {
    const expired = yield* SynchronizedRef.modify(state, ({ records }) => {
      const sessions: Array<McpInvocationContext.McpThreadInvocationScope> = [];
      const next = new Map(records);
      for (const [hash, record] of records) {
        if (
          record.browserReleased === true ||
          idleMs(record.lastAlive, alive) <= livenessWindowMs
        ) {
          continue;
        }
        next.set(hash, { ...record, browserReleased: true, expired: true });
        sessions.push(record.scope);
      }
      return sessions.length === 0
        ? ([sessions, { records }] as const)
        : ([sessions, { records: next }] as const);
    });
    yield* releaseBrowserSessions(expired);
  });

  yield* currentAliveMark.pipe(
    Effect.flatMap(expireDead),
    Effect.repeat(Schedule.spaced(Math.min(livenessWindowMs, 60_000))),
    Effect.forkScoped,
  );

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      yield* expireDead(issuedAlive);
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const managedBrowser = request.managedBrowser === true;
      const browserToolsAvailable = managedBrowser || (request.browserToolsAvailable ?? true);
      const boundedBrowser = request.boundedBrowser === true;
      const profile = {
        toolProfile: request.toolProfile,
        agentRole: request.agentRole,
        readOnly: request.readOnly,
      };
      const endpointKey = managedBrowser ? undefined : sessionEndpointKey(profile);
      // A managed browser task lists the narrow browser operations; every other session
      // reads its families from the one policy table, so an adapter can tell a
      // child what its own listing carries.
      const families = endpointKey === undefined ? undefined : sessionToolFamilies(profile);
      // Whether this session is a browser agent, which alone gets the browser guidance.
      const listsPreview = managedBrowser || endpointKey === "preview";
      const grantsDevice = request.capabilities?.has("device") === true;
      // A managed browser task drives simulators as well as pages when agent device access is on.
      const listsDevice = grantsDevice && (managedBrowser || families?.has("device") === true);
      const listsHtml = !managedBrowser && families?.has("leaf") === true;
      const listsBackgroundWait =
        !managedBrowser &&
        (request.providerDriver === "claudeAgent" || request.providerDriver === "opencode") &&
        (families === undefined || families.has(toolFamily("t3_background_wait")));
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        webResearchTools: request.webResearchTools === true,
        webFetchTools: (request.webFetchTools ?? request.webResearchTools) === true,
        ...(request.providerDriver === undefined ? {} : { providerDriver: request.providerDriver }),
        ...(request.slipJay === undefined ? {} : { slipJay: request.slipJay }),
        ...(request.nonGit === true ? { nonGit: true } : {}),
        environmentId,
        // A retry after a reconnect or server restart arrives on a fresh credential, so request
        // identity follows the thread, which both share.
        requestNamespace: `thread:${request.threadId}`,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>(
          managedBrowser
            ? ["preview", ...(grantsDevice ? (["device"] as const) : [])]
            : [
                "orchestration",
                "worktree",
                "pull-requests",
                "issues",
                ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
              ],
        ),
        issuedAt: issuedAlive.wallMs,
        ...(request.toolProfile === undefined ? {} : { toolProfile: request.toolProfile }),
        ...(request.agentRole === undefined ? {} : { agentRole: request.agentRole }),
        ...(endpointKey === undefined ? {} : { endpointKey }),
        ...(boundedBrowser ? { boundedBrowser: true as const } : {}),
        ...(managedBrowser
          ? {
              managedBrowser: true as const,
              taskBrowser: request.taskBrowser ?? { backend: "integrated" as const },
              browserBackends: {
                enabled: [request.taskBrowser?.backend ?? ("integrated" as const)],
                default: request.taskBrowser?.backend ?? ("integrated" as const),
              },
            }
          : request.browserBackends === undefined
            ? {}
            : { browserBackends: request.browserBackends }),
        ...(request.phiBrowserSkillDirectory === undefined
          ? {}
          : { phiBrowserSkillDirectory: request.phiBrowserSkillDirectory }),
      };
      // The agent's own commands get a second credential that reaches only the browser-run
      // endpoint, so a token in its shell cannot call any other T3 tool. It shares the provider
      // session, so revoking the session revokes it too.
      const runCredential = boundedBrowser
        ? yield* Effect.gen(function* () {
            const raw = yield* random
              .randomBytes(32)
              .pipe(Effect.map(tokenFromBytes), Effect.orDie);
            return { raw, hash: yield* hashToken(raw) };
          })
        : undefined;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        next.set(tokenHash, { tokenHash, scope, lastAlive: issuedAlive, expired: false });
        if (runCredential !== undefined)
          next.set(runCredential.hash, {
            tokenHash: runCredential.hash,
            scope: browserRunScope(scope),
            lastAlive: issuedAlive,
            expired: false,
          });
        return { records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint: managedBrowser
            ? managedBrowserEndpoint
            : endpointKey === undefined
              ? endpoint
              : sessionEndpoints[endpointKey],
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          ...(managedBrowser ? { managedBrowser: true } : {}),
          ...(boundedBrowser ? { boundedBrowser: true } : {}),
          // The endpoint alone still marks an agent's command, so `t3 browser run` refuses there
          // instead of signing in as the machine's owner.
          browserRunEnvironment: {
            [McpProviderSession.BROWSER_RUN_URL_ENV]: browserRunEndpoint,
            ...(runCredential === undefined
              ? {}
              : { [McpProviderSession.BROWSER_RUN_TOKEN_ENV]: runCredential.raw }),
          },
          ...(request.delegated === true ? { delegated: true } : {}),
          ...(request.agentRole === undefined ? {} : { delegatedRole: request.agentRole }),
          ...Option.match(yield* agentPolicyRoot, {
            onNone: () => ({}),
            onSome: (agentConfigRoot) => ({ agentConfigRoot }),
          }),
          listsPreview,
          listsDevice,
          listsHtml,
          listsBackgroundWait,
          pullRequestLinking: listsPullRequestLinking(request),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const alive = yield* currentAliveMark;
    yield* expireDead(alive);
    return yield* SynchronizedRef.modify(state, ({ records }) => {
      const record = records.get(tokenHash);
      if (!record || record.expired) return [undefined, { records }] as const;
      if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
        const next = new Map(records);
        next.set(tokenHash, { ...record, expired: true });
        return [undefined, { records: next }] as const;
      }
      const next = new Map(records);
      next.set(tokenHash, { ...record, lastAlive: alive });
      return [record.scope, { records: next }] as const;
    });
  });

  const credentialState: McpSessionRegistryShape["credentialState"] = Effect.fn(
    "McpSessionRegistry.credentialState",
  )(function* (providerSessionId) {
    const alive = yield* currentAliveMark;
    yield* expireDead(alive);
    const { records } = yield* SynchronizedRef.get(state);
    let result: "expired" | "revoked" = "revoked";
    for (const record of records.values()) {
      if (record.scope.thread.providerSessionId !== providerSessionId) continue;
      if (!record.expired && idleMs(record.lastAlive, alive) <= livenessWindowMs)
        return "live" as const;
      result = "expired";
    }
    return result;
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        for (const [tokenHash, record] of records) {
          if (record.scope.thread.threadId === threadId) {
            next.set(tokenHash, {
              ...record,
              lastAlive: alive,
              expired: false,
              browserReleased: false,
            });
          }
        }
        return { records: next };
      });
      // After the touch, so the touched thread's own credentials are restored, not released.
      yield* expireDead(alive);
    },
  );

  const revokeWhere = Effect.fn("revokeWhere")((predicate: (record: CredentialRecord) => boolean) =>
    Effect.gen(function* () {
      const sessions = yield* SynchronizedRef.modify(state, ({ records }) => {
        const removed = Array.from(records.values())
          .filter(predicate)
          .map((record) => record.scope);
        return [
          removed,
          { records: new Map(Array.from(records).filter(([, record]) => !predicate(record))) },
        ] as const;
      });
      yield* releaseBrowserSessions(sessions);
    }),
  );

  return McpSessionRegistry.of({
    issue,
    resolve,
    credentialState,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    releaseThreadBrowser: Effect.fn("McpSessionRegistry.releaseThreadBrowser")(
      function* (threadId) {
        const { records } = yield* SynchronizedRef.get(state);
        yield* releaseBrowserSessions(
          Array.from(records.values())
            .filter((record) => record.scope.thread.threadId === threadId)
            .map((record) => record.scope),
        );
      },
    ),
    revokeAll: revokeWhere(() => true),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const __testing = {
  make: makeWithOptions,
};
