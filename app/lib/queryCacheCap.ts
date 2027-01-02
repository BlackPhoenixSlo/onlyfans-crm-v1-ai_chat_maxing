import type { Query, QueryClient } from "@tanstack/react-query";

export const INACTIVE_CAP_BY_PREFIX: Record<string, number> = {
  messages: 60,
  "messages-local-seed": 16,
  "of-user": 80,
  "of-user:slim": 600,
  "vault-media-by-id": 300,
  fan: 80,
  "fan-chat-media": 120,
  "fan-ppv-history": 16,
  "vault-history": 60,
  "msg-image-desc": 24,
  "msg-attribution": 20,
  "chat-pinned": 20,
  "scheduled-sends": 20,
  "ai-status": 24,
  "chat-detail": 24,
  "money-rail-attrib": 24,
  chats: 60,
  "paid-messages": 8,
  "tips-list": 8,
  "top-tippers": 8,
  "notif-list": 16,
};

export const EXEMPT_PER_MODEL_PREFIXES: ReadonlySet<string> = new Set([
  "of-me",
  "last-purchases",
  "fan-spend",
  "vault-lists",
  "wall-media",
  "chat-folders",
]);

export const DEFAULT_PREFIX_INACTIVE_CAP = 20;
export const TOTAL_INACTIVE_CAP = 1_500;

let evicting = false;
/** True while cache-cap prunes rows, so the persister keeps their disk copy. */
export const isEvicting = () => evicting;

export interface QueryCacheCapOptions {
  capsByPrefix?: Record<string, number>;
  exemptPrefixes?: ReadonlySet<string>;
  defaultPrefixCap?: number;
  totalInactiveCap?: number;
  maxIdleMs?: number;
}

function prefixOf(q: Query): string {
  const head = q.queryKey[0];
  if (head === "of-user" && (q.state.data as { _slim?: boolean } | undefined)?._slim) {
    return "of-user:slim";
  }
  return typeof head === "string" ? head : "__other__";
}

function isEvictable(q: Query): boolean {
  if (q.getObserversCount() !== 0 || q.state.fetchStatus !== "idle") return false;
  // Unsent/failed bubbles live only in this cache.
  return !(
    q.queryKey[0] === "messages" &&
    Array.isArray(q.state.data) &&
    (q.state.data as Array<{ id?: number | string }>).some((m) => Number(m?.id) < 0)
  );
}

/** Fans of mounted chat lists: rows read their profile without observing it. */
function fansInActiveLists(all: Query[]): Set<string> {
  const fans = new Set<string>();
  for (const q of all) {
    if (q.queryKey[0] !== "chats" || q.getObserversCount() === 0) continue;
    const pages = (q.state.data as
      | { pages?: Array<{ rows?: Array<{ __accountId?: string; withUser: { id: unknown } }> }> }
      | undefined)?.pages;
    for (const p of pages ?? []) {
      for (const c of p.rows ?? []) fans.add(`${c.__accountId ?? ""}:${String(c.withUser.id)}`);
    }
  }
  return fans;
}

function lastTouchedAt(q: Query, lastUsed: Map<string, number>): number {
  return lastUsed.get(q.queryHash) ?? q.state.dataUpdatedAt ?? 0;
}

export function pruneQueryCache(
  queryClient: QueryClient,
  lastUsed: Map<string, number>,
  opts: QueryCacheCapOptions = {},
  now: number = Date.now(),
): number {
  const capsByPrefix = opts.capsByPrefix ?? INACTIVE_CAP_BY_PREFIX;
  const exemptPrefixes = opts.exemptPrefixes ?? EXEMPT_PER_MODEL_PREFIXES;
  const defaultPrefixCap = opts.defaultPrefixCap ?? DEFAULT_PREFIX_INACTIVE_CAP;
  const totalInactiveCap = opts.totalInactiveCap ?? TOTAL_INACTIVE_CAP;
  const maxIdleMs = opts.maxIdleMs;

  const cache = queryClient.getQueryCache();
  const all = cache.getAll();
  const removed = new Set<Query>();
  const inactiveByPrefix = new Map<string, Query[]>();
  let listed: Set<string> | null = null;
  const isListedProfile = (q: Query) =>
    q.queryKey[0] === "of-user" &&
    (listed ??= fansInActiveLists(all)).has(`${q.queryKey[1]}:${String(q.queryKey[2])}`);

  for (const q of all) {
    if (!isEvictable(q)) continue;
    if (maxIdleMs != null) {
      const touched = lastTouchedAt(q, lastUsed);
      if (touched > 0 && now - touched >= maxIdleMs && !isListedProfile(q)) {
        removed.add(q);
        continue;
      }
    }
    const p = prefixOf(q);
    if (exemptPrefixes.has(p)) continue;
    let bucket = inactiveByPrefix.get(p);
    if (!bucket) {
      bucket = [];
      inactiveByPrefix.set(p, bucket);
    }
    bucket.push(q);
  }

  let survivors: Query[] = [];
  for (const [prefix, fullBucket] of inactiveByPrefix) {
    const cap = capsByPrefix[prefix] ?? defaultPrefixCap;
    const bucket = fullBucket.length > cap ? fullBucket.filter((q) => !isListedProfile(q)) : fullBucket;
    if (bucket.length <= cap) {
      for (const q of bucket) survivors.push(q);
      continue;
    }
    bucket.sort((a, b) => lastTouchedAt(a, lastUsed) - lastTouchedAt(b, lastUsed));
    const excess = bucket.length - cap;
    for (let i = 0; i < excess; i++) removed.add(bucket[i]);
    for (let i = excess; i < bucket.length; i++) survivors.push(bucket[i]);
  }

  if (survivors.length > totalInactiveCap) survivors = survivors.filter((q) => !isListedProfile(q));
  if (survivors.length > totalInactiveCap) {
    survivors.sort((a, b) => lastTouchedAt(a, lastUsed) - lastTouchedAt(b, lastUsed));
    const excess = survivors.length - totalInactiveCap;
    for (let i = 0; i < excess; i++) removed.add(survivors[i]);
  }

  const prevEvicting = evicting;
  evicting = true;
  try {
    for (const q of removed) {
      cache.remove(q);
      lastUsed.delete(q.queryHash);
    }
  } finally {
    evicting = prevEvicting;
  }

  // Reconcile lastUsed against live hashes in case entries were dropped externally.
  if (lastUsed.size > all.length - removed.size + 64) {
    const live = new Set(cache.getAll().map((q) => q.queryHash));
    for (const h of lastUsed.keys()) {
      if (!live.has(h)) lastUsed.delete(h);
    }
  }

  return removed.size;
}

export function installQueryCacheCap(
  queryClient: QueryClient,
  lastUsed: Map<string, number>,
  opts: QueryCacheCapOptions = {},
): () => void {
  const cache = queryClient.getQueryCache();
  let scheduled = false;
  let pruning = false;
  let disposed = false;

  const schedulePrune = () => {
    if (scheduled || pruning || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (disposed || pruning) return;
      pruning = true;
      try {
        pruneQueryCache(queryClient, lastUsed, opts);
      } finally {
        pruning = false;
      }
    });
  };

  const unsub = cache.subscribe((event) => {
    if (pruning) return;
    if (event.type === "added" && !lastUsed.has(event.query.queryHash)) {
      lastUsed.set(event.query.queryHash, event.query.state.dataUpdatedAt || Date.now());
    }
    if (event.type === "added" || event.type === "observerRemoved") {
      schedulePrune();
    }
  });

  schedulePrune();
  return () => {
    disposed = true;
    unsub();
  };
}
