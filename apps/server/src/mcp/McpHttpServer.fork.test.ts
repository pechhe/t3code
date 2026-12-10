import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentRole,
  type AgentTaskBinding,
  type AgentToolProfile,
  EnvironmentId,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import {
  request as agentTaskRequest,
  snapshot as agentPolicySnapshot,
} from "../agents/agentPolicy.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PhiBrowser from "../preview/PhiBrowser.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const browserAccessSettings = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
): Layer.Layer<ServerSettings.ServerSettingsService> =>
  ServerSettings.layerTest({
    enableAgentBrowserAccess: true,
    agentBrowserBackends: { enabled: ["phi"], default: "phi" },
    ...overrides,
  }).pipe(Layer.orDie);

const layerPreviewFor = (
  threads: Layer.Layer<ThreadManagement.ThreadManagementService>,
  options: {
    readonly settings?: Layer.Layer<ServerSettings.ServerSettingsService>;
    readonly phi?: Layer.Layer<PhiBrowser.PhiBrowser>;
  } = {},
) =>
  McpHttpServer.layerPreviewToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(threads),
    Layer.provideMerge(
      PreviewAutomationBroker.layer.pipe(Layer.provide(options.phi ?? Layer.empty)),
    ),
    Layer.provideMerge(options.settings ?? browserAccessSettings()),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
const layerTest = layerPreviewFor(McpToolAccessTestkit.liveThreadsLayer);

interface DelegatedChild {
  readonly threadId: ThreadId;
  readonly role: AgentRole;
  readonly toolProfile: AgentToolProfile;
}

const browserChild: DelegatedChild = {
  threadId: ThreadId.make("thread-browser-child"),
  role: "browser",
  toolProfile: "phi",
};
const verifierChild: DelegatedChild = {
  threadId: ThreadId.make("thread-ui-verifier-child"),
  role: "ui-verifier",
  toolProfile: "phi",
};
const readerChild: DelegatedChild = {
  threadId: ThreadId.make("thread-reviewer-child"),
  role: "reviewer",
  toolProfile: "source-reader",
};

const agentTaskBinding = (child: DelegatedChild): AgentTaskBinding => {
  const policy = agentPolicySnapshot();
  const task = agentTaskRequest({ role: child.role, taskClass: "ui" });
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-sol-test" };
  return {
    ...task,
    requestFingerprint: "d".repeat(64),
    policyHash: policy.hash,
    policyRevision: policy.sourceRevision,
    briefHash: policy.briefs[child.role]!.hash,
    sourceAccess: "read-only",
    toolProfile: child.toolProfile,
    requested: selection,
    assigned: null,
    effective: selection,
  };
};

/** A project that offers Phi but still defaults to the integrated browser. */
const projectBrowserBackends = {
  enabled: ["integrated", "phi"],
  default: "integrated",
} as const;

const layerChildThreads = (children: ReadonlyArray<DelegatedChild>) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) => {
      const child = children.find((candidate) => candidate.threadId === id);
      return Effect.succeed(
        child === undefined
          ? McpToolAccessTestkit.liveThreadShell(id)
          : { ...McpToolAccessTestkit.liveThreadShell(id), agentTask: agentTaskBinding(child) },
      );
    },
  });

/** The credential a delegated child's own endpoint issues for its role. */
const childInvocation = (child: DelegatedChild): McpInvocationContext.McpInvocationScope => ({
  ...invocation,
  requestNamespace: `provider:${child.threadId}`,
  thread: {
    threadId: child.threadId,
    providerSessionId: `provider:${child.threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  capabilities: new Set(["orchestration", "preview"] as const),
  // The credential's scope carries the project settings it was issued under, so a child's
  // actions default to the integrated browser unless the declaration pins them to Phi.
  browserBackends: { enabled: ["phi"], default: "phi" },
  taskBrowser: { backend: "phi" },
  toolProfile: child.toolProfile,
  agentRole: child.role,
});

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = (clientId: string, result: unknown) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return inputs;
  });

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

const textOf = (result: { readonly content: ReadonlyArray<unknown> }) =>
  result.content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part ? String(part.text) : "",
    )
    .join("");

/**
 * A browser host that answers every action with the status of the tab the request named, so a
 * test sees which operations actually reached it.
 */
const servePreviewActions = (clientId: string) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const actions: Array<{ operation: string; threadId: string; input: unknown }> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      actions.push({
        operation: event.request.operation,
        threadId: event.request.threadId,
        input: event.request.input,
      });
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: {
          available: true,
          visible: false,
          tabId: PreviewTabId.make("tab-browser-action"),
          url: "http://example.test/",
          title: "Example",
          loading: false,
        },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return actions;
  });

const phiActionTabId = PreviewTabId.make("tab-phi-action");

/**
 * The Phi browser a browser child's own tab lives in. It records the operations and the backend
 * terms each one ran under, so a test can see that the action really took the Phi route.
 */
const layerPhiHost = (calls: Array<{ operation: string; browserBackends: unknown }>) =>
  Layer.succeed(
    PhiBrowser.PhiBrowser,
    PhiBrowser.PhiBrowser.of({
      availability: () => Effect.succeed("available"),
      hasTab: (tabId) => Effect.succeed(tabId === phiActionTabId),
      invoke: (request) =>
        Effect.sync(() => {
          calls.push({
            operation: request.operation,
            browserBackends: request.scope.browserBackends,
          });
          if (request.operation === "snapshot") return snapshotResult;
          if (request.operation === "waitFor") return { backend: "phi" as const };
          return {
            backend: "phi" as const,
            available: true,
            visible: false,
            tabId: phiActionTabId,
            url: "http://example.test/",
            title: "Example",
            loading: false,
          };
        }),
      list: () => Effect.succeed([]),
      releaseSession: () => Effect.void,
    }),
  );

/** Calls one preview tool with a credential of its own, as a session endpoint does. */
const callPreviewAs = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );
it.effect.each([browserChild, verifierChild])(
  "lets a managed $role child open and navigate its own Phi tab",
  (child) => {
    const phiCalls: Array<{ operation: string; browserBackends: unknown }> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        // An integrated host is connected too; if a child's action fell back to it, it would show.
        const integrated = yield* servePreviewActions(`mcp-${child.role}-integrated`);

        const opened = yield* callPreviewAs(childInvocation(child), "preview_open", {
          url: "http://example.test/one",
        });
        expect(opened.isError).toBe(false);
        const navigated = yield* callPreviewAs(childInvocation(child), "preview_navigate", {
          url: "http://example.test/two",
        });
        expect(navigated.isError).toBe(false);

        expect(phiCalls).toEqual([
          { operation: "open", browserBackends: { enabled: ["phi"], default: "phi" } },
          { operation: "navigate", browserBackends: { enabled: ["phi"], default: "phi" } },
        ]);
        expect(integrated).toEqual([]);
      }),
    ).pipe(
      Effect.provide(
        layerPreviewFor(layerChildThreads([child]), {
          settings: browserAccessSettings({ agentBrowserBackends: projectBrowserBackends }),
          phi: layerPhiHost(phiCalls),
        }),
      ),
    );
  },
);

it.effect("pins a Phi-selecting browser child and refuses an explicit integrated backend", () => {
  const phiCalls: Array<{ operation: string; browserBackends: unknown }> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const integrated = yield* servePreviewActions("mcp-browser-child-integrated");

      const explicit = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
        url: "http://example.test/integrated",
        backend: "integrated",
      });
      expect(explicit.isError).toBe(true);
      expect(textOf(explicit)).toEqual(
        expect.stringContaining("integrated is disabled for this agent session."),
      );

      // The project and its credential both default to the integrated browser, yet the child's
      // own action still goes to Phi rather than falling back to the host.
      const plain = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
        url: "http://example.test/phi",
      });
      expect(plain.isError).toBe(false);
      expect(phiCalls.map((call) => call.operation)).toEqual(["open"]);
      expect(integrated).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      layerPreviewFor(layerChildThreads([browserChild]), {
        settings: browserAccessSettings({ agentBrowserBackends: projectBrowserBackends }),
        phi: layerPhiHost(phiCalls),
      }),
    ),
  );
});

it.effect("keeps a browser child's read-first session on Phi", () => {
  const phiCalls: Array<{ operation: string; browserBackends: unknown }> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      // An integrated host is connected too, so a read that reserved it would poison the open.
      const integrated = yield* servePreviewActions("mcp-browser-child-read-first");

      const status = yield* callPreviewAs(childInvocation(browserChild), "preview_status", {});
      expect(status.isError).toBe(false);
      const opened = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
        url: "http://example.test/one",
      });
      expect(opened.isError).toBe(false);
      const navigated = yield* callPreviewAs(childInvocation(browserChild), "preview_navigate", {
        url: "http://example.test/two",
      });
      expect(navigated.isError).toBe(false);
      const snapshot = yield* callPreviewAs(childInvocation(browserChild), "preview_snapshot", {});
      expect(snapshot.isError).toBe(false);
      const waited = yield* callPreviewAs(childInvocation(browserChild), "preview_wait_for", {
        text: "Example",
      });
      expect(waited.isError).toBe(false);

      expect(phiCalls.map((call) => call.operation)).toEqual([
        "status",
        "open",
        "navigate",
        "snapshot",
        "waitFor",
      ]);
      for (const call of phiCalls)
        expect(call.browserBackends).toEqual({ enabled: ["phi"], default: "phi" });
      expect(integrated).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      layerPreviewFor(layerChildThreads([browserChild]), {
        settings: browserAccessSettings({ agentBrowserBackends: projectBrowserBackends }),
        phi: layerPhiHost(phiCalls),
      }),
    ),
  );
});

it.effect("refuses a browser child's actions once its project's browser access is revoked", () => {
  const phiCalls: Array<{ operation: string; browserBackends: unknown }> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const opened = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
        url: "http://example.test/one",
      });
      expect(opened.isError).toBe(false);

      yield* settings.updateSettings({ enableAgentBrowserAccess: false });

      for (const [name, args] of [
        ["preview_navigate", { url: "http://example.test/two" }],
        ["preview_resize", { mode: "fill" }],
        ["preview_interact", { action: "click", locator: "text=Send" }],
      ] as const) {
        const refused = yield* callPreviewAs(childInvocation(browserChild), name, args);
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toEqual(
          expect.stringContaining("Agent browser access was turned off for this project."),
        );
      }
      expect(phiCalls.map((call) => call.operation)).toEqual(["open"]);
    }),
  ).pipe(
    Effect.provide(
      layerPreviewFor(layerChildThreads([browserChild]), { phi: layerPhiHost(phiCalls) }),
    ),
  );
});

it.effect(
  "keeps a browser child out of a project that turned browser access off, while an ordinary thread still acts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const integrated = yield* servePreviewActions("mcp-project-override-host");
        const refused = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
          url: "http://example.test/child",
        });
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toEqual(
          expect.stringContaining("Agent browser access was turned off for this project."),
        );
        // Ordinary threads keep their own call-time behaviour.
        const parent = yield* callPreviewAs(invocation, "preview_open", {
          url: "http://example.test/parent",
        });
        expect(parent.isError).toBe(false);
        expect(integrated.map((action) => action.operation)).toEqual(["open"]);
      }),
    ).pipe(
      Effect.provide(
        layerPreviewFor(layerChildThreads([browserChild]), {
          settings: browserAccessSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project:mcp-test")]: { enableAgentBrowserAccess: false },
            },
          }),
        }),
      ),
    ),
);

it.effect("refuses a browser child's action when the project does not allow Phi", () => {
  const phiCalls: Array<{ operation: string; browserBackends: unknown }> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const integrated = yield* servePreviewActions("mcp-phi-disabled-host");
      const refused = yield* callPreviewAs(childInvocation(browserChild), "preview_open", {
        url: "http://example.test/child",
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toEqual(
        expect.stringContaining("Phi browsing was turned off for this project."),
      );
      expect(integrated).toEqual([]);
      expect(phiCalls).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      layerPreviewFor(layerChildThreads([browserChild]), {
        settings: browserAccessSettings({
          agentBrowserBackends: { enabled: ["integrated"], default: "integrated" },
        }),
        phi: layerPhiHost(phiCalls),
      }),
    ),
  );
});

it.effect("keeps preview actions inside the calling credential's own authority", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const actions = yield* servePreviewActions("mcp-preview-authority-client");
      // The server is resolved under the call's own scope, as the transport resolves it per request.
      const call = (scope: McpInvocationContext.McpInvocationScope, name: string, args: object) =>
        McpServer.McpServer.pipe(
          Effect.flatMap((server) => server.callTool({ name, arguments: args })),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const webReaderRefusal = expect.stringContaining("Browser agents and web-reading scouts");

      // An ordinary thread keeps acting as before.
      const parent = yield* call(invocation, "preview_open", { url: "http://example.test/parent" });
      expect(parent.isError).toBe(false);

      // A read-only agent's list has no browser action, so the capability on its credential is not enough.
      const reader = yield* call(
        { ...childInvocation(readerChild), endpointKey: "reader" },
        "preview_open",
        { url: "http://example.test/reader" },
      ).pipe(Effect.flip);
      expect(reader.message).toContain("not found");

      // Raw page code stays closed to a browser child, as it is on the managed browser endpoint.
      const evaluated = yield* call(childInvocation(browserChild), "preview_evaluate", {
        expression: "document.title",
      });
      expect(evaluated.isError).toBe(true);
      expect(textOf(evaluated)).toEqual(webReaderRefusal);

      // A client with no thread has no thread's browser to drive, so the tool is not listed to it.
      const external = yield* call(
        {
          ...invocation,
          thread: undefined,
          requestNamespace: "client:read-only",
          client: { sessionId: "read-only", label: "Claude Code", access: "read-only" },
        },
        "preview_open",
        { url: "http://example.test/external" },
      ).pipe(Effect.flip);
      expect(external.message).toContain("Tool 'preview_open' not found");

      expect(actions.map((action) => action.operation)).toEqual(["open"]);
    }),
  ).pipe(Effect.provide(layerPreviewFor(layerChildThreads([browserChild, readerChild])))),
);

it.effect("refuses a browser child once its own thread stopped running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const actions = yield* servePreviewActions("mcp-ended-browser-child");
      const opened = yield* server
        .callTool({ name: "preview_open", arguments: { url: "http://example.test/ended" } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            childInvocation(browserChild),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(opened.isError).toBe(true);
      expect(textOf(opened)).toEqual(
        expect.stringContaining("no longer owns an active thread run"),
      );
      expect(actions).toEqual([]);
    }),
  ).pipe(
    Effect.provide(
      layerPreviewFor(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
              agentTask: agentTaskBinding(browserChild),
            }),
        }),
      ),
    ),
  ),
);

it("keeps cross-tool routing out of the delegate_task description", () => {
  const description = OrchestratorToolkit.tools.delegate_task.description ?? "";
  expect(description).toContain("Start one child agent with only `task`");
  expect(description).toContain("Call `agent_roles` first");
  expect(description).toContain("Pass only `followup`");
  // Review rounds and polling are routed in the system text.
  expect(description).not.toContain("t3_thread_send");
  expect(description).not.toContain("Do not poll");
  expect(description).not.toContain("Prefer native");
});

it.effect("preserves not-captured telemetry in the snapshot MCP presentation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const captureStatus = { console: false, network: false, actionTimeline: false };
      yield* serveSnapshots("mcp-uncaptured", { ...snapshotResult, captureStatus });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        captureStatus,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

/**
 * A fixed fixture page: its controls, described as the server browser's tree and element list do,
 * so the test measures what an agent reads back from a real integrated-browser snapshot.
 */
const FIXTURE_CONTROLS = [
  { role: "button", name: "Save changes" },
  { role: "link", name: "Open the report" },
  { role: "textbox", name: "Search projects" },
  { role: "button", name: "New thread" },
  { role: "tab", name: "Settings" },
  { role: "checkbox", name: "Notify me" },
  { role: "menuitem", name: "Duplicate" },
  { role: "button", name: "Archive" },
  { role: "combobox", name: "Branch" },
  { role: "link", name: "Documentation" },
  { role: "button", name: "Invite a teammate" },
  { role: "switch", name: "Beta features" },
] as const;

const fixtureSnapshot = () => {
  const interactiveElements = FIXTURE_CONTROLS.map(({ role, name }, index) => ({
    tag: "unknown",
    role,
    name,
    selector: `aria-ref=t3-1-e${index + 1}`,
    x: 16,
    y: 40 + index * 32,
    width: 180,
    height: 24,
  }));
  return {
    ...snapshotResult,
    visibleText: "Welcome back. Your threads are up to date.",
    accessibilityTree: interactiveElements
      .map(
        (element) =>
          `  - ${element.role} "${element.name}" [ref=${element.selector.slice("aria-ref=".length)}] [box=${element.x},${element.y},${element.width},${element.height}]`,
      )
      .join("\n"),
    interactiveElements,
  };
};

it.effect("sends an agent one copy of the fixture page's elements, a third smaller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = fixtureSnapshot();
      yield* serveSnapshots("mcp-elements-once-client", fixture);

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, body] = snapshot.content;
      const text = body?.type === "text" ? body.text : "";
      // The tool used to send this whole snapshot, listing every element beside the tree's refs.
      const before = Buffer.byteLength(
        encodeJsonText({
          ...fixture,
          screenshot: {
            mimeType: "image/png",
            width: fixture.screenshot.width,
            height: fixture.screenshot.height,
          },
        }),
        "utf8",
      );
      const after = Buffer.byteLength(text, "utf8");
      // 2,526 bytes to 1,011 on this fixture: 60% less, and the row asks for at least a third.
      expect(after * 3).toBeLessThanOrEqual(before * 2);
      expect(decodeJsonText(text)).not.toHaveProperty("interactiveElements");
      expect(decodeJsonText(text)).toHaveProperty("accessibilityTree");
    }),
  ).pipe(Effect.provide(layerTest)),
);

// regression: #10501 keep preview snapshots usable by the agent

// regression: #13558 preview snapshots overflowed the agent's tool output
it.effect("bounds page text made of wide characters before dropping the tree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 20 },
        (_, i) => `- button "Button ${i}" [ref=t3-1-e${i}]`,
      ).join("\n");
      yield* serveSnapshots("mcp-wide-text-client", {
        ...snapshotResult,
        visibleText: "界".repeat(9_000),
        accessibilityTree,
      });

      const snapshot = yield* callSnapshot({ includeImage: false });

      const [, text, notice] = snapshot.content;
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly visibleText: string;
        readonly interactiveElements?: unknown;
      };
      expect(parsed.visibleText).toMatch(/^界+…$/);
      expect(parsed.interactiveElements).toBeUndefined();
      expect(notice?.type === "text" ? notice.text : "").toContain(
        "visibleText after 4000 characters",
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);
