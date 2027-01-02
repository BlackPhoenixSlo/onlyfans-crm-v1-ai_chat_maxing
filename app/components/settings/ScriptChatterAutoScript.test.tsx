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
import type { RebuiltSequence, ScriptStepSpec, VaultRebuildResponse } from "@/hooks/useScriptChatter";
import { relay } from "@/lib/relay";
import { renderWithProviders } from "@/test-utils";

const ACCT = "acct_sc_auto";
const relayGet = relay.get as unknown as Mock;
const relayPost = relay.post as unknown as Mock;

const window0 = { maturity_days: 30, original_gross_cents: 0, charged_back_cents: 0, rate: 0, cohort_tx_count: 0, chargedback_tx_count: 0 };
const cb = {
  account_id: ACCT, computed_at: "2026-12-30T00:00:00", window_30d: window0, window_60d: window0,
  threshold_rate: 0.02, min_gross_cents: 10000, alert_triggered: false,
  aggressive_flag_configured: false, aggressive_auto_paused: false, aggressive_sales_active: false,
};
const need = { videos: 3, photos: 6 };
const unknownCounts = { have: null, need, undescribed: null, denied: null, reason: null, stale_steps: 0 };
const thinCounts = { have: { videos: 2, photos: 5 }, need, undescribed: 14, denied: 8 };

const draftSteps = [
  { step_key: "teaser", position: 1, label: "a little tease", media_ids: [201], price_cents: 0, min_price_cents: 0, is_free_teaser: true },
  {
    step_key: "rung_1", position: 2, label: "a little something", media_ids: [101, 202, 203], price_cents: 3000,
    min_price_cents: 2100, is_free_teaser: false, pitch_variants: ["line one", "line two"], pitch_source: "default",
  },
];
const act1 = {
  series_key: "vault_auto", name: "Vault script", act_next_series_key: null as string | null, steps: draftSteps,
  flattened: false, flattened_rung: null as number | null,
};
const readyDraft = {
  account_id: ACCT, status: "ready", series_key: "vault_auto", name: "Vault script", steps: draftSteps, acts: [act1],
  have: { videos: 5, photos: 20 }, need, undescribed: 0, denied: 0,
};

let autoScript: Record<string, unknown> | undefined;
let activeSeriesKey: string | null;
let sequences: object[];
let draft: () => Promise<unknown>;

function configResp() {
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
    ...(autoScript ? { auto_script: autoScript } : {}),
  };
}

const sequence = {
  script_id: 7, series_key: "mine", version: 1, name: "Mine", status: "published", step_ratio_max: 1.4,
  session_reset_hours: 4, act_next_series_key: null, p1_delay_min_s: 30, p1_delay_max_s: 90, steps: [],
};

const vaultScript = { ...sequence, script_id: 8, series_key: "vault_auto", name: "Vault script" };

const fetches = (part: string) => relayGet.mock.calls.filter(([p]) => String(p).includes(part)).length;
const buildButton = () => screen.findByRole("button", { name: "Build from vault" });
const notice = () => screen.queryByTestId("auto-script-notice");
const formOpen = () => screen.queryByRole("button", { name: "Publish immutable revision" }) !== null;
const publishButton = () => screen.getByRole("button", { name: "Publish immutable revision" }) as HTMLButtonElement;
const activeBox = () => screen.getByLabelText("Set as active series") as HTMLInputElement;
const ownerButtons = () =>
  [/^Legacy/, /^Split/, /^Script Chatter \(Full\)/, /^Draining/, /^Off/].map(
    (name) => screen.getByRole("button", { name }) as HTMLButtonElement,
  );

async function renderTab() {
  renderWithProviders(<ScriptChatterTab accountId={ACCT} />);
  await buildButton();
}

beforeEach(() => {
  autoScript = undefined;
  activeSeriesKey = null;
  sequences = [sequence];
  draft = async () => readyDraft;
  relayGet.mockImplementation(async (path: string) => {
    if (path.includes("/config")) return configResp();
    if (path.includes("/sequences/draft")) return draft();
    if (path.includes("/sequences")) return { account_id: ACCT, sequences };
    return {
      account_id: ACCT, reply_owner: "legacy", effective_owner: "legacy", reply_epoch: 1, cb_monitor: cb,
      summary: { tracked_fans: 0, open_offers: 0, hold_human: 0, p15_owed: 0 }, fans: [], decisions: [],
    };
  });
  relayPost.mockResolvedValue({ account_id: ACCT });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Build from vault", () => {
  it("fetches only on click, fills the form and posts nothing until publish", async () => {
    await renderTab();
    expect(fetches("/sequences/draft")).toBe(0);
    await userEvent.click(await buildButton());
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(relayGet.mock.calls.some(([p]) => p === `/admin/script-chatter/sequences/draft?account_id=${ACCT}`)).toBe(true);
    expect((screen.getByPlaceholderText("welcome") as HTMLInputElement).value).toBe("vault_auto");
    expect((screen.getByPlaceholderText("Welcome Series") as HTMLInputElement).value).toBe("Vault script");
    const rung = within(document.querySelector<HTMLElement>('[data-step-key="rung_1"]')!);
    expect((rung.getByLabelText("Price $") as HTMLInputElement).value).toBe("30");
    expect((rung.getByLabelText("Pitch lines") as HTMLTextAreaElement).value).toBe("line one\nline two");
    expect(screen.getByText(/Nothing changes until you publish/)).toBeTruthy();
    expect(relayPost).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Publish immutable revision" }));
    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
    const [path, body] = relayPost.mock.calls[0];
    expect(path).toBe("/admin/script-chatter/sequences/publish");
    expect(body).toMatchObject({ series_key: "vault_auto", name: "Vault script", set_active: true });
    expect(body.steps[1]).toMatchObject(draftSteps[1]);
  });

  it("does not take over from another active script unless none is active any more", async () => {
    activeSeriesKey = "mine";
    autoScript = { ...unknownCounts, status: "exists" };
    await renderTab();
    await userEvent.click(await buildButton());
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(activeBox().checked).toBe(false);
    cleanup();

    activeSeriesKey = "archived_one";
    autoScript = { ...unknownCounts, status: "no_active_script" };
    await renderTab();
    await userEvent.click(await buildButton());
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(activeBox().checked).toBe(true);
  });

  it.each([
    ["exists", false],
    ["no_active_script", true],
    ["ready", true],
    ["vault_too_thin", true],
  ])("with no active series saved and status %s, set-active starts %s", async (status, ticked) => {
    autoScript = { ...unknownCounts, status };
    await renderTab();
    await userEvent.click(await buildButton());
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(activeBox().checked).toBe(ticked);
  });

  it("with no active series saved, an edit starts active only for the script that is running", async () => {
    autoScript = { ...unknownCounts, status: "exists" };
    sequences = [{ ...sequence, script_id: 9, series_key: "other", name: "Other" }, { ...sequence, version: 2 }];
    await renderTab();
    const [other, running] = await screen.findAllByRole("button", { name: "Edit" });
    await userEvent.click(other);
    expect(activeBox().checked).toBe(false);
    await userEvent.click(running);
    expect(activeBox().checked).toBe(true);
  });

  it.each([
    ["the lower id on a tie", "2026-12-30T10:00:00", 7],
    ["the newer one", "2026-12-30T10:00:01", 9],
  ])("with no active series saved and equal versions, the running script is %s", async (_name, created_at, runs) => {
    autoScript = { ...unknownCounts, status: "exists" };
    const older = { ...sequence, created_at: "2026-12-30T10:00:00" };
    sequences = [older, { ...older, script_id: 9, series_key: "other", name: "Other", created_at }];
    await renderTab();
    const edits = await screen.findAllByRole("button", { name: "Edit" });
    for (const [i, id] of [7, 9].entries()) {
      await userEvent.click(edits[i]);
      expect(activeBox().checked).toBe(id === runs);
    }
  });

  it.each([
    ["a thin vault", { ...readyDraft, ...thinCounts, status: "vault_too_thin", steps: [] }, /2 videos and 5 photos.*3 videos and 6 photos.*14.*8/],
    ["a failed draft", { account_id: ACCT, status: "error", reason: "no whole-dollar price fits" }, /no whole-dollar price fits/],
  ])("says why on %s and leaves the form as it was", async (_name, resp, words) => {
    draft = async () => resp;
    await renderTab();
    await userEvent.click(screen.getByRole("button", { name: "Publish revision" }));
    fireEvent.change(screen.getByPlaceholderText("welcome"), { target: { value: "half_typed" } });
    await userEvent.click(await buildButton());
    expect((await screen.findByTestId("vault-draft-message")).textContent).toMatch(words);
    expect((screen.getByPlaceholderText("welcome") as HTMLInputElement).value).toBe("half_typed");
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("shows a plain sentence when the request itself fails", async () => {
    draft = async () => {
      throw new Error("HTTP 502 upstream");
    };
    await renderTab();
    await userEvent.click(await buildButton());
    const msg = (await screen.findByTestId("vault-draft-message")).textContent;
    expect(msg).toMatch(/try again/i);
    expect(msg).not.toMatch(/502/);
    expect(formOpen()).toBe(false);
  });
});

const twoActs = (over1 = {}, over2 = {}) => ({
  ...readyDraft,
  acts: [
    { ...act1, act_next_series_key: "vault_auto_2", ...over1 },
    {
      ...act1, series_key: "vault_auto_2", name: "Vault script 2", act_next_series_key: "vault_auto",
      steps: [{ ...draftSteps[1], step_key: "act2_rung_1", position: 1, media_ids: [105], silent_fire: true }], ...over2,
    },
  ],
});
const flat = (flattened_rung: number) => ({ flattened: true, flattened_rung });
const formValue = (placeholder: string) => (screen.getByPlaceholderText(placeholder) as HTMLInputElement).value;
const priceOf = (key: string) =>
  within(document.querySelector<HTMLElement>(`[data-step-key="${key}"]`)!).getByLabelText("Price $") as HTMLInputElement;
const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));

describe("Build from vault with two acts", () => {
  beforeEach(() => {
    draft = async () => twoActs();
  });

  it("switches between the acts and keeps the edits made to each", async () => {
    await renderTab();
    await click("Build from vault");
    await waitFor(() => expect(formOpen()).toBe(true));
    expect([formValue("welcome"), formValue("act2")]).toEqual(["vault_auto", "vault_auto_2"]);
    fireEvent.change(priceOf("rung_1"), { target: { value: "41" } });
    await click("Act 2");
    expect([formValue("welcome"), formValue("act2")]).toEqual(["vault_auto_2", "vault_auto"]);
    fireEvent.change(priceOf("act2_rung_1"), { target: { value: "52" } });
    await click("Act 1");
    expect(priceOf("rung_1").value).toBe("41");
    await click("Act 2");
    expect(priceOf("act2_rung_1").value).toBe("52");
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("publishes only the shown act, keeps the other one open and never starts fans at Act 2", async () => {
    await renderTab();
    await click("Build from vault");
    await waitFor(() => expect(formOpen()).toBe(true));
    await click("Act 2");
    fireEvent.change(priceOf("act2_rung_1"), { target: { value: "52" } });
    await click("Act 1");
    expect(activeBox().checked).toBe(true);
    activeSeriesKey = "vault_auto";
    sequences = [sequence, vaultScript];
    await click("Publish immutable revision");
    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(1));
    expect(relayPost.mock.calls[0][1]).toMatchObject({
      series_key: "vault_auto", act_next_series_key: "vault_auto_2", set_active: true });

    await waitFor(() => expect(formValue("welcome")).toBe("vault_auto_2"));
    await waitFor(() => expect(publishButton().disabled).toBe(false));
    expect(screen.queryByText(/Publish Act 1 first/)).toBeNull();
    expect(screen.getByTestId("vault-notes").textContent).toBe(
      "Vault script is published. Vault script 2 is not published yet.");
    expect(activeBox().checked).toBe(false);
    await click("Publish immutable revision");
    await waitFor(() => expect(relayPost).toHaveBeenCalledTimes(2));
    const body = relayPost.mock.calls[1][1];
    expect(body).toMatchObject({ series_key: "vault_auto_2", act_next_series_key: "vault_auto", set_active: false });
    expect(body.steps[0]).toMatchObject({ price_cents: 5200, silent_fire: true });
    await waitFor(() => expect(formOpen()).toBe(false));
  });

  it.each<[string, string | null, Record<string, unknown>[]]>([
    ["Act 1 is not published", null, [sequence]],
    ["Act 1 is archived", "vault_auto", [sequence, { ...vaultScript, status: "archived" }]],
    ["Act 1 is published but no script is active", null, [vaultScript]],
    ["new fans start on another script", "mine", [sequence, vaultScript]],
  ])("does not publish Act 2 while %s", async (_name, active, rows) => {
    activeSeriesKey = active;
    sequences = rows;
    await renderTab();
    await click("Build from vault");
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(publishButton().disabled).toBe(false);
    await click("Act 2");
    expect(publishButton().disabled).toBe(true);
    expect(screen.getByText(/Publish Act 1 first and make it the active series/)).toBeTruthy();
    await userEvent.click(publishButton());
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("keeps the note about the act that is still open after the first one is published", async () => {
    draft = async () => twoActs(flat(2), flat(1));
    await renderTab();
    await click("Build from vault");
    await waitFor(() => expect(formOpen()).toBe(true));
    await click("Publish immutable revision");
    await waitFor(() => expect(screen.getByTestId("vault-notes").textContent).toBe(
      "Vault script is published. Vault script 2 is not published yet." +
      "Vault script 2: part 1 is priced lower because its media is worth less."));
  });

  it("says which part is priced lower only when the draft says so", async () => {
    await renderTab();
    await click("Build from vault");
    await waitFor(() => expect(formOpen()).toBe(true));
    expect(screen.queryByTestId("vault-notes")).toBeNull();

    draft = async () => twoActs(flat(1), flat(2));
    await click("Build from vault");
    await waitFor(() => expect(screen.getByTestId("vault-notes").textContent).toMatch(
      /Vault script: part 1 is priced lower because its media is worth less\.Vault script 2 ends after part 1,/));
  });
});

describe("Rebuild from vault", () => {
  const act1Row: RebuiltSequence = {
    ...vaultScript, script_id: 9, version: 2, act_next_series_key: "vault_auto_2",
    silent_fire_enabled: false, outreach_entry: false, flattened: false, flattened_rung: null,
  };
  const act2Row: RebuiltSequence = {
    ...act1Row, script_id: 10, version: 1, series_key: "vault_auto_2", name: "Vault script 2", act_next_series_key: "vault_auto",
  };
  const published = (...rows: RebuiltSequence[]): VaultRebuildResponse => ({
    account_id: ACCT, status: "published", sequences: rows.length ? rows : [act1Row, act2Row],
  });

  beforeEach(() => {
    sequences = [vaultScript];
    relayPost.mockResolvedValue(published());
  });

  async function openConfirm() {
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Rebuild from vault" }));
  }

  it.each([
    ["no vault script", [sequence]],
    ["an archived one", [sequence, { ...vaultScript, status: "archived" }]],
  ])("is not offered with %s", async (_name, rows) => {
    sequences = rows;
    await renderTab();
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("button", { name: "Rebuild from vault" })).toBeNull();
  });

  it("asks first and sends nothing on cancel", async () => {
    await openConfirm();
    expect(screen.getByTestId("rebuild-confirm").textContent).toContain(
      "Fans who are in the middle of the script finish their current version first. New fans get the new script unless your own script is active. " +
      "Your own edits to this script are replaced.");
    await click("Cancel");
    expect(screen.queryByTestId("rebuild-confirm")).toBeNull();
    expect(relayPost).not.toHaveBeenCalled();
  });

  it("sends one request, is disabled while it runs and then lists both linked acts", async () => {
    let finish!: (value: unknown) => void;
    relayPost.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await openConfirm();
    await click("Rebuild now");
    const running = (await screen.findByRole("button", { name: "Rebuilding…" })) as HTMLButtonElement;
    expect(running.disabled).toBe(true);
    for (const name of ["Rebuild from vault", "Build from vault", "Edit", "Archive", "Cancel"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    await userEvent.click(running);
    expect(relayPost.mock.calls).toEqual([["/admin/script-chatter/sequences/rebuild", { account_id: ACCT }]]);

    sequences = [act1Row, act2Row];
    finish(published());
    await waitFor(() => expect(screen.getByTestId("vault-notes").textContent).toBe(
      "Published: Vault script v2 and Vault script 2 v1."));
    expect(screen.queryByTestId("rebuild-confirm")).toBeNull();
    expect(await screen.findByText("vault_auto · v2")).toBeTruthy();
    expect(screen.getByText("vault_auto_2 · v1")).toBeTruthy();
    expect(screen.getByText("next → vault_auto_2")).toBeTruthy();
    expect(screen.getByText("next → vault_auto")).toBeTruthy();
  });

  it("says which part is priced lower", async () => {
    const rung: ScriptStepSpec = {
      step_key: "act2_rung_1", position: 1, item_id: 31, label: "part 1 of 1", media_ids: [105], preview_ids: [],
      price_cents: 2900, min_price_cents: 2100, max_price_cents: 0, is_free_teaser: false, is_game_entry: false,
      duration_sec: 0, description_for_ai: "", kind: "video", allowed_override: false, silent_fire: false,
      shortcut_entry: false, is_finale: false, access_code: "",
    };
    relayPost.mockResolvedValue(published(act1Row, { ...act2Row, ...flat(1), steps: [rung] }));
    await openConfirm();
    await click("Rebuild now");
    await waitFor(() => expect(screen.getByTestId("vault-notes").textContent).toMatch(
      /Vault script 2: part 1 is priced lower because its media is worth less\.$/));
  });

  it.each([
    ["a thin vault", async () => ({ account_id: ACCT, sequences: [], ...thinCounts, status: "vault_too_thin" }), /Nothing was changed\..*2 videos and 5 photos/],
    ["a failed build", async () => ({ account_id: ACCT, sequences: [], status: "error", reason: "no whole-dollar price fits" }), /Nothing was changed\..*no whole-dollar price fits/],
    ["a failed request", async () => { throw new Error("HTTP 502 upstream"); }, /^The rebuild did not answer\. Check the versions below/],
  ])("says why on %s", async (_name, answer, words) => {
    relayPost.mockImplementation(answer);
    await openConfirm();
    await click("Rebuild now");
    expect((await screen.findByTestId("vault-draft-message")).textContent).toMatch(words);
    expect(screen.queryByTestId("rebuild-confirm")).toBeNull();
    expect(screen.queryByTestId("vault-notes")).toBeNull();
  });
});

describe("Rebuild from vault with a form open", () => {
  const rebuilt = { account_id: ACCT, status: "published", sequences: [] };
  const failed = { account_id: ACCT, status: "error", reason: "no whole-dollar price fits", sequences: [] };
  const openForm: Record<string, () => Promise<void>> = {
    "a draft": async () => {
      await click("Build from vault");
      await waitFor(() => expect(formOpen()).toBe(true));
      fireEvent.change(screen.getByPlaceholderText("welcome"), { target: { value: "renamed" } });
      await click("Act 2");
    },
    "an edit of Act 1": async () => userEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]),
    "an edit of Act 2": async () => userEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]),
    "an edit of another script": async () => userEvent.click(screen.getAllByRole("button", { name: "Edit" })[2]),
  };

  it.each([
    ["closes", "a draft", rebuilt, false],
    ["closes", "an edit of Act 1", rebuilt, false],
    ["closes", "an edit of Act 2", rebuilt, false],
    ["keeps", "an edit of another script", rebuilt, true],
    ["keeps", "a draft", failed, true],
  ])("%s %s", async (_verb, form, answer, stays) => {
    draft = async () => twoActs();
    sequences = [vaultScript, { ...vaultScript, script_id: 9, series_key: "vault_auto_2" }, sequence];
    relayPost.mockResolvedValue(answer);
    await renderTab();
    await screen.findByRole("button", { name: "Rebuild from vault" });
    await openForm[form]();
    expect(formOpen()).toBe(true);
    await click("Rebuild from vault");
    await click("Rebuild now");
    await waitFor(() => expect(screen.queryByTestId("rebuild-confirm")).toBeNull());
    expect(formOpen()).toBe(stays);
    if (stays) return;
    await click("Publish revision");
    expect(formValue("welcome")).toBe("welcome");
    expect(document.querySelectorAll("[data-step-key^='step_']")).toHaveLength(2);
  });
});

describe("auto script notice", () => {
  it("shows the counts for a thin vault and keeps the owner switch usable", async () => {
    autoScript = { ...unknownCounts, ...thinCounts, status: "vault_too_thin" };
    await renderTab();
    expect(notice()?.textContent).toMatch(/2 videos and 5 photos.*3 videos and 6 photos.*14.*8/);
    expect(ownerButtons().every((b) => !b.disabled)).toBe(true);
  });

  it("points to the button when no script is active", async () => {
    autoScript = { ...unknownCounts, status: "no_active_script" };
    await renderTab();
    expect(notice()?.textContent).toMatch(/not be built automatically again.*Build from vault/);
    expect(notice()?.textContent).not.toMatch(/videos/);
    expect(ownerButtons().every((b) => !b.disabled)).toBe(true);
  });

  it("shows the reason of a failed draft", async () => {
    autoScript = { ...unknownCounts, status: "error", reason: "no whole-dollar price fits" };
    await renderTab();
    expect(notice()?.textContent).toMatch(/no whole-dollar price fits/);
    expect(notice()?.textContent).not.toMatch(/videos/);
    expect(ownerButtons().every((b) => !b.disabled)).toBe(true);
  });

  it.each([[1, /1 step of the active script is skipped/], [2, /2 steps of the active script are skipped/]])(
    "says that %i steps are skipped",
    async (stale_steps, words) => {
      autoScript = { ...unknownCounts, status: "exists", stale_steps };
      await renderTab();
      expect(notice()?.textContent).toMatch(words);
    },
  );

  it.each([
    ["exists", { ...unknownCounts, status: "exists" }],
    ["ready", { ...unknownCounts, ...thinCounts, status: "ready" }],
    ["missing", undefined],
  ])("shows nothing when the status is %s", async (_name, value) => {
    autoScript = value;
    await renderTab();
    expect(notice()).toBeNull();
  });

  it("appears right after the active script is archived", async () => {
    autoScript = { ...unknownCounts, status: "exists" };
    await renderTab();
    const archive = await screen.findByRole("button", { name: "Archive" });
    autoScript = { ...unknownCounts, status: "no_active_script" };
    await userEvent.click(archive);
    await waitFor(() => expect(notice()?.textContent).toMatch(/Build from vault/));
  });
});
