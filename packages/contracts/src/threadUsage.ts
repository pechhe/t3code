import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  ForwardCompatibleArray,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { UsageTokenTotals } from "./usage.ts";

/**
 * Usage of one thread and its delegated helpers for the black-hole popover
 * (fork/differences.md `thread-usage-stats`). Read on demand, never broadcast.
 */
export const ThreadUsageStatsInput = Schema.Struct({
  threadId: ThreadId,
  /** Request account-wide weekly quota share (requires diagnostics:read). */
  includeQuotas: Schema.optional(Schema.Boolean),
});
export type ThreadUsageStatsInput = typeof ThreadUsageStatsInput.Type;

export const ThreadUsageBucket = Schema.Struct({
  totals: UsageTokenTotals,
  /** API-equivalent spend: reported cost, else the shared rate table's estimate. */
  costUsd: Schema.Number,
  /** Share of API-equivalent spend from prompt cache reads. */
  cachedCostUsd: Schema.Number,
  /** Tokens at the model's uncached input price that would cost the same. */
  effectiveTokens: NonNegativeInt,
  /** Share of effective tokens from prompt cache reads. */
  cachedEffectiveTokens: NonNegativeInt,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
});
export type ThreadUsageBucket = typeof ThreadUsageBucket.Type;

/** One assistant step along the thread's context timeline, for the sawtooth sparkline. */
export const ThreadUsageTurn = Schema.Struct({
  /** 1-based step ordinal in the thread, preserved across downsampling. */
  index: NonNegativeInt,
  /** Context occupancy in tokens for this step. */
  contextTokens: NonNegativeInt,
  /** Cached portion of context; 0 when unreported or uncached. */
  cachedTokens: NonNegativeInt,
  /** False when the step reported total context without a cache-read split. */
  cacheReported: Schema.Boolean,
  /** True when a compaction occurred immediately after this step. */
  compactedAfter: Schema.Boolean,
  /** Number of vcc_hybrid_recall tool calls made in this step. */
  recallCalls: NonNegativeInt,
  /** Output tokens produced in this step. */
  outputTokens: NonNegativeInt,
});
export type ThreadUsageTurn = typeof ThreadUsageTurn.Type;

/** This thread's share of one account's weekly allowance, in percentage points of it. */
export const ThreadUsageQuotaEstimate = Schema.Struct({
  label: TrimmedNonEmptyString,
  threadPercent: Schema.Number,
  helpersPercent: Schema.Number,
  /** The live weekly window's used percentage the share is taken from. */
  windowUsedPercent: Schema.Number,
});
export type ThreadUsageQuotaEstimate = typeof ThreadUsageQuotaEstimate.Type;

export const ThreadUsageStats = Schema.Struct({
  threadId: ThreadId,
  readAt: Schema.String,
  thread: ThreadUsageBucket,
  helpers: ThreadUsageBucket,
  /** Delegated descendant threads that recorded usage. */
  helperCount: NonNegativeInt,
  compaction: Schema.Struct({
    compactor: Schema.NullOr(TrimmedNonEmptyString),
    count: NonNegativeInt,
  }),
  recall: Schema.Struct({ calls: NonNegativeInt, errors: NonNegativeInt }),
  quotas: ForwardCompatibleArray(ThreadUsageQuotaEstimate),
  turns: ForwardCompatibleArray(ThreadUsageTurn),
  turnCount: NonNegativeInt,
});
export type ThreadUsageStats = typeof ThreadUsageStats.Type;

export const THREAD_USAGE_WS_METHODS = {
  threadGetUsageStats: "thread.getUsageStats",
} as const;

export const WsThreadUsageRpcs = RpcGroup.make(
  Rpc.make(THREAD_USAGE_WS_METHODS.threadGetUsageStats, {
    payload: ThreadUsageStatsInput,
    success: ThreadUsageStats,
    error: EnvironmentAuthorizationError,
  }),
);
