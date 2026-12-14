import type { UnifiedSettings } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

type InterfaceFeelSettings = Pick<
  UnifiedSettings,
  | "interfaceSounds"
  | "sendMotion"
  | "sendSound"
  | "queueSound"
  | "settleSound"
  | "doneSound"
  | "needsYouSound"
  | "composerFinish"
  | "openSubagentUpdatesDirectly"
>;

/**
 * The fork's sounds, send motion, composer finish and subagent update trial, as Restore defaults
 * resets them.
 */
export const INTERFACE_FEEL_SETTING_DEFAULTS: InterfaceFeelSettings = {
  interfaceSounds: DEFAULT_UNIFIED_SETTINGS.interfaceSounds,
  sendMotion: DEFAULT_UNIFIED_SETTINGS.sendMotion,
  sendSound: DEFAULT_UNIFIED_SETTINGS.sendSound,
  queueSound: DEFAULT_UNIFIED_SETTINGS.queueSound,
  settleSound: DEFAULT_UNIFIED_SETTINGS.settleSound,
  doneSound: DEFAULT_UNIFIED_SETTINGS.doneSound,
  needsYouSound: DEFAULT_UNIFIED_SETTINGS.needsYouSound,
  composerFinish: DEFAULT_UNIFIED_SETTINGS.composerFinish,
  openSubagentUpdatesDirectly: DEFAULT_UNIFIED_SETTINGS.openSubagentUpdatesDirectly,
};

export function getChangedInterfaceFeelSettingLabels(
  settings: InterfaceFeelSettings,
  resolve: MessageResolver,
): string[] {
  return [
    ...(settings.interfaceSounds !== DEFAULT_UNIFIED_SETTINGS.interfaceSounds
      ? [resolve(msg("Interface sounds"))]
      : []),
    ...(settings.sendMotion !== DEFAULT_UNIFIED_SETTINGS.sendMotion
      ? [resolve(msg("Send motion"))]
      : []),
    ...(settings.sendSound !== DEFAULT_UNIFIED_SETTINGS.sendSound
      ? [resolve(msg("Send sound"))]
      : []),
    ...(settings.queueSound !== DEFAULT_UNIFIED_SETTINGS.queueSound
      ? [resolve(msg("Queue sound"))]
      : []),
    ...(settings.settleSound !== DEFAULT_UNIFIED_SETTINGS.settleSound
      ? [resolve(msg("Settle sound"))]
      : []),
    ...(settings.doneSound !== DEFAULT_UNIFIED_SETTINGS.doneSound
      ? [resolve(msg("Done sound"))]
      : []),
    ...(settings.needsYouSound !== DEFAULT_UNIFIED_SETTINGS.needsYouSound
      ? [resolve(msg("Needs-you sound"))]
      : []),
    ...(settings.composerFinish !== DEFAULT_UNIFIED_SETTINGS.composerFinish
      ? [resolve(msg("Composer finish"))]
      : []),
    ...(settings.openSubagentUpdatesDirectly !==
    DEFAULT_UNIFIED_SETTINGS.openSubagentUpdatesDirectly
      ? [resolve(msg("Open subagent updates directly"))]
      : []),
  ];
}
