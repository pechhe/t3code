import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The trial switch for how a subagent's update chip navigates; off keeps the jump to its card. */
export function SubagentUpdatesRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("subagent-updates-open-directly")}
      description={gt`Go straight to the subagent's thread instead of jumping back to its card.`}
      resetAction={
        settings.openSubagentUpdatesDirectly !==
        DEFAULT_UNIFIED_SETTINGS.openSubagentUpdatesDirectly ? (
          <SettingResetButton
            ariaLabel={gt`Reset subagent updates to default`}
            onClick={() =>
              updateSettings({
                openSubagentUpdatesDirectly: DEFAULT_UNIFIED_SETTINGS.openSubagentUpdatesDirectly,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.openSubagentUpdatesDirectly}
          onCheckedChange={(checked) =>
            updateSettings({ openSubagentUpdatesDirectly: Boolean(checked) })
          }
          aria-label={gt`Open subagent updates directly`}
        />
      }
    />
  );
}
