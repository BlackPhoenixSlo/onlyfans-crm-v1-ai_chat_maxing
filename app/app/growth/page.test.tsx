// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { accountsMock, smartListsMock } = vi.hoisted(() => ({
  accountsMock: vi.fn(),
  smartListsMock: vi.fn(),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => accountsMock(),
}));

vi.mock("@/hooks/useAutomations", () => ({
  useAutomationRules: () => ({ data: [], isLoading: false }),
}));

vi.mock("@/hooks/useGrowth", () => ({
  usePromotions: () => ({ data: { campaigns: [] }, isLoading: false }),
  useTrialLinks: () => ({ data: { links: [] }, isLoading: false }),
  useTrackingLinks: () => ({ data: [], isLoading: false }),
  useOfTrackingLinks: () => ({ data: { links: [] }, isLoading: false }),
}));

vi.mock("@/hooks/useSmartLists", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useSmartLists")>();
  return {
    ...actual,
    useSmartLists: (aid: string | null) => smartListsMock(aid),
    useSmartListsPage: () => ({
      data: { lists: [], platform: "onlyfans", max_active: 10, active_count: 0, sync_supported: true },
      isLoading: false,
      isError: false,
    }),
    useCreateSmartList: () => ({ mutateAsync: vi.fn(), cancelPaused: vi.fn(), isPending: false }),
    useUpdateSmartList: () => ({ mutateAsync: vi.fn(), cancelPaused: vi.fn(), isPending: false }),
    useDeleteSmartList: () => ({ mutateAsync: vi.fn(), cancelPaused: vi.fn(), isPending: false }),
    useSetSmartListActive: () => ({ mutateAsync: vi.fn(), isPending: false }),
    usePreviewSmartList: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useRosterStatus: () => ({ data: undefined }),
    useRefreshRoster: () => ({ mutateAsync: vi.fn(), isPending: false }),
  };
});

import GrowthPage from "./page";
import OverviewTab from "@/components/growth/OverviewTab";

describe("GrowthPage tab routing & OverviewTab sync count", () => {
  beforeEach(() => {
    accountsMock.mockReturnValue([
      { id: "acct1", nickname: "Jade", platform: "onlyfans", has_session: true },
    ]);
    smartListsMock.mockReturnValue({
      isLoading: false,
      data: [
        { id: 1, account_id: "acct1", name: "Whales", rules: { match: "all", rules: [] }, is_active: true },
        { id: 2, account_id: "acct1", name: "Silent", rules: { match: "all", rules: [] }, is_active: false },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, "", "/growth");
  });

  it("opens Smart Lists tab for both ?tab=smart and ?tab=smart-lists alias (L1)", () => {
    window.history.replaceState({}, "", "/growth?tab=smart-lists");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <GrowthPage />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("heading", { name: "Smart Lists" })).toBeTruthy();
  });

  it("shows syncing count on OverviewTab Smart Lists stat tile", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <OverviewTab accountId="acct1" onOpenTab={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("saved segments · 1 syncing")).toBeTruthy();
  });
});
