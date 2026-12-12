import {
  OrchestratorMcpAdvice,
  OrchestratorMcpAskAdviceInput,
  OrchestratorMcpAskAdviceWireInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { McpSchema, Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as AdviceMcpService from "../../AdviceMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** `ask_advice`'s definition; the toolkit adds its shared dependencies. */
export const askAdviceToolOptions = {
  description:
    "Consult your managed parent (default) or explicit advisor for decisions. Check the workspace and decide routine reversible details locally. Ask only for a consequential decision (ambiguous intent, brief conflict, regression or unresolved shared boundary), never for status or signature relays. Bundle related questions, findings and your recommendation with reasons (or explain why none is possible). Supply question and stable clientRequestId. Nonblocking by default: continue independent work, not the disputed change. Set blocking:true when no safe work remains. Reuse the existing answer instead of acknowledging or repeating it. Blocking pending: end your turn; the answer wakes you. Nonblocking: continue independent work. read/answer/cancel use requestId and workerThreadId; only the immediate parent answers. Follow-ups need a fresh id, followsRequestId and newEvidence. A new advisor reads your workspace; sourceRevision pins it; taskId reuses that advisor. Advice grants no authority or human approval.",
  parameters: OrchestratorMcpAskAdviceWireInput,
  success: Schema.Union([OrchestratorMcpAdvice, OrchestratorMcpDelegateTaskResult]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
} as const;

export const AdvicePeerTool = Tool.make("t3_advice_peer", {
  description:
    "Internal delivery for the authenticated peer session that owns this managed delegation.",
  parameters: Schema.Struct({
    action: Schema.Literals(["read", "answer", "delivered", "wait", "cancel"]),
    workerThreadId: ThreadId,
    parentThreadId: ThreadId,
    seen: Schema.optional(Schema.String.check(Schema.isMaxLength(64_000))),
    requestId: Schema.optional(TrimmedNonEmptyString),
    answer: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Array(OrchestratorMcpAdvice),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, AdviceMcpService.AdviceMcpService],
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const decodeAdvice = Schema.decodeUnknownEffect(OrchestratorMcpAskAdviceInput);

export const executeAdvice = Effect.fn("AdviceMcp.execute")(function* (
  input: typeof OrchestratorMcpAskAdviceWireInput.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const decoded = yield* decodeAdvice(input).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Ask requires question and clientRequestId; read/cancel require requestId; answer also requires workerThreadId and answer.",
        }),
    ),
  );
  return yield* (yield* AdviceMcpService.AdviceMcpService).execute(scope, decoded);
});

export const advicePeer = Effect.fn("AdviceMcp.peer")(function* (
  input: typeof AdvicePeerTool.parametersSchema.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return yield* (yield* AdviceMcpService.AdviceMcpService).peer(scope, input);
});
