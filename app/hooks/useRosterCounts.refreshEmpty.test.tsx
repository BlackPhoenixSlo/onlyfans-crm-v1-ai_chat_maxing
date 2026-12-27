import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));

vi.mock("@/lib/relay", () => ({
  relay: { get: (...args: unknown[]) => relayGet(...args) },
}));
vi.mock("@/contexts/UserContext", () => ({
  useOptionalUser: () => ({ user: { user_id: "u1" } }),
}));
vi.mock("@/contexts/ChatterContext", () => ({
  useOptionalChatter: () => ({ chatter: null }),
}));

import { useRosterCountActions, useRosterCounts } from "./useRosterCounts";

function ActionsHarness({ onReady }: { onReady: (a: ReturnType<typeof useRosterCountActions>) => void }) {
  const actions = useRosterCountActions();
  onReady(actions);
  return null;
}

function RosterReader() {
  const counts = useRosterCounts();
  const total = Object.values(counts).reduce((s, c) => s + c.unread, 0);
  return (
    <div data-testid="counts">
      {Object.keys(counts).length}:{total}
    </div>
  );
}

describe("useRosterCountActions.refreshOne on empty cache", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayGet.mockImplementation((path: string) => {
      if (path.includes("?bust=a1")) {
        return Promise.resolve({ counts: { a1: { unread: 3, owe_reply: 0 } } });
      }
      if (path.includes("?bust=a2")) {
        return Promise.resolve({ counts: { a2: { unread: 3, owe_reply: 0 } } });
      }
      if (path === "/admin/accounts/roster-counts") {
        return Promise.resolve({
          counts: {
            a1: { unread: 3, owe_reply: 0 },
            a2: { unread: 3, owe_reply: 0 },
            a3: { unread: 3, owe_reply: 0 },
            a4: { unread: 3, owe_reply: 0 },
            a5: { unread: 3, owe_reply: 0 },
          },
        });
      }
      return Promise.resolve({ counts: {} });
    });
  });
  afterEach(cleanup);

  it("invalidates the partial single-account cache so mounting useRosterCounts fetches all accounts", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let actions!: ReturnType<typeof useRosterCountActions>;
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
      </QueryClientProvider>,
    );

    await act(async () => {
      await actions.refreshOne("a1", { force: true });
    });

    // Only the targeted bust ran while AccountRoster was unmounted (phone).
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet).toHaveBeenCalledWith("/admin/accounts/roster-counts?bust=a1");

    // Widening past 1024px mounts AccountRoster -> useRosterCounts must fetch full map.
    rerender(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
        <RosterReader />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("counts").textContent).toBe("5:15");
    });
    expect(relayGet).toHaveBeenCalledWith("/admin/accounts/roster-counts");
  });

  it("keeps the partial cache stale across refreshOne(a1) + refreshOne(a2) so mounting fetches all 5 accounts", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let actions!: ReturnType<typeof useRosterCountActions>;
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
      </QueryClientProvider>,
    );

    await act(async () => {
      await actions.refreshOne("a1", { force: true });
      await actions.refreshOne("a2", { force: true });
    });

    expect(relayGet).toHaveBeenCalledTimes(2);

    rerender(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
        <RosterReader />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("counts").textContent).toBe("5:15");
    });
    expect(relayGet).toHaveBeenCalledWith("/admin/accounts/roster-counts");
  });

  it("keeps the partial cache stale across refreshOne(a1) + patchLocal(a1) so mounting fetches all 5 accounts", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let actions!: ReturnType<typeof useRosterCountActions>;
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
      </QueryClientProvider>,
    );

    await act(async () => {
      await actions.refreshOne("a1", { force: true });
      actions.patchLocal("a1", (cur) => ({ ...cur, owe_reply: cur.owe_reply + 1 }));
    });

    expect(relayGet).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={qc}>
        <ActionsHarness onReady={(a) => { actions = a; }} />
        <RosterReader />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("counts").textContent).toBe("5:15");
    });
    expect(relayGet).toHaveBeenCalledWith("/admin/accounts/roster-counts");
  });
});
