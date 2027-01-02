import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const revenueCalls: string[] = [];

function todayIsoDay(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn((path: string) => {
      if (path.startsWith("/admin/stats/revenue")) {
        revenueCalls.push(path);
        const day = todayIsoDay();
        return Promise.resolve({
          rows: [
            {
              day,
              kind: null,
              total_cents: 10_000,
              count: 3,
              by_kind: [
                { kind: "ppv_message", total_cents: 6_000, count: 1 },
                { kind: "tip", total_cents: 2_500, count: 1 },
                { kind: "subscription", total_cents: 1_500, count: 1 },
              ],
            },
          ],
        });
      }
      return Promise.resolve({ per_model: [] });
    }),
  },
}));

vi.mock("@/hooks/useStats", () => ({
  usePerModel: () => ({ data: { per_model: [] }, isLoading: false }),
}));

import TotalRevenueChart from "./TotalRevenueChart";
import CompetitorReports from "./CompetitorReports";

afterEach(() => {
  revenueCalls.length = 0;
});

describe("Home revenue query deduplication", () => {
  it("fires exactly 1 /admin/stats/revenue?group_by=day&by_kind=true call for TotalRevenueChart + CompetitorReports", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TotalRevenueChart />
        <CompetitorReports />
      </QueryClientProvider>,
    );

    // TotalRevenueChart displays gross $100.00; CompetitorReports defaults to net ($80.00 = $100 * 0.8)
    await waitFor(() => {
      expect(screen.getAllByText(/\$100\.00/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/\$80\.00/).length).toBeGreaterThan(0);
    });

    expect(revenueCalls).toHaveLength(1);
    expect(revenueCalls[0]).toContain("group_by=day");
    expect(revenueCalls[0]).toContain("by_kind=true");
  });
});
