import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return { ...mod, relay: { ...mod.relay, get: vi.fn() } };
});

vi.mock("@/components/setup/RemoteChallengePopup", () => ({
  default: () => null,
}));

import ProxiesTable from "@/components/setup/ProxiesTable";
import PasteCurlCard from "@/components/setup/PasteCurlCard";
import RemoteLoginCard from "@/components/setup/RemoteLoginCard";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;

function proxiesPayload(label: string) {
  return {
    proxies: [
      {
        label,
        scheme: "http",
        host: "198.51.100.10",
        port: 8080,
        verified_ip: "198.51.100.10",
        assigned_accounts: [],
      },
    ],
    accounts: [],
  };
}

describe("Setup /admin/proxies single cache key", () => {
  beforeEach(() => {
    relayGet.mockReset();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no ext")));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shares one ['proxies'] cache entry across ProxiesTable, PasteCurlCard, and RemoteLoginCard and recovers on reload", async () => {
    relayGet.mockResolvedValue(proxiesPayload("hu-1"));

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = render(
      <QueryClientProvider client={qc1}>
        <ProxiesTable />
        <PasteCurlCard />
        <RemoteLoginCard />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/hu-1/).length).toBeGreaterThanOrEqual(3);
    });

    const proxyCalls = relayGet.mock.calls.filter(([p]) => p === "/admin/proxies");
    expect(proxyCalls).toHaveLength(1);
    expect(qc1.getQueryCache().findAll({ queryKey: ["proxies"] })).toHaveLength(1);
    expect(qc1.getQueryData(["proxies", "list"])).toBeUndefined();
    first.unmount();

    // Reload: a fresh QueryClient recovers updated proxies from /admin/proxies in one fetch.
    relayGet.mockResolvedValue(proxiesPayload("hu-2"));
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <ProxiesTable />
        <PasteCurlCard />
        <RemoteLoginCard />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/hu-2/).length).toBeGreaterThanOrEqual(3);
    });
    expect(relayGet.mock.calls.filter(([p]) => p === "/admin/proxies")).toHaveLength(2);
    expect(qc2.getQueryCache().findAll({ queryKey: ["proxies"] })).toHaveLength(1);
  });
});
