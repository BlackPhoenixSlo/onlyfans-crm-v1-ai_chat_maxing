"use client";

/**
 * useBlurMode — persisted "should images be blurred?" toggle.
 *
 * Three states:
 *   • "off"      — no blur, render images as-is (default)
 *   • "hover"    — blurred until the user hovers the tile
 *   • "constant" — blurred always (NSFW / over-the-shoulder mode)
 *
 * Applied to chat-message media tiles, vault picker thumbnails, and the
 * TopNav quick-toggle. Backed by useSyncExternalStore over a cached
 * localStorage key, with an "off" server snapshot so server-rendered
 * consumers like TopNav hydrate cleanly.
 */

import { useSyncExternalStore } from "react";

import { cachedStorageKey } from "@/lib/cachedStorage";

export type BlurMode = "off" | "hover" | "constant";

// Last non-off mode the user picked, so the TopNav quick-toggle can restore
// their preferred variant (hover vs constant) instead of hardcoding one.
const LAST_ON_KEY = "chatterly:blur-mode-last";

function isMode(v: unknown): v is BlurMode {
  return v === "off" || v === "hover" || v === "constant";
}

const pref = cachedStorageKey<BlurMode>(
  "chatterly:blur-mode",
  (raw) => (isMode(raw) ? raw : "off"),
  (mode) => (mode === "off" ? null : mode),
  "off",
);

export const readBlurMode = pref.read;

export function setBlurMode(next: BlurMode): void {
  if (next !== "off") {
    try { window.localStorage.setItem(LAST_ON_KEY, next); } catch { /* quota — silent */ }
  }
  pref.write(next);
}

export function useBlurMode(): [BlurMode, (next: BlurMode) => void] {
  const val = useSyncExternalStore(pref.subscribe, pref.read, () => pref.fallback);
  return [val, setBlurMode];
}

/** The blurred mode the quick-toggle should restore when flipping blur
 *  back on: whatever non-off mode the user last used, else hover. */
export function readLastOnBlurMode(): BlurMode {
  if (typeof window === "undefined") return "hover";
  const raw = window.localStorage.getItem(LAST_ON_KEY);
  return isMode(raw) && raw !== "off" ? raw : "hover";
}

/** Tailwind classes for the currently selected mode. Empty string when
 *  blur is off so the original image styling isn't disturbed. */
export function blurImageClass(mode: BlurMode): string {
  if (mode === "hover") return "blur-md hover:blur-none transition-[filter] duration-200";
  if (mode === "constant") return "blur-md";
  return "";
}
