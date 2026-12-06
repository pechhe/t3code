import { expect, it } from "@effect/vitest";

import { pickFrameTimes } from "./frameTimes.ts";

const times = (input: Parameters<typeof pickFrameTimes>[0]) =>
  pickFrameTimes(input).map((frame) => frame.timestampMs);

it("spaces frames evenly when nothing changed", () => {
  expect(times({ startMs: 0, endMs: 3000, count: 4, changesMs: [] })).toEqual([
    0, 1000, 2000, 3000,
  ]);
});

it("keeps both edges of a short event that falls between even frames", () => {
  const picked = pickFrameTimes({
    startMs: 0,
    endMs: 8000,
    count: 12,
    changesMs: [2000, 2233, 5000, 5066],
  });
  expect(picked).toHaveLength(12);
  expect(picked.filter((frame) => frame.changed).map((frame) => frame.timestampMs)).toEqual([
    2000, 2233, 5000, 5066,
  ]);
  expect(picked[0]!.timestampMs).toBe(0);
  expect(picked.at(-1)!.timestampMs).toBe(8000);
});

it("prefers the larger bursts when there are more changes than slots", () => {
  const scroll = Array.from({ length: 20 }, (_, i) => 4000 + i * 30);
  const picked = pickFrameTimes({
    startMs: 0,
    endMs: 10_000,
    count: 4,
    changesMs: [1000, ...scroll, 8000],
  });
  expect(picked).toHaveLength(4);
  expect(picked.filter((frame) => frame.changed).map((frame) => frame.timestampMs)).toEqual([
    4000, 4570,
  ]);
});

it("ignores changes outside the requested range", () => {
  expect(times({ startMs: 1000, endMs: 2000, count: 3, changesMs: [500, 2500] })).toEqual([
    1000, 1500, 2000,
  ]);
});

it("always returns the requested count, even for an empty range", () => {
  expect(times({ startMs: 500, endMs: 500, count: 5, changesMs: [500] })).toHaveLength(5);
});

it("prioritises manual marks, includes zero-diff clicks without marking them changed, and balances clicks with visual bursts", () => {
  // Zero-diff clicks ("clicked and nothing happened") still get frames and carry reason: "click", changed: false.
  const noVisualDiff = pickFrameTimes({
    startMs: 0,
    endMs: 10_000,
    count: 6,
    changesMs: [],
    marksMs: [4000, 4050], // deduped within 150ms
    clicksMs: [2000, 7500],
  });
  expect(noVisualDiff).toHaveLength(6);
  expect(noVisualDiff.filter((frame) => frame.reason === "mark")).toEqual([
    { timestampMs: 4000, changed: false, reason: "mark" },
  ]);
  expect(noVisualDiff.filter((frame) => frame.reason === "click")).toEqual([
    { timestampMs: 2000, changed: false, reason: "click" },
    { timestampMs: 7500, changed: false, reason: "click" },
  ]);
  expect(noVisualDiff.some((frame) => frame.changed)).toBe(false);

  // When many clicks and visual bursts compete for interior slots, marks go first, clicks take at most half of post-mark slots, and bursts fill the rest.
  const crowded = pickFrameTimes({
    startMs: 0,
    endMs: 20_000,
    count: 10, // 8 interior slots
    marksMs: [1000, 19_000], // 2 marks -> 6 post-mark slots -> at most 3 clicks, at least 3 for bursts
    clicksMs: [2000, 3000, 4000, 5000, 6000, 7000],
    changesMs: [9000, 9050, 9100, 12_000, 12_050, 12_100, 15_000, 15_050],
  });
  expect(crowded).toHaveLength(10);
  expect(crowded.filter((frame) => frame.reason === "mark").map((f) => f.timestampMs)).toEqual([
    1000, 19_000,
  ]);
  expect(crowded.filter((frame) => frame.reason === "click")).toHaveLength(3);
  expect(crowded.filter((frame) => frame.changed)).toHaveLength(3);
});
