import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient } from "@tanstack/react-query";

import { renderWithProviders } from "@/test-utils";
import type { FunnelSummary } from "@/hooks/useFunnels";

const postSpy = vi.fn(async () => ({}));
const getSpy = vi.fn(async (path: string) => {
  if (path.includes("/api/of/v2/lists")) {
    return {
      list: [
        { id: 101, name: "VIPs", type: "custom", usersCount: 12 },
        { id: 102, name: "MASSPPVEXCLUDE", type: "custom", usersCount: 5 },
      ],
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
      get: (...a: unknown[]) => getSpy(String(a[0])),
      post: (...a: unknown[]) => postSpy(...(a as [])),
    },
  };
});
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1 } }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acct1", nickname: "A", color: "#fff" }],
}));
vi.mock("@/hooks/useAllModelsInclude", () => ({
  useAllModelsInclude: () => ({ isIncluded: () => true, toggle: vi.fn() }),
}));
vi.mock("@/hooks/useVaultMedia", () => ({
  useVaultLists: () => ({ data: { list: [] }, isLoading: false }),
}));
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));

import { FunnelLaunchPanel } from "@/components/automations/FunnelLaunchPanel";
import { PremadeForm } from "@/components/compose/PremadeComposer";

const FUNNEL: FunnelSummary = {
  id: 7,
  name: "Test Funnel",
  description: null,
  opening_message: "hey babe",
  step_count: 1,
};

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  getSpy.mockClear();
  postSpy.mockClear();
  vi.restoreAllMocks();
});

describe("Exclude controls offer custom lists only (B37)", () => {
  it("FunnelLaunchPanel offers custom lists only under Exclude (no All fans / Following)", async () => {
    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
    );

    await waitFor(() => expect(screen.getAllByRole("button", { name: "VIPs" }).length).toBeGreaterThan(0));

    const excludeHeading = screen.getByText(/^Exclude$/i);
    const excludeSection = excludeHeading.parentElement!;
    expect(within(excludeSection).queryByRole("button", { name: /All fans/i })).toBeNull();
    expect(within(excludeSection).queryByRole("button", { name: /Following/i })).toBeNull();
    expect(within(excludeSection).getByRole("button", { name: "VIPs" })).toBeTruthy();

    // Include section STILL offers All fans and Following
    const includeHeading = screen.getByText(/Send to \(include\)/i);
    const includeSection = includeHeading.parentElement!;
    expect(within(includeSection).getByRole("button", { name: /All fans/i })).toBeTruthy();
    expect(within(includeSection).getByRole("button", { name: /Following/i })).toBeTruthy();
  });

  it("PremadeForm never puts system audiences into excluded_user_lists while still allowing custom list excludes", async () => {
    const onComposePayload = vi.fn();
    renderWithProviders(
      <PremadeForm
        kind="mass_premade"
        forcedAccountId="acct1"
        onComposePayload={onComposePayload}
      />,
    );

    // Open the per-row audience section if collapsed
    const audienceToggle = screen.queryByRole("button", { name: /Audience/i });
    if (audienceToggle) fireEvent.click(audienceToggle);

    await waitFor(() => expect(screen.getByRole("button", { name: /All fans/i })).toBeTruthy());

    // Click "All fans" (default included) — previously cycled into -exclude!
    const allFansBtn = screen.getByRole("button", { name: /All fans/i });
    fireEvent.click(allFansBtn);
    // Click "Following" twice — must toggle include on then off, never exclude
    const followingBtn = screen.getByRole("button", { name: /Following/i });
    fireEvent.click(followingBtn);
    fireEvent.click(followingBtn);

    fireEvent.change(screen.getByPlaceholderText(/Broadcast text/i), {
      target: { value: "hi everyone" },
    });
    fireEvent.click(screen.getByRole("button", { name: /use in rule/i }));

    expect(onComposePayload).toHaveBeenCalledTimes(1);
    const payload = onComposePayload.mock.calls[0][0] as { messages: Array<Record<string, unknown>> };
    const exc = (payload.messages[0].excluded_user_lists as string[] | undefined) ?? [];
    expect(exc).not.toContain("fans");
    expect(exc).not.toContain("following");
  });

  it("PremadeForm hands back a rule's saved excludes, built-in names included", async () => {
    const onComposePayload = vi.fn();
    renderWithProviders(
      <PremadeForm
        kind="mass_premade"
        forcedAccountId="acct1"
        initialPayload={{
          messages: [
            {
              text: "saved blast",
              user_lists: ["following"],
              excluded_user_lists: ["fans", "102"],
            },
          ],
        }}
        onComposePayload={onComposePayload}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /use in rule/i }));
    expect(onComposePayload).toHaveBeenCalledTimes(1);
    const payload = onComposePayload.mock.calls[0][0] as { messages: Array<Record<string, unknown>> };
    expect(payload.messages[0].excluded_user_lists).toEqual(["fans", "102"]);
  });

  it("FunnelLaunchPanel shows loading/error state and disables Start until lists finish loading", async () => {
    let resolveLists!: (v: { hasMore: boolean; list: Array<{ id: number; name: string; type: string; usersCount: number }> }) => void;
    getSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLists = resolve;
        }),
    );

    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
    );

    expect(screen.getByText("Loading lists…")).toBeInTheDocument();
    expect(screen.queryByText("No custom lists.")).toBeNull();
    const startBtn = screen.getByRole("button", { name: /Start funnel/i });
    expect(startBtn).toBeDisabled();

    resolveLists({
      hasMore: false,
      list: [{ id: 102, name: "MASSPPVEXCLUDE", type: "custom", usersCount: 5 }],
    });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    expect(screen.queryByText("Loading lists…")).toBeNull();

    cleanup();

    getSpy.mockRejectedValueOnce(new Error("OF lists 500"));
    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
    );

    expect(await screen.findByText(/Couldn't load lists, MASSPPVEXCLUDE is not excluded/i)).toBeInTheDocument();
    expect(screen.queryByText("No custom lists.")).toBeNull();
    expect(screen.getByRole("button", { name: /Start funnel/i })).toBeDisabled();

    // Retry recovers from a first-load error without reopening the panel
    const retryBtn = screen.getByRole("button", { name: /Retry/i });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: /Start funnel/i })).not.toBeDisabled());
    expect(within(screen.getByText(/^Exclude$/i).parentElement!).getByRole("button", { name: "MASSPPVEXCLUDE" })).toBeTruthy();
  });

  it("FunnelLaunchPanel offers the cached lists, still with MASSPPVEXCLUDE ticked, when a stale refetch fails", async () => {
    getSpy.mockRejectedValueOnce(new Error("OF lists 502"));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    client.setQueryData(
      ["fan-lists", "acct1"],
      [
        { id: 101, name: "MASSPPVEXCLUDE", type: "custom", usersCount: 5 },
        { id: 102, name: "VIPs", type: "custom", usersCount: 12 },
      ],
      { updatedAt: Date.now() - 10 * 60_000 },
    );

    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
      client,
    );

    // The operator must say so before a send goes out on lists that may be old.
    const useCached = await screen.findByRole("button", { name: "Use the last known lists" });
    expect(screen.getByRole("button", { name: /Start funnel/i })).toBeDisabled();
    fireEvent.click(useCached);

    const excludeSection = screen.getByText(/^Exclude$/i).parentElement!;
    expect(within(excludeSection).getByRole("button", { name: "MASSPPVEXCLUDE" })).toBeTruthy();
    expect(within(excludeSection).getByRole("button", { name: "VIPs" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    const startBtn = screen.getByRole("button", { name: /Start funnel/i });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(startBtn);
    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
    expect((postSpy.mock.calls[0] as unknown[])[1]).toMatchObject({
      excluded_user_lists: ["101"],
    });
  });

  it("FunnelLaunchPanel waits for a stale refetch before seeding MASSPPVEXCLUDE and enabling Start", async () => {
    let resolveRefetch!: (v: { hasMore: boolean; list: Array<{ id: number; name: string; type: string; usersCount: number }> }) => void;
    getSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefetch = resolve;
        }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    // Stale cache (>5 min old) created BEFORE MASSPPVEXCLUDE existed
    client.setQueryData(
      ["fan-lists", "acct1"],
      [{ id: 102, name: "VIPs", type: "custom", usersCount: 12 }],
      { updatedAt: Date.now() - 10 * 60_000 },
    );

    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
      client,
    );

    // Start stays disabled while the stale refetch is in flight (guards isFetching + excludesSeeded)
    const startBtn = screen.getByRole("button", { name: /Start funnel/i });
    expect(startBtn).toBeDisabled();

    resolveRefetch({
      hasMore: false,
      list: [
        { id: 102, name: "VIPs", type: "custom", usersCount: 12 },
        { id: 101, name: "MASSPPVEXCLUDE", type: "custom", usersCount: 5 },
      ],
    });

    await waitFor(() => expect(startBtn).not.toBeDisabled());
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(startBtn);
    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
    expect((postSpy.mock.calls[0] as unknown[])[1]).toMatchObject({
      excluded_user_lists: ["101"],
    });
  });

  it("FunnelLaunchPanel distinguishes offline paused pending from no-account disabled", () => {
    // No account selected: must NOT show "Loading lists…" (guards `accountId &&`)
    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId={null} onClose={vi.fn()} />,
    );
    expect(screen.queryByText("Loading lists…")).toBeNull();
    expect(screen.getByRole("button", { name: /Start funnel/i })).toBeDisabled();
    cleanup();

    // Offline (paused query, isPending=true, isLoading=false): shows "Loading lists…" (guards `isPending`)
    onlineManager.setOnline(false);
    renderWithProviders(
      <FunnelLaunchPanel funnel={FUNNEL} accountId="acct1" onClose={vi.fn()} />,
    );
    expect(screen.getByText("Loading lists…")).toBeInTheDocument();
    expect(screen.queryByText("No custom lists.")).toBeNull();
    expect(screen.getByRole("button", { name: /Start funnel/i })).toBeDisabled();
  });
});
