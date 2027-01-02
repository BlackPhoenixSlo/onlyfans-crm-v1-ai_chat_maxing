import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { OFMessage } from "@/lib/relay";

type Handler = (env: unknown, rawType?: string) => void;
const handlers = new Map<string, Set<Handler>>();

vi.mock("@/lib/events", () => ({
  eventBus: {
    isConnected: () => true,
    onStateChange: () => () => {},
    on(type: string, fn: Handler) {
      let set = handlers.get(type);
      if (!set) { set = new Set(); handlers.set(type, set); }
      set.add(fn);
      return () => set!.delete(fn);
    },
    onResumeAfterDrop: () => () => {},
  },
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "1000001" }],
}));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  scheduledSendsKey: (a: string, f: number) => ["scheduled-sends", a, f],
}));
vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn(), post: vi.fn() },
}));
vi.mock("@/lib/perfLog", () => ({
  perfOpId: () => "op",
  perfLog: () => {},
  perfDelivered: () => {},
  perfError: () => {},
  perfPaintPending: () => {},
  perfPaintOnce: () => {},
}));

// eslint-disable-next-line import/first
import { relay } from "@/lib/relay";
// eslint-disable-next-line import/first
import { useInboxRealtime } from "@/hooks/useInboxRealtime";
// eslint-disable-next-line import/first
import { useChatMessages } from "@/hooks/useChatMessages";

const relayGet = relay.get as unknown as Mock;
const MODEL = "1000001";
const COLD_FAN = 9002001;
const OPEN_FAN = 9002002;

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function fireMsg(fanId: number, msgId: number, text: string) {
  act(() => {
    handlers.get("api2_chat_message")?.forEach((h) => h({
      __account_id: MODEL,
      api2_chat_message: {
        id: msgId,
        text,
        fromUser: { id: fanId, name: `fan${fanId}` },
        createdAt: "2026-12-28T12:00:00Z",
        media: [],
        mediaCount: 0,
        price: 0,
      },
    }));
  });
}

beforeEach(() => {
  handlers.clear();
  relayGet.mockReset();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useInboxRealtime cold message cache guard", () => {
  it("does not seed an unopened chat cache or suppress its initial OF history fetch", async () => {
    renderHook(() => useInboxRealtime({ roster: false }), { wrapper });

    // Inbound SSE message arrives for a fan whose chat has never been opened.
    fireMsg(COLD_FAN, 500, "just arrived");

    // Must not allocate a cold partial ["messages", ...] entry for unopened chats.
    expect(client.getQueryData(["messages", MODEL, COLD_FAN])).toBeUndefined();
    expect(
      client.getQueryCache().find({ queryKey: ["messages", MODEL, COLD_FAN], exact: true }),
    ).toBeUndefined();

    // Opening the chat immediately after must fetch full OF history (not treat 1 SSE msg as fresh).
    relayGet.mockResolvedValue({
      list: [
        { id: 500, text: "just arrived", fromUser: { id: COLD_FAN }, createdAt: "2026-12-28T12:00:00Z", media: [] },
        { id: 499, text: "older history", fromUser: { id: COLD_FAN }, createdAt: "2026-12-28T11:55:00Z", media: [] },
      ],
      hasMore: false,
    });
    const { result } = renderHook(
      () => useChatMessages({ accountId: MODEL, fanId: COLD_FAN }),
      { wrapper },
    );

    await waitFor(() => {
      expect(relayGet).toHaveBeenCalledTimes(1);
      expect(result.current.data?.map((m) => m.id)).toEqual([499, 500]);
    });
  });

  it("opening a cold chat immediately after SSE still fetches OF history", async () => {
    renderHook(() => useInboxRealtime({ roster: false }), { wrapper });
    fireMsg(COLD_FAN + 1, 700, "ping");

    relayGet.mockResolvedValue({
      list: [
        { id: 700, text: "ping", fromUser: { id: COLD_FAN + 1 }, createdAt: "2026-12-28T12:00:00Z", media: [] },
        { id: 699, text: "earlier", fromUser: { id: COLD_FAN + 1 }, createdAt: "2026-12-28T11:00:00Z", media: [] },
      ],
      hasMore: false,
    });
    const { result } = renderHook(
      () => useChatMessages({ accountId: MODEL, fanId: COLD_FAN + 1 }),
      { wrapper },
    );

    await waitFor(() => {
      expect(relayGet).toHaveBeenCalledTimes(1);
      expect(result.current.data?.map((m) => m.id)).toEqual([699, 700]);
    });
  });

  it("still appends live SSE messages into an already-loaded chat without faking a fresh OF fetch", () => {
    const oldUpdatedAt = Date.now() - 60_000;
    client.setQueryData<OFMessage[]>(
      ["messages", MODEL, OPEN_FAN],
      [{ id: 100, text: "first", fromUser: { id: OPEN_FAN }, createdAt: "2026-12-28T11:00:00Z", media: [] } as OFMessage],
      { updatedAt: oldUpdatedAt },
    );
    renderHook(() => useInboxRealtime({ roster: false }), { wrapper });

    fireMsg(OPEN_FAN, 101, "live second");

    const rows = client.getQueryData<OFMessage[]>(["messages", MODEL, OPEN_FAN]);
    expect(rows?.map((m) => m.id)).toEqual([100, 101]);
    expect(client.getQueryState(["messages", MODEL, OPEN_FAN])?.dataUpdatedAt).toBe(oldUpdatedAt);
  });

  it("renders a live SSE message in a mounted chat whose initial fetch is still pending without marking it fresh", async () => {
    let resolveFetch!: (v: unknown) => void;
    relayGet.mockReturnValue(new Promise((r) => { resolveFetch = r; }));

    renderHook(() => useInboxRealtime({ roster: false }), { wrapper });
    const { result } = renderHook(
      () => useChatMessages({ accountId: MODEL, fanId: OPEN_FAN }),
      { wrapper },
    );

    fireMsg(OPEN_FAN, 601, "arrived mid-fetch");

    await waitFor(() => {
      expect(result.current.data?.map((m) => m.id)).toEqual([601]);
    });
    expect(client.getQueryState(["messages", MODEL, OPEN_FAN])?.dataUpdatedAt).toBe(0);

    resolveFetch({
      list: [
        { id: 601, text: "arrived mid-fetch", fromUser: { id: OPEN_FAN }, createdAt: "2026-12-28T12:00:00Z", media: [] },
        { id: 600, text: "prior", fromUser: { id: OPEN_FAN }, createdAt: "2026-12-28T11:50:00Z", media: [] },
      ],
      hasMore: false,
    });
    await waitFor(() => {
      expect(result.current.data?.map((m) => m.id)).toEqual([600, 601]);
    });
  });
});
