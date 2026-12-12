import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ChampionActivity,
  type ChampionFinding,
  type ChampionLatestSample,
  type ChampionMetric,
  type ChampionRuntimeState,
  type ChampionSample,
  type ChampionSummary,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  latestGoalProgress,
  championActivityView,
  championMachineGap,
  championRecentRuns,
  championsNeedingAttention,
  metricChange,
  metricIsOffTarget,
  metricSeries,
  metricTargetLabel,
  metricTrend,
  mergeHistoryPages,
  modelSelectionProblem,
  orderChampions,
  parseMetricDrafts,
  emptyMetricDraft,
  metricDraftOf,
  metricInputsOf,
  readingFreshness,
  recentMetricChange,
  resolveChampionSelection,
  retiredMetrics,
  safeExternalUrl,
  sparklineGeometry,
  validateChampionsSearch,
  championCurrentThreadId,
  championModelEffort,
  automationProblems,
  championEntryHealth,
  groupOpenFindingCount,
  goalHealthEvidence,
  groupChampionAutomations,
  openChampionCases,
} from "./champions.logic";

const ENV = EnvironmentId.make("env-a");
const OTHER_ENV = EnvironmentId.make("env-b");
const THREAD = ThreadId.make("thread-1");
const RECENT = Date.parse("2026-11-01T12:00:00.000Z");

const summary = (patch: Partial<ChampionSummary> = {}): ChampionSummary => ({
  id: "c1",
  projectId: ProjectId.make("p1"),
  name: "Performance",
  purpose: "Stay fast",
  schedule: { type: "fixed_time", timeOfDay: "06:00" },
  charter: { instructions: "" },
  lifecycle: "active",
  ownerThreadId: THREAD,
  setupThreadId: null,
  nextCheckAt: null,
  lastCheckAt: "2026-11-01T00:00:00.000Z",
  outstandingCheckId: null,
  outstandingSetupId: null,
  attention: [],
  openFindingCount: 0,
  updatedAt: "2026-11-01T00:00:00.000Z",
  ...patch,
});

const metric = (patch: Partial<ChampionMetric> = {}): ChampionMetric => ({
  id: "open",
  name: "Open time",
  description: "",
  unit: "ms",
  source: "fixture",
  context: "",
  direction: "lower",
  minimum: null,
  maximum: 100,
  version: 2,
  seriesId: "series-2",
  reason: "because",
  ...patch,
});

let checkCounter = 0;
const sample = (patch: Partial<ChampionSample> & { readonly day: number }): ChampionSample => {
  const { day, ...rest } = patch;
  checkCounter += 1;
  const at = `2026-10-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  return {
    metricId: "open",
    version: 2,
    unit: "ms",
    status: "measured",
    value: 50,
    observedAt: at,
    source: "fixture",
    evidence: "",
    revision: null,
    championId: "c1",
    checkId: `check-${checkCounter}`,
    seriesId: "series-2",
    collectedAt: at,
    threadId: THREAD,
    runId: RunId.make("run"),
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "m" },
    provenance: "agent-reported",
    ...rest,
  };
};

const finding = (patch: Partial<ChampionFinding>): ChampionFinding => ({
  id: "f1",
  metricId: null,
  seriesId: null,
  title: "Slipped",
  evidence: "",
  status: "open",
  revision: null,
  updatedAt: "2026-10-05T00:00:00.000Z",
  ...patch,
});

const event = (patch: Partial<ChampionActivity>): ChampionActivity => ({
  id: "e1",
  championId: "c1",
  at: "2026-10-05T00:00:00.000Z",
  kind: "configuration",
  text: "",
  findingId: null,
  threadId: null,
  revision: null,
  specUrl: null,
  ...patch,
});

const provider = (patch: Partial<ServerProvider> = {}) =>
  ({ availability: "available", usage: undefined, ...patch }) as ServerProvider;

const entry = (
  instanceId: string,
  slugs: ReadonlyArray<string>,
  patch: Partial<ProviderInstanceEntry> = {},
): ProviderInstanceEntry =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    enabled: true,
    installed: true,
    isAvailable: true,
    status: "ready",
    snapshot: provider(),
    models: slugs.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      isDefault: index === 0,
      capabilities: null,
    })),
    ...patch,
  }) as unknown as ProviderInstanceEntry;

describe("validateChampionsSearch", () => {
  it("only deep-links with both a machine and a champion", () => {
    expect(validateChampionsSearch({ id: "c1" })).toEqual({});
    expect(validateChampionsSearch({ environmentId: "env-a" })).toEqual({});
    expect(validateChampionsSearch({ environmentId: "env-a", id: "c1" })).toEqual({
      environmentId: ENV,
      id: "c1",
    });
  });

  it("drops a form view that has no champion to edit", () => {
    expect(validateChampionsSearch({ view: "edit" })).toEqual({});
    expect(validateChampionsSearch({ view: "new" })).toEqual({ view: "new" });
    expect(validateChampionsSearch({ environmentId: "env-a", id: "c1", view: "metrics" })).toEqual({
      environmentId: ENV,
      id: "c1",
      view: "metrics",
    });
  });
});

describe("resolveChampionSelection", () => {
  const entries = [
    { environmentId: ENV, champion: summary() },
    { environmentId: OTHER_ENV, champion: summary({ id: "c2" }) },
  ];

  it("never falls back to the same id on another machine", () => {
    expect(
      resolveChampionSelection(
        entries,
        { environmentId: OTHER_ENV, id: "c1" },
        { openFirst: true },
      ),
    ).toEqual({ kind: "missing", environmentId: OTHER_ENV, id: "c1" });
  });

  it("opens the first champion only when the layout has room for it", () => {
    expect(resolveChampionSelection(entries, {}, { openFirst: false })).toEqual({ kind: "none" });
    expect(resolveChampionSelection(entries, {}, { openFirst: true })).toEqual({
      kind: "found",
      entry: entries[0],
    });
  });
});

describe("orderChampions", () => {
  it("keeps a retired champion out of attention counts whatever it last reported", () => {
    const retired = summary({ lifecycle: "retired", attention: ["Something"] });
    expect(championsNeedingAttention([{ environmentId: ENV, champion: retired }])).toBe(0);
  });

  it("orders what needs someone first and retired last", () => {
    const ordered = orderChampions([
      { environmentId: ENV, champion: summary({ id: "r", lifecycle: "retired" }) },
      { environmentId: ENV, champion: summary({ id: "h" }) },
      { environmentId: ENV, champion: summary({ id: "p", attention: ["Look"] }) },
    ]);
    expect(ordered.map((item) => item.champion.id)).toEqual(["p", "h", "r"]);
  });
});

const latest = (patch: Partial<ChampionLatestSample> = {}): ChampionLatestSample => ({
  metricId: "open",
  name: "Open time",
  version: 2,
  seriesId: "series-2",
  unit: "ms",
  required: true,
  value: 50,
  status: "measured",
  health: "healthy",
  observedAt: "2026-11-01T00:00:00.000Z",
  collectedAt: "2026-11-01T00:00:00.000Z",
  revision: null,
  staleAt: "2026-11-03T00:00:00.000Z",
  ...patch,
});

const healthy = (patch: Partial<ChampionSummary> = {}) =>
  summary({
    latestSamples: [latest()],
    goalHealth: {
      status: "healthy",
      reasons: "All in target",
      change: "Nothing",
      observedAt: "2026-11-01T00:00:00.000Z",
    },
    ...patch,
  });

describe("championEntryHealth", () => {
  const health = (patch: Partial<ChampionSummary>) =>
    championEntryHealth({ environmentId: ENV, champion: healthy(patch) }, [], RECENT);

  it.each([
    { consecutiveReviewFailures: 3 },
    { nextReviewAt: "2026-11-01T11:59:00.000Z" },
    { attention: ["Skipped this review: no Champion models are set."] },
    { attention: ["Review report overdue or ownership lost."] },
    { attention: ["Review run ended without an authenticated report."] },
    { attention: ["Open finding limit reached. Reconcile existing findings before opening more."] },
  ])("does not trust an older healthy review after %j", (patch) => {
    expect(health(patch)).toBe("insufficient");
  });

  it("puts a returned problem or alarm ahead of missing review evidence", () => {
    expect(health({ attention: ["Still happening after its case was settled: Timeout"] })).toBe(
      "material",
    );
    expect(health({ consecutiveReviewFailures: 1, hasOpenAlarm: true })).toBe("material");
  });

  it("doesn't penalise optional readings, routine findings or a superseded child review", () => {
    expect(
      health({
        openFindingCount: 1,
        attention: ["Some measurements are unknown, insufficient, or failed."],
        latestSamples: [
          latest(),
          latest({ metricId: "optional", required: false, health: "error" }),
        ],
      }),
    ).toBe("healthy");
    expect(
      health({ automationOf: "parent", nextReviewAt: null, consecutiveReviewFailures: 3 }),
    ).toBe("healthy");
  });
});

describe("groupChampionAutomations", () => {
  const parent = { environmentId: ENV, champion: healthy({ id: "journeys" }) };
  const child = (patch: Partial<ChampionSummary>, environmentId = ENV) => ({
    environmentId,
    champion: healthy({ automationOf: "journeys", ...patch }),
  });

  it("puts an automation under its parent and keeps it reachable", () => {
    const run = child({ id: "attack" });
    const groups = groupChampionAutomations([parent, run]);
    expect(groups.topLevel).toEqual([parent]);
    expect(groups.childrenOf(parent)).toEqual([run]);
    expect(groups.parentOf(run)).toBe(parent);
  });

  it("keeps an orphan, another project's, another machine's and a retired child in the list", () => {
    const orphan = child({ id: "orphan", automationOf: "missing" });
    const otherProject = child({ id: "other", projectId: ProjectId.make("p2") });
    const otherMachine = child({ id: "far" }, OTHER_ENV);
    const retired = child({ id: "old", lifecycle: "retired" });
    const groups = groupChampionAutomations([parent, orphan, otherProject, otherMachine, retired]);
    expect(groups.topLevel.map((entry) => entry.champion.id)).toEqual([
      "journeys",
      "orphan",
      "other",
      "far",
      "old",
    ]);
    expect(groups.childrenOf(parent)).toEqual([]);
  });

  it("attributes otherwise silent problems to the automation and counts its findings once", () => {
    const children = [
      child({ id: "alarm", name: "Errors", hasOpenAlarm: true, openFindingCount: 2 }),
      child({ id: "ok", name: "Routine", openFindingCount: 1 }),
      child({ id: "slow", name: "Latency", latestSamples: [latest({ health: "breached" })] }),
      child({ id: "gap", name: "Coverage", latestSamples: [] }),
    ];
    const problems = automationProblems(children, RECENT);
    expect(problems.map(({ child, problem }) => [child.champion.name, problem])).toEqual([
      ["Errors", "Alarm reached"],
      ["Latency", expect.stringContaining("Open time")],
      ["Coverage", "Insufficient evidence"],
    ]);
    expect(groupOpenFindingCount(healthy({ openFindingCount: 1 }), children)).toBe(4);
  });

  it.each([
    { consecutiveCheckFailures: 1 },
    { hasOpenAlarm: true },
    { latestSamples: [latest({ health: "breached" })] },
    { latestSamples: [] },
  ])("puts a parent whose automation needs attention first: %j", (patch) => {
    const broken = child({ id: "attack", ...patch });
    const groups = groupChampionAutomations([
      {
        environmentId: ENV,
        champion: healthy({
          id: "a-breached",
          name: "A",
          latestSamples: [latest({ health: "breached" })],
        }),
      },
      parent,
      broken,
    ]);
    expect(
      orderChampions(groups.topLevel, groups.childrenOf).map((entry) => entry.champion.id),
    ).toEqual(["journeys", "a-breached"]);
  });
});

describe("orderChampions by health", () => {
  it("puts a live breach before missing evidence before deteriorating before healthy", () => {
    const ordered = orderChampions([
      { environmentId: ENV, champion: healthy({ id: "fine", name: "A" }) },
      {
        environmentId: ENV,
        champion: healthy({
          id: "worse",
          name: "B",
          goalHealth: {
            status: "deteriorating",
            reasons: "Slower",
            change: "Up 10%",
            observedAt: "2026-11-01T00:00:00.000Z",
          },
        }),
      },
      {
        environmentId: ENV,
        champion: healthy({ id: "blind", name: "C", latestSamples: [latest({ health: "stale" })] }),
      },
      {
        environmentId: ENV,
        champion: healthy({
          id: "broken",
          name: "D",
          latestSamples: [latest({ health: "breached" })],
        }),
      },
    ]);
    expect(ordered.map((entry) => entry.champion.id)).toEqual(["broken", "blind", "worse", "fine"]);
  });
});

describe("goalHealthEvidence", () => {
  it("names breaches and missing required readings, and leaves optional gaps out", () => {
    const evidence = goalHealthEvidence(
      [
        metric({ id: "open", name: "Open time" }),
        metric({ id: "load", name: "Load", seriesId: "load-1" }),
        metric({ id: "extra", name: "Extra", seriesId: "extra-1", required: false }),
        metric({ id: "fresh", name: "Fresh", seriesId: "fresh-1" }),
      ],
      [
        latest({ metricId: "open", value: 150, health: "breached" }),
        latest({ metricId: "load", seriesId: "load-1", staleAt: "2026-10-01T00:00:00.000Z" }),
        latest({ metricId: "fresh", seriesId: "fresh-1" }),
      ],
      RECENT,
    );
    expect(evidence.breached).toEqual([{ name: "Open time", reading: "150 ms" }]);
    expect(evidence.missing).toEqual([{ name: "Load", why: "Out of date" }]);
  });

  it("says a reading is unavailable when the server sent none, rather than missing", () => {
    expect(goalHealthEvidence([metric()], undefined, RECENT).missing).toEqual([
      { name: "Open time", why: "Reading unavailable" },
    ]);
  });
});

describe("openChampionCases", () => {
  it("marks an open finding that came back after it was verified", () => {
    const view = championActivityView(
      [
        finding({ id: "back" }),
        finding({ id: "new", updatedAt: "2026-10-04T00:00:00.000Z" }),
        finding({ id: "done", status: "verified" }),
      ],
      [
        event({ id: "a", kind: "finding-verified", findingId: "back" }),
        event({ id: "b", kind: "finding-open", findingId: "back" }),
      ],
    );
    expect(openChampionCases(view).map((item) => [item.finding.id, item.returned])).toEqual([
      ["back", true],
      ["new", false],
    ]);
  });
});

describe("readingFreshness", () => {
  const measured = {
    kind: "measured",
    value: 50,
    observedAt: "2026-10-01T00:00:00.000Z",
    health: "healthy",
  } as const;

  it("words a paused or out-of-date reading as a point in time", () => {
    expect(readingFreshness(measured, "paused")?.prefix).toBe("As of");
    expect(readingFreshness({ ...measured, health: "stale" }, "active")?.prefix).toBe("As of");
    expect(readingFreshness(measured, "active")?.prefix).toBe("");
  });

  it("says when a check failed to measure, and claims no time without one", () => {
    const checked = {
      kind: "unmeasured",
      status: "error",
      observedAt: measured.observedAt,
    } as const;
    expect(readingFreshness(checked, "active")?.prefix).toBe("Checked");
    expect(readingFreshness({ kind: "not-yet" }, "active")).toBeNull();
  });
});

describe("metricTrend", () => {
  const values = (...items: ReadonlyArray<number | null>) =>
    items.map((value, index) =>
      value === null
        ? sample({ day: index + 1, status: "unknown", value: null })
        : sample({ day: index + 1, value }),
    );

  it("judges a change by the metric's better direction", () => {
    expect(metricTrend(metric(), values(100, 100, 100, 50))).toEqual({
      direction: "down",
      judgement: "better",
    });
    expect(metricTrend(metric({ direction: "higher" }), values(100, 100, 100, 50))).toEqual({
      direction: "down",
      judgement: "worse",
    });
  });

  it("makes no judgement for a metric with no better direction", () => {
    expect(metricTrend(metric({ direction: "observe" }), values(100, 100, 100, 50))).toEqual({
      direction: "down",
      judgement: null,
    });
  });

  it("claims nothing without enough readings or when the latest is unknown", () => {
    expect(metricTrend(metric(), values(100, 100, 50))).toBeNull();
    expect(metricTrend(metric(), values(100, 100, 100, 50, null))).toBeNull();
  });

  it("does not build a trend across a series boundary", () => {
    const old = [1, 2, 3].map((day) => sample({ day, seriesId: "series-1", value: 500 }));
    expect(metricTrend(metric(), [...old, sample({ day: 4, value: 50 })])).toBeNull();
  });
});

describe("metricSeries", () => {
  it("keeps incompatible series apart and the current one first", () => {
    const current = metric();
    const views = metricSeries(
      current,
      [
        metric({ version: 1, seriesId: "series-1", unit: "s" }),
        metric({ version: 2, seriesId: "series-2" }),
      ],
      [sample({ day: 1, seriesId: "series-1", unit: "s", value: 1 }), sample({ day: 2, value: 2 })],
    );
    expect(views.map((view) => view.seriesId)).toEqual(["series-2", "series-1"]);
    expect(views.map((view) => view.samples.map((item) => item.value))).toEqual([[2], [1]]);
  });

  it("still shows readings whose definition is older than the loaded history", () => {
    const views = metricSeries(metric(), [], [sample({ day: 1, seriesId: "gone" })]);
    expect(views.find((view) => view.seriesId === "gone")?.definitions).toEqual([]);
  });
});

describe("retiredMetrics", () => {
  it("keeps the newest definition of a metric that left the accepted set", () => {
    const left = retiredMetrics(
      [metric()],
      [metric(), metric({ id: "gone", version: 1 }), metric({ id: "gone", version: 3 })],
    );
    expect(left.map((item) => [item.id, item.version])).toEqual([["gone", 3]]);
  });
});

describe("targets", () => {
  it("does not flag an observe-only metric however its bounds were set", () => {
    expect(metricIsOffTarget(metric({ direction: "observe" }), 1000)).toBe(false);
    expect(metricTargetLabel(metric({ direction: "observe" }))).toBe("Observed only");
  });

  it("flags either bound, matching the server's breach rule", () => {
    const ranged = metric({ direction: "range", minimum: 10, maximum: 20 });
    expect(metricIsOffTarget(ranged, 5)).toBe(true);
    expect(metricIsOffTarget(ranged, 25)).toBe(true);
    expect(metricIsOffTarget(ranged, 15)).toBe(false);
  });
});

describe("sparklineGeometry", () => {
  it("breaks the line at a missing reading rather than drawing to zero", () => {
    const { segments } = sparklineGeometry([1, 2, null, 3, 4], 100, 30);
    expect(segments).toHaveLength(2);
  });

  it("marks no end point when the latest reading is missing", () => {
    expect(sparklineGeometry([1, 2, null], 100, 30).end).toBeNull();
    expect(sparklineGeometry([1, 2], 100, 30).end).not.toBeNull();
  });

  it("draws nothing without readings", () => {
    expect(sparklineGeometry([null, null], 100, 30)).toEqual({ segments: [], end: null });
  });
});

describe("mergeHistoryPages", () => {
  it("keeps an old review's words and drops its retired score", () => {
    const merged = mergeHistoryPages([
      {
        findings: [],
        definitions: [],
        samples: [],
        activity: [
          event({ id: "old", kind: "review-reported", text: "Goal score 6/10. Backups lag." }),
        ],
      },
    ]);
    expect(merged.activity.map((item) => item.text)).toEqual(["Backups lag."]);
  });

  it("drops the repeats overlapping pages can carry", () => {
    const shared = sample({ day: 1 });
    const merged = mergeHistoryPages([
      {
        findings: [finding({ id: "old" })],
        definitions: [metric()],
        activity: [event({ id: "a" })],
        samples: [shared],
      },
      {
        findings: [finding({ id: "old" })],
        definitions: [metric()],
        activity: [event({ id: "a" })],
        samples: [shared],
      },
    ]);
    expect([
      merged.findings.length,
      merged.definitions.length,
      merged.activity.length,
      merged.samples.length,
    ]).toEqual([1, 1, 1, 1]);
  });
});

describe("championActivityView", () => {
  it("attaches a finding's events to it and keeps routine checks quiet", () => {
    const view = championActivityView(
      [finding({ id: "f1" })],
      [
        event({ id: "a", kind: "finding-opened", findingId: "f1" }),
        event({ id: "b", kind: "check-started" }),
        event({ id: "c", kind: "check-reported" }),
        event({ id: "d", kind: "metrics-accepted" }),
      ],
    );
    expect(view.quiet.map((item) => item.id)).toEqual(["c"]);
    expect(view.entries).toHaveLength(2);
    const first = view.entries[0];
    if (first?.kind !== "finding") throw new Error("expected the open finding first");
    expect(first.events.map((item) => item.id)).toEqual(["a"]);
  });

  it("puts open findings above newer closed ones and events", () => {
    const view = championActivityView(
      [
        finding({ id: "old-open", updatedAt: "2026-10-01T00:00:00.000Z" }),
        finding({ id: "new-done", status: "verified", updatedAt: "2026-10-09T00:00:00.000Z" }),
      ],
      [event({ id: "newest", at: "2026-10-10T00:00:00.000Z", kind: "lifecycle" })],
    );
    expect(
      view.entries.map((item) => (item.kind === "finding" ? item.finding.id : item.event.id)),
    ).toEqual(["old-open", "newest", "new-done"]);
  });

  it("puts a decision waiting on someone above every other finding", () => {
    const view = championActivityView(
      [
        finding({ id: "newer-open", updatedAt: "2026-10-09T00:00:00.000Z" }),
        finding({
          id: "asks",
          updatedAt: "2026-10-01T00:00:00.000Z",
          decision: {
            id: "d1",
            question: "Which?",
            status: "requested",
            answer: null,
            requestedAt: "2026-10-01T00:00:00.000Z",
            resolvedAt: null,
          },
        }),
      ],
      [],
    );
    const first = view.entries[0];
    expect(first?.kind === "finding" && first.finding.id).toBe("asks");
  });

  it("keeps archived findings read-only and lets the current copy win", () => {
    const view = championActivityView(
      [finding({ id: "both", title: "Current" })],
      [event({ id: "a", kind: "finding-verified", findingId: "old" })],
      [
        finding({ id: "both", title: "Paged" }),
        finding({ id: "old", status: "verified", updatedAt: "2026-09-01T00:00:00.000Z" }),
      ],
    );
    const findings = view.entries.flatMap((item) => (item.kind === "finding" ? [item] : []));
    expect(findings.map((item) => [item.finding.id, item.archived])).toEqual([
      ["both", false],
      ["old", true],
    ]);
    expect(findings[0]?.finding.title).toBe("Current");
    expect(findings[1]?.events.map((item) => item.id)).toEqual(["a"]);
  });

  it("keeps an event whose finding is unknown instead of losing it", () => {
    const view = championActivityView([], [event({ id: "x", kind: "dismiss", findingId: "gone" })]);
    expect(view.entries).toHaveLength(1);
  });
});

describe("safeExternalUrl", () => {
  it("refuses anything that isn't a web link", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("not a url")).toBeNull();
    expect(safeExternalUrl(null)).toBeNull();
    expect(safeExternalUrl("https://example.com/spec")).toBe("https://example.com/spec");
  });
});

describe("parseMetricDrafts", () => {
  const valid = {
    ...emptyMetricDraft("k1"),
    name: "Open time",
    unit: "ms",
    source: "fixture",
    maximum: "100",
  };

  it("leaves a blank target as no target, not zero", () => {
    const parsed = parseMetricDrafts([{ ...valid, maximum: "" }]);
    if (!parsed.ok) throw new Error("expected valid");
    expect(parsed.metrics[0]?.maximum).toBeNull();
    expect(parsed.metrics[0]?.minimum).toBeNull();
  });

  it("gives new metrics distinct ids and keeps an accepted metric's id", () => {
    const parsed = parseMetricDrafts([
      { ...valid, key: "a" },
      { ...valid, key: "b" },
      { ...valid, key: "c", id: "open-time" },
    ]);
    if (!parsed.ok) throw new Error("expected valid");
    expect(new Set(parsed.metrics.map((item) => item.id)).size).toBe(3);
    expect(parsed.metrics[2]?.id).toBe("open-time");
  });

  it("refuses what the server would reject, tied to the draft that caused it", () => {
    const parsed = parseMetricDrafts([{ ...valid, minimum: "9", maximum: "1" }]);
    if (parsed.ok) throw new Error("expected invalid");
    expect(parsed.errors.k1).toContain("above");
    expect(parseMetricDrafts([]).ok).toBe(false);
    expect(parseMetricDrafts([{ ...valid, unit: " " }]).ok).toBe(false);
    expect(parseMetricDrafts([{ ...valid, maximum: "abc" }]).ok).toBe(false);
  });

  it("defaults to required, with no baseline and the server's own staleness window", () => {
    const parsed = parseMetricDrafts([valid]);
    if (!parsed.ok) throw new Error("expected valid");
    expect(parsed.metrics[0]?.required).toBe(true);
    expect(parsed.metrics[0]?.baseline).toBeNull();
    expect(parsed.metrics[0]).not.toHaveProperty("staleAfterMs");
  });

  it("reads hours as milliseconds and refuses a window the server would reject", () => {
    const parsed = parseMetricDrafts([{ ...valid, baseline: "0", staleAfterHours: "1.5" }]);
    if (!parsed.ok) throw new Error("expected valid");
    expect(parsed.metrics[0]?.baseline).toBe(0);
    expect(parsed.metrics[0]?.staleAfterMs).toBe(5_400_000);
    expect(parseMetricDrafts([{ ...valid, staleAfterHours: "0" }]).ok).toBe(false);
    expect(parseMetricDrafts([{ ...valid, staleAfterHours: "-2" }]).ok).toBe(false);
    expect(parseMetricDrafts([{ ...valid, baseline: "abc" }]).ok).toBe(false);
  });

  it("round-trips an untouched metric so saving it changes nothing", () => {
    for (const input of [
      metric(),
      metric({ collect: ["df", "-k", "/"] }),
      metric({ fromRecord: "concurrencyReached" }),
      metric({ required: false, baseline: 40, staleAfterMs: 7_200_000 }),
    ]) {
      const parsed = parseMetricDrafts([metricDraftOf(input)]);
      if (!parsed.ok) throw new Error("expected valid");
      expect(parsed.metrics).toEqual(metricInputsOf([input]));
    }
  });
});

describe("metricChange", () => {
  it("matches the server's rule for what starts a new series", () => {
    const current = [metric()];
    expect(metricChange(metric({ id: "other" }), current)).toBe("new");
    expect(metricChange(metric({ name: "Renamed", maximum: 5 }), current)).toBe("same-series");
    expect(metricChange(metric({ unit: "s" }), current)).toBe("new-series");
    expect(metricChange(metric({ context: "changed" }), current)).toBe("new-series");
  });
});

describe("recentMetricChange", () => {
  it("marks a definition from the last week as new or updated, and nothing older or undated", () => {
    const now = Date.parse("2026-11-20T00:00:00.000Z");
    const definedAt = "2026-11-18T00:00:00.000Z";
    expect(recentMetricChange(metric({ definedAt, version: 1 }), now)).toBe("new");
    expect(recentMetricChange(metric({ definedAt }), now)).toBe("updated");
    expect(recentMetricChange(metric({ definedAt: "2026-11-01T00:00:00.000Z" }), now)).toBeNull();
    expect(recentMetricChange(metric(), now)).toBeNull();
  });
});

describe("modelSelectionProblem", () => {
  const selection = { instanceId: ProviderInstanceId.make("claude"), model: "gone" };

  it("names the problem with a saved selection instead of replacing it", () => {
    expect(modelSelectionProblem(selection, [entry("claude", ["other"])])).toContain(
      "no longer lists",
    );
    expect(modelSelectionProblem(selection, [])).toContain("isn't on this machine");
    expect(modelSelectionProblem(selection, [entry("claude", ["gone"])])).toBeNull();
    expect(modelSelectionProblem(null, [])).toBe("Choose a model.");
  });
});

describe("championModelEffort", () => {
  const pi = ProviderInstanceId.make("pi");
  const selection = {
    instanceId: pi,
    model: "sonnet",
    options: [{ id: "thinking", value: "high" }],
  };

  it("reads Pi's `thinking` effort whether or not the provider still lists the model", () => {
    const listed = provider({
      instanceId: pi,
      models: [
        {
          slug: "sonnet",
          name: "Sonnet",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thinking",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ],
    } as Partial<ServerProvider>);
    expect(championModelEffort(selection, [listed])).toBe("high");
    expect(championModelEffort(selection, [])).toBe("high");
    expect(
      championModelEffort({ ...selection, options: [{ id: "reasoningEffort", value: "low" }] }, []),
    ).toBe("low");
    expect(championModelEffort({ instanceId: pi, model: "sonnet" }, [])).toBeNull();
  });
});

describe("championMachineGap", () => {
  const machine = (label: string, phase: EnvironmentConnectionPhase) => ({
    label,
    connection: { phase },
  });

  it("says a dropped connection is reconnecting, not an empty list", () => {
    expect(championMachineGap([machine("Studio", "reconnecting")])).toMatchObject({
      waiting: true,
      status: "Reconnecting…",
      title: "Reconnecting to Studio",
    });
    expect(
      championMachineGap([machine("Studio", "connecting"), machine("Laptop", "reconnecting")])
        ?.title,
    ).toBe("Reconnecting to 2 machines");
  });

  it("separates a machine that needs the person from one still trying", () => {
    expect(championMachineGap([machine("Studio", "error")])).toMatchObject({
      waiting: false,
      title: "Can't reach Studio",
    });
  });

  it("keeps a connected machine with no first list out of the empty state", () => {
    expect(
      championMachineGap([{ ...machine("Studio", "connected"), environmentId: "studio" }], {
        loadingEnvironmentIds: ["studio"],
      }),
    ).toMatchObject({ waiting: true, title: "Connecting to Studio" });
  });

  it("leaves connected and never-joined machines to the true empty states", () => {
    expect(
      championMachineGap([machine("Studio", "connected"), machine("Spare", "available")]),
    ).toBeNull();
    expect(championMachineGap([])).toBeNull();
  });
});

describe("championRecentRuns", () => {
  const model = (name: string) => ({
    instanceId: ProviderInstanceId.make("claude"),
    model: name,
  });

  it("keeps what was resolved apart from what ran, and says when a run had no role", () => {
    const runs = championRecentRuns({
      attempts: [
        {
          id: "owner",
          kind: "check",
          acceptedAt: "2026-11-05T09:00:00.000Z",
          selectionClass: null,
          resolvedSelection: model("fixed"),
          actualSelection: null,
          threadId: THREAD,
        },
      ],
    } as unknown as ChampionRuntimeState);
    expect(runs.map((run) => [run.kind, run.role])).toEqual([["readings", null]]);
    expect(runs[0]?.actual).toBeNull();
  });
});

it("shows the newest check report as the goal's latest progress", () => {
  expect(latestGoalProgress([event({ kind: "configuration" })])).toBeNull();
  const newest = event({ id: "new", kind: "check-reported", at: "2026-10-06T00:00:00.000Z" });
  expect(
    latestGoalProgress([
      event({ id: "old", kind: "check-reported" }),
      newest,
      event({ id: "later", kind: "finding-opened", at: "2026-10-07T00:00:00.000Z" }),
    ]),
  ).toBe(newest);
});

describe("championCurrentThreadId", () => {
  const owner = ThreadId.make("owner");
  const setup = ThreadId.make("setup");
  const champion = {
    outstandingSetupId: null,
    setupThreadId: setup,
    lastCheckAt: null,
    ownerThreadId: owner,
  };

  it.each([
    ["metric setup is running", { ...champion, outstandingSetupId: "s1" }, false, setup],
    ["a check has run", { ...champion, lastCheckAt: "2026-01-01T00:00:00.000Z" }, false, owner],
    ["a first check is running", champion, true, owner],
    ["nothing has run yet", champion, false, null],
  ] as const)("opens the right thread when %s", (_, input, running, expected) => {
    expect(championCurrentThreadId(input, running)).toBe(expected);
  });
});
