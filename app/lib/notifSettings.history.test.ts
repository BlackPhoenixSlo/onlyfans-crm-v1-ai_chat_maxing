import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendNotifHistory,
  flushNotifHistory,
  patchNotifHistoryUser,
  readNotifHistory,
  runWithCoalescedNotifHistory,
  type CachedNotification,
} from "@/lib/notifSettings";
import { PERSIST_EPOCH_KEY } from "@/lib/rqPersistSync";

const HISTORY_KEY = "chatterly:notif-history:v1";

function makeNotif(aid: string, idx: number, createdMs = Date.now()): CachedNotification {
  return {
    id: `n_${aid}_${idx}`,
    accountId: aid,
    type: "message",
    typeKey: "message",
    user: { id: 1000 + idx, name: `Fan ${idx}` },
    text: `hello ${idx}`,
    createdAt: new Date(createdMs + idx * 10).toISOString(),
  };
}

describe("notifSettings history memo + coalesced writes", () => {
  beforeEach(() => {
    flushNotifHistory();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    flushNotifHistory();
    vi.restoreAllMocks();
  });

  it("memoizes readNotifHistory so 40 appends do 0 extra JSON.parse calls", () => {
    appendNotifHistory(makeNotif("a1", 0));

    const parseSpy = vi.spyOn(JSON, "parse");
    for (let i = 1; i <= 40; i++) {
      appendNotifHistory(makeNotif(i % 2 === 0 ? "a1" : "a2", i));
    }
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect((readNotifHistory()["a1"]?.length ?? 0) + (readNotifHistory()["a2"]?.length ?? 0)).toBe(41);

    localStorage.clear();
    expect(readNotifHistory()).toEqual({});
  });

  it("coalesces 40 appends inside runWithCoalescedNotifHistory into 1 localStorage.setItem", () => {
    const setSpy = vi.spyOn(Storage.prototype, "setItem");
    runWithCoalescedNotifHistory(() => {
      for (let i = 0; i < 40; i++) {
        appendNotifHistory(makeNotif(i % 2 === 0 ? "a1" : "a2", i));
      }
      expect((readNotifHistory()["a1"]?.length ?? 0) + (readNotifHistory()["a2"]?.length ?? 0)).toBe(40);
      expect(setSpy).toHaveBeenCalledTimes(0);
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(HISTORY_KEY)).toContain("n_a2_39");
  });

  it("MUST #1: re-prunes memoized history once 7-day TTL expires", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));

    appendNotifHistory(makeNotif("a1", 1, Date.now()));
    expect(readNotifHistory()["a1"]).toHaveLength(1);

    // Advance past 7 days -> memo must re-prune and drop expired entry
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 60_000);
    expect(readNotifHistory()["a1"]).toEqual([]);
  });

  it("MUST #2: failed first write drops the memo so a later identity wipe never leaks old rows", () => {
    const origSet = Storage.prototype.setItem;
    let failOnce = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (failOnce) {
        failOnce = false;
        throw new Error("QuotaExceededError");
      }
      return origSet.call(this, k, v);
    });

    // Identity 1's first write fails -> nothing on disk, memo must be dropped
    appendNotifHistory(makeNotif("old_acct", 1));
    expect(localStorage.getItem(HISTORY_KEY)).toBeNull();

    // Identity wipe
    localStorage.clear();

    // Identity 2 appends -> old_acct's row must NOT resurrect onto disk
    appendNotifHistory(makeNotif("new_acct", 2));
    const raw = localStorage.getItem(HISTORY_KEY) ?? "";
    expect(raw).toContain("n_new_acct_2");
    expect(raw).not.toContain("n_old_acct_1");
  });

  it("MUST #3: preserves another tab's write and keeps identity wipe wiped (nothing pending between tasks)", () => {
    runWithCoalescedNotifHistory(() => {
      appendNotifHistory(makeNotif("a1", 1));
    });

    // Another tab writes B1 directly to localStorage
    const fromDisk = JSON.parse(localStorage.getItem(HISTORY_KEY)!) as Record<string, CachedNotification[]>;
    fromDisk["a1"] = [makeNotif("a1", 99), ...(fromDisk["a1"] ?? [])];
    localStorage.setItem(HISTORY_KEY, JSON.stringify(fromDisk));

    // Next batch in this tab sees B1 and preserves it
    runWithCoalescedNotifHistory(() => {
      appendNotifHistory(makeNotif("a1", 2));
    });
    const ids = (readNotifHistory()["a1"] ?? []).map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining(["n_a1_1", "n_a1_99", "n_a1_2"]));

    // Identity wipe stays wiped
    localStorage.clear();
    expect(readNotifHistory()).toEqual({});
    expect(localStorage.getItem(HISTORY_KEY)).toBeNull();
  });

  it("on quota failure during coalesced flush, replays ops uncoalesced and keeps the same rows as plain appends", async () => {
    const CAP = 3500;
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: `q-${i}`,
      accountId: "a1",
      type: "message",
      typeKey: "message" as const,
      user: { id: 100 + i, name: `Fan ${i}` },
      text: `hello world payload ${i}`,
      createdAt: new Date(Date.now() + i * 1000).toISOString(),
    }));

    const installCap = () => {
      const realSetItem = Storage.prototype.setItem;
      return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        v: string,
      ) {
        if (k === HISTORY_KEY && v.length > CAP) {
          throw new DOMException("QuotaExceededError", "QuotaExceededError");
        }
        return realSetItem.call(this, k, v);
      });
    };

    // Baseline: 40 plain uncoalesced appends under the cap
    localStorage.clear();
    let spy = installCap();
    const mod1 = await import("./notifSettings");
    for (const r of rows) mod1.appendNotifHistory(r);
    const plainIds = (mod1.readNotifHistory().a1 ?? []).map((x) => x.id);
    spy.mockRestore();
    expect(plainIds.length).toBeGreaterThan(0);
    expect(plainIds.length).toBeLessThan(40);

    // Coalesced batch: 40 appends in runWithCoalescedNotifHistory under the same cap
    localStorage.clear();
    vi.resetModules();
    spy = installCap();
    const mod2 = await import("./notifSettings");
    mod2.runWithCoalescedNotifHistory(() => {
      for (const r of rows) mod2.appendNotifHistory(r);
    });
    const batchedIds = (mod2.readNotifHistory().a1 ?? []).map((x) => x.id);
    spy.mockRestore();

    expect(batchedIds).toEqual(plainIds);
  });

  it("replays a user patch made inside a batch whose write failed", () => {
    const realSet = Storage.prototype.setItem;
    let failOnce = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (failOnce) { failOnce = false; throw new Error("QuotaExceededError"); }
      return realSet.call(this, k, v);
    });
    runWithCoalescedNotifHistory(() => {
      appendNotifHistory(makeNotif("a1", 1));
      patchNotifHistoryUser("a1", "n_a1_1", { id: "951515634200489987" });
    });
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY)!) as Record<string, CachedNotification[]>;
    expect(saved.a1).toHaveLength(1);
    expect(saved.a1[0].user).toEqual({ id: "951515634200489987", name: "Fan 1" });
  });

  it("writes nothing once another window switched login", () => {
    localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u2:");
    appendNotifHistory(makeNotif("old_acct", 1));
    expect(localStorage.getItem(HISTORY_KEY)).toBeNull();
    localStorage.removeItem(PERSIST_EPOCH_KEY);
    appendNotifHistory(makeNotif("new_acct", 2));
    expect(Object.keys(readNotifHistory())).toEqual(["new_acct"]);
  });
});
