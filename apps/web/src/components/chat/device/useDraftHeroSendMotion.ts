import { useClientSettings } from "~/hooks/useSettings";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { DRAFT_HERO_TRANSITION_DURATION_MS } from "../draftHeroTransition";

/**
 * The draft hero's glide is part of the send motion: the first message lifts out as the composer
 * docks. It follows the Send motion setting rather than panel animations, and stays still in
 * vanilla mode and under reduced motion.
 */
export function useDraftHeroSendMotion(): { active: boolean; durationMs: number } {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const vanillaUi = useClientSettings((settings) => settings.vanillaUi);
  const sendMotionSetting = useClientSettings((settings) => settings.sendMotion);
  return {
    active: !vanillaUi && sendMotionSetting !== "off" && !prefersReducedMotion,
    durationMs: DRAFT_HERO_TRANSITION_DURATION_MS,
  };
}
