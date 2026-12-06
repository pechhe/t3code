// Events closer together than this belong to one moment, such as a toast animating in or a double click.
const BURST_GAP_MS = 150;

export type FrameTimeReason = "change" | "mark" | "click";

export type FrameTime = {
  readonly timestampMs: number;
  readonly changed: boolean;
  readonly reason?: FrameTimeReason;
};

type Burst = { readonly firstMs: number; readonly lastMs: number; readonly size: number };

function burstsOf(changesMs: ReadonlyArray<number>): ReadonlyArray<Burst> {
  const bursts: Array<{ firstMs: number; lastMs: number; size: number }> = [];
  for (const timestampMs of changesMs) {
    const burst = bursts.at(-1);
    if (burst && timestampMs - burst.lastMs <= BURST_GAP_MS) {
      burst.lastMs = timestampMs;
      burst.size += 1;
    } else bursts.push({ firstMs: timestampMs, lastMs: timestampMs, size: 1 });
  }
  return bursts;
}

function dedupeTimestamps(timestamps: ReadonlyArray<number>): Array<number> {
  const sorted = [...timestamps].toSorted((a, b) => a - b);
  const kept: Array<number> = [];
  for (const timestampMs of sorted) {
    const previous = kept.at(-1);
    if (previous === undefined || timestampMs - previous > BURST_GAP_MS) {
      kept.push(timestampMs);
    }
  }
  return kept;
}

function evenlySpacedSubset<T>(items: ReadonlyArray<T>, limit: number): Array<T> {
  if (limit <= 0) return [];
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items[0]!];
  return Array.from(
    { length: limit },
    (_, i) => items[Math.round((i * (items.length - 1)) / (limit - 1))]!,
  );
}

/**
 * Picks `count` frame times in `[startMs, endMs]`: boundary frames first, then manual marks,
 * clicks (leaving at least half of post-mark slots for visual change bursts when both exist),
 * largest visual change bursts, and even grid fill. Without changes or anchors, spaces evenly.
 */
export function pickFrameTimes(input: {
  readonly startMs: number;
  readonly endMs: number;
  readonly count: number;
  /** Ascending timestamps of frames that differ from the one before. */
  readonly changesMs: ReadonlyArray<number>;
  /** Timestamps explicitly marked by the user while recording. */
  readonly marksMs?: ReadonlyArray<number>;
  /** Timestamps of pointer clicks inside the recorded surface. */
  readonly clicksMs?: ReadonlyArray<number>;
}): Array<FrameTime> {
  const { startMs, endMs, count } = input;
  const grid = Array.from({ length: count }, (_, i) =>
    count === 1 ? startMs : startMs + (i * (endMs - startMs)) / (count - 1),
  );
  const inside = (timestampMs: number) => timestampMs > startMs && timestampMs < endMs;
  const marks = dedupeTimestamps((input.marksMs ?? []).filter(inside));
  const clicks = dedupeTimestamps((input.clicksMs ?? []).filter(inside));
  const bursts = burstsOf(input.changesMs.filter(inside));

  if (count < 3 || (marks.length === 0 && clicks.length === 0 && bursts.length === 0)) {
    return grid.map((timestampMs) => ({ timestampMs, changed: false }));
  }

  const picks: Array<FrameTime> = [
    { timestampMs: startMs, changed: false },
    { timestampMs: endMs, changed: false },
  ];
  const distanceToPicks = (timestampMs: number) =>
    Math.min(...picks.map((pick) => Math.abs(pick.timestampMs - timestampMs)));
  const distanceToAnchors = (timestampMs: number) => {
    const anchors = picks.filter((pick) => pick.reason === "mark" || pick.reason === "click");
    return anchors.length === 0
      ? Number.POSITIVE_INFINITY
      : Math.min(...anchors.map((pick) => Math.abs(pick.timestampMs - timestampMs)));
  };

  // 1. Manual marks take top priority among interior slots.
  const markBudget = count - picks.length;
  for (const timestampMs of evenlySpacedSubset(marks, markBudget)) {
    if (picks.length < count && distanceToPicks(timestampMs) >= 1) {
      picks.push({ timestampMs, changed: false, reason: "mark" });
    }
  }

  // 2. Clicks follow marks, leaving at least half of post-mark slots for visual change bursts when both exist.
  const distinctClicks = clicks.filter(
    (timestampMs) => distanceToAnchors(timestampMs) > BURST_GAP_MS,
  );
  const remainingAfterMarks = count - picks.length;
  const clickBudget = bursts.length > 0 ? Math.floor(remainingAfterMarks / 2) : remainingAfterMarks;
  for (const timestampMs of evenlySpacedSubset(distinctClicks, clickBudget)) {
    if (picks.length < count && distanceToPicks(timestampMs) >= 1) {
      picks.push({ timestampMs, changed: false, reason: "click" });
    }
  }

  // 3. Visual change bursts fill next, largest bursts first.
  const byImportance = bursts.toSorted((a, b) => b.size - a.size || a.firstMs - b.firstMs);
  for (const burst of byImportance) {
    for (const timestampMs of new Set([burst.firstMs, burst.lastMs])) {
      if (picks.length < count && distanceToPicks(timestampMs) >= 1) {
        picks.push({ timestampMs, changed: true, reason: "change" });
      }
    }
  }

  // 4. If bursts didn't use their reserved half, remaining clicks may claim leftover slots before even fill.
  for (const timestampMs of distinctClicks) {
    if (
      picks.length < count &&
      distanceToPicks(timestampMs) >= 1 &&
      distanceToAnchors(timestampMs) > BURST_GAP_MS
    ) {
      picks.push({ timestampMs, changed: false, reason: "click" });
    }
  }

  // 5. Fill any remaining slots where existing picks are furthest apart.
  while (picks.length < count) {
    const next = grid.reduce((best, candidate) =>
      distanceToPicks(candidate) > distanceToPicks(best) ? candidate : best,
    );
    picks.push({ timestampMs: next, changed: false });
  }
  return picks.toSorted((a, b) => a.timestampMs - b.timestampMs);
}
