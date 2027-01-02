import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const useChatListCalls: Array<string | null | undefined> = [];

function makeRows(accountId: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    __accountId: accountId,
    withUser: {
      id: 20001 + i,
      name: i < 5 ? `Alex Fan ${i + 1}` : `Other Fan ${i + 1}`,
      username: i < 5 ? `alex_${i + 1}` : `other_${i + 1}`,
    },
    lastMessage: {
      id: i + 1,
      text: "hello",
      createdAt: "2026-06-01T10:00:00Z",
      fromUser: { id: 20001 + i },
    },
    hasUnread: i < 5,
    unreadMessagesCount: i < 5 ? 1 : 0,
  }));
}

const ROWS_A = makeRows("10001", 100);
const ROWS_B = makeRows("10002", 3);

const mockState = {
  scope: { kind: "model" as const, accountId: "10001" },
  isPlaceholderData: false,
  isFetching: false,
  rowsOverride: null as ReturnType<typeof makeRows> | null,
};

vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn().mockResolvedValue({ list: [], hasMore: false }), post: vi.fn() },
  describeLoadError: (e: Error) => e.message,
}));

vi.mock("@/hooks/useChatList", () => ({
  useChatList: (params: { filter?: string | null; query?: string | null }) => {
    useChatListCalls.push(params?.query ?? null);
    let data = mockState.rowsOverride ?? (mockState.scope.accountId === "10001" ? ROWS_A : ROWS_B);
    if (params?.filter === "unread") {
      data = data.filter((r) => r.hasUnread);
    }
    return {
      data,
      isPending: false,
      isFetching: mockState.isFetching,
      isFetched: true,
      isSuccess: true,
      isError: false,
      isPlaceholderData: mockState.isPlaceholderData,
      hasMore: false,
      isFetchingMore: false,
      loadMore: vi.fn(),
      refresh: vi.fn(),
      refetch: vi.fn(),
    };
  },
  listPaintKey: () => "list-key",
}));

vi.mock("@/hooks/useRecentChatsLocal", () => ({
  useRecentChatsLocal: () => ({ rows: [] }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "10001", nickname: "Alpha", color: "#7C5CFF" },
    { id: "10002", nickname: "Beta", color: "#22C55E" },
  ],
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: mockState.scope }),
}));
vi.mock("@/hooks/useFanSpend", () => ({ useFanSpend: () => new Map() }));
vi.mock("@/hooks/useLastPurchases", () => ({
  useFanActivity: () => ({ lastPurchase: new Map(), recentSpend: new Map() }),
}));
vi.mock("@/hooks/useChatFolders", () => ({
  useChatFolders: () => ({ data: [] }),
  useAllChatFolders: () => ({ data: [] }),
  usePinChatFolder: () => ({ mutate: vi.fn(), isPending: false }),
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
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));

import { ChatList } from "./ChatList";

describe("ChatList fan-search keystrokes & window sync (NKP #131)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useChatListCalls.length = 0;
    mockState.scope = { kind: "model", accountId: "10001" };
    mockState.isPlaceholderData = false;
    mockState.isFetching = false;
    mockState.rowsOverride = null;
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("filters locally with 0 server queries and 0 storage calls during rapid typing, then debounces server query", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const input = screen.getByPlaceholderText("Search…") as HTMLInputElement;
    expect(document.querySelectorAll("[data-chat-row]").length).toBeLessThanOrEqual(40);
    expect(document.querySelectorAll("[data-chat-row]").length).toBeGreaterThan(0);

    useChatListCalls.length = 0;
    const getSpy = vi.spyOn(Storage.prototype, "getItem");
    const setSpy = vi.spyOn(Storage.prototype, "setItem");

    for (const q of ["a", "al", "ale", "alex"]) {
      fireEvent.change(input, { target: { value: q } });
      expect(input.value).toBe(q);
    }

    expect(document.querySelectorAll("[data-chat-row]").length).toBe(5);
    expect(useChatListCalls.filter((q) => q !== null)).toEqual([]);
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    // Fails with a 0ms debounce: after 100ms (< 300ms), server query still hasn't fired
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(useChatListCalls.filter((q) => q !== null)).toEqual([]);

    act(() => {
      vi.advanceTimersByTime(210);
    });
    expect(Array.from(new Set(useChatListCalls.filter((q) => q !== null)))).toEqual(["alex"]);

    fireEvent.change(input, { target: { value: "" } });
    expect(document.querySelectorAll("[data-chat-row]").length).toBeGreaterThan(5);
    expect(document.querySelectorAll("[data-chat-row]").length).toBeLessThanOrEqual(40);
    expect(useChatListCalls[useChatListCalls.length - 1]).toBeNull();
  });

  it("resyncs window to scrollTop after deep scroll -> search -> clear, All -> Unread -> All, and deep A -> short B -> A", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector("[data-chat-row]")!.parentElement as HTMLElement;
    const scrollDeep = () => {
      scroller.scrollTop = 4000;
      fireEvent.scroll(scroller);
      expect(document.querySelector('[data-chat-row="10001:20001"]')).toBeNull();
    };

    // 1. Deep scroll -> search "alex" (clamps scrollTop=0) -> clear search
    scrollDeep();
    const input = screen.getByPlaceholderText("Search…") as HTMLInputElement;
    scroller.scrollTop = 0;
    fireEvent.change(input, { target: { value: "alex" } });
    expect(document.querySelectorAll("[data-chat-row]").length).toBe(5);
    fireEvent.change(input, { target: { value: "" } });
    expect(document.querySelector('[data-chat-row="10001:20001"]')).toBeTruthy();

    // 2. Deep scroll -> Unread (5 rows, scrollTop=0) -> All (100 rows)
    scrollDeep();
    scroller.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: /^Unread/ }));
    expect(document.querySelectorAll("[data-chat-row]").length).toBe(5);
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect(document.querySelector('[data-chat-row="10001:20001"]')).toBeTruthy();

    // 3. Deep scroll on account A -> short list on account B -> back to account A
    scrollDeep();
    scroller.scrollTop = 0;
    mockState.scope = { kind: "model", accountId: "10002" };
    rerender(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    expect(document.querySelectorAll("[data-chat-row]").length).toBe(3);
    mockState.scope = { kind: "model", accountId: "10001" };
    rerender(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-chat-row="10001:20001"]')).toBeTruthy();
  });

  it("keeps local filter active while keepPreviousData placeholder is shown and shows Searching... on 0 local matches", () => {
    mockState.isPlaceholderData = true;
    mockState.isFetching = true;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const input = screen.getByPlaceholderText("Search…") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alex" } });
    act(() => {
      vi.advanceTimersByTime(310);
    });
    // serverQuery is now "alex", but q.isPlaceholderData is still true (holding unfiltered ROWS_A):
    // must NOT flash unfiltered rows.
    expect(document.querySelectorAll("[data-chat-row]").length).toBe(5);

    // 0 local matches while server hasn't answered -> shows "Searching…" and NOT "No chats."
    mockState.rowsOverride = [];
    fireEvent.change(input, { target: { value: "zzznomatch" } });
    expect(document.querySelectorAll("[data-chat-row]").length).toBe(0);
    expect(screen.getByText("Searching…")).toBeTruthy();
    expect(screen.queryByText("No chats.")).toBeNull();

    // Once server answers (isPlaceholderData=false) with a server-only match
    // whose name doesn't match the query locally, local filter must turn off so it appears.
    mockState.isPlaceholderData = false;
    mockState.isFetching = false;
    mockState.rowsOverride = [
      {
        __accountId: "10001",
        withUser: { id: 29999, name: "Zoe Remote", username: "zoe_remote" },
        lastMessage: { id: 99, text: "hi", createdAt: "2026-06-01T10:00:00Z", fromUser: { id: 29999 } },
        hasUnread: false,
        unreadMessagesCount: 0,
      },
    ];
    act(() => {
      vi.advanceTimersByTime(310);
    });
    expect(screen.getByText("Zoe Remote")).toBeTruthy();
  });

  it("renders enough rows to fill a very tall pane, also after it grows", () => {
    let height = 3000;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );
    const lastRow = () => {
      const rows = document.querySelectorAll<HTMLElement>("[data-chat-row]");
      return Number(rows[rows.length - 1].dataset.chatRow!.split(":")[1]) - 20000;
    };
    const scroller = document.querySelector("[data-chat-row]")!.parentElement as HTMLElement;
    expect(lastRow() * 68).toBeGreaterThanOrEqual(height);

    scroller.scrollTop = 1500;
    fireEvent.scroll(scroller);
    expect(lastRow() * 68).toBeGreaterThanOrEqual(1500 + height);

    height = 4500;
    fireEvent(window, new Event("resize"));
    expect(lastRow() * 68).toBeGreaterThanOrEqual(1500 + height);
  });

  it("disables CSS scroll anchoring on both ChatList spacers and the sentinel", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector("[data-chat-row]")!.parentElement as HTMLElement;
    // Scroll into the middle so both top and bottom spacers render.
    scroller.scrollTop = 2000;
    fireEvent.scroll(scroller);

    const spacers = Array.from(scroller.children).filter(
      (el): el is HTMLElement => el.getAttribute("aria-hidden") === "true",
    );
    expect(spacers.length).toBe(2);
    for (const sp of spacers) {
      expect(sp.style.overflowAnchor).toBe("none");
    }
    const sentinel = scroller.lastElementChild as HTMLElement;
    expect(sentinel.style.overflowAnchor).toBe("none");
  });

  it("updates a rendered row name when the of-user query cache is populated", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatList selected={null} onSelect={vi.fn()} setTabTitle={false} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Alex Fan 1")).toBeTruthy();

    await act(async () => {
      qc.setQueryData(["of-user", "10001", 20001], {
        id: 20001,
        name: "Enriched Fan Name",
        displayName: "Enriched Fan Name",
      });
      await Promise.resolve();
    });

    expect(screen.getByText("Enriched Fan Name")).toBeTruthy();
  });
});
