export const DEVICE_COMPOSER_MIN_WIDTH_PX = 620;
export const DEVICE_COMPOSER_ENVIRONMENT_SWITCH_EXTRA_PX = 84;

export function shouldUseDeviceComposer(input: {
  isMobileViewport: boolean;
  embedded: boolean;
  composerWidth: number | null;
  hasEnvironmentSwitch?: boolean;
  vanillaUi?: boolean;
}): boolean {
  if (input.isMobileViewport || input.embedded || input.vanillaUi) return false;
  if (input.composerWidth === null) return true;
  const minWidth = input.hasEnvironmentSwitch
    ? DEVICE_COMPOSER_MIN_WIDTH_PX + DEVICE_COMPOSER_ENVIRONMENT_SWITCH_EXTRA_PX
    : DEVICE_COMPOSER_MIN_WIDTH_PX;
  return input.composerWidth >= minWidth;
}
