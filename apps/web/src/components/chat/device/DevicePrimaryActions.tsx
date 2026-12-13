import {
  useRef,
  type MouseEventHandler,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  CornerUpRightIcon,
  ListPlusIcon,
  PlayIcon,
} from "lucide-react";
import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { dialClicks, pressClick } from "~/lib/interfaceSounds";
import { cn, isMacPlatform } from "~/lib/utils";
import { useShortcutModifierState } from "../../../shortcutModifierState";
import { Spinner } from "../../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { DeviceUnit } from "./DeviceUnit";

type StopPhase = "pending" | "timedOut" | "landed" | null;

/**
 * The dial clicks down on press and up on release, like peach-pi's. A send or queue cue stands
 * in for the click, so a dial that sends asks at each press whether to click.
 */
function useDialPointer(preserveComposerFocusOnPointerDown: boolean) {
  const releaseDialRef = useRef<(() => void) | null>(null);
  const releaseDial = () => {
    releaseDialRef.current?.();
    releaseDialRef.current = null;
  };
  return (clicks: () => boolean) => ({
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (preserveComposerFocusOnPointerDown) event.preventDefault();
      if (event.button === 0 && !event.currentTarget.matches(":disabled") && clicks()) {
        releaseDialRef.current = pressClick();
      }
    },
    onPointerUp: releaseDial,
    onPointerLeave: releaseDial,
    onPointerCancel: () => {
      releaseDialRef.current = null;
    },
  });
}

/** Stop as the device's dial, or as a cap beside a pending question's dial. */
/**
 * The expanded composer's Stop: the device dial or cap, or Peach's plain round Stop, which stays
 * full strength while stopping. The collapsed composer keeps upstream's Stop.
 */
export function DeviceStopButton(props: {
  device: boolean;
  stopPhase: StopPhase;
  canOperateThread: boolean;
  insidePendingAction: boolean;
  preserveComposerFocusOnPointerDown: boolean;
  onStopRequested: () => void;
  onInterrupt: () => void;
}) {
  const gt = useGT();
  const pointerProps = useDialPointer(props.preserveComposerFocusOnPointerDown);
  const isStopDisabled = props.stopPhase === "pending";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={
              props.device
                ? props.insidePendingAction
                  ? "device-cap device-cap--stop"
                  : "send-dial send-dial--stop"
                : cn(
                    "flex shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-control-highlight transition-colors duration-150 hover:bg-destructive active:inset-shadow-control-pressed active:shadow-none [&_svg]:pointer-events-none",
                    props.insidePendingAction ? "size-8 sm:size-7" : "size-8 sm:h-8 sm:w-8",
                  )
            }
            {...(props.device
              ? pointerProps(() => true)
              : props.preserveComposerFocusOnPointerDown
                ? {
                    onPointerDown: (event: ReactPointerEvent<HTMLElement>) =>
                      event.preventDefault(),
                  }
                : undefined)}
            disabled={!props.canOperateThread || isStopDisabled}
            onClick={() => {
              if (!props.canOperateThread || isStopDisabled) return;
              props.onStopRequested();
              props.onInterrupt();
            }}
            aria-label={props.stopPhase === "pending" ? gt`Stopping` : gt`Stop generation`}
          />
        }
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1.5" />
        </svg>
      </TooltipTrigger>
      <TooltipPopup>
        {props.stopPhase === "pending"
          ? gt`Stopping…`
          : props.stopPhase === "landed"
            ? gt`Stopped`
            : gt`Interrupt`}
      </TooltipPopup>
    </Tooltip>
  );
}

/** A pending question's Stop, Prev and Next/Submit as engraved device units. */
export function DevicePendingActions(props: {
  pendingAction: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    isResponding: boolean;
    isComplete: boolean;
  };
  canOperateThread: boolean;
  isEnvironmentUnavailable: boolean;
  stopPhase: StopPhase;
  stopButton: ReactNode;
  submitLabel: string;
  preserveComposerFocusOnPointerDown: boolean;
  onPreviousPendingQuestion: () => void;
}) {
  const gt = useGT();
  const { pendingAction } = props;
  const pointerProps = useDialPointer(props.preserveComposerFocusOnPointerDown);
  const submitDisabled =
    !props.canOperateThread ||
    props.isEnvironmentUnavailable ||
    pendingAction.isResponding ||
    (pendingAction.isLastQuestion ? !pendingAction.isComplete : !pendingAction.canAdvance);
  return (
    <div className="device-actions">
      {props.stopButton === null ? null : (
        <DeviceUnit caption={gt`Stop`} lit>
          {props.stopButton}
        </DeviceUnit>
      )}
      {pendingAction.questionIndex > 0 ? (
        <DeviceUnit caption={gt`Prev`} lit={false}>
          <button
            type="button"
            className="device-cap"
            {...pointerProps(() => true)}
            onClick={props.onPreviousPendingQuestion}
            disabled={pendingAction.isResponding}
            aria-label={gt`Previous question`}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </button>
        </DeviceUnit>
      ) : null}
      <DeviceUnit
        caption={
          pendingAction.isResponding
            ? gt`Sending`
            : pendingAction.isLastQuestion
              ? gt`Submit`
              : gt`Next · ${{ number: pendingAction.questionIndex + 1 }}`
        }
        lit
      >
        <button
          type="submit"
          className="send-dial"
          data-has-input={submitDisabled ? undefined : ""}
          {...pointerProps(() => dialClicks(false))}
          onClick={(event) => {
            if (props.stopPhase === "landed") event.preventDefault();
          }}
          disabled={submitDisabled}
          aria-label={props.submitLabel}
        >
          {pendingAction.isResponding ? (
            <Spinner size="sm" aria-hidden="true" />
          ) : pendingAction.isLastQuestion ? (
            <CheckIcon aria-hidden="true" />
          ) : (
            <ArrowRightIcon aria-hidden="true" />
          )}
        </button>
      </DeviceUnit>
    </div>
  );
}

/**
 * Send as the composer's machined dial, captioned with what it will do. The device shows
 * compact-on-send as a flag on its screen, so the dial only mirrors it.
 */
export function DeviceSendDial(props: {
  sendPressKey: number;
  isRunning: boolean;
  followUpBehavior: "queue" | "steer";
  canSteer: boolean;
  isEnvironmentUnavailable: boolean;
  isPreparingWorktree: boolean;
  isBusyOrHeld: boolean;
  showResume: boolean;
  isEditingQueuedMessage: boolean;
  isQueuing: boolean;
  compactsBeforeSend: boolean;
  hasSendableContent: boolean;
  disabled: boolean;
  submitStatus: string | null;
  submitLabel: string;
  submitTooltip: string;
  stopPhase: StopPhase;
  preserveComposerFocusOnPointerDown: boolean;
  onSubmitMessage: MouseEventHandler<HTMLButtonElement> | undefined;
  onResume: (() => void) | undefined;
}) {
  const pointerProps = useDialPointer(props.preserveComposerFocusOnPointerDown);
  const shortcutModifiers = useShortcutModifierState();
  // What a send would do even while editing a queued message, whose label stays "Update".
  const dispatchesQueued =
    resolveComposerDispatchMode({
      running: props.isRunning,
      activeTurnDefault: props.followUpBehavior,
      canSteer: props.canSteer,
      alternateModifier: isMacPlatform(navigator.platform)
        ? shortcutModifiers.metaKey
        : shortcutModifiers.ctrlKey,
    }) === "queue";
  const showsCompact = props.compactsBeforeSend && props.submitStatus === null;
  const caption = props.isEnvironmentUnavailable
    ? "Offline"
    : props.isPreparingWorktree
      ? "Worktree"
      : props.isBusyOrHeld
        ? "Sending"
        : props.showResume
          ? "Resume"
          : props.isEditingQueuedMessage
            ? "Update"
            : props.compactsBeforeSend
              ? "Compact + send"
              : props.isQueuing
                ? "Queue"
                : props.isRunning
                  ? "Steer"
                  : "Send";
  return (
    <DeviceUnit caption={caption} lit={caption !== "Send" && caption !== "Offline"}>
      <Tooltip key="submit">
        <TooltipTrigger render={<span className="inline-flex" />}>
          <button
            key={props.sendPressKey}
            type={props.showResume ? "button" : "submit"}
            data-has-input={
              props.hasSendableContent || props.showResume || props.isRunning ? "" : undefined
            }
            className={cn(
              "send-dial",
              props.sendPressKey > 0 && "send-dial--pressed",
              showsCompact && "send-dial--compact",
            )}
            {...pointerProps(() => props.showResume || dialClicks(dispatchesQueued))}
            onClick={(event) => {
              if (props.stopPhase === "landed") {
                event.preventDefault();
                return;
              }
              if (props.showResume) props.onResume?.();
              else props.onSubmitMessage?.(event);
            }}
            disabled={props.disabled}
            aria-label={props.submitStatus ?? props.submitLabel}
            aria-busy={props.isBusyOrHeld || undefined}
          >
            {props.isBusyOrHeld ? (
              <Spinner size="sm" aria-hidden="true" />
            ) : props.showResume ? (
              <PlayIcon className="size-4 fill-current" aria-hidden="true" />
            ) : props.isEditingQueuedMessage ? (
              <CheckIcon className="size-4" aria-hidden="true" />
            ) : props.isRunning && props.isQueuing ? (
              <ListPlusIcon className="size-4" aria-hidden="true" />
            ) : props.isRunning ? (
              <CornerUpRightIcon className="size-4" aria-hidden="true" />
            ) : showsCompact ? (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path
                  d="M7 12.5V5.5M7 5.5L3.5 9M7 5.5L10.5 9M2.5 2h9"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path
                  d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        </TooltipTrigger>
        <TooltipPopup>{props.submitTooltip}</TooltipPopup>
      </Tooltip>
    </DeviceUnit>
  );
}
