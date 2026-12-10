import type { ProviderInstanceId } from "@t3tools/contracts";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { saveModelLabel, selectModelSlotLabels } from "./modelLabels";
import { modelPickerModelKey } from "./modelPickerKeys";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

export function useModelRename(
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>,
  focusSearchInput: () => void,
) {
  const slotLabels = useClientSettings(selectModelSlotLabels);
  const [renamingModelKey, setRenamingModelKey] = useState<string | null>(null);

  const handleStartRename = (instanceId: ProviderInstanceId, slug: string) => {
    setRenamingModelKey(modelPickerModelKey(instanceId, slug));
  };

  const handleCommitRename = (
    instanceId: ProviderInstanceId,
    slug: string,
    nextName: string,
    restoreFocus: boolean,
  ) => {
    const model = modelOptionsByInstance.get(instanceId)?.find((option) => option.slug === slug);
    saveModelLabel({
      slotLabels,
      instanceId,
      slug,
      nextName,
      ...(model ? { defaultNames: [getDisplayModelName(model), model.name] } : {}),
    });
    setRenamingModelKey(null);
    if (restoreFocus) {
      focusSearchInput();
    }
  };

  const handleCancelRename = () => {
    setRenamingModelKey(null);
    focusSearchInput();
  };

  return {
    slotLabels,
    renamingModelKey,
    setRenamingModelKey,
    handleStartRename,
    handleCommitRename,
    handleCancelRename,
  };
}
