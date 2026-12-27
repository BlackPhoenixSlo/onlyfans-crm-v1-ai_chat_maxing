import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn().mockResolvedValue({
      spend: {
        "20001": {
          spend_cents: 12000,
          last_purchase_at: "2026-06-01T12:00:00Z",
          subscription_status: "active",
          expired_at: null,
        },
      },
    }),
  },
}));

import { useFanSpend } from "./useFanSpend";
import type { OFChatItem } from "@/lib/relay";

const ROWS: OFChatItem[] = [
  {
    __accountId: "10001",
    withUser: { id: 20001, name: "Fan 1-01" },
  } as OFChatItem,
];

describe("useFanSpend render stability", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("does not enter an infinite re-render loop after spend data resolves", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    let renders = 0;
    const { result, unmount } = renderHook(
      () => {
        renders += 1;
        return useFanSpend(ROWS);
      },
      { wrapper },
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });

    expect(result.current.get("10001:20001")?.spend_cents).toBe(12000);
    expect(renders).toBeLessThan(10);
    unmount();
  });
});
