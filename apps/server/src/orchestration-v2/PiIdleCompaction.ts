import type { RunId } from "@t3tools/contracts";

/**
 * Context size below which T3 does not idle-compact a Pi thread. Clears post-compaction baselines
 * across Claude (~61K p50 / ~72K p75), Codex and Antigravity so idle compactions save real context.
 */
export const PI_IDLE_COMPACTION_MIN_TOKENS = 80_000;

/** Wait briefly past the reported cache expiry so we never race the boundary or break a warm cache. */
export const PI_AFTER_CACHE_GRACE_MS = 30_000;

/**
 * Idle delay for Pi Antigravity models when no prompt-cache lifetime is reported. Antigravity
 * implicit caches evict under LRU pressure and rarely survive past ~15 minutes.
 */
export const PI_ANTIGRAVITY_IDLE_MS = 15 * 60_000;

/**
 * Idle delay for other Pi models that declare no prompt-cache lifetime (such as OpenAI Codex),
 * aligned with ProviderSessionManager's 30-minute idle unload window.
 */
export const PI_NO_CACHE_IDLE_MS = 30 * 60_000;

function isAntigravityPiModel(model: string | undefined): boolean {
  return model !== undefined && /^antigravity(?:-[^/]+)?\//.test(model);
}

/**
 * When an idle Pi thread should compact, or null when it should not. Unlike Claude Code (whose
 * `/compact` benefits from a warm Claude cache), Pi compacts through its configured summariser
 * (e.g. vcc-hybrid on a separate cheap model), so it compacts *after* the prompt cache expires
 * (or after 15m idle for Antigravity / 30m idle for other models with no cache lifetime).
 */
export function piIdleCompactionWindow(input: {
  readonly runId: RunId;
  readonly completedAtMs: number;
  readonly usedTokens: number;
  readonly promptCacheExpiresAt: string | undefined;
  readonly model?: string | undefined;
}): {
  readonly runId: RunId;
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (input.usedTokens < PI_IDLE_COMPACTION_MIN_TOKENS) return null;
  const expiresAtMs =
    input.promptCacheExpiresAt === undefined ? Number.NaN : Date.parse(input.promptCacheExpiresAt);
  const noCacheIdleMs = isAntigravityPiModel(input.model)
    ? PI_ANTIGRAVITY_IDLE_MS
    : PI_NO_CACHE_IDLE_MS;
  const startMs = Number.isFinite(expiresAtMs)
    ? expiresAtMs + PI_AFTER_CACHE_GRACE_MS
    : input.completedAtMs + noCacheIdleMs;
  return { runId: input.runId, startMs, endMs: Number.POSITIVE_INFINITY };
}
