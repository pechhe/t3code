import type { OrchestrationV2Notification, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import * as DateTime from "effect/DateTime";

/** A subagent's markdown report or progress as one line of plain text. */
export function subagentSummaryLine(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:[-*]|#{1,6}|>)[ \t]+/gm, "")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** One chip per subagent a notification names; a batched delegated-task notice names several. */
export function notificationSubagentRefs(source: OrchestrationV2Notification["source"]) {
  const childThreadId = notificationChildThreadId(source);
  if (source.kind === "delegated_task") {
    // A follow-up runs in the child thread its assignment started, so the task id is what names
    // whose return this is; the child thread is the fallback for a task the parent cannot find.
    if (source.taskIds.length === 1) {
      return [
        {
          subagentId: source.taskIds[0]!,
          ...(childThreadId === undefined ? {} : { childThreadId }),
        },
      ];
    }
    if (childThreadId === undefined) {
      return source.taskIds.map((subagentId) => ({ subagentId }));
    }
  }
  return childThreadId === undefined ? [] : [{ childThreadId }];
}

/**
 * How many subagents a notice names that the parent has no record of. Each known one still gets
 * its own chip; the rest share one plain row, so a partly unknown batch loses none of them.
 */
export function unknownSubagentRefCount(
  refs: ReturnType<typeof notificationSubagentRefs>,
  subagents: ReadonlyArray<{ readonly id: string; readonly childThreadId: string | null }>,
): number {
  return refs.filter(
    (ref) =>
      !subagents.some((agent) =>
        "subagentId" in ref
          ? agent.id === ref.subagentId
          : agent.childThreadId === ref.childThreadId,
      ),
  ).length;
}

/**
 * Where a subagent's update chip goes. Off (the default) it reveals the launch card, or opens the
 * child when the card is not loaded, and highlights the card on hover. The "Open subagent updates
 * directly" trial always opens the child and never touches the card. Either way a chip with
 * nowhere it may go has no action.
 */
export function subagentReturnTarget(input: {
  readonly direct: boolean;
  /** The parent has a record of this subagent. */
  readonly known: boolean;
  /** This view may open threads; a read-only one may not. */
  readonly canOpen: boolean;
  /**
   * Looks for the loaded launch card. Called only when the default mode has no child to fall
   * back on: the direct trial never locates the card, and the lookup scans the timeline rows.
   */
  readonly findCard: () => boolean;
  readonly hasLocalChild: boolean;
  readonly hasRemoteOpener: boolean;
}): { readonly action: "jump" | "open" | null; readonly highlight: boolean } {
  if (!input.known) return { action: null, highlight: false };
  if (input.direct) {
    const canOpenChild = input.canOpen && (input.hasLocalChild || input.hasRemoteOpener);
    return { action: canOpenChild ? "open" : null, highlight: false };
  }
  const canOpenLocalChild = input.canOpen && input.hasLocalChild;
  return { action: canOpenLocalChild || input.findCard() ? "jump" : null, highlight: true };
}

const SUBAGENT_RETURN_VERBS: Record<OrchestrationV2Notification["outcome"], string> = {
  completed: "returned",
  failed: "failed",
  cancelled: "stopped",
  updated: "sent an update",
  unknown: "returned",
};

const SUBAGENT_RETURN_STATUSES: Record<
  OrchestrationV2Notification["outcome"],
  OrchestrationV2TurnItem["status"] | null
> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  updated: null,
  unknown: null,
};

export function subagentReturnVerb(outcome: OrchestrationV2Notification["outcome"]): string {
  return SUBAGENT_RETURN_VERBS[outcome];
}

export function subagentReturnStatus(
  outcome: OrchestrationV2Notification["outcome"],
): OrchestrationV2TurnItem["status"] | null {
  return SUBAGENT_RETURN_STATUSES[outcome];
}

type SubagentRoundFacts = {
  readonly id: string;
  readonly origin: "provider_native" | "app_owned";
  readonly childThreadId: string | null;
  readonly remoteChild?: { readonly threadId: string } | undefined;
  readonly startedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
};

const subagentConversationId = (subagent: SubagentRoundFacts): string | null =>
  subagent.childThreadId ?? subagent.remoteChild?.threadId ?? null;

/**
 * Which exchange with the same child conversation a managed task is, counting the assignment
 * that started it as round 1. A follow-up runs in the child thread it continues, so its new
 * subagent record shares that thread's earlier record rather than introducing another agent.
 */
export function subagentFollowUpRound(
  subagents: ReadonlyArray<SubagentRoundFacts>,
  subagentId: string,
): number | null {
  const current = subagents.find((subagent) => subagent.id === subagentId);
  const currentConversationId = current === undefined ? null : subagentConversationId(current);
  if (current === undefined || current.origin !== "app_owned" || currentConversationId === null) {
    return null;
  }
  const rounds = subagents
    .filter(
      (subagent) =>
        subagent.origin === "app_owned" &&
        subagentConversationId(subagent) === currentConversationId,
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.startedAt ?? left.updatedAt) -
          DateTime.toEpochMillis(right.startedAt ?? right.updatedAt) ||
        left.id.localeCompare(right.id),
    );
  const index = rounds.findIndex((subagent) => subagent.id === subagentId);
  return index > 0 ? index + 1 : null;
}

/**
 * The dispatch pill names the exchange; the round's return notification reports its outcome, so a
 * settled follow-up still reads as sent where it was sent.
 */
export function subagentFollowUpVerb(
  status: OrchestrationV2TurnItem["status"],
  reviewing: boolean,
): string {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return "sent";
    default:
      return reviewing ? "reviewing…" : "working…";
  }
}
