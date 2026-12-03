import * as Schema from "effect/Schema";

import {
  AgentRole,
  AgentTaskBinding,
  AgentTaskCallerRequest,
  AgentTaskHandoff,
  StoredAgentRole,
} from "./agentPolicy.ts";
import { NodeId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ForgeItemReferenceInput } from "./forgeWorkItem.ts";
import { ModelSelection } from "./modelSelection.ts";

// The fork's managed-delegation fields on upstream's orchestrator MCP schemas. orchestratorMcp.ts
// spreads them in place, so this module must not import it.

export const managedDelegateTaskInputFields = {
  externalSessionKey: Schema.optional(TrimmedNonEmptyString),
  agentTask: Schema.optional(AgentTaskCallerRequest),
  followup: Schema.optional(
    Schema.Struct({
      taskId: NodeId,
      sourceRevision: Schema.optional(TrimmedNonEmptyString),
      changes: TrimmedNonEmptyString.check(Schema.isMaxLength(10_000)),
    }).annotate({
      description:
        "Continue an owned, idle managed task in its existing conversation, workspace, model and permissions: taskId is any earlier ID, changes say what happened since, sourceRevision pins the revision. Pass no agentTask, target, isolation or mode.",
    }),
  ),
  offPolicyReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).annotate({
    description: "Rare fallback: why no policy role or model fits.",
  }),
};

export const forgeItemField = {
  forgeItem: Schema.optional(ForgeItemReferenceInput).annotate({
    description:
      "Top-level threads only: a Forge Spec (number or ref) the `implementer` owns in its own workspace and lands.",
  }),
};

export const managedDelegateTaskResultFields = {
  launchState: Schema.optional(
    Schema.Literals(["prepared", "accepted", "cancelled", "launch-unknown", "refused"]),
  ),
  failureReason: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  assignmentIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  agentTask: Schema.optional(AgentTaskBinding),
  /** Present once an isolated scoped-write task has finished. */
  handoff: Schema.optional(AgentTaskHandoff),
};

export const pausedByParentStopField = {
  pausedByParentStop: Schema.optional(Schema.Literal(true)).annotate({
    description:
      "Stopping its parent thread interrupted it. The parent's next message from a person continues it as a new task, so do not delegate it again.",
  }),
};

export const userAskedField = {
  userAsked: Schema.optional(
    Schema.String.annotate({
      description:
        "Required inside a thread: the user's words asking for separate threads, quoted exactly from their latest message. Without such an ask, use `delegate_task`.",
    }),
  ),
};

export const scheduleTaskRoleFields = {
  agentRole: Schema.optional(Schema.NullOr(StoredAgentRole)).annotate({
    description:
      "Role whose policy picks the model at each run. Defaults to 'implementer' unless modelSelection is explicit. Cannot combine a role with modelSelection.",
  }),
  modelSelection: Schema.optional(ModelSelection).annotate({
    description:
      "Explicit provider, model and options for new runs instead of a role. Creates an unbound task by default; a bound task follows its thread's model.",
  }),
};

export const scheduledTaskRoleFields = {
  agentRole: Schema.NullOr(AgentRole).annotate({
    description:
      "Subagent role this task runs as; its policy picks the model. Null for an explicit model or a legacy task saved before roles.",
  }),
  modelSelection: Schema.optional(ModelSelection),
};

export const updateScheduledTaskRoleFields = {
  agentRole: Schema.optional(Schema.NullOr(StoredAgentRole)).annotate({
    description:
      "A role switches to role selection; null keeps the saved model as the task's model. Cannot combine a role with modelSelection. Omit both to keep the current choice.",
  }),
  modelSelection: Schema.optional(ModelSelection).annotate({
    description:
      "Replace the saved model and switch off role selection. A bound task must also set bindToCurrentThread:false. Omit to keep the current choice.",
  }),
};
