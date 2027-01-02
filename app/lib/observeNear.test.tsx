import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

import { MessageList } from "@/components/chat/MessageList";
import { observeNear } from "@/lib/observeNear";
import type { OFMessage } from "@/lib/relay";

let lastOpts: IntersectionObserverInit | undefined;
let lastCb: IntersectionObserverCallback | null = null;

class MockIO {
  constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
    lastCb = cb;
    lastOpts = opts;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  lastOpts = undefined;
  lastCb = null;
});

describe("observeNear and ChatGif aspect-ratio stability", () => {
  it("passes the nearest overflow-y auto/scroll ancestor as IntersectionObserver root", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    const child = document.createElement("div");
    scroller.appendChild(child);
    document.body.appendChild(scroller);

    const cb = vi.fn();
    const stop = observeNear(child, 300, cb);
    expect(lastOpts?.root).toBe(scroller);
    expect(lastOpts?.rootMargin).toBe("300px 0px");
    stop();
    scroller.remove();
  });

  it("uses the last entry of a batched [true, false] callback so element ends unloaded", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const el = document.createElement("div");
    document.body.appendChild(el);
    const cb = vi.fn();
    const stop = observeNear(el, 200, cb);

    lastCb?.(
      [
        { isIntersecting: true } as IntersectionObserverEntry,
        { isIntersecting: false } as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    stop();
    el.remove();
  });

  it("reports near at once where IntersectionObserver does not exist", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const cb = vi.fn();
    observeNear(document.createElement("div"), 200, cb)();
    expect(cb.mock.calls).toEqual([[true]]);
  });

  it("ChatGif stores aspectRatio on load and preserves it after off-screen unload", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msg: OFMessage = {
      id: 701,
      text: "",
      createdAt: "2026-12-20T12:00:00Z",
      fromUser: { id: 99 },
      media: [],
      giphyId: "portraitgif",
    };

    const { container } = render(
      <QueryClientProvider client={qc}>
        <MessageList
          messages={[msg]}
          ownerUserId={1}
          accountId="acc1"
          isLoading={false}
          isError={false}
          hasOlder={false}
          loadingOlder={false}
          onLoadOlder={() => {}}
          onRetry={() => {}}
        />
      </QueryClientProvider>,
    );

    // Enter viewport
    act(() => {
      lastCb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    const img = container.querySelector('img[alt="GIF"]') as HTMLImageElement;
    expect(img).not.toBeNull();
    Object.defineProperty(img, "naturalWidth", { value: 270, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 480, configurable: true });
    fireEvent.load(img);

    const anchor = container.querySelector('a[href*="portraitgif"]') as HTMLAnchorElement;
    expect(parseFloat(anchor.style.aspectRatio)).toBeCloseTo(270 / 480);

    // Leave viewport -> img unmounts, anchor keeps exact aspectRatio (no height jump)
    act(() => {
      lastCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector('img[alt="GIF"]')).toBeNull();
    expect(parseFloat(anchor.style.aspectRatio)).toBeCloseTo(270 / 480);
  });
});
