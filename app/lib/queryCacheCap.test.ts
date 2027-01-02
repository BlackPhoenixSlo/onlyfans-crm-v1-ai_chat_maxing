import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

import { installQueryCacheCap, isEvicting, pruneQueryCache } from "./queryCacheCap";

describe("queryCacheCap LRU eviction and timer safety", () => {
  it("caps inactive queries per prefix and total while preserving active observers", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();

    // Mount an active observer on messages:1 so it must NEVER be evicted.
    const observer = new QueryObserver(qc, { queryKey: ["messages", "a", 1], enabled: false });
    const unsubObs = observer.subscribe(() => {});
    qc.setQueryData(["messages", "a", 1], [{ id: 1 }]);
    const activeQ = qc.getQueryCache().find({ queryKey: ["messages", "a", 1], exact: true })!;
    lastUsed.set(activeQ.queryHash, 1);

    for (let i = 2; i <= 80; i++) {
      qc.setQueryData(["messages", "a", i], [{ id: i }]);
      const q = qc.getQueryCache().find({ queryKey: ["messages", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, i * 10);
    }
    for (let i = 1; i <= 150; i++) {
      qc.setQueryData(["of-user", "a", i], { id: i });
      const q = qc.getQueryCache().find({ queryKey: ["of-user", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, i * 10);
    }

    const removed = pruneQueryCache(qc, lastUsed);
    expect(removed).toBeGreaterThan(0);

    expect(qc.getQueryData(["messages", "a", 1])).toEqual([{ id: 1 }]);
    // Inactive messages cap = 60 -> 1 active + 60 inactive = 61.
    expect(qc.getQueryCache().findAll({ queryKey: ["messages"] })).toHaveLength(61);
    expect(qc.getQueryData(["messages", "a", 80])).toEqual([{ id: 80 }]);
    expect(qc.getQueryData(["messages", "a", 2])).toBeUndefined();
    expect(qc.getQueryCache().findAll({ queryKey: ["of-user"] })).toHaveLength(80);
    expect(lastUsed.size).toBe(qc.getQueryCache().getAll().length);

    unsubObs();
  });

  it("evicts idle queries past maxIdleMs and clears GC timers on removed finite-gcTime queries", () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: 30 * 60 * 1000 } } });
    const lastUsed = new Map<string, number>();

    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    qc.setQueryData(["messages-local-seed", "a", 1, 30], { messages: [] });
    const staleQ = qc.getQueryCache().find({ queryKey: ["messages-local-seed", "a", 1, 30], exact: true })!;
    lastUsed.set(staleQ.queryHash, now - 8 * 24 * 60 * 60 * 1000);

    qc.setQueryData(["messages-local-seed", "a", 2, 30], { messages: [] });
    const freshQ = qc.getQueryCache().find({ queryKey: ["messages-local-seed", "a", 2, 30], exact: true })!;
    lastUsed.set(freshQ.queryHash, now - 1000);

    const removed = pruneQueryCache(qc, lastUsed, { maxIdleMs: 7 * 24 * 60 * 60 * 1000 }, now);
    expect(removed).toBe(1);
    expect(qc.getQueryData(["messages-local-seed", "a", 1, 30])).toBeUndefined();
    expect(qc.getQueryData(["messages-local-seed", "a", 2, 30])).toEqual({ messages: [] });
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it("installQueryCacheCap stamps lastUsed on added queries so new entries are not evicted before mount", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const unsub = installQueryCacheCap(qc, lastUsed, {
      capsByPrefix: { messages: 20 },
      totalInactiveCap: 50,
    });

    for (let i = 1; i <= 20; i++) {
      qc.setQueryData(["messages", "a", i], [{ id: i }]);
      const q = qc.getQueryCache().find({ queryKey: ["messages", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, 1000 + i);
    }
    await Promise.resolve();

    // Add a brand-new query (without setting lastUsed externally, as during a React transition).
    qc.getQueryCache().build(qc, { queryKey: ["messages", "a", 999] });
    await Promise.resolve();

    expect(qc.getQueryCache().find({ queryKey: ["messages", "a", 999], exact: true })).toBeDefined();
    expect(qc.getQueryCache().find({ queryKey: ["messages", "a", 1], exact: true })).toBeUndefined();
    unsub();
  });

  it("buckets _slim of-user stubs separately (cap 600) so they never evict full profiles (cap 80)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();

    for (let i = 1; i <= 50; i++) {
      qc.setQueryData(["of-user", "a", i], { id: i, name: `Full ${i}` });
      const q = qc.getQueryCache().find({ queryKey: ["of-user", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, 1000 + i);
    }
    for (let i = 1000; i < 1650; i++) {
      qc.setQueryData(["of-user", "a", i], { id: i, _slim: true });
      const q = qc.getQueryCache().find({ queryKey: ["of-user", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, 50_000 + i);
    }

    pruneQueryCache(qc, lastUsed);

    // All 50 full profiles kept untouched; slim stubs capped at 600.
    for (let i = 1; i <= 50; i++) {
      expect(qc.getQueryData(["of-user", "a", i])).toEqual({ id: i, name: `Full ${i}` });
    }
    const slimRemaining = qc.getQueryCache().findAll({ queryKey: ["of-user"] }).filter(
      (q) => (q.state.data as { _slim?: boolean } | undefined)?._slim,
    );
    expect(slimRemaining).toHaveLength(600);
  });

  it("never evicts messages queries holding unsent/failed sends (id < 0) or actively fetching queries", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();

    qc.setQueryData(["messages", "a", 1], [{ id: -1, text: "failed send" }]);
    const failedQ = qc.getQueryCache().find({ queryKey: ["messages", "a", 1], exact: true })!;
    lastUsed.set(failedQ.queryHash, 1);

    let resolveFetch!: (v: unknown) => void;
    const fetchingPromise = qc.fetchQuery({
      queryKey: ["messages", "a", 2],
      queryFn: () => new Promise((r) => { resolveFetch = r; }),
    });
    const fetchingQ = qc.getQueryCache().find({ queryKey: ["messages", "a", 2], exact: true })!;
    lastUsed.set(fetchingQ.queryHash, 2);

    for (let i = 3; i <= 80; i++) {
      qc.setQueryData(["messages", "a", i], [{ id: i }]);
      const q = qc.getQueryCache().find({ queryKey: ["messages", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, 100 + i);
    }

    pruneQueryCache(qc, lastUsed);

    expect(qc.getQueryData(["messages", "a", 1])).toEqual([{ id: -1, text: "failed send" }]);
    expect(qc.getQueryCache().find({ queryKey: ["messages", "a", 2], exact: true })).toBeDefined();

    resolveFetch([{ id: 2 }]);
    await fetchingPromise;
  });

  it("reports isEvicting()=true during cache-cap removals and false outside", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const seenDuringRemove: boolean[] = [];

    const unsub = qc.getQueryCache().subscribe((e) => {
      if (e.type === "removed") seenDuringRemove.push(isEvicting());
    });

    for (let i = 1; i <= 15; i++) {
      qc.setQueryData(["messages", "a", i], [{ id: i }]);
      const q = qc.getQueryCache().find({ queryKey: ["messages", "a", i], exact: true })!;
      lastUsed.set(q.queryHash, i);
    }

    expect(isEvicting()).toBe(false);
    pruneQueryCache(qc, lastUsed, { capsByPrefix: { messages: 10 } });
    expect(isEvicting()).toBe(false);
    expect(seenDuringRemove).toEqual([true, true, true, true, true]);

    // Explicit user removal outside prune sees isEvicting()=false.
    seenDuringRemove.length = 0;
    qc.removeQueries({ queryKey: ["messages", "a", 15], exact: true });
    expect(seenDuringRemove).toEqual([false]);

    unsub();
  });

  it("exempts warm per-model prefixes from default 20 and total caps while keeping 7d idle eviction", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const exempt = ["of-me", "last-purchases", "fan-spend", "vault-lists", "wall-media", "chat-folders"] as const;

    for (const prefix of exempt) {
      for (let m = 1; m <= 35; m++) {
        const key = [prefix, `model-${m}`];
        qc.setQueryData(key, { ok: m });
        const q = qc.getQueryCache().find({ queryKey: key, exact: true })!;
        lastUsed.set(q.queryHash, now - m * 1000);
      }
    }
    qc.setQueryData(["of-me", "retired-model"], { ok: 0 });
    const retiredQ = qc.getQueryCache().find({ queryKey: ["of-me", "retired-model"], exact: true })!;
    lastUsed.set(retiredQ.queryHash, now - 8 * 24 * 60 * 60 * 1000);

    for (let i = 1; i <= 120; i++) {
      qc.setQueryData(["of-user", "model-1", i], { id: i });
      const q = qc.getQueryCache().find({ queryKey: ["of-user", "model-1", i], exact: true })!;
      lastUsed.set(q.queryHash, now - (120 - i) * 100);
    }

    pruneQueryCache(qc, lastUsed, { maxIdleMs: 7 * 24 * 60 * 60 * 1000 }, now);

    for (const prefix of exempt) {
      expect(qc.getQueryCache().findAll({ queryKey: [prefix] })).toHaveLength(35);
    }
    expect(qc.getQueryData(["of-me", "retired-model"])).toBeUndefined();
    expect(qc.getQueryCache().findAll({ queryKey: ["of-user"] })).toHaveLength(80);
  });

  it("never evicts slim profiles of fans in a mounted chat list, and still caps the rest", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const seed = (fan: number, at: number) => {
      const key = ["of-user", "a1", fan];
      qc.setQueryData(key, { id: fan, name: `Fan ${fan}`, _slim: true });
      lastUsed.set(qc.getQueryCache().find({ queryKey: key, exact: true })!.queryHash, at);
    };
    const listed = Array.from({ length: 700 }, (_, i) => 1 + i);
    const others = Array.from({ length: 650 }, (_, i) => 10_000 + i);
    listed.forEach((f) => seed(f, f)); // the oldest, so plain LRU would drop them first
    others.forEach((f) => seed(f, f));

    const chatsKey = ["chats", "model", "a1", null, null, null, 25];
    qc.setQueryData(chatsKey, {
      pages: [{ rows: listed.map((f) => ({ __accountId: "a1", withUser: { id: String(f) } })), hasMore: false }],
      pageParams: [0],
    });
    const unsub = new QueryObserver(qc, { queryKey: chatsKey, enabled: false }).subscribe(() => {});
    const alive = (fans: number[]) => fans.filter((f) => qc.getQueryData(["of-user", "a1", f])).length;

    pruneQueryCache(qc, lastUsed);
    expect(alive(listed)).toBe(700);
    expect(alive(others)).toBe(600);

    pruneQueryCache(qc, lastUsed, { totalInactiveCap: 100 });
    expect(alive(listed)).toBe(700);
    expect(alive(others)).toBeLessThanOrEqual(100);

    unsub();
    pruneQueryCache(qc, lastUsed);
    expect(alive(listed) + alive(others)).toBe(600);
  });

  it("keeps an upgraded and an aged profile of 82 fans in a mounted chat list", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const seed = (fan: number, slim: boolean, at: number) => {
      const key = ["of-user", "a1", fan];
      qc.setQueryData(key, slim ? { id: fan, _slim: true } : { id: fan });
      lastUsed.set(qc.getQueryCache().find({ queryKey: key, exact: true })!.queryHash, at);
    };
    const listed = Array.from({ length: 82 }, (_, i) => 1 + i);
    // 81 full profiles, one over the cap of 80, and one slim profile idle for 8 days.
    listed.forEach((f) => seed(f, f === 82, f === 82 ? now - 8 * 24 * 60 * 60 * 1000 : now - (100 - f) * 1000));
    seed(500, true, now - 8 * 24 * 60 * 60 * 1000);
    const chatsKey = ["chats", "model", "a1", null, null, null, 25];
    qc.setQueryData(chatsKey, {
      pages: [{ rows: listed.map((f) => ({ __accountId: "a1", withUser: { id: f } })), hasMore: false }],
      pageParams: [0],
    });
    const unsub = new QueryObserver(qc, { queryKey: chatsKey, enabled: false }).subscribe(() => {});

    pruneQueryCache(qc, lastUsed, { maxIdleMs: 7 * 24 * 60 * 60 * 1000 }, now);
    expect(listed.filter((f) => !qc.getQueryData(["of-user", "a1", f]))).toEqual([]);
    expect(qc.getQueryData(["of-user", "a1", 500])).toBeUndefined();
    unsub();
  });
});
