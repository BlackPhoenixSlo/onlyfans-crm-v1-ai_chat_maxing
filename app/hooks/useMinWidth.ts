"use client";

import { useEffect, useState } from "react";

/**
 * Viewport-width gate matching Tailwind's `md:` (768) / `lg:` (1024) breakpoints.
 * Returns false on SSR to avoid hydration mismatch; defaults to true in jsdom
 * where `window.matchMedia` is absent.
 */
export function useMinWidth(px: number): boolean {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof window.matchMedia !== "function") {
      setMatches(true);
      return;
    }
    const mq = window.matchMedia(`(min-width: ${px}px)`);
    setMatches(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [px]);

  return matches;
}
