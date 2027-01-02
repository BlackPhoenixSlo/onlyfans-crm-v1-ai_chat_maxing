import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { relayGet, view } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  view: {
    rows: [] as unknown[],
    cursor: null as number | null,
    attribution: null as { by_msg_id: Record<string, unknown> } | null,
    loadOlder: null as (() => Promise<unknown>) | null,
  },
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    get: relayGet,
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/lib/events", () => ({
  eventBus: { isConnected: () => true, onStateChange: () => () => {} },
}));
vi.mock("@/lib/perfLog", () => ({
  perfOpId: () => "op",
  perfLog: () => {},
  perfDelivered: () => {},
  perfError: () => {},
  perfPaintPending: () => {},
  perfPaintOnce: () => {},
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "Model Alpha" }));
vi.mock("@/hooks/useOwnerUserId", () => ({
  useOwnerUserId: () => ({ ownerUserId: 100001, me: { id: 100001, name: "Model" } }),
}));
vi.mock("@/hooks/useRosterCounts", () => ({
  useRosterCountActions: () => ({ refreshOne: vi.fn(), patchLocal: vi.fn() }),
}));
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({ data: null, isLoading: false }),
}));
vi.mock("@/hooks/useChatMessages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatMessages")>();
  return {
    ...actual,
    useChatMessages: () => ({
      data: view.rows,
      isLoading: true,
      isError: false,
      error: null,
      hasOlder: false,
      isLoadingOlder: false,
      isFetching: true,
      isSuccess: false,
      loadOlder: vi.fn(),
      olderCursor: () => view.cursor,
      refresh: vi.fn(),
      appendLocal: vi.fn(),
      reconcileLocal: vi.fn(),
      failLocal: vi.fn(),
      dropLocal: vi.fn(),
    }),
  };
});
vi.mock("@/hooks/useChatMessagesLocal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatMessagesLocal")>();
  return {
    ...actual,
    useChatMessagesLocal: () => ({
      rows: [
        {
          id: 501,
          text: "db seed text without media",
          fromUser: { id: 20001, name: "Fan" },
          createdAt: "2026-12-28T11:00:00Z",
          media: [],
          mediaCount: 1,
        },
      ],
      isLoading: false,
    }),
  };
});
vi.mock("@/hooks/useChatAttribution", () => ({ useChatAttribution: () => ({ data: view.attribution }) }));
vi.mock("@/hooks/useChatImageDesc", () => ({ useChatImageDesc: () => ({ data: null }) }));
vi.mock("@/hooks/useChatPinned", () => ({ useChatPinned: () => ({ data: [] }) }));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: () => ({ data: [] }),
  scheduledToPseudoMessage: () => ({}),
  useCancelServerScheduled: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: () => ({ send: vi.fn(), retry: vi.fn(), inflight: 0 }),
}));
vi.mock("@/hooks/useLikeMessage", () => ({ useLikeMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useTogglePinMessage", () => ({ useTogglePinMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useUnsendMessage", () => ({
  useUnsendMessage: () => ({ unsendOne: vi.fn(), unsendQueue: vi.fn() }),
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({
  readFanDrawerDefault: () => false,
  useFanDrawerDefault: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslateStatus: () => ({ busy: false, failed: false }),
}));
vi.mock("@/hooks/useMinWidth", () => ({ useMinWidth: () => true }));
vi.mock("./MessageList", () => ({
  MessageList: (props: { onLoadOlder: () => Promise<unknown> }) => {
    view.loadOlder = props.onLoadOlder;
    return <div data-testid="messages" />;
  },
}));
vi.mock("./Composer", () => ({ Composer: () => <div data-testid="composer" /> }));
vi.mock("./FanDrawer", () => ({ FanDrawer: () => null }));
vi.mock("./ScheduledForChat", () => ({ ScheduledForChat: () => null }));
vi.mock("./AiStatusStrip", () => ({ default: () => null }));
vi.mock("./ModelInfoButton", () => ({ ModelInfoButton: () => null }));
vi.mock("./PinnedPanel", () => ({
  PinnedBar: () => null,
  PinnedPopover: () => null,
  PinnedSidePanel: () => null,
}));

import { ChatSurface } from "./ChatSurface";
import type { OFChatItem, OFMessage } from "@/lib/relay";

const getMock = relayGet as unknown as Mock;

describe("ChatSurface local-seed hydration freshness guard", () => {
  beforeEach(() => {
    getMock.mockReset();
    getMock.mockResolvedValue({});
    Object.assign(view, { rows: [], cursor: null, attribution: null, loadOlder: null });
  });
  afterEach(() => {
    cleanup();
  });

  it("hydrating local DB seed does not stamp dataUpdatedAt as fresh before OF resolves", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const chat = {
      __accountId: "100001",
      withUser: { id: 20001, name: "Fan" },
      hasUnread: false,
    } as OFChatItem;

    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <ChatSurface accountId="100001" fanId={20001} chat={chat} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const rows = qc.getQueryData<OFMessage[]>(["messages", "100001", 20001]);
      expect(rows?.map((m) => m.id)).toEqual([501]);
    });

    // Seed hydrated without any OF fetch yet -> dataUpdatedAt must stay 0 (stale)
    // so reopening the chat immediately fetches full OF messages with media.
    expect(qc.getQueryState(["messages", "100001", 20001])?.dataUpdatedAt).toBe(0);
    unmount();

    // The real hook sees the seed as stale and fetches the thread from OF at once.
    const { useChatMessages } = await vi.importActual<typeof import("@/hooks/useChatMessages")>(
      "@/hooks/useChatMessages",
    );
    getMock.mockClear();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useChatMessages({ accountId: "100001", fanId: 20001 }), { wrapper });
    await waitFor(() => expect(
      getMock.mock.calls.filter(([url]) => String(url).startsWith("/api/of/v2/chats/20001/messages")),
    ).toHaveLength(1));
  });

  const FETCHED_AT = 1_700_000_000_000;
  function renderThread(fetched: OFMessage[]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    qc.setQueryData(["messages", "100001", 20001], fetched, { updatedAt: FETCHED_AT });
    const chat = { __accountId: "100001", withUser: { id: 20001, name: "Fan" }, hasUnread: false } as OFChatItem;
    render(
      <QueryClientProvider client={qc}>
        <ChatSurface accountId="100001" fanId={20001} chat={chat} />
      </QueryClientProvider>,
    );
    return {
      qc,
      ids: () => qc.getQueryData<OFMessage[]>(["messages", "100001", 20001])!.map((m) => Number(m.id)),
      updatedAt: () => qc.getQueryState(["messages", "100001", 20001])!.dataUpdatedAt,
    };
  }
  const ofRow = (id: number | string, from: number, createdAt: string) =>
    ({ id, text: `m${id}`, fromUser: { id: from }, createdAt, media: [], mediaCount: 0 }) as unknown as OFMessage;

  it("head and older DB seeds keep the time of the last real fetch", async () => {
    view.cursor = 501;
    getMock.mockImplementation((url: string) => Promise.resolve(
      String(url).startsWith("/admin/messages/")
        ? { messages: [{ id: 400, message_id: 400, body: "older", created_at: "2026-12-28T09:00:00Z", direction: "in" }] }
        : {},
    ));
    const t = renderThread([ofRow(600, 20001, "2026-12-28T12:00:00Z")]);
    await waitFor(() => expect(t.ids()).toEqual([501, 600]));
    expect(t.updatedAt()).toBe(FETCHED_AT);

    await act(async () => { await view.loadOlder!(); });
    await waitFor(() => expect(t.ids()).toHaveLength(3));
    expect(t.updatedAt()).toBe(FETCHED_AT);
  });

  it("matches Fansly message ids to the attribution map digit for digit", async () => {
    const id = "951515634200489987";
    view.rows = [ofRow(id, 100001, "2026-12-28T12:00:00Z")];
    view.attribution = { by_msg_id: { [id]: { employee: "x" } } };
    const invalidations = async () => {
      const spy = vi.spyOn(QueryClient.prototype, "invalidateQueries");
      renderThread([]);
      await act(async () => { await Promise.resolve(); });
      const n = spy.mock.calls.filter(([f]) => f?.queryKey?.[0] === "msg-attribution").length;
      spy.mockRestore();
      cleanup();
      return n;
    };
    expect(await invalidations()).toBe(0);

    // The neighbour that id rounds to as a float64 is a different message.
    view.attribution = { by_msg_id: { [String(Number(id))]: { employee: "x" } } };
    expect(await invalidations()).toBeGreaterThan(0);
  });
});
