"use client";

/**
 * LinesPicker — composer button that surfaces a fan's saved questions + teases
 * (gen_info's Q1-3 / Tease1-3). Clicking a line INSERTS it into the composer (the
 * chatter can tweak before sending); the composer consumes (deletes) that line from
 * the DB once the message is actually sent, so it's never offered twice.
 *
 * Opens UPWARD (the composer sits at the bottom of the chat). Closes on outside
 * click. Fetches only while open.
 */

import type { FanLine, useFanLines } from "@/hooks/useFanLines";

export function LinesPickerPopover({
  q,
  generating,
  onGenerate,
  onPick,
  onClose,
}: {
  q: ReturnType<typeof useFanLines>;
  generating: boolean;
  onGenerate: () => void;
  onPick: (line: FanLine) => void;
  onClose: () => void;
}) {
  const questions = q.data?.questions ?? [];
  const teases = q.data?.teases ?? [];
  const empty = !q.isLoading && questions.length === 0 && teases.length === 0;

  const item = (l: FanLine) => (
    <button
      key={l.slot}
      type="button"
      onClick={() => {
        onPick(l);
        onClose();
      }}
      className="block w-full text-left px-2 py-1.5 rounded hover:bg-bg-elev-1 whitespace-pre-wrap leading-snug"
    >
      {l.text}
    </button>
  );

  return (
    <div className="absolute bottom-full mb-2 left-0 w-80 max-h-80 overflow-y-auto bg-panel border border-border rounded-lg shadow-2xl p-2 z-50 text-xs">
          {q.isLoading && <div className="text-fg-dim p-2">Loading…</div>}
          {empty && (
            <div className="text-fg-dim p-2">
              No saved lines yet — hit “Generate new batch” below.
            </div>
          )}
          {questions.length > 0 && (
            <div className="text-fg-dim uppercase tracking-wide text-[10px] px-1 pt-1 pb-0.5">
              Questions
            </div>
          )}
          {questions.map(item)}
          {teases.length > 0 && (
            <div className="text-fg-dim uppercase tracking-wide text-[10px] px-1 pt-2 pb-0.5">
              Teases
            </div>
          )}
          {teases.map(item)}
          {/* Generate a fresh batch on demand (force_ids gen_info). Lines land
              async on the executor tick, so we poll + show a generating state. */}
          {!q.isLoading && (
            <div className="border-t border-border mt-1 pt-1">
              <button
                type="button"
                disabled={generating || !q.data}
                onClick={onGenerate}
                className="block w-full text-left px-2 py-1.5 rounded text-accent hover:bg-bg-elev-1 disabled:opacity-60 disabled:cursor-default"
              >
                {generating ? "Generating new batch…" : "↻ Generate new batch"}
              </button>
              {generating && (
                <div className="text-fg-dim px-2 pb-1 text-[10px] leading-snug">
                  Mining the latest messages — new lines appear here shortly.
                </div>
              )}
            </div>
          )}
        </div>
  );
}
