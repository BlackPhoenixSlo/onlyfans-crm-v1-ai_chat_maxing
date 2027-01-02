import { dehydrate, type DehydrateOptions, type Query, type QueryClient } from "@tanstack/react-query";
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";

import { boundedSetAdd } from "./boundedMap";
import { isEvicting } from "./queryCacheCap";

const CORE_PERSIST_PREFIXES = new Set([
  "accounts", "chatter", "employees", "of-me", "chats", "chat-folders",
  "fan-spend", "last-purchases", "vault-lists", "wall-media", "templates", "saved-replies",
]);

export const DEFAULT_MAX_PERSISTED_QUERIES = 400;
export const DEFAULT_PERSIST_THROTTLE_MS = 2_500;
export const PERSIST_EPOCH_KEY = "chatterly-rq-epoch";
const MAX_REMOVED_TRACKED = 1_000;

type DehydratedQuery = PersistedClient["clientState"]["queries"][number];

let activeFlushFn: (() => void) | null = null;
let dropPendingFn: (() => void) | null = null;

/* Shared storage belongs to one login (owner or chatter) at a time: the stored
 * `epoch#principal` names it, and a window whose own epoch differs still holds
 * an older login. */

function readStoredEpoch(): { epoch: string; principal: string } | null {
  try {
    const raw = window.localStorage.getItem(PERSIST_EPOCH_KEY);
    if (raw === null) return null;
    const [epoch, principal = ""] = raw.split("#", 2);
    return { epoch, principal };
  } catch { return null; }
}

function storeEpoch(value: string): void {
  try { window.localStorage.setItem(PERSIST_EPOCH_KEY, value); } catch { /* ignore */ }
}

let ownEpoch = readStoredEpoch()?.epoch ?? "";
let ownPrincipal = readStoredEpoch()?.principal ?? "";

// Counts the logins this window's memory has held. Not ownEpoch: that also moves
// when the same login is rejoined and memory is kept.
let identitySeq = 0;

/** Take before an await. The result says whether this window still holds the
 *  login it held then; if not, nothing read or written under that login may
 *  enter the cache. */
export function identityGuard(): () => boolean {
  const seq = identitySeq;
  return () => identitySeq === seq;
}

/** Same idea for shared storage: false once any window switched login. */
export function storedIdentityGuard(): () => boolean {
  const epoch = readStoredEpoch()?.epoch;
  return () => readStoredEpoch()?.epoch === epoch;
}

/** False once another window switched login: nothing from this window's memory
 *  may be written to shared storage. */
export function ownsStoredIdentity(): boolean {
  const stored = readStoredEpoch();
  return stored === null || stored.epoch === ownEpoch;
}

/** The confirmed login this window's memory belongs to; undefined when unknown. */
export function currentPrincipal(): string | undefined {
  return ownPrincipal || undefined;
}

/** Looser than ownsStoredIdentity: also true when the same login signed in again
 *  in another window. Only for read-modify-write of single rows; whole-memory
 *  copies must wait until this window rejoined that login. */
export function storedLoginIsOurs(): boolean {
  return ownsStoredIdentity() || (ownPrincipal !== "" && readStoredEpoch()?.principal === ownPrincipal);
}

/** Start a new epoch on identity wipe so stale windows still holding the
 *  previous login's cache cannot merge into the new one. */
export function bumpPersistEpoch(): void {
  leaveStoredEpoch();
  storeEpoch(ownEpoch);
}

/** Record the server-confirmed principal next to the epoch this window owns. */
export function tagPersistEpoch(principal: string): void {
  ownPrincipal = principal;
  if (!ownsStoredIdentity() || readStoredEpoch()?.principal === principal) return;
  storeEpoch(`${ownEpoch}#${principal}`);
}

/** Another window already switched shared storage to this principal. Null (this
 *  window's login is gone) matches any newer login: that window did the wipe. */
export function storedIdentityMovedTo(principal: string | null): boolean {
  if (ownsStoredIdentity()) return false;
  return principal === null || readStoredEpoch()?.principal === principal;
}

/** Join that window's epoch. Call after clearing this window's query cache:
 *  the removals it queued must not delete the new login's rows from disk. */
export function adoptStoredEpoch(): void {
  const stored = readStoredEpoch();
  if (stored) {
    ownEpoch = stored.epoch;
    ownPrincipal = stored.principal;
  }
  dropPendingFn?.();
}

/** This window's login is gone and shared storage holds a newer one: stay out
 *  of it until the server confirms this window belongs to that login. */
export function leaveStoredEpoch(): void {
  identitySeq++;
  ownEpoch = `${Date.now()}-${Math.random()}`;
  ownPrincipal = "";
}

export function flushPersistedQueryCache(): void {
  try { activeFlushFn?.(); } catch { /* ignore */ }
}

/** Drop rows that cache-cap already evicted from memory, which removeQueries cannot see. */
export function forgetPersistedQueries(key: string, match: (queryKey: readonly unknown[]) => boolean): void {
  try {
    if (typeof window === "undefined") return;
    const snap = JSON.parse(window.localStorage.getItem(key) ?? "null") as PersistedClient | null;
    if (!snap || !Array.isArray(snap.clientState?.queries)) return;
    const next = snap.clientState.queries.filter((q) => !match(q.queryKey));
    if (next.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      snap.clientState.queries = next;
      window.localStorage.setItem(key, JSON.stringify(snap));
    }
  } catch { /* ignore */ }
}

function queryPriority(q: DehydratedQuery): number {
  const head = Array.isArray(q.queryKey) ? q.queryKey[0] : null;
  if (head === "of-user" && (q.state.data as { _slim?: boolean } | undefined)?._slim) return -1;
  return typeof head === "string" && CORE_PERSIST_PREFIXES.has(head) ? 1 : 0;
}

function capQueries(queries: DehydratedQuery[], maxQueries: number): DehydratedQuery[] {
  if (queries.length <= maxQueries) return queries;
  return queries
    .slice()
    .sort((a, b) => (queryPriority(b) - queryPriority(a)) || ((b.state.dataUpdatedAt ?? 0) - (a.state.dataUpdatedAt ?? 0)))
    .slice(0, maxQueries);
}

function fingerprint(queries: DehydratedQuery[]): string {
  if (queries.length === 0) return "";
  return queries
    .map((q) => `${q.queryHash}:${q.state.dataUpdatedAt ?? 0}:${q.state.isInvalidated ? 1 : 0}`)
    .sort()
    .join("|");
}

function parseSnapshot(
  raw: string | null,
  buster: string,
  maxAge: number,
  now: number,
): PersistedClient | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedClient;
    if (!parsed || typeof parsed !== "object" || parsed.buster !== buster) return null;
    if (typeof parsed.timestamp !== "number" || now - parsed.timestamp > maxAge) return null;
    if (!Array.isArray(parsed.clientState?.queries)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function mergePersistedQueries(
  existingQueries: DehydratedQuery[],
  incomingQueries: DehydratedQuery[],
  maxQueries: number,
  maxIdleMs: number,
  now: number,
  patched: ReadonlySet<string> = new Set(),
): DehydratedQuery[] {
  const byHash = new Map<string, DehydratedQuery>();
  for (const q of existingQueries) {
    const at = q.state?.dataUpdatedAt ?? 0;
    if (at > 0 && now - at >= maxIdleMs) continue;
    byHash.set(q.queryHash, q);
  }
  for (const q of incomingQueries) {
    const prev = byHash.get(q.queryHash);
    if (!prev) {
      byHash.set(q.queryHash, q);
      continue;
    }
    const inAt = q.state?.dataUpdatedAt ?? 0;
    const prevAt = prev.state?.dataUpdatedAt ?? 0;
    if (inAt > prevAt) {
      byHash.set(q.queryHash, q);
    } else if (inAt === prevAt) {
      // Same fetch on both sides: only a row this window patched can be ahead of
      // disk, and an invalidation from either window sticks.
      const winner = patched.has(q.queryHash) ? q : prev;
      const isInvalidated = !!(prev.state?.isInvalidated || q.state?.isInvalidated);
      byHash.set(q.queryHash, { ...winner, state: { ...winner.state, isInvalidated } });
    }
  }
  return capQueries(Array.from(byHash.values()), maxQueries);
}

function writeWithQuotaRetry(storage: Storage, key: string, snapshot: PersistedClient): boolean {
  let queries = snapshot.clientState.queries;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      storage.setItem(key, JSON.stringify({ ...snapshot, clientState: { ...snapshot.clientState, queries } }));
      return true;
    } catch {
      if (queries.length <= 1) return false;
      queries = capQueries(queries, Math.max(1, Math.floor(queries.length * 0.75)));
    }
  }
  return false;
}

export interface MergedPersisterOptions {
  storage: Storage;
  key: string;
  queryClient: QueryClient;
  buster: string;
  maxAge: number;
  maxIdleMs: number;
  dehydrateOptions: DehydrateOptions;
  throttleMs?: number;
  maxQueries?: number;
}

export function createMergedStoragePersister(opts: MergedPersisterOptions): {
  persister: Persister;
  flushNow: () => void;
  dispose: () => void;
} {
  const {
    storage, key, queryClient, buster, maxAge, maxIdleMs, dehydrateOptions,
    throttleMs = DEFAULT_PERSIST_THROTTLE_MS,
    maxQueries = DEFAULT_MAX_PERSISTED_QUERIES,
  } = opts;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let lastSavedFingerprint = "";
  let disposed = false;
  const removed = new Set<string>();
  const evicted = new Set<string>();
  // Rows written with an unchanged dataUpdatedAt (SSE patches), which the fingerprint cannot see.
  const patched = new Set<string>();
  const seenUpdatedAt = new WeakMap<Query, number>();

  const settle = (savedFingerprint: string) => {
    dirty = false;
    lastSavedFingerprint = savedFingerprint;
    removed.clear();
    evicted.clear();
    patched.clear();
  };

  const unsubRemoved = queryClient.getQueryCache().subscribe((e) => {
    if (e.type === "removed") {
      // Out of memory it misses invalidations, so its disk copy must refetch on open.
      boundedSetAdd(isEvicting() ? evicted : removed, e.query.queryHash, MAX_REMOVED_TRACKED);
    } else if (e.type === "added") {
      removed.delete(e.query.queryHash);
      evicted.delete(e.query.queryHash);
    } else if (
      e.type === "updated" && e.action.type === "success" &&
      e.query.state.dataUpdatedAt === seenUpdatedAt.get(e.query) &&
      dehydrateOptions.shouldDehydrateQuery?.(e.query) !== false
    ) {
      boundedSetAdd(patched, e.query.queryHash, MAX_REMOVED_TRACKED);
    }
    if (e.type === "added" || e.type === "updated") seenUpdatedAt.set(e.query, e.query.state.dataUpdatedAt);
  });

  const clearTimer = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const commit = (force: boolean) => {
    if (disposed) return;
    clearTimer();
    if (!ownsStoredIdentity()) {
      settle("");
      return;
    }
    if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;

    // Re-dehydrate live so a delayed timer can never resurrect data cleared on logout.
    const incoming = dehydrate(queryClient, dehydrateOptions).queries;
    const fp = fingerprint(incoming);
    if (
      !force && removed.size === 0 && evicted.size === 0 && patched.size === 0 &&
      fp === lastSavedFingerprint
    ) {
      dirty = false;
      return;
    }
    if (incoming.length === 0 && removed.size === 0 && evicted.size === 0) {
      settle("");
      return;
    }

    const now = Date.now();
    let rawExisting: string | null = null;
    try { rawExisting = storage.getItem(key); } catch { rawExisting = null; }
    const existing = parseSnapshot(rawExisting, buster, maxAge, now);
    const existingKept = (existing?.clientState?.queries ?? [])
      .filter((q) => !removed.has(q.queryHash))
      .map((q) => (evicted.has(q.queryHash) ? { ...q, state: { ...q.state, isInvalidated: true } } : q));
    const mergedQueries = mergePersistedQueries(
      existingKept, incoming, maxQueries, maxIdleMs, now, patched,
    );

    if (mergedQueries.length === 0) {
      if (rawExisting != null) {
        try { storage.removeItem(key); } catch { /* ignore */ }
      }
      settle("");
      return;
    }

    if (
      patched.size === 0 && existing && rawExisting &&
      fingerprint(existing.clientState.queries) === fingerprint(mergedQueries)
    ) {
      settle(fp);
      return;
    }

    const snapshot: PersistedClient = {
      timestamp: now,
      buster,
      clientState: { mutations: [], queries: mergedQueries },
    };
    if (writeWithQuotaRetry(storage, key, snapshot)) settle(fp);
  };

  const scheduleCommit = () => {
    if (disposed) return;
    dirty = true;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      commit(false);
    }, throttleMs);
  };

  const flushNow = () => {
    if (!dirty && timer == null) return;
    commit(true);
  };

  const onVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") flushNow();
    else if (dirty) scheduleCommit();
  };
  const onPagehide = () => flushNow();

  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  if (typeof window !== "undefined") window.addEventListener("pagehide", onPagehide);
  activeFlushFn = flushNow;
  const dropPending = () => settle("");
  dropPendingFn = dropPending;

  const basePersister = createSyncStoragePersister({ storage, key, throttleTime: 0 });
  const persister: Persister = {
    persistClient: () => scheduleCommit(),
    restoreClient: () => {
      const restored = basePersister.restoreClient() as PersistedClient | undefined;
      if (!restored || typeof restored !== "object") return undefined;
      if (restored.buster !== buster) return undefined;
      if (typeof restored.timestamp !== "number" || Date.now() - restored.timestamp > maxAge) return undefined;
      return Array.isArray(restored.clientState?.queries) ? restored : undefined;
    },
    removeClient: () => {
      clearTimer();
      settle("");
      basePersister.removeClient();
    },
  };

  const dispose = () => {
    disposed = true;
    unsubRemoved();
    clearTimer();
    if (activeFlushFn === flushNow) activeFlushFn = null;
    if (dropPendingFn === dropPending) dropPendingFn = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    if (typeof window !== "undefined") window.removeEventListener("pagehide", onPagehide);
  };

  return { persister, flushNow, dispose };
}
