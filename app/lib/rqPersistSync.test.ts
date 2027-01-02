import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { persistQueryClient, type PersistedClient } from "@tanstack/react-query-persist-client";

import { wipeIdentityStorage } from "@/contexts/UserContext";
import { installQueryCacheCap, pruneQueryCache } from "./queryCacheCap";
import {
  DEFAULT_MAX_PERSISTED_QUERIES,
  PERSIST_EPOCH_KEY,
  createMergedStoragePersister,
  flushPersistedQueryCache,
  forgetPersistedQueries,
  mergePersistedQueries,
  tagPersistEpoch,
} from "./rqPersistSync";

const KEY = "chatterly-rq-cache";
const BUSTER = "v3.5";
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const MAX_IDLE = 7 * 24 * 60 * 60 * 1000;

type DehydratedQ = PersistedClient["clientState"]["queries"][number];

function readSavedQueries(): DehydratedQ[] {
  const raw = window.localStorage.getItem(KEY);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as PersistedClient;
  return parsed?.clientState?.queries ?? [];
}

function readSavedKeys(): string[] {
  return readSavedQueries().map((q) => q.queryHash);
}

function makeDehydrated(
  queryKey: unknown[],
  data: unknown,
  dataUpdatedAt: number,
  isInvalidated = false,
): DehydratedQ {
  return {
    queryKey,
    queryHash: JSON.stringify(queryKey),
    state: {
      data,
      dataUpdateCount: 1,
      dataUpdatedAt,
      error: null,
      errorUpdateCount: 0,
      errorUpdatedAt: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchMeta: null,
      isInvalidated,
      status: "success",
      fetchStatus: "idle",
    },
  } as DehydratedQ;
}

describe("multi-window React Query persistence merge and throttling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("merges across windows so /messages never wipes /inbox persisted chats and messages", async () => {
    const inboxQc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const msgQc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const pInbox = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: inboxQc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsubInbox, restoreInbox] = persistQueryClient({
      queryClient: inboxQc,
      persister: pInbox.persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restoreInbox;

    inboxQc.setQueryData(["chats", "all"], { pages: [{ rows: [{ id: 1 }] }] });
    inboxQc.setQueryData(["messages", "a1", 101], [{ id: 1, text: "hi" }]);
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(expect.arrayContaining([
      '["chats","all"]',
      '["messages","a1",101]',
    ]));

    const pMsg = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: msgQc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsubMsg, restoreMsg] = persistQueryClient({
      queryClient: msgQc,
      persister: pMsg.persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restoreMsg;

    msgQc.setQueryData(["of-user", "a1", 999], { id: 999, name: "ToastFan" });
    vi.advanceTimersByTime(2600);

    expect(readSavedKeys()).toEqual(expect.arrayContaining([
      '["chats","all"]',
      '["messages","a1",101]',
      '["of-user","a1",999]',
    ]));

    unsubInbox();
    unsubMsg();
    pInbox.dispose();
    pMsg.dispose();
  });

  it("suppresses background hidden-tab writes and flushes synchronously on popout", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };
    const setSpy = vi.spyOn(Storage.prototype, "setItem");

    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsub, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    qc.setQueryData(["of-user", "a1", 1], { id: 1 });
    qc.setQueryData(["of-user", "a1", 2], { id: 2 });
    // Flush TanStack Query's 0ms notify batch; hidden-tab scheduleCommit must arm 0 throttle timers.
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(setSpy).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    qc.setQueryData(["messages", "a1", 55], [{ id: 55 }]);
    flushPersistedQueryCache();
    expect(readSavedKeys()).toContain('["messages","a1",55]');

    unsub();
    dispose();
  });

  it("never resurrects cleared queries after logout/identity wipe", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsub, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    qc.setQueryData(["messages", "secret_acct", 1], [{ id: 1, text: "private" }]);
    qc.clear();
    window.localStorage.removeItem(KEY);
    vi.advanceTimersByTime(5000);

    expect(window.localStorage.getItem(KEY)).toBeNull();

    unsub();
    dispose();
  });

  it("removes deleted queries from disk instead of resurrecting them on merge", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsub, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    qc.setQueryData(["chats", "model", "dead-acct"], { pages: [{ rows: [{ id: 1 }] }] });
    qc.setQueryData(["chats", "model", "live-acct"], { pages: [{ rows: [{ id: 2 }] }] });
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(expect.arrayContaining([
      '["chats","model","dead-acct"]',
      '["chats","model","live-acct"]',
    ]));

    // Delete dead-acct (mirrors AccountsTable.removeQueries).
    qc.removeQueries({ queryKey: ["chats", "model", "dead-acct"] });
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(['["chats","model","live-acct"]']);

    // Removing the last remaining query empties the persisted snapshot cleanly.
    qc.removeQueries({ queryKey: ["chats", "model", "live-acct"] });
    vi.advanceTimersByTime(2600);
    expect(window.localStorage.getItem(KEY)).toBeNull();

    unsub();
    dispose();
  });

  it("persists query invalidations (including on pagehide) so stale spend never counts as fresh", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsub, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    qc.setQueryData(["fan-spend", "a1"], { spend: { "101": { spend_cents: 500 } } });
    vi.advanceTimersByTime(2600);
    expect(readSavedQueries().find((q) => q.queryHash === '["fan-spend","a1"]')?.state.isInvalidated).toBe(false);

    // Sale arrives -> invalidateQueries flips isInvalidated without changing dataUpdatedAt.
    await qc.invalidateQueries({ queryKey: ["fan-spend", "a1"], refetchType: "none" });
    window.dispatchEvent(new Event("pagehide"));

    const after = readSavedQueries().find((q) => q.queryHash === '["fan-spend","a1"]');
    expect(after?.state.isInvalidated).toBe(true);

    unsub();
    dispose();
  });

  it("blocks a stale window from writing previous login rows after another window wipes identity", async () => {
    const oldWinQc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const pOld = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: oldWinQc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsubOld, restoreOld] = persistQueryClient({
      queryClient: oldWinQc,
      persister: pOld.persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restoreOld;

    oldWinQc.setQueryData(["fan", "alice-acct", 1], { name: "AliceFan" });
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toContain('["fan","alice-acct",1]');

    // Another browser tab logs out Alice, wipes storage, bumps epoch, and signs in as Bob.
    window.localStorage.removeItem(KEY);
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-tab-bob-epoch");
    const bobSnapshot: PersistedClient = {
      timestamp: Date.now(),
      buster: BUSTER,
      clientState: {
        mutations: [],
        queries: [makeDehydrated(["fan", "bob-acct", 2], { name: "BobFan" }, Date.now())],
      },
    };
    window.localStorage.setItem(KEY, JSON.stringify(bobSnapshot));

    // Stale Alice tab receives an update and flushes -> must NOT merge Alice's rows into Bob's snapshot.
    oldWinQc.setQueryData(["fan", "alice-acct", 3], { name: "AliceLeak" });
    vi.advanceTimersByTime(2600);
    window.dispatchEvent(new Event("pagehide"));

    expect(readSavedKeys()).toEqual(['["fan","bob-acct",2]']);

    // In the window that calls wipeIdentityStorage() itself, the new login CAN still persist.
    const sameWinQc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const pSame = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: sameWinQc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsubSame, restoreSame] = persistQueryClient({
      queryClient: sameWinQc,
      persister: pSame.persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restoreSame;

    sameWinQc.clear();
    wipeIdentityStorage();
    sameWinQc.setQueryData(["fan", "carol-acct", 9], { name: "CarolFan" });
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(['["fan","carol-acct",9]']);

    unsubOld();
    pOld.dispose();
    unsubSame();
    pSame.dispose();
  });

  it("drops older rows on merge, preserves same-timestamp invalidations, and enforces maxQueries cap", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);

    // Older incoming row loses to newer existing row; newer incoming wins; same-ts invalidation sticks.
    const existing = [
      makeDehydrated(["fan", "a1", 1], { name: "NewerOnDisk" }, now - 1000, false),
      makeDehydrated(["fan-spend", "a1"], { spend: { "1": 100 } }, now - 2000, true),
    ];
    const incoming = [
      makeDehydrated(["fan", "a1", 1], { name: "StaleIncoming" }, now - 5000, false),
      makeDehydrated(["fan-spend", "a1"], { spend: { "1": 100 } }, now - 2000, false),
    ];
    const merged = mergePersistedQueries(existing, incoming, 120, MAX_IDLE, now);
    expect((merged.find((q) => q.queryHash === '["fan","a1",1]')?.state.data as { name: string }).name).toBe("NewerOnDisk");
    expect(merged.find((q) => q.queryHash === '["fan-spend","a1"]')?.state.isInvalidated).toBe(true);

    // capQueries enforces maxQueries and retains core prefixes over non-core entries.
    const manyExisting: DehydratedQ[] = [
      makeDehydrated(["chats", "all"], { pages: [] }, now - 50_000),
      makeDehydrated(["of-me", "a1"], { id: 1 }, now - 50_000),
    ];
    for (let i = 0; i < 60; i++) {
      manyExisting.push(makeDehydrated(["of-user", "a1", i], { id: i }, now - (60 - i) * 100));
    }
    const capped = mergePersistedQueries(manyExisting, [], 20, MAX_IDLE, now);
    expect(capped).toHaveLength(20);
    const hashes = capped.map((q) => q.queryHash);
    expect(hashes).toContain('["chats","all"]');
    expect(hashes).toContain('["of-me","a1"]');
    expect(hashes).toContain('["of-user","a1",59]');
    expect(hashes).not.toContain('["of-user","a1",0]');
  });

  it("keeps open threads and fan rows on disk when 5-10 models poll newer _slim of-user stubs", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const existing: DehydratedQ[] = [];
    for (let i = 1; i <= 10; i++) {
      existing.push(makeDehydrated(["messages", `m${i}`, 1000 + i], [{ id: i }], now - 60_000));
      existing.push(makeDehydrated(["fan", `m${i}`, 1000 + i], { id: 1000 + i }, now - 60_000));
    }

    // 10 models x 45 newer _slim stubs = 450 stubs (past DEFAULT_MAX_PERSISTED_QUERIES = 400).
    const incoming: DehydratedQ[] = [];
    for (let m = 1; m <= 10; m++) {
      for (let f = 1; f <= 45; f++) {
        incoming.push(
          makeDehydrated(["of-user", `m${m}`, f], { id: f, _slim: true }, now - 100),
        );
      }
    }

    const merged = mergePersistedQueries(existing, incoming, DEFAULT_MAX_PERSISTED_QUERIES, MAX_IDLE, now);
    expect(merged).toHaveLength(DEFAULT_MAX_PERSISTED_QUERIES);
    const hashes = new Set(merged.map((q) => q.queryHash));
    for (let i = 1; i <= 10; i++) {
      expect(hashes.has(JSON.stringify(["messages", `m${i}`, 1000 + i]))).toBe(true);
      expect(hashes.has(JSON.stringify(["fan", `m${i}`, 1000 + i]))).toBe(true);
    }
  });

  it("ignores cache-cap evictions so local LRU prunes never wipe shared disk rows", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsub, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    qc.setQueryData(["messages", "a1", 101], [{ id: 1 }]);
    qc.setQueryData(["messages", "a1", 102], [{ id: 2 }]);
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(expect.arrayContaining([
      '["messages","a1",101]',
      '["messages","a1",102]',
    ]));

    // Cache-cap LRU eviction of 101 -> must NOT strip 101 from disk.
    const lastUsed = new Map([['["messages","a1",101]', 1], ['["messages","a1",102]', 2]]);
    pruneQueryCache(qc, lastUsed, { capsByPrefix: { messages: 1 } });
    expect(qc.getQueryData(["messages", "a1", 101])).toBeUndefined();
    qc.setQueryData(["messages", "a1", 103], [{ id: 3 }]);
    vi.advanceTimersByTime(2600);

    expect(readSavedKeys()).toEqual(expect.arrayContaining([
      '["messages","a1",101]',
      '["messages","a1",102]',
      '["messages","a1",103]',
    ]));

    unsub();
    dispose();
  });

  it("integrates real installQueryCacheCap + createMergedStoragePersister: keeps evicted disk rows as invalidated and forgets deleted models", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const lastUsed = new Map<string, number>();
    const dehydrateOptions = { shouldDehydrateQuery: () => true };

    const unsubCap = installQueryCacheCap(qc, lastUsed, {
      capsByPrefix: { fan: 2 },
      totalInactiveCap: 50,
    });
    const { persister, dispose } = createMergedStoragePersister({
      storage: window.localStorage,
      key: KEY,
      queryClient: qc,
      buster: BUSTER,
      maxAge: MAX_AGE,
      maxIdleMs: MAX_IDLE,
      dehydrateOptions,
      throttleMs: 2500,
    });
    const [unsubPersist, restorePromise] = persistQueryClient({
      queryClient: qc,
      persister,
      maxAge: MAX_AGE,
      buster: BUSTER,
      dehydrateOptions,
    });
    await restorePromise;

    // Persist two initial fan rows (fresh on disk).
    qc.setQueryData(["fan", "dead-acct", 1], { id: 1, spend_cents: 100 });
    qc.setQueryData(["fan", "dead-acct", 2], { id: 2, spend_cents: 200 });
    lastUsed.set(JSON.stringify(["fan", "dead-acct", 1]), 1_000);
    lastUsed.set(JSON.stringify(["fan", "dead-acct", 2]), 2_000);
    await Promise.resolve();
    vi.advanceTimersByTime(2600);
    expect(readSavedQueries().every((q) => !q.state.isInvalidated)).toBe(true);

    // Open two newer fans -> real cache cap evicts fans 1 & 2 from RAM.
    qc.setQueryData(["fan", "dead-acct", 3], { id: 3, spend_cents: 300 });
    qc.setQueryData(["fan", "live-acct", 4], { id: 4, spend_cents: 400 });
    lastUsed.set(JSON.stringify(["fan", "dead-acct", 3]), 3_000);
    lastUsed.set(JSON.stringify(["fan", "live-acct", 4]), 4_000);
    await Promise.resolve();
    vi.advanceTimersByTime(2600);

    // RAM holds only the 2 newest; disk keeps all 4 (evicted rows marked isInvalidated: true).
    expect(qc.getQueryCache().findAll({ queryKey: ["fan"] })).toHaveLength(2);
    const saved = readSavedQueries();
    expect(saved.map((q) => q.queryHash)).toEqual(expect.arrayContaining([
      '["fan","dead-acct",1]',
      '["fan","dead-acct",2]',
      '["fan","dead-acct",3]',
      '["fan","live-acct",4]',
    ]));
    expect(saved.find((q) => q.queryHash === '["fan","dead-acct",1]')?.state.isInvalidated).toBe(true);
    expect(saved.find((q) => q.queryHash === '["fan","dead-acct",2]')?.state.isInvalidated).toBe(true);
    expect(saved.find((q) => q.queryHash === '["fan","dead-acct",3]')?.state.isInvalidated).toBe(false);
    expect(saved.find((q) => q.queryHash === '["fan","live-acct",4]')?.state.isInvalidated).toBe(false);

    // Deleting dead-acct drops both in-memory and already-evicted disk rows.
    const ofDead = (key: readonly unknown[]) =>
      key.some((p) => typeof p === "string" && (p === "dead-acct" || p.split(",").includes("dead-acct")));
    qc.removeQueries({ predicate: (q) => ofDead(q.queryKey) });
    forgetPersistedQueries(KEY, ofDead);
    vi.advanceTimersByTime(2600);

    expect(readSavedKeys()).toEqual(['["fan","live-acct",4]']);

    unsubCap();
    unsubPersist();
    dispose();
  });

  async function openWindow(
    qc: QueryClient,
    create: typeof createMergedStoragePersister = createMergedStoragePersister,
  ) {
    const dehydrateOptions = { shouldDehydrateQuery: () => true };
    const p = create({
      storage: window.localStorage, key: KEY, queryClient: qc, buster: BUSTER,
      maxAge: MAX_AGE, maxIdleMs: MAX_IDLE, dehydrateOptions, throttleMs: 2500,
    });
    const [unsub, restored] = persistQueryClient({
      queryClient: qc, persister: p.persister, maxAge: MAX_AGE, buster: BUSTER, dehydrateOptions,
    });
    await restored;
    return { flushNow: p.flushNow, close: () => { unsub(); p.dispose(); } };
  }

  it("writes an SSE-patched thread whose dataUpdatedAt did not move, once", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const win = await openWindow(qc);
    const key = ["messages", "a1", 7];
    const setSpy = vi.spyOn(Storage.prototype, "setItem");
    const writes = () => setSpy.mock.calls.filter(([k]) => k === KEY).length;
    const savedIds = () => (readSavedQueries()[0].state.data as { id: number }[]).map((m) => m.id);

    qc.setQueryData(key, [{ id: 1 }]);
    vi.advanceTimersByTime(2600);
    expect(savedIds()).toEqual([1]);
    const at = qc.getQueryState(key)!.dataUpdatedAt;

    // Throttled path.
    qc.setQueryData(key, [{ id: 1 }, { id: 2 }], { updatedAt: at });
    vi.advanceTimersByTime(2600);
    expect(savedIds()).toEqual([1, 2]);
    expect(writes()).toBe(2);

    // Forced path (pagehide / popout).
    qc.setQueryData(key, [{ id: 1 }, { id: 2 }, { id: 3 }], { updatedAt: at });
    vi.advanceTimersByTime(1);
    win.flushNow();
    expect(savedIds()).toEqual([1, 2, 3]);
    expect(writes()).toBe(3);

    // Nothing new: neither path writes again.
    win.flushNow();
    vi.advanceTimersByTime(10_000);
    expect(writes()).toBe(3);
    win.close();
  });

  it("two windows switching to the same user both keep persisting and lose nothing of each other", async () => {
    const qcA = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const a = await openWindow(qcA);
    vi.resetModules();
    const winB = await import("./rqPersistSync");
    const { wipeIdentityStorage: wipeB } = await import("@/contexts/UserContext");
    const qcB = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const b = await openWindow(qcB, winB.createMergedStoragePersister);
    qcB.setQueryData(["chats", "all"], { owner: "old" });
    vi.advanceTimersByTime(2600);

    // Window A signs in as u2 and writes its scope + a first snapshot.
    qcA.clear();
    wipeIdentityStorage();
    tagPersistEpoch("u2:");
    window.localStorage.setItem("chatterly:scope", "u2-scope");
    qcA.setQueryData(["chats", "all"], { owner: "u2" });
    vi.advanceTimersByTime(2600);
    expect(winB.ownsStoredIdentity()).toBe(false);

    // Window B holds other user u3: still not its storage.
    expect(winB.storedIdentityMovedTo("u3:")).toBe(false);
    qcB.setQueryData(["fan", "old-acct", 1], { name: "old" });
    vi.advanceTimersByTime(2600);
    expect(readSavedKeys()).toEqual(['["chats","all"]']);

    // Window B regains focus, is told it is u2 as well.
    qcB.clear();
    wipeB("u2:");
    expect(window.localStorage.getItem("chatterly:scope")).toBe("u2-scope");
    qcB.setQueryData(["fan", "u2-acct", 5], { name: "from B" });
    vi.advanceTimersByTime(2600);
    qcA.setQueryData(["fan", "u2-acct", 6], { name: "from A" });
    vi.advanceTimersByTime(2600);

    expect(readSavedKeys().sort()).toEqual([
      '["chats","all"]', '["fan","u2-acct",5]', '["fan","u2-acct",6]',
    ]);
    expect(readSavedQueries().find((q) => q.queryHash === '["chats","all"]')?.state.data).toEqual({ owner: "u2" });
    a.close();
    b.close();
  });

  it("does not put back its own older copy of a thread another window patched", async () => {
    const newQc = () => new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const t1 = ["messages", "a1", 1];
    const t2 = ["messages", "a1", 2];
    const boot = newQc();
    const first = await openWindow(boot);
    boot.setQueryData(t1, [{ id: 1 }]);
    boot.setQueryData(t2, [{ id: 1 }]);
    vi.advanceTimersByTime(2600);
    first.close();

    const [qcA, qcB] = [newQc(), newQc()];
    const a = await openWindow(qcA);
    const b = await openWindow(qcB);
    const patch = (qc: QueryClient, key: unknown[], id: number) =>
      qc.setQueryData<{ id: number }[]>(key, (prev) => [...prev!, { id }], { updatedAt: qc.getQueryState(key)!.dataUpdatedAt });
    patch(qcA, t1, 7);
    vi.advanceTimersByTime(1);
    a.flushNow();
    patch(qcB, t2, 8);
    vi.advanceTimersByTime(1);
    b.flushNow();

    const saved = Object.fromEntries(readSavedQueries().map((q) => [q.queryHash, (q.state.data as { id: number }[]).map((m) => m.id)]));
    expect(saved).toEqual({ [JSON.stringify(t1)]: [1, 7], [JSON.stringify(t2)]: [1, 8] });
    a.close();
    b.close();
  });

  it("does not count an ordinary refetch as a patch that must be written again", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const win = await openWindow(qc);
    const key = ["chats", "all"];
    qc.setQueryData(key, { v: 1 });
    vi.advanceTimersByTime(2600);
    vi.setSystemTime(Date.now() + 1000);
    qc.setQueryData(key, { v: 2 });
    vi.advanceTimersByTime(1);
    // Another window already stored this very fetch, patched further.
    const at = qc.getQueryState(key)!.dataUpdatedAt;
    const snap = JSON.parse(window.localStorage.getItem(KEY)!) as PersistedClient;
    snap.clientState.queries = [makeDehydrated(key, { v: 2, patchedElsewhere: true }, at)];
    window.localStorage.setItem(KEY, JSON.stringify(snap));
    win.flushNow();
    expect(readSavedQueries()[0].state.data).toEqual({ v: 2, patchedElsewhere: true });
    win.close();
  });
});
