import * as ContextRemoteDelegation from "../peer/RemoteDelegation.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ForgeWorkItems from "../weave/ForgeWorkItems.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  RunId,
  NodeId,
  type AgentTaskBinding,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Semaphore from "effect/Semaphore";
import * as Managed from "../agents/ManagedAgentService.ts";
import { snapshot, request, codex } from "../agents/agentPolicy.testkit.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ReleaseApprovals from "../releases/ReleaseApprovals.ts";
import * as Scheduled from "../scheduledTasks/ScheduledTaskService.ts";
import * as Experiments from "../experiments/ExperimentService.ts";
import * as Settings from "../serverSettings.ts";
import * as Mcp from "./OrchestratorMcpService.ts";
import * as WorkspaceProvider from "../project/WorkspaceProvider.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

it.effect(
  "continues an owned idle task of any role and preserves each task and immutable binding",
  () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("advisor-parent");
      const childId = ThreadId.make("advisor-child");
      const originalId = NodeId.make("advisor-original");
      const childWorkspace = "/child-workspace";
      const binding: AgentTaskBinding = {
        ...request({
          role: "advisor",
          sourceRevision: "revision-one",
          workspacePath: childWorkspace,
        }),
        policyHash: snapshot().hash,
        policyRevision: "policy",
        briefHash: "b".repeat(64),
        requestFingerprint: "c".repeat(64),
        sourceAccess: "read-only",
        toolProfile: "source-reader",
        requested: { instanceId: codex.instanceId, model: "gpt-astra-test" },
        assigned: null,
        effective: { instanceId: codex.instanceId, model: "gpt-astra-test" },
      };
      let parent = idleThreadProjection(liveThreadShell(parentId));
      parent = {
        ...parent,
        // The lead has moved to a fresh checkout since this task was dispatched.
        thread: { ...parent.thread, worktreePath: "/lead-moved" },
        runs: [
          {
            id: RunId.make("parent-running"),
            status: "running",
            providerInstanceId: codex.instanceId,
            ordinal: 1,
            rootNodeId: NodeId.make("parent-node"),
          } as never,
        ],
        subagents: [
          {
            id: originalId,
            threadId: parentId,
            origin: "app_owned",
            childThreadId: childId,
            status: "completed",
            result: "Initial advice",
            completionDelivery: { state: "acknowledged" },
            providerInstanceId: codex.instanceId,
            model: binding.effective.model,
          } as never,
        ],
      };
      let child = idleThreadProjection(liveThreadShell(childId));
      child = {
        ...child,
        thread: { ...child.thread, agentTask: binding, archivedAt: null },
        runs: [
          {
            id: RunId.make("initial-advice"),
            status: "completed",
            ordinal: 1,
            delegatedTaskId: originalId,
          } as never,
        ],
      };
      let sends = 0;
      let heldBy: OrchestrationV2ThreadShell[] = [];
      let lastSend: Parameters<Threads.ThreadManagementService["Service"]["sendToThread"]>[0];
      let validations = 0;
      let revoked = false;
      const lock = yield* Semaphore.make(1);
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("advisor-env"),
        requestNamespace: "advisor-test",
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
        thread: {
          threadId: parentId,
          providerSessionId: "parent",
          providerInstanceId: codex.instanceId,
        },
        client: undefined,
      };
      const dependencies = Layer.mergeAll(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        Settings.layerTest(),
        Layer.mock(Managed.ManagedAgentService)({
          exclusive: (effect) => lock.withPermit(effect),
          validate: (input) =>
            Effect.gen(function* () {
              expect(input.binding.sourceRevision).toBe("revision-two");
              expect(input.binding.workspacePath).toBe(childWorkspace);
              expect(input.workspacePath).toBe("/lead-moved");
              expect(input.retainsWorkspace).toBe(true);
              validations++;
              if (revoked) return yield* new Managed.ManagedAgentError({ reason: "revoked" });
            }),
          handoff: () => Effect.undefined,
        }),
        Layer.mock(Threads.ThreadManagementService)({
          findAppOwnedTaskThreadId: () => Effect.succeed(null),
          getThreadRecords: (id) => Effect.succeed(id === parentId ? parent : child),
          listProjectThreads: () => Effect.succeed(heldBy.map(({ id }) => ({ id }) as never)),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: heldBy,
              archivedThreads: [],
            }),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
          sendToThread: (input) =>
            Effect.sync(() => {
              sends++;
              lastSend = input;
              const taskId = derive.delegatedTaskNode({ commandId: input.commandId });
              const runId = RunId.make(`consultation-${sends}`);
              parent = {
                ...parent,
                subagents: [
                  ...parent.subagents,
                  {
                    ...parent.subagents[0]!,
                    id: taskId,
                    result: null,
                    prompt: input.text,
                    status: "running",
                    completionDelivery: { state: "pending", observedByRunId: null },
                  },
                ],
              };
              child = {
                ...child,
                messages: [
                  ...child.messages,
                  { id: input.messageId, text: input.text, role: "user" } as never,
                ],
                runs: [
                  ...child.runs,
                  {
                    id: runId,
                    ordinal: sends + 1,
                    status: "running",
                    delegatedTaskId: taskId,
                  } as never,
                ],
              };
              return {} as never;
            }),
        }),
        Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed([codex]) }),
        Layer.mock(Adapters.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([codex.instanceId]),
        }),
        Layer.mock(Projects.ProjectService)({
          getById: () => Effect.succeedSome({ workspaceRoot: binding.workspacePath } as never),
          listShells: () => Effect.succeed([{ workspaceRoot: binding.workspacePath } as never]),
        }),
        Layer.mock(Secrets.SecretRequests)({}),
        Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
        Layer.mock(Scheduled.ScheduledTaskService)({}),
        Layer.mock(Launch.ThreadLaunchService)({}),
        Layer.mock(Git.GitVcsDriver)({}),
        Layer.mock(Experiments.ExperimentService)({ assignments: () => Effect.succeed([]) }),
      );
      yield* Effect.gen(function* () {
        const service = yield* Mcp.OrchestratorMcpService;
        const input = {
          clientRequestId: "question-two",
          task: "Is the new approach sound?",
          followup: {
            taskId: originalId,
            sourceRevision: "revision-two",
            changes: "Changed the algorithm.",
          },
        };
        // The child can finish before terminal-event handling publishes its result.
        // A follow-up must not start during that interval, even though status can
        // derive the initial advice from the terminal child run.
        const publishedParent = parent;
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({ ...task, result: null })),
        };
        expect((yield* service.taskStatus(scope, originalId)).workState).toBe("result_available");
        expect((yield* service.delegateTask(scope, input).pipe(Effect.flip)).code).toBe(
          "invalid_request",
        );
        expect(sends).toBe(0);
        parent = publishedParent;
        const result = yield* service.delegateTask(scope, input);
        expect(result.childThreadId).toBe(childId);
        expect(result.taskId).not.toBe(originalId);
        expect(result.agentTask).toEqual(binding);
        const retry = yield* service.delegateTask(scope, input);
        expect(retry.taskId).toBe(result.taskId);
        expect(sends).toBe(1);
        expect(validations).toBe(1);
        expect(lastSend!.followupSourceRevision).toBe("revision-two");
        expect(
          (yield* service
            .delegateTask(scope, { ...input, task: "A different question" })
            .pipe(Effect.flip)).code,
        ).toBe("invalid_request");
        expect(
          (yield* service
            .delegateTask(scope, { ...input, clientRequestId: "busy" })
            .pipe(Effect.flip)).code,
        ).toBe("invalid_request");
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Advice",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        const another = yield* service.delegateTask(scope, {
          ...input,
          clientRequestId: "question-three",
          followup: { ...input.followup, taskId: result.taskId },
        });
        expect(another.childThreadId).toBe(childId);
        expect(sends).toBe(2);
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Advice",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        revoked = true;
        expect(
          (yield* service
            .delegateTask(scope, { ...input, clientRequestId: "revoked" })
            .pipe(Effect.flip)).code,
        ).toBe("capability_denied");
        revoked = false;
        // A follow-up states the changes since and needs no task text of its own.
        const changesOnly = yield* service.delegateTask(scope, {
          clientRequestId: "changes-only",
          followup: {
            taskId: another.taskId,
            sourceRevision: "revision-two",
            changes: "Added the missing test.",
          },
        });
        expect(changesOnly.childThreadId).toBe(childId);
        expect(sends).toBe(3);
        expect(lastSend!.text).toBe(
          "Source revision: revision-two\nChanges since your previous task: Added the missing test.",
        );
        // Neither a task to start nor a follow-up to continue is a refusal that says so.
        const neither = yield* service
          .delegateTask(scope, { clientRequestId: "neither" })
          .pipe(Effect.flip);
        expect(neither.code).toBe("invalid_request");
        expect(neither.message).toContain("Pass `task`");
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Advice",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        // A worker continues with its corrections in the same conversation.
        child = {
          ...child,
          thread: {
            ...child.thread,
            agentTask: {
              ...binding,
              role: "implementer",
              sourceAccess: "scoped-write",
              toolProfile: "implementation",
            },
          },
        };
        const correction = yield* service.delegateTask(scope, {
          ...input,
          clientRequestId: "worker-correction",
          task: "Rename the helper as discussed.",
        });
        expect(correction.childThreadId).toBe(childId);
        expect(sends).toBe(4);
        expect(lastSend!.followupSourceRevision).toBe("revision-two");
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Done",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        // An isolated writer's workspace may be handed to another thread once it is released;
        // a follow-up never writes into it, while an earlier holder's idle thread does not count.
        const isolatedBinding = {
          ...child.thread.agentTask!,
          workspaceAssignment: "isolated" as const,
        };
        child = { ...child, thread: { ...child.thread, agentTask: isolatedBinding } };
        const holder = {
          ...liveThreadShell(ThreadId.make("pool-successor")),
          worktreePath: childWorkspace,
        };
        heldBy = [holder];
        expect(
          (yield* service.delegateTask(scope, { ...input, clientRequestId: "never-ran" }))
            .childThreadId,
        ).toBe(childId);
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Done",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        // The lead's reviewer of that work reads the same workspace without taking it over.
        heldBy = [
          {
            ...liveThreadShell(ThreadId.make("lead-reviewer")),
            worktreePath: childWorkspace,
            latestRunRequestedAt: DateTime.makeUnsafe(1_000),
            agentTask: { ...binding, role: "reviewer" },
          },
        ];
        expect(
          (yield* service.delegateTask(scope, { ...input, clientRequestId: "after-review" }))
            .childThreadId,
        ).toBe(childId);
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "completed",
            result: "Done",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          })),
        };
        heldBy = [{ ...holder, latestRunRequestedAt: DateTime.makeUnsafe(1_000) }];
        const reassigned = yield* service
          .delegateTask(scope, { ...input, clientRequestId: "after-release" })
          .pipe(Effect.flip);
        expect(reassigned.code).toBe("invalid_request");
        expect(reassigned.message).toContain("given to another thread");
        heldBy = [];
        child = { ...child, thread: { ...child.thread, agentTask: binding } };
        // A reviewer or UI verifier that stopped partway continues in its own conversation too;
        // a new independent round is still a fresh delegate_task.
        for (const role of ["reviewer", "ui-verifier"] as const) {
          child = {
            ...child,
            thread: { ...child.thread, agentTask: { ...binding, role } },
          };
          const before = sends;
          const resumed = yield* service.delegateTask(scope, {
            ...input,
            clientRequestId: `resume-${role}`,
          });
          expect(resumed.childThreadId).toBe(childId);
          expect(sends).toBe(before + 1);
          child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "completed" })) };
          parent = {
            ...parent,
            subagents: parent.subagents.map((task) => ({
              ...task,
              status: "completed",
              result: "Reviewed",
              completionDelivery: { state: "acknowledged", observedByRunId: null },
            })),
          };
        }
        // A server restart cancels the child's run and publishes that outcome; the task
        // stays open, so its lead continues the same conversation instead of a fresh one.
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "cancelled" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "cancelled",
            result: "Child task ended with status cancelled.",
            completionDelivery: { state: "claimed", observedByRunId: null },
          })),
        };
        const beforeRestart = sends;
        const afterRestart = yield* service.delegateTask(scope, {
          ...input,
          clientRequestId: "restart-cancelled",
        });
        expect(afterRestart.childThreadId).toBe(childId);
        expect(sends).toBe(beforeRestart + 1);
        child = { ...child, thread: { ...child.thread, agentTask: binding } };
        // A Stop that interrupted the task, its own or its parent's, leaves it open to continue.
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "interrupted" })) };
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "interrupted",
            result: "Interrupted.",
            completionDelivery: { state: "disposed", observedByRunId: null, stopped: true },
          })),
        };
        const beforeStop = sends;
        expect(
          (yield* service.delegateTask(scope, { ...input, clientRequestId: "after-stop" }))
            .childThreadId,
        ).toBe(childId);
        expect(sends).toBe(beforeStop + 1);
        child = { ...child, runs: child.runs.map((run) => ({ ...run, status: "interrupted" })) };
        // task_cancel closes it.
        parent = {
          ...parent,
          subagents: parent.subagents.map((task) => ({
            ...task,
            status: "interrupted",
            result: "Interrupted.",
            completionDelivery: { state: "disposed", observedByRunId: null },
          })),
        };
        const closed = yield* service
          .delegateTask(scope, { ...input, clientRequestId: "closed" })
          .pipe(Effect.flip);
        expect(closed.code).toBe("invalid_request");
        expect(closed.message).toContain("closed");
        expect(
          (yield* service
            .delegateTask(scope, {
              ...input,
              followup: { ...input.followup, taskId: NodeId.make("foreign") },
            })
            .pipe(Effect.flip)).code,
        ).toBe("task_not_found");
      }).pipe(
        Effect.provide(
          Layer.merge(
            Mcp.layer.pipe(
              Layer.provide(Layer.mock(ForgeWorkItems.ForgeWorkItems)({})),
              Layer.provide(dependencies),
              Layer.provide(WorkspaceProvider.layerGitWorktree),
            ),
            dependencies,
          ),
        ),
      );
    }).pipe(
      Effect.provide(Layer.mergeAll(Layer.mock(ContextRemoteDelegation.RemoteDelegation)({}))),
    ),
);

const rebindCases = [
  {
    name: "a cleaned-up checkout moves to the lead's current one",
    reason: "workspace",
    lead: "/lead-now",
    role: "advisor",
    expected: "/lead-now",
  },
  {
    name: "a cleaned-up checkout moves to the project root when the lead has no worktree",
    reason: "workspace",
    lead: null,
    role: "advisor",
    expected: "/project-root",
  },
  {
    name: "a stale checkout moves to the lead's newer one",
    reason: "source",
    lead: "/lead-now",
    role: "advisor",
    expected: "/lead-now",
  },
  { name: "a writer stays put", reason: "workspace", lead: "/lead-now", role: "implementer" },
  {
    name: "an isolated helper stays put",
    reason: "workspace",
    lead: "/lead-now",
    role: "advisor",
    isolated: true,
  },
] as const;

it.effect.each(rebindCases)("follow-up rebinds read-only helpers: $name", (scenario) =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("rebind-parent");
    const childId = ThreadId.make("rebind-child");
    const originalId = NodeId.make("rebind-original");
    const oldWorkspace = "/gone";
    const writer = scenario.role === "implementer";
    const binding: AgentTaskBinding = {
      ...request({ role: scenario.role, workspacePath: oldWorkspace }),
      ...("isolated" in scenario ? { workspaceAssignment: "isolated" as const } : {}),
      policyHash: snapshot().hash,
      policyRevision: "policy",
      briefHash: "b".repeat(64),
      requestFingerprint: "c".repeat(64),
      sourceAccess: writer ? "scoped-write" : "read-only",
      toolProfile: writer ? "implementation" : "source-reader",
      requested: { instanceId: codex.instanceId, model: "gpt-astra-test" },
      assigned: null,
      effective: { instanceId: codex.instanceId, model: "gpt-astra-test" },
    };
    let parent = idleThreadProjection(liveThreadShell(parentId));
    parent = {
      ...parent,
      thread: { ...parent.thread, worktreePath: scenario.lead },
      runs: [
        {
          id: RunId.make("parent-running"),
          status: "running",
          providerInstanceId: codex.instanceId,
          ordinal: 1,
          rootNodeId: NodeId.make("parent-node"),
        } as never,
      ],
      subagents: [
        {
          id: originalId,
          threadId: parentId,
          origin: "app_owned",
          childThreadId: childId,
          status: "completed",
          result: "Initial advice",
          completionDelivery: { state: "acknowledged" },
          providerInstanceId: codex.instanceId,
          model: binding.effective.model,
        } as never,
      ],
    };
    let child = idleThreadProjection(liveThreadShell(childId));
    child = {
      ...child,
      thread: { ...child.thread, agentTask: binding, archivedAt: null },
      runs: [
        {
          id: RunId.make("rebind-first"),
          status: "completed",
          ordinal: 1,
          delegatedTaskId: originalId,
        } as never,
      ],
    };
    const validated: Array<string> = [];
    const updates: Array<unknown> = [];
    const sent: Array<string> = [];
    const lock = yield* Semaphore.make(1);
    const scope: McpInvocationScope = {
      environmentId: EnvironmentId.make("rebind-env"),
      requestNamespace: "rebind-test",
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      thread: {
        threadId: parentId,
        providerSessionId: "parent",
        providerInstanceId: codex.instanceId,
      },
      client: undefined,
    };
    const dependencies = Layer.mergeAll(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      Settings.layerTest(),
      Layer.mock(Managed.ManagedAgentService)({
        exclusive: (effect) => lock.withPermit(effect),
        validate: (input) =>
          Effect.gen(function* () {
            validated.push(input.binding.workspacePath);
            if (input.binding.workspacePath === oldWorkspace)
              return yield* new Managed.ManagedAgentError({ reason: scenario.reason });
          }),
        handoff: () => Effect.undefined,
      }),
      Layer.mock(Threads.ThreadManagementService)({
        findAppOwnedTaskThreadId: () => Effect.succeed(null),
        getThreadRecords: (id) => Effect.succeed(id === parentId ? parent : child),
        listProjectThreads: () => Effect.succeed([]),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [],
            archivedThreads: [],
          }),
        isProviderInstanceEnabledForProject: () => Effect.succeed(true),
        delegatedTaskResultPending: () => Effect.succeed(false),
        dispatch: (command) =>
          Effect.sync(() => {
            updates.push(command);
            return {} as never;
          }),
        sendToThread: (input) =>
          Effect.sync(() => {
            sent.push(input.text);
            parent = {
              ...parent,
              subagents: [
                ...parent.subagents,
                {
                  ...parent.subagents[0]!,
                  id: derive.delegatedTaskNode({ commandId: input.commandId }),
                  result: null,
                  prompt: input.text,
                  status: "running",
                  completionDelivery: { state: "pending", observedByRunId: null },
                },
              ],
            };
            return {} as never;
          }),
      }),
      Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed([codex]) }),
      Layer.mock(Adapters.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([codex.instanceId]),
      }),
      Layer.mock(Projects.ProjectService)({
        getById: () => Effect.succeedSome({ workspaceRoot: "/project-root" } as never),
        listShells: () => Effect.succeed([{ workspaceRoot: "/project-root" } as never]),
      }),
      Layer.mock(Secrets.SecretRequests)({}),
      Layer.mock(ReleaseApprovals.ReleaseApprovals)({}),
      Layer.mock(Scheduled.ScheduledTaskService)({}),
      Layer.mock(Launch.ThreadLaunchService)({}),
      Layer.mock(Git.GitVcsDriver)({}),
      Layer.mock(Experiments.ExperimentService)({ assignments: () => Effect.succeed([]) }),
    );
    yield* Effect.gen(function* () {
      const service = yield* Mcp.OrchestratorMcpService;
      const attempt = service
        .delegateTask(scope, {
          clientRequestId: "rebind",
          task: "Look again.",
          followup: { taskId: originalId, changes: "Moved on." },
        })
        .pipe(Effect.result);
      const outcome = yield* attempt;
      if ("expected" in scenario) {
        expect(outcome).toMatchObject({ _tag: "Success" });
        expect(validated).toEqual([oldWorkspace, scenario.expected]);
        expect(
          updates.filter((c) => (c as { type: string }).type === "thread.metadata.update"),
        ).toMatchObject([
          { type: "thread.metadata.update", threadId: childId, worktreePath: scenario.expected },
        ]);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(`Workspace moved to: ${scenario.expected}`);
      } else {
        expect(outcome._tag).toBe("Failure");
        if (outcome._tag === "Failure") expect(outcome.failure.code).toBe("capability_denied");
        expect(validated).toEqual([oldWorkspace]);
        expect(updates).toEqual([]);
        expect(sent).toEqual([]);
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          Mcp.layer.pipe(
            Layer.provide(Layer.mock(ForgeWorkItems.ForgeWorkItems)({})),
            Layer.provide(dependencies),
            Layer.provide(WorkspaceProvider.layerGitWorktree),
          ),
          dependencies,
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(Layer.mock(ContextRemoteDelegation.RemoteDelegation)({})))),
);
