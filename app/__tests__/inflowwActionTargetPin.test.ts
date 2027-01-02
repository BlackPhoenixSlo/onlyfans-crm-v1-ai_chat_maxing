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
  addEventListener() {}
  close() {}
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const trackedTimeouts: unknown[] = [];
const trackedIntervals: unknown[] = [];

function clearTrackedTimers() {
  while (trackedTimeouts.length) clearTimeout(trackedTimeouts.pop() as number);
  while (trackedIntervals.length) clearInterval(trackedIntervals.pop() as number);
}

function trackTimers() {
  vi.stubGlobal("setTimeout", ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
    const id = realSetTimeout(fn, ms, ...rest);
    trackedTimeouts.push(id);
    return id;
  }) as typeof setTimeout);
  vi.stubGlobal("setInterval", ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
    const id = realSetInterval(fn, ms, ...rest);
    trackedIntervals.push(id);
    return id;
  }) as typeof setInterval);
}

async function flush(ms = 30) {
  await new Promise((r) => realSetTimeout(r, ms));
}

async function waitFor(pred: () => boolean, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await flush(15);
  }
}

function mountPage(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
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
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("prompt", vi.fn(() => "Paris, FR"));
  vi.stubGlobal("EventSource", FakeEventSource);
  trackTimers();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input.toString();
    return Promise.resolve(handler(u, init));
  }));

  delete (window as unknown as Record<string, unknown>).Fastt;
  delete (window as unknown as Record<string, unknown>).FasttVault;
  window.eval(FASTT_JS);
  window.eval(VAULT_JS);
  window.eval(MESSAGES_JS);
}

function twoFansRouter(extra: (url: string, init?: RequestInit) => Promise<Response> | Response | undefined) {
  return (url: string, init?: RequestInit) => {
    const res = extra(url, init);
    if (res !== undefined) return res;
    if (url.startsWith("/admin/accounts")) {
      return jsonResp({ accounts: [{ id: "100001", nickname: "Creator 1" }] });
    }
    if (url.startsWith("/admin/session/status")) return jsonResp({ loaded: true });
    if (url.startsWith("/admin/chats/recent")) {
      return jsonResp({
        list: [
          { __accountId: "100001", withUser: { id: 5001, name: "Fan A", username: "fana" }, lastMessage: { id: 101, text: "a", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 0, hasUnread: false },
          { __accountId: "100001", withUser: { id: 5002, name: "Fan B", username: "fanb" }, lastMessage: { id: 201, text: "b", createdAt: "2026-12-27T10:01:00Z" }, unreadMessagesCount: 0, hasUnread: false },
        ],
      });
    }
    if (url.startsWith("/admin/fans/100001/5001/ppv-history")) return jsonResp({ items: [], summary: {} });
    if (url.startsWith("/admin/fans/100001/5002/ppv-history")) return jsonResp({ items: [], summary: {} });
    if (url.startsWith("/admin/fans/100001/5001")) return jsonResp({ home_city: "CityA", notes: "noteA" });
    if (url.startsWith("/admin/fans/100001/5002")) return jsonResp({ home_city: "CityB", notes: "noteB" });
    if (url.startsWith("/api/of/v2/chats/5001/messages")) {
      return jsonResp({ list: [{ id: 101, text: "a", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 }], hasMore: false });
    }
    if (url.startsWith("/api/of/v2/chats/5002/messages")) {
      return jsonResp({ list: [{ id: 201, text: "b", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5002 }, media: [], price: 0 }], hasMore: false });
    }
    if (url.startsWith("/api/of/v2/chats/5001")) return jsonResp({ isMutedNotifications: false, countPinnedMessages: 0 });
    if (url.startsWith("/api/of/v2/chats/5002")) return jsonResp({ isMutedNotifications: false, countPinnedMessages: 0 });
    return jsonResp({});
  };
}

describe("infloww messages.js pins fan + account before await in chat actions", () => {
  afterEach(() => {
    clearTrackedTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("saveNote writes local PATCH to the original fan even if user switches chats during OF PUT", async () => {
    let resolveOfPut!: (r: Response) => void;
    const ofPutP = new Promise<Response>((r) => { resolveOfPut = r; });
    const patchedUrls: string[] = [];

    mountPage(twoFansRouter((url, init) => {
      if (url.startsWith("/api/of/v2/subscriptions/5001/note") && init?.method === "PUT") return ofPutP;
      if (url.startsWith("/admin/fans/") && init?.method === "PATCH") {
        patchedUrls.push(url);
        return jsonResp({ ok: true });
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="5002"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => !!document.getElementById("noteTa"));
    (document.getElementById("noteTa") as HTMLTextAreaElement).value = "secret for Fan A";
    (document.getElementById("noteSave") as HTMLElement).click();
    await flush(15);

    // Switch to Fan B while Fan A's OF PUT is still in flight
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(30);

    resolveOfPut(jsonResp({ ok: true }));
    await waitFor(() => patchedUrls.length > 0);

    // Must PATCH Fan A (5001), NEVER Fan B (5002)!
    expect(patchedUrls[0]).toContain("/admin/fans/100001/5001");
    expect(patchedUrls[0]).not.toContain("/5002");
  });

  it("kebab menu pins original fan for restrict / autorestrict / do-not-mass and aborts stale menu open", async () => {
    const actionUrls: string[] = [];
    mountPage(twoFansRouter((url, init) => {
      if (url.startsWith("/api/of/v2/automation-restrict/5001") && (!init || init.method === "GET")) {
        return jsonResp({ restricted: false });
      }
      if (url.startsWith("/api/of/v2/chats/folders")) return jsonResp({ list: [] });
      if (url.startsWith("/admin/do-not-mass") && (!init || init.method === "GET")) {
        return jsonResp({ do_not_mass: false });
      }
      if (init?.method === "POST" || init?.method === "DELETE") {
        actionUrls.push(`${init.method} ${url}`);
        return jsonResp({ ok: true });
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="5002"]'));
    (document.getElementById("tbKebab") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('.pop .prow[data-dnm="ppv"]'));
    const optOut = document.querySelector('.pop .prow[data-dnm="ppv"]') as HTMLElement;

    // Switch to Fan B while Fan A's kebab menu was open, then click the saved row
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await flush(25);
    optOut.click();
    await waitFor(() => actionUrls.length > 0);

    expect(actionUrls[0]).toContain("fan_id=5001");
    expect(actionUrls[0]).not.toContain("fan_id=5002");
  });

  it("sendCurrent does not paint Fan A's sent bubble into Fan B or clear Fan B's draft when switched mid-send", async () => {
    let resolveSend!: (r: Response) => void;
    const sendP = new Promise<Response>((r) => { resolveSend = r; });

    mountPage(twoFansRouter((url, init) => {
      if (url.startsWith("/api/of/v2/chats/5001/messages") && init?.method === "POST") return sendP;
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#threadBody [data-mid="101"]'));
    const inp = document.getElementById("composerInput") as HTMLInputElement;
    inp.value = "msg for Fan A";
    inp.dispatchEvent(new Event("input"));
    (document.getElementById("sendBtn") as HTMLElement).click();
    await flush(15);

    // Switch to Fan B and start typing a draft while Fan A's send is in flight
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="201"]'));
    inp.value = "draft for Fan B";
    inp.dispatchEvent(new Event("input"));

    // Resolve Fan A's send
    resolveSend(jsonResp({ id: 9991, text: "msg for Fan A", createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 100001 }, media: [], price: 0 }));
    await flush(40);

    // Fan B's thread must NOT contain Fan A's bubble 9991, and Fan B's draft must stay intact
    expect(document.querySelector('#threadBody [data-mid="9991"]')).toBeNull();
    expect(inp.value).toBe("draft for Fan B");
  });

  it("sendCurrent clears Fan A's already-sent text after switching to Fan B without typing so Enter cannot re-send to B", async () => {
    let resolveSend!: (r: Response) => void;
    const sendP = new Promise<Response>((r) => { resolveSend = r; });
    const postUrls: string[] = [];

    mountPage(twoFansRouter((url, init) => {
      if (url.includes("/messages") && init?.method === "POST") {
        postUrls.push(url);
        if (postUrls.length === 1) return sendP;
        return jsonResp({ id: 9992, text: "oops", createdAt: "2026-12-27T10:06:00Z", fromUser: { id: 100001 }, media: [], price: 0 });
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#threadBody [data-mid="101"]'));
    const inp = document.getElementById("composerInput") as HTMLInputElement;
    inp.value = "msg for Fan A";
    inp.dispatchEvent(new Event("input"));
    (document.getElementById("sendBtn") as HTMLElement).click();
    await flush(15);

    // Switch to Fan B WITHOUT typing anything new
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="201"]'));

    // Resolve Fan A's send
    resolveSend(jsonResp({ id: 9991, text: "msg for Fan A", createdAt: "2026-12-27T10:05:00Z", fromUser: { id: 100001 }, media: [], price: 0 }));
    await flush(40);

    // Composer must be cleared so pressing Enter cannot send Fan A's text to Fan B
    expect(inp.value).toBe("");
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush(30);
    expect(postUrls.length).toBe(1);
  });

  it("tbMute and location edit do not overwrite Fan B's UI after switching mid-request", async () => {
    let resolveMute!: (r: Response) => void;
    const muteP = new Promise<Response>((r) => { resolveMute = r; });
    let resolveLoc!: (r: Response) => void;
    const locP = new Promise<Response>((r) => { resolveLoc = r; });

    mountPage(twoFansRouter((url, init) => {
      if (url.startsWith("/api/of/v2/chats/5001/mute") && init?.method === "POST") return muteP;
      if (url.startsWith("/admin/fans/100001/5001") && init?.method === "PATCH") return locP;
      return undefined;
    }));

    await waitFor(() => document.getElementById("profLoc")?.textContent === "CityA");
    (document.getElementById("tbMute") as HTMLElement).click();
    (document.querySelector(".loc-box") as HTMLElement).click();
    await flush(15);

    // Switch to Fan B while both are in flight
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await waitFor(() => document.getElementById("profLoc")?.textContent === "CityB");

    resolveMute(jsonResp({ ok: true }));
    resolveLoc(jsonResp({ ok: true }));
    await flush(40);

    expect(document.getElementById("profLoc")?.textContent).toBe("CityB");
    expect(document.getElementById("tbMute")?.getAttribute("title")).not.toContain("MUTED");
  });

  it("unsend in Fan A, switch to Fan B, resolve DELETE, reopen Fan A -> bubble stays gone from cache", async () => {
    let resolveDel!: (r: Response) => void;
    const delP = new Promise<Response>((r) => { resolveDel = r; });
    const neverRevalidate = new Promise<Response>(() => {});
    let aFetchCount = 0;

    mountPage(twoFansRouter((url, init) => {
      if (url.startsWith("/api/of/v2/messages/101") && init?.method === "DELETE") return delP;
      if (url.startsWith("/api/of/v2/chats/5001/messages")) {
        aFetchCount++;
        if (aFetchCount === 1) {
          return jsonResp({
            list: [
              { id: 101, text: "a-out", createdAt: "2026-12-27T10:02:00Z", fromUser: { id: 100001 }, media: [], price: 0 },
              { id: 100, text: "a-in", createdAt: "2026-12-27T10:01:00Z", fromUser: { id: 5001 }, media: [], price: 0 },
            ],
            hasMore: false,
          });
        }
        return neverRevalidate;
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#threadBody [data-mid="101"]'));
    // Click unsend on 101 in Fan A (DELETE in flight)
    (document.querySelector('#threadBody [data-mid="101"] [data-act="unsend"]') as HTMLElement).click();
    await flush(15);

    // Switch to Fan B while DELETE is in flight
    (document.querySelector('#rows .conv[data-fan="5002"]') as HTMLElement).click();
    await waitFor(() => !!document.querySelector('#threadBody [data-mid="201"]'));

    // Resolve DELETE while on Fan B
    resolveDel(jsonResp({ ok: true }));
    await flush(30);

    // Reopen Fan A (paints immediately from THREAD_CACHE while revalidate is pending)
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();
    await flush(20);

    // Unsent bubble 101 must be gone immediately, while 100 stays
    expect(document.querySelector('#threadBody [data-mid="101"]')).toBeNull();
    expect(document.querySelector('#threadBody [data-mid="100"]')).not.toBeNull();
  });
});
