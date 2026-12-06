import type {
  DesktopScreenRecordingIndicatorAction,
  DesktopScreenRecordingInteractionEvent,
  ScreenRecordingContext,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { videoMimeType } from "~/types";
import { toastManager } from "../ui/toast";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import {
  browserComposerScreenRecorderHost,
  COMPOSER_SCREEN_RECORDING_LIMIT_MS,
  createComposerScreenRecorder,
  type ComposerScreenRecorder,
  type ComposerScreenRecordingState,
} from "./composerScreenRecording";

/** The thread a recording attaches to: the one where Record was pressed. */
export interface ScreenRecordingOrigin {
  readonly target: ComposerThreadTarget;
  readonly title: string;
  readonly open: () => void;
}

export interface ScreenRecordingSnapshot {
  readonly state: ComposerScreenRecordingState;
  readonly origin: ScreenRecordingOrigin | null;
  /**
   * Whether the desktop shows the controls outside the window, so the app needs no bar. "pending"
   * keeps the bar from flashing up while the desktop places its indicator.
   */
  readonly indicator: "none" | "pending" | "shown";
}

// One capture at a time for the whole app, so a recording outlives the composer that started it.
let recorder: ComposerScreenRecorder | null = null;
let snapshot: ScreenRecordingSnapshot = {
  state: { phase: "idle" },
  origin: null,
  indicator: "none",
};
const listeners = new Set<() => void>();
let indicatorRevision = 0;
let indicatorActionsSubscribed = false;
let interactionsSubscribed = false;
let captureRevision = 0;
let lastCaptureKey: string | null = null;
let desktopShortcutRegistered = false;
let webShortcutInstalled = false;
// Pressing Stop takes the user back to the recording's thread; the time limit stopping it does not.
let stopRequested = false;

const publish = (next: Partial<ScreenRecordingSnapshot>) => {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
};

const showIndicator = (state: ComposerScreenRecordingState) => {
  const setIndicator = window.desktopBridge?.setScreenRecordingIndicator;
  if (!setIndicator || (state.phase !== "recording" && snapshot.indicator === "none")) return;
  const revision = ++indicatorRevision;
  if (state.phase === "recording" && snapshot.indicator === "none")
    publish({ indicator: "pending" });
  const indicator =
    state.phase === "recording"
      ? {
          elapsedMs: state.elapsedMs,
          resumedAt: state.resumedAt,
          limitMs: COMPOSER_SCREEN_RECORDING_LIMIT_MS,
          source: state.source,
          canChangeSource: state.canChangeSource,
          markCount: state.markCount,
        }
      : null;
  void setIndicator(indicator).then(
    (shown) => {
      if (revision === indicatorRevision) publish({ indicator: shown ? "shown" : "none" });
    },
    () => {
      if (revision === indicatorRevision) publish({ indicator: "none" });
    },
  );
};

export function isScreenRecordingMarkShortcut(event: {
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly code: string;
}): boolean {
  return (
    event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && event.code === "KeyM"
  );
}

const onWebMarkKeydown = (event: KeyboardEvent) => {
  if (desktopShortcutRegistered || !isScreenRecordingMarkShortcut(event)) return;
  if (snapshot.state.phase !== "recording" || snapshot.state.resumedAt === null) return;
  event.preventDefault();
  screenRecordingControls.mark();
};

const syncWebMarkShortcut = (active: boolean) => {
  if (typeof window === "undefined") return;
  if (active && !webShortcutInstalled) {
    window.addEventListener("keydown", onWebMarkKeydown, true);
    webShortcutInstalled = true;
  } else if (!active && webShortcutInstalled) {
    window.removeEventListener("keydown", onWebMarkKeydown, true);
    webShortcutInstalled = false;
  }
};

const syncDesktopCapture = (state: ComposerScreenRecordingState) => {
  const activeRecorder = recorder;
  if (state.phase !== "recording") {
    syncWebMarkShortcut(false);
    desktopShortcutRegistered = false;
    if (lastCaptureKey !== null) {
      lastCaptureKey = null;
      const revision = ++captureRevision;
      void window.desktopBridge?.setScreenRecordingCapture?.(null).catch(() => {
        if (revision === captureRevision) desktopShortcutRegistered = false;
      });
    }
    return;
  }
  syncWebMarkShortcut(true);
  const paused = state.resumedAt === null;
  const key = JSON.stringify({ paused, source: state.desktopSource });
  if (key === lastCaptureKey) return;
  lastCaptureKey = key;
  const setCapture = window.desktopBridge?.setScreenRecordingCapture;
  if (!setCapture) {
    desktopShortcutRegistered = false;
    activeRecorder?.noteCaptureGap("clicks-unavailable");
    return;
  }
  const revision = ++captureRevision;
  void setCapture({ paused, source: state.desktopSource }).then(
    (status) => {
      if (revision !== captureRevision || recorder !== activeRecorder) return;
      desktopShortcutRegistered = status.shortcutRegistered;
      if (!status.clicksAvailable) {
        activeRecorder?.noteCaptureGap("clicks-unavailable");
      } else if (!status.accessibilityAvailable) {
        activeRecorder?.noteCaptureGap("accessibility-unavailable");
      }
      if (!status.boundsAvailable) activeRecorder?.noteCaptureGap("bounds-unavailable");
      if (!status.shortcutRegistered) activeRecorder?.noteCaptureGap("shortcut-unavailable");
    },
    () => {
      if (revision !== captureRevision || recorder !== activeRecorder) return;
      desktopShortcutRegistered = false;
      activeRecorder?.noteCaptureGap("clicks-unavailable");
      activeRecorder?.noteCaptureGap("shortcut-unavailable");
    },
  );
};

const subscribeToIndicatorActions = () => {
  const onAction = window.desktopBridge?.onScreenRecordingIndicatorAction;
  if (indicatorActionsSubscribed || !onAction) return;
  indicatorActionsSubscribed = true;
  onAction((action: DesktopScreenRecordingIndicatorAction) =>
    action === "change-source"
      ? screenRecordingControls.changeSource()
      : screenRecordingControls[action](),
  );
};

const subscribeToDesktopInteractions = () => {
  const onInteraction = window.desktopBridge?.onScreenRecordingInteraction;
  if (interactionsSubscribed || !onInteraction) return;
  interactionsSubscribed = true;
  onInteraction((event: DesktopScreenRecordingInteractionEvent) => {
    recorder?.recordInteraction(event);
  });
};

const onStateChange = (state: ComposerScreenRecordingState) => {
  publish({ state });
  showIndicator(state);
  syncDesktopCapture(state);
};

export const screenRecordingControls = {
  mark: () => {
    const current = recorder;
    if (!current) return;
    const state = current.getState();
    if (state.phase !== "recording" || state.resumedAt === null) return;
    const capturedAtMs = Date.now();
    const captureMark = window.desktopBridge?.captureScreenRecordingMark;
    if (!captureMark) {
      current.mark({ capturedAtMs });
      return;
    }
    void captureMark().then(
      (sample) => {
        if (recorder !== current) return;
        current.mark({
          capturedAtMs: sample.capturedAtMs || capturedAtMs,
          ...(sample.x !== undefined && sample.y !== undefined ? { x: sample.x, y: sample.y } : {}),
          ...(sample.element ? { element: sample.element } : {}),
          ...(!sample.boundsAvailable ? { boundsUnavailable: true } : {}),
        });
      },
      () => {
        if (recorder === current) current.mark({ capturedAtMs });
      },
    );
  },
  pause: () => recorder?.pause(),
  resume: () => recorder?.resume(),
  stop: () => {
    if (!recorder) return;
    stopRequested = true;
    recorder.stop();
  },
  discard: () => recorder?.discard(),
  changeSource: () => {
    void recorder?.changeSource().then((change) => {
      if (change.type !== "failed") return;
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't change what's recorded")),
        description: change.error instanceof Error ? change.error.message : undefined,
      });
    });
  },
};

// A recording that cannot attach is still the user's work, so offer it as a download.
const reportUnattached = (file: File, description: string) => {
  const id = toastManager.add({
    type: "error",
    title: m(msg("Couldn't attach the recording")),
    description,
    actionProps: {
      children: m(msg("Save video")),
      onClick: () => {
        toastManager.close(id);
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      },
    },
  });
};

const attach = (
  origin: ScreenRecordingOrigin,
  file: File,
  maxFileBytes: number,
  recordingContext?: ScreenRecordingContext,
) => {
  if (file.size > maxFileBytes) {
    reportUnattached(file, fileAttachmentTooLargeMessage(file.name, maxFileBytes));
    return;
  }
  const mimeType = videoMimeType({ name: file.name, mimeType: file.type }) ?? file.type;
  const stored = useComposerDraftStore.getState().addFiles(
    origin.target,
    [
      {
        type: "file",
        id: randomUUID(),
        name: file.name,
        mimeType,
        sizeBytes: file.size,
        file: file.type === mimeType ? file : new File([file], file.name, { type: mimeType }),
        ...(recordingContext ? { recordingContext } : {}),
      },
    ],
    { appendReference: true },
  );
  if (stored.length === 0) {
    reportUnattached(
      file,
      m(
        msg(
          'The draft in "{title}" is full or no longer exists. Save the video to attach it yourself.',
          { title: origin.title },
        ),
      ),
    );
    return;
  }
  if (stopRequested) {
    origin.open();
    toastManager.add({
      type: "success",
      title: m(msg("Recording attached")),
      description: m(msg('Added to the draft in "{title}".', { title: origin.title })),
    });
    return;
  }
  const id = toastManager.add({
    type: "success",
    title: m(msg("Recording attached")),
    description: m(msg('Added to the draft in "{title}".', { title: origin.title })),
    actionProps: {
      children: m(msg("Open")),
      onClick: () => {
        toastManager.close(id);
        origin.open();
      },
    },
  });
};

/**
 * A refused macOS Screen Recording permission arrives as the same `NotAllowedError` as a dismissed
 * picker, so ask the desktop shell, which SnapShot already uses for this.
 */
async function explainRefusedScreenRecording(): Promise<void> {
  const bridge = window.desktopBridge;
  if (!bridge?.getSnapShotState || !bridge.setupSnapShot) return;
  const state = await bridge.getSnapShotState().catch(() => null);
  if (state?.macPermissions?.screenRecording !== false) return;
  const id = toastManager.add({
    type: "error",
    title: m(msg("T3 Code can't record your screen")),
    description: m(msg("Allow Screen Recording in System Settings, then restart T3 Code.")),
    actionProps: {
      children: m(msg("Open System Settings")),
      onClick: () => {
        toastManager.close(id);
        void bridge.setupSnapShot?.("allow-screen-recording").catch(() => undefined);
      },
    },
  });
}

export async function startScreenRecording(
  origin: ScreenRecordingOrigin,
  maxFileBytes: number,
): Promise<void> {
  if (recorder) return;
  subscribeToIndicatorActions();
  subscribeToDesktopInteractions();
  const current = createComposerScreenRecorder(
    browserComposerScreenRecorderHost(maxFileBytes),
    onStateChange,
  );
  recorder = current;
  stopRequested = false;
  publish({ origin });
  const outcome = await current.start();
  if (recorder === current) recorder = null;
  publish({ origin: null });
  if (outcome?.type === "recorded") {
    attach(origin, outcome.file, maxFileBytes, outcome.recordingContext);
  } else if (outcome?.type === "busy") {
    toastManager.add({
      type: "info",
      title: m(msg("A browser recording is in progress.")),
      description: m(msg("Stop it before recording your screen.")),
    });
  } else if (outcome?.type === "not-allowed") {
    await explainRefusedScreenRecording();
  } else if (outcome?.type === "failed") {
    toastManager.add({
      type: "error",
      title: m(msg("Couldn't record the screen")),
      description: outcome.error instanceof Error ? outcome.error.message : undefined,
    });
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => snapshot;

export function useScreenRecording(): ScreenRecordingSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
