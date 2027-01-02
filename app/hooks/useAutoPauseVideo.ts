"use client";

import { useEffect, type RefObject } from "react";

function pauseIfNotPip(el: HTMLVideoElement | null): void {
  if (!el) return;
  if (typeof document !== "undefined" && document.pictureInPictureElement === el) return;
  el.pause();
}

/**
 * Pause an inline <video> whenever it is scrolled out of view, covered by a
 * fullscreen overlay (`occluded`), or the browser tab is hidden.
 * Exempts Picture-in-Picture so floating playback continues across scrolls/tabs.
 */
export function useAutoPauseVideo(
  ref: RefObject<HTMLVideoElement | null>,
  opts?: { occluded?: boolean },
): void {
  const occluded = !!opts?.occluded;

  useEffect(() => {
    if (occluded) pauseIfNotPip(ref.current);
  }, [ref, occluded]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const onVisibility = () => {
      if (document.visibilityState === "hidden") pauseIfNotPip(el);
    };
    document.addEventListener("visibilitychange", onVisibility);

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver(
        (entries) => {
          const last = entries[entries.length - 1];
          if (last && !last.isIntersecting) pauseIfNotPip(el);
        },
        { threshold: 0 },
      );
      io.observe(el);
    }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      io?.disconnect();
    };
  }, [ref]);
}
