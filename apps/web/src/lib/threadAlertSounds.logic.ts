/**
 * The thread alerts' synthesised sounds, ported from YardSmith's interface sounds
 * (`packages/ui/src/sound/synth.ts`) so a finished thread sounds like the rest of the fork:
 * struck bars, bubbles and the settled keycap pair, each rendered once into samples.
 */
import type { DoneSound, NeedsYouSound } from "@t3tools/contracts/settings";

export const ALERT_SAMPLE_RATE = 48_000;

type Samples = Float32Array<ArrayBuffer>;
export type AlertKind = "completion" | "input";
export type AlertCue = Exclude<DoneSound | NeedsYouSound, "classic">;

const seconds = (s: number): Samples => new Float32Array(Math.ceil(s * ALERT_SAMPLE_RATE));
const noise = () => Math.random() * 2 - 1;
const midi = (note: number) => 440 * 2 ** ((note - 69) / 12);

function mixInto(target: Samples, source: Samples, at = 0, gain = 1): Samples {
  const offset = Math.round(at * ALERT_SAMPLE_RATE);
  for (let i = 0; i < source.length && offset + i < target.length; i++) {
    target[offset + i]! += source[i]! * gain;
  }
  return target;
}

function layer(length: number, ...parts: [Samples, number, number?][]): Samples {
  const out = seconds(length);
  for (const [part, at, gain] of parts) mixInto(out, part, at, gain ?? 1);
  return out;
}

function lowPass(input: Samples, hz: number): Samples {
  const k = 1 - Math.exp((-2 * Math.PI * hz) / ALERT_SAMPLE_RATE);
  let state = 0;
  return input.map((value) => (state += k * (value - state)));
}

function highPass(input: Samples, hz: number): Samples {
  const low = lowPass(input, hz);
  return input.map((value, i) => value - low[i]!);
}

/** One mode of a struck bar: frequency ratio to the fundamental, level, decay in seconds. */
type Mode = readonly [ratio: number, gain: number, decay: number];
const KALIMBA: readonly Mode[] = [
  [1, 1, 0.4],
  [5.95, 0.12, 0.05],
  [2, 0.06, 0.15],
];
const GLASS: readonly Mode[] = [
  [1, 1, 0.5],
  [2.32, 0.4, 0.22],
  [4.25, 0.2, 0.09],
];

/** A struck resonator: inharmonic modes, each decaying on its own, plus a mallet's noise. */
function struck(hz: number, modes: readonly Mode[], length: number, mallet = 0): Samples {
  const out = seconds(length);
  for (const [ratio, gain, decay] of modes) {
    const f = hz * ratio;
    if (f > ALERT_SAMPLE_RATE * 0.45) continue;
    for (let i = 0; i < out.length; i++) {
      const t = i / ALERT_SAMPLE_RATE;
      out[i]! +=
        gain * Math.sin(2 * Math.PI * f * t) * Math.exp(-t / decay) * Math.min(1, t / 0.0008);
    }
  }
  if (mallet) {
    const hit = seconds(0.012).map((_, i) => noise() * Math.exp(-i / ALERT_SAMPLE_RATE / 0.0015));
    mixInto(out, lowPass(hit, hz * 4), 0, mallet);
  }
  return out;
}

/** A small Schroeder room: four damped combs into two all-passes, mixed under the dry sound. */
function room(input: Samples, wet: number, size = 1, tail = 0.4): Samples {
  const length = input.length + Math.round(tail * ALERT_SAMPLE_RATE);
  let reverb: Samples = new Float32Array(length);
  for (const [ms, feedback] of [
    [29.7, 0.8],
    [37.1, 0.78],
    [41.1, 0.76],
    [43.7, 0.74],
  ] as const) {
    const line = new Float32Array(Math.round((ms * size * ALERT_SAMPLE_RATE) / 1000));
    let damped = 0;
    for (let i = 0, p = 0; i < length; i++, p = (p + 1) % line.length) {
      const delayed = line[p]!;
      damped = delayed * 0.6 + damped * 0.4;
      line[p] = (input[i] ?? 0) + damped * feedback;
      reverb[i]! += delayed / 4;
    }
  }
  for (const ms of [5, 1.7]) {
    const line = new Float32Array(Math.round((ms * ALERT_SAMPLE_RATE) / 1000));
    const out = new Float32Array(length);
    for (let i = 0, p = 0; i < length; i++, p = (p + 1) % line.length) {
      const delayed = line[p]!;
      const fed = reverb[i]! + delayed * 0.7;
      out[i] = delayed - fed * 0.7;
      line[p] = fed;
    }
    reverb = out;
  }
  return reverb.map((value, i) => (input[i] ?? 0) + value * wet);
}

/** Normalises to full scale through a soft clip, and fades the last 10 ms to silence. */
function level(input: Samples): Samples {
  const peak = input.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
  const fade = Math.round(0.01 * ALERT_SAMPLE_RATE);
  return input.map(
    (value, i) =>
      (Math.tanh((value / peak) * 1.1) / Math.tanh(1.1)) * Math.min(1, (input.length - i) / fade),
  );
}

interface Partial {
  hz: number;
  hzEnd?: number;
  gain: number;
  /** Exponential decay time constant, in seconds. */
  decay: number;
  attack?: number;
  start?: number;
}

function partials(length: number, parts: readonly Partial[]): Samples {
  const out = seconds(length);
  for (const part of parts) {
    const start = Math.round((part.start ?? 0) * ALERT_SAMPLE_RATE);
    const span = length - (part.start ?? 0);
    const sweep = ((part.hzEnd ?? part.hz) - part.hz) / span;
    for (let index = start; index < out.length; index += 1) {
      const time = (index - start) / ALERT_SAMPLE_RATE;
      const wave = Math.sin(2 * Math.PI * (part.hz * time + (sweep * time * time) / 2));
      const attack = part.attack ? Math.min(1, time / part.attack) : 1;
      out[index]! += part.gain * attack * wave * Math.exp(-time / part.decay);
    }
  }
  return out;
}

const note = (hz: number, start: number, decay: number, gain = 0.5): Partial => ({
  hz,
  gain,
  decay,
  attack: 0.005,
  start,
});

/** The composer keycap's click: seven milliseconds of noise above 4.8 kHz. */
const keyClick = () =>
  highPass(
    seconds(0.007).map((_, i) => {
      const t = i / ALERT_SAMPLE_RATE;
      return noise() * Math.min(1, t / 0.0018) * Math.exp(-t / 0.0022);
    }),
    4800,
  );
const keyUp = () =>
  highPass(
    seconds(0.006).map((_, i) => {
      const t = i / ALERT_SAMPLE_RATE;
      return noise() * Math.min(1, t / 0.0015) * Math.exp(-t / 0.0018);
    }),
    6200,
  );
const tap = (hz: number, decay = 0.026) =>
  partials(0.3, [{ hz, hzEnd: hz - 5, gain: 1, decay, attack: 0.002 }]);

/** A pure tone sliding into its pitch from `glide` semitones below, dying away over `length`. */
function bubble(target: number, glide: number, length = 0.1): Samples {
  const out = seconds(length * 3 + 0.08);
  const to = midi(target);
  const from = to * 2 ** (-glide / 12);
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / ALERT_SAMPLE_RATE;
    phase +=
      (2 * Math.PI * (t < 0.045 ? from * (to / from) ** (t / 0.045) : to)) / ALERT_SAMPLE_RATE;
    const envelope = t < 0.004 ? t / 0.004 : t < 0.016 ? 1 : Math.exp(-(t - 0.016) / (length / 3));
    out[i] = Math.sin(phase) * envelope;
  }
  return out;
}

interface AlertRender {
  readonly render: () => Samples;
  /** Playback gain: each cue's loudest moment sits near -15 dBFS, about 7 dB under upstream's chimes, so it carries from another app. */
  readonly volume: number;
}

export const ALERT_CUES: Record<AlertCue, AlertRender> = {
  /** A rising bell arpeggio: YardSmith's "the plan has landed". */
  chime: {
    volume: 0.83,
    render: () =>
      partials(1.3, [
        note(1046.5, 0, 0.22, 0.3),
        note(2093, 0, 0.08, 0.04),
        note(1318.5, 0.11, 0.22, 0.3),
        note(2637, 0.11, 0.08, 0.04),
        note(1568, 0.22, 0.28, 0.3),
        note(3136, 0.22, 0.08, 0.04),
      ]),
  },
  /** Two bright notes a fifth apart: YardSmith's approval confirmation. */
  confirm: {
    volume: 0.78,
    render: () => partials(0.5, [note(880, 0, 0.06), note(1318.5, 0.085, 0.1)]),
  },
  /** A kalimba arpeggio up with a glint of glass: YardSmith's inbox zero. */
  kalimba: {
    volume: 0.38,
    render: () =>
      level(
        room(
          layer(
            1.8,
            ...[72, 76, 79, 84].map(
              (key, i) =>
                [struck(midi(key), KALIMBA, 1, 0.3), i * 0.09] as [Samples, number, number?],
            ),
            [struck(midi(96), GLASS, 0.8, 0.05), 0.36, 0.25],
          ),
          0.3,
          1.2,
          0.8,
        ),
      ),
  },
  /** Two soft bubbles on one low note: YardSmith's knock at the door. */
  knock: {
    volume: 1,
    render: () => layer(0.7, [bubble(62, 9), 0, 0.45], [bubble(62, 9), 0.15, 0.4]),
  },
  /** The settled keycap pair, then a softer tap a fourth up: YardSmith's "something new arrived". */
  nudge: {
    volume: 0.89,
    render: () =>
      level(
        room(
          layer(
            0.6,
            [keyClick(), 0],
            [keyUp(), 0.07, 0.7],
            [tap(1760), 0.07, 0.15],
            [tap(2349), 0.17, 0.1],
          ),
          0.03,
          0.5,
          0.06,
        ),
      ),
  },
  /** A soft rising bubble: YardSmith's reply arriving. */
  pop: {
    volume: 0.88,
    render: () =>
      partials(0.18, [
        { hz: 480, hzEnd: 760, gain: 0.8, decay: 0.03, attack: 0.004 },
        { hz: 960, hzEnd: 1520, gain: 0.15, decay: 0.018, attack: 0.004 },
      ]),
  },
};

/** Which sound an alert plays; Vanilla UI keeps upstream's recordings. */
export function alertCueFor(
  kind: AlertKind,
  settings: {
    readonly doneSound: DoneSound;
    readonly needsYouSound: NeedsYouSound;
    readonly vanillaUi: boolean;
  },
): AlertCue | "classic" {
  if (settings.vanillaUi) return "classic";
  return kind === "completion" ? settings.doneSound : settings.needsYouSound;
}
