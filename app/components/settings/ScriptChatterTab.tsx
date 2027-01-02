"use client";

import { useEffect, useRef, useState } from "react";
import { Save, ScrollText, Shield } from "lucide-react";

import ScriptChatterMonitorCard from "@/components/settings/ScriptChatterMonitorCard";
import ScriptChatterSequenceCard, { thinVaultText } from "@/components/settings/ScriptChatterSequenceCard";
import ScriptChatterSimulatorCard from "@/components/settings/ScriptChatterSimulatorCard";
import { Badge, Button, Card, Input } from "@/components/ui/primitives";
import {
  useArchiveScriptSequence,
  useDraftScriptFromVault,
  usePauseScriptFan,
  usePublishScriptSequence,
  useRebuildScriptFromVault,
  useResumeScriptFan,
  useSaveScriptChatterConfig,
  useScriptChatterConfig,
  useScriptChatterMonitor,
  useScriptSequences,
  useSettleP15Bonus,
  useSimulateScriptTurn,
  useSwitchReplyOwner,
  type AutoScriptStatus,
  type ReplyOwnerMode,
  type ScriptChatterConfig,
  type ScriptChatterConfigPatch,
} from "@/hooks/useScriptChatter";
import { RelayError } from "@/lib/relay";
import { scrollToError } from "@/lib/scrollToError";

const OWNER_OPTIONS: Array<{ key: ReplyOwnerMode; label: string; hint: string }> = [
  { key: "legacy", label: "Legacy (AI Chatter)", hint: "Default AI Chatter owns every fan." },
  { key: "split", label: "Split (A/B)", hint: "Pilot allowlist or 50/50 deterministic cohort." },
  { key: "script", label: "Script Chatter (Full)", hint: "Script Chatter owns every fan; legacy parked." },
  { key: "draining", label: "Draining", hint: "No new chat; settles open offers & paid bonuses." },
  { key: "off", label: "Off", hint: "Both chat engines paused." },
];

type SplitMode = "pilot" | "cohort";

function fmtUsd(cents: number): string {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function fmtPct(rate: number): string {
  return `${(Number(rate || 0) * 100).toFixed(2)}%`;
}

function parseIdList(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function actionFailed(what: string, err: unknown): string {
  const status = err instanceof RelayError ? err.status : 0;
  if (status === 404) return `${what} It is no longer there. Refresh the page.`;
  if (status === 409) return `${what} The bot was busy with it at the same moment. Please try again.`;
  const why = status < 500 && err instanceof Error ? err.message : "";
  return `${what} Please try again.${why ? ` (${why})` : ""}`;
}

function autoScriptNotice(auto: AutoScriptStatus | undefined): string | null {
  if (!auto) return null;
  if (auto.status === "vault_too_thin") {
    return `${thinVaultText(auto)} You can still switch Script Chatter on: it chats without selling, and builds a script by itself once the vault has enough.`;
  }
  if (auto.status === "no_active_script") {
    return "No script is active, and one will not be built automatically again. Use “Build from vault” below to make a new one.";
  }
  if (auto.status === "error") {
    return `There is a problem with the automatic script: ${auto.reason || "it could not be checked."}`;
  }
  if (auto.stale_steps > 0) {
    const skipped = auto.stale_steps === 1 ? "1 step of the active script is" : `${auto.stale_steps} steps of the active script are`;
    return `${skipped} skipped because the media can no longer be used. Edit the script below, or use “Build from vault” to make a new one.`;
  }
  return null;
}

export default function ScriptChatterTab({ accountId, onOpenTestFan }: {
  accountId: string | null;
  onOpenTestFan?: () => void;
}) {
  const cfgQ = useScriptChatterConfig(accountId);
  const saveM = useSaveScriptChatterConfig(accountId);
  const ownerM = useSwitchReplyOwner(accountId);
  const [showArchived, setShowArchived] = useState(false);
  const seqQ = useScriptSequences(accountId, showArchived);
  const draftM = useDraftScriptFromVault(accountId);
  const publishM = usePublishScriptSequence(accountId);
  const rebuildM = useRebuildScriptFromVault(accountId);
  const archiveM = useArchiveScriptSequence(accountId);
  const simM = useSimulateScriptTurn(accountId);
  const monQ = useScriptChatterMonitor(accountId, cfgQ.data?.reply_owner);
  const pauseM = usePauseScriptFan(accountId);
  const resumeM = useResumeScriptFan(accountId);
  const settleBonusM = useSettleP15Bonus(accountId);

  const [draft, setDraft] = useState<ScriptChatterConfig | null>(null);
  const [dirtyKeys, setDirtyKeys] = useState<Set<string>>(() => new Set());
  const [ackCbPause, setAckCbPause] = useState(false);
  const lastPauseAtRef = useRef<string | null>(null);
  const editedSinceSaveRef = useRef<Set<string>>(new Set());
  const [splitMode, setSplitMode] = useState<SplitMode>("cohort");
  const [pilotText, setPilotText] = useState("");
  const [forceRollback, setForceRollback] = useState(false);
  const [ownerMsg, setOwnerMsg] = useState<string | null>(null);
  const [archiveErr, setArchiveErr] = useState<string | null>(null);
  const [fanErr, setFanErr] = useState<string | null>(null);
  const isDirty = dirtyKeys.size > 0;

  useEffect(() => {
    if (!cfgQ.data?.config) return;
    const cfg = cfgQ.data.config;
    const incomingPauseAt = cfg.aggressive_auto_paused_at ?? null;
    const newServerPause = Boolean(incomingPauseAt && incomingPauseAt !== lastPauseAtRef.current);
    lastPauseAtRef.current = incomingPauseAt;
    if (newServerPause) {
      setAckCbPause(false);
      setDirtyKeys((prev) => {
        if (!prev.has("aggressive_sales_flag")) return prev;
        const next = new Set(prev);
        next.delete("aggressive_sales_flag");
        return next;
      });
    }
    setDraft((prev) => {
      if (!prev || dirtyKeys.size === 0) return cfg;
      // Merge server-updated non-dirty fields (e.g. `enabled` flipped by owner switch
      // or persisted CB auto-pause) while preserving every field the user edited!
      const merged: Record<string, unknown> = { ...cfg };
      for (const k of dirtyKeys) {
        if (newServerPause && k === "aggressive_sales_flag") continue;
        if (k === "custom_captions.urgency" || k === "custom_captions.game") {
          const slot = k.split(".")[1] as "urgency" | "game";
          const baseCaps = { ...((merged.custom_captions as ScriptChatterConfig["custom_captions"]) ?? cfg.custom_captions) };
          baseCaps[slot] = prev.custom_captions?.[slot] ?? "";
          merged.custom_captions = baseCaps;
        } else if (k in prev) {
          merged[k] = prev[k as keyof ScriptChatterConfig];
        }
      }
      return merged as unknown as ScriptChatterConfig;
    });
    if (!dirtyKeys.has("pilot_allowlist")) {
      if (cfg.pilot_allowlist == null) {
        setSplitMode("cohort");
        setPilotText("");
      } else {
        setSplitMode("pilot");
        setPilotText((cfg.pilot_allowlist ?? []).join(", "));
      }
    }
  }, [cfgQ.data, dirtyKeys]);

  if (!accountId) {
    return <div className="text-sm text-fg-dim">Pick an account above.</div>;
  }
  if (cfgQ.isError && !cfgQ.data) {
    return (
      <Card className="p-4 space-y-2 border-err/40">
        <div className="text-sm font-medium text-err">Could not load Script Chatter settings</div>
        <div className="text-xs text-fg-dim">{cfgQ.error?.message || "Unknown error"}</div>
        <Button size="sm" variant="secondary" onClick={() => void cfgQ.refetch()}>
          Retry
        </Button>
      </Card>
    );
  }
  if (cfgQ.isLoading || !draft) {
    return <div className="text-sm text-fg-dim">Loading Script Chatter…</div>;
  }

  const data = cfgQ.data!;
  const cb = monQ.data?.cb_monitor ?? data.cb_monitor;
  const autoNotice = autoScriptNotice(data.auto_script);
  const nothingActive = ["no_active_script", "ready", "vault_too_thin"].includes(data.auto_script?.status ?? "");
  const sequences = seqQ.data?.sequences ?? [];
  const publishedSeriesKeys = Array.from(
    new Set(sequences.filter((s) => s.status === "published").map((s) => s.series_key)),
  );

  const markDirty = (...keys: string[]) => {
    for (const k of keys) editedSinceSaveRef.current.add(k);
    setDirtyKeys((prev) => {
      const next = new Set(prev);
      for (const k of keys) next.add(k);
      return next;
    });
  };

  const patchDraft = (patch: Partial<ScriptChatterConfig>) => {
    markDirty(...Object.keys(patch));
    if (patch.aggressive_sales_flag === true && (cb.aggressive_auto_paused || Boolean(draft.aggressive_auto_paused_at))) {
      setAckCbPause(true);
    } else if (patch.aggressive_sales_flag === false) {
      setAckCbPause(false);
    }
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const patchCaption = (slot: "urgency" | "game", val: string) => {
    markDirty(`custom_captions.${slot}`);
    setDraft((prev) =>
      prev
        ? { ...prev, custom_captions: { ...prev.custom_captions, [slot]: val } }
        : prev,
    );
  };

  const buildSplitPayload = () => ({
    pilot_allowlist: splitMode === "cohort" ? null : parseIdList(pilotText),
    split_ratio: Number.isFinite(draft.split_ratio) ? Math.min(0.95, Math.max(0.05, draft.split_ratio)) : 0.5,
    experiment_id: (draft.experiment_id || "default").trim() || "default",
  });

  const handleSave = () => {
    const values: ScriptChatterConfig = { ...draft, ...buildSplitPayload() };
    const config: ScriptChatterConfigPatch = Object.fromEntries(
      Object.entries(values).filter(([k]) => dirtyKeys.has(k)),
    );
    for (const slot of ["urgency", "game"] as const) {
      if (dirtyKeys.has(`custom_captions.${slot}`)) {
        config.custom_captions = { ...config.custom_captions, [slot]: draft.custom_captions?.[slot] ?? "" };
      }
    }
    editedSinceSaveRef.current = new Set();
    saveM.mutate(
      { config, acknowledge_cb_pause: ackCbPause },
      {
        onSuccess: () => {
          const edited = editedSinceSaveRef.current;
          setDirtyKeys(new Set(edited));
          if (!edited.has("aggressive_sales_flag")) setAckCbPause(false);
        },
      },
    );
  };

  const handleOwnerSwitch = (target: ReplyOwnerMode) => {
    setOwnerMsg(null);
    const splitFields = buildSplitPayload();
    ownerM.mutate(
      {
        target_owner: target,
        ...(target === "split" ? splitFields : {}),
        force: forceRollback,
      },
      {
        onSuccess: (res) => {
          setOwnerMsg(
            `Switched to ${String(res.reply_owner ?? target)} (epoch ${String(res.reply_epoch ?? "")}).`,
          );
        },
        onError: (err) => {
          setOwnerMsg(err instanceof Error ? err.message : "Switch failed");
        },
      },
    );
  };

  return (
    <div className="space-y-4">
      {onOpenTestFan && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-fg-dim">See how it answers before your real fans do.</p>
          <Button size="sm" variant="secondary" onClick={onOpenTestFan}>Open the test fan</Button>
        </div>
      )}
      {/* ── Card 1: Ownership & Rollout Switch ── */}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ScrollText size={16} className="text-accent" />
          <h3 className="text-sm font-medium">Script Chatter — Sibling Engine Ownership</h3>
          <div className="flex-1" />
          <Badge color={data.reply_owner === "script" || data.reply_owner === "split" ? "ok" : "muted"}>
            owner: {data.reply_owner}
          </Badge>
          <Badge color="muted">epoch {data.reply_epoch}</Badge>
          <Badge color={data.rule_enabled ? "ok" : "muted"}>
            {data.rule_enabled ? "rule ON" : "rule OFF"}
          </Badge>
        </div>

        <p className="text-xs text-fg-dim">
          Runs alongside <b>AI Chatter</b> without altering its saved prompts or defaults.
          Switch to <b>Split (A/B)</b> for a pilot allowlist or deterministic 50/50 cohort, or{" "}
          <b>Script Chatter (Full)</b> to park legacy chat rules cleanly.
        </p>

        <div className="flex flex-wrap gap-2">
          {OWNER_OPTIONS.map((opt) => {
            const active = data.reply_owner === opt.key;
            return (
              <Button
                key={opt.key}
                size="sm"
                variant={active ? "primary" : "secondary"}
                disabled={ownerM.isPending}
                onClick={() => handleOwnerSwitch(opt.key)}
                title={opt.hint}
              >
                {opt.label}
              </Button>
            );
          })}
        </div>

        {autoNotice && (
          <div
            data-testid="auto-script-notice"
            className={`text-xs rounded-md px-3 py-2 border ${
              data.auto_script?.status === "error"
                ? "border-err/40 bg-err/10 text-err"
                : "border-warn/40 bg-warn/10 text-warn"
            }`}
          >
            {autoNotice}
          </div>
        )}

        {/* Split mode configuration */}
        <div className="rounded-lg border border-border p-3 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <span className="font-medium text-fg">Split (A/B) targeting:</span>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name={`split-mode-${accountId}`}
                checked={splitMode === "cohort"}
                onChange={() => {
                  markDirty("pilot_allowlist");
                  setSplitMode("cohort");
                }}
              />
              50/50 Cohort (hash split)
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name={`split-mode-${accountId}`}
                checked={splitMode === "pilot"}
                onChange={() => {
                  markDirty("pilot_allowlist");
                  setSplitMode("pilot");
                }}
              />
              Pilot allowlist (specific fan IDs)
            </label>
          </div>

          {splitMode === "cohort" ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-fg-dim">Script Chatter share (%)</span>
                <Input
                  type="number"
                  min={5}
                  max={95}
                  step={5}
                  value={Math.round((draft.split_ratio ?? 0.5) * 100)}
                  onChange={(e) =>
                    patchDraft({
                      split_ratio: Math.min(0.95, Math.max(0.05, (Number(e.target.value) || 50) / 100)),
                    })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="text-fg-dim">Experiment ID (change to start a fresh cohort)</span>
                <Input
                  value={draft.experiment_id ?? "default"}
                  onChange={(e) => patchDraft({ experiment_id: e.target.value })}
                  placeholder="default"
                />
              </label>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-fg-dim">
                  Pilot fan IDs (comma-separated; empty assigns no new fans — change Experiment ID to reset sticky cohorts)
                </span>
                <Input
                  value={pilotText}
                  onChange={(e) => {
                    markDirty("pilot_allowlist");
                    setPilotText(e.target.value);
                  }}
                  placeholder="e.g. 12345678, 87654321"
                />
              </label>
              <label className="space-y-1">
                <span className="text-fg-dim">Experiment ID (change to start a fresh cohort)</span>
                <Input
                  value={draft.experiment_id ?? "default"}
                  onChange={(e) => patchDraft({ experiment_id: e.target.value })}
                  placeholder="default"
                />
              </label>
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-fg-dim pt-0.5">
            <input
              type="checkbox"
              checked={forceRollback}
              onChange={(e) => setForceRollback(e.target.checked)}
            />
            Force rollback even if script offers or paid bonuses are still open
          </label>
        </div>

        {ownerMsg && (
          <div
            ref={ownerM.isError ? scrollToError : undefined}
            className={`text-xs rounded-md px-3 py-2 border ${
              ownerM.isError
                ? "border-err/40 bg-err/10 text-err"
                : "border-accent/30 bg-accent/5 text-fg"
            }`}
          >
            {ownerMsg}
          </div>
        )}
      </Card>

      {/* ── Card 2: Core Settings, P14 Detours, P15 Mystery Box & P13 Controls ── */}
      <Card className="p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium">Engine Settings, P14 Detours, P15 Mystery Box &amp; P13</h3>
            {isDirty && <Badge color="warn">Unsaved</Badge>}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => patchDraft({ enabled: e.target.checked })}
            />
            Enabled
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-fg-dim">Active series key</span>
            <Input
              list="script-series-keys"
              value={draft.active_series_key ?? ""}
              onChange={(e) => patchDraft({ active_series_key: e.target.value || null })}
              placeholder="e.g. welcome"
            />
            <datalist id="script-series-keys">
              {publishedSeriesKeys.map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
          </label>
          <label className="space-y-1">
            <span className="text-fg-dim">Max replies / tick</span>
            <Input
              type="number"
              min={1}
              max={50}
              value={draft.max_replies_per_tick}
              onChange={(e) => patchDraft({ max_replies_per_tick: Number(e.target.value) || 8 })}
            />
          </label>
          <label className="space-y-1">
            <span className="text-fg-dim">Min / Max PPV ($)</span>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={3}
                value={Math.round(draft.price_min_cents / 100)}
                onChange={(e) =>
                  patchDraft({
                    price_min_cents: Math.max(300, Math.round((Number(e.target.value) || 3) * 100)),
                  })
                }
              />
              <span className="text-fg-dim">–</span>
              <Input
                type="number"
                min={3}
                value={Math.round(draft.price_max_cents / 100)}
                onChange={(e) =>
                  patchDraft({
                    price_max_cents: Math.max(300, Math.round((Number(e.target.value) || 200) * 100)),
                  })
                }
              />
            </div>
          </label>
          <label className="space-y-1">
            <span className="text-fg-dim">New-revision defaults: Dynamic ratio / Reset (h)</span>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                step="0.05"
                min={1}
                max={5}
                value={draft.step_ratio_max}
                onChange={(e) => patchDraft({ step_ratio_max: Number(e.target.value) || 1.4 })}
              />
              <Input
                type="number"
                step="0.5"
                min={0.5}
                max={72}
                value={draft.session_reset_hours}
                onChange={(e) => patchDraft({ session_reset_hours: Number(e.target.value) || 4 })}
              />
            </div>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="rounded-lg border border-border p-3 space-y-2">
            <label className="flex items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                checked={draft.p14_detour_enabled}
                onChange={(e) => patchDraft({ p14_detour_enabled: e.target.checked })}
              />
              P14 Arbitrary-Kink Detour (Jev + verified vault match &rarr; rejoin script)
            </label>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="space-y-1">
                <span className="text-fg-dim">Fallback detour ($)</span>
                <Input
                  type="number"
                  min={3}
                  value={Math.round(draft.p14_detour_default_price_cents / 100)}
                  onChange={(e) =>
                    patchDraft({
                      p14_detour_default_price_cents: Math.max(
                        300,
                        Math.round((Number(e.target.value) || 25) * 100),
                      ),
                    })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="text-fg-dim">Turn deadline (s)</span>
                <Input
                  type="number"
                  min={2}
                  max={30}
                  value={draft.p14_timeout_s}
                  onChange={(e) => patchDraft({ p14_timeout_s: Number(e.target.value) || 12 })}
                />
              </label>
            </div>
          </div>

          <div className="rounded-lg border border-border p-3 space-y-2">
            <label className="flex items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                checked={draft.p15_game_enabled}
                onChange={(e) => patchDraft({ p15_game_enabled: e.target.checked })}
              />
              P15 &ldquo;Always Lucky&rdquo; Mystery Box (guaranteed free unseen bonus video)
            </label>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <label className="space-y-1">
                <span className="text-fg-dim">New-rev entry ($)</span>
                <Input
                  type="number"
                  min={3}
                  value={Math.round(draft.p15_entry_price_cents / 100)}
                  onChange={(e) =>
                    patchDraft({
                      p15_entry_price_cents: Math.max(
                        300,
                        Math.round((Number(e.target.value) || 35) * 100),
                      ),
                    })
                  }
                />
              </label>
              <label className="space-y-1">
                <span className="text-fg-dim">Invite wait (s)</span>
                <Input
                  type="number"
                  min={30}
                  max={3600}
                  value={draft.p15_invite_delay_s}
                  onChange={(e) => patchDraft({ p15_invite_delay_s: Number(e.target.value) || 180 })}
                />
              </label>
              <label className="space-y-1">
                <span className="text-fg-dim">Bonus folder ID</span>
                <Input
                  type="number"
                  value={draft.p15_bonus_folder_id ?? ""}
                  onChange={(e) =>
                    patchDraft({
                      p15_bonus_folder_id: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                  placeholder="Any"
                />
              </label>
            </div>
          </div>
        </div>

        {/* P13 Guarded Aggressive Controls */}
        <div className="rounded-lg border border-border p-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Shield size={14} className="text-amber-400" />
            <span className="text-xs font-medium">P13 Aggressive Sales &amp; Guarded Auto-Unsend (default OFF)</span>
            {cb.aggressive_auto_paused && (
              <Badge color="err">
                Auto-paused ({cb.aggressive_auto_pause_reason || `30d CB ≥ ${fmtPct(cb.threshold_rate)}`})
              </Badge>
            )}
          </div>
          {cb.aggressive_auto_paused && (
            <p className="text-[11px] text-amber-400">
              Aggressive urgency &amp; auto-unsend were paused automatically
              {cb.aggressive_auto_paused_at ? ` at ${cb.aggressive_auto_paused_at}` : ""}. Re-check &ldquo;Enable aggressive sales flag&rdquo; and Save to re-enable.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
            <label className="flex items-center gap-2 pt-2">
              <input
                type="checkbox"
                checked={draft.aggressive_sales_flag}
                onChange={(e) => patchDraft({ aggressive_sales_flag: e.target.checked })}
              />
              Enable aggressive sales flag
            </label>
            <label className="flex items-center gap-2 pt-2">
              <input
                type="checkbox"
                checked={draft.auto_destroy_joke_enabled}
                onChange={(e) => patchDraft({ auto_destroy_joke_enabled: e.target.checked })}
              />
              Single-bubble auto-destroy joke
            </label>
            <label className="space-y-1">
              <span className="text-fg-dim">Targeted auto-unsend (min, 0=off)</span>
              <Input
                type="number"
                min={0}
                max={1440}
                value={draft.auto_unsend_minutes}
                onChange={(e) =>
                  patchDraft({ auto_unsend_minutes: Math.max(0, Number(e.target.value) || 0) })
                }
              />
            </label>
            <label className="space-y-1">
              <span className="text-fg-dim">30d CB auto-pause rate (%)</span>
              <Input
                type="number"
                step="0.2"
                min={0.1}
                max={50}
                value={Number((draft.cb_alert_rate * 100).toFixed(2))}
                onChange={(e) =>
                  patchDraft({ cb_alert_rate: Math.max(0.001, (Number(e.target.value) || 2) / 100) })
                }
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-fg-dim">
            <input
              type="checkbox"
              checked={draft.cb_auto_pause_aggressive}
              onChange={(e) => patchDraft({ cb_auto_pause_aggressive: e.target.checked })}
            />
            Auto-pause aggressive sales when 30d same-cohort chargebacks cross threshold (min gross{" "}
            {fmtUsd(draft.cb_min_gross_cents)})
          </label>
        </div>

        {/* ── Custom captions → Urgency / Game ── */}
        <div className="rounded-lg border border-accent/30 bg-accent/5 p-3 space-y-2">
          <div className="text-xs font-medium">Custom captions &rarr; Urgency / Game</div>
          <p className="text-xs text-fg-dim">{data.custom_captions_notice}</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-fg-dim">Urgency slot (appended when aggressive + auto-unsend &gt; 0m)</span>
              <Input
                value={draft.custom_captions?.urgency ?? ""}
                onChange={(e) => patchCaption("urgency", e.target.value)}
                placeholder="Leave blank for default grounded line"
              />
            </label>
            <label className="space-y-1">
              <span className="text-fg-dim">Game slot (appended on Mystery Box entries)</span>
              <Input
                value={draft.custom_captions?.game ?? ""}
                onChange={(e) => patchCaption("game", e.target.value)}
                placeholder="Leave blank for default Mystery Box line"
              />
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="primary" disabled={saveM.isPending} onClick={handleSave}>
            <Save size={14} />
            {saveM.isPending ? "Saving…" : "Save Script Chatter config"}
          </Button>
          {saveM.isSuccess && !isDirty && <span className="text-xs text-emerald-500">Saved ✓</span>}
          {saveM.isError && (
            <span className="text-xs text-err">
              {saveM.error instanceof Error ? saveM.error.message : "Save failed"}
            </span>
          )}
        </div>
      </Card>

      {/* ── Card 3: Immutable Script Sequences ── */}
      <ScriptChatterSequenceCard
        key={accountId}
        activeSeriesKey={nothingActive ? null : data.config.active_series_key}
        scriptRunning={data.auto_script?.status === "exists"}
        sequences={sequences}
        showArchived={showArchived}
        onToggleShowArchived={setShowArchived}
        defaultPriceDollars={Math.round(draft.p15_entry_price_cents / 100)}
        publishPending={publishM.isPending}
        archivePending={archiveM.isPending}
        archiveError={archiveErr}
        draftPending={draftM.isPending}
        rebuildPending={rebuildM.isPending}
        onDraftFromVault={(cbs) => draftM.mutate(undefined, cbs)}
        onRebuildFromVault={(cbs) => rebuildM.mutate(undefined, cbs)}
        onPublish={(payload, cbs) => {
          publishM.mutate(payload, {
            onSuccess: (res) => cbs.onSuccess(res.gone_media ?? []),
            onError: (err) => cbs.onError(err instanceof Error ? err.message : "Publish failed"),
          });
        }}
        onArchive={(scriptId) => {
          setArchiveErr(null);
          archiveM.mutate(scriptId, {
            onError: (err) => setArchiveErr(actionFailed("Could not archive this script.", err)),
          });
        }}
      />

      {/* ── Card 4: Offline Preset Fixture Simulator (Zero Live LLM) ── */}
      <ScriptChatterSimulatorCard
        activeSeriesKey={draft.active_series_key}
        pending={simM.isPending}
        result={simM.data}
        error={simM.isError ? (simM.error instanceof Error ? simM.error.message : "Simulation failed") : null}
        onSimulate={(input) => simM.mutate(input)}
      />

      {/* ── Card 5: Monitor & 30d/60d Same-Cohort Chargebacks ── */}
      <ScriptChatterMonitorCard
        cb={cb}
        monitor={monQ.data}
        pausePending={pauseM.isPending}
        resumePending={resumeM.isPending}
        settleBonusPending={settleBonusM.isPending}
        actionError={fanErr}
        onRefresh={() => void monQ.refetch()}
        onPauseFan={(fanId) => {
          setFanErr(null);
          pauseM.mutate({ fanId }, {
            onError: (err) => setFanErr(actionFailed(`Could not put this fan on hold (#${fanId}).`, err)),
          });
        }}
        onResumeFan={(fanId) => {
          setFanErr(null);
          resumeM.mutate(fanId, {
            onError: (err) => setFanErr(actionFailed(`Could not resume this fan (#${fanId}).`, err)),
          });
        }}
        onSettleBonus={(fanId, entryMsgId) => {
          setFanErr(null);
          settleBonusM.mutate({ fanId, entryMsgId }, {
            onError: (err) => setFanErr(actionFailed(`Could not mark the bonus as sent (#${fanId}).`, err)),
          });
        }}
      />
    </div>
  );
}
