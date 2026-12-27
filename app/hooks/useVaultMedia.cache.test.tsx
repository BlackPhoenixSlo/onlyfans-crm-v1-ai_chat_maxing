import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({ relay: { get: vi.fn(), post: vi.fn() } }));

import { prefetchVaultMediaDefault, useVaultMedia } from "@/hooks/useVaultMedia";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const AID = "acct-1";
const PAGE_1 = { list: [{ id: 1 }, { id: 2 }], hasMore: false };

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  relayGet.mockReset();
  relayGet.mockResolvedValue(PAGE_1);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

describe("prefetchVaultMediaDefault", () => {
  it("populates the exact query key and sort order that useVaultMedia reads", async () => {
    // The URL the hook itself asks for on a cold mount is the one prefetch must send.
    const cold = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(cold.result.current.items).toHaveLength(2));
    const hookUrl = relayGet.mock.calls[0][0];
    cold.unmount();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    relayGet.mockClear();

    await prefetchVaultMediaDefault(client, AID, { priority: "background" });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet.mock.calls[0][0]).toBe(hookUrl);
    expect(relayGet.mock.calls[0][1]).toEqual({ accountId: AID, priority: "background" });

    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(relayGet).toHaveBeenCalledTimes(1);
  });

  it("is a no-op after 60s when 2+ pages are already cached", async () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    relayGet
      .mockResolvedValueOnce({ list: [{ id: 1 }, { id: 2 }], hasMore: true })
      .mockResolvedValueOnce({ list: [{ id: 3 }, { id: 4 }], hasMore: false });

    await prefetchVaultMediaDefault(client, AID, { priority: "background" });
    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    act(() => { result.current.loadMore(); });
    await waitFor(() => expect(result.current.items).toHaveLength(4));
    expect(relayGet).toHaveBeenCalledTimes(2);

    nowSpy.mockReturnValue(t0 + 61_000);
    await prefetchVaultMediaDefault(client, AID, { priority: "background" });

    expect(relayGet).toHaveBeenCalledTimes(2);
    const again = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    expect(again.result.current.items).toHaveLength(4);
    expect(again.result.current.error).toBeNull();
    expect(relayGet).toHaveBeenCalledTimes(2);
  });
});

const tick = () => new Promise((r) => setTimeout(r, 150));
const page2Calls = () =>
  relayGet.mock.calls.filter(([url]) => String(url).includes("offset=24")).length;

describe("useVaultMedia eager page 2", () => {
  it("does not fetch while disabled, even with prefetched pages under its key", async () => {
    relayGet.mockResolvedValue({ list: [{ id: 1 }], hasMore: true });
    await prefetchVaultMediaDefault(client, AID);
    expect(relayGet).toHaveBeenCalledTimes(1);

    renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null, enabled: false }),
      { wrapper },
    );
    await act(tick);
    expect(relayGet).toHaveBeenCalledTimes(1);
  });

  it("tries a failing page 2 once, not in a loop", async () => {
    relayGet.mockImplementation(async (url: string) => {
      if (url.includes("offset=24")) throw new Error("boom");
      return { list: [{ id: 1 }], hasMore: true };
    });
    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(tick);
    await act(tick);
    expect(page2Calls()).toBe(1);
  });
});

const pageAt = (url: string) => Number(new URL(url, "http://x").searchParams.get("offset"));
const ids = (items: { id: number }[]) => items.map((m) => m.id);

describe("useVaultMedia paging during a refetch", () => {
  it("eager page 2 does not cancel an invalidated page-1 refetch", async () => {
    relayGet.mockResolvedValueOnce({ list: [{ id: 1 }], hasMore: true });
    await prefetchVaultMediaDefault(client, AID);
    await client.invalidateQueries({ queryKey: ["vault-media", AID] });
    relayGet.mockImplementation(async (url: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return pageAt(url) === 0
        ? { list: [{ id: 9 }], hasMore: true }
        : { list: [{ id: 2 }], hasMore: false };
    });
    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(ids(result.current.items)).toEqual([9, 2]));
  });

  it.each(["loadMore", "retryMore"] as const)("%s waits for a refetch before paging", async (action) => {
    relayGet.mockImplementation(async (url: string) => {
      const o = pageAt(url);
      return { list: [{ id: o + 1 }], hasMore: o < 48 };
    });
    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(ids(result.current.items)).toEqual([1, 25]));
    relayGet.mockImplementation(async (url: string) => {
      await new Promise((r) => setTimeout(r, 150));
      const o = pageAt(url);
      return { list: [{ id: 100 + o }], hasMore: o < 48 };
    });
    act(() => { void client.invalidateQueries({ queryKey: ["vault-media", AID] }); });
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    act(() => { result.current[action](); });
    await waitFor(() => expect(ids(result.current.items)).toEqual([100, 124, 148]));
  });
});

describe("useVaultMedia after a failed page", () => {
  it("automatic loadMore stops after a page-2 failure; retryMore tries again", async () => {
    let fail = true;
    relayGet.mockImplementation(async (url: string) => {
      if (pageAt(url) === 24 && fail) throw new Error("boom");
      return { list: [{ id: pageAt(url) + 1 }], hasMore: pageAt(url) === 0 };
    });
    const { result } = renderHook(
      () => useVaultMedia({ accountId: AID, type: "all", listId: null }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.error).toBeTruthy());
    for (let i = 0; i < 4; i++) {
      act(() => { result.current.loadMore(); });  // an observer re-firing
      await act(tick);
    }
    expect(page2Calls()).toBe(1);

    fail = false;
    act(() => { result.current.retryMore(); });
    await waitFor(() => expect(ids(result.current.items)).toEqual([1, 25]));
    expect(page2Calls()).toBe(2);
  });
});
