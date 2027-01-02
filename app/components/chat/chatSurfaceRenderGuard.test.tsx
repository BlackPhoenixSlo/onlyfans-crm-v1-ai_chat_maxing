import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { memo } from "react";

import type { OFChatItem, OFMessage } from "@/lib/relay";

const renderCounts = {
  chatSurface: 0,
  messageList: 0,
  composer: 0,
  mediaTileByMsg: new Map<string, number>(),
};

const stableSend = vi.fn();
const stableRetry = vi.fn();
const stableCancelMutate = vi.fn();
const stableRefreshOne = vi.fn();
const stablePatchLocal = vi.fn();

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/lib/mediaUrl", () => ({ proxyImage: (u: string | null) => u, proxyImageThumb: (u: string | null) => u, proxyScrubFrame: () => null }));
vi.mock("@/lib/perfLog", () => ({ perfPaintOnce: vi.fn() }));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "acct_1" }));
vi.mock("@/hooks/useOwnerUserId", () => ({
  useOwnerUserId: () => ({ ownerUserId: 100001, me: { id: 100001, name: "Model" } }),
}));
vi.mock("@/hooks/useRosterCounts", () => ({
  useRosterCountActions: () => ({ refreshOne: stableRefreshOne, patchLocal: stablePatchLocal }),
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({
  readFanDrawerDefault: () => false,
  useFanDrawerDefault: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslateStatus: () => ({ busy: false, failed: false }),
  useTranslations: () => new Map(),
}));
vi.mock("@/hooks/useCompactMedia", () => ({ useCompactMedia: () => [false, vi.fn()] }));
vi.mock("@/hooks/useMinWidth", () => ({ useMinWidth: () => true }));
vi.mock("@/hooks/useChatMessages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatMessages")>();
  return {
    ...actual,
    messagesPaintKey: () => "k",
    useChatMessages: ({ accountId, fanId }: { accountId: string; fanId: number | string }) => {
      const q = useQuery<OFMessage[]>({
        queryKey: ["messages", accountId, fanId],
        enabled: false,
      });
      return {
        data: q.data ?? [],
        isLoading: false,
        isError: false,
        error: null,
        isSuccess: true,
        isFetching: false,
        hasOlder: false,
        isLoadingOlder: false,
        loadOlder: vi.fn(),
        olderCursor: () => null,
        appendLocal: vi.fn(),
        reconcileLocal: vi.fn(),
        failLocal: vi.fn(),
        dropLocal: vi.fn(),
        refresh: vi.fn(),
      };
    },
  };
});
vi.mock("@/hooks/useChatMessagesLocal", () => ({
  fetchOlderSeed: vi.fn().mockResolvedValue([]),
  mergeSeedIntoMessages: (p: unknown) => p,
  useChatMessagesLocal: () => ({ rows: [], isLoading: false }),
}));
vi.mock("@/hooks/useChatAttribution", () => ({ useChatAttribution: () => ({ data: null }) }));
vi.mock("@/hooks/useChatImageDesc", () => ({
  useChatImageDesc: () => ({ data: null }),
  useDescribeImage: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: () => ({ send: stableSend, retry: stableRetry, inflight: 0 }),
}));
vi.mock("@/hooks/useChatPinned", () => ({ useChatPinned: () => ({ data: [] }) }));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: () => ({ data: [] }),
  scheduledToPseudoMessage: (s: unknown) => s,
  useCancelServerScheduled: () => ({ mutate: stableCancelMutate }),
}));
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({ data: { id: 200500, tags: [], custom_nickname: null, notes: "" }, isLoading: false }),
}));
vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: undefined, isSuccess: false }),
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));
vi.mock("@/hooks/useFanLines", () => ({ useFanLines: () => ({ consume: vi.fn() }) }));
vi.mock("./AiStatusStrip", () => ({ default: () => null }));
vi.mock("./ScheduledForChat", () => ({ ScheduledForChat: () => null }));
vi.mock("./ModelInfoButton", () => ({ ModelInfoButton: () => null }));
vi.mock("./PinnedPanel", () => ({
  PinnedBar: () => null,
  PinnedPopover: () => null,
  PinnedSidePanel: () => null,
}));
vi.mock("./MediaTile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MediaTile")>();
  return {
    ...actual,
    MediaTile: (props: { item?: { id: number | string }; media?: { id: number | string } }) => {
      const k = String((props.item ?? props.media)?.id ?? "unknown");
      renderCounts.mediaTileByMsg.set(k, (renderCounts.mediaTileByMsg.get(k) ?? 0) + 1);
      return <div data-testid={`media-${k}`} />;
    },
  };
});
vi.mock("./MessageList", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageList")>();
  const Wrapped = memo(function TrackedMessageList(props: React.ComponentProps<typeof actual.MessageList>) {
    renderCounts.messageList += 1;
    return <actual.MessageList {...props} />;
  });
  return { ...actual, MessageList: Wrapped };
});
vi.mock("./Composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./Composer")>();
  const Wrapped = memo(function TrackedComposer(props: React.ComponentProps<typeof actual.Composer>) {
    renderCounts.composer += 1;
    return <actual.Composer {...props} />;
  });
  return { ...actual, Composer: Wrapped };
});

import { ChatSurface } from "./ChatSurface";

function makeMessages(n: number): OFMessage[] {
  const base = Date.parse("2026-06-01T00:00:00Z");
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    text: `Message #${i + 1}`,
    createdAt: new Date(base + i * 60_000).toISOString(),
    fromUser: { id: i % 2 === 0 ? 100001 : 200500, name: i % 2 === 0 ? "Model" : "Fan" },
    isOpened: true,
    isFree: true,
    price: 0,
    media: [
      {
        id: 5000 + i,
        type: "photo" as const,
        files: { thumb: { url: `https://example.com/t${i}.jpg` }, source: { url: `https://example.com/s${i}.jpg` } },
      },
    ],
    mediaCount: 1,
  }));
}

const ACTIVE_CHAT: OFChatItem = {
  __accountId: "100001",
  withUser: { id: 200500, name: "Active Fan", username: "active_fan" },
  canSendMessage: true,
  hasUnread: false,
  unreadMessagesCount: 0,
};

describe("ChatSurface & MessageList render-count guards (NRB)", () => {
  beforeEach(() => {
    renderCounts.chatSurface = 0;
    renderCounts.messageList = 0;
    renderCounts.composer = 0;
    renderCounts.mediaTileByMsg.clear();
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("quote-reply renders 0 MessageList updates, other-chat SSE renders 0 ChatSurface updates, and active-chat SSE renders 0 Composer updates and 0 unchanged Bubbles", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const initialMsgs = makeMessages(12);
    qc.setQueryData(["messages", "100001", 200500], initialMsgs);
    qc.setQueryData(["chats", "model", "100001", null, null, null, 25], {
      pages: [
        {
          rows: [
            ACTIVE_CHAT,
            {
              __accountId: "100001",
              withUser: { id: 200002, name: "Other Fan", username: "other_fan" },
              canSendMessage: true,
              hasUnread: false,
              unreadMessagesCount: 0,
            },
          ],
          hasMore: false,
        },
      ],
      pageParams: [0],
    });

    render(
      <QueryClientProvider client={qc}>
        <Profiler
          id="ChatSurface"
          onRender={() => {
            renderCounts.chatSurface += 1;
          }}
        >
          <ChatSurface accountId="100001" fanId={200500} chat={ACTIVE_CHAT} />
        </Profiler>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Message #12")).toBeTruthy();

    // Reset counters after initial mount settles.
    await act(async () => {
      await Promise.resolve();
    });
    renderCounts.chatSurface = 0;
    renderCounts.messageList = 0;
    renderCounts.composer = 0;
    renderCounts.mediaTileByMsg.clear();

    // 1. Quote-reply: Composer updates to show quote banner, MessageList must render 0 times.
    const replyBtns = screen.getAllByTitle("Quote-reply");
    fireEvent.click(replyBtns[replyBtns.length - 1]);
    expect(screen.getByText(/Replying to/)).toBeTruthy();
    expect(renderCounts.messageList).toBe(0);
    expect(renderCounts.composer).toBe(1);

    // Clear quote.
    fireEvent.click(screen.getByTitle("Cancel reply"));
    renderCounts.chatSurface = 0;
    renderCounts.messageList = 0;
    renderCounts.composer = 0;
    renderCounts.mediaTileByMsg.clear();

    // 2. Incoming SSE for ANOTHER chat patches ["chats", ...] cache -> 0 renders in ChatSurface.
    await act(async () => {
      qc.setQueryData(["chats", "model", "100001", null, null, null, 25], {
        pages: [
          {
            rows: [
              {
                __accountId: "100001",
                withUser: { id: 200002, name: "Other Fan", username: "other_fan" },
                canSendMessage: true,
                hasUnread: true,
                unreadMessagesCount: 1,
                lastMessage: { id: 9999, text: "ping from other fan", createdAt: "2026-06-02T00:00:00Z" },
              },
              ACTIVE_CHAT,
            ],
            hasMore: false,
          },
        ],
        pageParams: [0],
      });
      await Promise.resolve();
    });
    expect(renderCounts.chatSurface).toBe(0);
    expect(renderCounts.messageList).toBe(0);
    expect(renderCounts.composer).toBe(0);

    // 3. Incoming SSE for ACTIVE chat appends 1 message -> Composer renders 0 times,
    //    and older bubbles (e.g. media 5000..5005) do NOT re-render.
    const newMsg: OFMessage = {
      id: 13,
      text: "Live SSE active message",
      createdAt: "2026-06-01T01:00:00Z",
      fromUser: { id: 200500, name: "Fan" },
      isOpened: true,
      isFree: true,
      price: 0,
      media: [],
      mediaCount: 0,
    };
    await act(async () => {
      qc.setQueryData(["messages", "100001", 200500], [...initialMsgs, newMsg]);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(await screen.findByText("Live SSE active message")).toBeTruthy();
    expect(renderCounts.composer).toBe(0);
    // Earlier bubbles (media 5000..5008) were not eager and did not change -> 0 re-renders.
    for (let i = 0; i <= 8; i++) {
      expect(renderCounts.mediaTileByMsg.get(String(5000 + i)) ?? 0).toBe(0);
    }
  });

  it("propagates canSendMessage, canNotSendReason, and lastReadMessageId flips from chats cache and re-keys on fan switch", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fanAMsgs = makeMessages(4); // ids 1 (outgoing), 2 (fan), 3 (outgoing), 4 (fan)
    const fanBMsgs = makeMessages(2);
    const otherChat: OFChatItem = {
      __accountId: "100001",
      withUser: { id: 200002, name: "Other Fan", username: "other_fan" },
      canSendMessage: true,
      canNotSendReason: null,
      lastReadMessageId: undefined,
      hasUnread: false,
      unreadMessagesCount: 0,
    };

    qc.setQueryData(["messages", "100001", 200500], fanAMsgs);
    qc.setQueryData(["messages", "100001", 200002], fanBMsgs);
    qc.setQueryData(["chats", "model", "100001", null, null, null, 25], {
      pages: [{ rows: [ACTIVE_CHAT, otherChat], hasMore: false }],
      pageParams: [0],
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ChatSurface accountId="100001" fanId={200500} chat={ACTIVE_CHAT} />
      </QueryClientProvider>,
    );

    expect(screen.queryByText(/Sending disabled/)).toBeNull();
    expect(screen.queryAllByText("✓✓ seen").length).toBe(0);

    // Flip canSendMessage, canNotSendReason, and lastReadMessageId for fan 200500 in ["chats"] cache.
    await act(async () => {
      qc.setQueryData(["chats", "model", "100001", null, null, null, 25], {
        pages: [
          {
            rows: [
              {
                ...ACTIVE_CHAT,
                canSendMessage: false,
                canNotSendReason: "Unsubscribed fan",
                lastReadMessageId: 3,
              },
              otherChat,
            ],
            hasMore: false,
          },
        ],
        pageParams: [0],
      });
      await Promise.resolve();
    });

    expect(screen.getByText(/Unsubscribed fan/)).toBeTruthy();
    expect(screen.getAllByText("✓✓ seen").length).toBeGreaterThan(0);

    // Rerender with another fan (200002) whose cache entry is sendable and unread -> liveMeta must re-key.
    rerender(
      <QueryClientProvider client={qc}>
        <ChatSurface accountId="100001" fanId={200002} chat={otherChat} />
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText(/Unsubscribed fan/)).toBeNull();
    expect(screen.queryByText(/Sending disabled/)).toBeNull();
    expect(screen.queryAllByText("✓✓ seen").length).toBe(0);
  });
});
