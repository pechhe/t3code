import type {
  DecisionRoutedResult,
  DecisionRoutingRequest,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadShell,
  RunId,
} from "@t3tools/contracts";

const INFERRED_OWNER_ATTENTION_RULE = {
  id: "thread-inferred-owner-attention",
  version: "1",
} as const;

export const INFERRED_OWNER_ATTENTION_QUESTION_ID = "needs_owner_decision_or_action" as const;
export const INFERRED_OWNER_ATTENTION_THRESHOLD = 0.5;
const INFERRED_OWNER_ATTENTION_MAX_REPLY_CHARS = 4000;

const CLASSIFIER_INSTRUCTIONS =
  "Return true if the assistant's final reply is waiting on the thread owner to make a decision, answer a question, choose between options, approve or confirm a next step, perform a required action/triage/review to unblock progress, or explicitly invites the owner to give the go-ahead for a concrete proposed next step (for example 'Status: Waiting on you', a 'For you' item asking for a decision/triage/approval, 'Want me to...', 'Which option...', or 'Say the word whenever you want me to...'). Return false if the work is finished with nothing needing the owner's reply, if the thread is only passively waiting on background work/timers/landings/deploys with no question for the owner, or if the reply only mentions optional passive housekeeping that needs no response (for example 'Quit the app whenever convenient to apply the update' or 'No action needed').";

export type InferredAttentionShellCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "settledOverride"
  | "lineage"
  | "agentTask"
  | "latestRunId"
  | "status"
  | "latestRunStopRequested"
  | "activeRunId"
  | "standing"
>;

/**
 * Only top-level idle threads whose deterministic standing settled to `waiting` or `finished`
 * need classification. Active runs, subagents, advisors, quiet/stopped runs, and threads that
 * already raised a deterministic `needs_you` or `stalled` signal are skipped.
 */
export function isSameCompletedRunCandidate(
  shell: InferredAttentionShellCandidate,
  expectedRunId?: RunId,
): boolean {
  if (shell.archivedAt !== null || shell.settledOverride === "settled") return false;
  if (shell.lineage.relationshipToParent === "subagent") return false;
  if (shell.agentTask?.role === "advisor") return false;
  if (shell.latestRunId === null) return false;
  if (expectedRunId !== undefined && shell.latestRunId !== expectedRunId) return false;
  if (shell.status !== "completed" || shell.activeRunId !== null) return false;
  if (shell.latestRunStopRequested === true) return false;
  return true;
}

export function isEligibleForInferredOwnerAttention(
  shell: InferredAttentionShellCandidate,
  expectedRunId?: RunId,
): boolean {
  if (!isSameCompletedRunCandidate(shell, expectedRunId)) return false;
  return shell.standing?.state === "waiting" || shell.standing?.state === "finished";
}

export function extractFinalAssistantReply(
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "role" | "runId" | "text" | "streaming">
  >,
  runId: RunId,
  maxChars = INFERRED_OWNER_ATTENTION_MAX_REPLY_CHARS,
): string | null {
  const parts: Array<string> = [];
  for (const message of messages) {
    if (message.role !== "assistant" || message.runId !== runId || message.streaming) continue;
    const trimmed = message.text.trim();
    if (trimmed.length > 0) parts.push(trimmed);
  }
  if (parts.length === 0) return null;
  const joined = parts.join("\n\n");
  return joined.length <= maxChars ? joined : joined.slice(-maxChars);
}

export function buildInferredOwnerAttentionRequest(input: {
  readonly threadTitle: string;
  readonly finalAssistantReply: string;
  readonly parkedWaitTitles: ReadonlyArray<string>;
}): DecisionRoutingRequest {
  const waitTitles = input.parkedWaitTitles.slice(0, 5);
  return {
    rule: INFERRED_OWNER_ATTENTION_RULE,
    evidence: {
      threadTitle: input.threadTitle,
      hasBackgroundWaits: waitTitles.length > 0,
      ...(waitTitles.length > 0 ? { backgroundWaitTitles: waitTitles } : {}),
      finalAssistantReply: input.finalAssistantReply,
    },
    questions: [
      {
        id: INFERRED_OWNER_ATTENTION_QUESTION_ID,
        type: "predicate",
        instructions: CLASSIFIER_INSTRUCTIONS,
      },
    ],
  };
}

export function parseInferredOwnerAttentionDecision(
  result: Pick<DecisionRoutedResult, "answers">,
  threshold = INFERRED_OWNER_ATTENTION_THRESHOLD,
): boolean {
  const answer = result.answers.find((entry) => entry.id === INFERRED_OWNER_ATTENTION_QUESTION_ID);
  return (
    answer !== undefined &&
    answer.status === "answered" &&
    answer.type === "predicate" &&
    answer.probability >= threshold
  );
}
