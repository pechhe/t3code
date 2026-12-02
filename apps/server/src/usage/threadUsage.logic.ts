import type {
  ServerProviderUsageWindow,
  ThreadUsageBucket,
  ThreadUsageQuotaEstimate,
  ThreadUsageTurn,
  UsageBucket,
  UsageProviderKind,
  UsageSource,
  UsageTokenTotals,
} from "@t3tools/contracts";
import {
  EMPTY_TOTALS,
  tokenCount,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { piUsageFormat } from "@t3tools/provider-pi/server/usage";
import * as DateTime from "effect/DateTime";

import { lookupRate, priceUsage, type RateTable } from "./usagePricing.ts";

const VCC_RECALL_TOOL = "vcc_hybrid_recall";
const VCC_COMPACTOR = "vcc-hybrid";

export interface TranscriptScan {
  readonly records: readonly UsageRecord[];
  readonly turns: readonly ThreadUsageTurn[];
  readonly compactions: number;
  readonly compactor: string | null;
  readonly recallCalls: number;
  readonly recallErrors: number;
}

interface MutableTurn {
  index: number;
  contextTokens: number;
  cachedTokens: number;
  cacheReported: boolean;
  compactedAfter: boolean;
  recallCalls: number;
  outputTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One pass over a Pi session: usage records, context timeline, compactions and VCC recalls. */
export function scanPiSession(lines: Iterable<string>): TranscriptScan {
  const state = piUsageFormat.state?.initial() ?? { sessionId: "" };
  const records: UsageRecord[] = [];
  const turns: MutableTurn[] = [];
  let compactions = 0;
  let compactor: string | null = null;
  let recallCalls = 0;
  let recallErrors = 0;
  for (const line of lines) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    for (const record of piUsageFormat.parseProjected(parsed, state)) records.push(record);
    if (!isRecord(parsed)) continue;
    if (parsed["type"] === "compaction") {
      compactions += 1;
      const lastTurn = turns.at(-1);
      if (lastTurn !== undefined) lastTurn.compactedAfter = true;
      const details = parsed["details"];
      const named = isRecord(details) ? details["compactor"] : undefined;
      if (typeof named === "string" && named.trim().length > 0) compactor = named.trim();
      else if (typeof parsed["summary"] === "string" && parsed["summary"].includes(VCC_RECALL_TOOL))
        compactor = VCC_COMPACTOR;
      continue;
    }
    const message = parsed["type"] === "message" ? parsed["message"] : undefined;
    if (!isRecord(message)) continue;
    if (message["role"] === "assistant") {
      let stepRecalls = 0;
      if (Array.isArray(message["content"])) {
        for (const block of message["content"]) {
          if (isRecord(block) && block["type"] === "toolCall" && block["name"] === VCC_RECALL_TOOL)
            stepRecalls += 1;
        }
      }
      recallCalls += stepRecalls;
      const usage = isRecord(message["usage"]) ? message["usage"] : null;
      const input = usage ? tokenCount(usage["input"]) : 0;
      const cacheRead = usage ? tokenCount(usage["cacheRead"]) : 0;
      const cacheWrite = usage ? tokenCount(usage["cacheWrite"]) : 0;
      const output = usage ? tokenCount(usage["output"]) : 0;
      const reportedTotal = usage ? tokenCount(usage["totalTokens"]) : 0;
      const promptInput = input + cacheRead + cacheWrite;
      // Antigravity bridge intermediate toolUse ticks report live occupancy in totalTokens while
      // leaving input/cacheRead at 0 until the turn's final stop message.
      const contextTokens = reportedTotal > 0 ? reportedTotal : promptInput + output;
      if (contextTokens > 0) {
        const cacheReported =
          promptInput > 0 && (cacheRead > 0 || reportedTotal <= promptInput + output);
        // Aggregated stop turns (e.g. Antigravity) sum input/cacheRead across tool steps while
        // totalTokens holds final occupancy, so scale cachedTokens by the turn's cache ratio.
        const cachedTokens = !cacheReported
          ? 0
          : promptInput > contextTokens && promptInput > 0
            ? Math.round(contextTokens * (cacheRead / promptInput))
            : Math.min(contextTokens, cacheRead);
        turns.push({
          index: turns.length + 1,
          contextTokens,
          cachedTokens,
          cacheReported,
          compactedAfter: false,
          recallCalls: stepRecalls,
          outputTokens: output,
        });
      } else if (stepRecalls > 0) {
        const lastTurn = turns.at(-1);
        if (lastTurn !== undefined) lastTurn.recallCalls += stepRecalls;
      }
    } else if (
      message["role"] === "toolResult" &&
      message["toolName"] === VCC_RECALL_TOOL &&
      message["isError"] === true
    ) {
      recallErrors += 1;
    }
  }
  return { records, turns, compactions, compactor, recallCalls, recallErrors };
}

/** Usage records and turn timeline for any transcript format the usage page already reads. */
export function scanTranscript(
  lines: Iterable<string>,
  format: TranscriptUsageFormat<unknown>,
): TranscriptScan {
  const state = format.state?.initial();
  const records: UsageRecord[] = [];
  for (const line of lines) {
    if (line.length === 0 || !format.usageMarkers.some((marker) => line.includes(marker))) continue;
    for (const record of format.parseLine(line, state)) records.push(record);
  }
  const turns: ThreadUsageTurn[] = [];
  for (const record of records) {
    const promptInput =
      record.totals.uncachedInputTokens +
      record.totals.cachedInputTokens +
      record.totals.cacheCreationTokens;
    const contextTokens = promptInput + record.totals.outputTokens;
    if (contextTokens <= 0) continue;
    turns.push({
      index: turns.length + 1,
      contextTokens,
      cachedTokens: Math.min(contextTokens, record.totals.cachedInputTokens),
      cacheReported: promptInput > 0,
      compactedAfter: false,
      recallCalls: 0,
      outputTokens: record.totals.outputTokens,
    });
  }
  return { records, turns, compactions: 0, compactor: null, recallCalls: 0, recallErrors: 0 };
}

const MAX_TIMELINE_TURNS = 120;

/** Caps a long thread's timeline while keeping endpoints, compaction peaks/troughs and recalls. */
export function downsampleTurns(
  turns: readonly ThreadUsageTurn[],
  maxPoints = MAX_TIMELINE_TURNS,
): ThreadUsageTurn[] {
  if (turns.length <= maxPoints) return [...turns];
  if (maxPoints <= 2) {
    const first = turns[0];
    const last = turns.at(-1);
    return first === undefined ? [] : last && last !== first ? [first, last] : [first];
  }
  const pinned = new Set<number>([0, turns.length - 1]);
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.compactedAfter) {
      pinned.add(i);
      if (i + 1 < turns.length) pinned.add(i + 1);
    }
    if (turn.recallCalls > 0) pinned.add(i);
  }
  if (pinned.size >= maxPoints) {
    const sorted = [...pinned].toSorted((a, b) => a - b);
    const chosen: ThreadUsageTurn[] = [];
    for (let slot = 0; slot < maxPoints; slot += 1) {
      const idx = sorted[Math.round((slot * (sorted.length - 1)) / (maxPoints - 1))]!;
      chosen.push(turns[idx]!);
    }
    return chosen;
  }
  const remaining = maxPoints - pinned.size;
  const unpinned: number[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    if (!pinned.has(i)) unpinned.push(i);
  }
  for (let slot = 0; slot < remaining; slot += 1) {
    const pick =
      remaining === 1
        ? Math.floor(unpinned.length / 2)
        : Math.round((slot * (unpinned.length - 1)) / (remaining - 1));
    const idx = unpinned[pick];
    if (idx !== undefined) pinned.add(idx);
  }
  return [...pinned].toSorted((a, b) => a - b).map((idx) => turns[idx]!);
}

export interface PricedThreadRecord {
  readonly record: UsageRecord;
  readonly costUsd: number;
  readonly cachedCostUsd: number;
  readonly effectiveTokens: number;
  readonly cachedEffectiveTokens: number;
  readonly unpriced: boolean;
}

export interface RateTables {
  readonly rates: RateTable;
  readonly overrides: RateTable;
  readonly aliases?: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
}

/** Matches UsageAggregator.#mapModel: aliases replace model and clear provider rateModel unless unpriced. */
function applyModelAlias(tables: RateTables, record: UsageRecord): UsageRecord {
  const model = tables.aliases?.get(record.model);
  if (model === undefined) return record;
  const { rateModel: _rateModel, ...rest } = record;
  const rateModel =
    lookupRate(tables.rates, model) === null
      ? tables.rateModel?.(record.provider, model)
      : undefined;
  return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
}

function inputRate(tables: RateTables, record: UsageRecord): number {
  const rate =
    tables.overrides.get(record.model.trim()) ??
    (record.rateModel === undefined ? null : lookupRate(tables.rates, record.rateModel)) ??
    lookupRate(tables.rates, record.model);
  return rate?.inputCostPerToken ?? 0;
}

/** Uncached-input tokens that weigh the same, split into cached read vs fresh/output. */
function unpricedEffectiveSplit(totals: UsageTokenTotals): {
  readonly cached: number;
  readonly fresh: number;
} {
  return {
    cached: 0.1 * totals.cachedInputTokens,
    fresh: totals.uncachedInputTokens + 1.25 * totals.cacheCreationTokens + 5 * totals.outputTokens,
  };
}

export function priceThreadRecord(tables: RateTables, rawRecord: UsageRecord): PricedThreadRecord {
  const aliased = applyModelAlias(tables, rawRecord);
  const priced = priceUsage(tables.rates, aliased, tables.overrides);
  const perToken = inputRate(tables, aliased);
  const split = unpricedEffectiveSplit(rawRecord.totals);
  const splitTotal = split.cached + split.fresh;
  const rawCachedCost =
    priced.categoryCostUsd !== null
      ? priced.categoryCostUsd.cacheRead
      : priced.costUsd > 0 && splitTotal > 0
        ? priced.costUsd * (split.cached / splitTotal)
        : 0;
  const cachedCostUsd = Math.min(priced.costUsd, Math.max(0, rawCachedCost));
  const effectiveTokens =
    priced.costUsd > 0 && perToken > 0 ? priced.costUsd / perToken : splitTotal;
  const rawCachedEffective =
    priced.costUsd > 0 && perToken > 0 ? cachedCostUsd / perToken : split.cached;
  const cachedEffectiveTokens = Math.min(effectiveTokens, Math.max(0, rawCachedEffective));
  return {
    // Keep the unaliased record so quota family matching follows the real model, not pricing aliases.
    record: rawRecord,
    costUsd: priced.costUsd,
    cachedCostUsd,
    effectiveTokens,
    cachedEffectiveTokens,
    unpriced: priced.costSource === "unpriced",
  };
}

export function sumBucket(records: readonly PricedThreadRecord[]): ThreadUsageBucket {
  const totals = { ...EMPTY_TOTALS };
  let costUsd = 0;
  let cachedCostUsd = 0;
  let effectiveTokens = 0;
  let cachedEffectiveTokens = 0;
  let unpricedRecords = 0;
  for (const priced of records) {
    const source = priced.record.totals;
    totals.uncachedInputTokens += source.uncachedInputTokens;
    totals.cachedInputTokens += source.cachedInputTokens;
    totals.cacheCreationTokens += source.cacheCreationTokens;
    totals.outputTokens += source.outputTokens;
    totals.reasoningTokens += source.reasoningTokens;
    costUsd += priced.costUsd;
    cachedCostUsd += priced.cachedCostUsd;
    effectiveTokens += priced.effectiveTokens;
    cachedEffectiveTokens += priced.cachedEffectiveTokens;
    if (priced.unpriced) unpricedRecords += 1;
  }
  const roundedEffective = Math.round(effectiveTokens);
  return {
    totals,
    costUsd,
    cachedCostUsd: Math.min(costUsd, cachedCostUsd),
    effectiveTokens: roundedEffective,
    cachedEffectiveTokens: Math.min(roundedEffective, Math.round(cachedEffectiveTokens)),
    records: records.length,
    unpricedRecords,
  };
}

/** Keeps the first record of each dedupe key, so a helper never re-counts its parent's lines. */
export function dedupeRecords<T extends { readonly record: UsageRecord }>(
  groups: ReadonlyArray<ReadonlyArray<T>>,
): T[][] {
  const seen = new Set<string>();
  return groups.map((group) =>
    group.filter(({ record }) => {
      if (record.dedupeKey === null) return true;
      if (seen.has(record.dedupeKey)) return false;
      seen.add(record.dedupeKey);
      return true;
    }),
  );
}

export type AntigravityWindowFamily =
  | "gemini-argon"
  | "gemini-carbon"
  | "gemini"
  | "3p"
  | "claude"
  | "gpt";

/** A live weekly allowance, scoped to one provider instance and, for Pi, one account in it. */
export interface WeeklyQuotaWindow {
  readonly instanceId: string;
  /** Canonical owning instance id when former instance ids expand into sibling entries. */
  readonly ownerInstanceId?: string;
  readonly provider: UsageProviderKind;
  /** Null when the window covers every record of the instance. */
  readonly accountKey: string | null;
  /** Credential identity for proving two instances sharing a source root belong to the same account. */
  readonly credentialFingerprint?: string;
  /** Resolved transcript directory paths belonging to this provider instance. */
  readonly sourcePaths?: ReadonlySet<string>;
  /** Additional providers sharing the same account allowance (e.g. native Antigravity + Pi bridge). */
  readonly extraBucketProviders?: readonly UsageProviderKind[];
  /** Resolved transcript directory paths belonging to the extra providers. */
  readonly extraSourcePaths?: ReadonlySet<string>;
  /** When set, only models belonging to this Antigravity weekly bucket family count toward it. */
  readonly antigravityFamily?: AntigravityWindowFamily;
  /** Sibling Antigravity families on the same account, so argon/carbon models split off when metered separately. */
  readonly siblingAntigravityFamilies?: ReadonlySet<AntigravityWindowFamily>;
  readonly label: string;
  readonly usedPercent: number;
  /** Start of the live weekly window: only records and spend since then count against it. */
  readonly sinceMs: number;
}

export interface SessionRecords {
  readonly instanceId: string;
  readonly role: "thread" | "helper";
  readonly records: readonly PricedThreadRecord[];
}

interface QuotaTally {
  readonly window: WeeklyQuotaWindow;
  threadCost: number;
  helpersCost: number;
  threadTokens: number;
  helpersTokens: number;
}

function recordTokens(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function antigravityWindowFamily(windowId: string): AntigravityWindowFamily | null {
  if (windowId.startsWith("gemini-argon-")) return "gemini-argon";
  if (windowId.startsWith("gemini-carbon-")) return "gemini-carbon";
  if (windowId.startsWith("gemini-")) return "gemini";
  if (windowId.startsWith("3p-")) return "3p";
  if (windowId.startsWith("claude-")) return "claude";
  if (windowId.startsWith("gpt-")) return "gpt";
  return null;
}

export function antigravityFamilyLabel(family: AntigravityWindowFamily): string {
  switch (family) {
    case "gemini-argon":
      return "Gemini Argon";
    case "gemini-carbon":
      return "Gemini Carbon";
    case "gemini":
      return "Gemini";
    case "3p":
      return "Claude & GPT";
    case "claude":
      return "Claude";
    case "gpt":
      return "GPT";
  }
}

function matchesAntigravityModel(
  model: string,
  family: AntigravityWindowFamily,
  siblingFamilies: ReadonlySet<AntigravityWindowFamily>,
): boolean {
  const bare = model
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "");
  if (!bare.startsWith("gemini")) {
    if (bare.startsWith("claude") && siblingFamilies.has("claude")) return family === "claude";
    if (bare.startsWith("gpt") && siblingFamilies.has("gpt")) return family === "gpt";
    return family === "3p";
  }
  if (bare.includes("argon") && siblingFamilies.has("gemini-argon")) {
    return family === "gemini-argon";
  }
  if (bare.includes("carbon") && siblingFamilies.has("gemini-carbon")) {
    return family === "gemini-carbon";
  }
  return family === "gemini";
}

function matchesWindowModel(window: WeeklyQuotaWindow, model: string): boolean {
  if (window.antigravityFamily === undefined) return true;
  const siblings =
    window.siblingAntigravityFamilies ??
    new Set<AntigravityWindowFamily>([window.antigravityFamily]);
  return matchesAntigravityModel(model, window.antigravityFamily, siblings);
}

function matchRecordToWindow(
  instanceId: string,
  record: UsageRecord,
  windows: readonly WeeklyQuotaWindow[],
): WeeklyQuotaWindow | undefined {
  const byAccount = windows.find(
    (candidate) =>
      candidate.instanceId === instanceId &&
      candidate.accountKey !== null &&
      candidate.accountKey === record.accountKey &&
      matchesWindowModel(candidate, record.model),
  );
  if (byAccount !== undefined) return byAccount;
  return windows.find(
    (candidate) =>
      candidate.instanceId === instanceId &&
      candidate.accountKey === null &&
      matchesWindowModel(candidate, record.model),
  );
}

function windowKey(window: WeeklyQuotaWindow): string {
  return `${window.instanceId}\0${window.accountKey ?? ""}\0${window.antigravityFamily ?? ""}`;
}

function normalizeDirPath(dir: string): string {
  const normalized = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.length === 0 && dir.length > 0 ? "/" : normalized;
}

function isSameOrNestedDir(child: string, parent: string): boolean {
  const c = normalizeDirPath(child);
  const p = normalizeDirPath(parent);
  if (c === p) return true;
  if (p === "/") return c.startsWith("/");
  return c.startsWith(`${p}/`);
}

function isAbsoluteSourcePath(dir: string): boolean {
  return dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith("\\\\");
}

function sourcePathSetHas(paths: ReadonlySet<string>, candidate: string): boolean {
  if (paths.has(candidate)) return true;
  const normalized = normalizeDirPath(candidate);
  for (const dir of paths) {
    if (normalizeDirPath(dir) === normalized) return true;
  }
  return false;
}

/** True when either set is unknown or any directory equals or nests another. */
export function sourcePathsOverlap(
  left: ReadonlySet<string> | undefined,
  right: ReadonlySet<string> | undefined,
): boolean {
  if (left === undefined || right === undefined) return true;
  for (const a of left) {
    for (const b of right) {
      if (isSameOrNestedDir(a, b) || isSameOrNestedDir(b, a)) return true;
    }
  }
  return false;
}

function isRelevantSource(window: WeeklyQuotaWindow, source: UsageSource): boolean {
  const { provider, resolvedHomePath } = source.fingerprint;
  const matchesPath = (paths: ReadonlySet<string> | undefined) =>
    paths === undefined ||
    sourcePathsOverlap(paths, new Set([resolvedHomePath])) ||
    (source.refreshing === true && !isAbsoluteSourcePath(resolvedHomePath));
  if (provider === window.provider && matchesPath(window.sourcePaths)) return true;
  if (
    window.extraBucketProviders !== undefined &&
    window.extraBucketProviders.includes(provider) &&
    matchesPath(window.extraSourcePaths)
  ) {
    return true;
  }
  return false;
}

/** True when any source contributing to this quota window is still refreshing or incomplete. */
export function hasIncompleteRelevantSource(
  window: WeeklyQuotaWindow,
  sources: readonly UsageSource[],
): boolean {
  return sources.some(
    (source) =>
      isRelevantSource(window, source) &&
      (source.refreshing === true || (source.status !== "ok" && source.status !== "missing")),
  );
}

function isAmbiguousQuotaWindow(
  window: WeeklyQuotaWindow,
  allWindows: readonly WeeklyQuotaWindow[],
): boolean {
  const owner = window.ownerInstanceId ?? window.instanceId;
  for (const other of allWindows) {
    if ((other.ownerInstanceId ?? other.instanceId) === owner) continue;
    if (other.provider !== window.provider) continue;
    if (
      window.accountKey !== null &&
      other.accountKey !== null &&
      window.accountKey !== other.accountKey
    ) {
      continue;
    }
    if (
      window.antigravityFamily !== undefined &&
      other.antigravityFamily !== undefined &&
      window.antigravityFamily !== other.antigravityFamily
    ) {
      continue;
    }
    if (!sourcePathsOverlap(window.sourcePaths, other.sourcePaths)) continue;
    if (
      window.credentialFingerprint !== undefined &&
      window.credentialFingerprint.length > 0 &&
      window.credentialFingerprint === other.credentialFingerprint
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Returns only the live weekly windows that at least one in-window thread or helper record matches. */
export function matchingQuotaWindows(
  sessions: readonly SessionRecords[],
  windows: readonly WeeklyQuotaWindow[],
): WeeklyQuotaWindow[] {
  const matched = new Map<string, WeeklyQuotaWindow>();
  for (const session of sessions) {
    for (const { record } of session.records) {
      const window = matchRecordToWindow(session.instanceId, record, windows);
      if (window === undefined || record.timestampMs < window.sinceMs) continue;
      if (isAmbiguousQuotaWindow(window, windows)) continue;
      matched.set(windowKey(window), window);
    }
  }
  return [...matched.values()];
}

/**
 * Each account's weekly share: this thread's part of the account's spend since the window began, times
 * the live window's used percentage. Falls back to token share when the account has no priced
 * spend, omits accounts whose aggregate total is missing or zero, and never exceeds the window.
 */
export function estimateWeeklyQuotas(input: {
  readonly sessions: readonly SessionRecords[];
  readonly windows: readonly WeeklyQuotaWindow[];
  /** Daily buckets, plus hourly ones (with `hourStart`) for windows that began in the last day. */
  readonly accountBuckets: readonly UsageBucket[];
  readonly nowMs: number;
}): ThreadUsageQuotaEstimate[] {
  const tallies = new Map<string, QuotaTally>();
  for (const session of input.sessions) {
    for (const priced of session.records) {
      const { record } = priced;
      const window = matchRecordToWindow(session.instanceId, record, input.windows);
      if (window === undefined || record.timestampMs < window.sinceMs) continue;
      const key = windowKey(window);
      let tally = tallies.get(key);
      if (tally === undefined) {
        tally = { window, threadCost: 0, helpersCost: 0, threadTokens: 0, helpersTokens: 0 };
        tallies.set(key, tally);
      }
      const tokens = recordTokens(record.totals);
      if (session.role === "thread") {
        tally.threadCost += priced.costUsd;
        tally.threadTokens += tokens;
      } else {
        tally.helpersCost += priced.costUsd;
        tally.helpersTokens += tokens;
      }
    }
  }

  const estimates: ThreadUsageQuotaEstimate[] = [];
  for (const tally of tallies.values()) {
    const { window } = tally;
    if (isAmbiguousQuotaWindow(window, input.windows)) continue;
    let accountCost = 0;
    let accountTokens = 0;
    const inWindow = bucketInWindow(window.sinceMs, input.nowMs);
    for (const bucket of input.accountBuckets) {
      if (!inWindow(bucket)) continue;
      if (!matchesWindowModel(window, bucket.model)) continue;
      const matchesPrimarySource =
        window.sourcePaths === undefined ||
        (bucket.sourcePath !== undefined &&
          sourcePathSetHas(window.sourcePaths, bucket.sourcePath));
      const matchesPrimary =
        bucket.provider === window.provider &&
        (window.accountKey === null || bucket.accountKey === window.accountKey) &&
        matchesPrimarySource;
      const matchesExtraSource =
        window.extraSourcePaths === undefined ||
        (bucket.sourcePath !== undefined &&
          sourcePathSetHas(window.extraSourcePaths, bucket.sourcePath));
      const matchesExtra =
        window.extraBucketProviders !== undefined &&
        window.extraBucketProviders.includes(bucket.provider) &&
        matchesExtraSource;
      if (!matchesPrimary && !matchesExtra) continue;
      accountCost += bucket.costUsd;
      accountTokens += recordTokens(bucket.totals);
    }
    const ownCost = tally.threadCost + tally.helpersCost;
    const byCost = ownCost > 0 && accountCost > 0;
    const [thread, helpers, account] = byCost
      ? [tally.threadCost, tally.helpersCost, accountCost]
      : [tally.threadTokens, tally.helpersTokens, accountTokens];
    // Omit unknown estimates rather than substituting the thread's own usage as 100% of the account.
    if (account <= 0) continue;
    const denominator = Math.max(account, thread + helpers);
    if (denominator <= 0) continue;
    const threadPercent = (thread / denominator) * window.usedPercent;
    const helpersPercent = (helpers / denominator) * window.usedPercent;
    if (threadPercent + helpersPercent <= 0) continue;
    estimates.push({
      label: window.label,
      threadPercent,
      helpersPercent,
      windowUsedPercent: window.usedPercent,
    });
  }
  return estimates.toSorted(
    (a, b) => b.threadPercent + b.helpersPercent - (a.threadPercent + a.helpersPercent),
  );
}

const WEEK_MINUTES = 7 * 24 * 60;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function floorToHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** Snaps hourly untilTime to the next hour so repeated opens coalesce in UsageService. */
export function quantizeHourlyUntil(nowMs: number, hourlyFromMs: number): number {
  const nextHour = floorToHour(nowMs) + HOUR_MS;
  return Math.min(nextHour, hourlyFromMs + DAY_MS);
}

export function utcDay(ms: number): string {
  return DateTime.formatIsoDateUtc(DateTime.makeUnsafe(ms));
}

/**
 * When the live weekly window began: its reset less its length, else seven days ago. A rolling
 * week would count the previous, already reset cycle against the new one.
 */
export function weeklyWindowStart(window: ServerProviderUsageWindow, nowMs: number): number {
  const resetsAtMs = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return nowMs - 7 * DAY_MS;
  const durationMins = window.windowDurationMins ?? WEEK_MINUTES;
  return Math.min(nowMs, resetsAtMs - durationMins * MINUTE_MS);
}

/** Hourly usage is read at most a day back, so only windows that began within it use hours. */
export function usesHourlyBuckets(sinceMs: number, nowMs: number): boolean {
  return floorToHour(sinceMs) >= nowMs - DAY_MS;
}

function bucketInWindow(sinceMs: number, nowMs: number): (bucket: UsageBucket) => boolean {
  if (usesHourlyBuckets(sinceMs, nowMs)) {
    const fromMs = floorToHour(sinceMs);
    return (bucket) => bucket.hourStart !== undefined && Date.parse(bucket.hourStart) >= fromMs;
  }
  const fromDay = utcDay(sinceMs);
  return (bucket) => bucket.hourStart === undefined && bucket.day >= fromDay;
}

/** A Pi slot's short name, as the Usage left card shows it. */
export function slotQuotaLabel(accountKey: string): string {
  return accountKey.replace(/^claude-subscription-/, "");
}

/** The busiest weekly window that is not limited to a subset of models. */
export function pickWeeklyWindow(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ServerProviderUsageWindow | null {
  let best: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    const weekly = window.kind === "weekly" || window.windowDurationMins === WEEK_MINUTES;
    if (!weekly || (window.modelIds?.length ?? 0) > 0) continue;
    if (best === null || window.usedPercent > best.usedPercent) best = window;
  }
  return best;
}

/** Keeps each distinct Antigravity weekly allowance bucket (Gemini, Argon, Carbon, 3p) separately. */
export function pickAntigravityWeeklyWindows(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<{
  readonly window: ServerProviderUsageWindow;
  readonly family: AntigravityWindowFamily | null;
}> {
  const byFamily = new Map<AntigravityWindowFamily | null, ServerProviderUsageWindow>();
  for (const window of windows) {
    if (window.kind !== "weekly") continue;
    if ((window.modelIds?.length ?? 0) > 0) continue;
    const family = antigravityWindowFamily(window.id);
    const existing = byFamily.get(family);
    if (existing === undefined || window.usedPercent > existing.usedPercent) {
      byFamily.set(family, window);
    }
  }
  return [...byFamily.entries()].map(([family, window]) => ({ window, family }));
}
