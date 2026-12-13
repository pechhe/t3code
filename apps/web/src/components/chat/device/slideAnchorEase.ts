import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import type { LegendListRef } from "@legendapp/list/react";

// Tuned by eye on a 120 Hz display; measured in real time, so it holds at any refresh rate.
const NEW_TURN_EASE_MS = 47;
const NEW_TURN_FIRST_FRAME_MS = 16;
const NEW_TURN_EASE_TIMEOUT_MS = 1500;

export type NewTurnEaseStep =
  | { readonly kind: "wait" }
  | { readonly kind: "settle" }
  | { readonly kind: "scroll"; readonly scrollTop: number };

/**
 * One frame of the ease that brings a sent message to the top. `elapsedMs` is null on the
 * first frame, which moves a full frame's worth so the scroll starts at speed.
 */
export function stepNewTurnEase(input: {
  readonly anchorTop: number | undefined;
  readonly scrollTop: number;
  readonly maxScrollTop: number;
  readonly elapsedMs: number | null;
}): NewTurnEaseStep {
  if (input.anchorTop === undefined) return { kind: "wait" };
  const target = Math.min(
    Math.max(0, input.anchorTop - CHAT_LIST_ANCHOR_OFFSET),
    Math.max(0, input.maxScrollTop),
  );
  const remaining = target - input.scrollTop;
  if (Math.abs(remaining) < 0.5) return { kind: "settle" };
  const dt = Math.min(50, Math.max(0, input.elapsedMs ?? NEW_TURN_FIRST_FRAME_MS));
  return {
    kind: "scroll",
    scrollTop: input.scrollTop + remaining * (1 - Math.exp(-dt / NEW_TURN_EASE_MS)),
  };
}

/**
 * Slide: eases a sent message to the top from the frame its anchor is ready, then places it
 * instantly so LegendList's own state agrees with where the ease ended. The browser's smooth
 * scroll is cancelled by any layout shift while the new turn mounts, so it eases by hand toward
 * the anchor's live position each frame. `isCurrent` turns false once the list or anchor changes.
 */
export function slideToAnchor(input: {
  readonly list: LegendListRef;
  readonly anchorIndex: number;
  readonly isCurrent: () => boolean;
  readonly onSettled: () => void;
}): void {
  const { list, anchorIndex, isCurrent, onSettled } = input;
  const settle = () => {
    void list
      .scrollToIndex({
        index: anchorIndex,
        animated: false,
        viewPosition: 0,
        viewOffset: CHAT_LIST_ANCHOR_OFFSET,
      })
      .then(() => {
        if (isCurrent()) onSettled();
      });
  };
  const node = list.getScrollableNode() as HTMLElement | null;
  if (!node || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    settle();
    return;
  }
  const startedAt = performance.now();
  let last: number | null = null;
  const step = (now: number) => {
    if (!isCurrent()) return;
    if (now - startedAt > NEW_TURN_EASE_TIMEOUT_MS) {
      settle();
      return;
    }
    const next = stepNewTurnEase({
      anchorTop: list.getState().positionAtIndex(anchorIndex),
      scrollTop: node.scrollTop,
      maxScrollTop: node.scrollHeight - node.clientHeight,
      elapsedMs: last === null ? null : now - last,
    });
    last = now;
    if (next.kind === "settle") {
      settle();
      return;
    }
    if (next.kind === "scroll") node.scrollTop = next.scrollTop;
    requestAnimationFrame(step);
  };
  step(startedAt);
}
