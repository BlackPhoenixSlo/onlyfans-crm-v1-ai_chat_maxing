"use client";

import { useEffect, useRef, useState } from "react";

import { isPhoneViewport } from "@/lib/isPhone";
import { createLazyOverlay } from "@/lib/lazyOverlay";
import { cn } from "@/lib/utils";

export interface PickedGif {
  id: string;
  thumbUrl: string;
  fullUrl: string;
  width?: number;
  height?: number;
  title?: string;
}

export const gifStripOverlay = createLazyOverlay(() =>
  import("./GifPickerStripPanel").then((m) => m.GifPickerStripPanel),
);

export function GifPickerStrip({
  accountId,
  onPick,
  onClose,
}: {
  accountId: string | null;
  onPick: (gif: PickedGif) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const t = isPhoneViewport() ? null : setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => { if (t) clearTimeout(t); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="bg-bg/60 border border-border rounded-lg">
      <div className="p-2 border-b border-border flex items-center gap-2">
        <button
          type="button"
          onClick={onClose}
          className="w-10 h-10 md:w-6 md:h-6 grid place-items-center rounded-md text-fg-dim hover:text-fg hover:bg-bg-elev-1 shrink-0"
          aria-label="Close GIF picker"
          title="Close"
        >
          ✕
        </button>
        <input
          ref={searchInputRef}
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search GIFs…"
          className="flex-1 bg-transparent border border-border rounded-md px-2 py-1 text-base md:text-xs placeholder:text-muted focus:outline-none focus:border-accent"
        />
        <span className="text-[10px] text-fg-dim shrink-0">
          {search.trim() ? "search" : "trending"}
        </span>
      </div>
      <gifStripOverlay.Overlay
        accountId={accountId}
        search={search}
        onPick={onPick}
        errorMessage="Couldn't load GIFs."
        errorClassName="p-3 text-xs text-fg-dim flex items-center justify-center gap-2"
      />
    </div>
  );
}

export function GifPickerButton({
  open, onToggle, disabled,
}: {
  open: boolean;
  onToggle: () => void;
  disabled?: boolean;
}) {
  const preload = () => { void gifStripOverlay.preload(); };
  return (
    <button
      type="button"
      disabled={disabled}
      onMouseEnter={preload}
      onFocus={preload}
      onTouchStart={preload}
      onClick={onToggle}
      className={cn(
        "w-8 h-8 grid place-items-center rounded-md border text-sm",
        open
          ? "bg-accent/15 text-accent border-accent/40"
          : "bg-transparent text-fg-dim border-border hover:bg-bg-elev-1",
        disabled && "opacity-40 cursor-not-allowed",
      )}
      aria-label="GIF picker"
      title="Send a GIF"
    >
      🎬
    </button>
  );
}
