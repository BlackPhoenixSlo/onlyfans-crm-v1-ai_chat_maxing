"use client";

/**
 * useCompactMedia — persisted "shrink chat media previews" toggle.
 *
 * Off (default): photos/videos/GIFs render at the normal in-bubble size
 * (max-h ~48 / max-w ~260).
 * On: previews are smaller (max-h ~32 / max-w ~160) so long chats with
 * lots of attached media stay scannable without all the scrolling.
 */

import { boolPref } from "@/lib/cachedStorage";
import { useBoolPref } from "./useBoolPref";

const pref = boolPref("chatterly:compact-media");

export const readCompactMedia = pref.read;

export function useCompactMedia(): [boolean, (next: boolean) => void] {
  return useBoolPref(pref);
}
