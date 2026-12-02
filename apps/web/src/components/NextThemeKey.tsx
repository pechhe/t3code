import { useNavigate } from "@tanstack/react-router";
import { PaletteIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useNextRotationTheme } from "~/hooks/useTheme";
import { playKeyClick } from "~/lib/interfaceSounds";

import { themeRotationLabel } from "./settings/ThemeModeSetting";
import { Button } from "./ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/**
 * The top bar's theme button, beside the panel toggles, that moves a daily rotation on to its
 * next favourite for today. Without a rotation of two or more favourites it opens Appearance,
 * where they are chosen.
 */
/** Whether the top bar shows the theme button, so its neighbours can reserve its width. */
export function useNextThemeKeyShown(): boolean {
  return !useClientSettings((settings) => settings.vanillaUi);
}

export function NextThemeKey() {
  const shown = useNextThemeKeyShown();
  const { next, cycle } = useNextRotationTheme();
  const navigate = useNavigate();
  if (!shown) return null;
  const label = next === null ? null : themeRotationLabel(next);
  const tip = label === null ? "Choose favourite themes to cycle through" : `Next theme: ${label}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            className="[-webkit-app-region:no-drag]"
            size="icon-sm"
            variant="ghost"
            aria-label={tip}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              playKeyClick("down");
              if (next === null) void navigate({ to: "/settings/appearance" });
              else cycle();
            }}
          />
        }
      >
        {/* Inherits the button's ink at the panel toggles' strength, themed or not. */}
        <PaletteIcon aria-hidden="true" className="size-4 text-current opacity-80" />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{tip}</TooltipPopup>
    </Tooltip>
  );
}
