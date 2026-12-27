"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { createLazyOverlay } from "@/lib/lazyOverlay";
import {
  NOTIF_ARRIVED_EVENT,
  NOTIF_CLEARED_EVENT,
  dispatchNotifCleared,
  readNotifFilterId,
  writeNotifFilterId,
} from "@/lib/notifSettings";

export const notificationBellOverlay = createLazyOverlay(() =>
  import("./NotificationBellDropdown").then((m) => m.NotificationBellDropdown),
);

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [filterId, setFilterId] = useState<string>(() => readNotifFilterId() || "all");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [badge, setBadge] = useState(0);
  // The badge is only cleared (and arrivals suppressed) once the dropdown has
  // actually rendered; a failed dropdown chunk must not swallow the unread count.
  const [shown, setShown] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const visibleRef = useRef(false);
  visibleRef.current = open && shown;

  const handlePickFilterId = useCallback((id: string) => {
    setFilterId(id);
    writeNotifFilterId(id);
  }, []);

  useEffect(() => {
    const onArrived = () => {
      if (visibleRef.current) return;
      setBadge((n) => Math.min(999, n + 1));
    };
    const onCleared = () => setBadge(0);
    window.addEventListener(NOTIF_ARRIVED_EVENT, onArrived);
    window.addEventListener(NOTIF_CLEARED_EVENT, onCleared);
    return () => {
      window.removeEventListener(NOTIF_ARRIVED_EVENT, onArrived);
      window.removeEventListener(NOTIF_CLEARED_EVENT, onCleared);
    };
  }, []);

  useEffect(() => {
    if (!open) setShown(false);
  }, [open]);

  const handleShown = useCallback(() => {
    setShown(true);
    setBadge(0);
    dispatchNotifCleared();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const preload = () => { void notificationBellOverlay.preload(); };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onMouseEnter={preload}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setOpen((v) => !v)}
        className="relative w-8 h-8 grid place-items-center rounded-lg text-sm bg-bg-elev-1 hover:bg-bg-elev-2 border border-border"
        title="Notifications"
        aria-label="Notifications"
      >
        <span>🔔</span>
        {badge > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 grid place-items-center rounded-full bg-accent text-white text-[9px] font-semibold">
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </button>
      {open && (
        <notificationBellOverlay.Overlay
          filterId={filterId}
          onPickFilterId={handlePickFilterId}
          settingsOpen={settingsOpen}
          onToggleSettings={() => setSettingsOpen((v) => !v)}
          onShown={handleShown}
          errorMessage="Couldn't load notifications."
          errorClassName="fixed inset-x-2 top-14 sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-1 sm:w-[260px] rounded-lg border border-border bg-panel px-3 py-2 text-xs text-fg-dim shadow-xl z-40 flex items-center justify-between gap-2"
        />
      )}
    </div>
  );
}
