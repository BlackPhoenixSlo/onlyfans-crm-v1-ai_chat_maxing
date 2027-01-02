import { describe, it, expect, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = vi.fn().mockImplementation((url: string) =>
  Promise.resolve({
    count: 2,
    since_hours: 24,
    list: url.includes("include_details=false")
      ? []
      : [
          {
            id: 1,
            occurred_at: new Date().toISOString(),
            source: "browser",
            kind: "error",
            message: "Boom",
            stack: "Error: Boom\n at foo",
            url: "/inbox",
          },
        ],
  }),
);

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

  it("polls lightweight count-only /admin/errors while closed on desktop and loads details on open", async () => {
    mockViewport(true);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ErrorBadge />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(getMock).toHaveBeenCalledWith(
        "/admin/errors?since_hours=24&limit=50&include_details=false",
      );
    });
    expect(getMock).not.toHaveBeenCalledWith("/admin/errors?since_hours=24&limit=50");

    fireEvent.click(await screen.findByRole("button", { name: "Recent errors" }));
    await waitFor(() => {
      expect(getMock).toHaveBeenCalledWith("/admin/errors?since_hours=24&limit=50");
    });
    expect(await screen.findByText("Boom")).toBeTruthy();
  });
});
