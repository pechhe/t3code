import { expect, it } from "@effect/vitest";
import {
  type ChampionLearningContributor,
  type ChampionLearningEntry,
  type ChampionLearningRevision,
  type ChampionLearningSearchResult,
  type ChampionLearningTopicsResult,
  type OrchestratorMcpEnvironmentLink,
  OrchestratorMcpFailure,
  EnvironmentId,
  ProjectId,
  MessageId,
  type ChampionDetail,
  type ChampionModelDefaults,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as Champions from "../../../champions/ChampionService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ChampionsHandlers from "./handlers.ts";
import { ChampionsToolkit } from "./tools.ts";

const here = EnvironmentId.make("peach-live");
const box = EnvironmentId.make("peach-box");
const leadThread = ThreadId.make("thread:lead");
const workerThread = ThreadId.make("thread:worker");
const otherThread = ThreadId.make("thread:other");
const deepThread = ThreadId.make("thread:deep");

const shells = new Map([
  [
    leadThread,
    { ...liveThreadShell(leadThread), title: "Spec lead", agentTask: { role: "lead" } as never },
  ],
  [workerThread, { ...liveThreadShell(workerThread), agentTask: { role: "implementer" } as never }],
  [otherThread, { ...liveThreadShell(otherThread), title: "Other" }],
  [
    deepThread,
    {
      ...liveThreadShell(deepThread),
      agentTask: { role: "implementer" } as never,
      lineage: { parentThreadId: workerThread, relationshipToParent: "subagent" } as never,
    },
  ],
]);
shells.set(workerThread, {
  ...shells.get(workerThread)!,
  lineage: { parentThreadId: otherThread, relationshipToParent: "subagent" } as never,
});

const threadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: here,
  requestNamespace: `provider:${threadId}`,
  champion: true,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

/** How a peer link reaches this environment: the read-only `peer-threads` credential. */
const linkScope: McpInvocationContext.McpInvocationScope = {
  environmentId: box,
  requestNamespace: "client:link",
  thread: undefined,
  client: { sessionId: "link", label: "peach-live", access: "peer-threads", linked: true },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const learning = {
  id: "champion:gate",
  learningId: "learning:prefetch",
  expectedCurrentId: null,
  reason: "Observed",
  topic: "latency",
  plainSummary: "Warming the cache first makes the first screen quicker.",
  question: "What speeds up cold start?",
  conclusion: "Prefetching the manifest halves cold start.",
  attempts: [],
  evidence: [
    {
      source: "trace",
      evidence: "Cold start 2.1 s → 1.0 s",
      observedAt: "2026-11-07T00:00:00.000Z",
    },
  ],
  components: [],
  environment: "peach-box",
  applicability: "Web client",
  tradeoffs: "None seen",
  reviewAt: "2027-01-01T00:00:00.000Z",
  reviewConditions: [],
  versionConditions: [],
};

const detail: ChampionDetail = {
  champion: {
    id: "champion:gate",
    projectId: ProjectId.make("project:box"),
    name: "Gate",
    purpose: "Stay fast",
    schedule: { type: "interval", everyMs: 3600000 },
    models: { checks: { instanceId: ProviderInstanceId.make("codex"), model: "m" } },
    charter: {
      instructions: "Measure responsiveness. ".repeat(300),
    },
    lifecycle: "active",
    ownerThreadId: leadThread,
    setupThreadId: null,
    nextCheckAt: null,
    lastCheckAt: null,
    outstandingCheckId: null,
    attention: [],
    openFindingCount: 0,
    updatedAt: "2026-11-07T00:00:00.000Z",
  },
  latestSamples: [
    {
      metricId: "latency",
      name: "Response latency",
      version: 1,
      seriesId: "latency",
      unit: "ms",
      required: true,
      value: 100,
      status: "measured",
      health: "healthy",
      observedAt: "2026-11-07T00:00:00.000Z",
      collectedAt: "2026-11-07T00:00:00.000Z",
      revision: "a".repeat(40),
      staleAt: null,
    },
  ],
  metrics: [],
  findings: [],
};

const proof = {
  quote: "Yes, go ahead.",
  threadId: leadThread,
  threadTitle: "Spec lead",
  model: "m",
  messageId: MessageId.make("message:approval"),
  createdAt: "2026-11-07T00:01:00.000Z",
};
const fullLinkScope: McpInvocationContext.McpInvocationScope = {
  ...linkScope,
  client: {
    ...linkScope.client!,
    access: "full-access",
    senderThread: { environmentId: here, threadId: leadThread, title: "Spec lead" },
  },
};
const makeHarness = (options?: {
  readonly localSearch?: ChampionLearningSearchResult;
  readonly localTopics?: ChampionLearningTopicsResult;
  readonly links?: ReadonlyArray<OrchestratorMcpEnvironmentLink> | "failed";
  readonly peerSearch?: ReadonlyMap<
    EnvironmentId,
    ChampionLearningSearchResult | ChampionLearningTopicsResult | "failed" | "timeout"
  >;
  readonly withoutForwarding?: boolean;
}) => {
  const contributed: Array<ChampionLearningContributor> = [];
  const recorded: Array<unknown> = [];
  const forwarded: Array<{ environmentId: string; tool: string; params: unknown }> = [];
  const searched: Array<unknown> = [];
  const linkListings: Array<EnvironmentId> = [];
  const queried: Array<unknown> = [];
  const findingActions: Array<unknown> = [];
  const controls: Array<unknown> = [];
  const proposed: Array<unknown> = [];
  const measured: Array<{ caller: unknown; input: unknown }> = [];
  const upserted: Array<{ readonly models?: unknown }> = [];
  let defaults: ChampionModelDefaults = {};
  const revision = (input: { readonly id: string }) =>
    ({
      ...input,
      id: "revision:1",
      championId: input.id,
      projectId: "project:box",
      recordedAt: "2026-11-07T00:00:00.000Z",
      supersedes: null,
      applicabilityState: "current",
      isCurrent: true,
    }) as unknown as ChampionLearningRevision;
  const service = Layer.mock(Champions.ChampionService)({
    // The lead thread owns this champion; every other caller contributes.
    get: () => Effect.succeed(detail),
    recordLearning: (_caller, input) =>
      Effect.sync(() => {
        recorded.push(input);
        return revision(input);
      }),
    contributeLearning: (contributor, input) =>
      Effect.sync(() => {
        contributed.push(contributor);
        return { ...revision(input), contribution: contributor };
      }),
    learningSearch: (input) =>
      Effect.sync(() => {
        searched.push(input);
        const page = options?.localSearch;
        return {
          learnings: [...(page?.learnings ?? [])],
          total: page?.total ?? 0,
          nextCursor: page?.nextCursor ?? null,
        };
      }),
    learningTopics: () => Effect.succeed({ topics: [...(options?.localTopics?.topics ?? [])] }),
    learningQuery: (input) =>
      Effect.sync(() => {
        queried.push(input);
        return {
          revisions: [],
          nextCursor: null,
          receiptId: "receipt:1",
          retrievedAt: "2026-11-07T00:00:00.000Z",
        };
      }),
    findingAction: (input, approval) =>
      Effect.sync(() => {
        findingActions.push({ input, approval });
        return detail;
      }),
    setLifecycle: (input) =>
      Effect.sync(() => {
        controls.push(input);
        return detail;
      }),
    changeMetrics: (input) =>
      Effect.sync(() => {
        proposed.push(input);
        return detail;
      }),
    startMeasurementFromOwner: (caller, input) =>
      Effect.sync(() => {
        measured.push({ caller, input });
        return {
          ...input,
          workId: `champion-measurement:${input.measurementId}`,
          attemptId: `${input.measurementId}:1`,
          createdAt: "2026-11-13T00:00:00.000Z",
          state: "planned",
          admission: null,
        } as const;
      }),
    modelDefaults: Effect.sync(() => defaults),
    setModels: (input) =>
      Effect.sync(() => {
        defaults = input;
        return defaults;
      }),
    upsert: (input) =>
      Effect.sync(() => {
        upserted.push(input);
        return { ...detail, champion: { ...detail.champion, models: input.models } };
      }),
    verifyApproval: () => Effect.succeed(proof),
    runtimeState: () => Effect.succeed({ attempts: [] }),
  });
  const failed = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Unavailable",
  });
  const forwarding = Layer.mock(PeerForwarding.PeerForwarding)({
    links: (scope) =>
      Effect.suspend(() => {
        linkListings.push(scope.environmentId);
        return options?.links === "failed"
          ? Effect.fail(failed)
          : Effect.succeed({
              environmentId: scope.environmentId,
              links: options?.links ?? [],
              notListed: "",
            });
      }),
    call: (_scope, tool, environmentId, params) =>
      Effect.suspend(() => {
        forwarded.push({ environmentId, tool: tool.name, params });
        const page = options?.peerSearch?.get(environmentId);
        if (page === "timeout") return Effect.never;
        if (page === "failed") return Effect.fail(failed);
        const result =
          tool.name === "t3_champions_control" || tool.name === "t3_champions_finding_action"
            ? detail
            : (page ?? { forwarded: true });
        return Effect.succeed(result as never);
      }),
  });
  const layer = McpHttpServer.toolkitRegistration(ChampionsToolkit, ChampionsHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
      }),
    ),
    Layer.provideMerge(service),
    Layer.provide(options?.withoutForwarding === true ? Layer.empty : forwarding),
  );
  return {
    contributed,
    recorded,
    forwarded,
    linkListings,
    searched,
    queried,
    findingActions,
    controls,
    proposed,
    measured,
    upserted,
    layer,
  };
};
const harness = Effect.sync(() => makeHarness());

const call = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.map((result) => ({
      isError: result.isError === true,
      text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const searchTool = "t3_champions_learning_search";
const { expectedCurrentId: _expectedCurrentId, ...learningContent } = learning;
const learn = (id: string, recordedAt: string, plainSummary: string): ChampionLearningEntry => ({
  revision: {
    ...learningContent,
    id,
    championId: detail.champion.id,
    projectId: detail.champion.projectId,
    recordedAt,
    supersedes: null,
    applicabilityState: "current",
    isCurrent: true,
  },
  championName: detail.champion.name,
  plainSummary,
  confirmation: null,
  due: false,
  earlierRevisions: 0,
});
const localHit = learn("revision:shared", "2026-11-08T00:00:00.000Z", "Warm the cache.");
const remoteHit = learn("revision:shared", "2026-11-07T00:00:00.000Z", "Prefetch the manifest.");
const newestHit = learn("revision:newest", "2026-11-09T00:00:00.000Z", "Warm the cache.");
const localPage = { learnings: [localHit], total: 3, nextCursor: "1" };
const remotePage = { learnings: [newestHit, remoteHit, remoteHit], total: 4, nextCursor: "2" };
const peerLink = (
  environmentId: EnvironmentId,
  status: OrchestratorMcpEnvironmentLink["status"] = "reachable",
) => ({
  environmentId,
  label: environmentId === box ? "Peach Box" : environmentId,
  status,
  access: "read-only" as const,
  expiresAt: "2027-01-01T00:00:00.000Z",
  lastError: null,
});
const searchScope = threadScope(leadThread);

it.effect("ranks linked search hits with local hits and tags and deduplicates them by source", () =>
  Effect.gen(function* () {
    const h = makeHarness({
      localSearch: localPage,
      links: [peerLink(box)],
      peerSearch: new Map([[box, remotePage]]),
    });
    const search = yield* call(searchTool, searchScope, { query: "manifest", limit: 3 }).pipe(
      Effect.provide(h.layer),
    );
    expect(search.isError).toBe(false);
    const tags = { environmentId: box, environmentLabel: "Peach Box" };
    expect(JSON.parse(search.text)).toEqual({
      learnings: [{ ...remoteHit, ...tags }, { ...newestHit, ...tags }, localHit],
      total: 7,
      nextCursor: null,
    });
  }),
);

it.effect(
  "keeps healthy and local hits when another peer fails or times out and skips unreachable links",
  () =>
    Effect.gen(function* () {
      const offline = EnvironmentId.make("offline");
      const failed = EnvironmentId.make("failed");
      const slow = EnvironmentId.make("slow");
      const h = makeHarness({
        localSearch: localPage,
        links: [peerLink(offline, "unreachable"), peerLink(failed), peerLink(slow), peerLink(box)],
        peerSearch: new Map<EnvironmentId, ChampionLearningSearchResult | "failed" | "timeout">([
          [failed, "failed"],
          [slow, "timeout"],
          [box, remotePage],
        ]),
      });
      const search = yield* call(searchTool, searchScope, { limit: 2 }).pipe(
        Effect.provide(h.layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust("8 seconds");
      const result = yield* Fiber.join(search);
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toEqual({
        learnings: [{ ...newestHit, environmentId: box, environmentLabel: "Peach Box" }, localHit],
        total: 7,
        nextCursor: null,
      });
      expect(h.forwarded.map(({ environmentId }) => environmentId).sort()).toEqual(
        [box, failed, slow].sort(),
      );
    }),
);

it.effect("uses only local results if link discovery fails or forwarding is not installed", () =>
  Effect.gen(function* () {
    for (const withoutForwarding of [false, true]) {
      const h = makeHarness({ localSearch: localPage, links: "failed", withoutForwarding });
      const result = yield* call(searchTool, searchScope, {}).pipe(Effect.provide(h.layer));
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toEqual(localPage);
      expect(h.linkListings).toEqual(withoutForwarding ? [] : [here]);
    }
  }),
);

it.effect(
  "does not fan out for peer clients, disabled links, a local cursor or a named local target",
  () =>
    Effect.gen(function* () {
      const h = makeHarness({
        localSearch: localPage,
        links: [peerLink(box)],
        peerSearch: new Map([[box, remotePage]]),
      });
      yield* Effect.gen(function* () {
        const peerOnly = { ...linkScope, client: { ...linkScope.client!, linked: false } };
        const localCalls = [
          call(searchTool, peerOnly, {}),
          call(searchTool, fullLinkScope, {}),
          call(searchTool, { ...searchScope, linkedEnvironments: false }, {}),
          call(searchTool, searchScope, { cursor: "1" }),
          call(searchTool, searchScope, { environmentId: here }),
        ];
        for (const invoke of localCalls) {
          const result = yield* invoke;
          expect(result.isError).toBe(false);
          expect(JSON.parse(result.text)).toEqual(localPage);
        }
        expect(h.linkListings).toEqual([]);
        expect(h.forwarded).toEqual([]);
        expect(h.searched).toContainEqual({ cursor: "1" });
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect("routes a named peer alone and keeps receipt queries local", () =>
  Effect.gen(function* () {
    const h = makeHarness({
      localSearch: localPage,
      links: [peerLink(box)],
      peerSearch: new Map([[box, remotePage]]),
    });
    yield* Effect.gen(function* () {
      const result = yield* call(searchTool, searchScope, { environmentId: box, cursor: "2" });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toEqual(remotePage);
      const lookup = { action: "query", id: detail.champion.id, topic: "latency" };
      const query = yield* call(searchTool, searchScope, lookup);
      expect(JSON.parse(query.text).receiptId).toBe("receipt:1");
      const remoteQuery = yield* call(searchTool, searchScope, { ...lookup, environmentId: box });
      expect(remoteQuery.text).toContain("capability_denied");
      expect(h.queried).toHaveLength(1);
      expect(h.searched).toEqual([]);
      expect(h.linkListings).toEqual([]);
      expect(h.forwarded).toEqual([
        { environmentId: box, tool: searchTool, params: { environmentId: box, cursor: "2" } },
      ]);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("merges topics newest first, tagging only the linked rows", () =>
  Effect.gen(function* () {
    const local = {
      championId: detail.champion.id,
      championName: detail.champion.name,
      topic: "latency",
      learnings: 1,
      latestAt: localHit.revision.recordedAt,
    };
    const remote = { ...local, learnings: 2, latestAt: newestHit.revision.recordedAt };
    const h = makeHarness({
      localTopics: { topics: [local] },
      links: [peerLink(box)],
      peerSearch: new Map([[box, { topics: [remote] }]]),
    });
    const result = yield* call(searchTool, searchScope, { action: "topics" }).pipe(
      Effect.provide(h.layer),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({
      topics: [{ ...remote, environmentId: box, environmentLabel: "Peach Box" }, local],
    });
  }),
);

it.effect("gets full Champion configuration and latest samples by id", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const result = yield* call("t3_champions_get", threadScope(leadThread), {
      id: detail.champion.id,
    }).pipe(Effect.provide(h.layer));
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual(detail);
  }),
);

it.effect(
  "reads and sets the machine's Champion models, and a Champion's own override round-trips",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Effect.gen(function* () {
        const codex = { instanceId: ProviderInstanceId.make("codex"), model: "m" };
        const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "n" };
        const none = yield* call("t3_champions_models", threadScope(leadThread), {});
        expect(JSON.parse(none.text)).toEqual({});

        const set = yield* call("t3_champions_models", threadScope(leadThread), {
          checks: { model: codex, backup: claude },
        });
        expect(JSON.parse(set.text)).toEqual({ checks: { model: codex, backup: claude } });
        // A slot left out stays as it was.
        const advice = yield* call("t3_champions_models", threadScope(leadThread), {
          advice: { model: claude },
        });
        expect(JSON.parse(advice.text)).toEqual({
          checks: { model: codex, backup: claude },
          advice: { model: claude },
        });
        const read = yield* call("t3_champions_models", threadScope(leadThread), {});
        expect(JSON.parse(read.text)).toEqual(JSON.parse(advice.text));

        const upsert = yield* call("t3_champions_upsert", threadScope(leadThread), {
          id: detail.champion.id,
          projectId: detail.champion.projectId,
          name: "Gate",
          purpose: "Stay fast",
          schedule: { type: "interval", everyMs: 3600000 },
          charter: detail.champion.charter,
          models: { advice: claude },
        });
        expect(upsert.isError).toBe(false);
        expect(JSON.parse(upsert.text).champion.models).toEqual({ advice: claude });
        expect(h.upserted).toHaveLength(1);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect(
  "a linked environment reads learnings and passes on an orchestrating thread's contribution, and nothing else",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Effect.gen(function* () {
        const search = yield* call("t3_champions_learning_search", linkScope, {
          action: "search",
          query: "manifest",
        });
        expect(search.isError).toBe(false);
        expect(h.searched).toEqual([{ query: "manifest" }]);

        const refusedWrite = yield* call("t3_champions_control", linkScope, {
          action: "run_check",
          id: "champion:gate",
        });
        expect(refusedWrite.isError).toBe(true);
        expect(refusedWrite.text).toContain("capability_denied");
        // Peers keep the same abilities they had: a plain search only, never the
        // receipt-retaining lookup, and no runtime state through get.
        const refusedReceipt = yield* call("t3_champions_learning_search", linkScope, {
          action: "query",
          id: "champion:gate",
          topic: "latency",
        });
        expect(refusedReceipt.text).toContain("capability_denied");
        expect(h.queried).toEqual([]);
        const refusedInclude = yield* call("t3_champions_get", linkScope, {
          id: "champion:gate",
          include: "runtime_state",
        });
        expect(refusedInclude.text).toContain("capability_denied");

        // A link must name the thread it authenticated.
        const bare = yield* call("t3_champions_record_learning", linkScope, learning);
        expect(bare.text).toContain("capability_denied");
        const fromLead = yield* call("t3_champions_record_learning", linkScope, {
          ...learning,
          forwardedFrom: {
            environmentId: here,
            threadId: leadThread,
            threadTitle: "Spec lead",
            role: "lead",
          },
        });
        expect(fromLead.isError).toBe(false);
        expect(h.contributed).toEqual([
          {
            environmentId: here,
            threadId: leadThread,
            threadTitle: "Spec lead",
            role: "lead",
            environmentLabel: "peach-live",
            linkSessionId: "link",
          },
        ]);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect("a lead and a delegated worker forward a contribution with their own identity", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      const worker = yield* call("t3_champions_record_learning", threadScope(workerThread), {
        ...learning,
        environmentId: box,
      });
      expect(worker.text).not.toContain("capability_denied");
      expect(h.forwarded).toHaveLength(1);

      // A model cannot claim to be another thread.
      const spoofed = yield* call("t3_champions_record_learning", threadScope(leadThread), {
        ...learning,
        environmentId: box,
        forwardedFrom: {
          environmentId: here,
          threadId: "thread:other",
          threadTitle: null,
          role: "lead",
        },
      });
      expect(spoofed.text).toContain("invalid_request");

      yield* call("t3_champions_record_learning", threadScope(leadThread), {
        ...learning,
        environmentId: box,
      });
      expect(h.forwarded.slice(1)).toEqual([
        {
          environmentId: box,
          tool: "t3_champions_record_learning",
          params: expect.objectContaining({
            environmentId: box,
            forwardedFrom: {
              environmentId: here,
              threadId: leadThread,
              threadTitle: "Spec lead",
              role: "lead",
            },
          }),
        },
      ]);

      yield* call("t3_champions_learning_search", threadScope(workerThread), {
        action: "search",
        query: "manifest",
        environmentId: box,
      });
      expect(h.forwarded.at(-1)).toMatchObject({
        environmentId: box,
        tool: "t3_champions_learning_search",
      });
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("the owner records its own learning and any other orchestrating thread contributes", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      // A delegated worker retains the receipt that admits an investigation, as any editor does.
      const workerQuery = yield* call("t3_champions_learning_search", threadScope(workerThread), {
        action: "query",
        id: "champion:gate",
        topic: "latency",
      });
      expect(workerQuery.text).not.toContain("capability_denied");
      expect(h.queried).toHaveLength(1);

      // A plain search keeps its limit of 50; only the query action is capped at 20.
      const wide = yield* call("t3_champions_learning_search", threadScope(workerThread), {
        limit: 50,
      });
      expect(wide.isError).toBe(false);
      const wideQuery = yield* call("t3_champions_learning_search", threadScope(leadThread), {
        action: "query",
        id: "champion:gate",
        topic: "latency",
        limit: 21,
      });
      expect(wideQuery.text).toContain("invalid_request");
      expect(h.queried).toHaveLength(1);

      // A plain search writes nothing; only the query action retains a receipt.
      yield* call("t3_champions_learning_search", threadScope(leadThread), {
        action: "search",
        query: "manifest",
      });
      expect(h.queried).toHaveLength(1);
      yield* call("t3_champions_learning_search", threadScope(leadThread), {
        action: "query",
        id: "champion:gate",
        topic: "latency",
      });
      expect(h.queried.at(-1)).toEqual(
        expect.objectContaining({ id: "champion:gate", topic: "latency" }),
      );

      // get can fold in runtime state for a local caller.
      const runtime = yield* call("t3_champions_get", threadScope(leadThread), {
        id: "champion:gate",
        include: "runtime_state",
      });
      expect(runtime.isError).toBe(false);

      const owner = yield* call("t3_champions_record_learning", threadScope(leadThread), learning);
      expect(owner.isError).toBe(false);
      expect(h.recorded).toHaveLength(1);
      expect(h.contributed).toEqual([]);

      const contributor = yield* call("t3_champions_record_learning", threadScope(otherThread), {
        ...learning,
        learningId: "learning:other",
      });
      expect(contributor.isError).toBe(false);
      expect(h.recorded).toHaveLength(1);
      expect(h.contributed).toEqual([
        expect.objectContaining({ threadId: otherThread, threadTitle: "Other" }),
      ]);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect(
  "finding_action guards each action by its own rule and names the caller for approval",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Effect.gen(function* () {
        yield* call("t3_champions_finding_action", threadScope(leadThread), {
          action: "resolve_decision",
          id: "champion:gate",
          findingId: "finding:1",
          decisionId: "decision:1",
          reason: "Yes",
          approvalQuote: "yes do it",
        });
        expect(h.findingActions).toEqual([
          {
            input: expect.objectContaining({
              action: "resolve_decision",
              decisionId: "decision:1",
            }),
            approval: { threadId: leadThread, quote: "yes do it" },
          },
        ]);

        // A case closes its finding with verify; dismiss and reopen go through the same path.
        yield* call("t3_champions_finding_action", threadScope(leadThread), {
          action: "verify",
          id: "champion:gate",
          findingId: "finding:1",
          reason: "Fixed and confirmed on main.",
        });
        expect(h.findingActions[1]).toMatchObject({ input: { action: "verify" } });

        // The repair pipeline's actions are refused, naming the case flow.
        for (const action of ["decision", "diagnosis", "reroute", "spec"]) {
          const refused = yield* call("t3_champions_finding_action", threadScope(leadThread), {
            action,
            id: "champion:gate",
            findingId: "finding:1",
            reason: "x",
          });
          expect(refused.isError, action).toBe(true);
          expect(refused.text).toContain("opens a case for it in Henry's Inbox");
        }
        expect(h.findingActions).toHaveLength(2);
        // Removed tools are gone.
        for (const tool of ["t3_champions_investigation", "t3_champions_synthesize"]) {
          const gone = yield* Effect.flip(call(tool, threadScope(leadThread), {}));
          expect(gone).toMatchObject({ message: `Tool '${tool}' not found` });
        }
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect("a Champion check or setup from a thread at the delegation limit is refused", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      for (const action of ["run_check", "setup"]) {
        const refused = yield* call("t3_champions_control", threadScope(deepThread), {
          action,
          id: "champion:gate",
        });
        expect(refused.text).toContain("delegation limit");
      }
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("allows Champion writes over full-access links while refusing read-only links", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      const input = { id: "champion:gate", action: "pause" };
      const denied = yield* call("t3_champions_control", linkScope, input);
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain("capability_denied");
      expect(h.controls).toEqual([]);
      const allowed = yield* call(
        "t3_champions_control",
        {
          ...linkScope,
          client: { ...linkScope.client!, access: "full-access" },
        },
        input,
      );
      expect(allowed.text).not.toContain("capability_denied");
      expect(allowed.isError, allowed.text).toBe(false);
      expect(h.controls).toEqual([{ id: "champion:gate", lifecycle: "paused" }]);
      const remote = yield* call("t3_champions_control", threadScope(leadThread), {
        ...input,
        environmentId: box,
      });
      expect(remote.isError).toBe(false);
      expect(h.forwarded).toMatchObject([{ tool: "t3_champions_control", environmentId: box }]);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect(
  "forwards verified person-typed approvals and accepts them only from a full-access link with a source thread",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Effect.gen(function* () {
        const input = {
          id: "champion:gate",
          findingId: "finding:1",
          action: "resolve_decision",
          decisionId: "decision:1",
          reason: "Ship it.",
          approvalQuote: proof.quote,
        };
        const remote = yield* call("t3_champions_finding_action", threadScope(leadThread), {
          ...input,
          environmentId: box,
        });
        expect(remote.isError, remote.text).toBe(false);
        expect(h.forwarded[0]!.params).toMatchObject({ forwardedApproval: proof });
        for (const scope of [
          threadScope(leadThread),
          linkScope,
          { ...fullLinkScope, client: { ...fullLinkScope.client!, senderThread: undefined } },
          { ...fullLinkScope, client: { ...fullLinkScope.client!, linked: false } },
        ]) {
          const denied = yield* call("t3_champions_finding_action", scope, {
            ...input,
            forwardedApproval: proof,
          });
          expect(denied.isError).toBe(true);
        }
        expect(h.findingActions).toEqual([]);
        const allowed = yield* call("t3_champions_finding_action", fullLinkScope, {
          ...input,
          forwardedApproval: proof,
        });
        expect(allowed.isError, allowed.text).toBe(false);
        expect(h.findingActions).toMatchObject([
          {
            approval: {
              forwarded: { ...proof, sourceEnvironment: { id: here, label: "peach-live" } },
            },
          },
        ]);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect(
  "runs Champion writes for an orchestrating thread in a linked environment, but never a Champion's own calls",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Effect.gen(function* () {
        const dismiss = {
          action: "dismiss",
          id: "champion:gate",
          findingId: "finding:1",
          reason: "Stale",
        };
        const edit = {
          action: "edit",
          id: "champion:gate",
          metrics: [],
          retires: ["m"],
          reason: "Tidy",
        };
        const full = {
          ...linkScope,
          client: { ...linkScope.client!, access: "full-access" as const },
        };
        // Over a full-access link a non-owner cancels as the Champion page does; a read-only link is refused.
        yield* call("t3_champions_finding_action", full, dismiss);
        expect((yield* call("t3_champions_metrics", full, edit)).isError).toBe(false);
        expect(h.findingActions).toHaveLength(1);
        expect(h.proposed).toHaveLength(1);
        for (const [tool, args] of [
          ["t3_champions_finding_action", dismiss],
          ["t3_champions_metrics", edit],
        ] as const)
          expect((yield* call(tool, linkScope, args)).text).toContain("capability_denied");
        expect(h.findingActions).toHaveLength(1);
        // From a thread here, environmentId sends the call on; a Champion's own acts never leave.
        yield* call("t3_champions_finding_action", threadScope(leadThread), {
          ...dismiss,
          environmentId: box,
        });
        yield* call("t3_champions_metrics", threadScope(leadThread), {
          ...edit,
          environmentId: box,
        });
        expect(h.forwarded.map(({ tool }) => tool)).toEqual([
          "t3_champions_finding_action",
          "t3_champions_metrics",
        ]);
        for (const refused of [
          {
            tool: "t3_champions_metrics",
            args: { action: "submit", metrics: [], reason: "x", environmentId: box },
          },
        ]) {
          const result = yield* call(refused.tool, threadScope(leadThread), refused.args);
          expect(result.isError, refused.tool).toBe(true);
        }
        expect(h.forwarded).toHaveLength(2);
      }).pipe(Effect.provide(h.layer));
    }),
);

it.effect("starts a measurement only as the calling thread, never for a linked environment", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      const args = {
        id: "champion:gate",
        checkId: "check:1",
        measurementId: "browser-1",
        role: "browser",
        sourceRevision: "a".repeat(40),
        metrics: [{ metricId: "coverage", version: 1 }],
      };
      expect((yield* call("t3_champions_measurement", threadScope(leadThread), args)).isError).toBe(
        false,
      );
      expect(h.measured).toMatchObject([{ caller: { threadId: leadThread }, input: args }]);
      // A short or ambiguous revision never reaches the service.
      for (const bad of [{ sourceRevision: "abc123" }, { metrics: [] }, { role: "implementer" }]) {
        const exit = yield* Effect.exit(
          call("t3_champions_measurement", threadScope(leadThread), { ...args, ...bad }),
        );
        expect(exit._tag, JSON.stringify(bad)).toBe("Failure");
      }
      // A linked environment is an outside client, so the measurement tool is not listed to it:
      // the call is refused as unknown before it can reach the service.
      const linked = yield* Effect.flip(call("t3_champions_measurement", linkScope, args));
      expect(linked).toMatchObject({
        message: "Tool 't3_champions_measurement' not found",
      });
      expect(h.measured).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  }),
);

it.effect("finding_action accepts verification reasons longer than 500 characters", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const longReason = "Verified fix across all affected paths: " + "a".repeat(760);
    yield* Effect.gen(function* () {
      const result = yield* call("t3_champions_finding_action", threadScope(leadThread), {
        id: "champion:gate",
        findingId: "finding:1",
        action: "verify",
        reason: longReason,
      });
      expect(result.isError).toBe(false);
    }).pipe(Effect.provide(h.layer));
  }),
);
