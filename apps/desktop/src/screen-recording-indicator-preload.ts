// @effect-diagnostics globalDate:off globalTimers:off -- The sandboxed pill ticks its own clock against the renderer's epoch timestamps.
import { ipcRenderer } from "electron";

import {
  SCREEN_RECORDING_INDICATOR_PILL_CHANNEL,
  SCREEN_RECORDING_INDICATOR_STATE_CHANNEL,
} from "./ipc/channels.ts";

interface IndicatorState {
  readonly elapsedMs: number;
  readonly resumedAt: number | null;
  readonly limitMs: number;
  readonly source: string | null;
  readonly canChangeSource: boolean;
  readonly markCount?: number;
}

const formatClock = (ms: number) => {
  const seconds = Math.floor(Math.max(0, ms) / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

window.addEventListener("DOMContentLoaded", () => {
  const clock = document.getElementById("clock");
  const changeSource = document.getElementById("change-source");
  const source = document.getElementById("source");
  const markButton = document.getElementById("mark") as HTMLButtonElement | null;
  const markCountLabel = document.getElementById("mark-count");
  let state: IndicatorState | null = null;
  let lastMarkCount = 0;
  let ticker: number | undefined;
  let flashTimer: number | undefined;
  const render = () => {
    if (!state || !clock) return;
    const running = state.resumedAt === null ? 0 : Date.now() - state.resumedAt;
    clock.textContent = formatClock(Math.min(state.elapsedMs + running, state.limitMs));
  };
  ipcRenderer.on(SCREEN_RECORDING_INDICATOR_STATE_CHANNEL, (_event, next: IndicatorState) => {
    state = next;
    const paused = next.resumedAt === null;
    document.body.toggleAttribute("data-paused", paused);
    if (changeSource) {
      changeSource.hidden = !next.canChangeSource;
      changeSource.setAttribute(
        "aria-label",
        next.source ? `Recording ${next.source}. Change what's recorded` : "Change what's recorded",
      );
    }
    if (source) source.textContent = next.source ?? "";
    const markCount = next.markCount ?? 0;
    if (markButton) {
      markButton.disabled = paused;
      markButton.classList.toggle("has-marks", markCount > 0);
      if (markCount > lastMarkCount) {
        markButton.classList.add("flash");
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => markButton.classList.remove("flash"), 380);
      }
    }
    if (markCountLabel) markCountLabel.textContent = markCount > 0 ? String(markCount) : "";
    lastMarkCount = markCount;
    window.clearInterval(ticker);
    // Ticks only while recording; a paused clock does not repaint.
    if (!paused) ticker = window.setInterval(render, 1_000);
    render();
  });
  for (const action of ["mark", "pause", "resume", "stop", "discard", "change-source"] as const) {
    document
      .getElementById(action)
      ?.addEventListener("click", () =>
        ipcRenderer.send(SCREEN_RECORDING_INDICATOR_PILL_CHANNEL, action),
      );
  }
});
