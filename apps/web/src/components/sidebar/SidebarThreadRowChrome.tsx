import { BellOffIcon, CheckIcon, LinkIcon, XIcon } from "lucide-react";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";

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
