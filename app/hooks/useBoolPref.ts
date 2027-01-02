"use client";

import { useSyncExternalStore } from "react";

import type { CachedStorageKey } from "@/lib/cachedStorage";

export function useBoolPref(pref: CachedStorageKey<boolean>): [boolean, (next: boolean) => void] {
  const val = useSyncExternalStore(pref.subscribe, pref.read, () => pref.fallback);
  return [val, pref.write];
}
