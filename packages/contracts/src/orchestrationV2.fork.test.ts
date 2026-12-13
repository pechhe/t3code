import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  isProviderOverloadedFailureCode,
  OrchestrationV2AppThreadJson,
  OrchestrationV2Command,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2ThreadShellJson,
} from "./orchestrationV2.ts";

const decodeStoredThread = Schema.decodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const decodeStoredShell = Schema.decodeSync(Schema.fromJsonString(OrchestrationV2ThreadShellJson));
const decodeStoredProjection = Schema.decodeSync(
  Schema.fromJsonString(OrchestrationV2ThreadProjectionJson),
);
const encodeCommand = Schema.encodeSync(OrchestrationV2Command);
const encodeAppThreadJson = Schema.encodeSync(OrchestrationV2AppThreadJson);
const encodeThreadShellJson = Schema.encodeSync(OrchestrationV2ThreadShellJson);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

describe("isProviderOverloadedFailureCode", () => {
  it("recognises each provider's overload code and nothing else", () => {
    for (const code of ["overloaded", "serverOverloaded", "api_error_529"])
      expect(isProviderOverloadedFailureCode(code)).toBe(true);
    for (const code of ["api_error_429", "usageLimitExceeded", "rate_limit", "", null, undefined])
      expect(isProviderOverloadedFailureCode(code)).toBe(false);
  });
});

it.each([{}, { requestedByAgent: true }])("round trips a watch with %j", (origin) => {
  const wire = {
    type: "thread.thread-watch",
    commandId: "watch",
    threadId: "caller",
    watchedThreadId: "target",
    watching: true,
    ...origin,
  };
  expect(encodeCommand(decodeCommand(wire))).toStrictEqual(wire);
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

  it("decodes stored thread shells, projection snapshots, and metadata updates with legacy workFocus, dropping workFocus", () => {
    const createdAt = "2026-10-21T00:00:00.000Z";
    const workFocus = { note: "Editing parser", updatedAt: createdAt };
    const baseThread = {
      id: "thread-focused",
      projectId: "project-app",
      title: "Focused chat",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-focused" },
      forkedFrom: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      deletedAt: null,
      workFocus,
    };

    const persistent = { persistent: true, persistentActivation: "command-on" };
    const enabled = decodeStoredThread(JSON.stringify({ ...baseThread, ...persistent }));
    expect(encodeAppThreadJson(enabled)).toMatchObject(persistent);
    const shell = decodeStoredShell(
      JSON.stringify({
        ...baseThread,
        ...persistent,
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
        itemCount: 0,
        visibleItemCount: 0,
        settledOverride: null,
        settledAt: null,
      }),
    );
    const encoded = encodeThreadShellJson(shell);
    expect(encoded.persistent).toBe(true);
    expect(encoded).not.toHaveProperty("persistentActivation");
    expect(shell.id).toBe("thread-focused");
    expect(shell).not.toHaveProperty("workFocus");

    const projection = decodeStoredProjection(
      JSON.stringify({
        thread: baseThread,
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        plans: [],
        turnItems: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [],
        snapshotSequence: 1,
        updatedAt: createdAt,
      }),
    );
    expect(projection.thread.id).toBe("thread-focused");
    expect(projection.thread).not.toHaveProperty("workFocus");

    const command = decodeCommand({
      type: "thread.metadata.update",
      commandId: "cmd-focus-1",
      threadId: "thread-focused",
      title: "Focused chat",
      workFocus: "Editing parser",
    });
    expect(command.type).toBe("thread.metadata.update");
    expect(command).not.toHaveProperty("workFocus");
  });
});
