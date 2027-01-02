import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({ relay: { get: vi.fn(), delete: vi.fn() } }));

import { UserProvider } from "@/contexts/UserContext";
import { ChatterProvider } from "@/contexts/ChatterContext";
import { useAccounts } from "@/hooks/useAccounts";
import AccountsTable from "@/components/setup/AccountsTable";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;

function BothConsumers() {
  useAccounts();
  return <AccountsTable />;
}

describe("AccountsTable principal-scoped accounts cache", () => {
  let qc: QueryClient;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    relayGet.mockReset();
    fetchMock = vi.fn();
    window.localStorage.clear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    qc.clear();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("does not fetch /admin/accounts or create unscoped ['accounts'] cache when unauthenticated", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => null });
    relayGet.mockResolvedValue({ accounts: [{ id: "leaked-acct" }], active_account_id: "leaked-acct" });

    render(
      <QueryClientProvider client={qc}>
        <UserProvider>
          <AccountsTable />
        </UserProvider>
      </QueryClientProvider>,
    );

    await new Promise((r) => setTimeout(r, 40));
    const acctCalls = relayGet.mock.calls.filter(([p]) => p === "/admin/accounts");
    expect(acctCalls).toHaveLength(0);
    expect(qc.getQueryData(["accounts"])).toBeUndefined();
  });

  it("shares the single ['accounts', userId] cache entry with useAccounts() and makes 1 fetch", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/auth/me") {
        return Promise.resolve({ ok: true, json: async () => ({ user_id: "u-alice", username: "alice" }) });
      }
      return Promise.resolve({ ok: false, json: async () => null });
    });
    relayGet.mockImplementation((path: string) => {
      if (path === "/admin/accounts") {
        return Promise.resolve({ accounts: [{ id: "acct-1", has_session: true }], active_account_id: "acct-1" });
      }
      return Promise.resolve({ ok: true, accounts: [] });
    });

    render(
      <QueryClientProvider client={qc}>
        <UserProvider>
          <ChatterProvider>
            <BothConsumers />
          </ChatterProvider>
        </UserProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(qc.getQueryData(["accounts", "u-alice"])).toBeTruthy();
    });
    const acctCalls = relayGet.mock.calls.filter(([p]) => p === "/admin/accounts");
    expect(acctCalls).toHaveLength(1);
    const populatedAcctKeys = qc
      .getQueryCache()
      .findAll({ queryKey: ["accounts"] })
      .filter((q) => q.state.data !== undefined)
      .map((q) => q.queryKey);
    expect(populatedAcctKeys).toEqual([["accounts", "u-alice"]]);
    expect(qc.getQueryData(["accounts"])).toBeUndefined();
  });
});
