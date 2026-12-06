import type { DesktopScreenRecordingSupport } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  FlagIcon,
  PauseIcon,
  PlayIcon,
  ScreenShareIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { momentaryKeyProps } from "~/lib/interfaceSounds";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  COMPOSER_SCREEN_RECORDING_LIMIT_MS,
  composerScreenRecordingSupported,
  type ComposerScreenRecordingState,
  screenRecordingElapsedMs,
} from "./composerScreenRecording";
import { DeviceUnit } from "./device/DeviceUnit";
import { screenRecordingControls, useScreenRecording } from "./screenRecordingSession";

// The desktop's answer is fixed for the life of the app, so every composer shares one read.
let desktopSupport: DesktopScreenRecordingSupport | null | undefined;
let desktopSupportRead: Promise<void> | null = null;

/**
 * Electron passes the browser capability check everywhere, but it can only let the user pick a
 * source where the desktop reports support, so Record stays hidden elsewhere.
 */
export function useComposerScreenRecordingAvailable(): boolean {
  const bridge = window.desktopBridge;
  const getSupport = bridge?.getScreenRecordingSupport;
  const [support, setSupport] = useState(desktopSupport);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the one-time desktop capability IPC probe into local state
  useEffect(() => {
    if (!getSupport || support !== undefined) return;
    let active = true;
    if (!desktopSupportRead) {
      desktopSupportRead = getSupport().then(
        (value) => {
          desktopSupport = value;
        },
        () => {
          desktopSupport = null;
        },
      );
    }
    void desktopSupportRead.then(() => {
      if (active) setSupport(desktopSupport);
    });
    return () => {
      active = false;
    };
  }, [getSupport, support]);
  if (!composerScreenRecordingSupported()) return false;
  // Desktop builds without the support check also lack the display-media handler.
  if (bridge) return support === "supported";
  return true;
}

const formatClock = (ms: number) => {
  const seconds = Math.floor(Math.max(0, Math.min(ms, COMPOSER_SCREEN_RECORDING_LIMIT_MS)) / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

function RecordingElapsed({
  state,
}: {
  readonly state: Extract<ComposerScreenRecordingState, { phase: "recording" }>;
}) {
  const [now, setNow] = useState(() => Date.now());
  const running = state.resumedAt !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the visible recording timer once per second while unpaused
  useEffect(() => {
    if (!running) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [running]);
  const sampleNow = state.resumedAt === null ? now : Math.max(now, state.resumedAt);
  return (
    <span role="timer" className="text-muted-foreground text-xs tabular-nums">
      {formatClock(screenRecordingElapsedMs(state, sampleNow))} /{" "}
      {formatClock(COMPOSER_SCREEN_RECORDING_LIMIT_MS)}
    </span>
  );
}

export function ComposerScreenRecordControl({
  busy,
  device = false,
  onStart,
}: {
  readonly busy: boolean;
  /** Render as the machined composer's small round cap with a red lamp. */
  readonly device?: boolean;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const tooltip = busy
    ? gt("A recording is in progress")
    : gt("Record a screen or window (up to 1 minute)");
  if (device) {
    return (
      <DeviceUnit caption={gt("Rec")}>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="device-cap device-cap--record"
                data-recording={busy || undefined}
                disabled={busy}
                {...momentaryKeyProps(onStart)}
                aria-label={gt("Record screen")}
              />
            }
          >
            <span className="device-cap__lamp" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipPopup>{tooltip}</TooltipPopup>
        </Tooltip>
      </DeviceUnit>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            onPointerDown={(event) => event.preventDefault()}
            onClick={onStart}
            aria-label={gt("Record screen")}
          />
        }
      >
        <ScreenShareIcon />
      </TooltipTrigger>
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

function RecordingMarkButton({
  markCount,
  paused,
}: {
  readonly markCount: number;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const [settledCount, setSettledCount] = useState(markCount);
  const flashing = markCount > 0 && markCount > settledCount;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief non-continuous confirmation flash after a mark is recorded
  useEffect(() => {
    if (markCount === settledCount) return;
    const timer = window.setTimeout(() => setSettledCount(markCount), 380);
    return () => window.clearTimeout(timer);
  }, [markCount, settledCount]);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={flashing ? "secondary" : "ghost"}
            size="sm"
            disabled={paused}
            aria-label={
              markCount > 0
                ? gt("Mark this moment ({count} marked)", { count: markCount })
                : gt("Mark this moment")
            }
            onClick={screenRecordingControls.mark}
          />
        }
      >
        <FlagIcon className={markCount > 0 ? "text-warning" : undefined} />
        <span>
          <T>Mark</T>
        </span>
        {markCount > 0 ? <span className="tabular-nums">{markCount}</span> : null}
      </TooltipTrigger>
      <TooltipPopup>
        <T>Mark this moment (⌃⌥M)</T>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Recording controls on every screen, for clients where the desktop does not show them outside
 * the window. A recording keeps going across threads, so its controls cannot live in a composer.
 */
export function ScreenRecordingBar() {
  const gt = useGT();
  const { state, origin, indicator } = useScreenRecording();
  if (state.phase !== "recording" || indicator !== "none") return null;
  const paused = state.resumedAt === null;
  return (
    <div
      role="region"
      aria-label={gt("Screen recording")}
      className="bg-popover text-popover-foreground fixed top-2 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border py-1 pr-1 pl-3 shadow-lg"
    >
      <span
        aria-hidden
        className={
          paused ? "bg-muted-foreground size-2 rounded-full" : "bg-destructive size-2 rounded-full"
        }
      />
      <RecordingElapsed state={state} />
      {origin ? (
        <span className="text-muted-foreground max-w-48 truncate text-xs">
          {gt("for {title}", { title: origin.title })}
        </span>
      ) : null}
      {state.canChangeSource ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={
                  state.source
                    ? gt("Recording {source}. Change what's recorded", { source: state.source })
                    : gt("Change what's recorded")
                }
                onClick={screenRecordingControls.changeSource}
              />
            }
          >
            <ScreenShareIcon />
            {state.source ? <span className="max-w-40 truncate">{state.source}</span> : null}
          </TooltipTrigger>
          <TooltipPopup>
            <T>Change what's recorded</T>
          </TooltipPopup>
        </Tooltip>
      ) : state.source ? (
        <span className="text-muted-foreground max-w-40 truncate text-xs">{state.source}</span>
      ) : null}
      <RecordingMarkButton markCount={state.markCount} paused={paused} />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={paused ? gt("Resume recording") : gt("Pause recording")}
        onClick={paused ? screenRecordingControls.resume : screenRecordingControls.pause}
      >
        {paused ? <PlayIcon /> : <PauseIcon />}
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={screenRecordingControls.stop}>
        <SquareIcon />
        <T>Stop</T>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={gt("Discard recording")}
        onClick={screenRecordingControls.discard}
      >
        <Trash2Icon />
      </Button>
    </div>
  );
}
