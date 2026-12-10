import { useLayoutEffect, useRef } from "react";

// Long enough to cover reading the project's t3.json defaults before the change lands.
const FLIP_MAX_AGE_MS = 5_000;

/**
 * Glides keyed elements from where they were to where they land after a re-render: the
 * chosen chip flies into the question, the one it replaces flies back, and everything
 * between slides. `capture(target)` records positions before a change; the move plays when
 * `changeKey` becomes `target`, and is dropped if anything else lands first.
 */
export function useFlip(changeKey: string) {
  const nodes = useRef(new Map<string, HTMLElement>());
  const captured = useRef<{ rects: Map<string, DOMRect>; target: string; at: number } | null>(null);
  const landedKey = useRef(changeKey);
  const refFor = (key: string) => (node: HTMLElement | null) => {
    if (!node) return;
    nodes.current.set(key, node);
    return () => {
      if (nodes.current.get(key) === node) nodes.current.delete(key);
    };
  };
  const capture = (target: string) => {
    const rects = new Map<string, DOMRect>();
    for (const [key, node] of nodes.current) rects.set(key, node.getBoundingClientRect());
    captured.current = { rects, target, at: performance.now() };
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates measured project-choice DOM rectangles after the selected project changes
  useLayoutEffect(() => {
    if (landedKey.current === changeKey) return;
    landedKey.current = changeKey;
    const snapshot = captured.current;
    captured.current = null;
    if (
      !snapshot ||
      snapshot.target !== changeKey ||
      performance.now() - snapshot.at > FLIP_MAX_AGE_MS
    ) {
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const [key, node] of nodes.current) {
      const from = snapshot.rects.get(key);
      const to = node.getBoundingClientRect();
      if (!from || to.height === 0) continue;
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      const scale = from.height / to.height;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scale - 1) < 0.01) continue;
      node.animate(
        [
          { transformOrigin: "top left", transform: `translate(${dx}px, ${dy}px) scale(${scale})` },
          { transformOrigin: "top left", transform: "none" },
        ],
        { duration: 320, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      );
    }
  }, [changeKey]);
  return { refFor, capture };
}
