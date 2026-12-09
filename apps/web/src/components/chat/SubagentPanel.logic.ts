import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import {
  parkedWaitKindLabel,
  parkedWaitWakesOn,
  type ParkedWaitKindLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  AGENT_ROLE_TITLE_LABEL,
  type AgentRole,
  type OrchestrationV2ParkedWait,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadStanding,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, type Msg, plural, part } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";

/** One thing the thread waits on that is not a subagent row of the panel. */
export interface PanelWait {
  readonly item: PendingBackgroundWorkItem;
  readonly awaited: boolean;
  readonly startedAtMs: number | null;
  readonly task: OrchestrationV2PendingBackgroundTask | undefined;
  readonly role?: AgentRole | undefined;
}

export type PanelWaitKind = "agent" | "watch" | "command";

/** Which panel section and header count a wait belongs to. */
export function panelWaitKind(group: PendingBackgroundWorkItem["group"]): PanelWaitKind {
  switch (group) {
    case "subagent":
      return "agent";
    case "thread":
    case "pull_request":
    case "build_item":
    case "landing":
      return "watch";
    default:
      return "command";
  }
}

export interface PanelSummaryCounts {
  /** Delegated subagents in the panel, live and recently finished, plus provider-native agents. */
  readonly subagents: number;
  readonly working: number;
  readonly stalled: number;
  readonly approval?: number;
  readonly input?: number;
  readonly recent?: number;
  readonly watches: number;
  readonly commands: number;
  /** Waits that do not hold the thread; never counted as working. */
  readonly parked?: number;
  /** The server answered where the thread stands; older servers keep today's wording. */
  readonly hasStanding: boolean;
}

export interface PanelSummaryPart {
  readonly text: string;
  readonly tone: "default" | "quiet" | "stalled" | "attention" | "input" | "parked";
}

/** The header's words: the first part reads at full weight, the rest quietly, a stall in amber. */
export function panelSummaryParts(
  counts: PanelSummaryCounts,
  resolve: MessageResolver = m,
): ReadonlyArray<PanelSummaryPart> {
  const approval = counts.approval ?? 0;
  const input = counts.input ?? 0;
  const recent = counts.recent ?? 0;
  const parts: Array<{ text: string; tone: PanelSummaryPart["tone"] }> = [];
  if (counts.hasStanding) {
    // A stalled or attention-only child is counted on its own, not as a second plain subagent.
    const idle = counts.subagents - counts.stalled;
    const onlyAttention =
      counts.working === 0 && counts.stalled === 0 && counts.subagents === approval + input;
    if (counts.working > 0)
      parts.push({
        text: resolve(
          msg`${plural({ count: counts.working }, { one: part`${{ count: counts.working }} subagent working`, other: part`${{ count: counts.working }} subagents working` })}`,
        ),
        tone: "quiet",
      });
    else if (idle > 0 && !onlyAttention)
      parts.push({
        text: resolve(
          msg`${plural({ count: idle }, { one: part`${{ count: idle }} subagent`, other: part`${{ count: idle }} subagents` })}`,
        ),
        tone: "quiet",
      });
  } else {
    if (counts.subagents > 0)
      parts.push({
        text: resolve(
          msg`${plural({ count: counts.subagents }, { one: part`${{ count: counts.subagents }} subagent`, other: part`${{ count: counts.subagents }} subagents` })}`,
        ),
        tone: "quiet",
      });
    if (counts.working > 0)
      parts.push({
        text: resolve(msg`${{ count: counts.working }} working`),
        tone: "quiet",
      });
  }
  if (approval > 0)
    parts.push({
      text: resolve(msg`${{ count: approval }} needs approval`),
      tone: "attention",
    });
  if (input > 0)
    parts.push({
      text: resolve(msg`${{ count: input }} needs input`),
      tone: "input",
    });
  if (counts.stalled > 0)
    parts.push({
      text: resolve(msg`${{ count: counts.stalled }} stalled`),
      tone: "stalled",
    });
  if (counts.working === 0 && counts.stalled === 0 && approval === 0 && input === 0 && recent > 0) {
    parts.push({
      text: resolve(msg`${{ count: recent }} just finished`),
      tone: "quiet",
    });
  }
  if (counts.watches > 0)
    parts.push({
      text: resolve(
        msg`${plural({ count: counts.watches }, { one: part`${{ count: counts.watches }} watch`, other: part`${{ count: counts.watches }} watches` })}`,
      ),
      tone: "quiet",
    });
  if (counts.commands > 0)
    parts.push({
      text: resolve(
        msg`${plural({ count: counts.commands }, { one: part`${{ count: counts.commands }} command`, other: part`${{ count: counts.commands }} commands` })}`,
      ),
      tone: "quiet",
    });
  if ((counts.parked ?? 0) > 0)
    parts.push({
      text: resolve(msg`${{ count: counts.parked }} waiting`),
      tone: "parked",
    });
  return parts.map((part, index) =>
    index === 0 && part.tone === "quiet" ? { ...part, tone: "default" } : part,
  );
}

/** Strips redundant provider-slug prefixes (e.g. "openai-codex/") when the provider icon sits beside the name. */
export function compactSubagentModelLabel(label: string): string {
  const slash = label.lastIndexOf("/");
  const trimmed = slash >= 0 ? label.slice(slash + 1).trim() : label.trim();
  return trimmed || label;
}

const ROLE_TITLE_PREFIXES: ReadonlyArray<readonly [string, AgentRole]> = [
  ...(Object.entries(AGENT_ROLE_TITLE_LABEL) as Array<[AgentRole, string]>).map(
    ([role, label]) => [label.toLowerCase(), role] as const,
  ),
  ["ticket reviewer", "reviewer"],
  ["spec reviewer", "reviewer"],
];

const ROLE_TITLE_SEPARATOR = /^\s*(?:·|:|–|—|-)\s+/;

/** Recovers a subagent's role from its "<Role> · <topic>" title when its child shell is unloaded. */
export function inferSubagentRoleFromTitle(title: string): AgentRole | undefined {
  const trimmed = title.trimStart();
  const lower = trimmed.toLowerCase();
  for (const [prefix, role] of ROLE_TITLE_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const rest = trimmed.slice(prefix.length);
    if (rest.length === 0 || ROLE_TITLE_SEPARATOR.test(rest)) {
      return role;
    }
  }
  return undefined;
}

export function latestFinishedCompletedAt(
  finished: ReadonlyArray<{ readonly completedAt: DateTime.Utc | null }>,
): string | null {
  let latest: DateTime.Utc | null = null;
  let latestMs = -Infinity;
  for (const subagent of finished) {
    if (subagent.completedAt === null) continue;
    const ms = DateTime.toEpochMillis(subagent.completedAt);
    if (ms > latestMs) {
      latestMs = ms;
      latest = subagent.completedAt;
    }
  }
  return latest === null ? null : DateTime.formatIso(latest);
}

export interface PanelWaitsOnYou {
  readonly number: number;
  readonly ref: string;
  readonly need: "acceptance";
}

/** The standing identifies the person-only acceptance wait. */
export function panelWaitsOnYou(input: {
  readonly standing: OrchestrationV2ThreadStanding | undefined;
}): PanelWaitsOnYou | null {
  const waits = input.standing?.waitsOnPerson;
  if (waits?.need === "acceptance") {
    return { number: waits.number, ref: waits.ref ?? `#${waits.number}`, need: waits.need };
  }
  return null;
}

export function waitsOnYouText(waits: PanelWaitsOnYou): string {
  return `${waits.ref} awaits your acceptance`;
}

/** A stalled child the panel has no row for (it sits below a direct child) still gets one. */
export function stalledChildWithoutRow(
  stalled: OrchestrationV2ThreadStanding["stalled"],
  rowThreadIds: ReadonlyArray<ThreadId>,
) {
  return stalled !== undefined && !rowThreadIds.includes(stalled.childThreadId) ? stalled : null;
}

/**
 * The children the panel already shows a row for: live shells, plus agent waits that name their
 * child. A stalled child among them must not get a second row or a second count.
 */
export function panelRowThreadIds(
  subagentIds: ReadonlyArray<ThreadId>,
  agentWaits: ReadonlyArray<Pick<PanelWait, "item">>,
): ReadonlyArray<ThreadId> {
  return [
    ...subagentIds,
    ...agentWaits.flatMap((wait) =>
      wait.item.childThreadId === undefined ? [] : [wait.item.childThreadId],
    ),
  ];
}

export interface SubagentPanelFoldState {
  readonly threadKey: string;
  readonly defaultOpen: boolean;
  /** User's explicit toggle for this viewing, or null when following defaultOpen. */
  readonly manualOpen: boolean | null;
  readonly finishedDrawerOpen: boolean;
}

export function initialSubagentPanelFoldState(
  threadKey: string,
  defaultOpen: boolean,
): SubagentPanelFoldState {
  return {
    threadKey,
    defaultOpen,
    manualOpen: null,
    finishedDrawerOpen: false,
  };
}

/**
 * Resets ephemeral fold overrides when switching threads or when the panel's natural state flips
 * between active/recently-finished work and settled history, while keeping the list open if the
 * user explicitly opened the finished drawer during the recent-finished hold.
 */
export function reconcileSubagentPanelFoldState(
  state: SubagentPanelFoldState,
  next: {
    readonly threadKey: string;
    readonly defaultOpen: boolean;
  },
): SubagentPanelFoldState {
  if (state.threadKey !== next.threadKey) {
    return initialSubagentPanelFoldState(next.threadKey, next.defaultOpen);
  }
  if (state.defaultOpen === next.defaultOpen) {
    return state;
  }
  if (!next.defaultOpen && state.finishedDrawerOpen && state.manualOpen !== false) {
    return {
      threadKey: next.threadKey,
      defaultOpen: false,
      manualOpen: true,
      finishedDrawerOpen: false,
    };
  }
  return {
    threadKey: next.threadKey,
    defaultOpen: next.defaultOpen,
    manualOpen: null,
    finishedDrawerOpen: false,
  };
}

export function toggleSubagentPanelOpen(
  state: SubagentPanelFoldState,
  nextOpen: boolean,
): SubagentPanelFoldState {
  return {
    ...state,
    manualOpen: nextOpen,
    finishedDrawerOpen: nextOpen ? state.finishedDrawerOpen : false,
  };
}

export function toggleFinishedSubagentsDrawer(
  state: SubagentPanelFoldState,
): SubagentPanelFoldState {
  return {
    ...state,
    finishedDrawerOpen: !state.finishedDrawerOpen,
  };
}

interface SubagentPanelHeaderInput {
  readonly subagentRows: number;
  readonly finishedCount: number;
  readonly watchCount: number;
  readonly parkedCount: number;
  readonly hasStalled: boolean;
}

function subagentPanelHasHeader(input: SubagentPanelHeaderInput): boolean {
  return (
    input.subagentRows + input.watchCount > 1 ||
    input.finishedCount > 0 ||
    input.watchCount > 0 ||
    input.parkedCount > 0 ||
    input.hasStalled
  );
}

/** Whether the recent-finished hold timer should tick while the tab is visible. */
export function isSubagentRecentTimerVisible(
  input: SubagentPanelHeaderInput & { readonly manualOpen: boolean | null },
): boolean {
  return !subagentPanelHasHeader(input) || input.manualOpen !== false;
}

export interface SubagentPanelPresentation {
  readonly header: boolean;
  readonly defaultOpen: boolean;
  readonly open: boolean;
  /** True only when a settled-only panel is opened (or being closed) by the user. */
  readonly finishedUnfolded: boolean;
}

export function deriveSubagentPanelPresentation(
  input: SubagentPanelHeaderInput & {
    readonly hasActiveWork: boolean;
    readonly hasRecentFinished: boolean;
    readonly manualOpen: boolean | null;
  },
): SubagentPanelPresentation {
  const header = subagentPanelHasHeader(input);
  const defaultOpen = input.hasActiveWork || input.hasRecentFinished;
  const open = !header ? true : (input.manualOpen ?? defaultOpen);
  const settledOnly = !input.hasActiveWork && !input.hasRecentFinished;
  // Keep unfolded false during auto-collapse so older rows never flash inside the closing box.
  const finishedUnfolded = header && settledOnly && input.manualOpen !== null;
  return {
    header,
    defaultOpen,
    open,
    finishedUnfolded,
  };
}

export interface SubagentPanelSectionsInput {
  readonly activeSubagentCount: number;
  readonly recentFinishedCount: number;
  readonly settledFinishedCount: number;
  readonly watchCount: number;
  readonly parkedCount: number;
  readonly open: boolean;
  readonly finishedUnfolded: boolean;
  readonly finishedDrawerOpen: boolean;
}

export interface SubagentPanelSections {
  readonly hasPrimarySubagentRows: boolean;
  readonly settledOpen: boolean;
  readonly visibleSubagentRows: number;
  /** Row count for the top subagent subheading (excludes rows shown under the inline Earlier finished divider). */
  readonly subagentHeadingCount: number;
  readonly hasVisibleSubagentSection: boolean;
  readonly sectioned: boolean;
  /** True when the subagent section needs its top heading (either 2+ top-level sections or split with Earlier finished). */
  readonly showSubagentsHeading: boolean;
  readonly showEarlierToggle: boolean;
  readonly headerFinishedCount: number;
  readonly showInlineEarlierDivider: boolean;
}

export function deriveSubagentPanelSections(
  input: SubagentPanelSectionsInput,
): SubagentPanelSections {
  const primarySubagentRows = input.activeSubagentCount + input.recentFinishedCount;
  const hasPrimarySubagentRows = primarySubagentRows > 0;
  const settledOpen =
    input.settledFinishedCount > 0 && (input.finishedUnfolded || input.finishedDrawerOpen);
  const visibleSubagentRows = primarySubagentRows + (settledOpen ? input.settledFinishedCount : 0);
  const hasVisibleSubagentSection = visibleSubagentRows > 0;
  const sectioned =
    [hasVisibleSubagentSection, input.watchCount > 0, input.parkedCount > 0].filter(Boolean)
      .length > 1;
  const showEarlierToggle = input.open && !input.finishedUnfolded && input.settledFinishedCount > 0;
  const headerFinishedCount = showEarlierToggle
    ? input.recentFinishedCount
    : input.recentFinishedCount + input.settledFinishedCount;
  const showInlineEarlierDivider =
    hasPrimarySubagentRows && !input.finishedUnfolded && input.settledFinishedCount > 0;
  const showSubagentsHeading = sectioned || (showInlineEarlierDivider && settledOpen);
  const subagentHeadingCount = hasPrimarySubagentRows ? primarySubagentRows : visibleSubagentRows;
  return {
    hasPrimarySubagentRows,
    settledOpen,
    visibleSubagentRows,
    subagentHeadingCount,
    hasVisibleSubagentSection,
    sectioned,
    showSubagentsHeading,
    showEarlierToggle,
    headerFinishedCount,
    showInlineEarlierDivider,
  };
}

const SLIPJAY_OP_ID_PATTERN = /^op_([0-9a-z]+)_([0-9a-f]{8,})$/i;
const LONG_OP_ID_PATTERN = /^op_[0-9a-z_-]{14,}$/i;
const LEADING_LANDING_PREFIX = /^landing\s+/i;

/** Shortens raw SlipJay operation IDs (e.g. op_00mx6eppgt_<hash>) for single-line display. */
export function compactOperationId(value: string): string {
  const trimmed = value.trim();
  const segmented = SLIPJAY_OP_ID_PATTERN.exec(trimmed);
  if (segmented !== null) {
    return `op_${segmented[1]}…`;
  }
  if (LONG_OP_ID_PATTERN.test(trimmed)) {
    return `${trimmed.slice(0, 11)}…`;
  }
  return trimmed;
}

const PARKED_WAIT_KIND_LABEL = {
  Release: msg({ context: "wait kind label for a production release" })`Release`,
  Time: msg({ context: "wait kind label for a scheduled timer" })`Time`,
  Thread: msg({ context: "wait kind label for a watched thread" })`Thread`,
  Forge: msg({ context: "wait kind label for a Forge work item" })`Forge`,
  Landing: msg({ context: "wait kind label for a branch landing" })`Landing`,
} satisfies Record<ParkedWaitKindLabel, string | Msg>;

const DAY_MS = 24 * 60 * 60 * 1_000;

function formatLocalizedCompactSpan(ms: number, resolve: MessageResolver): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) {
    return resolve(msg({ context: "minutes, abbreviated" })`${{ count: minutes }}m`);
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return resolve(msg({ context: "hours, abbreviated" })`${{ count: hours }}h`);
  }
  return resolve(msg({ context: "days, abbreviated" })`${{ count: Math.round(hours / 24) }}d`);
}

function formatLocalizedLongSpan(ms: number, resolve: MessageResolver): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) {
    return resolve(
      msg`${plural({ count: minutes }, { one: part`${{ count: minutes }} minute`, other: part`${{ count: minutes }} minutes` })}`,
    );
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return resolve(
      msg`${plural({ count: hours }, { one: part`${{ count: hours }} hour`, other: part`${{ count: hours }} hours` })}`,
    );
  }
  const days = Math.round(hours / 24);
  return resolve(
    msg`${plural({ count: days }, { one: part`${{ count: days }} day`, other: part`${{ count: days }} days` })}`,
  );
}

function formatFallbackMoment(iso: string, nowMs: number): string {
  const atMs = Date.parse(iso);
  if (Number.isNaN(atMs)) return iso;
  const time = { hour: "2-digit", minute: "2-digit", hour12: false } as const;
  const options: Intl.DateTimeFormatOptions =
    Math.abs(atMs - nowMs) < 6 * DAY_MS
      ? { weekday: "short", ...time }
      : { month: "short", day: "numeric", ...time };
  return new Intl.DateTimeFormat(undefined, options).format(atMs);
}

export interface ParkedWaitRowPresentation {
  readonly kind: ParkedWaitKindLabel;
  readonly kindLabel: string;
  readonly primary: string;
  readonly secondary: string | null;
  readonly timing: ReadonlyArray<string>;
  readonly tooltipTitle: string;
  readonly tooltipFacts: ReadonlyArray<string>;
  readonly tooltipNote: string | null;
}

export function formatParkedWaitRow(
  wait: OrchestrationV2ParkedWait,
  nowMs: number,
  options: {
    readonly remoteEnvironmentLabel?: string | null;
    readonly formatUpcomingTime?: (isoDate: string) => string;
    readonly resolve?: MessageResolver;
  } = {},
): ParkedWaitRowPresentation {
  const resolve = options.resolve ?? m;
  const kind = parkedWaitKindLabel(wait);
  const kindLabel = resolve(PARKED_WAIT_KIND_LABEL[kind]);
  const remoteLabel = options.remoteEnvironmentLabel ?? null;
  const formatMoment = (isoDate: string) =>
    options.formatUpcomingTime?.(isoDate) || formatFallbackMoment(isoDate, nowMs);

  let primary = wait.title;
  let secondary: string | null = null;
  let tooltipWait = wait;
  let landingOperationIdFact: string | null = null;

  switch (wait.target.kind) {
    case "landing": {
      const stripped = wait.title.replace(LEADING_LANDING_PREFIX, "").trim();
      const cleanTitle = stripped || wait.title;
      const compactTitle = compactOperationId(cleanTitle);
      const isRawOp = /^op_/i.test(cleanTitle);
      if (wait.landingStage !== undefined) {
        primary = isRawOp ? wait.landingStage : compactTitle;
        secondary = isRawOp ? compactTitle : wait.landingStage;
      } else {
        primary = compactTitle;
      }
      if (cleanTitle !== wait.title) {
        tooltipWait = { ...wait, title: cleanTitle };
      }
      if (!cleanTitle.includes(wait.target.operationId)) {
        landingOperationIdFact = wait.target.operationId;
      }
      break;
    }
    case "production": {
      secondary = wait.landingStage ?? resolve(msg("Production"));
      break;
    }
    case "time": {
      break;
    }
    case "thread": {
      secondary = remoteLabel === null ? null : resolve(msg`on ${{ environment: remoteLabel }}`);
      break;
    }
    case "build_item": {
      secondary =
        wait.target.until === "unblocked"
          ? resolve(msg("until unblocked"))
          : resolve(msg("until landed or accepted"));
      break;
    }
  }

  const startedMs = Date.parse(wait.startedAt);
  const elapsedSpan = Number.isNaN(startedMs)
    ? null
    : formatLocalizedCompactSpan(Math.max(0, nowMs - startedMs), resolve);
  const timing: Array<string> = [];
  const tooltipFacts: Array<string> = [];

  if (landingOperationIdFact !== null) {
    tooltipFacts.push(landingOperationIdFact);
  }
  if (remoteLabel !== null) {
    tooltipFacts.push(resolve(msg`on ${{ environment: remoteLabel }}`));
  }
  if (elapsedSpan !== null) {
    tooltipFacts.push(resolve(msg`Waiting ${{ duration: elapsedSpan }}`));
  }

  if (wait.target.kind === "time") {
    const atMs = Date.parse(wait.target.at);
    const leftMs = Number.isNaN(atMs) ? null : atMs - nowMs;
    if (leftMs !== null && leftMs <= 0) {
      const wakingNow = resolve(msg("waking now"));
      timing.push(wakingNow);
      tooltipFacts.push(wakingNow);
    } else {
      if (leftMs !== null) {
        const inDuration = resolve(
          msg`in ${{ duration: formatLocalizedCompactSpan(leftMs, resolve) }}`,
        );
        timing.push(inDuration);
        tooltipFacts.push(inDuration);
      }
      const upcoming = options.formatUpcomingTime?.(wait.target.at);
      if (upcoming) timing.push(upcoming);
    }
  } else {
    if (elapsedSpan !== null) timing.push(elapsedSpan);
    if (wait.expectedAt !== undefined && !Number.isNaN(startedMs)) {
      const expectedMs = Date.parse(wait.expectedAt) - startedMs;
      if (!Number.isNaN(expectedMs)) {
        tooltipFacts.push(
          resolve(
            msg`expected within ${{ duration: formatLocalizedLongSpan(Math.max(0, expectedMs), resolve) }}`,
          ),
        );
      }
    }
    if (wait.givesUpAt !== undefined) {
      const inlineGivesUp = options.formatUpcomingTime?.(wait.givesUpAt);
      if (inlineGivesUp) {
        timing.push(resolve(msg`until ${{ time: inlineGivesUp }}`));
      }
      tooltipFacts.push(resolve(msg`gives up ${{ time: formatMoment(wait.givesUpAt) }}`));
    }
  }

  const tooltipTitle =
    wait.target.kind === "time"
      ? resolve(msg`Wakes ${{ moment: formatMoment(wait.target.at) }} to ${{ title: wait.title }}`)
      : parkedWaitWakesOn(tooltipWait, nowMs, resolve);

  const note = wait.note?.trim() ?? "";

  return {
    kind,
    kindLabel,
    primary,
    secondary,
    timing,
    tooltipTitle,
    tooltipFacts,
    tooltipNote: note === "" ? null : note,
  };
}
