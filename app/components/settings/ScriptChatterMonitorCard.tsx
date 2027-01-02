"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";

import { Badge, Button, Card } from "@/components/ui/primitives";
import type { ChargebackMonitor, ScriptChatterMonitorResponse } from "@/hooks/useScriptChatter";
import { scrollToError } from "@/lib/scrollToError";

function fmtUsd(cents: number): string {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function fmtPct(rate: number): string {
  return `${(Number(rate || 0) * 100).toFixed(2)}%`;
}

interface Props {
  cb: ChargebackMonitor;
  monitor: ScriptChatterMonitorResponse | undefined;
  pausePending: boolean;
  resumePending: boolean;
  settleBonusPending?: boolean;
  actionError: string | null;
  onRefresh: () => void;
  onPauseFan: (fanId: number) => void;
  onResumeFan: (fanId: number) => void;
  onSettleBonus?: (fanId: number, entryMsgId: number) => void;
}

export default function ScriptChatterMonitorCard({
  cb,
  monitor,
  pausePending,
  resumePending,
  settleBonusPending = false,
  actionError,
  onRefresh,
  onPauseFan,
  onResumeFan,
  onSettleBonus,
}: Props) {
  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium">Monitor &amp; Same-Cohort Chargeback Guard</h3>
          {cb.alert_triggered && (
            <Badge color="err">
              <AlertTriangle size={12} className="inline mr-1" />
              CB Alert
            </Badge>
          )}
        </div>
        <Button size="sm" variant="secondary" onClick={onRefresh}>
          <RefreshCw size={13} />
          Refresh
        </Button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
        <div className="rounded-lg border border-border p-2.5">
          <div className="text-fg-dim">30d Same-Cohort CB (Script PPVs)</div>
          <div className="text-base font-semibold text-fg">{fmtPct(cb.window_30d.rate)}</div>
          <div className="text-fg-dim">
            {fmtUsd(cb.window_30d.charged_back_cents)} / {fmtUsd(cb.window_30d.original_gross_cents)} (
            {cb.window_30d.chargedback_tx_count}/{cb.window_30d.cohort_tx_count} tx)
          </div>
        </div>
        <div className="rounded-lg border border-border p-2.5">
          <div className="text-fg-dim">60d Same-Cohort CB (Script PPVs)</div>
          <div className="text-base font-semibold text-fg">{fmtPct(cb.window_60d.rate)}</div>
          <div className="text-fg-dim">
            {fmtUsd(cb.window_60d.charged_back_cents)} / {fmtUsd(cb.window_60d.original_gross_cents)} (
            {cb.window_60d.chargedback_tx_count}/{cb.window_60d.cohort_tx_count} tx)
          </div>
        </div>
        <div className="rounded-lg border border-border p-2.5">
          <div className="text-fg-dim">Tracked Fans / Open Offers (Account-wide)</div>
          <div className="text-base font-semibold text-fg">
            {monitor?.summary.tracked_fans ?? 0} / {monitor?.summary.open_offers ?? 0}
          </div>
          <div className="text-fg-dim">
            Hold Human: {monitor?.summary.hold_human ?? 0} · P15 Owed: {monitor?.summary.p15_owed ?? 0}
          </div>
        </div>
        <div className="rounded-lg border border-border p-2.5">
          <div className="text-fg-dim">Aggressive Flag Status</div>
          <div className="text-base font-semibold text-fg">
            {cb.aggressive_sales_active
              ? "Active"
              : cb.aggressive_auto_paused
                ? "Auto-Paused"
                : "Off"}
          </div>
          <div className="text-fg-dim">
            Threshold: {fmtPct(cb.threshold_rate)}
            {cb.aggressive_auto_pause_reason ? ` · ${cb.aggressive_auto_pause_reason}` : ""}
          </div>
        </div>
      </div>

      {actionError && (
        <div ref={scrollToError} className="text-xs rounded-md px-3 py-2 border border-err/40 bg-err/10 text-err">{actionError}</div>
      )}

      {(monitor?.fans.length ?? 0) > 0 && (
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-fg-dim">Active fan states (latest 50)</div>
          {monitor!.fans.map((f) => (
            <div
              key={f.fan_id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="font-medium text-fg">{f.display_name}</span>
                <span className="text-fg-dim">#{f.fan_id}</span>
                <Badge color={f.phase === "HOLD_HUMAN" ? "warn" : f.phase === "DETOUR" ? "ok" : "muted"}>
                  {f.phase}
                </Badge>
                {f.active_series_key && (
                  <span className="text-fg-dim">
                    {f.active_series_key} v{f.active_script_version} · step {f.step_position}
                  </span>
                )}
                {f.open_offer_price_cents > 0 && (
                  <Badge color="ok">open {fmtUsd(f.open_offer_price_cents)}</Badge>
                )}
                {f.p15_owed_entry_msg_id && (
                  <Badge color="warn">
                    P15 bonus owed{(f.p15_owed_count ?? 1) > 1 ? ` (${f.p15_owed_count})` : ""}
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {f.p15_owed_entry_msg_id && onSettleBonus && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={settleBonusPending}
                    onClick={() => onSettleBonus(f.fan_id, f.p15_owed_entry_msg_id!)}
                  >
                    Bonus sent
                  </Button>
                )}
                {f.phase === "HOLD_HUMAN" ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={resumePending}
                    onClick={() => onResumeFan(f.fan_id)}
                  >
                    Resume
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={pausePending}
                    onClick={() => onPauseFan(f.fan_id)}
                  >
                    Hold
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {(monitor?.decisions.length ?? 0) > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-fg-dim">Recent decisions</div>
          <div className="max-h-52 overflow-y-auto space-y-1 pr-1">
            {monitor!.decisions.slice(0, 15).map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center gap-2 rounded border border-border/60 px-2.5 py-1 text-[11px]"
              >
                <Badge color="muted">{d.action}</Badge>
                <span className="text-fg-dim">fan #{d.fan_id}</span>
                <span>
                  {d.phase_before ?? "—"} &rarr; {d.phase_after ?? "—"}
                </span>
                {d.price_cents > 0 && <Badge color="ok">{fmtUsd(d.price_cents)}</Badge>}
                <span className="text-fg-dim truncate">{d.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
