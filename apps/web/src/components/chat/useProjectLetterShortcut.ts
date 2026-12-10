import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { resolveShortcutCommand } from "~/keybindings";
import { isReservedForEditing, nextProjectForLetter } from "./projectLetterShortcut";
import type { useDraftProjectChoice } from "./useDraftProjectChoice";

type DraftProjectChoice = ReturnType<typeof useDraftProjectChoice>;

export function useProjectLetterShortcut({
  keybindings,
  menuEntries,
  chosenProjectKey,
  capture,
  selectProject,
}: {
  keybindings: ResolvedKeybindingsConfig;
  menuEntries: DraftProjectChoice["menuEntries"];
  chosenProjectKey: string | null;
  capture: (target: string) => void;
  selectProject: DraftProjectChoice["selectProject"];
}) {
  // Mod + a project's first letter chooses it; pressing again rotates through the projects
  // that share the letter. Configured shortcuts win, and the composer keeps its editing keys.
  const onProjectLetter = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const useMeta = isMacPlatform(navigator.platform);
    if (event.defaultPrevented || event.shiftKey || event.altKey || event.isComposing) return;
    if (useMeta ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    const letter = event.key.toLowerCase();
    if (!/^[a-z]$/.test(letter) || isReservedForEditing(letter) || isCommandPaletteOpen()) return;
    if (resolveShortcutCommand(event, keybindings) !== null) return;
    const next = nextProjectForLetter(
      menuEntries.map((entry) => ({
        key: entry.group.projectKey,
        name: entry.group.displayName,
        value: entry,
      })),
      letter,
      chosenProjectKey,
    );
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    capture(next.group.projectKey);
    selectProject(next.targetProject, next.group.projectKey);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the project-letter keyboard listener for this chooser
  useEffect(() => {
    window.addEventListener("keydown", onProjectLetter);
    return () => window.removeEventListener("keydown", onProjectLetter);
  }, []);
}
