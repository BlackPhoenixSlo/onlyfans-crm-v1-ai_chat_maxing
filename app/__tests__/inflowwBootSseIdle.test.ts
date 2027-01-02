import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../..");
const INFLOWW_DIR = path.join(REPO_ROOT, "ui-redesign/infloww-exact");

const HTML_RAW = fs.readFileSync(path.join(INFLOWW_DIR, "messages.html"), "utf8");
const NOTIF_HTML_RAW = fs.readFileSync(path.join(INFLOWW_DIR, "notifications.html"), "utf8");
const FASTT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/fastt.js"), "utf8");
const VAULT_JS = fs.readFileSync(path.join(INFLOWW_DIR, "_shared/vault-media.js"), "utf8");
const MESSAGES_JS = fs.readFileSync(path.join(INFLOWW_DIR, "messages.js"), "utf8");
const NOTIF_JS = fs.readFileSync(path.join(INFLOWW_DIR, "notifications.js"), "utf8");

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  readyState = 1;
  listeners: Record<string, Array<(ev: MessageEvent) => void>> = {};
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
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

describe("infloww boot parallelization, shared SSE, and hidden idle poll skip", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
  });

  it("multiplexes multiple Fastt.sse() callers over a single EventSource", async () => {
    FakeEventSource.instances = [];
    localStorage.clear();
    document.body.innerHTML = "";
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResp({ accounts: [] }))));
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });

    delete (window as unknown as Record<string, unknown>).Fastt;
    window.eval(FASTT_JS);
    await flush(20);

    const F = (window as unknown as { Fastt: { sse: (fn: (d: unknown, n: string) => void, ex?: string[]) => { close: () => void } } }).Fastt;
    const got1: string[] = [];
    const got2: string[] = [];
    const h1 = F.sse((_d, name) => got1.push(name), ["transaction_recorded"]);
    const h2 = F.sse((_d, name) => got2.push(name), ["tip"]);

    expect(FakeEventSource.instances.length).toBe(1);
    FakeEventSource.instances[0].emit("transaction_recorded", { ok: 1 });
    FakeEventSource.instances[0].emit("tip", { ok: 2 });
    expect(got1).toEqual(["transaction_recorded"]);
    expect(got2).toEqual(["tip"]);

    h1.close();
    expect(FakeEventSource.instances[0].closed).toBe(false);
    h2.close();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it("starts /admin/chats/recent in parallel with /admin/session/status, fetches it once on boot, and skips hidden 60s polls", async () => {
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

    // Capture the 60s interval callback directly
    let poll60s: (() => void) | null = null;
    const origSetInterval = window.setInterval;
    vi.stubGlobal("setInterval", vi.fn((fn: TimerHandler, ms?: number) => {
      if (ms === 60000 && typeof fn === "function") poll60s = fn as () => void;
      return origSetInterval(() => {}, 999999);
    }));

    let resolveSess!: (r: Response) => void;
    const sessP = new Promise<Response>((r) => { resolveSess = r; });
    let recentCount = 0;
    let recentStartedWhileSessPending = false;
    let sessResolved = false;

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) {
        return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      }
      if (url.startsWith("/admin/session/status")) return sessP;
      if (url.startsWith("/admin/chats/recent")) {
        recentCount++;
        if (!sessResolved) recentStartedWhileSessPending = true;
        return Promise.resolve(jsonResp({
          list: [{
            __accountId: "100001",
            withUser: { id: 5001, name: "Fan 1", username: "fan1" },
            lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:00:00Z" },
            unreadMessagesCount: 1,
            hasUnread: true,
          }],
        }));
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      }
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await flush(40);
    // /admin/chats/recent must already have started BEFORE /admin/session/status resolved!
    expect(recentStartedWhileSessPending).toBe(true);

    sessResolved = true;
    resolveSess(jsonResp({ loaded: true }));
    await flush(60);

    // Boot in "all" mode should only fetch /admin/chats/recent ONCE, not twice
    expect(recentCount).toBe(1);
    expect(poll60s).not.toBeNull();

    // When document is hidden, the 60s poll must NOT fire a fetch
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    poll60s!();
    await flush(20);
    expect(recentCount).toBe(1);

    // When tab becomes visible after >=60s, visibilitychange triggers a poll and repaints tabs
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 65000);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await flush(30);
    expect(recentCount).toBe(2);
    nowSpy.mockRestore();
  });

  it("boots notifications.js cleanly, shows pings, and reopens a closed shared stream", async () => {
    FakeEventSource.instances = [];
    localStorage.clear();
    localStorage.setItem("of_account_id", "100001");

    const bodyMatch = NOTIF_HTML_RAW.match(/<body[^>]*>([\s\S]*)<\/body>/i);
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
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/api/of/v2/users/notifications/count")) return Promise.resolve(jsonResp({}));
      if (url.startsWith("/api/of/v2/users/notifications")) return Promise.resolve(jsonResp({ list: [] }));
      if (url.startsWith("/admin/errors")) return Promise.resolve(jsonResp({ errors: [] }));
      return Promise.resolve(jsonResp({}));
    }));

    const errs: unknown[] = [];
    vi.spyOn(console, "error").mockImplementation((e) => { errs.push(e); });

    delete (window as unknown as Record<string, unknown>).Fastt;
    window.eval(FASTT_JS);
    window.eval(NOTIF_JS);
    await flush(60);

    // notifications.js booted without TypeError and receives 'ping'
    expect(errs.length).toBe(0);
    expect(FakeEventSource.instances.length).toBe(1);
    FakeEventSource.instances[0].emit("ping", "123");
    const badge = document.querySelector("#nt-title .ft-live");
    expect(badge?.getAttribute("title")).toContain("stream alive — last ping");

    // Simulate permanent 502 close (readyState = 2); next Fastt.sse() subscriber must reopen
    // and rebind existing subscribers, and a throwing handler must not break other subscribers
    FakeEventSource.instances[0].readyState = 2;
    const F = (window as unknown as { Fastt: { sse: (fn: (d: unknown, n: string) => void, ex?: string[]) => { close: () => void } } }).Fastt;
    const got: string[] = [];
    const hBad = F.sse(() => { throw new Error("boom"); }, ["tip"]);
    const hGood = F.sse((_d, name) => got.push(name), ["tip"]);
    expect(FakeEventSource.instances.length).toBe(2);
    FakeEventSource.instances[1].emit("tip", { ok: 1 });
    expect(got).toEqual(["tip"]);
    hBad.close();
    hGood.close();
  });

  it("refetches /admin/chats/recent on boot if prefetched rows are older than 1s", async () => {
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

    let resolveSess!: (r: Response) => void;
    const sessP = new Promise<Response>((r) => { resolveSess = r; });
    let recentCount = 0;

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return sessP;
      if (url.startsWith("/admin/chats/recent")) {
        recentCount++;
        return Promise.resolve(jsonResp({
          list: [{ __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "fan1" }, lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:00:00Z" }, unreadMessagesCount: 1, hasUnread: true }],
        }));
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    const baseNow = Date.now();
    let fakeNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await flush(40);
    // Simulate a slow /admin/session/status (>1s elapsed before buildRoster finishes)
    fakeNow = baseNow + 1500;
    resolveSess(jsonResp({ loaded: true }));
    await flush(60);

    // Must refetch /admin/chats/recent because prefetched rows were >1s old
    expect(recentCount).toBe(2);
    nowSpy.mockRestore();
  });

  it("round 2 #1: repaints creator tab unread badge back to polled count when SSE bumped it during in-flight poll", async () => {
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

    let poll60s: (() => void) | null = null;
    const origSetInterval = window.setInterval;
    vi.stubGlobal("setInterval", vi.fn((fn: TimerHandler, ms?: number) => {
      if (ms === 60000 && typeof fn === "function") poll60s = fn as () => void;
      return origSetInterval(() => {}, 999999);
    }));

    let resolvePoll!: (r: Response) => void;
    const pollP = new Promise<Response>((r) => { resolvePoll = r; });
    let recentCalls = 0;

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/admin/accounts")) return Promise.resolve(jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] }));
      if (url.startsWith("/admin/session/status")) return Promise.resolve(jsonResp({ loaded: true }));
      if (url.startsWith("/admin/chats/recent")) {
        recentCalls++;
        if (recentCalls === 1) {
          return Promise.resolve(jsonResp({
            list: [
              { __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "f1" }, lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 1, hasUnread: true },
              { __accountId: "100001", withUser: { id: 5002, name: "Fan 2", username: "f2" }, lastMessage: { id: 102, text: "yo", createdAt: "2026-12-27T10:01:00Z" }, unreadMessagesCount: 0, hasUnread: false },
            ],
          }));
        }
        return pollP;
      }
      if (url.includes("/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    await vi.waitFor(() => expect(poll60s).not.toBeNull(), { timeout: 5000 });
    await flush(300);
    expect(document.querySelector('#ctabs .ctab[data-aid="100001"] .mini-badge.pink')?.textContent).toBe("1");

    // Start 60s poll (in flight), then emit inbound new_message from non-open fan 5002 -> badge bumps to "2"
    poll60s!();
    await flush(15);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("new_message", {
      __account_id: "100001",
      __fan_id: 5002,
      new_message: { id: 201, text: "ping", createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 5002 }, toUser: { id: 100001 }, media: [], price: 0 },
    });
    expect(document.querySelector('#ctabs .ctab[data-aid="100001"] .mini-badge.pink')?.textContent).toBe("2");

    // Resolve poll with the old count (1) -> badge MUST repaint back to "1"
    resolvePoll(jsonResp({
      list: [
        { __accountId: "100001", withUser: { id: 5001, name: "Fan 1", username: "f1" }, lastMessage: { id: 101, text: "hi", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 1, hasUnread: true },
        { __accountId: "100001", withUser: { id: 5002, name: "Fan 2", username: "f2" }, lastMessage: { id: 102, text: "yo", createdAt: "2026-12-27T10:01:00Z" }, unreadMessagesCount: 0, hasUnread: false },
      ],
    }));
    await flush(30);
    expect(document.querySelector('#ctabs .ctab[data-aid="100001"] .mini-badge.pink')?.textContent).toBe("1");
  });

  it("round 2 #2: rebinds existing subscriber types exactly once when shared stream reopens", async () => {
    FakeEventSource.instances = [];
    localStorage.clear();
    document.body.innerHTML = "";
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResp({ accounts: [] }))));
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })),
    });

    delete (window as unknown as Record<string, unknown>).Fastt;
    window.eval(FASTT_JS);
    await flush(20);

    const F = (window as unknown as { Fastt: { sse: (fn: (d: unknown, n: string) => void, ex?: string[]) => { close: () => void } } }).Fastt;
    const gotA: string[] = [];
    const hA = F.sse((_d, name) => gotA.push(name), ["x1"]);
    expect(FakeEventSource.instances.length).toBe(1);

    // Stream 1 closes permanently -> subscriber B triggers reopen to stream 2
    FakeEventSource.instances[0].readyState = 2;
    const hB = F.sse(() => {});
    expect(FakeEventSource.instances.length).toBe(2);

    FakeEventSource.instances[1].emit("x1", { a: 1 });
    FakeEventSource.instances[1].emit("ping", "1");
    expect(gotA).toEqual(["x1", "ping"]);

    hA.close();
    hB.close();
  });
});
