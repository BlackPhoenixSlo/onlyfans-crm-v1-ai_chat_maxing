import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { relayGet, relayPatch } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  relayPatch: vi.fn(),
}));
vi.mock("@/lib/relay", () => ({
  relay: { get: relayGet, patch: relayPatch, post: vi.fn().mockResolvedValue({}) },
  describeLoadError: () => "err",
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "acct-a" }));
vi.mock("@/hooks/useChatMessages", () => ({
  useChatMessages: () => ({
    data: [],
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: () => ({ send: vi.fn(), retry: vi.fn(), inflight: 0 }),
}));

import { GroupPane } from "@/components/group/GroupPane";
import { useFan } from "./useFan";
import { isSlimOFUser, useOFUser } from "./useOFUser";

function Probe({ accountId, fanId }: { accountId: string; fanId: number }) {
  const q = useOFUser(accountId, fanId);
  return (
    <div>
      <span data-testid="notice">{q.data?.notice ?? ""}</span>
      <span data-testid="spend">{q.data?.subscribedOnData?.totalSumm ?? ""}</span>
    </div>
  );
}

describe("useOFUser slim-cache guard", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayPatch.mockReset();
  });
  afterEach(() => {
    cleanup();
  });

  it("fetches full /users/{id} on mount when cache only holds a slim enrichWithUsers entry", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Exact shape enrichWithUsers pass-1 writes into ["of-user", aid, fid]
    qc.setQueryData(["of-user", "acct-a", 7], {
      id: 7,
      name: "Fan Seven",
      username: "fan7",
      avatar: null,
      customNickname: null,
    });
    relayGet.mockResolvedValueOnce({
      id: 7,
      name: "Fan Seven",
      username: "fan7",
      displayName: "VIP Seven",
      notice: "big tipper",
      subscribedOnData: { totalSumm: 420 },
    });

    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="acct-a" fanId={7} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("notice").textContent).toBe("big tipper");
      expect(screen.getByTestId("spend").textContent).toBe("420");
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet).toHaveBeenCalledWith("/api/of/v2/users/7", { accountId: "acct-a" });
  });

  it("does not refetch on remount once full OFUser is cached", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(["of-user", "acct-a", 7], {
      id: 7,
      name: "Fan Seven",
      displayName: "VIP Seven",
      notice: "cached note",
      subscribedOnData: { totalSumm: 100 },
    });

    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="acct-a" fanId={7} />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("notice").textContent).toBe("cached note");
    await new Promise((r) => setTimeout(r, 30));
    expect(relayGet).not.toHaveBeenCalled();
  });

  it("GroupPane /users/list stub still upgrades to full /users/{id} when useOFUser mounts", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/of/v2/users/list")) {
        return {
          "7": {
            id: 7,
            name: "Fan Seven",
            username: "fan7",
            displayName: "GroupNick",
            notice: "GroupNote",
          },
        };
      }
      if (path === "/api/of/v2/users/me") return { id: 1001, name: "Model" };
      if (path === "/api/of/v2/users/7") {
        return {
          id: 7,
          name: "Fan Seven",
          displayName: "FullNick",
          notice: "FullNote",
          subscribedOnData: { totalSumm: 888 },
        };
      }
      return {};
    });

    const g = render(
      <QueryClientProvider client={qc}>
        <GroupPane accountId="acct-a" fanId={7} onClose={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const cached = qc.getQueryData<Record<string, unknown>>(["of-user", "acct-a", 7]);
      expect(cached?.displayName).toBe("GroupNick");
      expect(isSlimOFUser(cached)).toBe(true);
    });
    g.unmount();

    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="acct-a" fanId={7} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("notice").textContent).toBe("FullNote");
      expect(screen.getByTestId("spend").textContent).toBe("888");
    });
    expect(relayGet).toHaveBeenCalledWith("/api/of/v2/users/7", { accountId: "acct-a" });
  });

  it("GroupPane refetch over a full entry preserves subscribedOnData and stays non-slim", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(
      ["of-user", "acct-a", 7],
      {
        id: 7,
        name: "Fan Seven",
        displayName: "FullNick",
        notice: "FullNote",
        subscribedOnData: { totalSumm: 555 },
      },
      { updatedAt: Date.now() - 10 * 60_000 }, // stale so GroupPane runs queryFn
    );
    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/of/v2/users/list")) {
        return {
          "7": {
            id: 7,
            name: "Fan Seven",
            username: "fan7",
            displayName: "UpdatedNick",
            notice: "UpdatedNote",
          },
        };
      }
      if (path === "/api/of/v2/users/me") return { id: 1001, name: "Model" };
      return {};
    });

    render(
      <QueryClientProvider client={qc}>
        <GroupPane accountId="acct-a" fanId={7} onClose={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const cached = qc.getQueryData<Record<string, unknown>>(["of-user", "acct-a", 7]);
      expect(cached?.displayName).toBe("UpdatedNick");
      expect(isSlimOFUser(cached)).toBe(false);
      expect((cached?.subscribedOnData as { totalSumm?: number })?.totalSumm).toBe(555);
    });
  });

  it("a late GroupPane mini response lacking displayName/notice keeps the full profile's values", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(
      ["of-user", "acct-a", 7],
      { id: 7, name: "Fan Seven", displayName: "FullNick", notice: "FullNote", subscribedOnData: { totalSumm: 555 } },
      { updatedAt: Date.now() - 10 * 60_000 },
    );
    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/of/v2/users/list")) {
        return { "7": { id: 7, name: "Fan Seven", username: "fan7" } };
      }
      if (path === "/api/of/v2/users/me") return { id: 1001, name: "Model" };
      return {};
    });

    render(
      <QueryClientProvider client={qc}>
        <GroupPane accountId="acct-a" fanId={7} onClose={() => {}} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(qc.getQueryData<Record<string, unknown>>(["of-user", "acct-a", 7])?.username).toBe("fan7");
    });
    const cached = qc.getQueryData<Record<string, unknown>>(["of-user", "acct-a", 7]);
    expect(cached?.displayName).toBe("FullNick");
    expect(cached?.notice).toBe("FullNote");
    expect(isSlimOFUser(cached)).toBe(false);
  });

  it("useFan update with empty of-user cache writes _slim: true so useOFUser still fetches full profile", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    relayGet.mockImplementation(async (path: string) => {
      if (path === "/admin/fans/acct-a/7") {
        return { fan_id: 7, custom_nickname: null, notes: null, tags: [] };
      }
      if (path === "/api/of/v2/users/7") {
        return {
          id: 7,
          displayName: "Renamed",
          notice: "FromOF",
          subscribedOnData: { totalSumm: 333 },
        };
      }
      return {};
    });
    relayPatch.mockResolvedValueOnce({ fan_id: 7, custom_nickname: "Renamed", notes: null, tags: [] });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const fanH = renderHook(() => useFan("acct-a", 7), { wrapper });
    await act(async () => {
      await fanH.result.current.update.mutateAsync({ custom_nickname: "Renamed" });
    });

    const cached = qc.getQueryData<Record<string, unknown>>(["of-user", "acct-a", 7]);
    expect(isSlimOFUser(cached)).toBe(true);

    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="acct-a" fanId={7} />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("spend").textContent).toBe("333");
    });
  });
});
