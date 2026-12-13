import { useRef, useState } from "react";
import { playDeviceSendCue } from "~/lib/interfaceSounds";
import { recordSendOrigin } from "~/lib/sendMotion";
import { useComposerSwitches } from "../ThreadPersistentButton";
import type { DeviceComposerDeck } from "./DeviceComposerControls";
import type { DeviceModelSliderHandle } from "./DeviceModelSlider";
import type { DeviceReasoningDialHandle } from "./DeviceReasoningDial";

/**
 * The machined-device composer's state beside the stock composer: whether the composer is wide
 * enough to be the device, the controls row's deck, the dial's keyboard press and the send cues.
 */
export function useDeviceComposerDeck(
  props: Parameters<typeof useComposerSwitches>[0],
  isMobileViewport: boolean,
) {
  const [composerWidth, setComposerWidth] = useState<number | null>(null);
  const { deviceComposer, persistentControl } = useComposerSwitches(
    props,
    isMobileViewport,
    composerWidth,
  );
  const reasoningDialRef = useRef<DeviceReasoningDialHandle>(null);
  const modelSliderRef = useRef<DeviceModelSliderHandle>(null);
  const [sendPressKey, setSendPressKey] = useState(0);
  const controls: DeviceComposerDeck | null = deviceComposer
    ? { environmentSwitch: props.deviceEnvironmentSwitch, reasoningDialRef, modelSliderRef }
    : null;
  return {
    deviceComposer,
    persistentControl,
    controls,
    sendPressKey,
    /** The composer form's measured width, which decides whether the device fits. */
    measureComposerWidth: setComposerWidth,
    /** Turn the reasoning dial one stop up (`1`) or down (`-1`). */
    stepEffort: (direction: 1 | -1) => reasoningDialRef.current?.step(direction),
    /** Pick the model in slider slot `index` (0-based). */
    selectModelSlot: (index: number) => modelSliderRef.current?.selectSlot(index),
    /** Where a send leaves from, so the Slide motion can carry it into the timeline. */
    recordSendOrigin: (composerSurface: HTMLElement | null) =>
      recordSendOrigin(
        composerSurface?.querySelector<HTMLElement>('[data-testid="composer-editor"]') ?? null,
      ),
    /** A click already pressed the dial; keyboard sends press it here. */
    onDispatched: (queued: boolean, keyboard: boolean) => {
      if (!deviceComposer) return;
      playDeviceSendCue(queued, keyboard, () => setSendPressKey((key) => key + 1));
    },
  };
}
