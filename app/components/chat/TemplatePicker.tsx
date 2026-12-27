"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isPhoneViewport } from "@/lib/isPhone";
import { createLazyOverlay } from "@/lib/lazyOverlay";
import { cn } from "@/lib/utils";
import type { SavedReply, VaultMedia } from "@/lib/relay";

export const templatePickerOverlay = createLazyOverlay(() =>
  import("./TemplatePickerPopover").then((m) => m.TemplatePickerPopover),
);

/** Unified shape so Composer doesn't care where the row came from. */
export interface PickedTemplate {
  source: "of" | "local";
  text: string;       // plain text the textarea wants
  displayText: string; // possibly HTML for the picker preview
  mediaCount: number;
  price: number;
  lockedText: boolean;
  isWelcome: boolean;
  media: VaultMedia[];
  title?: string;
  /** Vault ids inside `media` that should ride along UNLOCKED when
   *  `price > 0` is applied to the composer. Local templates carry this
   *  directly; OF templates can't, so they default to empty. */
  previews: number[];
  /** OF user ids of creators to @-tag when this template is applied.
   *  Local-only — OF welcome templates don't carry userTags. */
  taggedUsers: number[];
  /** Optional Giphy id stored on the template (local only). On apply the
   *  composer seeds its picked-gifs state with this so the GIF is sent
   *  alongside the text. */
  gifId?: string | null;
  /** Animated preview URL to render the chip without a fresh Giphy fetch. */
  gifUrl?: string | null;
  /** Script grouping (local only). Templates that share a `scriptId` form
   *  a sequence ordered by `scriptStep` — picking one advances the chat's
   *  next-in-script bubble. */
  scriptId?: string | null;
  scriptStep?: number | null;
}

export function fromLocal(r: SavedReply): PickedTemplate {
  return {
    source: "local",
    text: r.text,
    displayText: r.text,
    mediaCount: r.media?.length ?? 0,
    price: r.price ?? 0,
    lockedText: !!r.locked_text,
    isWelcome: false,
    title: r.title ?? undefined,
    media: (r.media ?? []).map((m) => ({
      id: m.id,
      type: (m.type as VaultMedia["type"]) || "photo",
      files: m.files ?? null,
    })),
    previews: r.previews ?? [],
    taggedUsers: r.tagged_users ?? [],
    gifId: r.gif_id ?? null,
    gifUrl: r.gif_url ?? null,
    scriptId: r.script_id ?? null,
    scriptStep: r.script_step ?? null,
  };
}

export interface TemplatePickerProps {
  accountId: string | null;
  onPick: (t: PickedTemplate) => void;
  hideImageTemplates?: boolean;
}

export function TemplatePicker({ accountId, onPick, hideImageTemplates }: TemplatePickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const firstItemRef = useRef<PickedTemplate | null>(null);
  // Enter pressed before the popover chunk/list reported a first item is held
  // and applied when one arrives; any query change (typing, Escape-clear) or
  // closing drops it.
  const enterHeldRef = useRef(false);
  const [coords, setCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    maxHeight: number;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setSearch("");
      enterHeldRef.current = false;
      return;
    }
    if (isPhoneViewport()) return;
    const t = setTimeout(() => searchRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [open]);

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

  const changeSearch = (value: string) => {
    enterHeldRef.current = false;
    setSearch(value);
  };
  const handleClose = useCallback(() => setOpen(false), []);
  const handleFirstItem = useCallback(
    (t: PickedTemplate | null) => {
      firstItemRef.current = t;
      if (t && enterHeldRef.current) {
        enterHeldRef.current = false;
        onPick(t);
        setOpen(false);
      }
    },
    [onPick],
  );
  const preload = () => { void templatePickerOverlay.preload(); };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onMouseEnter={preload}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setOpen((v) => !v)}
        disabled={!accountId}
        title="Insert saved template"
        className={cn(
          "w-8 h-8 grid place-items-center rounded-md border text-sm",
          open
            ? "bg-accent/15 text-accent border-accent/40"
            : "bg-transparent text-fg-dim border-border hover:bg-bg-elev-1",
          !accountId && "opacity-40 cursor-not-allowed",
        )}
      >
        ⌘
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
          className="w-80 flex flex-col overflow-hidden bg-panel border border-border rounded-lg shadow-xl z-[100]"
        >
          <div className="px-3 pt-2 pb-1.5">
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => changeSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  if (search) {
                    e.preventDefault();
                    changeSearch("");
                  } else {
                    setOpen(false);
                  }
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (firstItemRef.current) {
                    onPick(firstItemRef.current);
                    setOpen(false);
                  } else {
                    enterHeldRef.current = true;
                  }
                }
              }}
              placeholder="Search templates…"
              className="w-full bg-bg border border-border rounded-md px-2 py-1 text-base md:text-sm focus:outline-none focus:border-accent"
            />
          </div>
          <templatePickerOverlay.Overlay
            accountId={accountId}
            search={search}
            onPick={onPick}
            hideImageTemplates={hideImageTemplates}
            onClose={handleClose}
            onFirstItem={handleFirstItem}
            errorMessage="Couldn't load templates."
            errorClassName="px-3 py-2 text-xs text-fg-dim flex items-center justify-between gap-2"
          />
        </div>,
        document.body,
      )}
    </div>
  );
}

export function templateMediaToVault(t: PickedTemplate): VaultMedia[] {
  return t.media;
}
