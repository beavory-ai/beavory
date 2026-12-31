import { useLayoutEffect, useRef, useState } from "react";

/** Whether an element has at least this many pixels, for what CSS alone cannot change. */
export function useWide<T extends HTMLElement>(pixels: number) {
  const place = useRef<T>(null), [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const element = place.current!;
    // Without a width it is hidden, and stays as it was.
    const measure = () => { if (element.clientWidth) setWide(element.clientWidth >= pixels); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [pixels]);
  return { place, wide };
}
