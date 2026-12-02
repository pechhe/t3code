import { describe, expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  buildInferredOwnerAttentionRequest,
  extractFinalAssistantReply,
  INFERRED_OWNER_ATTENTION_QUESTION_ID,
  isEligibleForInferredOwnerAttention,
  parseInferredOwnerAttentionDecision,
  type InferredAttentionShellCandidate,
} from "./inferredOwnerAttention.ts";

const run1 = RunId.make("run:1");
const run2 = RunId.make("run:2");

const rootThreadId = ThreadId.make("thread:root");

const baseShell: InferredAttentionShellCandidate = {
  archivedAt: null,
  settledOverride: null,
  lineage: { rootThreadId, parentThreadId: null, relationshipToParent: null },
  agentTask: undefined,
  latestRunId: run1,
  status: "completed",
  latestRunStopRequested: undefined,
  activeRunId: null,
  standing: { state: "finished" },
};

describe("isEligibleForInferredOwnerAttention", () => {
  it.each([
    ["top-level finished thread", {}, true],
    ["top-level waiting thread", { standing: { state: "waiting", waitCategory: "waiting" } }, true],
    ["archived thread", { archivedAt: DateTime.makeUnsafe("2026-11-12T10:00:00.000Z") }, false],
    ["settled thread", { settledOverride: "settled" as const }, false],
    [
      "subagent thread",
      {
        lineage: {
          rootThreadId,
          parentThreadId: ThreadId.make("thread:parent"),
          relationshipToParent: "subagent" as const,
        },
      },
      false,
    ],
    ["advisor thread", { agentTask: { role: "advisor" } as never }, false],
    ["thread without a run", { latestRunId: null }, false],
    ["thread with mismatched expectedRunId", { latestRunId: run2 }, false],
    ["thread with active run", { activeRunId: run1 }, false],
    ["failed thread", { status: "failed" as const }, false],
    ["manually stopped run", { latestRunStopRequested: true }, false],
    [
      "thread already deterministically needing owner",
      { standing: { state: "needs_you", question: "Which option?" } },
      false,
    ],
    ["stalled thread", { standing: { state: "stalled" } }, false],
    ["working thread", { standing: { state: "working" } }, false],
  ] as ReadonlyArray<readonly [string, Partial<InferredAttentionShellCandidate>, boolean]>)(
    "classifies %s as eligible=%s",
    (_label, overrides, expected) => {
      expect(isEligibleForInferredOwnerAttention({ ...baseShell, ...overrides }, run1)).toBe(
        expected,
      );
    },
  );
});

describe("extractFinalAssistantReply", () => {
  it("joins non-streaming assistant messages for the target run and keeps the tail within maxChars", () => {
    const reply = extractFinalAssistantReply(
      [
        { role: "user", runId: run1, text: "Run check", streaming: false },
        { role: "assistant", runId: run2, text: "Other run", streaming: false },
        { role: "assistant", runId: run1, text: "Still streaming", streaming: true },
        { role: "assistant", runId: run1, text: "First paragraph.", streaming: false },
        { role: "assistant", runId: run1, text: "Want me to proceed?", streaming: false },
      ],
      run1,
      25,
    );
    expect(reply).toBe("aph.\n\nWant me to proceed?");
  });

  it("returns null when no completed assistant text exists for the run", () => {
    expect(
      extractFinalAssistantReply(
        [{ role: "assistant", runId: run1, text: "   ", streaming: false }],
        run1,
      ),
    ).toBeNull();
  });
});

describe("buildInferredOwnerAttentionRequest and parseInferredOwnerAttentionDecision", () => {
  it("includes parked wait titles and evaluates the predicate threshold", () => {
    const request = buildInferredOwnerAttentionRequest({
      threadTitle: "Check deploy",
      finalAssistantReply: "Should I roll back?",
      parkedWaitTitles: ["CI check"],
    });
    expect(request.questions).toHaveLength(1);
    expect(request.questions[0]?.id).toBe(INFERRED_OWNER_ATTENTION_QUESTION_ID);
    expect(request.evidence).toEqual({
      threadTitle: "Check deploy",
      hasBackgroundWaits: true,
      backgroundWaitTitles: ["CI check"],
      finalAssistantReply: "Should I roll back?",
    });

    expect(
      parseInferredOwnerAttentionDecision({
        answers: [
          {
            id: INFERRED_OWNER_ATTENTION_QUESTION_ID,
            type: "predicate",
            status: "answered",
            probability: 0.72,
          },
        ],
      }),
    ).toBe(true);

    expect(
      parseInferredOwnerAttentionDecision({
        answers: [
          {
            id: INFERRED_OWNER_ATTENTION_QUESTION_ID,
            type: "predicate",
            status: "answered",
            probability: 0.49,
          },
        ],
      }),
    ).toBe(false);

    expect(
      parseInferredOwnerAttentionDecision({
        answers: [
          {
            id: INFERRED_OWNER_ATTENTION_QUESTION_ID,
            status: "unknown",
          },
        ],
      }),
    ).toBe(false);
  });
});
