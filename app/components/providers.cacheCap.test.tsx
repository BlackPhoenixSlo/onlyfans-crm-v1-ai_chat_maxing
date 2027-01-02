import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

vi.mock("@/contexts/UserContext", () => ({
  UserProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/ChatterContext", () => ({
  ChatterProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  EmployeeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/contexts/ScopeContext", () => ({
  ScopeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/errorReporter", () => ({ installGlobalErrorHandlers: vi.fn() }));
vi.mock("@/lib/registerImageSW", () => ({ registerImageSW: vi.fn() }));
vi.mock("@/lib/perfLog", () => ({ perfBoot: vi.fn() }));

import Providers from "./providers";

describe("Providers QueryCache cap and 0 per-query 7d GC timers", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("arms zero >=1d GC timers and caps inactive of-user queries under Providers", async () => {
    let qcRef: QueryClient | null = null;
    function Capture() {
      qcRef = useQueryClient();
      return null;
    }

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    render(
      <Providers>
        <Capture />
      </Providers>,
    );
    expect(qcRef).not.toBeNull();
    const qc = qcRef!;
    setTimeoutSpy.mockClear();

    await act(async () => {
      for (let i = 0; i < 120; i++) {
        qc.setQueryData(["of-user", "a", i], { id: i });
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    const longGcTimers = setTimeoutSpy.mock.calls.filter(([, delay]) => Number(delay) >= 24 * 3600 * 1000);
    expect(longGcTimers).toHaveLength(0);
    expect(qc.getQueryCache().findAll({ queryKey: ["of-user"] }).length).toBeLessThanOrEqual(80);
  });
});
