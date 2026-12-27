import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({ relay: { get: vi.fn(), post: vi.fn() } }));

import { prefetchVaultMediaDefault, useVaultMedia, vaultMediaKey } from "@/hooks/useVaultMedia";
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
    await prefetchVaultMediaDefault(client, AID, { priority: "background" });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet.mock.calls[0][0]).toBe(
      "/api/of/v2/vault/media?limit=24&offset=0&type=all&sort=desc",
    );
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
    const key = [...vaultMediaKey(AID), "all", null, "newest", ""];
    expect(client.getQueryState(key)?.status).toBe("success");
  });
});
