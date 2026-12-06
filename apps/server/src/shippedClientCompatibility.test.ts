import {
  DEFAULT_SERVER_SETTINGS,
  ChampionRelayedApproval,
  ChatAttachment,
  ChatFileAttachment,
  OrchestrationV2ThreadChampion,
  Experiment,
  EnvironmentId,
  ExperimentAssignment,
  NodeId,
  OrchestrationV2DelegatedCompletionTaskDeliveryState,
  OrchestrationV2Notification,
  OrchestrationV2OwnerWait,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadArcRun,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStanding,
  RunId,
  ProjectId,
  ScheduledTask,
  ProviderInstanceId,
  ProviderDriverKind,
  ServerProviderUsageSlot,
  ServerSettings,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { pooledFavoriteModel } from "@t3tools/shared/accountPools";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { settingsForClient } from "./serverSettings.ts";
import { rpcSerializationForClient } from "./clientRoleSerialization.ts";
import {
  expireSubagentRecordDetail,
  expireTurnItemDetail,
  projectTurnItemForWire,
} from "./orchestration-v2/WireProjection.ts";

// Frozen from the upstream release before the fork's first settings addition (fork/shipped-client).
// To refresh it for a newer shipped client, extract that release's packages/contracts and write
// JSON.stringify(Schema.toJsonSchemaDocument(Schema.toEncoded(ServerSettings))) from its settings.ts.
const loadShippedSettingsSchema = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(
    new URL("../../../fork/shipped-client/server-settings.schema.json", import.meta.url).pathname,
  );
  const schema: JsonSchema = JSON.parse(text).schema;
  return schema;
});

interface JsonSchema {
  readonly type?: string | ReadonlyArray<string>;
  readonly enum?: ReadonlyArray<unknown>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: ReadonlyArray<string>;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: JsonSchema;
}

// Only the keywords Effect emits for settings. Unknown keys pass, like Schema.Struct decoding.
function violations(value: unknown, schema: JsonSchema, at: string): ReadonlyArray<string> {
  if (schema.anyOf) {
    const attempts = schema.anyOf.map((branch) => violations(value, branch, at));
    return attempts.some((found) => found.length === 0) ? [] : (attempts[0] ?? []);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return [`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`];
  }
  const types = schema.type === undefined ? [] : [schema.type].flat();
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const matches = (type: string) =>
    type === actual || (type === "integer" && Number.isInteger(value));
  if (types.length > 0 && !types.some(matches)) {
    return [`${at}: expected ${types.join("|")}, got ${actual}`];
  }
  if (actual === "array" && schema.items) {
    const items = schema.items;
    return (value as ReadonlyArray<unknown>).flatMap((item, index) =>
      violations(item, items, `${at}[${index}]`),
    );
  }
  if (actual !== "object") return [];
  const record = value as Record<string, unknown>;
  const missing = (schema.required ?? [])
    .filter((key) => !(key in record))
    .map((key) => `${at}.${key}: missing`);
  const declared = Object.entries(schema.properties ?? {}).flatMap(([key, child]) =>
    key in record ? violations(record[key], child, `${at}.${key}`) : [],
  );
  const extra = schema.additionalProperties;
  const mapped =
    typeof extra === "object"
      ? Object.entries(record)
          .filter(([key]) => !(key in (schema.properties ?? {})))
          .flatMap(([key, child]) => violations(child, extra, `${at}.${key}`))
      : [];
  return [...missing, ...declared, ...mapped];
}

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeEffect(ServerSettings);
const encodeOwnerWait = Schema.encodeSync(OrchestrationV2OwnerWait);
const decodeOwnerWait = Schema.decodeSync(OrchestrationV2OwnerWait);
const decodeShippedOwnerWait = Schema.decodeSync(
  Schema.Struct({
    question: OrchestrationV2OwnerWait.fields.question,
    startedAt: OrchestrationV2OwnerWait.fields.startedAt,
  }),
);
const encodeExperiment = Schema.encodeSync(Experiment);
const encodeAssignment = Schema.encodeSync(ExperimentAssignment);
const decodeAssignment = Schema.decodeUnknownSync(ExperimentAssignment);

const forkSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  away: true,
  awaySchedule: {
    enabled: true,
    startTime: "23:00",
    autoOffAfterTime: "05:00",
    timezone: "Europe/London",
  },
  awayState: {
    turnedOnAt: "2026-12-01T23:00:00Z",
    lastOffAt: "2026-12-01T08:00:00Z",
    lastScheduledOnDate: "2026-12-01",
  },
  responseStreamingMode: "live" as const,
  pooledModelKeys: ["claude-opus-5-5"],
  favorites: [
    { provider: ProviderInstanceId.make("pi"), model: pooledFavoriteModel("claude-opus-5-5") },
  ],
  modelAccounts: { "claude-opus-5-5": ["claudeAgent", "pi:antigravity"] },
  modelLinks: { "claude-opus-5-5-1017": "claude-opus-5-5" },
  modelRouting: {
    "claude-opus-5-5": {
      primary: ["claudeAgent"],
      overflow: ["pi:anthropic-yardsmith"],
      primaryOrder: "soonest" as const,
    },
  },
  accountReserves: { claudeAgent: { percent: 10, allowedModels: ["claude-opus-5-5"] } },
  agentBrowserSignIn: {
    path: "/dev/agent-login?as={persona}&next={next}",
    defaultPersona: "admin",
  },
  projectSettingsOverrides: {
    [ProjectId.make("live")]: { responseStreamingMode: "live" as const, agentBrowserSignIn: null },
  },
};

it.effect("the frozen shipped-client schema rejects what a fork-only value would send", () =>
  Effect.gen(function* () {
    const shipped = yield* loadShippedSettingsSchema;
    assert.notDeepEqual(violations(encodeSettings(forkSettings), shipped, "settings"), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "settings sent to a client that has not opted into fork features decode as the shipped client",
  () =>
    Effect.gen(function* () {
      const shipped = yield* loadShippedSettingsSchema;
      const sent = encodeSettings(
        settingsForClient(forkSettings, { liveResponseStreaming: false }),
      );
      assert.deepEqual(violations(sent, shipped, "settings"), []);
      const decoded = yield* decodeSettings(sent);
      assert.deepEqual(decoded.awaySchedule, forkSettings.awaySchedule);
      assert.deepEqual(decoded.awayState, forkSettings.awayState);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("shipped clients ignore the optional Away marker on an owner wait", () => {
  const oldWait = { question: "May I publish?", startedAt: "2026-12-02T03:00:00Z" };
  const sent = encodeOwnerWait({ ...oldWait, setWhileAway: true });
  assert.deepEqual(decodeShippedOwnerWait(sent), oldWait);
  assert.deepEqual(decodeOwnerWait(oldWait), oldWait);
});

it("a client that predates endedThreadWatches still decodes a thread shell that carries it", () => {
  const { id, title, parkedWaits } = OrchestrationV2ThreadShell.fields;
  const shippedShell = Schema.Struct({ id, title, parkedWaits });
  const decoded = Schema.decodeUnknownSync(shippedShell)({
    id: "thread-1",
    title: "Lead",
    endedThreadWatches: [
      { threadId: "thread-2", title: "Worker", endedAt: "2026-10-22T00:00:00Z" },
    ],
  });
  assert.deepEqual(Object.keys(decoded).toSorted(), ["id", "title"]);
});

it("a shipped client ignores additive Champion owner and approval origin metadata", () => {
  const { id, title, parkedWaits } = OrchestrationV2ThreadShell.fields;
  const shippedShell = Schema.Struct({ id, title, parkedWaits });
  const decoded = Schema.decodeUnknownSync(shippedShell)({
    id: "thread-champion",
    title: "Quality",
    champion: { id: "quality", attention: false },
  });
  assert.deepEqual(Object.keys(decoded).toSorted(), ["id", "title"]);
  const approval = {
    quote: "Yes, go ahead.",
    threadId: "source-thread",
    threadTitle: "Performance pass",
    model: "m",
    approvedAt: "2026-11-07T00:00:00.000Z",
    sourceEnvironment: { id: "mac", label: "Mac" },
  };
  const shippedApproval = decodeShippedApproval(approval);
  assert.notProperty(shippedApproval, "sourceEnvironment");
  assert.equal(shippedApproval.quote, approval.quote);
});

const { providerFamily: _family, ...shippedSlotFields } = ServerProviderUsageSlot.fields;
const decodeShippedUsageSlot = Schema.decodeUnknownSync(Schema.Struct(shippedSlotFields));

it("a shipped client reads a Pi usage slot that names its provider family", () => {
  const decoded = decodeShippedUsageSlot({
    instanceId: "pi",
    accountKey: "antigravity-hfpetch",
    label: "Antigravity · hfpetch",
    usageLimits: { checkedAt: "2026-11-22T00:00:00.000Z", windows: [] },
    providerFamily: "antigravity",
  });
  assert.notProperty(decoded, "providerFamily");
  assert.equal(decoded.accountKey, "antigravity-hfpetch");
});

const {
  kind: _kind,
  name: _name,
  findingId: _findingId,
  severity: _severity,
  trigger: _trigger,
  resolved: _resolved,
  ...shippedChampionFields
} = OrchestrationV2ThreadChampion.fields;
const decodeShippedChampion = Schema.decodeUnknownSync(Schema.Struct(shippedChampionFields));

it("a shipped client reads an escalation thread's Champion as id and attention only", () => {
  const decoded = decodeShippedChampion({
    id: "quality",
    attention: true,
    kind: "escalation",
    name: "Quality",
    findingId: null,
    severity: "stuck",
    trigger: "Failed 3 checks in a row",
    resolved: false,
  });
  assert.deepEqual(decoded, { id: "quality", attention: true });
});

const { sourceEnvironment: _source, ...shippedApprovalFields } = ChampionRelayedApproval.fields;
const decodeShippedApproval = Schema.decodeSync(Schema.Struct(shippedApprovalFields));

const decodeSubagent = Schema.decodeSync(OrchestrationV2Subagent);
const encodeSubagent = Schema.encodeSync(OrchestrationV2Subagent);

it("a shipped client decodes a task its parent's Stop paused as an interrupted task", () => {
  const {
    pausedByParentStop: _paused,
    detailRemoved: _removed,
    ...fields
  } = OrchestrationV2Subagent.fields;
  // What a shipped client knows of a task: no pause or expiry mark, and a delivery without its
  // stop flag.
  const shippedTask = Schema.Struct({
    ...fields,
    completionDelivery: Schema.optional(
      Schema.Struct({
        state: OrchestrationV2DelegatedCompletionTaskDeliveryState,
        observedByRunId: Schema.NullOr(RunId),
      }),
    ),
  });
  const now = DateTime.makeUnsafe("2026-11-10T09:00:00.000Z");
  const wire = decodeSubagent({
    id: "node:task",
    threadId: "thread-lead",
    runId: "run-lead",
    parentNodeId: "node:root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: "thread-child",
    nativeTaskRef: null,
    prompt: "Lead the Spec.",
    title: null,
    model: null,
    status: "interrupted",
    result: "Stopped with its parent.",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    pausedByParentStop: true,
    completionDelivery: { state: "disposed", observedByRunId: null, stopped: true },
  });
  const decoded = Schema.decodeSync(shippedTask)(wire);
  assert.equal(decoded.status, "interrupted");
  assert.notProperty(decoded, "pausedByParentStop");
  // A task whose parent's detail expired keeps a string prompt and an optional marker.
  const expired = expireSubagentRecordDetail(
    { ...wire, status: "completed", pausedByParentStop: undefined },
    { at: "2026-11-16T00:00:00.000Z", afterDays: 14 },
  )!;
  assert.property(expired, "detailRemoved");
  const shippedExpired = Schema.decodeSync(shippedTask)(encodeSubagent(expired));
  assert.equal(shippedExpired.prompt, "");
  assert.equal(shippedExpired.result, "Stopped with its parent.");
});

// Frozen from upstream's thread shell (fork/shipped-client/thread-shell.schema.json, pingdotgg/t3code
// 20c3dd3689, v0.1.9-nightly.20261110.4478), which has no watches or parked waits.
// To refresh it, extract that release's packages/contracts and write
// JSON.stringify(Schema.toJsonSchemaDocument(Schema.toEncoded(OrchestrationV2ThreadShell))).
const loadShippedThreadShellSchema = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(
    new URL("../../../fork/shipped-client/thread-shell.schema.json", import.meta.url).pathname,
  );
  const schema: JsonSchema = JSON.parse(text).schema;
  return schema;
});

const forkThreadShell = (extra: Record<string, unknown>) => ({
  createdBy: "agent",
  creationSource: "mcp",
  id: "thread-lead",
  projectId: "project-1",
  title: "Lead",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-lead" },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: "run-1",
  activeRunId: null,
  status: "completed",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: "2026-11-10T09:00:00.000Z",
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  itemCount: 4,
  visibleItemCount: 4,
  createdAt: "2026-11-10T08:00:00.000Z",
  updatedAt: "2026-11-10T09:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  standing: { state: "finished" },
  parkedWaitGaveUp: { title: "Earlier wait", at: "2026-11-09T09:00:00.000Z" },
  parkedWaitWoke: { title: "Earlier wake", at: "2026-11-09T10:00:00.000Z" },
  ...extra,
});

const forkShellJson = Schema.toCodecJson(OrchestrationV2ThreadShell);

const decodeForkShell = Schema.decodeUnknownSync(forkShellJson);

const encodeForkShell = (extra: Record<string, unknown>) =>
  JSON.parse(
    JSON.stringify(Schema.encodeSync(forkShellJson)(decodeForkShell(forkThreadShell(extra)))),
  );

it.effect("a shipped client decodes a thread whose model selection pins its account", () =>
  Effect.gen(function* () {
    const shipped = yield* loadShippedThreadShellSchema;
    const sent = encodeForkShell({
      modelSelection: { instanceId: "codex", model: "gpt-6.1-sol", pinned: true },
    });
    assert.deepEqual(sent.modelSelection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      pinned: true,
    });
    assert.deepEqual(violations(sent, shipped, "shell"), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a shipped client decodes threads waiting on Production, a time, a thread or the owner",
  () =>
    Effect.gen(function* () {
      const shipped = yield* loadShippedThreadShellSchema;
      const parked = [
        {
          id: "parked-wait:production",
          title: "Commit abc1234 reaching Production",
          startedAt: "2026-11-10T09:00:00.000Z",
          target: { kind: "production" as const, commitId: "abc1234" },
          expectedAt: "2026-11-11T09:00:00.000Z",
          givesUpAt: "2026-11-12T09:00:00.000Z",
          note: "Check the release notes.",
        },
        {
          id: "parked-wait:time",
          title: "Until 2026-11-11T09:00:00.000Z",
          startedAt: "2026-11-10T09:00:00.000Z",
          target: { kind: "time" as const, at: "2026-11-11T09:00:00.000Z" },
        },
        {
          id: "wait:thread",
          title: "Worker",
          startedAt: "2026-11-10T09:00:00.000Z",
          target: { kind: "thread" as const, threadId: ThreadId.make("thread-worker") },
          expectedAt: "2026-11-10T10:00:00.000Z",
          givesUpAt: "2026-11-10T11:00:00.000Z",
        },
      ];
      for (const wait of parked) {
        const sent = encodeForkShell({ parkedWaits: [wait] });
        assert.deepEqual(sent.parkedWaits, [wait]);
        assert.deepEqual(violations(sent, shipped, wait.target.kind), []);
        // The fork's own decoding keeps the wait.
        assert.deepEqual(decodeForkShell(sent).parkedWaits, [wait]);
      }
      // A question to the owner travels in its own field and in standing, both unknown upstream.
      const ownerWait = { question: "Which option?", startedAt: "2026-11-10T09:30:00.000Z" };
      const asking = encodeForkShell({
        ownerWait,
        parkedWaits: [parked[2]],
        standing: { state: "needs_you", question: ownerWait.question },
      });
      assert.deepEqual(violations(asking, shipped, "owner"), []);
      assert.deepEqual(decodeForkShell(asking).ownerWait, ownerWait);
      assert.notProperty(shipped.properties ?? {}, "parkedWaits");
      assert.notProperty(shipped.properties ?? {}, "ownerWait");
      assert.notProperty(shipped.properties ?? {}, "standing");
      const wire = encodeForkShell({ parkedWaits: [parked[0]] });
      // The frozen schema still catches a shell a shipped client could not read.
      const { status: _status, ...withoutStatus } = wire;
      assert.notDeepEqual(violations(withoutStatus, shipped, "shell"), []);
      assert.notDeepEqual(violations({ ...wire, status: "parked" }, shipped, "shell"), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a shipped client decodes a shell carrying an Arc run plan and current Spec", () =>
  Effect.gen(function* () {
    const shipped = yield* loadShippedThreadShellSchema;
    const arcRun: OrchestrationV2ThreadArcRun = {
      arc: { number: 12, ref: "T3-ARC-12" },
      specs: [101, 102],
      plan: [102, 101],
      current: 102,
      state: "active",
      startedAt: "2026-11-13T09:00:00.000Z",
      progressAt: "2026-11-13T09:00:00.000Z",
      ceilingSince: "2026-11-13T09:00:00.000Z",
    };
    const stanceChoice = { stance: "orchestrate", chosenBy: "agent" };
    const sent = encodeForkShell({ arcRun, stanceChoice });
    assert.deepEqual(sent.stanceChoice, stanceChoice);
    assert.deepEqual(decodeForkShell(sent).stanceChoice, stanceChoice);
    assert.deepEqual(sent.arcRun, arcRun);
    assert.deepEqual(violations(sent, shipped, "shell"), []);
    assert.deepEqual(decodeForkShell(sent).arcRun, arcRun);
    assert.notProperty(shipped.properties ?? {}, "arcRun");
    assert.notProperty(shipped.properties ?? {}, "stanceChoice");
  }).pipe(Effect.provide(NodeServices.layer)),
);

const decodeStanding = Schema.decodeUnknownSync(OrchestrationV2ThreadStanding);

it("a shipped client decodes a stalled thread and one that waits on the owner as threads it knows", () => {
  const { id, title, status, pendingBackgroundTasks, blockedOnThreadWait } =
    OrchestrationV2ThreadShell.fields;
  const shippedShell = Schema.Struct({
    id,
    title,
    status,
    pendingBackgroundTasks,
    blockedOnThreadWait,
  });
  const stalledWire = {
    id: "thread-stalled",
    title: "Lead",
    status: "completed",
    blockedOnThreadWait: true,
    pendingBackgroundTasks: [{ taskId: "task-1", kind: "subagent" }],
    standing: {
      state: "stalled",
      stalled: { childThreadId: "thread-child", title: "Quiet", since: "2026-11-10T08:00:00.000Z" },
    },
  };
  const waitingOnOwnerWire = {
    id: "thread-owner",
    title: "Lead",
    status: "completed",
    parkedWaits: [
      {
        id: "wait:1",
        title: "Ship it",
        startedAt: "2026-11-10T09:00:00.000Z",
        target: { kind: "build_item", number: 7, until: "unblocked" },
        waitsOnPerson: { need: "acceptance", title: "Ship it" },
      },
    ],
    standing: {
      state: "needs_you",
      waitsOnPerson: { kind: "build_item", number: 7, title: "Ship it", need: "acceptance" },
    },
  };
  const checkWaitWire = {
    id: "thread-check-wait",
    title: "Telemetry check",
    status: "completed",
    parkedWaits: [
      {
        id: "wait:long",
        title: "Check call drops",
        startedAt: "2026-11-10T09:00:00.000Z",
        target: { kind: "time", at: "2026-11-10T15:00:00.000Z" },
        overdueAt: "2026-11-10T10:00:00.000Z",
      },
    ],
    standing: {
      state: "needs_you",
      reason: "check_wait",
      waitReview: {
        waitId: "wait:long",
        title: "Check call drops",
        kind: "time",
        startedAt: "2026-11-10T09:00:00.000Z",
        flaggedAt: "2026-11-10T09:00:00.000Z",
        endsAt: "2026-11-10T15:00:00.000Z",
        reason: "long_wait",
      },
    },
  };
  const landingWire = {
    id: "thread-landing",
    title: "Landing search fix",
    status: "completed",
    parkedWaits: [
      {
        id: "wait:landing",
        title: "pechhe/yardsmith",
        startedAt: "2026-11-10T09:00:00.000Z",
        target: { kind: "landing", operationId: "op_123" },
        landingStage: "verifying",
      },
    ],
    standing: {
      state: "waiting",
      waitCategory: "landing",
    },
  };
  const releaseWaitWire = {
    id: "thread-release",
    title: "Release check",
    status: "completed",
    parkedWaits: [
      {
        id: "wait:prod",
        title: "pechhe/yardsmith",
        startedAt: "2026-11-10T09:00:00.000Z",
        target: { kind: "production", commitId: "abc1234" },
        waitsOnPerson: { need: "release_approval", title: "pechhe/yardsmith" },
      },
    ],
    standing: {
      state: "needs_you",
      reason: "release",
      waitsOnPerson: {
        kind: "production",
        title: "pechhe/yardsmith",
        need: "release_approval",
      },
    },
  };
  const inferredNeedsYouWire = {
    id: "thread-inferred-needs-you",
    title: "Hybrid check",
    status: "completed",
    standing: {
      state: "needs_you",
      reason: "inferred",
      inferredAt: "2026-11-10T10:00:00.000Z",
      inferredRunId: "run:1",
    },
  };
  for (const wire of [
    stalledWire,
    waitingOnOwnerWire,
    checkWaitWire,
    landingWire,
    releaseWaitWire,
    inferredNeedsYouWire,
  ]) {
    const decoded = Schema.decodeUnknownSync(shippedShell)(wire);
    assert.equal(decoded.status, "completed");
    assert.notProperty(decoded, "standing");
    // The same wire is what the fork's own clients read.
    const forkDecoded: unknown = decodeStanding(wire.standing);
    assert.deepEqual(forkDecoded, wire.standing);
  }
});

const encodeNotification = Schema.encodeSync(OrchestrationV2Notification);

it("a shipped client reads a watch on a thread in another environment as a thread watch", () => {
  // What a shipped client reads: a thread target is its kind and thread id, a stored thread
  // wake the legacy background-task source. The environment is an extra key it ignores.
  const shippedWatch = Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    startedAt: Schema.String,
    target: Schema.Struct({ kind: Schema.Literal("thread"), threadId: Schema.String }),
  });
  const watch = {
    id: "thread-watch:remote",
    title: "Fix the login on the box",
    startedAt: "2026-11-12T09:00:00.000Z",
    target: { kind: "thread", threadId: "thread-box", environmentId: "environment-box" },
  };
  const decoded = Schema.decodeUnknownSync(shippedWatch)(watch);
  assert.deepEqual(decoded.target, { kind: "thread", threadId: "thread-box" });

  const wake = encodeNotification({
    source: {
      kind: "thread",
      threadId: ThreadId.make("thread-box"),
      environmentId: EnvironmentId.make("environment-box"),
    },
    outcome: "completed",
    summary: "Finished: Fix the login on the box",
  });
  const shippedSource = Schema.Struct({
    kind: Schema.Literal("background_task"),
    work: Schema.Literal("thread"),
    threadId: Schema.String,
  });
  assert.deepEqual(Schema.decodeUnknownSync(shippedSource)(wake.source), {
    kind: "background_task",
    work: "thread",
    threadId: "thread-box",
  });
});

it("shipped thread shells ignore managed roles and preceding fork clients accept reviewer", () => {
  const { id, title } = OrchestrationV2ThreadShell.fields;
  const shippedShell = Schema.Struct({ id, title });
  // The preceding fork's AgentTaskBinding accepted these three wire role values.
  const precedingForkShell = Schema.Struct({
    id,
    title,
    agentTask: Schema.Struct({
      role: Schema.Literals(["reviewer", "ticket-reviewer", "spec-reviewer"]),
    }),
  });
  const wire = { id: "thread-review", title: "Reviewer", agentTask: { role: "reviewer" } };
  assert.deepEqual(Schema.decodeSync(shippedShell)(wire), {
    id: "thread-review",
    title: "Reviewer",
  });
  assert.strictEqual(
    Schema.decodeSync(precedingForkShell)({ ...wire, agentTask: { role: "reviewer" } }).agentTask
      .role,
    "reviewer",
  );
});

// Upstream builds have no experiments; the fork's own clients from before T3-393 read them
// against these schemas (fork/shipped-client/experiments.schema.json, frozen at bd0027eb).
const loadFrozenExperimentSchemas = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(
    new URL("../../../fork/shipped-client/experiments.schema.json", import.meta.url).pathname,
  );
  const parsed = JSON.parse(text);
  return {
    experiment: parsed.experiment.schema as JsonSchema,
    assignment: parsed.assignment.schema as JsonSchema,
  };
});

const trial = {
  id: "trial",
  title: "Trial",
  question: "Which is better?",
  primaryOutcome: "Results",
  maxAssignments: 40,
  endsAt: "2999-01-01T00:00:00Z",
  stopConditions: [],
  codeRevision: null,
  briefRevision: null,
  revision: 1,
  createdAt: "2026-11-05T00:00:00Z",
  startedAt: "2026-11-05T00:00:00Z",
  updatedAt: "2026-11-05T00:00:00Z",
  eligibility: { projectIds: [], models: [], taskCategories: [] },
};
const sol = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.1-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const newTrials: ReadonlyArray<Experiment> = [
  {
    ...trial,
    status: "running",
    lever: "delegation",
    eligibility: { ...trial.eligibility, agentRoles: ["scout"] },
    variants: [
      { id: "a", label: "A", modelSelection: { ...sol, options: [] } },
      { id: "b", label: "B", modelSelection: sol },
    ],
  },
  {
    ...trial,
    status: "paused",
    lever: "instruction",
    variants: [
      { id: "today", label: "Today's instructions" },
      {
        id: "added",
        label: "With checklist",
        instructions: {
          sourcePath: "added-text",
          revision: "added-text",
          sha256: "a".repeat(64),
          text: "Add a severity checklist.",
        },
      },
    ],
  },
  {
    ...trial,
    status: "stopped",
    adoptedVariantId: "earlier",
    lever: "orchestration-policy",
    variants: [
      { id: "inline", label: "Inline first", allocationPolicy: "inline-first" },
      { id: "earlier", label: "Delegate earlier", allocationPolicy: "delegate-earlier" },
    ],
  },
];

it.effect("a fork client from before T3-393 reads new trials and their pause and stop", () =>
  Effect.gen(function* () {
    const frozen = yield* loadFrozenExperimentSchemas;
    for (const value of newTrials)
      assert.deepEqual(violations(encodeExperiment(value), frozen.experiment, value.lever), []);
    const assignment: ExperimentAssignment = {
      id: "assignment",
      experimentId: "trial",
      revision: 1,
      lever: "orchestration-policy",
      unitKind: "thread",
      unitId: "delivery:7",
      threadId: ThreadId.make("lead"),
      projectId: ProjectId.make("project"),
      taskCategory: null,
      boundaryRunId: null,
      variant: newTrials[2]!.variants[1]!,
      assignedModelSelection: sol,
      enrollment: "new",
      assignmentMethod: "randomized",
      assignedAt: "2026-11-05T00:00:00Z",
      codeRevision: null,
      briefRevision: null,
      provenance: null,
    };
    assert.deepEqual(violations(encodeAssignment(assignment), frozen.assignment, "a"), []);
    // A task saved with the retired `demanding` flag reads back without it and still decodes.
    const saved = decodeAssignment({
      ...encodeAssignment(assignment),
      lever: "delegation",
      variant: newTrials[0]!.variants[1]!,
      agentTask: {
        role: "scout",
        taskClass: "non-ui",
        workId: "work",
        attemptId: "attempt",
        workspacePath: "/repo",
        demanding: true,
        readOnly: true,
        requestFingerprint: "c".repeat(64),
        policyHash: "d".repeat(64),
        policyRevision: "policy",
        briefHash: "e".repeat(64),
        sourceAccess: "read-only",
        toolProfile: "source-reader",
        requested: sol,
        assigned: sol,
        effective: sol,
      },
    });
    assert.notProperty(saved.agentTask, "demanding");
    assert.deepEqual(violations(encodeAssignment(saved), frozen.assignment, "a"), []);
    // The frozen schema still catches what an older client could not read.
    assert.notDeepEqual(
      violations({ ...encodeExperiment(newTrials[0]!), lever: "council" }, frozen.experiment, "x"),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "an implementer task sent to a client that has not opted in decodes as a fork client before T3-563",
  () =>
    Effect.gen(function* () {
      const frozen = yield* loadFrozenExperimentSchemas;
      const assignment = encodeAssignment(
        decodeAssignment({
          id: "assignment",
          experimentId: "trial",
          revision: 1,
          lever: "delegation",
          unitKind: "task",
          unitId: "work",
          threadId: "worker",
          projectId: "project",
          taskCategory: null,
          boundaryRunId: null,
          variant: newTrials[0]!.variants[1]!,
          assignedModelSelection: sol,
          enrollment: "new",
          assignmentMethod: "randomized",
          assignedAt: "2026-11-10T00:00:00Z",
          codeRevision: null,
          briefRevision: null,
          provenance: null,
          agentTask: {
            role: "implementer",
            taskClass: "ui",
            workId: "work",
            attemptId: "attempt",
            workspacePath: "/repo",
            requestFingerprint: "c".repeat(64),
            policyHash: "d".repeat(64),
            policyRevision: "policy",
            briefHash: "e".repeat(64),
            sourceAccess: "scoped-write",
            toolProfile: "implementation",
            requested: sol,
            assigned: sol,
            effective: sol,
          },
        }),
      );
      const experiment = encodeExperiment({
        ...newTrials[0]!,
        eligibility: { ...newTrials[0]!.eligibility, agentRoles: ["implementer"] },
      } as Experiment);
      const message = {
        _tag: "Exit",
        requestId: "1",
        exit: { assignment, experiment, title: "implementer" },
      };
      const sent = (implementerRole: boolean) => {
        const encoded = rpcSerializationForClient(implementerRole).makeUnsafe().encode(message);
        return JSON.parse(String(encoded)).exit;
      };
      // The frozen schemas refuse the new role, so the downgrade is what makes them decode.
      assert.notDeepEqual(violations(sent(true).assignment, frozen.assignment, "a"), []);
      assert.deepEqual(violations(sent(false).assignment, frozen.assignment, "a"), []);
      assert.deepEqual(violations(sent(false).experiment, frozen.experiment, "e"), []);
      assert.strictEqual(sent(false).assignment.agentTask.role, "implementation-worker");
      // Only role values change: a user's text that happens to read "implementer" is kept.
      assert.strictEqual(sent(false).title, "implementer");
    }).pipe(Effect.provide(NodeServices.layer)),
);

const encodeTurnItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2TurnItem));

// Frozen from upstream's turn item (fork/shipped-client/turn-item.schema.json, pingdotgg/t3code
// 20c3dd3689, v0.1.9-nightly.20261110.4478), which has no detailRemoved marker. To refresh it,
// extract that release's packages/contracts and write
// JSON.stringify(Schema.toJsonSchemaDocument(Schema.toEncoded(OrchestrationV2TurnItem))).
it.effect("a shipped client decodes the items of a thread whose detail expired", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const shipped: JsonSchema = JSON.parse(
      yield* fs.readFileString(
        new URL("../../../fork/shipped-client/turn-item.schema.json", import.meta.url).pathname,
      ),
    ).schema;
    const now = DateTime.makeUnsafe("2026-11-16T00:00:00.000Z");
    const base = {
      id: TurnItemId.make("item:expired"),
      threadId: ThreadId.make("thread:expired"),
      runId: RunId.make("run:expired"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      { ...base, type: "command_execution", input: "ls", output: "a\nb", exitCode: 0 },
      { ...base, type: "reasoning", text: "Thinking", streaming: false },
      {
        ...base,
        type: "dynamic_tool",
        toolName: "screenshot",
        input: { url: "https://example.com" },
        output: { content: [{ type: "image", data: "iVBORw0KGgo", mimeType: "image/png" }] },
      },
      { ...base, type: "file_change", fileName: "src/a.ts", diffStr: "-a\n+b" },
      { ...base, type: "file_search", pattern: "TODO", results: [{ fileName: "src/a.ts" }] },
      { ...base, type: "web_search", patterns: ["effect"], results: [{ title: "Effect" }] },
      {
        ...base,
        type: "subagent",
        subagentId: NodeId.make("node:expired:helper"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("thread:expired:helper"),
        prompt: "Audit the adapters",
        progress: "Reading",
        result: "All adapters pass.\n\nDetail.",
      },
    ];
    for (const item of items) {
      const expired = expireTurnItemDetail(item, { at: "2026-11-16T00:00:00.000Z", afterDays: 14 });
      assert.isDefined(expired, item.type);
      // The wire carries the expired item in the shape every client already reads.
      const sent = encodeTurnItem(projectTurnItemForWire(expired!));
      assert.property(sent, "detailRemoved");
      assert.deepEqual(violations(sent, shipped, item.type), []);
    }
    // Effect decodes an absent optional output but not a null one, which JSON Schema cannot tell
    // apart; reasoning keeps its now empty text, which the frozen schema does require.
    const command = encodeTurnItem(
      projectTurnItemForWire(
        expireTurnItemDetail(items[0]!, { at: "2026-11-16T00:00:00.000Z", afterDays: 14 })!,
      ),
    );
    assert.notProperty(command, "output");
    const { text: _text, ...reasoning } = encodeTurnItem(items[1]!) as Record<string, unknown>;
    assert.notDeepEqual(violations(reasoning, shipped, "reasoning"), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("a shipped client ignores additive autonomous run, decision log and focus metadata", () => {
  const { id, title, arcRun } = OrchestrationV2ThreadShell.fields;
  const shippedShell = Schema.Struct({ id, title, arcRun });
  const decoded = Schema.decodeUnknownSync(shippedShell)({
    id: "thread-auto-1",
    title: "Autonomous",
    workFocus: { note: "Editing parser", updatedAt: "2026-11-22T12:00:00.000Z" },
    autonomousRun: {
      kind: "spec",
      spec: { number: 8708, ref: "T3-858" },
      state: "active",
      startedAt: "2026-11-22T12:00:00.000Z",
      progressAt: "2026-11-22T12:00:00.000Z",
      ceilingSince: "2026-11-22T12:00:00.000Z",
    },
    decisionLog: [
      {
        id: "dec-1",
        decision: "Keep arcRun wire shape unchanged",
        alternative: "Make arcRun.arc optional",
        why: "Shipped clients decode arcRun.arc unguarded",
        howToReverse: "Migrate once old clients retire",
        source: "T3-858",
        recordedAt: "2026-11-22T12:05:00.000Z",
      },
    ],
  });
  assert.deepEqual(Object.keys(decoded).toSorted(), ["id", "title"]);
});

const { championId: _championId, ...shippedTaskFields } = ScheduledTask.fields;
const decodeTask = Schema.decodeSync(ScheduledTask);
const decodeShippedTask = Schema.decodeSync(Schema.Struct(shippedTaskFields));

it("a shipped client ignores the Champion a scheduled task belongs to", () => {
  const task = decodeTask({
    id: "task:1",
    title: "Watch",
    prompt: "Look",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: "project:1",
    threadId: null,
    workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-11-19T00:00:00.000Z",
    updatedAt: "2026-11-19T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    championId: "quality",
  });
  const decoded = decodeShippedTask(task);
  assert.notProperty(decoded, "championId");
  assert.equal(decoded.title, "Watch");
});

// Frozen literal upstream ChatFileAttachment schema before T3-1022 added optional `recordingContext`.
const FrozenShippedFileAttachmentSchema = Schema.Struct({
  type: Schema.Literal("file"),
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(Schema.TaggedStruct("pasted-text", {})),
});
const decodeShippedFileAttachment = Schema.decodeUnknownSync(FrozenShippedFileAttachmentSchema);
const encodeFileAttachment = Schema.encodeSync(ChatFileAttachment);
const decodeAttachment = Schema.decodeUnknownSync(ChatAttachment);

it("a shipped client decodes a recorded video file attachment and ignores its recordingContext", () => {
  const wire = encodeFileAttachment({
    type: "file",
    id: "thread-00000000-0000-4000-8000-000000000001-webm",
    name: "Screen recording 2026-12-06 at 23.04.12.webm",
    mimeType: "video/webm",
    sizeBytes: 1_800_000,
    recordingContext: {
      version: 1,
      source: "Safari window",
      events: [
        {
          kind: "click",
          timeMs: 3420,
          button: "left",
          x: 0.72,
          y: 0.14,
          element: { role: "button", label: "Save changes", app: "Safari" },
        },
        { kind: "mark", timeMs: 11_800, x: 0.48, y: 0.31 },
      ],
      gaps: [],
    },
  });
  const shipped = decodeShippedFileAttachment(wire);
  assert.notProperty(shipped, "recordingContext");
  assert.equal(shipped.name, "Screen recording 2026-12-06 at 23.04.12.webm");
  assert.equal(shipped.sizeBytes, 1_800_000);

  // A payload built by an older shipped client without `recordingContext` still decodes on the fork.
  const fromShippedClient = decodeAttachment({
    type: "file",
    id: "thread-00000000-0000-4000-8000-000000000002-webm",
    name: "clip.webm",
    mimeType: "video/webm",
    sizeBytes: 42_000,
  });
  assert.equal(fromShippedClient.type, "file");
  assert.notProperty(fromShippedClient, "recordingContext");
  assert.equal(fromShippedClient.name, "clip.webm");

  const forkDecoded = decodeAttachment(wire);
  assert.equal(forkDecoded.type, "file");
  if (forkDecoded.type === "file" && "recordingContext" in forkDecoded) {
    assert.equal(forkDecoded.recordingContext?.events.length, 2);
  } else {
    assert.fail("expected ChatFileAttachment with recordingContext");
  }
});
