import { DoneSound, NeedsYouSound } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { ALERT_CUES, ALERT_SAMPLE_RATE, alertCueFor } from "./threadAlertSounds.logic";

const settings = { doneSound: "kalimba", needsYouSound: "pop", vanillaUi: false } as const;

describe("alertCueFor", () => {
  it("plays the Done sound for a finished thread and the Needs-you sound otherwise", () => {
    expect(alertCueFor("completion", settings)).toBe("kalimba");
    expect(alertCueFor("input", settings)).toBe("pop");
  });

  it("keeps upstream's recordings under Vanilla UI", () => {
    expect(alertCueFor("completion", { ...settings, vanillaUi: true })).toBe("classic");
    expect(alertCueFor("input", { ...settings, vanillaUi: true })).toBe("classic");
  });
});

describe("ALERT_CUES", () => {
  const cues = [...DoneSound.literals, ...NeedsYouSound.literals].filter(
    (sound) => sound !== "classic",
  );

  it.each(cues)("%s renders a short, audible sound that never clips", (cue) => {
    const { render, volume } = ALERT_CUES[cue];
    const samples = render();
    const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    expect(samples.every(Number.isFinite)).toBe(true);
    expect(peak).toBeGreaterThan(0.1);
    expect(peak * volume).toBeLessThanOrEqual(1);
    expect(samples.length / ALERT_SAMPLE_RATE).toBeLessThan(3);
  });
});
