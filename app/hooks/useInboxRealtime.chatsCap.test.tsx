import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Handler = (env: unknown) => void;
const handlers = new Map<string, Set<Handler>>();

vi.mock("@/lib/events", () => ({
  eventBus: {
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
  useActiveAccounts: () => [{ id: "a1" }, { id: "a2" }, { id: "a3" }],
}));
vi.mock("@/hooks/useRosterCounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useRosterCounts")>()),
  useRosterCountActions: () => ({ refreshOne: vi.fn(), patchLocal: vi.fn() }),
}));
vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn() },
}));

import { useInboxRealtime } from "./useInboxRealtime";
import type { OFChatItem } from "@/lib/relay";

type ChatsInfinite = { pages: Array<{ rows: OFChatItem[]; hasMore: boolean }> };

function makeChatRow(accountId: string, fanId: number, tsMs: number): OFChatItem {
  return {
    __accountId: accountId,
    withUser: { id: fanId, name: `Fan ${fanId}` },
    hasUnread: false,
    unreadMessagesCount: 0,
    lastMessage: {
      id: fanId,
      text: `seed ${fanId}`,
      createdAt: new Date(tsMs).toISOString(),
      mediaCount: 0,
      fromUser: { id: fanId, name: `Fan ${fanId}` },
    },
  } as OFChatItem;
}

function emitMessage(accountId: string, fanId: number, msgId: number, tsMs: number) {
  handlers.get("api2_chat_message")?.forEach((fn) => fn({
    __account_id: accountId,
    api2_chat_message: {
      id: msgId,
      text: `msg ${msgId}`,
      fromUser: { id: fanId, name: `Fan ${fanId}` },
      createdAt: new Date(tsMs).toISOString(),
    },
  }));
}

describe("useInboxRealtime page-0 per-model row cap guard", () => {
  beforeEach(() => {
    handlers.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("caps prepended SSE rows per model (2 * limit) and sets hasMore", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const chatKey = ["chats", "all", "a1,a2", null, null, null, 25] as const;
    qc.setQueryData(chatKey, {
      pages: [{ rows: [] as OFChatItem[], hasMore: false }],
      pageParams: [0],
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useInboxRealtime(), { wrapper });

    const baseTs = Date.UTC(2026, 11, 28, 12, 0, 0);
    act(() => {
      for (let i = 0; i < 120; i++) {
        emitMessage(i % 2 === 0 ? "a1" : "a2", 500_000 + i, 90_000 + i, baseTs + i * 1000);
      }
    });

    const page0 = qc.getQueryData<ChatsInfinite>(chatKey)!.pages[0];
    expect(page0.rows.filter((r) => r.__accountId === "a1")).toHaveLength(50);
    expect(page0.rows.filter((r) => r.__accountId === "a2")).toHaveLength(50);
    expect(page0.rows).toHaveLength(100);
    expect(page0.hasMore).toBe(true);
    expect(page0.rows[0].withUser.id).toBe(500_119);
  });

  it("never drops other models' loaded chats when one model receives a burst", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const chatKey = ["chats", "all", "a1,a2,a3", null, null, null, 25] as const;
    const seedTs = Date.UTC(2026, 11, 28, 11, 0, 0);
    const initialRows: OFChatItem[] = [];
    for (let i = 0; i < 25; i++) {
      initialRows.push(makeChatRow("a1", 1000 + i, seedTs + i * 1000));
      initialRows.push(makeChatRow("a2", 2000 + i, seedTs + i * 1000));
      initialRows.push(makeChatRow("a3", 3000 + i, seedTs + i * 1000));
    }
    qc.setQueryData(chatKey, {
      pages: [{ rows: initialRows, hasMore: false }],
      pageParams: [0],
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useInboxRealtime(), { wrapper });

    const burstTs = Date.UTC(2026, 11, 28, 12, 0, 0);
    act(() => {
      for (let i = 0; i < 60; i++) {
        emitMessage("a1", 600_000 + i, 95_000 + i, burstTs + i * 1000);
      }
    });

    const page0 = qc.getQueryData<ChatsInfinite>(chatKey)!.pages[0];
    expect(page0.rows.filter((r) => r.__accountId === "a1")).toHaveLength(50);
    const a2Ids = new Set(page0.rows.filter((r) => r.__accountId === "a2").map((r) => r.withUser.id));
    const a3Ids = new Set(page0.rows.filter((r) => r.__accountId === "a3").map((r) => r.withUser.id));
    expect(a2Ids.size).toBe(25);
    expect(a3Ids.size).toBe(25);
    for (let i = 0; i < 25; i++) {
      expect(a2Ids.has(2000 + i)).toBe(true);
      expect(a3Ids.has(3000 + i)).toBe(true);
    }
    expect(page0.rows).toHaveLength(100);
    expect(page0.hasMore).toBe(true);
  });

  it("honors the query key's custom page limit (limit=50 -> cap 100)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const chatKey = ["chats", "model", "a1", null, null, null, 50] as const;
    qc.setQueryData(chatKey, {
      pages: [{ rows: [] as OFChatItem[], hasMore: false }],
      pageParams: [0],
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useInboxRealtime(), { wrapper });

    const baseTs = Date.UTC(2026, 11, 28, 12, 0, 0);
    act(() => {
      for (let i = 0; i < 120; i++) {
        emitMessage("a1", 700_000 + i, 99_000 + i, baseTs + i * 1000);
      }
    });

    const page0 = qc.getQueryData<ChatsInfinite>(chatKey)!.pages[0];
    expect(page0.rows).toHaveLength(100);
    expect(page0.hasMore).toBe(true);
    expect(page0.rows[0].withUser.id).toBe(700_119);
  });

  function mountWithPages(pageRows: OFChatItem[][]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const chatKey = ["chats", "all", "a1,a2", null, null, null, 25] as const;
    qc.setQueryData(chatKey, {
      pages: pageRows.map((rows, i) => ({ rows, hasMore: i < pageRows.length - 1 })),
      pageParams: pageRows.map((_, i) => i * 25),
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    renderHook(() => useInboxRealtime(), { wrapper });
    return () => qc.getQueryData<ChatsInfinite>(chatKey)!.pages;
  }

  it("keeps every loaded chat when SSE promotes rows from deeper loaded pages", () => {
    const seedTs = Date.UTC(2026, 11, 28, 11, 0, 0);
    const pages = [0, 1, 2].map((p) =>
      Array.from({ length: 25 }, (_, i) => makeChatRow("a1", p * 25 + i + 1, seedTs - (p * 25 + i) * 1000)));
    const read = mountWithPages(pages);

    act(() => {
      for (let i = 0; i < 26; i++) emitMessage("a1", 26 + i, 80_000 + i, seedTs + 60_000 + i * 1000);
    });

    const ids = new Set(read().flatMap((p) => p.rows.map((r) => r.withUser.id)));
    expect(read().map((p) => p.rows.length)).toEqual([51, 0, 24]);
    expect(ids.size).toBe(75);
    expect(read()[2].hasMore).toBe(false);
  });

  it("drops the deepest rows of the bursting model only and reopens load-more", () => {
    const seedTs = Date.UTC(2026, 11, 28, 11, 0, 0);
    const pages = [0, 1, 2].map((p) => Array.from({ length: 25 }, (_, i) => [
      makeChatRow("a1", 1000 + p * 25 + i, seedTs - (p * 25 + i) * 1000),
      makeChatRow("a2", 2000 + p * 25 + i, seedTs - (p * 25 + i) * 1000),
    ]).flat());
    const read = mountWithPages(pages);

    act(() => {
      for (let i = 0; i < 30; i++) emitMessage("a1", 600_000 + i, 81_000 + i, seedTs + 60_000 + i * 1000);
    });

    const a1 = read().flatMap((p) => p.rows).filter((r) => r.__accountId === "a1").map((r) => r.withUser.id);
    expect(a1).toHaveLength(100); // (3 pages + 1) * 25
    expect(a1).toContain(1000);
    expect(a1).toContain(1069);
    expect(a1).not.toContain(1070);
    expect(read().flatMap((p) => p.rows).filter((r) => r.__accountId === "a2")).toHaveLength(75);
    expect(read()[2].hasMore).toBe(true);
  });
});
