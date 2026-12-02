import { ThreadId, type ThreadUsageQuotaEstimate, type ThreadUsageStats } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bucketUsageText,
  buildSawtoothGeometry,
  cacheHitFraction,
  cacheHitMeterCopy,
  compactionHeaderText,
  createThreadUsageStatsCoordinator,
  formatQuotaPercent,
  formatTokenCount,
  formatUsd,
  quotaBars,
  recallText,
  type ThreadUsageStatsCacheEntry,
  sawtoothHoverReadout,
  usageBreakdownLines,
  usageShareModel,
} from "./threadUsagePopover.logic";

const emptyTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

const emptyBucket = {
  totals: emptyTotals,
  costUsd: 0,
  cachedCostUsd: 0,
  effectiveTokens: 0,
  cachedEffectiveTokens: 0,
  records: 0,
  unpricedRecords: 0,
};

function makeStats(overrides: Partial<ThreadUsageStats> = {}): ThreadUsageStats {
  return {
    threadId: ThreadId.make("thread-1"),
    readAt: "2026-12-01T12:00:00.000Z",
    thread: emptyBucket,
    helpers: emptyBucket,
    helperCount: 0,
    compaction: { compactor: null, count: 0 },
    recall: { calls: 0, errors: 0 },
    quotas: [],
    turns: [],
    turnCount: 0,
    ...overrides,
  };
}

describe("cacheHitFraction", () => {
  it("returns null before any input and computes cached / all input otherwise", () => {
    expect(cacheHitFraction(emptyTotals)).toBeNull();
    expect(
      cacheHitFraction({
        uncachedInputTokens: 100,
        cachedInputTokens: 700,
        cacheCreationTokens: 200,
        outputTokens: 9_999,
        reasoningTokens: 9_999,
      }),
    ).toBeCloseTo(0.7, 6);
  });
});

describe("formatting", () => {
  it("formats USD amounts compactly", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(14.2)).toBe("$14.20");
    expect(formatUsd(1234.6)).toBe("$1,235");
  });

  it("formats token counts across ranges", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(1_200)).toBe("1.2k");
    expect(formatTokenCount(42_500)).toBe("43k");
    expect(formatTokenCount(3_800_000)).toBe("3.8M");
    expect(formatTokenCount(14_000_000)).toBe("14M");
  });

  it("formats quota percentages with a sub-tenth floor", () => {
    expect(formatQuotaPercent(0.03)).toBe("<0.1%");
    expect(formatQuotaPercent(2)).toBe("2%");
    expect(formatQuotaPercent(2.46)).toBe("2.5%");
  });
});

describe("compactionHeaderText", () => {
  it("prioritizes active compaction and appends recalls when vcc-hybrid or recalled", () => {
    const vccStats = makeStats({
      compaction: { compactor: "vcc-hybrid", count: 5 },
      recall: { calls: 4, errors: 0 },
    });
    expect(compactionHeaderText({ compacting: true, compactionCount: 5, stats: vccStats })).toBe(
      "Compacting…",
    );
    expect(compactionHeaderText({ compacting: false, compactionCount: 3, stats: vccStats })).toBe(
      "vcc-hybrid · 5× · 4 recalls",
    );
    expect(
      compactionHeaderText({
        compacting: false,
        compactionCount: 0,
        stats: makeStats({
          compaction: { compactor: "vcc-hybrid", count: 0 },
          recall: { calls: 2, errors: 1 },
        }),
      }),
    ).toBe("vcc-hybrid · 2 recalls (1 err)");
    expect(
      compactionHeaderText({
        compacting: false,
        compactionCount: 0,
        stats: makeStats({ compaction: { compactor: "vcc-hybrid", count: 0 } }),
      }),
    ).toBe("vcc-hybrid · 0 recalls");
    expect(compactionHeaderText({ compacting: false, compactionCount: 1, stats: null })).toBe(
      "1 compaction",
    );
    expect(compactionHeaderText({ compacting: false, compactionCount: 0, stats: null })).toBeNull();
  });
});

describe("recallText", () => {
  it("hides non-VCC threads with no calls and formats VCC or recalling threads", () => {
    expect(recallText(makeStats())).toBeNull();
    expect(recallText(makeStats({ compaction: { compactor: "vcc-hybrid", count: 0 } }))).toBe(
      "0 calls",
    );
    expect(
      recallText(
        makeStats({
          compaction: { compactor: "vcc-hybrid", count: 2 },
          recall: { calls: 4, errors: 0 },
        }),
      ),
    ).toBe("4 calls (0 errors)");
    expect(recallText(makeStats({ recall: { calls: 1, errors: 1 } }))).toBe("1 call (1 error)");
  });
});

describe("buildSawtoothGeometry", () => {
  it("returns null for fewer than two turns", () => {
    expect(
      buildSawtoothGeometry({ turns: [], compactAtTokens: 160_000, currentContextTokens: 0 }),
    ).toBeNull();
    expect(
      buildSawtoothGeometry({
        turns: [
          {
            index: 1,
            contextTokens: 20_000,
            cachedTokens: 0,
            cacheReported: true,
            compactedAfter: false,
            recallCalls: 0,
            outputTokens: 500,
          },
        ],
        compactAtTokens: 160_000,
        currentContextTokens: 20_000,
      }),
    ).toBeNull();
  });

  it("projects context, cached/fresh bands, threshold, compactions, and recalls", () => {
    const geometry = buildSawtoothGeometry({
      turns: [
        {
          index: 1,
          contextTokens: 40_000,
          cachedTokens: 0,
          cacheReported: false,
          compactedAfter: false,
          recallCalls: 0,
          outputTokens: 0,
        },
        {
          index: 2,
          contextTokens: 150_000,
          cachedTokens: 120_000,
          cacheReported: true,
          compactedAfter: true,
          recallCalls: 0,
          outputTokens: 800,
        },
        {
          index: 3,
          contextTokens: 60_000,
          cachedTokens: 54_000,
          cacheReported: true,
          compactedAfter: false,
          recallCalls: 2,
          outputTokens: 400,
        },
      ],
      compactAtTokens: 160_000,
      currentContextTokens: 60_000,
    });
    expect(geometry).not.toBeNull();
    expect(geometry!.hasFreshBand).toBe(true);
    expect(geometry!.threshold?.label).toBe("160k");
    expect(geometry!.compactions).toHaveLength(1);
    expect(geometry!.compactions[0]?.index).toBe(2);
    expect(geometry!.recalls).toHaveLength(1);
    expect(geometry!.recalls[0]).toMatchObject({ index: 3, calls: 2 });
    // Unreported cache on step 1 stays flush with total context (no fake uncached spike).
    expect(geometry!.points[0]?.yCached).toBe(geometry!.points[0]?.yTotal);
    expect(geometry!.points[0]?.cachePercent).toBeNull();
    expect(geometry!.points[1]?.cachePercent).toBe(80);
    expect(geometry!.points[2]?.cachePercent).toBe(90);

    expect(geometry!.avgTurnsPerCompaction).toBe(2);
    expect(geometry!.cycles).toHaveLength(2);
    expect(geometry!.cycles[0]).toMatchObject({ turns: 2, compacted: true, endIndex: 2 });
    expect(geometry!.cycles[1]).toMatchObject({ turns: 1, compacted: false, endIndex: 3 });
    expect(geometry!.floorWarning).toBeNull();

    expect(sawtoothHoverReadout(geometry!.points[0]!)).toEqual({
      stepLabel: "#1",
      contextText: "40k",
      cacheText: null,
      badge: null,
    });
    expect(sawtoothHoverReadout(geometry!.points[1]!)).toEqual({
      stepLabel: "#2",
      contextText: "150k → 60k (-60%)",
      cacheText: null,
      badge: { text: "2 turns", tone: "warning" },
    });
    expect(sawtoothHoverReadout(geometry!.points[2]!)).toEqual({
      stepLabel: "#3",
      contextText: "60k",
      cacheText: "90% cache",
      badge: { text: "2 recalls", tone: "warning" },
    });
  });

  it("flags high post-compaction floors only when >=60% of compact threshold and surfaces fresh dips on hover", () => {
    const geometry = buildSawtoothGeometry({
      turns: [
        {
          index: 1,
          contextTokens: 50_000,
          cachedTokens: 10_000,
          cacheReported: true,
          compactedAfter: false,
          recallCalls: 0,
          outputTokens: 600,
        },
        {
          index: 10,
          contextTokens: 155_000,
          cachedTokens: 148_000,
          cacheReported: true,
          compactedAfter: true,
          recallCalls: 0,
          outputTokens: 900,
        },
        {
          index: 11,
          contextTokens: 104_000,
          cachedTokens: 20_000,
          cacheReported: true,
          compactedAfter: false,
          recallCalls: 1,
          outputTokens: 400,
        },
        {
          index: 15,
          contextTokens: 120_000,
          cachedTokens: 115_000,
          cacheReported: true,
          compactedAfter: false,
          recallCalls: 0,
          outputTokens: 500,
        },
      ],
      compactAtTokens: 160_000,
      currentContextTokens: 120_000,
      turnCount: 15,
    });
    expect(geometry).not.toBeNull();
    expect(geometry!.avgTurnsPerCompaction).toBe(10);
    expect(geometry!.floorWarning).toEqual({
      floorTokens: 104_000,
      compactAtTokens: 160_000,
      sharePercent: 65,
      text: "High floor after compact: 104k (65% of 160k)",
    });

    // Fresh dip without recall shows +40k fresh in fresh tone
    expect(sawtoothHoverReadout(geometry!.points[0]!)).toEqual({
      stepLabel: "#1",
      contextText: "50k",
      cacheText: "20% cache",
      badge: { text: "+40k fresh", tone: "fresh" },
    });
    // Compaction peak shows drop + cycle turns
    expect(sawtoothHoverReadout(geometry!.points[1]!)).toEqual({
      stepLabel: "#10",
      contextText: "155k → 104k (-33%)",
      cacheText: null,
      badge: { text: "10 turns", tone: "warning" },
    });
    // Recall + fresh dip combines both in warning tone
    expect(sawtoothHoverReadout(geometry!.points[2]!)).toEqual({
      stepLabel: "#11",
      contextText: "104k",
      cacheText: "19% cache",
      badge: { text: "1 recall · +84k fresh", tone: "warning" },
    });
    // High-cache turn stays quiet with output tokens
    expect(sawtoothHoverReadout(geometry!.points[3]!)).toEqual({
      stepLabel: "#15",
      contextText: "120k",
      cacheText: "96% cache",
      badge: { text: "500 out", tone: "muted" },
    });
  });
});

describe("usageShareModel and breakdown", () => {
  it("builds a priced share bar split across cached, fresh/out, and helpers", () => {
    const stats = makeStats({
      thread: {
        totals: {
          uncachedInputTokens: 200_000,
          cachedInputTokens: 3_000_000,
          cacheCreationTokens: 100_000,
          outputTokens: 50_000,
          reasoningTokens: 10_000,
        },
        costUsd: 14.2,
        cachedCostUsd: 9.6,
        effectiveTokens: 3_800_000,
        cachedEffectiveTokens: 2_500_000,
        records: 10,
        unpricedRecords: 0,
      },
      helpers: {
        totals: {
          uncachedInputTokens: 10_000,
          cachedInputTokens: 90_000,
          cacheCreationTokens: 0,
          outputTokens: 5_000,
          reasoningTokens: 0,
        },
        costUsd: 2.4,
        cachedCostUsd: 1.8,
        effectiveTokens: 640_000,
        cachedEffectiveTokens: 480_000,
        records: 3,
        unpricedRecords: 0,
      },
      helperCount: 3,
    });

    expect(bucketUsageText(stats.thread)).toBe("~$14.20 eq. · 3.8M eff.");
    const model = usageShareModel(stats);
    expect(model.kind).toBe("priced");
    if (model.kind === "priced") {
      expect(model.title).toBe("Effective spend");
      expect(model.totalPrimary).toBe("~$16.60");
      expect(model.totalSecondary).toBe("eq. · 4.4M eff.");
      expect(model.segments.map((s) => [s.id, s.label, s.shortValue])).toEqual([
        ["cached", "Cached", "$9.60"],
        ["fresh", "Fresh/out", "$4.60"],
        ["helpers", "3 helpers", "$2.40"],
      ]);
      expect(model.segments[2]?.hoverSecondary).toBe("eq. · 640k eff. · 90% cache");
    }

    expect(usageBreakdownLines(stats)).toEqual([
      "Total with helpers: ~$16.60 eq. · 4.4M eff.",
      "Uncached input 200k",
      "Cache read 3M",
      "Cache write 100k",
      "Output 50k (10k reasoning)",
    ]);
  });

  it("falls back to raw token shares for unpriced models instead of showing $0.00", () => {
    const stats = makeStats({
      thread: {
        totals: {
          uncachedInputTokens: 150_000,
          cachedInputTokens: 1_800_000,
          cacheCreationTokens: 0,
          outputTokens: 50_000,
          reasoningTokens: 0,
        },
        costUsd: 0,
        cachedCostUsd: 0,
        effectiveTokens: 0,
        cachedEffectiveTokens: 0,
        records: 8,
        unpricedRecords: 8,
      },
    });

    expect(bucketUsageText(stats.thread)).toBe("2M tok");
    const model = usageShareModel(stats);
    expect(model.kind).toBe("unpriced");
    if (model.kind === "unpriced") {
      expect(model.title).toBe("Thread usage");
      expect(model.totalPrimary).toBe("2M");
      expect(model.totalSecondary).toBe("tokens · unpriced");
      expect(model.segments.map((s) => [s.id, s.shortValue])).toEqual([
        ["cached", "1.8M"],
        ["fresh", "150k"],
        ["output", "50k"],
      ]);
    }
    expect(usageBreakdownLines(stats)).toContain("8 turns without a known price");
  });

  it("does not double-count reasoning tokens as extra output in unpriced totals", () => {
    const stats = makeStats({
      thread: {
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 100,
          reasoningTokens: 80,
        },
        costUsd: 0,
        cachedCostUsd: 0,
        effectiveTokens: 0,
        cachedEffectiveTokens: 0,
        records: 1,
        unpricedRecords: 1,
      },
    });

    expect(bucketUsageText(stats.thread)).toBe("100 tok");
    const model = usageShareModel(stats);
    expect(model.kind).toBe("unpriced");
    if (model.kind === "unpriced") {
      expect(model.totalPrimary).toBe("100");
      expect(model.segments.map((s) => [s.id, s.shortValue])).toEqual([["output", "100"]]);
    }
    expect(usageBreakdownLines(stats)).toContain("Output 100 (80 reasoning)");
  });
});

describe("quotaBars", () => {
  const q = (
    label: string,
    threadPercent: number,
    helpersPercent = 0,
    windowUsedPercent = 64,
  ): ThreadUsageQuotaEstimate => ({
    label,
    threadPercent,
    helpersPercent,
    windowUsedPercent,
  });

  it("orders top accounts, clamps slices within weekly fill, and formats helper splits", () => {
    const bars = quotaBars([
      q("Codex", 0.6, 0, 28),
      q("Claude · yardsmith", 1.8, 0.4, 64),
      q("Antigravity", 1.1, 0, 42),
      q("Other", 0.1, 0, 10),
    ]);
    expect(bars).toHaveLength(3);
    expect(bars.map((row) => row.label)).toEqual(["Claude · yardsmith", "Antigravity", "Codex"]);
    expect(bars[0]?.totalText).toBe("~2.2%");
    expect(bars[0]?.usedText).toBe("of 64% used");
    expect(bars[0]?.splitText).toBe("~1.8% thread + ~0.4% helpers");
    // Helpers + thread stay flush inside the 64% weekly fill.
    expect(bars[0]!.helpersLeftPct + bars[0]!.helpersWidthPct).toBeCloseTo(64, 5);
    expect(bars[0]!.threadLeftPct + bars[0]!.threadWidthPct).toBeCloseTo(
      bars[0]!.helpersLeftPct,
      5,
    );
    expect(bars[1]?.splitText).toBeNull();
  });

  it("scales slivers proportionally when weekly used percent is smaller than minimum slivers", () => {
    const [row] = quotaBars([q("Claude · personal", 0.5, 0.5, 2)]);
    expect(row).toBeDefined();
    expect(row!.threadLeftPct).toBeGreaterThanOrEqual(0);
    expect(row!.threadWidthPct + row!.helpersWidthPct).toBeCloseTo(2, 5);
    expect(row!.helpersLeftPct + row!.helpersWidthPct).toBeCloseTo(2, 5);
  });
});

describe("cacheHitMeterCopy", () => {
  it("resolves fallback Cache hit copy through the message resolver", () => {
    const seen: string[] = [];
    const resolve = ((message: unknown) => {
      const text = typeof message === "string" ? message : String(message);
      seen.push(text);
      return `[${text}]`;
    }) as Parameters<typeof cacheHitMeterCopy>[0];
    const copy = cacheHitMeterCopy(resolve);
    expect(copy.label).toBe("[Cache hit]");
    expect(copy.hint).toBe("[Share of this thread's input read from the provider's prompt cache.]");
    expect(seen).toHaveLength(2);
  });
});

describe("createThreadUsageStatsCoordinator", () => {
  const quota: ThreadUsageQuotaEstimate = {
    label: "Claude · personal",
    threadPercent: 4,
    helpersPercent: 1,
    windowUsedPercent: 40,
  };

  const recordedBucket = { ...emptyBucket, records: 1 };

  it("delivers thread-local stats promptly before a slow quota scan finishes and coalesces reopens", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-fast";
    let fetched: ThreadUsageStatsCacheEntry | null = null;
    const loadingStates: boolean[] = [];
    const quotaLoadingStates: boolean[] = [];
    const calls: boolean[] = [];
    let resolveQuota!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;

    const firstOpen = coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: (includeQuotas) => {
        calls.push(includeQuotas);
        if (!includeQuotas) {
          return Promise.resolve({
            _tag: "Success",
            value: makeStats({ thread: recordedBucket, turnCount: 3, quotas: [] }),
          });
        }
        return new Promise((resolve) => {
          resolveQuota = resolve;
        });
      },
      onLoadingChange: (loading) => loadingStates.push(loading),
      onQuotasLoadingChange: (loading) => quotaLoadingStates.push(loading),
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    // Wait one microtask for the prompt thread-local response to land while quotas remain pending.
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual([false, true]);
    expect(loadingStates).toEqual([true, false]);
    expect(quotaLoadingStates).toEqual([false, true]);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.turnCount).toBe(3);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([]);

    // A second consumer joining mid-refresh (e.g. a remounted popover) coalesces and receives both intermediate and final updates.
    let secondFetched: ThreadUsageStatsCacheEntry | null = null;
    const secondLoadingStates: boolean[] = [];
    const secondQuotaLoadingStates: boolean[] = [];
    const secondOpen = coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: () => {
        calls.push(true);
        return Promise.resolve({ _tag: "Failure" });
      },
      onLoadingChange: (loading) => secondLoadingStates.push(loading),
      onQuotasLoadingChange: (loading) => secondQuotaLoadingStates.push(loading),
      onStats: (entry) => {
        secondFetched = entry;
      },
      onStripQuotas: () => {},
    });
    expect(calls).toEqual([false, true]);
    expect(secondLoadingStates).toEqual([false]);
    expect(secondQuotaLoadingStates).toEqual([true]);
    expect((secondFetched as ThreadUsageStatsCacheEntry | null)?.stats.turnCount).toBe(3);

    resolveQuota({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, turnCount: 3, quotas: [quota] }),
    });
    await Promise.all([firstOpen, secondOpen]);

    expect(quotaLoadingStates).toEqual([false, true, false]);
    expect(secondQuotaLoadingStates).toEqual([true, false]);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);
    expect((secondFetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);
  });

  it("shares both phases with a second consumer joining while the local read is still in flight", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-remount-phase1";
    let firstFetched: ThreadUsageStatsCacheEntry | null = null;
    let secondFetched: ThreadUsageStatsCacheEntry | null = null;
    const secondLoading: boolean[] = [];
    const secondQuotaLoading: boolean[] = [];
    const calls: boolean[] = [];
    let resolveLocal!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;

    const first = coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: (includeQuotas) => {
        calls.push(includeQuotas);
        if (!includeQuotas) {
          return new Promise((resolve) => {
            resolveLocal = resolve;
          });
        }
        return Promise.resolve({
          _tag: "Success",
          value: makeStats({ thread: recordedBucket, turnCount: 4, quotas: [quota] }),
        });
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        firstFetched = entry;
      },
      onStripQuotas: () => {},
    });

    const second = coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: () => {
        calls.push(true);
        return Promise.resolve({ _tag: "Failure" });
      },
      onLoadingChange: (loading) => secondLoading.push(loading),
      onQuotasLoadingChange: (loading) => secondQuotaLoading.push(loading),
      onStats: (entry) => {
        secondFetched = entry;
      },
      onStripQuotas: () => {},
    });

    expect(calls).toEqual([false]);
    expect(secondLoading).toEqual([true]);
    expect(secondQuotaLoading).toEqual([false]);

    resolveLocal({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, turnCount: 4, quotas: [] }),
    });
    await Promise.all([first, second]);

    expect(calls).toEqual([false, true]);
    expect(secondLoading).toEqual([true, false]);
    expect(secondQuotaLoading).toEqual([false, true, false]);
    expect((firstFetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);
    expect((secondFetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);
  });

  it("clears cached quota rows when a refresh finds no thread or helper records", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-empty-after-cached";
    let fetched: ThreadUsageStatsCacheEntry | null = null;
    const calls: boolean[] = [];

    await coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: async (includeQuotas) => ({
        _tag: "Success",
        value: makeStats({
          thread: recordedBucket,
          turnCount: 2,
          quotas: includeQuotas ? [quota] : [],
        }),
      }),
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });
    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([quota]);

    await coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: async (includeQuotas) => {
        calls.push(includeQuotas);
        return {
          _tag: "Success",
          value: makeStats({ thread: emptyBucket, helpers: emptyBucket, turnCount: 0, quotas: [] }),
        };
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    expect(calls).toEqual([false]);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([]);
  });

  it("keeps cached quota rows only while replacement is pending and clears them if the quota read fails", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-quota-fail";
    let fetched: ThreadUsageStatsCacheEntry | null = null;
    const quotaLoadingStates: boolean[] = [];
    let resolveQuota!: (value: { _tag: "Failure" }) => void;

    await coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: async (includeQuotas) => ({
        _tag: "Success",
        value: makeStats({
          thread: recordedBucket,
          turnCount: 2,
          quotas: includeQuotas ? [quota] : [],
        }),
      }),
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });
    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([quota]);

    const reopen = coordinator.refresh({
      key,
      canReadDiagnostics: () => true,
      read: (includeQuotas) => {
        if (!includeQuotas) {
          return Promise.resolve({
            _tag: "Success",
            value: makeStats({ thread: recordedBucket, turnCount: 3, quotas: [] }),
          });
        }
        return new Promise((resolve) => {
          resolveQuota = resolve;
        });
      },
      onLoadingChange: () => {},
      onQuotasLoadingChange: (loading) => quotaLoadingStates.push(loading),
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    await Promise.resolve();
    await Promise.resolve();
    // While replacement is pending, old quota row stays visible (dimmed via quotasLoading).
    expect(quotaLoadingStates).toEqual([false, true]);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.turnCount).toBe(3);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);

    resolveQuota({ _tag: "Failure" });
    await reopen;

    expect(quotaLoadingStates).toEqual([false, true, false]);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.turnCount).toBe(3);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([]);
  });

  it("hides cached quotas after losing diagnostics scope, even when a refresh fails", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-1";
    let canReadDiagnostics = true;
    let fetched: { key: string; stats: ThreadUsageStats } | null = null;

    await coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: async (includeQuotas) => ({
        _tag: "Success",
        value: makeStats({ thread: recordedBucket, quotas: includeQuotas ? [quota] : [] }),
      }),
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([quota]);

    // Session loses diagnostics scope: reopening hides cached quotas immediately.
    canReadDiagnostics = false;
    expect(coordinator.visibleStats(key, fetched, false)?.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, null, false)?.quotas).toEqual([]);

    // A failed refresh must not leave old quotas visible or cached.
    await coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: async () => ({ _tag: "Failure" }),
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: (strippedKey) => {
        if (fetched?.key === strippedKey) {
          fetched = { key: fetched.key, stats: { ...fetched.stats, quotas: [] } };
        }
      },
    });
    expect(coordinator.visibleStats(key, fetched, false)?.quotas).toEqual([]);
    // Cached entry was scrubbed on revocation, so even a later scope check won't resurrect stale quotas.
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([]);
  });

  it("strips an in-flight privileged response when diagnostics scope is lost before arrival", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-2";
    let canReadDiagnostics = true;
    let fetched: { key: string; stats: ThreadUsageStats } | null = null;
    let resolveQuotaRpc!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;

    const pending = coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: (includeQuotas) => {
        if (!includeQuotas) {
          return Promise.resolve({
            _tag: "Success",
            value: makeStats({ thread: recordedBucket, quotas: [] }),
          });
        }
        return new Promise((resolve) => {
          resolveQuotaRpc = resolve;
        });
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: (strippedKey) => {
        if (fetched?.key === strippedKey) {
          fetched = { key: fetched.key, stats: { ...fetched.stats, quotas: [] } };
        }
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    // Scope drops while the privileged quota read is still in flight.
    canReadDiagnostics = false;
    resolveQuotaRpc({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, quotas: [quota] }),
    });
    await pending;

    const resolved = fetched as ThreadUsageStatsCacheEntry | null;
    expect(resolved).not.toBeNull();
    expect(resolved!.stats.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, fetched, false)?.quotas).toEqual([]);
    // Cache was not repopulated with privileged quotas.
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([]);
  });

  it("ignores a slower superseded privileged response after a downgraded reopen", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-3";
    let canReadDiagnostics = true;
    let fetched: { key: string; stats: ThreadUsageStats } | null = null;
    let resolveFirstQuota!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;
    let resolveSecond!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;
    const calls: boolean[] = [];

    const first = coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: (includeQuotas) => {
        calls.push(includeQuotas);
        if (!includeQuotas) {
          return Promise.resolve({
            _tag: "Success",
            value: makeStats({ thread: recordedBucket, turnCount: 1, quotas: [] }),
          });
        }
        return new Promise((resolve) => {
          resolveFirstQuota = resolve;
        });
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    await Promise.resolve();
    await Promise.resolve();
    // Permission is revoked and the user reopens before the first quota request finishes.
    canReadDiagnostics = false;
    const second = coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: (includeQuotas) => {
        calls.push(includeQuotas);
        expect(includeQuotas).toBe(false);
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: () => {},
    });

    expect(calls).toEqual([false, true, false]);
    resolveSecond({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, turnCount: 5, quotas: [] }),
    });
    await second;
    // Even if scope flipped back before the stale first quota response landed, seq supersedes it.
    canReadDiagnostics = true;
    resolveFirstQuota({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, turnCount: 1, quotas: [quota] }),
    });
    await first;

    const finalEntry = fetched as ThreadUsageStatsCacheEntry | null;
    expect(finalEntry?.stats.turnCount).toBe(5);
    expect(finalEntry?.stats.quotas).toEqual([]);
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([]);
  });

  it("does not let a superseded unprivileged refresh erase a newer privileged quota result", async () => {
    const coordinator = createThreadUsageStatsCoordinator();
    const key = "env-1:sess-1:thread-4";
    let canReadDiagnostics = false;
    let fetched: ThreadUsageStatsCacheEntry | null = null;
    let stripCalls = 0;
    let resolveUnprivileged!: (value: { _tag: "Success"; value: ThreadUsageStats }) => void;

    const first = coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: (includeQuotas) => {
        expect(includeQuotas).toBe(false);
        return new Promise((resolve) => {
          resolveUnprivileged = resolve;
        });
      },
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: (strippedKey) => {
        stripCalls += 1;
        if (fetched?.key === strippedKey) {
          fetched = { key: fetched.key, stats: { ...fetched.stats, quotas: [] } };
        }
      },
    });

    // Diagnostics scope is granted and a newer privileged refresh completes with a quota row.
    canReadDiagnostics = true;
    await coordinator.refresh({
      key,
      canReadDiagnostics: () => canReadDiagnostics,
      read: async (includeQuotas) => ({
        _tag: "Success",
        value: makeStats({
          thread: recordedBucket,
          turnCount: 6,
          quotas: includeQuotas ? [quota] : [],
        }),
      }),
      onLoadingChange: () => {},
      onStats: (entry) => {
        fetched = entry;
      },
      onStripQuotas: (strippedKey) => {
        stripCalls += 1;
        if (fetched?.key === strippedKey) {
          fetched = { key: fetched.key, stats: { ...fetched.stats, quotas: [] } };
        }
      },
    });

    const stripsBeforeLateResolve = stripCalls;
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);

    // The older unprivileged request finally resolves; it must not strip or overwrite the newer quota.
    resolveUnprivileged({
      _tag: "Success",
      value: makeStats({ thread: recordedBucket, turnCount: 1, quotas: [] }),
    });
    await first;

    expect(stripCalls).toBe(stripsBeforeLateResolve);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.turnCount).toBe(6);
    expect((fetched as ThreadUsageStatsCacheEntry | null)?.stats.quotas).toEqual([quota]);
    expect(coordinator.visibleStats(key, fetched, true)?.quotas).toEqual([quota]);
    expect(coordinator.visibleStats(key, null, true)?.quotas).toEqual([quota]);
  });
});
