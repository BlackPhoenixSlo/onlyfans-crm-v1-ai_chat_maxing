/** A failed page 2 stops auto-paging (an observer re-firing would loop), so the
 *  picker must offer an explicit retry — one request per click. */
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({ relay: { get: vi.fn(), post: vi.fn() } }));
vi.mock("@/contexts/UserContext", () => ({ useUser: () => ({ user: {} }) }));
vi.mock("@/contexts/ChatterContext", () => ({ useChatter: () => ({ chatter: null }) }));

import { VaultPicker } from "@/components/chat/VaultPicker";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const AID = "acct-1";
const pageAt = (url: string) => Number(new URL(url, "http://x").searchParams.get("offset"));
const page2Calls = () =>
  relayGet.mock.calls.filter(([url]) => String(url).includes("/vault/media?")
    && pageAt(String(url)) === 24).length;
const tick = () => new Promise((r) => setTimeout(r, 150));

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  relayGet.mockReset();
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("VaultPicker requests page 2 once per retry click", async () => {
  relayGet.mockImplementation(async (url: string) => {
    if (!url.includes("/vault/media?")) return { list: [], count: 0, media_ids: [] };
    const offset = pageAt(url);
    if (offset === 24 && page2Calls() < 3) throw new Error("boom");
    return { list: [{ id: offset + 1, type: "photo" }], hasMore: offset === 0 };
  });
  render(
    <VaultPicker open accountId={AID} initialSelectedIds={[]} onClose={vi.fn()} onConfirm={vi.fn()} />,
    { wrapper },
  );

  const retry = () => screen.findByRole("button", { name: "Couldn't load more · retry" });
  const button = await retry();
  expect(page2Calls()).toBe(1);
  fireEvent.click(button);
  await act(tick);
  expect(page2Calls()).toBe(2);
  fireEvent.click(await retry());
  await screen.findByText("End of vault.");
  expect(page2Calls()).toBe(3);
});
