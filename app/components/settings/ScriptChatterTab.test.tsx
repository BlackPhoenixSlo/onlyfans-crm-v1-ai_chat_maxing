import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  };
});

import ScriptChatterTab from "@/components/settings/ScriptChatterTab";
import { nextStepKey } from "@/components/settings/ScriptChatterSequenceCard";
import { relay, RelayError } from "@/lib/relay";
import { renderWithProviders } from "@/test-utils";

const ACCT = "acct_sc_1";
const relayGet = relay.get as unknown as Mock;
const relayPut = relay.put as unknown as Mock;
const relayPost = relay.post as unknown as Mock;

function makeConfigResp(over: Record<string, unknown> = {}) {
  const baseCfg = {
    enabled: true,
    active_series_key: "welcome",
    max_replies_per_tick: 8,
    price_min_cents: 300,
    price_max_cents: 20000,
    step_ratio_max: 1.4,
    session_reset_hours: 4,
    p1_delay_min_s: 30,
    p1_delay_max_s: 90,
    p14_detour_enabled: true,
    p14_detour_default_price_cents: 2500,
    p14_timeout_s: 12,
    p15_game_enabled: false,
    p15_entry_price_cents: 3500,
    p15_invite_delay_s: 180,
    p15_bonus_folder_id: null,
    aggressive_sales_flag: false,
    auto_unsend_minutes: 0,
    auto_destroy_joke_enabled: false,
    cb_alert_rate: 0.02,
    cb_min_gross_cents: 10000,
    cb_auto_pause_aggressive: true,
    aggressive_auto_paused_at: null,
    aggressive_auto_pause_reason: null,
    pilot_allowlist: null as number[] | null,
    split_ratio: 0.5,
    experiment_id: "default",
    custom_captions: { urgency: "", game: "" },
    ...(over.config as Record<string, unknown> | undefined),
  };
  const cb = {
    account_id: ACCT,
    computed_at: "2026-12-30T00:00:00",
    window_30d: { maturity_days: 30, original_gross_cents: 0, charged_back_cents: 0, rate: 0, cohort_tx_count: 0, chargedback_tx_count: 0 },
    window_60d: { maturity_days: 60, original_gross_cents: 0, charged_back_cents: 0, rate: 0, cohort_tx_count: 0, chargedback_tx_count: 0 },
    threshold_rate: 0.02,
    min_gross_cents: 10000,
    alert_triggered: false,
    aggressive_flag_configured: false,
    aggressive_auto_paused: false,
    aggressive_sales_active: false,
  };
  const { config: _cfgOver, ...restOver } = over;
  return {
    account_id: ACCT,
    config: baseCfg,
    defaults: baseCfg,
    reply_owner: "legacy",
    effective_owner: "legacy",
    reply_epoch: 1,
    rule_enabled: false,
    cb_monitor: cb,
    custom_captions_notice: "Configure Urgency / Game slots here.",
    ...restOver,
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ScriptChatterTab guards (W2-7, W2-12)", () => {
  it("renders error card instead of hanging on Loading when initial config fetch fails", async () => {
    relayGet.mockRejectedValue(new Error("Backend unreachable 503"));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);

    await waitFor(() =>
      expect(screen.getByText(/Could not load Script Chatter settings/i)).toBeTruthy(),
    );
    expect(screen.getByText(/Backend unreachable 503/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy();
  });

  it("sends pilot_allowlist: null + split_ratio + experiment_id in 50/50 Cohort mode", async () => {
    const resp = makeConfigResp();
    relayGet.mockImplementation(async (path: string) => {
      if (path.includes("/config")) return resp;
      if (path.includes("/sequences")) return { account_id: ACCT, sequences: [] };
      if (path.includes("/monitor")) {
        return {
          account_id: ACCT,
          reply_owner: "legacy",
          effective_owner: "legacy",
          reply_epoch: 1,
          cb_monitor: resp.cb_monitor,
          summary: { tracked_fans: 0, open_offers: 0, hold_human: 0, p15_owed: 0 },
          fans: [],
          decisions: [],
        };
      }
      return {};
    });
    relayPut.mockImplementation(async (_p: string, body: { config: Record<string, unknown> }) => ({
      ...resp,
      config: { ...resp.config, ...body.config },
    }));
    relayPost.mockResolvedValue({ account_id: ACCT, reply_owner: "split", reply_epoch: 2 });

    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await waitFor(() => expect(screen.getByText(/Script Chatter — Sibling Engine Ownership/i)).toBeTruthy());

    // Change experiment ID, then switch to Split -> must send pilot_allowlist: null & split_ratio: 0.5!
    const expInput = screen.getByPlaceholderText("default");
    fireEvent.change(expInput, { target: { value: "exp_dec30" } });

    await userEvent.click(screen.getByRole("button", { name: /Split \(A\/B\)/i }));
    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
    const ownerPayload = relayPost.mock.calls[0][1];
    expect(ownerPayload.target_owner).toBe("split");
    expect(ownerPayload.pilot_allowlist).toBeNull();
    expect(ownerPayload.split_ratio).toBe(0.5);
    expect(ownerPayload.experiment_id).toBe("exp_dec30");

    // Unsaved draft edit must survive the owner-switch refetch (dirty guard)!
    expect((screen.getByPlaceholderText("default") as HTMLInputElement).value).toBe("exp_dec30");

    // Save sends the edit only: the untouched cohort setting is not re-sent.
    await userEvent.click(screen.getByRole("button", { name: /Save Script Chatter config/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1].config).toEqual({ experiment_id: "exp_dec30" });
  });

  it("generates monotonic unique step keys after deleting and adding steps", () => {
    const initial = [
      { step_key: "step_1", label: "P1", media_ids_text: "1", price_dollars: "0", is_free_teaser: true, is_game_entry: false, description_for_ai: "" },
      { step_key: "step_2", label: "P2", media_ids_text: "2", price_dollars: "25", is_free_teaser: false, is_game_entry: false, description_for_ai: "" },
      { step_key: "step_3", label: "P3", media_ids_text: "3", price_dollars: "35", is_free_teaser: false, is_game_entry: false, description_for_ai: "" },
    ];
    // Delete step_2 (leaving step_1, step_3) -> nextStepKey MUST be step_4 (NOT step_3 duplicate!)
    const afterDelete = [initial[0], initial[2]];
    expect(nextStepKey(afterDelete)).toBe("step_4");
  });

  it("merges server-updated enabled=true into a dirty draft after switching owner (Corr N7)", async () => {
    let switched = false;
    relayGet.mockImplementation(async (path: string) => {
      const resp = makeConfigResp({
        reply_owner: switched ? "split" : "legacy",
        effective_owner: switched ? "split" : "legacy",
        reply_epoch: switched ? 2 : 1,
        config: { enabled: switched, experiment_id: "default" },
      });
      if (path.includes("/config")) return resp;
      if (path.includes("/sequences")) return { account_id: ACCT, sequences: [] };
      if (path.includes("/monitor")) {
        return {
          account_id: ACCT,
          reply_owner: resp.reply_owner,
          effective_owner: resp.effective_owner,
          reply_epoch: resp.reply_epoch,
          cb_monitor: resp.cb_monitor,
          summary: { tracked_fans: 0, open_offers: 0, hold_human: 0, p15_owed: 0 },
          fans: [],
          decisions: [],
        };
      }
      return {};
    });
    relayPost.mockImplementation(async () => {
      switched = true;
      return { account_id: ACCT, reply_owner: "split", reply_epoch: 2 };
    });
    relayPut.mockImplementation(async (_p: string, body: { config: Record<string, unknown> }) =>
      makeConfigResp({ reply_owner: "split", config: body.config }),
    );

    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await waitFor(() => expect(screen.getByText(/Script Chatter — Sibling Engine Ownership/i)).toBeTruthy());

    // Edit experiment_id (makes draft dirty while enabled was false)
    const expInput = screen.getByPlaceholderText("default");
    fireEvent.change(expInput, { target: { value: "exp_keep_me" } });

    // Switch owner to Split -> server sets enabled=true & triggers config refetch!
    await userEvent.click(screen.getByRole("button", { name: /Split \(A\/B\)/i }));
    await waitFor(() => expect(screen.getByText(/owner: split/i)).toBeTruthy());

    // Click Save -> keeps the edited experiment_id and never sends a value for `enabled`!
    await userEvent.click(screen.getByRole("button", { name: /Save Script Chatter config/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText("Enabled") as HTMLInputElement).checked).toBe(true);
    expect(relayPut.mock.calls[0][1].config).toEqual({ experiment_id: "exp_keep_me" });
  });

  it("sends acknowledge_cb_pause=true when re-enabling after auto-pause and posts entry_msg_id on Bonus sent (R3-M4, R3-m2)", async () => {
    const pausedResp = makeConfigResp({
      config: {
        aggressive_sales_flag: false,
        aggressive_auto_paused_at: "2026-12-30T01:00:00",
        aggressive_auto_pause_reason: "30d_cb_rate_exceeded",
      },
      cb_monitor: {
        account_id: ACCT,
        computed_at: "2026-12-30T01:00:00",
        window_30d: { maturity_days: 30, original_gross_cents: 20000, charged_back_cents: 2000, rate: 0.1, cohort_tx_count: 4, chargedback_tx_count: 1 },
        window_60d: { maturity_days: 60, original_gross_cents: 20000, charged_back_cents: 2000, rate: 0.1, cohort_tx_count: 4, chargedback_tx_count: 1 },
        threshold_rate: 0.02,
        min_gross_cents: 10000,
        alert_triggered: true,
        aggressive_flag_configured: false,
        aggressive_auto_paused: true,
        aggressive_auto_paused_at: "2026-12-30T01:00:00",
        aggressive_auto_pause_reason: "30d_cb_rate_exceeded",
        aggressive_sales_active: false,
      },
    });
    relayGet.mockImplementation(async (path: string) => {
      if (path.includes("/config")) return pausedResp;
      if (path.includes("/sequences")) return { account_id: ACCT, sequences: [] };
      if (path.includes("/monitor")) {
        return {
          account_id: ACCT,
          reply_owner: "script",
          effective_owner: "script",
          reply_epoch: 3,
          cb_monitor: pausedResp.cb_monitor,
          summary: { tracked_fans: 1, open_offers: 0, hold_human: 1, p15_owed: 2 },
          fans: [
            {
              fan_id: 777,
              display_name: "Whale",
              username: "whale",
              phase: "HOLD_HUMAN",
              active_series_key: "mix",
              active_script_version: 1,
              step_position: 1,
              open_offer_id: null,
              open_offer_price_cents: 0,
              open_offer_step_key: null,
              detour_offer_id: null,
              home_script_id: null,
              home_step_position: null,
              p15_bonus_media_id: null,
              p15_owed_entry_msg_id: 981101,
              p15_owed_count: 2,
              p15_owed_queue: [981101, 981102],
              p15_invite_open: false,
              hold_at: "2026-12-30T01:00:00",
              last_event_at: "2026-12-30T01:00:00",
              paused_until: null,
            },
          ],
          decisions: [],
        };
      }
      return {};
    });
    relayPut.mockImplementation(async (_p: string, body: { config: Record<string, unknown> }) =>
      makeConfigResp({ config: body.config }),
    );
    relayPost.mockResolvedValue({ account_id: ACCT, fan_id: 777, settled: true, p15_owed_entry_msg_id: 981102, remaining_owed: 1 });

    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await waitFor(() => expect(screen.getByText(/P15 bonus owed \(2\)/i)).toBeTruthy());

    // Clicking "Bonus sent" MUST send the exact displayed entry_msg_id (981101), never erasing both!
    await userEvent.click(screen.getByRole("button", { name: /Bonus sent/i }));
    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
    expect(relayPost.mock.calls[0][0]).toBe("/admin/script-chatter/fans/777/bonus-settled");
    expect(relayPost.mock.calls[0][1]).toEqual({ account_id: ACCT, entry_msg_id: 981101 });

    // Re-checking aggressive flag while auto-paused & saving MUST send acknowledge_cb_pause: true!
    const aggCheckbox = screen.getByLabelText(/Enable aggressive sales flag/i) as HTMLInputElement;
    expect(aggCheckbox.checked).toBe(false);
    await userEvent.click(aggCheckbox);
    expect(aggCheckbox.checked).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /Save Script Chatter config/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1].acknowledge_cb_pause).toBe(true);
    expect(relayPut.mock.calls[0][1].config.aggressive_sales_flag).toBe(true);
  });

  it("resets dirty aggressive toggle when a new server CB auto-pause arrives on refetch (Struct N6)", async () => {
    let serverPaused = false;
    relayGet.mockImplementation(async (path: string) => {
      const resp = makeConfigResp({
        config: {
          aggressive_sales_flag: !serverPaused,
          aggressive_auto_paused_at: serverPaused ? "2026-12-30T02:00:00" : null,
          aggressive_auto_pause_reason: serverPaused ? "30d_cb_rate_exceeded" : null,
        },
        cb_monitor: {
          account_id: ACCT,
          computed_at: "2026-12-30T02:00:00",
          window_30d: { maturity_days: 30, original_gross_cents: 20000, charged_back_cents: serverPaused ? 2000 : 0, rate: serverPaused ? 0.1 : 0, cohort_tx_count: 4, chargedback_tx_count: serverPaused ? 1 : 0 },
          window_60d: { maturity_days: 60, original_gross_cents: 20000, charged_back_cents: serverPaused ? 2000 : 0, rate: serverPaused ? 0.1 : 0, cohort_tx_count: 4, chargedback_tx_count: serverPaused ? 1 : 0 },
          threshold_rate: 0.02,
          min_gross_cents: 10000,
          alert_triggered: serverPaused,
          aggressive_flag_configured: !serverPaused,
          aggressive_auto_paused: serverPaused,
          aggressive_auto_paused_at: serverPaused ? "2026-12-30T02:00:00" : null,
          aggressive_auto_pause_reason: serverPaused ? "30d_cb_rate_exceeded" : null,
          aggressive_sales_active: !serverPaused,
        },
      });
      if (path.includes("/config")) return resp;
      if (path.includes("/sequences")) return { account_id: ACCT, sequences: [] };
      if (path.includes("/monitor")) {
        return {
          account_id: ACCT,
          reply_owner: "script",
          effective_owner: "script",
          reply_epoch: 2,
          cb_monitor: resp.cb_monitor,
          summary: { tracked_fans: 0, open_offers: 0, hold_human: 0, p15_owed: 0 },
          fans: [],
          decisions: [],
        };
      }
      return {};
    });
    relayPost.mockImplementation(async () => {
      serverPaused = true;
      return { account_id: ACCT, reply_owner: "script", reply_epoch: 3 };
    });
    relayPut.mockImplementation(async (_p: string, body: { config: Record<string, unknown> }) =>
      makeConfigResp({ config: body.config }),
    );

    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await waitFor(() => expect(screen.getByLabelText(/Enable aggressive sales flag/i)).toBeTruthy());

    // User toggles flag OFF then ON without saving -> aggressive_sales_flag is dirty, ack is false
    const agg = screen.getByLabelText(/Enable aggressive sales flag/i) as HTMLInputElement;
    expect(agg.checked).toBe(true);
    await userEvent.click(agg);
    await userEvent.click(agg);
    expect(agg.checked).toBe(true);

    // Server auto-pauses and config refetches (triggered by owner action)
    await userEvent.click(screen.getByRole("button", { name: /Script Chatter \(Full\)/i }));
    await waitFor(() => expect(agg.checked).toBe(false));

    // Saving without explicitly re-checking MUST NOT send the flag or acknowledge the pause!
    await userEvent.click(screen.getByRole("button", { name: /Save Script Chatter config/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1].acknowledge_cb_pause).toBe(false);
    expect(relayPut.mock.calls[0][1].config).not.toHaveProperty("aggressive_sales_flag");
  });
});

function monitorResp(resp: ReturnType<typeof makeConfigResp>, fans: unknown[] = []) {
  return {
    account_id: ACCT, reply_owner: resp.reply_owner, effective_owner: resp.reply_owner, reply_epoch: 1,
    cb_monitor: resp.cb_monitor, summary: { tracked_fans: fans.length, open_offers: 0, hold_human: 0, p15_owed: 0 },
    fans, decisions: [],
  };
}

function serve(resp: ReturnType<typeof makeConfigResp>, over: { fans?: unknown[]; sequences?: unknown[] } = {}) {
  relayGet.mockImplementation(async (path: string) => {
    if (path.includes("/config")) return resp;
    if (path.includes("/sequences")) return { account_id: ACCT, sequences: over.sequences ?? [] };
    return monitorResp(resp, over.fans);
  });
}

const saveButton = () => screen.getByRole("button", { name: /Save Script Chatter config/i });

describe("saving only what was changed", () => {
  it("does not send the stale Enabled value when another field is saved", async () => {
    serve(makeConfigResp({ config: { enabled: false, custom_captions: { urgency: "old", game: "" } } }));
    relayPut.mockResolvedValue(makeConfigResp({ config: { max_replies_per_tick: 11 } }));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);

    fireEvent.change(await screen.findByLabelText("Max replies / tick"), { target: { value: "11" } });
    fireEvent.change(screen.getByLabelText(/Game slot/), { target: { value: "pick a box" } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1].config).toEqual({ max_replies_per_tick: 11, custom_captions: { game: "pick a box" } });

    await waitFor(() => expect((screen.getByLabelText("Enabled") as HTMLInputElement).checked).toBe(true));
    await userEvent.click(screen.getByLabelText("Enabled"));
    await userEvent.click(saveButton());
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(2));
    expect(relayPut.mock.calls[1][1].config).toEqual({ enabled: false });
  });

  it("sends the pilot fan IDs after choosing Pilot", async () => {
    serve(makeConfigResp());
    relayPut.mockResolvedValue(makeConfigResp({ config: { pilot_allowlist: [101, 202] } }));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);

    await userEvent.click(await screen.findByLabelText(/Pilot allowlist/));
    fireEvent.change(screen.getByLabelText(/Pilot fan IDs/), { target: { value: "101, 202" } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1].config).toEqual({ pilot_allowlist: [101, 202] });
  });

  it("keeps an edit made while the save is still running", async () => {
    serve(makeConfigResp());
    let finish!: (v: unknown) => void;
    relayPut.mockImplementation(() => new Promise((r) => { finish = r; }));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);

    fireEvent.change(await screen.findByLabelText("Max replies / tick"), { target: { value: "11" } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByPlaceholderText("default"), { target: { value: "exp_late" } });
    finish(makeConfigResp({ config: { max_replies_per_tick: 11 } }));

    await waitFor(() => expect(saveButton()).toBeTruthy());
    expect((screen.getByPlaceholderText("default") as HTMLInputElement).value).toBe("exp_late");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });
});

describe("failed actions say so", () => {
  const fan = (over: Record<string, unknown>) => ({
    fan_id: 777, display_name: "Fan", username: "fan", phase: "QUALIFY", active_series_key: null,
    active_script_version: 1, step_position: 1, open_offer_id: null, open_offer_price_cents: 0,
    p15_owed_entry_msg_id: null, ...over,
  });

  it.each([
    ["Hold", fan({}), /could not put this fan on hold/i],
    ["Resume", fan({ phase: "HOLD_HUMAN" }), /could not resume this fan/i],
    ["Bonus sent", fan({ p15_owed_entry_msg_id: 9811 }), /could not mark the bonus as sent/i],
  ])("%s", async (button, row, message) => {
    const scroll = (Element.prototype.scrollIntoView = vi.fn());
    serve(makeConfigResp({ reply_owner: "script" }), { fans: [row] });
    relayPost.mockRejectedValueOnce(new RelayError(409, null, "Concurrent fan state update; retry pause"));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await userEvent.click(await screen.findByRole("button", { name: button }));
    const box = await screen.findByText(message);
    expect(scroll.mock.contexts).toEqual([box]);
    expect(screen.queryByText(/Concurrent/)).toBeNull();

    relayPost.mockResolvedValue({ account_id: ACCT });
    await userEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
  });

  it("Archive", async () => {
    serve(makeConfigResp(), {
      sequences: [{ script_id: 5, series_key: "welcome", version: 1, name: "Welcome", status: "published", steps: [], act_next_series_key: null }],
    });
    const scroll = (Element.prototype.scrollIntoView = vi.fn());
    relayPost.mockRejectedValue(new RelayError(500, null, "Internal Server Error"));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive" }));
    const box = await screen.findByText(/could not archive this script/i);
    expect(box.textContent).not.toMatch(/Internal Server Error/);
    expect(scroll.mock.contexts).toEqual([box]);
  });

  it("a refused owner switch", async () => {
    const scroll = (Element.prototype.scrollIntoView = vi.fn());
    serve(makeConfigResp());
    relayPost.mockRejectedValue(new RelayError(409, null, "The script bot only works on OnlyFans accounts."));
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await userEvent.click(await screen.findByRole("button", { name: /Script Chatter \(Full\)/i }));
    const box = await screen.findByText(/only works on OnlyFans accounts/i);
    expect(scroll.mock.contexts).toEqual([box]);
  });

  it("keeps the loaded tab when a later refresh fails", async () => {
    const resp = makeConfigResp();
    serve(resp);
    relayPost.mockImplementation(async () => {
      relayGet.mockImplementation(async (path: string) => {
        if (path.includes("/config")) throw new Error("HTTP 503");
        return path.includes("/sequences") ? { account_id: ACCT, sequences: [] } : monitorResp(resp);
      });
      return { account_id: ACCT, reply_owner: "script", reply_epoch: 2 };
    });
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    fireEvent.change(await screen.findByLabelText("Max replies / tick"), { target: { value: "11" } });
    const configReads = () => relayGet.mock.calls.filter(([p]) => String(p).includes("/config")).length;
    const before = configReads();
    await userEvent.click(screen.getByRole("button", { name: /Script Chatter \(Full\)/i }));
    await waitFor(() => expect(configReads()).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Could not load Script Chatter settings/i)).toBeNull();
    expect((screen.getByLabelText("Max replies / tick") as HTMLInputElement).value).toBe("11");
  });
});

describe("rebuild confirm copy", () => {
  const row = (script_id: number, series_key: string) => ({
    script_id, series_key, version: 1, name: series_key, status: "published", steps: [], act_next_series_key: null,
  });

  it.each([
    ["one script", [row(5, "vault_auto")], "Your own edits to this script are replaced."],
    ["two scripts", [row(5, "vault_auto"), row(6, "vault_auto_2")], "Your own edits to these two scripts are replaced."],
  ])("names %s", async (_name, sequences, copy) => {
    serve(makeConfigResp(), { sequences });
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await userEvent.click(await screen.findByRole("button", { name: "Rebuild from vault" }));
    expect(screen.getByTestId("rebuild-confirm").textContent).toContain(copy);
  });
});

describe("monitor polling", () => {
  it.each([["legacy", 1], ["off", 1], ["script", 3], ["draining", 3]])("owner %s", async (owner, reads) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve(makeConfigResp({ reply_owner: owner }));
      renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
      await screen.findByText(`owner: ${owner}`);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(relayGet.mock.calls.filter(([p]) => String(p).includes("/monitor")).length).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });
});
