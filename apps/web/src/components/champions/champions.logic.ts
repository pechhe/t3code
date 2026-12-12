import {
  championFindingIsClosed,
  championNeedsAttention,
  championReading,
  championReadingLabel,
  type ChampionReading,
  championStatus,
  type ChampionStatus,
  formatChampionValue,
  pendingChampionDecision,
} from "@t3tools/client-runtime/champions";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { readSelectedEffortValue } from "@t3tools/client-runtime/state/thread-execution";
import {
  championAutomationBelongsTo,
  championGoalHealthStatus,
  EnvironmentId,
  type AgentRole,
  type ChampionActivity,
  type ChampionLatestSample,
  type ChampionFinding,
  type ChampionId,
  type ChampionMetric,
  type ChampionMetricInput,
  type ChampionRuntimeState,
  type ChampionSample,
  type ChampionSummary,
  type ModelSelection,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { msg, plural, part } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";

export type ChampionsView = "new" | "edit" | "metrics";

export function validateChampionsSearch(raw: Record<string, unknown>) {
  const environmentId =
    typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? EnvironmentId.make(raw.environmentId)
      : undefined;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
  const view: ChampionsView | undefined =
    raw.view === "new"
      ? "new"
      : (raw.view === "edit" || raw.view === "metrics") && environmentId && id
        ? raw.view
        : undefined;
  return {
    ...(environmentId && id ? { environmentId, id } : {}),
    ...(view ? { view } : {}),
  };
}

export interface ChampionEntry {
  readonly environmentId: EnvironmentId;
  readonly champion: ChampionSummary;
}

/**
 * What needs someone first (its own or an automation's problem), then by health, worst
 * first; paused and retired champions last.
 */
export function orderChampions(
  entries: ReadonlyArray<ChampionEntry>,
  childrenOf: (entry: ChampionEntry) => ReadonlyArray<ChampionEntry> = () => [],
  nowMs?: number,
): ChampionEntry[] {
  const rank = (entry: ChampionEntry) => {
    const { champion } = entry;
    if (champion.lifecycle === "retired") return 6;
    const children = childrenOf(entry);
    if (
      championNeedsAttention(champion) ||
      children.some((child) => automationProblem(child.champion, nowMs) !== null)
    )
      return 0;
    if (champion.lifecycle === "paused") return 5;
    const health = championEntryHealth(entry, children, nowMs);
    return health === null ? 5 : 1 + GOAL_HEALTH_RANK[health];
  };
  return entries
    .map((entry) => ({ entry, rank: rank(entry) }))
    .toSorted(
      (a, b) =>
        a.rank - b.rank ||
        a.entry.champion.name.localeCompare(b.entry.champion.name) ||
        a.entry.environmentId.localeCompare(b.entry.environmentId),
    )
    .map(({ entry }) => entry);
}

export function championsNeedingAttention(entries: ReadonlyArray<ChampionEntry>): number {
  return entries.filter((entry) => championNeedsAttention(entry.champion)).length;
}

export type ChampionSelection =
  | { readonly kind: "none" }
  | { readonly kind: "found"; readonly entry: ChampionEntry }
  | { readonly kind: "missing"; readonly environmentId: EnvironmentId; readonly id: ChampionId };

export function resolveChampionSelection(
  ordered: ReadonlyArray<ChampionEntry>,
  target: { readonly environmentId?: EnvironmentId | undefined; readonly id?: string | undefined },
  options: { readonly openFirst: boolean },
): ChampionSelection {
  if (target.environmentId !== undefined && target.id !== undefined) {
    const entry = ordered.find(
      (candidate) =>
        candidate.environmentId === target.environmentId && candidate.champion.id === target.id,
    );
    return entry
      ? { kind: "found", entry }
      : { kind: "missing", environmentId: target.environmentId, id: target.id };
  }
  const first = options.openFirst ? ordered[0] : undefined;
  return first ? { kind: "found", entry: first } : { kind: "none" };
}

const samplesOf = (metric: ChampionMetric, samples: ReadonlyArray<ChampionSample>) =>
  samples
    .filter(
      (sample) =>
        sample.metricId === metric.id &&
        sample.seriesId === metric.seriesId &&
        sample.unit === metric.unit,
    )
    .toSorted(compareSamples);

const compareSamples = (a: ChampionSample, b: ChampionSample) =>
  a.observedAt.localeCompare(b.observedAt) || a.collectedAt.localeCompare(b.collectedAt);

export function readingFreshness(
  reading: ChampionReading,
  lifecycle: ChampionSummary["lifecycle"],
): { readonly prefix: string; readonly at: string } | null {
  if (reading.kind === "measured" && reading.observedAt !== null) {
    return {
      prefix: lifecycle === "active" && reading.health !== "stale" ? "" : "As of",
      at: reading.observedAt,
    };
  }
  if (reading.kind === "unmeasured" && reading.observedAt !== null) {
    return { prefix: "Checked", at: reading.observedAt };
  }
  return null;
}

const RECENT_METRIC_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether this metric's current definition took effect in the last week, as a new metric or a change. */
export function recentMetricChange(
  metric: Pick<ChampionMetric, "version" | "definedAt">,
  nowMs: number,
): "new" | "updated" | null {
  if (metric.definedAt === undefined) return null;
  if (nowMs - Date.parse(metric.definedAt) > RECENT_METRIC_MS) return null;
  return metric.version === 1 ? "new" : "updated";
}

/** A target to show: an observe-only metric, or one with a minimum or maximum. */
export const metricHasTarget = (metric: ChampionMetricInput) =>
  metric.direction === "observe" || metric.minimum !== null || metric.maximum !== null;

export function metricTargetLabel(
  metric: ChampionMetricInput,
  resolve: MessageResolver = m,
): string {
  if (metric.direction === "observe") return resolve(msg("Observed only"));
  const { minimum, maximum, unit } = metric;
  if (minimum !== null && maximum !== null) {
    return resolve(
      msg({
        context: "a metric's target range",
      })`${{ minimum: formatChampionValue(minimum, unit) }} to ${{ maximum: formatChampionValue(maximum, unit) }}`,
    );
  }
  if (maximum !== null) return `≤ ${formatChampionValue(maximum, unit)}`;
  if (minimum !== null) return `≥ ${formatChampionValue(minimum, unit)}`;
  return resolve(msg("No target yet"));
}

export function metricIsOffTarget(metric: ChampionMetricInput, value: number): boolean {
  if (metric.direction === "observe") return false;
  return (
    (metric.minimum !== null && value < metric.minimum) ||
    (metric.maximum !== null && value > metric.maximum)
  );
}

export interface MetricTrend {
  readonly direction: "up" | "down" | "steady";
  readonly judgement: "better" | "worse" | null;
}

const TREND_WINDOW = 3;
const STEADY_RATIO = 0.05;

export function metricTrend(
  metric: ChampionMetric,
  samples: ReadonlyArray<ChampionSample>,
): MetricTrend | null {
  const series = samplesOf(metric, samples);
  const latest = series.at(-1);
  if (latest === undefined || latest.value === null || latest.status !== "measured") return null;
  const previous = series
    .slice(0, -1)
    .flatMap((sample) => (sample.status === "measured" && sample.value !== null ? [sample] : []))
    .slice(-TREND_WINDOW);
  if (previous.length < TREND_WINDOW) return null;
  const mean = previous.reduce((sum, sample) => sum + (sample.value ?? 0), 0) / previous.length;
  const change = mean === 0 ? latest.value - mean : (latest.value - mean) / Math.abs(mean);
  if (Math.abs(change) < STEADY_RATIO) return { direction: "steady", judgement: null };
  const direction = change > 0 ? "up" : "down";
  if (metric.direction === "higher") {
    return { direction, judgement: direction === "up" ? "better" : "worse" };
  }
  if (metric.direction === "lower") {
    return { direction, judgement: direction === "down" ? "better" : "worse" };
  }
  return { direction, judgement: null };
}

export interface MetricSeriesView {
  readonly seriesId: string;
  readonly current: boolean;
  readonly definitions: ReadonlyArray<ChampionMetric>;
  readonly samples: ReadonlyArray<ChampionSample>;
}

export function metricSeries(
  metric: ChampionMetric,
  definitions: ReadonlyArray<ChampionMetric>,
  samples: ReadonlyArray<ChampionSample>,
): MetricSeriesView[] {
  const known = new Map<string, ChampionMetric[]>([[metric.seriesId, [metric]]]);
  for (const definition of definitions) {
    if (definition.id !== metric.id) continue;
    const group = known.get(definition.seriesId) ?? [];
    if (!group.some((candidate) => candidate.version === definition.version)) {
      group.push(definition);
    }
    known.set(definition.seriesId, group);
  }
  const sampled = new Map<string, ChampionSample[]>();
  for (const sample of samples) {
    if (sample.metricId !== metric.id) continue;
    sampled.set(sample.seriesId, [...(sampled.get(sample.seriesId) ?? []), sample]);
  }
  const ids = new Set([...known.keys(), ...sampled.keys()]);
  const views = [...ids].map((seriesId) => ({
    seriesId,
    current: seriesId === metric.seriesId,
    definitions: (known.get(seriesId) ?? []).toSorted((a, b) => b.version - a.version),
    samples: (sampled.get(seriesId) ?? []).toSorted(compareSamples),
  }));
  const newest = (view: MetricSeriesView) =>
    view.definitions[0]?.version ?? Number.NEGATIVE_INFINITY;
  return views.toSorted((a, b) => Number(b.current) - Number(a.current) || newest(b) - newest(a));
}

export function retiredMetrics(
  metrics: ReadonlyArray<ChampionMetric>,
  definitions: ReadonlyArray<ChampionMetric>,
): ChampionMetric[] {
  const live = new Set(metrics.map((metric) => metric.id));
  const newestById = new Map<string, ChampionMetric>();
  for (const definition of definitions) {
    if (live.has(definition.id)) continue;
    const seen = newestById.get(definition.id);
    if (seen === undefined || seen.version < definition.version) {
      newestById.set(definition.id, definition);
    }
  }
  return [...newestById.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

export interface SparklineGeometry {
  readonly segments: ReadonlyArray<string>;
  readonly end: { readonly x: number; readonly y: number } | null;
}

export function sparklineGeometry(
  points: ReadonlyArray<number | null>,
  width: number,
  height: number,
): SparklineGeometry {
  const values = points.filter((point): point is number => point !== null);
  if (values.length === 0) return { segments: [], end: null };
  const low = Math.min(...values);
  const span = Math.max(...values) - low || 1;
  const steps = Math.max(points.length - 1, 1);
  const pad = 3;
  const xOf = (index: number) => pad + ((width - pad * 2) * index) / steps;
  const yOf = (value: number) => pad + (height - pad * 2) * (1 - (value - low) / span);
  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((point, index) => {
    if (point === null) {
      if (current.length > 0) segments.push(current.join(" "));
      current = [];
      return;
    }
    const prefix = current.length === 0 ? "M" : "L";
    current.push(`${prefix}${xOf(index).toFixed(1)} ${yOf(point).toFixed(1)}`);
  });
  if (current.length > 0) segments.push(current.join(" "));
  const last = points.at(-1);
  return {
    segments,
    end: last === null || last === undefined ? null : { x: xOf(points.length - 1), y: yOf(last) },
  };
}

export interface ChampionHistoryPage {
  readonly findings: ReadonlyArray<ChampionFinding>;
  readonly definitions: ReadonlyArray<ChampionMetric>;
  readonly activity: ReadonlyArray<ChampionActivity>;
  readonly samples: ReadonlyArray<ChampionSample>;
}

/** Reviews stored before health assessments opened with their retired mark; only their words are shown. */
const RETIRED_SCORE_PREFIX = /^Goal score \d{1,2}\/10\.\s*/;

const withoutRetiredScore = (entry: ChampionActivity): ChampionActivity =>
  entry.kind === "review-reported" && RETIRED_SCORE_PREFIX.test(entry.text)
    ? { ...entry, text: entry.text.replace(RETIRED_SCORE_PREFIX, "") }
    : entry;

export function mergeHistoryPages(pages: ReadonlyArray<ChampionHistoryPage>): ChampionHistoryPage {
  const activity = new Map<string, ChampionActivity>();
  const samples = new Map<string, ChampionSample>();
  const definitions = new Map<string, ChampionMetric>();
  const findings = new Map<string, ChampionFinding>();
  for (const page of pages) {
    for (const finding of page.findings) findings.set(finding.id, finding);
    for (const entry of page.activity) activity.set(entry.id, withoutRetiredScore(entry));
    for (const sample of page.samples) samples.set(`${sample.checkId}:${sample.metricId}`, sample);
    for (const definition of page.definitions) {
      definitions.set(`${definition.id}:${definition.version}`, definition);
    }
  }
  return {
    findings: [...findings.values()],
    activity: [...activity.values()].toSorted((a, b) => b.at.localeCompare(a.at)),
    samples: [...samples.values()],
    definitions: [...definitions.values()],
  };
}

export type ChampionActivityEntry =
  | {
      readonly kind: "finding";
      readonly finding: ChampionFinding;
      readonly events: ReadonlyArray<ChampionActivity>;
      /** Paged out of the champion's document, so the server can no longer act on it. */
      readonly archived: boolean;
    }
  | { readonly kind: "event"; readonly event: ChampionActivity };

export interface ChampionActivityView {
  readonly entries: ReadonlyArray<ChampionActivityEntry>;
  readonly quiet: ReadonlyArray<ChampionActivity>;
}

export function championActivityView(
  current: ReadonlyArray<ChampionFinding>,
  activity: ReadonlyArray<ChampionActivity>,
  paged: ReadonlyArray<ChampionFinding> = [],
): ChampionActivityView {
  const currentIds = new Set(current.map((finding) => finding.id));
  const archived = paged.filter((finding) => !currentIds.has(finding.id));
  const findingIds = new Set([...currentIds, ...archived.map((finding) => finding.id)]);
  const eventsByFinding = new Map<string, ChampionActivity[]>();
  const events: ChampionActivity[] = [];
  const quiet: ChampionActivity[] = [];
  for (const event of activity) {
    if (event.findingId !== null && findingIds.has(event.findingId)) {
      eventsByFinding.set(event.findingId, [
        ...(eventsByFinding.get(event.findingId) ?? []),
        event,
      ]);
    } else if (event.kind === "check-reported") {
      quiet.push(event);
    } else if (event.kind !== "check-started") {
      events.push(event);
    }
  }
  const findingEntry = (finding: ChampionFinding, isArchived: boolean) => ({
    at: finding.updatedAt,
    entry: {
      kind: "finding" as const,
      finding,
      archived: isArchived,
      events: (eventsByFinding.get(finding.id) ?? []).toSorted((a, b) => b.at.localeCompare(a.at)),
    },
  });
  const timed: Array<{ readonly at: string; readonly entry: ChampionActivityEntry }> = [
    ...current.map((finding) => findingEntry(finding, false)),
    ...archived.map((finding) => findingEntry(finding, true)),
    ...events.map((event) => ({ at: event.at, entry: { kind: "event" as const, event } })),
  ];
  const rank = (entry: ChampionActivityEntry) => {
    if (entry.kind !== "finding") return 0;
    if (pendingChampionDecision(entry.finding) !== null) return 2;
    return championFindingIsClosed(entry.finding) ? 0 : 1;
  };
  return {
    entries: timed
      .toSorted((a, b) => rank(b.entry) - rank(a.entry) || b.at.localeCompare(a.at))
      .map((item) => item.entry),
    quiet: quiet.toSorted((a, b) => b.at.localeCompare(a.at)),
  };
}

const ACTIVITY_TITLES: Readonly<Record<string, string>> = {
  configuration: msg("Settings changed"),
  lifecycle: msg("Status changed"),
  "check-retry": msg("Check retried"),
  "dispatch-unavailable": msg("A run couldn't start"),
  "metric-proposal": msg("Metrics proposed"),
  "metrics-accepted": msg("Metrics accepted"),
  "metrics-changed": msg("Metrics changed"),
  dismiss: msg("Finding dismissed"),
  reopen: msg("Finding reopened"),
  decision: msg("Decision requested"),
  resolve_decision: msg("Decision answered"),
  "metrics-lead": msg("Lead started on metrics"),
  "proposal-discarded": msg("Proposal discarded"),
  "setup-cancelled": msg("Setup cancelled"),
  "setup-completed": msg("Metrics reviewed, no change"),
  "repair-phase-reserved": msg("Repair reserved"),
  "finding-handed_back": msg("Ready to integrate"),
  "finding-opened": msg("Finding opened"),
  "finding-working": msg("Repair running"),
  "finding-delivered": msg("Repair delivered"),
  "finding-verified": msg("Verified"),
  "finding-inconclusive": msg("Inconclusive"),
  "finding-open": msg("Finding reopened"),
  "finding-dismissed": msg("Finding dismissed"),
  "learning-recorded": msg("Learned"),
  verify: msg("Finding verified"),
  "check-reported": msg("Readings taken"),
  "review-reported": msg("Goal reviewed"),
  "finding-alarm": msg("Alarm reached"),
  "finding-recovered": msg("Back in target"),
  "case-started": msg("Case started"),
  "repair-released": msg("Repair released at upgrade"),
  "decision-answer-dropped": msg("Answer dropped"),
};

export function activityTitle(kind: string, resolve: MessageResolver = m): string {
  const known = ACTIVITY_TITLES[kind];
  if (known) return resolve(known);
  // An unknown kind is the server's own label, which stays English.
  const words = kind.replace(/[-_]+/g, " ").trim();
  return words
    ? `${words.charAt(0).toUpperCase()}${words.slice(1)}`
    : resolve(msg({ context: "a Champion activity entry" })`Activity`);
}

/** A genuine web link from a report, or null: agent-reported text must not become a script URL. */
export function safeExternalUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export interface MetricDraft {
  readonly key: string;
  /** Empty until first saved; an accepted metric keeps its id so its series can continue. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly unit: string;
  readonly source: string;
  readonly context: string;
  readonly direction: ChampionMetricInput["direction"];
  readonly minimum: string;
  readonly maximum: string;
  readonly required: boolean;
  readonly baseline: string;
  readonly staleAfterHours: string;
  /** Carried through unedited: the editor has no field for the command the server runs. */
  readonly collect?: ChampionMetricInput["collect"];
  /** Carried through unedited, like collect: the journey record field the server reads. */
  readonly fromRecord?: ChampionMetricInput["fromRecord"];
}

const HOUR_MS = 60 * 60 * 1000;

export function metricDraftOf(metric: ChampionMetricInput): MetricDraft {
  return {
    key: metric.id,
    id: metric.id,
    name: metric.name,
    description: metric.description,
    unit: metric.unit,
    source: metric.source,
    context: metric.context,
    direction: metric.direction,
    minimum: metric.minimum === null ? "" : String(metric.minimum),
    maximum: metric.maximum === null ? "" : String(metric.maximum),
    required: metric.required ?? true,
    baseline: metric.baseline == null ? "" : String(metric.baseline),
    staleAfterHours: metric.staleAfterMs === undefined ? "" : String(metric.staleAfterMs / HOUR_MS),
    ...(metric.collect === undefined ? {} : { collect: metric.collect }),
    ...(metric.fromRecord === undefined ? {} : { fromRecord: metric.fromRecord }),
  };
}

export const emptyMetricDraft = (key: string): MetricDraft => ({
  key,
  id: "",
  name: "",
  description: "",
  unit: "",
  source: "",
  context: "",
  direction: "lower",
  minimum: "",
  maximum: "",
  required: true,
  baseline: "",
  staleAfterHours: "",
});

const parseBound = (value: string): number | null | "invalid" => {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : "invalid";
};

const slugOf = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "metric";

export type ParsedMetricDrafts =
  | { readonly ok: true; readonly metrics: ReadonlyArray<ChampionMetricInput> }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

const MAX_METRICS = 32;

export function parseMetricDrafts(drafts: ReadonlyArray<MetricDraft>): ParsedMetricDrafts {
  const errors: Record<string, string> = {};
  const used = new Set(drafts.flatMap((draft) => (draft.id ? [draft.id] : [])));
  const metrics: ChampionMetricInput[] = [];
  for (const draft of drafts) {
    const minimum = parseBound(draft.minimum);
    const maximum = parseBound(draft.maximum);
    const baseline = parseBound(draft.baseline);
    const staleAfterHours = parseBound(draft.staleAfterHours);
    const staleAfterMs =
      typeof staleAfterHours === "number" ? Math.round(staleAfterHours * HOUR_MS) : null;
    if (!draft.name.trim()) errors[draft.key] = "Name this metric.";
    else if (!draft.unit.trim()) errors[draft.key] = "Give it a unit, such as ms or %.";
    else if (!draft.source.trim()) errors[draft.key] = "Say where the reading comes from.";
    else if (minimum === "invalid" || maximum === "invalid") {
      errors[draft.key] = "Targets must be numbers.";
    } else if (minimum !== null && maximum !== null && minimum > maximum) {
      errors[draft.key] = "The lower target is above the upper one.";
    } else if (baseline === "invalid") {
      errors[draft.key] = "The baseline must be a number.";
    } else if (staleAfterHours === "invalid" || (staleAfterMs !== null && staleAfterMs <= 0)) {
      errors[draft.key] = "Out of date after must be a number of hours above zero.";
    }
    if (
      errors[draft.key] !== undefined ||
      minimum === "invalid" ||
      maximum === "invalid" ||
      baseline === "invalid"
    ) {
      continue;
    }
    let id = draft.id;
    if (!id) {
      const base = slugOf(draft.name);
      id = base;
      for (let suffix = 2; used.has(id); suffix += 1) id = `${base}-${suffix}`;
      used.add(id);
    }
    metrics.push({
      id,
      name: draft.name.trim(),
      description: draft.description,
      unit: draft.unit.trim(),
      source: draft.source.trim(),
      context: draft.context,
      direction: draft.direction,
      minimum,
      maximum,
      required: draft.required,
      baseline,
      ...(staleAfterMs === null ? {} : { staleAfterMs }),
      ...(draft.collect === undefined ? {} : { collect: draft.collect }),
      ...(draft.fromRecord === undefined ? {} : { fromRecord: draft.fromRecord }),
    });
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  if (metrics.length === 0) return { ok: false, errors: { "": "Add at least one metric." } };
  if (metrics.length > MAX_METRICS) {
    return { ok: false, errors: { "": `Keep it to ${MAX_METRICS} metrics or fewer.` } };
  }
  return { ok: true, metrics };
}

export type MetricChange = "new" | "new-series" | "same-series";

/** Mirrors what a metric change does to a series, so the editor can say so beforehand. */
export function metricChange(
  draft: ChampionMetricInput,
  current: ReadonlyArray<ChampionMetric>,
): MetricChange {
  const old = current.find((metric) => metric.id === draft.id);
  if (old === undefined) return "new";
  return old.unit === draft.unit &&
    old.source === draft.source &&
    old.context === draft.context &&
    old.direction === draft.direction
    ? "same-series"
    : "new-series";
}

const inputOf = (metric: ChampionMetricInput): ChampionMetricInput => ({
  id: metric.id,
  name: metric.name,
  description: metric.description,
  unit: metric.unit,
  source: metric.source,
  context: metric.context,
  direction: metric.direction,
  minimum: metric.minimum,
  maximum: metric.maximum,
  required: metric.required ?? true,
  baseline: metric.baseline ?? null,
  ...(metric.staleAfterMs === undefined ? {} : { staleAfterMs: metric.staleAfterMs }),
  ...(metric.collect === undefined ? {} : { collect: metric.collect }),
  ...(metric.fromRecord === undefined ? {} : { fromRecord: metric.fromRecord }),
});

export const metricInputsOf = (metrics: ReadonlyArray<ChampionMetric>) => metrics.map(inputOf);

function entryIsUsable(entry: ProviderInstanceEntry): boolean {
  return (
    entry.enabled &&
    entry.installed &&
    entry.isAvailable &&
    entry.status !== "error" &&
    entry.status !== "disabled" &&
    entry.snapshot.availability !== "unavailable" &&
    entry.models.length > 0
  );
}

export function modelSelectionProblem(
  selection: ModelSelection | null,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  resolve: MessageResolver = m,
): string | null {
  if (selection === null) return resolve(msg("Choose a model."));
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  if (entry === undefined) return resolve(msg("This provider isn't on this machine any more."));
  if (!entry.models.some((model) => model.slug === selection.model)) {
    return resolve(msg("This provider no longer lists the chosen model."));
  }
  return entryIsUsable(entry) ? null : resolve(msg("This provider isn't available right now."));
}

/** The effort a selection states, by its model's reasoning control when the provider lists it. */
export function championModelEffort(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): string | null {
  const descriptors =
    providers
      .find((provider) => provider.instanceId === selection.instanceId)
      ?.models?.find((model) => model.slug === selection.model)?.capabilities?.optionDescriptors ??
    [];
  // Pi states its effort as `thinking`, which only its catalog marks as a reasoning control.
  return (
    readSelectedEffortValue(selection, descriptors) ??
    getModelSelectionStringOptionValue(selection, "thinking") ??
    null
  );
}

const WORDS_IN_DERIVED_NAME = 5;

export function deriveChampionName(purpose: string): string {
  const words = purpose.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const name = words
    .slice(0, WORDS_IN_DERIVED_NAME)
    .join(" ")
    .replace(/[.,;:!?]+$/, "");
  return words.length > WORDS_IN_DERIVED_NAME ? `${name}…` : name;
}

export interface ChampionMachineGap {
  /** Still trying on its own, as opposed to needing the person to reconnect it. */
  readonly waiting: boolean;
  readonly status: string;
  readonly title: string;
  readonly notice: string;
}

/** Saved machines that should report champions but can't right now. "available" was never joined. */
export function championMachineGap(
  environments: ReadonlyArray<{
    readonly label: string;
    readonly environmentId?: string;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
  }>,
  options?: {
    readonly showingLastKnown?: boolean;
    readonly loadingEnvironmentIds?: ReadonlyArray<string>;
  },
  resolve: MessageResolver = m,
): ChampionMachineGap | null {
  const named = (machines: ReadonlyArray<{ readonly label: string }>) =>
    machines.length === 1
      ? machines[0]!.label
      : resolve(
          msg`${plural({ count: machines.length }, { one: part`${{ count: machines.length }} machine`, other: part`${{ count: machines.length }} machines` })}`,
        );
  const connecting = environments.filter(
    ({ connection, environmentId }) =>
      connection.phase === "connecting" ||
      (connection.phase === "connected" &&
        environmentId !== undefined &&
        options?.loadingEnvironmentIds?.includes(environmentId)),
  );
  const reconnecting = environments.filter(
    ({ connection }) => connection.phase === "reconnecting" || connection.phase === "offline",
  );
  const waiting = [...reconnecting, ...connecting];
  if (waiting.length > 0) {
    const machine = named(waiting);
    if (reconnecting.length > 0)
      return {
        waiting: true,
        status: resolve(msg("Reconnecting…")),
        title: resolve(msg`Reconnecting to ${{ machine }}`),
        notice: options?.showingLastKnown
          ? resolve(
              msg`Reconnecting to ${{ machine }}. Showing its last known champions; changes are off until it's back.`,
            )
          : resolve(
              msg`Reconnecting to ${{ machine }}. Champions there aren't shown until the connection returns.`,
            ),
      };
    return {
      waiting: true,
      status: resolve(msg("Connecting…")),
      title: resolve(msg`Connecting to ${{ machine }}`),
      notice: options?.showingLastKnown
        ? resolve(
            msg`Connecting to ${{ machine }}. Showing its last known champions; changes are off until it's back.`,
          )
        : resolve(
            msg`Connecting to ${{ machine }}. Champions there aren't shown until the connection returns.`,
          ),
    };
  }
  const unreachable = environments.filter(({ connection }) =>
    ["error", "unsupported"].includes(connection.phase),
  );
  if (unreachable.length === 0) return null;
  const machine = named(unreachable);
  return {
    waiting: false,
    status: resolve(msg("Not connected")),
    title: resolve(msg`Can't reach ${{ machine }}`),
    notice: resolve(msg`Can't reach ${{ machine }}, so champions there aren't shown.`),
  };
}

interface ChampionRunView {
  readonly key: string;
  readonly at: string;
  readonly kind: "readings" | "review" | "setup";
  /** Null for a run made before this champion followed role policy. */
  readonly role: AgentRole | null;
  readonly resolved: ModelSelection;
  readonly actual: ModelSelection | null;
  readonly threadId: ThreadId;
}

export function championRecentRuns(state: ChampionRuntimeState): ReadonlyArray<ChampionRunView> {
  return state.attempts
    .map((attempt): ChampionRunView => ({
      key: attempt.id,
      at: attempt.acceptedAt,
      kind: attempt.kind === "check" ? "readings" : attempt.kind,
      role: attempt.selectionClass?.role ?? null,
      resolved: attempt.resolvedSelection,
      actual: attempt.actualSelection,
      threadId: attempt.threadId,
    }))
    .toSorted((a, b) => b.at.localeCompare(a.at));
}

export const sameChampionModel = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId && a.model === b.model;

/** The newest check report, which opens with the champion's progress towards its goal. */
export function latestGoalProgress(
  activity: ReadonlyArray<ChampionActivity>,
): ChampionActivity | null {
  let latest: ChampionActivity | null = null;
  for (const event of activity)
    if (
      (event.kind === "check-reported" || event.kind === "review-reported") &&
      (latest === null || event.at > latest.at)
    )
      latest = event;
  return latest;
}

/** Metric setup runs in its own thread; routine checks and everything else run in the owner's. */
export function championCurrentThreadId(
  champion: Pick<
    ChampionSummary,
    "outstandingSetupId" | "setupThreadId" | "lastCheckAt" | "ownerThreadId"
  >,
  checkRunning: boolean,
): ThreadId | null {
  if (champion.outstandingSetupId != null && champion.setupThreadId !== null) {
    return champion.setupThreadId;
  }
  return champion.lastCheckAt !== null || checkRunning ? champion.ownerThreadId : null;
}

export type ChampionGoalHealthStatus = ReturnType<typeof championGoalHealthStatus>;

export const GOAL_HEALTH_LABELS: Record<ChampionGoalHealthStatus, string> = {
  material: msg("Material problem"),
  insufficient: msg("Insufficient evidence"),
  deteriorating: msg("Deteriorating"),
  healthy: msg("Healthy"),
};

const GOAL_HEALTH_RANK: Record<ChampionGoalHealthStatus, number> = {
  material: 0,
  insufficient: 1,
  deteriorating: 2,
  healthy: 3,
};

const entryKey = (entry: ChampionEntry) => `${entry.environmentId}:${entry.champion.id}`;

export interface ChampionAutomationGroups {
  /** Champions shown in the list: everything that is not a parent's automation. */
  readonly topLevel: ReadonlyArray<ChampionEntry>;
  readonly childrenOf: (entry: ChampionEntry) => ReadonlyArray<ChampionEntry>;
  readonly parentOf: (entry: ChampionEntry) => ChampionEntry | null;
}

/**
 * Automations sit under the parent they name on the same machine and project. A retired child
 * stays in the list with the other retired champions; an orphan stays a champion of its own.
 */
export function groupChampionAutomations(
  entries: ReadonlyArray<ChampionEntry>,
): ChampionAutomationGroups {
  const byKey = new Map(entries.map((entry) => [entryKey(entry), entry]));
  const parents = new Map<string, ChampionEntry>();
  const children = new Map<string, ChampionEntry[]>();
  for (const entry of entries) {
    const parentId = entry.champion.automationOf;
    if (parentId === undefined || entry.champion.lifecycle === "retired") continue;
    const parent = byKey.get(`${entry.environmentId}:${parentId}`);
    if (parent === undefined || !championAutomationBelongsTo(entry.champion, parent.champion)) {
      continue;
    }
    parents.set(entryKey(entry), parent);
    children.set(entryKey(parent), [...(children.get(entryKey(parent)) ?? []), entry]);
  }
  return {
    topLevel: entries.filter((entry) => !parents.has(entryKey(entry))),
    childrenOf: (entry) => children.get(entryKey(entry)) ?? [],
    parentOf: (entry) => parents.get(entryKey(entry)) ?? null,
  };
}

/** Null for a retired champion, which no longer answers for its goal. */
export function championEntryHealth(
  entry: ChampionEntry,
  children: ReadonlyArray<ChampionEntry>,
  nowMs?: number,
): ChampionGoalHealthStatus | null {
  if (entry.champion.lifecycle === "retired") return null;
  return championGoalHealthStatus(
    entry.champion,
    children.map((child) => child.champion),
    nowMs,
  );
}

/** Each summary counts only its own findings, including alarms. */
export function groupOpenFindingCount(
  champion: ChampionSummary,
  children: ReadonlyArray<ChampionEntry>,
): number {
  return children.reduce(
    (count, child) => count + child.champion.openFindingCount,
    champion.openFindingCount,
  );
}

/** A live breach, alarm or evidence gap need not have left an attention line. */
export function automationProblem(
  champion: ChampionSummary,
  nowMs?: number,
  resolve: MessageResolver = m,
  checksFailing?: string,
): string | null {
  if (champion.hasOpenAlarm) return activityTitle("finding-alarm", resolve);
  const breach = champion.latestSamples?.find((sample) => sample.health === "breached");
  if (breach) return `${resolve(GOAL_HEALTH_LABELS.material)}: ${breach.name}`;
  if (championNeedsAttention(champion) || (champion.consecutiveCheckFailures ?? 0) > 0) {
    return champion.attention[0] ?? checksFailing ?? resolve(msg("its checks are failing"));
  }
  const status = championGoalHealthStatus(champion, [], nowMs);
  if (status === "healthy") return null;
  return resolve(GOAL_HEALTH_LABELS[status]);
}

export function automationProblems(
  children: ReadonlyArray<ChampionEntry>,
  nowMs: number,
  resolve: MessageResolver = m,
) {
  return children.flatMap((child) => {
    const problem = automationProblem(child.champion, nowMs, resolve);
    return problem === null ? [] : [{ child, problem }];
  });
}

const ACTIVITY_STATES: ReadonlySet<ChampionStatus> = new Set([
  "attention",
  "setting-up",
  "checking",
  "paused",
  "retired",
]);

/** What the champion is doing or needs, beside its health; null when there is nothing to add. */
export function championActivityState(
  champion: ChampionSummary,
  nowMs: number,
): ChampionStatus | null {
  const status = championStatus(champion, nowMs);
  return ACTIVITY_STATES.has(status) ? status : null;
}

const MISSING_READING_LABELS = {
  stale: msg("Out of date"),
  unknown: msg("No current reading"),
  outdated: msg("Read under an earlier definition"),
  unavailable: msg("Reading unavailable"),
} as const;

export interface GoalHealthEvidence {
  /** Metrics whose current reading is outside target. */
  readonly breached: ReadonlyArray<{ readonly name: string; readonly reading: string }>;
  /** Required metrics without a current reading, and why. */
  readonly missing: ReadonlyArray<{ readonly name: string; readonly why: string }>;
}

/** The live readings behind a health status: what is outside target and what can't be read. */
export function goalHealthEvidence(
  metrics: ReadonlyArray<ChampionMetric>,
  latestSamples: ReadonlyArray<ChampionLatestSample> | undefined,
  nowMs: number,
  resolve: MessageResolver = m,
): GoalHealthEvidence {
  const breached: Array<{ name: string; reading: string }> = [];
  const missing: Array<{ name: string; why: string }> = [];
  for (const metric of metrics) {
    const reading = championReading(metric, latestSamples, nowMs);
    if (reading.kind === "measured" && reading.health === "breached") {
      breached.push({
        name: metric.name,
        reading: formatChampionValue(reading.value, metric.unit),
      });
      continue;
    }
    if (!(metric.required ?? true)) continue;
    if (reading.kind === "measured") {
      if (reading.health === "stale" || reading.health === "outdated") {
        missing.push({ name: metric.name, why: resolve(MISSING_READING_LABELS[reading.health]) });
      } else if (reading.health !== "healthy" && reading.health !== "untargeted") {
        missing.push({ name: metric.name, why: resolve(MISSING_READING_LABELS.unknown) });
      }
    } else if (reading.kind === "unavailable") {
      missing.push({ name: metric.name, why: resolve(MISSING_READING_LABELS.unavailable) });
    } else {
      missing.push({ name: metric.name, why: championReadingLabel(reading, metric.unit, resolve) });
    }
  }
  return { breached, missing };
}

/** Kinds that mean a finding was settled once: fixed and verified, or back in target. */
const SETTLED_KINDS: ReadonlySet<string> = new Set([
  "verify",
  "finding-verified",
  "finding-recovered",
]);

export interface OpenChampionCase {
  readonly finding: ChampionFinding;
  /** It was settled before and has come back. */
  readonly returned: boolean;
}

/** Open findings a case works, newest first; decisions waiting for the person are listed apart. */
export function openChampionCases(view: ChampionActivityView): ReadonlyArray<OpenChampionCase> {
  return view.entries.flatMap((entry) =>
    entry.kind === "finding" &&
    !entry.archived &&
    !championFindingIsClosed(entry.finding) &&
    pendingChampionDecision(entry.finding) === null
      ? [
          {
            finding: entry.finding,
            returned: entry.events.some((event) => SETTLED_KINDS.has(event.kind)),
          },
        ]
      : [],
  );
}
