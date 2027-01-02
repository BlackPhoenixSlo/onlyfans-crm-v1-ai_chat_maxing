// Real useAutomations hooks + real QueryClient; only the relay transport is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";
import type { AutomationRule } from "@/hooks/useAutomations";

const h = vi.hoisted(() => ({
  rules: {} as Record<string, AutomationRule[]>,
  gate: null as null | Promise<void>,
  writes: [] as Array<[string, string, Record<string, unknown>]>,
}));

const stripNulls = (p: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null));

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(async (u: string) => ({
        rules: structuredClone(h.rules[new URL("http://x" + u).searchParams.get("account_id")!] ?? []),
      })),
      patch: vi.fn(async (u: string, b: Record<string, unknown>) => {
        h.writes.push(["patch", u, b]);
        if (h.gate) await h.gate;
        const id = Number(u.split("/").pop());
        const r = Object.values(h.rules).flat().find((x) => x.id === id)!;
        Object.assign(r, {
          every_seconds: b.every_seconds,
          is_enabled: b.is_enabled,
          payload: stripNulls((b.payload ?? {}) as Record<string, unknown>),
        });
        return structuredClone(r);
      }),
      post: vi.fn(async (u: string, b: Record<string, unknown>) => {
        h.writes.push(["post", u, b]);
        if (h.gate) await h.gate;
        const r = {
          id: 900,
          ...b,
          payload: stripNulls((b.payload ?? {}) as Record<string, unknown>),
        } as unknown as AutomationRule;
        h.rules[String(b.account_id)] = [r];
        return structuredClone(r);
      }),
    },
  };
});

vi.mock("@/hooks/useAccounts", () => {
  const accounts = [
    { id: "A", nickname: "Alice", color: "#fff" },
    { id: "B", nickname: "Bella", color: "#fff" },
  ];
  return { useActiveAccounts: () => accounts };
});
vi.mock("@/hooks/useMassNudge", () => ({
  useMassNudgeBulk: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useMassNudgePreview: () => ({ isPending: false, data: null, mutateAsync: vi.fn() }),
}));
vi.mock("@/components/automations/EditRuleJsonModal", () => ({ EditRuleJsonButton: () => null }));
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));

import MassNudgeTab from "@/components/settings/MassNudgeTab";

const makeRule = (id: number, acct: string, mins: number, cooldown: number) =>
  ({
    id,
    account_id: acct,
    kind: "mass_nudge",
    name: "Mass Nudge",
    is_enabled: true,
    every_seconds: mins * 60,
    payload: {
      with_image: true,
      exclude_replied_hours: cooldown,
      exclude_inbound_hours: cooldown,
      slots: { default: {} },
    },
  }) as unknown as AutomationRule;

const cd = () => screen.getByLabelText(/Re-nudge cooldown/i) as HTMLInputElement;
const every = () => screen.getByLabelText(/Send every/i) as HTMLInputElement;
const applyBtn = () => screen.getByRole("button", { name: /Apply to 2 models/i });
const saveBtn = () => screen.getAllByRole("button", { name: /Save changes|Create automation/i })[0];
const pick = (v: string) => fireEvent.change(screen.getByLabelText(/^Account$/i), { target: { value: v } });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });

let releaseGate: () => void = () => {};
const holdWrites = () => {
  h.gate = new Promise<void>((resolve) => {
    releaseGate = () => resolve();
  });
};

beforeEach(() => {
  h.rules = { A: [makeRule(1, "A", 30, 5)], B: [makeRule(2, "B", 90, 7)] };
  h.gate = null;
  h.writes = [];
});

afterEach(() => {
  cleanup();
});

describe("MassNudgeTab save resync race guards (B36)", () => {
  it("stores a cooldown of 0 and reads it back as 0", async () => {
    renderWithProviders(<MassNudgeTab />);
    await waitFor(() => expect(cd().value).toBe("5"));
    fireEvent.change(cd(), { target: { value: "0" } });
    fireEvent.click(saveBtn());
    await settle();
    expect((h.writes[0][2].payload as Record<string, unknown>).exclude_replied_hours).toBe(0);
    expect(cd().value).toBe("0");
    expect(applyBtn()).not.toBeDisabled();
  });

  it("keeps account B's form when switching A->B while A's save is in flight", async () => {
    renderWithProviders(<MassNudgeTab />);
    await waitFor(() => expect(cd().value).toBe("5"));
    fireEvent.change(cd(), { target: { value: "6" } });
    holdWrites();
    fireEvent.click(saveBtn());
    await settle();
    pick("B");
    await waitFor(() => expect(cd().value).toBe("7"));
    releaseGate();
    await settle();
    expect([cd().value, every().value]).toEqual(["7", "90"]);
  });

  it("takes no edits while a save is in flight, so none can be lost behind Saved", async () => {
    renderWithProviders(<MassNudgeTab />);
    await waitFor(() => expect(cd().value).toBe("5"));
    fireEvent.change(cd(), { target: { value: "6" } });
    holdWrites();
    fireEvent.click(saveBtn());
    await settle();
    expect(every()).toBeDisabled();
    releaseGate();
    await settle();
    expect(every()).not.toBeDisabled();
    expect(cd().value).toBe("6");
  });

  it("keeps rule-less account B's defaults when switching mid-create from A", async () => {
    h.rules = { A: [], B: [] };
    renderWithProviders(<MassNudgeTab />);
    await settle();
    fireEvent.change(cd(), { target: { value: "6" } });
    holdWrites();
    fireEvent.click(saveBtn());
    await settle();
    pick("B");
    await settle();
    releaseGate();
    await settle();
    expect(cd().value).toBe("12");
  });

  it("offers Apply only once a rule exists, cooldown 0 included", async () => {
    h.rules = { A: [], B: [] };
    renderWithProviders(<MassNudgeTab />);
    await settle();
    expect(applyBtn()).toBeDisabled();
    fireEvent.change(cd(), { target: { value: "0" } });
    fireEvent.click(saveBtn());
    await settle();
    expect(applyBtn()).not.toBeDisabled();
  });
});
