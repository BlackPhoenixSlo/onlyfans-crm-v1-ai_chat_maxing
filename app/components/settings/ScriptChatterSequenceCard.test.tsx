import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  };
});

import ScriptChatterTab from "@/components/settings/ScriptChatterTab";
import { relay } from "@/lib/relay";
import { renderWithProviders } from "@/test-utils";

const ACCT = "acct_sc_edit";
const relayGet = relay.get as unknown as Mock;
const relayPut = relay.put as unknown as Mock;
const relayPost = relay.post as unknown as Mock;

const window0 = { maturity_days: 30, original_gross_cents: 0, charged_back_cents: 0, rate: 0, cohort_tx_count: 0, chargedback_tx_count: 0 };
const cb = {
  account_id: ACCT, computed_at: "2026-12-30T00:00:00", window_30d: window0, window_60d: window0,
  threshold_rate: 0.02, min_gross_cents: 10000, alert_triggered: false,
  aggressive_flag_configured: false, aggressive_auto_paused: false, aggressive_sales_active: false,
};

function configResp(activeSeriesKey: string | null) {
  const config = {
    enabled: true, active_series_key: activeSeriesKey, max_replies_per_tick: 8,
    price_min_cents: 300, price_max_cents: 20000, step_ratio_max: 1.4, session_reset_hours: 4,
    p1_delay_min_s: 30, p1_delay_max_s: 90, p14_detour_enabled: true,
    p14_detour_default_price_cents: 2500, p14_timeout_s: 12, p15_game_enabled: false,
    p15_entry_price_cents: 3500, p15_invite_delay_s: 180, p15_bonus_folder_id: null,
    aggressive_sales_flag: false, auto_unsend_minutes: 0, auto_destroy_joke_enabled: false,
    cb_alert_rate: 0.02, cb_min_gross_cents: 10000, cb_auto_pause_aggressive: true,
    pilot_allowlist: null, split_ratio: 0.5, experiment_id: "default",
    custom_captions: { urgency: "", game: "" },
  };
  return {
    account_id: ACCT, config, defaults: config, reply_owner: "legacy", effective_owner: "legacy",
    reply_epoch: 1, rule_enabled: false, cb_monitor: cb, custom_captions_notice: "",
  };
}

const teaser = {
  step_key: "step_1", position: 1, item_id: 11, label: "Hello", media_ids: [5001], preview_ids: [],
  price_cents: 0, min_price_cents: 0, max_price_cents: 0, is_free_teaser: true, is_game_entry: false,
  duration_sec: 0, description_for_ai: "a wave", kind: "photo", allowed_override: false,
  pitch_variants: [], pitch_source: "default", gone_media_ids: [],
};
const paid = {
  step_key: "auto_2", position: 2, item_id: 12, label: "Main", media_ids: [5002, 5003, 5004], preview_ids: [5002, 5003],
  price_cents: 2550, min_price_cents: 1800, max_price_cents: 4000, is_free_teaser: false, is_game_entry: true,
  duration_sec: 312, description_for_ai: "the long one", kind: "video", allowed_override: true,
  pitch_variants: ["line one", "line two"], pitch_source: "default", silent_fire: true, shortcut_entry: true, is_finale: true, access_code: "velvet",
  future_field: { a: 1 }, gone_media_ids: [],
};
const { gone_media_ids: _gone, ...paidSent } = paid;
const settings = {
  step_ratio_max: 1.7, session_reset_hours: 9, p1_delay_min_s: 45, p1_delay_max_s: 120,
  silent_fire_enabled: true, outreach_entry: true,
};

function sequence(over: Record<string, unknown> = {}) {
  return {
    script_id: 7, series_key: "auto", version: 3, name: "Auto script", status: "published",
    ...settings, act_next_series_key: "act2", steps: [teaser, paid], ...over,
  };
}

let sequences: unknown[];
let activeSeriesKey: string | null;

const sequenceFetches = () => relayGet.mock.calls.filter(([p]) => String(p).includes("/sequences")).length;
const publishedPayload = async () => {
  await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
  expect(relayPost.mock.calls[0][0]).toBe("/admin/script-chatter/sequences/publish");
  return relayPost.mock.calls[0][1];
};
const step = (key: string) => {
  const el = document.querySelector<HTMLElement>(`[data-step-key="${key}"]`);
  expect(el).not.toBeNull();
  return within(el!);
};
const field = (key: string, label: string) => step(key).getByLabelText(label) as HTMLInputElement;
const set = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const publish = () => userEvent.click(screen.getByRole("button", { name: "Publish immutable revision" }));

async function openEdit() {
  renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
  await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
}

beforeEach(() => {
  sequences = [sequence()];
  activeSeriesKey = "auto";
  relayGet.mockImplementation(async (path: string) => {
    if (path.includes("/config")) return configResp(activeSeriesKey);
    if (path.includes("/sequences")) return { account_id: ACCT, sequences };
    return {
      account_id: ACCT, reply_owner: "legacy", effective_owner: "legacy", reply_epoch: 1, cb_monitor: cb,
      summary: { tracked_fans: 0, open_offers: 0, hold_human: 0, p15_owed: 0 }, fans: [], decisions: [],
    };
  });
  relayPut.mockImplementation(async () => configResp(activeSeriesKey));
  relayPost.mockResolvedValue({ account_id: ACCT, sequence: sequence({ version: 4 }), gone_media: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ScriptChatterSequenceCard edit", () => {
  it("fills every field without a request and posts an untouched script back unchanged", async () => {
    await openEdit();
    expect(relayPost).not.toHaveBeenCalled();
    expect((screen.getByPlaceholderText("welcome") as HTMLInputElement).value).toBe("auto");
    expect((screen.getByPlaceholderText("Welcome Series") as HTMLInputElement).value).toBe("Auto script");
    expect((screen.getByPlaceholderText("act2") as HTMLInputElement).value).toBe("act2");
    expect(field("auto_2", "Price $").value).toBe("25.5");
    expect(field("auto_2", "Floor $").value).toBe("18");
    expect(field("auto_2", "Pitch lines").value).toBe("line one\nline two");
    expect(field("auto_2", "Game").checked).toBe(true);
    expect(field("step_1", "Teaser").checked).toBe(true);

    await publish();
    const body = await publishedPayload();
    expect(body).toMatchObject({ series_key: "auto", name: "Auto script", act_next_series_key: "act2", set_active: true });
    expect(body.steps[1]).toEqual(paidSent);
    const { min_price_cents: _floor, pitch_variants: _lines, pitch_source: _source, gone_media_ids: _ids, ...teaserRest } = teaser;
    expect(body.steps[0]).toEqual(teaserRest);
  });

  it("keeps every stored field and the version's own settings when only the label changes", async () => {
    await openEdit();
    set(step("auto_2").getByPlaceholderText("Part 2"), "Renamed");
    await publish();
    const body = await publishedPayload();
    expect(body.steps[1]).toEqual({ ...paidSent, label: "Renamed" });
    expect(body).toMatchObject(settings);
  });

  it("keeps stored positions until a step is added or removed", async () => {
    sequences = [sequence({ steps: [{ ...teaser, position: 10 }, { ...paid, position: 20 }] })];
    await openEdit();
    set(step("auto_2").getByPlaceholderText("Part 2"), "Renamed");
    await publish();
    expect((await publishedPayload()).steps.map((s: { position: number }) => s.position)).toEqual([10, 20]);

    relayPost.mockClear();
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(step("step_1").getByRole("button", { name: "Remove step" }));
    await publish();
    expect((await publishedPayload()).steps.map((s: { position: number }) => s.position)).toEqual([1]);
  });

  it("drops the stored length and kind only when the locked media changes", async () => {
    await openEdit();
    set(step("auto_2").getByPlaceholderText(/Media IDs/), "5004 5002");
    await publish();
    expect((await publishedPayload()).steps[1]).toMatchObject({ duration_sec: 312, kind: "video" });

    relayPost.mockClear();
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    set(step("auto_2").getByPlaceholderText(/Media IDs/), "5002, 5003, 5009");
    await publish();
    const sent = (await publishedPayload()).steps[1];
    expect(sent).not.toHaveProperty("duration_sec");
    expect(sent).not.toHaveProperty("kind");
  });

  it("loads and publishes a step that has only the drafted fields", async () => {
    sequences = [sequence({
      steps: [{ media_ids: [6001], price_cents: 2500, min_price_cents: 1800, pitch_source: "default" }],
    })];
    await openEdit();
    expect(field("step_1", "Price $").value).toBe("25");
    expect(field("step_1", "Pitch lines").value).toBe("");
    await publish();
    expect((await publishedPayload()).steps).toEqual([{
      step_key: "step_1", position: 1, label: "Part 1", media_ids: [6001], preview_ids: [], price_cents: 2500,
      min_price_cents: 1800, is_free_teaser: false, is_game_entry: false, description_for_ai: "",
    }]);
  });

  it("drops a preview only when its id leaves the media box", async () => {
    await openEdit();
    set(step("auto_2").getByPlaceholderText(/Media IDs/), "5003, 5004, 5009");
    await publish();
    const sent = (await publishedPayload()).steps[1];
    expect(sent.media_ids).toEqual([5003, 5004, 5009]);
    expect(sent.preview_ids).toEqual([5003]);
  });

  it("leaves the stored maximum alone for a price up to it", async () => {
    await openEdit();
    set(field("auto_2", "Price $"), "40");
    expect(screen.queryByText(/max price for this step/i)).toBeNull();
    await publish();
    expect((await publishedPayload()).steps[1]).toMatchObject({ price_cents: 4000, max_price_cents: 4000 });
  });

  it("posts edited dollars as cents and says so when the price lifts the stored maximum", async () => {
    await openEdit();
    set(field("auto_2", "Price $"), "45.99");
    expect(step("auto_2").getByText("Max price for this step goes up to $45.99.")).toBeTruthy();
    set(field("auto_2", "Floor $"), "30.5");
    await publish();
    expect((await publishedPayload()).steps[1]).toMatchObject({
      price_cents: 4599, min_price_cents: 3050, max_price_cents: 4599,
    });
  });

  it("refuses a floor above the price", async () => {
    await openEdit();
    set(field("auto_2", "Floor $"), "26");
    await publish();
    expect(screen.getByText(/floor cannot be above the price/i)).toBeTruthy();
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("refuses a floor that leaves no whole-dollar price to charge", async () => {
    await openEdit();
    set(field("auto_2", "Floor $"), "25.25");
    await publish();
    expect(screen.getByText(/whole dollars.*\$25\.25 floor needs a price of at least \$26/i)).toBeTruthy();
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("omits a cleared floor and cleared pitch lines", async () => {
    await openEdit();
    set(field("auto_2", "Floor $"), "");
    set(field("auto_2", "Pitch lines"), " \n ");
    await publish();
    const sent = (await publishedPayload()).steps[1];
    expect(sent).not.toHaveProperty("min_price_cents");
    expect(sent).not.toHaveProperty("pitch_variants");
    expect(sent).not.toHaveProperty("pitch_source");
  });

  it("sends edited pitch lines as the owner's and never a seventh", async () => {
    await openEdit();
    set(field("auto_2", "Pitch lines"), "a\n\nb\nc\nd\ne\nf\ng");
    await publish();
    const sent = (await publishedPayload()).steps[1];
    expect(sent.pitch_variants).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(sent).not.toHaveProperty("pitch_source");
  });

  it("does not claim the bot's pitch lines over blank space or a line past the limit", async () => {
    const six = ["a", "b", "c", "d", "e", "f"];
    sequences = [sequence({ steps: [teaser, { ...paid, pitch_variants: six }] })];
    await openEdit();
    set(field("auto_2", "Pitch lines"), ` ${six.join("\n\n")}\ng\n`);
    await publish();
    expect((await publishedPayload()).steps[1]).toMatchObject({ pitch_variants: six, pitch_source: "default" });
  });

  it.each([
    ["auto", true],
    [null, true],
    ["other", false],
  ])("with active series %s, set-active starts %s", async (active, ticked) => {
    activeSeriesKey = active;
    await openEdit();
    expect((screen.getByLabelText("Set as active series") as HTMLInputElement).checked).toBe(ticked);
  });
});

describe("ScriptChatterSequenceCard list and manual publish", () => {
  it("names deleted media on the row and after a publish", async () => {
    sequences = [sequence({ steps: [teaser, { ...paid, gone_media_ids: [5003] }] })];
    relayPost.mockResolvedValue({
      account_id: ACCT, sequence: sequence({ version: 4 }), gone_media: [{ step_key: "auto_2", media_ids: [5004] }],
    });
    await openEdit();
    expect(screen.getByText(/Deleted on OnlyFans: 5003/)).toBeTruthy();
    await publish();
    expect(await screen.findByText(/Published, but .*auto_2: 5004/)).toBeTruthy();
  });

  it("publishes a new script by hand, starting blank after an edit", async () => {
    await openEdit();
    await userEvent.click(screen.getByRole("button", { name: "Close builder" }));
    await userEvent.click(screen.getByRole("button", { name: "Publish revision" }));
    set(step("step_1").getByPlaceholderText(/Media IDs/), "9001");
    set(step("step_2").getByPlaceholderText(/Media IDs/), "9002 9003");
    await publish();
    expect(await publishedPayload()).toEqual({
      account_id: ACCT, series_key: "welcome", name: "Welcome Series", act_next_series_key: null, set_active: true,
      steps: [
        { step_key: "step_1", position: 1, label: "Part 1", media_ids: [9001], preview_ids: [], price_cents: 0, is_free_teaser: true, is_game_entry: false, description_for_ai: "" },
        { step_key: "step_2", position: 2, label: "Part 2", media_ids: [9002, 9003], preview_ids: [], price_cents: 3500, is_free_teaser: false, is_game_entry: false, description_for_ai: "" },
      ],
    });
  });

  it("refetches the sequences after a config save and after an owner switch", async () => {
    renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
    await screen.findByRole("button", { name: "Edit" });
    let before = sequenceFetches();
    set(screen.getByPlaceholderText("default"), "exp_2");
    await userEvent.click(screen.getByRole("button", { name: /Save Script Chatter config/i }));
    await waitFor(() => expect(sequenceFetches()).toBeGreaterThan(before));

    before = sequenceFetches();
    relayPost.mockResolvedValue({ account_id: ACCT, reply_owner: "script", reply_epoch: 2 });
    await userEvent.click(screen.getByRole("button", { name: /Script Chatter \(Full\)/i }));
    await waitFor(() => expect(sequenceFetches()).toBeGreaterThan(before));
  });
});
