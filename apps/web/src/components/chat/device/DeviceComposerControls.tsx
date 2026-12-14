import {
  cloneElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import type { ComposerControlsBar } from "../ComposerControlsBar";
import type { TraitsSelectionInput } from "../TraitsPicker";
import { DeviceModelSlider, type DeviceModelSliderHandle } from "./DeviceModelSlider";
import { DeviceReasoningDial, type DeviceReasoningDialHandle } from "./DeviceReasoningDial";
import { DeviceStanceSwitch } from "./DeviceStanceSwitch";
import { getComposerFastSwitch } from "./fastSwitch.logic";

/** What the composer's controls row needs to render as the machined device. */
export interface DeviceComposerDeck {
  /** The machine switch leading the device controls, when the project has two machines to run on. */
  environmentSwitch: ReactNode;
  reasoningDialRef: RefObject<DeviceReasoningDialHandle | null>;
  modelSliderRef: RefObject<DeviceModelSliderHandle | null>;
}

/**
 * The device's controls row: machine lever, stance and Persistent switches, the model slider
 * over the favourites (its overflow opens the stock picker) and the reasoning drum.
 */
export function DeviceComposerControls(props: {
  deck: DeviceComposerDeck;
  bar: ComponentProps<typeof ComposerControlsBar>;
  modelPicker: ReactElement<{ trigger?: ReactNode }>;
  traits: TraitsSelectionInput | null;
}) {
  const { deck, bar, traits } = props;
  const { environmentSwitch, modelSliderRef, reasoningDialRef } = deck;
  const { pooling, onMultipleModelSelectionsChange } = bar;
  const fastActive =
    getComposerFastSwitch({
      provider: bar.selectedProvider,
      model: bar.selectedModel,
      models: bar.selectedProviderModels,
      modelOptions: bar.composerModelOptions?.[bar.selectedInstanceId],
      includePlanAgent: false,
    })?.active ?? false;
  return (
    <>
      {environmentSwitch}
      <DeviceStanceSwitch
        stance={bar.delegationStance}
        disabled={bar.delegationStanceDisabled}
        onChange={bar.onDelegationStanceChange}
      />
      {bar.persistentControl}
      <DeviceModelSlider
        ref={modelSliderRef}
        environmentId={bar.environmentId}
        activeInstanceId={bar.selectedInstanceId}
        model={bar.selectedModelForPickerWithCustomFallback}
        instanceEntries={bar.providerInstanceEntries}
        modelOptionsByInstance={bar.modelOptionsByInstance}
        lockedProvider={bar.lockedProvider}
        lockedContinuationGroupKey={bar.lockedContinuationGroupKey}
        disabled={bar.providerCatalogPending || bar.isSendBusy}
        getModelDisabledReason={bar.getModelDisabledReason}
        onSelect={(instanceId, model) => {
          onMultipleModelSelectionsChange(null);
          bar.onProviderModelSelect(instanceId, model, { focusComposer: false });
        }}
        renderOverflow={(trigger) => cloneElement(props.modelPicker, { trigger })}
        pooling={{
          models: pooling.models,
          following: pooling.active?.pinned === null ? pooling.active.key : null,
          onSelect: (model) => {
            onMultipleModelSelectionsChange(null);
            pooling.onSelect(model, null);
          },
        }}
        fast={fastActive}
      />
      {traits ? <DeviceReasoningDial ref={reasoningDialRef} {...traits} /> : null}
    </>
  );
}
