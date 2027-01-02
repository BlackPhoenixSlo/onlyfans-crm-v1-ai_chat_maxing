"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * Viewport-width gate matching Tailwind's `md:` (768) / `lg:` (1024) breakpoints.
 * False in the server snapshot (hydration-safe), the live value on a client
 * mount (no desktop flash), true in jsdom where `window.matchMedia` is absent.
 */
export function useMinWidth(px: number): boolean {
  const query = `(min-width: ${px}px)`;
  const subscribe = useCallback((onChange: () => void) => {
    if (typeof window.matchMedia !== "function") return () => {};
    const mq = window.matchMedia(query);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return useSyncExternalStore(
    subscribe,
    () => typeof window.matchMedia !== "function" || window.matchMedia(query).matches,
    () => false,
  );
}
