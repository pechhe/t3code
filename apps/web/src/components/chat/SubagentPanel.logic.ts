import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import {
  AGENT_ROLE_TITLE_LABEL,
  type AgentRole,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadStanding,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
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
          msg("{count, plural, one {{count} subagent working} other {{count} subagents working}}", {
            count: counts.working,
          }),
        ),
        tone: "quiet",
      });
    else if (idle > 0 && !onlyAttention)
      parts.push({
        text: resolve(
          msg("{count, plural, one {{count} subagent} other {{count} subagents}}", { count: idle }),
        ),
        tone: "quiet",
      });
  } else {
    if (counts.subagents > 0)
      parts.push({
        text: resolve(
          msg("{count, plural, one {{count} subagent} other {{count} subagents}}", {
            count: counts.subagents,
          }),
        ),
        tone: "quiet",
      });
    if (counts.working > 0)
      parts.push({
        text: resolve(msg("{count} working", { count: counts.working })),
        tone: "quiet",
      });
  }
  if (approval > 0)
    parts.push({
      text: resolve(msg("{count} needs approval", { count: approval })),
      tone: "attention",
    });
  if (input > 0)
    parts.push({
      text: resolve(msg("{count} needs input", { count: input })),
      tone: "input",
    });
  if (counts.stalled > 0)
    parts.push({
      text: resolve(msg("{count} stalled", { count: counts.stalled })),
      tone: "stalled",
    });
  if (counts.working === 0 && counts.stalled === 0 && approval === 0 && input === 0 && recent > 0) {
    parts.push({
      text: resolve(msg("{count} just finished", { count: recent })),
      tone: "quiet",
    });
  }
  if (counts.watches > 0)
    parts.push({
      text: resolve(
        msg("{count, plural, one {{count} watch} other {{count} watches}}", {
          count: counts.watches,
        }),
      ),
      tone: "quiet",
    });
  if (counts.commands > 0)
    parts.push({
      text: resolve(
        msg("{count, plural, one {{count} command} other {{count} commands}}", {
          count: counts.commands,
        }),
      ),
      tone: "quiet",
    });
  if ((counts.parked ?? 0) > 0)
    parts.push({
      text: resolve(msg("{count} waiting", { count: counts.parked })),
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
