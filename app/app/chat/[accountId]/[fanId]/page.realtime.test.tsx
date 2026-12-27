import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const handlers = new Map<string, Set<(env: Record<string, unknown>, rawType: string) => void>>();

vi.mock("@/lib/events", () => ({
  eventBus: {
    on: vi.fn((type: string, fn: (env: Record<string, unknown>, rawType: string) => void) => {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type)!.add(fn);
      return () => {
        handlers.get(type)?.delete(fn);
      };
    }),
    isConnected: () => true,
    onStateChange: () => () => {},
  },
}));

vi.mock("@/components/chat/ChatSurface", () => ({
  ChatSurface: () => <div data-testid="chat-surface" />,
}));

vi.mock("@/hooks/useAccounts", () => ({
  useAccountLabel: () => "Creator Alpha",
  useActiveAccounts: () => [{ id: "10001", nickname: "Creator Alpha" }],
}));

vi.mock("@/hooks/useOFUser", () => ({
  useOFUser: () => ({ data: { id: 20001, name: "Fan 1-01", username: "fan_1_01" } }),
}));

const refreshOneMock = vi.fn();
const patchLocalMock = vi.fn();

vi.mock("@/hooks/useRosterCounts", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/useRosterCounts")>(
    "@/hooks/useRosterCounts",
  );
  return {
    ...actual,
    useRosterCountActions: () => ({
      refreshOne: refreshOneMock,
      patchLocal: patchLocalMock,
    }),
  };
});

import ChatPopoutPage from "./page";
import type { OFMessage } from "@/lib/relay";

describe("ChatPopoutPage SSE realtime", () => {
  afterEach(() => {
    cleanup();
    handlers.clear();
    vi.clearAllMocks();
  });

  it("patches [" + "messages" + ", accountId, fanId] immediately when api2_chat_message arrives over SSE", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData<OFMessage[]>(["messages", "10001", 20001], [
      {
        id: 100,
        text: "<p>Old</p>",
        fromUser: { id: 20001, name: "Fan 1-01" },
        createdAt: "2026-06-01T10:00:00Z",
      } as OFMessage,
    ]);

    const params = Promise.resolve({ accountId: "10001", fanId: "20001" });
    await act(async () => {
      render(
        <QueryClientProvider client={qc}>
          <Suspense fallback={null}>
            <ChatPopoutPage params={params} />
          </Suspense>
        </QueryClientProvider>,
      );
      await params;
    });

    const msgListeners = handlers.get("api2_chat_message");
    expect(msgListeners && msgListeners.size > 0).toBe(true);

    act(() => {
      for (const fn of msgListeners ?? []) {
        fn(
          {
            __account_id: "10001",
            api2_chat_message: {
              id: 101,
              text: "<p>Live fan message</p>",
              fromUser: { id: 20001, name: "Fan 1-01" },
              toUser: { id: 10001 },
              createdAt: "2026-06-01T10:05:00Z",
            },
          },
          "api2_chat_message",
        );
      }
    });

    const cached = qc.getQueryData<OFMessage[]>(["messages", "10001", 20001]) ?? [];
    expect(cached.some((m) => m.id === 101 && m.text === "<p>Live fan message</p>")).toBe(true);
  });

  it("does not trigger roster-counts refreshOne on a cold-fan SSE event", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const params = Promise.resolve({ accountId: "10001", fanId: "20001" });

    await act(async () => {
      render(
        <QueryClientProvider client={qc}>
          <Suspense fallback={null}>
            <ChatPopoutPage params={params} />
          </Suspense>
        </QueryClientProvider>,
      );
      await params;
    });

    act(() => {
      for (const fn of handlers.get("api2_chat_message") ?? []) {
        fn(
          {
            __account_id: "10001",
            api2_chat_message: {
              id: 202,
              text: "<p>Cold fan ping</p>",
              fromUser: { id: 99999, name: "Cold Fan" },
              toUser: { id: 10001 },
              createdAt: "2026-06-01T10:06:00Z",
            },
          },
          "api2_chat_message",
        );
      }
    });

    expect(refreshOneMock).not.toHaveBeenCalled();
    expect(patchLocalMock).not.toHaveBeenCalled();
  });
});
