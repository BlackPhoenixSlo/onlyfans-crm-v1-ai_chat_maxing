// "0 = off" must be stored as 0: an absent key is the engine's default window, and the
// form used to read an absent unsend back as 1 hour and store that on the next save.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { inFlowSave, renderWithProviders } from "@/test-utils";

const h = vi.hoisted(() => ({
  rule: null as null | { id: number; payload: Record<string, unknown> },
  patches: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(async (u: string) =>
        u.startsWith("/admin/automation-rules") ? { rules: h.rule ? [structuredClone(h.rule)] : [] } : {}),
      patch: vi.fn(async (_u: string, b: { payload: Record<string, unknown> }) => {
        h.patches.push(b.payload);
        // The relay drops null keys.
        h.rule!.payload = Object.fromEntries(Object.entries(b.payload).filter(([, v]) => v !== null));
        return structuredClone(h.rule);
      }),
    },
  };
});
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [{ id: "A", nickname: "Alice", color: "#fff" }];
  return { useActiveAccounts: () => accounts };
});
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));

import OnlineBlastTab from "@/components/settings/OnlineBlastTab";

const field = (label: RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const LABELS = [/Skip DMed within/, /Skip repliers within/, /Auto-unsend after/];
const mount = async () => {
  renderWithProviders(<OnlineBlastTab />);
  await waitFor(() => expect(inFlowSave("Save changes")).not.toBeDisabled());
};

beforeEach(() => {
  h.patches = [];
  h.rule = { id: 1, kind: "online_blast", account_id: "A", name: "Online Blast", is_enabled: true,
    every_seconds: 3600,
    payload: { exclude_replied_hours: 8, exclude_inbound_hours: 8, unsend_after_hours: 2 } } as never;
});
afterEach(() => cleanup());

it("sends 0 for all three hour fields and reads it back as 0", async () => {
  await mount();
  await waitFor(() => expect(field(LABELS[2]).value).toBe("2"));
  LABELS.forEach((l) => fireEvent.change(field(l), { target: { value: "0" } }));
  fireEvent.click(inFlowSave("Save changes"));
  await waitFor(() => expect(h.patches).toHaveLength(1));
  expect(h.patches[0]).toMatchObject(
    { exclude_replied_hours: 0, exclude_inbound_hours: 0, unsend_after_hours: 0 });
  cleanup();
  await mount();
  await waitFor(() => expect(LABELS.map((l) => field(l).value)).toEqual(["0", "0", "0"]));
});

it("shows a saved rule without an unsend key as off, not as 1 hour", async () => {
  delete h.rule!.payload.unsend_after_hours;
  await mount();
  await waitFor(() => expect(field(LABELS[0]).value).toBe("8"));
  expect(field(LABELS[2]).value).toBe("0");
});
