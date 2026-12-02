/**
 * Vanilla T3 Code UI: a switch that shows upstream's look without changing any saved
 * T3 Peach appearance setting. The setting lives in client settings; this key mirrors it
 * so the boot script and theme painter can read it before settings hydrate.
 */
export const VANILLA_UI_STORAGE_KEY = "t3code:vanilla-ui";

export function readVanillaUi(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(VANILLA_UI_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** Returns whether the mirrored value changed. */
export function mirrorVanillaUi(enabled: boolean): boolean {
  const changed = readVanillaUi() !== enabled;
  try {
    if (enabled) window.localStorage.setItem(VANILLA_UI_STORAGE_KEY, "true");
    else window.localStorage.removeItem(VANILLA_UI_STORAGE_KEY);
  } catch {}
  if (enabled) document.documentElement.dataset.vanillaUi = "true";
  else delete document.documentElement.dataset.vanillaUi;
  return changed;
}
