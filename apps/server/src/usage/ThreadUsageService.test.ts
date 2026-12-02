import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  ThreadId,
  type ServerProvider,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadUsageService from "./ThreadUsageService.ts";
import { createOverrideRateTable, parseRateTable } from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const PARENT = ThreadId.make("parent");
const HELPER = "thread:delegated-task:helper";
const GRANDCHILD = "thread:delegated-task:grandchild";

const line = (value: unknown) => JSON.stringify(value);
const usageLine = (id: string, input: number, content: unknown[] = []) =>
  line({
    type: "message",
    id,
    timestamp: "2026-12-02T10:00:00.000Z",
    message: {
      role: "assistant",
      provider: "antigravity",
      model: "example-model",
      usage: { input, cacheRead: 0, output: 0, cost: { total: 0 } },
      content,
    },
  });

const provider = {
  instanceId: "pi",
  driver: "pi",
  models: [],
  usageSlots: [
    {
      accountKey: "antigravity",
      label: "Antigravity",
      usageLimits: {
        checkedAt: "2026-12-02T11:00:00.000Z",
        windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 50 }],
      },
    },
  ],
} as unknown as ServerProvider;

const summary = {
  sources: [],
  buckets: [
    {
      day: "2026-12-02",
      provider: "pi",
      accountKey: "antigravity",
      model: "antigravity/example-model",
      totals: {
        uncachedInputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: 0.01,
      cacheSavingsUsd: 0,
      costSource: "modelPriced",
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    },
  ],
} as unknown as UsageSummary;

const summaryReads: UsageSummaryInput[] = [];

const layer = ThreadUsageService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(UsageService.UsageService)({
        readSummary: (input) => {
          summaryReads.push(input);
          return Effect.succeed(summary);
        },
        readQuotaSummary: (input) => {
          summaryReads.push(input);
          return Effect.succeed(summary);
        },
        readRateTables: Effect.succeed({
          rates: parseRateTable({
            "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
          }),
          overrides: createOverrideRateTable({}),
          aliases: new Map([["antigravity/aliased-example", "example-model"]]),
          rateModel: () => undefined,
        }),
        readInstanceSourcePaths: Effect.succeed(new Map()),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
      }),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("ThreadUsageService", (it) => {
  it.effect("attributes a thread's usage and its delegated descendants' separately", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-" });
      const parentFile = path.join(dir, "parent.jsonl");
      const helperFile = path.join(dir, "helper.jsonl");
      const grandchildFile = path.join(dir, "grandchild.jsonl");
      yield* fs.writeFileString(
        parentFile,
        [
          line({ type: "session", id: "parent-session" }),
          usageLine("p1", 1_000, [{ type: "toolCall", name: "vcc_hybrid_recall" }]),
          line({
            type: "compaction",
            id: "c1",
            timestamp: "2026-12-02T10:01:00.000Z",
            details: { compactor: "vcc-hybrid" },
          }),
        ].join("\n"),
      );
      // A helper forked from the parent repeats its line, which stays the parent's.
      yield* fs.writeFileString(
        helperFile,
        [line({ type: "session", id: "helper-session" }), usageLine("p1", 1_000)].join("\n"),
      );
      yield* fs.writeFileString(
        grandchildFile,
        [line({ type: "session", id: "grandchild-session" }), usageLine("g1", 500)].join("\n"),
      );

      const providerThread = (id: string, thread: string, file: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
           provider_instance_id)
        VALUES (${id}, ${thread}, 'pi', 'idle', 'now',
          ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: file } })}, 'pi', 'pi')`;
      const subagent = (id: string, parent: string, child: string) => sql`
        INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
           updated_at, payload_json)
        VALUES (${id}, ${parent}, 'node', 'pi', ${child}, 'app_owned', 'completed', 'now', '{}')`;
      yield* providerThread("pt-parent", PARENT, parentFile);
      yield* providerThread("pt-helper", HELPER, helperFile);
      yield* providerThread("pt-grandchild", GRANDCHILD, grandchildFile);
      yield* subagent("task", PARENT, HELPER);
      // A follow-up run on the same helper thread.
      yield* subagent("task-followup", PARENT, HELPER);
      yield* subagent("nested", HELPER, GRANDCHILD);

      const service = yield* ThreadUsageService.ThreadUsageService;
      const stats = yield* service.readThreadUsage(PARENT, { includeQuotas: true });

      assert.strictEqual(stats.thread.totals.uncachedInputTokens, 1_000);
      assert.closeTo(stats.thread.costUsd, 0.001, 1e-12);
      assert.strictEqual(stats.thread.effectiveTokens, 1_000);
      assert.strictEqual(stats.helpers.totals.uncachedInputTokens, 500);
      assert.strictEqual(stats.helperCount, 1);
      assert.deepStrictEqual(stats.compaction, { compactor: "vcc-hybrid", count: 1 });
      assert.deepStrictEqual(stats.recall, { calls: 1, errors: 0 });
      assert.strictEqual(stats.quotas.length, 1);
      const [quota] = stats.quotas;
      assert.strictEqual(quota?.label, "antigravity");
      // 0.001 and 0.0005 of the account's 0.01 weekly spend, times 50% used.
      assert.closeTo(quota?.threadPercent ?? 0, 5, 1e-9);
      assert.closeTo(quota?.helpersPercent ?? 0, 2.5, 1e-9);
    }),
  );

  it.effect("reads hourly usage for a window that reset within the last day", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const recent = {
        ...provider,
        usageSlots: [
          {
            ...provider.usageSlots![0]!,
            usageLimits: {
              checkedAt: "2026-12-02T11:00:00.000Z",
              windows: [
                {
                  id: "week",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 5,
                  resetsAt: "2026-12-09T08:30:00.000Z",
                },
              ],
            },
          },
        ],
      } as ServerProvider;
      summaryReads.length = 0;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-hourly-" });
      const file = path.join(dir, "hourly.jsonl");
      yield* fs.writeFileString(
        file,
        [line({ type: "session", id: "hourly-session" }), usageLine("h1", 1_000)].join("\n"),
      );
      const hourlyThread = ThreadId.make("hourly-thread");
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
           provider_instance_id)
        VALUES ('pt-hourly', ${hourlyThread}, 'pi', 'idle', 'now',
          ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: file } })}, 'pi', 'pi')`;
      const service = yield* ThreadUsageService.make.pipe(
        Effect.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([recent]),
          }),
        ),
      );
      // Opening an empty thread must not trigger any summary scan.
      yield* service.readThreadUsage(ThreadId.make("unknown"), { includeQuotas: true });
      assert.strictEqual(summaryReads.length, 0);

      // Repeated opens at different millisecond timestamps within the same hour coalesce on one key.
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00.123Z"));
      yield* service.readThreadUsage(hourlyThread, { includeQuotas: true });
      yield* TestClock.setTime(Date.parse("2026-12-02T12:07:45.987Z"));
      yield* service.readThreadUsage(hourlyThread, { includeQuotas: true });
      assert.deepStrictEqual(
        summaryReads.map(({ resolution, sinceTime, untilTime, provisional }) => ({
          resolution,
          sinceTime,
          untilTime,
          provisional,
        })),
        [
          {
            resolution: "hour",
            sinceTime: "2026-12-02T08:00:00.000Z",
            untilTime: "2026-12-02T13:00:00.000Z",
            provisional: undefined,
          },
          {
            resolution: "hour",
            sinceTime: "2026-12-02T08:00:00.000Z",
            untilTime: "2026-12-02T13:00:00.000Z",
            provisional: undefined,
          },
        ],
      );
    }),
  );

  it.effect("omits quota estimates when a relevant summary source is refreshing or partial", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-incomplete-" });
      const file = path.join(dir, "incomplete.jsonl");
      yield* fs.writeFileString(
        file,
        [
          line({ type: "session", id: "incomplete-session" }),
          line({
            type: "message",
            id: "a1",
            timestamp: "2026-12-02T10:00:00.000Z",
            message: {
              role: "assistant",
              provider: "antigravity",
              model: "aliased-example",
              usage: { input: 2_000, cacheRead: 0, output: 0, cost: { total: 0 } },
              content: [],
            },
          }),
        ].join("\n"),
      );
      const threadId = ThreadId.make("incomplete-thread");
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
           provider_instance_id)
        VALUES ('pt-incomplete', ${threadId}, 'pi', 'idle', 'now',
          ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: file } })}, 'pi', 'pi')`;

      const withSummary = (sources: UsageSummary["sources"]) =>
        ThreadUsageService.make.pipe(
          Effect.provide(
            Layer.mock(UsageService.UsageService)({
              readSummary: () => Effect.succeed({ ...summary, sources } as unknown as UsageSummary),
              readQuotaSummary: () =>
                Effect.succeed({ ...summary, sources } as unknown as UsageSummary),
              readRateTables: Effect.succeed({
                rates: parseRateTable({
                  "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
                }),
                overrides: createOverrideRateTable({}),
                aliases: new Map([["antigravity/aliased-example", "example-model"]]),
                rateModel: () => undefined,
              }),
              readInstanceSourcePaths: Effect.succeed(new Map([["pi", new Set([dir])]])),
            }),
          ),
        );

      const refreshingSvc = yield* withSummary([
        {
          fingerprint: { hostId: "local", provider: "pi", resolvedHomePath: dir, volumeId: "1:1" },
          status: "ok",
          refreshing: true,
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
        },
      ]);
      const refreshingStats = yield* refreshingSvc.readThreadUsage(threadId, {
        includeQuotas: true,
      });
      assert.deepStrictEqual(refreshingStats.quotas, []);

      const partialSvc = yield* withSummary([
        {
          fingerprint: { hostId: "local", provider: "pi", resolvedHomePath: dir, volumeId: "1:1" },
          status: "partial",
          scannedFiles: 1,
          skippedFiles: 1,
          malformedRecords: 0,
          distinctSessions: 1,
          message: "Unreadable transcript",
        },
      ]);
      const partialStats = yield* partialSvc.readThreadUsage(threadId, { includeQuotas: true });
      assert.deepStrictEqual(partialStats.quotas, []);
    }),
  );

  it.effect("returns empty usage for a thread without readable sessions", () =>
    Effect.gen(function* () {
      const service = yield* ThreadUsageService.ThreadUsageService;
      const stats = yield* service.readThreadUsage(ThreadId.make("unknown"));
      assert.strictEqual(stats.thread.records, 0);
      assert.strictEqual(stats.helperCount, 0);
      assert.deepStrictEqual(stats.quotas, []);
    }),
  );

  it.effect("omits quotas when includeQuotas is false or when the aggregate summary fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-omit-" });
      const file = path.join(dir, "omit.jsonl");
      yield* fs.writeFileString(
        file,
        [
          line({ type: "session", id: "omit-session" }),
          line({
            type: "message",
            id: "a1",
            timestamp: "2026-12-02T10:00:00.000Z",
            message: {
              role: "assistant",
              provider: "antigravity",
              model: "aliased-example",
              usage: { input: 2_000, cacheRead: 0, output: 0, cost: { total: 0 } },
              content: [],
            },
          }),
        ].join("\n"),
      );
      const omitThread = ThreadId.make("omit-thread");
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
           provider_instance_id)
        VALUES ('pt-omit', ${omitThread}, 'pi', 'idle', 'now',
          ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: file } })}, 'pi', 'pi')`;

      summaryReads.length = 0;
      const service = yield* ThreadUsageService.ThreadUsageService;
      const withoutQuotas = yield* service.readThreadUsage(omitThread);
      // Configured model aliases price thread records identically to UsageService.
      assert.closeTo(withoutQuotas.thread.costUsd, 0.002, 1e-12);
      assert.deepStrictEqual(withoutQuotas.quotas, []);
      assert.strictEqual(summaryReads.length, 0);

      // Failed or timed-out aggregate summaries omit quota estimates rather than claiming 100%.
      const failingService = yield* ThreadUsageService.make.pipe(
        Effect.provide(
          Layer.mock(UsageService.UsageService)({
            readSummary: () => Effect.fail({ _tag: "UsageReadError" } as never),
            readQuotaSummary: () => Effect.fail({ _tag: "UsageReadError" } as never),
            readRateTables: Effect.succeed({
              rates: parseRateTable({
                "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
              }),
              overrides: createOverrideRateTable({}),
              aliases: new Map([["antigravity/aliased-example", "example-model"]]),
              rateModel: () => undefined,
            }),
            readInstanceSourcePaths: Effect.succeed(new Map()),
          }),
        ),
      );
      const failedStats = yield* failingService.readThreadUsage(omitThread, {
        includeQuotas: true,
      });
      assert.deepStrictEqual(failedStats.quotas, []);
    }),
  );
});

describe("quotaWindows", () => {
  const slot = (accountKey: string, label: string, window: Record<string, unknown> = {}) => ({
    accountKey,
    label,
    usageLimits: {
      checkedAt: "2026-12-02T11:00:00.000Z",
      windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 25, ...window }],
    },
  });
  const pi = (slots: unknown[]) =>
    ({
      instanceId: "pi",
      driver: "pi",
      models: [],
      usageSlots: slots,
    }) as unknown as ServerProvider;

  it("names slots as the Usage left card does, not by their account ids", () => {
    const windows = ThreadUsageService.quotaWindows(
      [
        pi([
          slot("openai-codex", "openai-codex · 65b227d4-8717-4d77-b190-45fae2ee6618"),
          slot("claude-subscription-yardsmith", "claude-subscription-yardsmith · hfpetch"),
        ]),
      ],
      NOW,
    );
    expect(windows.map((window) => window.label)).toEqual(["openai-codex", "yardsmith"]);
  });

  it("keeps the full account key when two short names collide", () => {
    const windows = ThreadUsageService.quotaWindows(
      [pi([slot("claude-subscription-yardsmith", "a"), slot("yardsmith", "b")])],
      NOW,
    );
    expect(windows.map((window) => window.label)).toEqual([
      "claude-subscription-yardsmith",
      "yardsmith",
    ]);
  });

  it("starts each window at its reset less its length", () => {
    const [window] = ThreadUsageService.quotaWindows(
      [
        pi([
          slot("antigravity", "Antigravity", {
            resetsAt: "2026-12-06T12:00:00.000Z",
            windowDurationMins: 7 * 24 * 60,
          }),
        ]),
      ],
      NOW,
    );
    expect(window?.sinceMs).toBe(Date.parse("2026-11-29T12:00:00.000Z"));
  });

  it("never borrows native Antigravity quota for Pi without a proven credential fingerprint match", () => {
    const nativeAgy = {
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      models: [],
      usageLimits: {
        checkedAt: "2026-12-02T11:00:00.000Z",
        credentialFingerprint: "fp-native",
        windows: [
          { id: "3p-weekly", kind: "weekly", label: "Claude & GPT · Weekly", usedPercent: 80 },
          { id: "gemini-weekly", kind: "weekly", label: "Gemini · Weekly", usedPercent: 42 },
        ],
      },
    } as unknown as ServerProvider;
    const sourcePaths = new Map<string, ReadonlySet<string>>([
      ["pi", new Set(["/pi/sessions"])],
      ["antigravity", new Set(["/ag/conversations"])],
    ]);

    // No Antigravity slot on Pi: must not borrow even a single native login.
    const noSlotWindows = ThreadUsageService.quotaWindows(
      [pi([slot("claude-subscription-yardsmith", "yardsmith")]), nativeAgy],
      NOW,
      sourcePaths,
    );
    expect(
      noSlotWindows.filter(
        (window) => window.instanceId === "pi" && window.accountKey === "antigravity",
      ),
    ).toEqual([]);

    // Different credential fingerprint on Pi's Antigravity slot: must not borrow native quota or spend.
    const differentLoginPi = pi([
      {
        accountKey: "antigravity",
        account: "Antigravity",
        usageLimits: {
          checkedAt: "2026-12-02T11:00:00.000Z",
          credentialFingerprint: "fp-pi-other",
          windows: [],
        },
      },
    ]);
    const mismatchedWindows = ThreadUsageService.quotaWindows(
      [differentLoginPi, nativeAgy],
      NOW,
      sourcePaths,
    );
    expect(
      mismatchedWindows.filter(
        (window) => window.instanceId === "pi" && window.accountKey === "antigravity",
      ),
    ).toEqual([]);
  });

  it("pairs Pi's Antigravity slot with native Antigravity quota and directories only on a matching credential fingerprint", () => {
    const nativeAgy = {
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      models: [],
      usageLimits: {
        checkedAt: "2026-12-02T11:00:00.000Z",
        credentialFingerprint: "fp-same",
        windows: [
          { id: "3p-weekly", kind: "weekly", label: "Claude & GPT · Weekly", usedPercent: 80 },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 42,
            resetsAt: "2026-12-06T12:00:00.000Z",
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    } as unknown as ServerProvider;
    const piWithMatch = pi([
      {
        accountKey: "antigravity",
        account: "Antigravity",
        usageLimits: {
          checkedAt: "2026-12-02T11:00:00.000Z",
          credentialFingerprint: "fp-same",
          windows: [],
        },
      },
    ]);
    const sourcePaths = new Map<string, ReadonlySet<string>>([
      ["pi", new Set(["/pi/sessions"])],
      ["antigravity", new Set(["/ag/conversations"])],
    ]);
    const windows = ThreadUsageService.quotaWindows([piWithMatch, nativeAgy], NOW, sourcePaths);
    const matched = windows.filter(
      (window) => window.instanceId === "pi" && window.accountKey === "antigravity",
    );
    expect(matched).toHaveLength(2);
    expect(matched.find((window) => window.antigravityFamily === "gemini")).toMatchObject({
      instanceId: "pi",
      provider: "pi",
      accountKey: "antigravity",
      extraBucketProviders: ["antigravity"],
      extraSourcePaths: new Set(["/ag/conversations"]),
      label: "antigravity · Gemini",
      usedPercent: 42,
    });
    expect(matched.find((window) => window.antigravityFamily === "3p")).toMatchObject({
      instanceId: "pi",
      provider: "pi",
      accountKey: "antigravity",
      extraBucketProviders: ["antigravity"],
      extraSourcePaths: new Set(["/ag/conversations"]),
      label: "antigravity · Claude & GPT",
      usedPercent: 80,
    });
  });

  it("omits quota windows when distinct accounts have nested roots or share a root with a disabled instance", () => {
    const activePi = {
      instanceId: "pi-a",
      driver: "pi",
      models: [],
      usageSlots: [
        {
          accountKey: "anthropic",
          label: "Claude · A",
          usageLimits: {
            checkedAt: "2026-12-02T11:00:00.000Z",
            credentialFingerprint: "fp-a",
            windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 30 }],
          },
        },
      ],
    } as unknown as ServerProvider;
    const nestedPi = {
      instanceId: "pi-b",
      driver: "pi",
      models: [],
      usageSlots: [
        {
          accountKey: "anthropic",
          label: "Claude · B",
          usageLimits: {
            checkedAt: "2026-12-02T11:00:00.000Z",
            credentialFingerprint: "fp-b",
            windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 70 }],
          },
        },
      ],
    } as unknown as ServerProvider;
    const nestedPaths = new Map<string, ReadonlySet<string>>([
      ["pi-a", new Set(["/sessions"])],
      ["pi-b", new Set(["/sessions/nested"])],
    ]);
    expect(ThreadUsageService.quotaWindows([activePi, nestedPi], NOW, nestedPaths)).toEqual([]);

    const disabledPi = {
      instanceId: "pi-disabled",
      driver: "pi",
      status: "disabled",
      enabled: false,
      models: [],
      usageSlots: [],
    } as unknown as ServerProvider;
    const sharedWithDisabled = new Map<string, ReadonlySet<string>>([
      ["pi-a", new Set(["/sessions"])],
      ["pi-disabled", new Set(["/sessions"])],
    ]);
    expect(
      ThreadUsageService.quotaWindows([activePi, disabledPi], NOW, sharedWithDisabled),
    ).toEqual([]);
  });

  it("omits Pi quota windows when two Pi instances share a session root with different credentials", () => {
    const piA = {
      instanceId: "pi-a",
      driver: "pi",
      models: [],
      usageSlots: [
        {
          accountKey: "anthropic",
          label: "Claude · A",
          usageLimits: {
            checkedAt: "2026-12-02T11:00:00.000Z",
            credentialFingerprint: "fp-a",
            windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 30 }],
          },
        },
      ],
    } as unknown as ServerProvider;
    const piB = {
      instanceId: "pi-b",
      driver: "pi",
      models: [],
      usageSlots: [
        {
          accountKey: "anthropic",
          label: "Claude · B",
          usageLimits: {
            checkedAt: "2026-12-02T11:00:00.000Z",
            credentialFingerprint: "fp-b",
            windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 70 }],
          },
        },
      ],
    } as unknown as ServerProvider;
    const sharedPaths = new Map<string, ReadonlySet<string>>([
      ["pi-a", new Set(["/shared/pi/sessions"])],
      ["pi-b", new Set(["/shared/pi/sessions"])],
    ]);
    expect(ThreadUsageService.quotaWindows([piA, piB], NOW, sharedPaths)).toEqual([]);

    const disjointPaths = new Map<string, ReadonlySet<string>>([
      ["pi-a", new Set(["/pi-a/sessions"])],
      ["pi-b", new Set(["/pi-b/sessions"])],
    ]);
    expect(ThreadUsageService.quotaWindows([piA, piB], NOW, disjointPaths)).toHaveLength(2);
  });

  it("omits Pi Antigravity quotas when one Pi instance has multiple logins (antigravity + antigravity:<id>)", () => {
    const firstSlot = {
      accountKey: "antigravity",
      label: "antigravity · first@example.com",
      account: "acct-first",
      usageLimits: {
        checkedAt: "2026-12-02T11:00:00.000Z",
        credentialFingerprint: "fp-first",
        windows: [{ id: "gemini-week", kind: "weekly", label: "Gemini weekly", usedPercent: 80 }],
      },
    };
    const secondSlot = {
      accountKey: "antigravity:acct-2",
      label: "antigravity · second@example.com",
      account: "acct-second",
      usageLimits: {
        checkedAt: "2026-12-02T11:00:00.000Z",
        credentialFingerprint: "fp-second",
        windows: [{ id: "gemini-week", kind: "weekly", label: "Gemini weekly", usedPercent: 20 }],
      },
    };
    const unavailableSecondSlot = {
      accountKey: "antigravity:acct-2",
      label: "antigravity · second@example.com",
      account: "acct-second",
      usageLimits: {
        status: "unavailable",
        checkedAt: "2026-12-02T11:00:00.000Z",
        windows: [],
      },
    };
    const meteredSecondSlot = {
      ...secondSlot,
      metered: true,
    };
    const piWith = (usageSlots: unknown[]) =>
      ({
        instanceId: "pi",
        driver: "pi",
        models: [],
        usageSlots,
      }) as unknown as ServerProvider;

    expect(ThreadUsageService.quotaWindows([piWith([firstSlot])], NOW)).toHaveLength(1);
    expect(ThreadUsageService.quotaWindows([piWith([firstSlot, secondSlot])], NOW)).toEqual([]);
    expect(
      ThreadUsageService.quotaWindows([piWith([firstSlot, unavailableSecondSlot])], NOW),
    ).toEqual([]);
    expect(ThreadUsageService.quotaWindows([piWith([firstSlot, meteredSecondSlot])], NOW)).toEqual(
      [],
    );
  });
});

describe("ThreadUsageService multi-login and promptness", () => {
  it.effect(
    "omits quotas end-to-end with the real Pi parser when one Pi instance has multiple Antigravity logins",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-multilogin-" });
        const sessionFile = path.join(dir, "pi-session.jsonl");
        yield* fs.writeFileString(
          sessionFile,
          [
            line({ type: "session", id: "pi-multi-session" }),
            line({
              type: "message",
              id: "m1",
              timestamp: "2026-12-02T10:00:00.000Z",
              message: {
                role: "assistant",
                provider: "antigravity",
                model: "gemini-4-neon",
                usage: { input: 2_000, cacheRead: 1_000, output: 500, cost: { total: 0 } },
                content: [],
              },
            }),
          ].join("\n"),
        );

        const threadId = ThreadId.make("thread-multi-ag");
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
             provider_instance_id)
          VALUES ('pt-multi', ${threadId}, 'pi', 'idle', 'now',
            ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: sessionFile } })}, 'pi', 'pi')`;

        const multiLoginPi = {
          instanceId: "pi",
          driver: "pi",
          models: [],
          usageSlots: [
            {
              accountKey: "antigravity",
              label: "antigravity · primary@example.com",
              account: "acct-1",
              usageLimits: {
                checkedAt: "2026-12-02T11:00:00.000Z",
                credentialFingerprint: "fp-1",
                windows: [
                  { id: "gemini-week", kind: "weekly", label: "Gemini weekly", usedPercent: 80 },
                ],
              },
            },
            {
              accountKey: "antigravity:acct-2",
              label: "antigravity · secondary@example.com",
              account: "acct-2",
              usageLimits: {
                checkedAt: "2026-12-02T11:00:00.000Z",
                credentialFingerprint: "fp-2",
                windows: [
                  { id: "gemini-week", kind: "weekly", label: "Gemini weekly", usedPercent: 20 },
                ],
              },
            },
          ],
        } as unknown as ServerProvider;

        let quotaScans = 0;
        const service = yield* ThreadUsageService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(UsageService.UsageService)({
                readSummary: () => Effect.succeed(summary),
                readQuotaSummary: () => {
                  quotaScans += 1;
                  return Effect.succeed(summary);
                },
                readRateTables: Effect.succeed({
                  rates: parseRateTable({
                    "gemini-4-neon": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
                  }),
                  overrides: createOverrideRateTable({}),
                  aliases: new Map(),
                  rateModel: () => undefined,
                }),
                readInstanceSourcePaths: Effect.succeed(new Map([["pi", new Set([dir])]])),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([multiLoginPi]),
              }),
            ),
          ),
        );

        const stats = yield* service.readThreadUsage(threadId, { includeQuotas: true });
        expect(stats.thread.records).toBe(1);
        expect(stats.thread.totals.uncachedInputTokens).toBe(2_000);
        expect(stats.quotas).toEqual([]);
        expect(quotaScans).toBe(0);
      }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, NodeServices.layer))),
  );

  it.effect(
    "returns thread-local stats promptly without running quota scans even on a large account history",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "thread-usage-large-" });
        const sessionFile = path.join(dir, "target.jsonl");
        yield* fs.writeFileString(
          sessionFile,
          [line({ type: "session", id: "target-session" }), usageLine("m1", 4_000)].join("\n"),
        );
        // Populate a large sibling account history that must never block thread-local stats.
        yield* Effect.forEach(
          Array.from({ length: 120 }, (_, i) => i),
          (index) =>
            fs.writeFileString(
              path.join(dir, `other-${index}.jsonl`),
              [
                line({ type: "session", id: `other-${index}` }),
                usageLine(`o-${index}`, 1_000),
              ].join("\n"),
            ),
          { concurrency: 16 },
        );

        const threadId = ThreadId.make("thread-prompt");
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
             provider_instance_id)
          VALUES ('pt-prompt', ${threadId}, 'pi', 'idle', 'now',
            ${JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: sessionFile } })}, 'pi', 'pi')`;

        const neverResolves = yield* Deferred.make<UsageSummary>();
        let quotaScans = 0;
        const service = yield* ThreadUsageService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(UsageService.UsageService)({
                readSummary: () => Deferred.await(neverResolves),
                readQuotaSummary: () => {
                  quotaScans += 1;
                  return Deferred.await(neverResolves);
                },
                readRateTables: Effect.succeed({
                  rates: parseRateTable({
                    "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
                  }),
                  overrides: createOverrideRateTable({}),
                  aliases: new Map(),
                  rateModel: () => undefined,
                }),
                readInstanceSourcePaths: Effect.succeed(new Map([["pi", new Set([dir])]])),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider]),
              }),
            ),
          ),
        );

        const stats = yield* service.readThreadUsage(threadId, { includeQuotas: false });
        expect(stats.thread.records).toBe(1);
        expect(stats.thread.totals.uncachedInputTokens).toBe(4_000);
        expect(stats.quotas).toEqual([]);
        expect(quotaScans).toBe(0);
      }).pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, NodeServices.layer))),
  );
});

describe("uniqueSessionRows", () => {
  it("keeps the parent's row when a helper shares its transcript", () => {
    const rows = ThreadUsageService.uniqueSessionRows(
      [
        { thread_id: "helper", native_id: "/shared.jsonl" },
        { thread_id: "parent", native_id: "/shared.jsonl" },
        { thread_id: "helper", native_id: "/helper.jsonl" },
        { thread_id: "helper", native_id: "/helper.jsonl" },
      ],
      "parent",
    );
    expect(rows).toEqual([
      { thread_id: "parent", native_id: "/shared.jsonl" },
      { thread_id: "helper", native_id: "/helper.jsonl" },
    ]);
  });
});
