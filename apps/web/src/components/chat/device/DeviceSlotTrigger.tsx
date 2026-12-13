import type { ComponentProps, ReactElement } from "react";

import { PopoverTrigger } from "../../ui/popover";

/**
 * The model picker's trigger, or in its place a device control such as the composer slider's
 * overflow detent, which opens the same picker without the labelled trigger's contents.
 */
export function DeviceSlotTrigger({
  deviceTrigger,
  ...props
}: ComponentProps<typeof PopoverTrigger> & { deviceTrigger?: ReactElement | undefined }) {
  return deviceTrigger ? <PopoverTrigger render={deviceTrigger} /> : <PopoverTrigger {...props} />;
}
