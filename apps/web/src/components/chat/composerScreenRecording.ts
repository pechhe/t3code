import {
  SCREEN_RECORDING_MAX_CONTEXT_SERIALIZED_CHARS,
  SCREEN_RECORDING_MAX_EVENTS,
  type DesktopScreenRecordingInteractionEvent,
  type DesktopScreenRecordingSource,
  type ScreenRecordingCaptureGap,
  type ScreenRecordingContext,
  type ScreenRecordingElement,
  type ScreenRecordingInteractionEvent,
  type ScreenRecordingPointerButton,
} from "@t3tools/contracts";

import { msg } from "gt-react";

import { readActiveBrowserRecordingTabIds } from "~/browser/browserRecording";
import { createMediaRecorder, recordedMimeType, stopMediaStream } from "~/browser/mediaRecording";
import { m } from "~/i18n/messages";

export const COMPOSER_SCREEN_RECORDING_LIMIT_MS = 60_000;
// Agents need fast motion more than detail, and a full Retina screen cannot be captured and encoded
// at 60 fps, so the capture scales down to fit this edge; smaller windows keep their own size.
const FRAME_RATE = 60;
const MAX_EDGE = 1920;
const DISPLAY_MEDIA_OPTIONS: DisplayMediaStreamOptions = {
  audio: false,
  video: {
    frameRate: { ideal: FRAME_RATE, max: FRAME_RATE },
    width: { max: MAX_EDGE },
    height: { max: MAX_EDGE },
  },
};
// MediaRecorder treats the bitrate as a target, so leave headroom under the upload cap.
const UPLOAD_CAP_HEADROOM = 0.8;

export type ComposerScreenRecordingState =
  | { readonly phase: "idle" }
  | { readonly phase: "picking" }
  | {
      readonly phase: "recording";
      readonly startedAt: number;
      /** Recorded time before `resumedAt`; paused spans are not recorded and do not count. */
      readonly elapsedMs: number;
      /** When recording last resumed, or null while paused. */
      readonly resumedAt: number | null;
      /** What is being recorded, such as "Entire screen", where the picker says. */
      readonly source: string | null;
      /** Desktop-provided surface identity and bounds for click normalisation, when known. */
      readonly desktopSource: DesktopScreenRecordingSource | null;
      readonly canChangeSource: boolean;
      readonly markCount: number;
      readonly clickCount: number;
    }
  | { readonly phase: "finishing" };

export type ComposerScreenRecordingOutcome =
  | {
      readonly type: "recorded";
      readonly file: File;
      readonly recordingContext?: ScreenRecordingContext;
    }
  /** Browsers report a dismissed picker and a refused OS permission the same way. */
  | { readonly type: "not-allowed" }
  | { readonly type: "discarded" }
  | { readonly type: "busy" }
  | { readonly type: "failed"; readonly error: unknown };

export type ComposerScreenSourceChange =
  | { readonly type: "changed" }
  /** No change: the picker was dismissed, or there was no recording to change. */
  | { readonly type: "kept" }
  | { readonly type: "failed"; readonly error: unknown };

/** Feeds the recorder one source at a time, so the source can change without a new recording. */
export interface ComposerScreenRelay {
  readonly output: MediaStream;
  readonly use: (track: MediaStreamTrack) => void;
  readonly stop: () => void;
}

export interface ComposerScreenPick {
  readonly stream: MediaStream;
  readonly label: string | null;
  readonly desktopSource?: DesktopScreenRecordingSource | null;
}

export interface ComposerScreenMarkInput {
  readonly capturedAtMs?: number;
  readonly x?: number;
  readonly y?: number;
  readonly element?: ScreenRecordingElement;
  readonly boundsUnavailable?: boolean;
}

export interface ComposerScreenRecorderHost {
  /**
   * The desktop answers an armed browser-panel recording's display-media request by frame, and the
   * composer asks from the same frame, so the composer must not ask while one is starting or running.
   */
  readonly captureBusy: () => boolean;
  readonly getDisplayMedia: (options: DisplayMediaStreamOptions) => Promise<ComposerScreenPick>;
  readonly createRecorder: (stream: MediaStream) => MediaRecorder;
  /** Null where the browser cannot relay frames; the recording then keeps its first source. */
  readonly createRelay: () => ComposerScreenRelay | null;
  readonly now: () => number;
}

export function composerScreenRecordingSupported(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

// Chromium's frame streams; TypeScript's DOM library does not declare them.
declare const MediaStreamTrackProcessor:
  | (new (init: { readonly track: MediaStreamTrack }) => {
      readonly readable: ReadableStream<VideoFrame>;
    })
  | undefined;
declare const MediaStreamTrackGenerator:
  | (new (init: { readonly kind: "video" }) => MediaStreamTrack & {
      readonly writable: WritableStream<VideoFrame>;
    })
  | undefined;

function createBrowserScreenRelay(): ComposerScreenRelay | null {
  if (typeof MediaStreamTrackProcessor === "undefined") return null;
  if (typeof MediaStreamTrackGenerator === "undefined") return null;
  const output = new MediaStreamTrackGenerator({ kind: "video" });
  const writer = output.writable.getWriter();
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  const pump = async (source: ReadableStreamDefaultReader<VideoFrame>) => {
    for (;;) {
      const { done, value } = await source.read();
      if (done) return;
      if (reader !== source) {
        value.close();
        return;
      }
      // The generator closes each frame once written.
      void writer.write(value).catch(() => undefined);
    }
  };
  const release = () => {
    void reader?.cancel().catch(() => undefined);
    reader = null;
  };
  return {
    output: new MediaStream([output]),
    use: (track) => {
      release();
      const next = new MediaStreamTrackProcessor({ track }).readable.getReader();
      reader = next;
      void pump(next).catch(() => undefined);
    },
    stop: () => {
      release();
      output.stop();
    },
  };
}

const MAX_SOURCE_NAME_LENGTH = 60;

export function screenSourceLabel(source: DesktopScreenRecordingSource): string {
  const name =
    source.name && source.name.length > MAX_SOURCE_NAME_LENGTH
      ? `${source.name.slice(0, MAX_SOURCE_NAME_LENGTH - 1)}…`
      : source.name;
  switch (source.kind) {
    case "screen":
      return m(msg("Entire screen"));
    case "app":
      return name ? m(msg("{name} app", { name })) : m(msg("An app"));
    case "window":
      return name ? m(msg("{name} window", { name })) : m(msg("A window"));
  }
}

// Browsers say only which kind of surface was picked, never its name.
const SURFACE_LABELS: Readonly<Record<string, () => string>> = {
  monitor: () => m(msg("Entire screen")),
  window: () => m(msg("A window")),
  browser: () => m(msg("A browser tab")),
};

async function pickedSource(stream: MediaStream): Promise<{
  readonly label: string | null;
  readonly desktopSource: DesktopScreenRecordingSource | null;
}> {
  // macOS's picker gives the page an opaque surface, so only the desktop can say.
  const desktopSource = window.desktopBridge?.getScreenRecordingSource;
  if (desktopSource) {
    const source = await desktopSource().catch(() => null);
    return { label: source ? screenSourceLabel(source) : null, desktopSource: source };
  }
  const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
  const label = surface ? SURFACE_LABELS[surface]?.() : undefined;
  return { label: label ?? null, desktopSource: null };
}

export function browserComposerScreenRecorderHost(
  maxFileBytes: number,
): ComposerScreenRecorderHost {
  // The whole budget: the source can change size mid-recording, so its settings are no guide.
  const videoBitsPerSecond = Math.floor(
    (maxFileBytes * 8 * UPLOAD_CAP_HEADROOM) / (COMPOSER_SCREEN_RECORDING_LIMIT_MS / 1_000),
  );
  return {
    captureBusy: () => readActiveBrowserRecordingTabIds().size > 0,
    getDisplayMedia: async (options) => {
      // Preparation only helps the picker; a failed call must not stop the recording.
      await window.desktopBridge?.prepareScreenRecording?.().catch(() => undefined);
      const stream = await navigator.mediaDevices.getDisplayMedia(options);
      const { label, desktopSource } = await pickedSource(stream);
      return { stream, label, desktopSource };
    },
    createRecorder: (stream) => createMediaRecorder(stream, { videoBitsPerSecond }),
    createRelay: createBrowserScreenRelay,
    now: () => Date.now(),
  };
}

export function screenRecordingElapsedMs(
  state: Extract<ComposerScreenRecordingState, { phase: "recording" }>,
  now: number,
): number {
  return state.elapsedMs + (state.resumedAt === null ? 0 : now - state.resumedAt);
}

export function composerScreenRecordingFileName(startedAt: number, mimeType: string): string {
  const date = new Date(startedAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
  const extension = mimeType.toLowerCase().startsWith("video/mp4") ? "mp4" : "webm";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Attachment filename stays ASCII/locale-stable for server extension parsing and tests.
  return `Screen recording ${day} at ${time}.${extension}`;
}

const isNotAllowedError = (error: unknown) =>
  error instanceof DOMException && error.name === "NotAllowedError";

const videoOnly = (stream: MediaStream) => {
  for (const track of stream.getAudioTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
  return stream;
};

function buildBoundedRecordingContext(input: {
  readonly source: string | null;
  readonly events: ReadonlyArray<ScreenRecordingInteractionEvent>;
  readonly gaps: ReadonlySet<ScreenRecordingCaptureGap>;
}): ScreenRecordingContext {
  const source = input.source?.trim().slice(0, 200);
  const gaps = new Set(input.gaps);
  const events = [...input.events].toSorted((a, b) => a.timeMs - b.timeMs);
  const makeContext = (): ScreenRecordingContext => ({
    version: 1,
    ...(source ? { source } : {}),
    events,
    gaps: [...gaps],
  });
  while (
    events.length > 0 &&
    JSON.stringify(makeContext()).length > SCREEN_RECORDING_MAX_CONTEXT_SERIALIZED_CHARS
  ) {
    // Prefer dropping oldest clicks before newer clicks or manual marks when trimming to the wire ceiling.
    const dropIndex = events.findIndex((event) => event.kind === "click");
    events.splice(dropIndex >= 0 ? dropIndex : 0, 1);
    gaps.add("events-truncated");
  }
  return makeContext();
}

/**
 * One capture at a time. `start` settles when the capture ends, whether stopped, auto-stopped at
 * the limit, ended from the OS sharing indicator, or discarded; every path stops all tracks.
 */
export function createComposerScreenRecorder(
  host: ComposerScreenRecorderHost,
  onStateChange: (state: ComposerScreenRecordingState) => void,
) {
  let state: ComposerScreenRecordingState = { phase: "idle" };
  let discardPicking: (() => void) | null = null;
  let finishRecording: ((keep: boolean) => void) | null = null;
  let setPaused: ((paused: boolean) => void) | null = null;
  let changeRecordedSource: (() => Promise<ComposerScreenSourceChange>) | null = null;
  let recordEvent:
    | ((event: {
        readonly kind: "click" | "mark";
        readonly capturedAtMs?: number;
        readonly button?: ScreenRecordingPointerButton;
        readonly x?: number;
        readonly y?: number;
        readonly element?: ScreenRecordingElement;
        readonly boundsUnavailable?: boolean;
      }) => boolean)
    | null = null;
  let recordGap: ((gap: ScreenRecordingCaptureGap) => void) | null = null;

  const setState = (next: ComposerScreenRecordingState) => {
    state = next;
    onStateChange(next);
  };

  const record = (picked: ComposerScreenPick): Promise<ComposerScreenRecordingOutcome> => {
    const chunks: Blob[] = [];
    let source = picked.stream;
    let label = picked.label;
    let desktopSource = picked.desktopSource ?? null;
    let relay: ComposerScreenRelay | null = null;
    let recorder: MediaRecorder;
    const stopCapture = () => {
      stopMediaStream(source);
      relay?.stop();
    };
    try {
      relay = host.createRelay();
      const track = source.getVideoTracks()[0];
      if (relay && track) relay.use(track);
      recorder = host.createRecorder(relay?.output ?? source);
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      });
      recorder.start(1_000);
    } catch (error) {
      stopCapture();
      setState({ phase: "idle" });
      return Promise.resolve({ type: "failed", error });
    }
    // Registered up front: a recorder whose tracks ended stops on its own, and its final chunk
    // arrives just before this event even though `state` already reads "inactive".
    const recorderStopped = new Promise<void>((resolve) =>
      recorder.addEventListener("stop", () => resolve(), { once: true }),
    );
    const startedAt = host.now();
    let elapsedMs = 0;
    let resumedAt: number | null = startedAt;
    let lastActiveSpan: {
      readonly resumedAt: number;
      readonly endedAt: number;
      readonly elapsedAtEnd: number;
    } | null = null;
    const canChangeSource = relay !== null;
    const events: ScreenRecordingInteractionEvent[] = [];
    const gaps = new Set<ScreenRecordingCaptureGap>();
    let markCount = 0;
    let clickCount = 0;

    return new Promise((resolve) => {
      let done = false;
      let changing = false;
      let limitTimer: ReturnType<typeof setTimeout> | undefined;
      const publishRecording = () => {
        if (!done) {
          setState({
            phase: "recording",
            startedAt,
            elapsedMs,
            resumedAt,
            source: label,
            desktopSource,
            canChangeSource,
            markCount,
            clickCount,
          });
        }
      };
      const armLimit = () => {
        limitTimer = setTimeout(
          () => finishOnce(true),
          COMPOSER_SCREEN_RECORDING_LIMIT_MS - elapsedMs,
        );
      };
      // Sharing ended from the OS indicator ends the recording, but only for the current source.
      const watchSource = (stream: MediaStream) => {
        for (const track of stream.getVideoTracks()) {
          track.addEventListener(
            "ended",
            () => {
              if (source === stream) finishOnce(true);
            },
            { once: true },
          );
        }
      };
      const addInteraction = (input: {
        readonly kind: "click" | "mark";
        readonly capturedAtMs?: number;
        readonly button?: ScreenRecordingPointerButton;
        readonly x?: number;
        readonly y?: number;
        readonly element?: ScreenRecordingElement;
        readonly boundsUnavailable?: boolean;
      }): boolean => {
        if (done) return false;
        let timeMs: number;
        if (resumedAt !== null && !changing) {
          const capturedAt = input.capturedAtMs ?? host.now();
          if (capturedAt < resumedAt - 250) return false;
          timeMs = Math.max(
            0,
            Math.min(
              COMPOSER_SCREEN_RECORDING_LIMIT_MS,
              Math.round(elapsedMs + Math.max(0, capturedAt - resumedAt)),
            ),
          );
        } else if (
          input.kind === "click" &&
          input.capturedAtMs !== undefined &&
          lastActiveSpan !== null &&
          input.capturedAtMs >= lastActiveSpan.resumedAt - 250 &&
          input.capturedAtMs <= lastActiveSpan.endedAt
        ) {
          // Native click drains flush asynchronously on pause/source-switch; keep clicks captured just before pausing.
          timeMs = Math.max(
            0,
            Math.min(
              COMPOSER_SCREEN_RECORDING_LIMIT_MS,
              Math.round(
                lastActiveSpan.elapsedAtEnd - (lastActiveSpan.endedAt - input.capturedAtMs),
              ),
            ),
          );
        } else {
          return false;
        }
        if (input.boundsUnavailable) gaps.add("bounds-unavailable");
        const entry: ScreenRecordingInteractionEvent = {
          kind: input.kind,
          timeMs,
          ...(input.button ? { button: input.button } : {}),
          ...(input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : {}),
          ...(input.element ? { element: input.element } : {}),
        };
        if (events.length >= SCREEN_RECORDING_MAX_EVENTS) {
          gaps.add("events-truncated");
          const oldestClick = events.findIndex((existing) => existing.kind === "click");
          if (oldestClick >= 0) {
            events.splice(oldestClick, 1);
            clickCount = Math.max(0, clickCount - 1);
          } else {
            return false;
          }
        }
        events.push(entry);
        if (entry.kind === "mark") markCount += 1;
        else clickCount += 1;
        publishRecording();
        return true;
      };
      const addGap = (gap: ScreenRecordingCaptureGap) => {
        if (!done) gaps.add(gap);
      };
      const finish = async (keep: boolean) => {
        if (done) return;
        done = true;
        if (finishRecording === finishOnce) finishRecording = null;
        if (setPaused === pause) setPaused = null;
        if (changeRecordedSource === changeSource) changeRecordedSource = null;
        if (recordEvent === addInteraction) recordEvent = null;
        if (recordGap === addGap) recordGap = null;
        clearTimeout(limitTimer);
        if (!keep) {
          stopCapture();
          if (recorder.state !== "inactive") recorder.stop();
          setState({ phase: "idle" });
          resolve({ type: "discarded" });
          return;
        }
        setState({ phase: "finishing" });
        try {
          if (recorder.state !== "inactive") recorder.stop();
          await recorderStopped;
        } finally {
          stopCapture();
        }
        const mimeType = recordedMimeType(recorder, chunks);
        setState({ phase: "idle" });
        if (!mimeType || chunks.length === 0) {
          resolve({ type: "failed", error: new Error("The screen recording captured no video.") });
          return;
        }
        const file = new File(chunks, composerScreenRecordingFileName(startedAt, mimeType), {
          type: mimeType,
          lastModified: host.now(),
        });
        const recordingContext = buildBoundedRecordingContext({ source: label, events, gaps });
        resolve({ type: "recorded", file, recordingContext });
      };
      const finishOnce = (keep: boolean) => {
        void finish(keep).catch((error: unknown) => {
          stopCapture();
          setState({ phase: "idle" });
          resolve({ type: "failed", error });
        });
      };
      const applyPause = (paused: boolean) => {
        if (done || paused === (resumedAt === null)) return;
        const now = host.now();
        if (paused) {
          clearTimeout(limitTimer);
          const spanStart = resumedAt ?? now;
          elapsedMs += now - spanStart;
          lastActiveSpan = { resumedAt: spanStart, endedAt: now, elapsedAtEnd: elapsedMs };
          resumedAt = null;
          recorder.pause();
        } else {
          lastActiveSpan = null;
          resumedAt = now;
          recorder.resume();
          armLimit();
        }
        publishRecording();
      };
      // Changing the source holds the pause until the picker closes.
      const pause = (paused: boolean) => {
        if (!changing) applyPause(paused);
      };
      const changeSource = async (): Promise<ComposerScreenSourceChange> => {
        if (done || changing || !relay) return { type: "kept" };
        changing = true;
        // The picker is not part of what the user wants to show.
        const wasRunning = resumedAt !== null;
        applyPause(true);
        try {
          const pick = await host.getDisplayMedia(DISPLAY_MEDIA_OPTIONS);
          const next = videoOnly(pick.stream);
          const track = next.getVideoTracks()[0];
          if (done || !track) {
            stopMediaStream(next);
            return { type: "kept" };
          }
          const previous = source;
          source = next;
          label = pick.label;
          desktopSource = pick.desktopSource ?? null;
          relay.use(track);
          watchSource(next);
          stopMediaStream(previous);
          return { type: "changed" };
        } catch (error) {
          return isNotAllowedError(error) ? { type: "kept" } : { type: "failed", error };
        } finally {
          changing = false;
          if (wasRunning) applyPause(false);
          publishRecording();
        }
      };
      finishRecording = finishOnce;
      setPaused = pause;
      changeRecordedSource = changeSource;
      recordEvent = addInteraction;
      recordGap = addGap;
      publishRecording();
      armLimit();
      watchSource(source);
    });
  };

  return {
    getState: () => state,
    start: async (): Promise<ComposerScreenRecordingOutcome | null> => {
      if (state.phase !== "idle") return null;
      if (host.captureBusy()) return { type: "busy" };
      setState({ phase: "picking" });
      let discarded = false;
      const picking = () => {
        discarded = true;
      };
      discardPicking = picking;
      let pick: ComposerScreenPick;
      try {
        pick = await host.getDisplayMedia(DISPLAY_MEDIA_OPTIONS);
      } catch (error) {
        if (discardPicking === picking) discardPicking = null;
        setState({ phase: "idle" });
        if (discarded) return { type: "discarded" };
        return isNotAllowedError(error) ? { type: "not-allowed" } : { type: "failed", error };
      }
      if (discardPicking === picking) discardPicking = null;
      if (discarded) {
        stopMediaStream(pick.stream);
        setState({ phase: "idle" });
        return { type: "discarded" };
      }
      return record({
        stream: videoOnly(pick.stream),
        label: pick.label,
        ...(pick.desktopSource !== undefined ? { desktopSource: pick.desktopSource } : {}),
      });
    },
    mark: (sample?: ComposerScreenMarkInput): boolean =>
      recordEvent?.({ kind: "mark", ...sample }) ?? false,
    recordInteraction: (event: DesktopScreenRecordingInteractionEvent): boolean =>
      recordEvent?.(event) ?? false,
    noteCaptureGap: (gap: ScreenRecordingCaptureGap) => recordGap?.(gap),
    stop: () => finishRecording?.(true),
    pause: () => setPaused?.(true),
    resume: () => setPaused?.(false),
    /** Opens the picker again; the recording continues from whatever the user picks. */
    changeSource: (): Promise<ComposerScreenSourceChange> =>
      changeRecordedSource?.() ?? Promise.resolve({ type: "kept" }),
    discard: () => {
      discardPicking?.();
      discardPicking = null;
      finishRecording?.(false);
    },
  };
}

export type ComposerScreenRecorder = ReturnType<typeof createComposerScreenRecorder>;
