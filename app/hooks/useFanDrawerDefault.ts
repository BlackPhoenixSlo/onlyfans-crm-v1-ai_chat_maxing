"use client";

/**
 * useFanDrawerDefault — persisted flag that auto-opens the FanDrawer on
 * every chat-select when enabled. Toggled from inside the drawer itself
 * via a small "Keep open by default" checkbox, so the user can opt in
 * once and never have to click the header again.
 */

import { boolPref } from "@/lib/cachedStorage";
import { useBoolPref } from "./useBoolPref";

const pref = boolPref("chatterly:fan-drawer-default-open");

export const readFanDrawerDefault = pref.read;

export function useFanDrawerDefault(): [boolean, (next: boolean) => void] {
  return useBoolPref(pref);
}
