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

function readKeys(): string[] {
  const raw = window.localStorage.getItem("chatterly-rq-cache");
  if (!raw) return [];
  const parsed = JSON.parse(raw) as { clientState?: { queries?: Array<{ queryKey: unknown[] }> } };
  return (parsed.clientState?.queries ?? []).map((q) => JSON.stringify(q.queryKey));
}

describe("Providers multi-window persisted RQ cache merge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("preserves Window A's newly-persisted queries when Window B persists its own slice", async () => {
    let qcA: QueryClient | null = null;
    let qcB: QueryClient | null = null;
    function CapA() { qcA = useQueryClient(); return null; }
    function CapB() { qcB = useQueryClient(); return null; }

    // Both windows boot simultaneously with empty storage; wait for async restore to subscribe.
    render(<Providers><CapA /></Providers>);
    render(<Providers><CapB /></Providers>);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(qcA).not.toBeNull();
    expect(qcB).not.toBeNull();

    // Window A (/inbox) loads fan and flushes.
    await act(async () => {
      qcA!.setQueryData(["fan", "900001", 100001], { id: 100001, name: "Fan A" });
      vi.advanceTimersByTime(3_000);
    });
    expect(readKeys()).toContain(JSON.stringify(["fan", "900001", 100001]));

    // Window B (/messages) writes only its own of-me query and flushes.
    await act(async () => {
      qcB!.setQueryData(["of-me", "900001"], { id: 900001, name: "Creator" });
      vi.advanceTimersByTime(3_000);
    });

    const keys = readKeys();
    expect(keys).toContain(JSON.stringify(["fan", "900001", 100001]));
    expect(keys).toContain(JSON.stringify(["of-me", "900001"]));
  });
});
