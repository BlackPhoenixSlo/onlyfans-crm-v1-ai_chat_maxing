import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { DEFAULT_NOTIF_SETTINGS, type NotifSettings } from "@/lib/notifSettings";

type Handler = (env: unknown) => void;
const { handlers, relayGet } = vi.hoisted(() => ({
  handlers: new Map<string, Set<Handler>>(),
  relayGet: vi.fn(),
}));

const SETTINGS: NotifSettings = {
  ...DEFAULT_NOTIF_SETTINGS,
  enabled: true,
  osPing: false,
  toast: { ...DEFAULT_NOTIF_SETTINGS.toast, favorited: true },
};

vi.mock("@/lib/events", () => ({
  eventBus: {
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

vi.mock("@/hooks/useNotificationSettings", () => ({
  useNotificationSettings: () => ({ settings: SETTINGS }),
}));

vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ accountId: "500" }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [],
}));

vi.mock("@/lib/relay", () => ({
  proxyImage: (url: string | null | undefined) => url ?? null,
  relay: { get: (...args: unknown[]) => relayGet(...args) },
}));

import { NotificationToaster } from "@/components/NotificationToaster";
import { wipeIdentityStorage } from "@/contexts/UserContext";

function fireLike(id: string, username: string) {
  act(() => {
    for (const fn of handlers.get("toasts") ?? []) {
      fn({
        __account_id: "500",
        toasts: [
          {
            id,
            type: "favorited",
            text: `<a href="https://onlyfans.com/${username}">Fan</a> liked your post`,
          },
        ],
      });
    }
  });
}

describe("NotificationToaster username resolution via React Query ['of-user'] cache", () => {
  beforeEach(() => {
    window.localStorage.clear();
    relayGet.mockReset();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("reuses ['of-user'] cache within a session and does not leak stale ids across a fresh QueryClient", async () => {
    relayGet.mockResolvedValueOnce({ id: 8801, name: "Alice", username: "alicefan" });

    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = render(
      <QueryClientProvider client={qc1}>
        <NotificationToaster />
      </QueryClientProvider>,
    );

    fireLike("u-toast-1", "alicefan");
    await waitFor(() => {
      expect(first.container.querySelector('a[href="/chat/500/8801"]')).not.toBeNull();
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    expect(qc1.getQueryData(["of-user", "500", 8801])).toMatchObject({ id: 8801, username: "alicefan" });

    // Second toast for the same username in the same QueryClient hits ['of-user'] with no extra fetch.
    fireLike("u-toast-2", "AliceFan");
    await waitFor(() => {
      expect(first.container.querySelectorAll('a[href="/chat/500/8801"]').length).toBeGreaterThanOrEqual(2);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);
    first.unmount();

    // Fresh QueryClient (logout/reload): must NOT reuse a module-level username map; recovers from server.
    relayGet.mockResolvedValueOnce({ id: 8802, name: "Alice2", username: "alicefan" });
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const second = render(
      <QueryClientProvider client={qc2}>
        <NotificationToaster />
      </QueryClientProvider>,
    );

    fireLike("u-toast-3", "alicefan");
    await waitFor(() => {
      expect(second.container.querySelector('a[href="/chat/500/8802"]')).not.toBeNull();
    });
    expect(relayGet).toHaveBeenCalledTimes(2);
    expect(qc2.getQueryData(["of-user", "500", 8802])).toMatchObject({ id: 8802, username: "alicefan" });
  });

  it("drops a username lookup that answers after an identity wipe", async () => {
    let answer!: (u: unknown) => void;
    relayGet.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><NotificationToaster /></QueryClientProvider>);
    fireLike("u-toast-9", "oldloginfan");
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(1));

    await act(async () => {
      qc.clear();
      wipeIdentityStorage();
      answer({ id: 8809, name: "Old", username: "oldloginfan" });
    });
    expect(qc.getQueryCache().findAll({ queryKey: ["of-user"] })).toHaveLength(0);
  });
});
