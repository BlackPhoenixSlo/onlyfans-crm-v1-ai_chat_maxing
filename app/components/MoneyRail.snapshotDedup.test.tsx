import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, waitFor } from "@testing-library/react";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));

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
  useActiveAccounts: () => [{ id: "1001", nickname: "alpha" }],
}));

import { renderWithProviders } from "@/test-utils";
import {
  readMoneySnapshot,
  sameSnapshotItems,
  slimNotif,
  writeMoneySnapshot,
  type NotificationItem,
  type SnapshotMap,
} from "@/lib/moneyRailStorage";
import { PERSIST_EPOCH_KEY } from "@/lib/rqPersistSync";
import { MoneyRail } from "./MoneyRail";

const SNAPSHOT_KEY = "chatterly:money-rail:snapshot:v1";

const SAMPLE_PURCHASE: NotificationItem = {
  id: 42,
  type: "purchase",
  text: "Fan 1 purchased for $25.00!",
  createdAt: "2026-12-28T12:00:00Z",
  user: { id: 9001, name: "Fan 1" },
};

describe("MoneyRail snapshot deduplication and key cap", () => {
  beforeEach(() => {
    window.localStorage.clear();
    relayGet.mockReset();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    relayGet.mockImplementation((path: string) => {
      if (path.startsWith("/api/of/v2/users/notifications")) {
        return Promise.resolve({ list: path.includes("type=purchases") ? [SAMPLE_PURCHASE] : [] });
      }
      return Promise.resolve({ by_msg_id: {} });
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("skips redundant snapshot writes when refetched notification items are unchanged", async () => {
    const setSpy = vi.spyOn(Storage.prototype, "setItem");
    const { queryClient } = renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(readMoneySnapshot()["1001:purchases"]?.items).toHaveLength(1));

    const snapWrites = () => setSpy.mock.calls.filter(([k]) => k === SNAPSHOT_KEY).length;
    const afterInitial = snapWrites();
    expect(afterInitial).toBeGreaterThanOrEqual(1);

    // 8 invalidations returning identical items must NOT hammer localStorage.
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["notif-list", "1001"] });
      });
    }
    expect(snapWrites()).toBe(afterInitial);
  });

  it("caps stored snapshot entries at 64 keys (newest kept)", () => {
    const now = Date.now();
    const map: SnapshotMap = {};
    for (let i = 0; i < 90; i++) {
      map[`acct${i}:purchases`] = { at: now - (90 - i) * 1000, items: [SAMPLE_PURCHASE] };
    }
    writeMoneySnapshot(map);
    const saved = readMoneySnapshot();
    expect(Object.keys(saved).length).toBeLessThanOrEqual(64);
    expect(saved["acct89:purchases"]).toBeDefined();
    expect(saved["acct0:purchases"]).toBeUndefined();
  });

  function serve(text: string) {
    relayGet.mockImplementation((path: string) =>
      Promise.resolve(path.startsWith("/api/of/v2/users/notifications")
        ? { list: path.includes("type=purchases") ? [{ ...SAMPLE_PURCHASE, text }] : [] }
        : { by_msg_id: {} }));
  }
  const savedText = () => readMoneySnapshot()["1001:purchases"]?.items[0]?.text;
  async function mountAndRefetchAs(text: string, before: () => void) {
    const { queryClient } = renderWithProviders(<MoneyRail />);
    await waitFor(() => expect(savedText()).toBe(SAMPLE_PURCHASE.text));
    before();
    serve(text);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
      await queryClient.invalidateQueries({ queryKey: ["notif-list", "1001"] });
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  it("writes changed items at once, inside the one-hour window for unchanged ones", async () => {
    await mountAndRefetchAs("refunded", () => {});
    expect(savedText()).toBe("refunded");
  });

  it("mirrors a fetch that landed while hidden once the window is visible again", async () => {
    await mountAndRefetchAs("while hidden", () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    });
    expect(savedText()).toBe(SAMPLE_PURCHASE.text);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(savedText()).toBe("while hidden");
  });

  it("leaves a newer snapshot of another window alone when it becomes visible again", async () => {
    await mountAndRefetchAs("this window, older", () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    });
    const newer = { at: Date.now() + 1_000, items: [{ ...SAMPLE_PURCHASE, text: "other window, newer" }] };
    writeMoneySnapshot({ ...readMoneySnapshot(), "1001:purchases": newer });

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(savedText()).toBe("other window, newer");
    expect(readMoneySnapshot()["1001:purchases"]?.at).toBe(newer.at);
  });

  it("writes no snapshot once another window switched login", async () => {
    await mountAndRefetchAs("old login", () => {
      window.localStorage.removeItem(SNAPSHOT_KEY);
      window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u2:");
    });
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();
  });

  it("treats a change in any rendered field as a change", () => {
    const base = slimNotif({ ...SAMPLE_PURCHASE, fromUser: { id: 1, name: "A" }, replacePairs: { x: "1" } });
    const onDisk = JSON.parse(JSON.stringify(base)) as NotificationItem;
    expect(sameSnapshotItems([onDisk], [base])).toBe(true);
    for (const change of [
      { user: { id: 9001, name: "Renamed" } },
      { fromUser: { id: 1, name: "B" } },
      { replacePairs: { x: "2" } },
      { text: "other" },
    ]) {
      expect(sameSnapshotItems([onDisk], [slimNotif({ ...base, ...change })])).toBe(false);
    }
  });
});
