import { describe, expect, it } from "vite-plus/test";

import {
  DEVICE_COMPOSER_ENVIRONMENT_SWITCH_EXTRA_PX,
  DEVICE_COMPOSER_MIN_WIDTH_PX,
  shouldUseDeviceComposer,
} from "./deviceComposerMode.logic";

const wide = { isMobileViewport: false, embedded: false, composerWidth: 900 };

describe("shouldUseDeviceComposer", () => {
  it("uses the device on a wide desktop composer", () => {
    expect(shouldUseDeviceComposer(wide)).toBe(true);
  });
  it("uses the device before the first measurement", () => {
    expect(shouldUseDeviceComposer({ ...wide, composerWidth: null })).toBe(true);
  });
  it("never uses the device on mobile or embedded threads", () => {
    expect(shouldUseDeviceComposer({ ...wide, isMobileViewport: true })).toBe(false);
    expect(shouldUseDeviceComposer({ ...wide, embedded: true, composerWidth: null })).toBe(false);
  });
  it("never uses the device in Vanilla T3 Code UI", () => {
    expect(shouldUseDeviceComposer({ ...wide, vanillaUi: true })).toBe(false);
    expect(shouldUseDeviceComposer({ ...wide, composerWidth: null, vanillaUi: true })).toBe(false);
    expect(shouldUseDeviceComposer({ ...wide, vanillaUi: false })).toBe(true);
  });
  it("drops the device below the minimum width", () => {
    expect(
      shouldUseDeviceComposer({ ...wide, composerWidth: DEVICE_COMPOSER_MIN_WIDTH_PX - 1 }),
    ).toBe(false);
    expect(shouldUseDeviceComposer({ ...wide, composerWidth: DEVICE_COMPOSER_MIN_WIDTH_PX })).toBe(
      true,
    );
  });
  it("reserves room for Persistent beside the machine switch", () => {
    const row = { ...wide, hasEnvironmentSwitch: true, hasPersistentSwitch: true };
    expect(shouldUseDeviceComposer({ ...row, composerWidth: 704 })).toBe(false);
    expect(shouldUseDeviceComposer({ ...row, composerWidth: 752 })).toBe(true);
  });
  it("needs extra width when the machine switch shares the row", () => {
    const min = DEVICE_COMPOSER_MIN_WIDTH_PX + DEVICE_COMPOSER_ENVIRONMENT_SWITCH_EXTRA_PX;
    expect(
      shouldUseDeviceComposer({ ...wide, hasEnvironmentSwitch: true, composerWidth: min - 1 }),
    ).toBe(false);
    expect(
      shouldUseDeviceComposer({ ...wide, hasEnvironmentSwitch: true, composerWidth: min }),
    ).toBe(true);
    expect(shouldUseDeviceComposer({ ...wide, composerWidth: min - 1 })).toBe(true);
  });
});
