import { describe, expect, it } from "@effect/vitest";
import type { UsageBucket, UsageDay, UsageSource } from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import {
  dedupeRecords,
  downsampleTurns,
  estimateWeeklyQuotas,
  hasIncompleteRelevantSource,
  matchingQuotaWindows,
  pickAntigravityWeeklyWindows,
  pickWeeklyWindow,
  priceThreadRecord,
  scanPiSession,
  slotQuotaLabel,
  sourcePathsOverlap,
  sumBucket,
  usesHourlyBuckets,
  weeklyWindowStart,
  type PricedThreadRecord,
} from "./threadUsage.logic.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import { createOverrideRateTable, parseRateTable } from "./usagePricing.ts";

const line = (value: unknown) => JSON.stringify(value);

const assistant = (
  id: string,
  usage: Record<string, unknown>,
  content: unknown[] = [],
  model = "gemini-4-neon",
) =>
  line({
    type: "message",
    id,
    timestamp: "2026-12-02T10:00:00.000Z",
    message: { role: "assistant", provider: "antigravity", model, usage, content },
  });

describe("scanPiSession", () => {
  it("reads usage, compactions and VCC recall calls in one pass", () => {
    const scan = scanPiSession([
      line({ type: "session", id: "session-1", timestamp: "2026-12-02T10:00:00.000Z" }),
      assistant("a1", { input: 100, cacheRead: 900, output: 10, cost: { total: 0 } }, [
        { type: "toolCall", id: "call-1", name: "vcc_hybrid_recall", arguments: {} },
        { type: "toolCall", id: "call-2", name: "vcc_hybrid_recall", arguments: {} },
        { type: "toolCall", id: "call-3", name: "bash", arguments: {} },
      ]),
      line({
        type: "message",
        id: "r1",
        timestamp: "2026-12-02T10:00:01.000Z",
        message: { role: "toolResult", toolName: "vcc_hybrid_recall", isError: true },
      }),
      line({
        type: "message",
        id: "r2",
        timestamp: "2026-12-02T10:00:01.000Z",
        message: { role: "toolResult", toolName: "vcc_hybrid_recall", isError: false },
      }),
      line({
        type: "compaction",
        id: "c1",
        timestamp: "2026-12-02T10:01:00.000Z",
        details: { compactor: "blackhole" },
      }),
      line({
        type: "compaction",
        id: "c2",
        timestamp: "2026-12-02T10:02:00.000Z",
        details: { compactor: "vcc-hybrid" },
      }),
      "not json",
      "",
    ]);

    expect(scan.compactions).toBe(2);
    expect(scan.compactor).toBe("vcc-hybrid");
    expect(scan.recallCalls).toBe(2);
    expect(scan.recallErrors).toBe(1);
    expect(scan.records).toHaveLength(1);
    expect(scan.records[0]).toMatchObject({
      sessionId: "session-1",
      model: "antigravity/gemini-4-neon",
      accountKey: "antigravity",
      reportedCostUsd: null,
      totals: { uncachedInputTokens: 100, cachedInputTokens: 900, outputTokens: 10 },
    });
  });

  it("names the VCC compactor from a summary that points at its recall tool", () => {
    const scan = scanPiSession([
      line({
        type: "compaction",
        id: "c1",
        timestamp: "2026-12-02T10:01:00.000Z",
        summary: "Use vcc_hybrid_recall to search for prior work",
      }),
    ]);
    expect(scan).toMatchObject({ compactions: 1, compactor: "vcc-hybrid", records: [] });
  });

  it("plots Antigravity totalTokens ticks without fake cache splits and marks compaction peaks", () => {
    const scan = scanPiSession([
      line({ type: "session", id: "s-agy", timestamp: "2026-12-02T10:00:00.000Z" }),
      // Intermediate ACP toolUse tick: input=0, cacheRead=0, totalTokens=125k
      assistant("t1", {
        input: 0,
        cacheRead: 0,
        output: 0,
        totalTokens: 125_000,
        cost: { total: 0 },
      }),
      // Final stop message: real aggregated billing counts and context occupancy
      assistant(
        "t2",
        {
          input: 4_837,
          cacheRead: 87_848,
          output: 37_735,
          totalTokens: 130_420,
          cost: { total: 0 },
        },
        [{ type: "toolCall", id: "r1", name: "vcc_hybrid_recall", arguments: {} }],
      ),
      line({
        type: "compaction",
        id: "c1",
        timestamp: "2026-12-02T10:01:00.000Z",
        details: { compactor: "vcc-hybrid" },
      }),
      // Zero-token error message is skipped
      assistant("e1", { input: 0, cacheRead: 0, output: 0, totalTokens: 0, cost: { total: 0 } }),
      // Post-compaction turn
      assistant("t3", {
        input: 2_000,
        cacheRead: 18_000,
        output: 500,
        totalTokens: 20_500,
        cost: { total: 0 },
      }),
      // Aggregated multi-tool stop turn where input + cacheRead exceeds final context occupancy
      assistant("t4", {
        input: 131_421,
        cacheRead: 602_097,
        output: 21_129,
        totalTokens: 131_924,
        cost: { total: 0 },
      }),
    ]);

    expect(scan.turns).toEqual([
      {
        index: 1,
        contextTokens: 125_000,
        cachedTokens: 0,
        cacheReported: false,
        compactedAfter: false,
        recallCalls: 0,
        outputTokens: 0,
      },
      {
        index: 2,
        contextTokens: 130_420,
        cachedTokens: 87_848,
        cacheReported: true,
        compactedAfter: true,
        recallCalls: 1,
        outputTokens: 37_735,
      },
      {
        index: 3,
        contextTokens: 20_500,
        cachedTokens: 18_000,
        cacheReported: true,
        compactedAfter: false,
        recallCalls: 0,
        outputTokens: 500,
      },
      {
        index: 4,
        contextTokens: 131_924,
        cachedTokens: Math.round(131_924 * (602_097 / (131_421 + 602_097))),
        cacheReported: true,
        compactedAfter: false,
        recallCalls: 0,
        outputTokens: 21_129,
      },
    ]);
  });
});

describe("downsampleTurns", () => {
  it("preserves endpoints, compaction peaks, post-compaction troughs and recall steps", () => {
    const turns = Array.from({ length: 200 }, (_, i) => ({
      index: i + 1,
      contextTokens: 20_000 + (i % 40) * 3_500,
      cachedTokens: 15_000 + (i % 40) * 3_000,
      cacheReported: true,
      compactedAfter: i === 39 || i === 119,
      recallCalls: i === 75 ? 1 : 0,
      outputTokens: 300,
    }));
    const sampled = downsampleTurns(turns, 30);
    expect(sampled).toHaveLength(30);
    const indices = sampled.map((t) => t.index);
    expect(indices[0]).toBe(1);
    expect(indices.at(-1)).toBe(200);
    // Compaction peaks (40, 120), post-compaction troughs (41, 121), and recall (76)
    expect(indices).toContain(40);
    expect(indices).toContain(41);
    expect(indices).toContain(120);
    expect(indices).toContain(121);
    expect(indices).toContain(76);
    // Strictly increasing order
    for (let i = 1; i < indices.length; i += 1) {
      expect(indices[i]!).toBeGreaterThan(indices[i - 1]!);
    }
  });
});

/** `accountKey: undefined` drops the key, like a direct provider's record. */
type RecordOverrides = Partial<Omit<UsageRecord, "accountKey">> & {
  readonly accountKey?: string | undefined;
};

const record = (input: RecordOverrides = {}): UsageRecord => {
  const { accountKey, ...overrides } =
    "accountKey" in input ? input : { ...input, accountKey: "antigravity" };
  return {
    provider: "pi",
    timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
    model: "antigravity/example-model",
    rateModel: "example-model",
    sessionId: "s",
    totals: {
      uncachedInputTokens: 1_000,
      cachedInputTokens: 9_000,
      cacheCreationTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
    ...(accountKey === undefined ? {} : { accountKey }),
  };
};

describe("priceThreadRecord", () => {
  const tables = {
    rates: parseRateTable({
      "example-model": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 0.1e-6,
      },
    }),
    overrides: createOverrideRateTable({}),
  };

  it("prices a zero-cost Pi record from the rate table and converts it to input tokens", () => {
    const priced = priceThreadRecord(tables, record());
    // 1,000 input + 9,000 × 0.1 cache read + 100 × 5 output.
    expect(priced.costUsd).toBeCloseTo(0.0024, 10);
    expect(priced.effectiveTokens).toBeCloseTo(2_400, 6);
    expect(priced.unpriced).toBe(false);
  });

  it("applies the user's price override for the record's model", () => {
    const priced = priceThreadRecord(
      {
        rates: tables.rates,
        overrides: createOverrideRateTable({
          "antigravity/example-model": {
            inputCostPerMillionTokens: 2,
            outputCostPerMillionTokens: 10,
          },
        }),
      },
      record(),
    );
    // Cache reads default to the override's input price.
    expect(priced.costUsd).toBeCloseTo(0.021, 10);
    expect(priced.effectiveTokens).toBeCloseTo(10_500, 6);
  });

  it("weighs an unpriced model's tokens by typical list ratios", () => {
    const priced = priceThreadRecord(tables, record({ model: "x/unknown", rateModel: "unknown" }));
    expect(priced.costUsd).toBe(0);
    expect(priced.unpriced).toBe(true);
    expect(priced.effectiveTokens).toBe(1_000 + 900 + 500);
  });
});

const priced = (
  costUsd: number,
  overrides: RecordOverrides = {},
  effectiveTokens = 0,
): PricedThreadRecord => ({
  record: record(overrides),
  costUsd,
  cachedCostUsd: 0,
  effectiveTokens,
  cachedEffectiveTokens: 0,
  unpriced: false,
});

describe("sumBucket and dedupeRecords", () => {
  it("sums totals, cost and rounded effective tokens", () => {
    const bucket = sumBucket([priced(1, {}, 10.4), priced(2, {}, 20.4)]);
    expect(bucket).toMatchObject({
      costUsd: 3,
      effectiveTokens: 31,
      records: 2,
      totals: { uncachedInputTokens: 2_000, cachedInputTokens: 18_000, outputTokens: 200 },
    });
  });

  it("counts a record that appears in a parent and a helper file only once, for the parent", () => {
    const [parent, helper] = dedupeRecords([
      [priced(1, { dedupeKey: "a" }), priced(1, { dedupeKey: null })],
      [priced(1, { dedupeKey: "a" }), priced(1, { dedupeKey: "b" }), priced(1, { dedupeKey: "b" })],
    ]);
    expect(parent).toHaveLength(2);
    expect(helper?.map(({ record: { dedupeKey } }) => dedupeKey)).toEqual(["b"]);
  });
});

const bucket = (
  provider: UsageBucket["provider"],
  accountKey: string | undefined,
  cost: number,
  at: { readonly day?: string; readonly hourStart?: string } = {},
) =>
  ({
    day: (at.day ?? "2026-12-02") as UsageDay,
    ...(at.hourStart === undefined ? {} : { hourStart: at.hourStart }),
    provider,
    ...(accountKey === undefined ? {} : { accountKey }),
    model: "m",
    totals: {
      uncachedInputTokens: 1_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: cost,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  }) satisfies UsageBucket;

describe("estimateWeeklyQuotas", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  const sinceMs = Date.parse("2026-11-26T00:00:00.000Z");
  const windows = [
    {
      instanceId: "pi",
      provider: "pi" as const,
      accountKey: "antigravity",
      label: "Antigravity",
      usedPercent: 40,
      sinceMs,
    },
    {
      instanceId: "codex",
      provider: "codex" as const,
      accountKey: null,
      label: "Codex",
      usedPercent: 20,
      sinceMs,
    },
  ];

  it("splits each account's live weekly percentage by this thread's share of its spend", () => {
    const estimates = estimateWeeklyQuotas({
      nowMs,
      windows,
      accountBuckets: [
        bucket("pi", "antigravity", 60),
        bucket("pi", "anthropic", 500),
        bucket("codex", undefined, 50),
      ],
      sessions: [
        {
          instanceId: "pi",
          role: "thread",
          records: [
            priced(5.7),
            // Older than the window: counted in the thread's totals, not in its weekly share.
            priced(100, { timestampMs: sinceMs - 1 }),
          ],
        },
        { instanceId: "pi", role: "helper", records: [priced(0.6)] },
        {
          instanceId: "codex",
          role: "helper",
          records: [priced(4.75, { provider: "codex", accountKey: undefined })],
        },
      ],
    });
    expect(estimates).toHaveLength(2);
    expect(estimates[0]).toMatchObject({ label: "Antigravity", windowUsedPercent: 40 });
    expect(estimates[0]?.threadPercent).toBeCloseTo(3.8, 10);
    expect(estimates[0]?.helpersPercent).toBeCloseTo(0.4, 10);
    expect(estimates[1]).toMatchObject({ label: "Codex", threadPercent: 0 });
    expect(estimates[1]?.helpersPercent).toBeCloseTo(1.9, 10);
  });

  it("never exceeds the live window when the summary lags the thread", () => {
    const [estimate] = estimateWeeklyQuotas({
      nowMs,
      windows,
      accountBuckets: [bucket("pi", "antigravity", 1)],
      sessions: [{ instanceId: "pi", role: "thread", records: [priced(10)] }],
    });
    expect(estimate?.threadPercent).toBe(40);
  });

  it("falls back to token share when neither the thread nor the account is priced", () => {
    const [estimate] = estimateWeeklyQuotas({
      nowMs,
      windows,
      accountBuckets: [bucket("pi", "antigravity", 0), bucket("pi", "antigravity", 0)],
      // The account's 2,000 summarised tokens lag the thread's 10,100, so the share caps at 40%.
      sessions: [{ instanceId: "pi", role: "thread", records: [priced(0)] }],
    });
    expect(estimate?.threadPercent).toBeCloseTo(40, 10);
  });

  it("omits accounts without a weekly window", () => {
    expect(
      estimateWeeklyQuotas({
        nowMs,
        windows,
        accountBuckets: [bucket("pi", "anthropic", 10)],
        sessions: [
          { instanceId: "pi", role: "thread", records: [priced(1, { accountKey: "anthropic" })] },
        ],
      }),
    ).toEqual([]);
  });
});

describe("estimateWeeklyQuotas against the live window", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  const window = (sinceMs: number) => ({
    instanceId: "pi",
    provider: "pi" as const,
    accountKey: "claude-subscription-yardsmith",
    label: "yardsmith",
    usedPercent: 25,
    sinceMs,
  });
  const thread = (timestampMs: number) => ({
    instanceId: "pi",
    role: "thread" as const,
    records: [priced(10, { accountKey: "claude-subscription-yardsmith", timestampMs })],
  });

  it("counts only spend since a reset days ago, not the previous cycle", () => {
    const sinceMs = Date.parse("2026-11-29T12:00:00.000Z");
    const [estimate] = estimateWeeklyQuotas({
      nowMs,
      windows: [window(sinceMs)],
      accountBuckets: [
        // The previous, exhausted cycle.
        bucket("pi", "claude-subscription-yardsmith", 15_000, { day: "2026-11-27" }),
        bucket("pi", "claude-subscription-yardsmith", 40, { day: "2026-11-29" }),
        bucket("pi", "claude-subscription-yardsmith", 60, { day: "2026-12-01" }),
      ],
      sessions: [thread(nowMs - 60_000), thread(sinceMs - 1)],
    });
    // 10 of the 100 spent since the reset, times 25%.
    expect(estimate?.threadPercent).toBeCloseTo(2.5, 10);
  });

  it("reads hourly buckets for a window that began within the last day", () => {
    const sinceMs = Date.parse("2026-12-02T08:30:00.000Z");
    const hour = (iso: string, cost: number) =>
      bucket("pi", "claude-subscription-yardsmith", cost, { hourStart: iso });
    const [estimate] = estimateWeeklyQuotas({
      nowMs,
      windows: [window(sinceMs)],
      accountBuckets: [
        hour("2026-12-02T07:00:00.000Z", 1_000),
        hour("2026-12-02T08:00:00.000Z", 20),
        hour("2026-12-02T10:00:00.000Z", 20),
        // The day's total spans the reset, so it is not used here.
        bucket("pi", "claude-subscription-yardsmith", 5_000),
      ],
      sessions: [thread(nowMs - 60_000)],
    });
    expect(estimate?.threadPercent).toBeCloseTo(6.25, 10);
  });
});

describe("weeklyWindowStart", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  const weekly = (more: Record<string, unknown> = {}) => ({
    id: "week",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 25,
    ...more,
  });

  it("is the reset less the window's length", () => {
    expect(
      weeklyWindowStart(
        weekly({ resetsAt: "2026-12-06T12:00:00.000Z", windowDurationMins: 7 * 24 * 60 }),
        nowMs,
      ),
    ).toBe(Date.parse("2026-11-29T12:00:00.000Z"));
    // Without a duration a week is assumed.
    expect(weeklyWindowStart(weekly({ resetsAt: "2026-12-09T11:00:00.000Z" }), nowMs)).toBe(
      Date.parse("2026-12-02T11:00:00.000Z"),
    );
  });

  it("never starts after now", () => {
    expect(
      weeklyWindowStart(
        weekly({ resetsAt: "2026-12-02T13:00:00.000Z", windowDurationMins: 30 }),
        nowMs,
      ),
    ).toBe(nowMs);
  });

  it("falls back to seven days without a future reset", () => {
    const weekAgo = nowMs - 7 * 24 * 60 * 60 * 1000;
    expect(weeklyWindowStart(weekly(), nowMs)).toBe(weekAgo);
    expect(weeklyWindowStart(weekly({ resetsAt: "2026-12-01T00:00:00.000Z" }), nowMs)).toBe(
      weekAgo,
    );
    expect(weeklyWindowStart(weekly({ resetsAt: "soon" }), nowMs)).toBe(weekAgo);
  });

  it("uses hourly buckets only within the last day", () => {
    expect(usesHourlyBuckets(nowMs - 23 * 60 * 60 * 1000, nowMs)).toBe(true);
    expect(usesHourlyBuckets(nowMs - 25 * 60 * 60 * 1000, nowMs)).toBe(false);
  });
});

describe("slotQuotaLabel", () => {
  it("shortens Claude subscriptions as the Usage left card does", () => {
    expect(slotQuotaLabel("claude-subscription-yardsmith")).toBe("yardsmith");
    expect(slotQuotaLabel("openai-codex")).toBe("openai-codex");
  });
});

describe("pickWeeklyWindow", () => {
  const window = (id: string, kind: "weekly" | "session", usedPercent: number, more = {}) => ({
    id,
    kind,
    label: id,
    usedPercent,
    ...more,
  });

  it("picks the busiest weekly window that covers every model", () => {
    expect(
      pickWeeklyWindow([
        window("session", "session", 90),
        window("week", "weekly", 30),
        window("opus-week", "weekly", 80, { modelIds: ["opus"] }),
        window("other-week", "weekly", 35),
      ])?.id,
    ).toBe("other-week");
    expect(pickWeeklyWindow([window("session", "session", 90)])).toBeNull();
  });

  it("keeps Antigravity's weekly allowance buckets separate by family", () => {
    const picked = pickAntigravityWeeklyWindows([
      window("3p-weekly", "weekly", 85),
      window("gemini-weekly", "weekly", 40),
      window("gemini-5h", "session", 90),
    ]);
    expect(picked.map((entry) => [entry.family, entry.window.id])).toEqual([
      ["3p", "3p-weekly"],
      ["gemini", "gemini-weekly"],
    ]);
  });
});

describe("cached spend and effective-token breakdown", () => {
  const tables = {
    rates: parseRateTable({
      "example-model": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 0.1e-6,
      },
    }),
    overrides: createOverrideRateTable({}),
  };

  it("splits cached cost and cached effective tokens for priced and unpriced records", () => {
    const priced = priceThreadRecord(tables, record());
    // 9,000 cacheRead × 0.1e-6 = 0.0009; 1,000 input × 1e-6 = 0.001; 100 output × 5e-6 = 0.0005.
    expect(priced.cachedCostUsd).toBeCloseTo(0.0009, 10);
    expect(priced.cachedEffectiveTokens).toBeCloseTo(900, 6);
    expect(priced.effectiveTokens).toBeCloseTo(2_400, 6);

    const unpriced = priceThreadRecord(
      tables,
      record({ model: "antigravity/gemini-4-neon", rateModel: "gemini-4-neon" }),
    );
    expect(unpriced.unpriced).toBe(true);
    expect(unpriced.costUsd).toBe(0);
    expect(unpriced.cachedCostUsd).toBe(0);
    expect(unpriced.cachedEffectiveTokens).toBeCloseTo(900, 6);
    expect(unpriced.effectiveTokens).toBeCloseTo(2_400, 6);

    const bucket = sumBucket([priced, unpriced]);
    expect(bucket.cachedCostUsd).toBeCloseTo(0.0009, 10);
    expect(bucket.cachedEffectiveTokens).toBe(1_800);
    expect(bucket.effectiveTokens).toBe(4_800);
  });

  it("sums extraBucketProviders when attributing Pi Antigravity tokens against native quota", () => {
    const unpriced = priceThreadRecord(
      tables,
      record({ model: "antigravity/gemini-4-neon", rateModel: "gemini-4-neon" }),
    );
    const quotas = estimateWeeklyQuotas({
      sessions: [{ instanceId: "pi", role: "thread", records: [unpriced] }],
      windows: [
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          extraBucketProviders: ["antigravity"],
          label: "Antigravity",
          usedPercent: 40,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: [
        {
          day: "2026-12-02" as UsageDay,
          provider: "pi",
          accountKey: "antigravity",
          model: "antigravity/gemini-4-neon",
          costUsd: 0,
          totals: {
            uncachedInputTokens: 2_000,
            cachedInputTokens: 18_000,
            cacheCreationTokens: 0,
            outputTokens: 200,
            reasoningTokens: 0,
          },
          records: 2,
          sessions: 1,
          unpricedRecords: 2,
        } as UsageBucket,
        {
          day: "2026-12-02" as UsageDay,
          provider: "antigravity",
          model: "gemini-4-neon",
          costUsd: 0,
          totals: {
            uncachedInputTokens: 2_000,
            cachedInputTokens: 18_000,
            cacheCreationTokens: 0,
            outputTokens: 200,
            reasoningTokens: 0,
          },
          records: 2,
          sessions: 1,
          unpricedRecords: 2,
        } as UsageBucket,
      ],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    // Thread has 10,100 tokens out of 40,400 total (Pi antigravity + native antigravity) = 25% of 40% = 10%.
    expect(quotas).toHaveLength(1);
    expect(quotas[0]?.label).toBe("Antigravity");
    expect(quotas[0]?.threadPercent).toBeCloseTo(10, 6);
  });

  it("omits quota estimates when account aggregate buckets are missing or empty", () => {
    const record: UsageRecord = {
      provider: "claude",
      sessionId: "s1",
      timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
      model: "claude-sonnet",
      accountKey: "",
      totals: {
        uncachedInputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      reportedCostUsd: 1,
      speed: "standard",
      dedupeKey: null,
    };
    const priced = priceThreadRecord(
      { rates: parseRateTable({}), overrides: createOverrideRateTable({}) },
      record,
    );
    const quotas = estimateWeeklyQuotas({
      sessions: [{ instanceId: "claude-1", role: "thread", records: [priced] }],
      windows: [
        {
          instanceId: "claude-1",
          provider: "claude",
          accountKey: null,
          label: "Claude",
          usedPercent: 40,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: [],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    expect(quotas).toEqual([]);
  });

  it("isolates sibling provider instances with the same provider and account key by sourcePath", () => {
    const record: UsageRecord = {
      provider: "pi",
      sessionId: "s1",
      timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
      model: "claude-sonnet",
      accountKey: "claude-subscription-max",
      totals: {
        uncachedInputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      reportedCostUsd: 2,
      speed: "standard",
      dedupeKey: null,
    };
    const priced = priceThreadRecord(
      { rates: parseRateTable({}), overrides: createOverrideRateTable({}) },
      record,
    );
    const quotas = estimateWeeklyQuotas({
      sessions: [{ instanceId: "pi-work", role: "thread", records: [priced] }],
      windows: [
        {
          instanceId: "pi-work",
          provider: "pi",
          accountKey: "claude-subscription-max",
          sourcePaths: new Set(["/homes/work/.pi/agent/sessions"]),
          label: "max",
          usedPercent: 40,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
        {
          instanceId: "pi-personal",
          provider: "pi",
          accountKey: "claude-subscription-max",
          sourcePaths: new Set(["/homes/personal/.pi/agent/sessions"]),
          label: "max",
          usedPercent: 80,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: [
        {
          day: "2026-12-02",
          provider: "pi",
          accountKey: "claude-subscription-max",
          sourcePath: "/homes/work/.pi/agent/sessions",
          model: "claude-sonnet",
          costUsd: 4,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          totals: record.totals,
          records: 1,
          sessions: 1,
          unpricedRecords: 0,
        } as UsageBucket,
        {
          day: "2026-12-02",
          provider: "pi",
          accountKey: "claude-subscription-max",
          sourcePath: "/homes/personal/.pi/agent/sessions",
          model: "claude-sonnet",
          costUsd: 36,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          totals: record.totals,
          records: 1,
          sessions: 1,
          unpricedRecords: 0,
        } as UsageBucket,
      ],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    // Work instance spend is $4 (not $4 + $36 = $40), so $2 / $4 * 40% = 20%.
    expect(quotas).toHaveLength(1);
    expect(quotas[0]?.threadPercent).toBeCloseTo(20, 6);
  });

  it("charges Antigravity Claude/GPT and Gemini usage only against their own weekly allowance family", () => {
    const makeRec = (model: string, cost: number): UsageRecord => ({
      provider: "pi",
      sessionId: "s1",
      timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
      model,
      accountKey: "antigravity",
      totals: {
        uncachedInputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      reportedCostUsd: cost,
      speed: "standard",
      dedupeKey: null,
    });
    const tables = { rates: parseRateTable({}), overrides: createOverrideRateTable({}) };
    const claudeRec = priceThreadRecord(tables, makeRec("antigravity/claude-sonnet-4-6", 2));
    const siblings = new Set<"gemini" | "3p">(["gemini", "3p"]);
    const quotas = estimateWeeklyQuotas({
      sessions: [{ instanceId: "pi", role: "thread", records: [claudeRec] }],
      windows: [
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          antigravityFamily: "gemini",
          siblingAntigravityFamilies: siblings,
          label: "Antigravity · Gemini",
          usedPercent: 90,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          antigravityFamily: "3p",
          siblingAntigravityFamilies: siblings,
          label: "Antigravity · Claude & GPT",
          usedPercent: 30,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: [
        {
          day: "2026-12-02",
          provider: "pi",
          accountKey: "antigravity",
          model: "antigravity/gemini-3-pro",
          costUsd: 10,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          totals: claudeRec.record.totals,
          records: 1,
          sessions: 1,
          unpricedRecords: 0,
        } as UsageBucket,
        {
          day: "2026-12-02",
          provider: "pi",
          accountKey: "antigravity",
          model: "antigravity/claude-sonnet-4-6",
          costUsd: 4,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          totals: claudeRec.record.totals,
          records: 1,
          sessions: 1,
          unpricedRecords: 0,
        } as UsageBucket,
      ],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    expect(quotas).toHaveLength(1);
    expect(quotas[0]?.label).toBe("Antigravity · Claude & GPT");
    // $2 / $4 of 3p spend (excluding $10 Gemini spend) * 30% = 15%.
    expect(quotas[0]?.threadPercent).toBeCloseTo(15, 6);

    // When only a Gemini weekly window exists, Claude usage must not claim Gemini quota.
    const geminiOnly = estimateWeeklyQuotas({
      sessions: [{ instanceId: "pi", role: "thread", records: [claudeRec] }],
      windows: [
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          antigravityFamily: "gemini",
          siblingAntigravityFamilies: new Set(["gemini"]),
          label: "Antigravity · Gemini",
          usedPercent: 90,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: [
        {
          day: "2026-12-02",
          provider: "pi",
          accountKey: "antigravity",
          model: "antigravity/claude-sonnet-4-6",
          costUsd: 4,
          cacheSavingsUsd: 0,
          costSource: "providerReported",
          totals: claudeRec.record.totals,
          records: 1,
          sessions: 1,
          unpricedRecords: 0,
        } as UsageBucket,
      ],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    expect(geminiOnly).toEqual([]);
  });

  it("matches UsageAggregator pricing when model aliases are configured", () => {
    const rates = parseRateTable({
      "claude-sonnet-4-6": { input_cost_per_token: 1e-6, output_cost_per_token: 5e-6 },
    });
    const overrides = createOverrideRateTable({});
    const aliases = new Map([["my-custom-alias", "claude-sonnet-4-6"]]);
    const record: UsageRecord = {
      provider: "pi",
      sessionId: "s1",
      timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
      model: "my-custom-alias",
      accountKey: "acct",
      totals: {
        uncachedInputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: null,
    };
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-12-02",
      untilDay: "2026-12-02",
      rates,
      priceOverrides: overrides,
      modelAliases: aliases,
    });
    aggregator.add(record);
    const summaryCost = aggregator.finish().buckets[0]?.costUsd ?? 0;
    const popoverPriced = priceThreadRecord({ rates, overrides, aliases }, record);
    expect(summaryCost).toBeCloseTo(0.01, 9);
    expect(popoverPriced.costUsd).toBeCloseTo(summaryCost, 9);
    expect(popoverPriced.unpriced).toBe(false);
  });

  it("omits ambiguous quota estimates when two instances share a transcript root with different credentials", () => {
    const rec: PricedThreadRecord = {
      record: {
        provider: "pi",
        sessionId: "s1",
        timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
        model: "anthropic/claude-sonnet-4-6",
        accountKey: "anthropic",
        totals: {
          uncachedInputTokens: 10_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        dedupeKey: null,
        reportedCostUsd: null,
        speed: "standard",
      },
      costUsd: 2,
      cachedCostUsd: 0,
      effectiveTokens: 10_000,
      cachedEffectiveTokens: 0,
      unpriced: false,
    };
    const sharedRoot = new Set(["/shared/pi-sessions"]);
    const distinctWindows = [
      {
        instanceId: "pi-work",
        ownerInstanceId: "pi-work",
        provider: "pi" as const,
        accountKey: "anthropic",
        credentialFingerprint: "fp-work",
        sourcePaths: sharedRoot,
        label: "Claude · work",
        usedPercent: 40,
        sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
      },
      {
        instanceId: "pi-personal",
        ownerInstanceId: "pi-personal",
        provider: "pi" as const,
        accountKey: "anthropic",
        credentialFingerprint: "fp-personal",
        sourcePaths: sharedRoot,
        label: "Claude · personal",
        usedPercent: 80,
        sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
      },
    ];
    const sharedBucket = {
      day: "2026-12-02",
      provider: "pi",
      accountKey: "anthropic",
      model: "anthropic/claude-sonnet-4-6",
      sourcePath: "/shared/pi-sessions",
      costUsd: 20,
      cacheSavingsUsd: 0,
      costSource: "providerReported",
      totals: rec.record.totals,
      records: 1,
      sessions: 1,
      unpricedRecords: 0,
    } as UsageBucket;

    expect(
      matchingQuotaWindows(
        [{ role: "thread", instanceId: "pi-work", records: [rec] }],
        distinctWindows,
      ),
    ).toEqual([]);
    expect(
      estimateWeeklyQuotas({
        sessions: [{ role: "thread", instanceId: "pi-work", records: [rec] }],
        windows: distinctWindows,
        accountBuckets: [sharedBucket],
        nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
      }),
    ).toEqual([]);

    // When both instances prove the same credential fingerprint, the shared root is unambiguous.
    const sameCredentialWindows = distinctWindows.map((window) => ({
      ...window,
      credentialFingerprint: "fp-shared",
    }));
    const kept = estimateWeeklyQuotas({
      sessions: [{ role: "thread", instanceId: "pi-work", records: [rec] }],
      windows: sameCredentialWindows,
      accountBuckets: [sharedBucket],
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.threadPercent).toBeCloseTo(4, 5);
  });

  it("preserves Antigravity quota family identity when models are pricing-aliased", () => {
    const rates = parseRateTable({
      "my-rate-name": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 },
      "claude-sonnet-4-6": { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
    });
    const overrides = createOverrideRateTable({});
    const aliases = new Map([["antigravity/gemini-3-pro", "my-rate-name"]]);
    const geminiRaw: UsageRecord = {
      provider: "pi",
      sessionId: "s1",
      timestampMs: Date.parse("2026-12-02T10:00:00.000Z"),
      model: "antigravity/gemini-3-pro",
      accountKey: "antigravity",
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      dedupeKey: null,
      reportedCostUsd: null,
      speed: "standard",
    };
    const claudeRaw: UsageRecord = {
      ...geminiRaw,
      sessionId: "s2",
      model: "antigravity/claude-sonnet-4-6",
    };

    const pricedGemini = priceThreadRecord({ rates, overrides, aliases }, geminiRaw);
    expect(pricedGemini.costUsd).toBeCloseTo(2, 9);
    expect(pricedGemini.record.model).toBe("antigravity/gemini-3-pro");

    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-12-01" as UsageDay,
      untilDay: "2026-12-02" as UsageDay,
      rates,
      priceOverrides: overrides,
      modelAliases: aliases,
      preserveOriginalModel: true,
    });
    aggregator.add(geminiRaw, "/pi/sessions");
    aggregator.add(geminiRaw, "/pi/sessions");
    aggregator.add(claudeRaw, "/pi/sessions");
    const buckets = aggregator.finish().buckets;
    expect(
      buckets.find((bucket) => bucket.model === "antigravity/gemini-3-pro")?.costUsd,
    ).toBeCloseTo(4, 9);

    const siblings = new Set<"gemini" | "3p">(["gemini", "3p"]);
    const quotas = estimateWeeklyQuotas({
      sessions: [{ role: "thread", instanceId: "pi", records: [pricedGemini] }],
      windows: [
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          antigravityFamily: "gemini",
          siblingAntigravityFamilies: siblings,
          sourcePaths: new Set(["/pi/sessions"]),
          label: "Antigravity · Gemini",
          usedPercent: 60,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
        {
          instanceId: "pi",
          provider: "pi",
          accountKey: "antigravity",
          antigravityFamily: "3p",
          siblingAntigravityFamilies: siblings,
          sourcePaths: new Set(["/pi/sessions"]),
          label: "Antigravity · Claude & GPT",
          usedPercent: 30,
          sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
        },
      ],
      accountBuckets: buckets,
      nowMs: Date.parse("2026-12-02T12:00:00.000Z"),
    });

    expect(quotas).toHaveLength(1);
    expect(quotas[0]?.label).toBe("Antigravity · Gemini");
    // $2 of $4 Gemini-only spend × 60% = 30% (Claude's $3 spend stays excluded).
    expect(quotas[0]?.threadPercent).toBeCloseTo(30, 5);
  });
});

describe("sourcePathsOverlap", () => {
  it("treats equal, nested, and unknown source roots as overlapping, but not sibling prefixes", () => {
    expect(sourcePathsOverlap(new Set(["/sessions"]), new Set(["/sessions"]))).toBe(true);
    expect(sourcePathsOverlap(new Set(["/sessions"]), new Set(["/sessions/nested"]))).toBe(true);
    expect(sourcePathsOverlap(new Set(["/sessions/nested"]), new Set(["/sessions/"]))).toBe(true);
    expect(sourcePathsOverlap(new Set(["/sessions"]), new Set(["/sessions-other"]))).toBe(false);
    expect(sourcePathsOverlap(undefined, new Set(["/sessions"]))).toBe(true);
  });
});

describe("hasIncompleteRelevantSource", () => {
  const baseWindow = {
    instanceId: "pi",
    provider: "pi" as const,
    accountKey: "antigravity",
    sourcePaths: new Set(["/pi/sessions"]),
    extraBucketProviders: ["antigravity" as const],
    extraSourcePaths: new Set(["/ag/conversations"]),
    label: "Antigravity",
    usedPercent: 40,
    sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
  };

  const makeSource = (
    provider: UsageSource["fingerprint"]["provider"],
    resolvedHomePath: string,
    status: UsageSource["status"],
    refreshing?: true,
  ): UsageSource => ({
    fingerprint: { hostId: "local", provider, resolvedHomePath, volumeId: "1:1" },
    status,
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: 1,
    message: null,
    ...(refreshing === undefined ? {} : { refreshing }),
  });

  it("flags refreshing or partial relevant sources, including nested and extra provider roots", () => {
    expect(
      hasIncompleteRelevantSource(baseWindow, [
        makeSource("pi", "/pi/sessions", "ok"),
        makeSource("antigravity", "/ag/conversations", "missing"),
        makeSource("claude", "/claude", "partial"),
      ]),
    ).toBe(false);
    expect(
      hasIncompleteRelevantSource(baseWindow, [makeSource("pi", "/pi/sessions", "ok", true)]),
    ).toBe(true);
    expect(
      hasIncompleteRelevantSource(baseWindow, [makeSource("pi", "/pi/sessions/nested", "partial")]),
    ).toBe(true);
    expect(
      hasIncompleteRelevantSource(baseWindow, [
        makeSource("pi", "/pi/sessions", "ok"),
        makeSource("antigravity", "/ag/conversations", "failed"),
      ]),
    ).toBe(true);
    expect(
      hasIncompleteRelevantSource(baseWindow, [makeSource("pi", "pending-provider", "ok", true)]),
    ).toBe(true);
  });
});
