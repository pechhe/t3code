import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RetainedWeaveSignInStartInput } from "./forgeWorkItem.ts";
import { retainedWeaveSignInStartInput } from "./weaveNames.ts";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ProjectMutation,
  ProjectUpdatePayload,
  ReceivedProjectIcon,
  StoredProjectIcon,
} from "./project.ts";

const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);
const decodeRetainedWeaveSignInStartInput = Schema.decodeSync(RetainedWeaveSignInStartInput);

describe("Weave sign-in from an older fork client", () => {
  it("still signs in to the Weave the client named as hqOrigin", () => {
    const decoded = decodeRetainedWeaveSignInStartInput({
      handbackOrigin: "https://t3.example",
      hqOrigin: "https://other-weave.example",
    });
    expect(retainedWeaveSignInStartInput(decoded)).toEqual({
      handbackOrigin: "https://t3.example",
      weaveOrigin: "https://other-weave.example",
    });
  });

  it("prefers the current field when both are sent", () => {
    expect(
      retainedWeaveSignInStartInput({
        handbackOrigin: "https://t3.example",
        weaveOrigin: "https://current.example",
        hqOrigin: "https://stale.example",
      }).weaveOrigin,
    ).toBe("https://current.example");
  });
});

describe("Weave repository identity", () => {
  it("still decodes the field names an older fork client sends", () => {
    expect(
      decodeProjectMutation({
        type: "project.update",
        commandId: "command-1",
        projectId: "project-1",
        hqRepositoryKey: "pechhe/yardsmith",
        hqSyncLocalOnly: true,
      }),
    ).toMatchObject({ hqRepositoryKey: "pechhe/yardsmith", hqSyncLocalOnly: true });
  });

  it("retains old emoji icons and round trips coloured emoji icons", () => {
    for (const schema of [StoredProjectIcon, ReceivedProjectIcon]) {
      const old = { kind: "emoji", emoji: "🦊" };
      const coloured = { ...old, color: "orange" };
      expect(Schema.decodeUnknownSync(schema)(old)).toEqual(old);
      expect(Schema.decodeUnknownSync(schema)(coloured)).toEqual(coloured);
      expect(Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(coloured))).toEqual(
        coloured,
      );
    }
  });

  it("omits unchanged links, carries explicit links, and clears with null", () => {
    expect(decodeProjectUpdatePayload({})).not.toHaveProperty("weaveRepositoryKey");
    expect(
      decodeProjectUpdatePayload({
        weaveRepositoryKey: "pechhe/yardsmith",
        weaveSyncLocalOnly: true,
      }),
    ).toMatchObject({ weaveRepositoryKey: "pechhe/yardsmith", weaveSyncLocalOnly: true });
    expect(
      decodeProjectUpdatePayload({ weaveRepositoryKey: null, weaveSyncLocalOnly: false }),
    ).toMatchObject({ weaveRepositoryKey: null, weaveSyncLocalOnly: false });
    expect(
      decodeProjectUpdatePayload({ weaveSyncedRevision: 9, weaveSyncedValueHash: "user-supplied" }),
    ).not.toHaveProperty("weaveSyncedRevision");
  });
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);
