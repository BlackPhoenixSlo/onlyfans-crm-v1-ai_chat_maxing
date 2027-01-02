import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../..");
const INFLOWW_DIR = path.join(REPO_ROOT, "ui-redesign/infloww-exact");

const HTML_RAW = fs.readFileSync(path.join(INFLOWW_DIR, "messages.html"), "utf8");
const FASTT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/fastt.js"), "utf8");
const VAULT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/vault-media.js"), "utf8");
const MESSAGES_JS = fs.readFileSync(path.join(INFLOWW_DIR, "messages.js"), "utf8");

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners: Record<string, Array<(ev: MessageEvent) => void>> = {};
  constructor(public url: string) {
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

describe("infloww messages.js incremental DOM reconciliation", () => {
  const timers: unknown[] = [];
  const intervals: unknown[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;

  afterEach(() => {
    while (timers.length) clearTimeout(timers.pop() as number);
    while (intervals.length) clearInterval(intervals.pop() as number);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function trackTimers() {
    vi.stubGlobal("setTimeout", ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      const id = realSetTimeout(fn, ms, ...rest);
      timers.push(id);
      return id;
    }) as typeof setTimeout);
    vi.stubGlobal("setInterval", ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      const id = realSetInterval(fn, ms, ...rest);
      intervals.push(id);
      return id;
    }) as typeof setInterval);
  }

  it("preserves untouched row, creator-tab, and thread bubble DOM nodes across SSE bursts, tab switches, and loadOlder", async () => {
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
        matches: q.includes("max-width:760px"),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) {
        return Promise.resolve(jsonResp({
          accounts: [
            { id: "100001", nickname: "Creator 1" },
            { id: "100002", nickname: "Creator 2" },
          ],
        }));
      }
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) {
        return Promise.resolve(jsonResp({
          list: [
            {
              __accountId: "100001",
              withUser: { id: 5001, name: "Fan 1", username: "fan1" },
              lastMessage: { id: 202, text: "latest", createdAt: "2026-12-27T10:05:00Z" },
              unreadMessagesCount: 0,
              hasUnread: false,
            },
            {
              __accountId: "100001",
              withUser: { id: 5002, name: "Fan 2", username: "fan2" },
              lastMessage: { id: 201, text: "older fan", createdAt: "2026-12-27T10:04:00Z" },
              unreadMessagesCount: 0,
              hasUnread: false,
            },
            {
              __accountId: "100002",
              withUser: { id: 6001, name: "Fan C2", username: "fanc2" },
              lastMessage: { id: 301, text: "hi c2", createdAt: "2026-12-27T10:03:00Z" },
              unreadMessagesCount: 0,
              hasUnread: false,
            },
          ],
        }));
      }
      if (url.includes("/messages") && url.includes("before_id=")) {
        return Promise.resolve(jsonResp({
          list: [
            { id: 199, text: "older 2", createdAt: "2026-12-27T09:59:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            { id: 198, text: "older 1", createdAt: "2026-12-27T09:58:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
          ],
          hasMore: false,
        }));
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        return Promise.resolve(jsonResp({
          list: [
            { id: 202, text: "latest", createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            { id: 201, text: "prev", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
          ],
          hasMore: true,
        }));
      }
      if (url.startsWith("/api/of/v2/chats/6001/messages")) {
        return Promise.resolve(jsonResp({
          list: [
            { id: 301, text: "hi c2", createdAt: "2026-12-27T10:03:00Z", fromUser: { id: 6001 }, media: [], price: 0 },
          ],
          hasMore: false,
        }));
      }
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.getElementById("loadOlder"));

    // Snapshot DOM nodes before SSE burst + loadOlder
    const untouchedRow = document.querySelector('#rows .conv[data-fan="6001"]');
    const tab1Before = document.querySelector('#ctabs .ctab[data-aid="100001"]');
    const bubble202Before = document.querySelector('#threadBody [data-mid="202"]');
    expect(untouchedRow).not.toBeNull();
    expect(tab1Before).not.toBeNull();
    expect(bubble202Before).not.toBeNull();

    // 1) Fire 5 SSE messages into Fan 5002 (not Fan 6001)
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    for (let i = 0; i < 5; i++) {
      es.emit("api2_chat_message", {
        __account_id: "100001",
        __fan_id: 5002,
        api2_chat_message: {
          id: 9000 + i,
          text: `burst ${i}`,
          createdAt: "2026-12-27T10:06:00Z",
          fromUser: { id: 5002, name: "Fan 2" },
          toUser: { id: 100001 },
          media: [],
          price: 0,
        },
      });
    }
    // Untouched row (6001) and creator tab (100001) must be the EXACT same DOM nodes
    expect(document.querySelector('#rows .conv[data-fan="6001"]')).toBe(untouchedRow);
    expect(document.querySelector('#ctabs .ctab[data-aid="100001"]')).toBe(tab1Before);

    // 2) Click #loadOlder — existing bubble 202 must NOT be destroyed/recreated
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="198"]'));
    expect(document.querySelector('#threadBody [data-mid="202"]')).toBe(bubble202Before);
    expect(document.querySelector('#threadBody [data-mid="199"]')).not.toBeNull();

    // 3) On phone, switching to Fan 6001 (Creator 2) updates #ft-models-btn label even with in-place .active toggle
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(30);
    expect(document.querySelector("#ft-models-btn .ft-mb-name")?.textContent).toBe("Creator 2");
  });

  it("regression 1 & 2: deduplicates duplicate paged rows (no cross-creator ghosts) and resets Load more button", async () => {
    FakeEventSource.instances = [];
    localStorage.clear();
    localStorage.setItem("of_account_id", "100001");
    localStorage.setItem("fastt_msg_inbox", JSON.stringify("creator"));

    const bodyMatch = HTML_RAW.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    const bodyInner = (bodyMatch ? bodyMatch[1] : "").replace(/<script[\s\S]*?<\/script>/gi, "");
    document.documentElement.className = "";
    document.body.innerHTML = bodyInner;

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs = (init?.headers || {}) as Record<string, string>;
      const aid = hdrs["X-Account-Id"] || hdrs["x-account-id"] || "100001";
      if (url.startsWith("/admin/accounts")) {
        return Promise.resolve(jsonResp({
          accounts: [
            { id: "100001", nickname: "Creator 1" },
            { id: "100002", nickname: "Creator 2" },
          ],
        }));
      }
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) return Promise.resolve(jsonResp({ list: [] }));
      if (url.startsWith("/api/of/v2/chats?") && !url.includes("filter=")) {
        if (aid === "100002") {
          return Promise.resolve(jsonResp({
            list: [{ withUser: { id: 6001, name: "C2 Fan", username: "c2f" }, lastMessage: { id: 501, text: "hi", createdAt: "2026-12-27T10:00:00Z", fromUser: { id: 6001 } }, unreadMessagesCount: 0 }],
            hasMore: false,
          }));
        }
        // Creator 1: page 1 and page 2 both include fan 5001 (offset shift) and still hasMore: true
        const isPage2 = url.includes("offset=1");
        return Promise.resolve(jsonResp({
          list: [
            { withUser: { id: 5001, name: "Dup Fan", username: "dupf" }, lastMessage: { id: isPage2 ? 102 : 101, text: "m", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 } }, unreadMessagesCount: 0 },
          ],
          hasMore: true,
        }));
      }
      if (url.includes("/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.getElementById("loadMore"));

    // Click Load more — returns duplicate fan 5001 AND hasMore: true
    (document.getElementById("loadMore") as HTMLElement).click();
    await waitFor(() => document.querySelectorAll('#rows .conv[data-fan="5001"]').length === 2);

    // Regression 2: #loadMore must reset from "Loading…" back to "Load more conversations" without .busy
    const lm = document.getElementById("loadMore") as HTMLElement;
    expect(lm.textContent).toBe("Load more conversations");
    expect(lm.classList.contains("busy")).toBe(false);

    // Fire 2 live SSE messages for fan 5001 (triggers renderRows twice) — must NOT multiply to 4 ghost rows
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    for (let i = 0; i < 2; i++) {
      es.emit("api2_chat_message", {
        __account_id: "100001",
        __fan_id: 5001,
        api2_chat_message: { id: 8000 + i, text: `live ${i}`, createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 5001 }, toUser: { id: 100001 }, media: [], price: 0 },
      });
    }
    expect(document.querySelectorAll('#rows .conv[data-fan="5001"]').length).toBeLessThanOrEqual(2);

    // Switch to Creator 2 — zero Creator 1 ghost rows may remain in #rows
    (document.querySelector('#ctabs .ctab[data-aid="100002"]') as HTMLElement).click();
    await waitFor(() => !!document.querySelector('#rows .conv[data-acct="100002"]'));
    expect(document.querySelectorAll('#rows .conv[data-acct="100001"]').length).toBe(0);
  });

  it("regression 3: loadOlder keeps strict chronological order when OF returns fewer rows than seedOlder", async () => {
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
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    let resolveOlderOf!: (r: Response) => void;
    const olderOfP = new Promise<Response>((r) => { resolveOlderOf = r; });

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) {
        return Promise.resolve(jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 2016, text: "m", createdAt: "2026-12-27T10:16:00Z" }, unreadMessagesCount: 0, hasUnread: false }],
        }));
      }
      if (url.startsWith("/admin/messages/100001/5001") && url.includes("before_id=")) {
        // Local mirror returns 2001..2005 (newest-first)
        return Promise.resolve(jsonResp({
          messages: [2005, 2004, 2003, 2002, 2001].map((id) => ({
            message_id: id, direction: "in", body: `m${id}`, created_at: "2026-12-27T10:00:00Z", price_cents: 0,
          })),
        }));
      }
      if (url.startsWith("/admin/messages/100001/5001")) return Promise.resolve(jsonResp({ messages: [] }));
      if (url.includes("/api/of/v2/chats/5001/messages") && url.includes("before_id=")) return olderOfP;
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        return Promise.resolve(jsonResp({
          list: [{ id: 2016, text: "m2016", createdAt: "2026-12-27T10:16:00Z", fromUser: { id: 5001 }, media: [], price: 0 }],
          hasMore: true,
        }));
      }
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await waitFor(() => !!document.getElementById("loadOlder"));
    (document.getElementById("loadOlder") as HTMLElement).click();
    // Wait for seedOlder to paint 2001..2005
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="2001"]'));

    // OF returns only 2004..2005 (fewer than local seed)
    resolveOlderOf(jsonResp({
      list: [
        { id: 2005, text: "m2005", createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
        { id: 2004, text: "m2004", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
      ],
      hasMore: true,
    }));
    await flush(40);

    const mids = Array.from(document.querySelectorAll("#threadBody [data-mid]"))
      .map((el) => el.getAttribute("data-mid"));
    expect(mids).toEqual(["2004", "2005", "2016"]);
  });

  it("regression 4: mute icon appears after opening a muted unread chat whose last message is ours", async () => {
    FakeEventSource.instances = [];
    localStorage.clear();
    localStorage.setItem("of_account_id", "100001");
    localStorage.setItem("fastt_msg_inbox", JSON.stringify("creator"));

    const bodyMatch = HTML_RAW.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    const bodyInner = (bodyMatch ? bodyMatch[1] : "").replace(/<script[\s\S]*?<\/script>/gi, "");
    document.documentElement.className = "";
    document.body.innerHTML = bodyInner;

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) return Promise.resolve(jsonResp({ list: [] }));
      if (url.startsWith("/api/of/v2/chats?") && !url.includes("filter=")) {
        return Promise.resolve(jsonResp({
          list: [
            { withUser: { id: 5001, name: "Fan 1", username: "f1" }, lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 } }, unreadMessagesCount: 0, isMutedNotifications: false },
            { withUser: { id: 5002, name: "Muted Fan", username: "mf" }, lastMessage: { id: 102, text: "ours", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 100001 } }, unreadMessagesCount: 1, isMutedNotifications: true },
          ],
          hasMore: false,
        }));
      }
      if (url.includes("/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="5002"] .ud'));
    // Click muted unread fan 5002 (marks read optimistically)
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(30);
    // Trigger renderRows() via sort click — mute icon must now be painted (not skipped by stale _rdyn)
    (document.querySelector(".filter-row .sortline") as HTMLElement).click();
    expect(document.querySelector('#rows .conv[data-fan="5002"] .mute-i')).not.toBeNull();
  });

  it("round 2: redraws unread dot when same preview+minute goes unread again after markReadOnOpen, and highlights duplicate copies", async () => {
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
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    const ts = "2026-12-27T10:05:00Z";
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) {
        return Promise.resolve(jsonResp({
          list: [
            { __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "f1" }, lastMessage: { id: 101, text: "hi", createdAt: ts }, unreadMessagesCount: 0, hasUnread: false },
            { __accountId: "100001", withUser: { id: 5002, name: "Photo Fan", username: "pf" }, lastMessage: { id: 102, text: "1 media", createdAt: ts }, unreadMessagesCount: 1, hasUnread: true },
          ],
        }));
      }
      if (url.includes("/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.querySelector('#rows .conv[data-fan="5002"] .ud'));

    // Open unread fan 5002 (strips .ud in markReadOnOpen), then click away to fan 5001
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(20);
    expect(document.querySelector('#rows .conv[data-fan="5002"] .ud')).toBeNull();
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();
    await flush(20);

    // Second message arrives in the same minute with the exact same preview ("1 media")
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5002,
      api2_chat_message: { id: 103, text: "", mediaCount: 1, createdAt: ts, fromUser: { id: 5002 }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    expect(document.querySelector('#rows .conv[data-fan="5002"] .ud')).not.toBeNull();

    // Also verify markSelected highlights every matching copy if a fan appears twice in DOM
    const row2 = document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement;
    const dup = row2.cloneNode(true) as HTMLElement;
    document.getElementById("rows")!.appendChild(dup);
    row2.click();
    await flush(15);
    expect(document.querySelectorAll('#rows .conv[data-fan="5002"].selected').length).toBe(2);
  });

  function boot(fetchImpl: (url: string) => Response | Promise<Response> | undefined, recent: unknown[]) {
    FakeEventSource.instances = [];
    localStorage.clear();
    localStorage.setItem("of_account_id", "100001");
    localStorage.setItem("fastt_msg_inbox", JSON.stringify("all"));

    const bodyMatch = HTML_RAW.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    document.documentElement.className = "";
    document.body.innerHTML = (bodyMatch ? bodyMatch[1] : "").replace(/<script[\s\S]*?<\/script>/gi, "");

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const own = fetchImpl(url);
      if (own) return Promise.resolve(own);
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) return Promise.resolve(jsonResp({ list: recent }));
      if (url.startsWith("/admin/messages/")) return Promise.resolve(jsonResp({ messages: [] }));
      if (url.includes("/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);
  }

  function recentChat(fanId: number, msgId: number, createdAt: string) {
    return {
      __accountId: "100001", withUser: { id: fanId, name: `Fan ${fanId}`, username: `f${fanId}` },
      lastMessage: { id: msgId, text: "m", createdAt }, unreadMessagesCount: 0, hasUnread: false,
    };
  }

  it.each([true, false])("round 3: a failed Refresh during Load older leaves the whole thread on screen (hasMore: %s)", async (hasMore) => {
    const msg = (id: number) => ({
      id, text: `m${id}`, createdAt: `2026-12-27T10:${id - 2000}:00Z`, fromUser: { id: 5001 }, media: [], price: 0,
    });
    let releaseOlder!: (r: Response) => void;
    let releaseRefresh!: (r: Response) => void;
    const olderP = new Promise<Response>((r) => { releaseOlder = r; });
    const refreshP = new Promise<Response>((r) => { releaseRefresh = r; });
    let olderAsked = false;
    let refreshAsked = false;
    boot((url) => {
      if (!url.startsWith("/api/of/v2/chats/5001/messages")) return undefined;
      if (url.includes("before_id=")) { olderAsked = true; return olderP; }
      if (url.includes("refresh=true")) { refreshAsked = true; return refreshP.then((r) => r.clone()); }
      return jsonResp({ list: [2016, 2015, 2014].map(msg), hasMore: true });
    }, [recentChat(5001, 2016, "2026-12-27T10:16:00Z")]);

    await waitFor(() => !!document.querySelector('#threadBody [data-mid="2016"]') && !!document.getElementById("loadOlder"));
    (document.getElementById("loadOlder") as HTMLElement).click();
    await waitFor(() => olderAsked);
    (document.getElementById("tbRefresh") as HTMLElement).click();
    await waitFor(() => refreshAsked);
    expect(olderAsked && refreshAsked).toBe(true);
    expect(document.querySelectorAll("#threadBody [data-mid]").length).toBe(0);

    releaseOlder(jsonResp({ list: [2013, 2012].map(msg), hasMore }));
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="2012"]'));
    releaseRefresh(jsonResp({ detail: "boom" }, 500));
    await flush(60);

    const mids = Array.from(document.querySelectorAll("#threadBody [data-mid]")).map((el) => el.getAttribute("data-mid"));
    expect(mids).toEqual(["2012", "2013", "2014", "2015", "2016"]);
    expect(document.querySelector("#threadBody .msg-meta")).toBeNull();
    expect(document.querySelectorAll("#loadOlder").length).toBe(hasMore ? 1 : 0);
  });

  it("moves an existing row to its new sort position without recreating it", async () => {
    boot(() => undefined, [
      recentChat(5001, 103, "2026-12-27T10:03:00Z"),
      recentChat(5002, 102, "2026-12-27T10:02:00Z"),
      recentChat(5003, 101, "2026-12-27T10:01:00Z"),
    ]);
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>("#rows .conv"));
    const order = () => rows().map((el) => el.getAttribute("data-fan"));
    await waitFor(() => FakeEventSource.instances.length > 0 && rows().length === 3);
    await flush(30);
    expect(order()).toEqual(["5001", "5002", "5003"]);
    const [r1, r2, r3] = rows();

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("api2_chat_message", {
      __account_id: "100001",
      __fan_id: 5003,
      api2_chat_message: { id: 104, text: "newest", createdAt: "2026-12-27T10:04:00Z", fromUser: { id: 5003 }, toUser: { id: 100001 }, media: [], price: 0 },
    });

    expect(order()).toEqual(["5003", "5001", "5002"]);
    const after = rows();
    expect(after[0]).toBe(r3);
    expect(after[1]).toBe(r1);
    expect(after[2]).toBe(r2);
  });
});
