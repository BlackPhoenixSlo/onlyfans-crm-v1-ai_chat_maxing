"use client";

import { memo, useEffect, useMemo, useState } from "react";

export function isFutureSchedule(value: string): boolean {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}

export const ComposerScheduleRow = memo(function ComposerScheduleRow({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [, setLapseTick] = useState(0);
  const minStr = useMemo(() => toLocalInput(new Date()), []);
  const isFuture = isFutureSchedule(value);

  // Re-render the hint the moment the chosen time lapses.
  useEffect(() => {
    if (!isFuture) return;
    const delay = new Date(value).getTime() - Date.now();
    const id = window.setTimeout(
      () => setLapseTick((t) => t + 1),
      Math.min(2_147_483_647, delay + 50),
    );
    return () => window.clearTimeout(id);
  }, [value, isFuture]);

  return (
    <div
      style={{ contain: "layout paint" }}
      className="flex items-center gap-2 bg-bg/60 border border-border rounded-lg px-2.5 py-1.5 flex-wrap"
    >
      <span className="text-xs text-fg-dim">Send at</span>
      <input
        type="datetime-local"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        min={minStr}
        className="bg-transparent border-0 px-1 py-0.5 text-base md:text-sm focus:outline-none"
      />
      <div className="flex items-center gap-1">
        {[5, 10, 15, 30, 60].map((mins) => (
          <button
            key={mins}
            type="button"
            onClick={() => onChange(toLocalInput(new Date(Date.now() + mins * 60_000)))}
            className="text-[10px] px-1.5 py-0.5 rounded border border-border text-fg-dim hover:text-fg hover:bg-bg-elev-1"
            title={`Send in ${mins} minutes`}
          >
            +{mins}m
          </button>
        ))}
        {value && (
          <button
            type="button"
            onClick={() => onChange("")}
            className="text-[10px] px-1.5 py-0.5 rounded text-fg-dim hover:text-fg"
            title="Clear"
          >
            ✕
          </button>
        )}
      </div>
      <span className="ml-auto text-[10px] text-fg-dim">
        {value
          ? isFuture
            ? describeSchedule(value)
            : "Pick a future time"
          : "Pick a date/time or use a preset"}
      </span>
    </div>
  );
});

/** datetime-local needs `YYYY-MM-DDTHH:MM` in local time (no Z). */
export function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Describe the schedule in plain English. Both ranges are server-side now and
 *  survive reload; short delays (≤ 15 min) ride our executor queue, longer ones
 *  OF's native queue. */
function describeSchedule(value: string): string {
  const d = new Date(value);
  const deltaMs = d.getTime() - Date.now();
  if (deltaMs <= 15 * 60 * 1000) {
    const mins = Math.max(1, Math.round(deltaMs / 60_000));
    return `Sending in ${mins} min (scheduled)`;
  }
  return `Queued for ${d.toLocaleString()}`;
}
