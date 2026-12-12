import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ForgeWorkItemError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type DelegationStanceChoice,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ManagedAgentService } from "../agents/ManagedAgentService.ts";
import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";

import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as ThreadMetadataMcp from "./ThreadMetadataMcpService.ts";

const threadId = ThreadId.make("thread:metadata-caller");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:metadata-test"),
  requestNamespace: "provider-session:metadata-test",
  thread: {
    threadId,
    providerSessionId: "provider-session:metadata-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

function layerService(
  getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"],
  build: Partial<ForgeWorkItems.ForgeWorkItems["Service"]> = {},
) {
  return ThreadMetadataMcp.layer.pipe(
    Layer.provide(
      Layer.merge(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell,
          getThreadRecords: () => Effect.die("projection must not load after shell failure"),
          getProjectThreadRecords: () =>
            Effect.succeed({ thread: { projectId: "project" } } as never),
        } satisfies Partial<ThreadManagement.ThreadManagementService["Service"]>),
        NodeCrypto.layer,
      ).pipe(Layer.merge(Layer.mock(ForgeWorkItems.ForgeWorkItems)(build))),
    ),
  );
}

it.effect("link_work_item hands a friendly ref to Build as written, and reports a refusal", () =>
  Effect.gen(function* () {
    const references: Array<string | null> = [];
    const results = yield* Effect.forEach(["t3-30", "YS-12.1"], (workItem) =>
      Effect.gen(function* () {
        const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
        return yield* service
          .update(scope, { action: "link_work_item", workItem })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layerService(() => Effect.succeed({ projectId: "project", deletedAt: null } as never), {
            link: ({ reference }) =>
              Effect.sync(() => references.push(reference)).pipe(
                Effect.flatMap(() =>
                  Effect.fail(
                    new ForgeWorkItemError({ reason: "not_found", message: "no such item" }),
                  ),
                ),
              ),
          }),
        ),
      ),
    );
    expect(references).toEqual(["t3-30", "YS-12.1"]);
    expect(results.map((error) => error.code)).toEqual(["invalid_request", "invalid_request"]);
  }),
);

it.effect.each([
  { name: "fallback Auto", promoted: true },
  { name: "owner Auto", choice: { stance: "auto", chosenBy: "owner" }, promoted: true },
  { name: "owner Orchestrate", choice: { stance: "orchestrate", chosenBy: "owner" } },
  { name: "owner Implement", choice: { stance: "implement", chosenBy: "owner" }, denied: true },
  { name: "delegated writer", access: "scoped-write", denied: true },
  { name: "read-only helper", access: "read-only", denied: true },
  { name: "other thread", other: true, denied: true },
] satisfies ReadonlyArray<{
  name: string;
  choice?: DelegationStanceChoice;
  access?: "scoped-write" | "read-only";
  promoted?: boolean;
  denied?: boolean;
  other?: boolean;
}>)("set_stance handles $name", (row) =>
  Effect.gen(function* () {
    const { choice, access, promoted, denied, other } = row;
    let shell = {
      id: threadId,
      title: "Thread",
      updatedAt: DateTime.makeUnsafe("2026-11-13T09:00:00.000Z"),
      deletedAt: null,
      stanceChoice: choice,
      agentTask: access === undefined ? undefined : { sourceAccess: access },
    } as OrchestrationV2ThreadShell;
    const sent: unknown[] = [];
    const resolveInputs: unknown[] = [];
    const layer = ThreadMetadataMcp.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(ForgeWorkItems.ForgeWorkItems)({}),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.sync(() => shell),
            getThreadEventSequence: () => Effect.succeed(7),
            dispatch: (command) =>
              Effect.sync(() => {
                sent.push(command);
                if (command.type !== "thread.stance.set" || command.chosenBy === undefined) {
                  throw new Error("Unexpected stance command");
                }
                shell = {
                  ...shell,
                  stanceChoice: { stance: command.stance, chosenBy: command.chosenBy },
                };
                return { sequence: 8, storedEvents: [] };
              }),
          }),
        ),
      ),
    );
    const update = Effect.gen(function* () {
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      return yield* service.update(scope, {
        action: "set_stance",
        stance: "orchestrate",
        ...(other ? { threadId: ThreadId.make("thread:someone-else") } : {}),
      });
    }).pipe(Effect.provide(layer));
    const result = yield* (
      access === undefined
        ? update
        : update.pipe(
            Effect.provide(
              Layer.mock(ManagedAgentService)({
                resolveStance: (input) =>
                  Effect.sync(() => {
                    resolveInputs.push(input.thread);
                    return { stance: "implement", source: "role" };
                  }),
              }),
            ),
          )
    ).pipe(Effect.result);
    if (denied) {
      expect(result).toMatchObject({ _tag: "Failure", failure: { code: "capability_denied" } });
    } else {
      expect(result).toMatchObject({
        _tag: "Success",
        success: {
          action: "set_stance",
          sequence: promoted ? 8 : 7,
          stanceChoice: promoted ? { stance: "orchestrate", chosenBy: "agent" } : choice,
        },
      });
    }
    expect(resolveInputs).toEqual(access === "scoped-write" ? [shell] : []);
    expect(sent).toEqual(
      promoted
        ? [
            expect.objectContaining({
              type: "thread.stance.set",
              threadId,
              stance: "orchestrate",
              chosenBy: "agent",
            }),
          ]
        : [],
    );
  }),
);

it.effect("arc_run dispatches for the caller's own thread and refuses any other", () =>
  Effect.gen(function* () {
    const sent: Array<{ readonly type: string; readonly op?: string; readonly arc?: unknown }> = [];
    const layer = ThreadMetadataMcp.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ projectId: "project", deletedAt: null } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({ thread: { projectId: "project" } } as never),
            dispatch: (command) =>
              Effect.sync(() => sent.push(command as never)).pipe(
                Effect.flatMap(() => Effect.die("stop after capturing the command")),
              ),
          } satisfies Partial<ThreadManagement.ThreadManagementService["Service"]>),
          NodeCrypto.layer,
        ).pipe(Layer.merge(Layer.mock(ForgeWorkItems.ForgeWorkItems)({}))),
      ),
    );
    const update = (
      input: Parameters<ThreadMetadataMcp.ThreadMetadataMcpService["Service"]["update"]>[1],
    ) =>
      Effect.gen(function* () {
        const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }).pipe(Effect.provide(layer));

    yield* update({
      action: "arc_run",
      arcRun: {
        op: "start",
        arc: 12,
        ref: "YS-ARC-12",
        specs: [101, 102],
        plan: [102, 101],
        current: 102,
        deadlineAt: "2026-12-12T09:00:00+01:00",
      },
    }).pipe(Effect.exit);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "thread.arc-run",
      op: "start",
      arc: { number: 12, ref: "YS-ARC-12" },
      specs: [101, 102],
      plan: [102, 101],
      current: 102,
      deadlineAt: "2026-12-12T09:00:00+01:00",
    });

    yield* update({
      action: "arc_run",
      arcRun: { op: "start", label: "Verify", durationMinutes: 60 },
    }).pipe(Effect.exit);
    expect(sent[1]).toMatchObject({ type: "thread.arc-run", op: "start", durationMinutes: 60 });

    yield* update({
      action: "arc_run",
      arcRun: { op: "checkpoint", phase: "Implementing", plan: [101, 102], current: null },
    }).pipe(Effect.exit);
    expect(sent[2]).toMatchObject({
      type: "thread.arc-run",
      op: "checkpoint",
      plan: [101, 102],
      current: null,
    });

    const refused = yield* update({
      action: "arc_run",
      threadId: ThreadId.make("thread:someone-else"),
      arcRun: { op: "pause" },
    }).pipe(Effect.flip);
    expect(refused.code).toBe("capability_denied");
    expect(sent).toHaveLength(3);
  }),
);

it.effect("arc_run tells the agent why T3 refused, not only that dispatch failed", () =>
  Effect.gen(function* () {
    const reason = "Thread thread:other answers for Specs #102 of Arc #7.";
    const failed = yield* Effect.gen(function* () {
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      return yield* service
        .update(scope, { action: "arc_run", arcRun: { op: "start", arc: 7, specs: [102] } })
        .pipe(Effect.flip);
    }).pipe(
      Effect.provide(
        ThreadMetadataMcp.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({ projectId: "project", deletedAt: null } as never),
                getProjectThreadRecords: () =>
                  Effect.succeed({ thread: { projectId: "project" } } as never),
                dispatch: () =>
                  Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: CommandId.make("command:refused"),
                      commandType: "thread.arc-run",
                      cause: reason,
                    }),
                  ),
              } satisfies Partial<ThreadManagement.ThreadManagementService["Service"]>),
              NodeCrypto.layer,
            ).pipe(Layer.merge(Layer.mock(ForgeWorkItems.ForgeWorkItems)({}))),
          ),
        ),
      ),
    );
    expect(failed.message).toContain(reason);
  }),
);
