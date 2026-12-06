// @effect-diagnostics globalTimers:off globalDate:off -- Native click draining runs on a short interval outside Effect fibers while recording.
import type {
  DesktopScreenRecordingCaptureState,
  DesktopScreenRecordingCaptureStatus,
  DesktopScreenRecordingInteractionEvent,
  DesktopScreenRecordingMarkSample,
  DesktopScreenRecordingSource,
  ScreenRecordingBounds,
  ScreenRecordingElement,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { SCREEN_RECORDING_INTERACTION_CHANNEL } from "../ipc/channels.ts";
import {
  macScreenPickerFor,
  macScreenPickerLibraryPath,
  type MacNativeClickEvent,
  type MacScreenPicker,
} from "./ComposerDisplayMedia.ts";
import * as ScreenRecordingIndicator from "./ScreenRecordingIndicator.ts";

const SCREEN_RECORDING_MARK_ACCELERATOR = "Control+Alt+M";
const CLICK_DRAIN_INTERVAL_MS = 150;
const OWNER_GONE_EVENTS = ["destroyed", "did-navigate", "render-process-gone"] as const;

const AX_ROLE_MAP: Readonly<Record<string, string>> = {
  AXButton: "button",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXTextField: "text field",
  AXTextArea: "text area",
  AXSecureTextField: "password field",
  AXComboBox: "combo box",
  AXPopUpButton: "popup button",
  AXMenuButton: "menu button",
  AXMenuItem: "menu item",
  AXLink: "link",
  AXStaticText: "text",
  AXHeading: "heading",
  AXTab: "tab",
  AXTabGroup: "tab group",
  AXList: "list",
  AXRow: "row",
  AXCell: "cell",
  AXGroup: "group",
  AXToolbar: "toolbar",
  AXWindow: "window",
  AXSheet: "sheet",
  AXDialog: "dialog",
  AXSlider: "slider",
  AXDisclosureTriangle: "disclosure",
  AXImage: "image",
  AXWebArea: "web area",
  AXScrollArea: "scroll area",
};

export function cleanMacAxRole(rawRole: string): string {
  const trimmed = rawRole.trim();
  if (trimmed === "") return "element";
  const mapped = AX_ROLE_MAP[trimmed];
  if (mapped !== undefined) return mapped;
  const stripped = trimmed.startsWith("AX") ? trimmed.slice(2) : trimmed;
  return (
    stripped
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .trim()
      .toLowerCase()
      .slice(0, 100) || "element"
  );
}

export function formatNativeElement(
  element: { readonly role: string; readonly label?: string; readonly app?: string } | undefined,
): ScreenRecordingElement | undefined {
  if (!element) return undefined;
  const role = cleanMacAxRole(element.role);
  const label = element.label?.trim().slice(0, 200);
  const app = element.app?.trim().slice(0, 120);
  return {
    role,
    ...(label ? { label } : {}),
    ...(app ? { app } : {}),
  };
}

function pointInBounds(
  point: { readonly x: number; readonly y: number },
  bounds: ScreenRecordingBounds,
) {
  return (
    point.x >= bounds.x &&
    point.x <= bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y <= bounds.y + bounds.height
  );
}

function roundCoord(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
}

export type NormalizedInteractionPoint =
  | { readonly include: false; readonly boundsKnown: boolean }
  | {
      readonly include: true;
      readonly boundsKnown: true;
      readonly x: number;
      readonly y: number;
    }
  | { readonly include: true; readonly boundsKnown: false };

/**
 * Resolves a global screen-space pointer coordinate against the recorded surface.
 * Excludes clicks landing on the notch pill or outside the recorded display/window,
 * and falls back gracefully when live bounds cannot be determined.
 */
export function normalizeInteractionPoint(input: {
  readonly point: { readonly x: number; readonly y: number };
  readonly source: DesktopScreenRecordingSource | null;
  readonly liveWindowBounds?: ScreenRecordingBounds | null | undefined;
  readonly clickedWindow?:
    | { readonly pid: number; readonly bounds: ScreenRecordingBounds }
    | null
    | undefined;
  readonly excludedRect?: ScreenRecordingBounds | null | undefined;
}): NormalizedInteractionPoint {
  const { point, source, liveWindowBounds, clickedWindow, excludedRect } = input;
  if (excludedRect && pointInBounds(point, excludedRect)) {
    return { include: false, boundsKnown: true };
  }
  if (!source) {
    return { include: true, boundsKnown: false };
  }
  if (source.kind === "screen") {
    const bounds = source.bounds;
    if (!bounds) return { include: true, boundsKnown: false };
    if (!pointInBounds(point, bounds)) return { include: false, boundsKnown: true };
    return {
      include: true,
      boundsKnown: true,
      x: roundCoord((point.x - bounds.x) / bounds.width),
      y: roundCoord((point.y - bounds.y) / bounds.height),
    };
  }
  if (source.kind === "window") {
    const bounds = liveWindowBounds ?? source.bounds;
    if (!bounds) return { include: true, boundsKnown: false };
    if (!pointInBounds(point, bounds)) return { include: false, boundsKnown: true };
    return {
      include: true,
      boundsKnown: true,
      x: roundCoord((point.x - bounds.x) / bounds.width),
      y: roundCoord((point.y - bounds.y) / bounds.height),
    };
  }
  // App-scoped recording: exclude clicks on windows owned by other apps when PID is known.
  if (source.appPid !== undefined && clickedWindow && clickedWindow.pid !== source.appPid) {
    return { include: false, boundsKnown: true };
  }
  if (clickedWindow && pointInBounds(point, clickedWindow.bounds)) {
    const { bounds } = clickedWindow;
    return {
      include: true,
      boundsKnown: true,
      x: roundCoord((point.x - bounds.x) / bounds.width),
      y: roundCoord((point.y - bounds.y) / bounds.height),
    };
  }
  return { include: true, boundsKnown: false };
}

export function buildClickInteractionEvent(input: {
  readonly raw: MacNativeClickEvent;
  readonly source: DesktopScreenRecordingSource | null;
  readonly liveWindowBounds?: ScreenRecordingBounds | null;
  readonly excludedRect?: ScreenRecordingBounds | null;
}): DesktopScreenRecordingInteractionEvent | null {
  const normalized = normalizeInteractionPoint({
    point: { x: input.raw.screenX, y: input.raw.screenY },
    source: input.source,
    liveWindowBounds: input.liveWindowBounds,
    clickedWindow: input.raw.clickedWindow ?? null,
    excludedRect: input.excludedRect,
  });
  if (!normalized.include) return null;
  const element = formatNativeElement(input.raw.element);
  return {
    kind: "click",
    capturedAtMs: input.raw.capturedAtMs,
    button: input.raw.button,
    ...(normalized.boundsKnown
      ? { x: normalized.x, y: normalized.y }
      : { boundsUnavailable: true }),
    ...(element ? { element } : {}),
  };
}

export interface ShortcutRegistrar {
  readonly register: (accelerator: string, callback: () => void) => boolean;
  readonly unregister: (accelerator: string) => void;
}

export class InteractionSession {
  private owner: Electron.WebContents | undefined;
  private state: DesktopScreenRecordingCaptureState | null = null;
  private picker: MacScreenPicker | null = null;
  private clicksRunning = false;
  private shortcutRegistered = false;
  private drainTimer: ReturnType<typeof setInterval> | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly loadPicker: () => Promise<MacScreenPicker | null>;
  private readonly getExcludedRect: () => ScreenRecordingBounds | null;
  private readonly shortcut: ShortcutRegistrar;
  private readonly onOwnerGone = () => this.stop();

  constructor(input: {
    readonly platform: NodeJS.Platform;
    readonly loadPicker: () => Promise<MacScreenPicker | null>;
    readonly getExcludedRect: () => ScreenRecordingBounds | null;
    readonly shortcut?: ShortcutRegistrar;
  }) {
    this.platform = input.platform;
    this.loadPicker = input.loadPicker;
    this.getExcludedRect = input.getExcludedRect;
    this.shortcut = input.shortcut ?? Electron.globalShortcut;
  }

  private resolveLiveWindowBounds(
    source: DesktopScreenRecordingSource | null,
  ): ScreenRecordingBounds | null {
    if (source?.kind !== "window" || source.windowId === undefined || !this.picker) return null;
    return this.picker.windowBounds(source.windowId);
  }

  private drainClicks(): void {
    const owner = this.owner;
    const state = this.state;
    const picker = this.picker;
    if (!owner || owner.isDestroyed() || !state || !picker) return;
    const rawClicks = picker.drainClicks();
    if (rawClicks.length === 0) return;
    const liveWindowBounds = this.resolveLiveWindowBounds(state.source);
    const excludedRect = this.getExcludedRect();
    for (const raw of rawClicks) {
      const event = buildClickInteractionEvent({
        raw,
        source: state.source,
        liveWindowBounds,
        excludedRect,
      });
      if (event) owner.send(SCREEN_RECORDING_INTERACTION_CHANNEL, event);
    }
  }

  private stopClicks(flush: boolean): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
    }
    if (this.clicksRunning && this.picker) {
      this.picker.stopClicks();
      this.clicksRunning = false;
      if (flush) this.drainClicks();
      else this.picker.drainClicks();
    }
  }

  private registerShortcut(): boolean {
    if (this.shortcutRegistered) return true;
    try {
      const registered = this.shortcut.register(SCREEN_RECORDING_MARK_ACCELERATOR, () =>
        this.handleShortcutMark(),
      );
      this.shortcutRegistered = registered;
      return registered;
    } catch {
      this.shortcutRegistered = false;
      return false;
    }
  }

  private unregisterShortcut(): void {
    if (!this.shortcutRegistered) return;
    this.shortcutRegistered = false;
    try {
      this.shortcut.unregister(SCREEN_RECORDING_MARK_ACCELERATOR);
    } catch {}
  }

  private sampleCursor(
    source: DesktopScreenRecordingSource | null,
  ): DesktopScreenRecordingMarkSample {
    const now = Date.now();
    if (this.platform !== "darwin" || !this.picker) {
      return { capturedAtMs: now, boundsAvailable: false };
    }
    const sample = this.picker.cursorSample();
    if (!sample) return { capturedAtMs: now, boundsAvailable: false };
    const normalized = normalizeInteractionPoint({
      point: { x: sample.screenX, y: sample.screenY },
      source,
      liveWindowBounds: this.resolveLiveWindowBounds(source),
      clickedWindow: sample.clickedWindow ?? null,
      excludedRect: this.getExcludedRect(),
    });
    if (!normalized.include) {
      // Pressing Mark while the pointer is on the notch pill or outside the surface still records
      // the timestamp without attaching misleading coordinates from outside the video.
      return { capturedAtMs: sample.capturedAtMs, boundsAvailable: normalized.boundsKnown };
    }
    const element = formatNativeElement(sample.element);
    return {
      capturedAtMs: sample.capturedAtMs,
      ...(normalized.boundsKnown ? { x: normalized.x, y: normalized.y } : {}),
      ...(element ? { element } : {}),
      boundsAvailable: normalized.boundsKnown,
    };
  }

  private handleShortcutMark(): void {
    const owner = this.owner;
    const state = this.state;
    if (!owner || owner.isDestroyed() || !state || state.paused) return;
    const sample = this.sampleCursor(state.source);
    const event: DesktopScreenRecordingInteractionEvent = {
      kind: "mark",
      capturedAtMs: sample.capturedAtMs,
      ...(sample.x !== undefined && sample.y !== undefined ? { x: sample.x, y: sample.y } : {}),
      ...(sample.element ? { element: sample.element } : {}),
      ...(!sample.boundsAvailable ? { boundsUnavailable: true } : {}),
    };
    owner.send(SCREEN_RECORDING_INTERACTION_CHANNEL, event);
  }

  async set(
    owner: Electron.WebContents,
    state: DesktopScreenRecordingCaptureState | null,
  ): Promise<DesktopScreenRecordingCaptureStatus> {
    if (!state) {
      if (owner === this.owner) this.stop();
      return {
        clicksAvailable: false,
        accessibilityAvailable: false,
        shortcutRegistered: false,
        boundsAvailable: false,
      };
    }
    if (this.owner && this.owner !== owner) {
      this.stop();
    }
    if (this.owner !== owner) {
      this.owner = owner;
      for (const event of OWNER_GONE_EVENTS) owner.once(event as "destroyed", this.onOwnerGone);
    }
    this.state = state;
    const shortcutRegistered = this.registerShortcut();
    let clicksAvailable = false;
    let accessibilityAvailable = false;
    const boundsAvailable =
      state.source?.bounds !== undefined ||
      state.source?.kind === "app" ||
      state.source?.windowId !== undefined;

    if (this.platform === "darwin") {
      if (!this.picker) this.picker = await this.loadPicker();
      if (this.picker) {
        accessibilityAvailable = this.picker.accessibilityTrusted();
        if (state.paused) {
          this.stopClicks(true);
          clicksAvailable = true;
        } else {
          clicksAvailable = this.clicksRunning || this.picker.startClicks();
          this.clicksRunning = clicksAvailable;
          if (clicksAvailable && !this.drainTimer) {
            this.drainTimer = setInterval(() => this.drainClicks(), CLICK_DRAIN_INTERVAL_MS);
          }
        }
      }
    }
    return {
      clicksAvailable,
      accessibilityAvailable,
      shortcutRegistered,
      boundsAvailable,
    };
  }

  async captureMark(owner: Electron.WebContents): Promise<DesktopScreenRecordingMarkSample> {
    if (this.platform === "darwin" && !this.picker) {
      this.picker = await this.loadPicker();
    }
    const source = this.owner === owner ? (this.state?.source ?? null) : null;
    return this.sampleCursor(source);
  }

  stop(): void {
    this.stopClicks(true);
    this.unregisterShortcut();
    for (const event of OWNER_GONE_EVENTS) {
      this.owner?.removeListener(event as "destroyed", this.onOwnerGone);
    }
    this.owner = undefined;
    this.state = null;
  }

  dispose(): void {
    this.stop();
  }
}

export class ScreenRecordingInteractions extends Context.Service<
  ScreenRecordingInteractions,
  {
    readonly set: (
      ownerWebContentsId: number,
      state: DesktopScreenRecordingCaptureState | null,
    ) => Effect.Effect<DesktopScreenRecordingCaptureStatus>;
    readonly captureMark: (
      ownerWebContentsId: number,
    ) => Effect.Effect<DesktopScreenRecordingMarkSample>;
  }
>()("@t3tools/desktop/preview/ScreenRecordingInteractions") {}

const EMPTY_STATUS: DesktopScreenRecordingCaptureStatus = {
  clicksAvailable: false,
  accessibilityAvailable: false,
  shortcutRegistered: false,
  boundsAvailable: false,
};

export const layer = Layer.effect(
  ScreenRecordingInteractions,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const indicator = yield* ScreenRecordingIndicator.ScreenRecordingIndicator;
    const libraryPath = macScreenPickerLibraryPath(environment);
    const session = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new InteractionSession({
            platform: environment.platform,
            loadPicker: () => macScreenPickerFor(libraryPath).catch(() => null),
            getExcludedRect: () => indicator.getBounds(),
          }),
      ),
      (instance) => Effect.sync(() => instance.dispose()),
    );
    return ScreenRecordingInteractions.of({
      set: Effect.fn("ScreenRecordingInteractions.set")(function* (ownerWebContentsId, state) {
        const owner = Electron.webContents.fromId(ownerWebContentsId);
        if (!owner || owner.isDestroyed()) return EMPTY_STATUS;
        return yield* Effect.promise(() => session.set(owner, state)).pipe(
          Effect.catchCause(() => Effect.succeed(EMPTY_STATUS)),
        );
      }),
      captureMark: Effect.fn("ScreenRecordingInteractions.captureMark")(
        function* (ownerWebContentsId) {
          const now = yield* Clock.currentTimeMillis;
          const owner = Electron.webContents.fromId(ownerWebContentsId);
          if (!owner || owner.isDestroyed()) {
            return { capturedAtMs: now, boundsAvailable: false };
          }
          return yield* Effect.promise(() => session.captureMark(owner)).pipe(
            Effect.catchCause(() => Effect.succeed({ capturedAtMs: now, boundsAvailable: false })),
          );
        },
      ),
    });
  }),
);
