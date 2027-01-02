import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { relayGet } = vi.hoisted(() => {
  process.env.TZ = "America/New_York";
  return { relayGet: vi.fn() };
});
vi.mock("@/lib/relay", () => ({
  relay: { get: relayGet, post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  proxyImage: (u: string) => u,
  proxyScrubFrame: (u: string) => u,
}));

vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({
    data: { id: 7, tags: [], custom_nickname: null, notes: null, lifetime_spend_cents: 0 },
    isLoading: false,
    update: { mutate: vi.fn(), isPending: false },
  }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "Model Alpha" }));
vi.mock("@/hooks/useMassExclude", () => ({
  useMassExclude: () => ({ isOn: false, isLoading: false, toggle: { mutate: vi.fn(), isPending: false } }),
}));
vi.mock("@/hooks/useCatalog", () => ({
  useAiChatterSessions: () => ({ data: { offers: [] } }),
  useCancelOffer: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("./PersonaClaims", () => ({ PersonaClaims: () => null }));

import { FanDrawer } from "./FanDrawer";

const CHAT = {
  withUser: { id: 7, name: "Fan Seven", username: "fan7", avatar: null, displayName: "", notice: "" },
} as never;

describe("FanDrawer OF call guards", () => {
  let ioCallback: IntersectionObserverCallback | null = null;
  const origIO = globalThis.IntersectionObserver;

  beforeEach(() => {
    ioCallback = null;
    const twoHoursAgoUtc = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    relayGet.mockReset();
    relayGet.mockImplementation((path: string) => {
      if (path.includes("/ppv-history")) {
        return Promise.resolve({
          items: [{ transaction_id: 1, message_id: 10, price_cents: 2500, purchased_at: twoHoursAgoUtc }],
          summary: {
            count: 1, max_cents: 2500, avg_cents: 2500,
            tips_cents: 2000, messages_cents: 2500, posts_cents: 0,
            total_cents: 4500, last_purchase_at: twoHoursAgoUtc,
          },
        });
      }
      if (path.includes("/users/")) {
        return Promise.resolve({ id: 7, displayName: "Fan Seven", notice: "" });
      }
      return Promise.resolve({ list: [], hasMore: false });
    });
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = "";
      thresholds = [];
    } as unknown as typeof IntersectionObserver;
  });

  afterEach(() => {
    cleanup();
    globalThis.IntersectionObserver = origIO;
  });

  it("skips OF /payouts/transactions, renders UTC Last purchase & spend, and defers /chats/{id}/media until scroll", async () => {
    expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(300);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    render(<FanDrawer open onClose={vi.fn()} accountId="555001" fanId={7} chat={CHAT} />, { wrapper: Wrap });

    await waitFor(() =>
      expect(relayGet.mock.calls.some(([p]) => String(p).includes("/ppv-history"))).toBe(true),
    );
    await waitFor(() => {
      const lpStat = screen.getByText("Last purchase").nextElementSibling;
      expect(lpStat?.textContent).toBe("2h ago");
      const spendStat = screen.getByText("Lifetime spend").nextElementSibling;
      expect(spendStat?.textContent).toBe("$45.00");
    });

    const pathsBefore = relayGet.mock.calls.map(([p]) => String(p));
    expect(pathsBefore.some((p) => p.includes("/payouts/transactions"))).toBe(false);
    expect(pathsBefore.some((p) => p.includes("/chats/7/media"))).toBe(false);

    // Scrolling near the bottom gallery triggers both /chats/7/media calls.
    expect(ioCallback).not.toBeNull();
    act(() => {
      ioCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await waitFor(() => {
      const mediaCalls = relayGet.mock.calls.filter(([p]) => String(p).includes("/chats/7/media"));
      expect(mediaCalls.length).toBe(2);
    });
  });

  it("Last purchase and spend come from the ledger only, ignoring a cached OF payout feed", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["last-purchases", "555001"], [
      { amount: 999, createdAt: new Date().toISOString(), user: { id: 7 } },
    ]);
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    render(<FanDrawer open onClose={vi.fn()} accountId="555001" fanId={7} chat={CHAT} />, { wrapper: Wrap });

    await waitFor(() => {
      expect(screen.getByText("Last purchase").nextElementSibling?.textContent).toBe("2h ago");
      expect(screen.getByText("Lifetime spend").nextElementSibling?.textContent).toBe("$45.00");
    });
  });

  it("switching fans hides the gallery again without fetching the next fan's media", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { rerender } = render(
      <FanDrawer open onClose={vi.fn()} accountId="555001" fanId={7} chat={CHAT} />, { wrapper: Wrap },
    );
    await waitFor(() => expect(ioCallback).not.toBeNull());
    act(() => {
      ioCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await waitFor(() =>
      expect(relayGet.mock.calls.filter(([p]) => String(p).includes("/chats/7/media")).length).toBe(2),
    );

    rerender(<FanDrawer open onClose={vi.fn()} accountId="555001" fanId={8} chat={CHAT} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(relayGet.mock.calls.filter(([p]) => String(p).includes("/chats/8/media")).length).toBe(0);
  });

  it("clicking Refresh gallery enables and fetches /chats/{id}/media before scroll", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    render(<FanDrawer open onClose={vi.fn()} accountId="555001" fanId={7} chat={CHAT} />, { wrapper: Wrap });

    await waitFor(() =>
      expect(relayGet.mock.calls.some(([p]) => String(p).includes("/ppv-history"))).toBe(true),
    );
    expect(relayGet.mock.calls.some(([p]) => String(p).includes("/chats/7/media"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Refresh gallery" }));
    await waitFor(() => {
      const mediaCalls = relayGet.mock.calls.filter(([p]) => String(p).includes("/chats/7/media"));
      expect(mediaCalls.length).toBe(2);
      expect(mediaCalls.map((c) => c[3])).toEqual([{ refresh: true }, { refresh: true }]);
    });
  });
});
