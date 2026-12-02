import type {
  ThreadUsageBucket,
  ThreadUsageQuotaEstimate,
  ThreadUsageStats,
  ThreadUsageTurn,
  UsageTokenTotals,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

const VCC_COMPACTOR = "vcc-hybrid";
const QUOTA_ROWS_MAX = 3;
const MIN_QUOTA_SLIVER_PCT = 1.5;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function totalRawTokens(totals: UsageTokenTotals): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

/** Cached input as a share of all input the provider read; null before any input. */
export function cacheHitFraction(totals: UsageTokenTotals): number | null {
  const input = totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  return input > 0 ? totals.cachedInputTokens / input : null;
}

export function cacheHitMeterCopy(resolve: MessageResolver = m): {
  readonly label: string;
  readonly hint: string;
} {
  return {
    label: resolve(msg("Cache hit")),
    hint: resolve(msg("Share of this thread's input read from the provider's prompt cache.")),
  };
}

export function maskThreadUsageStats(
  stats: ThreadUsageStats | null,
  canReadDiagnostics: boolean,
): ThreadUsageStats | null {
  if (stats === null || canReadDiagnostics || stats.quotas.length === 0) return stats;
  return { ...stats, quotas: [] };
}

export interface ThreadUsageStatsCacheEntry {
  readonly key: string;
  readonly stats: ThreadUsageStats;
}

export type ThreadUsageReadResult =
  | { readonly _tag: "Success"; readonly value: ThreadUsageStats }
  | { readonly _tag: "Failure" };

export interface ThreadUsageStatsCoordinator {
  visibleStats(
    key: string | null,
    fetched: ThreadUsageStatsCacheEntry | null,
    canReadDiagnostics: boolean,
  ): ThreadUsageStats | null;
  refresh(input: {
    readonly key: string;
    readonly canReadDiagnostics: () => boolean;
    readonly read: (includeQuotas: boolean) => Promise<ThreadUsageReadResult>;
    readonly onLoadingChange: (loading: boolean) => void;
    readonly onQuotasLoadingChange?: (loading: boolean) => void;
    readonly onStats: (entry: ThreadUsageStatsCacheEntry) => void;
    readonly onStripQuotas: (key: string) => void;
  }): Promise<void>;
}

interface RefreshListener {
  readonly canReadDiagnostics: () => boolean;
  readonly onLoadingChange: (loading: boolean) => void;
  readonly onQuotasLoadingChange?: (loading: boolean) => void;
  readonly onStats: (entry: ThreadUsageStatsCacheEntry) => void;
  readonly onStripQuotas: (key: string) => void;
}

interface InFlightRefresh {
  readonly seq: number;
  readonly includeQuotas: boolean;
  readonly listeners: Set<RefreshListener>;
  loading: boolean;
  quotasLoading: boolean;
  localStats: ThreadUsageStats | null;
  promise: Promise<void>;
}

/** Coordinates cached and in-flight thread usage reads so thread stats stay prompt and quotas never outlive diagnostics scope. */
export function createThreadUsageStatsCoordinator(maxEntries = 50): ThreadUsageStatsCoordinator {
  const entries = new Map<string, ThreadUsageStats>();
  const inFlight = new Map<string, InFlightRefresh>();
  let seqCounter = 0;

  const remember = (key: string, stats: ThreadUsageStats) => {
    entries.delete(key);
    entries.set(key, stats);
    if (entries.size <= maxEntries) return;
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  };

  const stripCachedQuotas = (key: string) => {
    const cached = entries.get(key);
    if (cached !== undefined && cached.quotas.length > 0) {
      entries.set(key, { ...cached, quotas: [] });
    }
  };

  const setLoading = (run: InFlightRefresh, loading: boolean) => {
    run.loading = loading;
    for (const listener of run.listeners) listener.onLoadingChange(loading);
  };

  const setQuotasLoading = (run: InFlightRefresh, loading: boolean) => {
    run.quotasLoading = loading;
    for (const listener of run.listeners) listener.onQuotasLoadingChange?.(loading);
  };

  const emitStats = (run: InFlightRefresh, entry: ThreadUsageStatsCacheEntry) => {
    for (const listener of run.listeners) listener.onStats(entry);
  };

  const emitStripQuotas = (run: InFlightRefresh, key: string) => {
    for (const listener of run.listeners) listener.onStripQuotas(key);
  };

  const allListenersAllowQuotas = (run: InFlightRefresh) =>
    run.includeQuotas && [...run.listeners].every((listener) => listener.canReadDiagnostics());

  return {
    visibleStats(key, fetched, canReadDiagnostics) {
      if (key === null) return null;
      const raw = fetched?.key === key ? fetched.stats : (entries.get(key) ?? null);
      return maskThreadUsageStats(raw, canReadDiagnostics);
    },
    refresh({
      key,
      canReadDiagnostics,
      read,
      onLoadingChange,
      onQuotasLoadingChange,
      onStats,
      onStripQuotas,
    }) {
      const listener: RefreshListener = {
        canReadDiagnostics,
        onLoadingChange,
        ...(onQuotasLoadingChange === undefined ? {} : { onQuotasLoadingChange }),
        onStats,
        onStripQuotas,
      };
      const allowQuotas = canReadDiagnostics();
      if (!allowQuotas) {
        stripCachedQuotas(key);
        onStripQuotas(key);
      }
      const active = inFlight.get(key);
      if (active !== undefined && active.includeQuotas === allowQuotas) {
        active.listeners.add(listener);
        listener.onLoadingChange(active.loading);
        listener.onQuotasLoadingChange?.(active.quotasLoading);
        if (active.localStats !== null) {
          listener.onStats({
            key,
            stats: maskThreadUsageStats(active.localStats, allowQuotas)!,
          });
        }
        return active.promise;
      }
      if (active !== undefined) {
        if (active.loading) setLoading(active, false);
        if (active.quotasLoading) setQuotasLoading(active, false);
      }

      const seq = ++seqCounter;
      const run: InFlightRefresh = {
        seq,
        includeQuotas: allowQuotas,
        listeners: new Set([listener]),
        loading: true,
        quotasLoading: false,
        localStats: null,
        promise: Promise.resolve(),
      };
      inFlight.set(key, run);
      setLoading(run, true);
      setQuotasLoading(run, false);

      const clearPendingQuotas = (baseStats: ThreadUsageStats | null) => {
        if (baseStats !== null) {
          const cleared: ThreadUsageStats = { ...baseStats, quotas: [] };
          run.localStats = cleared;
          remember(key, cleared);
          emitStats(run, { key, stats: cleared });
          return;
        }
        stripCachedQuotas(key);
        emitStripQuotas(run, key);
      };

      run.promise = (async () => {
        let localValue: ThreadUsageStats | null = null;
        try {
          // Load thread-local stats first so the popover never waits on account-wide quota scans.
          const localResult = await read(false);
          if (inFlight.get(key)?.seq !== seq) return;
          const allowQuotasAfterLocal = allListenersAllowQuotas(run);
          if (!allowQuotasAfterLocal) {
            stripCachedQuotas(key);
            emitStripQuotas(run, key);
          }
          setLoading(run, false);

          if (localResult._tag !== "Success") {
            inFlight.delete(key);
            clearPendingQuotas(null);
            return;
          }

          localValue = localResult.value;
          const hasRecords = localValue.thread.records > 0 || localValue.helpers.records > 0;
          const willFetchQuotas = allowQuotasAfterLocal && hasRecords;
          // Only retain cached quotas while a fresh quota read is actually pending.
          const priorQuotas = willFetchQuotas ? (entries.get(key)?.quotas ?? []) : [];
          const localStats: ThreadUsageStats = {
            ...localValue,
            quotas: priorQuotas,
          };
          run.localStats = localStats;
          remember(key, localStats);
          emitStats(run, { key, stats: localStats });

          if (!willFetchQuotas) {
            inFlight.delete(key);
            return;
          }

          setQuotasLoading(run, true);
          const quotaResult = await read(true);
          if (inFlight.get(key)?.seq !== seq) return;
          inFlight.delete(key);
          setQuotasLoading(run, false);
          const allowQuotasAtArrival = allListenersAllowQuotas(run);
          if (!allowQuotasAtArrival) {
            stripCachedQuotas(key);
            emitStripQuotas(run, key);
          }
          if (quotaResult._tag !== "Success") {
            clearPendingQuotas(localValue);
            return;
          }
          const sanitized = maskThreadUsageStats(quotaResult.value, allowQuotasAtArrival)!;
          run.localStats = sanitized;
          remember(key, sanitized);
          emitStats(run, { key, stats: sanitized });
        } catch {
          if (inFlight.get(key)?.seq === seq) {
            inFlight.delete(key);
            if (run.loading) setLoading(run, false);
            if (run.quotasLoading) setQuotasLoading(run, false);
            clearPendingQuotas(localValue);
          }
        }
      })();

      return run.promise;
    },
  };
}

export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  if (value >= 1_000) return `$${Math.round(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

export function formatTokenCount(value: number): string {
  if (value < 1_000) return `${Math.round(value)}`;
  if (value < 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 999_500) return `${Math.round(value / 1_000)}k`;
  if (value < 10_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return `${Math.round(value / 1_000_000)}M`;
}

export function formatQuotaPercent(value: number): string {
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${value.toFixed(1).replace(/\.0$/, "")}%`;
}

/** The compaction header: compactor name, compaction count, and VCC recalls when active. */
export function compactionHeaderText(
  input: {
    readonly compacting: boolean;
    readonly compactionCount: number;
    readonly stats: ThreadUsageStats | null;
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.compacting) return resolve(msg("Compacting…"));
  const compactor = input.stats?.compaction.compactor ?? null;
  const count = Math.max(input.stats?.compaction.count ?? 0, input.compactionCount);
  const parts: string[] = [];
  if (compactor !== null) {
    parts.push(compactor);
    if (count > 0) parts.push(`${count}×`);
  } else if (count > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {{count} compaction} other {{count} compactions}}", { count }),
      ),
    );
  }
  const recall = input.stats?.recall;
  if (recall && (compactor === VCC_COMPACTOR || recall.calls > 0)) {
    const label = resolve(
      msg("{count, plural, one {{count} recall} other {{count} recalls}}", { count: recall.calls }),
    );
    parts.push(
      recall.errors > 0
        ? resolve(msg("{label} ({errors} err)", { label, errors: recall.errors }))
        : label,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** "4 calls (0 errors)"; null when the thread neither uses VCC nor recalled. */
export function recallText(stats: ThreadUsageStats, resolve: MessageResolver = m): string | null {
  const { calls, errors } = stats.recall;
  if (stats.compaction.compactor !== VCC_COMPACTOR && calls === 0) return null;
  const count = resolve(
    msg("{count, plural, one {{count} call} other {{count} calls}}", { count: calls }),
  );
  if (calls > 0 || errors > 0) {
    const errorText = resolve(
      msg("{count, plural, one {{count} error} other {{count} errors}}", { count: errors }),
    );
    return resolve(msg("{count} ({errors})", { count, errors: errorText }));
  }
  return count;
}

export function bucketUsageText(bucket: ThreadUsageBucket, resolve: MessageResolver = m): string {
  if (bucket.costUsd <= 0 && totalRawTokens(bucket.totals) > 0) {
    return resolve(
      msg("{tokens} tok", { tokens: formatTokenCount(totalRawTokens(bucket.totals)) }),
    );
  }
  return resolve(
    msg("~{cost} eq. · {tokens} eff.", {
      cost: formatUsd(bucket.costUsd),
      tokens: formatTokenCount(bucket.effectiveTokens),
    }),
  );
}

export interface SawtoothPoint {
  readonly x: number;
  readonly yTotal: number;
  readonly yCached: number;
  readonly cachePercent: number | null;
  readonly freshTokens: number;
  readonly afterCompactionTokens: number | null;
  readonly cycleTurns: number | null;
  readonly turn: ThreadUsageTurn;
}

export interface SawtoothCycleSpan {
  readonly centerX: number;
  readonly width: number;
  readonly turns: number;
  readonly compacted: boolean;
  readonly endIndex: number;
}

export interface SawtoothFloorWarning {
  readonly floorTokens: number;
  readonly compactAtTokens: number;
  readonly sharePercent: number;
  readonly text: string;
}

export interface SawtoothGeometry {
  readonly width: number;
  readonly height: number;
  readonly plotTop: number;
  readonly plotBottom: number;
  readonly recallY: number;
  readonly points: readonly SawtoothPoint[];
  readonly totalLinePath: string;
  readonly cachedAreaPath: string;
  readonly freshAreaPath: string;
  readonly hasFreshBand: boolean;
  readonly threshold: { readonly y: number; readonly label: string } | null;
  readonly compactions: readonly {
    readonly x: number;
    readonly y: number;
    readonly index: number;
  }[];
  readonly recalls: readonly {
    readonly x: number;
    readonly y: number;
    readonly calls: number;
    readonly index: number;
  }[];
  readonly cycles: readonly SawtoothCycleSpan[];
  readonly avgTurnsPerCompaction: number | null;
  readonly floorWarning: SawtoothFloorWarning | null;
}

const SAWTOOTH_WIDTH = 336;
const SAWTOOTH_HEIGHT = 76;
const SAWTOOTH_PLOT_TOP = 10;
const SAWTOOTH_PLOT_BOTTOM = 60;
const SAWTOOTH_RECALL_Y = 69;
const SAWTOOTH_PAD_X = 4;
const HIGH_FLOOR_SHARE_THRESHOLD = 0.6;
const FRESH_DIP_MAX_CACHE_PCT = 85;
const FRESH_DIP_MIN_TOKENS = 1_000;

function roundCoord(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

/**
 * Projects turn-level context occupancy and cache hits into SVG coordinates for the sawtooth
 * sparkline. Returns null when fewer than two turns exist so the popover falls back to meters.
 */
export function buildSawtoothGeometry(
  input: {
    readonly turns: readonly ThreadUsageTurn[];
    readonly compactAtTokens: number | null;
    readonly currentContextTokens: number | null;
    readonly turnCount?: number | undefined;
  },
  resolve: MessageResolver = m,
): SawtoothGeometry | null {
  const { turns, compactAtTokens, currentContextTokens } = input;
  if (turns.length < 2) return null;

  let maxContext = Math.max(compactAtTokens ?? 0, currentContextTokens ?? 0);
  for (const turn of turns) {
    if (turn.contextTokens > maxContext) maxContext = turn.contextTokens;
  }
  const yMax = Math.max(maxContext, 1) * 1.08;
  const plotHeight = SAWTOOTH_PLOT_BOTTOM - SAWTOOTH_PLOT_TOP;
  const usableWidth = SAWTOOTH_WIDTH - SAWTOOTH_PAD_X * 2;
  const stepX = usableWidth / (turns.length - 1);
  const yFor = (tokens: number) => SAWTOOTH_PLOT_BOTTOM - (Math.max(0, tokens) / yMax) * plotHeight;

  let hasFreshBand = false;
  let prevCompactionIndex = 0;
  const points: SawtoothPoint[] = turns.map((turn, idx) => {
    const x = SAWTOOTH_PAD_X + idx * stepX;
    const yTotal = yFor(turn.contextTokens);
    // Intermediate steps that only report total context omit cache splits; treat them as base
    // context so the chart does not draw false uncached spikes.
    const clampedCached = turn.cacheReported
      ? Math.min(turn.cachedTokens, turn.contextTokens)
      : turn.contextTokens;
    const freshTokens = turn.cacheReported ? Math.max(0, turn.contextTokens - clampedCached) : 0;
    if (freshTokens > 0) hasFreshBand = true;
    const yCached = yFor(clampedCached);
    const cachePercent =
      turn.cacheReported && turn.contextTokens > 0
        ? Math.round((clampedCached / turn.contextTokens) * 100)
        : null;
    const nextTurn = turns[idx + 1];
    const afterCompactionTokens =
      turn.compactedAfter && nextTurn !== undefined ? nextTurn.contextTokens : null;
    const cycleTurns = turn.compactedAfter ? Math.max(1, turn.index - prevCompactionIndex) : null;
    if (turn.compactedAfter) prevCompactionIndex = turn.index;
    return {
      x,
      yTotal,
      yCached,
      cachePercent,
      freshTokens,
      afterCompactionTokens,
      cycleTurns,
      turn,
    };
  });

  const first = points[0]!;
  const last = points[points.length - 1]!;
  const totalLinePath = points
    .map(
      (point, idx) => `${idx === 0 ? "M" : "L"}${roundCoord(point.x)} ${roundCoord(point.yTotal)}`,
    )
    .join(" ");
  const cachedAreaPath = [
    `M${roundCoord(first.x)} ${SAWTOOTH_PLOT_BOTTOM}`,
    ...points.map((point) => `L${roundCoord(point.x)} ${roundCoord(point.yCached)}`),
    `L${roundCoord(last.x)} ${SAWTOOTH_PLOT_BOTTOM} Z`,
  ].join(" ");
  const freshAreaPath = hasFreshBand
    ? [
        ...points.map(
          (point, idx) =>
            `${idx === 0 ? "M" : "L"}${roundCoord(point.x)} ${roundCoord(point.yTotal)}`,
        ),
        ...points
          .toReversed()
          .map((point) => `L${roundCoord(point.x)} ${roundCoord(point.yCached)}`),
        "Z",
      ].join(" ")
    : "";

  const threshold =
    compactAtTokens !== null && compactAtTokens > 0
      ? { y: yFor(compactAtTokens), label: formatTokenCount(compactAtTokens) }
      : null;

  const compactionPoints = points.filter((point) => point.turn.compactedAfter);
  const compactions = compactionPoints.map((point) => ({
    x: point.x,
    y: point.yTotal,
    index: point.turn.index,
  }));

  const cycles: SawtoothCycleSpan[] = [];
  let avgTurnsPerCompaction: number | null = null;
  let floorWarning: SawtoothFloorWarning | null = null;
  if (compactionPoints.length > 0) {
    let startX = first.x;
    let prevIndex = 0;
    for (const peak of compactionPoints) {
      const spanTurns = Math.max(1, peak.turn.index - prevIndex);
      cycles.push({
        centerX: (startX + peak.x) / 2,
        width: peak.x - startX,
        turns: spanTurns,
        compacted: true,
        endIndex: peak.turn.index,
      });
      startX = peak.x;
      prevIndex = peak.turn.index;
    }
    const lastPeak = compactionPoints[compactionPoints.length - 1]!;
    avgTurnsPerCompaction = Math.max(1, Math.round(lastPeak.turn.index / compactionPoints.length));
    const totalTurns = Math.max(input.turnCount ?? last.turn.index, last.turn.index);
    if (totalTurns > prevIndex) {
      cycles.push({
        centerX: (startX + last.x) / 2,
        width: last.x - startX,
        turns: totalTurns - prevIndex,
        compacted: false,
        endIndex: totalTurns,
      });
    }
    if (
      compactAtTokens !== null &&
      compactAtTokens > 0 &&
      lastPeak.afterCompactionTokens !== null &&
      lastPeak.afterCompactionTokens / compactAtTokens >= HIGH_FLOOR_SHARE_THRESHOLD
    ) {
      const sharePercent = Math.round((lastPeak.afterCompactionTokens / compactAtTokens) * 100);
      floorWarning = {
        floorTokens: lastPeak.afterCompactionTokens,
        compactAtTokens,
        sharePercent,
        text: resolve(
          msg("High floor after compact: {floor} ({share}% of {limit})", {
            floor: formatTokenCount(lastPeak.afterCompactionTokens),
            share: sharePercent,
            limit: formatTokenCount(compactAtTokens),
          }),
        ),
      };
    }
  }

  const recalls = points
    .filter((point) => point.turn.recallCalls > 0)
    .map((point) => ({
      x: point.x,
      y: SAWTOOTH_RECALL_Y,
      calls: point.turn.recallCalls,
      index: point.turn.index,
    }));

  return {
    width: SAWTOOTH_WIDTH,
    height: SAWTOOTH_HEIGHT,
    plotTop: SAWTOOTH_PLOT_TOP,
    plotBottom: SAWTOOTH_PLOT_BOTTOM,
    recallY: SAWTOOTH_RECALL_Y,
    points,
    totalLinePath,
    cachedAreaPath,
    freshAreaPath,
    hasFreshBand,
    threshold,
    compactions,
    recalls,
    cycles,
    avgTurnsPerCompaction,
    floorWarning,
  };
}

export type SawtoothHoverBadgeTone = "warning" | "fresh" | "muted";

export interface SawtoothHoverReadout {
  readonly stepLabel: string;
  readonly contextText: string;
  readonly cacheText: string | null;
  readonly badge: { readonly text: string; readonly tone: SawtoothHoverBadgeTone } | null;
}

export function sawtoothHoverReadout(
  point: SawtoothPoint,
  resolve: MessageResolver = m,
): SawtoothHoverReadout {
  const { turn, cachePercent, freshTokens, afterCompactionTokens, cycleTurns } = point;
  if (turn.compactedAfter) {
    const hasDrop = afterCompactionTokens !== null && afterCompactionTokens < turn.contextTokens;
    const dropPct = hasDrop
      ? Math.round(((turn.contextTokens - afterCompactionTokens) / turn.contextTokens) * 100)
      : null;
    const badges: string[] = [];
    if (!hasDrop) badges.push(resolve(msg("compacted", { $context: "context compaction status" })));
    if (cycleTurns !== null) {
      badges.push(
        resolve(
          msg("{count, plural, one {{count} turn} other {{count} turns}}", { count: cycleTurns }),
        ),
      );
    }
    if (turn.recallCalls > 0) {
      badges.push(
        resolve(
          msg("{count, plural, one {{count} recall} other {{count} recalls}}", {
            count: turn.recallCalls,
          }),
        ),
      );
    }
    return {
      stepLabel: `#${turn.index}`,
      contextText: hasDrop
        ? `${formatTokenCount(turn.contextTokens)} → ${formatTokenCount(afterCompactionTokens)} (-${dropPct}%)`
        : formatTokenCount(turn.contextTokens),
      cacheText: hasDrop
        ? null
        : cachePercent !== null
          ? resolve(msg("{percent}% cache", { percent: cachePercent }))
          : null,
      badge: badges.length > 0 ? { text: badges.join(" · "), tone: "warning" } : null,
    };
  }

  const isFreshDip =
    cachePercent !== null &&
    cachePercent < FRESH_DIP_MAX_CACHE_PCT &&
    freshTokens >= FRESH_DIP_MIN_TOKENS;
  const freshLabel = isFreshDip
    ? resolve(msg("+{tokens} fresh", { tokens: formatTokenCount(freshTokens) }))
    : null;

  let badge: SawtoothHoverReadout["badge"] = null;
  if (turn.recallCalls > 0) {
    const parts = [
      resolve(
        msg("{count, plural, one {{count} recall} other {{count} recalls}}", {
          count: turn.recallCalls,
        }),
      ),
    ];
    if (freshLabel !== null) parts.push(freshLabel);
    badge = { text: parts.join(" · "), tone: "warning" };
  } else if (freshLabel !== null) {
    badge = { text: freshLabel, tone: "fresh" };
  } else if (turn.outputTokens > 0) {
    badge = {
      text: resolve(msg("{tokens} out", { tokens: formatTokenCount(turn.outputTokens) })),
      tone: "muted",
    };
  }

  return {
    stepLabel: `#${turn.index}`,
    contextText: formatTokenCount(turn.contextTokens),
    cacheText:
      cachePercent !== null ? resolve(msg("{percent}% cache", { percent: cachePercent })) : null,
    badge,
  };
}

export type ShareTone = "cached" | "fresh" | "output" | "helpers";

export interface UsageShareSegment {
  readonly id: ShareTone;
  readonly label: string;
  readonly shortValue: string;
  readonly hoverPrimary: string;
  readonly hoverSecondary: string;
  readonly share: number;
}

export type UsageShareModel =
  | { readonly kind: "empty" }
  | {
      readonly kind: "priced" | "unpriced";
      readonly title: string;
      readonly totalPrimary: string;
      readonly totalSecondary: string;
      readonly segments: readonly UsageShareSegment[];
    };

/** Builds the stacked spend bar when priced, or a raw-token breakdown when unpriced. */
export function usageShareModel(
  stats: ThreadUsageStats,
  resolve: MessageResolver = m,
): UsageShareModel {
  const { thread, helpers, helperCount } = stats;
  if (thread.records === 0 && helpers.records === 0) return { kind: "empty" };

  const hasHelpers = helperCount > 0 && helpers.records > 0;
  const totalCost = thread.costUsd + (hasHelpers ? helpers.costUsd : 0);
  if (totalCost > 0) {
    const totalEffective = thread.effectiveTokens + (hasHelpers ? helpers.effectiveTokens : 0);
    const cachedCost = Math.min(thread.costUsd, Math.max(0, thread.cachedCostUsd));
    const freshCost = Math.max(0, thread.costUsd - cachedCost);
    const cachedEffective = Math.min(
      thread.effectiveTokens,
      Math.max(0, thread.cachedEffectiveTokens),
    );
    const freshEffective = Math.max(0, thread.effectiveTokens - cachedEffective);
    const segments: UsageShareSegment[] = [];
    if (cachedCost > 0) {
      segments.push({
        id: "cached",
        label: resolve(msg("Cached", { $context: "prompt cache read tokens" })),
        shortValue: formatUsd(cachedCost),
        hoverPrimary: `~${formatUsd(cachedCost)}`,
        hoverSecondary: resolve(
          msg("eq. · {tokens} eff.", { tokens: formatTokenCount(cachedEffective) }),
        ),
        share: cachedCost / totalCost,
      });
    }
    if (freshCost > 0) {
      segments.push({
        id: "fresh",
        label: resolve(msg("Fresh/out", { $context: "uncached input and output tokens" })),
        shortValue: formatUsd(freshCost),
        hoverPrimary: `~${formatUsd(freshCost)}`,
        hoverSecondary: resolve(
          msg("eq. · {tokens} eff.", { tokens: formatTokenCount(freshEffective) }),
        ),
        share: freshCost / totalCost,
      });
    }
    if (hasHelpers && helpers.costUsd > 0) {
      const helperCache = cacheHitFraction(helpers.totals);
      const effTokens = formatTokenCount(helpers.effectiveTokens);
      segments.push({
        id: "helpers",
        label: resolve(
          msg("{count, plural, one {{count} helper} other {{count} helpers}}", {
            count: helperCount,
          }),
        ),
        shortValue: formatUsd(helpers.costUsd),
        hoverPrimary: `+${formatUsd(helpers.costUsd)}`,
        hoverSecondary:
          helperCache === null
            ? resolve(msg("eq. · {tokens} eff.", { tokens: effTokens }))
            : resolve(
                msg("eq. · {tokens} eff. · {percent}% cache", {
                  tokens: effTokens,
                  percent: Math.round(helperCache * 100),
                }),
              ),
        share: helpers.costUsd / totalCost,
      });
    }
    return {
      kind: "priced",
      title: resolve(msg("Effective spend")),
      totalPrimary: `~${formatUsd(totalCost)}`,
      totalSecondary: resolve(
        msg("eq. · {tokens} eff.", { tokens: formatTokenCount(totalEffective) }),
      ),
      segments,
    };
  }

  const threadTokens = totalRawTokens(thread.totals);
  const helpersTokens = hasHelpers ? totalRawTokens(helpers.totals) : 0;
  const totalTokens = threadTokens + helpersTokens;
  if (totalTokens <= 0) return { kind: "empty" };

  const cachedTokens = thread.totals.cachedInputTokens;
  const freshTokens = thread.totals.uncachedInputTokens + thread.totals.cacheCreationTokens;
  // reasoningTokens is already included in outputTokens.
  const outputTokens = thread.totals.outputTokens;
  const segments: UsageShareSegment[] = [];
  const pct = (value: number) => Math.round((value / totalTokens) * 100);

  if (cachedTokens > 0) {
    segments.push({
      id: "cached",
      label: resolve(msg("Cached", { $context: "prompt cache read tokens" })),
      shortValue: formatTokenCount(cachedTokens),
      hoverPrimary: formatTokenCount(cachedTokens),
      hoverSecondary: resolve(msg("cache read · {percent}%", { percent: pct(cachedTokens) })),
      share: cachedTokens / totalTokens,
    });
  }
  if (freshTokens > 0) {
    segments.push({
      id: "fresh",
      label: resolve(msg("Fresh", { $context: "uncached input tokens" })),
      shortValue: formatTokenCount(freshTokens),
      hoverPrimary: formatTokenCount(freshTokens),
      hoverSecondary: resolve(msg("fresh input · {percent}%", { percent: pct(freshTokens) })),
      share: freshTokens / totalTokens,
    });
  }
  if (outputTokens > 0) {
    segments.push({
      id: "output",
      label: resolve(msg("Output", { $context: "model output tokens" })),
      shortValue: formatTokenCount(outputTokens),
      hoverPrimary: formatTokenCount(outputTokens),
      hoverSecondary: resolve(msg("output · {percent}%", { percent: pct(outputTokens) })),
      share: outputTokens / totalTokens,
    });
  }
  if (helpersTokens > 0) {
    const helperCache = cacheHitFraction(helpers.totals);
    const sharePct = pct(helpersTokens);
    segments.push({
      id: "helpers",
      label: resolve(
        msg("{count, plural, one {{count} helper} other {{count} helpers}}", {
          count: helperCount,
        }),
      ),
      shortValue: formatTokenCount(helpersTokens),
      hoverPrimary: `+${formatTokenCount(helpersTokens)}`,
      hoverSecondary:
        helperCache === null
          ? `${sharePct}%`
          : resolve(
              msg("{share}% · {cache}% cache", {
                share: sharePct,
                cache: Math.round(helperCache * 100),
              }),
            ),
      share: helpersTokens / totalTokens,
    });
  }

  return {
    kind: "unpriced",
    title: resolve(msg("Thread usage")),
    totalPrimary: formatTokenCount(totalTokens),
    totalSecondary: resolve(msg("tokens · unpriced")),
    segments,
  };
}

/** The effective-usage tooltip: combined total when helpers exist, then the raw tokens. */
export function usageBreakdownLines(
  stats: ThreadUsageStats,
  resolve: MessageResolver = m,
): string[] {
  const lines: string[] = [];
  const hasHelpers = stats.helperCount > 0 && stats.helpers.records > 0;
  const totalCost = stats.thread.costUsd + (hasHelpers ? stats.helpers.costUsd : 0);
  if (hasHelpers) {
    if (totalCost > 0) {
      lines.push(
        resolve(
          msg("Total with helpers: ~{cost} eq. · {tokens} eff.", {
            cost: formatUsd(totalCost),
            tokens: formatTokenCount(stats.thread.effectiveTokens + stats.helpers.effectiveTokens),
          }),
        ),
      );
    } else {
      lines.push(
        resolve(
          msg("Total with helpers: {tokens} tokens", {
            tokens: formatTokenCount(
              totalRawTokens(stats.thread.totals) + totalRawTokens(stats.helpers.totals),
            ),
          }),
        ),
      );
    }
  }
  const totals = stats.thread.totals;
  lines.push(
    resolve(
      msg("Uncached input {tokens}", { tokens: formatTokenCount(totals.uncachedInputTokens) }),
    ),
    resolve(msg("Cache read {tokens}", { tokens: formatTokenCount(totals.cachedInputTokens) })),
    resolve(msg("Cache write {tokens}", { tokens: formatTokenCount(totals.cacheCreationTokens) })),
    totals.reasoningTokens > 0
      ? resolve(
          msg("Output {output} ({reasoning} reasoning)", {
            output: formatTokenCount(totals.outputTokens),
            reasoning: formatTokenCount(totals.reasoningTokens),
          }),
        )
      : resolve(msg("Output {tokens}", { tokens: formatTokenCount(totals.outputTokens) })),
  );
  if (stats.thread.unpricedRecords > 0) {
    lines.push(
      resolve(
        msg(
          "{count, plural, one {{count} turn without a known price} other {{count} turns without a known price}}",
          { count: stats.thread.unpricedRecords },
        ),
      ),
    );
  }
  return lines;
}

export interface QuotaBarRow {
  readonly label: string;
  readonly totalText: string;
  readonly usedText: string;
  readonly splitText: string | null;
  readonly hint: string;
  readonly usedWidthPct: number;
  readonly threadLeftPct: number;
  readonly threadWidthPct: number;
  readonly helpersLeftPct: number;
  readonly helpersWidthPct: number;
}

function quotaHint(estimate: ThreadUsageQuotaEstimate, resolve: MessageResolver): string {
  const base = resolve(
    msg(
      "Estimated from this thread's share of {account}'s usage since its weekly quota last reset × the {used} of it used so far.",
      {
        account: estimate.label,
        used: formatQuotaPercent(estimate.windowUsedPercent),
      },
    ),
  );
  if (estimate.helpersPercent > 0) {
    const split = resolve(
      msg("~{thread} thread + ~{helpers} helpers.", {
        thread: formatQuotaPercent(estimate.threadPercent),
        helpers: formatQuotaPercent(estimate.helpersPercent),
      }),
    );
    return `${base} ${split}`;
  }
  return base;
}

/** Nested bullet bars placing this thread's (and its helpers') slice inside the weekly total. */
export function quotaBars(
  quotas: readonly ThreadUsageQuotaEstimate[],
  resolve: MessageResolver = m,
): readonly QuotaBarRow[] {
  return quotas
    .filter((estimate) => estimate.threadPercent + estimate.helpersPercent > 0)
    .toSorted((a, b) => b.threadPercent + b.helpersPercent - (a.threadPercent + a.helpersPercent))
    .slice(0, QUOTA_ROWS_MAX)
    .map((estimate) => {
      const used = clamp(estimate.windowUsedPercent, 0, 100);
      const rawThread = Math.max(0, estimate.threadPercent);
      const rawHelpers = Math.max(0, estimate.helpersPercent);
      let threadWidthPct =
        used > 0 && rawThread > 0 ? Math.min(used, Math.max(rawThread, MIN_QUOTA_SLIVER_PCT)) : 0;
      let helpersWidthPct =
        used > 0 && rawHelpers > 0 ? Math.min(used, Math.max(rawHelpers, MIN_QUOTA_SLIVER_PCT)) : 0;
      const sliceSum = threadWidthPct + helpersWidthPct;
      if (sliceSum > used && sliceSum > 0) {
        const scale = used / sliceSum;
        threadWidthPct *= scale;
        helpersWidthPct *= scale;
      }
      const helpersLeftPct = Math.max(0, used - helpersWidthPct);
      const threadLeftPct = Math.max(0, helpersLeftPct - threadWidthPct);
      return {
        label: estimate.label,
        totalText: `~${formatQuotaPercent(rawThread + rawHelpers)}`,
        usedText: resolve(
          msg("of {used} used", { used: formatQuotaPercent(estimate.windowUsedPercent) }),
        ),
        splitText:
          rawHelpers > 0
            ? resolve(
                msg("~{thread} thread + ~{helpers} helpers", {
                  thread: formatQuotaPercent(rawThread),
                  helpers: formatQuotaPercent(rawHelpers),
                }),
              )
            : null,
        hint: quotaHint(estimate, resolve),
        usedWidthPct: used,
        threadLeftPct,
        threadWidthPct,
        helpersLeftPct,
        helpersWidthPct,
      };
    });
}
