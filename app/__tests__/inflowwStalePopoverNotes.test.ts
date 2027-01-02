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
  vi.stubGlobal("confirm", vi.fn(() => true));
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

function twoCreatorsRouter(extra: (url: string, init?: RequestInit) => Promise<Response> | Response | undefined) {
  return (url: string, init?: RequestInit) => {
    const res = extra(url, init);
    if (res !== undefined) return res;
    if (url.startsWith("/admin/accounts")) {
      return jsonResp({
        accounts: [
          { id: "100001", nickname: "Creator 1" },
          { id: "100002", nickname: "Creator 2" },
        ],
      });
    }
    if (url.startsWith("/admin/session/status")) return jsonResp({ loaded: true });
    if (url.startsWith("/admin/chats/recent")) {
      return jsonResp({
        list: [
          { __accountId: "100001", withUser: { id: 5001, name: "Fan A", username: "fana" }, lastMessage: { id: 101, text: "a", createdAt: "2026-12-27T10:02:00Z" }, unreadMessagesCount: 0, hasUnread: false },
          { __accountId: "100002", withUser: { id: 6001, name: "Fan B", username: "fanb" }, lastMessage: { id: 201, text: "b", createdAt: "2026-12-27T10:01:00Z" }, unreadMessagesCount: 0, hasUnread: false },
        ],
      });
    }
    if (url.startsWith("/admin/fans/100001/5001/ppv-history")) return jsonResp({ items: [], summary: {} });
    if (url.startsWith("/admin/fans/100002/6001/ppv-history")) return jsonResp({ items: [], summary: {} });
    if (url.startsWith("/admin/fans/100001/5001")) return jsonResp({ notes: "Fan A private note" });
    if (url.startsWith("/admin/fans/100002/6001")) return jsonResp({ notes: "Fan B private note" });
    if (url.includes("/messages")) return jsonResp({ list: [], hasMore: false });
    return jsonResp({});
  };
}

/** The relay's frame (service/purchase_notifications.py _broadcast_purchase). */
function sale(fanId: number) {
  return {
    __account_id: "100001",
    purchase_notified: { notif_id: "n1", fan_id: fanId, message_id: 103, amount_cents: 500, created_at: null, name: null },
  };
}

describe("infloww messages.js drops stale scripts, notes, translate, and AI lines across chat switch", () => {
  afterEach(() => {
    clearTrackedTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("scripts: drops Creator 1's PPV set if user switches to Creator 2 while scripts load", async () => {
    let resolveScripts!: (r: Response) => void;
    const scriptsP = new Promise<Response>((r) => { resolveScripts = r; });

    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/scripts")) return scriptsP;
      if (url.startsWith("/api/of/v2/messages/templates")) return jsonResp([]);
      if (url.startsWith("/admin/saved-replies")) return jsonResp({ list: [] });
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    // Open Scripts while on Creator 1 / Fan A
    (document.getElementById("cbScripts") as HTMLElement).click();
    await flush(15);

    // Switch to Creator 2 / Fan B before Creator 1's scripts resolve
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(25);

    resolveScripts(jsonResp({
      singles: [{ id: 77, label: "Creator 1 PPV", price_cents: 2500, media_ids: [901, 902], enabled: true }],
    }));
    await flush(30);

    // Creator 1's scripts popover must NOT open over Creator 2's chat
    expect(document.querySelector('.pop .prow[data-single="77"]')).toBeNull();
  });

  it("notes pane: clears Fan A's note immediately on switch so it cannot be saved onto Fan B", async () => {
    let resolveFanB!: (r: Response) => void;
    const fanBP = new Promise<Response>((r) => { resolveFanB = r; });

    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/fans/100002/6001") && !url.includes("ppv-history") && !url.includes("ai-status")) {
        return fanBP;
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");

    // Switch to Fan B while Fan B's insights are still loading
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);

    // Fan A's note must NOT remain in #noteTa for Fan B
    const ta = document.getElementById("noteTa") as HTMLTextAreaElement | null;
    expect(ta === null || ta.value !== "Fan A private note").toBe(true);

    // Once Fan B's insights resolve, Fan B's own note renders
    resolveFanB(jsonResp({ notes: "Fan B private note" }));
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan B private note");
    expect((document.getElementById("noteTa") as HTMLTextAreaElement).value).toBe("Fan B private note");
  });

  it("translate: drops stale translation when user switches chats while /admin/translate is in flight", async () => {
    let resolveTr!: (r: Response) => void;
    const trP = new Promise<Response>((r) => { resolveTr = r; });

    mountPage(twoCreatorsRouter((url, init) => {
      if (url.startsWith("/admin/translate") && init?.method === "POST") return trP;
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    const inp = document.getElementById("composerInput") as HTMLInputElement;
    inp.value = "hello Fan A";
    (document.getElementById("cbTranslate") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('.pop .prow[data-l="es"]'));
    (document.querySelector('.pop .prow[data-l="es"]') as HTMLElement).click();
    await flush(15);

    // Switch to Fan B and type a draft for Fan B while translate is in flight
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);
    inp.value = "draft for Fan B";

    resolveTr(jsonResp({ results: [{ text: "hola Fan A" }] }));
    await flush(30);

    // Fan B's draft must NOT be overwritten by Fan A's translation
    expect(inp.value).toBe("draft for Fan B");
  });

  it("AI lines: drops Fan A's lines popover if user switches to Fan B while lines are loading", async () => {
    let resolveLines!: (r: Response) => void;
    const linesP = new Promise<Response>((r) => { resolveLines = r; });

    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/fans/100001/5001/lines")) return linesP;
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("cbAI") as HTMLElement).click();
    await flush(15);

    // Switch to Fan B while Fan A's lines are loading
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);

    resolveLines(jsonResp({ questions: [{ text: "Fan A personal question" }], teases: [] }));
    await flush(30);

    // Fan A's lines popover must NOT open over Fan B
    expect(document.querySelector('.pop .prow[data-t="Fan A personal question"]')).toBeNull();
  });

  it("scripts open-popover: clicking an already-rendered Creator 1 PPV row after switching to Creator 2 does not attach it", async () => {
    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/scripts")) {
        return jsonResp({ singles: [{ id: 77, label: "Creator 1 PPV", price_cents: 2500, media_ids: [901, 902], enabled: true }] });
      }
      if (url.startsWith("/api/of/v2/messages/templates")) return jsonResp([]);
      if (url.startsWith("/admin/saved-replies")) return jsonResp({ list: [] });
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("cbScripts") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('.pop .prow[data-single="77"]'));
    const ppvRow = document.querySelector('.pop .prow[data-single="77"]') as HTMLElement;

    // Switch to Creator 2 / Fan B, then click the saved Creator 1 PPV row
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(25);
    ppvRow.click();
    await flush(15);

    expect(document.querySelectorAll("#attWrap .a").length).toBe(0);
    expect((document.getElementById("ppvPrice") as HTMLInputElement).value).toBe("");
  });

  it("saveNote: switching chats while OF PUT is in flight still PATCHes the original fan", async () => {
    let resolvePut!: (r: Response) => void;
    const putP = new Promise<Response>((r) => { resolvePut = r; });
    const patchUrls: string[] = [];

    mountPage(twoCreatorsRouter((url, init) => {
      if (url.startsWith("/api/of/v2/subscriptions/5001/note") && init?.method === "PUT") return putP;
      if (url.startsWith("/admin/fans/") && init?.method === "PATCH") {
        patchUrls.push(url);
        return jsonResp({ ok: true });
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => !!document.getElementById("noteTa"));
    (document.getElementById("noteTa") as HTMLTextAreaElement).value = "updated A note";
    (document.getElementById("noteSave") as HTMLElement).click();
    await flush(15);

    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);
    resolvePut(jsonResp({ ok: true }));
    await waitFor(() => patchUrls.length > 0);

    expect(patchUrls[0]).toContain("/admin/fans/100001/5001");
    expect(patchUrls[0]).not.toContain("/6001");
  });

  it("sales tab: shows loading state instead of 'returned 0 rows' while insights are loading", async () => {
    let resolveFanB!: (r: Response) => void;
    const fanBP = new Promise<Response>((r) => { resolveFanB = r; });

    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/fans/100002/6001") && !url.includes("ppv-history") && !url.includes("ai-status")) {
        return fanBP;
      }
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtSales") as HTMLElement).click();
    await flush(20);

    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);

    const salesText = document.getElementById("paneSales")?.textContent || "";
    expect(salesText).toContain("Loading sales");
    expect(salesText).not.toContain("returned 0 rows");

    resolveFanB(jsonResp({ notes: "Fan B" }));
    await waitFor(() => (document.getElementById("paneSales")?.textContent || "").includes("returned 0 rows"));
  });

  it("notes pane: half-typed note is not wiped when purchase_notified/toasts SSE refreshes insights", async () => {
    mountPage(twoCreatorsRouter(() => undefined));

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");

    const ta = document.getElementById("noteTa") as HTMLTextAreaElement;
    ta.value = "Fan A half-typed draft";

    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("purchase_notified", sale(5001));
    await flush(40);

    expect((document.getElementById("noteTa") as HTMLTextAreaElement).value).toBe("Fan A half-typed draft");
  });

  it("translate: drops stale translation after A->B->A when composer text changed", async () => {
    let resolveTr!: (r: Response) => void;
    const trP = new Promise<Response>((r) => { resolveTr = r; });

    mountPage(twoCreatorsRouter((url, init) => {
      if (url.startsWith("/admin/translate") && init?.method === "POST") return trP;
      return undefined;
    }));

    await waitFor(() => !!document.querySelector('#rows .conv[data-fan="6001"]'));
    const inp = document.getElementById("composerInput") as HTMLInputElement;
    inp.value = "hello Fan A";
    (document.getElementById("cbTranslate") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('.pop .prow[data-l="es"]'));
    (document.querySelector('.pop .prow[data-l="es"]') as HTMLElement).click();
    await flush(15);

    // Switch A -> B -> A and type new text before translate resolves
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(15);
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();
    await flush(15);
    inp.value = "new text for Fan A";

    resolveTr(jsonResp({ results: [{ text: "hola Fan A" }] }));
    await flush(30);

    expect(inp.value).toBe("new text for Fan A");
  });

  it("round 2 #1: saveNote A->B->A while PUT is in flight updates clean textarea so next Save does not write old note back", async () => {
    let resolvePut1!: (r: Response) => void;
    const put1P = new Promise<Response>((r) => { resolvePut1 = r; });
    const putBodies: string[] = [];
    let currentServerNote = "Fan A private note";

    mountPage(twoCreatorsRouter((url, init) => {
      if (url.startsWith("/api/of/v2/subscriptions/5001/note") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body || "{}"));
        putBodies.push(body.note);
        if (putBodies.length === 1) return put1P;
        currentServerNote = body.note;
        return jsonResp({ ok: true });
      }
      if (url.startsWith("/admin/fans/100001/5001") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        currentServerNote = body.notes;
        return jsonResp({ ok: true });
      }
      if (url.startsWith("/admin/fans/100001/5001") && !url.includes("ppv-history") && !url.includes("ai-status")) {
        return jsonResp({ notes: currentServerNote });
      }
      return undefined;
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");

    // Edit A and click Save (PUT 1 is in flight)
    (document.getElementById("noteTa") as HTMLTextAreaElement).value = "new note for A";
    (document.getElementById("noteSave") as HTMLElement).click();
    await flush(15);

    // Switch A -> B -> A while PUT 1 is still in flight (box reloads old "Fan A private note")
    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(20);
    (document.querySelector('#rows .conv[data-fan="5001"]') as HTMLElement).click();
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");

    // Resolve PUT 1, then fire a toasts SSE event
    resolvePut1(jsonResp({ ok: true }));
    await flush(40);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("toasts", { __account_id: "100001" });
    await flush(40);

    // Textarea must show "new note for A", and clicking Save again must NOT write the old note back
    expect((document.getElementById("noteTa") as HTMLTextAreaElement).value).toBe("new note for A");
    (document.getElementById("noteSave") as HTMLElement).click();
    await waitFor(() => putBodies.length >= 2);
    expect(putBodies[1]).toBe("new note for A");
  });

  it("round 2 #2: renderNotes normalises CRLF and leading newline so clean boxes still receive external updates", async () => {
    let serverNote = "\nline1\r\nline2";
    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/fans/100001/5001") && !url.includes("ppv-history") && !url.includes("ai-status")) {
        return jsonResp({ notes: serverNote });
      }
      return undefined;
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => !!document.getElementById("noteTa"));

    // External update lands, then toasts SSE refreshes insights
    serverNote = "updated elsewhere";
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("toasts", { __account_id: "100001" });
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "updated elsewhere");
    expect((document.getElementById("noteTa") as HTMLTextAreaElement).value).toBe("updated elsewhere");
  });

  it("round 2 #3 & #4: fanKey check overwrites stale-fan textarea and AI-lines click guard drops clicks after switch", async () => {
    mountPage(twoCreatorsRouter((url) => {
      if (url.startsWith("/admin/fans/100001/5001/lines")) {
        return jsonResp({ questions: [{ text: "Fan A personal question" }], teases: [] });
      }
      return undefined;
    }));

    await waitFor(() => FakeEventSource.instances.length > 0 && !!document.querySelector('#rows .conv[data-fan="6001"]'));
    (document.getElementById("rtNotes") as HTMLElement).click();
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");

    // 1) fanKey check: a dirty textarea tagged for another fan must be replaced on refresh, not preserved
    const ta = document.getElementById("noteTa") as HTMLTextAreaElement;
    ta.dataset.fanKey = "100002:6001";
    ta.value = "stale other fan draft";
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit("toasts", { __account_id: "100001" });
    await waitFor(() => (document.getElementById("noteTa") as HTMLTextAreaElement | null)?.value === "Fan A private note");
    expect((document.getElementById("noteTa") as HTMLTextAreaElement).value).toBe("Fan A private note");

    // 2) AI-lines click guard: open AI lines on Fan A, keep row ref, switch to Fan B, click saved row -> must NOT insert into Fan B
    (document.getElementById("cbAI") as HTMLElement).click();
    await waitFor(() => !!document.querySelector('.pop .prow[data-t="Fan A personal question"]'));
    const aiRow = document.querySelector('.pop .prow[data-t="Fan A personal question"]') as HTMLElement;

    (document.querySelector('#rows .conv[data-fan="6001"]') as HTMLElement).click();
    await flush(25);
    aiRow.click();
    await flush(15);
    expect((document.getElementById("composerInput") as HTMLInputElement).value).toBe("");
  });
});
