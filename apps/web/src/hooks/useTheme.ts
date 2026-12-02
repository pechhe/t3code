import { pipe } from "effect/Function";
import type { DesktopBridge } from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import {
  applyThemePalette,
  CUSTOM_THEMES_STORAGE_KEY,
  invalidateCustomThemes,
  canonicalThemePreference,
  isKnownThemePreference,
  getThemePreferenceMode,
  getThemePreviewAppearance,
  parseThemeHalves,
  pruneThemeHalves,
  resolveDesktopTheme,
  resolveThemeAppearance,
  resolveThemeHalf,
  subscribeToThemePreview,
  THEME_PREVIEW_ID,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  ThemePreference,
  type ThemeAppearance,
  type ThemeChoice,
  type ThemeHalves,
  type ThemePreferenceMode,
} from "../themePalette";
import { readVanillaUi, VANILLA_UI_STORAGE_KEY } from "../lib/vanillaUi";
import {
  DEFAULT_THEME_MODE,
  EMPTY_THEME_ROTATION,
  isThemeMode,
  msUntilNextLocalMidnight,
  parseThemeRotation,
  rotationDay,
  serializeThemeRotation,
  STANDARD_ROTATION_THEME,
  THEME_MODE_STORAGE_KEY,
  THEME_ROTATION_STORAGE_KEY,
  withFavourite,
  withFavouriteMoved,
  withOverride,
  withoutThemes,
  type RotationDay,
  type ThemeMode,
  type ThemeRotation,
} from "../themeRotation";

type Theme = ThemePreference;
type ThemeSnapshot = {
  theme: Theme;
  /** The open project's own theme and mix while they override the user's. */
  projectTheme: ThemeChoice | null;
  /** The theme actually painted for `resolvedTheme`, after any project or mix. */
  activeTheme: Theme;
  resolvedTheme: ThemeAppearance;
  systemDark: boolean;
  followSystem: boolean;
  appearanceMode: ThemePreferenceMode;
  themeHalves: ThemeHalves | null;
  themeMode: ThemeMode;
  rotation: ThemeRotation;
  rotationToday: RotationDay;
};

type DesktopThemeBridge = Pick<DesktopBridge, "setTheme">;

const STORAGE_KEY = "t3code:theme";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT_THEME_SNAPSHOT: ThemeSnapshot = {
  theme: "system",
  projectTheme: null,
  activeTheme: "system",
  resolvedTheme: "light",
  systemDark: false,
  followSystem: true,
  appearanceMode: "system",
  themeHalves: null,
  themeMode: DEFAULT_THEME_MODE,
  rotation: EMPTY_THEME_ROTATION,
  rotationToday: { theme: null, scheduled: null, overridden: false, next: null },
};

function readThemeMode(): ThemeMode {
  if (typeof window === "undefined") return DEFAULT_THEME_MODE;
  try {
    const raw = window.localStorage.getItem(THEME_MODE_STORAGE_KEY);
    return isThemeMode(raw) ? raw : DEFAULT_THEME_MODE;
  } catch {
    return DEFAULT_THEME_MODE;
  }
}

function readThemeRotation(): ThemeRotation {
  if (typeof window === "undefined") return EMPTY_THEME_ROTATION;
  try {
    return parseThemeRotation(window.localStorage.getItem(THEME_ROTATION_STORAGE_KEY));
  } catch {
    return EMPTY_THEME_ROTATION;
  }
}

export function readThemeHalves(): ThemeHalves | null {
  return readStoredThemeHalves();
}

/** Capture before setTheme clears the mix; unresolved published ids may still be valid. */
export function readThemeHalvesRaw(): { light?: string; dark?: string } {
  if (typeof window === "undefined") return {};
  return readStoredThemeHalvesRaw();
}

/** The user's own theme and mix as one choice, the starting point for a project's own. */
export function readUserThemeChoice(): ThemeChoice {
  return { theme: getStored(), ...readThemeHalvesRaw() };
}

function readStoredThemeHalves(): ThemeHalves | null {
  if (typeof window === "undefined") return null;
  try {
    return parseThemeHalves(window.localStorage.getItem(THEME_HALVES_STORAGE_KEY));
  } catch {
    return null;
  }
}

// Pruning unresolved published palettes would erase their halves when merging.
function readStoredThemeHalvesRaw(): { light?: string; dark?: string } {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(THEME_HALVES_STORAGE_KEY) ?? "null",
    );
    if (value === null || typeof value !== "object") return {};
    const halves: { light?: string; dark?: string } = {};
    for (const appearance of ["light", "dark"] as const) {
      const themeId = (value as Record<string, unknown>)[appearance];
      if (typeof themeId === "string") halves[appearance] = themeId;
    }
    return halves;
  } catch {
    return {};
  }
}

function themeHalvesSignature(halves: ThemeHalves | null): string {
  return `${halves?.light ?? ""}|${halves?.dark ?? ""}`;
}

const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

export class ThemeStorageError extends Schema.TaggedError<ThemeStorageError>()(
  "ThemeStorageError",
  {
    operation: Schema.Literals(["read", "write"]),
    storageKey: Schema.String,
    theme: Schema.optional(ThemePreference),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} theme preference for ${this.storageKey}.`;
  }
}

const isThemeStorageError = Schema.is(ThemeStorageError);

export class DesktopThemeSyncError extends Schema.TaggedError<DesktopThemeSyncError>()(
  "DesktopThemeSyncError",
  {
    theme: ThemePreference,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sync the ${this.theme} theme to the desktop shell.`;
  }
}

const isDesktopThemeSyncError = Schema.is(DesktopThemeSyncError);

let listeners: Array<() => void> = [];
let lastSnapshot: ThemeSnapshot | null = null;
let snapshotStale = true;
let lastDesktopTheme: "light" | "dark" | "system" | null = null;
let lastAppliedTheme: Pick<
  ThemeSnapshot,
  "theme" | "systemDark" | "followSystem" | "appearanceMode" | "themeHalves"
> | null = null;
let themeStorageReadFailure: ThemeStorageError | null = null;
let requestedProjectTheme: ThemeChoice | null = null;

function emitChange() {
  snapshotStale = true;
  for (const listener of listeners) listener();
}

/**
 * The base theme and mix to paint. An open project's theme replaces the
 * user's whole choice, mix included; one whose base does not resolve yet (a
 * published theme still streaming in) falls back to the user's choice.
 */
function paintedThemeChoice(storedTheme: Theme): {
  theme: Theme;
  projectTheme: ThemeChoice | null;
  themeHalves: ThemeHalves | null;
} {
  // Vanilla T3 Code UI paints the stock palette; the saved themes stay in storage untouched.
  if (readVanillaUi()) return { theme: "system", projectTheme: null, themeHalves: null };
  const themeMode = readThemeMode();
  if (themeMode === "rotation") {
    const today = rotationDay(readThemeRotation(), new Date()).theme;
    // The standard theme follows the appearance mode; a theme this device does not have
    // yet (a published one still streaming in) leaves the user's own theme showing.
    const rotated = today === STANDARD_ROTATION_THEME ? "system" : today;
    if (rotated !== null && isKnownThemePreference(rotated)) {
      return { theme: canonicalThemePreference(rotated), projectTheme: null, themeHalves: null };
    }
  }
  if (
    themeMode === "project" &&
    requestedProjectTheme !== null &&
    isKnownThemePreference(requestedProjectTheme.theme)
  ) {
    return {
      theme: canonicalThemePreference(requestedProjectTheme.theme),
      projectTheme: requestedProjectTheme,
      themeHalves: pruneThemeHalves(requestedProjectTheme),
    };
  }
  return { theme: storedTheme, projectTheme: null, themeHalves: readStoredThemeHalves() };
}

/**
 * Points the painted theme at the open project's theme, or back at the user's
 * own choice with null. The route sync calls this as the user moves between
 * projects, so the change crossfades.
 */
export function setActiveProjectTheme(theme: ThemeChoice | null): void {
  if (requestedProjectTheme === theme) return;
  requestedProjectTheme = theme;
  applyTheme(getStored(), { animate: true });
  emitChange();
}

function getSystemDark() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MEDIA_QUERY).matches
  );
}

function readStoredFollowSystem(theme: Theme): boolean {
  if (typeof window === "undefined") return theme === "system";

  try {
    const raw = window.localStorage.getItem(THEME_FOLLOW_SYSTEM_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {}

  return theme === "system";
}

function isThemePreferenceMode(value: string | null): value is ThemePreferenceMode {
  return value === "light" || value === "dark" || value === "system";
}

export function readAppearanceModePreference(theme: Theme): ThemePreferenceMode {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
      if (isThemePreferenceMode(raw)) return raw;
    } catch {}
  }

  if (readStoredFollowSystem(theme)) return "system";
  return getThemePreferenceMode(theme) ?? "light";
}

function writeAppearanceModePreference(appearanceMode: ThemePreferenceMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, appearanceMode);
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "write",
      storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
      cause,
    });
  }
}

export function readThemePreference(): Theme {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT.theme;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "read",
      storageKey: STORAGE_KEY,
      cause,
    });
  }
  if (raw !== null && isKnownThemePreference(raw)) {
    return canonicalThemePreference(raw);
  }
  return DEFAULT_THEME_SNAPSHOT.theme;
}

function writeThemePreference(theme: Theme): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
    themeStorageReadFailure = null;
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "write",
      storageKey: STORAGE_KEY,
      theme,
      cause,
    });
  }
}

function getStored(): Theme {
  if (themeStorageReadFailure !== null) {
    return DEFAULT_THEME_SNAPSHOT.theme;
  }
  try {
    return readThemePreference();
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "read",
          storageKey: STORAGE_KEY,
          cause,
        });
    themeStorageReadFailure = error;
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return DEFAULT_THEME_SNAPSHOT.theme;
  }
}

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const rootStyles = getComputedStyle(document.documentElement);
  const themeChromeColor = document.documentElement.dataset.themeId
    ? normalizeThemeColor(rootStyles.getPropertyValue("--app-chrome-background"))
    : null;
  const surfaceColor = normalizeThemeColor(
    getComputedStyle(resolveBrowserChromeSurface()).backgroundColor,
  );
  const fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  const backgroundColor = themeChromeColor ?? surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  const themeColorMetas = document.querySelectorAll<HTMLMetaElement>(
    `meta[name="${THEME_COLOR_META_NAME}"]`,
  );
  if (themeColorMetas.length === 0) {
    ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
    return;
  }
  for (const element of themeColorMetas) {
    element.setAttribute("content", backgroundColor);
  }
}

const THEME_TRANSITION_ATTRIBUTE = "themeTransition";
let latestThemeTransition = 0;

/**
 * Crossfades a theme change as one composited snapshot instead of letting
 * every element transition its own colors. Skipped where it would fight
 * something: reduced motion, no View Transitions support, or a route
 * transition that a second view transition would abort.
 */
function paintThemeChange(paint: () => void, animate: boolean): void {
  const root = document.documentElement;
  const canAnimate =
    animate &&
    typeof document.startViewTransition === "function" &&
    root.dataset.mobileComposerRouteTransition === undefined &&
    !(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  if (!canAnimate) {
    paint();
    return;
  }
  // Stepping quickly through threads starts a new crossfade before the last
  // one ends; only the newest may clear the marker its animation reads.
  const token = ++latestThemeTransition;
  const settle = () => {
    if (token === latestThemeTransition) delete root.dataset[THEME_TRANSITION_ATTRIBUTE];
  };
  root.dataset[THEME_TRANSITION_ATTRIBUTE] = "true";
  try {
    void document
      .startViewTransition(paint)
      .finished.catch(() => undefined)
      .finally(settle);
  } catch {
    settle();
    paint();
  }
}

function applyTheme(
  storedTheme: Theme,
  { suppressTransitions = false, preservePreview = true, animate = false } = {},
) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (preservePreview && document.documentElement.dataset?.themeId === THEME_PREVIEW_ID) {
    return;
  }
  const appearanceMode = readAppearanceModePreference(storedTheme);
  const followSystem = appearanceMode === "system";
  const systemDark = followSystem ? getSystemDark() : false;
  const { theme, themeHalves } = paintedThemeChoice(storedTheme);
  if (
    lastAppliedTheme?.theme === theme &&
    lastAppliedTheme.systemDark === systemDark &&
    lastAppliedTheme.followSystem === followSystem &&
    lastAppliedTheme.appearanceMode === appearanceMode &&
    themeHalvesSignature(lastAppliedTheme.themeHalves) === themeHalvesSignature(themeHalves)
  ) {
    syncDesktopTheme(theme, followSystem, appearanceMode, themeHalves);
    return;
  }

  const resolvedAppearance = resolveThemeAppearance(
    theme,
    systemDark,
    followSystem,
    appearanceMode,
    themeHalves,
  );
  // A crossfade replaces per-element transitions, so those are suppressed too.
  const suppress = suppressTransitions || animate;
  paintThemeChange(() => {
    if (suppress) {
      document.documentElement.classList.add("no-transitions");
    }
    applyThemePalette(resolveThemeHalf(theme, themeHalves, resolvedAppearance), resolvedAppearance);
    document.documentElement.classList.toggle("dark", resolvedAppearance === "dark");
    syncBrowserChromeTheme();
    if (suppress) {
      // Force a reflow so the no-transitions class takes effect before removal
      void document.documentElement.offsetHeight;
      requestAnimationFrame(() => {
        document.documentElement.classList.remove("no-transitions");
      });
    }
  }, animate);
  lastAppliedTheme = { theme, systemDark, followSystem, appearanceMode, themeHalves };
  syncDesktopTheme(theme, followSystem, appearanceMode, themeHalves);
}

async function syncDesktopThemePreference(
  bridge: DesktopThemeBridge,
  theme: Theme,
  followSystem?: boolean,
  appearanceMode?: ThemePreferenceMode,
  halves: ThemeHalves | null = readStoredThemeHalves(),
): Promise<void> {
  try {
    await bridge.setTheme(resolveDesktopTheme(theme, followSystem, appearanceMode, halves));
  } catch (cause) {
    throw new DesktopThemeSyncError({ theme, cause });
  }
}

function syncDesktopTheme(
  theme: Theme,
  followSystem?: boolean,
  appearanceMode?: ThemePreferenceMode,
  halves: ThemeHalves | null = readStoredThemeHalves(),
) {
  if (typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  const desktopTheme = resolveDesktopTheme(theme, followSystem, appearanceMode, halves);
  if (!bridge || typeof bridge.setTheme !== "function" || lastDesktopTheme === desktopTheme) {
    return;
  }

  lastDesktopTheme = desktopTheme;
  void syncDesktopThemePreference(bridge, theme, followSystem, appearanceMode, halves).catch(
    (cause: unknown) => {
      const error = isDesktopThemeSyncError(cause)
        ? cause
        : new DesktopThemeSyncError({ theme, cause });
      console.error(error.message, {
        theme: error.theme,
        ...safeErrorLogAttributes(error),
      });
      if (lastDesktopTheme === desktopTheme) {
        lastDesktopTheme = null;
      }
    },
  );
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  applyTheme(getStored());
}

function getSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT;
  // Cache localStorage reads until signalled; useTheme calls this every render.
  if (!snapshotStale && lastSnapshot) return lastSnapshot;
  snapshotStale = false;
  const theme = getStored();
  const appearanceMode = readAppearanceModePreference(theme);
  const followSystem = appearanceMode === "system";
  const systemDark = followSystem ? getSystemDark() : false;
  const painted = paintedThemeChoice(theme);
  const themeHalves = readVanillaUi() ? null : readStoredThemeHalves();
  const projectTheme = painted.projectTheme;
  const themeMode = readThemeMode();
  const rotation = readThemeRotation();
  const rotationToday = rotationDay(rotation, new Date());

  const resolvedTheme = resolveThemeAppearance(
    painted.theme,
    systemDark,
    followSystem,
    appearanceMode,
    painted.themeHalves,
  );
  const activeTheme = resolveThemeHalf(painted.theme, painted.themeHalves, resolvedTheme);
  if (
    lastSnapshot &&
    lastSnapshot.theme === theme &&
    lastSnapshot.projectTheme === projectTheme &&
    lastSnapshot.activeTheme === activeTheme &&
    lastSnapshot.resolvedTheme === resolvedTheme &&
    lastSnapshot.systemDark === systemDark &&
    lastSnapshot.followSystem === followSystem &&
    lastSnapshot.appearanceMode === appearanceMode &&
    themeHalvesSignature(lastSnapshot.themeHalves) === themeHalvesSignature(themeHalves) &&
    lastSnapshot.themeMode === themeMode &&
    serializeThemeRotation(lastSnapshot.rotation) === serializeThemeRotation(rotation) &&
    lastSnapshot.rotationToday.theme === rotationToday.theme &&
    lastSnapshot.rotationToday.next === rotationToday.next &&
    lastSnapshot.rotationToday.overridden === rotationToday.overridden
  ) {
    return lastSnapshot;
  }

  lastSnapshot = {
    theme,
    projectTheme,
    activeTheme,
    resolvedTheme,
    systemDark,
    followSystem,
    appearanceMode,
    themeHalves,
    themeMode,
    rotation,
    rotationToday,
  };
  return lastSnapshot;
}

function getServerSnapshot() {
  return DEFAULT_THEME_SNAPSHOT;
}

function handleSystemAppearanceChange() {
  const storedTheme = getStored();
  if (readAppearanceModePreference(storedTheme) === "system") {
    applyTheme(storedTheme, { animate: true });
  }
  emitChange();
}

function handleStorageChange(e: StorageEvent) {
  if (e.key === STORAGE_KEY) {
    themeStorageReadFailure = null;
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (e.key === THEME_FOLLOW_SYSTEM_STORAGE_KEY) {
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (
    e.key === VANILLA_UI_STORAGE_KEY ||
    e.key === THEME_MODE_STORAGE_KEY ||
    e.key === THEME_ROTATION_STORAGE_KEY ||
    e.key === THEME_APPEARANCE_MODE_STORAGE_KEY ||
    e.key === THEME_HALVES_STORAGE_KEY
  ) {
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  } else if (e.key === CUSTOM_THEMES_STORAGE_KEY || e.key === null) {
    if (e.key === null) themeStorageReadFailure = null;
    invalidateCustomThemes();
    lastAppliedTheme = null;
    applyTheme(getStored(), { suppressTransitions: true });
    emitChange();
  }
}

let removeWindowListeners: (() => void) | null = null;

/** Repaints when the local day turns over, and when a sleeping machine wakes into a new day. */
function startRotationClock(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paintedDay = new Date().toDateString();
  const schedule = () => {
    timer = setTimeout(rollOver, msUntilNextLocalMidnight(new Date()) + 1_000);
  };
  const rollOver = () => {
    paintedDay = new Date().toDateString();
    if (readThemeMode() === "rotation") {
      applyTheme(getStored(), { animate: true });
      emitChange();
    }
    schedule();
  };
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (new Date().toDateString() === paintedDay) return;
    if (timer !== null) clearTimeout(timer);
    rollOver();
  };
  schedule();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    if (timer !== null) clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  if (!removeWindowListeners) {
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
    mq?.addEventListener("change", handleSystemAppearanceChange);
    window.addEventListener("storage", handleStorageChange);
    const stopRotationClock = startRotationClock();
    removeWindowListeners = () => {
      mq?.removeEventListener("change", handleSystemAppearanceChange);
      window.removeEventListener("storage", handleStorageChange);
      stopRotationClock();
    };
  }

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    if (listeners.length === 0) {
      removeWindowListeners?.();
      removeWindowListeners = null;
    }
  };
}

/** For shortcuts and other handlers outside React that read the theme at event time. */
export function getThemeSnapshot(): ThemeSnapshot {
  return getSnapshot();
}

/** For code outside React (worker pools) that follows the rendered appearance. */
export function subscribeRenderedAppearance(listener: () => void): () => void {
  const unsubscribeTheme = subscribe(listener);
  const unsubscribePreview = subscribeToThemePreview(listener);
  return () => {
    unsubscribeTheme();
    unsubscribePreview();
  };
}

export function getRenderedAppearance(): ThemeAppearance {
  return getThemePreviewAppearance() ?? getSnapshot().resolvedTheme;
}

export function useRenderedAppearance() {
  const { resolvedTheme } = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const previewAppearance = useSyncExternalStore(
    subscribeToThemePreview,
    getThemePreviewAppearance,
    () => null,
  );
  return previewAppearance ?? resolvedTheme;
}

/** In a daily rotation a picked theme is today's theme; the schedule resumes tomorrow. */
export function setTheme(next: Theme): boolean {
  if (typeof window === "undefined") return false;
  if (readThemeMode() === "rotation") {
    return setRotationOverride(
      next === "system" || next === "light" || next === "dark" ? STANDARD_ROTATION_THEME : next,
    );
  }
  return setOwnTheme(next);
}

/** The device's own theme, whatever the theme mode paints today. */
function setOwnTheme(next: Theme): boolean {
  if (typeof window === "undefined") return false;
  try {
    // Save the current mode first; inferring it from the new theme can switch dark to light.
    pipe(getStored(), readAppearanceModePreference, writeAppearanceModePreference);
    // A whole theme replaces the mix; retain it to restore on a failed preference write.
    const previousHalvesRaw = window.localStorage.getItem(THEME_HALVES_STORAGE_KEY);
    window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    try {
      writeThemePreference(next);
    } catch (cause) {
      if (previousHalvesRaw !== null) {
        try {
          window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, previousHalvesRaw);
        } catch {}
      }
      throw cause;
    }
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "write",
          storageKey: STORAGE_KEY,
          theme: next,
          cause,
        });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      theme: next,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(next, { animate: true });
  emitChange();
  return true;
}

export function setAppearanceMode(nextAppearanceMode: ThemePreferenceMode): boolean {
  if (typeof window === "undefined") return false;
  try {
    writeAppearanceModePreference(nextAppearanceMode);
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "write",
          storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
          cause,
        });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  themeStorageReadFailure = null;
  applyTheme(getStored(), { animate: true });
  emitChange();
  return true;
}

function setThemeHalf(appearance: ThemeAppearance, themeId: string | null): boolean {
  if (typeof window === "undefined") return false;
  try {
    const current = readStoredThemeHalvesRaw();
    const next: { light?: string; dark?: string } = { ...current };
    if (themeId === null) delete next[appearance];
    else next[appearance] = themeId;
    if (next.light === undefined && next.dark === undefined) {
      window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch (cause) {
    const error = new ThemeStorageError({
      operation: "write",
      storageKey: THEME_HALVES_STORAGE_KEY,
      cause,
    });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(getStored(), { animate: true });
  emitChange();
  return true;
}

function clearThemeHalves(): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
  } catch (cause) {
    const error = new ThemeStorageError({
      operation: "write",
      storageKey: THEME_HALVES_STORAGE_KEY,
      cause,
    });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme(getStored(), { animate: true });
  emitChange();
  return true;
}

function writeThemeKey(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (cause) {
    const error = new ThemeStorageError({ operation: "write", storageKey: key, cause });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
}

function setThemeMode(next: ThemeMode): boolean {
  if (typeof window === "undefined") return false;
  if (!writeThemeKey(THEME_MODE_STORAGE_KEY, next)) return false;
  lastAppliedTheme = null;
  applyTheme(getStored(), { animate: true });
  emitChange();
  return true;
}

function writeRotation(rotation: ThemeRotation): boolean {
  if (typeof window === "undefined") return false;
  if (!writeThemeKey(THEME_ROTATION_STORAGE_KEY, serializeThemeRotation(rotation))) return false;
  applyTheme(getStored(), { animate: true });
  emitChange();
  return true;
}

/** Pins a theme for the rest of today, or with null hands the day back to the schedule. */
function setRotationOverride(themeId: string | null): boolean {
  return writeRotation(withOverride(readThemeRotation(), themeId, new Date()));
}

/**
 * Edits the favourites without moving today's theme: reordering or adding shifts which
 * favourite the calendar lands on, so an unpinned day is pinned to what it was showing.
 */
function editRotationFavourites(edit: (rotation: ThemeRotation) => ThemeRotation): boolean {
  const now = new Date();
  const before = readThemeRotation();
  const todayBefore = rotationDay(before, now);
  let after = edit(before);
  if (
    todayBefore.theme !== null &&
    !todayBefore.overridden &&
    rotationDay(after, now).scheduled !== todayBefore.theme
  ) {
    after = withOverride(after, todayBefore.theme, now);
  }
  return writeRotation(after);
}

/**
 * Forgets themes that were deleted, so the rotation never schedules a theme it cannot
 * paint. Today keeps what it showed unless that was a deleted theme.
 */
export function forgetRotationThemes(themeIds: ReadonlyArray<string>): boolean {
  const before = readThemeRotation();
  const after = withoutThemes(before, themeIds);
  if (after === before) return true;
  const now = new Date();
  const todayBefore = rotationDay(before, now);
  const keepsToday =
    todayBefore.theme !== null &&
    !themeIds.includes(todayBefore.theme) &&
    !todayBefore.overridden &&
    rotationDay(after, now).scheduled !== todayBefore.theme;
  return writeRotation(keepsToday ? withOverride(after, todayBefore.theme, now) : after);
}

function setRotationFavourite(themeId: string, favourite: boolean): boolean {
  return editRotationFavourites((rotation) => withFavourite(rotation, themeId, favourite));
}

function moveRotationFavourite(themeId: string, direction: -1 | 1): boolean {
  return editRotationFavourites((rotation) => withFavouriteMoved(rotation, themeId, direction));
}

export function refreshTheme({ preservePreview = false } = {}): void {
  if (typeof window === "undefined") return;
  lastAppliedTheme = null;
  applyTheme(getStored(), { suppressTransitions: true, preservePreview });
  emitChange();
}

/** Moves today's theme to the next favourite, in the order the rotation lists them. */
function cycleRotationTheme(): boolean {
  const rotation = readThemeRotation();
  const { favourites } = rotation;
  if (favourites.length < 2) return false;
  const today = rotationDay(rotation, new Date()).theme;
  const index = today === null ? -1 : favourites.indexOf(today);
  return setRotationOverride(favourites[(index + 1) % favourites.length]!);
}

/** The favourite a cycle would show next, or null when there is no rotation to cycle. */
export function useNextRotationTheme(): { next: string | null; cycle: () => boolean } {
  const mode = useThemeMode();
  const rotation = useSyncExternalStore(
    subscribe,
    () => getSnapshot().rotation,
    () => EMPTY_THEME_ROTATION,
  );
  const today = useSyncExternalStore(
    subscribe,
    () => getSnapshot().rotationToday.theme,
    () => null,
  );
  const { favourites } = rotation;
  if (mode !== "rotation" || favourites.length < 2)
    return { next: null, cycle: cycleRotationTheme };
  const index = today === null ? -1 : favourites.indexOf(today);
  return { next: favourites[(index + 1) % favourites.length]!, cycle: cycleRotationTheme };
}

/** The theme mode alone, for components rendered many times over. */
export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().themeMode,
    () => DEFAULT_THEME_MODE,
  );
}

/** The painted appearance alone, for components rendered many times over. */
export function useResolvedAppearance(): ThemeAppearance {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().resolvedTheme,
    () => getServerSnapshot().resolvedTheme,
  );
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const { theme, resolvedTheme } = snapshot;

  const setFollowSystem = (nextFollowSystem: boolean): boolean => {
    const currentMode = readAppearanceModePreference(theme);
    const nextMode = nextFollowSystem
      ? "system"
      : currentMode === "system"
        ? (getThemePreferenceMode(theme) ?? "light")
        : currentMode;
    return setAppearanceMode(nextMode);
  };

  return {
    theme,
    setTheme,
    setOwnTheme,
    setAppearanceMode,
    setFollowSystem,
    setThemeHalf,
    clearThemeHalves,
    setThemeMode,
    setRotationOverride,
    setRotationFavourite,
    moveRotationFavourite,
    refreshTheme,
    followSystem: snapshot.followSystem,
    appearanceMode: snapshot.appearanceMode,
    resolvedTheme,
    themeHalves: snapshot.themeHalves,
    projectTheme: snapshot.projectTheme,
    activeTheme: snapshot.activeTheme,
    themeMode: snapshot.themeMode,
    rotation: snapshot.rotation,
    rotationToday: snapshot.rotationToday,
  } as const;
}
