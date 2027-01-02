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

describe("infloww messages.js cross-account race guard", () => {
  afterEach(() => {
    clearTrackedTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("drops stale loadInsights, loadAiStatus, loadChatMeta, and loadSchedChip responses from another creator for the same fanId", async () => {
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
    vi.stubGlobal("EventSource", FakeEventSource);
    trackTimers();

    // Deferred resolvers for Creator 100001's fan 5001 requests
    let resolveAi1!: (r: Response) => void;
    let resolveFan1!: (r: Response) => void;
    let resolveMeta1!: (r: Response) => void;
    let resolveSched1!: (r: Response) => void;
    const pAi1 = new Promise<Response>((r) => { resolveAi1 = r; });
    const pFan1 = new Promise<Response>((r) => { resolveFan1 = r; });
    const pMeta1 = new Promise<Response>((r) => { resolveMeta1 = r; });
    const pSched1 = new Promise<Response>((r) => { resolveSched1 = r; });

    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs = (init?.headers || {}) as Record<string, string>;
      const aid = hdrs["X-Account-Id"] || hdrs["x-account-id"] || "";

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
              withUser: { id: 5001, name: "Shared Fan", username: "shared_fan" },
              lastMessage: { id: 101, text: "on creator 1", createdAt: "2026-12-27T10:02:00Z" },
              unreadMessagesCount: 0,
              hasUnread: false,
            },
            {
              __accountId: "100002",
              withUser: { id: 5001, name: "Shared Fan", username: "shared_fan" },
              lastMessage: { id: 201, text: "on creator 2", createdAt: "2026-12-27T10:01:00Z" },
              unreadMessagesCount: 0,
              hasUnread: false,
            },
          ],
        }));
      }
      if (url.startsWith("/admin/fans/100001/5001/ai-status")) return pAi1;
      if (url.startsWith("/admin/fans/100002/5001/ai-status")) {
        return Promise.resolve(jsonResp({ engine: "ai_chatter", state: "active", label: "Creator2-AI" }));
      }
      if (url.startsWith("/admin/fans/100001/5001/ppv-history")) return Promise.resolve(jsonResp({ items: [], summary: {} }));
      if (url.startsWith("/admin/fans/100002/5001/ppv-history")) return Promise.resolve(jsonResp({ items: [], summary: {} }));
      if (url.startsWith("/admin/fans/100001/5001")) return pFan1;
      if (url.startsWith("/admin/fans/100002/5001")) {
        return Promise.resolve(jsonResp({ lifetime_spend_cents: 2500, home_city: "Creator2City" }));
      }
      if (url.startsWith("/api/of/v2/chats/5001/messages")) return Promise.resolve(jsonResp({ list: [], hasMore: false }));
      if (url.startsWith("/api/of/v2/chats/5001")) {
        if (aid === "100001") return pMeta1;
        return Promise.resolve(jsonResp({ isMutedNotifications: false, countPinnedMessages: 0 }));
      }
      if (url.startsWith("/api/of/v2/schedules")) {
        if (aid === "100001") return pSched1;
        return Promise.resolve(jsonResp({ list: [] }));
      }
      return Promise.resolve(jsonResp({}));
    }));

    delete (window as unknown as Record<string, unknown>).Fastt;
    delete (window as unknown as Record<string, unknown>).FasttVault;
    window.eval(FASTT_JS);
    window.eval(VAULT_JS);
    window.eval(MESSAGES_JS);

    // Boot auto-selects (100001, 5001); wait for rows to mount
    await flush(60);

    // Switch to the SAME fanId (5001) under Creator 100002
    const row2 = document.querySelector('#rows .conv[data-acct="100002"][data-fan="5001"]') as HTMLElement;
    expect(row2).not.toBeNull();
    row2.click();
    await flush(50);

    // Verify Creator 2's data is displayed
    expect(document.getElementById("insTotal")?.textContent).toBe("$25.00");
    expect(document.getElementById("aiStrip")?.textContent).toContain("Creator2-AI");

    // Now resolve Creator 1's stale responses for the same fanId 5001
    resolveAi1(jsonResp({ engine: "ai_chatter", state: "blocked", label: "Creator1-STALE" }));
    resolveFan1(jsonResp({ lifetime_spend_cents: 99900, home_city: "Creator1LeakCity" }));
    resolveMeta1(jsonResp({ isMutedNotifications: true, countPinnedMessages: 0 }));
    resolveSched1(jsonResp({
      list: [{ type: "chat", entity: { id: 777, userIds: [5001], text: "leaked sched" }, publishDateTime: "2026-12-29T10:00:00Z" }],
    }));
    await flush(50);

    // Creator 1's stale responses MUST NOT overwrite Creator 2's UI state!
    expect(document.getElementById("insTotal")?.textContent).toBe("$25.00");
    expect(document.getElementById("profLoc")?.textContent).toBe("Creator2City");
    expect(document.getElementById("aiStrip")?.textContent).not.toContain("Creator1-STALE");
    expect(document.getElementById("tbMute")?.getAttribute("title")).not.toContain("MUTED");
    expect((document.getElementById("schedChip") as HTMLElement).style.display).toBe("none");
  });
});
