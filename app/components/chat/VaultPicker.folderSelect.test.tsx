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

  it("shows account-wide most-used chips for numeric OnlyFans folder ids", async () => {
    const folder = (id: number, name: string) =>
      ({ id, name, type: "custom", hasMedia: true, videosCount: 1, photosCount: 0, mediasCount: 1 });
    relayGet.mockImplementation(async (url: string) => {
      if (url.includes("/vault/lists")) {
        return { list: [folder(5, "A"), folder(6, "B"), folder(7, "C"), folder(8, "Rare")], hasMore: false };
      }
      if (url.includes("/vault/media")) return { list: [], hasMore: false };
      return { list: [], count: 0, media_ids: [] };
    });
    window.localStorage.setItem("chatterly:vault-folder-counts:1000001", JSON.stringify({ "8": 10 }));

    render(
      <VaultPicker open accountId="1000001" fanId={50001} initialSelectedIds={[]} onClose={vi.fn()} onConfirm={vi.fn()} />,
      { wrapper },
    );

    expect(await screen.findByTitle("Switch to 'Rare' · most-used across all your fans")).toBeTruthy();
  });
});
