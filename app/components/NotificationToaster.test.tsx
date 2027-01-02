/**
 * NotificationToaster — inbound-message bubble (the NEW `api2_chat_message`
 * listener inside NotificationDeltaPoller).
 *
 * Confirms end-to-end that a fan's inbound DM, delivered over the SSE bus as
 * an `api2_chat_message` envelope, produces a top-right toast card — and that
 * `settings.bubble.message` controls the accent-ring "bubble" styling, while
 * `settings.toast.message` gates whether the toast appears at all. Outbound
 * echoes and out-of-scope accounts must NOT ping; history is always mirrored.
 *
 * Strategy: NotificationToaster carries MODULE-LEVEL state (currentToasts,
 * seenIdsByAccount, toastListeners). We isolate every case with
 * vi.resetModules() + a fresh vi.doMock of every dependency + a dynamic
 * import() of the component. The events module is mocked so eventBus.on
 * records the handler in a registry the test fires synchronously.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";

// notifSettings is a REAL dependency (we assert on the history it writes and
// reuse its types/defaults); only its consumers are mocked.
import {
  DEFAULT_NOTIF_SETTINGS,
  readNotifHistory,
  type NotifSettings,
} from "@/lib/notifSettings";

// ── per-test mutable mock state ───────────────────────────────────────────
// Set by each test BEFORE the dynamic import; read by the doMock factories.
let mockSettings: NotifSettings;
let mockAccountId: string | null;
let mockServerNow: () => number = () => Date.now();
type Handler = (env: unknown, rawType?: string) => void;
// eventType -> handlers registered via eventBus.on in this isolated module graph.
let handlers: Map<string, Set<Handler>>;

function settingsWith(over: {
  toastMessage: boolean;
  bubbleMessage: boolean;
}): NotifSettings {
  return {
    ...DEFAULT_NOTIF_SETTINGS,
    enabled: true,
    osPing: false,
    // Pin the types these tests render so they don't track shipped defaults.
    toast: { ...DEFAULT_NOTIF_SETTINGS.toast, subscribed: true, message: over.toastMessage },
    bubble: { ...DEFAULT_NOTIF_SETTINGS.bubble, message: over.bubbleMessage },
  };
}

/** Re-apply every mock against the freshly-reset module graph, then import
 *  the component. Must be called AFTER mockSettings/mockAccountId are set. */
async function loadComponent(): Promise<() => ReactElement> {
  vi.resetModules();
  handlers = new Map();

  vi.doMock("@/lib/events", () => ({
    eventBus: {
      serverNow: () => mockServerNow(),
      on(type: string, fn: Handler) {
        let set = handlers.get(type);
        if (!set) {
          set = new Set();
          handlers.set(type, set);
        }
        set.add(fn);
        return () => set!.delete(fn);
      },
    },
  }));

  // Pinned false: a regression that gates SSE subscription behind a deferred
  // mount would leave every event below unhandled.
  vi.doMock("@/hooks/useDeferredMount", () => ({
    useDeferredMount: () => false,
  }));

  vi.doMock("@/hooks/useNotificationSettings", () => ({
    useNotificationSettings: () => ({ settings: mockSettings }),
  }));

  vi.doMock("@/contexts/ScopeContext", () => ({
    useScope: () => ({ accountId: mockAccountId }),
  }));

  vi.doMock("@/hooks/useAccounts", () => ({
    useActiveAccounts: () => [],
  }));

  vi.doMock("@/lib/relay", () => ({
    proxyImage: (url: string | null | undefined) => url ?? null,
    relay: {},
  }));

  const mod = await import("@/components/NotificationToaster");
  return () => <mod.NotificationToaster />;
}

/** Fire a synthetic envelope to every registered handler of `type`. */
function fire(type: string, env: unknown) {
  const set = handlers.get(type);
  if (!set || set.size === 0) {
    throw new Error(`no handler registered for "${type}" — effect didn't subscribe`);
  }
  act(() => {
    for (const fn of set) fn(env);
  });
}

function renderToaster(Comp: () => ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  return render(<QueryClientProvider client={qc}><Comp /></QueryClientProvider>);
}

/** The toast card div carries the message text + the ring class. */
function findToastByText(container: HTMLElement, text: string): HTMLElement | null {
  const cards = Array.from(
    container.querySelectorAll<HTMLElement>("div.bg-panel"),
  );
  return cards.find((c) => c.textContent?.includes(text)) ?? null;
}

beforeEach(() => {
  window.localStorage.clear();
  mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
  mockAccountId = "100";
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.resetModules();
  vi.useRealTimers();
});

// Each case uses a UNIQUE account id + message id so even if module state
// leaked, assertions stay independent. We additionally reset modules per case.
describe("NotificationToaster — inbound api2_chat_message bubble", () => {
  it("case 1: inbound + toast.message + bubble.message → toast with accent-ring bubble", async () => {
    mockAccountId = "100";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: true });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "100",
      api2_chat_message: { id: 1001, text: "hey from case1", fromUser: { id: 777, name: "Flinty" } },
    });

    const card = findToastByText(container, "hey from case1");
    expect(card).not.toBeNull();
    // The headline assertion: bubble styling is the accent ring.
    expect(card!.className).toContain("ring-accent");
    expect(card!.className).toContain("ring-2");
    expect(card!.className).not.toContain("ring-border");
    // Actor name renders.
    expect(card!.textContent).toContain("Flinty");
  });

  it("case 2: inbound + toast.message + NO bubble → plain toast (ring-border, not ring-accent)", async () => {
    mockAccountId = "101";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "101",
      api2_chat_message: { id: 1002, text: "plain case2", fromUser: { id: 778, name: "Plainy" } },
    });

    const card = findToastByText(container, "plain case2");
    expect(card).not.toBeNull();
    expect(card!.className).toContain("ring-border");
    expect(card!.className).toContain("ring-1");
    expect(card!.className).not.toContain("ring-accent");
  });

  it("case 3: outbound echo (fromUser.id === account, with __fan_id) → NO toast", async () => {
    mockAccountId = "102";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: true });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "102",
      __fan_id: 779,
      api2_chat_message: { id: 1003, text: "outbound case3", fromUser: { id: 102, name: "Me" } },
    });

    expect(findToastByText(container, "outbound case3")).toBeNull();
    // ToastStack renders nothing at all.
    expect(container.querySelector("div.bg-panel")).toBeNull();
  });

  it("case 4: toast.message:false → NO toast, but history still mirrored", async () => {
    mockAccountId = "103";
    mockSettings = settingsWith({ toastMessage: false, bubbleMessage: true });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "103",
      api2_chat_message: { id: 1004, text: "history case4", fromUser: { id: 780, name: "Histy" } },
    });

    // No visible toast.
    expect(findToastByText(container, "history case4")).toBeNull();
    expect(container.querySelector("div.bg-panel")).toBeNull();

    // History IS mirrored regardless of the toggle.
    const hist = readNotifHistory();
    const entries = hist["103"] ?? [];
    const entry = entries.find((e) => e.id === "m1004");
    expect(entry).toBeTruthy();
    expect(entry!.text).toContain("history case4");
    expect(entry!.typeKey).toBe("message");
    // Sanity: the raw localStorage key the bell reads from is populated.
    expect(window.localStorage.getItem("chatterly:notif-history:v1")).toContain("m1004");
  });

  it("case 5: out-of-scope account (__account_id not in targetIds) → NO toast", async () => {
    // Scope pins account "104"; the envelope is for "999" → must be ignored.
    mockAccountId = "104";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: true });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "999",
      api2_chat_message: { id: 1005, text: "scope case5", fromUser: { id: 781, name: "Stranger" } },
    });

    expect(findToastByText(container, "scope case5")).toBeNull();
    expect(container.querySelector("div.bg-panel")).toBeNull();
    // And nothing leaked into history for the in-scope account.
    const hist = readNotifHistory();
    expect(hist["104"]).toBeUndefined();
  });

  it("all-model scope before the account roster resolves still toasts an inbound DM", async () => {
    mockAccountId = null;
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "108",
      api2_chat_message: { id: 1081, text: "early bird", fromUser: { id: 781, name: "Early" } },
    });

    expect(findToastByText(container, "early bird")).not.toBeNull();
  });

  it("case 6: empty text + mediaCount>0 → toast text contains 'Sent you media'", async () => {
    mockAccountId = "105";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "105",
      api2_chat_message: { id: 1006, text: "", mediaCount: 2, fromUser: { id: 782, name: "Media" } },
    });

    const card = findToastByText(container, "Sent you media");
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain("Media");
  });
});

// The `toasts` SSE path (OF notification toasts). Tip/purchase toasts must
// deep-link with the one-shot ?refresh=media flag — the popout chat page
// reads it on mount and refetches the FanDrawer's manual-↻ cache set so the
// just-received transaction shows instead of the rehydrated stale copy.
// Non-money types must link plain.
describe("NotificationToaster — tip/purchase toast href carries ?refresh=media", () => {
  function fireOfToast(aid: string, toast: Record<string, unknown>) {
    fire("toasts", { __account_id: aid, toasts: [toast] });
  }

  function findChatAnchor(container: HTMLElement, fanId: number): HTMLAnchorElement | null {
    const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"));
    return anchors.find((a) => a.getAttribute("href")?.includes(`/${fanId}`)) ?? null;
  }

  it("tip toast → href ends with ?refresh=media", async () => {
    mockAccountId = "300";
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireOfToast("300", {
      id: 9001,
      type: "tip",
      text: "tipped you $10",
      data: { relatedUser: { id: 555, name: "Tipper" } },
    });

    const a = findChatAnchor(container, 555);
    expect(a).not.toBeNull();
    expect(a!.getAttribute("href")).toBe("/chat/300/555?refresh=media");
    // One named tab per fan (lib/chatPopout): _blank would stack a new
    // stale-snapshot tab per click, and rel=noreferrer would downgrade the
    // named target back to _blank.
    expect(a!.getAttribute("target")).toBe("fastt-/chat/300/555");
    expect(a!.getAttribute("rel")).toBeNull();
  });

  it("purchase toast (paided_message) → href ends with ?refresh=media", async () => {
    mockAccountId = "301";
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireOfToast("301", {
      id: 9002,
      type: "paided_message",
      text: "unlocked your message",
      data: { relatedUser: { id: 556, name: "Buyer" } },
    });

    const a = findChatAnchor(container, 556);
    expect(a).not.toBeNull();
    expect(a!.getAttribute("href")).toBe("/chat/301/556?refresh=media");
  });

  it("subscribed toast → plain href, no refresh flag", async () => {
    mockAccountId = "302";
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireOfToast("302", {
      id: 9003,
      type: "subscribed",
      text: "subscribed to you",
      data: { relatedUser: { id: 557, name: "Newsub" } },
    });

    const a = findChatAnchor(container, 557);
    expect(a).not.toBeNull();
    expect(a!.getAttribute("href")).toBe("/chat/302/557");
  });
});

// Every lane mirrors history unconditionally but they do NOT agree on when to
// refetch the notif-list, and the difference is deliberate:
//
//   • `toasts` refetches for anything it takes in, muted or not — OF's feed is
//     the canonical row for those, so the rail should pull it either way.
//   • the DM and purchase lanes refetch only when they ping.
//
// Pinned here because it is invisible: a refactor that routes all three lanes
// through one helper will happily "tidy" the toasts lane into gating on the
// ping, and nothing else in this suite notices.
//
// ⚠️ NEVER PIN A DATE IN A PURCHASE FIXTURE.
// `appendNotifHistory` prunes rows older than HISTORY_TTL_MS (7 days), so a
// hardcoded `created_at` writes a row that the store drops on the way in — and
// it does so SILENTLY, one week after the test was written. That is exactly what
// happened here: pinned at 2026-07-23, green until 07-30, red from 07-31 on, and
// red in a shape that reads like a broken feature. The toast case kept passing
// (toasts aren't pruned) while every history assertion failed, so the suite
// looked like it had caught a regression in history mirroring. It hadn't.
//
// Keep the ZONED "+00:00" shape — several cases below exist to prove `toUtcIso`
// passes an explicit offset through untouched, which is a real past bug.
const RECENT_OF_TS = new Date(Date.now() - 60_000).toISOString()
  .replace("Z", "+00:00");
/** What that timestamp must look like once stored (normalised to UTC "Z"). */
const RECENT_OF_TS_UTC = new Date(Date.parse(RECENT_OF_TS)).toISOString();

describe("NotificationToaster — muted arrivals still refresh the notif-list", () => {
  function spyInvalidate() {
    return vi.spyOn(QueryClient.prototype, "invalidateQueries")
      .mockImplementation(() => Promise.resolve());
  }

  it("toasts lane: master OFF → no toast, but the list is still refetched", async () => {
    mockAccountId = "700";
    mockSettings = { ...DEFAULT_NOTIF_SETTINGS, enabled: false };
    const spy = spyInvalidate();
    try {
      const Comp = await loadComponent();
      const { container } = renderToaster(Comp);

      fire("toasts", {
        __account_id: "700",
        toasts: [{
          id: 7001, type: "tip", text: "tipped you $10",
          data: { relatedUser: { id: 771, name: "Muted" } },
        }],
      });

      expect(container.querySelector("div.bg-panel")).toBeNull();  // silenced
      expect(readNotifHistory()["700"]?.length).toBe(1);           // but recorded
      expect(spy.mock.calls.some(
        ([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey)
          === JSON.stringify(["notif-list", "700"]),
      )).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("purchase lane: master OFF → history only, no refetch", async () => {
    mockAccountId = "701";
    mockSettings = { ...DEFAULT_NOTIF_SETTINGS, enabled: false };
    const spy = spyInvalidate();
    try {
      const Comp = await loadComponent();
      renderToaster(Comp);

      fire("purchase_notified", {
        __account_id: "701",
        purchase_notified: {
          notif_id: "7002", fan_id: 772, message_id: 9, amount_cents: 500,
          created_at: RECENT_OF_TS, name: "Quiet",
        },
      });

      expect(readNotifHistory()["701"]?.length).toBe(1);
      expect(spy.mock.calls.some(
        ([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey)
          === JSON.stringify(["notif-list", "701"]),
      )).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

// The `purchase_notified` SSE path — a PPV unlock, announced by the relay off
// OF's purchases-notification feed. OF pushes NO purchase frame and no
// purchase toast, so this is the only thing that can tell a chatter a sale
// landed; before it, a buy produced no toast, no bell entry, and no rail row
// until someone reloaded the page.
//
// The load-bearing detail is the ID. The rail and bell list that same OF feed
// and dedupe on the notification id, so this ping must carry OF's REAL id
// verbatim — prefix it, synthesise it, or key it on anything else, and every
// sale shows up twice. The id cases below exist to catch exactly that.
describe("NotificationToaster — purchase_notified PPV unlock", () => {
  function settingsForPurchases(on: boolean): NotifSettings {
    return {
      ...DEFAULT_NOTIF_SETTINGS,
      enabled: true,
      osPing: false,
      toast: { ...DEFAULT_NOTIF_SETTINGS.toast, purchases: on },
      bubble: { ...DEFAULT_NOTIF_SETTINGS.bubble, purchases: false },
    };
  }

  function fireBuy(aid: string, p: Record<string, unknown>) {
    fire("purchase_notified", { __account_id: aid, purchase_notified: p });
  }

  // Shaped like the real payload in service/purchase_notifications.py — OF's
  // notification id, and OF's zoned createdAt.
  const unlock = (over: Record<string, unknown> = {}) => ({
    notif_id: "117301756206",
    fan_id: 4242,
    message_id: 10491720677794,
    amount_cents: 820,
    created_at: RECENT_OF_TS,
    name: "Daniel",
    ...over,
  });

  it("PPV unlock → money toast with the dollar amount + ?refresh=media href", async () => {
    mockAccountId = "400";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireBuy("400", unlock());

    expect(findToastByText(container, "Unlocked your PPV — $8.20")).not.toBeNull();
    const a = container.querySelector<HTMLAnchorElement>('a[href*="4242"]');
    expect(a!.getAttribute("href")).toBe("/chat/400/4242?refresh=media");
  });

  // THE contract: same id as the feed row ⇒ the rail/bell merge collapses the
  // two into one. A prefixed or synthesised id silently double-lists the sale.
  it("history id is OF's notification id verbatim, so the feed row dedupes", async () => {
    mockAccountId = "401";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    renderToaster(Comp);

    fireBuy("401", unlock({ notif_id: "117301756206" }));

    const [row] = readNotifHistory()["401"] ?? [];
    expect(row?.id).toBe("117301756206");
    expect(row?.typeKey).toBe("purchases");
    expect(row?.createdAt).toBe(RECENT_OF_TS_UTC);
    expect(row?.user?.name).toBe("Daniel");
  });

  it("history is mirrored even with the purchases toast muted (rail must not go deaf)", async () => {
    mockAccountId = "402";
    mockSettings = settingsForPurchases(false);
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireBuy("402", unlock({ notif_id: "222" }));

    expect(findToastByText(container, "Unlocked your PPV — $8.20")).toBeNull();
    expect(readNotifHistory()["402"]?.length).toBe(1);
  });

  it("a re-announce of the same notification is deduped", async () => {
    mockAccountId = "403";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    renderToaster(Comp);

    fireBuy("403", unlock({ notif_id: "333" }));
    fireBuy("403", unlock({ notif_id: "333" }));

    expect(readNotifHistory()["403"]?.length).toBe(1);
  });

  it("two different purchases by the same fan both land", async () => {
    mockAccountId = "404";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    renderToaster(Comp);

    fireBuy("404", unlock({ notif_id: "444", fan_id: 90 }));
    fireBuy("404", unlock({ notif_id: "445", fan_id: 90, amount_cents: 1500 }));

    expect(readNotifHistory()["404"]?.length).toBe(2);
  });

  it("an out-of-scope account never pings", async () => {
    mockAccountId = "405";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireBuy("999", unlock({ notif_id: "555" }));

    expect(container.querySelector("div.bg-panel")).toBeNull();
    expect(readNotifHistory()["999"]).toBeUndefined();
  });

  it("a payload with no notification id is ignored — it could not dedupe", async () => {
    mockAccountId = "406";
    mockSettings = settingsForPurchases(true);
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    fireBuy("406", unlock({ notif_id: undefined }));

    expect(container.querySelector("div.bg-panel")).toBeNull();
    expect(readNotifHistory()["406"]).toBeUndefined();
  });

  it("subscribes to SSE immediately on mount without waiting on useDeferredMount", async () => {
    mockAccountId = "408";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    expect(handlers.get("toasts")?.size).toBe(1);
    expect(handlers.get("api2_chat_message")?.size).toBe(1);
    expect(handlers.get("purchase_notified")?.size).toBe(1);

    fire("toasts", {
      __account_id: "408",
      toasts: [
        {
          id: "early-toast-1",
          type: "subscribed",
          text: "Early sub",
          fromUser: { id: 77, name: "EarlyFan", username: "earlyfan" },
          createdAt: RECENT_OF_TS,
        },
      ],
    });
    expect(findToastByText(container, "Early sub")).not.toBeNull();
    expect(readNotifHistory()["408"]?.some((e) => e.id === "early-toast-1")).toBe(true);
  });

  it("inbound DM preserves an existing full of-user entry and tags new stubs as _slim", async () => {
    const { isSlimOFUser } = await import("@/hooks/useOFUser");
    mockAccountId = "407";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-user", "407", 77], {
      id: 77,
      name: "Whale",
      username: "whale77",
      displayName: "Big Whale",
      notice: "VIP note",
      subscribedOnData: { totalSumm: 950 },
    });

    render(
      <QueryClientProvider client={qc}>
        <Comp />
      </QueryClientProvider>,
    );

    act(() => {
      for (const h of handlers.get("api2_chat_message") ?? []) {
        h({
          __account_id: "407",
          api2_chat_message: {
            id: 9001,
            text: "hey",
            fromUser: { id: 77, name: "Whale", username: "whale77" },
            createdAt: "2026-08-25T10:00:00Z",
          },
        });
        h({
          __account_id: "407",
          api2_chat_message: {
            id: 9002,
            text: "hi",
            fromUser: { id: 78, name: "NewFan", username: "new78" },
            createdAt: "2026-08-25T10:00:01Z",
          },
        });
      }
    });

    const full = qc.getQueryData<Record<string, unknown>>(["of-user", "407", 77]);
    expect(isSlimOFUser(full)).toBe(false);
    expect((full?.subscribedOnData as { totalSumm?: number })?.totalSumm).toBe(950);
    expect(full?.notice).toBe("VIP note");

    const stub = qc.getQueryData<Record<string, unknown>>(["of-user", "407", 78]);
    expect(isSlimOFUser(stub)).toBe(true);
    expect(stub?._slim).toBe(true);
  });

  it("inbound DM without an avatar keeps a slim entry's avatar/displayName/notice", async () => {
    mockAccountId = "409";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["of-user", "409", 79], {
      id: 79, name: "Fan", username: "fan79", avatar: "https://x/a.jpg",
      displayName: "Nick", notice: "note", _slim: true,
    });
    render(<QueryClientProvider client={qc}><Comp /></QueryClientProvider>);

    fire("api2_chat_message", {
      __account_id: "409",
      api2_chat_message: { id: 9101, text: "yo", fromUser: { id: 79, name: "Fan" }, createdAt: "2026-08-25T10:00:00Z" },
    });

    const cached = qc.getQueryData<Record<string, unknown>>(["of-user", "409", 79]);
    expect(cached?.avatar).toBe("https://x/a.jpg");
    expect(cached?.displayName).toBe("Nick");
    expect(cached?.notice).toBe("note");
    expect(cached?.username).toBe("fan79");
    expect(cached?._slim).toBe(true);
  });

  it("skips toast/ping for a replayed DM older than 2 minutes while still mirroring history", async () => {
    mockAccountId = "410";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    mockServerNow = () => Date.now();
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);
    const oldTs = new Date(Date.now() - 5 * 60_000).toISOString();

    fire("api2_chat_message", {
      __account_id: "410",
      api2_chat_message: { id: 9201, text: "old after sleep", fromUser: { id: 80, name: "Fan" }, createdAt: oldTs },
    });

    expect(findToastByText(container, "old after sleep")).toBeNull();
    expect(readNotifHistory()["410"]?.some((e) => e.id === "m9201")).toBe(true);
  });

  it("never applies the 2-min cutoff to purchase_notified (10-min-old sale still toasts)", async () => {
    mockAccountId = "411";
    mockSettings = {
      ...settingsWith({ toastMessage: true, bubbleMessage: false }),
      toast: { ...DEFAULT_NOTIF_SETTINGS.toast, purchases: true },
    };
    mockServerNow = () => Date.now();
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();

    fire("purchase_notified", {
      __account_id: "411",
      purchase_notified: {
        notif_id: "purch-old-1",
        fan_id: 81,
        amount_cents: 2500,
        created_at: tenMinAgo,
        name: "BigBuyer",
      },
    });

    expect(findToastByText(container, "Unlocked your PPV — $25.00")).not.toBeNull();
    expect(readNotifHistory()["411"]?.some((e) => e.id === "purch-old-1")).toBe(true);
  });

  it("a PC clock 5 minutes fast does not silence fresh DMs when serverNow is skew-corrected", async () => {
    mockAccountId = "412";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const realServerMs = Date.now() - 5 * 60_000;
    mockServerNow = () => realServerMs;
    const Comp = await loadComponent();
    const { container } = renderToaster(Comp);

    // Fresh DM relative to server time (even though 5 min behind skewed Date.now())
    fire("api2_chat_message", {
      __account_id: "412",
      api2_chat_message: {
        id: 9202,
        text: "fresh on skewed pc",
        fromUser: { id: 82, name: "SkewFan" },
        createdAt: new Date(realServerMs - 1_000).toISOString(),
      },
    });
    // Truly stale DM (5 min behind server time)
    fire("api2_chat_message", {
      __account_id: "412",
      api2_chat_message: {
        id: 9203,
        text: "stale on skewed pc",
        fromUser: { id: 82, name: "SkewFan" },
        createdAt: new Date(realServerMs - 5 * 60_000).toISOString(),
      },
    });

    expect(findToastByText(container, "fresh on skewed pc")).not.toBeNull();
    expect(findToastByText(container, "stale on skewed pc")).toBeNull();
    expect(readNotifHistory()["412"]?.some((e) => e.id === "m9203")).toBe(true);
    mockServerNow = () => Date.now();
  });

  it("clears visible toasts immediately on wipeIdentityStorage so user A toasts do not linger for user B", async () => {
    mockAccountId = "413";
    mockSettings = settingsWith({ toastMessage: true, bubbleMessage: false });
    const Comp = await loadComponent();
    const { wipeIdentityStorage } = await import("@/contexts/UserContext");
    const { container } = renderToaster(Comp);

    fire("api2_chat_message", {
      __account_id: "413",
      api2_chat_message: {
        id: 9204,
        text: "secret user A toast",
        fromUser: { id: 83, name: "FanA" },
        createdAt: new Date(Date.now() - 1_000).toISOString(),
      },
    });
    expect(findToastByText(container, "secret user A toast")).not.toBeNull();

    act(() => { wipeIdentityStorage(); });
    expect(findToastByText(container, "secret user A toast")).toBeNull();
    expect(container.querySelector("div.bg-panel")).toBeNull();
  });
});
