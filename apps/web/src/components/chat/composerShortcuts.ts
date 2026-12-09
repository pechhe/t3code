import type { KeybindingCommand } from "@t3tools/contracts";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { closeOpenPopups } from "../ui/open-popups";
import type { ChatComposerHandle } from "./ChatComposer";
import type { ChatShortcutCommands, ChatShortcutHandler } from "./useChatShortcuts";

const COMPOSER_SHORTCUT_KEYS = [
  "modelPicker.toggle",
  "composer.effort",
  "composer.mode",
  "composer.modelSlot.1",
  "composer.modelSlot.2",
  "composer.modelSlot.3",
  "composer.modelSlot.4",
  "composer.effortUp",
  "composer.effortDown",
] as const satisfies readonly KeybindingCommand[];

export const COMPOSER_SHORTCUT_COMMANDS: ReadonlySet<KeybindingCommand> = new Set(
  COMPOSER_SHORTCUT_KEYS,
);

const openControl =
  (composerRef: ComposerHandleRef, control: Parameters<ChatComposerHandle["openControl"]>[0]) =>
  ({ event }: { readonly event: KeyboardEvent }) => {
    if (!event.repeat) composerRef.current?.openControl(control);
  };

const selectModelSlot =
  (composerRef: ComposerHandleRef, index: number) =>
  ({ event }: { readonly event: KeyboardEvent }) => {
    if (!event.repeat) composerRef.current?.selectModelSlot(index);
  };

/** Chords that open or step the composer's controls. Held keys do not repeat the pickers. */
export function composerShortcutCommands(composerRef: ComposerHandleRef): ChatShortcutCommands {
  const toggleModelPicker = ({ event }: { readonly event: KeyboardEvent }) => {
    if (event.repeat || !composerRef.current) return;
    if (!composerRef.current.isModelPickerOpen()) closeOpenPopups();
    composerRef.current.toggleModelPicker();
  };
  return {
    "modelPicker.toggle": toggleModelPicker,
    "composer.effort": openControl(composerRef, "composer.effort"),
    "composer.mode": openControl(composerRef, "composer.mode"),
    "composer.modelSlot.1": selectModelSlot(composerRef, 0),
    "composer.modelSlot.2": selectModelSlot(composerRef, 1),
    "composer.modelSlot.3": selectModelSlot(composerRef, 2),
    // The slider holds three models; its fourth stop opens the full picker.
    "composer.modelSlot.4": toggleModelPicker,
    // A held key keeps turning the dial.
    "composer.effortUp": () => composerRef.current?.stepEffort(1),
    "composer.effortDown": () => composerRef.current?.stepEffort(-1),
  } satisfies Record<(typeof COMPOSER_SHORTCUT_KEYS)[number], ChatShortcutHandler>;
}
