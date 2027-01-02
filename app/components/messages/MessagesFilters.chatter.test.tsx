import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));

vi.mock("@/lib/relay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay")>()),
  relay: { get: (...a: unknown[]) => relayGet(...a) },
}));
vi.mock("@/contexts/UserContext", () => ({
  useUser: () => ({ user: null, loading: false }),
  useOptionalUser: () => ({ user: null, loading: false }),
}));
vi.mock("@/contexts/ChatterContext", () => ({
  useOptionalChatter: () => ({ chatter: { chatter_id: "c-1" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useActiveAccounts: () => [] }));

import MessagesFilters from "./MessagesFilters";

describe("MessagesFilters employee options", () => {
  afterEach(() => cleanup());

  it("a chatter-only session (no owner user) still lists the employees", async () => {
    relayGet.mockResolvedValue({
      employees: [
        { id: 3, display_name: "Ana", is_active: true },
        { id: 4, display_name: "Gone", is_active: false },
      ],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MessagesFilters
          accountId={null}
          onAccountChange={vi.fn()}
          employeeId={null}
          onEmployeeChange={vi.fn()}
          status={"all" as never}
          onStatusChange={vi.fn()}
          fanQuery=""
          onFanQueryChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole("option", { name: "Ana" })).toBeTruthy());
    expect(screen.queryByRole("option", { name: "Gone" })).toBeNull();
    expect(relayGet.mock.calls.filter(([p]) => String(p).startsWith("/admin/employees"))).toHaveLength(1);
  });
});
