import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));

vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return { ...actual, relay: { ...actual.relay, get: relayGet } };
});
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: { accounts: [{ id: "7100001", nickname: "Kept" }] } }),
}));

import { renderWithProviders } from "@/test-utils";
import ChattersTab from "./ChattersTab";

afterEach(() => {
  cleanup();
  relayGet.mockReset();
});

async function openEditor(accounts_limited: boolean) {
  relayGet.mockImplementation(async (path: string) =>
    path === "/admin/chatters"
      ? [{ id: "c1", username: "chatty", display_name: null, color: null,
           employee_id_for_this_owner: null, created_at: "", last_seen_at: "" }]
      : { account_ids: [], accounts_limited, folder_access: {} });
  renderWithProviders(<ChattersTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Access" }));
  return {
    limit: await screen.findByRole("checkbox", { name: /Limit which models/ }),
    save: screen.getByRole("button", { name: "Save access" }),
  };
}

describe("chatter access editor", () => {
  it("a chatter limited to models the owner gave away is not shown (or saved) as unlimited", async () => {
    const { limit, save } = await openEditor(true);
    expect(limit).toBeChecked();
    expect(save).toBeDisabled();
  });

  it("no limit stays off and savable", async () => {
    const { limit, save } = await openEditor(false);
    expect(limit).not.toBeChecked();
    expect(save).toBeEnabled();
  });

  it("a saved folder grant stays ticked when the folder list numbers its id", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (path === "/admin/chatters") {
        return [{ id: "c1", username: "chatty", display_name: null, color: null,
                  employee_id_for_this_owner: null, created_at: "", last_seen_at: "" }];
      }
      if (path.startsWith("/admin/chatters/")) {
        return { account_ids: [], accounts_limited: false, folder_access: { "7100001": ["5"] } };
      }
      return { list: [{ id: 5, name: "Beach", type: "custom" }], hasMore: false };
    });
    renderWithProviders(<ChattersTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Access" }));
    expect(await screen.findByRole("checkbox", { name: "Beach" })).toBeChecked();
  });
});
