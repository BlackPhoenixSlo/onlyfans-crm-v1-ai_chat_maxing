import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { relay, type RelayContext } from "@/lib/relay";
import { identityGuard } from "@/lib/rqPersistSync";

const KEY = "script-chatter";
const BG_CTX: RelayContext = { priority: "background" };

export type ReplyOwnerMode = "legacy" | "split" | "script" | "draining" | "off";

export interface ScriptCustomCaptions {
  urgency: string;
  game: string;
}

export interface ScriptChatterConfig {
  enabled: boolean;
  active_series_key: string | null;
  max_replies_per_tick: number;
  price_min_cents: number;
  price_max_cents: number;
  step_ratio_max: number;
  session_reset_hours: number;
  p1_delay_min_s: number;
  p1_delay_max_s: number;
  p14_detour_enabled: boolean;
  p14_detour_default_price_cents: number;
  p14_timeout_s: number;
  p15_game_enabled: boolean;
  p15_entry_price_cents: number;
  p15_invite_delay_s: number;
  p15_bonus_folder_id: number | null;
  aggressive_sales_flag: boolean;
  auto_unsend_minutes: number;
  auto_destroy_joke_enabled: boolean;
  cb_alert_rate: number;
  cb_min_gross_cents: number;
  cb_auto_pause_aggressive: boolean;
  aggressive_auto_paused_at?: string | null;
  aggressive_auto_pause_reason?: string | null;
  post_ppv_hype_pct: number;
  bailout_enabled: boolean;
  bailout_after_stalls: number;
  shortcut_enabled: boolean;
  shortcut_max_cents: number;
  finale_skip_enabled: boolean;
  silent_fire_enabled: boolean;
  silent_fire_holdout_pct: number;
  silent_fire_max_chain: number;
  outreach_enabled: boolean;
  outreach_mode: "hook_plus_step1";
  outreach_max_per_day: number;
  outreach_cooldown_days: number;
  outreach_cold_hours: number;
  outreach_max_price_cents: number;
  pilot_allowlist: number[] | null;
  split_ratio: number;
  experiment_id: string;
  custom_captions: ScriptCustomCaptions;
}

/** What a save sends: only the settings that changed. The server keeps the rest. */
export type ScriptChatterConfigPatch = Partial<Omit<ScriptChatterConfig, "custom_captions">> & {
  custom_captions?: Partial<ScriptCustomCaptions>;
};

export interface ChargebackWindowStats {
  maturity_days: number;
  original_gross_cents: number;
  charged_back_cents: number;
  rate: number;
  cohort_tx_count: number;
  chargedback_tx_count: number;
}

export interface ChargebackMonitor {
  account_id: string;
  computed_at: string;
  window_30d: ChargebackWindowStats;
  window_60d: ChargebackWindowStats;
  threshold_rate: number;
  min_gross_cents: number;
  alert_triggered: boolean;
  aggressive_flag_configured: boolean;
  aggressive_auto_paused: boolean;
  aggressive_auto_paused_at?: string | null;
  aggressive_auto_pause_reason?: string | null;
  aggressive_sales_active: boolean;
}

export interface VaultCounts {
  videos: number;
  photos: number;
}

export interface ThinVaultCounts {
  have: VaultCounts | null;
  need: VaultCounts;
  undescribed: number | null;
  denied: number | null;
}

export interface AutoScriptStatus extends ThinVaultCounts {
  status: "exists" | "no_active_script" | "ready" | "vault_too_thin" | "error";
  stale_steps: number;
  reason?: string | null;
}

export interface ScriptChatterConfigResponse {
  account_id: string;
  config: ScriptChatterConfig;
  defaults: ScriptChatterConfig;
  reply_owner: ReplyOwnerMode;
  effective_owner: string;
  reply_epoch: number;
  rule_enabled: boolean;
  cb_monitor: ChargebackMonitor;
  custom_captions_notice: string;
  auto_script?: AutoScriptStatus;
  rule_action?: string;
}

export interface ScriptStepSpec {
  step_key: string;
  position: number;
  item_id?: number;
  label: string;
  media_ids: number[];
  preview_ids: number[];
  price_cents: number;
  min_price_cents: number;
  max_price_cents: number;
  is_free_teaser: boolean;
  is_game_entry: boolean;
  duration_sec: number;
  description_for_ai: string;
  kind: string;
  allowed_override: boolean;
  pitch_variants?: string[];
  pitch_source?: "owner" | "default";
  silent_fire: boolean;
  shortcut_entry: boolean;
  is_finale: boolean;
  access_code: string;
  gone_media_ids?: number[];
}

export type ScriptStepInput = Partial<ScriptStepSpec> &
  Pick<ScriptStepSpec, "step_key" | "position" | "label" | "media_ids" | "price_cents">;

export type ScriptRevisionSettings = Pick<
  ScriptSequenceRevision,
  | "step_ratio_max" | "session_reset_hours" | "p1_delay_min_s" | "p1_delay_max_s"
  | "silent_fire_enabled" | "outreach_entry"
>;

export interface PublishScriptInput extends Partial<ScriptRevisionSettings> {
  series_key: string;
  name: string;
  act_next_series_key?: string | null;
  set_active?: boolean;
  steps: ScriptStepInput[];
}

export interface FlattenedInfo {
  flattened: boolean;
  /** Counts paid parts from 1. One past the last part when that part was left out. */
  flattened_rung: number | null;
}

export interface VaultDraftAct extends FlattenedInfo {
  series_key: string;
  name: string;
  act_next_series_key: string | null;
  steps: ScriptStepInput[];
}

export type VaultDraftResponse =
  | (ThinVaultCounts & {
      account_id: string;
      status: "ready" | "vault_too_thin";
      series_key: string;
      name: string;
      steps: ScriptStepInput[];
      acts: VaultDraftAct[];
    })
  | { account_id: string; status: "error"; reason: string };

export type RebuiltSequence = ScriptSequenceRevision & FlattenedInfo;

export type VaultRebuildResponse =
  | { account_id: string; status: "published"; sequences: RebuiltSequence[] }
  | (ThinVaultCounts & { account_id: string; status: "vault_too_thin"; sequences: [] })
  | { account_id: string; status: "error"; reason: string; sequences: [] };

export interface GoneStepMedia {
  step_key: string;
  media_ids: number[];
}

export interface ScriptSequenceRevision {
  script_id: number;
  series_key: string;
  version: number;
  name: string;
  status: string;
  step_ratio_max: number;
  session_reset_hours: number;
  act_next_series_key: string | null;
  p1_delay_min_s: number;
  p1_delay_max_s: number;
  silent_fire_enabled: boolean;
  outreach_entry: boolean;
  steps: ScriptStepSpec[];
  created_at?: string | null;
  updated_at?: string | null;
}

export interface SimulateScriptInput {
  fan_text: string;
  phase?: string;
  step_position?: number;
  series_key?: string | null;
  open_offer_step_key?: string | null;
  open_offer_price_cents?: number;
  budget_cents?: number | null;
  session_peak_cents?: number;
  last_paid_cents?: number;
  p15_has_bonus_stock?: boolean;
  p15_invite_open?: boolean;
  detour_subject?: string | null;
  detour_clarify_reason?: string | null;
  fan_name?: string;
  last_out_was_pitch?: boolean;
  jev_not_her?: boolean;
  intent_preset?: string;
  jev_unavailable?: boolean;
  jev_scores?: Record<string, unknown>;
}

export interface SimulateScriptResult {
  account_id: string;
  used_llm: boolean;
  simulator_mode?: string;
  intent_preset_used?: string | null;
  action: string;
  reason: string;
  intent: string;
  phase_before: string;
  phase_after: string;
  step_position_after: number;
  price_cents: number;
  step: {
    step_key: string;
    label: string;
    position: number;
    is_free_teaser: boolean;
    is_game_entry: boolean;
  } | null;
  p15_bonus_media_id: number | null;
  reply_text: string;
  writer_reason: string;
  media_summary: string;
  details: Record<string, unknown>;
}

export interface ScriptMonitorFan {
  fan_id: number;
  display_name: string;
  username: string | null;
  phase: string;
  active_series_key: string | null;
  active_script_version: number;
  step_position: number;
  open_offer_id: number | null;
  open_offer_price_cents: number;
  open_offer_step_key: string | null;
  detour_offer_id: number | null;
  home_script_id: number | null;
  home_step_position: number | null;
  p15_bonus_media_id: number | null;
  p15_owed_entry_msg_id: number | null;
  p15_owed_count?: number;
  p15_owed_queue?: number[];
  p15_invite_open: boolean;
  hold_at: string | null;
  last_event_at: string | null;
  paused_until: string | null;
}

export interface ScriptDecisionRow {
  id: number;
  fan_id: number;
  event_type: string;
  action: string;
  phase_before: string | null;
  phase_after: string | null;
  reason: string | null;
  price_cents: number;
  offer_id: number | null;
  sent_message_id: number | null;
  details: Record<string, unknown>;
  created_at: string | null;
}

export interface ScriptChatterMonitorResponse {
  account_id: string;
  reply_owner: ReplyOwnerMode;
  effective_owner: string;
  reply_epoch: number;
  cb_monitor: ChargebackMonitor;
  summary: {
    tracked_fans: number;
    open_offers: number;
    hold_human: number;
    p15_owed: number;
  };
  fans: ScriptMonitorFan[];
  decisions: ScriptDecisionRow[];
}

export function useScriptChatterConfig(accountId: string | null) {
  return useQuery<ScriptChatterConfigResponse>({
    queryKey: [KEY, "config", accountId],
    enabled: !!accountId,
    queryFn: () =>
      relay.get<ScriptChatterConfigResponse>(
        `/admin/script-chatter/config?account_id=${encodeURIComponent(accountId!)}`,
        BG_CTX,
      ),
    staleTime: 10_000,
    retry: false,
  });
}

export function useSaveScriptChatterConfig(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: { config: ScriptChatterConfigPatch; acknowledge_cb_pause?: boolean }) =>
      relay.put<ScriptChatterConfigResponse>("/admin/script-chatter/config", {
        account_id: accountId,
        config: payload.config,
        acknowledge_cb_pause: Boolean(payload.acknowledge_cb_pause),
      }),
    onMutate: identityGuard,
    onSuccess: (data, _payload, sameLogin) => {
      const targetAid = data.account_id || accountId;
      if (sameLogin()) qc.setQueryData([KEY, "config", targetAid], data);
      void qc.invalidateQueries({ queryKey: [KEY, "sequences", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "monitor", targetAid] });
      void qc.invalidateQueries({ queryKey: ["automation-rules", targetAid] });
    },
  });
}

export function useSwitchReplyOwner(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      target_owner: ReplyOwnerMode;
      pilot_allowlist?: number[] | null;
      split_ratio?: number;
      experiment_id?: string;
      force?: boolean;
    }) =>
      relay.post<Record<string, unknown>>("/admin/script-chatter/owner", {
        account_id: accountId,
        ...body,
      }),
    onSuccess: (data) => {
      const targetAid = String(data?.account_id || accountId || "");
      void qc.invalidateQueries({ queryKey: [KEY, "config", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "sequences", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "monitor", targetAid] });
      void qc.invalidateQueries({ queryKey: ["automation-rules", targetAid] });
    },
  });
}

export function useScriptSequences(
  accountId: string | null,
  includeArchived = false,
) {
  return useQuery<{ account_id: string; sequences: ScriptSequenceRevision[] }>({
    queryKey: [KEY, "sequences", accountId, includeArchived],
    enabled: !!accountId,
    queryFn: () =>
      relay.get<{ account_id: string; sequences: ScriptSequenceRevision[] }>(
        `/admin/script-chatter/sequences?account_id=${encodeURIComponent(accountId!)}&include_archived=${includeArchived ? "true" : "false"}`,
        BG_CTX,
      ),
    staleTime: 10_000,
  });
}

export function useDraftScriptFromVault(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      relay.get<VaultDraftResponse>(
        `/admin/script-chatter/sequences/draft?account_id=${encodeURIComponent(accountId!)}`,
      ),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: [KEY, "config", data.account_id] });
    },
  });
}

export function usePublishScriptSequence(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: PublishScriptInput) =>
      relay.post<{ account_id: string; sequence: ScriptSequenceRevision; gone_media?: GoneStepMedia[] }>(
        "/admin/script-chatter/sequences/publish",
        { account_id: accountId, ...payload },
      ),
    onSuccess: (data) => {
      const targetAid = data.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "sequences", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "config", targetAid] });
    },
  });
}

export function useRebuildScriptFromVault(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      relay.post<VaultRebuildResponse>("/admin/script-chatter/sequences/rebuild", { account_id: accountId }),
    // Also after an error: a request that timed out may still have published.
    onSettled: (data) => {
      const targetAid = data?.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "sequences", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "config", targetAid] });
    },
  });
}

export function useArchiveScriptSequence(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scriptId: number) =>
      relay.post<{ account_id: string; script_id: number; status: string }>(
        `/admin/script-chatter/sequences/${scriptId}/archive`,
        { account_id: accountId },
      ),
    onSuccess: (data) => {
      const targetAid = data.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "sequences", targetAid] });
      void qc.invalidateQueries({ queryKey: [KEY, "config", targetAid] });
    },
  });
}

export function useSimulateScriptTurn(accountId: string | null) {
  return useMutation({
    mutationFn: (input: SimulateScriptInput) =>
      relay.post<SimulateScriptResult>("/admin/script-chatter/simulate", {
        account_id: accountId,
        ...input,
      }),
  });
}

export function useScriptChatterMonitor(accountId: string | null, owner: ReplyOwnerMode | undefined) {
  return useQuery<ScriptChatterMonitorResponse>({
    queryKey: [KEY, "monitor", accountId],
    enabled: !!accountId,
    queryFn: () =>
      relay.get<ScriptChatterMonitorResponse>(
        `/admin/script-chatter/monitor?account_id=${encodeURIComponent(accountId!)}&limit=50`,
        BG_CTX,
      ),
    refetchInterval: owner === "split" || owner === "script" || owner === "draining" ? 20_000 : false,
    staleTime: 8_000,
  });
}

export function usePauseScriptFan(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ fanId, hours }: { fanId: number; hours?: number }) =>
      relay.post<{ account_id: string }>(`/admin/script-chatter/fans/${fanId}/pause`, {
        account_id: accountId,
        hours: hours ?? 0,
      }),
    onSuccess: (data) => {
      const targetAid = data?.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "monitor", targetAid] });
    },
  });
}

export function useResumeScriptFan(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (fanId: number) =>
      relay.post<{ account_id: string }>(`/admin/script-chatter/fans/${fanId}/resume`, {
        account_id: accountId,
      }),
    onSuccess: (data) => {
      const targetAid = data?.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "monitor", targetAid] });
    },
  });
}

export function useSettleP15Bonus(accountId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ fanId, entryMsgId }: { fanId: number; entryMsgId: number }) =>
      relay.post<{ account_id: string }>(`/admin/script-chatter/fans/${fanId}/bonus-settled`, {
        account_id: accountId,
        entry_msg_id: entryMsgId,
      }),
    onSuccess: (data) => {
      const targetAid = data?.account_id || accountId;
      void qc.invalidateQueries({ queryKey: [KEY, "monitor", targetAid] });
    },
  });
}
