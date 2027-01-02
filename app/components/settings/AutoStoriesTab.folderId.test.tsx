// Fansly folder and media ids are strings past 2^53: Number() names another folder.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { inFlowSave, renderWithProviders } from "@/test-utils";

const F1 = "951404711209099264";
const F2 = "951404711209099265";
const h = vi.hoisted(() => ({ patches: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  const rule = { id: 1, account_id: "A", kind: "auto_stories", name: "s", is_enabled: true,
    every_seconds: 3600, payload: { folder_id: "951404711209099264", media_files: ["951404711209099270"] } };
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(async (u: string) => (u.startsWith("/admin/automation-rules") ? { rules: [rule] } : {})),
      patch: vi.fn(async (_u: string, b: { payload: Record<string, unknown> }) => {
        h.patches.push(b.payload);
        return { ...rule, payload: b.payload };
      }),
    },
  };
});
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [{ id: "A", nickname: "Alice", color: "#fff" }];
  return { useActiveAccounts: () => accounts };
});
vi.mock("@/hooks/useVaultMedia", () => ({
  useVaultLists: () => ({
    data: { list: [
      { id: "951404711209099264", name: "One", photosCount: 1 },
      { id: "951404711209099265", name: "Two", photosCount: 1 },
    ] }, isLoading: false }),
}));
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));

import AutoStoriesTab from "@/components/settings/AutoStoriesTab";

beforeEach(() => { h.patches = []; });
afterEach(() => cleanup());

it("shows, keeps and changes a string folder id digit for digit", async () => {
  renderWithProviders(<AutoStoriesTab />);
  const folder = (await screen.findByDisplayValue(/^One/)) as HTMLSelectElement;
  expect(folder.value).toBe(F1);
  fireEvent.click(inFlowSave("Save changes"));
  await waitFor(() => expect(h.patches).toHaveLength(1));
  expect(h.patches[0]).toMatchObject({ folder_id: F1, media_files: ["951404711209099270"] });
  await waitFor(() => expect(inFlowSave("Save changes")).not.toBeDisabled());
  fireEvent.change(folder, { target: { value: F2 } });
  fireEvent.click(inFlowSave("Save changes"));
  await waitFor(() => expect(h.patches).toHaveLength(2));
  expect(h.patches[1].folder_id).toBe(F2);
});
