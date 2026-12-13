import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlarmClockIcon,
  AnchorIcon,
  BellOffIcon,
  CheckIcon,
  ClockIcon,
  LinkIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type { SidebarThreadSummary } from "../../types";
import { AgentElapsed } from "../chat/AgentElapsed";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// Peach row presentation. SidebarThreadRow decides what a row shows; these decide how it looks.

type SidebarRowChampion = SidebarThreadSummary["champion"];

function escalationOf(champion: SidebarRowChampion) {
  return champion?.kind === "escalation" ? champion : null;
}

/** A Champion escalation's edge down the row's left side. */
export function SidebarRowChampionAccent(props: { readonly champion: SidebarRowChampion }) {
  const escalation = escalationOf(props.champion);
  if (escalation === null) return null;
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-y-0 left-0 z-20 w-[2.5px]",
        escalation.resolved
          ? "bg-success/65"
          : escalation.severity === "incident"
            ? "bg-destructive"
            : "bg-warning",
      )}
    />
  );
}

/** A Champion escalation's shield on the title line. */
export function SidebarRowChampionShield(props: { readonly champion: SidebarRowChampion }) {
  const gt = useGT();
  const escalation = escalationOf(props.champion);
  if (escalation === null) return null;
  return (
    <span
      role="img"
      aria-label={escalation.name ? gt`Champion: ${{ name: escalation.name }}` : gt`Champion`}
      className={cn(
        "inline-flex size-[18px] shrink-0 items-center justify-center rounded",
        escalation.resolved
          ? "bg-success/12 text-success-foreground"
          : escalation.severity === "incident"
            ? "bg-destructive/12 text-destructive-foreground"
            : "bg-warning/14 text-warning-foreground",
      )}
    >
      <ShieldCheckIcon aria-hidden className="size-3" />
    </span>
  );
}

/**
 * The quiet line under a row's title: what a parked thread wakes on, else why a Champion
 * escalated. The title names the Champion, so its sub-line says the trigger, then the finding.
 */
export function sidebarRowSubtitleLine(input: {
  readonly parkedSubtitle: string | null;
  readonly champion: SidebarRowChampion;
  readonly title: string;
}): ReactElement | null {
  const escalation = escalationOf(input.champion);
  const championSubtitle = escalation
    ? escalation.name && escalation.findingId
      ? escalation.trigger
        ? `${escalation.trigger}: ${input.title}`
        : input.title
      : (escalation.trigger ?? null)
    : null;
  const subtitle = input.parkedSubtitle ?? championSubtitle;
  return subtitle === null ? null : (
    <div className="mt-0.5 min-w-0 truncate text-xs text-secondary-label">{subtitle}</div>
  );
}

/** A subtitle makes a slim row two lines tall, like the multiline folder row, in the meta line's place. */
export function sidebarSlimRowLines(input: {
  readonly multiline: boolean;
  readonly metaLine: ReactElement | null;
  readonly subtitleLine: ReactElement | null;
}) {
  return {
    twoLine: input.multiline || input.subtitleLine !== null,
    secondLine: input.subtitleLine ?? (input.multiline ? input.metaLine : null),
  };
}

/** A subtitle grows a card past its fixed height, as a growing title does. */
export function sidebarCardGrows(titleGrows: boolean, subtitleLine: ReactElement | null) {
  return titleGrows || subtitleLine !== null;
}

/** A snoozed row's wake time. The clock tells it from an age at a glance; the anchor, a parked wait. */
export function SidebarRowWakeLabel(props: { readonly parked: boolean; readonly text: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs tabular-nums",
        !props.parked ? "text-info-foreground" : "text-muted-foreground",
      )}
    >
      {!props.parked ? (
        <AlarmClockIcon aria-hidden className="size-3" />
      ) : (
        <AnchorIcon aria-hidden className="size-3" />
      )}
      {props.text}
    </span>
  );
}

/** A waiting row's clock beside its status: when a time wait wakes, or how long it has waited. */
export function SidebarRowWaitClock(props: { readonly label: string }) {
  return (
    <span aria-hidden className="inline-flex items-center gap-1 font-normal tabular-nums">
      <ClockIcon className="size-3" />
      {props.label}
    </span>
  );
}

/** A waiting row's running subagent time beside its status. */
export function SidebarRowSubagentElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
}) {
  if (props.startedAt === null) return null;
  return (
    <span aria-hidden>
      <AgentElapsed
        compact
        environmentId={props.environmentId}
        agent={{ status: "running", startedAt: props.startedAt, completedAt: null }}
      />
    </span>
  );
}

type SidebarTooltipButtonProps = Omit<ComponentPropsWithoutRef<"button">, "className"> & {
  readonly kind: "discard" | "dismiss-attention" | "insert" | "settle-label";
};

const SidebarTooltipButton = forwardRef<HTMLButtonElement, SidebarTooltipButtonProps>(
  function SidebarTooltipButton({ kind, children, ...props }, ref) {
    const className =
      kind === "discard" || kind === "dismiss-attention"
        ? "inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
        : kind === "insert"
          ? "inline-flex h-full cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
          : "-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground";
    return (
      <button {...props} ref={ref} className={className}>
        {children ??
          (kind === "settle-label" ? (
            <>
              <CheckIcon className="size-3.5" />
              <T>Settle</T>
            </>
          ) : kind === "discard" ? (
            <XIcon className="size-3.5" />
          ) : kind === "dismiss-attention" ? (
            <BellOffIcon className="size-3.5" />
          ) : (
            <LinkIcon className="size-3" />
          ))}
      </button>
    );
  },
);

/** The card row's hover actions: discard draft, insert into the composer, snooze (`children`), settle. */
export function SidebarThreadRowHoverActions(props: {
  readonly snoozeMenuOpen: boolean;
  readonly onDiscardDraft: ((event: ReactMouseEvent) => void) | null;
  readonly onDismissInferredAttention?: ((event: ReactMouseEvent) => void) | null;
  readonly onInsert: (event: ReactMouseEvent) => void;
  readonly onSettle: ((event: ReactMouseEvent) => void) | null;
  readonly onSettlePointerDown: (event: ReactPointerEvent) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <span
      className={cn(
        // Mouse clicks leave Settle focused; focus-within would pin controls over
        // the status label after the pointer leaves. Use focus-visible instead.
        "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
        props.snoozeMenuOpen && "pointer-events-auto static opacity-100",
      )}
    >
      {props.onDiscardDraft ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarTooltipButton
                kind="discard"
                type="button"
                aria-label={gt`Discard draft`}
                onClick={props.onDiscardDraft}
              />
            }
          />
          <TooltipPopup side="top">
            <T>Discard draft</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {props.onDismissInferredAttention ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarTooltipButton
                kind="dismiss-attention"
                type="button"
                aria-label={gt`Dismiss Needs you`}
                onClick={props.onDismissInferredAttention}
                onPointerDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              />
            }
          />
          <TooltipPopup side="top">
            <T>Dismiss Needs you</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarTooltipButton
              kind="insert"
              type="button"
              aria-label={gt`Insert thread into the composer`}
              onClick={props.onInsert}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            />
          }
        />
        <TooltipPopup>
          <T>Insert into the composer</T>
        </TooltipPopup>
      </Tooltip>
      {props.children}
      {props.onSettle ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarTooltipButton
                kind="settle-label"
                type="button"
                aria-label={gt`Settle thread`}
                onClick={props.onSettle}
                onPointerDown={props.onSettlePointerDown}
              />
            }
          />
          <TooltipPopup>
            <T>Settle thread</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </span>
  );
}
