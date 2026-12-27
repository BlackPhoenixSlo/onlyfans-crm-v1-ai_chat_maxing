import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/components/chat/ChatList", () => ({
  ChatList: () => <div data-testid="chat-list" />,
}));
vi.mock("@/components/chat/ChatSurface", () => ({
  ChatSurface: () => <div data-testid="chat-surface" />,
}));
vi.mock("@/components/inbox/AccountRoster", () => ({
  AccountRoster: () => <div data-testid="account-roster" />,
}));
vi.mock("@/hooks/useInboxRealtime", () => ({
  useInboxRealtime: () => {},
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [],
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: { kind: "all" } }),
}));
vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn() },
}));

import InboxPage from "./page";

describe("InboxPage AccountRoster viewport gate", () => {
  afterEach(cleanup);

  it("mounts AccountRoster only at >=1024px (absent at 1023, present at 1024)", () => {
    let width = 1023;
    const listeners = new Set<{ query: string; fn: (e: MediaQueryListEvent) => void }>();
    const evalQuery = (q: string) => {
      const m = q.match(/min-width:\s*(\d+)px/);
      return m ? width >= Number(m[1]) : false;
    };
    const orig = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      get matches() {
        return evalQuery(q);
      },
      media: q,
      addEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
        listeners.add({ query: q, fn });
      },
      removeEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
        for (const item of listeners) {
          if (item.query === q && item.fn === fn) listeners.delete(item);
        }
      },
    }));

    const setWidth = (next: number) => {
      width = next;
      act(() => {
        for (const item of listeners) {
          item.fn({ matches: evalQuery(item.query), media: item.query } as MediaQueryListEvent);
        }
      });
    };

    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <InboxPage />
        </QueryClientProvider>,
      );

      expect(screen.queryByTestId("account-roster")).toBeNull();

      setWidth(1024);
      expect(screen.getByTestId("account-roster")).toBeInTheDocument();

      setWidth(1023);
      expect(screen.queryByTestId("account-roster")).toBeNull();
    } finally {
      window.matchMedia = orig;
    }
  });
});
