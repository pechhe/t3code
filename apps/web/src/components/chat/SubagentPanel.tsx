import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { isSubagentPausedByParentStop } from "@t3tools/client-runtime/state/subagentRuntime";
import type { SubagentStatus } from "@t3tools/client-runtime/state/threads";
import { removedDetailText } from "@t3tools/client-runtime/work-log/item-detail";
import {
  agentTaskTopic,
  type AgentRole,
  type OrchestrationV2ParkedWait,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadStanding,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, CircleXIcon } from "lucide-react";
import { Fragment, useState, type ComponentProps, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { useClientSettings } from "~/hooks/useSettings";
import { useSubagentStatus, useThreadShell } from "~/state/entities";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { projectIconColorClassName } from "~/projectIconColors";
import { AGENT_ROLE_PRESENTATION } from "../AgentRoleChip";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Button } from "../ui/button";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { ComposerBanner } from "./ComposerBanner";
import {
  ComposerDelegatedRequestSource,
  DelegatedRequestContext,
} from "./ComposerDelegatedRequestSource";
import { SubagentModelMeta } from "./SubagentModelMeta";
import {
  SUBAGENT_STATUS_PRESENTATION,
  subagentFinishedOutcome,
} from "./subagentStatusPresentation";
import {
  deriveSubagentPanelPresentation,
  deriveSubagentPanelSections,
  inferSubagentRoleFromTitle,
  initialSubagentPanelFoldState,
  isSubagentRecentTimerVisible,
  latestFinishedCompletedAt,
  panelRowThreadIds,
  panelSummaryParts,
  panelWaitKind,
  panelWaitsOnYou,
  reconcileSubagentPanelFoldState,
  stalledChildWithoutRow,
  toggleFinishedSubagentsDrawer,
  toggleSubagentPanelOpen,
  type PanelWait,
} from "./SubagentPanel.logic";
import { useSettledFinished } from "./useSettledFinished";
import {
  PanelSubheading,
  ParkedWaitRow,
  StalledStatus,
  WaitRow,
  WaitsOnYouRow,
  type PanelLinkHandlers,
} from "./WaitingPanelRows";
import { subagentSummaryLine } from "./V2LifecycleRow.logic";

const HOVER_CARD_DELAY_MS = 200;

function SubagentRoleLabel(props: {
  readonly role: AgentRole;
  readonly settled?: boolean;
  readonly hasTopic?: boolean;
}) {
  const presentation = AGENT_ROLE_PRESENTATION[props.role];
  return (
    <>
      <span
        className={cn(
          "flex-none font-medium",
          projectIconColorClassName(presentation.tint),
          props.settled &&
            "opacity-80 transition-opacity duration-100 group-hover/subagent:opacity-100",
        )}
      >
        {presentation.label}
      </span>
      {props.hasTopic === false ? null : (
        <span aria-hidden className="mx-1.5 flex-none text-muted-foreground/40">
          ·
        </span>
      )}
    </>
  );
}

function SubagentLiveStatusMark(props: {
  readonly status: SubagentStatus | null;
  readonly stalled: boolean;
}) {
  const toneClass = props.stalled
    ? "text-warning-foreground"
    : props.status !== null
      ? SUBAGENT_STATUS_PRESENTATION[props.status].className
      : "text-muted-foreground/50";
  return (
    <span
      aria-hidden
      className={cn("inline-flex w-3.5 flex-none items-center justify-center", toneClass)}
    >
      <span className="size-1.5 rounded-full bg-current" />
    </span>
  );
}

function SubagentFinishedStatusMark(props: { readonly status: string }) {
  if (props.status === "completed") {
    return (
      <span aria-hidden className="inline-flex w-3.5 flex-none items-center justify-center">
        <CheckIcon className="size-3 text-success-foreground/85" />
      </span>
    );
  }
  if (props.status === "failed") {
    return (
      <span aria-hidden className="inline-flex w-3.5 flex-none items-center justify-center">
        <CircleXIcon className="size-3 text-destructive" />
      </span>
    );
  }
  return (
    <span aria-hidden className="inline-flex w-3.5 flex-none items-center justify-center">
      <span className="size-1.5 rounded-full bg-muted-foreground/45" />
    </span>
  );
}

/** A subagent's live status and how long its run has gone, read from its shell alone. */
function SubagentStatusText({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useSubagentStatus(threadRef);
  const startedAt = useThreadShell(threadRef)?.source.activityRunStartedAt ?? null;
  if (status === null) return null;
  const { label, className } = SUBAGENT_STATUS_PRESENTATION[status];
  const timed = status === "working" || status === "waiting";
  return (
    <span
      className={cn("inline-flex flex-none items-center gap-1 font-medium tabular-nums", className)}
    >
      {label}
      {timed && startedAt !== null ? (
        <AgentElapsed
          agent={{
            status: "running",
            startedAt: DateTime.formatIso(startedAt),
            completedAt: null,
          }}
        />
      ) : null}
    </span>
  );
}

function subagentModel(
  subagent: OrchestrationV2Subagent | undefined,
  selectedModel: string | undefined,
) {
  return subagent?.model ?? selectedModel ?? null;
}

function SubagentSummaryCard(props: { readonly text: string; readonly removed?: string | null }) {
  const { text, removed = null } = props;
  return (
    <ThreadHoverCardPopup side="top" align="start">
      {text === "" && removed !== null ? null : (
        <p className="line-clamp-8 px-1 py-1.5 text-xs/4 text-foreground/85">
          {text === "" ? <T>No update yet.</T> : subagentSummaryLine(text)}
        </p>
      )}
      {removed === null ? null : (
        <p className="px-1 py-1.5 text-xs/4 text-muted-foreground">{removed}</p>
      )}
    </ThreadHoverCardPopup>
  );
}

function Reveal(props: { readonly open: boolean; readonly children: ReactNode }) {
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-150 ease-out motion-reduce:transition-none",
        props.open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
    >
      <div inert={!props.open} className="min-h-0 overflow-hidden">
        {props.children}
      </div>
    </div>
  );
}

// Its ::after covers the row, so the whole row opens the thread and shows its card.
function SubagentRowLink({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "min-w-0 flex-1 cursor-pointer truncate text-start font-medium text-foreground after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/70",
        className,
      )}
    />
  );
}

function SubagentRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly subagent: OrchestrationV2Subagent | undefined;
  readonly canOperate: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly request: SubagentPanelRequest | null;
  /** Set when the server reports this child's live run as quiet. */
  readonly stalledSince: string | null;
}) {
  const { threadRef, request } = props;
  const gt = useGT();
  const shell = useThreadShell(threadRef);
  const status = useSubagentStatus(threadRef);
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const title = shell?.title ?? props.subagent?.title ?? "";
  const role =
    shell?.source.agentTask?.role ??
    props.subagent?.remoteChild?.agentTask?.role ??
    inferSubagentRoleFromTitle(title);
  const topic = role ? agentTaskTopic(title, role) : title;
  const message = shell?.source.latestVisibleMessage;
  const text = message?.role === "assistant" ? message.text.trim() : "";
  const summary = text || (props.subagent?.progress?.trim() ?? "");
  // A request opens below, so its context waits here until asked for.
  const asking = status === "approval" || status === "input";
  const askedThroughThisRow =
    request !== null && request.askerRef.threadId !== threadRef.threadId ? request.askerRef : null;
  const stop = async () => {
    setStopping(true);
    await interruptTurn({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    setStopping(false);
  };
  return (
    <div className="group/subagent relative px-3 py-1.5 transition-colors duration-100 hover:bg-foreground/[0.035] not-first:border-t not-first:border-border/50">
      <div className="flex min-w-0 items-center gap-2">
        <SubagentLiveStatusMark status={status} stalled={props.stalledSince !== null} />
        <div className="flex min-w-0 flex-1 items-center">
          {role ? <SubagentRoleLabel role={role} hasTopic={topic !== ""} /> : null}
          <Tooltip>
            <TooltipTrigger
              delay={HOVER_CARD_DELAY_MS}
              render={
                <SubagentRowLink
                  aria-label={gt("Open {title}", { title })}
                  onClick={() => props.onOpenThread(threadRef.threadId)}
                />
              }
            >
              {topic}
            </TooltipTrigger>
            <SubagentSummaryCard text={summary} />
          </Tooltip>
        </div>
        <span className="flex flex-none items-center gap-3 text-2xs whitespace-nowrap tabular-nums">
          {shell ? (
            <SubagentModelMeta
              environmentId={threadRef.environmentId}
              providerInstanceId={shell.source.providerInstanceId}
              driver={props.subagent?.driver}
              model={subagentModel(props.subagent, shell.source.modelSelection.model)}
              totalTokens={props.subagent?.totalTokens}
            />
          ) : null}
          {props.stalledSince === null ? (
            <SubagentStatusText threadRef={threadRef} />
          ) : (
            <StalledStatus since={props.stalledSince} />
          )}
          <span className="relative z-1 -me-1 flex flex-none items-center gap-0.5">
            {asking && askedThroughThisRow === null && text !== "" ? (
              <Button
                size="xs"
                variant="ghost-muted"
                aria-expanded={contextOpen}
                onClick={() => setContextOpen((open) => !open)}
              >
                {contextOpen ? <T>Hide context</T> : <T>Show context</T>}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={!props.canOperate || stopping}
              onClick={() => void stop()}
            >
              {stopping ? <T>Stopping...</T> : <T>Stop</T>}
            </Button>
          </span>
        </span>
      </div>
      {asking && contextOpen && askedThroughThisRow === null ? (
        <div className="relative z-1 mt-1.5">
          <DelegatedRequestContext threadRef={threadRef} text={text} cwd={shell?.worktreePath} />
        </div>
      ) : null}
      {request === null ? null : (
        <div
          data-chat-composer-collapsed-controls="true"
          className="relative z-1 mt-1.5 border-t border-border/70 pt-1.5 @container [--composer-banner-icon-column:--spacing(7)] [--composer-banner-padding-block:--spacing(1)] sm:[--composer-banner-icon-column:--spacing(6)]"
        >
          {askedThroughThisRow === null ? null : (
            <ComposerDelegatedRequestSource
              threadRef={askedThroughThisRow}
              kind={request.kind}
              onOpenThread={request.onOpenThread}
            />
          )}
          {request.panel}
        </div>
      )}
    </div>
  );
}

function PanelSummary({
  threadRef,
  subagentIds,
  finishedCount,
  recentCount,
  stalledChildId,
  extraSubagents,
  extraWorking,
  watches,
  commands,
  parked,
  hasStanding,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly subagentIds: ReadonlyArray<ThreadId>;
  readonly finishedCount: number;
  readonly recentCount: number;
  readonly stalledChildId: ThreadId | null;
  readonly extraSubagents: number;
  /** Agents with no shell of their own that are not the stalled one. */
  readonly extraWorking: number;
  readonly watches: number;
  readonly commands: number;
  readonly parked: number;
  readonly hasStanding: boolean;
}) {
  const shellWorking = useAtomValue(
    environmentThreadShells.subagentLiveStateAtom(threadRef.environmentId),
    (state) =>
      subagentIds.filter((id) => id !== stalledChildId && state.statuses.get(id) === "working")
        .length,
  );
  const shellApproval = useAtomValue(
    environmentThreadShells.subagentLiveStateAtom(threadRef.environmentId),
    (state) => subagentIds.filter((id) => state.statuses.get(id) === "approval").length,
  );
  const shellInput = useAtomValue(
    environmentThreadShells.subagentLiveStateAtom(threadRef.environmentId),
    (state) => subagentIds.filter((id) => state.statuses.get(id) === "input").length,
  );
  const resolve = useMessages();
  const working = shellWorking + extraWorking;
  const parts = panelSummaryParts(
    {
      subagents: subagentIds.length + finishedCount + extraSubagents,
      working,
      stalled: stalledChildId === null ? 0 : 1,
      approval: shellApproval,
      input: shellInput,
      recent: recentCount,
      watches,
      commands,
      parked,
      hasStanding,
    },
    resolve,
  );
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={part.text}>
          {index > 0 ? <ComposerBanner.Separator /> : null}
          {part.tone === "default" ? (
            part.text
          ) : (
            <span
              className={cn(
                part.tone === "stalled" || part.tone === "attention"
                  ? "font-medium text-warning-foreground"
                  : part.tone === "input"
                    ? cn("font-medium", SUBAGENT_STATUS_PRESENTATION.input.className)
                    : "font-normal text-muted-foreground",
              )}
            >
              {part.text}
            </span>
          )}
        </Fragment>
      ))}
    </>
  );
}

function FinishedSubagentRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly subagent: OrchestrationV2Subagent;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly settled?: boolean;
}) {
  const { threadRef, subagent, settled = false } = props;
  const gt = useGT();
  const shell = useThreadShell(threadRef);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const title = shell?.title ?? subagent.title ?? "";
  const role =
    shell?.source.agentTask?.role ??
    subagent.remoteChild?.agentTask?.role ??
    inferSubagentRoleFromTitle(title);
  const topic = role ? agentTaskTopic(title, role) : title;
  const message = shell?.source.latestVisibleMessage;
  const answer = message?.role === "assistant" ? message.text.trim() : "";
  const summary = answer || (subagent.result ?? "");
  // The child thread keeps its answer; only the record's copy was cut to one line.
  const removed = answer ? null : removedDetailText(subagent.detailRemoved);
  const outcome = subagentFinishedOutcome(subagent.status, isSubagentPausedByParentStop(subagent));
  const startedAt = subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt);
  const completedAt =
    subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt);
  const showOutcomeLabel = subagent.status !== "completed" || startedAt === null;
  return (
    <div className="group/subagent relative px-3 py-1.5 transition-colors duration-100 hover:bg-foreground/[0.035] not-first:border-t not-first:border-border/50">
      <div className="flex min-w-0 items-center gap-2">
        <SubagentFinishedStatusMark status={subagent.status} />
        <div className="flex min-w-0 flex-1 items-center">
          {role ? (
            <SubagentRoleLabel role={role} settled={settled} hasTopic={topic !== ""} />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              delay={HOVER_CARD_DELAY_MS}
              render={
                <SubagentRowLink
                  aria-label={gt("Open {title}", { title })}
                  className={
                    settled
                      ? "font-normal text-foreground/75 transition-colors duration-100 group-hover/subagent:text-foreground"
                      : undefined
                  }
                  onClick={() => props.onOpenThread(threadRef.threadId)}
                />
              }
            >
              {topic}
            </TooltipTrigger>
            <SubagentSummaryCard text={summary} removed={removed} />
          </Tooltip>
        </div>
        <span className="flex flex-none items-center gap-3 text-2xs whitespace-nowrap tabular-nums">
          <SubagentModelMeta
            environmentId={threadRef.environmentId}
            providerInstanceId={subagent.providerInstanceId}
            driver={subagent.driver}
            model={subagent.model}
            totalTokens={subagent.totalTokens}
          />
          <span className="inline-flex flex-none items-center gap-2">
            <span
              className={cn(
                "inline-flex flex-none items-center gap-1 tabular-nums",
                outcome.className,
              )}
            >
              {showOutcomeLabel ? outcome.label : null}
              {startedAt === null ? null : (
                <AgentElapsed agent={{ status: subagent.status, startedAt, completedAt }} />
              )}
            </span>
            {completedAt === null ? null : (
              <span className="min-w-14 flex-none text-right whitespace-nowrap text-muted-foreground/85 tabular-nums">
                {formatDayAwareTimestamp(completedAt, timestampFormat)}
              </span>
            )}
          </span>
        </span>
      </div>
    </div>
  );
}

export interface SubagentPanelRequest {
  /** The row it opens in: the thread's direct child, which may have passed it up from below. */
  readonly rowThreadId: ThreadId;
  readonly askerRef: ScopedThreadRef;
  readonly kind: "approval" | "input";
  readonly panel: ReactNode;
  readonly onOpenThread: (threadId: ThreadId) => void;
}

/**
 * Everything a thread waits on, tucked onto the composer's top edge as one shelf: its delegated
 * subagents (leads first), then its watches and awaited commands, then anything only the person
 * can do. A request opens in its asker's row, last so that it sits against the composer that
 * answers it.
 */
export function SubagentPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly subagentIds: ReadonlyArray<ThreadId>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly finished: ReadonlyArray<OrchestrationV2Subagent>;
  /** Finished subagents the user saw before this viewing; they start in the finished list. */
  readonly seen: ReadonlySet<ThreadId>;
  /** Watches, commands, monitors and agents with no row of their own. */
  readonly waits: ReadonlyArray<PanelWait>;
  readonly standing: OrchestrationV2ThreadStanding | undefined;

  readonly waitHandlers: PanelLinkHandlers;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly canOperate: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly request: SubagentPanelRequest | null;
  readonly stopAll: ReactNode;
  /** Waits the thread is parked on; they hold nothing and Stop all leaves them alone. */
  readonly parkedWaits: ReadonlyArray<OrchestrationV2ParkedWait>;
  /** The coarse clock the parked rows' times read. */
  readonly nowMs: number;
}) {
  const {
    threadRef,
    subagentIds,
    subagents,
    finished,
    seen,
    waits,
    standing,
    waitHandlers,
    turnItems,
    canOperate,
    onOpenThread,
    request,
    stopAll,
    parkedWaits,
    nowMs,
  } = props;
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const threadKey = `${threadRef.environmentId}:${threadRef.threadId}`;
  const stalled = standing?.stalled;
  const agentWaits = waits.filter((wait) => panelWaitKind(wait.item.group) === "agent");
  const stalledRowless = stalledChildWithoutRow(
    stalled,
    panelRowThreadIds(subagentIds, agentWaits),
  );
  const watchWaits = waits.filter((wait) => panelWaitKind(wait.item.group) !== "agent");
  const watches = watchWaits.filter((wait) => panelWaitKind(wait.item.group) === "watch").length;
  const waitsOnYou = panelWaitsOnYou({ standing });
  const askingRow = request?.rowThreadId;
  const quiet = subagentIds.filter((id) => id !== askingRow);
  const subagentRows =
    subagentIds.length + finished.length + agentWaits.length + (stalledRowless === null ? 0 : 1);
  const hasActiveWork =
    quiet.length > 0 ||
    agentWaits.length > 0 ||
    stalledRowless !== null ||
    watchWaits.length > 0 ||
    parkedWaits.length > 0;
  const unseenIds = finished.flatMap((subagent) =>
    subagent.childThreadId === null || seen.has(subagent.childThreadId)
      ? []
      : [subagent.childThreadId],
  );
  const [foldState, setFoldState] = useState(() =>
    initialSubagentPanelFoldState(threadKey, hasActiveWork || unseenIds.length > 0),
  );
  const headerInput = {
    subagentRows,
    finishedCount: finished.length,
    watchCount: watchWaits.length,
    parkedCount: parkedWaits.length,
    hasStalled: stalled !== undefined,
  };
  const timerVisible = isSubagentRecentTimerVisible({
    ...headerInput,
    manualOpen: foldState.threadKey === threadKey ? foldState.manualOpen : null,
  });
  const { settled: settledIds, settle } = useSettledFinished(threadRef, unseenIds, timerVisible);
  const isSettled = (subagent: OrchestrationV2Subagent) =>
    subagent.childThreadId !== null &&
    (seen.has(subagent.childThreadId) || settledIds.has(subagent.childThreadId));
  const recentIds = unseenIds.filter((id) => !settledIds.has(id));
  const recentCount = recentIds.length;
  const settledFinished = finished.filter(isSettled);
  const failedSettledCount = settledFinished.filter(
    (subagent) => subagent.status === "failed",
  ).length;
  const latestCompletedAt = latestFinishedCompletedAt(finished);
  const defaultOpen = hasActiveWork || recentCount > 0;
  const activeFoldState = reconcileSubagentPanelFoldState(foldState, { threadKey, defaultOpen });
  if (activeFoldState !== foldState) {
    setFoldState(activeFoldState);
  }
  const { header, open, finishedUnfolded } = deriveSubagentPanelPresentation({
    ...headerInput,
    hasActiveWork,
    hasRecentFinished: recentCount > 0,
    manualOpen: activeFoldState.manualOpen,
  });
  const row = (threadId: ThreadId) => (
    <SubagentRow
      key={threadId}
      threadRef={scopeThreadRef(threadRef.environmentId, threadId)}
      subagent={subagents.findLast((subagent) => subagent.childThreadId === threadId)}
      canOperate={canOperate}
      onOpenThread={onOpenThread}
      request={threadId === askingRow ? request : null}
      stalledSince={stalled?.childThreadId === threadId ? stalled.since : null}
    />
  );
  const waitRow = (wait: PanelWait) => (
    <WaitRow
      key={wait.item.taskId}
      wait={wait}
      handlers={waitHandlers}
      environmentId={threadRef.environmentId}
      threadId={threadRef.threadId}
      turnItems={turnItems}
      stalledSince={
        stalled !== undefined && stalled.childThreadId === wait.item.childThreadId
          ? stalled.since
          : null
      }
    />
  );
  const activeSubagentCount = quiet.length + agentWaits.length + (stalledRowless === null ? 0 : 1);
  const {
    hasPrimarySubagentRows,
    settledOpen,
    subagentHeadingCount,
    hasVisibleSubagentSection,
    sectioned,
    showSubagentsHeading,
    showEarlierToggle,
    headerFinishedCount,
    showInlineEarlierDivider,
  } = deriveSubagentPanelSections({
    activeSubagentCount,
    recentFinishedCount: recentCount,
    settledFinishedCount: settledFinished.length,
    watchCount: watchWaits.length,
    parkedCount: parkedWaits.length,
    open,
    finishedUnfolded,
    finishedDrawerOpen: activeFoldState.finishedDrawerOpen,
  });
  // Finished and parked rows leave Stop all nothing to stop.
  const stoppable = activeSubagentCount > 0 || watchWaits.length > 0;
  const showCollapsedTimestamp = !open && !hasActiveWork && latestCompletedAt !== null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Surface
        data-subagent-panel="true"
        className="text-xs/4 after:block after:h-(--chat-composer-attachment-overlap)"
      >
        <div className="mx-px mt-px overflow-hidden rounded-t-2xl">
          {header ? (
            <div className="flex min-h-7.5 min-w-0 items-center gap-1.5 px-2.5 py-1 font-medium">
              <button
                type="button"
                aria-expanded={open}
                aria-label={open ? gt("Collapse waiting list") : gt("Show waiting list")}
                onClick={() => {
                  setFoldState(toggleSubagentPanelOpen(activeFoldState, !open));
                  if (open && recentIds.length > 0) settle(recentIds);
                }}
                className="-ms-1 flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-start text-foreground/90 transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 flex-none text-muted-foreground transition-transform duration-150",
                    open && "rotate-90",
                  )}
                />
                <span className="min-w-0 truncate">
                  <PanelSummary
                    threadRef={threadRef}
                    subagentIds={subagentIds}
                    finishedCount={headerFinishedCount}
                    recentCount={recentCount}
                    stalledChildId={stalled?.childThreadId ?? null}
                    extraSubagents={agentWaits.length + (stalledRowless === null ? 0 : 1)}
                    extraWorking={
                      agentWaits.filter(
                        (wait) => wait.item.childThreadId !== stalled?.childThreadId,
                      ).length
                    }
                    watches={watches}
                    commands={watchWaits.length - watches}
                    parked={parkedWaits.length}
                    hasStanding={standing !== undefined}
                  />
                </span>
              </button>
              <span className="ms-auto flex flex-none items-center gap-1 font-normal">
                {showEarlierToggle ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    aria-expanded={activeFoldState.finishedDrawerOpen}
                    onClick={() => setFoldState(toggleFinishedSubagentsDrawer(activeFoldState))}
                  >
                    {activeFoldState.finishedDrawerOpen ? (
                      <T>Hide earlier</T>
                    ) : failedSettledCount > 0 ? (
                      gt("+ {count} earlier · {failed} failed", {
                        count: settledFinished.length,
                        failed: failedSettledCount,
                      })
                    ) : (
                      gt("+ {count} earlier", { count: settledFinished.length })
                    )}
                  </Button>
                ) : null}
                {stoppable ? stopAll : null}
                {showCollapsedTimestamp ? (
                  <span className="pe-0.5 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {gt("Last {time}", {
                      time: formatDayAwareTimestamp(latestCompletedAt, timestampFormat),
                    })}
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          <Reveal open={open}>
            {hasVisibleSubagentSection ? (
              <div
                className={cn("bg-card/90 dark:bg-card/75", header && "border-t border-border/60")}
              >
                {showSubagentsHeading ? (
                  <PanelSubheading count={subagentHeadingCount}>
                    {hasPrimarySubagentRows ? <T>Subagents</T> : <T>Earlier finished</T>}
                  </PanelSubheading>
                ) : null}
                <div className="grid max-h-[min(16rem,38dvh)] grid-cols-[minmax(0,1fr)] overflow-y-auto">
                  {quiet.map(row)}
                  {stalledRowless === null ? null : (
                    <StalledChildRow
                      title={stalledRowless.title}
                      since={stalledRowless.since}
                      onOpen={() => onOpenThread(stalledRowless.childThreadId)}
                    />
                  )}
                  {agentWaits.map(waitRow)}
                  {finished.map((subagent) =>
                    subagent.childThreadId === null ? null : (
                      <Reveal key={subagent.childThreadId} open={!isSettled(subagent)}>
                        <div
                          className={cn(
                            (quiet.length > 0 ||
                              agentWaits.length > 0 ||
                              stalledRowless !== null ||
                              recentIds[0] !== subagent.childThreadId) &&
                              "border-t border-border/50",
                          )}
                        >
                          <FinishedSubagentRow
                            threadRef={scopeThreadRef(
                              threadRef.environmentId,
                              subagent.childThreadId,
                            )}
                            subagent={subagent}
                            onOpenThread={onOpenThread}
                          />
                        </div>
                      </Reveal>
                    ),
                  )}
                  <Reveal open={settledOpen}>
                    <div>
                      {showInlineEarlierDivider ? (
                        <div className="flex items-center justify-between border-t border-border/50 bg-muted/35 px-3 py-1 text-2xs font-medium text-muted-foreground/85 tabular-nums">
                          <span>
                            <T>Earlier finished</T>
                          </span>
                          <span>{settledFinished.length}</span>
                        </div>
                      ) : null}
                      <div className={cn(showInlineEarlierDivider && "border-t border-border/50")}>
                        {settledFinished.map((subagent) =>
                          subagent.childThreadId === null ? null : (
                            <FinishedSubagentRow
                              key={subagent.childThreadId}
                              threadRef={scopeThreadRef(
                                threadRef.environmentId,
                                subagent.childThreadId,
                              )}
                              subagent={subagent}
                              onOpenThread={onOpenThread}
                              settled
                            />
                          ),
                        )}
                      </div>
                    </div>
                  </Reveal>
                </div>
              </div>
            ) : null}
            {watchWaits.length > 0 ? (
              <div
                className={cn(
                  "bg-card/90 dark:bg-card/75",
                  (header || hasVisibleSubagentSection) && "border-t border-border/60",
                )}
              >
                {sectioned ? (
                  <PanelSubheading count={watchWaits.length}>
                    <T>Watching &amp; commands</T>
                  </PanelSubheading>
                ) : null}
                <div className="grid max-h-[min(10rem,25dvh)] grid-cols-[minmax(0,1fr)] overflow-y-auto">
                  {watchWaits.map(waitRow)}
                </div>
              </div>
            ) : null}
            {parkedWaits.length > 0 ? (
              <div
                className={cn(
                  "bg-card/90 dark:bg-card/75",
                  (header || hasVisibleSubagentSection || watchWaits.length > 0) &&
                    "border-t border-border/60",
                )}
              >
                {sectioned ? (
                  <PanelSubheading count={parkedWaits.length}>
                    <T>Waiting</T>
                  </PanelSubheading>
                ) : null}
                <div className="grid max-h-[min(10rem,25dvh)] grid-cols-[minmax(0,1fr)] overflow-y-auto">
                  {parkedWaits.map((wait) => (
                    <ParkedWaitRow
                      key={wait.id}
                      wait={wait}
                      threadRef={threadRef}
                      nowMs={nowMs}
                      canOperate={canOperate}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </Reveal>
          {waitsOnYou === null ? null : (
            <div
              className={cn(
                "bg-card/90 dark:bg-card/75",
                (header ||
                  hasVisibleSubagentSection ||
                  watchWaits.length > 0 ||
                  parkedWaits.length > 0) &&
                  "border-t border-border/60",
              )}
            >
              <WaitsOnYouRow threadRef={threadRef} waits={waitsOnYou} />
            </div>
          )}
          {askingRow === undefined ? null : (
            <div
              className={cn(
                "grid grid-cols-[minmax(0,1fr)] bg-card/90 dark:bg-card/75",
                (header || quiet.length > 0 || waitsOnYou !== null) && "border-t border-border/60",
              )}
            >
              {row(askingRow)}
            </div>
          )}
        </div>
      </ComposerBanner.Surface>
    </ComposerBanner.Attachment>
  );
}

/** A stalled child the panel has no live row for, so the header's count has somewhere to point. */
function StalledChildRow(props: {
  readonly title: string;
  readonly since: string;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <div className="group/subagent relative flex min-w-0 items-center gap-2 px-3 py-1.5 transition-colors duration-100 hover:bg-foreground/[0.035] not-first:border-t not-first:border-border/50">
      <SubagentLiveStatusMark status={null} stalled />
      <SubagentRowLink
        aria-label={gt("Open {title}", { title: props.title })}
        className="font-normal text-foreground/80"
        onClick={props.onOpen}
      >
        {props.title}
      </SubagentRowLink>
      <StalledStatus since={props.since} />
    </div>
  );
}
