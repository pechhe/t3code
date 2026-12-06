/* oxlint-disable t3code/no-untranslated-copy -- Fork-only thread-hygiene banner has no translations yet. */
import type { ThreadCompactionSavings } from "./device/blackholeStatus.logic";

export const THREAD_HYGIENE_HUMAN_TURN_THRESHOLD = 20;
export const THREAD_HYGIENE_COMPACTION_THRESHOLD = 2;

export const THREAD_HYGIENE_HANDOFF_PROMPT =
  "Write a compact state handoff (goal, settled decisions, active branch/files, and the exact next step) so I can continue cleanly in a fresh thread.";

export interface ThreadHygieneRunInput {
  readonly id: string;
  readonly ordinal: number;
  readonly userMessageId?: string | undefined;
  readonly freshContext?: boolean | undefined;
  readonly delegatedTaskId?: string | undefined;
  readonly delegatedCompletion?: unknown;
  readonly restartContinuationOfRunId?: string | undefined;
  readonly usageLimitContinuationOfRunId?: string | undefined;
}

export interface ThreadHygieneTurnItem {
  readonly id?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly messageId?: string | undefined;
  readonly type: string;
  readonly status?: string | undefined;
  readonly freshContext?: boolean | undefined;
  readonly createdBy?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly idleCompaction?: string | undefined;
}

export interface ThreadHygieneProjectionInput {
  readonly runs?: ReadonlyArray<ThreadHygieneRunInput> | undefined;
  readonly compactionSummary?: ThreadCompactionSavings | undefined;
  readonly turnItems: ReadonlyArray<ThreadHygieneTurnItem>;
}

export interface ThreadHygieneEligibilityInput {
  readonly isServerThread: boolean;
  readonly freshSessionPending: boolean;
  readonly hasPendingApproval: boolean;
  readonly relationshipToParent?: string | null | undefined;
  readonly sideChat?: boolean | undefined;
}

export interface ThreadHygieneMetrics {
  readonly humanTurns: number;
  readonly compactionCount: number;
  readonly sessionEpoch: string;
  readonly shouldNudge: boolean;
}

export interface ThreadHygieneBannerState {
  readonly dismissKey: string;
  readonly summary: string;
  readonly showFreshSessionAction: boolean;
  readonly metrics: ThreadHygieneMetrics;
}

export function isThreadHygieneEligible(input: ThreadHygieneEligibilityInput): boolean {
  return (
    input.isServerThread &&
    !input.freshSessionPending &&
    !input.hasPendingApproval &&
    input.relationshipToParent !== "subagent" &&
    input.sideChat !== true
  );
}

export function isHumanUserMessage(item: ThreadHygieneTurnItem): boolean {
  if (item.type !== "user_message") return false;
  if (item.createdBy !== undefined && item.createdBy !== "user") return false;
  if (item.scheduledTaskId !== undefined) return false;
  if (item.senderThreadId !== undefined) return false;
  if (item.linkedSender !== undefined) return false;
  if (item.idleCompaction !== undefined) return false;
  return true;
}

function isAutomatedRun(run: ThreadHygieneRunInput): boolean {
  return (
    run.delegatedTaskId !== undefined ||
    run.delegatedCompletion !== undefined ||
    run.restartContinuationOfRunId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined
  );
}

/**
 * Counts human-authored turns and completed compactions since the latest `/clear` boundary.
 * Uses unwindowed `projection.runs` when present so bounded history windows still detect long
 * threads and older `/clear` resets accurately.
 */
export function resolveThreadHygieneMetrics(
  projection: ThreadHygieneProjectionInput | null | undefined,
): ThreadHygieneMetrics {
  if (!projection) {
    return { humanTurns: 0, compactionCount: 0, sessionEpoch: "initial", shouldNudge: false };
  }

  const runs =
    projection.runs && projection.runs.length > 0
      ? [...projection.runs].toSorted((a, b) => a.ordinal - b.ordinal)
      : [];

  let latestFreshRun: ThreadHygieneRunInput | null = null;
  for (const run of runs) {
    if (run.freshContext === true) {
      latestFreshRun = run;
    }
  }

  let latestFreshTurnItemIndex = -1;
  let latestFreshTurnItem: ThreadHygieneTurnItem | null = null;
  const userMessageByRunId = new Map<string, ThreadHygieneTurnItem>();
  const userMessageByMessageId = new Map<string, ThreadHygieneTurnItem>();

  for (let i = 0; i < projection.turnItems.length; i += 1) {
    const item = projection.turnItems[i];
    if (!item || item.type !== "user_message") continue;
    if (item.freshContext === true) {
      latestFreshTurnItemIndex = i;
      latestFreshTurnItem = item;
    }
    if (item.runId) {
      userMessageByRunId.set(item.runId, item);
    }
    if (item.messageId) {
      userMessageByMessageId.set(item.messageId, item);
    }
  }

  const hasFreshReset = latestFreshRun !== null || latestFreshTurnItemIndex !== -1;
  const sessionEpoch =
    latestFreshRun !== null
      ? latestFreshRun.id
      : latestFreshTurnItem !== null
        ? (latestFreshTurnItem.id ?? `fresh:${latestFreshTurnItemIndex}`)
        : "initial";

  let humanTurns = 0;
  if (runs.length > 0) {
    const minOrdinal = latestFreshRun?.ordinal ?? -Infinity;
    for (const run of runs) {
      if (run.ordinal < minOrdinal) continue;
      const matchedItem =
        userMessageByRunId.get(run.id) ??
        (run.userMessageId !== undefined
          ? userMessageByMessageId.get(run.userMessageId)
          : undefined);
      if (matchedItem !== undefined) {
        if (isHumanUserMessage(matchedItem)) {
          humanTurns += 1;
        }
      } else if (!isAutomatedRun(run)) {
        humanTurns += 1;
      }
    }
  } else {
    const startIndex = latestFreshTurnItemIndex >= 0 ? latestFreshTurnItemIndex : 0;
    for (let i = startIndex; i < projection.turnItems.length; i += 1) {
      const item = projection.turnItems[i];
      if (item && isHumanUserMessage(item)) {
        humanTurns += 1;
      }
    }
  }

  let compactionCount = 0;
  const compactionStartIndex = latestFreshTurnItemIndex >= 0 ? latestFreshTurnItemIndex : 0;
  for (let i = compactionStartIndex; i < projection.turnItems.length; i += 1) {
    const item = projection.turnItems[i];
    if (item && item.type === "compaction" && item.status === "completed") {
      compactionCount += 1;
    }
  }

  if (!hasFreshReset && projection.compactionSummary !== undefined) {
    compactionCount = Math.max(compactionCount, projection.compactionSummary.compactionCount);
  }

  const shouldNudge =
    humanTurns >= THREAD_HYGIENE_HUMAN_TURN_THRESHOLD ||
    compactionCount >= THREAD_HYGIENE_COMPACTION_THRESHOLD;

  return { humanTurns, compactionCount, sessionEpoch, shouldNudge };
}

export function formatThreadHygieneSummary(metrics: ThreadHygieneMetrics): string {
  const parts: string[] = [];
  if (metrics.humanTurns >= THREAD_HYGIENE_HUMAN_TURN_THRESHOLD) {
    parts.push(`${metrics.humanTurns} turns`);
  }
  if (metrics.compactionCount >= THREAD_HYGIENE_COMPACTION_THRESHOLD) {
    parts.push(`${metrics.compactionCount} compactions`);
  }
  if (parts.length === 0) {
    return "Long thread";
  }
  return `Long thread (${parts.join(", ")})`;
}

const sessionDismissedKeys = new Set<string>();

export function threadHygieneDismissKey(threadKey: string, sessionEpoch: string): string {
  return `${threadKey}:${sessionEpoch}`;
}

export function dismissThreadHygieneForSession(
  key: string,
  store: Set<string> = sessionDismissedKeys,
): void {
  store.add(key);
}

export function isThreadHygieneDismissedForSession(
  key: string | null,
  store: ReadonlySet<string> = sessionDismissedKeys,
): boolean {
  return key !== null && store.has(key);
}

export function resolveThreadHygieneBannerState(input: {
  readonly threadKey: string;
  readonly eligibility: ThreadHygieneEligibilityInput;
  readonly projection: ThreadHygieneProjectionInput | null | undefined;
  readonly localDismissedKey: string | null;
  readonly hasFreshSessionAction: boolean;
  readonly dismissedKeys?: ReadonlySet<string> | undefined;
}): ThreadHygieneBannerState | null {
  if (!isThreadHygieneEligible(input.eligibility)) return null;
  const metrics = resolveThreadHygieneMetrics(input.projection);
  if (!metrics.shouldNudge) return null;

  const dismissKey = threadHygieneDismissKey(input.threadKey, metrics.sessionEpoch);
  if (
    input.localDismissedKey === dismissKey ||
    isThreadHygieneDismissedForSession(dismissKey, input.dismissedKeys)
  ) {
    return null;
  }

  return {
    dismissKey,
    summary: formatThreadHygieneSummary(metrics),
    showFreshSessionAction: input.hasFreshSessionAction,
    metrics,
  };
}
