import {
  DEFAULT_OPENROUTER_DECISION_MODEL,
  type DecisionProvider,
  type DecisionRequest,
} from "@t3tools/contracts";
import { encodeRequest, engines } from "../../apps/server/src/decisions/adapters.ts";
import { INFERRED_OWNER_ATTENTION_THRESHOLD } from "../../apps/server/src/orchestration-v2/inferredOwnerAttention.ts";

export interface SampleResult {
  readonly id: string;
  readonly sample: number;
  readonly expectedNeedsYou: boolean;
  readonly probability: number;
  readonly predictedNeedsYou: boolean;
  readonly pass: boolean;
  readonly latencyMs: number;
  readonly inputTokens: number | null;
  readonly costUsd: number | null;
  readonly resolvedModel?: string | null;
}

export interface CaseSummary {
  readonly id: string;
  readonly expectedNeedsYou: boolean;
  readonly samples: number;
  readonly passedSamples: number;
  readonly failedSamples: number;
  readonly pass: boolean;
  readonly meanProbability: number;
  readonly minProbability: number;
  readonly maxProbability: number;
}

export interface RunSummary {
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: number;
  readonly totalSamples: number;
  readonly passedSamples: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly trueNegatives: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly totalInputTokens: number;
  readonly totalCostUsd: number;
  readonly cases: ReadonlyArray<CaseSummary>;
}

export interface BaselineDiff {
  readonly improved: ReadonlyArray<string>;
  readonly regressed: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
}

export function gradeSample(
  expectedNeedsYou: boolean,
  probability: number,
  threshold = INFERRED_OWNER_ATTENTION_THRESHOLD,
): { readonly predictedNeedsYou: boolean; readonly pass: boolean } {
  const predictedNeedsYou = probability >= threshold;
  return {
    predictedNeedsYou,
    pass: predictedNeedsYou === expectedNeedsYou,
  };
}

export function summarizeCase(
  id: string,
  expectedNeedsYou: boolean,
  samples: ReadonlyArray<Pick<SampleResult, "probability" | "pass">>,
): CaseSummary {
  if (samples.length === 0) {
    throw new Error(`Cannot summarize case ${id} with zero samples.`);
  }
  const passedSamples = samples.filter((entry) => entry.pass).length;
  const failedSamples = samples.length - passedSamples;
  const probabilities = samples.map((entry) => entry.probability);
  const sum = probabilities.reduce((acc, value) => acc + value, 0);
  return {
    id,
    expectedNeedsYou,
    samples: samples.length,
    passedSamples,
    failedSamples,
    // Per evals/README.md: a case fails when half or more of its samples fail.
    pass: failedSamples < samples.length / 2,
    meanProbability: sum / samples.length,
    minProbability: Math.min(...probabilities),
    maxProbability: Math.max(...probabilities),
  };
}

export function summarizeRun(results: ReadonlyArray<SampleResult>): RunSummary {
  const byCase = new Map<string, Array<SampleResult>>();
  for (const row of results) {
    const list = byCase.get(row.id) ?? [];
    list.push(row);
    byCase.set(row.id, list);
  }
  const cases: Array<CaseSummary> = [];
  for (const [id, rows] of byCase) {
    cases.push(summarizeCase(id, rows[0]!.expectedNeedsYou, rows));
  }
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  for (const entry of cases) {
    const predicted = entry.pass ? entry.expectedNeedsYou : !entry.expectedNeedsYou;
    if (entry.expectedNeedsYou && predicted) truePositives++;
    else if (!entry.expectedNeedsYou && predicted) falsePositives++;
    else if (entry.expectedNeedsYou && !predicted) falseNegatives++;
    else trueNegatives++;
  }
  const precision =
    truePositives + falsePositives === 0 ? 1 : truePositives / (truePositives + falsePositives);
  const recall =
    truePositives + falseNegatives === 0 ? 1 : truePositives / (truePositives + falseNegatives);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const passedCases = cases.filter((entry) => entry.pass).length;
  return {
    totalCases: cases.length,
    passedCases,
    failedCases: cases.length - passedCases,
    totalSamples: results.length,
    passedSamples: results.filter((entry) => entry.pass).length,
    truePositives,
    falsePositives,
    falseNegatives,
    trueNegatives,
    precision,
    recall,
    f1,
    totalInputTokens: results.reduce((acc, row) => acc + (row.inputTokens ?? 0), 0),
    totalCostUsd: results.reduce((acc, row) => acc + (row.costUsd ?? 0), 0),
    cases,
  };
}

export function compareToBaseline(
  current: ReadonlyArray<Pick<CaseSummary, "id" | "pass">>,
  baseline: ReadonlyArray<Pick<CaseSummary, "id" | "pass">>,
): BaselineDiff {
  const baselineById = new Map(baseline.map((entry) => [entry.id, entry.pass]));
  const improved: Array<string> = [];
  const regressed: Array<string> = [];
  const unchanged: Array<string> = [];
  for (const entry of current) {
    const prev = baselineById.get(entry.id);
    if (prev === undefined || prev === entry.pass) {
      unchanged.push(entry.id);
    } else if (entry.pass && !prev) {
      improved.push(entry.id);
    } else {
      regressed.push(entry.id);
    }
  }
  return { improved, regressed, unchanged };
}

export function resolveEvalModel(provider: DecisionProvider, requestedModel?: string): string {
  const trimmed = requestedModel?.trim();
  if (requestedModel !== undefined && !trimmed) {
    throw new Error("--model must not be empty.");
  }
  if (provider === "jev") {
    if (trimmed !== undefined && trimmed !== engines.jev.model) {
      throw new Error(
        `Provider "jev" uses fixed model "${engines.jev.model}"; omit --model or use --provider openrouter to test "${trimmed}".`,
      );
    }
    return engines.jev.model;
  }
  if (provider === "openai") {
    if (trimmed !== undefined && trimmed !== engines.luna.model) {
      throw new Error(
        `Provider "openai" uses fixed model "${engines.luna.model}"; omit --model or use --provider openrouter to test "${trimmed}".`,
      );
    }
    return engines.luna.model;
  }
  return trimmed ?? DEFAULT_OPENROUTER_DECISION_MODEL;
}

export function buildEvalRequestPayload(
  provider: DecisionProvider,
  engineRequest: DecisionRequest,
  requestedModel?: string,
) {
  const model = resolveEvalModel(provider, requestedModel);
  const encodedBody = encodeRequest(engineRequest);
  const payload = provider === "openrouter" ? { ...encodedBody, model } : encodedBody;
  if (payload.model !== model) {
    throw new Error(
      `Encoded request model "${payload.model}" does not match resolved model "${model}".`,
    );
  }
  return payload;
}

export function validateBaselineForComparison(
  current: { readonly provider: DecisionProvider; readonly model: string },
  rawBaseline: unknown,
): ReadonlyArray<Pick<CaseSummary, "id" | "pass">> {
  if (rawBaseline === null || typeof rawBaseline !== "object" || Array.isArray(rawBaseline)) {
    throw new Error("Baseline file must be a JSON object produced by this eval.");
  }
  const record = rawBaseline as {
    readonly provider?: unknown;
    readonly model?: unknown;
    readonly summary?: { readonly cases?: unknown };
  };
  if (typeof record.provider !== "string" || typeof record.model !== "string") {
    throw new Error(
      "Baseline file is missing provider/model metadata required for same-model comparison.",
    );
  }
  if (record.provider !== current.provider || record.model !== current.model) {
    throw new Error(
      `Baseline (${record.provider} / ${record.model}) does not match current run (${current.provider} / ${current.model}); compare baselines on the same provider and model.`,
    );
  }
  const baselineCases = record.summary?.cases;
  if (
    !Array.isArray(baselineCases) ||
    !baselineCases.every(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as { id?: unknown }).id === "string" &&
        typeof (entry as { pass?: unknown }).pass === "boolean",
    )
  ) {
    throw new Error("Baseline file is missing valid summary.cases entries.");
  }
  return baselineCases as ReadonlyArray<Pick<CaseSummary, "id" | "pass">>;
}
