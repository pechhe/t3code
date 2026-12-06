import { describe, expect, it } from "vite-plus/test";
import { ChatAttachmentId } from "@t3tools/contracts";

import { providerVideoFrameLabel } from "./attachmentPrompt.ts";

describe("providerVideoFrameLabel (fork recording anchors)", () => {
  const baseFrame = {
    videoAttachmentId: ChatAttachmentId.make("thread-00000000-0000-4000-8000-000000000001-webm"),
    videoName: "Screen recording.webm",
    timestampMs: 3420,
    path: "/tmp/0.jpg",
    mimeType: "image/jpeg" as const,
    sizeBytes: 128,
  };

  it("labels marked, clicked, changed, and neutral frames distinctly", () => {
    expect(providerVideoFrameLabel({ ...baseFrame, reason: "mark" })).toBe(
      '[Frame of video "Screen recording.webm" at 00:03.420, marked here]',
    );
    expect(providerVideoFrameLabel({ ...baseFrame, reason: "click" })).toBe(
      '[Frame of video "Screen recording.webm" at 00:03.420, clicked here]',
    );
    expect(providerVideoFrameLabel({ ...baseFrame, changed: true, reason: "change" })).toBe(
      '[Frame of video "Screen recording.webm" at 00:03.420, the screen changed here]',
    );
    expect(providerVideoFrameLabel(baseFrame)).toBe(
      '[Frame of video "Screen recording.webm" at 00:03.420]',
    );
  });
});
