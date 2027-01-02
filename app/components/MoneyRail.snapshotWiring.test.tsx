import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";

const BOTH = [
  { id: "1001", nickname: "ava" },
  { id: "1002", nickname: "the second account" },
];
const { relayGet, picked } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  picked: { accounts: [] as Array<{ id: string; nickname: string }> },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

vi.mock("@/lib/relay", () => ({
  relay: { get: (...args: unknown[]) => relayGet(...args) },
  proxyImage: () => "",
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => picked.accounts,
}));

import { renderWithProviders } from "@/test-utils";
import { readMoneySnapshot, type NotificationItem } from "@/lib/moneyRailStorage";
import { wipeIdentityStorage } from "@/contexts/UserContext";
import { MoneyRail } from "./MoneyRail";

const SNAPSHOT_KEY = "chatterly:money-rail:snapshot:v1";
const OF_NOTIFICATIONS = "/api/of/v2/users/notifications";

function notif(id: number, name: string, amount: string): NotificationItem {
  return {
    id,
    type: "purchase",
    text: `${name} has purchased your message for $${amount}!`,
    createdAt: new Date().toISOString(),
    user: { id: 9000 + id, name },
  };
}

function mockFeeds(opts: { hold1002?: boolean } = {}) {
  const held: { release1002?: (v: { list: NotificationItem[] }) => void } = {};
  relayGet.mockImplementation((path: string, o?: { accountId?: string }) => {
    if (path.startsWith(OF_NOTIFICATIONS)) {
      const type = new URLSearchParams(path.split("?")[1] ?? "").get("type") ?? "";
      if (o?.accountId === "1003" && type === "purchases") {
        return Promise.resolve({ list: [notif(3, "Ann", "10.00")] });
      }
      if (o?.accountId === "1001" && type === "purchases") {
        return Promise.resolve({ list: [notif(1, "Jim", "25.00")] });
      }
      if (o?.accountId === "1002" && type === "purchases" && opts.hold1002) {
        return new Promise((resolve) => { held.release1002 = resolve; });
      }
      return Promise.resolve({ list: [] });
    }
    return Promise.resolve({ by_msg_id: {} });
  });
  return held;
}

describe("MoneyRail snapshot wiring", () => {
  beforeEach(() => {
    window.localStorage.clear();
    relayGet.mockReset();
    picked.accounts = BOTH;
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps both accounts and merges against current storage so another tab's rows survive", async () => {
    const held = mockFeeds({ hold1002: true });
    renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(held.release1002).toBeTypeOf("function"));
    await waitFor(() => expect(readMoneySnapshot()["1001:purchases"]?.items.map((x) => x.id)).toEqual([1]));

    // Another tab persists a row for an account outside this rail's pick.
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
      ...readMoneySnapshot(),
      "9999:purchases": { at: Date.now(), items: [notif(9, "Sam", "99.00")] },
    }));

    await act(async () => {
      held.release1002!({ list: [notif(2, "Dana", "50.00")] });
      await new Promise((r) => setTimeout(r, 30));
    });
    const snap = readMoneySnapshot();
    expect(snap["1001:purchases"]?.items.map((x) => x.id)).toEqual([1]);
    expect(snap["1002:purchases"]?.items.map((x) => x.id)).toEqual([2]);
    expect(snap["9999:purchases"]?.items.map((x) => x.id)).toEqual([9]);
  });

  it("after another tab's logout wipe, the next user's fetch writes only that user's rows", async () => {
    mockFeeds();
    const { rerender } = renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(readMoneySnapshot()["1001:purchases"]?.items.map((x) => x.id)).toEqual([1]));

    // Tab B logs out: storage cleared under this still-mounted rail.
    window.localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    picked.accounts = [{ id: "1003", nickname: "next" }];
    rerender(<MoneyRail />);

    await waitFor(() => expect(readMoneySnapshot()["1003:purchases"]?.items.map((x) => x.id)).toEqual([3]));
    expect(Object.keys(readMoneySnapshot()).filter((k) => !k.startsWith("1003:"))).toEqual([]);
  });

  it("writes no snapshot rows after wipeIdentityStorage() then unmount", async () => {
    mockFeeds();
    const { unmount } = renderWithProviders(<MoneyRail />);
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

    wipeIdentityStorage();
    unmount();
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();
    expect(readMoneySnapshot()).toEqual({});
  });
});
