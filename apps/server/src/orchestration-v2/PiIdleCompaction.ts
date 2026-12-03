import type { RunId } from "@t3tools/contracts";

/**
 * Context size below which T3 does not idle-compact a Pi thread. Sits below Henry's 190K–250K
 * Pi auto-compact thresholds so idle threads slim down once cold without compacting tiny chats.
 */
export const PI_IDLE_COMPACTION_MIN_TOKENS = 60_000;

/** Wait briefly past the reported cache expiry so we never race the boundary or break a warm cache. */
export const PI_AFTER_CACHE_GRACE_MS = 30_000;

/**
 * Idle delay for Pi models that declare no prompt-cache lifetime (such as Antigravity and
 * OpenAI Codex), aligned with ProviderSessionManager's 30-minute idle unload window.
 */
export const PI_NO_CACHE_IDLE_MS = 30 * 60_000;

/**
 * When an idle Pi thread should compact, or null when it should not. Unlike Claude Code (whose
 * `/compact` benefits from a warm Claude cache), Pi compacts through its configured summariser
 * (e.g. vcc-hybrid on a separate cheap model), so it compacts *after* the prompt cache expires
 * (or after 30 minutes idle when the model exposes no cache lifetime).
 */
export function piIdleCompactionWindow(input: {
  readonly runId: RunId;
  readonly completedAtMs: number;
  readonly usedTokens: number;
  readonly promptCacheExpiresAt: string | undefined;
}): {
  readonly runId: RunId;
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (input.usedTokens < PI_IDLE_COMPACTION_MIN_TOKENS) return null;
  const expiresAtMs =
    input.promptCacheExpiresAt === undefined ? Number.NaN : Date.parse(input.promptCacheExpiresAt);
  const startMs = Number.isFinite(expiresAtMs)
    ? expiresAtMs + PI_AFTER_CACHE_GRACE_MS
    : input.completedAtMs + PI_NO_CACHE_IDLE_MS;
  return { runId: input.runId, startMs, endMs: Number.POSITIVE_INFINITY };
}
