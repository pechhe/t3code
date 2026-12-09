import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  isProviderOverloadedFailureCode,
  OrchestrationV2AppThreadJson,
} from "./orchestrationV2.ts";

const decodeStoredThread = Schema.decodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));

describe("isProviderOverloadedFailureCode", () => {
  it("recognises each provider's overload code and nothing else", () => {
    for (const code of ["overloaded", "serverOverloaded", "api_error_529"])
      expect(isProviderOverloadedFailureCode(code)).toBe(true);
    for (const code of ["api_error_429", "usageLimitExceeded", "rate_limit", "", null, undefined])
      expect(isProviderOverloadedFailureCode(code)).toBe(false);
  });
});

describe("OrchestrationV2AppThreadJson", () => {
  it("decodes a thread stored by the retired No project move, dropping its move fields", () => {
    const createdAt = "2026-10-21T00:00:00.000Z";
    const stored = {
      id: "thread-moved",
      projectId: "project-app",
      title: "Moved chat",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-moved" },
      forkedFrom: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      deletedAt: null,
      projectMove: {
        fromProjectId: "project-scratch",
        fromWorktreePath: null,
        fromBranch: null,
        fromWorkspaceIssue: null,
        promotedAttachment: null,
        pendingWorkspace: true,
        runCount: 1,
      },
      projectSuggestion: {
        projectId: "project-app",
        reason: "It is that app",
        suggestedAt: createdAt,
        dismissedAt: null,
      },
    };
    const thread = decodeStoredThread(JSON.stringify(stored));
    expect(thread.projectId).toBe("project-app");
    expect(thread).not.toHaveProperty("projectMove");
    expect(thread).not.toHaveProperty("projectSuggestion");
  });
});
