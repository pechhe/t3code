import type { DoneSound, NeedsYouSound } from "@t3tools/contracts/settings";

import { getClientSettings } from "~/hooks/useSettings";

import { playNotificationSound, unlockNotificationAudio } from "../threadNotifications";
import { playSamples } from "./interfaceSounds";
import {
  ALERT_CUES,
  ALERT_SAMPLE_RATE,
  type AlertCue,
  type AlertKind,
  alertCueFor,
} from "./threadAlertSounds.logic";

const rendered = new Map<AlertCue, Float32Array<ArrayBuffer>>();
const playingUntil = new Map<AlertKind, number>();

function playCue(cue: AlertCue, shouldPlay: () => boolean): number {
  let samples = rendered.get(cue);
  if (!samples) {
    samples = ALERT_CUES[cue].render();
    rendered.set(cue, samples);
  }
  playSamples(samples, ALERT_SAMPLE_RATE, ALERT_CUES[cue].volume, shouldPlay);
  return (samples.length / ALERT_SAMPLE_RATE) * 1000;
}

/** A thread alert's sound: the chosen Done or Needs-you sound, or upstream's recording. */
export function playThreadAlertSound(kind: AlertKind, shouldPlay: () => boolean): void {
  const cue = alertCueFor(kind, getClientSettings());
  if (cue === "classic") {
    void playNotificationSound(kind, shouldPlay);
    return;
  }
  // Threads finishing together sound once, as upstream's recordings do.
  const now = performance.now();
  if (now < (playingUntil.get(kind) ?? 0)) return;
  playingUntil.set(kind, now + playCue(cue, shouldPlay));
}

/** A Done or Needs-you sound on its own, for choosing one in Settings. */
export function previewThreadAlertSound(kind: AlertKind, sound: DoneSound | NeedsYouSound): void {
  if (sound === "classic") {
    unlockNotificationAudio();
    void playNotificationSound(kind, () => true);
    return;
  }
  playCue(sound, () => true);
}
