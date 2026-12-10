import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PhiBrowser from "../preview/PhiBrowser.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-1");
const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (now: () => number) =>
  McpSessionRegistry.__testing
    .make({ now, livenessWindowMs: 100 })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, fakeHttpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

it.effect("gives a managed browser task the device tools only when agent device access is on", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const browserTask = (threadId: string, capabilities: ReadonlyArray<"preview" | "device">) =>
      registry.issue({
        threadId: ThreadId.make(threadId),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        capabilities: new Set(capabilities),
        toolProfile: "phi",
        agentRole: "browser",
        delegated: true,
        managedBrowser: true,
      });
    const withDevice = yield* browserTask("thread-browser-device", ["preview", "device"]);
    const withoutDevice = yield* browserTask("thread-browser-no-device", ["preview"]);
    const capabilitiesOf = (issued: typeof withDevice) =>
      registry
        .resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))
        .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])].sort()));

    expect(withDevice.config.endpoint).toBe("http://127.0.0.1:43123/mcp/browser");
    expect(yield* capabilitiesOf(withDevice)).toEqual(["device", "preview"]);
    expect(withDevice.config.listsDevice).toBe(true);
    expect(yield* capabilitiesOf(withoutDevice)).toEqual(["preview"]);
    expect(withoutDevice.config.listsDevice).toBe(false);
  }),
);

it.effect(
  "releases Phi resources when a credential expires and retains its session-start selection",
  () =>
    Effect.gen(function* () {
      let timestamp = 1000;
      const released: Array<string> = [];
      const releasedOnce = yield* Deferred.make<void>();
      const phi = PhiBrowser.PhiBrowser.of({
        availability: () => Effect.succeed("available"),
        hasTab: () => Effect.succeed(false),
        invoke: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        releaseSession: (id) =>
          Effect.sync(() => {
            released.push(id);
          }).pipe(Effect.andThen(Deferred.succeed(releasedOnce, undefined))),
      });
      const registry = yield* makeRegistry(() => timestamp).pipe(
        Effect.provideService(PhiBrowser.PhiBrowser, phi),
      );
      const issued = yield* registry.issue({
        threadId: ThreadId.make("phi-thread"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        browserBackends: { enabled: ["phi"], default: "phi" },
        phiBrowserSkillDirectory: "/fixture/phi",
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      const caller = yield* registry.resolve(token);
      expect(caller?.browserBackends).toEqual({ enabled: ["phi"], default: "phi" });
      expect(caller?.phiBrowserSkillDirectory).toBe("/fixture/phi");
      timestamp += 101;
      expect(yield* registry.resolve(token)).toBeUndefined();
      // Cleanup runs off the request path, so wait for it rather than assume it already ran.
      yield* Deferred.await(releasedOnce);
      expect(released).toEqual([issued.config.providerSessionId]);
    }),
);

it.effect(
  "releases an expired credential's Phi resources once and clears the mark on a trusted touch",
  () =>
    Effect.gen(function* () {
      let timestamp = 1000;
      const released = yield* Queue.unbounded<string>();
      const phi = PhiBrowser.PhiBrowser.of({
        availability: () => Effect.succeed("available"),
        hasTab: () => Effect.succeed(false),
        invoke: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        releaseSession: (id) => Queue.offer(released, id).pipe(Effect.asVoid),
      });
      const registry = yield* makeRegistry(() => timestamp).pipe(
        Effect.provideService(PhiBrowser.PhiBrowser, phi),
      );
      const threadId = ThreadId.make("phi-restore-thread");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

      timestamp += 101;
      expect(yield* registry.resolve(token)).toBeUndefined();
      expect(yield* registry.resolve(token)).toBeUndefined();
      expect(yield* Queue.take(released)).toBe(issued.config.providerSessionId);

      // The expired record stays so a trusted turn can restore it; expiring again releases again.
      yield* registry.touch(threadId);
      expect((yield* registry.resolve(token))?.thread.threadId).toBe(threadId);
      timestamp += 101;
      expect(yield* registry.resolve(token)).toBeUndefined();
      expect(yield* Queue.take(released)).toBe(issued.config.providerSessionId);
    }),
);

it.effect("denies a revoked credential at once while its Phi cleanup is still blocked", () =>
  Effect.gen(function* () {
    const releaseStarted = yield* Deferred.make<void>();
    const unblock = yield* Deferred.make<void>();
    const released = yield* Deferred.make<string>();
    const phi = PhiBrowser.PhiBrowser.of({
      availability: () => Effect.succeed("available"),
      hasTab: () => Effect.succeed(false),
      invoke: () => Effect.die("unused"),
      list: () => Effect.succeed([]),
      releaseSession: (id) =>
        Deferred.succeed(releaseStarted, undefined).pipe(
          Effect.andThen(Deferred.await(unblock)),
          Effect.andThen(Deferred.succeed(released, id)),
        ),
    });
    const registry = yield* makeRegistry(() => 1_000).pipe(
      Effect.provideService(PhiBrowser.PhiBrowser, phi),
    );
    const threadId = ThreadId.make("phi-stop-thread");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    // The stop returns while the browser is still being closed, and the token is already dead.
    yield* registry.revokeThread(threadId);
    yield* Deferred.await(releaseStarted);
    expect(yield* registry.resolve(token)).toBeUndefined();
    expect(yield* Deferred.isDone(released)).toBe(false);

    // A fresh credential can be issued without waiting on the old session's cleanup.
    yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });

    yield* Deferred.succeed(unblock, undefined);
    expect(yield* Deferred.await(released)).toBe(issued.config.providerSessionId);
  }),
);

it.effect(
  "mints a managed browser credential for the narrow endpoint, pinned to its selection",
  () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => 1_000);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-managed-browser"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        managedBrowser: true,
        taskBrowser: { backend: "phi", phiLane: "agents" },
        // Settings that would route a general task to the integrated browser change nothing.
        browserBackends: { enabled: ["integrated"], default: "integrated" },
        capabilities: new Set(["orchestration", "worktree", "device"]),
      });
      expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp/browser");
      expect(issued.config.managedBrowser).toBe(true);
      const resolved = yield* registry.resolve(
        issued.config.authorizationHeader.replace(/^Bearer\s+/, ""),
      );
      // It drives simulators as its device grant allows, and never orchestrates.
      expect(resolved?.capabilities).toEqual(new Set(["preview", "device"]));
      expect(resolved?.managedBrowser).toBe(true);
      expect(resolved?.browserBackends).toEqual({ enabled: ["phi"], default: "phi" });
    }),
);

it.effect(
  "gives a bounded-browser session a browser-run credential that ends with the session",
  () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => 1_000);
      const plain = yield* registry.issue({
        threadId: ThreadId.make("thread-no-browser-run"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      // Only the endpoint, which tells `t3 browser run` it is in an agent's thread.
      expect(plain.config.browserRunEnvironment).toEqual({
        T3_BROWSER_RUN_URL: "http://127.0.0.1:43123/mcp/browser-run",
      });
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-browser-run"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        toolProfile: "source-reader",
        agentRole: "reviewer",
        readOnly: true,
        boundedBrowser: true,
      });
      const environment = issued.config.browserRunEnvironment!;
      expect(environment.T3_BROWSER_RUN_URL).toBe("http://127.0.0.1:43123/mcp/browser-run");
      const runToken = environment.T3_BROWSER_RUN_TOKEN!;
      expect(`Bearer ${runToken}`).not.toBe(issued.config.authorizationHeader);
      const resolved = yield* registry.resolve(runToken);
      // The thread's identity and bounded grant, with no session endpoint and nothing but the browser.
      expect(resolved?.thread?.providerSessionId).toBe(issued.config.providerSessionId);
      expect(resolved?.browserRunCredential).toBe(true);
      expect(resolved?.boundedBrowser).toBe(true);
      expect(resolved?.endpointKey).toBeUndefined();
      expect(resolved?.capabilities).toEqual(new Set(["preview"]));
      yield* registry.revokeProviderSession(issued.config.providerSessionId);
      expect(yield* registry.resolve(runToken)).toBeUndefined();
    }),
);

it.effect("closes a thread's browser tabs and leaves its credential valid", () =>
  Effect.gen(function* () {
    const released: Array<string> = [];
    const releasedOnce = yield* Deferred.make<void>();
    const phi = PhiBrowser.PhiBrowser.of({
      availability: () => Effect.succeed("available"),
      hasTab: () => Effect.succeed(false),
      invoke: () => Effect.die("unused"),
      list: () => Effect.succeed([]),
      releaseSession: (id) =>
        Effect.sync(() => void released.push(id)).pipe(
          Effect.andThen(Deferred.succeed(releasedOnce, undefined)),
        ),
    });
    const registry = yield* makeRegistry(() => 1_000).pipe(
      Effect.provideService(PhiBrowser.PhiBrowser, phi),
    );
    const issue = (threadId: ThreadId) =>
      registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
    const task = yield* issue(ThreadId.make("phi-release-task"));
    yield* issue(ThreadId.make("phi-release-other"));

    yield* registry.releaseThreadBrowser(ThreadId.make("phi-release-task"));
    // Cleanup runs off the request path, so wait for it rather than assume it already ran.
    yield* Deferred.await(releasedOnce);

    expect(released).toEqual([task.config.providerSessionId]);
    expect(
      yield* registry.resolve(task.config.authorizationHeader.replace(/^Bearer\s+/, "")),
    ).toBeDefined();
  }),
);

it.effect.each([
  { webResearchTools: true, webFetchTools: undefined, expectedFetch: true },
  { webResearchTools: false, webFetchTools: undefined, expectedFetch: false },
  { webResearchTools: true, webFetchTools: false, expectedFetch: false },
])(
  "binds supplied web tools to the credential (web=$webResearchTools, fetch=$webFetchTools)",
  ({ webResearchTools, webFetchTools, expectedFetch }) =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => 1000);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("web"),
        providerInstanceId: ProviderInstanceId.make("pi"),
        delegated: true,
        toolProfile: "web-research",
        webResearchTools,
        ...(webFetchTools === undefined ? {} : { webFetchTools }),
      });
      const invocation = yield* registry.resolve(
        issued.config.authorizationHeader.replace(/^Bearer\s+/, ""),
      );
      expect(invocation?.webResearchTools).toBe(webResearchTools);
      expect(invocation?.webFetchTools).toBe(expectedFetch);
      expect(invocation?.endpointKey).toBe("research");
    }),
);

it.effect.each(["cancel", "expiry", "task-end"] as const)(
  "releases only the integrated task's tabs on %s",
  (reason) =>
    Effect.gen(function* () {
      const manager = yield* PreviewManager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      let timestamp = 1000;
      const registry = yield* makeRegistry(() => timestamp);
      const threadId = ThreadId.make("integrated-cleanup");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        managedBrowser: true,
      });
      const owner = `${environmentId}\u0000${issued.config.providerSessionId}\u0000${threadId}`;
      const owned = yield* manager.open({ threadId, automationOwner: owner, runtime: "server" });
      const foreign = yield* manager.open({
        threadId,
        automationOwner: "another-session",
        runtime: "server",
      });
      const ordinaryCredential = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const ordinary = yield* manager.open({
        threadId,
        runtime: "server",
        automationOwner: `${environmentId}\u0000${ordinaryCredential.config.providerSessionId}\u0000${threadId}`,
      });
      if (reason === "cancel") yield* registry.revokeThread(threadId);
      else if (reason === "task-end") yield* registry.releaseThreadBrowser(threadId);
      else {
        timestamp += 101;
        expect(
          yield* registry.resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, "")),
        ).toBeUndefined();
      }
      const event = yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(event[0]?.tabId).toBe(owned.tabId);
      expect((yield* manager.list({ threadId })).sessions.map((tab) => tab.tabId)).toEqual([
        foreign.tabId,
        ordinary.tabId,
      ]);
    }).pipe(
      Effect.provide(
        PreviewManager.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("releases an integrated task without depending on Phi cleanup", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const manager = yield* PreviewManager.PreviewManager;
    const events = yield* manager.subscribeEvents;
    const phi = PhiBrowser.PhiBrowser.of({
      availability: () => Effect.succeed("unreachable"),
      hasTab: () => Effect.succeed(false),
      invoke: () => Effect.die("unused"),
      list: () => Effect.succeed([]),
      releaseSession: (session) =>
        Effect.sync(() => {
          calls.push(session);
        }),
    });
    const registry = yield* makeRegistry(() => 1000).pipe(
      Effect.provideService(PhiBrowser.PhiBrowser, phi),
    );
    const threadId = ThreadId.make("independent-integrated-cleanup");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      managedBrowser: true,
    });
    yield* manager.open({
      threadId,
      runtime: "server",
      automationOwner: `${environmentId}\u0000${issued.config.providerSessionId}\u0000${threadId}`,
    });
    yield* registry.releaseThreadBrowser(threadId);
    yield* Stream.fromSubscription(events).pipe(
      Stream.filter((event) => event.type === "closed"),
      Stream.take(1),
      Stream.runDrain,
    );
    expect(calls).toEqual([]);
  }).pipe(
    Effect.provide(
      PreviewManager.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("puts each class on its endpoint and lists a bounded grant beside its tools", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1000);
    const reader = yield* registry.issue({
      threadId: ThreadId.make("bounded-reviewer"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      toolProfile: "source-reader",
      agentRole: "reviewer",
      readOnly: true,
      delegated: true,
      boundedBrowser: true,
    });
    expect(reader.config.endpoint).toBe("http://127.0.0.1:43123/mcp/reader");
    expect(reader.config.boundedBrowser).toBe(true);
    expect(reader.config.capabilities?.has("orchestration")).toBe(true);
    expect(reader.config.listsPreview).toBe(false);

    const worker = yield* registry.issue({
      threadId: ThreadId.make("plain-worker"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      toolProfile: "implementation",
      agentRole: "implementer",
      delegated: true,
    });
    expect(worker.config.endpoint).toBe("http://127.0.0.1:43123/mcp/editor");
    expect(worker.config.boundedBrowser).toBeUndefined();
    expect(worker.config.listsPreview).toBe(false);

    const lead = yield* registry.issue({
      threadId: ThreadId.make("bounded-lead"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      boundedBrowser: true,
    });
    expect(lead.config.endpoint).toBe("http://127.0.0.1:43123/mcp/editor");
    expect(lead.config.boundedBrowser).toBe(true);
    expect(lead.config.capabilities?.has("orchestration")).toBe(true);
  }),
);

it.effect.each(["cancel", "expiry"] as const)(
  "closes the session's bounded tabs on %s, leaving other sessions' tabs",
  (reason) =>
    Effect.gen(function* () {
      const manager = yield* PreviewManager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      let timestamp = 1000;
      const registry = yield* makeRegistry(() => timestamp);
      const threadId = ThreadId.make("bounded-cleanup");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        boundedBrowser: true,
      });
      const session = `${environmentId}\u0000${issued.config.providerSessionId}\u0000${threadId}`;
      const bounded = yield* manager.open({
        threadId,
        automationOwner: `${session}\u0000bounded`,
        runtime: "server",
      });
      const human = yield* manager.open({ threadId, runtime: "server" });
      const other = yield* manager.open({
        threadId,
        automationOwner: `${environmentId}\u0000other-session\u0000${threadId}\u0000bounded`,
        runtime: "server",
      });
      if (reason === "cancel") yield* registry.revokeThread(threadId);
      else {
        timestamp += 101;
        expect(
          yield* registry.resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, "")),
        ).toBeUndefined();
      }
      const event = yield* Stream.fromSubscription(events).pipe(
        Stream.filter((event) => event.type === "closed"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(event[0]?.tabId).toBe(bounded.tabId);
      expect((yield* manager.list({ threadId })).sessions.map((tab) => tab.tabId)).toEqual([
        human.tabId,
        other.tabId,
      ]);
    }).pipe(
      Effect.provide(
        PreviewManager.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
