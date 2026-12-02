import type {
  AgentPolicyManifest,
  EnvironmentId,
  ProviderInstanceId,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import { pooledModels } from "@t3tools/shared/accountPools";
import { resolveBindingDefaultEffort } from "@t3tools/shared/agentPolicyList";
import { useGT } from "gt-react";
import type { ReactElement } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { selectModelSlotLabels, withPooledModelLabels } from "../chat/modelLabels";
import type { ModelPickerPooling } from "../chat/modelPickerPooling";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  bindingInstance,
  effortPickerTarget,
  pooledModelForBinding,
  type CatalogModel,
} from "./DelegationSettings.logic";
import { useInstanceEntries } from "./useInstanceEntries";

type Binding = AgentPolicyManifest["models"][string];

/**
 * Chooses a delegation model with the composer's own model picker. A policy model names a provider
 * kind and model slug, and runs as its routed model when Model routing has one, on any account its
 * route gives it. Every installed model can be picked; one with an effort setting also gets the
 * effort picker.
 */
export function PolicyModelPicker(props: {
  environmentId: EnvironmentId;
  catalog: ReadonlyArray<CatalogModel>;
  binding: Binding | undefined;
  disabled?: boolean;
  /** Replaces the model trigger, e.g. an "Add model" button. */
  trigger?: ReactElement;
  /** Why a catalog model cannot be picked here, such as being listed already. */
  pickDisabledReason?: (model: CatalogModel) => string | null;
  onPick: (model: CatalogModel) => void;
}) {
  const gt = useGT();
  const { settings, providers, entries } = useInstanceEntries(props.environmentId);
  const active = bindingInstance(entries, props.binding) ?? entries[0];
  const instanceId = active?.instanceId ?? ("" as ProviderInstanceId);
  const model = props.binding?.model ?? "";
  const options = getCustomModelOptionsByInstance(settings, providers, instanceId, model, {
    keepHiddenSelection: true,
  });
  const slotLabels = useClientSettings(selectModelSlotLabels);
  const pools = withPooledModelLabels(pooledModels(providers, settings), slotLabels);
  const pooledCatalogModel = (key: string) =>
    props.catalog.find((candidate) => candidate.pooledKey === key);
  // An account's model that a routed model covers is that routed model.
  const catalogModel = (pickedInstance: ProviderInstanceId, slug: string) => {
    const driver = entries.find((entry) => entry.instanceId === pickedInstance)?.driverKind;
    const covering = pools.find((pool) =>
      pool.accounts.some(
        (entry) => entry.provider.instanceId === pickedInstance && entry.model === slug,
      ),
    );
    return covering !== undefined
      ? pooledCatalogModel(covering.key)
      : props.catalog.find(
          (candidate) =>
            candidate.pooledKey === undefined &&
            candidate.binding.driverKind === driver &&
            candidate.binding.model === slug,
        );
  };
  const activePool =
    props.binding === undefined ? undefined : pooledModelForBinding(props.binding, pools);
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const pooling: ModelPickerPooling = {
    models: pools,
    routing: { blocks: [], nowMs },
    active: activePool ? { key: activePool.key, pinned: null } : null,
    onSelect: (pickedModel) => {
      const picked = pooledCatalogModel(pickedModel.key);
      if (picked !== undefined && props.pickDisabledReason?.(picked) == null) {
        props.onPick(picked);
      }
    },
  };
  return (
    <ProviderModelPicker
      environmentId={props.environmentId}
      activeInstanceId={instanceId}
      model={model}
      pooling={pooling}
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      isComposerOwned={false}
      disabled={props.disabled ?? false}
      {...(props.trigger ? { trigger: props.trigger } : {})}
      {...(props.binding
        ? activePool
          ? { triggerLabel: activePool.displayName }
          : {}
        : { triggerLabel: gt("Choose model") })}
      getModelDisabledReason={(pickedInstance, slug) => {
        const picked = catalogModel(pickedInstance, slug);
        if (picked === undefined) return gt("Not listed by an installed account");
        return props.pickDisabledReason?.(picked) ?? null;
      }}
      onInstanceModelChange={(pickedInstance, slug) => {
        const picked = catalogModel(pickedInstance, slug);
        if (picked !== undefined) props.onPick(picked);
      }}
    />
  );
}

/** The effort a delegation model runs at, chosen with the composer's reasoning picker. */
export function PolicyEffortPicker(props: {
  environmentId: EnvironmentId;
  binding: Binding | undefined;
  /** Explicit per-role override; undefined uses the model's default effort. */
  effort: string | undefined;
  disabled?: boolean;
  onChange: (effort: string) => void;
  /** Other traits the model offers, such as its service tier, which the policy fixes per model. */
  onModelOptionsChange?: (options: ReadonlyArray<ProviderOptionSelection> | undefined) => void;
}) {
  const { settings, providers, entries } = useInstanceEntries(props.environmentId);
  const binding = props.binding;
  if (binding === undefined) {
    return <span className="text-muted-foreground text-xs">{props.effort}</span>;
  }
  if (binding.effortOption === undefined) return null;
  const pools = pooledModels(providers, settings);
  const target = effortPickerTarget(entries, binding, pools);
  const defaultEffort = resolveBindingDefaultEffort({
    binding,
    providers,
    pools,
    routing: settings,
  }).effort;
  const effectiveEffort = props.effort ?? defaultEffort;
  if (target === undefined) {
    return <span className="text-muted-foreground text-xs">{effectiveEffort}</span>;
  }
  return (
    <TraitsPicker
      provider={target.entry.driverKind}
      instanceId={target.entry.instanceId}
      models={target.entry.models}
      model={target.model}
      modelOptions={[
        ...(effectiveEffort === undefined
          ? []
          : [{ id: target.effortOption, value: effectiveEffort }]),
        ...Object.entries(binding.options ?? {}).map(([id, value]) => ({ id, value })),
      ]}
      allowPromptInjectedEffort={false}
      disabled={props.disabled ?? false}
      onModelOptionsChange={(options) => {
        const value = options?.find((option) => option.id === target.effortOption)?.value;
        if (typeof value === "string" && value !== effectiveEffort) props.onChange(value);
        else
          props.onModelOptionsChange?.(
            options?.filter((option) => option.id !== target.effortOption),
          );
      }}
    />
  );
}
