import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn() },
  };
});
vi.mock("@/components/settings/JsonConfigModal", () => ({
  EditRawJsonButton: () => null,
}));
vi.mock("@/components/settings/VaultFolderPicker", () => ({
  SingleFolderRow: () => null,
  VaultFolderPicker: () => null,
}));

import UpsellerTab from "@/components/settings/UpsellerTab";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const relayPost = relay.post as unknown as Mock;
const relayPut = relay.put as unknown as Mock;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("UpsellerTab prompt-shape-all cache invalidation (B48a)", () => {
  it("refetches ai-chatter config after prompt-shape-all so a subsequent Save does not revert the flags", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let serverPromptShape = false;

    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/ai-chatter-config")) {
        return {
          account_id: "acct1",
          defaults: { prompt_regroup: false, enabled: true },
          config: { prompt_regroup: serverPromptShape, enabled: true },
          script_pack: {},
          starter_singles: [],
          slot_help: {},
        };
      }
      if (path.startsWith("/admin/catalog/singles")) {
        return { singles: [] };
      }
      return {};
    });

    relayPost.mockImplementation(async (path: string, body: { enabled?: boolean }) => {
      if (path === "/admin/ai-chatter-config/prompt-shape-all") {
        serverPromptShape = Boolean(body?.enabled);
        return { count: 1, enabled: serverPromptShape };
      }
      return {};
    });

    relayPut.mockResolvedValue({ ok: true });

    renderWithProviders(<UpsellerTab accountId="acct1" />);

    const enableAllBtn = await screen.findByRole("button", { name: /Enable on all models/i });
    fireEvent.click(enableAllBtn);

    await screen.findByText(/Enabled on 1 model/i);

    // Click the first "Save Upseller settings" button (in-flow or sticky bar)
    const saveBtns = screen.getAllByRole("button", { name: /Save Upseller settings/i });
    fireEvent.click(saveBtns[0]);

    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    const [, putBody] = relayPut.mock.calls[0] as [string, { config: Record<string, unknown> }];
    expect(putBody.config.prompt_regroup).toBe(true);
  });

  it("refuses prompt-shape-all when unsaved form edits exist so refetch never wipes them", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/ai-chatter-config")) {
        return {
          account_id: "acct1",
          defaults: { prompt_regroup: false, enabled: true, smart_pricing_enabled: false },
          config: { prompt_regroup: false, enabled: true, smart_pricing_enabled: false },
          script_pack: {},
          starter_singles: [],
          slot_help: {},
        };
      }
      if (path.startsWith("/admin/catalog/singles")) {
        return { singles: [] };
      }
      return {};
    });

    renderWithProviders(<UpsellerTab accountId="acct1" />);

    const enableAllBtn = await screen.findByRole("button", { name: /Enable on all models/i });
    // Toggle any checkbox to create an unsaved edit
    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    const target = checkboxes[0];
    const wasChecked = target.checked;
    fireEvent.click(target);
    expect(target.checked).toBe(!wasChecked);

    fireEvent.click(enableAllBtn);

    expect(await screen.findByText("Save your changes first.")).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(relayPost).not.toHaveBeenCalled();
    expect(target.checked).toBe(!wasChecked);
  });
});
