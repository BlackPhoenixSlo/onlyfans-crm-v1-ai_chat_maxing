import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

import { MessageList } from "@/components/chat/MessageList";
import type { OFMessage } from "@/lib/relay";

class IOStub {
  constructor(private cb: IntersectionObserverCallback) {}
  observe() {
    this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", IOStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe("chat thumbnail URL guards", () => {
  it("fetches chat media tiles through /admin/img/thumb", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(["x"], { type: "image/jpeg" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:thumb-1";
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msg: OFMessage = {
      id: 501,
      text: "hi",
      createdAt: "2026-12-20T12:00:00Z",
      fromUser: { id: 99 },
      mediaCount: 1,
      media: [
        {
          id: 900101,
          type: "photo",
          canView: true,
          files: { source: { url: "https://cdn2.onlyfans.com/pic.jpg?sig=1" } },
        },
      ],
    };

    render(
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

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const firstUrl = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(firstUrl).toContain("/admin/img/thumb?");
    expect(firstUrl).toMatch(/[?&]w=\d+/);
  });

  it("uses full giphy.gif at DPR 3 for compact chat GIFs so retina is never blurrier than base", () => {
    Object.defineProperty(window, "devicePixelRatio", { value: 3, configurable: true });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const msg: OFMessage = {
      id: 502,
      text: "",
      createdAt: "2026-12-20T12:00:00Z",
      fromUser: { id: 99 },
      media: [],
      giphyId: "gifxyz",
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
    const img = container.querySelector('img[alt="GIF"]');
    expect(img?.getAttribute("src")).toBe("https://media.giphy.com/media/gifxyz/giphy.gif");
  });
});
