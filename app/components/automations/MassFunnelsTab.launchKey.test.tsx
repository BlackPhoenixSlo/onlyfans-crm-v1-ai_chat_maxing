import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";

const postSpy = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
const getSpy = vi.fn(async (path: string, ctx?: { accountId?: string }) => {
  if (path.includes("/api/of/v2/lists")) {
    if (ctx?.accountId === "acctA") {
      return {
        list: [
          { id: 101, name: "MASSPPVEXCLUDE", type: "custom" },
          { id: 102, name: "VIP-A", type: "custom" },
        ],
      };
    }
    return {
      list: [{ id: 201, name: "MASSPPVEXCLUDE", type: "custom" }],
    };
  }
  return [];
});

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: (...a: unknown[]) => getSpy(String(a[0]), a[1] as { accountId?: string }),
      post: (...a: unknown[]) => postSpy(...a),
    },
  };
});
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1 } }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "acctA", nickname: "Alice", color: "#fff" },
    { id: "acctB", nickname: "Bella", color: "#fff" },
  ],
}));
vi.mock("@/hooks/useFunnels", () => ({
  useFunnels: () => ({
    data: [{ id: 7, name: "Opener", description: null, opening_message: "hey babe", step_count: 1 }],
    isLoading: false,
    isError: false,
  }),
  useDeleteFunnel: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useFunnel: () => ({ data: null }),
  useCreateFunnel: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateFunnel: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useFunnelMedia: () => ({ data: {} }),
  useSetFunnelMedia: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useAutomations", () => ({
  useAutomationRules: () => ({
    data: [{ id: 1, kind: "reply_mass_funnel", is_enabled: true, every_seconds: 120 }],
  }),
  useCreateRule: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateRule: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

import { MassFunnelsTab } from "@/components/automations/FunnelEditor";

afterEach(() => {
  cleanup();
  postSpy.mockClear();
  getSpy.mockClear();
  vi.restoreAllMocks();
});

describe("MassFunnelsTab launch panel account switch (B38)", () => {
  it("resets list selections and re-seeds MASSPPVEXCLUDE when switching accountId", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);

    const { rerender } = renderWithProviders(<MassFunnelsTab accountId="acctA" />);

    // Open FunnelLaunchPanel on acctA
    fireEvent.click(screen.getByRole("button", { name: /▶ Start$/i }));

    // Wait for acctA's lists to load and pick VIP-A (id 102) into includes
    const vipButtons = await screen.findAllByRole("button", { name: "VIP-A" });
    fireEvent.click(vipButtons[0]);

    // Switch model to acctB while the launch panel stays open
    rerender(<MassFunnelsTab accountId="acctB" />);

    // Wait for acctB's MASSPPVEXCLUDE list to load
    await waitFor(() =>
      expect(getSpy).toHaveBeenCalledWith(
        expect.stringContaining("/api/of/v2/lists"),
        expect.objectContaining({ accountId: "acctB" }),
      ),
    );
    await screen.findAllByRole("button", { name: "MASSPPVEXCLUDE" });

    // Launch on acctB
    fireEvent.click(screen.getByRole("button", { name: /Start funnel/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));

    const [, body, ctx] = postSpy.mock.calls[0] as [
      string,
      { user_lists: string[]; excluded_user_lists: string[] },
      { accountId: string },
    ];
    expect(ctx.accountId).toBe("acctB");
    expect(body.user_lists).not.toContain("102");
    expect(body.excluded_user_lists).not.toContain("101");
    expect(body.excluded_user_lists).toContain("201");
  });
});
