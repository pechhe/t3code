import type {
  AgentRole,
  ModelSelection,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

interface Dependencies {
  readonly failure: (
    code: OrchestratorMcpFailure["code"],
    message: string,
  ) => OrchestratorMcpFailure;
  readonly loadProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly loadOrchestrationCapableInstanceIds: () => Effect.Effect<
    ReadonlySet<ProviderInstanceId>
  >;
  readonly providerConstraints: (
    provider: ServerProvider,
    supportsOrchestrationV2: boolean,
  ) => ReadonlyArray<string>;
  readonly isProviderInstanceEnabledForProject: ThreadManagementServiceShape["isProviderInstanceEnabledForProject"];
  readonly requireAdvertisedModel: (
    provider: ServerProvider,
    model: string,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly validateModelOptions: (
    provider: ServerProvider,
    model: string,
    options: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure>;
}

export const make = ({
  failure,
  loadProviders,
  loadOrchestrationCapableInstanceIds,
  providerConstraints,
  isProviderInstanceEnabledForProject,
  requireAdvertisedModel,
  validateModelOptions,
}: Dependencies) => {
  return Effect.fn("OrchestratorMcpService.validateScheduledModel")(function* (
    projectId: ProjectId,
    selection: ModelSelection,
    agentRole: AgentRole | null | undefined,
  ) {
    if (agentRole != null) {
      return yield* failure("invalid_request", "Choose modelSelection or agentRole, not both.");
    }
    const providers = yield* loadProviders;
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${selection.instanceId} is not registered.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      (yield* loadOrchestrationCapableInstanceIds()).has(selection.instanceId),
    );
    if (
      constraints.length > 0 ||
      !(yield* isProviderInstanceEnabledForProject({
        projectId,
        instanceId: selection.instanceId,
      }))
    ) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${selection.instanceId} is unavailable or disabled for this project.`,
      );
    }
    yield* requireAdvertisedModel(provider, selection.model);
    const options = yield* validateModelOptions(provider, selection.model, selection.options);
    return { ...selection, ...(options === undefined ? {} : { options }) };
  });
};

export const scheduledAgentRole = (input: {
  readonly modelSelection?: ModelSelection | undefined;
  readonly agentRole?: AgentRole | null | undefined;
}) =>
  input.modelSelection !== undefined
    ? { agentRole: null }
    : input.agentRole === undefined
      ? {}
      : { agentRole: input.agentRole };
