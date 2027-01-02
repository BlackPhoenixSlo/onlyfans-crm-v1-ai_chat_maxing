import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";

const { failState, emptySearch, topImport } = vi.hoisted(() => ({
  failState: { failTop: true, rejectImport: false },
  emptySearch: new URLSearchParams(),
  topImport: { count: 0 },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/messages",
  useSearchParams: () => emptySearch,
  useParams: () => ({}),
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn(async () => ({ rows: [], items: [], next_cursor: null })),
    post: vi.fn(async () => ({})),
  },
  proxyImage: () => "",
}));

// The page always renders under <UserProvider> (components/providers.tsx);
// PPV's MessagesFilters reads the roster through useRoster → useUser.
vi.mock("@/contexts/UserContext", () => ({
  useUser: () => ({ user: { user_id: "u1", username: "owner", is_admin: true }, loading: false }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [],
  useAccounts: () => ({ data: [], isLoading: false }),
}));

vi.mock("@/components/messages/TopPostsTab", () => {
  topImport.count += 1;
  if (failState.rejectImport) {
    const err = new Error("Loading chunk top-posts failed");
    err.name = "ChunkLoadError";
    throw err;
  }
  return {
    get default() {
      if (failState.failTop) {
        const err = new Error("Loading chunk top-posts failed");
        err.name = "ChunkLoadError";
        throw err;
      }
      return function MockTopPostsTab() {
        return <div data-testid="top-posts-ok">Top Posts Ready</div>;
      };
    },
  };
});

import { renderWithProviders } from "@/test-utils";
import { TabErrorBoundary } from "@/components/messages/TabErrorBoundary";
import MessagesPage from "./page";

beforeEach(() => {
  failState.failTop = true;
  failState.rejectImport = false;
  // Set cooldown so tryChunkReload() does not invoke jsdom's unimplemented location.reload.
  window.sessionStorage.setItem("chatterly:chunk-reload-attempted", String(Date.now()));
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/messages chunk failure resilience", () => {
  it("contains a failed tab chunk inside the local boundary without crashing the page", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      renderWithProviders(<MessagesPage />);
      const topBtn = screen.getByRole("button", { name: "Top Posts" });

      // Hover preload whose import itself rejects must not produce an unhandled rejection.
      failState.rejectImport = true;
      const importsBefore = topImport.count;
      fireEvent.mouseEnter(topBtn);
      await new Promise((r) => setTimeout(r, 20));
      expect(topImport.count).toBe(importsBefore + 1);
      expect(unhandled).not.toHaveBeenCalled();
      failState.rejectImport = false;

      // Clicking the broken tab shows the local inline alert with Reload page while keeping header + strip alive.
      fireEvent.click(topBtn);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load this tab.");
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Stuff");

      // Switching back to PPV clears the error boundary cleanly.
      fireEvent.click(screen.getByRole("button", { name: "PPV" }));
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      process.off("unhandledRejection", unhandled);
      errSpy.mockRestore();
    }
  });

  it("calls reload when user clicks Reload page on a chunk error, and resets state on non-chunk errors", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReload = vi.fn();
    let throwKind: "chunk" | "other" | null = "chunk";
    function Boom() {
      if (throwKind === "chunk") {
        const e = new Error("Loading chunk foo failed");
        e.name = "ChunkLoadError";
        throw e;
      }
      if (throwKind === "other") throw new Error("render boom");
      return <div data-testid="recovered">OK</div>;
    }

    try {
      const { rerender } = renderWithProviders(
        <TabErrorBoundary resetKey="a" onReload={onReload}>
          <Boom />
        </TabErrorBoundary>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
      expect(onReload).toHaveBeenCalledTimes(1);

      // Non-chunk error offers Retry which resets the boundary without reloading.
      throwKind = "other";
      rerender(
        <TabErrorBoundary resetKey="b" onReload={onReload}>
          <Boom />
        </TabErrorBoundary>,
      );
      throwKind = null;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.getByTestId("recovered")).toHaveTextContent("OK");
      expect(onReload).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("treats a plain Turbopack 'Failed to load chunk' Error as a chunk error (Reload page, not Retry)", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom(): never {
      throw new Error("Failed to load chunk /_next/static/chunks/abc.js from runtime for chunk app/page.js");
    }
    try {
      renderWithProviders(
        <TabErrorBoundary resetKey="a" onReload={vi.fn()}>
          <Boom />
        </TabErrorBoundary>,
      );
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("falls back to window.location.reload when no onReload is passed", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    function Boom(): never {
      const e = new Error("Loading chunk foo failed");
      e.name = "ChunkLoadError";
      throw e;
    }
    try {
      renderWithProviders(
        <TabErrorBoundary resetKey="a">
          <Boom />
        </TabErrorBoundary>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});
