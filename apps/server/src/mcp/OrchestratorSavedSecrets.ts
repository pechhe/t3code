import type {
  OrchestratorMcpFailure,
  OrchestratorMcpRequestSecretInput,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { latestActiveRun } from "../orchestration-v2/ThreadManagementService.ts";
import type * as SavedSecrets from "../secrets/SavedSecrets.ts";
import type * as SecretRequests from "../secrets/SecretRequests.ts";
import {
  assertSettingsWrite,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "./McpInvocationContext.ts";
import type { OrchestratorMcpServiceShape } from "./OrchestratorMcpService.ts";

interface Dependencies {
  readonly savedSecrets: Option.Option<SavedSecrets.SavedSecrets["Service"]>;
  readonly secretRequests: Pick<SecretRequests.SecretRequests["Service"], "deliverSaved">;
  readonly failure: (
    code: OrchestratorMcpFailure["code"],
    message: string,
  ) => OrchestratorMcpFailure;
  readonly requestKey: (clientRequestId: string | undefined) => Effect.Effect<string>;
  readonly loadThreadCaller: (
    scope: McpInvocationScope,
    operation: string,
  ) => Effect.Effect<
    { readonly scope: McpThreadInvocationScope; readonly parent: ProjectionRecords<"runs"> },
    OrchestratorMcpFailure
  >;
  readonly loadCallerRuns: (scope: McpInvocationScope) => Effect.Effect<
    {
      readonly parent: ProjectionRecords<"runs"> | undefined;
      readonly limits: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      };
    },
    OrchestratorMcpFailure
  >;
}

export const make = ({
  savedSecrets,
  secretRequests,
  failure,
  requestKey,
  loadThreadCaller,
  loadCallerRuns,
}: Dependencies) => {
  const searchSecrets: OrchestratorMcpServiceShape["searchSecrets"] = Effect.fn(
    "OrchestratorMcpService.searchSecrets",
  )(function* (scope, input) {
    yield* loadThreadCaller(scope, "search_secrets");
    if (Option.isNone(savedSecrets))
      return yield* failure(
        "orchestration_error",
        "Bitwarden is not configured on this environment.",
      );
    return yield* savedSecrets.value
      .list(input)
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
  });
  const deleteSecret: OrchestratorMcpServiceShape["deleteSecret"] = Effect.fn(
    "OrchestratorMcpService.deleteSecret",
  )(function* (scope, input) {
    const { parent, limits } = yield* loadCallerRuns(scope);
    yield* assertSettingsWrite(
      scope,
      parent !== undefined && latestActiveRun(parent)?.vaultWriteAuthorized === true,
    );
    if (limits.runtimeMode !== "full-access" || limits.interactionMode !== "default")
      return yield* failure(
        "capability_denied",
        "Deleting saved secrets requires full-access/default mode.",
      );
    if (Option.isNone(savedSecrets))
      return yield* failure(
        "orchestration_error",
        "Bitwarden is not configured on this environment.",
      );
    yield* savedSecrets.value
      .remove(input.id)
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    return { deleted: true };
  });
  const deliverSaved = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    input: OrchestratorMcpRequestSecretInput,
    id: string,
  ) {
    if (input.storage === "temporary" || input.value !== undefined)
      return yield* failure(
        "invalid_request",
        "Reusing a saved secret requires storage bws and no pasted value.",
      );
    const delivered = yield* secretRequests
      .deliverSaved({
        id,
        threadId,
        requestNamespace: scope.requestNamespace,
        requestKey: yield* requestKey(input.clientRequestId),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        label: input.label,
      })
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    return { status: "saved" as const, ...delivered };
  });

  const validateSave = Effect.fnUntraced(function* (input: OrchestratorMcpRequestSecretInput) {
    if (input.secretKey?.startsWith("BROWSER_LOGIN_"))
      return yield* failure(
        "invalid_request",
        "Manage browser logins in Settings; use them through the bounded browser saved-login binding.",
      );
    if (!input.secretKey || input.value !== undefined)
      return yield* failure(
        "invalid_request",
        "A Bitwarden save needs secretKey and a secure card, not a pasted value.",
      );
    if (Option.isNone(savedSecrets))
      return yield* failure(
        "orchestration_error",
        "Bitwarden is not configured on this environment.",
      );
    const listing = yield* savedSecrets.value
      .list({ query: input.secretKey, limit: 100 })
      .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    if (
      input.savedSecretId === undefined &&
      listing.entries.some((entry) => entry.key === input.secretKey)
    )
      return yield* failure(
        "invalid_request",
        "That key exists. Reuse its ID, or explicitly select it for replacement.",
      );
    if (
      input.savedSecretId !== undefined &&
      !listing.entries.some((entry) => entry.id === input.savedSecretId)
    )
      return yield* failure(
        "invalid_request",
        "Select the existing secret by its current name and ID before replacing it.",
      );
    return listing.projectId;
  });

  const prepare = Effect.fn("OrchestratorSavedSecrets.prepare")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    input: OrchestratorMcpRequestSecretInput,
  ) {
    if (input.savedSecretId !== undefined && input.secretKey === undefined)
      return { delivered: yield* deliverSaved(scope, threadId, input, input.savedSecretId) };
    const secretProjectId = input.storage === "bws" ? yield* validateSave(input) : undefined;
    return {
      fields: {
        ...(input.storage === undefined ? {} : { storage: input.storage }),
        ...(input.secretKey === undefined ? {} : { secretKey: input.secretKey }),
        ...(input.savedSecretId === undefined ? {} : { savedSecretId: input.savedSecretId }),
        ...(secretProjectId === undefined ? {} : { secretProjectId }),
      },
    };
  });
  return { searchSecrets, deleteSecret, prepare };
};
