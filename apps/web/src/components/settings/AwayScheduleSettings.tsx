import { useGT } from "gt-react";

import { ScopedSwitch } from "./ScopedSwitch";
import { DraftInput } from "../ui/draft-input";
import { toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  DEFAULT_AWAY_SCHEDULE,
  awayScheduleChange,
  awayScheduleIsDefault,
  browserTimezone,
  isValidAwayTimezone,
} from "./AwayScheduleSettings.logic";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function AwayScheduleSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const schedule = useScopedSettings((settings) => settings.awaySchedule);
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["awaySchedule"]);
  const save = (change: Partial<typeof schedule>) => {
    const next = awayScheduleChange(schedule, change, mixed);
    if (next !== null) {
      updateSettings({ awaySchedule: next });
    } else if (change.timezone !== undefined && !isValidAwayTimezone(change.timezone.trim())) {
      toastManager.add({
        type: "warning",
        title: gt("Timezone not saved"),
        description: gt("Use an IANA timezone such as Europe/London, or leave it empty."),
      });
    }
  };
  const dirty = mixed || !awayScheduleIsDefault(schedule);
  const disabled = !mixed && !schedule.enabled;
  const timezoneHint = browserTimezone();

  return (
    <SettingsSection id="scheduled-away-section" title={gt("Scheduled Away")}>
      <SettingsRow
        serverScoped
        settingKeys={["awaySchedule"]}
        {...setting("scheduled-away")}
        description={gt(
          "Turn Away on automatically at the start time. It turns off on your first message after the cutoff.",
        )}
        resetAction={
          dirty ? (
            <SettingResetButton
              ariaLabel={gt("Reset scheduled Away to default")}
              onClick={() => updateSettings({ awaySchedule: DEFAULT_AWAY_SCHEDULE })}
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["awaySchedule"]}
            checked={schedule.enabled}
            onCheckedChange={(checked) => save({ enabled: Boolean(checked) })}
            aria-label={gt("Scheduled Away")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["awaySchedule"]}
        {...setting("scheduled-away-start")}
        description={gt("Away turns on at this time each day.")}
        control={
          <DraftInput
            size="sm"
            type="time"
            className="w-full sm:w-32"
            value={mixed ? "" : schedule.startTime}
            onCommit={(next) => save({ startTime: next })}
            disabled={disabled}
            aria-label={gt("Away start time")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["awaySchedule"]}
        {...setting("scheduled-away-auto-off")}
        description={gt(
          "Messages between the start time and this cutoff keep Away on. The first one after it turns Away off.",
        )}
        control={
          <DraftInput
            size="sm"
            type="time"
            className="w-full sm:w-32"
            value={mixed ? "" : schedule.autoOffAfterTime}
            onCommit={(next) => save({ autoOffAfterTime: next })}
            disabled={disabled}
            aria-label={gt("Away morning auto-off after")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["awaySchedule"]}
        {...setting("scheduled-away-timezone")}
        description={gt(
          "An IANA timezone such as Europe/London. Leave empty for the server's own.",
        )}
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-56"
            value={mixed ? "" : schedule.timezone}
            onCommit={(next) => save({ timezone: next })}
            placeholder={mixed ? gt("Mixed") : (timezoneHint ?? gt("Server local timezone"))}
            spellCheck={false}
            disabled={disabled}
            aria-label={gt("Away timezone")}
          />
        }
      />
    </SettingsSection>
  );
}
