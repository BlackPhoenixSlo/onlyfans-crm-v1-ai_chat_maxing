import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({ relay: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/contexts/UserContext", () => ({ useUser: () => ({ user: {} }) }));
vi.mock("@/contexts/ChatterContext", () => ({ useChatter: () => ({ chatter: null }) }));

import { VaultPicker } from "./VaultPicker";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const SNOWFLAKE_FOLDER = "951605470987055104";

describe("VaultPicker folder dropdown", () => {
  let client: QueryClient;

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }

  beforeEach(() => {
    window.localStorage.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    relayGet.mockReset();
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps exact Fansly string snowflake folder id without float64 rounding", async () => {
    relayGet.mockImplementation(async (url: string) => {
      if (url.includes("/vault/lists")) {
        return {
          list: [{ id: SNOWFLAKE_FOLDER, name: "VIP Videos", type: "custom", hasMedia: true, videosCount: 2, photosCount: 0, mediasCount: 2 }],
          hasMore: false,
        };
      }
      if (url.includes("/vault/media")) {
        return { list: [], hasMore: false };
      }
      return { list: [], count: 0, media_ids: [] };
    });

    render(
      <VaultPicker
        open
        accountId="789937824869654528"
        fanId="951404711209099264"
        initialSelectedIds={[]}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
      { wrapper },
    );

    const select = (await screen.findByTitle("Filter by folder")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: SNOWFLAKE_FOLDER } });

    await waitFor(() => {
      const urls = relayGet.mock.calls.map(([u]) => String(u));
      expect(urls.some((u) => u.includes(`list_id=${SNOWFLAKE_FOLDER}`))).toBe(true);
    });
    const urls = relayGet.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes("list_id=951605470987055100"))).toBe(false);
  });
});
