import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const {
  relayGet,
  relayPost,
  updateMutate,
  useChatAttributionMock,
  useChatPinnedMock,
  chatMessagesState,
  drawerPref,
} = vi.hoisted(() => ({
  drawerPref: { keepOpen: true },
  relayGet: vi.fn(),
  relayPost: vi.fn(),
  updateMutate: vi.fn(),
  useChatAttributionMock: vi.fn((..._args: unknown[]) => ({ data: null })),
  useChatPinnedMock: vi.fn((..._args: unknown[]) => ({ data: [] })),
  chatMessagesState: {
    data: [{ id: 101, text: "hi", fromUser: { id: 7 } }] as Array<{
      id: number | string;
      text: string;
      fromUser: { id: number };
    }>,
  },
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    get: relayGet,
    post: relayPost,
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/lib/mediaUrl", () => ({
  proxyImage: () => null,
  proxyImageThumb: () => null,
  proxyScrubFrame: () => null,
}));
vi.mock("@/lib/perfLog", () => ({
  perfPaintOnce: vi.fn(),
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "acct_1" }));
vi.mock("@/hooks/useRosterCounts", () => ({
  useRosterCountActions: () => ({ refreshOne: vi.fn(), patchLocal: vi.fn() }),
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({
  readFanDrawerDefault: () => drawerPref.keepOpen,
  useFanDrawerDefault: () => [drawerPref.keepOpen, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({ useTranslateStatus: () => ({ busy: false, failed: false }) }));
vi.mock("@/hooks/useChatMessages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatMessages")>();
  return {
    ...actual,
    messagesPaintKey: () => "k",
    useChatMessages: () => ({
      data: chatMessagesState.data,
      isLoading: false,
      isError: false,
      error: null,
      isSuccess: true,
      isFetching: false,
      hasOlder: false,
      isLoadingOlder: false,
      loadOlder: vi.fn(),
      olderCursor: () => 101,
    }),
  };
});
vi.mock("@/hooks/useChatMessagesLocal", () => ({
  fetchOlderSeed: vi.fn().mockResolvedValue([]),
  mergeSeedIntoMessages: (p: unknown) => p,
  useChatMessagesLocal: () => ({ rows: [], isLoading: false }),
}));
vi.mock("@/hooks/useChatAttribution", () => ({
  useChatAttribution: (...args: unknown[]) => useChatAttributionMock(...args),
}));
vi.mock("@/hooks/useChatImageDesc", () => ({ useChatImageDesc: () => ({ data: null }) }));
vi.mock("@/hooks/useSendMessage", () => ({ useSendMessage: () => ({ send: vi.fn(), retry: vi.fn(), inflight: 0 }) }));
vi.mock("@/hooks/useLikeMessage", () => ({ useLikeMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useTogglePinMessage", () => ({ useTogglePinMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useChatPinned", () => ({
  useChatPinned: (...args: unknown[]) => useChatPinnedMock(...args),
}));
vi.mock("@/hooks/useUnsendMessage", () => ({ useUnsendMessage: () => ({ unsendOne: vi.fn(), unsendQueue: vi.fn() }) }));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: () => ({ data: [] }),
  scheduledToPseudoMessage: (s: unknown) => s,
  useCancelServerScheduled: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({
    data: { id: 7, tags: [], custom_nickname: null, notes: "initial" },
    isLoading: false,
    update: { mutate: updateMutate, isPending: false },
  }),
}));
vi.mock("@/hooks/useMassExclude", () => ({
  useMassExclude: () => ({ isOn: false, isLoading: false, toggle: vi.fn() }),
}));
vi.mock("@/hooks/useLastPurchases", () => ({
  useFanActivity: () => ({ lastPurchase: new Map(), recentSpend: new Map() }),
}));
vi.mock("@/hooks/useFanPpvHistory", () => ({
  useFanPpvHistory: () => ({
    data: { items: [], summary: { max_cents: 0, avg_cents: 0 } },
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useFanChatMedia", () => ({
  useFanChatMedia: () => ({ data: { pages: [] }, isLoading: false, fetchNextPage: vi.fn(), hasNextPage: false }),
}));
vi.mock("@/hooks/useCatalog", () => ({
  useAiChatterSessions: () => ({ data: { offers: [] } }),
  useCancelOffer: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/components/chat/MessageList", () => ({ MessageList: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => null }));
vi.mock("@/components/chat/AiStatusStrip", () => ({ default: () => null }));
vi.mock("@/components/chat/ScheduledForChat", () => ({ ScheduledForChat: () => null }));
vi.mock("@/components/chat/ModelInfoButton", () => ({ ModelInfoButton: () => null }));
vi.mock("@/components/chat/PinnedPanel", () => ({
  PinnedBar: () => null,
  PinnedPopover: () => null,
  PinnedSidePanel: () => null,
}));
vi.mock("@/components/chat/PersonaClaims", () => ({ PersonaClaims: () => null }));

import { ChatSurface } from "@/components/chat/ChatSurface";

function installViewport(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Set<{ query: string; fn: (e: MediaQueryListEvent) => void }>();
  const evalQuery = (q: string) => {
    const min = q.match(/min-width:\s*(\d+)px/);
    if (min) return width >= Number(min[1]);
    const max = q.match(/max-width:\s*(\d+)px/);
    if (max) return width <= Number(max[1]);
    return false;
  };
  const orig = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    get matches() {
      return evalQuery(q);
    },
    media: q,
    addEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
      listeners.add({ query: q, fn });
    },
    removeEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
      for (const item of listeners) {
        if (item.query === q && item.fn === fn) listeners.delete(item);
      }
    },
  }));
  return {
    setWidth(next: number) {
      width = next;
      act(() => {
        for (const item of listeners) {
          item.fn({ matches: evalQuery(item.query), media: item.query } as MediaQueryListEvent);
        }
      });
    },
    restore() {
      window.matchMedia = orig;
    },
  };
}

describe("ChatSurface single FanDrawer across 768px breakpoint", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayGet.mockResolvedValue({ id: 7, displayName: "Fan Seven", notice: "initial" });
    relayPost.mockReset();
    relayPost.mockResolvedValue({});
    updateMutate.mockReset();
    useChatAttributionMock.mockClear();
    useChatPinnedMock.mockClear();
    chatMessagesState.data = [{ id: 101, text: "hi", fromUser: { id: 7 } }];
    drawerPref.keepOpen = true;
  });
  afterEach(() => {
    cleanup();
  });

  it("keeps the same focused textarea DOM node across 768px in both directions and saves on later blur", async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-user", "acct_1", 7], { id: 7, displayName: "Fan Seven", notice: "initial" });
    const vp = installViewport(1024);

    try {
      render(
        <QueryClientProvider client={qc}>
          <ChatSurface
            accountId="acct_1"
            fanId={7}
            chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
            forceDrawerOpen
          />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getAllByPlaceholderText(/loves bondage/)).toHaveLength(1);
      });
      const note = () => screen.getByPlaceholderText(/loves bondage/) as HTMLTextAreaElement;
      await waitFor(() => expect(note().value).toBe("initial"));

      const originalNode = note();
      await user.clear(originalNode);
      await user.type(originalNode, "unsaved note across 768px");
      expect(originalNode.value).toBe("unsaved note across 768px");
      expect(document.activeElement).toBe(originalNode);
      expect(updateMutate).not.toHaveBeenCalled();

      // Desktop (>=768) -> phone (<768)
      vp.setWidth(700);
      expect(screen.getAllByPlaceholderText(/loves bondage/)).toHaveLength(1);
      expect(note()).toBe(originalNode);
      expect(document.activeElement).toBe(originalNode);
      expect(originalNode.value).toBe("unsaved note across 768px");

      // Phone (<768) -> desktop (>=768)
      vp.setWidth(1024);
      expect(screen.getAllByPlaceholderText(/loves bondage/)).toHaveLength(1);
      expect(note()).toBe(originalNode);
      expect(document.activeElement).toBe(originalNode);
      expect(originalNode.value).toBe("unsaved note across 768px");

      // A later blur still commits the unsaved note via update.mutate
      fireEvent.blur(originalNode);
      expect(updateMutate).toHaveBeenCalledWith({ notes: "unsaved note across 768px" });
    } finally {
      vp.restore();
    }
  });

  it("wires useChatAttribution (enabled for >=5e15 snowflakes, disabled when empty) and gates useChatPinned on phone", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const vp = installViewport(700);

    try {
      // 1. Phone + empty messages -> attribution disabled, pinned disabled
      chatMessagesState.data = [];
      const { rerender } = render(
        <QueryClientProvider client={qc}>
          <ChatSurface
            accountId="acct_1"
            fanId={7}
            chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
          />
        </QueryClientProvider>,
      );
      expect(useChatAttributionMock).toHaveBeenLastCalledWith("acct_1", 7, null, false);
      expect(useChatPinnedMock).toHaveBeenLastCalledWith("acct_1", 7, false);

      // 2. Fansly / mass-only id >= 5e15 -> oldestRealId is null, attribution STILL enabled=true
      chatMessagesState.data = [{ id: 9007199254740000, text: "fansly", fromUser: { id: 7 } }];
      rerender(
        <QueryClientProvider client={qc}>
          <ChatSurface
            accountId="acct_1"
            fanId={7}
            chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
          />
        </QueryClientProvider>,
      );
      expect(useChatAttributionMock).toHaveBeenLastCalledWith("acct_1", 7, null, true);
      expect(useChatPinnedMock).toHaveBeenLastCalledWith("acct_1", 7, false);

      // 3. Widen to desktop (>=768) -> useChatPinned enables
      vp.setWidth(768);
      expect(useChatPinnedMock).toHaveBeenLastCalledWith("acct_1", 7, true);

      // 4. Narrow back to phone with forcePinnedPanelOpen -> useChatPinned stays enabled
      vp.setWidth(700);
      rerender(
        <QueryClientProvider client={qc}>
          <ChatSurface
            accountId="acct_1"
            fanId={7}
            chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
            forcePinnedPanelOpen
          />
        </QueryClientProvider>,
      );
      expect(useChatPinnedMock).toHaveBeenLastCalledWith("acct_1", 7, true);
    } finally {
      vp.restore();
    }
  });

  it("a manually opened drawer (Keep Open off) survives widening past 768px", async () => {
    drawerPref.keepOpen = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-user", "acct_1", 7], { id: 7, displayName: "Fan Seven", notice: "initial" });
    const vp = installViewport(700);
    try {
      render(
        <QueryClientProvider client={qc}>
          <ChatSurface
            accountId="acct_1"
            fanId={7}
            chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
          />
        </QueryClientProvider>,
      );
      expect(screen.queryByPlaceholderText(/loves bondage/)).toBeNull();
      fireEvent.click(screen.getByTitle("Open fan profile"));
      await waitFor(() => expect(screen.getAllByPlaceholderText(/loves bondage/)).toHaveLength(1));
      const node = screen.getByPlaceholderText(/loves bondage/);

      vp.setWidth(1024);
      expect(screen.getByPlaceholderText(/loves bondage/)).toBe(node);
    } finally {
      vp.restore();
    }
  });

  it("an of-user catch-up invalidate refetches the open drawer's profile through useOFUser, not the header's observe-only observer", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-user", "acct_1", 7], { id: 7, displayName: "Fan Seven", notice: "initial" });
    const vp = installViewport(1024);
    const ui = () => (
      <QueryClientProvider client={qc}>
        <ChatSurface
          accountId="acct_1"
          fanId={7}
          chat={{ withUser: { id: 7, name: "Fan Seven", username: "fan7" } } as never}
          forceDrawerOpen
        />
      </QueryClientProvider>
    );
    try {
      const { rerender } = render(ui());
      await waitFor(() => expect(screen.getAllByPlaceholderText(/loves bondage/)).toHaveLength(1));
      // Any ChatSurface update (new message, typing) re-commits the header's
      // observer AFTER the drawer's useOFUser (parent effects run last).
      rerender(ui());
      const profileGets = () =>
        relayGet.mock.calls.filter(([p]) => String(p) === "/api/of/v2/users/7").length;
      const before = profileGets();
      relayGet.mockResolvedValue({ id: 7, displayName: "Fan Seven", notice: "updated" });

      // Same call useInboxRealtime's resume catch-up makes.
      await act(async () => {
        await qc.invalidateQueries({ queryKey: ["of-user"], refetchType: "active" });
      });

      expect(profileGets()).toBe(before + 1);
      const st = qc.getQueryState(["of-user", "acct_1", 7]);
      expect(st?.status).toBe("success");
      expect(st?.error).toBeNull();
      expect((qc.getQueryData(["of-user", "acct_1", 7]) as { notice?: string }).notice).toBe("updated");
    } finally {
      vp.restore();
    }
  });
});
