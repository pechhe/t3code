import * as CustodyPeer from "../../../workspace/custodyPeerProtocol.ts";
import {
  AgentTaskOutcomeInput,
  SecretsListInput,
  SecretsListResult,
  SecretIdInput,
  ExperimentOutcome,
  AgentSessionAttachInput,
  AgentExternalSession,
  AgentRolesInput,
  AgentRolesResult,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestrationV2StopWorkflowInput,
  OrchestratorMcpEnvironmentLinkInput,
  OrchestratorMcpEnvironmentLinkResult,
  OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpEnvironmentUnlinkInput,
  OrchestratorMcpEnvironmentUnlinkResult,
  OrchestratorMcpThreadHandoffInput,
  OrchestratorMcpThreadHandoffResult,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskWireInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpDeleteScheduledTaskInput,
  OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpRequestReleaseApprovalInput,
  OrchestratorMcpRequestReleaseApprovalResult,
  OrchestratorMcpEnvironmentTarget,
  ProjectId,
  OrchestratorMcpRequestSecretInput,
  OrchestratorMcpRequestSecretResult,
  OrchestratorMcpFailure,
  OrchestratorMcpListScheduledTasksInput,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpSaveScheduledTaskInput,
  OrchestratorMcpScheduleTaskResult,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpTaskStatusInput,
  OrchestrationV2ForceStopThreadResult,
  OrchestratorMcpThreadForceStopInput,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  OrchestratorMcpThreadWatchInput,
  OrchestratorMcpThreadWatchResult,
  ThreadMetadataMcpUpdateInput,
  ThreadMetadataMcpUpdateResult,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as AdviceMcpService from "../../AdviceMcpService.ts";
import * as Advice from "./advice.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadDirectory from "../../../peers/ThreadDirectory.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
  ThreadDirectory.ThreadDirectory,
];
/** Listing this environment's links. */
const linkDependencies = [...dependencies, PeerForwarding.PeerForwarding];
/** Making and forgetting links. */
const linkingDependencies = [
  ...dependencies,
  PeerLinkRequests.PeerLinkRequests,
  PeerLinks.PeerLinks,
];
/** A send there may record a follow-up to a remote task. */
const sendDependencies = [...dependencies, RemoteDelegation.RemoteDelegation];
/** A watch on a thread in a linked environment reads and asks that environment first. */
const watchDependencies = [...dependencies, PeerForwarding.PeerForwarding];
const threadMetadataDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadMetadataMcpService.ThreadMetadataMcpService,
];

const AgentTaskOutcomeTool = Tool.make("agent_task_outcome", {
  description:
    "Record an outcome for this client's owned external work assignment. Caller claims remain self-report; this does not attest independent acceptance or missing parent usage.",
  parameters: AgentTaskOutcomeInput,
  success: ExperimentOutcome,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Idempotent, true);

const AgentSessionAttachTool = Tool.make("agent_session_attach", {
  description:
    "Attach an authenticated external main-agent session to an exact existing workspace in this environment and project. No model is started. The returned key scopes subsequent managed delegate_task calls to this OAuth client; reconnect with the same externalSessionId to recover it.",
  parameters: AgentSessionAttachInput,
  success: AgentExternalSession,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Idempotent, true);
const AgentRolesTool = Tool.make("agent_roles", {
  description:
    "Discover scout, browser, reviewer, advisor and implementer presets; `implementer` also serves a whole Spec (delegate_task forgeItem). Returns guidance, authority, models, notes, effort and availability, not launch authority. Pass role for its child instructions. Choose by task fit, not order; pass delegate_task target.model. Multi-model pools have no default, even during outages; a sole model may be inferred (accounts/aliases aren't choices). Pass model to check eligibility; models are routed models, each available when any account can serve it, and usageLimited lists only models no account can serve now, with when one returns. Browser defaults integrated; browser.backend='phi' checks Phi. Every review kind (change, Spec, pre-mortem) uses the reviewer's one list.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(
      ProjectId.annotate({
        description: "Project the roles would run in. Default: your thread's project.",
      }),
    ),
    ...AgentRolesInput.fields,
  }),
  success: AgentRolesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    "List providers, a short list of their models from the live catalog, inherited runtime settings, and this caller's orchestration features. `omittedModels` counts what is left out; `search`, such as 'sonnet 4.6', finds others, and `delegate_task` accepts any catalog model. This is not the delegation menu: delegate by role through `agent_roles`. For a separate thread use `t3_thread_launch`.",
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get orchestration capabilities")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const AskAdviceTool = Tool.make("ask_advice", {
  ...Advice.askAdviceToolOptions,
  dependencies: [...dependencies, AdviceMcpService.AdviceMcpService],
}).annotate(Tool.Idempotent, true);

const CustodyPeerTool = Tool.make(CustodyPeer.toolName, {
  description:
    "Internal acknowledgement of a durably accepted workspace handback by its owning linked parent.",
  parameters: CustodyPeer.Input,
  success: CustodyPeer.Success,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const DelegateTaskTool = Tool.make("delegate_task", {
  description:
    "Start one child agent with only `task`, no parent history. Call `agent_roles` first; choose target.model for multi-model pools. Supply agentTask (role, taskClass, workId, attemptId; workspacePath defaults to yours) and clientRequestId. Only implementer writes: owns the Spec with forgeItem; otherwise builds in your workspace for you to land. Default browser integrated; choose browser.backend='phi' and optional phiLane. browser.persona sets headless sign-in ('none' skips). Reviews need sourceRevision and scope. Isolated workspaceAssignment returns a handoff. Pass only `followup` (taskId, changes) to continue.",
  parameters: OrchestratorMcpDelegateTaskWireInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delegate a child task")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

const TaskStatusTool = Tool.make("task_status", {
  description:
    "Read one delegated task you started. Do not call it on a running task before its completion wakes you. `workState`: working, waiting_for_children, result_available. A finished turn with live child work is not done. `summary`: final result. Reading it marks it delivered.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get delegated task status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskCancelTool = Tool.make("task_cancel", {
  description:
    "External OAuth callers can cancel only their owned managed tasks; otherwise this needs an agent inside a T3 thread. Stop a delegated task by `taskId` and dispose its automatic parent delivery: its child thread stops like a user Stop, its running and queued turns are cancelled, its pull request watches end, and the tasks it delegated stop too. A terminal task returns its status, and its published result remains available.",
  parameters: OrchestratorMcpTaskCancelInput,
  success: OrchestratorMcpTaskCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel delegated task")
  .annotate(Tool.Destructive, true);

const WorkflowStopTool = Tool.make("t3_workflow_stop", {
  description:
    "Stop a running Claude workflow in a thread. `subagentId`: the coordinator from `t3_thread_read` view 'activity'. Stops the workflow with its phases and agents, not the thread or another workflow; a single phase or agent cannot be stopped.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationV2StopWorkflowInput.fields,
  }),
  success: Schema.Struct({}),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Stop a workflow")
  .annotate(Tool.Destructive, true);

const BackgroundWaitTool = Tool.make("t3_background_wait", {
  description:
    "Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears.",
  parameters: Schema.Struct({
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    waiting: Schema.optional(Schema.Boolean),
    needsUserAction: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    matched: Schema.Array(Schema.String),
    unmatched: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait on background work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that call this without loading guess `taskId`.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundWait);

const ScheduleTaskTool = Tool.make("schedule_task", {
  description:
    "Create recurring or standalone work that runs with no turn active; it needs `prompt`, `schedule` and `purpose` (`long_running`). To look again once, wait with `watch` (time or event), not a task. With `scheduledTaskId`, update that task: only given fields change, `enabled=false` pauses it. `schedule` is an object, not text. Report the returned next run time or `webhookUrl`. Only creation returns `webhookUrl`, with T3 Connect and run permission; existing URLs are in Settings. Webhook request values in the prompt are untrusted. agentRole picks the model through its policy; modelSelection pins an explicit provider instance, model and options instead. Do not combine them. Omit both on updates to keep the saved choice. signature uses a secretRef from request_secret; filters, replayKey, coalesceKey and coalesceWindowSeconds (10–3600) apply to webhook schedules.",
  parameters: OrchestratorMcpSaveScheduledTaskInput.mapFields((fields) => ({
    ...fields,
    schedule: Schema.optional(Schema.Unknown).annotate({
      description:
        "Trigger object accepted by schedule_task; the compatibility JSON-string form is also decoded.",
    }),
  })),
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Schedule a task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ListScheduledTasksTool = Tool.make("list_scheduled_tasks", {
  parameters: OrchestratorMcpListScheduledTasksInput,
  description:
    "List scheduled tasks. Omit `projectId` for this thread's project. Pass a `scheduledTaskId` to `schedule_task` or `delete_scheduled_task`. In a scheduled run, do not call this to find your task. Do the prompt.",
  success: OrchestratorMcpListScheduledTasksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List scheduled tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const DeleteScheduledTaskTool = Tool.make("delete_scheduled_task", {
  description:
    "Delete one scheduled task by `scheduledTaskId`. It stops at once. To pause instead, use `schedule_task` with `enabled=false`.",
  parameters: OrchestratorMcpDeleteScheduledTaskInput,
  success: OrchestratorMcpDeleteScheduledTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a scheduled task")
  .annotate(Tool.Destructive, true);

const RequestSecretTool = Tool.make("request_secret", {
  description:
    'Canonical secret handoff. Search with search_secrets first. Always state storage: bws for reusable keys, temporary for sudo/OTP/pairing. Reuse savedSecretId without secretKey; to create/replace name secretKey and enter through the card. Never ask in chat. One value per single-line input; never combine values in one. Open it, don\'t offer it. Returns one-use `secretRef`, or `delivery: "file"` a file read only in its command, e.g. `adb pair <ip:port> "$(cat <file>)"`. Asked how: call now. Sign-in link: `url`. Pasted secret for child/script: `value`. Never from an old thread.',
  parameters: OrchestratorMcpRequestSecretInput,
  success: OrchestratorMcpRequestSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request a secret from the user")
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that never load this one ask in chat.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SearchSecretsTool = Tool.make("search_secrets", {
  description:
    "Find Bitwarden secrets on this environment. Optional query filters key names; omit it to list. Returns bounded metadata and IDs, never values or notes. Pass an ID to request_secret with storage bws to reuse it. Browser login keys are only usable through the saved-browser-login binding.",
  parameters: SecretsListInput,
  success: SecretsListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const DeleteSecretTool = Tool.make("delete_secret", {
  description:
    "Delete one Bitwarden entry by ID only on the user's explicit instruction. Requires full-access/default mode. This can break other consumers; it does not revoke the key at its issuing service or erase copies already delivered. Never delete saved credentials as task cleanup.",
  parameters: SecretIdInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Destructive, true);

const RequestReleaseApprovalTool = Tool.make("request_release_approval", {
  description:
    "Ask the owner to approve a release candidate, as `slipjay promote` describes. Never ask in chat. Pass repository, full candidate commit id, base and the plan summary. One card per repository: the same candidate joins it, a different one replaces it. On pending, end the turn; the yes covers exactly that candidate.",
  parameters: OrchestratorMcpRequestReleaseApprovalInput,
  success: OrchestratorMcpRequestReleaseApprovalResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request a release approval")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CreateThreadsTool = Tool.make("create_threads", {
  description:
    "Create new top-level threads in this checkout. Not delegation and creates no child agents: use `delegate_task` for child work and prefer `t3_thread_launch` for one thread of its own; both need the user to ask for separate threads and, inside a thread, quote that ask in `userAsked`. Entries may override provider, model, options and modes; project, branch and worktree inherit.",
  parameters: OrchestratorMcpCreateThreadsInput,
  success: OrchestratorMcpCreateThreadsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create T3 threads")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadListTool = Tool.make("t3_thread_list", {
  description:
    "List threads newest first, in one project or with `allProjects`. Page with `cursor`.",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List T3 threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("t3_thread_read", {
  description:
    "Read any thread by id. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId`, `textOffset=nextTextOffset`. Reading a child's final result marks it delivered. In your reply, name it as its `link` verbatim.",
  parameters: OrchestratorMcpThreadReadInput,
  success: OrchestratorMcpThreadReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a T3 thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadUpdateTool = Tool.make("t3_thread_update", {
  description:
    "Rename a thread (`action:'rename'` with `title`), regenerate its title, link or unlink a PR, `link_work_item`/`unlink_work_item` for its Forge item, `set_focus` to set or clear a one-line `focus`, or `arc_run` to start, checkpoint, log a `decision`, pause or end this thread’s Arc or autonomous run (`arc`, `spec`, or `label`). Omit `threadId` for this thread. Workspace and branch cannot change here.",
  // Keeps the input's action/field check, which rebuilding the struct would drop.
  parameters: ThreadMetadataMcpUpdateInput.mapFields(
    Struct.assign({ environmentId: OrchestratorMcpEnvironmentTarget }),
    { unsafePreserveChecks: true },
  ),
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Update T3 thread metadata")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const ThreadSendTool = Tool.make("t3_thread_send", {
  description:
    "Send a message to any thread; the target cannot run with broader modes than yours. `mode:'auto'` starts an idle thread, steers a running turn, or queues; `queue` starts a new turn, `steer` is a mid-turn update, `restart` interrupts and restarts. Steer a running managed task you delegated; a finished one continues with `delegate_task`'s `followup`, while other finished child threads start a fresh task and return its `taskId`. Name the thread in your reply as its `link` verbatim.",
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: sendDependencies,
})
  .annotate(Tool.Title, "Send to a T3 thread")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

const ThreadWaitTool = Tool.make("t3_thread_wait", {
  description:
    "Wait for a thread's run to finish within this turn. No `runId`: the latest run at call time. Idle: it returns at once. A timeout does not interrupt work, so with `next` end your turn; without, call again or read the thread. It reports status only and does not acknowledge a delegated result; to wait for all of a thread's work, `watch` and end your turn.",
  parameters: OrchestratorMcpThreadWaitInput,
  success: OrchestratorMcpThreadWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for a T3 thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WatchThreadTool = Tool.make("watch", {
  description:
    'Have T3 Code wake this thread once when a target is ready: another thread ({kind: "thread", threadId, environmentId?}), a Weave Build item ({kind: "build_item", number, until}), a SlipJay landing ({kind: "landing", operationId}, as `slipjay land --no-wait` prints), a published commit reaching Production ({kind: "production", commitId}) or a time ({kind: "time", at}). Use it instead of polling, sleeping or a one-off scheduled task, then end your turn: the thread is listed as waiting, and T3 wakes it with your `note`. `expectedMinutes` (default 60) is when you expect the event; T3 gives up and wakes you once at twice that, with what it last knew. A wait survives Stop, settling and restarts; archiving ends it, and so do unwatch and reading the watched thread\'s final result, without a wake. A delegated task\'s result is held while it waits on a thread, Build item or landing. When you end your turn on a question only your owner can answer, also watch {kind: "owner", question} with the question in one line: the thread is listed as needing them until they reply, and your other waits still wake you. A delegated task asks its parent instead. A thread target wakes when it finishes (no run active or queued, no unfinished delegated task, background command or pull request watch), fails, stops, is archived or deleted, or waits for a person; one already finished wakes you at once. A thread cannot watch itself. Name a thread in a linked environment with environmentId in the target; it wakes you the same way, and the wait goes on through a dropped link. A Build item needs T3\'s Weave connection and is checked once a minute at most: "unblocked" wakes when its work dependencies are clear; historical manual holds are ignored, "closed" when it is Landed or Accepted, either if it is Dropped. A landing wakes you with its outcome, so you can repair it in its workspace and land again; T3 waits on each landing you submit, so you need not call watch for it.',
  parameters: OrchestratorMcpThreadWatchInput,
  success: OrchestratorMcpThreadWatchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: watchDependencies,
})
  .annotate(Tool.Title, "Wait on a thread, Build item, landing, Production, a time or your owner")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const UnwatchThreadTool = Tool.make("unwatch", {
  description:
    'Stop T3 Code from waking this thread for the given target, including a wake already queued behind your current turn. The target itself is not affected. {kind: "owner"} stops waiting on your owner.',
  parameters: OrchestratorMcpThreadWatchInput,
  success: OrchestratorMcpThreadWatchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Stop watching a target")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadInterruptTool = Tool.make("t3_thread_interrupt", {
  description:
    "Interrupt a running turn in any thread in this environment. No `runId`: the newest running turn. No effect when idle or already terminal; `clientRequestId` makes retries idempotent. For a delegate, use `task_cancel`.",
  parameters: OrchestratorMcpThreadInterruptInput,
  success: OrchestratorMcpThreadInterruptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a T3 thread")
  .annotate(Tool.Destructive, true);

const ThreadForceStopTool = Tool.make("t3_thread_force_stop", {
  description:
    "Force stop a thread's specified run after it ignores Stop. Can kill the thread's agent process. Use only when the user asks to force stop. For a delegate, use `task_cancel`.",
  parameters: OrchestratorMcpThreadForceStopInput,
  success: OrchestrationV2ForceStopThreadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Force stop a T3 thread")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ThreadHandoffTool = Tool.make("t3_thread_handoff", {
  description:
    "Move THIS thread with its code and edits. Call this even if the destination is unlinked or unknown: the move card handles linking. Stop at a safe point when the user is leaving. `environmentId` suggests a machine. Call this instead of asking in chat, then end your turn. Put remaining work in `continuationPrompt`.",
  parameters: OrchestratorMcpThreadHandoffInput,
  success: OrchestratorMcpThreadHandoffResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadHandoff.ThreadHandoff],
})
  .annotate(Tool.Title, "Ask to move this thread to a linked environment")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const EnvironmentLinksTool = Tool.make("t3_environment_links", {
  description:
    "List linked environments (the user's other machines) and whether each answers now. Pass one's `environmentId` to a tool to act there; `delegate_task` takes `target.environmentId`. Expired: link it again with `t3_environment_link`.",
  success: OrchestratorMcpEnvironmentLinksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkDependencies,
})
  .annotate(Tool.Title, "List linked environments")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const EnvironmentLinkTool = Tool.make("t3_environment_link", {
  description:
    "Ask the user to link another machine, in a card. For a machine the user names that is not linked. Pass `hint` from their words, `environmentId` when one names it (already linked: returns `linked`), `url` only when the user gave an address. Returns `pending`; the outcome arrives as a message in this thread. Do not wait, poll, or call it again to check. Never ask for a pairing code in chat.",
  parameters: OrchestratorMcpEnvironmentLinkInput,
  success: OrchestratorMcpEnvironmentLinkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkingDependencies,
})
  .annotate(Tool.Title, "Link another environment")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const EnvironmentUnlinkTool = Tool.make("t3_environment_unlink", {
  description:
    "Forget a linked environment. Its session on that machine ends too when the machine answers.",
  parameters: OrchestratorMcpEnvironmentUnlinkInput,
  success: OrchestratorMcpEnvironmentUnlinkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkingDependencies,
})
  .annotate(Tool.Title, "Forget a linked environment")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

export const OrchestratorToolkit = Toolkit.make(
  AgentTaskOutcomeTool,
  AgentSessionAttachTool,
  AgentRolesTool,
  OrchestratorCapabilitiesTool,
  AskAdviceTool,
  Advice.AdvicePeerTool,
  CustodyPeerTool,
  DelegateTaskTool,
  TaskStatusTool,
  TaskCancelTool,
  WorkflowStopTool,
  BackgroundWaitTool,
  ScheduleTaskTool,
  ListScheduledTasksTool,
  DeleteScheduledTaskTool,
  RequestSecretTool,
  SearchSecretsTool,
  DeleteSecretTool,
  RequestReleaseApprovalTool,
  CreateThreadsTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadUpdateTool,
  ThreadSendTool,
  ThreadWaitTool,
  WatchThreadTool,
  UnwatchThreadTool,
  ThreadInterruptTool,
  ThreadForceStopTool,
  EnvironmentLinksTool,
  EnvironmentLinkTool,
  EnvironmentUnlinkTool,
  ThreadHandoffTool,
);
