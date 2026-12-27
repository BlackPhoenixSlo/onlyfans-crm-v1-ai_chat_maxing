import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const relayGet = vi.fn().mockResolvedValue({ list: [], hasMore: false });
const fetchAllVaultListsMock = vi.fn().mockResolvedValue([]);
const prefetchVaultMediaDefaultMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/relay", () => ({
  relay: { get: (...args: unknown[]) => relayGet(...args), post: vi.fn() },
  describeLoadError: (e: Error) => e.message,
}));

const ROWS = Array.from({ length: 15 }, (_, i) => ({
  __accountId: "10001",
  withUser: { id: 20001 + i, name: `Fan ${i + 1}` },
  lastMessage: { id: i + 1, text: "hello", createdAt: "2026-06-01T10:00:00Z", fromUser: { id: 20001 + i } },
  unreadMessagesCount: 0,
}));

vi.mock("@/hooks/useChatList", () => ({
  useChatList: () => ({
    data: ROWS,
    isPending: false,
    isFetching: false,
    isFetched: true,
    isSuccess: true,
    isError: false,
    isPlaceholderData: false,
    hasMore: false,
    isFetchingMore: false,
    loadMore: vi.fn(),
    refresh: vi.fn(),
    refetch: vi.fn(),
  }),
  listPaintKey: () => "list-key",
}));

vi.mock("@/hooks/useRecentChatsLocal", () => ({
  useRecentChatsLocal: () => ({ rows: [] }),
}));
const MOCK_ACCOUNTS = [{ id: "10001", nickname: "Alpha", color: "#7C5CFF" }];
const MOCK_SPEND = new Map([
  [
    "10001:20001",
    {
      spend_cents: 5000,
      subscription_status: "active",
      expired_at: "2026-06-01T10:10:00Z",
    },
  ],
  [
    "10001:20002",
    {
      spend_cents: 0,
      subscription_status: null,
      expired_at: "2026-05-01T10:00:00Z",
    },
  ],
]);
const MOCK_ACTIVITY = {
  lastPurchase: new Map([
    ["10001:20001", "2026-06-01T10:00:00Z"],
    ["10001:20005", "2026-06-01T10:00:00Z"],
  ]),
  recentSpend: new Map(),
};
const MOCK_SCOPE = { scope: { kind: "model" as const, accountId: "10001" } };

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => MOCK_ACCOUNTS,
}));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/useFanSpend", () => ({
  useFanSpend: () => MOCK_SPEND,
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({ useFanDrawerDefault: () => [false, vi.fn()] }));
vi.mock("@/hooks/useBlurMode", () => ({ useBlurMode: () => ["off", vi.fn()] }));
vi.mock("@/hooks/useCompactMedia", () => ({ useCompactMedia: () => [false, vi.fn()] }));
vi.mock("@/hooks/useChatSortMode", () => ({
  useChatSortMode: () => ["recent", vi.fn()],
  hybridScore: () => 0,
  HALF_LIFE_IDLE: 1,
  HALF_LIFE_UNRESPONDED: 2,
  HALF_LIFE_UNREAD: 3,
}));
vi.mock("@/hooks/useDeferredMount", () => ({ useDeferredMount: () => false }));
vi.mock("@/hooks/useLastPurchases", () => ({
  useFanActivity: () => MOCK_ACTIVITY,
}));
vi.mock("@/hooks/useChatFolders", () => ({
  useAllChatFolders: () => ({ data: [] }),
  useChatFolders: () => ({ data: [] }),
  usePinChatFolder: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => MOCK_SCOPE,
}));
vi.mock("@/hooks/useVaultMedia", () => ({
  fetchAllVaultLists: (...args: unknown[]) => fetchAllVaultListsMock(...args),
  prefetchVaultMediaDefault: (...args: unknown[]) => prefetchVaultMediaDefaultMock(...args),
  vaultMediaKey: (a: string) => ["vault-media", a],
}));
vi.mock("@/lib/perfLog", () => ({ perfPaintOnce: vi.fn() }));

import * as fanIdMod from "@/lib/fanId";
import { ChatList } from "./ChatList";

describe("ChatList delegated dwell prefetch & live time labels", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T10:05:00Z"));
    relayGet.mockClear();
    fetchAllVaultListsMock.mockClear();
    prefetchVaultMediaDefaultMock.mockClear();
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("fires 0 fetches on fast sweep (<120ms), prefetches uncached messages only on >=120ms dwell, and selects via delegated click", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-cache row 0 so dwelling on it skips prefetch.
    qc.setQueryData(["messages", "10001", 20001], []);

    const onSelect = vi.fn();
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={onSelect} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-chat-row]"));
    expect(rows.length).toBe(15);

    // Fast sweep (<120ms per row) -> 0 fetches.
    for (const row of rows) {
      fireEvent.pointerOver(row);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
    }
    fireEvent.pointerLeave(rows[0].parentElement!);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(relayGet).not.toHaveBeenCalled();

    // Dwell >=120ms on already-cached row 0 -> 0 fetches.
    fireEvent.pointerOver(rows[0]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(relayGet).not.toHaveBeenCalled();

    // Dwell >=120ms on uncached row 2 -> prefetches messages ONLY (background lane), NOT vault.
    fireEvent.pointerOver(rows[2]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet).toHaveBeenCalledWith(
      "/api/of/v2/chats/20003/messages?limit=30&order=desc",
      { accountId: "10001", priority: "background" },
    );
    expect(fetchAllVaultListsMock).not.toHaveBeenCalled();
    expect(prefetchVaultMediaDefaultMock).not.toHaveBeenCalled();

    // A tap prefetches messages and vault at once, without the dwell.
    fireEvent.pointerDown(rows[5]);
    expect(relayGet).toHaveBeenCalledTimes(2);
    expect(fetchAllVaultListsMock).toHaveBeenCalledTimes(1);

    // Delegated click still selects the row.
    fireEvent.click(rows[3]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].fanId).toBe(20004);
  });

  it("updates memoized row relative time and subscription expiry labels when the clock advances", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSelect = vi.fn();
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={onSelect} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const firstRow = () => container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20001']")!;
    expect(firstRow().textContent).toContain("last buy 5m ago");
    expect(firstRow().textContent).toContain("renews");

    // Advance clock 2 hours past subscription expiry (2026-06-01T10:10:00Z).
    vi.setSystemTime(new Date("2026-06-01T12:05:00Z"));
    rerender(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={onSelect} setTabTitle={false} />
      </QueryClientProvider>,
    );

    expect(firstRow().textContent).toContain("last buy 2h ago");
    expect(container.querySelector("[data-chat-row='10001:20005']")!.textContent).toContain("last buy 2h ago");
    expect(firstRow().textContent).toContain("Expired");
  });

  it("does not show Expired chip for a $0 fan with null subscription_status and past expired_at", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const secondRow = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20002']")!;
    expect(secondRow.textContent).not.toContain("Expired");
  });

  it("does not reset the 120ms dwell timer when moving across children inside the same row at 80ms", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20003']")!;
    const childSpan = row.querySelector("span")!;

    fireEvent.pointerOver(row);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    expect(relayGet).not.toHaveBeenCalled();

    // Move onto a nested child inside the same row at 80ms -> still fetches once at 120ms.
    fireEvent.pointerOver(childSpan);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet).toHaveBeenCalledWith(
      "/api/of/v2/chats/20003/messages?limit=30&order=desc",
      { accountId: "10001", priority: "background" },
    );
  });

  it("cancels pending dwell prefetch on unmount", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, unmount } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20003']")!;

    fireEvent.pointerOver(row);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(relayGet).not.toHaveBeenCalled();
  });

  it("skips hover prefetch for a cached chat even when older than staleTime", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["messages", "10001", 20004], [], { updatedAt: Date.now() - 60_000 });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20004']")!;

    fireEvent.pointerOver(row);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(relayGet).not.toHaveBeenCalled();
  });

  it("renders 0 rows on an unrelated parent re-render", () => {
    const spy = vi.spyOn(fanIdMod, "lastMessageFromFan");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    spy.mockClear();

    // Unrelated parent re-render with a new onSelect callback -> 0 ChatListRow re-renders.
    rerender(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("updates message-time label when the parent re-renders after midnight", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = () => container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20003']")!;
    const weekday = new Date(ROWS[2].lastMessage.createdAt).toLocaleDateString([], { weekday: "short" });
    const beforeLabel = row().textContent ?? "";
    expect(beforeLabel).not.toContain(weekday);

    // Advance past midnight into the next day (June 2, 2026) and re-render.
    vi.setSystemTime(new Date("2026-06-02T16:00:00Z"));
    rerender(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    expect(row().textContent).toContain(weekday);
  });

  it("keyboard focus on a row triggers the same dwell prefetch as hover", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20006']")!;
    act(() => row.focus());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(relayGet).toHaveBeenCalledWith(
      "/api/of/v2/chats/20006/messages?limit=30&order=desc",
      { accountId: "10001", priority: "background" },
    );
  });

  it("cancels a pending focus-dwell prefetch when keyboard focus leaves the row", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const row = container.querySelector<HTMLButtonElement>("[data-chat-row='10001:20007']")!;
    act(() => row.focus());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    act(() => row.blur());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(relayGet).not.toHaveBeenCalled();
  });
});
