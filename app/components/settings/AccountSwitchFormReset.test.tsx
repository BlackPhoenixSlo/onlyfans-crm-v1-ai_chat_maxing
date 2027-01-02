// Real useAutomations hooks + real QueryClient; only the relay transport is faked.
// One account's rules must never be shown, edited or saved under another account.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { inFlowSave, renderWithProviders } from "@/test-utils";
import type { AutomationRule } from "@/hooks/useAutomations";

const h = vi.hoisted(() => ({
  rules: {} as Record<string, unknown[]>,
  /** Accounts whose rules read never answers / answers with an error. */
  pending: new Set<string>(),
  failing: new Set<string>(),
  config: null as unknown,
  writeGate: null as null | Promise<void>,
  writes: [] as Array<[string, string, Record<string, unknown>]>,
}));

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  const write = (verb: string) =>
    vi.fn(async (u: string, b: Record<string, unknown>) => {
      h.writes.push([verb, u, b]);
      if (h.writeGate) await h.writeGate;
      const id = Number(u.split("/").pop()) || 900;
      if (verb === "post" && u === "/admin/automation-rules") {
        h.rules[String(b.account_id)] = [...(h.rules[String(b.account_id)] ?? []), { id, ...b }];
      }
      return verb === "put" ? { ok: true, ...b } : { id, ...b };
    });
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(async (u: string) => {
        const url = new URL("http://x" + u);
        const acct = url.searchParams.get("account_id") ?? "";
        if (url.pathname === "/admin/automation-rules") {
          if (h.pending.has(acct)) return new Promise(() => {});
          if (h.failing.has(acct)) throw new Error("relay 500");
          return { rules: structuredClone(h.rules[acct] ?? []) };
        }
        if (url.pathname.startsWith("/admin/account-config")) return structuredClone(h.config);
        if (url.pathname.startsWith("/admin/funnels")) return { funnels: [] };
        return {};
      }),
      post: write("post"), patch: write("patch"), put: write("put"),
      delete: vi.fn(), uploadFile: vi.fn(),
    },
  };
});
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [
    { id: "acctA", nickname: "Alice", color: "#fff" },
    { id: "acctB", nickname: "Bella", color: "#fff" },
  ];
  return { useActiveAccounts: () => accounts };
});
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));
vi.mock("@/hooks/useVaultMediaByIds", () => ({ useVaultMediaByIds: () => ({}) }));
vi.mock("@/contexts/EmployeeContext", () => ({ useEmployee: () => ({ current: { id: 1 } }) }));

import BrainPanel from "@/components/automations/BrainPanel";
import { EditRuleJsonButton } from "@/components/automations/EditRuleJsonModal";
import { MassFunnelsTab } from "@/components/automations/FunnelEditor";
import AutoFollowTab from "@/components/growth/AutoFollowTab";
import PromoReactivateCard from "@/components/growth/PromoReactivateCard";
import AutoStoriesTab from "@/components/settings/AutoStoriesTab";
import MassMessagesTab from "@/components/settings/MassMessagesTab";
import MassNudgeTab from "@/components/settings/MassNudgeTab";
import OnlineBlastTab from "@/components/settings/OnlineBlastTab";

const rule = (id: number, account_id: string, kind: string, over: Partial<AutomationRule> = {}) =>
  ({ id, account_id, kind, name: kind, is_enabled: false, every_seconds: 3600, payload: {}, ...over });

const SAVE = /^(Save changes|Create automation)$/;
const enabledBox = () => screen.getByLabelText(/^Enabled$/i) as HTMLInputElement;
/** The Mass messages tab also POSTs a cache refresh of its own. */
const ruleWrites = () => h.writes.filter(([, u]) => u.startsWith("/admin/automation-rules"));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

beforeEach(() => {
  h.rules = {};
  h.pending = new Set();
  h.failing = new Set();
  h.writeGate = null;
  h.writes = [];
});
afterEach(() => cleanup());

/** Every form of one shape: an Enabled box, one Save, one rule per account. */
const FORMS = [
  { name: "AutoStoriesTab", kind: "auto_stories", ownPicker: true, el: () => <AutoStoriesTab /> },
  { name: "MassNudgeTab", kind: "mass_nudge", ownPicker: true, el: () => <MassNudgeTab /> },
  { name: "OnlineBlastTab", kind: "online_blast", ownPicker: true, el: () => <OnlineBlastTab /> },
  { name: "AutoFollowTab", kind: "auto_follow", ownPicker: false,
    el: (a: string) => <AutoFollowTab accountId={a} /> },
  { name: "PromoReactivateCard", kind: "promo_reactivate", ownPicker: false,
    el: (a: string) => <PromoReactivateCard accountId={a} /> },
];

describe.each(FORMS)("$name on an account switch", ({ kind, ownPicker, el }) => {
  const mount = () => {
    const view = renderWithProviders(el("acctA"));
    return (a: string) => {
      if (ownPicker) fireEvent.change(screen.getByLabelText(/^Account$/i), { target: { value: a } });
      else view.rerender(el(a));
    };
  };

  it("holds Save until the new account's own rules arrive", async () => {
    h.rules.acctA = [rule(1, "acctA", kind)];
    h.pending.add("acctB");
    const switchTo = mount();
    await waitFor(() => expect(inFlowSave(SAVE)).toHaveTextContent("Save changes"));
    await waitFor(() => expect(inFlowSave(SAVE)).not.toBeDisabled());

    switchTo("acctB");
    await settle();
    expect(inFlowSave(SAVE)).toBeDisabled();
    expect(screen.getAllByText(/Loading this account's automations/).length).toBeGreaterThan(0);
    fireEvent.click(inFlowSave(SAVE));
    await settle();
    expect(h.writes).toEqual([]);
  });

  it("says why Save is off when the rules cannot be read", async () => {
    h.failing.add("acctA");
    mount();
    expect((await screen.findAllByText(/Couldn't load this account's automations/)).length).toBeGreaterThan(0);
    expect(inFlowSave(SAVE)).toBeDisabled();
  });

  it("drops unsaved edits between two accounts without a rule", async () => {
    const switchTo = mount();
    await waitFor(() => expect(inFlowSave(SAVE)).not.toBeDisabled());
    const initial = enabledBox().checked;
    fireEvent.click(enabledBox());
    expect(enabledBox().checked).toBe(!initial);
    switchTo("acctB");
    await settle();
    expect(enabledBox().checked).toBe(initial);
  });
});

it.each(FORMS.filter((f) => f.kind !== "promo_reactivate"))(
  "$name locks its fields while a save is in flight", async ({ kind, el }) => {
    h.rules.acctA = [rule(1, "acctA", kind, { payload: { folder_id: 10 } })];
    renderWithProviders(el("acctA"));
    await waitFor(() => expect(inFlowSave(SAVE)).not.toBeDisabled());
    let release = () => {};
    h.writeGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(inFlowSave(SAVE));
    await waitFor(() => expect(ruleWrites()).toHaveLength(1));
    expect(enabledBox()).toBeDisabled();
    release();
    await waitFor(() => expect(enabledBox()).not.toBeDisabled());
  });

it("PromoReactivateCard keeps Saved after the first create, and drops it on a switch", async () => {
  const { rerender } = renderWithProviders(<PromoReactivateCard accountId="acctA" />);
  await waitFor(() => expect(inFlowSave(SAVE)).not.toBeDisabled());
  fireEvent.click(inFlowSave("Create automation"));
  expect(await screen.findByText(/Saved/i)).toBeInTheDocument();
  expect(inFlowSave(SAVE)).toHaveTextContent("Save changes");
  rerender(<PromoReactivateCard accountId="acctB" />);
  expect(screen.queryByText(/Saved/i)).toBeNull();
});

it("a failed rules read can be retried from the note", async () => {
  h.failing.add("acctA");
  renderWithProviders(<PromoReactivateCard accountId="acctA" />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  h.failing.clear();
  fireEvent.click(retry);
  await waitFor(() => expect(inFlowSave(SAVE)).not.toBeDisabled());
  expect(screen.queryByText(/Couldn't load/)).toBeNull();
});

describe("BrainPanel on an account switch", () => {
  const config = (persona: string) => ({
    account_id: "acctA",
    config: { voice: "her", persona, persona_facts: {}, time_activities: {},
              time_images: {}, model_by_purpose: {}, language: "en", location: null,
              timezone: null, utc_offset: 0, daily_cost_cap_cents: 100, model: null },
    defaults: { persona: "" },
    defaults_by_voice: { her: { persona: "" }, him: { persona: "" } },
    persona_fact_fields: [], persona_fact_fields_by_voice: { her: [], him: [] },
    slots: [], model_options: [], purposes: [], languages: [{ code: "en", label: "English" }],
  });
  beforeEach(() => { h.config = config("her own voice"); });
  const pick = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  it("never saves welcome or follow-ups onto the account it left", async () => {
    h.rules.acctA = [rule(1, "acctA", "send_welcome"), rule(2, "acctA", "send_followup")];
    h.pending.add("acctB");
    renderWithProviders(<BrainPanel />);
    await screen.findByText("Save welcome");
    pick("Bella");
    const welcome = await screen.findByRole("button", { name: "Enable welcome" });
    const followup = screen.getByRole("button", { name: "Save follow-ups" });
    expect(welcome).toBeDisabled();
    expect(followup).toBeDisabled();
    fireEvent.click(welcome);
    fireEvent.click(followup);
    await settle();
    expect(h.writes).toEqual([]);
  });

  it("creates no second rule when the rules cannot be read, and says so", async () => {
    h.failing.add("acctA");
    renderWithProviders(<BrainPanel />);
    const welcome = await screen.findByRole("button", { name: "Enable welcome" });
    expect(await screen.findAllByText(/Couldn't load this account's automations/)).toHaveLength(2);
    fireEvent.click(welcome);
    fireEvent.click(screen.getByRole("button", { name: "Save follow-ups" }));
    await settle();
    expect(h.writes).toEqual([]);
  });

  it("drops unsaved welcome edits between two accounts without a rule", async () => {
    renderWithProviders(<BrainPanel />);
    await screen.findByText("Enable welcome");
    await settle();
    const pace = () => screen.getByText("Pace it like a person")
      .closest("label")!.querySelector("input")!;
    fireEvent.click(pace());
    expect(pace().checked).toBe(false);
    pick("Bella");
    await screen.findByText("Enable welcome");
    await settle();
    expect(pace().checked).toBe(true);
  });

  it.each([
    ["Save welcome", "send_welcome"],
    ["Save follow-ups", "send_followup"],
  ])("a %s that lands after the switch says nothing on the new account", async (button, kind) => {
    for (const id of ["acctA", "acctB"]) h.rules[id] = [rule(id === "acctA" ? 1 : 2, id, kind)];
    renderWithProviders(<BrainPanel />);
    const save = await screen.findByRole("button", { name: button });
    await waitFor(() => expect(save).toBeEnabled());
    let release = () => {};
    h.writeGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(save);
    await waitFor(() => expect(ruleWrites()).toHaveLength(1));
    pick("Bella");
    await settle();
    release();
    await settle();
    expect(screen.queryByText("Saved.")).toBeNull();
  });

  it("a brain save that lands after the switch leaves the new account's form alone", async () => {
    renderWithProviders(<BrainPanel />);
    await screen.findByDisplayValue("her own voice");
    let release = () => {};
    h.writeGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(screen.getAllByRole("button", { name: /^Save brain$/ })[0]);
    await settle();
    h.config = config("the other account's voice");
    pick("Bella");
    await screen.findByDisplayValue("the other account's voice");
    release();
    await settle();
    expect(screen.getByDisplayValue("the other account's voice")).toBeInTheDocument();
  });
});

it("auto-unsend creates no second rule while its rules are unread", async () => {
  h.failing.add("acctA");
  h.pending.add("acctB");
  renderWithProviders(<MassMessagesTab />);
  await screen.findByText(/Couldn't load this account's automations/);
  const saves = screen.getAllByRole("button", { name: "Save" });
  expect(saves).toHaveLength(2);
  saves.forEach((b) => { expect(b).toBeDisabled(); fireEvent.click(b); });
  await settle();
  expect(ruleWrites()).toEqual([]);
});

it("the reply-walker toggle waits for this account's rules", async () => {
  h.rules.acctA = [rule(1, "acctA", "reply_mass_funnel", { is_enabled: true })];
  h.pending.add("acctB");
  const view = renderWithProviders(<MassFunnelsTab accountId="acctA" />);
  await screen.findByRole("button", { name: "Disable" });
  view.rerender(<MassFunnelsTab accountId="acctB" />);
  const enable = await screen.findByRole("button", { name: /Enable \(every 2 min\)/ });
  expect(enable).toBeDisabled();
  fireEvent.click(enable);
  await settle();
  expect(ruleWrites()).toEqual([]);
});

it("the JSON editor never writes one account's payload onto another's rule", async () => {
  h.rules.acctA = [rule(1, "acctA", "auto_stories", { payload: { owner: "alice" } })];
  h.rules.acctB = [rule(2, "acctB", "auto_stories", { payload: { owner: "bella" } })];
  const view = renderWithProviders(<EditRuleJsonButton accountId="acctA" kind="auto_stories" />);
  await waitFor(() => expect(screen.getByRole("button")).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button"));
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("alice");
  view.rerender(<EditRuleJsonButton accountId="acctB" kind="auto_stories" />);
  await waitFor(() =>
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("bella"));
  const dialog = screen.getByRole("textbox").closest("div.fixed") ?? document.body;
  fireEvent.click(within(dialog as HTMLElement).getByRole("button", { name: /^Save/ }));
  await waitFor(() => expect(h.writes).toHaveLength(1));
  expect(h.writes[0][1]).toBe("/admin/automation-rules/2");
  expect((h.writes[0][2] as { payload: unknown }).payload).toEqual({ owner: "bella" });
});
