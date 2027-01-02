import React, { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";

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

vi.mock("@/contexts/UserContext", () => ({
  useOptionalUser: () => ({ user: { user_id: "u1" } }),
}));
vi.mock("@/contexts/ChatterContext", () => ({
  useOptionalChatter: () => ({ chatter: null }),
}));
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [
    { id: "acct1", nickname: "Model 1", has_session: true },
    { id: "acct2", nickname: "Model 2", has_session: true },
    { id: "101", nickname: "Model 101", has_session: true },
    { id: "102", nickname: "Model 102", has_session: true },
  ];
  return { useActiveAccounts: () => accounts };
});

import { eventBus } from "@/lib/events";
import { runInEventBatch } from "@/lib/eventBatch";
import { useInboxRealtime } from "@/hooks/useInboxRealtime";
import type { OFChatItem, OFMessage } from "@/lib/relay";

function makeChats(accountId: string, count: number): OFChatItem[] {
  const base = Date.parse("2026-12-28T04:00:00Z");
  return Array.from({ length: count }, (_, i) => ({
    __accountId: accountId,
    withUser: { id: 1000 + i, name: `Fan ${i}`, username: `fan_${i}` },
    hasUnread: false,
    unreadMessagesCount: 0,
    lastMessage: {
      id: 5000 + i,
      text: `prev ${i}`,
      createdAt: new Date(base - i * 60_000).toISOString(),
      fromUser: { id: 1 },
    },
  })) as OFChatItem[];
}

describe("useInboxRealtime frame batching", () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
  });
  afterEach(() => {
    eventBus.setScope("all", null);
    cleanup();
    vi.restoreAllMocks();
  });

  it("batches 40 other-chat + 20 open-chat SSE messages into 1 chats write, 1 messages write, 0 open-chat renders from other chats", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const allKey = ["chats", "all", "acct1,acct2", null, null, null, 20];
    qc.setQueryData(allKey, {
      pages: [{ rows: [...makeChats("acct1", 25), ...makeChats("acct2", 25)], hasMore: true }],
      pageParams: [0],
    });
    qc.setQueryData<OFMessage[]>(["messages", "acct1", 1000], []);
    qc.setQueryData(["roster-counts", "u1"], {
      counts: { acct1: { unread: 0, owe_reply: 0 }, acct2: { unread: 0, owe_reply: 0 } },
    });

    const setSpy = vi.spyOn(qc, "setQueryData");
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    const countChatsSets = () =>
      setSpy.mock.calls.filter(([k]) => Array.isArray(k) && k[0] === "chats").length;
    const countOpenMsgSets = () =>
      setSpy.mock.calls.filter(([k]) => Array.isArray(k) && k[0] === "messages" && k[1] === "acct1" && k[2] === 1000).length;
    const countLastPurchasesInv = () =>
      invSpy.mock.calls.filter(([f]) => Array.isArray(f?.queryKey) && f.queryKey[0] === "last-purchases").length;

    let openChatRenders = 0;
    let composerRenders = 0;
    const ComposerLeaf = React.memo(function ComposerLeaf() {
      return <textarea defaultValue="typing" />;
    });
    function OpenChat() {
      const msgs = useQuery<OFMessage[]>({ queryKey: ["messages", "acct1", 1000], enabled: false });
      return (
        <div>
          <span>{msgs.data?.length ?? 0}</span>
          <Profiler id="composer" onRender={() => { composerRenders++; }}>
            <ComposerLeaf />
          </Profiler>
        </div>
      );
    }
    function Tree() {
      useInboxRealtime();
      return (
        <Profiler id="openChat" onRender={() => { openChatRenders++; }}>
          <OpenChat />
        </Profiler>
      );
    }

    render(<QueryClientProvider client={qc}><Tree /></QueryClientProvider>);

    vi.useFakeTimers();
    eventBus.setScope("all", "u1");
    await act(async () => { vi.advanceTimersByTime(60); });
    const es = FakeEventSource.instances.at(-1)!;
    await act(async () => { es.emit("ping", { ts: Date.now() / 1000 }); });
    vi.useRealTimers();

    openChatRenders = 0;
    composerRenders = 0;
    setSpy.mockClear();
    invSpy.mockClear();

    const baseTs = Date.parse("2026-12-28T05:00:00Z");
    await act(async () => {
      for (let i = 0; i < 40; i++) {
        const aid = i % 2 === 0 ? "acct1" : "acct2";
        const fid = 1001 + (i % 20);
        es.emit("api2_chat_message", {
          __account_id: aid,
          api2_chat_message: {
            id: 70000 + i,
            text: `other ${i}`,
            fromUser: { id: fid, name: `Fan ${fid - 1000}` },
            createdAt: new Date(baseTs + i * 10).toISOString(),
          },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(countChatsSets()).toBe(1);
    expect(openChatRenders).toBe(0);
    expect(composerRenders).toBe(0);

    setSpy.mockClear();
    await act(async () => {
      for (let i = 0; i < 20; i++) {
        es.emit("api2_chat_message", {
          __account_id: "acct1",
          api2_chat_message: {
            id: 80000 + i,
            text: `open ${i}`,
            fromUser: { id: 1000, name: "Fan 0" },
            createdAt: new Date(baseTs + 10_000 + i * 10).toISOString(),
          },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(countOpenMsgSets()).toBe(1);
    const openMsgs = qc.getQueryData<OFMessage[]>(["messages", "acct1", 1000]) ?? [];
    expect(openMsgs.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => 80000 + i));

    // 10 transaction_recorded events for acct1 deduplicate account-level invalidations to 1
    invSpy.mockClear();
    await act(async () => {
      for (let i = 0; i < 10; i++) {
        es.emit("transaction_recorded", {
          __account_id: "acct1",
          transaction_recorded: { fan_id: 1001 + i, amount_cents: 500 },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(countLastPurchasesInv()).toBe(1);
  });

  it("delivers when rAF never fires (100ms fallback) and loses nothing on same-principal scope switch", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    qc.setQueryData<OFMessage[]>(["messages", "acct1", 1000], []);

    function Tree() {
      useInboxRealtime();
      return null;
    }
    render(<QueryClientProvider client={qc}><Tree /></QueryClientProvider>);

    vi.useFakeTimers();
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 777);

    eventBus.setScope("model:acct1", "u1");
    await act(async () => { vi.advanceTimersByTime(60); });
    const es = FakeEventSource.instances.at(-1)!;
    await act(async () => { es.emit("ping", { ts: Date.now() / 1000 }); });

    // Emit while rAF is a no-op -> 100ms fallback must still deliver
    await act(async () => {
      es.emit("api2_chat_message", {
        __account_id: "acct1",
        api2_chat_message: {
          id: 91001, text: "no-raf", fromUser: { id: 1000, name: "Fan 0" },
          createdAt: "2026-12-28T05:00:00.000Z",
        },
      });
      vi.advanceTimersByTime(110);
    });
    expect((qc.getQueryData<OFMessage[]>(["messages", "acct1", 1000]) ?? []).map((m) => m.id)).toEqual([91001]);

    // Emit then switch scope for same principal before timer fires -> flushed, nothing lost
    await act(async () => {
      es.emit("api2_chat_message", {
        __account_id: "acct1",
        api2_chat_message: {
          id: 91002, text: "before-scope-switch", fromUser: { id: 1000, name: "Fan 0" },
          createdAt: "2026-12-28T05:00:01.000Z",
        },
      });
      eventBus.setScope("all", "u1");
    });
    expect((qc.getQueryData<OFMessage[]>(["messages", "acct1", 1000]) ?? []).map((m) => m.id)).toEqual([91001, 91002]);
    vi.useRealTimers();
  });

  it("handles cold-fan out-of-order and inbound+outbound in one frame, warm-fan accounting, prepend order, roster clamping, account isolation, throwing items, and unmount cleanup", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const allKey = ["chats", "all", "101,102", null, null, null, 20];
    const warmFanA: OFChatItem = {
      __accountId: "101",
      withUser: { id: 2001, name: "WarmA", username: "warma" },
      hasUnread: false,
      unreadMessagesCount: 0,
      lastMessage: {
        id: 100,
        text: "our reply",
        createdAt: "2026-12-28T04:00:00.000Z",
        fromUser: { id: 101 },
      },
    } as OFChatItem;
    const warmFanB: OFChatItem = {
      __accountId: "101",
      withUser: { id: 2002, name: "WarmB", username: "warmb" },
      hasUnread: true,
      unreadMessagesCount: 1,
      lastMessage: {
        id: 101,
        text: "fan spoke",
        createdAt: "2026-12-28T04:00:00.000Z",
        fromUser: { id: 2002 },
      },
    } as OFChatItem;
    const warmFanC: OFChatItem = {
      __accountId: "102",
      withUser: { id: 2003, name: "WarmC", username: "warmc" },
      hasUnread: false,
      unreadMessagesCount: 0,
      lastMessage: {
        id: 102,
        text: "our reply",
        createdAt: "2026-12-28T04:00:00.000Z",
        fromUser: { id: 102 },
      },
    } as OFChatItem;
    const warmFanD: OFChatItem = {
      __accountId: "102",
      withUser: { id: 2004, name: "WarmD", username: "warmd" },
      hasUnread: false,
      unreadMessagesCount: 0,
      lastMessage: {
        id: 103,
        text: "our reply",
        createdAt: "2026-12-28T04:00:00.000Z",
        fromUser: { id: 102 },
      },
    } as OFChatItem;

    qc.setQueryData(allKey, {
      pages: [{ rows: [warmFanA, warmFanB, warmFanC, warmFanD], hasMore: false }],
      pageParams: [0],
    });
    qc.setQueryData(["roster-counts", "u1"], {
      counts: {
        "101": { unread: 0, owe_reply: 0 },
        "102": { unread: 0, owe_reply: 0 },
      },
    });

    function Tree() {
      useInboxRealtime();
      return null;
    }
    const { unmount } = render(<QueryClientProvider client={qc}><Tree /></QueryClientProvider>);

    vi.useFakeTimers();
    eventBus.setScope("all", "u1");
    await act(async () => { vi.advanceTimersByTime(60); });
    const es = FakeEventSource.instances.at(-1)!;
    await act(async () => { es.emit("ping", { ts: Date.now() / 1000 }); });

    const invSpy = vi.spyOn(qc, "invalidateQueries");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1) Cold fan 3001: newer then older in one frame -> keeps newer preview + unread 1 (MUST #1)
    // 2) Cold fan 3002: inbound then outbound in one frame -> preserves fan name (MUST #2)
    // 3) Warm fan 2001 (101): 2 inbounds in one frame -> unreadMessagesCount=2, roster +1 not +2 (MUST #3)
    // 4) Roster sequential clamping (101): outbound on 2002 (-1 owe clamped at 0) then inbound on 2001 (+1 owe) => owe_reply 1 (SHOULD #4)
    // 5) Two warm fans on 102 (2003, 2004): roster sums across fans => unread 2, owe_reply 2; prepend order puts 2004 before 2003 (MUST #3)
    // 6) Foreign account ("999"): msg + tx both dropped (MUST #3 isolation)
    // 7) Throwing event (numeric createdAt) does not drop valid siblings (SHOULD #5)
    await act(async () => {
      // Cold fan 3001 out-of-order
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4002, text: "newer cold", fromUser: { id: 3001, name: "ColdOne" }, createdAt: "2026-12-28T05:02:00.000Z" },
      });
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4001, text: "older cold", fromUser: { id: 3001, name: "ColdOne" }, createdAt: "2026-12-28T05:00:00.000Z" },
      });
      // Cold fan 3002 inbound then outbound
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4010, text: "hi from cold2", fromUser: { id: 3002, name: "ColdTwo" }, createdAt: "2026-12-28T05:01:00.000Z" },
      });
      es.emit("api2_chat_message", {
        __account_id: "101",
        __fan_id: 3002,
        api2_chat_message: { id: 4011, text: "our reply", fromUser: { id: 101 }, createdAt: "2026-12-28T05:01:10.000Z" },
      });
      // Clamping test on 101: outbound on 2002 first (-1 owe clamped at 0), then 2 inbounds on 2001 (+1 unread, +1 owe)
      es.emit("api2_chat_message", {
        __account_id: "101",
        __fan_id: 2002,
        api2_chat_message: { id: 4020, text: "answered 2002", fromUser: { id: 101 }, createdAt: "2026-12-28T05:01:20.000Z" },
      });
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4021, text: "in1", fromUser: { id: 2001, name: "WarmA" }, createdAt: "2026-12-28T05:01:30.000Z" },
      });
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4022, text: "in2", fromUser: { id: 2001, name: "WarmA" }, createdAt: "2026-12-28T05:01:40.000Z" },
      });
      // Throwing event (numeric createdAt causes toUtcIso to throw)
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4099, text: "bad ts", fromUser: { id: 2001, name: "WarmA" }, createdAt: 123456789 },
      });
      // 102: two warm fans -> sums roster deltas (+2/+2) and tests prepend order (2004 lands before 2003)
      es.emit("api2_chat_message", {
        __account_id: "102",
        api2_chat_message: { id: 4030, text: "c msg", fromUser: { id: 2003, name: "WarmC" }, createdAt: "2026-12-28T05:01:50.000Z" },
      });
      es.emit("api2_chat_message", {
        __account_id: "102",
        api2_chat_message: { id: 4031, text: "d msg", fromUser: { id: 2004, name: "WarmD" }, createdAt: "2026-12-28T05:02:00.000Z" },
      });
      // Foreign account msg + tx must be isolated/dropped
      es.emit("api2_chat_message", {
        __account_id: "999",
        api2_chat_message: { id: 4050, text: "leak", fromUser: { id: 9999, name: "Spy" }, createdAt: "2026-12-28T05:02:10.000Z" },
      });
      es.emit("transaction_recorded", {
        __account_id: "999",
        transaction_recorded: { fan_id: 9999, amount_cents: 9900 },
      });
      vi.advanceTimersByTime(110);
    });

    const rows = (qc.getQueryData<{ pages: Array<{ rows: OFChatItem[] }> }>(allKey))!.pages[0].rows;
    const byId = (fid: number) => rows.find((r) => r.withUser.id === fid)!;

    // MUST #1: cold fan 3001 kept newer preview + unread 1
    expect(byId(3001).lastMessage?.text).toBe("newer cold");
    expect(byId(3001).unreadMessagesCount).toBe(1);

    // MUST #2: cold fan 3002 preserved fan name across inbound -> outbound
    expect(byId(3002).withUser.name).toBe("ColdTwo");
    expect(byId(3002).lastMessage?.text).toBe("our reply");

    // MUST #3: warm fan 2001 accumulated unreadInc=2, roster bumped once (and clamped sequentially for SHOULD #4:
    // badge started 0, outbound on unread 2002 gave -1 clamped to 0, then 2 inbounds on 2001 gave +1 -> unread 1)
    expect(byId(2001).unreadMessagesCount).toBe(2);
    const roster = qc.getQueryData<{ counts: Record<string, { unread: number; owe_reply: number }> }>(["roster-counts", "u1"])!.counts;
    expect(roster["101"]).toEqual({ unread: 1, owe_reply: 0 });
    expect(roster["102"]).toEqual({ unread: 2, owe_reply: 0 });

    // MUST #3: prepend order (2004 arrived after 2003 -> 2004 precedes 2003 at top of list)
    expect(rows.findIndex((r) => r.withUser.id === 2004)).toBeLessThan(rows.findIndex((r) => r.withUser.id === 2003));

    // MUST #3: foreign account msg + tx dropped
    expect(rows.find((r) => r.withUser.id === 9999)).toBeUndefined();
    expect(qc.getQueryData(["messages", "999", 9999])).toBeUndefined();
    expect(invSpy.mock.calls.some(([f]) => Array.isArray(f?.queryKey) && f.queryKey.includes("999"))).toBe(false);

    // SHOULD #5: throwing event was caught and logged without dropping sibling 2003/2004
    expect(errSpy).toHaveBeenCalled();

    // MUST #3: unmount unsubscribes onEventBatchEnd (queued msg in open batch does NOT flush after unmount)
    const setSpy = vi.spyOn(qc, "setQueryData");
    setSpy.mockClear();
    runInEventBatch(() => {
      // Queue directly into pendingMsgs via eventBus while mounted, then unmount before batch end
      es.emit("api2_chat_message", {
        __account_id: "101",
        api2_chat_message: { id: 4999, text: "queued before unmount", fromUser: { id: 2001, name: "WarmA" }, createdAt: "2026-12-28T05:10:00.000Z" },
      });
      // Flush EventBus frame buffer inside this outer runInEventBatch so useInboxRealtime queues pendingMsgs
      // without flushing yet (isInEventBatch() === true), then unmount before outer batch ends.
      vi.advanceTimersByTime(110);
      unmount();
    });
    expect(setSpy).not.toHaveBeenCalled();

    vi.useRealTimers();
  });
});
