import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../..");
const INFLOWW_DIR = path.join(REPO_ROOT, "ui-redesign/infloww-exact");

const HTML_RAW = fs.readFileSync(path.join(INFLOWW_DIR, "messages.html"), "utf8");
const FASTT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/fastt.js"), "utf8");
const VAULT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/vault-media.js"), "utf8");
const MESSAGES_JS = fs.readFileSync(path.join(INFLOWW_DIR, "messages.js"), "utf8");

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  listeners: Record<string, Array<(ev: MessageEvent) => void>> = {};
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  close() {}
  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as MessageEvent;
    for (const fn of this.listeners[type] || []) fn(ev);
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(ms = 30) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred: () => boolean, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await flush(15);
  }
}

function mountMessagesPage(fetchHandler: FetchHandler) {
  FakeEventSource.instances = [];
  localStorage.clear();
  localStorage.setItem("of_account_id", "100001");
  localStorage.setItem("fastt_msg_inbox", JSON.stringify("all"));

  const bodyMatch = HTML_RAW.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  const bodyInner = (bodyMatch ? bodyMatch[1] : "").replace(/<script[\s\S]*?<\/script>/gi, "");
  document.documentElement.className = "";
  document.body.innerHTML = bodyInner;

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input.toString();
    return Promise.resolve(fetchHandler(u, init));
  }));

  delete (window as unknown as Record<string, unknown>).Fastt;
  delete (window as unknown as Record<string, unknown>).FasttVault;
  window.eval(FASTT_JS);
  window.eval(VAULT_JS);
  window.eval(MESSAGES_JS);
}

function baseRouter(extra: FetchHandler): FetchHandler {
  return (url, init) => {
    if (url.startsWith("/admin/accounts")) {
      return jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] });
    }
    if (url.startsWith("/admin/session/status")) return jsonResp({ loaded: true });
    if (url.startsWith("/admin/messages/100001/5001/attribution")) return jsonResp({ by_msg_id: {} });
    return extra(url, init);
  };
}

/** The relay's frame (service/purchase_notifications.py _broadcast_purchase). */
function sale(fanId: number, messageId = 103) {
  return {
    __account_id: "100001",
    purchase_notified: { notif_id: "n1", fan_id: fanId, message_id: messageId, amount_cents: 500, created_at: null, name: null },
  };
}

function midsInDom(): string[] {
  return Array.from(document.querySelectorAll("#threadBody [data-mid]"))
    .map((el) => el.getAttribute("data-mid") || "");
}

describe("infloww messages.js SSE dedupe, seed-race merge, and loadThread regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not duplicate a bubble when SSE delivers a message already present from history GET", async () => {
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{
            __accountId: "100001",
            withUser: { id: 5001, name: "Fan 1", username: "fan1" },
            lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:00:00Z" },
            unreadMessagesCount: 0,
            hasUnread: false,
          }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        return jsonResp({
          list: [{ id: 101, text: "hi", createdAt: "2026-12-27T10:00:00Z", fromUser: { id: 5001, name: "Fan 1" }, media: [], price: 0 }],
          hasMore: false,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("101"));
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: {
        id: 101,
        text: "hi",
        createdAt: "2026-12-27T10:00:00Z",
        fromUser: { id: 5001, name: "Fan 1" },
        toUser: { id: 100001 },
        media: [],
        price: 0,
      },
    });
    expect(midsInDom()).toEqual(["101"]);
  });

  it("merges OF history when an SSE message arrives during seedThread before loadThread resolves", async () => {
    let resolveOfThread!: (r: Response) => void;
    const ofThreadPromise = new Promise<Response>((r) => { resolveOfThread = r; });
    let ofCalls = 0;

    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [
            { __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false },
            { __accountId: "100001", withUser: { id: 5002, name: "Fan 2", username: "fan2" }, lastMessage: { id: 201, text: "other", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 0, hasUnread: false },
          ],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) {
        return jsonResp({
          messages: [
            { message_id: 103, direction: "in", body: "m3", created_at: "2026-12-27T10:03:00Z", price_cents: 0 },
            { message_id: 102, direction: "out", body: "m2", created_at: "2026-12-27T10:02:00Z", price_cents: 0 },
            { message_id: 101, direction: "in", body: "m1", created_at: "2026-12-27T10:01:00Z", price_cents: 0 },
          ],
        });
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        if (ofCalls === 1) return ofThreadPromise;
        return jsonResp({
          list: [
            { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            { id: 102, text: "m2", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
            { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
          ],
          hasMore: true,
        });
      }
      if (url.startsWith("/api/of/v2/chats/5002/messages")) {
        return jsonResp({ list: [{ id: 201, text: "other", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 5002 }, media: [], price: 0 }], hasMore: false });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().length === 3);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });

    resolveOfThread(jsonResp({
      list: [
        { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
        { id: 102, text: "m2", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
        { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
      ],
      hasMore: true,
    }));
    await flush(40);

    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(30);
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();

    expect(midsInDom()).toEqual(["101", "102", "103", "104"]);
    expect(document.getElementById("loadOlder")).not.toBeNull();
  });

  it("does not duplicate a seeded DOM bubble or poison THREAD_CACHE when SSE arrives while still seeded", async () => {
    const neverOf = new Promise<Response>(() => {});
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [
            { __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false },
            { __accountId: "100001", withUser: { id: 5002, name: "Fan 2", username: "fan2" }, lastMessage: { id: 201, text: "other", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 0, hasUnread: false },
          ],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) {
        return jsonResp({
          messages: [
            { message_id: 103, direction: "in", body: "m3", created_at: "2026-12-27T10:03:00Z", price_cents: 0 },
            { message_id: 102, direction: "out", body: "m2", created_at: "2026-12-27T10:02:00Z", price_cents: 0 },
          ],
        });
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) return neverOf;
      if (url.startsWith("/api/of/v2/chats/5002/messages")) {
        return jsonResp({ list: [{ id: 201, text: "other", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 5002 }, media: [], price: 0 }], hasMore: false });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().length === 2);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];

    // 1) dupDom guard: SSE delivers id=103 which seedThread already painted into DOM
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    expect(midsInDom()).toEqual(["102", "103"]);

    // 2) !wasSeed guard: SSE delivers id=104 before OF resolves; switching away & back must NOT paint a 1-bubble cache
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(25);
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();
    // Immediately after click (before seedThread resolves), THREAD_CACHE must be empty (shows Loading..., not ["103","104"] or ["104"])
    expect(document.querySelector("#threadBody .msg-meta")?.textContent).toContain("Loading");
  });

  it("regression 1: unsent message does not come back when an in-flight refresh merges with live SSE", async () => {
    let resolveRefresh!: (r: Response) => void;
    const refreshP = new Promise<Response>((r) => { resolveRefresh = r; });
    let ofCalls = 0;

    mountMessagesPage(baseRouter((url, init) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/messages/102") && init?.method === "DELETE") return jsonResp({ ok: true });
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        if (ofCalls === 1) {
          return jsonResp({
            list: [
              { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
              { id: 102, text: "m2", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
              { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            ],
            hasMore: false,
          });
        }
        return refreshP;
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().length === 3);

    // Trigger an in-flight refresh via purchase_notified SSE
    let resolveStale!: (r: Response) => void;
    let staleStarted = false;
    const staleP = new Promise<Response>((r) => { resolveStale = r; });
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("/api/of/v2/chats/5001/messages")) { staleStarted = true; return staleP; }
      return origFetch(input, init);
    }));

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("purchase_notified", sale(5001));
    await waitFor(() => staleStarted);

    // Unsend 102 while the refresh is in flight, and receive 104 live
    (document.querySelector('#threadBody [data-mid="102"] [data-act="unsend"]') as HTMLElement).click();
    await waitFor(() => !midsInDom().includes("102"));
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });

    // Stale refresh resolves with 101, 102, 103
    resolveStale(jsonResp({
      list: [
        { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
        { id: 102, text: "m2", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
        { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
      ],
      hasMore: false,
    }));
    await flush(40);

    expect(midsInDom()).toEqual(["101", "103", "104"]);
  });

  it("regression 2: loaded older pages stay in threadMsgs and Reply works after an ahead refresh", async () => {
    let ofCalls = 0;
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.includes("/messages") && url.includes("before_id=")) {
        return jsonResp({
          list: [
            { id: 99, text: "older99", createdAt: "2026-12-27T09:59:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            { id: 98, text: "older98", createdAt: "2026-12-27T09:58:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
          ],
          hasMore: false,
        });
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        return jsonResp({
          list: [
            { id: 103, text: "ppv3", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 100001 }, media: [], price: 15, isOpened: ofCalls > 1 },
            { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
          ],
          hasMore: true,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.getElementById("loadOlder"));

    // Load older page (98, 99) with hasMore: false
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => midsInDom().includes("98"));
    expect(midsInDom()).toEqual(["98", "99", "101", "103"]);

    // Live 104 arrives, then purchase_notified triggers refresh returning [101, 103] with hasMore: true
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    const prevCalls = ofCalls;
    es.emit("purchase_notified", sale(5001));
    await waitFor(() => ofCalls > prevCalls);
    await flush(30);

    expect(midsInDom()).toEqual(["98", "99", "101", "103", "104"]);
    // Clicking Reply on older bubble 98 must still resolve in threadMsgs
    (document.querySelector('#threadBody [data-mid="98"] [data-act="reply"]') as HTMLElement).click();
    expect(document.getElementById("replyStrip")?.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("replyStripTxt")?.textContent).toContain("older98");
    // threadHasOlder stayed false (since older page reached beginning)
    expect(document.getElementById("loadOlder")).toBeNull();
  });

  it("regression 3: drops reconciled mass-send placeholder and updates PPV paid state on refresh", async () => {
    let ofCalls = 0;
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "ppv", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        if (ofCalls === 1) {
          return jsonResp({
            list: [
              { id: 103, text: "unlock me", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 100001 }, media: [], price: 15, isOpened: false },
              { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            ],
            hasMore: false,
          });
        }
        // Second fetch (after purchase_notified): 103 is now paid, and real blast 104 landed
        return jsonResp({
          list: [
            { id: 104, text: "hey babe", createdAt: "2026-12-27T10:03:25Z", fromUser: { id: 100001 }, media: [], price: 0 },
            { id: 103, text: "unlock me", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 100001 }, media: [], price: 15, isOpened: true },
            { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
          ],
          hasMore: false,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    expect(document.querySelector('#threadBody [data-mid="103"] .paid-tag')?.textContent).toContain("not paid");

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    // Mass-send placeholder arrives via SSE with id >= 5e15
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: {
        id: 5000000000000001,
        text: "hey babe",
        createdAt: "2026-12-27T10:03:30Z",
        fromUser: { id: 100001 },
        toUser: { id: 5001 },
        media: [],
        price: 0,
      },
    });
    expect(midsInDom()).toEqual(["101", "103", "5000000000000001"]);

    // Trigger refresh (real blast 104 + PPV 103 now paid)
    es.emit("purchase_notified", sale(5001));
    await waitFor(() => ofCalls >= 2);
    await flush(40);

    // Placeholder must be dropped (not doubled alongside 104) AND 103 must show "paid"
    expect(midsInDom()).toEqual(["101", "103", "104"]);
    const tag = document.querySelector('#threadBody [data-mid="103"] .paid-tag')?.textContent || "";
    expect(tag).toContain("paid");
    expect(tag).not.toContain("not paid");
  });

  it("round 2 #1: unsend removes bubble via fresh DOM lookup even when refresh repaints during DELETE", async () => {
    let resolveDel!: (r: Response) => void;
    const delP = new Promise<Response>((r) => { resolveDel = r; });
    let ofCalls = 0;

    mountMessagesPage(baseRouter((url, init) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "m3", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/messages/102") && init?.method === "DELETE") return delP;
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        return jsonResp({
          list: [
            { id: 103, text: "ppv", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 100001 }, media: [], price: 10, isOpened: ofCalls > 1 },
            { id: 102, text: "m2", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
            { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
          ],
          hasMore: false,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().length === 3);
    // Click unsend on 102 (DELETE is pending)
    (document.querySelector('#threadBody [data-mid="102"] [data-act="unsend"]') as HTMLElement).click();
    await flush(15);

    // While DELETE is in flight, purchase_notified triggers a refresh that repaints #threadBody (detaching old bubble 102)
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("purchase_notified", sale(5001));
    await waitFor(() => ofCalls >= 2);
    await flush(25);

    // Now DELETE resolves — the newly-repainted [data-mid="102"] must be removed
    resolveDel(jsonResp({ ok: true }));
    await flush(30);

    expect(midsInDom()).toEqual(["101", "103"]);
  });

  it("round 2 #2: ahead refresh repaint preserves scrollTop when user is scrolled up >80px", async () => {
    let ofCalls = 0;
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "ppv", createdAt: "2026-12-27T10:03:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        return jsonResp({
          list: [
            { id: 103, text: "ppv", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 100001 }, media: [], price: 15, isOpened: ofCalls > 1 },
            { id: 101, text: "m1", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
          ],
          hasMore: false,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    const tb = document.getElementById("threadBody") as HTMLElement;
    Object.defineProperty(tb, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(tb, "clientHeight", { configurable: true, value: 100 });

    // Live 104 arrives so view is ahead, then user scrolls up to scrollTop=10
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: { id: 104, text: "live4", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001, name: "Fan 1" }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    tb.scrollTop = 10;

    // Purchase refresh flips 103 to paid → repaints merged thread, must keep scrollTop=10
    es.emit("purchase_notified", sale(5001));
    await waitFor(() => ofCalls >= 2);
    await flush(30);

    expect(tb.scrollTop).toBe(10);
  });

  it("keeps mass-send placeholder when server message is inbound, different text, or >60s earlier", async () => {
    let ofCalls = 0;
    mountMessagesPage(baseRouter((url) => {
      if (url.startsWith("/admin/chats/recent")) {
        return jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 103, text: "hey babe", createdAt: "2026-12-27T10:03:25Z" }, unreadMessagesCount: 0, hasUnread: false }],
        });
      }
      if (url.startsWith("/admin/messages/100001/5001")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        ofCalls++;
        return jsonResp({
          list: [
            // Same text but INBOUND (from fan 5001)
            { id: 103, text: "hey babe", createdAt: "2026-12-27T10:03:25Z", fromUser: { id: 5001 }, media: [], price: 0 },
            // Outbound & within 60s but DIFFERENT text
            { id: 102, text: "different text", createdAt: "2026-12-27T10:03:25Z", fromUser: { id: 100001 }, media: [], price: 0 },
            // Outbound & same text but >60s earlier (90s before placeholder)
            { id: 101, text: "hey babe", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
          ],
          hasMore: false,
        });
      }
      return jsonResp({});
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5001,
      api2_chat_message: {
        id: 5000000000000002,
        text: "hey babe",
        createdAt: "2026-12-27T10:03:30Z",
        fromUser: { id: 100001 },
        toUser: { id: 5001 },
        media: [],
        price: 0,
      },
    });

    es.emit("purchase_notified", sale(5001));
    await waitFor(() => ofCalls >= 2);
    await flush(30);

    // None of 101/102/103 satisfy all 3 conditions, so placeholder must stay
    expect(midsInDom()).toEqual(["101", "102", "103", "5000000000000002"]);
  });

  const FAN = 5001;
  type Row = { id: number; text: string; createdAt: string; fromUser: { id: number }; media: never[]; price: number; isOpened?: boolean };
  const row = (id: number, from = FAN, over: Partial<Row> = {}): Row => ({
    id, text: `m${id}`, createdAt: new Date(Date.UTC(2026, 11, 27, 10, 0, id % 1000)).toISOString(),
    fromUser: { id: from }, media: [], price: 0, ...over,
  });
  const chat = (fanId: number, last: Row, aid = "100001") => ({
    __accountId: aid, withUser: { id: fanId, name: `Fan ${fanId}`, username: `fan${fanId}` },
    lastMessage: last, unreadMessagesCount: 0, hasUnread: false,
  });
  const live = (m: Row, fanId = FAN) => ({ __account_id: "100001", __fan_id: fanId, api2_chat_message: m });
  const lastEs = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];
  const openFan = (fanId: number, aid = "100001") =>
    (document.querySelector(`#rows .conv[data-fan="${fanId}"][data-acct="${aid}"]`) as HTMLElement).click();
  const threadRouter = (thread: FetchHandler, chats = [chat(FAN, row(103)), chat(5002, row(201, 5002))]) =>
    baseRouter((url, init) => {
      if (url.startsWith("/admin/chats/recent")) return jsonResp({ list: chats });
      if (url.startsWith("/admin/messages/")) return jsonResp({ messages: [] });
      if (url.startsWith("/api/of/v2/chats/5002/messages")) return jsonResp({ list: [row(201, 5002)], hasMore: false });
      if (url.startsWith("/api/of/v2/chats/5001/messages") || url.startsWith("/api/of/v2/messages/")) return thread(url, init);
      return jsonResp({});
    });

  it("runs one refresh round for a burst of 20 replayed sale frames", async () => {
    const calls: string[] = [];
    const router = threadRouter(() => jsonResp({ list: [row(103)], hasMore: false }));
    mountMessagesPage((url, init) => { calls.push(url); return router(url, init); });
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    await flush(100);

    const threadGets = () => calls.filter((u) => u.startsWith("/api/of/v2/chats/5001/messages")).length;
    calls.length = 0;
    lastEs().emit("purchase_notified", sale(FAN));
    await waitFor(() => threadGets() > 0);
    await flush(100);
    const oneRound = calls.length;

    calls.length = 0;
    // The open fan's sale is not the last frame of the burst.
    for (let i = 0; i < 20; i++) {
      lastEs().emit("purchase_notified", sale(i < 19 ? FAN : 5002));
    }
    await waitFor(() => threadGets() > 0);
    await flush(600);
    expect(threadGets()).toBe(1);
    expect(calls.length).toBe(oneRound);
  });

  it("keeps one bubble and one cache row when a refresh already holds the message whose send is acked", async () => {
    let ackSend!: (r: Response) => void;
    let posted = false;
    let holdGet = false;
    mountMessagesPage(threadRouter((_url, init) => {
      if (init?.method === "POST") {
        posted = true;
        return new Promise<Response>((r) => { ackSend = r; });
      }
      if (holdGet) return new Promise<Response>(() => {});
      return jsonResp({ list: posted ? [row(104, 100001), row(103)] : [row(103)], hasMore: false });
    }));
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));

    (document.getElementById("composerInput") as HTMLInputElement).value = "m104";
    (document.getElementById("sendBtn") as HTMLElement).click();
    await waitFor(() => posted);
    openFan(5002);
    await waitFor(() => midsInDom().includes("201"));
    openFan(FAN);
    await waitFor(() => midsInDom().includes("104"));

    ackSend(jsonResp(row(104, 100001)));
    await flush(40);
    expect(midsInDom()).toEqual(["103", "104"]);

    holdGet = true;
    openFan(5002);
    await waitFor(() => midsInDom().includes("201"));
    openFan(FAN);
    expect(midsInDom()).toEqual(["103", "104"]);
  });

  async function aheadRefresh(scrollTop: number, isOpenedAfter = true) {
    let gets = 0;
    // The refreshed page also holds 102, which the first page did not: a row added above the reader.
    mountMessagesPage(threadRouter(() => {
      gets++;
      return jsonResp({
        list: gets === 1 ? [row(103), row(101)] : [row(103, FAN, { price: 5, isOpened: isOpenedAfter }), row(102), row(101)],
        hasMore: false,
      });
    }));
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    const tb = document.getElementById("threadBody") as HTMLElement;
    const ROW = 100;
    const rows = () => Array.from(tb.querySelectorAll("[data-mid]"));
    Object.defineProperty(tb, "clientHeight", { configurable: true, value: 60 });
    Object.defineProperty(tb, "scrollHeight", { configurable: true, get: () => rows().length * ROW });
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === tb) return rect(50, 60);
      const i = rows().indexOf(this);
      return i < 0 ? rect(0, 0) : rect(50 + i * ROW - tb.scrollTop, ROW);
    });
    lastEs().emit("api2_chat_message", live(row(104)));
    const topOf = (mid: number) => tb.querySelector(`[data-mid="${mid}"]`)!.getBoundingClientRect().top;
    tb.scrollTop = scrollTop;
    const before = topOf(103);
    lastEs().emit("purchase_notified", sale(FAN));
    await waitFor(() => midsInDom().includes("102"));
    expect(midsInDom()).toEqual(["101", "102", "103", "104"]);
    return { tb, before, after: topOf(103) };
  }

  it("keeps the row being read in place when an ahead refresh adds a row above it", async () => {
    const { before, after } = await aheadRefresh(110);
    expect(after).toBe(before);
  });

  it("stays at the bottom after an ahead refresh when the reader was near the bottom", async () => {
    const { tb } = await aheadRefresh(170);
    expect(tb.scrollTop).toBe(tb.scrollHeight);
  });

  async function saleRefreshWithOlder(scrollTop: number) {
    let gets = 0;
    mountMessagesPage(threadRouter((url) => {
      if (url.includes("before_id=")) return jsonResp({ list: [row(99), row(98)], hasMore: false });
      gets++;
      return jsonResp({ list: [row(103, 100001, { price: 15, isOpened: gets > 1 }), row(101)], hasMore: true });
    }));
    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.getElementById("loadOlder"));
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => midsInDom().includes("98"));
    const tb = document.getElementById("threadBody") as HTMLElement;
    Object.defineProperty(tb, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(tb, "scrollHeight", { configurable: true, value: 1000 });
    tb.scrollTop = scrollTop;
    const before = gets;
    lastEs().emit("purchase_notified", sale(FAN));
    await waitFor(() => gets > before);
    await flush(30);
    expect(gets).toBe(before + 1);
    return tb;
  }

  it("keeps older bubbles and the reading position on a sale refresh with nothing newer on either side", async () => {
    const tb = await saleRefreshWithOlder(10);
    expect(midsInDom()).toEqual(["98", "99", "101", "103"]);
    expect(tb.scrollTop).toBe(10);
    expect(document.querySelector('#threadBody [data-mid="103"] .paid-tag')?.textContent).not.toContain("not paid");
    // The older page already reached the beginning.
    expect(document.getElementById("loadOlder")).toBeNull();
  });

  it("stays at the bottom on a sale refresh when the reader was there", async () => {
    const tb = await saleRefreshWithOlder(900);
    expect(tb.scrollTop).toBe(1000);
  });

  /** Opens the thread and pages in the older rows 98 and 99, where 98 is an unpaid PPV. */
  async function openWithOlderPpv(head: () => Response | Promise<Response>, older?: () => Promise<Response>) {
    const olderPage = () => jsonResp({ list: [row(99), row(98, 100001, { price: 15 })], hasMore: true });
    mountMessagesPage(threadRouter((url) =>
      url.includes("before_id=98") && older ? older() : url.includes("before_id=") ? olderPage() : head()));
    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.getElementById("loadOlder"));
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => midsInDom().includes("98"));
    expect(paidTag(98)).toContain("not paid");
  }
  const paidTag = (mid: number) => document.querySelector(`#threadBody [data-mid="${mid}"] .paid-tag`)?.textContent;
  const headPage = () => jsonResp({ list: [row(103), row(101)], hasMore: true });

  it("marks an older PPV paid when it sells in the open chat", async () => {
    await openWithOlderPpv(headPage);
    lastEs().emit("purchase_notified", sale(FAN, 98));
    await waitFor(() => !paidTag(98)?.includes("not paid"));
    expect(paidTag(98)).toContain("· paid ·");
    expect(midsInDom()).toEqual(["98", "99", "101", "103"]);
  });

  it("marks an older PPV paid when it sells while another chat is open", async () => {
    let hold = false;
    await openWithOlderPpv(() => (hold ? new Promise<Response>(() => {}) : headPage()));
    openFan(5002);
    await waitFor(() => midsInDom().includes("201"));
    lastEs().emit("purchase_notified", sale(FAN, 98));
    hold = true;
    openFan(FAN);
    expect(midsInDom()).toEqual(["98", "99", "101", "103"]);
    expect(paidTag(98)).toContain("· paid ·");
  });

  it("starts over on the refresh button, and drops an older page that was still loading", async () => {
    let releaseOlder!: () => void;
    await openWithOlderPpv(headPage, () => new Promise<Response>((r) => {
      releaseOlder = () => r(jsonResp({ list: [row(97), row(96)], hasMore: false }));
    }));
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => !!releaseOlder);
    (document.getElementById("tbRefresh") as HTMLElement).click();
    await waitFor(() => midsInDom().includes("103"));
    expect(midsInDom()).toEqual(["101", "103"]);
    releaseOlder();
    await flush(30);
    expect(midsInDom()).toEqual(["101", "103"]);
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => midsInDom().includes("98"));
    expect(midsInDom()).toEqual(["98", "99", "101", "103"]);
  });

  it("starts over instead of joining a stale window to a page that no longer touches it", async () => {
    let page = { list: [row(103), row(101)], hasMore: false };
    mountMessagesPage(threadRouter(() => jsonResp(page)));
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    page = { list: [row(150), row(149)], hasMore: true };
    lastEs().emit("purchase_notified", sale(FAN));
    await waitFor(() => midsInDom().includes("150"));
    expect(midsInDom()).toEqual(["149", "150"]);
    expect(document.getElementById("loadOlder")).not.toBeNull();
  });

  it("does not move a list row back or mark it unread for a replayed older message", async () => {
    mountMessagesPage(threadRouter(() => jsonResp({ list: [row(103)], hasMore: false })));
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    const conv = () => document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement;
    const start = conv().outerHTML;
    lastEs().emit("api2_chat_message", live(row(200, 5002), 5002));
    lastEs().emit("api2_chat_message", live(row(201, 5002), 5002));
    expect(conv().outerHTML).toBe(start);
    lastEs().emit("api2_chat_message", live(row(202, 5002), 5002));
    expect(conv().textContent).toContain("m202");
    expect(conv().outerHTML).not.toBe(start);
  });

  it("re-reads the list once for messages older than their row, which may be a backfill", async () => {
    const calls: string[] = [];
    const router = threadRouter(() => jsonResp({ list: [row(103)], hasMore: false }));
    mountMessagesPage((url, init) => { calls.push(url); return router(url, init); });
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    await flush(50);
    const listGets = () => calls.filter((u) => u.startsWith("/admin/chats/recent")).length;
    const before = listGets();
    vi.useFakeTimers();
    try {
      lastEs().emit("api2_chat_message", live(row(201, 5002), 5002));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(listGets()).toBe(before);
      lastEs().emit("api2_chat_message", live(row(199, 5002), 5002));
      lastEs().emit("api2_chat_message", live(row(200, 5002), 5002));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(listGets()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unsent message out of a late older page", async () => {
    let releaseOlder!: () => void;
    let olderStarted = false;
    mountMessagesPage(threadRouter((url, init) => {
      if (init?.method === "DELETE") return jsonResp({ ok: true });
      if (url.includes("before_id=")) {
        olderStarted = true;
        return new Promise<Response>((r) => { releaseOlder = () => r(jsonResp({ list: [row(102, 100001), row(101)], hasMore: false })); });
      }
      return jsonResp({ list: [row(103, 100001), row(102, 100001)], hasMore: true });
    }));
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("102"));
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => olderStarted);
    (document.querySelector('#threadBody [data-mid="102"] [data-act="unsend"]') as HTMLElement).click();
    await waitFor(() => !midsInDom().includes("102"));
    releaseOlder();
    await waitFor(() => midsInDom().includes("101"));
    expect(midsInDom()).toEqual(["101", "103"]);
  });

  it("keeps an unsent message out of the cache when a hover prefetch resolves late", async () => {
    let releasePrefetch!: () => void;
    let phase: "prefetch" | "open" | "hold" = "prefetch";
    let prefetchStarted = false;
    const page = () => jsonResp({ list: [row(202, 100001), row(201, 5002)], hasMore: false });
    const router = threadRouter((_url, init) =>
      jsonResp(init?.method === "DELETE" ? { ok: true } : { list: [row(103)], hasMore: false }));
    mountMessagesPage((url, init) => {
      if (!url.startsWith("/api/of/v2/chats/5002/messages")) return router(url, init);
      if (phase === "open") return page();
      return new Promise<Response>((r) => {
        if (phase === "prefetch") { prefetchStarted = true; releasePrefetch = () => r(page()); }
      });
    });
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("103"));
    document.querySelector('#rows .conv[data-fan="5002"]')!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await waitFor(() => prefetchStarted);
    expect(prefetchStarted).toBe(true);
    phase = "open";
    openFan(5002);
    await waitFor(() => midsInDom().includes("202"));
    (document.querySelector('#threadBody [data-mid="202"] [data-act="unsend"]') as HTMLElement).click();
    await waitFor(() => !midsInDom().includes("202"));
    phase = "hold";
    releasePrefetch();
    await flush(30);
    openFan(FAN);
    await waitFor(() => midsInDom().includes("103"));
    openFan(5002);
    expect(midsInDom()).toEqual(["201"]);
  });

  it("hides an unsent id only for the account that unsent it", async () => {
    const router = threadRouter(
      (_url, init) => jsonResp(init?.method === "DELETE" ? { ok: true } : { list: [row(103), row(102, 100001)], hasMore: false }),
      [chat(FAN, row(103)), chat(5003, row(103, 5003), "100002")],
    );
    mountMessagesPage((url, init) => {
      if (url.startsWith("/admin/accounts")) {
        return jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }, { id: "100002", nickname: "Creator 2" }] });
      }
      if (url.startsWith("/api/of/v2/chats/5003/messages")) {
        return jsonResp({ list: [row(103, 5003), row(102, 100002)], hasMore: false });
      }
      return router(url, init);
    });
    await waitFor(() => FakeEventSource.instances.length > 0 && midsInDom().includes("102"));
    (document.querySelector('#threadBody [data-mid="102"] [data-act="unsend"]') as HTMLElement).click();
    await waitFor(() => !midsInDom().includes("102"));
    expect(midsInDom()).toEqual(["103"]);
    openFan(5003, "100002");
    await waitFor(() => midsInDom().includes("102"));
    expect(midsInDom()).toEqual(["102", "103"]);
  });
});
