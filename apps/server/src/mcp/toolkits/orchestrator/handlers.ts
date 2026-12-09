import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  AgentTaskCallerRequest,
  OrchestratorMcpFailure,
  OrchestratorMcpSchedule,
} from "@t3tools/contracts";
import * as Advice from "./advice.ts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { ProjectToolkit } from "../project/tools.ts";
import { assertBelowDelegationLimit } from "../../delegationLimits.ts";
import { loadCaller, readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as ThreadDirectory from "../../../peers/ThreadDirectory.ts";

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const decodeScheduledTaskSchedule = Schema.decodeUnknownEffect(OrchestratorMcpSchedule);
/** A check-back is a wait on the thread, not a scheduled task. */
const refuseCheckBack = new OrchestratorMcpFailure({
  code: "invalid_request",
  message:
    "Scheduled tasks can no longer be check-backs. To look again later, wait with `watch`: a `target` of `{kind:'time', at}` (or the event itself, such as a Production release), `expectedMinutes` for an event, and a `note` to yourself. T3 wakes the thread then. Use `schedule_task` with purpose `long_running` only for work that repeats or runs without this thread.",
});
const decodeAgentTask = Schema.decodeUnknownEffect(AgentTaskCallerRequest);

export const handlers = {
  agent_task_outcome: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.recordAgentOutcome(scope, input);
    }),
  ),
  agent_session_attach: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.attachAgentSession(scope, input);
    }),
  ),
  agent_roles: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.agentRoles(scope, input);
    }),
  ),
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  ask_advice: McpToolAccess.either(
    (input) => input.action === "ask" && input.destination === "advisor",
    McpToolAccess.startsThreads(() => ({}), Advice.executeAdvice, "stamped"),
    McpToolAccess.reads(Advice.executeAdvice),
  ),
  t3_workspace_custody_handoff: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const sender = scope.client?.senderThread;
      if (scope.client?.linked !== true || sender === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Workspace handback requires its authenticated linked parent.",
        });
      yield* (yield* ThreadManagement.ThreadManagementService)
        .acknowledgeRemoteCustody(input, {
          sessionId: scope.client.sessionId,
          parentThreadId: sender.threadId,
          environmentId: sender.environmentId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause._tag === "CustodyHandoffIdentityError"
                    ? "capability_denied"
                    : "orchestration_error",
                message:
                  "Workspace handback identity or settlement is unavailable; custody is retained.",
              }),
          ),
        );
      return { version: 1 as const, acknowledged: true as const };
    }),
  ),
  t3_advice_peer: McpToolAccess.reads(Advice.advicePeer),
  delegate_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const agentTask =
        input.agentTask === undefined
          ? undefined
          : yield* decodeAgentTask(input.agentTask).pipe(
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "agentTask must carry role, taskClass, workId and attemptId.",
                  }),
              ),
            );
      return yield* service.delegateTask(scope, { ...input, agentTask });
    }),
  ),
  task_status: McpToolAccess.readsTask(({ taskId, timeoutMs }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId, timeoutMs);
    }),
  ),
  task_cancel: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unmatched"
                    ? "task_not_found"
                    : cause.reason === "unsupported" || cause.reason === "user_action_unsupported"
                      ? "invalid_request"
                      : "orchestration_error",
                message: cause.message,
              }),
          ),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, purpose, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined || purpose === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt`, `schedule` and `purpose`.",
            });
          }
          if (purpose === "check_back") return yield* refuseCheckBack;
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, {
            ...input,
            prompt,
            purpose,
            schedule: yield* decodeScheduledTaskSchedule(schedule).pipe(
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "schedule must use the shape schedule_task accepts.",
                  }),
              ),
            ),
          });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(({ scheduledTaskId, schedule, ...rest }) =>
      Effect.gen(function* () {
        if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
        if (rest.purpose === "check_back") return yield* refuseCheckBack;
        // Changing a schedule shapes a run that starts later, so it obeys the delegation limit too.
        const { threads, caller } = yield* loadCaller();
        if (caller !== undefined) yield* assertBelowDelegationLimit(threads, caller);
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.updateScheduledTask(scope, {
          scheduledTaskId,
          ...rest,
          ...(schedule === undefined
            ? {}
            : {
                schedule: yield* decodeScheduledTaskSchedule(schedule).pipe(
                  Effect.mapError(
                    () =>
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "schedule must use the shape schedule_task accepts.",
                      }),
                  ),
                ),
              }),
        });
      }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  search_secrets: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.searchSecrets(scope, input);
    }),
  ),
  delete_secret: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteSecret(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  request_release_approval: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestReleaseApproval(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { caller, threads } = yield* loadCaller();
      if (caller !== undefined) yield* assertBelowDelegationLimit(threads, caller);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      if (!scope.capabilities.has("orchestration"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This MCP credential does not grant orchestration capabilities.",
        });
      if (
        input.environmentId !== undefined &&
        input.environmentId !== "all" &&
        input.environmentId !== scope.environmentId &&
        scope.client?.access !== "peer-threads"
      ) {
        const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
        const link = Option.isNone(links)
          ? Option.none()
          : yield* links.value.get(input.environmentId).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
        if (Option.isSome(link)) {
          const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
          if (Option.isSome(forwarding)) {
            const listed = yield* forwarding.value.call(
              scope,
              OrchestratorToolkit.tools.t3_thread_list,
              input.environmentId,
              input,
            );
            return (yield* groupsHidden)
              ? { ...listed, threads: listed.threads.map(withoutGroup) }
              : listed;
          }
        }
      }
      const directory = yield* ThreadDirectory.ThreadDirectory;
      const listed = yield* directory.listAcross({
        query: input,
        localId: scope.environmentId,
        fromPeer: scope.client?.access === "peer-threads",
        local: service.listThreads(scope, input),
      });
      if (!(yield* groupsHidden)) return listed;
      return {
        ...listed,
        threads: listed.threads.map(withoutGroup),
        environments: listed.environments.map((answer) =>
          answer.page === null
            ? answer
            : {
                ...answer,
                page: { ...answer.page, threads: answer.page.threads.map(withoutGroup) },
              },
        ),
      };
    }),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const directory = yield* ThreadDirectory.ThreadDirectory;
        const { environmentId, ...local } = input;
        return yield* directory.readAcross({
          environmentId,
          localId: scope.environmentId,
          fromPeer: scope.client?.access === "peer-threads",
          arguments: local,
          local: service.readThread(scope, local),
        });
      }),
    ),
    (_input, _environmentId, read) =>
      Effect.map(groupsHidden, (hidden) =>
        hidden ? { ...read, thread: withoutGroup(read.thread) } : read,
      ),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  watch: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const target = input.target;
        if (
          target.kind !== "thread" ||
          target.environmentId === undefined ||
          target.environmentId === scope.environmentId
        ) {
          return yield* service.watchThread(scope, input, true);
        }
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        // Reading it first fails a watch on a thread that is not there, and gives the watch its
        // title; asking its status shows the other environment can answer it.
        const forwarding = yield* PeerForwarding.PeerForwarding;
        const read = yield* forwarding.readThread(scope, target.environmentId, {
          threadId: target.threadId,
          limit: 1,
          runLimit: 1,
        });
        yield* forwarding.call(
          scope,
          ProjectToolkit.tools.t3_thread_watch_status,
          target.environmentId,
          {
            threadId: target.threadId,
          },
        );
        return yield* service.watchThread(scope, input, true, { title: read.thread.title });
      }),
  ),
  unwatch: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.watchThread(scope, input, false);
      }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
