import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * Direct-linked Hybrid VCC extension settings in Pi's `settings.json`
 * (fork/differences.md `pi-vcc-hybrid-settings`).
 */
export const PI_VCC_HYBRID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const PiVccHybridThinking = Schema.Literals(PI_VCC_HYBRID_THINKING_LEVELS);
export type PiVccHybridThinking = typeof PiVccHybridThinking.Type;

export const PI_VCC_HYBRID_MODEL_PATTERN = /^[^/\s][^/]*\/\S.*$/;

export const PiVccHybridModel = TrimmedNonEmptyString.check(
  Schema.isPattern(PI_VCC_HYBRID_MODEL_PATTERN),
);

export const PiVccHybridState = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** True when `vcc-hybrid` is configured in Pi's `packages` or `extensions`. */
  installed: Schema.Boolean,
  /** `vccHybrid.model` (`"provider/model"`), or null when following the session model. */
  model: Schema.NullOr(PiVccHybridModel),
  /** `vccHybrid.thinking`, or null when following the session effort. */
  thinking: Schema.NullOr(PiVccHybridThinking),
  /** `vccHybrid.recallRerank !== false` (enabled by default in `vcc-hybrid`). */
  recallRerank: Schema.Boolean,
});
export type PiVccHybridState = typeof PiVccHybridState.Type;

export const PiVccHybridGetInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type PiVccHybridGetInput = typeof PiVccHybridGetInput.Type;

export const PiVccHybridUpdateInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.optionalKey(Schema.NullOr(PiVccHybridModel)),
  thinking: Schema.optionalKey(Schema.NullOr(PiVccHybridThinking)),
  recallRerank: Schema.optionalKey(Schema.Boolean),
});
export type PiVccHybridUpdateInput = typeof PiVccHybridUpdateInput.Type;

export class PiVccHybridError extends Schema.TaggedError<PiVccHybridError>()("PiVccHybridError", {
  instanceId: ProviderInstanceId,
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const PI_VCC_HYBRID_WS_METHODS = {
  piVccHybridGet: "piVccHybrid.get",
  piVccHybridUpdate: "piVccHybrid.update",
} as const;

const PiVccHybridRpcError = Schema.Union([PiVccHybridError, EnvironmentAuthorizationError]);

export const WsPiVccHybridRpcs = RpcGroup.make(
  Rpc.make(PI_VCC_HYBRID_WS_METHODS.piVccHybridGet, {
    payload: PiVccHybridGetInput,
    success: PiVccHybridState,
    error: PiVccHybridRpcError,
  }),
  Rpc.make(PI_VCC_HYBRID_WS_METHODS.piVccHybridUpdate, {
    payload: PiVccHybridUpdateInput,
    success: PiVccHybridState,
    error: PiVccHybridRpcError,
  }),
);
