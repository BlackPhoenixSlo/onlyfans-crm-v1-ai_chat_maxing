import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";

const { relayGet, accounts } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  accounts: [
    { id: "1001", nickname: "ava" },
    { id: "1002", nickname: "the second account" },
  ],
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
  useActiveAccounts: () => accounts,
}));

import { renderWithProviders } from "@/test-utils";
import {
  cancelMoneySnapshotWrite,
  peekPendingMoneySnapshot,
  readMoneySnapshot,
  scheduleMoneySnapshotWrite,
  type NotificationItem,
} from "@/lib/moneyRailStorage";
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

describe("MoneyRail snapshot wiring", () => {
  beforeEach(() => {
    window.localStorage.clear();
    cancelMoneySnapshotWrite();
    relayGet.mockReset();
  });

  afterEach(() => {
    cleanup();
    cancelMoneySnapshotWrite();
  });

  it("(a) merges rows from two accounts within 250ms and flushes both on unmount", async () => {
    let release1002!: (v: { list: NotificationItem[] }) => void;
    relayGet.mockImplementation((path: string, opts?: { accountId?: string }) => {
      if (path.startsWith(OF_NOTIFICATIONS)) {
        const type = new URLSearchParams(path.split("?")[1] ?? "").get("type") ?? "";
        if (opts?.accountId === "1001" && type === "purchases") {
          return Promise.resolve({ list: [notif(1, "Jim", "25.00")] });
        }
        if (opts?.accountId === "1002" && type === "purchases") {
          return new Promise((resolve) => { release1002 = resolve; });
        }
        return Promise.resolve({ list: [] });
      }
      return Promise.resolve({ by_msg_id: {} });
    });

    const { unmount } = renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(release1002).toBeTypeOf("function"));
    // Let 1001 settle and schedule its pending snapshot (<250ms, not written yet).
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();

    // Also include an unflushed pending entry from an account outside the
    // current active filter so deleting peekPendingMoneySnapshot() drops it.
    scheduleMoneySnapshotWrite({
      ...(peekPendingMoneySnapshot() ?? {}),
      "9999:purchases": { at: Date.now(), items: [notif(9, "Sam", "99.00")] },
    });

    // Now 1002 lands inside the 250ms window; must merge with pending 1001 + 9999.
    await act(async () => {
      release1002({ list: [notif(2, "Dana", "50.00")] });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();

    // Unmount <250ms flushes all pending accounts together.
    unmount();
    const snap = readMoneySnapshot();
    expect(snap["1001:purchases"]?.items.map((x) => x.id)).toEqual([1]);
    expect(snap["1002:purchases"]?.items.map((x) => x.id)).toEqual([2]);
    expect(snap["9999:purchases"]?.items.map((x) => x.id)).toEqual([9]);
  });

  it("(b) coalesces multi-account fan-out into one localStorage write after 250ms without unmount", async () => {
    let release1002!: (v: { list: NotificationItem[] }) => void;
    relayGet.mockImplementation((path: string, opts?: { accountId?: string }) => {
      if (path.startsWith(OF_NOTIFICATIONS)) {
        const type = new URLSearchParams(path.split("?")[1] ?? "").get("type") ?? "";
        if (opts?.accountId === "1001" && type === "purchases") {
          return Promise.resolve({ list: [notif(1, "Jim", "25.00")] });
        }
        if (opts?.accountId === "1002" && type === "purchases") {
          return new Promise((resolve) => { release1002 = resolve; });
        }
        return Promise.resolve({ list: [] });
      }
      return Promise.resolve({ by_msg_id: {} });
    });

    const spy = vi.spyOn(Storage.prototype, "setItem");
    renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(release1002).toBeTypeOf("function"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
      release1002({ list: [notif(2, "Dana", "50.00")] });
    });

    const snapshotWritesBefore = spy.mock.calls.filter(([k]) => k === SNAPSHOT_KEY).length;
    expect(snapshotWritesBefore).toBe(0);

    await act(async () => { await new Promise((r) => setTimeout(r, 320)); });
    const snapshotWritesAfter = spy.mock.calls.filter(([k]) => k === SNAPSHOT_KEY).length;
    expect(snapshotWritesAfter).toBe(1);

    const snap = readMoneySnapshot();
    expect(snap["1001:purchases"]?.items.map((x) => x.id)).toEqual([1]);
    expect(snap["1002:purchases"]?.items.map((x) => x.id)).toEqual([2]);
    spy.mockRestore();
  });

  it("(c) writes no snapshot when wipeIdentityStorage() runs before unmount", async () => {
    relayGet.mockImplementation((path: string, opts?: { accountId?: string }) => {
      if (path.startsWith(OF_NOTIFICATIONS)) {
        const type = new URLSearchParams(path.split("?")[1] ?? "").get("type") ?? "";
        if (opts?.accountId === "1001" && type === "purchases") {
          return Promise.resolve({ list: [notif(1, "Jim", "25.00")] });
        }
        return Promise.resolve({ list: [] });
      }
      return Promise.resolve({ by_msg_id: {} });
    });

    const { unmount } = renderWithProviders(<MoneyRail />);
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();

    wipeIdentityStorage();
    unmount();
    await act(async () => { await new Promise((r) => setTimeout(r, 320)); });
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();
    expect(readMoneySnapshot()).toEqual({});
  });
});
