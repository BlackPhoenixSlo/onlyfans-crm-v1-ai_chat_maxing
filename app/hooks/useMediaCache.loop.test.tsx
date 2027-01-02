import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn(() => new Promise(() => {})), post: vi.fn() },
}));

import { MediaCacheProvider, useMediaCache } from "./useMediaCache";

const ACCT = "70101";
const PAGE = 24;
const ITEMS = 21 * PAGE; // 504: one shared vault query scrolled 21 pages deep

describe("MediaCacheProvider over a deeply scrolled shared vault query", () => {
  afterEach(() => cleanup());

  it("settles and resolves the first loaded id with more than 500 items", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const pages = Array.from({ length: ITEMS / PAGE }, (_, p) => ({
      list: Array.from({ length: PAGE }, (_, i) => ({ id: p * PAGE + i + 1, type: "photo" })),
      hasMore: false,
    }));
    qc.setQueryData(["vault-media", ACCT, "all", null, "newest", ""], {
      pages,
      pageParams: pages.map((_, i) => i * PAGE),
    });

    let renders = 0;
    let first: unknown;
    let last: unknown;
    function Probe() {
      const cache = useMediaCache();
      renders += 1;
      if (renders > 60) throw new Error("render loop");
      first = cache.get(1);
      last = cache.get(ITEMS);
      return null;
    }

    render(
      <QueryClientProvider client={qc}>
        <MediaCacheProvider accountId={ACCT}><Probe /></MediaCacheProvider>
      </QueryClientProvider>,
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    expect(first).toMatchObject({ id: 1 });
    expect(last).toMatchObject({ id: ITEMS });
    expect(renders).toBeLessThan(10);
  });
});
