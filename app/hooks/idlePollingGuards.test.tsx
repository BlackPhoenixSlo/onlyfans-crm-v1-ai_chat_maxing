import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let sseConnected = true;
const stateListeners = new Set<(c: boolean) => void>();
const eventHandlers = new Map<string, Set<(env: Record<string, unknown>, raw: string) => void>>();

vi.mock("@/lib/events", () => ({
  eventBus: {
    isConnected: () => sseConnected,
    onStateChange: (fn: (c: boolean) => void) => {
      stateListeners.add(fn);
      fn(sseConnected);
      return () => {
        stateListeners.delete(fn);
      };
    },
    on: (type: string, fn: (env: Record<string, unknown>, raw: string) => void) => {
      if (!eventHandlers.has(type)) eventHandlers.set(type, new Set());
      eventHandlers.get(type)!.add(fn);
      return () => {
        eventHandlers.get(type)?.delete(fn);
      };
    },
  },
}));

let mockAiStatus: Record<string, unknown> = { state: "off", next_action: null };
let mockScheduledSends: Array<Record<string, unknown>> = [];
let mockOffers: Array<Record<string, unknown>> = [];
let mockScope: { kind: "all" } | { kind: "model"; accountId: string } = {
  kind: "model",
  accountId: "10001",
};
const EMPTY_EXCLUDED = new Set<string>();

const relayGet = vi.fn(async (url: string) => {
  if (url.includes("/scheduled-sends")) return { list: mockScheduledSends };
  if (url.includes("/ai-status")) return mockAiStatus;
  if (url.includes("/ai-chatter/sessions")) return { offers: mockOffers };
  if (url.includes("/roster-counts")) return { counts: {} };
  if (url.includes("/chats/20001/messages")) return { list: [], hasMore: false };
  if (url.includes("/api/of/v2/chats")) {
    const qs = new URLSearchParams(url.split("?")[1] ?? "");
    const offset = Number(qs.get("offset") ?? 0);
    return {
      list: [{ withUser: { id: 20001 + offset }, lastMessage: { id: 1 + offset, text: "hi", createdAt: "2026-06-01T10:00:00Z" } }],
      hasMore: offset === 0,
    };
  }
  return {};
});

vi.mock("@/lib/relay", () => ({
  relay: { get: (url: string) => relayGet(url) },
}));

vi.mock("@/lib/perfLog", () => ({
  perfOpId: () => "op-1",
  perfLog: vi.fn(),
  perfDelivered: vi.fn(),
  perfError: vi.fn(),
  perfPaintPending: vi.fn(),
}));

vi.mock("@/contexts/UserContext", () => ({
  useOptionalUser: () => ({ user: { user_id: "u-1" } }),
}));

vi.mock("@/contexts/ChatterContext", () => ({
  useOptionalChatter: () => null,
}));

vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({
    scope: mockScope,
    setScope: vi.fn(),
    accountId: mockScope.kind === "model" ? mockScope.accountId : null,
    eventScope: mockScope.kind === "all" ? "all" : `model:${mockScope.accountId}`,
  }),
  useOptionalScope: () => ({
    scope: mockScope,
    setScope: vi.fn(),
    accountId: mockScope.kind === "model" ? mockScope.accountId : null,
    eventScope: mockScope.kind === "all" ? "all" : `model:${mockScope.accountId}`,
  }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "10001", nickname: "Alpha" }],
}));

vi.mock("@/hooks/useAllModelsInclude", () => ({
  useAllModelsInclude: () => ({
    excluded: EMPTY_EXCLUDED,
    isIncluded: () => true,
    toggle: vi.fn(),
    includeAll: vi.fn(),
    excludeAll: vi.fn(),
  }),
}));

import { useChatList } from "./useChatList";
import { useChatMessages } from "./useChatMessages";
import { useServerScheduledSends } from "./useServerScheduledSends";
import { useAiStatus } from "./useAiStatus";
import { useAiChatterSessions } from "./useCatalog";
import { useRosterCounts } from "./useRosterCounts";
import { useInboxRealtime } from "./useInboxRealtime";

function urlsCalled(): string[] {
  return relayGet.mock.calls.map((c) => String(c[0]));
}

describe("idle safety polling and SSE reconnect catch-up", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sseConnected = true;
    mockAiStatus = { state: "off", next_action: null };
    mockScheduledSends = [];
    mockOffers = [];
    mockScope = { kind: "model", accountId: "10001" };
    stateListeners.clear();
    eventHandlers.clear();
    relayGet.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("slows empty/idle polls to 60s/120s when SSE is connected", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    renderHook(
      () => {
        useChatMessages({ accountId: "10001", fanId: 20001, enabled: true });
        useServerScheduledSends("10001", 20001);
        useAiStatus("10001", 20001);
        useAiChatterSessions("10001");
        useRosterCounts();
      },
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    // 50s while connected -> 0 polls (used to be 4x scheduled-sends, 3x ai-status, 3x sessions).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(urlsCalled()).toEqual([]);

    // At 60s -> only the three 60s safety polls fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    const at60 = urlsCalled();
    expect(at60.filter((u) => u.includes("/scheduled-sends")).length).toBe(1);
    expect(at60.filter((u) => u.includes("/ai-status")).length).toBe(1);
    expect(at60.filter((u) => u.includes("/ai-chatter/sessions")).length).toBe(1);
    expect(at60.filter((u) => u.includes("/roster-counts")).length).toBe(0);
    expect(at60.filter((u) => u.includes("/chats/20001/messages")).length).toBe(0);

    // At 120s -> roster-counts and messages safety polls fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const at120 = urlsCalled();
    expect(at120.filter((u) => u.includes("/roster-counts")).length).toBe(1);
    expect(at120.filter((u) => u.includes("/chats/20001/messages")).length).toBe(1);
  });

  it("polls aggressively when SSE is offline", async () => {
    sseConnected = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    renderHook(
      () => {
        useChatMessages({ accountId: "10001", fanId: 20001, enabled: true });
        useServerScheduledSends("10001", 20001);
        useAiStatus("10001", 20001);
        useAiChatterSessions("10001");
      },
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    const urls = urlsCalled();
    expect(urls.filter((u) => u.includes("/scheduled-sends")).length).toBeGreaterThanOrEqual(2);
    expect(urls.filter((u) => u.includes("/ai-status")).length).toBeGreaterThanOrEqual(2);
    expect(urls.filter((u) => u.includes("/ai-chatter/sessions")).length).toBeGreaterThanOrEqual(2);
    expect(urls.filter((u) => u.includes("/chats/20001/messages")).length).toBeGreaterThanOrEqual(1);
  });

  it("keeps 15s polling for useAiStatus when next_action is queued", async () => {
    mockAiStatus = { state: "paused", next_action: { kind: "ai_reply", at: "2026-06-01T10:10:00Z" } };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    renderHook(() => useAiStatus("10001", 20001), { wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(urlsCalled().filter((u) => u.includes("/ai-status")).length).toBe(1);
  });

  it("catches up exact active URLs and page-0-only chat list on SSE reconnect with jitter, cooldown, and scope-switch skip", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.4); // 2000ms jitter
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      () => {
        useInboxRealtime();
        const list = useChatList();
        useChatMessages({ accountId: "10001", fanId: 20001, enabled: true });
        useServerScheduledSends("10001", 20001);
        useAiStatus("10001", 20001);
        useAiChatterSessions("10001");
        useRosterCounts();
        return list;
      },
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    // Load page 2 (offset=25) so we can prove reconnect catch-up only touches offset=0.
    await act(async () => {
      result.current.loadMore();
      await vi.advanceTimersByTimeAsync(50);
    });
    relayGet.mockClear();

    // Real transport drop -> reconnect.
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(100);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
    });

    // Before jitter elapses (1s < 2s) -> nothing yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(urlsCalled()).toEqual([]);

    // After jitter elapses -> exact URLs refetched, and ONLY offset=0 for chats.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    const urls = urlsCalled();
    expect(urls.some((u) => u.includes("/api/of/v2/chats/20001/messages"))).toBe(true);
    expect(urls.some((u) => u === "/admin/accounts/roster-counts")).toBe(true);
    expect(urls.some((u) => u === "/api/of/v2/scheduled-sends?fan_id=20001")).toBe(true);
    expect(urls.some((u) => u === "/admin/fans/10001/20001/ai-status")).toBe(true);
    expect(urls.some((u) => u === "/admin/ai-chatter/sessions?account_id=10001")).toBe(true);
    const chatUrls = urls.filter((u) => u.startsWith("/api/of/v2/chats?"));
    expect(chatUrls.some((u) => u.includes("offset=0"))).toBe(true);
    expect(chatUrls.some((u) => u.includes("offset=25"))).toBe(false);

    // Second drop -> reconnect within 30s cooldown -> deferred to end of cooldown, never dropped.
    relayGet.mockClear();
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(100);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(urlsCalled()).toEqual([]);

    // Advance past remaining 30s cooldown + 2s jitter -> deferred catch-up fires.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(27_000);
    });
    expect(urlsCalled().some((u) => u.includes("/api/of/v2/chats/20001/messages"))).toBe(true);
    expect(urlsCalled().some((u) => u === "/admin/accounts/roster-counts")).toBe(true);

    // Advance past 30s cooldown, then simulate a setScope()-triggered reconnect -> skipped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    relayGet.mockClear();
    mockScope = { kind: "all" };
    rerender();
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(100);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(urlsCalled().filter((u) => u.includes("/chats/20001/messages"))).toEqual([]);
    expect(urlsCalled().filter((u) => u === "/admin/accounts/roster-counts")).toEqual([]);
  });

  it("still delivers missed messages when the SSE stream drops every 10s", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.2); // 1000ms jitter
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    renderHook(
      () => {
        useInboxRealtime();
        useChatMessages({ accountId: "10001", fanId: 20001, enabled: true });
      },
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    // First drop -> reconnect triggers initial catch-up after 1s jitter.
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(100);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
      await vi.advanceTimersByTimeAsync(1_500);
    });
    relayGet.mockClear();

    // Stream flaps fast (up 300ms / down 3s) -> pending catch-up timer is NOT starved and fires.
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        sseConnected = false;
        for (const fn of stateListeners) fn(false);
        await vi.advanceTimersByTimeAsync(3_000);
        sseConnected = true;
        for (const fn of stateListeners) fn(true);
        await vi.advanceTimersByTimeAsync(300);
      });
    }
    expect(urlsCalled().some((u) => u.includes("/api/of/v2/chats/20001/messages"))).toBe(true);
  });

  it("does not refetch ai-chatter/sessions on a 100-message burst, but invalidates ai-status on messages and sessions on transaction_recorded", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    renderHook(
      () => {
        useInboxRealtime();
        useAiStatus("10001", 20001);
        useAiChatterSessions("10001");
      },
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    await act(async () => {
      for (let i = 0; i < 100; i++) {
        for (const fn of eventHandlers.get("api2_chat_message") ?? []) {
          fn(
            {
              __account_id: "10001",
              api2_chat_message: {
                id: 5000 + i,
                text: `<p>msg ${i}</p>`,
                fromUser: { id: 20001, name: "Fan" },
                toUser: { id: 10001 },
                createdAt: "2026-06-01T10:00:00Z",
              },
            },
            "api2_chat_message",
          );
        }
      }
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(urlsCalled().filter((u) => u.includes("/ai-chatter/sessions")).length).toBe(0);
    expect(urlsCalled().filter((u) => u.includes("/ai-status")).length).toBeGreaterThanOrEqual(1);

    // transaction_recorded still invalidates ai-chatter/sessions.
    relayGet.mockClear();
    await act(async () => {
      for (const fn of eventHandlers.get("transaction_recorded") ?? []) {
        fn(
          { __account_id: "10001", transaction_recorded: { fan_id: 20001 } },
          "transaction_recorded",
        );
      }
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(urlsCalled().filter((u) => u.includes("/ai-chatter/sessions")).length).toBe(1);
  });

  it("still catches up on a real drop after a model switch", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.2); // 1000ms jitter
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { rerender } = renderHook(
      () => {
        useInboxRealtime();
        useChatMessages({ accountId: "10001", fanId: 20001, enabled: true });
      },
      { wrapper },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    // Model switch disconnect -> reconnect (skipped).
    mockScope = { kind: "all" };
    rerender();
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(50);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
      await vi.advanceTimersByTimeAsync(2_000);
    });

    // Subsequent real transport drop -> reconnect MUST still catch up.
    relayGet.mockClear();
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(50);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(urlsCalled().some((u) => u.includes("/api/of/v2/chats/20001/messages"))).toBe(true);
  });

  it("clears pending catch-up timer and unsubscribes onStateChange on unmount", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // 2500ms jitter
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const rt = renderHook(() => useInboxRealtime(), { wrapper });
    renderHook(() => useChatMessages({ accountId: "10001", fanId: 20001, enabled: true }), {
      wrapper,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    // Arm catch-up timer, then unmount useInboxRealtime before jitter fires.
    await act(async () => {
      sseConnected = false;
      for (const fn of stateListeners) fn(false);
      await vi.advanceTimersByTimeAsync(50);
      sseConnected = true;
      for (const fn of stateListeners) fn(true);
    });
    const listenersBeforeUnmount = stateListeners.size;
    rt.unmount();
    expect(stateListeners.size).toBe(listenersBeforeUnmount - 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(urlsCalled().filter((u) => u.includes("/chats/20001/messages"))).toEqual([]);
  });

  it("polls at 12s for queued scheduled sends, 15s for open offers (60s when closed), and 60s for offline roster counts", async () => {
    mockScheduledSends = [{ job_id: 1, fan_id: 20001, run_at: "2026-06-01T10:05:00Z", status: "pending", text: "hi" }];
    mockOffers = [{ id: 1, status: "open" }];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { unmount } = renderHook(
      () => {
        useServerScheduledSends("10001", 20001);
        useAiChatterSessions("10001");
      },
      { wrapper },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(urlsCalled().filter((u) => u.includes("/scheduled-sends")).length).toBe(1);
    expect(urlsCalled().filter((u) => u.includes("/ai-chatter/sessions")).length).toBe(1);
    unmount();

    // Closed historical offers only -> stays on 60s poll, NOT 15s.
    mockOffers = [{ id: 2, status: "closed" }];
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper2 = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc2}>{children}</QueryClientProvider>
    );
    const closedHook = renderHook(() => useAiChatterSessions("10001"), { wrapper: wrapper2 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(urlsCalled().filter((u) => u.includes("/ai-chatter/sessions")).length).toBe(0);
    closedHook.unmount();

    // Offline roster counts polls at 60s (not 120s).
    sseConnected = false;
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper3 = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc3}>{children}</QueryClientProvider>
    );
    renderHook(() => useRosterCounts(), { wrapper: wrapper3 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    relayGet.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(urlsCalled().filter((u) => u === "/admin/accounts/roster-counts").length).toBe(1);
  });
});
