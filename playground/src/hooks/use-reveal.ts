import { useEffect, useRef } from "react";

/**
 * Brings what was picked elsewhere into view, once for each `turn`: a second click brings it back, and an update of the
 * page does not move the reader. `null` while it cannot be seen.
 */
export function useReveal<T extends HTMLElement>(picked: boolean, turn: number | null, block: ScrollLogicalPosition, open?: () => void) {
  const place = useRef<T>(null), shown = useRef<number | null>(null);
  useEffect(() => {
    if (!picked || turn === null || shown.current === turn) return;
    shown.current = turn;
    open?.();
    // After what it opened is there.
    requestAnimationFrame(() => place.current?.scrollIntoView({ block }));
  }, [picked, turn]);
  return place;
}
