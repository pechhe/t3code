import type {
  ProviderDriverKind,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ServerProviderModel,
} from "@t3tools/contracts";
import {
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { getProviderModelCapabilities } from "../../../providerModels";

/**
 * The composer's Fast switch over whichever speed option the model exposes: Claude's `fastMode`
 * boolean or Codex's `serviceTier` select. Null when the model has no Fast option.
 */
export function resolveFastSwitch(descriptors: ReadonlyArray<ProviderOptionDescriptor>): {
  active: boolean;
  setActive: (active: boolean) => ReadonlyArray<ProviderOptionDescriptor>;
} | null {
  for (const descriptor of descriptors) {
    if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
      return {
        active: descriptor.currentValue === true,
        setActive: (active) =>
          descriptors.map((entry) =>
            entry === descriptor ? { ...descriptor, currentValue: active } : entry,
          ),
      };
    }
    if (descriptor.id === "serviceTier" && descriptor.type === "select") {
      const fastTier = descriptor.options.find(({ label }) => label === "Fast");
      const standardTier = descriptor.options.find(({ id }) => id === "default");
      if (!fastTier || !standardTier) continue;
      const currentValue = getProviderOptionCurrentValue(descriptor);
      const fastTierIds = descriptor.options
        .filter(({ label }) => label === "Fast" || label === "Ultrafast")
        .map(({ id }) => id);
      return {
        active: typeof currentValue === "string" && fastTierIds.includes(currentValue),
        setActive: (active) =>
          descriptors.map((entry) =>
            entry === descriptor
              ? { ...descriptor, currentValue: active ? fastTier.id : standardTier.id }
              : entry,
          ),
      };
    }
  }
  return null;
}

/** The selected model's Fast switch state; null when the model has no Fast option. */
export function getComposerFastSwitch(input: {
  provider: ProviderDriverKind;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  includePlanAgent: boolean | undefined;
}): { active: boolean } | null {
  const caps = getProviderModelCapabilities(
    input.models,
    input.model,
    input.provider,
    input.includePlanAgent,
  );
  const selections = withImplicitFastModeDefault(caps, input.modelOptions);
  const fastSwitch = resolveFastSwitch(getProviderOptionDescriptors({ caps, selections }));
  return fastSwitch ? { active: fastSwitch.active } : null;
}
