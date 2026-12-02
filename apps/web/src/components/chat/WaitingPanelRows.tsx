import type {
  PendingBackgroundWorkItem,
  WatchTarget,
} from "@t3tools/client-runtime/state/thread-execution";
import { threadShellRelationshipStatus } from "@t3tools/client-runtime/state/thread-relationships";
import type { ParkedWaitKindLabel } from "@t3tools/client-runtime/state/thread-settled";
import {
  agentTaskTopic,
  type EnvironmentId,
  type OrchestrationV2ParkedWait,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  CircleDashedIcon,
  ClockIcon,
  EyeIcon,
  FlagIcon,
  MessageSquareIcon,
  TerminalIcon,
  UserIcon,
  type LucideIcon,
} from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "~/projectIconColors";
import { forgeWorkItems } from "~/state/forgeWorkItems";
import { useEnvironmentQuery } from "~/state/query";
import { useThreadRelationshipShells, useThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { AGENT_ROLE_PRESENTATION } from "../AgentRoleChip";
import { ForgeMentionChip } from "../forgeItem/ForgeMentionChip";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { BackgroundWorkDetails } from "./BackgroundWorkDetails";
import {
  type PanelWait,
  type PanelWaitKind,
  type PanelWaitsOnYou,
  formatParkedWaitRow,
  panelWaitKind,
  waitsOnYouText,
} from "./SubagentPanel.logic";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { useRemoteWatchedThread, WAITING_FOR_CONNECTION } from "./useRemoteWatchedThread";

const KIND_PRESENTATION = {
  agent: { label: msg("Agent"), icon: CircleDashedIcon },
  watch: { label: msg("Watch"), icon: EyeIcon },
  command: { label: msg("Command"), icon: TerminalIcon },
} satisfies Record<PanelWaitKind, { label: string; icon: LucideIcon }>;

const KIND_LABEL_BY_GROUP: Partial<Record<PendingBackgroundWorkItem["group"], string>> = {
  thread: msg("Thread", { $context: "wait kind label for a watched thread" }),
  pull_request: msg("PR", { $context: "wait kind label for a watched pull request" }),
  build_item: msg("Forge", { $context: "wait kind label for a Forge work item" }),
  landing: msg("Landing", { $context: "wait kind label for a branch landing" }),
  monitor: msg("Monitor", { $context: "wait kind label for a background monitor" }),
  background_task: msg("Task", { $context: "wait kind label for a background task" }),
};

export interface PanelLinkHandlers {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onOpenPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
}

const HOVER_CARD_DELAY_MS = 200;

/** Quiet leading icon matching SubagentRow's icon column alignment. */
function RowKindIcon(props: { readonly icon: LucideIcon; readonly you?: boolean }) {
  const Icon = props.icon;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex w-3.5 flex-none items-center justify-center",
        props.you === true ? "text-accent-foreground" : "text-muted-foreground/75",
      )}
    >
      <Icon className="size-3" />
    </span>
  );
}

/** Inline kind label matching SubagentRow's "Role · topic" rhythm. */
function RowKindLabel(props: { readonly children: ReactNode; readonly you?: boolean }) {
  return (
    <>
      <span
        className={cn(
          "flex-none font-medium",
          props.you === true ? "text-accent-foreground" : "text-muted-foreground",
        )}
      >
        {props.children}
      </span>
      <span aria-hidden className="mx-1.5 flex-none text-muted-foreground/40">
        ·
      </span>
    </>
  );
}

/** The item's name, as a link when it has somewhere to go. */
function WaitLabel({
  item,
  handlers,
}: {
  readonly item: PendingBackgroundWorkItem;
  readonly handlers: PanelLinkHandlers;
}) {
  const gt = useGT();
  const { childThreadId, watching } = item;
  if (childThreadId !== undefined) {
    return (
      <InlineButton
        tone="muted"
        aria-label={gt("Open subagent {label}", { label: item.label })}
        onClick={() => handlers.onOpenThread(childThreadId)}
      >
        {item.label}
      </InlineButton>
    );
  }
  if (watching?.kind === "thread") {
    return <WatchedThreadLink label={item.label} watching={watching} handlers={handlers} />;
  }
  if (watching?.kind === "build_item") {
    return (
      <ForgeMentionChip
        threadRef={handlers.threadRef}
        number={watching.number}
        copy={`#${watching.number}`}
        fallback={item.label}
      />
    );
  }
  if (watching?.kind === "pull_request") {
    return (
      <InlineButton
        tone="muted"
        aria-label={gt("Open watched pull request {label}", { label: item.label })}
        onClick={(event) => handlers.onOpenPullRequest(event, watching.url)}
      >
        {item.label}
      </InlineButton>
    );
  }
  return <>{item.label}</>;
}

type WatchedThread = Extract<WatchTarget, { readonly kind: "thread" }>;

/** The watched thread's name as a link. One in a linked environment opens there, under its name. */
function WatchedThreadLink({
  label,
  watching,
  handlers,
}: {
  readonly label: string;
  readonly watching: WatchedThread;
  readonly handlers: PanelLinkHandlers;
}) {
  const gt = useGT();
  const { threadId, environmentId } = watching;
  const remote = useRemoteWatchedThread({
    watcherEnvironmentId: handlers.threadRef.environmentId,
    target: watching,
  });
  return (
    <>
      <InlineButton
        tone="muted"
        aria-label={gt("Open watched thread {label}", { label })}
        disabled={environmentId !== undefined && !remote.connected}
        onClick={() => handlers.onOpenThread(threadId, environmentId)}
      >
        {label}
      </InlineButton>
      {remote.environmentLabel === null ? null : (
        <span className="font-normal text-muted-foreground">
          {" "}
          {gt("on {environment}", { environment: remote.environmentLabel })}
        </span>
      )}
    </>
  );
}

// Lineage already keeps watched threads' shells, so the panel reads status from the same source.
function LocalWatchedThreadStatus({
  threadRef,
  threadId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly threadId: ThreadId;
}) {
  const shell = useThreadRelationshipShells(threadRef).find((thread) => thread.id === threadId);
  if (shell === undefined) return null;
  return (
    <span className="flex-none text-muted-foreground">
      {threadRelationshipStatusLabel(threadShellRelationshipStatus(shell))}
    </span>
  );
}

// A thread in a linked environment is never looked up here: its status is read from that
// environment while this client is connected to it, and is "Waiting for connection" until then.
function RemoteWatchedThreadStatus({
  watcherEnvironmentId,
  watching,
}: {
  readonly watcherEnvironmentId: EnvironmentId;
  readonly watching: WatchedThread;
}) {
  const remote = useRemoteWatchedThread({
    watcherEnvironmentId,
    target: watching,
  });
  const text = remote.connected
    ? remote.status === null
      ? null
      : threadRelationshipStatusLabel(remote.status)
    : WAITING_FOR_CONNECTION;
  if (text === null) return null;
  return <span className="flex-none text-muted-foreground">{text}</span>;
}

function WatchedThreadStatus({
  threadRef,
  watching,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly watching: WatchedThread;
}) {
  return watching.environmentId === undefined ? (
    <LocalWatchedThreadStatus threadRef={threadRef} threadId={watching.threadId} />
  ) : (
    <RemoteWatchedThreadStatus watcherEnvironmentId={threadRef.environmentId} watching={watching} />
  );
}

/** A delegated run that went quiet: amber text and an open dot, not an alarm. */
export function StalledStatus({ since }: { readonly since: string }) {
  const sinceMs = Date.parse(since);
  return (
    <span className="inline-flex flex-none items-center gap-1 text-warning-foreground tabular-nums">
      <span aria-hidden className="size-1.5 rounded-full border border-current" />
      <T>No activity</T>{" "}
      <span
        ref={tickTextContent((nowMs) => formatDuration(Math.max(1_000, nowMs - sinceMs)), true)}
      />
    </span>
  );
}

/**
 * Ends one pull request watch. Only a pull request watch has a per-item stop today: thread, Forge
 * and landing watches and commands end together through the header's Stop all.
 */
function StopPullRequestWatch(props: {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
}) {
  const { threadRef, url } = props;
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const link = useThreadShell(threadRef)?.source.pullRequests?.find(
    (candidate) => candidate.url === url && candidate.watch !== undefined,
  );
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={link === undefined}
      onClick={() => {
        if (link === undefined) return;
        void watch({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            watching: false,
          },
        });
      }}
    >
      <T>Stop</T>
    </Button>
  );
}

function WaitElapsed({ startedAtMs }: { readonly startedAtMs: number }) {
  return (
    <span
      ref={tickTextContent((nowMs) => formatDuration(Math.max(1_000, nowMs - startedAtMs)), true)}
      className="tabular-nums"
    />
  );
}

/** A watch, command or monitor the thread waits on, in the same grammar as a subagent row. */
export function WaitRow(props: {
  readonly wait: PanelWait;
  readonly handlers: PanelLinkHandlers;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnItems: ThreadStructure["turnItems"];
  /** Set when the server reports this agent's run as quiet. */
  readonly stalledSince?: string | null;
}) {
  const resolve = useMessages();
  const { wait, handlers } = props;
  const { item } = wait;
  const kind = panelWaitKind(item.group);
  const presentation = KIND_PRESENTATION[kind];
  const mono = item.kind === "command" || item.kind === "monitor";
  const displayItem =
    wait.role === undefined
      ? item
      : { ...item, label: agentTaskTopic(item.label, wait.role) || item.label };
  const rolePresentation = wait.role === undefined ? null : AGENT_ROLE_PRESENTATION[wait.role];
  return (
    <div className="group/wait relative flex min-w-0 items-center gap-2 px-3 py-1.5 transition-colors duration-100 hover:bg-foreground/[0.035] not-first:border-t not-first:border-border/50">
      {rolePresentation === null ? (
        <RowKindIcon icon={presentation.icon} />
      ) : (
        <span
          aria-hidden
          className={cn(
            "inline-flex w-3.5 flex-none items-center justify-center",
            props.stalledSince != null
              ? "text-warning-foreground"
              : wait.awaited
                ? "text-muted-foreground/60"
                : "text-info-foreground",
          )}
        >
          <span className="size-1.5 rounded-full bg-current" />
        </span>
      )}
      <div className="flex min-w-0 flex-1 items-center">
        {rolePresentation === null ? (
          <RowKindLabel>
            {resolve(KIND_LABEL_BY_GROUP[item.group] ?? presentation.label)}
          </RowKindLabel>
        ) : (
          <>
            <span
              className={cn(
                "flex-none font-medium",
                projectIconColorClassName(rolePresentation.tint),
              )}
            >
              {rolePresentation.label}
            </span>
            <span aria-hidden className="mx-1.5 flex-none text-muted-foreground/40">
              ·
            </span>
          </>
        )}
        <span
          className={
            mono && item.watching === undefined
              ? "min-w-0 flex-1 truncate font-mono font-normal text-foreground"
              : "min-w-0 flex-1 truncate font-medium text-foreground"
          }
        >
          <WaitLabel item={displayItem} handlers={handlers} />
        </span>
      </div>
      <span className="flex flex-none items-center gap-2.5 text-2xs whitespace-nowrap tabular-nums">
        {props.stalledSince != null ? (
          <StalledStatus since={props.stalledSince} />
        ) : item.watching?.kind === "thread" ? (
          <WatchedThreadStatus threadRef={handlers.threadRef} watching={item.watching} />
        ) : (
          <span
            className={cn(
              "inline-flex flex-none items-center gap-1 tabular-nums",
              wait.awaited ? "text-muted-foreground" : "font-medium text-info-foreground",
            )}
          >
            {wait.awaited ? <T>Waiting</T> : <T>Running</T>}
            {wait.startedAtMs === null ? null : <WaitElapsed startedAtMs={wait.startedAtMs} />}
          </span>
        )}
        {wait.task !== undefined && kind === "command" ? (
          <BackgroundWorkDetails
            environmentId={props.environmentId}
            threadId={props.threadId}
            tasks={[wait.task]}
            turnItems={props.turnItems}
            onOpenThread={handlers.onOpenThread}
          />
        ) : null}
        {item.childThreadId !== undefined || item.watching?.kind === "thread" ? (
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 flex-none text-muted-foreground/60 group-hover/wait:text-foreground"
          />
        ) : null}
        {item.watching?.kind === "pull_request" ? (
          <span className="-me-1 flex flex-none items-center">
            <StopPullRequestWatch threadRef={handlers.threadRef} url={item.watching.url} />
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** The wait only the person can end, against the composer, with its own band. */
export function WaitsOnYouRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly waits: PanelWaitsOnYou;
}) {
  const gt = useGT();
  const { waits, threadRef } = props;
  const mentions = useEnvironmentQuery(
    forgeWorkItems.mentions({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, numbers: [waits.number] },
    }),
  );
  const link = mentions.data?.items.find((found) => found.number === waits.number);
  const url = link === undefined || link.item === null ? null : link.url;
  return (
    <div
      data-waits-on-you="true"
      className="flex min-w-0 items-center gap-2 border-s-2 border-accent-foreground px-3 py-1.5"
    >
      <RowKindIcon icon={UserIcon} you />
      <div className="flex min-w-0 flex-1 items-center">
        <RowKindLabel you>
          <T>You</T>
        </RowKindLabel>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {waitsOnYouText(waits)}
        </span>
      </div>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-none text-2xs font-semibold whitespace-nowrap text-accent-foreground hover:underline"
        >
          {gt("Open {ref} →", { ref: waits.ref })}
        </a>
      ) : null}
    </div>
  );
}

const PARKED_KIND_ICON: Record<ParkedWaitKindLabel, LucideIcon> = {
  Release: FlagIcon,
  Time: ClockIcon,
  Thread: MessageSquareIcon,
  Forge: FlagIcon,
  Landing: FlagIcon,
};

/**
 * A wait the thread is parked on. Nothing here reads as working: no spinner, no status colour.
 * The times are read at `nowMs`, which the caller moves on a coarse clock.
 */
export function ParkedWaitRow(props: {
  readonly wait: OrchestrationV2ParkedWait;
  readonly threadRef: ScopedThreadRef;
  readonly nowMs: number;
  readonly canOperate: boolean;
}) {
  const { wait, threadRef, nowMs } = props;
  const resolve = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const endWait = useAtomCommand(threadEnvironment.endWait, { reportFailure: true });
  const remote = useRemoteWatchedThread({
    watcherEnvironmentId: threadRef.environmentId,
    target: wait.target.kind === "thread" ? wait.target : null,
  });
  const row = formatParkedWaitRow(wait, nowMs, {
    remoteEnvironmentLabel: remote.environmentLabel,
    formatUpcomingTime: (isoDate) =>
      formatUpcomingTimestamp(isoDate, timestampFormat, nowMs, undefined, resolve),
    resolve,
  });
  return (
    <div
      data-parked-wait={wait.id}
      className="group/wait relative flex min-w-0 items-center gap-2 px-3 py-1.5 transition-colors duration-100 hover:bg-foreground/[0.035] not-first:border-t not-first:border-border/50"
    >
      <RowKindIcon icon={PARKED_KIND_ICON[row.kind]} />
      <Tooltip>
        <TooltipTrigger
          delay={HOVER_CARD_DELAY_MS}
          render={
            <div
              tabIndex={0}
              className="flex min-w-0 flex-1 items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            />
          }
        >
          <RowKindLabel>{row.kindLabel}</RowKindLabel>
          <span className="min-w-0 truncate font-medium text-foreground">{row.primary}</span>
          {row.secondary === null ? null : (
            <span className="ms-1.5 min-w-0 truncate font-normal text-muted-foreground">
              {row.secondary}
            </span>
          )}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="top" align="start">
          <div className="space-y-1 px-1 py-1.5 text-xs/4">
            <p className="font-medium text-foreground/90">{row.tooltipTitle}</p>
            {row.tooltipNote === null ? null : (
              <p className="line-clamp-4 text-foreground/75">{row.tooltipNote}</p>
            )}
            {row.tooltipFacts.length > 0 ? (
              <p className="text-2xs text-muted-foreground tabular-nums">
                {row.tooltipFacts.join(" · ")}
              </p>
            ) : null}
          </div>
        </ThreadHoverCardPopup>
      </Tooltip>
      <span className="flex flex-none items-center gap-3 text-2xs whitespace-nowrap tabular-nums">
        {row.timing.length > 0 ? (
          <span className="inline-flex flex-none items-center gap-1.5 text-muted-foreground tabular-nums">
            {row.timing.map((part, index) => (
              <Fragment key={part}>
                {index > 0 ? (
                  <span aria-hidden className="text-muted-foreground/45">
                    ·
                  </span>
                ) : null}
                <span>{part}</span>
              </Fragment>
            ))}
          </span>
        ) : null}
        <span className="relative z-1 -me-1 flex flex-none items-center">
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!props.canOperate}
            onClick={() =>
              void endWait({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId, watchId: wait.id },
              })
            }
          >
            <T>Cancel</T>
          </Button>
        </span>
      </span>
    </div>
  );
}

/** A quiet section divider shown only when 2+ panel sections are visible at once. */
export function PanelSubheading(props: { readonly children: ReactNode; readonly count: number }) {
  return (
    <div className="flex items-center justify-between border-b border-border/50 bg-muted/35 px-3 py-1 text-2xs font-medium text-muted-foreground/85 tabular-nums">
      <span>{props.children}</span>
      <span>{props.count}</span>
    </div>
  );
}
