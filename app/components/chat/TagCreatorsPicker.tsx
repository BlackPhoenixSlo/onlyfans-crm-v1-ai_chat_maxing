"use client";

import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isPhoneViewport } from "@/lib/isPhone";
import { createLazyOverlay } from "@/lib/lazyOverlay";
import { cn } from "@/lib/utils";

export const tagCreatorsOverlay = createLazyOverlay(() =>
  import("./TagCreatorsPopover").then((m) => m.TagCreatorsPopover),
);

export interface TaggedCreatorChoice {
  id: number;
  name: string;
  username: string;
  avatar: string | null;
}

export interface TagCreatorsPickerProps {
  accountId: string | null;
  selected: TaggedCreatorChoice[];
  onChange: (next: TaggedCreatorChoice[]) => void;
  disabled?: boolean;
}

export function TagCreatorsPicker({
  accountId, selected, onChange, disabled,
}: TagCreatorsPickerProps) {
  const [open, setOpen] = useState(false);
  const [rawSearch, setRawSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Portal+fixed coords so the popover escapes the host modal's overflow
  // clip (post/mass composers were chopping off the bottom and side of
  // the panel). Auto-picks up vs. down based on which side has room.
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    maxHeight: number;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t)) return;
      if (popRef.current?.contains(t)) return;
      setOpen(false);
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

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (!r) return;
      const PANEL_W = 320;
      const PANEL_H_PREF = 384;
      const margin = 8;
      const wantLeft = r.left;
      const maxLeft = window.innerWidth - PANEL_W - margin;
      const left = Math.max(margin, Math.min(wantLeft, maxLeft));
      const spaceAbove = r.top - margin;
      const spaceBelow = window.innerHeight - r.bottom - margin;
      const openDown = spaceBelow >= PANEL_H_PREF || spaceBelow > spaceAbove;
      setCoords(openDown
        ? { top: r.bottom + 8, left, maxHeight: Math.min(PANEL_H_PREF, spaceBelow) }
        : { bottom: window.innerHeight - r.top + 8, left, maxHeight: Math.min(PANEL_H_PREF, spaceAbove) });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  useEffect(() => {
    if (open && !isPhoneViewport()) {
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);

  const preload = () => { void tagCreatorsOverlay.preload(); };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onMouseEnter={preload}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled || !accountId}
        title="Tag other creators in this message"
        className={cn(
          "w-8 h-8 grid place-items-center rounded-md border text-sm font-semibold",
          open || selected.length > 0
            ? "bg-accent/15 text-accent border-accent/40"
            : "bg-transparent text-fg-dim border-border hover:bg-bg-elev-1",
          (disabled || !accountId) && "opacity-40 cursor-not-allowed",
        )}
      >
        @{selected.length > 0 && (
          <span className="ml-0.5 text-[10px] tabular-nums">{selected.length}</span>
        )}
      </button>
      {open && coords && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          style={{
            position: "fixed",
            top: coords.top,
            bottom: coords.bottom,
            left: coords.left,
            maxHeight: coords.maxHeight,
          }}
          className="w-80 overflow-hidden flex flex-col bg-panel border border-border rounded-lg shadow-xl z-[60]"
        >
          <div className="px-3 pt-2 pb-1">
            <input
              ref={inputRef}
              type="text"
              value={rawSearch}
              onChange={(e) => setRawSearch(e.target.value)}
              placeholder="Search creators to tag…"
              className="w-full bg-bg border border-border rounded-md px-2 py-1 text-base md:text-sm focus:outline-none focus:border-accent"
            />
          </div>
          <tagCreatorsOverlay.Overlay
            accountId={accountId}
            rawSearch={rawSearch}
            selected={selected}
            onChange={onChange}
            errorMessage="Couldn't load creators."
            errorClassName="px-3 py-2 text-xs text-fg-dim flex items-center justify-between gap-2"
          />
        </div>,
        document.body,
      )}
    </div>
  );
}

export const TaggedCreatorChips = memo(function TaggedCreatorChips({
  selected, onChange,
}: { selected: TaggedCreatorChoice[]; onChange: (next: TaggedCreatorChoice[]) => void }) {
  if (selected.length === 0) return null;
  return (
    <div className="flex items-center gap-1.5 flex-wrap bg-bg/60 border border-border rounded-lg px-2 py-1.5">
      <span className="text-[10px] uppercase tracking-wide text-fg-dim mr-1">Tagged</span>
      {selected.map((c) => (
        <span
          key={c.id}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-accent/15 text-accent border border-accent/30 text-[11px]"
          title={c.username ? `@${c.username}` : c.name}
        >
          <span className="truncate max-w-[10rem]">{c.name}</span>
          <button
            type="button"
            onClick={() => onChange(selected.filter((x) => x.id !== c.id))}
            className="text-accent/70 hover:text-accent"
            aria-label={`Remove ${c.name}`}
          >
            ✕
          </button>
        </span>
      ))}
    </div>
  );
});
