"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useFanLines, type FanLine } from "@/hooks/useFanLines";
import type { FanId } from "@/lib/fanId";
import { createLazyOverlay } from "@/lib/lazyOverlay";

export const linesPickerOverlay = createLazyOverlay(() =>
  import("./LinesPickerPopover").then((m) => m.LinesPickerPopover),
);

const POLL_MS = 4_000;
const CAP_MS = 120_000;
const FINAL_WAIT_MS = 15_000;

interface PendingGen {
  token: number;
  deadline: number;
  // Lines present before the batch, taken from settled data only (null until a
  // refetch in flight at click time lands).
  baseline: Set<string> | null;
  // Set once the deadline's final GET starts; past it the entry is dropped even
  // if that GET never settles.
  finalizeBy: number | null;
}

// Keyed by `${accountId}:${fanId}` at module scope so switching chats (which
// remounts ChatSurface/LinesPicker) preserves a running batch for fan A without
// leaking the disabled state onto fan B. Each POST /lines/generate is a paid
// job, so an entry is only cleared by the generation (token) that created it.
const pendingGens = new Map<string, PendingGen>();
const pendingListeners = new Set<() => void>();
let nextToken = 0;

function notifyPending() {
  for (const fn of pendingListeners) fn();
}

function subscribePending(fn: () => void): () => void {
  pendingListeners.add(fn);
  return () => { pendingListeners.delete(fn); };
}

function clearPending(key: string, token: number) {
  if (pendingGens.get(key)?.token !== token) return;
  pendingGens.delete(key);
  notifyPending();
}

function pruneExpired(now: number) {
  for (const [key, e] of pendingGens) {
    if (now >= (e.finalizeBy ?? e.deadline)) pendingGens.delete(key);
  }
}

export function resetLinesPickerPendingForTest() {
  pendingGens.clear();
  notifyPending();
}

export function pendingGenCountForTest(): number {
  return pendingGens.size;
}

function lineKeys(d: { questions: FanLine[]; teases: FanLine[] }): Set<string> {
  return new Set([...d.questions, ...d.teases].map((l) => `${l.slot}:${l.text}`));
}

export interface LinesPickerProps {
  accountId: string | null;
  fanId: FanId | null;
  onPick: (line: FanLine) => void;
}

export function LinesPicker({ accountId, fanId, onPick }: LinesPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const q = useFanLines(accountId, fanId, open);

  const fanKey = accountId && fanId != null ? `${accountId}:${fanId}` : null;
  const pending = useSyncExternalStore(
    subscribePending,
    () => (fanKey ? pendingGens.get(fanKey) : undefined),
    () => undefined,
  );
  const generating = pending != null;
  const token = pending?.token;

  // While a batch is generating, refetch /lines every 4s until the click-time
  // 120s deadline. At the deadline the entry stays (Generate disabled) until
  // the final GET settles, at most FINAL_WAIT_MS. Depend on q.refetch (stable),
  // not q (new object per render).
  const refetch = q.refetch;
  useEffect(() => {
    if (token == null || !fanKey) return;
    const entry = pendingGens.get(fanKey);
    if (!entry || entry.token !== token || entry.finalizeBy != null) return;
    const tick = () => {
      const now = Date.now();
      if (now >= entry.deadline) {
        if (pendingGens.get(fanKey) === entry) {
          pendingGens.set(fanKey, { ...entry, finalizeBy: now + FINAL_WAIT_MS });
          notifyPending();
        }
        setTimeout(() => clearPending(fanKey, token), FINAL_WAIT_MS);
        void refetch().finally(() => clearPending(fanKey, token));
        return true;
      }
      void refetch();
      return false;
    };
    if (Date.now() >= entry.deadline) {
      tick();
      return;
    }
    const id = setInterval(() => {
      if (tick()) clearInterval(id);
    }, POLL_MS);
    return () => clearInterval(id);
  }, [token, fanKey, refetch]);

  // Stop the spinner once a line not in the settled pre-generate baseline shows
  // up (force_ids replaces the lines, so a non-trivial regen always adds one).
  // A line consumed meanwhile only removes lines, so it never counts.
  const settled = !q.isFetching;
  useEffect(() => {
    if (token == null || !fanKey || !settled || !q.data) return;
    const entry = pendingGens.get(fanKey);
    if (!entry || entry.token !== token) return;
    const cur = lineKeys(q.data);
    if (!entry.baseline) {
      entry.baseline = cur;
      return;
    }
    for (const k of cur) {
      if (!entry.baseline.has(k)) {
        clearPending(fanKey, token);
        return;
      }
    }
  }, [token, fanKey, q.data, settled]);

  const onGenerate = useCallback(async () => {
    // Without loaded lines there is no "before" snapshot, so old lines arriving
    // would look like a landed batch and re-enable Generate mid-job.
    if (!fanKey || !q.data || pendingGens.has(fanKey)) return;
    const now = Date.now();
    pruneExpired(now);
    const genToken = ++nextToken;
    pendingGens.set(fanKey, {
      token: genToken,
      deadline: now + CAP_MS,
      baseline: q.isFetching ? null : lineKeys(q.data),
      finalizeBy: null,
    });
    notifyPending();
    try {
      await q.generate();
    } catch {
      clearPending(fanKey, genToken); // enqueue failed — drop the spinner so it's retryable
    }
  }, [fanKey, q]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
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

  const handleClose = useCallback(() => setOpen(false), []);
  const preload = () => { void linesPickerOverlay.preload(); };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={!fanId}
        onMouseEnter={preload}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setOpen((o) => !o)}
        title="Saved questions + teases for this fan"
        className="px-2 py-1 rounded-md text-xs border border-border text-fg-dim hover:text-fg hover:border-accent disabled:opacity-40 disabled:cursor-not-allowed"
      >
        Lines
      </button>
      {open && (
        <linesPickerOverlay.Overlay
          q={q}
          generating={generating}
          onGenerate={onGenerate}
          onPick={onPick}
          onClose={handleClose}
          fallback={
            <div className="absolute bottom-full mb-2 left-0 w-80 bg-panel border border-border rounded-lg shadow-2xl p-2 z-50 text-xs text-fg-dim">
              Loading…
            </div>
          }
          errorMessage="Couldn't load lines."
          errorClassName="absolute bottom-full mb-2 left-0 w-64 rounded-lg border border-border bg-panel px-3 py-2 text-xs text-fg-dim shadow-2xl z-50 flex items-center justify-between gap-2"
        />
      )}
    </div>
  );
}
