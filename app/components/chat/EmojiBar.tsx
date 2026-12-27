"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isPhoneViewport } from "@/lib/isPhone";
import { createLazyOverlay } from "@/lib/lazyOverlay";

export const QUICK_EMOJIS = ["❤️", "😍", "🔥", "👍", "😂", "💀", "✨", "🎉"] as const;

const LS_RECENTS_KEY = "chatterly:emoji_recents";
const MAX_RECENTS = 24;
// Native `storage` events only fire in OTHER tabs; this same-tab pulse lets
// every mounted quick row / picker re-read recents after a pick.
const RECENTS_EVENT = "chatterly:emoji_recents:changed";

export const emojiPopoverOverlay = createLazyOverlay(() =>
  import("./EmojiPickerPopover").then((m) => m.EmojiPickerPopover),
);

export function insertAtCursor(
  textarea: HTMLTextAreaElement,
  current: string,
  inserted: string,
  setValue: (s: string) => void,
) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const next = current.slice(0, start) + inserted + current.slice(end);
  setValue(next);
  setTimeout(() => {
    if (!isPhoneViewport()) textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = start + inserted.length;
  }, 0);
}

function loadRecents(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(LS_RECENTS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.slice(0, MAX_RECENTS).filter((s) => typeof s === "string") : [];
  } catch { return []; }
}

function pushRecent(emoji: string) {
  if (typeof window === "undefined") return;
  try {
    const cur = loadRecents();
    const next = [emoji, ...cur.filter((e) => e !== emoji)].slice(0, MAX_RECENTS);
    window.localStorage.setItem(LS_RECENTS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(RECENTS_EVENT));
  } catch { /* ignore quota */ }
}

function buildQuickRow(recents: string[], slots: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const e of recents) {
    if (out.length >= slots) break;
    if (seen.has(e)) continue;
    seen.add(e);
    out.push(e);
  }
  for (const e of QUICK_EMOJIS) {
    if (out.length >= slots) break;
    if (seen.has(e)) continue;
    seen.add(e);
    out.push(e);
  }
  return out;
}

export function EmojiQuickRow({
  onInsert, disabled, slots = 8,
}: { onInsert: (e: string) => void; disabled?: boolean; slots?: number }) {
  const [recents, setRecents] = useState<string[]>([]);

  useEffect(() => {
    setRecents(loadRecents());
    const refresh = () => setRecents(loadRecents());
    window.addEventListener(RECENTS_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(RECENTS_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const row = useMemo(() => buildQuickRow(recents, slots), [recents, slots]);

  return (
    <>
      <div className="hidden md:flex gap-1">
        {row.map((e) => (
          <button
            key={e}
            type="button"
            disabled={disabled}
            onClick={() => { pushRecent(e); onInsert(e); }}
            className="w-7 h-7 grid place-items-center rounded-md hover:bg-bg-elev-1 disabled:opacity-40 text-base"
          >
            {e}
          </button>
        ))}
      </div>
      <div className="md:hidden flex gap-1">
        {row.slice(0, 5).map((e) => (
          <button
            key={e}
            type="button"
            disabled={disabled}
            onClick={() => { pushRecent(e); onInsert(e); }}
            className="w-10 h-10 grid place-items-center rounded-md hover:bg-bg-elev-1 disabled:opacity-40 text-base"
          >
            {e}
          </button>
        ))}
      </div>
    </>
  );
}

export function EmojiPickerButton({
  onInsert, disabled, align = "right",
}: { onInsert: (e: string) => void; disabled?: boolean; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<string>("flirty");
  const [recents, setRecents] = useState<string[]>([]);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setRecents(loadRecents());
    const refresh = () => setRecents(loadRecents());
    window.addEventListener(RECENTS_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(RECENTS_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [open]);

  // Dismiss listeners live in the static shell so clicking back into the
  // composer or pressing Escape while the chunk is still loading closes the
  // picker immediately and prevents a late-arriving popover from stealing focus.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popoverRef.current?.contains(t)) return;
      if (popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handlePick = useCallback((emoji: string) => {
    pushRecent(emoji);
    onInsert(emoji);
    setOpen(false);
  }, [onInsert]);

  const preload = () => { void emojiPopoverOverlay.preload(); };

  return (
    <div ref={popoverRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        onMouseEnter={preload}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setOpen((v) => !v)}
        className="w-8 h-8 grid place-items-center rounded-md hover:bg-bg-elev-1 disabled:opacity-40"
        aria-label="Emoji picker"
      >
        😊
      </button>
      {open && (
        <emojiPopoverOverlay.Overlay
          align={align}
          recents={recents}
          tab={tab}
          onTabChange={setTab}
          popRef={popRef}
          buttonRef={buttonRef}
          onPick={handlePick}
          errorMessage="Couldn't load emojis."
          errorClassName="absolute bottom-full right-0 mb-2 z-[60] w-56 rounded-lg border border-border bg-panel px-3 py-2 text-xs text-fg-dim shadow-lg flex items-center justify-between gap-2"
        />
      )}
    </div>
  );
}
