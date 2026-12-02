import { DecisionRequest } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { engines } from "../../apps/server/src/decisions/adapters.ts";
import { buildInferredOwnerAttentionRequest } from "../../apps/server/src/orchestration-v2/inferredOwnerAttention.ts";
import { cases } from "./cases.ts";
import {
  buildEvalRequestPayload,
  compareToBaseline,
  gradeSample,
  resolveEvalModel,
  summarizeCase,
  summarizeRun,
  validateBaselineForComparison,
} from "./grade.ts";

describe("inferred-owner-attention eval cases", () => {
  it("keeps unique case IDs, both positive and control cases, and builds valid requests", () => {
    const ids = new Set(cases.map((entry) => entry.id));
    expect(ids.size).toBe(cases.length);
    expect(cases.some((entry) => entry.expectedNeedsYou)).toBe(true);
    expect(cases.some((entry) => !entry.expectedNeedsYou)).toBe(true);

    for (const entry of cases) {
      const req = buildInferredOwnerAttentionRequest({
        threadTitle: entry.threadTitle,
        finalAssistantReply: entry.finalAssistantReply,
        parkedWaitTitles: entry.parkedWaitTitles,
      });
      expect(req.questions).toHaveLength(1);
      expect(req.questions[0]?.type).toBe("predicate");
    }
  });
});

describe("inferred-owner-attention grader", () => {
  it("grades positive and control samples against threshold", () => {
    expect(gradeSample(true, 0.92)).toEqual({ predictedNeedsYou: true, pass: true });
    expect(gradeSample(true, 0.49)).toEqual({ predictedNeedsYou: false, pass: false });
    expect(gradeSample(false, 0.12)).toEqual({ predictedNeedsYou: false, pass: true });
    expect(gradeSample(false, 0.5)).toEqual({ predictedNeedsYou: true, pass: false });
  });

  it("fails a case when half or more of its samples fail", () => {
    const passing = summarizeCase("pos", true, [
      { probability: 0.9, pass: true },
      { probability: 0.85, pass: true },
      { probability: 0.4, pass: false },
    ]);
    expect(passing.pass).toBe(true);
    expect(passing.passedSamples).toBe(2);

    const tied = summarizeCase("tied", true, [
      { probability: 0.9, pass: true },
      { probability: 0.2, pass: false },
    ]);
    expect(tied.pass).toBe(false);
  });

  it("computes precision, recall, F1, totals, and baseline diffs", () => {
    const summary = summarizeRun([
      {
        id: "tp",
        sample: 1,
        expectedNeedsYou: true,
        probability: 0.95,
        predictedNeedsYou: true,
        pass: true,
        latencyMs: 120,
        inputTokens: 100,
        costUsd: 0.00001,
      },
      {
        id: "fp",
        sample: 1,
        expectedNeedsYou: false,
        probability: 0.8,
        predictedNeedsYou: true,
        pass: false,
        latencyMs: 110,
        inputTokens: 120,
        costUsd: 0.00001,
      },
      {
        id: "tn",
        sample: 1,
        expectedNeedsYou: false,
        probability: 0.05,
        predictedNeedsYou: false,
        pass: true,
        latencyMs: 100,
        inputTokens: 90,
        costUsd: 0.00001,
      },
    ]);
    expect(summary.passedCases).toBe(2);
    expect(summary.failedCases).toBe(1);
    expect(summary.precision).toBeCloseTo(0.5);
    expect(summary.recall).toBeCloseTo(1.0);
    expect(summary.totalInputTokens).toBe(310);

    const diff = compareToBaseline(summary.cases, [
      { id: "tp", pass: false },
      { id: "fp", pass: true },
      { id: "tn", pass: true },
    ]);
    expect(diff).toEqual({
      improved: ["tp"],
      regressed: ["fp"],
      unchanged: ["tn"],
    });
  });

  it("enforces actual model selection on request payloads and rejects unsupported --model overrides", () => {
    expect(resolveEvalModel("jev")).toBe(engines.jev.model);
    expect(resolveEvalModel("jev", engines.jev.model)).toBe(engines.jev.model);
    expect(() => resolveEvalModel("jev", "jev-fake")).toThrow(/fixed model/);

    expect(resolveEvalModel("openai")).toBe(engines.luna.model);
    expect(resolveEvalModel("openai", engines.luna.model)).toBe(engines.luna.model);
    expect(() => resolveEvalModel("openai", "gpt-other")).toThrow(/fixed model/);

    expect(resolveEvalModel("openrouter", "~typesafe/jev-latest")).toBe("~typesafe/jev-latest");
    expect(() => resolveEvalModel("openrouter", "   ")).toThrow(/must not be empty/);

    const routing = buildInferredOwnerAttentionRequest({
      threadTitle: "Test",
      finalAssistantReply: "Should I proceed?",
      parkedWaitTitles: [],
    });
    const decodeEngineRequest = Schema.decodeSync(DecisionRequest);
    const jevRequest = decodeEngineRequest({
      engine: "jev",
      rule: routing.rule,
      evidence: routing.evidence,
      questions: routing.questions,
    });
    const lunaRequest = decodeEngineRequest({
      engine: "luna",
      rule: routing.rule,
      evidence: routing.evidence,
      questions: routing.questions,
    });

    expect(buildEvalRequestPayload("jev", jevRequest).model).toBe(engines.jev.model);
    expect(buildEvalRequestPayload("openai", lunaRequest).model).toBe(engines.luna.model);
    expect(buildEvalRequestPayload("openrouter", jevRequest, "~typesafe/jev-latest").model).toBe(
      "~typesafe/jev-latest",
    );
    expect(() => buildEvalRequestPayload("jev", jevRequest, "jev-other")).toThrow(/fixed model/);
  });

  it("rejects baseline comparisons from another provider, another model, or missing metadata", () => {
    const validBaseline = {
      provider: "jev",
      model: engines.jev.model,
      summary: { cases: [{ id: "tp", pass: true }] },
    };
    expect(
      validateBaselineForComparison({ provider: "jev", model: engines.jev.model }, validBaseline),
    ).toEqual([{ id: "tp", pass: true }]);

    expect(() =>
      validateBaselineForComparison(
        { provider: "jev", model: engines.jev.model },
        { provider: "openai", model: engines.luna.model, summary: { cases: [] } },
      ),
    ).toThrow(/same provider and model/);

    expect(() =>
      validateBaselineForComparison(
        { provider: "openrouter", model: "~typesafe/jev-latest" },
        { provider: "openrouter", model: "openai/gpt-6-luna", summary: { cases: [] } },
      ),
    ).toThrow(/same provider and model/);

    expect(() =>
      validateBaselineForComparison(
        { provider: "jev", model: engines.jev.model },
        { summary: { cases: [] } },
      ),
    ).toThrow(/missing provider\/model metadata/);
  });
});
