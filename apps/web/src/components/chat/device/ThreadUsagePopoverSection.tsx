import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthDiagnosticsReadScope,
  type ScopedThreadRef,
  type ThreadUsageStats,
  WS_METHODS,
} from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react";
import { type PointerEvent, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentSessionId,
} from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import {
  buildSawtoothGeometry,
  cacheHitFraction,
  createThreadUsageStatsCoordinator,
  formatTokenCount,
  maskThreadUsageStats,
  quotaBars,
  type QuotaBarRow,
  type SawtoothGeometry,
  sawtoothHoverReadout,
  type ShareTone,
  type ThreadUsageStatsCacheEntry,
  usageBreakdownLines,
  usageShareModel,
} from "./threadUsagePopover.logic";

const threadUsageStatsRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:thread-usage-stats-read",
  tag: WS_METHODS.threadGetUsageStats,
});

const statsCoordinator = createThreadUsageStatsCoordinator();

export interface ThreadUsageStatsState {
  readonly stats: ThreadUsageStats | null;
  readonly loading: boolean;
  readonly quotasLoading: boolean;
  /** Reads the thread's usage afresh; called as the popover opens, never during turns. */
  readonly refresh: () => void;
}

export function useThreadUsageStats(thread: ScopedThreadRef | null): ThreadUsageStatsState {
  const read = useAtomCommand(threadUsageStatsRead, { reportFailure: false });
  const canReadDiagnostics = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthDiagnosticsReadScope,
  );
  const sessionId = useEnvironmentSessionId(thread?.environmentId ?? null);
  const key = thread ? `${thread.environmentId}:${sessionId ?? ""}:${thread.threadId}` : null;
  const [fetched, setFetched] = useState<ThreadUsageStatsCacheEntry | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [quotasLoadingKey, setQuotasLoadingKey] = useState<string | null>(null);
  const stats = statsCoordinator.visibleStats(key, fetched, canReadDiagnostics);
  const refresh = () => {
    if (thread === null || key === null) return;
    void statsCoordinator.refresh({
      key,
      canReadDiagnostics: () =>
        readEnvironmentScope(thread.environmentId, AuthDiagnosticsReadScope),
      read: (includeQuotas) =>
        read({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId, includeQuotas },
        }),
      onLoadingChange: (loading) => {
        setLoadingKey((current) => (loading ? key : current === key ? null : current));
      },
      onQuotasLoadingChange: (loading) => {
        setQuotasLoadingKey((current) => (loading ? key : current === key ? null : current));
      },
      onStats: (entry) => {
        setFetched(entry);
      },
      onStripQuotas: (strippedKey) => {
        setFetched((current) =>
          current !== null && current.key === strippedKey
            ? { key: current.key, stats: maskThreadUsageStats(current.stats, false)! }
            : current,
        );
      },
    });
  };
  return {
    stats,
    loading: key !== null && loadingKey === key,
    quotasLoading: key !== null && quotasLoadingKey === key,
    refresh,
  };
}

const SHARE_TONE_BG: Record<ShareTone, string> = {
  cached: "bg-info",
  fresh: "bg-success",
  output: "bg-warning",
  helpers: "bg-guest",
};

function ContextSawtoothCard(props: {
  geometry: SawtoothGeometry;
  stats: ThreadUsageStats;
  currentContextTokens: number | null;
  compactAtTokens: number | null;
  compactionShare: number | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const { geometry, stats, currentContextTokens, compactAtTokens, compactionShare } = props;
  const hoveredPoint = hoverIndex !== null ? (geometry.points[hoverIndex] ?? null) : null;
  const hoverReadout = hoveredPoint ? sawtoothHoverReadout(hoveredPoint, resolve) : null;
  const cacheHit = cacheHitFraction(stats.thread.totals);
  const lastPoint = geometry.points[geometry.points.length - 1]!;
  const activePoint = hoveredPoint ?? lastPoint;
  const liveTokens = currentContextTokens ?? lastPoint.turn.contextTokens;
  const compactionPct =
    compactionShare !== null ? Math.min(100, Math.max(0, Math.round(compactionShare * 100))) : null;

  const updateHover = (event: PointerEvent<SVGSVGElement>) => {
    const svg = event.currentTarget;
    const ctm = svg.getScreenCTM();
    let relX: number;
    if (ctm) {
      const pt = svg.createSVGPoint();
      pt.x = event.clientX;
      pt.y = event.clientY;
      relX = pt.matrixTransform(ctm.inverse()).x;
    } else {
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0) return;
      relX = ((event.clientX - rect.left) / rect.width) * geometry.width;
    }
    let bestIndex = 0;
    let bestDist = Infinity;
    for (let idx = 0; idx < geometry.points.length; idx += 1) {
      const dist = Math.abs(geometry.points[idx]!.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIndex = idx;
      }
    }
    setHoverIndex(bestIndex);
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 py-2">
      <div className="flex min-h-4 items-baseline justify-between gap-2 font-mono text-2xs tabular-nums">
        {hoverReadout ? (
          <>
            <span className="min-w-0 truncate text-foreground">
              <span className="text-muted-foreground">{hoverReadout.stepLabel} · </span>
              <span className="font-semibold">{hoverReadout.contextText}</span>
              {hoverReadout.cacheText ? (
                <span className="text-muted-foreground"> · {hoverReadout.cacheText}</span>
              ) : null}
            </span>
            {hoverReadout.badge ? (
              <span
                className={
                  hoverReadout.badge.tone === "warning"
                    ? "shrink-0 text-warning"
                    : hoverReadout.badge.tone === "fresh"
                      ? "shrink-0 text-success"
                      : "shrink-0 text-muted-foreground"
                }
              >
                {hoverReadout.badge.text}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="min-w-0 truncate text-foreground">
              <span className="text-muted-foreground">
                {gt("Now", { $context: "current context size label" })}{" "}
              </span>
              <span className="font-semibold">{formatTokenCount(liveTokens)}</span>
              {compactAtTokens !== null && compactAtTokens > 0 ? (
                <span className="text-muted-foreground">/{formatTokenCount(compactAtTokens)}</span>
              ) : null}
              {cacheHit !== null ? (
                <>
                  <span className="text-muted-foreground"> · </span>
                  <T>
                    <span className="font-semibold">
                      <Var>{Math.round(cacheHit * 100)}</Var>%
                    </span>
                    <span className="text-muted-foreground"> cache</span>
                  </T>
                </>
              ) : null}
            </span>
            {compactionPct !== null ? (
              <span
                className={
                  compactionPct >= 90 ? "shrink-0 text-warning" : "shrink-0 text-muted-foreground"
                }
              >
                {gt("{percent}% to compact", { percent: compactionPct })}
              </span>
            ) : null}
          </>
        )}
      </div>

      {geometry.floorWarning ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="cursor-default truncate font-mono text-3xs tabular-nums text-warning">
                {geometry.floorWarning.text}
              </div>
            }
          />
          <TooltipPopup side="left">
            {gt(
              "After the last compaction, context stayed at {floor} ({share}% of the {limit} compact line), leaving little headroom before the next compaction.",
              {
                floor: formatTokenCount(geometry.floorWarning.floorTokens),
                share: geometry.floorWarning.sharePercent,
                limit: formatTokenCount(geometry.floorWarning.compactAtTokens),
              },
            )}
          </TooltipPopup>
        </Tooltip>
      ) : null}

      <svg
        className="block h-[76px] w-full cursor-crosshair overflow-visible"
        viewBox={`0 0 ${geometry.width} ${geometry.height}`}
        role="img"
        aria-label={gt("Context size and cache hit across turns")}
        onPointerMove={updateHover}
        onPointerLeave={() => setHoverIndex(null)}
      >
        {geometry.threshold ? (
          <g>
            <line
              x1={0}
              x2={geometry.width}
              y1={geometry.threshold.y}
              y2={geometry.threshold.y}
              className="stroke-warning/55"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            <text
              x={2}
              y={Math.max(9, geometry.threshold.y - 3)}
              textAnchor="start"
              className="fill-warning/80 font-mono text-3xs"
            >
              {geometry.threshold.label}
            </text>
          </g>
        ) : null}

        <path d={geometry.cachedAreaPath} className="fill-info/22" />
        {geometry.hasFreshBand ? (
          <path d={geometry.freshAreaPath} className="fill-success/45" />
        ) : null}
        <path
          d={geometry.totalLinePath}
          fill="none"
          className="stroke-info"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />

        {geometry.compactions.map((drop) => (
          <g key={drop.index}>
            <line
              x1={drop.x}
              x2={drop.x}
              y1={drop.y}
              y2={geometry.plotBottom}
              className="stroke-foreground/25"
              strokeWidth={1}
              strokeDasharray="2 2"
            />
            <circle
              cx={drop.x}
              cy={drop.y}
              r={3}
              className="fill-popover stroke-foreground"
              strokeWidth={1.5}
            />
          </g>
        ))}

        {geometry.compactions.length > 0 && geometry.compactions.length <= 6
          ? geometry.cycles
              .filter((cycle) => cycle.width >= 26)
              .map((cycle) => (
                <text
                  key={cycle.endIndex}
                  x={cycle.centerX}
                  y={geometry.plotBottom - 3}
                  textAnchor="middle"
                  className="pointer-events-none fill-foreground/45 font-mono text-3xs tabular-nums"
                >
                  {cycle.turns}
                </text>
              ))
          : null}

        {geometry.recalls.map((mark) => (
          <polygon
            key={mark.index}
            points={`${mark.x},${mark.y - 3.5} ${mark.x + 3.5},${mark.y} ${mark.x},${mark.y + 3.5} ${mark.x - 3.5},${mark.y}`}
            className="fill-warning"
          />
        ))}

        {hoveredPoint ? (
          <line
            x1={hoveredPoint.x}
            x2={hoveredPoint.x}
            y1={geometry.plotTop}
            y2={geometry.plotBottom}
            className="stroke-foreground/30"
            strokeWidth={1}
          />
        ) : null}

        <circle
          cx={activePoint.x}
          cy={activePoint.yTotal}
          r={3}
          className="fill-foreground stroke-popover"
          strokeWidth={1.5}
        />
      </svg>

      <div className="flex items-center justify-between gap-2 text-3xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className="inline-block size-1.5 shrink-0 rounded-xs bg-info" />
            {gt("Cached", { $context: "prompt cache read legend" })}
          </span>
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className="inline-block size-1.5 shrink-0 rounded-xs bg-success" />
            {gt("Fresh", { $context: "uncached input legend" })}
          </span>
          {geometry.compactions.length > 0 ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="inline-block size-2 shrink-0 rounded-full border border-foreground" />
              {gt("Compact", { $context: "compaction marker legend" })}
            </span>
          ) : null}
          {geometry.recalls.length > 0 ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap">
              <span className="inline-block size-1.5 shrink-0 rotate-45 bg-warning" />
              {gt("Recall", { $context: "context recall marker legend" })}
            </span>
          ) : null}
        </div>
        {geometry.avgTurnsPerCompaction !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="shrink-0 cursor-default font-mono tabular-nums">
                  {gt("~{count}/compact", { count: geometry.avgTurnsPerCompaction })}
                </span>
              }
            />
            <TooltipPopup side="left">
              {gt(
                "{total, plural, one {{total} turn total} other {{total} turns total}} · {avg, plural, one {avg {avg} turn between compactions} other {avg {avg} turns between compactions}}",
                { total: stats.turnCount, avg: geometry.avgTurnsPerCompaction },
              )}
            </TooltipPopup>
          </Tooltip>
        ) : (
          <span className="shrink-0 font-mono tabular-nums">
            {gt("{count, plural, one {{count} turn} other {{count} turns}}", {
              count: stats.turnCount,
            })}
          </span>
        )}
      </div>
    </div>
  );
}

function QuotaBulletRow(props: { row: QuotaBarRow }) {
  const [hovered, setHovered] = useState(false);
  const { row } = props;
  const showSplit = hovered && row.splitText !== null;
  const threadRoundedRight = row.helpersWidthPct <= 0;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className="flex flex-col gap-1"
            onPointerEnter={() => setHovered(true)}
            onPointerLeave={() => setHovered(false)}
          >
            <div className="flex items-baseline justify-between gap-2 text-2xs">
              <span className="min-w-0 truncate font-medium text-foreground">{row.label}</span>
              <span className="shrink-0 font-mono tabular-nums text-foreground">
                {showSplit ? (
                  row.splitText
                ) : (
                  <>
                    {row.totalText} <span className="text-muted-foreground">{row.usedText}</span>
                  </>
                )}
              </span>
            </div>
            <div className="relative h-[7px] w-full overflow-hidden rounded-full bg-foreground/10">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-foreground/22"
                style={{ width: `${row.usedWidthPct}%` }}
              />
              {row.threadWidthPct > 0 ? (
                <div
                  className={
                    threadRoundedRight
                      ? "absolute inset-y-0 rounded-l-xs rounded-r-full bg-info"
                      : "absolute inset-y-0 rounded-xs bg-info"
                  }
                  style={{
                    left: `${row.threadLeftPct}%`,
                    width: `${row.threadWidthPct}%`,
                  }}
                />
              ) : null}
              {row.helpersWidthPct > 0 ? (
                <div
                  className="absolute inset-y-0 rounded-r-full bg-guest"
                  style={{
                    left: `${row.helpersLeftPct}%`,
                    width: `${row.helpersWidthPct}%`,
                  }}
                />
              ) : null}
            </div>
          </div>
        }
      />
      <TooltipPopup side="left">{row.hint}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Context sawtooth sparkline, stacked effective-spend/usage share bar, and nested weekly quota
 * bullet bars. Falls back cleanly to a compact readout before turn history or spend exists.
 */
export function ThreadUsagePopoverSection(props: {
  state: ThreadUsageStatsState;
  currentContextTokens: number | null;
  compactAtTokens: number | null;
  compactionShare: number | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [hoveredSegment, setHoveredSegment] = useState<ShareTone | null>(null);
  const { stats, loading, quotasLoading } = props.state;
  const geometry = stats
    ? buildSawtoothGeometry(
        {
          turns: stats.turns,
          compactAtTokens: props.compactAtTokens,
          currentContextTokens: props.currentContextTokens,
          turnCount: stats.turnCount,
        },
        resolve,
      )
    : null;
  const share = stats ? usageShareModel(stats, resolve) : { kind: "empty" as const };
  const quotas = stats ? quotaBars(stats.quotas, resolve) : [];
  const activeSegment =
    share.kind !== "empty" && hoveredSegment !== null
      ? (share.segments.find((segment) => segment.id === hoveredSegment) ?? null)
      : null;

  return (
    <div
      className="flex flex-col gap-3 transition-opacity duration-150 data-stale:opacity-60"
      data-stale={(loading && stats !== null) || undefined}
      aria-busy={loading || undefined}
    >
      {geometry && stats ? (
        <ContextSawtoothCard
          geometry={geometry}
          stats={stats}
          currentContextTokens={props.currentContextTokens}
          compactAtTokens={props.compactAtTokens}
          compactionShare={props.compactionShare}
        />
      ) : null}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2 text-2xs">
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="cursor-default font-medium text-muted-foreground">
                  {share.kind !== "empty" ? share.title : gt("Effective spend")}
                </span>
              }
            />
            {stats ? (
              <TooltipPopup side="left">
                <span className="flex flex-col">
                  <span className="text-muted-foreground">
                    {share.kind === "unpriced"
                      ? gt("Raw token totals for this thread (model has no rate entry yet)")
                      : gt("API-equivalent spend and the uncached input tokens that cost the same")}
                  </span>
                  {usageBreakdownLines(stats, resolve).map((line) => (
                    <span key={line} className="tabular-nums">
                      {line}
                    </span>
                  ))}
                </span>
              </TooltipPopup>
            ) : null}
          </Tooltip>
          <span className="shrink-0 font-mono tabular-nums text-foreground">
            {share.kind !== "empty" ? (
              activeSegment ? (
                <>
                  {activeSegment.hoverPrimary}{" "}
                  <span className="text-muted-foreground">{activeSegment.hoverSecondary}</span>
                </>
              ) : (
                <>
                  {share.totalPrimary}{" "}
                  <span className="text-muted-foreground">{share.totalSecondary}</span>
                </>
              )
            ) : loading ? (
              <span className="text-muted-foreground">{gt("reading…")}</span>
            ) : (
              <span className="text-muted-foreground">-</span>
            )}
          </span>
        </div>

        {share.kind !== "empty" && share.segments.length > 0 ? (
          <>
            <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-sm bg-foreground/8">
              {share.segments.map((segment) => {
                const dimmed = hoveredSegment !== null && hoveredSegment !== segment.id;
                return (
                  <div
                    key={segment.id}
                    className={`h-full min-w-1 cursor-pointer rounded-xs transition-opacity duration-100 ${SHARE_TONE_BG[segment.id]} ${dimmed ? "opacity-35" : "opacity-100"}`}
                    style={{ flex: `${segment.share} 1 0` }}
                    onPointerEnter={() => setHoveredSegment(segment.id)}
                    onPointerLeave={() => setHoveredSegment(null)}
                  />
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs">
              {share.segments.map((segment) => {
                const active = hoveredSegment === segment.id;
                return (
                  <span
                    key={segment.id}
                    className={
                      active
                        ? "inline-flex cursor-default items-center gap-1 text-foreground"
                        : "inline-flex cursor-default items-center gap-1 text-muted-foreground hover:text-foreground"
                    }
                    onPointerEnter={() => setHoveredSegment(segment.id)}
                    onPointerLeave={() => setHoveredSegment(null)}
                  >
                    <span
                      className={`inline-block size-1.5 shrink-0 rounded-xs ${SHARE_TONE_BG[segment.id]}`}
                    />
                    <span>{segment.label}</span>
                    <span className="font-mono tabular-nums text-foreground">
                      {segment.shortValue}
                    </span>
                  </span>
                );
              })}
            </div>
          </>
        ) : null}
      </div>

      {quotas.length > 0 ? (
        <>
          <div className="h-px bg-border/75" />
          <div
            className="flex flex-col gap-2 transition-opacity duration-150 data-stale:opacity-60"
            data-stale={quotasLoading || undefined}
          >
            <div className="flex items-baseline justify-between gap-2 text-2xs">
              <span className="font-medium text-muted-foreground">{gt("Est. weekly quota")}</span>
              <span className="font-mono text-muted-foreground">{gt("slice of week used")}</span>
            </div>
            <div className="flex flex-col gap-2">
              {quotas.map((row) => (
                <QuotaBulletRow key={row.label} row={row} />
              ))}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
