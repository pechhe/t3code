import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  OrchestrationV2ThreadArcRun,
  OrchestrationV2ThreadAutonomousRun,
  OrchestrationV2ThreadDecisionEntry,
  OrchestrationV2ThreadDecisionInput,
  runDeadlineStartFields,
} from "./autonomousRun.ts";
import { DelegationStanceChoice } from "./delegationStance.ts";
import { OrchestrationV2ThreadWorkItem } from "./orchestrationV2.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";
import { ThreadTitleRegeneration } from "./threadTitle.ts";

export function hasOnlyPairedSurrogates(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const ThreadMetadataTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
  description: "New concise display title. Required only when action is rename.",
});

const ThreadMetadataClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Stable idempotency key to reuse when retrying this mutation." });

const ThreadMetadataMcpPullRequestUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    isHttpUrl(value) ? true : "Pull request URL must be a well-formed HTTP(S) URL.",
  ),
).annotate({
  description: "Canonical HTTP(S) pull request URL, including self-hosted repository URLs.",
});

export const ThreadMetadataMcpAction = Schema.Literals([
  "rename",
  "regenerate_title",
  "link_pull_request",
  "unlink_pull_request",
  "link_work_item",
  "unlink_work_item",
  "arc_run",
  "set_stance",
]).annotate({
  description: "Metadata mutation. Each action takes only its own fields.",
});
export type ThreadMetadataMcpAction = typeof ThreadMetadataMcpAction.Type;

export const ThreadMetadataMcpPullRequest = Schema.Struct({
  repository: TrimmedNonEmptyString.annotate({
    description: "Repository name as owner/name.",
  }),
  number: PositiveInt.annotate({ description: "Pull request number." }),
  url: ThreadMetadataMcpPullRequestUrl,
});
export type ThreadMetadataMcpPullRequest = typeof ThreadMetadataMcpPullRequest.Type;

export const ThreadMetadataMcpUpdateInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  action: ThreadMetadataMcpAction,
  title: Schema.optional(ThreadMetadataTitle),
  pullRequest: Schema.optional(ThreadMetadataMcpPullRequest).annotate({
    description: "Pull request to link. Required only when action is link_pull_request.",
  }),
  workItem: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "The Weave Build Spec or Ticket to link: Build URL, #<number> or number. Required only for link_work_item, which replaces any earlier item.",
  }),
  arcRun: Schema.optional(
    Schema.Struct({
      op: Schema.Literals(["start", "checkpoint", "decision", "pause", "end"]),
      arc: Schema.optional(PositiveInt),
      spec: Schema.optional(PositiveInt),
      label: Schema.optional(TrimmedNonEmptyString),
      ...runDeadlineStartFields,
      ref: Schema.optional(TrimmedNonEmptyString),
      specs: Schema.optional(Schema.NonEmptyArray(PositiveInt)),
      plan: Schema.optional(Schema.NonEmptyArray(PositiveInt)),
      current: Schema.optional(Schema.NullOr(PositiveInt)),
      phase: Schema.optional(TrimmedNonEmptyString),
      note: Schema.optional(TrimmedNonEmptyString),
      decision: Schema.optional(OrchestrationV2ThreadDecisionInput),
    }),
  ).annotate({
    description:
      "Required only for arc_run, on your own thread. start names one of: arc (Forge Arc number, optional ref/specs/plan/current), spec (single Forge Spec number, optional ref), or label (open-ended task goal). If the owner named an end time or duration, pass deadlineAt (ISO timestamp with offset) or durationMinutes on start; otherwise it defaults to seven days. You cannot extend an existing run's deadline. checkpoint names phase and note (plus plan/current on Arc runs). decision logs one consequential assumption/decision ({decision,alternative,why,howToReverse,source?}) on any active run or top-level thread. pause holds the run; end finishes it and returns decisionLog.",
  }),
  stance: Schema.optional(Schema.Literal("orchestrate")).annotate({
    description: "Required only for set_stance to switch this thread from Auto to Orchestrate.",
  }),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
}).check(
  Schema.makeFilter((input) => {
    if (input.action === "set_stance") {
      return input.stance !== undefined &&
        input.title === undefined &&
        input.pullRequest === undefined &&
        input.workItem === undefined &&
        input.arcRun === undefined
        ? true
        : "set_stance requires stance and accepts no title, pullRequest, workItem or arcRun.";
    }
    if (input.stance !== undefined) return `${input.action} does not accept stance.`;
    if (input.action === "arc_run") {
      if (
        input.arcRun === undefined ||
        input.title !== undefined ||
        input.pullRequest !== undefined ||
        input.workItem !== undefined
      ) {
        return "arc_run requires arcRun and accepts no title, pullRequest or workItem.";
      }
      if (input.arcRun.op === "start") {
        const targets = [
          input.arcRun.arc !== undefined,
          input.arcRun.spec !== undefined,
          input.arcRun.label !== undefined,
        ].filter(Boolean).length;
        if (targets === 0) return "arc_run start requires one of arc, spec, or label.";
        if (targets > 1) return "arc_run start accepts only one of arc, spec, or label.";
        if (input.arcRun.deadlineAt !== undefined && input.arcRun.durationMinutes !== undefined) {
          return "arc_run start accepts deadlineAt or durationMinutes, not both.";
        }
      } else if (
        input.arcRun.deadlineAt !== undefined ||
        input.arcRun.durationMinutes !== undefined
      ) {
        return "Only arc_run start accepts deadlineAt or durationMinutes.";
      }
      if (input.arcRun.op === "checkpoint" && input.arcRun.phase === undefined) {
        return "arc_run checkpoint requires phase.";
      }
      if (input.arcRun.op === "decision" && input.arcRun.decision === undefined) {
        return "arc_run decision requires decision.";
      }
      return true;
    }
    if (input.arcRun !== undefined) return `${input.action} does not accept arcRun.`;
    if (input.action === "link_work_item") {
      return input.workItem !== undefined &&
        input.title === undefined &&
        input.pullRequest === undefined
        ? true
        : "link_work_item requires workItem and accepts no title or pullRequest.";
    }
    if (input.workItem !== undefined) return `${input.action} does not accept workItem.`;
    switch (input.action) {
      case "rename":
        return input.title !== undefined && input.pullRequest === undefined
          ? true
          : "rename requires title and does not accept pullRequest.";
      case "link_pull_request":
        return input.pullRequest !== undefined && input.title === undefined
          ? true
          : "link_pull_request requires pullRequest and does not accept title.";
      case "regenerate_title":
      case "unlink_pull_request":
      case "unlink_work_item":
        return input.title === undefined && input.pullRequest === undefined
          ? true
          : `${input.action} does not accept title or pullRequest.`;
    }
  }),
);
export type ThreadMetadataMcpUpdateInput = typeof ThreadMetadataMcpUpdateInput.Type;

export const ThreadMetadataMcpUpdateResult = Schema.Struct({
  threadId: ThreadId,
  action: ThreadMetadataMcpAction,
  commandId: CommandId,
  sequence: NonNegativeInt,
  title: Schema.String,
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  workItem: Schema.NullOr(OrchestrationV2ThreadWorkItem),
  arcRun: Schema.optional(OrchestrationV2ThreadArcRun),
  stanceChoice: Schema.optional(DelegationStanceChoice),
  persistent: Schema.optional(Schema.Literal(true)),
  autonomousRun: Schema.optional(OrchestrationV2ThreadAutonomousRun),
  decisionLog: Schema.optional(Schema.Array(OrchestrationV2ThreadDecisionEntry)),
  updatedAt: IsoDateTime,
});
export type ThreadMetadataMcpUpdateResult = typeof ThreadMetadataMcpUpdateResult.Type;
