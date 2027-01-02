import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

const { relayGet, relayPost } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  relayPost: vi.fn(),
}));

vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      ...actual.relay,
      get: relayGet,
      post: relayPost,
    },
  };
});

vi.mock("@/contexts/UserContext", () => ({
  useUser: () => ({
    user: { user_id: "u1", username: "owner1" },
    loading: false,
  }),
}));

import { RelayError } from "@/lib/relay";
import { renderWithProviders } from "@/test-utils";
import TransferTab from "./TransferTab";

afterEach(() => {
  cleanup();
  relayGet.mockReset();
  relayPost.mockReset();
});

describe("TransferTab own-list load errors (B48b-3)", () => {
  it("surfaces myAccountsQ and myEmployeesQ errors instead of empty-ownership copy", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (path === "/admin/users") {
        return [
          { id: "u1", username: "owner1", created_at: "", last_seen_at: "", account_count: 1 },
          { id: "u2", username: "owner2", created_at: "", last_seen_at: "", account_count: 0 },
        ];
      }
      if (path === "/admin/users/u1/accounts") {
        throw new RelayError(403, null, "models backend down");
      }
      if (path.startsWith("/admin/employees")) {
        throw new RelayError(403, null, "employees backend down");
      }
      return {};
    });

    renderWithProviders(<TransferTab />);

    expect(await screen.findByText("models backend down")).toBeInTheDocument();
    expect(await screen.findByText("employees backend down")).toBeInTheDocument();
    expect(screen.queryByText(/don't own any models/i)).toBeNull();
    expect(screen.queryByText(/don't have any employees/i)).toBeNull();
  });

  it("surfaces a failed first /admin/users load on both cards", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (path === "/admin/users") throw new RelayError(403, null, "users backend down");
      return {};
    });
    renderWithProviders(<TransferTab />);
    await waitFor(() => expect(screen.getAllByText("users backend down")).toHaveLength(2));
  });

  it("keeps the form and success status when a post-transfer refetch fails", async () => {
    let userCalls = 0;
    let accCalls = 0;
    let empCalls = 0;
    relayGet.mockImplementation(async (path: string) => {
      if (path === "/admin/users") {
        userCalls += 1;
        if (userCalls === 1) {
          return [
            { id: "u1", username: "owner1", created_at: "", last_seen_at: "", account_count: 1 },
            { id: "u2", username: "owner2", created_at: "", last_seen_at: "", account_count: 0 },
          ];
        }
        throw new RelayError(403, null, "users refetch down");
      }
      if (path === "/admin/users/u1/accounts") {
        accCalls += 1;
        if (accCalls === 1) {
          return {
            granted: [{ account_id: "acct1", nickname: "Alice", color: null }],
            available: [],
          };
        }
        throw new RelayError(502, null, "acc refetch down");
      }
      if (path.startsWith("/admin/employees")) {
        empCalls += 1;
        if (empCalls === 1) {
          return {
            employees: [
              { id: 7, display_name: "EmpSeven", is_active: true, chatter_id: null },
            ],
          };
        }
        throw new RelayError(403, null, "emp refetch down");
      }
      return {};
    });
    relayPost.mockImplementation(async (path: string) => {
      if (path === "/admin/users/transfer") {
        return { ok: true, from_user_id: "u1", to_user_id: "u2", account_id: "acct1" };
      }
      return { ok: true, id: 7, display_name: "EmpSeven", user_id: "u2" };
    });

    renderWithProviders(<TransferTab />);

    const modelSelect = await screen.findByLabelText("Model");
    const empSelect = await screen.findByLabelText("Employee");
    const toSelects = screen.getAllByLabelText("To");

    fireEvent.change(modelSelect, { target: { value: "acct1" } });
    fireEvent.change(toSelects[0], { target: { value: "u2" } });
    fireEvent.click(screen.getByRole("button", { name: "Transfer model" }));

    await waitFor(() => expect(accCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(userCalls).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText(/Transferred Alice → @owner2/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transfer model" })).toBeInTheDocument();
    expect(screen.queryByText("acc refetch down")).toBeNull();
    expect(screen.queryByText("users refetch down")).toBeNull();

    fireEvent.change(empSelect, { target: { value: "7" } });
    fireEvent.change(toSelects[1], { target: { value: "u2" } });
    fireEvent.click(screen.getByRole("button", { name: "Transfer employee" }));

    await waitFor(() => expect(empCalls).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText(/Transferred EmpSeven → @owner2/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transfer employee" })).toBeInTheDocument();
    expect(screen.queryByText("emp refetch down")).toBeNull();
    expect(screen.queryByText("users refetch down")).toBeNull();
  });
});
