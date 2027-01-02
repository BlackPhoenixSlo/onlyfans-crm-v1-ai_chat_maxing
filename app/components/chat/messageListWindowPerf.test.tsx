import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { relay, type OFMessage } from "@/lib/relay";
import { MessageList } from "./MessageList";
import { ChatSearch } from "./ChatSearch";

function makeMessages(n: number): OFMessage[] {
  const base = Date.parse("2026-06-01T00:00:00Z");
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    text: `Message #${i + 1}`,
    createdAt: new Date(base + i * 60_000).toISOString(),
    fromUser: { id: i % 2 === 0 ? 100001 : 200500, name: i % 2 === 0 ? "Model" : "Fan" },
    isOpened: true,
    isFree: true,
    price: 0,
    media: [],
    mediaCount: 0,
  }));
}

const baseProps = {
  ownerUserId: 100001,
  accountId: "100001",
  fanId: 200500,
  isLoading: false,
  isError: false,
  hasOlder: true,
  loadingOlder: false,
  onLoadOlder: vi.fn(),
  onRetry: vi.fn(),
};

const ROW_H = 200;
const VIEW_H = 800;

/** jsdom has no layout: stack the mounted rows and spacers, and clamp scrollTop like a browser. */
function mockLayout(scroller: HTMLElement) {
  const rows = () => Array.from(scroller.querySelectorAll<HTMLElement>("[data-msg-id]"));
  const spacers = () => Array.from(scroller.querySelectorAll<HTMLElement>('[aria-hidden="true"]')).filter((el) => el.style.height);
  const px = (els: HTMLElement[]) => els.reduce((sum, el) => sum + parseInt(el.style.height, 10), 0);
  const rowsTop = () => {
    const first = rows()[0];
    return px(spacers().filter((el) => el.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING));
  };
  const height = () => px(spacers()) + rows().length * ROW_H;
  let top = 0;
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: VIEW_H },
    scrollHeight: { configurable: true, get: height },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (v: number) => { top = Math.max(0, Math.min(v, height() - VIEW_H)); },
    },
  });
  const rect = (y: number, h: number) =>
    ({ top: y, bottom: y + h, height: h, left: 0, right: 600, width: 600, x: 0, y, toJSON() {} }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return rect(0, VIEW_H);
    const i = rows().indexOf(this);
    return i < 0 ? rect(0, 0) : rect(rowsTop() + i * ROW_H - top, ROW_H);
  });
  const firstVisible = () => {
    const el = rows().find((r) => r.getBoundingClientRect().bottom > 0)!;
    return { id: el.dataset.msgId, offset: el.getBoundingClientRect().top };
  };
  return { firstVisible };
}

describe("MessageList windowing & listener bounds (NKP #132)", () => {
  beforeEach(() => {
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("windows 5,000 messages to <=100 DOM bubbles, avoids per-bubble compact-media listeners, and jumps on highlightId", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(5000);
    const addSpy = vi.spyOn(window, "addEventListener");

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} />
      </QueryClientProvider>,
    );

    const mounted = document.querySelectorAll("[data-msg-id]");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(100);
    expect(document.querySelector('[data-msg-id="5000"]')).toBeTruthy();

    const storageListeners = addSpy.mock.calls.filter(([ev]) => ev === "storage");
    expect(storageListeners.length).toBeLessThanOrEqual(2);

    rerender(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} highlightId={560} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-msg-id="560"]')).toBeTruthy();
    expect(document.querySelectorAll("[data-msg-id]").length).toBeLessThanOrEqual(100);
  });

  it("shows new messages at bottom above 120 (even when spacer makes layout distance >= 80px) and when crossing 120->121", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs120 = makeMessages(120);
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs120} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector("[data-msg-id]")!.closest(".overflow-y-auto") as HTMLElement;
    // Simulate real browser geometry where a 76px bottom spacer + 8px gap puts
    // scrollHeight - scrollTop - clientHeight = 84px (>= AT_BOTTOM_PX=80) before window extends.
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 684 });
    scroller.scrollTop = 0;

    // Cross 120 -> 121
    const msgs121 = makeMessages(121);
    rerender(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs121} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-msg-id="121"]')).toBeTruthy();

    // Append 3 more messages while already >120 (200 -> 203)
    for (const n of [122, 123, 124]) {
      rerender(
        <QueryClientProvider client={qc}>
          <MessageList {...baseProps} messages={makeMessages(n)} />
        </QueryClientProvider>,
      );
      expect(document.querySelector(`[data-msg-id="${n}"]`)).toBeTruthy();
    }
  });

  it("jumps to quoted target outside the window when clicking QuoteCard", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(300);
    msgs[299] = {
      ...msgs[299],
      replyToMessageId: 25,
      replyToMessage: { id: 25, text: "Original message #25", fromUser: { id: 200500, name: "Fan" } },
    };

    render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} />
      </QueryClientProvider>,
    );

    expect(document.querySelector('[data-msg-id="25"]')).toBeNull();
    const quoteBtn = screen.getByText("Original message #25").closest("button")!;
    fireEvent.click(quoteBtn);
    expect(document.querySelector('[data-msg-id="25"]')).toBeTruthy();
  });

  it("uses measured varied row heights for spacer calculation and preserves expanded media across unmount/remount", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(250);
    msgs[245] = {
      ...msgs[245],
      media: Array.from({ length: 5 }, (_, k) => ({
        id: 9001 + k,
        type: "photo" as const,
        files: { thumb: { url: `https://example.com/t${k}.jpg` }, source: { url: `https://example.com/s${k}.jpg` } },
      })),
      mediaCount: 5,
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} />
      </QueryClientProvider>,
    );

    // Expand the 5-tile MediaStrip on message #246
    const expandBtn = screen.getByRole("button", { name: "+2" });
    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: "show less" })).toBeTruthy();

    // Jump away to message #20 (unmounts #246)
    rerender(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} highlightId={20} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-msg-id="246"]')).toBeNull();

    // Jump back to #246 -> MediaStrip must still be expanded!
    rerender(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} highlightId={246} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-msg-id="246"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "show less" })).toBeTruthy();
  });

  it("Latest button scrolls to bottom even when the last 80 rows are already mounted, and scrolling up does not yank back", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(300);
    render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 24000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    // User scrolls up 600px: still within the last 80 mounted rows, Latest pill appears
    scroller.scrollTop = 22600;
    fireEvent.scroll(scroller);

    const latestBtn = screen.getByRole("button", { name: "↓ Latest" });
    fireEvent.click(latestBtn);
    expect(scroller.scrollTop).toBe(24000);

    // Now user scrolls up again — must NOT be yanked back to 24000
    scroller.scrollTop = 22500;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(22500);
  });

  it("handles highlightId once: ?msg= jump holds against initial bottom-pin and does not re-yank on new message within 3s", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(300);
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} highlightId={60} />
      </QueryClientProvider>,
    );

    // ?msg=60 must mount #60 on initial render (fails on 0575d788 where bottom-pin won)
    expect(document.querySelector('[data-msg-id="60"]')).toBeTruthy();

    // User clicks Latest (or scrolls to bottom) while highlightId=60 is still active
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 24000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("button", { name: "↓ Latest" }));
    expect(document.querySelector('[data-msg-id="300"]')).toBeTruthy();

    // A new message arrives within 3s while highlightId=60 is still set — must NOT yank back to #60
    const msgs301 = makeMessages(301);
    rerender(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs301} highlightId={60} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-msg-id="301"]')).toBeTruthy();
    expect(document.querySelector('[data-msg-id="60"]')).toBeNull();
  });

  it("measures varied row heights and uses them for window index lookup instead of fixed 76px", () => {
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        const msg = (this as HTMLElement).querySelector?.("[data-msg-id]") as HTMLElement | null;
        if (msg) {
          const id = Number(msg.dataset.msgId);
          return id % 2 === 0 ? 300 : 120;
        }
        return 0;
      },
    });
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const msgs = makeMessages(300);
      const { rerender } = render(
        <QueryClientProvider client={qc}>
          <MessageList {...baseProps} messages={msgs} />
        </QueryClientProvider>,
      );

      // Jump to #260 so rows [220..300] get measured with varied heights (300/120),
      // then jump to #20 so bottom spacer reflects the measured heights (> 76px * count).
      rerender(
        <QueryClientProvider client={qc}>
          <MessageList {...baseProps} messages={msgs} highlightId={20} />
        </QueryClientProvider>,
      );
      const spacers = Array.from(document.querySelectorAll<HTMLElement>('[aria-hidden="true"]'));
      const bottomSpacer = spacers.find((el) => parseInt(el.style.height || "0", 10) > 10000);
      expect(bottomSpacer).toBeTruthy();
      // 200 unmeasured rows * 76 + 80 measured rows * avg(308,128)=218 -> ~32,640px (vs 200*76+80*76=21,280px on 0575d788)
      const h = parseInt(bottomSpacer!.style.height, 10);
      expect(h).toBeGreaterThan(25000);
    } finally {
      rafSpy.mockRestore();
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight);
    }
  });

  it("ChatSearch stops paging once target id is loaded even when not mounted in DOM", async () => {
    vi.useFakeTimers();
    const getSpy = vi.spyOn(relay, "get").mockResolvedValue([280]);
    const onLoadOlder = vi.fn().mockImplementation(async () => ({
      added: 30,
      hasMore: true,
      ids: Array.from({ length: 30 }, (_, i) => 271 + i),
    }));
    const onPick = vi.fn();
    try {
      // Loaded messages are 301..430, and NONE are mounted as [data-msg-id] in the DOM
      const loaded = makeMessages(430).slice(300);
      render(
        <ChatSearch
          accountId="100001"
          fanId={204}
          messages={loaded}
          ownerUserId={100001}
          hasOlder={true}
          loadingOlder={false}
          onLoadOlder={onLoadOlder}
          onPick={onPick}
          onClose={vi.fn()}
        />,
      );

      const input = screen.getByPlaceholderText("Search this conversation…");
      fireEvent.change(input, { target: { value: "m280" } });
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Must stop after 1 page (which returned id 280), NOT 12 pages!
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      getSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves scroll anchor when unsending crosses 121->120 while scrolled up", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs121 = makeMessages(121);
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs121} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    const ROW_H = 200;
    const winStart = () => {
      const first = scroller.querySelector<HTMLElement>("[data-msg-id]");
      return first ? Number(first.dataset.msgId) - 1 : 0;
    };
    const topSpacer = () => {
      const sp = scroller.querySelector<HTMLElement>('[aria-hidden="true"]');
      return sp ? parseInt(sp.style.height || "0", 10) : 0;
    };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === scroller) {
        return { top: 0, bottom: 800, left: 0, right: 600, width: 600, height: 800, x: 0, y: 0, toJSON() {} } as DOMRect;
      }
      const idAttr = (this as HTMLElement).dataset?.msgId;
      if (idAttr) {
        const idx = Number(idAttr) - 1;
        const top = topSpacer() + (idx - winStart()) * ROW_H - scroller.scrollTop;
        return { top, bottom: top + ROW_H, left: 0, right: 600, width: 600, height: ROW_H, x: 0, y: top, toJSON() {} } as DOMRect;
      }
      return origRect.call(this);
    };

    try {
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 25000 });
      // Initial window at 121 is [41, 121]; scroll up so msg #90 sits at viewport top (offsetTop = 0).
      const initialStart = winStart();
      expect(initialStart).toBe(41);
      scroller.scrollTop = topSpacer() + (89 - initialStart) * ROW_H;
      fireEvent.scroll(scroller);

      const anchorBefore = scroller.querySelector<HTMLElement>('[data-msg-id="90"]')!.getBoundingClientRect().top;
      expect(anchorBefore).toBe(0);

      // Unsend message #121 -> crosses 121 -> 120 (unwindows from [41, 121] to [0, 120]).
      rerender(
        <QueryClientProvider client={qc}>
          <MessageList {...baseProps} messages={makeMessages(120)} />
        </QueryClientProvider>,
      );

      expect(winStart()).toBe(0);
      const anchorAfter = scroller.querySelector<HTMLElement>('[data-msg-id="90"]')!.getBoundingClientRect().top;
      expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThan(1);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  it.each([[100, 3], [100, 89], [150, 3]])("with %i loaded, keeps row %i in place when 30 older ones load above it", (loaded, reading) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const all = makeMessages(loaded + 31);
    const view = (messages: OFMessage[]) => (
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={messages} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(all.slice(30, -1)));
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    const { firstVisible } = mockLayout(scroller);
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    scroller.scrollTop = (reading - 1) * ROW_H + 50;
    fireEvent.scroll(scroller);
    const before = firstVisible();
    expect(before).toEqual({ id: String(30 + reading), offset: -50 });

    rerender(view(all.slice(0, -1)));
    expect(firstVisible()).toEqual(before);

    rerender(view(all));
    expect(firstVisible()).toEqual(before);
  });

  it("keeps following new messages after a jump that could not scroll any further", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (n: number, highlightId?: number) => (
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={makeMessages(n)} highlightId={highlightId} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(300));
    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    mockLayout(scroller);
    scroller.scrollTop = scroller.scrollHeight;
    fireEvent.scroll(scroller);
    const bottom = scroller.scrollTop;

    rerender(view(300, 299));
    expect(scroller.scrollTop).toBe(bottom);

    now.mockReturnValue(20_000);
    rerender(view(301, 299));
    expect(document.querySelector('[data-msg-id="301"]')).toBeTruthy();
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEW_H);
  });

  it("reaches the true bottom of a 5,000-message thread on a single End key press (and scroll-to-bottom)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(5000);
    render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} highlightId={200} />
      </QueryClientProvider>,
    );

    expect(document.querySelector('[data-msg-id="200"]')).toBeTruthy();
    expect(document.querySelector('[data-msg-id="5000"]')).toBeNull();

    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    expect(scroller.tabIndex).toBe(-1);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 800 });
    // Real bottom 80 bubbles are taller than the 76px spacer estimate, so scrollHeight grows once #5000 mounts.
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => (document.querySelector('[data-msg-id="5000"]') ? 385000 : 380000),
    });

    // 1) Direct End key on focusable scroller reaches bottom in 1 press.
    fireEvent.keyDown(scroller, { key: "End" });
    expect(document.querySelector('[data-msg-id="5000"]')).toBeTruthy();
    expect(scroller.scrollTop).toBe(385000);

    // 2) Scroll-to-bottom within AT_BOTTOM_PX (e.g. scrollbar thumb drag) pins to the new scrollHeight in 1 step.
    cleanup();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      render(
        <QueryClientProvider client={qc}>
          <MessageList {...baseProps} messages={msgs} highlightId={200} />
        </QueryClientProvider>,
      );
      const scroller2 = document.querySelector(".overflow-y-auto") as HTMLElement;
      Object.defineProperty(scroller2, "clientHeight", { configurable: true, value: 800 });
      Object.defineProperty(scroller2, "scrollHeight", {
        configurable: true,
        get: () => (document.querySelector('[data-msg-id="5000"]') ? 385000 : 380000),
      });
      // Advance past the 120ms jumpLock so scroll recalculation runs.
      nowSpy.mockReturnValue(20_000);
      scroller2.scrollTop = 380000 - 800;
      fireEvent.scroll(scroller2);
      expect(document.querySelector('[data-msg-id="5000"]')).toBeTruthy();
      expect(scroller2.scrollTop).toBe(385000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("ignores End key from an input inside the scroller (no scroll, not preventDefault-ed) and focuses scroller on quote jump", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msgs = makeMessages(500);
    msgs[499] = {
      ...msgs[499],
      replyToMessageId: 25,
      replyToMessage: { id: 25, text: "Original message #25", fromUser: { id: 200500, name: "Fan" } },
    };
    render(
      <QueryClientProvider client={qc}>
        <MessageList {...baseProps} messages={msgs} />
      </QueryClientProvider>,
    );

    const scroller = document.querySelector(".overflow-y-auto") as HTMLElement;
    const quoteBtn = screen.getByText("Original message #25").closest("button")!;
    fireEvent.click(quoteBtn);
    expect(document.activeElement).toBe(scroller);
    expect(document.querySelector('[data-msg-id="25"]')).toBeTruthy();
    expect(document.querySelector('[data-msg-id="500"]')).toBeNull();

    // End pressed inside an editable input inside the scroller must neither scroll nor preventDefault.
    const innerInput = document.createElement("input");
    scroller.appendChild(innerInput);
    scroller.scrollTop = 1234;
    const ev = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
    innerInput.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(scroller.scrollTop).toBe(1234);
    expect(document.querySelector('[data-msg-id="500"]')).toBeNull();
    innerInput.remove();
  });
});
