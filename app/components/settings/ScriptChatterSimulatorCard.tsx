"use client";

import { useState } from "react";
import { Play } from "lucide-react";

import { Badge, Button, Card, Input } from "@/components/ui/primitives";
import type { SimulateScriptInput, SimulateScriptResult } from "@/hooks/useScriptChatter";

function fmtUsd(cents: number): string {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

interface Props {
  activeSeriesKey: string | null;
  pending: boolean;
  result: SimulateScriptResult | undefined;
  error: string | null;
  onSimulate: (input: SimulateScriptInput) => void;
}

export default function ScriptChatterSimulatorCard({
  activeSeriesKey,
  pending,
  result,
  error,
  onSimulate,
}: Props) {
  const [simText, setSimText] = useState("yes show me babe");
  const [simPhase, setSimPhase] = useState("QUALIFY");
  const [simStepPos, setSimStepPos] = useState("1");
  const [simOpenKey, setSimOpenKey] = useState("");
  const [simOpenPrice, setSimOpenPrice] = useState("0");
  const [simBudget, setSimBudget] = useState("");
  const [simDetourSubject, setSimDetourSubject] = useState("");
  const [simP15Stock, setSimP15Stock] = useState(true);
  const [simP15InviteOpen, setSimP15InviteOpen] = useState(false);
  const [simIntentPreset, setSimIntentPreset] = useState("accept_offer");
  const [simJevDown, setSimJevDown] = useState(false);

  const handleRun = () => {
    onSimulate({
      fan_text: simText,
      phase: simPhase,
      step_position: Math.max(1, Number(simStepPos) || 1),
      series_key: activeSeriesKey,
      open_offer_step_key: simOpenKey.trim() || null,
      open_offer_price_cents: Math.max(0, Math.round((Number(simOpenPrice) || 0) * 100)),
      budget_cents: simBudget.trim() ? Math.max(0, Math.round(Number(simBudget) * 100)) : null,
      detour_subject: simDetourSubject.trim() || null,
      p15_has_bonus_stock: simP15Stock,
      p15_invite_open: simP15InviteOpen,
      intent_preset: simIntentPreset,
      jev_unavailable: simJevDown,
    });
  };

  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">Test it — Offline Preset Simulator</h3>
          <p className="text-xs text-fg-dim">
            Runs the pure FSM + deterministic offline writer with zero Jev/LLM spend and zero DB writes. Choose an intent preset below; fan text is still parsed for emergency opt-outs and dollar budgets.
          </p>
        </div>
        <Badge color="muted">offline preset · $0</Badge>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
        <label className="sm:col-span-2 space-y-1">
          <span className="text-fg-dim">Fan message (checked for opt-outs &amp; dollar amounts)</span>
          <Input
            value={simText}
            onChange={(e) => setSimText(e.target.value)}
            placeholder="e.g. yes show me, or only have $20, or stop messaging me"
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Phase</span>
          <select
            className="w-full bg-bg border border-border rounded-lg px-3 py-2 text-sm max-md:py-2.5 max-md:text-base max-md:min-h-11"
            value={simPhase}
            onChange={(e) => setSimPhase(e.target.value)}
          >
            <option value="QUALIFY">QUALIFY</option>
            <option value="OFFER_OPEN">OFFER_OPEN</option>
            <option value="RECOVERY">RECOVERY</option>
            <option value="POST_BUY">POST_BUY</option>
            <option value="DETOUR">DETOUR</option>
            <option value="CLOSED">CLOSED</option>
            <option value="HOLD_HUMAN">HOLD_HUMAN</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Step position</span>
          <Input
            type="number"
            min={1}
            value={simStepPos}
            onChange={(e) => setSimStepPos(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Open offer step key</span>
          <Input
            value={simOpenKey}
            onChange={(e) => setSimOpenKey(e.target.value)}
            placeholder="(none)"
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Open offer price ($)</span>
          <Input
            type="number"
            min={0}
            value={simOpenPrice}
            onChange={(e) => setSimOpenPrice(e.target.value)}
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Budget cap ($)</span>
          <Input
            type="number"
            min={0}
            value={simBudget}
            onChange={(e) => setSimBudget(e.target.value)}
            placeholder="(none)"
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Detour subject (P14)</span>
          <Input
            value={simDetourSubject}
            onChange={(e) => setSimDetourSubject(e.target.value)}
            placeholder="e.g. tattoos"
          />
        </label>
        <label className="space-y-1">
          <span className="text-fg-dim">Intent preset (simulates Jev)</span>
          <select
            className="w-full bg-bg border border-border rounded-lg px-3 py-2 text-sm max-md:py-2.5 max-md:text-base max-md:min-h-11"
            value={simIntentPreset}
            disabled={simJevDown}
            onChange={(e) => setSimIntentPreset(e.target.value)}
          >
            <option value="accept_offer">accept_offer</option>
            <option value="heat">heat (horny/eager)</option>
            <option value="positive_after_buy">positive_after_buy</option>
            <option value="wants_content">wants_content</option>
            <option value="budget_objection">budget_objection</option>
            <option value="soft_pass">soft_pass</option>
            <option value="content_question">content_question</option>
            <option value="farewell">farewell</option>
            <option value="bot_accusation">bot_accusation</option>
            <option value="hard_stop">hard_stop</option>
            <option value="continue_chat">continue_chat</option>
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-xs">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={simP15Stock}
            onChange={(e) => setSimP15Stock(e.target.checked)}
          />
          P15 unseen bonus stock available
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={simP15InviteOpen}
            onChange={(e) => setSimP15InviteOpen(e.target.checked)}
          />
          P15 next-round invite open
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={simJevDown}
            onChange={(e) => setSimJevDown(e.target.checked)}
          />
          Simulate Jev outage
        </label>
        <Button size="sm" variant="primary" disabled={pending} onClick={handleRun}>
          <Play size={14} />
          {pending ? "Simulating…" : "Test it"}
        </Button>
      </div>

      {error && (
        <div className="text-xs text-err rounded border border-err/40 bg-err/10 px-3 py-2">{error}</div>
      )}

      {result && (
        <div className="rounded-lg border border-border bg-bg p-3 space-y-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge color="ok">{result.action}</Badge>
            <Badge color="muted">
              {result.phase_before} &rarr; {result.phase_after}
            </Badge>
            {result.price_cents > 0 && (
              <Badge color="warn">PPV {fmtUsd(result.price_cents)}</Badge>
            )}
            <span className="text-fg-dim">
              intent: <b>{result.intent || "—"}</b> · reason: <code>{result.reason}</code>
              {result.intent_preset_used ? ` · preset: ${result.intent_preset_used}` : ""}
            </span>
          </div>
          {result.reply_text ? (
            <div className="rounded border border-border/70 bg-bg-elev-1 px-2.5 py-2 text-sm text-fg">
              {result.reply_text}
            </div>
          ) : (
            <div className="text-fg-dim">(No outbound message for this action.)</div>
          )}
        </div>
      )}
    </Card>
  );
}
