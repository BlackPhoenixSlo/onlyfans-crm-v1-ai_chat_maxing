import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = FakeEventSource.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<(ev: Event) => void>>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (ev: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  emit(type: string, data: unknown) {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    const ev = new MessageEvent(type, { data: raw });
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

vi.stubGlobal("EventSource", FakeEventSource);

vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: { kind: "all" }, accountId: null }),
}));
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [
    { id: "acct1", nickname: "Model 1", has_session: true },
    { id: "acct2", nickname: "Model 2", has_session: true },
  ];
  return { useActiveAccounts: () => accounts };
});

import { eventBus } from "@/lib/events";
import { NotificationToaster } from "@/components/NotificationToaster";
import { readNotifHistory } from "@/lib/notifSettings";

describe("NotificationToaster SSE frame coalescing", () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("coalesces 20 toasts + 20 purchase_notified in a burst into <=2 notif-list invalidations and 1 localStorage write", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    const lsSpy = vi.spyOn(Storage.prototype, "setItem");

    render(
      <QueryClientProvider client={qc}>
        <NotificationToaster />
      </QueryClientProvider>,
    );

    vi.useFakeTimers();
    eventBus.setScope("all", "u1");
    await act(async () => { vi.advanceTimersByTime(60); });
    const es = FakeEventSource.instances.at(-1)!;
    await act(async () => { es.emit("ping", { ts: Date.now() / 1000 }); });
    vi.useRealTimers();

    const baseTs = Date.parse("2026-12-28T05:00:00Z");

    // 20 toasts across 2 accounts in one frame burst
    invSpy.mockClear();
    lsSpy.mockClear();
    await act(async () => {
      for (let i = 0; i < 20; i++) {
        const aid = i % 2 === 0 ? "acct1" : "acct2";
        es.emit("toasts", {
          __account_id: aid,
          toasts: [{
            id: `tb_${i}`,
            type: "favorited",
            text: `Fan liked ${i}`,
            fromUser: { id: 1005 + i, name: `Fan ${i}` },
            createdAt: new Date(baseTs + i * 10).toISOString(),
          }],
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    const toastNotifInv = invSpy.mock.calls.filter(
      ([f]) => Array.isArray(f?.queryKey) && f.queryKey[0] === "notif-list",
    ).length;
    expect(toastNotifInv).toBe(2);
    expect(lsSpy).toHaveBeenCalledTimes(1);
    expect((readNotifHistory()["acct1"]?.length ?? 0) + (readNotifHistory()["acct2"]?.length ?? 0)).toBe(20);

    // 20 purchase_notified across 2 accounts in one frame burst -> <=2 notif-list invalidations, 1 localStorage write
    invSpy.mockClear();
    lsSpy.mockClear();
    await act(async () => {
      for (let i = 0; i < 20; i++) {
        const aid = i % 2 === 0 ? "acct1" : "acct2";
        es.emit("purchase_notified", {
          __account_id: aid,
          purchase_notified: {
            notif_id: `pnb_${i}`,
            fan_id: 2000 + i,
            amount_cents: 1500,
            name: `Buyer ${i}`,
            created_at: new Date(baseTs + 10_000 + i * 10).toISOString(),
          },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    const purchaseNotifInv = invSpy.mock.calls.filter(
      ([f]) => Array.isArray(f?.queryKey) && f.queryKey[0] === "notif-list",
    ).length;
    expect(purchaseNotifInv).toBe(2);
    expect(lsSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Buyer 19");

    // SHOULD #3: pendingNotifListAccounts is cleared after flush — a subsequent
    // frame for acct1 only invalidates acct1 (1 invalidation, not 2).
    invSpy.mockClear();
    await act(async () => {
      es.emit("purchase_notified", {
        __account_id: "acct1",
        purchase_notified: {
          notif_id: "pnb_after",
          fan_id: 2999,
          amount_cents: 500,
          name: "Buyer After",
          created_at: new Date(baseTs + 20_000).toISOString(),
        },
      });
      await new Promise((r) => setTimeout(r, 30));
    });
    const afterNotifInv = invSpy.mock.calls.filter(
      ([f]) => Array.isArray(f?.queryKey) && f.queryKey[0] === "notif-list",
    ).length;
    expect(afterNotifInv).toBe(1);
  });

  it("keeps another tab's write, respects identity wipe, delivers when rAF never fires, and loses nothing on same-principal scope switch", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    render(
      <QueryClientProvider client={qc}>
        <NotificationToaster />
      </QueryClientProvider>,
    );

    vi.useFakeTimers();
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 888);

    eventBus.setScope("model:acct1", "u1");
    await act(async () => { vi.advanceTimersByTime(60); });
    const es = FakeEventSource.instances.at(-1)!;
    await act(async () => { es.emit("ping", { ts: Date.now() / 1000 }); });

    const nowIso = new Date().toISOString();
    // 1) rAF never fires -> 100ms fallback flushes synchronously via runWithCoalescedNotifHistory
    await act(async () => {
      es.emit("api2_chat_message", {
        __account_id: "acct1",
        api2_chat_message: { id: 6001, text: "A1", fromUser: { id: 100, name: "Fan" }, createdAt: nowIso },
      });
      vi.advanceTimersByTime(110);
    });
    expect(readNotifHistory()["acct1"]?.map((e) => e.id)).toContain("m6001");

    // 2) Another tab writes B1 -> next batch preserves both A1 and B1
    const key = "chatterly:notif-history:v1";
    const disk = JSON.parse(localStorage.getItem(key)!) as Record<string, Array<Record<string, unknown>>>;
    disk["acct1"] = [{ id: "m_other_tab", accountId: "acct1", type: "message", typeKey: "message", user: { id: 101 }, text: "B1", createdAt: nowIso }, ...disk["acct1"]];
    localStorage.setItem(key, JSON.stringify(disk));

    // 3) Same-principal scope switch flushes buffered event without losing it
    await act(async () => {
      es.emit("api2_chat_message", {
        __account_id: "acct1",
        api2_chat_message: { id: 6002, text: "A2", fromUser: { id: 100, name: "Fan" }, createdAt: nowIso },
      });
      eventBus.setScope("all", "u1");
    });
    const ids = (readNotifHistory()["acct1"] ?? []).map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(["m6001", "m_other_tab", "m6002"]));

    // 4) Identity wipe stays wiped (nothing pending between tasks)
    localStorage.clear();
    vi.advanceTimersByTime(200);
    expect(localStorage.getItem(key)).toBeNull();
    expect(readNotifHistory()).toEqual({});
    vi.useRealTimers();
  });
});
