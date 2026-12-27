"use client";

/**
 * useFanDrawerDefault — persisted flag that auto-opens the FanDrawer on
 * every chat-select when enabled. Toggled from inside the drawer itself
 * via a small "Keep open by default" checkbox, so the user can opt in
 * once and never have to click the header again.
 */

import { useEffect, useState } from "react";

const STORAGE_KEY = "chatterly:fan-drawer-default-open";
const EVENT = "chatterly-fan-drawer-default-change";

let cachedFanDrawerDefault: boolean | undefined;
let fanDrawerStorageListenerBound = false;

function ensureFanDrawerStorageListener(): void {
  if (fanDrawerStorageListenerBound || typeof window === "undefined") return;
  fanDrawerStorageListenerBound = true;
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key === STORAGE_KEY) {
      cachedFanDrawerDefault = undefined;
    }
  });
}

export function resetFanDrawerDefaultCache(): void {
  cachedFanDrawerDefault = undefined;
}

export function readFanDrawerDefault(): boolean {
  if (typeof window === "undefined") return true;
  ensureFanDrawerStorageListener();
  if (cachedFanDrawerDefault !== undefined) return cachedFanDrawerDefault;
  try {
    cachedFanDrawerDefault = window.localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    cachedFanDrawerDefault = true;
  }
  return cachedFanDrawerDefault;
}

export function useFanDrawerDefault(): [boolean, (next: boolean) => void] {
  const [val, setVal] = useState<boolean>(() => readFanDrawerDefault());

  useEffect(() => {
    const onChange = () => setVal(readFanDrawerDefault());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === STORAGE_KEY) {
        cachedFanDrawerDefault = undefined;
        setVal(readFanDrawerDefault());
      }
    };
    window.addEventListener(EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  function update(next: boolean) {
    cachedFanDrawerDefault = next;
    setVal(next);
    try {
      if (next) window.localStorage.removeItem(STORAGE_KEY);
      else window.localStorage.setItem(STORAGE_KEY, "0");
      window.dispatchEvent(new Event(EVENT));
    } catch { /* quota — silent */ }
  }

  return [val, update];
}
