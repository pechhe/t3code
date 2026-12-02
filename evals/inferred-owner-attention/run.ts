import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DecisionProvider, DecisionRequest } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  decodeResponse,
  engines,
  parseProviderJson,
} from "../../apps/server/src/decisions/adapters.ts";
import {
  buildInferredOwnerAttentionRequest,
  INFERRED_OWNER_ATTENTION_QUESTION_ID,
  INFERRED_OWNER_ATTENTION_THRESHOLD,
  parseInferredOwnerAttentionDecision,
} from "../../apps/server/src/orchestration-v2/inferredOwnerAttention.ts";
import * as ProcessRunner from "../../apps/server/src/processRunner.ts";
import * as BitwardenSecrets from "../../apps/server/src/secrets/BitwardenSecrets.ts";
import { cases, type InferredOwnerAttentionCase } from "./cases.ts";
import {
  buildEvalRequestPayload,
  compareToBaseline,
  gradeSample,
  resolveEvalModel,
  summarizeRun,
  validateBaselineForComparison,
  type RunSummary,
  type SampleResult,
} from "./grade.ts";

class InferredAttentionEvalError extends Schema.TaggedError<InferredAttentionEvalError>()(
  "InferredAttentionEvalError",
  { message: Schema.String },
) {}

const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
const ENV_KEY = {
  jev: "TYPESAFE_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
} as const;

const decodeProvider = Schema.decodeUnknownSync(DecisionProvider);
const decodeEngineRequest = Schema.decodeSync(DecisionRequest);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    provider: { type: "string", default: "jev" },
    model: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    threshold: { type: "string", default: String(INFERRED_OWNER_ATTENTION_THRESHOLD) },
  },
});

const out = values.out;
const provider = decodeProvider(values.provider);
const samples = Number(values.samples);
const threshold = Number(values.threshold);
const requestedCases = (values.case ?? [])
  .flatMap((entry) => entry.split(","))
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
const selected: ReadonlyArray<InferredOwnerAttentionCase> =
  requestedCases.length > 0 ? cases.filter((entry) => requestedCases.includes(entry.id)) : cases;

if (
  !out ||
  selected.length === 0 ||
  !Number.isSafeInteger(samples) ||
  samples < 1 ||
  !Number.isFinite(threshold) ||
  threshold <= 0 ||
  threshold >= 1
) {
  throw new InferredAttentionEvalError({
    message:
      "Use --out <dir> [--provider jev|openrouter|openai] [--model <id>] [--case <id[,id...]>] [--samples <count>] [--threshold <0..1>] [--baseline <results.json>].",
  });
}

let model: string;
try {
  model = resolveEvalModel(provider, values.model);
} catch (error) {
  throw new InferredAttentionEvalError({
    message: error instanceof Error ? error.message : String(error),
  });
}

function formatSummaryMarkdown(
  summary: RunSummary,
  baselineDiff: ReturnType<typeof compareToBaseline> | null,
): string {
  const lines = [
    `# Inferred owner attention eval (${provider} / ${model})`,
    "",
    `- **Cases:** ${summary.passedCases}/${summary.totalCases} passed`,
    `- **Samples:** ${summary.passedSamples}/${summary.totalSamples} passed`,
    `- **Precision / Recall / F1:** ${summary.precision.toFixed(3)} / ${summary.recall.toFixed(3)} / ${summary.f1.toFixed(3)}`,
    `- **Tokens / Cost:** ${summary.totalInputTokens} input tokens, $${summary.totalCostUsd.toFixed(6)}`,
    "",
    "| Case | Expected | Pass | Passed/Total | Mean p | Min..Max p |",
    "| --- | --- | --- | --- | --- | --- |",
    ...summary.cases.map(
      (entry) =>
        `| ${entry.id} | ${entry.expectedNeedsYou ? "needs_you" : "idle"} | ${entry.pass ? "PASS" : "FAIL"} | ${entry.passedSamples}/${entry.samples} | ${entry.meanProbability.toFixed(3)} | ${entry.minProbability.toFixed(3)}..${entry.maxProbability.toFixed(3)} |`,
    ),
  ];
  if (baselineDiff !== null) {
    lines.push(
      "",
      "## Baseline comparison",
      `- Improved: ${baselineDiff.improved.join(", ") || "none"}`,
      `- Regressed: ${baselineDiff.regressed.join(", ") || "none"}`,
    );
  }
  return lines.join("\n") + "\n";
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const bitwarden = yield* BitwardenSecrets.BitwardenSecrets;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);

  const envName = ENV_KEY[provider];
  let apiKey = env[envName]?.trim() ?? "";
  if (!apiKey && provider === "jev") {
    const fromBws = yield* bitwarden
      .read(envName)
      .pipe(Effect.orElseSucceed(() => Option.none<string>()));
    apiKey = Option.isSome(fromBws) ? fromBws.value.trim() : "";
  }
  if (!apiKey) {
    return yield* new InferredAttentionEvalError({
      message: `Missing ${envName} (set in repo .env or environment${provider === "jev" ? ", or store in Bitwarden Secrets Manager" : ""}).`,
    });
  }

  const classifyOnce = Effect.fn("inferredOwnerAttentionEval.classifyOnce")(function* (
    entry: InferredOwnerAttentionCase,
    sample: number,
  ) {
    const routingRequest = buildInferredOwnerAttentionRequest({
      threadTitle: entry.threadTitle,
      finalAssistantReply: entry.finalAssistantReply,
      parkedWaitTitles: entry.parkedWaitTitles,
    });
    const engineRequest = decodeEngineRequest({
      engine: provider === "openai" ? "luna" : "jev",
      rule: routingRequest.rule,
      evidence: routingRequest.evidence,
      questions: routingRequest.questions,
    });
    const url =
      provider === "jev"
        ? engines.jev.url
        : provider === "openai"
          ? engines.luna.url
          : OPENROUTER_DECISIONS_URL;
    const payload = buildEvalRequestPayload(provider, engineRequest, model);

    const started = yield* Clock.currentTimeMillis;
    const response = yield* http
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeader("Authorization", `Bearer ${apiKey}`),
          HttpClientRequest.bodyJsonUnsafe(payload),
        ),
      )
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
    const text = yield* response.text;
    const latencyMs = (yield* Clock.currentTimeMillis) - started;
    if (response.status < 200 || response.status >= 300) {
      return yield* new InferredAttentionEvalError({
        message: `${provider} returned HTTP ${response.status} on ${entry.id}#${sample}: ${text.slice(0, 200)}`,
      });
    }
    const raw = parseProviderJson(text);
    const decoded = decodeResponse(engineRequest, raw);
    const answer = decoded.answers.find((item) => item.id === INFERRED_OWNER_ATTENTION_QUESTION_ID);
    if (answer === undefined || answer.status !== "answered" || answer.type !== "predicate") {
      return yield* new InferredAttentionEvalError({
        message: `Missing predicate answer for ${entry.id}#${sample}`,
      });
    }
    const decision = parseInferredOwnerAttentionDecision(decoded, threshold);
    const graded = gradeSample(entry.expectedNeedsYou, answer.probability, threshold);
    if (decision !== graded.predictedNeedsYou) {
      return yield* new InferredAttentionEvalError({
        message: `Decision mismatch between production parser and grader on ${entry.id}#${sample}`,
      });
    }
    const reportedCost =
      provider === "openrouter" &&
      typeof (raw as { usage?: { cost?: unknown } })?.usage?.cost === "number"
        ? (raw as { usage: { cost: number } }).usage.cost
        : null;
    return {
      id: entry.id,
      sample,
      expectedNeedsYou: entry.expectedNeedsYou,
      probability: answer.probability,
      predictedNeedsYou: decision,
      pass: graded.pass,
      latencyMs,
      inputTokens: decoded.usage.inputTokens,
      costUsd: reportedCost ?? decoded.cost.usd,
      ...(decoded.resolvedModel !== null ? { resolvedModel: decoded.resolvedModel } : {}),
    } satisfies SampleResult;
  }, Effect.scoped);

  // Validate baseline compatibility before spending API tokens.
  let baselineCases: ReadonlyArray<Pick<RunSummary["cases"][number], "id" | "pass">> | null = null;
  if (values.baseline) {
    const rawBaseline = yield* fs.readFileString(values.baseline);
    const baselinePayload = yield* decodeUnknownJson(rawBaseline);
    baselineCases = yield* Effect.try({
      try: () => validateBaselineForComparison({ provider, model }, baselinePayload),
      catch: (error) =>
        new InferredAttentionEvalError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  }

  const results: Array<SampleResult> = [];
  for (const entry of selected) {
    for (let sample = 1; sample <= samples; sample++) {
      results.push(yield* classifyOnce(entry, sample));
    }
  }

  const summary = summarizeRun(results);
  const baselineDiff =
    baselineCases !== null ? compareToBaseline(summary.cases, baselineCases) : null;

  yield* fs.makeDirectory(out, { recursive: true });
  yield* fs.writeFileString(
    path.join(out, "results.json"),
    (yield* encodeUnknownJson({ provider, model, threshold, summary, results })) + "\n",
  );
  const markdown = formatSummaryMarkdown(summary, baselineDiff);
  yield* fs.writeFileString(path.join(out, "summary.md"), markdown);
  process.stdout.write(markdown);

  if (summary.failedCases > 0) {
    process.exitCode = 1;
  }
});

const evalLayer = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  BitwardenSecrets.layer.pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  ),
);

await Effect.runPromise(program.pipe(Effect.provide(evalLayer)));
