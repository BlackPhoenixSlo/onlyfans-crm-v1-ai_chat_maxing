import { describe, it, expect, vi, afterEach } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = vi.fn().mockResolvedValue({ count: 2, since_hours: 24, list: [] });

vi.mock("@/lib/relay", () => ({
  relay: {
    get: (...args: unknown[]) => getMock(...args),
    delete: vi.fn().mockResolvedValue({ ok: true, deleted: 0 }),
  },
}));

vi.mock("@/hooks/useDeferredMount", () => ({
  useDeferredMount: () => true,
}));

import { ErrorBadge } from "./ErrorBadge";

function mockViewport(matchesDesktop: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(min-width: 1024px)" ? matchesDesktop : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

afterEach(() => {
  getMock.mockClear();
});

describe("ErrorBadge viewport gating", () => {
  it("does not poll /admin/errors on viewports < 1024px where the badge is hidden", async () => {
    mockViewport(false);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ErrorBadge />
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(getMock).not.toHaveBeenCalled();
  });

  it("polls /admin/errors on desktop viewports >= 1024px", async () => {
    mockViewport(true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ErrorBadge />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(getMock).toHaveBeenCalledWith("/admin/errors?since_hours=24&limit=50");
    });
  });
});
