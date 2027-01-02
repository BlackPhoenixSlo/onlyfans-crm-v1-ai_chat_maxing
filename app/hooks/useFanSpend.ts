"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";

import { relay, type OFChatItem } from "@/lib/relay";
import { compareFanIds, type FanId } from "@/lib/fanId";
import { identityGuard } from "@/lib/rqPersistSync";

export interface FanSpend {
  spend_cents: number;
  expired_at: string | null;
  subscription_status: string | null;
}

interface SpendBatchEntry {
  spend_cents: number;
  last_purchase_at: string | null;
  subscription_status: string | null;
  expired_at: string | null;
}

interface SpendBatchResp {
  spend: Record<string, SpendBatchEntry | null>;
  /** When every visible fan was last re-read; incremental arrivals do not move it. */
  fullAt?: number;
}

const CHUNK = 200;
const MAX_SPEND_ENTRIES_PER_ACCOUNT = 500;
const FULL_REFRESH_MS = 60 * 60 * 1000;
const CHUNK_RETRY_MS = 1_000;
const PARTIAL_REFRESH_RETRY_MS = 60_000;
const STALE_MS = 24 * 60 * 60 * 1000;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Reads spend in chunks, each retried once. A chunk that still fails is
 *  reported, never thrown: the rows of the other chunks must land. */
async function readSpend(accountId: string, ids: FanId[], alive: () => boolean = () => true) {
  const spend: Record<string, SpendBatchEntry | null> = {};
  const failed: FanId[] = [];
  let error: unknown;
  for (const c of chunk(ids, CHUNK)) {
    if (!alive()) break;
    const qs = new URLSearchParams({ ids: c.join(",") });
    const read = () => relay.get<SpendBatchResp>(`/admin/fans/${accountId}/spend-batch?${qs.toString()}`);
    try {
      const resp = await read().catch(async (err) => {
        await new Promise((r) => setTimeout(r, CHUNK_RETRY_MS));
        if (!alive()) throw err;
        return read();
      });
      for (const id of c) spend[String(id)] = resp?.spend?.[String(id)] ?? null;
    } catch (err) {
      error = err;
      failed.push(...c);
    }
  }
  return { spend, failed, error };
}

function capSpendRecord(
  spend: Record<string, SpendBatchEntry | null>,
  keepIds: readonly FanId[],
): Record<string, SpendBatchEntry | null> {
  const keys = Object.keys(spend);
  const keep = new Set(keepIds.map(String));
  const max = Math.max(MAX_SPEND_ENTRIES_PER_ACCOUNT, keep.size);
  if (keys.length <= max) return spend;
  const out: Record<string, SpendBatchEntry | null> = {};
  let count = 0;
  for (const k of keep) {
    if (k in spend) {
      out[k] = spend[k];
      count++;
    }
  }
  for (let i = keys.length - 1; i >= 0 && count < max; i--) {
    const k = keys[i];
    if (k in out) continue;
    out[k] = spend[k];
    count++;
  }
  return out;
}

export function useFanSpend(rows: OFChatItem[]): Map<string, FanSpend> {
  const qc = useQueryClient();

  const groups = useMemo(() => {
    const byAcct = new Map<string, Set<FanId>>();
    for (const r of rows) {
      const aid = r.__accountId;
      if (!aid) continue;
      if (!byAcct.has(aid)) byAcct.set(aid, new Set());
      byAcct.get(aid)!.add(r.withUser.id);
    }
    const out: Array<{ accountId: string; ids: FanId[] }> = [];
    for (const [aid, idSet] of byAcct) {
      out.push({ accountId: aid, ids: Array.from(idSet).sort(compareFanIds) });
    }
    out.sort((a, b) => a.accountId.localeCompare(b.accountId));
    return out;
  }, [rows]);

  const idsByAccountRef = useRef<Map<string, FanId[]>>(new Map());
  const nextIdsMap = new Map<string, FanId[]>();
  for (const g of groups) nextIdsMap.set(g.accountId, g.ids);
  idsByAccountRef.current = nextIdsMap;

  const inflightIdsByAccountRef = useRef<Map<string, Set<string>>>(new Map());

  const accountKey = useMemo(() => groups.map((g) => g.accountId).join(","), [groups]);

  const queryOptions = useMemo(
    () =>
      groups.map((g) => ({
        queryKey: ["fan-spend", g.accountId] as const,
        enabled: g.ids.length > 0,
        staleTime: STALE_MS,
        refetchOnWindowFocus: false,
        queryFn: async (): Promise<SpendBatchResp> => {
          const ids = idsByAccountRef.current.get(g.accountId) ?? g.ids;
          const prev = qc.getQueryData<SpendBatchResp>(["fan-spend", g.accountId])?.spend ?? {};
          // Only re-read ids go in: a hidden fan kept here would count as fresh with old money.
          const { spend, failed, error } = await readSpend(g.accountId, ids);
          if (failed.length > 0 && failed.length === ids.length) throw error;
          for (const id of failed) if (String(id) in prev) spend[String(id)] = prev[String(id)];
          const retryEarly = failed.length > 0 ? FULL_REFRESH_MS - PARTIAL_REFRESH_RETRY_MS : 0;
          return { spend, fullAt: Date.now() - retryEarly };
        },
      })),
    // Keyed on the account set, not per-fan id churn — incremental fan additions
    // are fetched below and merged into the single per-account cache entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [accountKey, qc],
  );

  const queries = useQueries({ queries: queryOptions });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const updatedKey = queries
    .map((q) => `${q.status}:${q.dataUpdatedAt}:${q.data ? 1 : 0}`)
    .join("|");
  const idsSig = useMemo(
    () => groups.map((g) => `${g.accountId}:${g.ids.join(",")}`).join("|"),
    [groups],
  );

  const [rereads, reread] = useReducer((n: number) => n + 1, 0);

  // Incrementally fetch newly-visible fan ids not yet in this account's cache.
  useEffect(() => {
    groups.forEach((g, i) => {
      const q = queries[i];
      if (!q || q.isPending || q.isFetching) return;
      if (q.data && Date.now() - (q.data.fullAt ?? 0) > FULL_REFRESH_MS) {
        void q.refetch();
        return;
      }
      const existing = q.data?.spend ?? {};
      let inflight = inflightIdsByAccountRef.current.get(g.accountId);
      if (!inflight) {
        inflight = new Set<string>();
        inflightIdsByAccountRef.current.set(g.accountId, inflight);
      }

      const missing: FanId[] = [];
      for (const id of g.ids) {
        const key = String(id);
        if (key in existing || inflight.has(key)) continue;
        missing.push(id);
      }
      if (missing.length === 0) return;

      for (const id of missing) inflight.add(String(id));
      const fullReadMark = () => {
        const s = qc.getQueryState<SpendBatchResp>(["fan-spend", g.accountId]);
        return `${s?.data?.fullAt}:${s?.isInvalidated}:${s?.fetchStatus}`;
      };
      const before = fullReadMark();
      const sameLogin = identityGuard();
      const alive = () => mountedRef.current && sameLogin();
      let overtaken = false;
      void (async () => {
        try {
          const { spend: additions } = await readSpend(g.accountId, missing, alive);
          if (!alive() || Object.keys(additions).length === 0) return;
          // A sale or a full read since then: these amounts may predate it.
          overtaken = fullReadMark() !== before;
          if (overtaken) return;
          const prevUpdatedAt = qc.getQueryState(["fan-spend", g.accountId])?.dataUpdatedAt ?? 0;
          const visibleIds = idsByAccountRef.current.get(g.accountId) ?? g.ids;
          qc.setQueryData<SpendBatchResp>(
            ["fan-spend", g.accountId],
            (prev) => ({
              ...prev,
              spend: capSpendRecord({ ...(prev?.spend ?? {}), ...additions }, visibleIds),
            }),
            { updatedAt: Math.max(Date.now(), prevUpdatedAt + 1) },
          );
        } finally {
          for (const id of missing) inflight!.delete(String(id));
          if (overtaken) reread();
        }
      })();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsSig, updatedKey, rereads, qc]);

  return useMemo(() => {
    const out = new Map<string, FanSpend>();
    queries.forEach((q, i) => {
      const g = groups[i];
      const spend = q.data?.spend;
      if (!g || !spend) return;
      for (const [fidStr, entry] of Object.entries(spend)) {
        if (!entry) continue;
        out.set(`${g.accountId}:${fidStr}`, {
          spend_cents: entry.spend_cents,
          expired_at: entry.expired_at,
          subscription_status: entry.subscription_status,
        });
      }
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatedKey, accountKey]);
}
