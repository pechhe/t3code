import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type Project as T3Project,
  type ForgeHomeNoteKind,
} from "@t3tools/contracts";
import { DEFAULT_WEAVE_ORIGIN } from "@t3tools/shared/weaveOrigins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as NodeUtil from "node:util";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ForgeHome from "./ForgeHome.ts";
import { weaveHomeWithOwnerCard, weaveHomeWithStuckLine } from "./ForgeHome.weaveFixtures.ts";
import * as WeaveAgentConnections from "./WeaveAgentConnections.ts";

const origin = "https://weave.example.test";
/** Tags the thread-side ids of notes this Weave records. */
const tag = ForgeHome.weaveNoteTag(origin);
const delegation = `yshqd_${"d".repeat(43)}`;
const environmentId = EnvironmentId.make("environment-t3");
const leadThread = ThreadId.make("mcp:thread-lead");
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const item = (number: number, title = `Spec ${number}`) => ({
  id: `item-${number}`,
  number,
  title,
  status: "landed",
});
const card = {
  bodyRevision: 3,
  published: [{ repository: "pechhe/yardsmith", revision: "abc" }],
  reviewRunId: "run-1",
};
const acceptance = {
  kind: "acceptance",
  spec: {
    ...item(4071),
    readiness: {
      rows: [{ rowId: "r1", text: "Home lists today first", verdict: "met", evidence: "seen" }],
      staging: { state: "carried" },
      checks: [
        { label: "Deployed on staging", met: true },
        { label: "1 of 1 rows met", met: true },
        { label: "No blocking finding", met: true },
        { label: "Gate: No gate", met: null },
      ],
    },
    undecidedFindings: [],
    personFindings: [],
    reviewSummary: "Home opens on today's routes.",
    tryIt: "staging /home",
    card,
  },
};
const homeValue = {
  needsYou: [acceptance],
  stuck: [
    {
      kind: "review_missing",
      spec: item(3180),
      blocker: "no review",
      fix: "re-run it",
      since: "t",
      prompt: "Re-run the review of #3180",
    },
  ],
  inProgress: [{ spec: item(4062), liveLead: true }],
  count: 2,
};

const makeHarness = Effect.gen(function* () {
  const stored = new Map<string, Uint8Array>();
  const weave = {
    calls: [] as Array<{ url: string; auth: string; body: Record<string, unknown> }>,
    unreachable: false,
    status: 200,
    /** Runs before each answer; a test holds a call here to interleave passes. */
    hold: (_body: Record<string, unknown>): Effect.Effect<void> => Effect.void,
    /** Answers one call; tests replace it. */
    answer: (body: Record<string, unknown>): { status: number; json: unknown } =>
      body.action === "notes"
        ? { status: 400, json: { error: "action_invalid" } }
        : body.action === "home"
          ? { status: 200, json: { status: "succeeded", value: homeValue } }
          : { status: 200, json: { status: "succeeded", value: {} } },
  };
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (weave.unreachable)
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "unreachable" }),
        });
      const body = parseJson(
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
      ) as Record<string, unknown>;
      // An agent's exchange and MCP calls go to Weave too; they are not Forge decisions.
      const path = new URL(request.url).pathname;
      if (path === "/api/mcp/agents")
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              token: `yshqa_${"t".repeat(43)}`,
              expiresAt: "2099-01-01T00:00:00.000Z",
              agent: { executingAgentId: "agent:1", role: "lead", model: "m" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      if (path === "/api/mcp")
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      weave.calls.push({ url: request.url, auth: request.headers.authorization ?? "", body });
      yield* weave.hold(body);
      const answer =
        weave.status === 200 ? weave.answer(body) : { status: weave.status, json: { error: "x" } };
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(answer.json), { status: answer.status }),
      );
    }),
  );
  const world = {
    projects: [] as T3Project[],
    launches: [] as ThreadLaunch.ThreadLaunchInput[],
    launchAttempts: [] as ThreadLaunch.ThreadLaunchInput[],
    sendAttempts: [] as string[],
    /** Every message id written, with its thread, by sends and launches alike. */
    messages: [] as Array<{ threadId: string; messageId: string }>,
    failAfterSend: false,
    failBeforeSend: false,
    /** Runs inside a send before it commits, so a test can hold one mid-flight. */
    holdBeforeSend: Effect.void as Effect.Effect<void>,
    failAfterLaunch: false,
    refuseLaunch: false,
    sent: [] as Array<{ threadId: string; commandId: string; text: string }>,
    shell: { deletedAt: null, archivedAt: null, projectId: ProjectId.make("project-1") } as Record<
      string,
      unknown
    > | null,
  };
  const logs: string[] = [];
  const logLayer = Logger.layer(
    [Logger.make(({ message }) => void logs.push(NodeUtil.inspect(message, { depth: 10 })))],
    { mergeWithExisting: false },
  );
  const platform = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    Layer.succeed(HttpClient.HttpClient, client),
    Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        get: (name) => Effect.sync(() => Option.fromNullishOr(stored.get(name))),
        set: (name, value) => Effect.sync(() => void stored.set(name, value)),
        create: (name, value) => Effect.sync(() => void stored.set(name, value)),
        getOrCreateRandom: () => Effect.die("unused"),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      } as ServerSecretStore.ServerSecretStore["Service"]),
    ),
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(environmentId),
      } as ServerEnvironment.ServerEnvironment["Service"]),
    ),
  );
  // T3's own Weave connection: decisions go out with the delegation it stores.
  const deps = Layer.mergeAll(
    platform,
    ServerSettings.layerTest({ defaultRuntimeMode: "full-access" }),
    WeaveAgentConnections.layer.pipe(Layer.provide(platform)),
    // Models the command receipt boundary: attempts remain visible even when a retry replays a receipt.
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed((id.startsWith("build-note:") ? null : world.shell) as never),
      getReceipt: (commandId) =>
        Effect.succeed(
          Option.map(
            Option.fromNullishOr(world.sent.find((sent) => sent.commandId === commandId)),
            (sent) => ({ commandId, threadId: sent.threadId, status: "accepted" }) as never,
          ),
        ),
      sendToThread: (input) =>
        Effect.gen(function* () {
          world.sendAttempts.push(input.commandId);
          if (world.failBeforeSend) {
            world.failBeforeSend = false;
            return yield* Effect.die("process stopped before the send committed");
          }
          yield* world.holdBeforeSend;
          world.messages.push({ threadId: input.threadId, messageId: input.messageId });
          if (!world.sent.some((sent) => sent.commandId === input.commandId))
            world.sent.push({
              threadId: input.threadId,
              commandId: input.commandId,
              text: input.text,
            });
          if (world.failAfterSend) {
            world.failAfterSend = false;
            return yield* Effect.die("process stopped after the send committed");
          }
          return {} as never;
        }),
    }),
    Layer.mock(Project.ProjectService)({
      snapshot: Effect.sync(() => ({ projects: world.projects }) as never),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          world.launchAttempts.push(input);
          if (input.threadId !== undefined && input.initialMessage?.messageId !== undefined)
            world.messages.push({
              threadId: input.threadId,
              messageId: input.initialMessage.messageId,
            });
          if (!world.launches.some((launch) => launch.commandId === input.commandId))
            world.launches.push(input);
          if (world.refuseLaunch)
            return yield* new ThreadLaunch.ThreadLaunchForgeItemError({
              projectId: input.projectId,
              forgeItem: 4530,
            });
          if (world.failAfterLaunch) {
            world.failAfterLaunch = false;
            return yield* Effect.die("process stopped after the launch committed");
          }
          return { threadId: input.threadId } as never;
        }),
    }),
  );
  // One database for every boot, as the file is across a restart.
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3code-build-home-test-" }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const database = yield* Layer.build(
    Layer.mergeAll(SqlitePersistence.layerMemory.pipe(Layer.provide(config)), config),
  );
  const databaseLayer = Layer.succeedContext(database);

  /** A server process over the shared state; closing its scope stops it, as a restart does. */
  const boot = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      ForgeHome.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(deps, databaseLayer)),
        Layer.provide(logLayer),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
      scope,
    );
    return {
      service: Context.get(context, ForgeHome.ForgeHome),
      connections: Context.get(context, WeaveAgentConnections.WeaveAgentConnections),
      stop: Scope.close(scope, Exit.void),
    };
  });
  /** The outbox as the database holds it. */
  const outbox = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      findingId: string;
      weaveOrigin: string;
      state: string;
      lead: string | null;
      destination: string | null;
    }>`
      SELECT finding_id AS "findingId", weave_origin AS "weaveOrigin", state,
        lead_session_ref AS "lead", delivered_thread_id AS "destination"
      FROM build_send_back_deliveries ORDER BY finding_id, rowid`;
  }).pipe(Effect.provideContext(database), Effect.orDie);
  /** Writes the outbox as a server version or Weave address before this one left it. */
  const rewrite = (write: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>) =>
    SqlClient.SqlClient.pipe(Effect.flatMap(write), Effect.provideContext(database), Effect.orDie);
  /** Marks every outbox row as one an installed server queued before notes were keyed by Weave. */
  const queuedBeforeUpgrade = rewrite(
    (sql) => sql`UPDATE build_send_back_deliveries SET legacy_ids = 1`,
  );
  return { weave, world, logs, stored, boot, outbox, rewrite, queuedBeforeUpgrade };
});

const connected = Effect.gen(function* () {
  const h = yield* makeHarness;
  const server = yield* h.boot;
  yield* server.connections.connect({ origin, delegation });
  return { ...h, ...server };
});

it.effect("is not connected without a Weave connection and asks Weave nothing", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness;
    const { service } = yield* h.boot;
    const state = yield* service.read;
    assert.strictEqual(state.status, "not_connected");
    assert.strictEqual(state.home, null);
    assert.strictEqual(h.weave.calls.length, 0);
  }),
);

it.effect("reads Home with T3's delegation, never shows it, and says when Weave refuses it", () =>
  Effect.gen(function* () {
    const { weave, service, logs } = yield* connected;
    const state = yield* service.read;
    assert.strictEqual(state.status, "ready");
    assert.strictEqual(state.home?.count, 1);
    assert.strictEqual(state.buildUrl, "https://weave.example.test/build");
    const need = state.home?.needsYou[0];
    assert.strictEqual(need?.kind, "acceptance");
    if (need?.kind === "acceptance") {
      assert.deepStrictEqual(
        need.checks.map((check) => check.met),
        [true, true, true, null],
      );
      assert.deepStrictEqual(need.repositories, ["pechhe/yardsmith"]);
    }
    assert.isFalse("stuck" in state.home!);
    assert.isFalse("inProgress" in state.home!);
    assert.strictEqual(weave.calls[0]?.url, `${origin}/api/build/decisions`);
    assert.strictEqual(weave.calls[0]?.auth, `Bearer ${delegation}`);
    // Neither the state a client receives, nor a log, carries the delegation or a stuck line's prompt.
    const surfaces = NodeUtil.inspect([state, logs], { depth: 20 });
    assert.notInclude(surfaces, delegation);
    assert.notInclude(surfaces, "Re-run the review of #3180");

    weave.status = 401;
    yield* TestClock.adjust(60_000);
    // A lapsed read answers with what it knew and refreshes behind it.
    assert.strictEqual((yield* service.read).status, "ready");
    yield* service.refreshed;
    assert.strictEqual((yield* service.read).status, "invalid_token");
    weave.status = 200;
    yield* TestClock.adjust(60_000);
    yield* service.read;
    yield* service.refreshed;
    assert.strictEqual((yield* service.read).status, "ready");
  }),
);

it.effect("a read after Home lapses answers with what it knew and refreshes behind it", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    const first = yield* service.read;
    const known = weave.calls.length;
    weave.answer = (body) =>
      body.action === "notes"
        ? { status: 400, json: { error: "action_invalid" } }
        : body.action === "home"
          ? {
              status: 200,
              json: {
                status: "succeeded",
                value: {
                  ...homeValue,
                  needsYou: Array.from({ length: 7 }, () => acceptance),
                  count: 7,
                },
              },
            }
          : { status: 200, json: { status: "succeeded", value: {} } };
    yield* TestClock.adjust(60_000);
    const lapsed = yield* service.read;
    assert.strictEqual(lapsed.home?.count, first.home?.count);
    yield* service.refreshed;
    assert.strictEqual(weave.calls.length, known + 1);
    assert.strictEqual((yield* service.read).home?.count, 7);
    assert.strictEqual(weave.calls.length, known + 1);
  }),
);

it.effect("a Weave that keeps failing is asked less often each time", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    weave.status = 503;
    const attempts = Effect.gen(function* () {
      const before = weave.calls.filter((c) => c.body.action === "home").length;
      yield* service.read;
      yield* service.refreshed;
      return weave.calls.filter((c) => c.body.action === "home").length - before;
    });
    assert.strictEqual(yield* attempts, 1);
    // Failures wait 60s, then 120s, then 240s before the next attempt reaches Weave.
    for (const waitMs of [60_000, 120_000, 240_000]) {
      yield* TestClock.adjust(waitMs - 1);
      assert.strictEqual(yield* attempts, 0);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* attempts, 1);
    }
  }),
);

it.effect(
  "backs off exponentially on 401 across Home reads and note settlement, and recovers on reconnect",
  () =>
    Effect.gen(function* () {
      const { weave, service, connections } = yield* connected;
      // Drain the initial startup delivery pass before simulating a 401 revocation.
      yield* service.settleDeliveries;
      weave.status = 401;
      const baseline = weave.calls.length;
      const callsSince401 = () => weave.calls.length - baseline;

      // First 401 hits Weave once; repeated reads and note settlement do not hot-loop.
      assert.strictEqual((yield* service.read).status, "invalid_token");
      assert.strictEqual(callsSince401(), 1);
      yield* service.settleDeliveries;
      yield* service.read;
      yield* service.refreshed;
      assert.strictEqual(callsSince401(), 1);

      // Consecutive 401s double the wait beyond the 4-minute unavailable cap: 60s, 120s, 240s, 480s.
      for (const waitMs of [60_000, 120_000, 240_000, 480_000]) {
        const before = callsSince401();
        yield* TestClock.adjust(waitMs - 1);
        yield* service.read;
        yield* service.refreshed;
        yield* service.settleDeliveries;
        assert.strictEqual(callsSince401(), before);
        yield* TestClock.adjust(1);
        yield* service.read;
        yield* service.refreshed;
        assert.strictEqual(callsSince401(), before + 1);
      }

      // Reconnecting clears the 401 backoff immediately.
      weave.status = 200;
      yield* connections.connect({ origin, delegation });
      assert.strictEqual((yield* service.read).status, "ready");
    }),
);

it.effect(
  "passes limit on Home polling, preserves total count with nextCursor, and stays compatible with older Weave",
  () =>
    Effect.gen(function* () {
      const { weave, service } = yield* connected;
      const page1 = Array.from({ length: ForgeHome.HOME_PAGE_LIMIT }, (_, i) => ({
        ...acceptance,
        spec: { ...acceptance.spec, id: `item-${i + 1}`, number: 4100 + i },
      }));
      weave.answer = (body) =>
        body.action === "notes"
          ? { status: 400, json: { error: "action_invalid" } }
          : body.action === "home"
            ? {
                status: 200,
                json: {
                  status: "succeeded",
                  value: {
                    ...homeValue,
                    needsYou: page1,
                    total: 30,
                    nextCursor: "cursor-10",
                  },
                },
              }
            : { status: 200, json: { status: "succeeded", value: {} } };

      const state = yield* service.read;
      assert.strictEqual(state.status, "ready");
      assert.strictEqual(state.home?.needsYou.length, ForgeHome.HOME_PAGE_LIMIT);
      assert.strictEqual(state.home?.count, 30);
      const homeCall = weave.calls.find((call) => call.body.action === "home");
      assert.strictEqual(homeCall?.body.limit, ForgeHome.HOME_PAGE_LIMIT);
      assert.strictEqual(weave.calls.filter((call) => call.body.action === "home").length, 1);
    }),
);

it.effect("reads Home as Weave actually answers it: an owner card, then a stuck line", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    let home: unknown = weaveHomeWithOwnerCard;
    weave.answer = (body) =>
      body.action === "notes"
        ? { status: 400, json: { error: "action_invalid" } }
        : body.action === "home"
          ? { status: 200, json: { status: "succeeded", value: home } }
          : { status: 200, json: { status: "succeeded", value: {} } };
    yield* TestClock.adjust(60_000);
    const withCard = yield* service.read;
    assert.strictEqual(withCard.status, "ready");
    assert.strictEqual(withCard.home?.count, 1);
    const need = withCard.home?.needsYou[0];
    assert.strictEqual(need?.kind, "acceptance");
    if (need?.kind === "acceptance") {
      // The card shows Weave's own checks, so Weave and T3 cannot disagree about them.
      assert.deepStrictEqual(
        need.checks,
        weaveHomeWithOwnerCard.needsYou[0]?.spec.readiness.checks,
      );
      assert.strictEqual(need.reviewSummary, "Exports now include every row");
      assert.strictEqual(need.tryIt, "https://staging.example/exports");
      assert.deepStrictEqual(need.card, weaveHomeWithOwnerCard.needsYou[0]?.spec.card);
    }

    // A Weave server from before the checks were projected still shows the card, without checks.
    const [entry] = weaveHomeWithOwnerCard.needsYou;
    const { checks: _checks, ...readiness } = entry!.spec.readiness;
    home = {
      ...weaveHomeWithOwnerCard,
      needsYou: [{ ...entry, spec: { ...entry!.spec, readiness } }],
    };
    yield* TestClock.adjust(60_000);
    yield* service.read;
    yield* service.refreshed;
    const withoutChecks = (yield* service.read).home?.needsYou[0];
    assert.strictEqual(withoutChecks?.kind, "acceptance");
    if (withoutChecks?.kind === "acceptance") {
      assert.deepStrictEqual(withoutChecks.checks, []);
      assert.deepStrictEqual(withoutChecks.card, entry?.spec.card);
    }

    home = weaveHomeWithStuckLine;
    yield* TestClock.adjust(60_000);
    yield* service.read;
    yield* service.refreshed;
    const withStuck = yield* service.read;
    assert.strictEqual(withStuck.home?.count, 0);
    assert.deepStrictEqual(withStuck.home?.needsYou, []);
    assert.isFalse("stuck" in withStuck.home!);
  }),
);

it.effect("the retired decision token is removed, and decisions follow T3's Weave connection", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness;
    h.stored.set("hq-build-decisions", new TextEncoder().encode("retired"));
    const { service, connections } = yield* h.boot;
    assert.isFalse(h.stored.has("hq-build-decisions"));
    yield* connections.connect({ origin, delegation });
    assert.strictEqual((yield* service.read).status, "ready");
    yield* connections.disconnect;
    assert.strictEqual((yield* service.read).status, "not_connected");
    const refused = yield* service
      .decide({ specId: "item-4071", decision: "accept", card })
      .pipe(Effect.flip);
    assert.strictEqual(refused.reason, "not_connected");
    assert.isFalse(h.weave.calls.some((call) => call.body.action === "decide"));
  }),
);

it.effect("an Accept records the decision as T3 and re-reads Home", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    yield* service.read;
    const homeReads = () => weave.calls.filter((call) => call.body.action === "home").length;
    const before = homeReads();
    const result = yield* service.decide({ specId: "item-4071", decision: "accept", card });
    assert.strictEqual(result.outcome, "decided");
    assert.deepStrictEqual(weave.calls.find((call) => call.body.action === "decide")?.body, {
      action: "decide",
      specId: "item-4071",
      decision: "accept",
      card,
      via: { client: "t3", environmentId },
    });
    assert.strictEqual(homeReads(), before + 1);
  }),
);

it.effect("a stale card is refreshed and said so", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    weave.answer = (body) =>
      body.action === "notes"
        ? { status: 400, json: { error: "action_invalid" } }
        : body.action === "decide"
          ? { status: 409, json: { status: "stale", code: "acceptance_card_stale" } }
          : { status: 200, json: { status: "succeeded", value: homeValue } };
    const result = yield* service.decide({ specId: "item-4071", decision: "accept", card });
    assert.strictEqual(result.outcome, "stale");
    assert.strictEqual(result.state.status, "ready");
    assert.include(result.message, "changed");
    // A Send back without a note is refused with a short message, not a failure.
    weave.answer = () => ({
      status: 400,
      json: { status: "invalid", code: "send_back_note_required" },
    });
    const refused = yield* service.decide({ specId: "item-4071", decision: "send_back", card });
    assert.deepStrictEqual(
      [refused.outcome, refused.message],
      ["refused", "Add a note to send this back."],
    );
  }),
);

const sendBackAnswer =
  (lead: { harness: string; sessionRef: string } | null, deliveryStatus = 200) =>
  (body: Record<string, unknown>) => {
    if (body.action === "notes") return { status: 400, json: { error: "action_invalid" } };
    if (body.action === "decide")
      return {
        status: 200,
        json: {
          status: "succeeded",
          value: {
            spec: item(4071),
            finding: { id: "finding-1", note: "Routes are in the wrong order" },
            leadThread: lead,
          },
        },
      };
    if (body.action === "delivery")
      return { status: deliveryStatus, json: { status: "succeeded" } };
    return { status: 200, json: { status: "succeeded", value: homeValue } };
  };
const deliveries = (weave: { calls: Array<{ body: Record<string, unknown> }> }) =>
  weave.calls.filter((call) => call.body.action === "delivery").map((call) => call.body);
const sendBack = {
  specId: "item-4071",
  decision: "send_back",
  card,
  note: "Routes are in the wrong order",
} as const;
/** As a T3 lead reports its session to Forge: harness `t3code`, its thread id as `sessionRef`. */
const leadRef = { harness: "t3code", sessionRef: leadThread };

it("names the lead's T3 thread from either session form, and nothing else", () => {
  assert.deepStrictEqual(
    ForgeHome.leadThreadOf({ harness: "t3code", sessionRef: "mcp:af171d33" }),
    {
      environmentId: null,
      threadId: "mcp:af171d33",
    },
  );
  assert.deepStrictEqual(ForgeHome.leadThreadOf({ harness: "t3", sessionRef: "env-1/thread-1" }), {
    environmentId: "env-1",
    threadId: "thread-1",
  });
  // T3 thread ids carry their creation prefix (`mcp:` for a thread an agent launched); it is part of the id.
  assert.deepStrictEqual(
    ForgeHome.leadThreadOf({ harness: "t3", sessionRef: "env-1/mcp:af171d33" }),
    { environmentId: "env-1", threadId: "mcp:af171d33" },
  );
  assert.strictEqual(
    ForgeHome.leadThreadOf({ harness: "codex-cli", sessionRef: "thread-1" }),
    null,
  );
  assert.strictEqual(ForgeHome.leadThreadOf({ harness: "t3code", sessionRef: "a/b/c" }), null);
  assert.strictEqual(ForgeHome.leadThreadOf({ harness: "t3code", sessionRef: "" }), null);
});

it.effect("a delivery is reported only to the Weave that recorded the finding", () =>
  Effect.gen(function* () {
    const { weave, world, service, connections } = yield* connected;
    weave.answer = sendBackAnswer(leadRef, 503);
    yield* service.decide(sendBack);
    assert.strictEqual(world.sent.length, 1);
    const before = deliveries(weave).length;
    // Reconnected to another Weave: it never hears of a finding it did not record.
    yield* connections.connect({ origin: "https://other-weave.example.test", delegation });
    weave.answer = sendBackAnswer(leadRef, 200);
    yield* TestClock.adjust(10 * 60_000);
    assert.strictEqual(deliveries(weave).length, before);
    yield* connections.connect({ origin, delegation });
    yield* TestClock.adjust(10 * 60_000);
    assert.strictEqual(deliveries(weave).at(-1)?.state, "delivered");
    assert.strictEqual(world.sent.length, 1);
  }),
);

it.effect("a Send back reaches the lead thread once and is reported delivered", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    weave.answer = sendBackAnswer(leadRef);
    yield* service.decide(sendBack);
    assert.strictEqual(world.sent.length, 1);
    assert.strictEqual(world.sent[0]?.threadId, leadThread);
    assert.strictEqual(world.sent[0]?.commandId, `build-send-back:${tag}:finding-1:${leadThread}`);
    assert.include(world.sent[0]?.text, "Routes are in the wrong order");
    assert.include(world.sent[0]?.text, "#4071");
    assert.deepStrictEqual(deliveries(weave), [
      { action: "delivery", findingId: "finding-1", state: "delivered" },
    ]);
    // Nothing more is sent or reported, however long the loop runs.
    yield* TestClock.adjust(10 * 60_000);
    assert.strictEqual(world.sent.length, 1);
    assert.strictEqual(deliveries(weave).length, 1);
  }),
);

it.effect(
  "a report Weave did not take is retried, across a restart, without sending the note again",
  () =>
    Effect.gen(function* () {
      const h = yield* connected;
      const { weave, world, service } = h;
      weave.answer = sendBackAnswer(leadRef, 503);
      yield* service.decide(sendBack);
      assert.strictEqual(world.sent.length, 1);
      assert.isAbove(deliveries(weave).length, 0);

      // Still down after a retry, then the process restarts and Weave is back.
      yield* TestClock.adjust(5_000);
      assert.strictEqual(world.sent.length, 1);
      yield* h.stop;
      weave.answer = sendBackAnswer(leadRef, 200);
      const restarted = yield* h.boot;
      yield* TestClock.adjust(1);
      assert.strictEqual(world.sent.length, 1);
      assert.strictEqual(deliveries(weave).at(-1)?.state, "delivered");
      const count = deliveries(weave).length;
      yield* TestClock.adjust(10 * 60_000);
      assert.strictEqual(deliveries(weave).length, count);
      yield* restarted.stop;
    }),
);

it.effect("a lead that cannot be written to is reported undeliverable", () =>
  Effect.gen(function* () {
    const cases = [
      [null, "no lead session", null],
      [{ harness: "codex-cli", sessionRef: "x" }, "not a T3 thread", null],
      [
        { harness: "t3", sessionRef: `other-environment/${leadThread}` },
        "another T3 environment",
        null,
      ],
      [leadRef, "no longer exists", "gone"],
      [leadRef, "archived", "archived"],
    ] as const;
    for (const [lead, detail, shell] of cases) {
      const { weave, world, service } = yield* connected;
      weave.answer = sendBackAnswer(lead);
      world.shell =
        shell === "gone"
          ? null
          : {
              deletedAt: null,
              archivedAt: shell === "archived" ? "2026-10-20T00:00:00Z" : null,
              projectId: "p",
            };
      yield* service.decide(sendBack);
      assert.strictEqual(world.sent.length, 0);
      const report = deliveries(weave)[0];
      assert.strictEqual(report?.state, "undeliverable");
      assert.include(String(report?.detail).toLowerCase(), detail.toLowerCase());
    }
  }),
);

const note = (
  id = "note-1",
  lead: { harness: string; sessionRef: string } | null = {
    harness: "t3code",
    sessionRef: `${environmentId}/${leadThread}`,
  },
) => ({
  id,
  note: "Use the current route",
  kind: "send_back" as ForgeHomeNoteKind,
  spec: { id: "spec-1", number: 4530, ref: "YS-260", title: "Inbox", project: "pechhe/yardsmith" },
  decision: null as { number: number; ref: string | null; title: string } | null,
  leadThread: lead,
  claim: null as { environmentId: string } | null,
});
const project: T3Project = {
  id: ProjectId.make("project-1"),
  title: "YardSmith",
  workspaceRoot: "/yardsmith",
  repositoryIdentity: {
    canonicalKey: "github.com/other/upstream",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:pechhe/yardsmith.git",
    },
    origin: { canonicalKey: "github.com/pechhe/yardsmith" },
  },
  defaultModelSelection: {
    instanceId: ProviderInstanceId.make("codex_custom"),
    model: "gpt-5.1-codex",
  },
  scripts: [],
  createdAt: "2026-10-21T00:00:00Z",
  updatedAt: "2026-10-21T00:00:00Z",
  deletedAt: null,
};
const noteAnswer =
  (notes: ReturnType<typeof note>[], deliveryStatus = 200, claimStatus = "succeeded") =>
  (body: Record<string, unknown>) => ({
    status: body.action === "delivery" ? deliveryStatus : 200,
    json: {
      status: body.action === "claim" ? claimStatus : "succeeded",
      ...(body.action === "claim" && claimStatus !== "succeeded"
        ? { code: "note_claimed_elsewhere" }
        : {}),
      value: body.action === "notes" ? notes : homeValue,
    },
  });

it.effect(
  "decodes old needs without findings or obsolete sections and probes once per connection",
  () =>
    Effect.gen(function* () {
      const { weave, service, connections } = yield* connected;
      const oldAnswer = weave.answer;
      weave.answer = (body) =>
        body.action === "home"
          ? {
              status: 200,
              json: {
                status: "succeeded",
                value: {
                  needsYou: [
                    acceptance,
                    { kind: "finding", item: item(1) },
                    // An older Weave may still send these kinds; T3 ignores them.
                    {
                      kind: "hold",
                      item: item(2),
                      hold: { kind: "decision", note: "Choose a route" },
                    },
                    { kind: "arc_check_in", arc: item(5), since: "2026-10-19" },
                  ],
                  stuck: "unreadable",
                  inProgress: false,
                },
              },
            }
          : oldAnswer(body);
      const state = yield* service.read;
      assert.deepStrictEqual(state.home?.capabilities, { notes: false });
      assert.strictEqual(state.home?.count, 1);
      assert.deepStrictEqual(state.home?.recentlyLanded, []);
      const needs = state.home!.needsYou;
      assert.deepStrictEqual(needs[0]?.kind === "acceptance" && needs[0].resolvedFindings, []);
      assert.deepStrictEqual(
        needs.map((n) => n.kind),
        ["acceptance"],
      );
      yield* service.settleDeliveries;
      assert.strictEqual(weave.calls.filter((c) => c.body.action === "notes").length, 1);
      // An older Weave is asked again after a while, so a Weave server update needs no T3 restart.
      yield* TestClock.adjust("5 minutes");
      yield* service.read;
      assert.strictEqual(weave.calls.filter((c) => c.body.action === "notes").length, 2);
      yield* connections.connect({ origin: "https://new-weave.example.test", delegation });
      yield* service.read;
      assert.strictEqual(weave.calls.filter((c) => c.body.action === "notes").length, 3);
    }),
);

it.effect("lists challenged Decisions once in Answer, including when nested in an acceptance", () =>
  Effect.gen(function* () {
    for (const nestedFirst of [true, false]) {
      const { weave, service } = yield* connected;
      const inbox = {
        group: "answer" as const,
        label: "Decision challenged",
        detail: "Explain the choice",
        since: "2026-10-30",
      };
      const challenge = {
        kind: "decision_challenge",
        decision: item(6, "Challenged choice"),
        challengedAt: "2026-10-29",
        inbox,
      };
      const nested = { ...acceptance, decisions: [item(6)] };
      weave.answer = (body) => ({
        status: 200,
        json: {
          status: "succeeded",
          value:
            body.action === "notes"
              ? []
              : {
                  needsYou: nestedFirst ? [nested, challenge] : [challenge, nested],
                },
        },
      });
      const home = (yield* service.read).home!;
      assert.strictEqual(home.count, 2);
      const needs = home.needsYou.filter((need) => need.spec.id === "item-6");
      assert.strictEqual(needs.length, 1);
      assert.deepStrictEqual(needs[0], {
        kind: "decision_challenge",
        spec: { ...item(6, "Challenged choice"), ref: null },
        url: `${origin}/forge/6`,
        group: inbox.group,
        reasonLabel: inbox.label,
        reasonDetail: inbox.detail,
        detail: inbox.detail,
        since: inbox.since,
      });
    }
  }),
);

it.effect("falls back to the challenge timestamp and Answer group without Inbox metadata", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value:
          body.action === "notes"
            ? []
            : {
                needsYou: [
                  { kind: "decision_challenge", decision: item(6), challengedAt: "2026-10-29" },
                ],
              },
      },
    });
    const home = (yield* service.read).home!;
    assert.strictEqual(home.count, 1);
    assert.strictEqual(home.needsYou[0]?.kind, "decision_challenge");
    assert.strictEqual(home.needsYou[0]?.group, "answer");
    assert.strictEqual(home.needsYou[0]?.since, "2026-10-29");
  }),
);

it.effect("logs an unreadable need even when nested Decisions increase the displayed count", () =>
  Effect.gen(function* () {
    const { weave, service, logs } = yield* connected;
    weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value:
          body.action === "notes"
            ? []
            : {
                needsYou: [
                  { ...acceptance, decisions: [item(6), item(7)] },
                  { kind: "future_need" },
                ],
              },
      },
    });
    const home = (yield* service.read.pipe(
      Effect.provide(
        Logger.layer(
          [Logger.make(({ message }) => void logs.push(NodeUtil.inspect(message, { depth: 10 })))],
          { mergeWithExisting: false },
        ),
      ),
    )).home!;
    assert.strictEqual(home.count, 3);
    assert.isTrue(logs.some((log) => log.includes("Forge Home has needs T3 could not read")));
  }),
);

it.effect("uses Weave's Inbox reasons and recently landed stages", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    const inbox = {
      group: "review",
      label: "Weave reason",
      detail: "Weave detail",
      since: "2026-10-30",
    };
    const landed = {
      id: "landed",
      number: 327,
      ref: "T3-327",
      title: "One Forge Inbox",
      project: "pechhe/t3code",
    };
    weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value:
          body.action === "notes"
            ? []
            : {
                needsYou: [
                  { ...acceptance, inbox },
                  { kind: "decision", decision: item(3), inbox },
                  { kind: "arc_review", arc: item(4), inbox },
                ],
                recentlyLanded: [
                  {
                    spec: landed,
                    stage: "waiting_audit",
                    label: "Waiting on audit",
                    at: "2026-10-30T12:00:00Z",
                  },
                ],
              },
      },
    });
    const home = (yield* service.read).home!;
    assert.strictEqual(home.count, 3);
    for (const need of home.needsYou) {
      assert.deepStrictEqual(
        [need.group, need.reasonLabel, need.reasonDetail, need.since],
        [inbox.group, inbox.label, inbox.detail, inbox.since],
      );
    }
    assert.deepStrictEqual(home.recentlyLanded, [
      {
        spec: {
          id: landed.id,
          number: landed.number,
          ref: landed.ref,
          title: landed.title,
          status: "landed",
        },
        url: `${origin}/forge/327`,
        stage: "waiting_audit",
        stageLabel: "Waiting on audit",
        at: "2026-10-30T12:00:00Z",
      },
    ]);
  }),
);

it.effect("decodes resolved findings, decisions and Arc actions", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value:
          body.action === "notes"
            ? []
            : {
                needsYou: [
                  {
                    ...acceptance,
                    decisions: [item(6)],
                    spec: {
                      ...acceptance.spec,
                      resolvedFindings: [
                        { runId: "r1", finding: { summary: "Fixed route", severity: "blocking" } },
                      ],
                    },
                  },
                  { kind: "decision", decision: item(3) },
                  { ...acceptance, decisions: [item(6)], spec: { ...acceptance.spec, ...item(7) } },
                  { kind: "arc_review", arc: item(4) },
                ],
              },
      },
    });
    const home = (yield* service.read).home!;
    assert.deepStrictEqual(home.capabilities, { notes: true });
    // A Decision nested in two Specs' cards is listed once, after the first.
    assert.strictEqual(home.count, 5);
    assert.deepStrictEqual(home.recentlyLanded, []);
    assert.deepStrictEqual(
      home.needsYou.map((need) => need.group),
      ["accept", "review", "review", "accept", "review"],
    );
    assert.strictEqual(home.needsYou[0]?.reasonDetail, acceptance.spec.reviewSummary);
    assert.deepStrictEqual(
      home.needsYou[0]?.kind === "acceptance" && home.needsYou[0].resolvedFindings,
      [{ title: "Fixed route" }],
    );
    assert.deepStrictEqual(
      home.needsYou
        .filter((_, index) => index !== 0)
        .map((n) => [n.kind, n.url, "detail" in n ? n.detail : null]),
      [
        ["decision", `${origin}/forge/6`, null],
        ["decision", `${origin}/forge/3`, null],
        ["acceptance", `${origin}/forge/7`, null],
        ["arc_review", `${origin}/forge/4`, "Review date reached: continue or close"],
      ],
    );
  }),
);

it.effect(
  "decodes ready-to-close Arc reviews with Weave detail or fallback, keeping non-ready ones unchanged",
  () =>
    Effect.gen(function* () {
      const { weave, service } = yield* connected;
      const readyInbox = {
        group: "review" as const,
        label: "Ready to close",
        detail:
          "No Specs left to build or accept: close it Won with what it taught, or add a follow-on Spec",
        since: null,
      };
      weave.answer = (body) => ({
        status: 200,
        json: {
          status: "succeeded",
          value:
            body.action === "notes"
              ? []
              : {
                  needsYou: [
                    {
                      kind: "arc_review",
                      arc: item(41, "Done Arc"),
                      readyToClose: true,
                      inbox: readyInbox,
                    },
                    {
                      kind: "arc_review",
                      arc: item(42, "Done Arc without inbox"),
                      readyToClose: true,
                    },
                    { kind: "arc_review", arc: item(43, "Open Arc"), readyToClose: false },
                    { kind: "arc_review", arc: item(44, "Legacy Arc") },
                  ],
                },
        },
      });
      const home = (yield* service.read).home!;
      assert.strictEqual(home.count, 4);
      assert.deepStrictEqual(
        home.needsYou.map((need) =>
          need.kind === "arc_review"
            ? [
                need.spec.number,
                need.reasonLabel,
                need.reasonDetail,
                need.detail,
                need.readyToClose ?? false,
              ]
            : null,
        ),
        [
          [41, "Ready to close", readyInbox.detail, readyInbox.detail, true],
          [
            42,
            "Review",
            "No Specs left to build or accept: close it or add a follow-on Spec",
            "No Specs left to build or accept: close it or add a follow-on Spec",
            true,
          ],
          [
            43,
            "Review",
            "Review date reached: continue or close",
            "Review date reached: continue or close",
            false,
          ],
          [
            44,
            "Review",
            "Review date reached: continue or close",
            "Review date reached: continue or close",
            false,
          ],
        ],
      );
    }),
);

it.effect("claims only locally owned or unowned notes and respects existing claims", () =>
  Effect.gen(function* () {
    for (const [lead, present, claimedBy, expected] of [
      [{ harness: "t3code", sessionRef: `${environmentId}/${leadThread}` }, false, null, true],
      [{ harness: "t3code", sessionRef: `elsewhere/${leadThread}` }, true, null, false],
      [{ harness: "t3code", sessionRef: leadThread }, true, null, true],
      [{ harness: "t3code", sessionRef: leadThread }, false, null, true],
      [null, false, null, true],
      [{ harness: "codex", sessionRef: "outside" }, false, null, true],
      [null, false, "elsewhere", false],
      [null, false, environmentId, true],
    ] as const) {
      const { weave, world, service } = yield* connected;
      if (!present) world.shell = null;
      const n = note("note-claim", lead);
      n.claim = claimedBy === null ? null : { environmentId: claimedBy };
      weave.answer = noteAnswer([n]);
      yield* service.settleDeliveries;
      assert.strictEqual(
        weave.calls.some((c) => c.body.action === "claim"),
        expected,
      );
      assert.strictEqual(deliveries(weave).length, expected ? 1 : 0);
    }
  }),
);

it.effect("does not deliver a claim Weave refused", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    weave.answer = noteAnswer([note()], 200, "refused");
    yield* service.settleDeliveries;
    assert.strictEqual(world.sent.length, 0);
    assert.deepStrictEqual(deliveries(weave), []);
  }),
);

it.effect("queues a claimed note with a deterministic message and reports its destination", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    weave.answer = noteAnswer([note()]);
    yield* service.settleDeliveries;
    yield* service.settleDeliveries;
    assert.deepStrictEqual(world.sent, [
      {
        threadId: leadThread,
        commandId: `build-send-back:${tag}:note-1:${leadThread}`,
        text: "Your owner sent YS-260 back: Use the current route",
      },
    ]);
    assert.deepStrictEqual(deliveries(weave), [
      {
        action: "delivery",
        findingId: "note-1",
        state: "delivered",
        environmentId,
        thread: { harness: "t3code", sessionRef: `${environmentId}/${leadThread}` },
      },
    ]);
  }),
);

it.effect("replays the same message receipt after a crash between send and outbox update", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    h.weave.answer = noteAnswer([note()]);
    h.world.failAfterSend = true;
    yield* h.service.settleDeliveries;
    assert.strictEqual(h.world.sent.length, 1);
    assert.deepStrictEqual(deliveries(h.weave), []);
    yield* h.stop;
    const restarted = yield* h.boot;
    yield* restarted.service.settleDeliveries;
    assert.deepStrictEqual(h.world.sendAttempts, [
      `build-send-back:${tag}:note-1:${leadThread}`,
      `build-send-back:${tag}:note-1:${leadThread}`,
    ]);
    assert.strictEqual(h.world.sent.length, 1);
    assert.strictEqual(deliveries(h.weave).at(-1)?.state, "delivered");
    yield* restarted.stop;
  }),
);

it.effect(
  "launches a Forge-bound thread with the matching project's default model for missing or archived leads",
  () =>
    Effect.gen(function* () {
      for (const archived of [false, true]) {
        const { weave, world, service } = yield* connected;
        world.projects = [project];
        world.shell = archived ? { archivedAt: "2026-10-20", deletedAt: null } : null;
        weave.answer = noteAnswer([note()]);
        yield* service.settleDeliveries;
        assert.strictEqual(world.launches.length, 1);
        const launched = world.launches[0]!;
        assert.strictEqual(launched.threadId, `build-note:${tag}:note-1`);
        assert.strictEqual(launched.projectId, project.id);
        assert.strictEqual(launched.runtimeMode, "full-access");
        assert.deepStrictEqual(launched.modelSelection, project.defaultModelSelection);
        assert.deepStrictEqual(launched.workspaceStrategy, {
          type: "worktree",
          baseRef: "HEAD",
          forgeItem: 4530,
        });
        assert.strictEqual(
          launched.initialMessage?.text,
          "Your owner sent YS-260 back: Use the current route",
        );
        assert.strictEqual(world.sent.length, 0);
        assert.deepStrictEqual(deliveries(weave)[0]?.thread, {
          harness: "t3code",
          sessionRef: `${environmentId}/build-note:${tag}:note-1`,
        });
      }
    }),
);

it.effect("reports a note undeliverable when its project cannot open a Forge item workspace", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    world.projects = [project];
    world.shell = null;
    world.refuseLaunch = true;
    weave.answer = noteAnswer([note()]);
    yield* service.settleDeliveries;
    assert.strictEqual(deliveries(weave)[0]?.state, "undeliverable");
    assert.strictEqual(
      deliveries(weave)[0]?.detail,
      "forgeItem picks the item's SlipJay workspace: use it in a project with slipjay.json.",
    );
  }),
);

it.effect("replays the same launch receipt after a crash without creating a second thread", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    h.world.projects = [project];
    h.world.shell = null;
    h.world.failAfterLaunch = true;
    h.weave.answer = noteAnswer([note()]);
    yield* h.service.settleDeliveries;
    assert.strictEqual(h.world.launches.length, 1);
    yield* h.stop;
    const restarted = yield* h.boot;
    yield* restarted.service.settleDeliveries;
    assert.strictEqual(h.world.launches.length, 1);
    assert.deepStrictEqual(
      h.world.launchAttempts.map((a) => [
        String(a.threadId),
        String(a.commandId),
        String(a.initialMessage?.messageId),
      ]),
      [
        [
          `build-note:${tag}:note-1`,
          `build-note:${tag}:note-1`,
          `build-send-back:${tag}:note-1:build-note:${tag}:note-1`,
        ],
        [
          `build-note:${tag}:note-1`,
          `build-note:${tag}:note-1`,
          `build-send-back:${tag}:note-1:build-note:${tag}:note-1`,
        ],
      ],
    );
    assert.strictEqual(deliveries(h.weave).at(-1)?.state, "delivered");
    yield* restarted.stop;
  }),
);

it.effect("starts a send-back's new thread in the project linked to the Spec's Forge project", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const propsmith: T3Project = {
      ...project,
      id: ProjectId.make("project-propsmith"),
      title: "PropSmith",
      weaveRepositoryKey: "pechhe/propsmith",
    };
    // Both share a checkout, so the Git identity alone would match either.
    world.projects = [propsmith, project];
    weave.answer = noteAnswer([
      note("note-yardsmith", null),
      {
        ...note("note-propsmith", null),
        spec: {
          id: "spec-2",
          number: 4531,
          ref: "PS-1",
          title: "First",
          project: "pechhe/propsmith",
        },
      },
    ]);
    yield* service.settleDeliveries;
    assert.deepStrictEqual(
      world.launches.map((launch) => launch.projectId),
      [project.id, propsmith.id],
    );
  }),
);

it.effect("reports an unowned note undeliverable when no project matches", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    weave.answer = noteAnswer([note("no-project", null)]);
    yield* service.settleDeliveries;
    assert.strictEqual(world.launches.length, 0);
    assert.strictEqual(deliveries(weave)[0]?.state, "undeliverable");
    assert.strictEqual(
      deliveries(weave)[0]?.detail,
      "No registered T3 project matches pechhe/yardsmith.",
    );
  }),
);

it.effect("delivers an answer to a hold, given in Weave, through the note loop", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const n = note();
    n.kind = "answer";
    weave.answer = noteAnswer([n]);
    yield* service.settleDeliveries;
    assert.strictEqual(
      world.sent[0]?.text,
      "Your owner answered your hold on YS-260: Use the current route",
    );
  }),
);

it.effect("delivers a note sent back on a Proposed Decision to its source Spec's lead", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const n = note();
    n.kind = "decision";
    n.note = "Only your own number counts";
    n.decision = { number: 4548, ref: null, title: "Hum acts on your WhatsApp instruction" };
    weave.answer = noteAnswer([n]);
    yield* service.settleDeliveries;
    assert.strictEqual(
      world.sent[0]?.text,
      "Your owner sent back Decision #4548 “Hum acts on your WhatsApp instruction”, which YS-260 proposed, to revise or drop: Only your own number counts",
    );
    assert.strictEqual(deliveries(weave).at(-1)?.state, "delivered");
  }),
);

it.effect("delivers a gate-removal note as Forge's own job, not the owner's words", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const n = note();
    n.kind = "gate_removal";
    n.note = "Remove its Spec gate and land it as a chore.";
    weave.answer = noteAnswer([n]);
    yield* service.settleDeliveries;
    assert.strictEqual(
      world.sent[0]?.text,
      "YS-260 was accepted. Remove its Spec gate and land it as a chore.",
    );
    assert.strictEqual(deliveries(weave).at(-1)?.state, "delivered");
  }),
);

it.effect("delivers a batch-failure note to the lead with the full promotion failure", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const n = note("batch-failure");
    n.kind = "batch_failure";
    n.note = [
      "Batch base abc123, head def456; culprit cde345, operation land-42.",
      "Failing tests: promotion.test.ts > keeps the batch atomic",
      "Output: expected 1, received 2",
      "Fix the failure and resolve the blocking finding, or drop the landing.",
    ].join("\n");
    weave.answer = noteAnswer([n]);
    yield* service.settleDeliveries;
    yield* service.settleDeliveries;
    assert.deepStrictEqual(world.sent, [
      {
        threadId: leadThread,
        commandId: `build-send-back:${tag}:batch-failure:${leadThread}`,
        text: `A promotion batch check failed on YS-260's landing: ${n.note}`,
      },
    ]);
    assert.strictEqual(world.launches.length, 0);
    assert.deepStrictEqual(deliveries(weave), [
      {
        action: "delivery",
        findingId: "batch-failure",
        state: "delivered",
        environmentId,
        thread: { harness: "t3code", sessionRef: `${environmentId}/${leadThread}` },
      },
    ]);
  }),
);

it.effect("batch-failure notes follow gate-removal fallback delivery for unavailable leads", () =>
  Effect.gen(function* () {
    for (const archived of [false, true]) {
      for (const kind of ["gate_removal", "batch_failure"] as const) {
        const { weave, world, service } = yield* connected;
        world.projects = [project];
        world.shell = archived ? { archivedAt: "2026-10-20", deletedAt: null } : null;
        const n = note();
        n.kind = kind;
        weave.answer = noteAnswer([n]);
        yield* service.settleDeliveries;
        assert.strictEqual(world.sent.length, 0);
        assert.strictEqual(world.launches.length, 1);
        assert.strictEqual(world.launches[0]?.threadId, `build-note:${tag}:note-1`);
        assert.deepStrictEqual(deliveries(weave)[0]?.thread, {
          harness: "t3code",
          sessionRef: `${environmentId}/build-note:${tag}:note-1`,
        });
        assert.strictEqual(deliveries(weave)[0]?.state, "delivered");
      }
    }
  }),
);

it.effect("skips a note of a kind it does not know and still delivers the others", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const unknown = { ...note("note-unknown"), kind: "something_new" };
    weave.answer = noteAnswer([unknown as unknown as ReturnType<typeof note>, note("note-known")]);
    yield* service.settleDeliveries;
    assert.strictEqual(world.sent.length, 1);
    assert.strictEqual(world.sent[0]?.text, "Your owner sent YS-260 back: Use the current route");
  }),
);

it.effect("names no Decision when the viewer cannot see the one sent back", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    const n = note();
    n.kind = "decision";
    n.note = "Only your own number counts";
    n.decision = null;
    weave.answer = noteAnswer([n]);
    yield* service.settleDeliveries;
    assert.strictEqual(
      world.sent[0]?.text,
      "Your owner sent back a Decision that YS-260 proposed, to revise or drop: Only your own number counts",
    );
  }),
);

it.effect(
  "delivers a note sent to a new thread after this environment reported it undeliverable",
  () =>
    Effect.gen(function* () {
      const { weave, world, service } = yield* connected;
      weave.answer = noteAnswer([note("note-1", null)]);
      yield* service.settleDeliveries;
      assert.strictEqual(deliveries(weave)[0]?.state, "undeliverable");
      // "Start a new thread instead": Weave lists it as pending again, and this environment claims it.
      world.projects = [project];
      yield* service.settleDeliveries;
      assert.strictEqual(world.launches.length, 1);
      assert.strictEqual(deliveries(weave).at(-1)?.state, "delivered");
      yield* service.settleDeliveries;
      assert.strictEqual(world.launches.length, 1);
    }),
);

it.effect("a note sent to a new thread before its delivery leaves its old lead", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    world.projects = [project];
    weave.answer = noteAnswer([note()], 503);
    yield* service.settleDeliveries;
    assert.strictEqual(world.sent[0]?.threadId, leadThread);
    weave.answer = noteAnswer([note("note-1", null)]);
    yield* service.settleDeliveries;
    assert.strictEqual(world.launches.length, 1);
    assert.deepStrictEqual(deliveries(weave).at(-1)?.thread, {
      harness: "t3code",
      sessionRef: `${environmentId}/build-note:${tag}:note-1`,
    });
  }),
);

it.effect("stops reporting a note Weave says is now another environment's", () =>
  Effect.gen(function* () {
    const { weave, service } = yield* connected;
    const respond = noteAnswer([note()]);
    let listed = true;
    weave.answer = (body) =>
      body.action === "delivery"
        ? { status: 409, json: { status: "refused", code: "note_claimed_elsewhere" } }
        : body.action === "notes"
          ? noteAnswer(listed ? [note()] : [])(body)
          : respond(body);
    yield* service.settleDeliveries;
    listed = false;
    const reports = deliveries(weave).length;
    assert.deepStrictEqual(yield* service.settleDeliveries, { failed: 0 });
    assert.strictEqual(deliveries(weave).length, reports);
  }),
);

/** A Revise note names the thread it landed in as `submit_arc_review` takes it. */
const arcThreadLine = (threadId: string) =>
  `\n\nThis thread, for \`submit_arc_review\`: pass \`thread: {"harness":"t3code","sessionRef":"${environmentId}/${threadId}"}\` so your owner's Revise or Decline comes back here.`;

const arcNote = (
  kind: "arc_review_request" | "arc_review_revise" | "arc_review_decline",
  over: {
    readonly id?: string;
    readonly note?: string;
    readonly leadThread?: { harness: string; sessionRef: string } | null;
    readonly project?: string | null;
    readonly reviewRevision?: number | null;
  } = {},
) => ({
  id: over.id ?? `arc-${kind}-1`,
  note: over.note ?? "Check whether all bet signals held.",
  kind,
  spec: null,
  arc: {
    id: "arc-7601",
    number: 7601,
    ref: "T3-ARC-05",
    title: "Get the best out of our agentic setup",
    project: over.project === undefined ? "pechhe/yardsmith" : over.project,
    cycle: 2,
    reviewRevision:
      over.reviewRevision === undefined
        ? kind === "arc_review_request"
          ? null
          : 3
        : over.reviewRevision,
  },
  decision: null,
  leadThread:
    over.leadThread === undefined
      ? { harness: "t3code", sessionRef: `${environmentId}/${leadThread}` }
      : over.leadThread,
  claim: null,
});

it.effect(
  "decodes arc_review Inbox entries with review_ready, no_reviewer, and legacy date-due states",
  () =>
    Effect.gen(function* () {
      const { weave, service } = yield* connected;
      const readyReview = {
        state: "review_ready" as const,
        cycle: 2,
        revision: 3,
        outcome: "won" as const,
        verdict: "All specs landed and hold up in daily use.",
      };
      const noReviewer = {
        state: "no_reviewer" as const,
        cycle: 1,
        revision: null,
        outcome: null,
        verdict: null,
      };
      weave.answer = (body) => ({
        status: 200,
        json: {
          status: "succeeded",
          value:
            body.action === "notes"
              ? []
              : {
                  needsYou: [
                    {
                      kind: "arc_review",
                      arc: item(7601, "Agentic setup"),
                      readyToClose: true,
                      review: readyReview,
                      inbox: {
                        group: "review",
                        label: "Review ready",
                        detail: "Proposed Won · Rev 3",
                        since: "2026-12-03T10:00:00Z",
                      },
                    },
                    {
                      kind: "arc_review",
                      arc: item(7602, "Stranded Arc"),
                      readyToClose: true,
                      review: noReviewer,
                    },
                    {
                      kind: "arc_review",
                      arc: item(7603, "Check-in Arc"),
                      readyToClose: false,
                      review: null,
                    },
                  ],
                },
        },
      });
      const home = (yield* service.read).home!;
      assert.strictEqual(home.count, 3);
      assert.deepStrictEqual(
        home.needsYou.map((need) =>
          need.kind === "arc_review"
            ? {
                number: need.spec.number,
                label: need.reasonLabel,
                detail: need.reasonDetail,
                readyToClose: need.readyToClose ?? false,
                review: need.review ?? null,
              }
            : null,
        ),
        [
          {
            number: 7601,
            label: "Review ready",
            detail: "Proposed Won · Rev 3",
            readyToClose: true,
            review: readyReview,
          },
          {
            number: 7602,
            label: "No reviewer reached",
            detail: "No reviewer reached: open in Weave to close manually",
            readyToClose: true,
            review: noReviewer,
          },
          {
            number: 7603,
            label: "Review",
            detail: "Review date reached: continue or close",
            readyToClose: false,
            review: null,
          },
        ],
      );
    }),
);

it.effect(
  "ignores legacy Arc review requests and malformed entries without blocking valid notes",
  () =>
    Effect.gen(function* () {
      const { weave, world, service } = yield* connected;
      world.projects = [project];
      const malformedArc = { ...arcNote("arc_review_revise", { id: "bad-arc" }), arc: null };
      const malformedSpec = { ...note("bad-spec"), spec: null };
      const unknown = { ...arcNote("arc_review_revise", { id: "unknown-kind" }), kind: "future" };
      weave.answer = (body) => ({
        status: 200,
        json: {
          status: "succeeded",
          value:
            body.action === "notes"
              ? [
                  malformedArc,
                  malformedSpec,
                  unknown,
                  note("spec-ok"),
                  arcNote("arc_review_request", { id: "arc-req" }),
                  arcNote("arc_review_request", { id: "arc-req-no-thread", leadThread: null }),
                  arcNote("arc_review_revise", { id: "arc-rev", note: "Add rollout metrics." }),
                  arcNote("arc_review_decline", { id: "arc-dec", note: "Need one more spec." }),
                ]
              : homeValue,
        },
      });
      yield* service.settleDeliveries;
      assert.deepStrictEqual(world.launches, []);
      assert.deepStrictEqual(
        weave.calls.filter(({ body }) => body.action === "claim").map(({ body }) => body.noteId),
        ["spec-ok", "arc-rev", "arc-dec"],
      );
      assert.deepStrictEqual(
        world.sent.map((sent) => [sent.commandId, sent.text]),
        [
          [
            `build-send-back:${tag}:spec-ok:${leadThread}`,
            "Your owner sent YS-260 back: Use the current route",
          ],
          [
            `build-send-back:${tag}:arc-rev:${leadThread}`,
            "Your owner asked for changes to the Arc review on T3-ARC-05 Get the best out of our agentic setup: Add rollout metrics." +
              arcThreadLine(leadThread),
          ],
          [
            `build-send-back:${tag}:arc-dec:${leadThread}`,
            "Your owner declined the Arc review on T3-ARC-05 Get the best out of our agentic setup and kept the Arc open: Need one more spec.",
          ],
        ],
      );
      assert.deepStrictEqual(
        deliveries(weave).map((entry) => [entry.findingId, entry.state, entry.thread]),
        ["spec-ok", "arc-rev", "arc-dec"].map((id) => [
          id,
          "delivered",
          { harness: "t3code", sessionRef: `${environmentId}/${leadThread}` },
        ]),
      );
    }),
);

it.effect("does not retry a legacy Arc review request left in the outbox", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    const legacy = arcNote("arc_review_request", { id: "arc-legacy" });
    h.weave.answer = (body) => ({
      status: body.action === "delivery" ? 503 : 200,
      json: { status: "succeeded", value: body.action === "notes" ? [legacy] : homeValue },
    });
    yield* h.rewrite(
      (sql) => sql`INSERT INTO build_send_back_deliveries
        (finding_id, spec_label, note, state, created_at, weave_origin, note_kind, claimed)
        VALUES (${legacy.id}, ${legacy.arc.ref}, ${legacy.note}, 'delivered',
          '2026-12-03T10:00:00Z', ${origin}, ${legacy.kind}, 1)`,
    );

    const result = yield* h.service.settleDeliveries;
    assert.deepStrictEqual(deliveries(h.weave), []);
    assert.deepStrictEqual(result, { failed: 0 });
  }),
);

it.effect(
  "launches a normal Arc-linked thread without a forgeItem worktree when the lead is missing or archived",
  () =>
    Effect.gen(function* () {
      for (const archived of [false, true]) {
        const { weave, world, service } = yield* connected;
        world.projects = [project];
        world.shell = archived ? { archivedAt: "2026-12-01", deletedAt: null } : null;
        weave.answer = (body) => ({
          status: 200,
          json: {
            status: "succeeded",
            value:
              body.action === "notes"
                ? [
                    arcNote("arc_review_revise", {
                      id: `arc-fallback-${archived ? "archived" : "missing"}`,
                      note: "Review finished specs.",
                      leadThread: archived
                        ? { harness: "t3code", sessionRef: `${environmentId}/${leadThread}` }
                        : null,
                    }),
                  ]
                : homeValue,
          },
        });
        yield* service.settleDeliveries;
        assert.strictEqual(world.sent.length, 0);
        assert.strictEqual(world.launches.length, 1);
        const launched = world.launches[0]!;
        const expectedId = `build-note:${tag}:arc-fallback-${archived ? "archived" : "missing"}`;
        assert.strictEqual(launched.threadId, expectedId);
        assert.strictEqual(launched.projectId, project.id);
        assert.strictEqual(launched.title, "T3-ARC-05: Get the best out of our agentic setup");
        assert.strictEqual(launched.runtimeMode, "full-access");
        assert.deepStrictEqual(launched.modelSelection, project.defaultModelSelection);
        assert.deepStrictEqual(launched.workspaceStrategy, { type: "root" });
        assert.strictEqual(launched.rootIsDefault, true);
        assert.deepStrictEqual(launched.workItem, {
          itemId: "arc-7601",
          number: 7601,
          origin,
        });
        assert.strictEqual(
          launched.initialMessage?.text,
          "Your owner asked for changes to the Arc review on T3-ARC-05 Get the best out of our agentic setup: Review finished specs." +
            arcThreadLine(expectedId),
        );
        assert.deepStrictEqual(deliveries(weave)[0], {
          action: "delivery",
          findingId: `arc-fallback-${archived ? "archived" : "missing"}`,
          state: "delivered",
          environmentId,
          thread: { harness: "t3code", sessionRef: `${environmentId}/${expectedId}` },
        });
      }
    }),
);

it.effect("replays an Arc fallback launch idempotently across a restart and second poll", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    h.world.projects = [project];
    h.world.shell = null;
    h.world.failAfterLaunch = true;
    const revise = arcNote("arc_review_revise", { id: "arc-idempotent", leadThread: null });
    h.weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value: body.action === "notes" ? [revise] : homeValue,
      },
    });
    yield* h.service.settleDeliveries;
    assert.strictEqual(h.world.launches.length, 1);
    assert.deepStrictEqual(deliveries(h.weave), []);
    yield* h.stop;
    const restarted = yield* h.boot;
    yield* restarted.service.settleDeliveries;
    // A second poll listing the same pending note still never launches a second thread.
    yield* restarted.service.settleDeliveries;
    assert.strictEqual(h.world.launches.length, 1);
    assert.deepStrictEqual(
      h.world.launchAttempts.map((a) => [
        String(a.threadId),
        String(a.commandId),
        String(a.initialMessage?.messageId),
        a.workItem,
      ]),
      [
        [
          `build-note:${tag}:arc-idempotent`,
          `build-note:${tag}:arc-idempotent`,
          `build-send-back:${tag}:arc-idempotent:build-note:${tag}:arc-idempotent`,
          { itemId: "arc-7601", number: 7601, origin },
        ],
        [
          `build-note:${tag}:arc-idempotent`,
          `build-note:${tag}:arc-idempotent`,
          `build-send-back:${tag}:arc-idempotent:build-note:${tag}:arc-idempotent`,
          { itemId: "arc-7601", number: 7601, origin },
        ],
      ],
    );
    assert.strictEqual(deliveries(h.weave).at(-1)?.state, "delivered");
    yield* restarted.stop;
  }),
);

it.effect("reports an Arc Revise note undeliverable when no project matches its repository", () =>
  Effect.gen(function* () {
    const { weave, world, service } = yield* connected;
    world.projects = [];
    weave.answer = (body) => ({
      status: 200,
      json: {
        status: "succeeded",
        value:
          body.action === "notes"
            ? [
                arcNote("arc_review_revise", {
                  id: "arc-no-project",
                  leadThread: null,
                  project: "pechhe/missing-repo",
                }),
              ]
            : homeValue,
      },
    });
    yield* service.settleDeliveries;
    assert.strictEqual(world.launches.length, 0);
    assert.deepStrictEqual(deliveries(weave), [
      {
        action: "delivery",
        findingId: "arc-no-project",
        state: "undeliverable",
        environmentId,
        detail: "No registered T3 project matches pechhe/missing-repo.",
      },
    ]);
  }),
);

it.effect(
  "an Arc Revise note whose bare-ref thread is deleted or missing reaches a new Arc-linked thread once",
  () =>
    Effect.gen(function* () {
      for (const shell of [{ archivedAt: null, deletedAt: "2026-12-02" }, null]) {
        const h = yield* connected;
        h.world.projects = [project];
        h.world.shell = shell;
        const revise = arcNote("arc_review_revise", {
          id: "arc-deleted-lead",
          // As a T3 lead reports itself: a bare thread id, meaning this environment.
          leadThread: { harness: "t3code", sessionRef: leadThread },
        });
        // Weave keeps listing it until a report lands; the first report is lost.
        let deliveryStatus = 503;
        h.weave.answer = (body) => ({
          status: body.action === "delivery" ? deliveryStatus : 200,
          json: { status: "succeeded", value: body.action === "notes" ? [revise] : homeValue },
        });
        yield* h.service.settleDeliveries;
        yield* h.stop;
        deliveryStatus = 200;
        const restarted = yield* h.boot;
        yield* restarted.service.settleDeliveries;
        yield* restarted.service.settleDeliveries;
        assert.strictEqual(h.world.sent.length, 0);
        assert.deepStrictEqual(
          h.world.launches.map((launch) => ({
            threadId: launch.threadId,
            workItem: launch.workItem,
          })),
          [
            {
              threadId: ThreadId.make(`build-note:${tag}:arc-deleted-lead`),
              workItem: { itemId: "arc-7601", number: 7601, origin },
            },
          ],
        );
        assert.deepStrictEqual(deliveries(h.weave).at(-1), {
          action: "delivery",
          findingId: "arc-deleted-lead",
          state: "delivered",
          environmentId,
          thread: {
            harness: "t3code",
            sessionRef: `${environmentId}/build-note:${tag}:arc-deleted-lead`,
          },
        });
        yield* restarted.stop;
      }
    }),
);

it.effect("a note retargeted after its send committed never reuses another thread's message", () =>
  Effect.gen(function* () {
    for (const retargeted of [
      { harness: "t3code", sessionRef: `${environmentId}/mcp:thread-new-lead` },
      null,
    ]) {
      const { weave, world, service } = yield* connected;
      world.projects = [project];
      // The send commits, but its report never reaches Weave.
      weave.answer = noteAnswer([note()], 503);
      yield* service.settleDeliveries;
      weave.answer = noteAnswer([note("note-1", retargeted)]);
      yield* service.settleDeliveries;
      const target = retargeted === null ? `build-note:${tag}:note-1` : "mcp:thread-new-lead";
      assert.deepStrictEqual(
        world.messages.map((m) => m.threadId),
        [leadThread, target],
      );
      const [first, second] = world.messages;
      assert.notStrictEqual(first?.messageId, second?.messageId);
      assert.deepStrictEqual(deliveries(weave).at(-1)?.thread, {
        harness: "t3code",
        sessionRef: `${environmentId}/${target}`,
      });
    }
  }),
);

it.effect("a claim another environment took over is never sent from a recovered outbox row", () =>
  Effect.gen(function* () {
    for (const afterRestart of [
      "claimed_elsewhere",
      "delivered_elsewhere",
      "unreadable",
    ] as const) {
      const h = yield* connected;
      h.weave.answer = noteAnswer([note()]);
      // Claimed and queued here, then the process stops before the send commits.
      h.world.failBeforeSend = true;
      yield* h.service.settleDeliveries;
      assert.strictEqual(h.world.sent.length, 0);
      yield* h.stop;
      // Meanwhile it was sent to a new thread and another environment claimed it.
      const elsewhere = { ...note(), claim: { environmentId: "environment-other" } };
      h.weave.answer = (body) =>
        body.action === "notes" && afterRestart === "unreadable"
          ? { status: 503, json: { error: "unavailable" } }
          : noteAnswer(afterRestart === "claimed_elsewhere" ? [elsewhere] : [])(body);
      const restarted = yield* h.boot;
      yield* restarted.service.settleDeliveries;
      // Weave no longer lists it once the other environment has delivered it.
      h.weave.answer = noteAnswer([]);
      yield* restarted.service.settleDeliveries;
      assert.strictEqual(h.world.sent.length, 0, afterRestart);
      assert.deepStrictEqual(deliveries(h.weave), [], afterRestart);
      yield* restarted.stop;
    }
  }),
);

it.effect("reports a note undeliverable when its matching project has no default model", () =>
  Effect.gen(function* () {
    for (const pending of [
      note("spec-no-model", null),
      arcNote("arc_review_revise", { id: "arc-no-model", leadThread: null }),
    ]) {
      const { weave, world, service } = yield* connected;
      world.projects = [{ ...project, defaultModelSelection: null }];
      weave.answer = (body) => ({
        status: 200,
        json: { status: "succeeded", value: body.action === "notes" ? [pending] : homeValue },
      });
      yield* service.settleDeliveries;
      assert.strictEqual(world.launches.length, 0);
      assert.deepStrictEqual(deliveries(weave), [
        {
          action: "delivery",
          findingId: pending.id,
          state: "undeliverable",
          environmentId,
          detail: "The matching T3 project YardSmith has no default model to start a thread with.",
        },
      ]);
    }
  }),
);

it.effect(
  "a note the installed server sent under its old id is not sent again after upgrading",
  () =>
    Effect.gen(function* () {
      for (const committedTo of [leadThread, "mcp:thread-earlier-lead"]) {
        const h = yield* connected;
        h.weave.answer = noteAnswer([note()]);
        // The installed server claims the note, aims it at the lead and stops before marking it delivered.
        h.world.failBeforeSend = true;
        yield* h.service.settleDeliveries;
        yield* h.stop;
        yield* h.queuedBeforeUpgrade;
        // Its send had committed under the id it used before ids named their thread.
        h.world.sent.push({
          threadId: committedTo,
          commandId: "build-send-back:note-1",
          text: "sent",
        });
        const upgraded = yield* h.boot;
        yield* upgraded.service.settleDeliveries;
        // Only a send to this same thread counts: one to an earlier lead is not this delivery.
        assert.deepStrictEqual(
          h.world.sent.map((sent) => sent.commandId),
          committedTo === leadThread
            ? ["build-send-back:note-1"]
            : ["build-send-back:note-1", `build-send-back:note-1:${leadThread}`],
        );
        assert.deepStrictEqual(deliveries(h.weave).at(-1)?.thread, {
          harness: "t3code",
          sessionRef: `${environmentId}/${leadThread}`,
        });
        yield* upgraded.stop;
      }
    }),
);

it.effect("a Weave never withdraws a note another Weave recorded under the same id", () =>
  Effect.gen(function* () {
    for (const [why, answer] of [
      [
        "claimed elsewhere",
        noteAnswer([{ ...note(), claim: { environmentId: "environment-other" } }]),
      ],
      [
        "led elsewhere",
        noteAnswer([
          note("note-1", { harness: "t3code", sessionRef: `environment-other/${leadThread}` }),
        ]),
      ],
      ["claim refused", noteAnswer([note()], 200, "refused")],
    ] as const) {
      const h = yield* connected;
      h.weave.answer = noteAnswer([note()]);
      h.world.failBeforeSend = true;
      yield* h.service.settleDeliveries;
      // Another Weave lists a note of its own with the same id.
      yield* h.connections.connect({ origin: "https://other-weave.example.test", delegation });
      h.weave.answer = answer;
      yield* h.service.settleDeliveries;
      assert.deepStrictEqual(
        (yield* h.outbox).map((row) => [row.findingId, row.weaveOrigin, row.state]),
        [["note-1", origin, "pending"]],
        why,
      );
      // Back on the Weave that recorded it, the note is still delivered.
      yield* h.connections.connect({ origin, delegation });
      h.weave.answer = noteAnswer([note()]);
      yield* h.service.settleDeliveries;
      assert.deepStrictEqual(
        h.world.sent.map((sent) => sent.threadId),
        [leadThread],
        why,
      );
    }
  }),
);

it.effect("a pass never sends a note an overlapping pass cancelled after it listed the note", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    const reporting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const withdrawn = yield* Deferred.make<void>();
    let pass: "first" | "second" = "first";
    // Whichever note the first pass settles first; the other is still to send.
    let held: string | undefined;
    h.weave.answer = (body) =>
      noteAnswer(pass === "first" ? [note("note-1"), note("note-2")] : [note(held)])(body);
    h.weave.hold = (body) => {
      // The first pass is held reporting one note, having listed the other to send next.
      if (pass === "first" && body.action === "delivery" && held === undefined) {
        held = String(body.findingId);
        return Deferred.succeed(reporting, undefined).pipe(Effect.andThen(Deferred.await(release)));
      }
      // The second pass claims what Weave still lists only after withdrawing what it no longer does.
      if (pass === "second" && body.action === "claim")
        return Deferred.succeed(withdrawn, undefined).pipe(Effect.asVoid);
      return Effect.void;
    };
    const first = yield* Effect.forkChild(h.service.settleDeliveries);
    yield* Deferred.await(reporting);
    pass = "second";
    const second = yield* Effect.forkChild(h.service.settleDeliveries);
    yield* Deferred.await(withdrawn);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    assert.deepStrictEqual(
      h.world.sent.map((sent) => sent.commandId),
      [`build-send-back:${tag}:${held}:${leadThread}`],
    );
    assert.deepStrictEqual(
      (yield* h.outbox).map((row) => row.findingId),
      [held],
    );
  }),
);

it.effect(
  "a note retargeted while its earlier send is in flight still reaches its new thread",
  () =>
    Effect.gen(function* () {
      const h = yield* connected;
      h.world.projects = [project];
      const sending = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const claimed = yield* Deferred.make<void>();
      h.world.holdBeforeSend = Deferred.succeed(sending, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      h.weave.answer = noteAnswer([note()]);
      const first = yield* Effect.forkChild(h.service.settleDeliveries);
      yield* Deferred.await(sending);
      // "Start a new thread instead": Weave now lists the note with no lead, so it goes to a new thread.
      h.weave.answer = (body) =>
        body.action === "delivery"
          ? { status: 409, json: { status: "refused", code: "note_claimed_elsewhere" } }
          : noteAnswer([note("note-1", null)])(body);
      h.weave.hold = (body) =>
        body.action === "claim"
          ? Deferred.succeed(claimed, undefined).pipe(Effect.asVoid)
          : Effect.void;
      const second = yield* Effect.forkChild(h.service.settleDeliveries);
      yield* Deferred.await(claimed);
      // One scheduler turn lets the second pass write the new route if nothing holds it back.
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(
        (yield* h.outbox).map((row) => [row.lead, row.state, row.destination]),
        [[null, "delivered", `build-note:${tag}:note-1`]],
      );
      assert.deepStrictEqual(
        h.world.launches.map((launch) => launch.threadId),
        [ThreadId.make(`build-note:${tag}:note-1`)],
      );
    }),
);

it.effect("only the Weave that recorded a note can confirm the claim that sends it", () =>
  Effect.gen(function* () {
    const h = yield* connected;
    h.weave.answer = noteAnswer([note()]);
    h.world.failBeforeSend = true;
    yield* h.service.settleDeliveries;
    assert.isEmpty(h.world.sent);
    // Another Weave lists a note with the same id; this environment reconnects to the first mid-claim.
    yield* h.connections.connect({ origin: "https://other-weave.example.test", delegation });
    const claiming = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    h.weave.hold = (body) =>
      body.action === "claim"
        ? Deferred.succeed(claiming, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void;
    // Only the other Weave's claim succeeds: the first one cannot confirm its own yet.
    let claims = 0;
    h.weave.answer = (body) =>
      body.action === "claim" && ++claims > 1
        ? { status: 503, json: { status: "failed" } }
        : noteAnswer([note()])(body);
    const pass = yield* Effect.forkChild(h.service.settleDeliveries);
    yield* Deferred.await(claiming);
    assert.include(h.weave.calls.at(-1)?.url, "other-weave.example.test");
    yield* h.connections.connect({ origin, delegation });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(pass);
    assert.strictEqual((yield* h.outbox)[0]?.weaveOrigin, origin);
    assert.isEmpty(h.world.sent, "the Weave that recorded the note did not confirm its claim");
    // Its own Weave's confirmation sends it.
    h.weave.answer = noteAnswer([note()]);
    yield* h.service.settleDeliveries;
    assert.deepStrictEqual(
      h.world.sent.map((sent) => sent.threadId),
      [leadThread],
    );
  }),
);

const cloneOrigin = "https://other-weave.example.test";
/** The same note id, as Weave and a clone of its database each list it, with each one's own text. */
const notePair = (
  id: string,
  leads: { readonly first: string | null; readonly clone: string | null },
) => {
  const leadOf = (thread: string | null) =>
    thread === null ? null : { harness: "t3code", sessionRef: `${environmentId}/${thread}` };
  return {
    first: { ...note(id, leadOf(leads.first)), note: "Text written only on the first Weave" },
    clone: { ...note(id, leadOf(leads.clone)), note: "Text written only on the clone" },
  };
};

it.effect(
  "a clone listing a pending note's id gets only its own text, and the first keeps its row",
  () =>
    Effect.gen(function* () {
      const h = yield* connected;
      const cloneThread = "mcp:clone-thread";
      const { first, clone } = notePair("shared-note", { first: leadThread, clone: cloneThread });
      h.weave.answer = noteAnswer([first]);
      h.world.failBeforeSend = true;
      yield* h.service.settleDeliveries;
      assert.isEmpty(h.world.sent);
      yield* h.connections.connect({ origin: cloneOrigin, delegation });
      h.weave.answer = noteAnswer([clone]);
      yield* h.service.settleDeliveries;
      assert.deepStrictEqual(
        (yield* h.outbox).map((row) => [row.weaveOrigin, row.state]),
        [
          [origin, "pending"],
          [cloneOrigin, "delivered"],
        ],
      );
      assert.deepStrictEqual(
        h.world.sent.map((sent) => sent.threadId),
        [cloneThread],
      );
      assert.include(h.world.sent[0]?.text, clone.note);
      assert.notInclude(h.world.sent[0]?.text, first.note);
      const reported = h.weave.calls.filter((call) => call.body.action === "delivery");
      assert.deepStrictEqual(
        reported.map((call) => [new URL(call.url).origin, call.body.thread]),
        [[cloneOrigin, { harness: "t3code", sessionRef: `${environmentId}/${cloneThread}` }]],
      );
      // Back on the first Weave, its own note still reaches its own lead.
      yield* h.connections.connect({ origin, delegation });
      h.weave.answer = noteAnswer([first]);
      yield* h.service.settleDeliveries;
      assert.deepStrictEqual(
        h.world.sent.map((sent) => [sent.threadId, sent.text.includes(first.note)]),
        [
          [cloneThread, false],
          [leadThread, true],
        ],
      );
      assert.deepStrictEqual(
        (yield* h.outbox).map((row) => [row.weaveOrigin, row.state]),
        [
          [origin, "delivered"],
          [cloneOrigin, "delivered"],
        ],
      );
    }),
);

/** Each of two Weaves lists a note with the same id, sharing a lead or each launching its own thread. */
const twoWeavesKeepTheirNotesApart = (firstOrigin: string, secondOrigin: string) =>
  Effect.gen(function* () {
    const firstTag = ForgeHome.weaveNoteTag(firstOrigin);
    const secondTag = ForgeHome.weaveNoteTag(secondOrigin);
    for (const shared of ["fallback", "lead"] as const) {
      const h = yield* makeHarness;
      const server = yield* h.boot;
      yield* server.connections.connect({ origin: firstOrigin, delegation });
      h.world.projects = [project];
      const lead = shared === "lead" ? leadThread : null;
      const { first, clone } = notePair("shared-note", { first: lead, clone: lead });
      h.weave.answer = noteAnswer([first]);
      yield* server.service.settleDeliveries;
      yield* server.connections.connect({ origin: secondOrigin, delegation });
      h.weave.answer = noteAnswer([clone]);
      yield* server.service.settleDeliveries;
      const written =
        shared === "fallback"
          ? h.world.launches.map((launch) => ({
              threadId: String(launch.threadId),
              text: launch.initialMessage?.text ?? "",
            }))
          : h.world.sent;
      assert.deepStrictEqual(
        written.map((each) => [
          each.threadId,
          each.text.includes(first.note),
          each.text.includes(clone.note),
        ]),
        shared === "fallback"
          ? [
              [`build-note:${firstTag}:shared-note`, true, false],
              [`build-note:${secondTag}:shared-note`, false, true],
            ]
          : [
              [leadThread, true, false],
              [leadThread, false, true],
            ],
        shared,
      );
      assert.deepStrictEqual(
        deliveries(h.weave).map((report) => report.thread),
        (shared === "fallback"
          ? [`build-note:${firstTag}:shared-note`, `build-note:${secondTag}:shared-note`]
          : [leadThread, leadThread]
        ).map((thread) => ({ harness: "t3code", sessionRef: `${environmentId}/${thread}` })),
        shared,
      );
      yield* server.stop;
    }
  });

it.effect("two Weaves' notes with the same id reach their own threads, never each other's", () =>
  twoWeavesKeepTheirNotesApart(origin, cloneOrigin),
);

it.effect("local http and https Weaves on one host and port keep their notes apart", () =>
  twoWeavesKeepTheirNotesApart("http://localhost:3219", "https://localhost:3219"),
);

it("tags a note's ids with its Weave's whole origin, safe to split on `:` and `/`", () => {
  assert.deepStrictEqual(
    ["http://localhost:3219", "https://localhost:3219", "http://[::1]:3219", origin].map(
      ForgeHome.weaveNoteTag,
    ),
    [
      "http_3a_2f_2flocalhost_3a3219",
      "https_3a_2f_2flocalhost_3a3219",
      "http_3a_2f_2f_5b_3a_3a1_5d_3a3219",
      "https_3a_2f_2fweave.example.test",
    ],
  );
  // The address Weave moved from is the same Weave.
  assert.strictEqual(
    ForgeHome.weaveNoteTag("https://hq.yardsmith.co.uk"),
    ForgeHome.weaveNoteTag(DEFAULT_WEAVE_ORIGIN),
  );
  // An escape is never mistaken for the byte it stands in for.
  assert.notStrictEqual(
    ForgeHome.weaveNoteTag("https://a_3a.test"),
    ForgeHome.weaveNoteTag("https://a:.test"),
  );
});

it.effect("a note recorded at the address its Weave moved from keeps its one row", () =>
  Effect.gen(function* () {
    const movedFrom = "https://hq.yardsmith.co.uk";
    for (const lead of [leadThread, "mcp:thread-new-lead"]) {
      const h = yield* makeHarness;
      const server = yield* h.boot;
      yield* server.connections.connect({ origin: DEFAULT_WEAVE_ORIGIN, delegation });
      h.weave.answer = noteAnswer([note()]);
      h.world.failBeforeSend = true;
      yield* server.service.settleDeliveries;
      // The row was queued while Weave still answered at its old address.
      yield* h.rewrite(
        (sql) => sql`UPDATE build_send_back_deliveries SET weave_origin = ${movedFrom}`,
      );
      h.weave.answer = noteAnswer([
        note("note-1", { harness: "t3code", sessionRef: `${environmentId}/${lead}` }),
      ]);
      yield* server.service.settleDeliveries;
      assert.deepStrictEqual(
        (yield* h.outbox).map((row) => [row.weaveOrigin, row.state, row.destination]),
        // Retargeting rewrites the row at the address Weave answers on now.
        [[lead === leadThread ? movedFrom : DEFAULT_WEAVE_ORIGIN, "delivered", lead]],
        lead,
      );
      assert.deepStrictEqual(
        h.world.sent.map((sent) => sent.commandId),
        [`build-send-back:${ForgeHome.weaveNoteTag(DEFAULT_WEAVE_ORIGIN)}:note-1:${lead}`],
        lead,
      );
      assert.strictEqual(
        ForgeHome.weaveNoteTag(movedFrom),
        ForgeHome.weaveNoteTag(DEFAULT_WEAVE_ORIGIN),
      );
      yield* server.stop;
    }
  }),
);

it.effect(
  "a fallback thread an installed server launched before the upgrade is not launched again",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.world.projects = [project];
      // The installed server queued and aimed the note at its fallback thread, and its launch committed.
      yield* h.rewrite(
        (sql) => sql`INSERT INTO build_send_back_deliveries
        (finding_id, spec_label, note, state, created_at, weave_origin, note_kind, spec_project,
          spec_number, claimed, delivered_thread_id, legacy_ids)
        VALUES ('note-1', 'YS-260', 'Use the current route', 'pending', '2026-01-01T00:00:00.000Z',
          ${origin}, 'send_back', 'pechhe/yardsmith', 4530, 1, 'build-note:note-1', 1)`,
      );
      h.world.launches.push({ commandId: CommandId.make("build-note:note-1") } as never);
      const server = yield* h.boot;
      yield* server.connections.connect({ origin, delegation });
      h.weave.answer = noteAnswer([note("note-1", null)]);
      yield* server.service.settleDeliveries;
      assert.deepStrictEqual(
        h.world.launchAttempts.map((launch) => [String(launch.commandId), String(launch.threadId)]),
        [["build-note:note-1", "build-note:note-1"]],
      );
      assert.strictEqual(h.world.launches.length, 1);
      assert.deepStrictEqual(deliveries(h.weave).at(-1)?.thread, {
        harness: "t3code",
        sessionRef: `${environmentId}/build-note:note-1`,
      });
    }),
);
