import { describe, expect, it, vi } from "vite-plus/test";
import type Electron from "electron";

import {
  buildClickInteractionEvent,
  cleanMacAxRole,
  formatNativeElement,
  InteractionSession,
  normalizeInteractionPoint,
} from "./ScreenRecordingInteractions.ts";
import type { MacNativeClickEvent, MacScreenPicker } from "./ComposerDisplayMedia.ts";

describe("ScreenRecordingInteractions normalization", () => {
  const displaySource = {
    kind: "screen" as const,
    name: null,
    displayId: 1,
    bounds: { x: 0, y: 0, width: 1800, height: 1200 },
  };
  const notchPill = { x: 600, y: 0, width: 590, height: 38 };

  it("normalises clicks inside a recorded display and excludes clicks outside it", () => {
    expect(
      normalizeInteractionPoint({
        point: { x: 900, y: 600 },
        source: displaySource,
        excludedRect: notchPill,
      }),
    ).toEqual({ include: true, boundsKnown: true, x: 0.5, y: 0.5 });

    // Second monitor click outside display bounds is excluded.
    expect(
      normalizeInteractionPoint({
        point: { x: 2100, y: 400 },
        source: displaySource,
        excludedRect: notchPill,
      }),
    ).toEqual({ include: false, boundsKnown: true });
  });

  it("excludes clicks landing on the notch pill", () => {
    expect(
      normalizeInteractionPoint({
        point: { x: 750, y: 18 },
        source: displaySource,
        excludedRect: notchPill,
      }),
    ).toEqual({ include: false, boundsKnown: true });
  });

  it("uses live window bounds when a recorded window moves and falls back when bounds vanish", () => {
    const windowSource = {
      kind: "window" as const,
      name: "Safari",
      windowId: 42,
      bounds: { x: 100, y: 100, width: 800, height: 600 },
    };
    const movedBounds = { x: 500, y: 200, width: 800, height: 600 };

    expect(
      normalizeInteractionPoint({
        point: { x: 900, y: 500 },
        source: windowSource,
        liveWindowBounds: movedBounds,
      }),
    ).toEqual({ include: true, boundsKnown: true, x: 0.5, y: 0.5 });

    // Point at the old position is now outside the moved window.
    expect(
      normalizeInteractionPoint({
        point: { x: 200, y: 200 },
        source: windowSource,
        liveWindowBounds: movedBounds,
      }),
    ).toEqual({ include: false, boundsKnown: true });

    // Window without bounds degrades gracefully instead of dropping clicks.
    expect(
      normalizeInteractionPoint({
        point: { x: 200, y: 200 },
        source: { kind: "window", name: "Safari" },
        liveWindowBounds: null,
      }),
    ).toEqual({ include: true, boundsKnown: false });
  });

  it("filters app-scoped clicks by PID and normalises against the clicked window when known", () => {
    const appSource = { kind: "app" as const, name: "Safari", appPid: 777 };

    // Another app's window is excluded.
    expect(
      normalizeInteractionPoint({
        point: { x: 400, y: 300 },
        source: appSource,
        clickedWindow: { pid: 999, bounds: { x: 0, y: 0, width: 1000, height: 800 } },
      }),
    ).toEqual({ include: false, boundsKnown: true });

    // Matching app window normalises inside its bounds.
    expect(
      normalizeInteractionPoint({
        point: { x: 300, y: 400 },
        source: appSource,
        clickedWindow: { pid: 777, bounds: { x: 100, y: 200, width: 400, height: 400 } },
      }),
    ).toEqual({ include: true, boundsKnown: true, x: 0.5, y: 0.5 });

    // Matching app without window bounds keeps the click without coordinates.
    expect(
      normalizeInteractionPoint({
        point: { x: 300, y: 400 },
        source: appSource,
        clickedWindow: null,
      }),
    ).toEqual({ include: true, boundsKnown: false });
  });

  it("cleans macOS AX roles and formats element metadata without carrying values", () => {
    expect(cleanMacAxRole("AXButton")).toBe("button");
    expect(cleanMacAxRole("AXSecureTextField")).toBe("password field");
    expect(cleanMacAxRole("AXMenuItem")).toBe("menu item");
    expect(cleanMacAxRole("AXCustomWidget")).toBe("custom widget");

    expect(
      formatNativeElement({ role: "AXButton", label: "  Save changes  ", app: "Safari" }),
    ).toEqual({ role: "button", label: "Save changes", app: "Safari" });

    const click = buildClickInteractionEvent({
      raw: {
        capturedAtMs: 12_345,
        screenX: 900,
        screenY: 600,
        button: "left",
        element: { role: "AXButton", label: "Save", app: "Safari" },
      },
      source: displaySource,
      excludedRect: notchPill,
    });
    expect(click).toEqual({
      kind: "click",
      capturedAtMs: 12_345,
      button: "left",
      x: 0.5,
      y: 0.5,
      element: { role: "button", label: "Save", app: "Safari" },
    });
  });
});

describe("InteractionSession lifecycle and captureMark", () => {
  const displaySource = {
    kind: "screen" as const,
    name: null,
    displayId: 1,
    bounds: { x: 0, y: 0, width: 1000, height: 800 },
  };
  const notchPill = { x: 400, y: 0, width: 200, height: 38 };

  const makeOwner = () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const listeners = new Map<string, Set<() => void>>();
    const owner = {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
      once: (event: string, fn: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      removeListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn);
      },
    } as unknown as Electron.WebContents;
    return {
      owner,
      sent,
      emit: (event: string) => {
        for (const fn of listeners.get(event) ?? []) fn();
      },
    };
  };

  it("samples cursor coords inside the surface, omits coords on the notch pill, and flushes clicks on pause/stop", async () => {
    const callbacks: Array<() => void> = [];
    const register = vi.fn((_acc: string, cb: () => void) => {
      callbacks.push(cb);
      return true;
    });
    const unregister = vi.fn();
    let queuedClicks: MacNativeClickEvent[] = [
      {
        capturedAtMs: 1000,
        screenX: 500,
        screenY: 400,
        button: "left",
        element: { role: "AXButton", label: "Run", app: "T3 Code" },
      },
    ];
    let cursorPoint = { x: 250, y: 200 };
    const picker: MacScreenPicker = {
      prepare: vi.fn(),
      selection: vi.fn(() => null),
      accessibilityTrusted: () => true,
      startClicks: vi.fn(() => true),
      stopClicks: vi.fn(),
      drainClicks: vi.fn(() => {
        const out = queuedClicks;
        queuedClicks = [];
        return out;
      }),
      cursorSample: vi.fn(() => ({
        capturedAtMs: 2000,
        screenX: cursorPoint.x,
        screenY: cursorPoint.y,
        accessibilityTrusted: true,
        element: { role: "AXLink", label: "Docs", app: "Safari" },
      })),
      windowBounds: vi.fn(() => null),
    };

    const session = new InteractionSession({
      platform: "darwin",
      loadPicker: async () => picker,
      getExcludedRect: () => notchPill,
      shortcut: { register, unregister },
    });
    const { owner, sent } = makeOwner();

    const status = await session.set(owner, { paused: false, source: displaySource });
    expect(status).toEqual({
      clicksAvailable: true,
      accessibilityAvailable: true,
      shortcutRegistered: true,
      boundsAvailable: true,
    });
    expect(register).toHaveBeenCalledTimes(1);

    // captureMark inside recorded display returns normalised coords and cleaned element metadata.
    const markInside = await session.captureMark(owner);
    expect(markInside).toEqual({
      capturedAtMs: 2000,
      x: 0.25,
      y: 0.25,
      element: { role: "link", label: "Docs", app: "Safari" },
      boundsAvailable: true,
    });

    // captureMark while pointer rests on the notch pill keeps timestamp without coords.
    cursorPoint = { x: 450, y: 12 };
    const markOnPill = await session.captureMark(owner);
    expect(markOnPill).toEqual({ capturedAtMs: 2000, boundsAvailable: true });

    // Global shortcut emits a mark event while active.
    cursorPoint = { x: 500, y: 400 };
    callbacks[0]?.();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({ kind: "mark", x: 0.5, y: 0.5 });

    // Pausing flushes buffered clicks and suppresses shortcut marks while paused.
    await session.set(owner, { paused: true, source: displaySource });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload).toMatchObject({ kind: "click", capturedAtMs: 1000, x: 0.5, y: 0.5 });
    callbacks[0]?.();
    expect(sent).toHaveLength(2);

    // Stopping clears the session and unregisters the global shortcut.
    await session.set(owner, null);
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it("degrades captureMark gracefully when the native picker is unavailable", async () => {
    const session = new InteractionSession({
      platform: "darwin",
      loadPicker: async () => null,
      getExcludedRect: () => null,
      shortcut: { register: () => false, unregister: () => undefined },
    });
    const { owner } = makeOwner();
    const mark = await session.captureMark(owner);
    expect(mark.boundsAvailable).toBe(false);
    expect(typeof mark.capturedAtMs).toBe("number");
    expect(mark.x).toBeUndefined();
    expect(mark.y).toBeUndefined();
  });
});
