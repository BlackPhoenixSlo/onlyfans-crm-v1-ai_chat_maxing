"use client";

import { useState, type ReactNode, type Ref } from "react";

import { automationLabel } from "@/components/messages/MessageRowGeneric";
import { Badge, Button, Input } from "@/components/ui/primitives";
import { plainWords, type TestFanAction, type TestFanState } from "@/hooks/useTestFan";
import { fmtCents, fmtDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";

const SKIPS = [
  { seconds: 120, label: "+2 min" },
  { seconds: 900, label: "+15 min" },
  { seconds: 3600, label: "+1 h" },
  { seconds: 18000, label: "+5 h" },
];

/** Null when it is not an amount. Which amounts are allowed is the server's to say. */
function toCents(typed: string): number | null {
  const amount = typed.trim().replace(/^\$\s*/, "");
  return /^\d+([.,]\d{1,2})?$/.test(amount) ? Math.round(Number(amount.replace(",", ".")) * 100) : null;
}

function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours > 0 && `${hours} h`, (minutes % 60 > 0 || hours === 0) && `${minutes % 60} min`]
    .filter(Boolean).join(" ");
}

function nextTimer({ pending, clock }: TestFanState): string {
  const next = pending[0];
  if (!next) return "Nothing is waiting.";
  const seconds = (Date.parse(next.run_at) - Date.parse(clock.now)) / 1000;
  const when = seconds < 30 ? "now" : `in ${duration(seconds)}`;
  const more = pending.length > 1 ? ` ${pending.length - 1} more waiting.` : "";
  return `Next: ${automationLabel(next.kind) ?? plainWords(next.kind)} ${when} (${next.label}).${more}`;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={title} className="space-y-2 p-3">
      <h4 className="text-sm font-medium text-fg">{title}</h4>
      {children}
    </div>
  );
}

function TipForm({ locked, onAct }: { locked: boolean; onAct: (action: TestFanAction) => void }) {
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const cents = toCents(amount);
  const isUnreadable = cents == null && amount.trim() !== "";
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!locked && cents != null) onAct({ type: "tip", amount_cents: cents, text: note.trim() });
      }}
    >
      <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
        <label className="space-y-1">
          <span>Tip in $</span>
          <Input
            inputMode="decimal"
            autoComplete="off"
            placeholder="10.00"
            value={amount}
            disabled={locked}
            aria-invalid={isUnreadable}
            aria-describedby="test-fan-tip-hint"
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span>Note (optional)</span>
          <Input autoComplete="off" value={note} disabled={locked} onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
      <p id="test-fan-tip-hint" className="min-h-4 text-warn">
        {isUnreadable && "Use a number like 1000 or 10.50."}
      </p>
      <p>Script Chatter reads the note. AI Chatter only sees the tip.</p>
      <Button type="submit" size="sm" variant="secondary" className="w-full" disabled={locked || cents == null}>
        {cents == null ? "Send a tip" : `Send a ${fmtCents(cents)} tip`}
      </Button>
    </form>
  );
}

export default function TestFanControls({ data, locked, canStartOver, startOverRef, onAct, onStartOver }: {
  data: TestFanState;
  locked: boolean;
  canStartOver: boolean;
  startOverRef: Ref<HTMLButtonElement>;
  onAct: (action: TestFanAction) => void;
  onStartOver: () => void;
}) {
  const { engines, spend, clock } = data;
  const live = engines.filter((engine) => engine.live);
  const offers = data.messages
    .filter((m) => m.direction === "out" && m.price_cents > 0 && !m.is_paid && !m.is_unsent)
    .reverse();
  const lastTip = data.messages.filter((m) => m.tip_cents > 0).at(-1)?.id ?? 0;
  const ahead = duration(clock.offset_s);
  const used = spend.capped ? 100 : Math.min(100, (spend.used_cents / spend.cap_cents) * 100);

  return (
    <section
      aria-label="Test controls"
      className="min-w-0 self-start rounded-xl border border-border divide-y divide-border text-xs text-fg-dim"
    >
      <Group title="Who answers">
        <p>This changes the test only. &ldquo;Live&rdquo; marks who answers your real fans.</p>
        <div className="grid gap-1.5">
          {engines.map(({ key, label, live: isLive }) => (
            <Button
              key={key}
              size="sm"
              variant="secondary"
              aria-pressed={data.engine === key}
              className={cn("justify-between text-left", data.engine === key && "border-accent bg-accent/10")}
              disabled={locked}
              onClick={() => {
                if (data.engine !== key) onAct({ type: "engine", engine: key });
              }}
            >
              <span>{key === "account" && live.length === 1 ? `${label} (${live[0].label})` : label}</span>{" "}
              {isLive && <Badge color="ok">live</Badge>}
            </Button>
          ))}
        </div>
        <p className="min-h-12">{engines.find(({ key }) => key === data.engine)?.reason}</p>
        <div className="grid gap-1.5">
          {engines.filter(({ key }) => key !== "account").map(({ key, label }) => (
            <Button
              key={key}
              size="sm"
              variant="secondary"
              disabled={locked}
              onClick={() => onAct({ type: "run", kind: key })}
            >
              Run {label} now
            </Button>
          ))}
        </div>
        <p>Run now: it looks at the chat without a new message from the fan.</p>
      </Group>

      <Group title="What the fan does">
        <div className="h-28 overflow-y-auto">
          {offers.length === 0 ? (
            <p>When the automation sends a paid message, the fan can unlock it here.</p>
          ) : (
            <ul className="space-y-1.5">
              {offers.map((message) => {
                const action = `Unlock for ${fmtCents(message.price_cents)}`;
                const text = message.text || "Message without text";
                return (
                  <li key={message.id} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{text}</span>
                    <Button
                      size="sm"
                      className="shrink-0"
                      aria-label={`${action}: ${text}`}
                      disabled={locked}
                      onClick={() => onAct({ type: "unlock", message_id: message.id, seeded_at: data.seeded_at })}
                    >
                      {action}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {/* A tip which arrived empties the form, one which did not stays. */}
        <TipForm key={lastTip} locked={locked} onAct={onAct} />
      </Group>

      <Group title="Skip time">
        <div>
          <p className="text-fg">{fmtDateTime(clock.now)}</p>
          <p>{clock.offset_s < 30 ? "Same as the real time" : `${ahead} ahead`}</p>
        </div>
        <p className="min-h-12 break-words">{nextTimer(data)}</p>
        <div className="grid grid-cols-2 gap-1.5">
          {SKIPS.map(({ seconds, label }) => (
            <Button
              key={seconds}
              size="sm"
              variant="secondary"
              disabled={locked}
              onClick={() => onAct({ type: "skip-time", seconds })}
            >
              {label}
            </Button>
          ))}
        </div>
      </Group>

      <Group title="Today's test budget">
        <p className="text-fg">{fmtCents(spend.used_cents)} of {fmtCents(spend.cap_cents)} used today</p>
        <div
          role="meter"
          aria-label="Test budget used today"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(used)}
          className="h-1.5 overflow-hidden rounded-full bg-bg-elev-2"
        >
          <div className={cn("h-full", spend.capped ? "bg-warn" : "bg-accent")} style={{ width: `${used}%` }} />
        </div>
        <p>This is an estimate. The real cost is usually lower.</p>
      </Group>

      <div className="p-3">
        <Button
          ref={startOverRef}
          size="sm"
          variant="secondary"
          className="w-full"
          disabled={!canStartOver}
          onClick={onStartOver}
        >
          Start over
        </Button>
      </div>
    </section>
  );
}
