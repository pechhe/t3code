import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { PersistedComposerDraftFileAttachment, useComposerDraftStore } from "~/composerDraftStore";
import { getUploadedAttachments, useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import type {
  ComposerScreenRecordingOutcome,
  ComposerScreenRecordingState,
} from "./composerScreenRecording";

const finish = vi.hoisted(() => ({
  current: null as ((outcome: ComposerScreenRecordingOutcome) => void) | null,
  report: null as ((state: ComposerScreenRecordingState) => void) | null,
  state: { phase: "idle" } as ComposerScreenRecordingState,
  mark: vi.fn(() => true),
  recordInteraction: vi.fn(() => true),
  noteCaptureGap: vi.fn(),
}));
vi.mock("./composerScreenRecording", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./composerScreenRecording")>()),
  browserComposerScreenRecorderHost: () => ({}),
  createComposerScreenRecorder: (
    _host: unknown,
    onState: (state: ComposerScreenRecordingState) => void,
  ) => ({
    getState: () => finish.state,
    start: () => {
      finish.report = (next) => {
        finish.state = next;
        onState(next);
      };
      return new Promise<ComposerScreenRecordingOutcome>((resolve) => {
        finish.current = resolve;
      });
    },
    mark: finish.mark,
    recordInteraction: finish.recordInteraction,
    noteCaptureGap: finish.noteCaptureGap,
    pause: () => undefined,
    resume: () => undefined,
    stop: () => undefined,
    discard: () => undefined,
  }),
}));

const { isScreenRecordingMarkShortcut, screenRecordingControls, startScreenRecording } =
  await import("./screenRecordingSession");
const decodePersistedDraftFile = Schema.decodeSync(PersistedComposerDraftFileAttachment);

const environmentId = EnvironmentId.make("environment-1");
const started = { environmentId, threadId: ThreadId.make("thread-started") };
const visited = { environmentId, threadId: ThreadId.make("thread-visited") };

beforeEach(() => {
  finish.state = { phase: "idle" };
  finish.mark.mockClear();
  finish.recordInteraction.mockClear();
  finish.noteCaptureGap.mockClear();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
});

it("attaches the recording to the thread it started in, not the one open when it stops", async () => {
  const store = useComposerDraftStore.getState();
  store.setPrompt(started, "Look at this glitch");
  const recording = startScreenRecording(
    { target: started, title: "Glitch", open: () => undefined },
    1_000_000,
  );
  // The user moves to another thread and works there while recording.
  store.setPrompt(visited, "Unrelated draft");
  finish.current?.({
    type: "recorded",
    file: new File(["frames"], "Screen recording.webm", { type: "video/webm;codecs=vp9" }),
  });
  await recording;

  const draft = store.getComposerDraft(started);
  expect(draft?.files.map((file) => [file.name, file.mimeType])).toEqual([
    ["Screen recording.webm", "video/webm"],
  ]);
  expect(draft?.prompt).toContain("Look at this glitch");
  expect(draft?.prompt.length).toBeGreaterThan("Look at this glitch".length);
  expect(store.getComposerDraft(visited)?.files ?? []).toEqual([]);
  expect(store.getComposerDraft(visited)?.prompt).toBe("Unrelated draft");
});

const recordAndFinish = async (stopFirst: boolean) => {
  const open = vi.fn();
  useComposerDraftStore.getState().setPrompt(started, "Look at this glitch");
  const recording = startScreenRecording({ target: started, title: "Glitch", open }, 1_000_000);
  if (stopFirst) screenRecordingControls.stop();
  finish.current?.({
    type: "recorded",
    file: new File(["frames"], "Screen recording.webm", { type: "video/webm" }),
  });
  await recording;
  return open;
};

it("opens the recording's thread when the user presses Stop", async () => {
  expect(await recordAndFinish(true)).toHaveBeenCalledOnce();
});

it("stays put when the time limit ends the recording", async () => {
  expect(await recordAndFinish(false)).not.toHaveBeenCalled();
});

it("attaches recordingContext onto the draft file, ignores Mark while paused, and matches Ctrl+Alt+M", async () => {
  expect(
    isScreenRecordingMarkShortcut({
      ctrlKey: true,
      altKey: true,
      metaKey: false,
      shiftKey: false,
      code: "KeyM",
    }),
  ).toBe(true);
  expect(
    isScreenRecordingMarkShortcut({
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      code: "KeyM",
    }),
  ).toBe(false);

  const recording = startScreenRecording(
    { target: started, title: "Glitch", open: () => undefined },
    1_000_000,
  );
  // While paused, Mark is a no-op.
  finish.report?.({
    phase: "recording",
    startedAt: 1000,
    elapsedMs: 2000,
    resumedAt: null,
    source: "Entire screen",
    desktopSource: null,
    canChangeSource: true,
    markCount: 0,
    clickCount: 0,
  });
  screenRecordingControls.mark();
  expect(finish.mark).not.toHaveBeenCalled();

  // While running, Mark records on the active recorder.
  finish.report?.({
    phase: "recording",
    startedAt: 1000,
    elapsedMs: 2000,
    resumedAt: 4000,
    source: "Entire screen",
    desktopSource: null,
    canChangeSource: true,
    markCount: 0,
    clickCount: 0,
  });
  screenRecordingControls.mark();
  expect(finish.mark).toHaveBeenCalledTimes(1);

  const recordingContext = {
    version: 1 as const,
    source: "Entire screen",
    events: [{ kind: "mark" as const, timeMs: 2500 }],
    gaps: ["clicks-unavailable" as const],
  };
  finish.current?.({
    type: "recorded",
    file: new File(["frames"], "Screen recording.webm", { type: "video/webm" }),
    recordingContext,
  });
  await recording;

  const draft = useComposerDraftStore.getState().getComposerDraft(started);
  expect(draft?.files[0]?.recordingContext).toEqual(recordingContext);

  // Persisted draft schema preserves recordingContext across reloads.
  const persisted = decodePersistedDraftFile({
    id: draft!.files[0]!.id,
    name: draft!.files[0]!.name,
    mimeType: draft!.files[0]!.mimeType,
    sizeBytes: draft!.files[0]!.sizeBytes,
    attachmentId: "pending-00000000-0000-4000-8000-000000000001-webm",
    environmentId,
    recordingContext,
  });
  expect(persisted.recordingContext).toEqual(recordingContext);

  // Ready uploads forward recordingContext onto the sent ChatFileAttachment payload.
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [draft!.files[0]!.id]: {
        status: "ready",
        environmentId,
        attachmentId: "pending-00000000-0000-4000-8000-000000000001-webm",
      },
    },
  });
  const sent = getUploadedAttachments({ environmentId, images: draft!.files });
  expect(sent?.[0]).toMatchObject({
    type: "file",
    id: "pending-00000000-0000-4000-8000-000000000001-webm",
    recordingContext,
  });
});
