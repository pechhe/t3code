import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type PiVccHybridUpdateInput,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { atomCommandFailureText, SILENT_ATOM_COMMAND } from "./atomCommandFailure";
import {
  filterVccHybridModelOptions,
  isValidVccHybridModelSlug,
  PI_VCC_HYBRID_THINKING_OPTIONS,
  resolveVccHybridModelTriggerLabel,
  selectValueToThinking,
  thinkingToSelectValue,
} from "./PiVccHybridSection.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useInstanceEntries } from "./useInstanceEntries";

/**
 * Direct-linked Hybrid VCC controls on the Pi provider card
 * (fork/differences.md `pi-vcc-hybrid-settings`). Hidden unless `vcc-hybrid` is installed in Pi.
 */
export function PiVccHybridSection({
  environmentId,
  instanceId,
  readOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const query = useEnvironmentQuery(
    serverEnvironment.piVccHybrid({ environmentId, input: { instanceId } }),
  );
  const updateCommand = useAtomCommand(serverEnvironment.updatePiVccHybrid, SILENT_ATOM_COMMAND);
  const [saving, setSaving] = useState(false);

  const instanceEntries = useInstanceEntries(environmentId);
  const state = query.data;
  if (!state?.installed) return null;

  const entries = instanceEntries.entries.filter((entry) => entry.instanceId === instanceId);
  const rawModelOptions = getCustomModelOptionsByInstance(
    instanceEntries.settings,
    instanceEntries.providers,
    instanceId,
    state.model ?? undefined,
  );
  const filteredInstanceOptions = filterVccHybridModelOptions(
    rawModelOptions.get(instanceId) ?? [],
  );
  const modelOptions = new Map([[instanceId, filteredInstanceOptions]]);
  const modelTriggerLabel = resolveVccHybridModelTriggerLabel(
    state.model,
    filteredInstanceOptions,
    gt("Session model"),
  );
  const locked = readOnly || !canManage;
  const effortId = `provider-instance-${instanceId}-vcc-hybrid-thinking`;
  const thinkingValue = thinkingToSelectValue(state.thinking);
  const thinkingOption =
    PI_VCC_HYBRID_THINKING_OPTIONS.find((option) => option.value === thinkingValue) ??
    PI_VCC_HYBRID_THINKING_OPTIONS[0];

  const applyPatch = async (patch: Omit<PiVccHybridUpdateInput, "instanceId">) => {
    setSaving(true);
    const result = await updateCommand({
      environmentId,
      input: { instanceId, ...patch },
    });
    setSaving(false);
    const error = atomCommandFailureText(
      result,
      gt("T3 could not update Pi's Hybrid VCC settings."),
    );
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: gt("Could not update Hybrid VCC settings"),
        description: error,
      });
    }
  };

  return (
    <SettingsSection
      id={`provider-instance-${instanceId}-vcc-hybrid`}
      title={gt("Hybrid VCC")}
      inert={locked}
      aria-disabled={locked || undefined}
      className={locked ? "opacity-50 select-none" : undefined}
    >
      <SettingsRow
        title={gt("Compaction model")}
        description={
          <T>
            Model used to update the Hybrid VCC state index in Pi&apos;s{" "}
            <code className="font-mono text-xs">settings.json</code>. Leave unset to follow the
            session model.
          </T>
        }
        control={
          <div className="flex items-center justify-end gap-1.5">
            {state.model !== null ? (
              <SettingResetButton
                ariaLabel={gt("Reset compaction model to session default")}
                tooltip={gt("Use session model")}
                disabled={saving}
                onClick={() => void applyPatch({ model: null })}
              />
            ) : null}
            <ProviderModelPicker
              environmentId={environmentId}
              triggerAriaLabel={gt("Hybrid VCC compaction model")}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              activeInstanceId={instanceId}
              model={state.model ?? ""}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              isComposerOwned={false}
              disabled={saving || entries.length === 0}
              {...(modelTriggerLabel !== undefined ? { triggerLabel: modelTriggerLabel } : {})}
              onInstanceModelChange={(_nextInstanceId, nextModel) => {
                if (!isValidVccHybridModelSlug(nextModel) || nextModel === state.model) return;
                void applyPatch({ model: nextModel });
              }}
            />
          </div>
        }
      />
      <SettingsRow
        title={<label htmlFor={effortId}>{gt("Compaction effort")}</label>}
        description={gt(
          "Reasoning effort for the Hybrid VCC state writer. Changes apply on the next Pi session start.",
        )}
        control={
          <Select
            value={thinkingValue}
            disabled={saving}
            onValueChange={(next) => {
              if (typeof next !== "string") return;
              const parsed = selectValueToThinking(next);
              if (parsed === undefined || parsed === state.thinking) return;
              void applyPatch({ thinking: parsed });
            }}
          >
            <SelectTrigger
              id={effortId}
              size="sm"
              className="w-full max-w-full @min-[32rem]/settings-row:w-56"
              aria-label={gt("Hybrid VCC compaction effort")}
            >
              <SelectValue>{m(thinkingOption.label)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {PI_VCC_HYBRID_THINKING_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Recall reranking")}
        description={gt(
          "Rerank noisy vcc_hybrid_recall lexical hits with TypeSafe Jev when available.",
        )}
        control={
          <Switch
            checked={state.recallRerank}
            disabled={saving}
            onCheckedChange={(checked) => void applyPatch({ recallRerank: Boolean(checked) })}
            aria-label={gt("Hybrid VCC recall reranking")}
          />
        }
      />
    </SettingsSection>
  );
}
