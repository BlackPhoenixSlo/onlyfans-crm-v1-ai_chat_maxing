import { describe, it, expect, vi, afterEach } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = vi.fn().mockResolvedValue({
  id: 100001,
  name: "Creator Alpha",
  username: "creator_alpha",
  avatar: "https://cdn.example/a.jpg",
});

vi.mock("@/lib/relay", () => ({
  relay: {
    get: (...args: unknown[]) => getMock(...args),
  },
}));

import { useAccountAvatar } from "./useAccountAvatar";
import { useAccountProfile } from "./useStats";

afterEach(() => {
  getMock.mockReset();
  getMock.mockResolvedValue({
    id: 100001,
    name: "Creator Alpha",
    username: "creator_alpha",
    avatar: "https://cdn.example/a.jpg",
  });
});

function Probe({ accountId }: { accountId: string }) {
  const av = useAccountAvatar(accountId);
  const prof = useAccountProfile(accountId);
  return <div>{av.data?.name || prof.data?.name || "loading"}</div>;
}

function AvatarOnly({ accountId }: { accountId: string }) {
  const av = useAccountAvatar(accountId);
  return <div>{av.data?.avatar || "none"}</div>;
}

describe("useAccountAvatar + useAccountProfile cache sharing", () => {
  it("deduplicates /api/of/v2/users/me onto the shared ['of-me', accountId] key", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="100001" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(qc.getQueryData(["of-me", "100001"])).toBeTruthy();
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith("/api/of/v2/users/me", {
      accountId: "100001",
      priority: "background",
    });
  });

  it("refetches a stale persisted ['of-me', accountId] entry so rotated avatar URLs refresh", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
    qc.setQueryData(
      ["of-me", "100001"],
      { id: 100001, name: "Creator Alpha", avatar: "https://cdn.example/expired.jpg" },
      { updatedAt: twoHoursAgo },
    );
    getMock.mockResolvedValueOnce({
      id: 100001,
      name: "Creator Alpha",
      avatar: "https://cdn.example/fresh.jpg",
    });

    const { getByText } = render(
      <QueryClientProvider client={qc}>
        <AvatarOnly accountId="100001" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getByText("https://cdn.example/fresh.jpg")).toBeTruthy();
    });
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it("recovers from a transient failed fetch via retry: 1 so an open chat gets the owner id", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    getMock
      .mockRejectedValueOnce(new Error("transient 502"))
      .mockResolvedValueOnce({
        id: 100001,
        name: "Creator Alpha",
        avatar: "https://cdn.example/recovered.jpg",
      });

    const { getByText } = render(
      <QueryClientProvider client={qc}>
        <AvatarOnly accountId="100001" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getByText("https://cdn.example/recovered.jpg")).toBeTruthy();
    });
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("observers mounted together share one fetch (+1 retry); a later mount after the failure retries so a cold owner id recovers", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    getMock.mockReset();
    getMock.mockRejectedValue(new Error("transient 502"));
    const { rerender, getByText } = render(
      <QueryClientProvider client={qc}>
        <Probe accountId="100001" />
        <AvatarOnly accountId="100001" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(qc.getQueryState(["of-me", "100001"])?.status).toBe("error"));
    expect(getMock).toHaveBeenCalledTimes(2);

    getMock.mockResolvedValue({ id: 100001, name: "Creator Alpha", avatar: "https://cdn.example/later.jpg" });
    rerender(
      <QueryClientProvider client={qc}>
        <Probe accountId="100001" />
        <AvatarOnly accountId="100001" />
        <AvatarOnly accountId="100001" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(getByText("Creator Alpha")).toBeTruthy());
    expect(getMock).toHaveBeenCalledTimes(3);
  });
});
