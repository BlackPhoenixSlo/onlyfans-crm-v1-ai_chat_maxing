import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Handler = (env: unknown, rawType?: string) => void;
const handlers = new Map<string, Set<Handler>>();

vi.mock("@/lib/events", () => ({
  eventBus: {
    on(type: string, fn: Handler) {
      let set = handlers.get(type);
      if (!set) { set = new Set(); handlers.set(type, set); }
      set.add(fn);
      return () => set!.delete(fn);
    },
  },
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ accountId: null, scope: { kind: "all" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acc1" }],
}));
vi.mock("@/hooks/useNotificationSettings", () => ({
  useNotificationSettings: () => ({
    settings: {
      enabled: true,
      osPing: false,
      toast: { message: true, purchases: true, tip: true, subscribed: true, mentioned: true, commented: true, favorited: true },
      bubble: { message: false, purchases: true, tip: true, subscribed: false, mentioned: false, commented: false, favorited: false },
    },
  }),
}));
vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn().mockResolvedValue({ id: 999 }) },
}));

import { NotificationToaster } from "./NotificationToaster";

describe("NotificationToaster timer cleanup guard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    handlers.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.runAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clears dismiss timers for evicted toasts past MAX_TOASTS_VISIBLE (6)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    render(
      <QueryClientProvider client={qc}>
        <NotificationToaster />
      </QueryClientProvider>,
    );

    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const batch = Array.from({ length: 20 }, (_, i) => ({
      id: `toast-burst-${i}`,
      type: "tip",
      text: `Fan ${i} tipped $5`,
      fromUser: { id: 1000 + i, name: `Fan ${i}` },
      createdAt: new Date().toISOString(),
    }));

    act(() => {
      handlers.get("toasts")?.forEach((fn) => fn({ __account_id: "acc1", toasts: batch }));
    });

    // Drain 0ms RQ notify ticks; only the <=6 active 8s dismiss timers should remain.
    act(() => { vi.advanceTimersByTime(1); });
    expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(14);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(6);
  });
});
