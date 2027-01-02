"use client";

/**
 * useSmartLists — data layer for Smart Lists (saved dynamic fan segments),
 * background OnlyFans list sync, and cached subscriber roster status.
 */

import { useCallback, useSyncExternalStore } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";

import { RelayError, relay } from "@/lib/relay";
import { parseWireFanId, type FanId } from "@/lib/fanId";

const KEY = "smart-lists";
const ROSTER_KEY = "roster-status";

export type SmartField =
  | "total_spend" | "ppv_spend" | "tips_spend" | "subscription_spend"
  | "highest_spend" | "last_spend_amount" | "last_purchase_at"
  | "last_ppv_purchased_at" | "last_tip_at"
  | "last_message_sent_at" | "last_message_received_at" | "last_manual_message_at"
  | "last_online_at" | "has_messaged_us" | "ignored_ppvs"
  | "sub_start" | "expires_at" | "resubscribed_at"
  | "idle_days"
  | "status" | "renew" | "unreplied"
  | "lifetime_spend" | "recent_spend" | "last_active_days" | "tag";

export type SmartOp =
  | ">" | ">=" | "<" | "<=" | "==" | "!=" | "between"
  | "within_last" | "more_than" | "within_next"
  | "has" | "not_has";

export type SmartScope = "creator" | "org";
export type SmartTimeframe =
  | "all" | "today" | "yesterday" | "this_week" | "7d" | "30d" | "90d";

export type SmartSyncState = "queued" | "syncing" | "ok" | "pending" | "error" | null;

export interface SmartRule {
  field: SmartField;
  op: SmartOp;
  value: number | string | [number, number];
  days?: number;
  scope?: SmartScope;
  timeframe?: SmartTimeframe;
}

export interface SmartRules {
  match: "all" | "any";
  rules: SmartRule[];
}

export interface SmartList {
  id: number;
  uid?: string | null;
  account_id: string;
  name: string;
  rules: SmartRules | null;
  rules_corrupt?: boolean;
  created_at: string | null;
  updated_at: string | null;
  is_active?: boolean;
  of_list_id?: number | null;
  sync_state?: SmartSyncState;
  sync_error?: string | null;
  synced_at?: string | null;
  member_count?: number | null;
}

export interface SmartListsPage {
  lists: SmartList[];
  platform?: string;
  max_active?: number;
  active_count?: number;
  sync_supported?: boolean;
  server_time?: string | null;
}

export interface SmartPreview {
  count: number;
  total_fans: number;
  platform?: string;
  roster_fresh?: boolean;
  roster_crawled_at?: string | null;
  sample: Array<{
    fan_id: FanId;
    name: string;
    lifetime_spend_cents: number;
    last_active_days: number | null;
    status: string | null;
  }>;
}

export interface RosterStatus {
  account_id: string;
  platform: string;
  fresh: boolean;
  crawled_at: string | null;
  age_seconds: number | null;
  last_crawl_was_empty: boolean;
  active_count: number;
  total_snapshot_count: number;
  in_progress: boolean;
}

export interface RosterCrawlResult {
  roster: string;
  listed?: number;
  returned?: number;
}

const NO_LISTS: SmartList[] = [];

export function isSyncInProgress(
  list: Pick<SmartList, "is_active" | "sync_state">,
): boolean {
  if (!list.is_active) return false;
  const s = list.sync_state;
  return s == null || s === "queued" || s === "syncing" || s === "pending";
}

function buildQuery(params: Record<string, string | null | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string" && v.trim().length > 0) {
      qs.set(k, v.trim());
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

// Match backend service/of_list_ownership.py:normalize_list_name:
// strip Unicode format characters (Cf), collapse whitespace runs, lowercase.
export function normalizeSmartListName(name: string | null | undefined): string {
  return String(name ?? "")
    .replace(/\p{Cf}/gu, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function listIdentityKey(
  accountId: string,
  id: number,
  uid?: string | null,
  createdAt?: string | null,
): string {
  return uid ? `${accountId}:${id}:${uid}` : `${accountId}:${id}::${createdAt ?? ""}`;
}

function listsQuery(accountId: string | null, qc: QueryClient) {
  return {
    queryKey: [KEY, accountId] as const,
    enabled: !!accountId,
    staleTime: 30_000,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<SmartListsPage> => {
      const r = await relay.get<SmartListsPage>(
        `/admin/smart-lists?account_id=${encodeURIComponent(accountId!)}`,
        undefined,
        signal,
      );
      const lists = Array.isArray(r?.lists) ? r.lists : NO_LISTS;
      const tracker = getTracker(qc);
      for (const l of lists) {
        if (l && typeof l.id === "number") {
          tracker.seenListKeys.add(
            listIdentityKey(accountId!, l.id, l.uid, l.created_at),
          );
        }
      }
      return {
        lists,
        platform: r?.platform,
        max_active: r?.max_active,
        active_count: r?.active_count,
        sync_supported: r?.sync_supported,
        server_time: r?.server_time ?? null,
      };
    },
  };
}

export interface BackgroundSmartListError {
  id: string;
  seq: number;
  error: unknown;
  fallback: string;
  listId?: number;
  listName?: string;
}

const EMPTY_BG_ERRORS: ReadonlyArray<BackgroundSmartListError> = [];

interface MutationTracker {
  seq: number;
  lastAppliedByList: Map<string, number>;
  seenListKeys: Set<string>;
  cancelledSeqs: Set<number>;
  activeModalOps: Set<string>;
  lastSuccessSeqByName: Map<string, number>;
  lastSuccessSeqByListId: Map<string, number>;
  backgroundErrors: Map<string, BackgroundSmartListError[]>;
  errorListeners: Set<() => void>;
}

const mutationTrackers = new WeakMap<QueryClient, MutationTracker>();

function getTracker(qc: QueryClient): MutationTracker {
  let t = mutationTrackers.get(qc);
  if (!t) {
    t = {
      seq: 0,
      lastAppliedByList: new Map(),
      seenListKeys: new Set(),
      cancelledSeqs: new Set(),
      activeModalOps: new Set(),
      lastSuccessSeqByName: new Map(),
      lastSuccessSeqByListId: new Map(),
      backgroundErrors: new Map(),
      errorListeners: new Set(),
    };
    mutationTrackers.set(qc, t);
  }
  return t;
}

function notifyBackgroundErrors(t: MutationTracker): void {
  for (const fn of t.errorListeners) fn();
}

function recordBackgroundError(
  qc: QueryClient,
  accountId: string | undefined,
  opId: string | undefined,
  error: unknown,
  fallback: string,
  target?: { listId?: number; listName?: string; seq?: number },
): void {
  if (!accountId) return;
  const t = getTracker(qc);
  if (opId && t.activeModalOps.has(opId)) return;
  const seq = target?.seq ?? nextSmartListSeq(qc);
  const normName = normalizeSmartListName(target?.listName) || undefined;
  // Suppress late failures from older attempts after a newer same-target
  // operation already succeeded, making error state independent of arrival order.
  if (target?.listId !== undefined) {
    const succeededAt = t.lastSuccessSeqByListId.get(`${accountId}:${target.listId}`) ?? 0;
    if (seq < succeededAt) return;
  }
  if (normName !== undefined) {
    const succeededAt = t.lastSuccessSeqByName.get(`${accountId}:${normName}`) ?? 0;
    if (seq < succeededAt) return;
  }
  const id = opId || `bg-${seq}`;
  const prev = t.backgroundErrors.get(accountId) ?? [];
  const entry: BackgroundSmartListError = {
    id,
    seq,
    error,
    fallback,
    listId: target?.listId,
    listName: normName,
  };
  const next = [...prev.filter((e) => e.id !== id), entry];
  t.backgroundErrors.set(accountId, next);
  notifyBackgroundErrors(t);
}

export function setSmartListOpObserved(
  qc: QueryClient,
  opId: string | null | undefined,
  active: boolean,
): void {
  if (!opId) return;
  const t = getTracker(qc);
  if (active) t.activeModalOps.add(opId);
  else t.activeModalOps.delete(opId);
}

export function clearSmartListBackgroundError(
  qc: QueryClient,
  accountId: string | null | undefined,
  filter?: {
    id?: string;
    listId?: number;
    listName?: string;
    beforeSeq?: number;
    recordSuccess?: boolean;
  },
): void {
  if (!accountId) return;
  const t = getTracker(qc);
  if (!filter) {
    if (t.backgroundErrors.delete(accountId)) notifyBackgroundErrors(t);
    return;
  }
  const normName = normalizeSmartListName(filter.listName) || undefined;
  if (filter.recordSuccess && filter.beforeSeq !== undefined) {
    if (filter.listId !== undefined) {
      const k = `${accountId}:${filter.listId}`;
      const cur = t.lastSuccessSeqByListId.get(k) ?? 0;
      if (filter.beforeSeq > cur) t.lastSuccessSeqByListId.set(k, filter.beforeSeq);
    }
    if (normName !== undefined) {
      const k = `${accountId}:${normName}`;
      const cur = t.lastSuccessSeqByName.get(k) ?? 0;
      if (filter.beforeSeq > cur) t.lastSuccessSeqByName.set(k, filter.beforeSeq);
    }
  }
  const prev = t.backgroundErrors.get(accountId);
  if (!prev || prev.length === 0) return;
  const next = prev.filter((e) => {
    if (filter.id !== undefined && e.id === filter.id) return false;
    const isOlder =
      filter.beforeSeq === undefined || e.seq < filter.beforeSeq;
    if (isOlder && filter.listId !== undefined && e.listId === filter.listId) {
      return false;
    }
    if (isOlder && normName !== undefined && e.listName === normName) {
      return false;
    }
    return true;
  });
  if (next.length === prev.length) return;
  if (next.length === 0) t.backgroundErrors.delete(accountId);
  else t.backgroundErrors.set(accountId, next);
  notifyBackgroundErrors(t);
}

export function useSmartListBackgroundErrors(
  accountId: string | null,
): ReadonlyArray<BackgroundSmartListError> {
  const qc = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const t = getTracker(qc);
      t.errorListeners.add(onChange);
      return () => {
        t.errorListeners.delete(onChange);
      };
    },
    [qc],
  );
  const getSnapshot = () => {
    if (!accountId) return EMPTY_BG_ERRORS;
    return getTracker(qc).backgroundErrors.get(accountId) ?? EMPTY_BG_ERRORS;
  };
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_BG_ERRORS);
}

function cancelPausedMutations(
  qc: QueryClient,
  mutationKey: readonly unknown[],
  accountId: string | null | undefined,
  opId?: string | null,
): number {
  if (!accountId) return 0;
  const cache = qc.getMutationCache();
  const tracker = getTracker(qc);
  const matches = cache
    .findAll({ mutationKey, status: "pending" })
    .filter((mut) => {
      const v = mut.state.variables as
        | { accountId?: string; opId?: string; _seq?: number }
        | undefined;
      if (!mut.state.isPaused || v?.accountId !== accountId) return false;
      if (opId && v?.opId !== opId) return false;
      return true;
    });
  for (const mut of matches) {
    const v = mut.state.variables as { _seq?: number } | undefined;
    if (v?._seq !== undefined) tracker.cancelledSeqs.add(v._seq);
    cache.remove(mut);
  }
  return matches.length;
}

// Parse backend ISO timestamps (naive UTC or offset-aware) into exact
// [wholeSecondEpochMs, microseconds] pairs so neither non-UTC browser
// timezones nor Date.parse's 1ms truncation can invert version ordering.
function parseBackendUtcParts(
  iso: string | null | undefined,
): [number, number] | null {
  if (!iso) return null;
  const s = iso.trim().replace(" ", "T");
  const m =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      s,
    );
  if (!m) {
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) return null;
    const secMs = Math.floor(ms / 1000) * 1000;
    return [secMs, Math.round((ms - secMs) * 1_000_000)];
  }
  const secMs = Date.parse(`${m[1]}${m[3] ?? "Z"}`);
  if (!Number.isFinite(secMs)) return null;
  const nanos = Number((m[2] ?? "").slice(0, 9).padEnd(9, "0"));
  return [secMs, nanos];
}

export function compareBackendUtc(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const pa = parseBackendUtcParts(a);
  const pb = parseBackendUtcParts(b);
  if (!pa || !pb) return null;
  if (pa[0] !== pb[0]) return pa[0] < pb[0] ? -1 : 1;
  if (pa[1] !== pb[1]) return pa[1] < pb[1] ? -1 : 1;
  return 0;
}

export function parseBackendUtcMs(iso: string | null | undefined): number {
  const p = parseBackendUtcParts(iso);
  return p ? p[0] + p[1] / 1_000_000 : Number.NaN;
}

export function nextSmartListSeq(qc: QueryClient): number {
  const t = getTracker(qc);
  t.seq += 1;
  return t.seq;
}

function listSeqKey(accountId: string, listId: number): string {
  return `${accountId}:${listId}`;
}

function mergeListItem(prevItem: SmartList, item: SmartList): SmartList {
  const next: SmartList = { ...prevItem, ...item };
  if (
    "rules" in item &&
    item.rules !== null &&
    item.rules !== undefined &&
    item.rules_corrupt === undefined
  ) {
    next.rules_corrupt = false;
  }
  return next;
}

// Cancel any in-flight GET before updating cache and invalidating so a stale
// initial or polled response can never overwrite fresh state, and the cache
// immediately reflects the server's authoritative mutation result without
// letting an out-of-order older mutation overwrite a newer one.
async function refreshSmartLists(
  qc: QueryClient,
  accountId: string,
  opts?: {
    listId?: number;
    seq?: number;
    updater?: (prev: SmartListsPage) => SmartListsPage;
  },
): Promise<void> {
  await qc.cancelQueries({ queryKey: [KEY, accountId] });
  if (opts?.updater) {
    let stale = false;
    if (opts.listId !== undefined && opts.seq !== undefined) {
      const tracker = getTracker(qc);
      const k = listSeqKey(accountId, opts.listId);
      const prevSeq = tracker.lastAppliedByList.get(k) ?? 0;
      if (opts.seq < prevSeq) {
        stale = true;
      } else {
        tracker.lastAppliedByList.set(k, opts.seq);
      }
    }
    if (!stale) {
      qc.setQueryData<SmartListsPage>([KEY, accountId], (prev) =>
        prev ? opts.updater!(prev) : prev,
      );
    }
  }
  void qc.invalidateQueries({ queryKey: [KEY, accountId] });
}

function upsertCachedList(
  prev: SmartListsPage,
  item: SmartList,
  expectedUid?: string | null,
  allowInsert = false,
  opts?: { accountId?: string; seenListKeys?: Set<string> },
): SmartListsPage {
  if (!item || typeof item.id !== "number") return prev;
  const idx = prev.lists.findIndex((l) => l.id === item.id);
  const prevItem = idx >= 0 ? prev.lists[idx] : undefined;
  if (!prevItem) {
    if (!allowInsert) {
      return prev;
    }
    if (
      opts?.accountId &&
      opts.seenListKeys?.has(
        listIdentityKey(opts.accountId, item.id, item.uid, item.created_at),
      )
    ) {
      return prev;
    }
    const itemTs = item.updated_at ?? item.created_at;
    const serverCmp = compareBackendUtc(itemTs, prev.server_time);
    if (serverCmp !== null && serverCmp < 0) {
      return prev;
    }
  }
  if (prevItem?.uid && expectedUid && prevItem.uid !== expectedUid) {
    return prev;
  }
  const cmp = compareBackendUtc(item.updated_at, prevItem?.updated_at);
  if (cmp !== null && cmp < 0) {
    return prev;
  }
  // Every backend mutation strictly advances updated_at; an equal updated_at on
  // an already-cached row means a GET already observed this commit (and possibly
  // newer worker sync_state/synced_at/member_count progress such as ok -> syncing).
  // Keep prev so delayed PATCH/activate replies never regress worker state.
  if (
    cmp === 0 &&
    prevItem &&
    Boolean(prevItem.is_active) === Boolean(item.is_active)
  ) {
    return prev;
  }
  const nextItem = prevItem ? mergeListItem(prevItem, item) : item;
  const lists =
    idx >= 0
      ? prev.lists.map((l, i) => (i === idx ? nextItem : l))
      : [...prev.lists, nextItem];
  const wasActive = Boolean(prevItem?.is_active);
  const nowActive = Boolean(nextItem.is_active);
  const delta = (nowActive ? 1 : 0) - (wasActive ? 1 : 0);
  const active_count =
    typeof prev.active_count === "number"
      ? Math.max(0, prev.active_count + delta)
      : lists.filter((l) => l.is_active).length;
  return { ...prev, lists, active_count };
}

function removeCachedList(
  prev: SmartListsPage,
  id: number,
  expectedUid?: string | null,
  opts?: { accountId?: string; seenListKeys?: Set<string> },
): SmartListsPage {
  const removed = prev.lists.find(
    (l) => l.id === id && (!expectedUid || !l.uid || l.uid === expectedUid),
  );
  if (!removed) return prev;
  if (opts?.accountId && opts.seenListKeys) {
    opts.seenListKeys.add(
      listIdentityKey(opts.accountId, removed.id, removed.uid, removed.created_at),
    );
  }
  const lists = prev.lists.filter((l) => l !== removed);
  const delta = removed.is_active ? -1 : 0;
  const active_count =
    typeof prev.active_count === "number"
      ? Math.max(0, prev.active_count + delta)
      : lists.filter((l) => l.is_active).length;
  return { ...prev, lists, active_count };
}

// Track pending mutations in MutationCache scoped to a specific accountId so
// switching accounts (A -> C -> A) immediately reflects A's still-in-flight ops.
function useAccountMutationPending(
  mutationKey: readonly unknown[],
  accountId: string | null,
): boolean {
  const cache = useQueryClient().getMutationCache();
  const subscribe = useCallback(
    (onChange: () => void) => cache.subscribe(onChange),
    [cache],
  );
  const getSnapshot = () => {
    if (!accountId) return false;
    return cache
      .findAll({ mutationKey, status: "pending" })
      .some(
        (mut) =>
          Boolean(mut.options.mutationFn) &&
          (mut.state.variables as { accountId?: string } | undefined)?.accountId ===
            accountId,
      );
  };
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

const CREATE_MUT_KEY = [KEY, "create"] as const;
const UPDATE_MUT_KEY = [KEY, "update"] as const;
const DELETE_MUT_KEY = [KEY, "delete"] as const;
const ACTIVE_MUT_KEY = [KEY, "active"] as const;
const ROSTER_MUT_KEY = [ROSTER_KEY, "refresh"] as const;

export type SmartListMutationKind = "create" | "update" | "delete";

const KIND_MUT_KEY: Record<SmartListMutationKind, readonly unknown[]> = {
  create: CREATE_MUT_KEY,
  update: UPDATE_MUT_KEY,
  delete: DELETE_MUT_KEY,
};

// True ONLY while the specific mutation identified by `opId` is actually paused
// in MutationCache (not dispatched on the wire), so losing connectivity during
// an already-dispatched HTTP request never falsely marks it cancelable.
export function useSmartListOpPaused(
  kind: SmartListMutationKind,
  opId: string | null,
): boolean {
  const cache = useQueryClient().getMutationCache();
  const subscribe = useCallback(
    (onChange: () => void) => cache.subscribe(onChange),
    [cache],
  );
  const getSnapshot = () => {
    if (!opId) return false;
    return cache
      .findAll({ mutationKey: KIND_MUT_KEY[kind], status: "pending" })
      .some((mut) => {
        const v = mut.state.variables as { opId?: string } | undefined;
        return Boolean(mut.options.mutationFn) && mut.state.isPaused && v?.opId === opId;
      });
  };
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function useSmartLists(accountId: string | null) {
  const qc = useQueryClient();
  return useQuery({
    ...listsQuery(accountId, qc),
    select: (d: SmartListsPage) => d.lists ?? NO_LISTS,
  });
}

export function useSmartListsPage(accountId: string | null) {
  const qc = useQueryClient();
  return useQuery({
    ...listsQuery(accountId, qc),
    refetchInterval: (q) =>
      q.state.data?.lists?.some(isSyncInProgress) ? 15_000 : false,
  });
}

export interface CreateSmartListInput {
  accountId?: string;
  opId?: string;
  name: string;
  rules: SmartRules;
}

interface SequencedCreateInput extends CreateSmartListInput {
  _seq?: number;
}

export function useCreateSmartList(accountId: string | null) {
  const qc = useQueryClient();
  const m = useMutation<SmartList, Error, SequencedCreateInput>({
    mutationKey: CREATE_MUT_KEY,
    mutationFn: async ({ accountId: targetAccountId, opId: _op, _seq, ...body }) => {
      if (_seq !== undefined && getTracker(qc).cancelledSeqs.has(_seq)) {
        throw new Error("Cancelled");
      }
      if (!targetAccountId) throw new Error("No account selected");
      return relay.post<SmartList>("/admin/smart-lists", {
        account_id: targetAccountId,
        ...body,
      });
    },
    onSuccess: async (created, vars) => {
      const target = created?.account_id || vars.accountId;
      if (target) {
        clearSmartListBackgroundError(qc, target, {
          listName: vars.name,
          beforeSeq: vars._seq,
          recordSuccess: true,
        });
        const tracker = getTracker(qc);
        await refreshSmartLists(qc, target, {
          listId: typeof created?.id === "number" ? created.id : undefined,
          seq: vars._seq,
          updater: (prev) =>
            upsertCachedList(prev, created, undefined, true, {
              accountId: target,
              seenListKeys: tracker.seenListKeys,
            }),
        });
      }
    },
    onError: (err, vars) => {
      if (vars._seq !== undefined && getTracker(qc).cancelledSeqs.has(vars._seq)) return;
      recordBackgroundError(
        qc,
        vars.accountId,
        vars.opId,
        err,
        "Unable to create smart list. Try again.",
        { listName: vars.name, seq: vars._seq },
      );
    },
  });
  const stamp = (vars: CreateSmartListInput): SequencedCreateInput => ({
    ...vars,
    accountId: vars.accountId ?? accountId ?? undefined,
    _seq: nextSmartListSeq(qc),
  });
  const cancelPaused = (targetAccountId?: string | null, opId?: string | null) => {
    const n = cancelPausedMutations(
      qc,
      CREATE_MUT_KEY,
      targetAccountId ?? accountId,
      opId,
    );
    if (n > 0) m.reset();
    return n;
  };
  return {
    ...m,
    cancelPaused,
    mutate: (vars: CreateSmartListInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(stamp(vars), opts),
    mutateAsync: (vars: CreateSmartListInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(stamp(vars), opts),
  };
}

export interface UpdateSmartListInput {
  accountId?: string;
  opId?: string;
  id: number;
  name?: string;
  rules?: SmartRules;
  expectedUid?: string | null;
  expectedUpdatedAt?: string | null;
}

interface SequencedUpdateInput extends UpdateSmartListInput {
  _seq?: number;
}

export function useUpdateSmartList(accountId: string | null) {
  const qc = useQueryClient();
  const m = useMutation<SmartList, Error, SequencedUpdateInput>({
    mutationKey: UPDATE_MUT_KEY,
    mutationFn: async ({
      id,
      expectedUid,
      expectedUpdatedAt,
      accountId: _aid,
      opId: _op,
      _seq,
      ...patch
    }) => {
      if (_seq !== undefined && getTracker(qc).cancelledSeqs.has(_seq)) {
        throw new Error("Cancelled");
      }
      const qs = buildQuery({
        expected_uid: expectedUid,
        expected_updated_at: expectedUpdatedAt,
      });
      return relay.patch<SmartList>(`/admin/smart-lists/${id}${qs}`, patch);
    },
    onSuccess: async (updated, vars) => {
      const target = updated?.account_id || vars.accountId;
      if (target) {
        clearSmartListBackgroundError(qc, target, {
          listId: vars.id,
          beforeSeq: vars._seq,
          recordSuccess: true,
        });
        await refreshSmartLists(qc, target, {
          listId: typeof updated?.id === "number" ? updated.id : vars.id,
          seq: vars._seq,
          updater: (prev) => upsertCachedList(prev, updated, vars.expectedUid, false),
        });
      }
    },
    onError: (err, vars) => {
      if (vars._seq !== undefined && getTracker(qc).cancelledSeqs.has(vars._seq)) return;
      recordBackgroundError(
        qc,
        vars.accountId,
        vars.opId,
        err,
        "Unable to save smart list. Try again.",
        { listId: vars.id, seq: vars._seq },
      );
      if (!(err instanceof RelayError) || !vars.accountId) return;
      if (err.status === 404) {
        const tracker = getTracker(qc);
        void refreshSmartLists(qc, vars.accountId, {
          listId: vars.id,
          seq: vars._seq,
          updater: (prev) =>
            removeCachedList(prev, vars.id, vars.expectedUid, {
              accountId: vars.accountId,
              seenListKeys: tracker.seenListKeys,
            }),
        });
      } else if (err.status === 409) {
        void refreshSmartLists(qc, vars.accountId);
      }
    },
  });
  const isPending = useAccountMutationPending(UPDATE_MUT_KEY, accountId);
  const stamp = (vars: UpdateSmartListInput): SequencedUpdateInput => ({
    ...vars,
    accountId: vars.accountId ?? accountId ?? undefined,
    _seq: nextSmartListSeq(qc),
  });
  const cancelPaused = (targetAccountId?: string | null, opId?: string | null) => {
    const n = cancelPausedMutations(
      qc,
      UPDATE_MUT_KEY,
      targetAccountId ?? accountId,
      opId,
    );
    if (n > 0) m.reset();
    return n;
  };
  return {
    ...m,
    isPending,
    cancelPaused,
    mutate: (vars: UpdateSmartListInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(stamp(vars), opts),
    mutateAsync: (vars: UpdateSmartListInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(stamp(vars), opts),
  };
}

export type DeleteSmartListInput =
  | number
  | {
      accountId?: string;
      opId?: string;
      id: number;
      deleteOfList?: boolean;
      expectedUid?: string | null;
    };

interface NormalizedDeleteInput {
  accountId?: string;
  opId?: string;
  id: number;
  deleteOfList: boolean;
  expectedUid?: string | null;
  _seq?: number;
}

export function useDeleteSmartList(accountId: string | null) {
  const qc = useQueryClient();
  const m = useMutation<unknown, Error, NormalizedDeleteInput>({
    mutationKey: DELETE_MUT_KEY,
    mutationFn: async ({ id, deleteOfList, expectedUid, _seq }) => {
      if (_seq !== undefined && getTracker(qc).cancelledSeqs.has(_seq)) {
        throw new Error("Cancelled");
      }
      const qs = buildQuery({
        delete_of_list: deleteOfList ? "true" : undefined,
        expected_uid: expectedUid,
      });
      return relay.delete(`/admin/smart-lists/${id}${qs}`);
    },
    onSuccess: async (_data, vars) => {
      if (vars.accountId) {
        clearSmartListBackgroundError(qc, vars.accountId, {
          listId: vars.id,
          beforeSeq: vars._seq,
          recordSuccess: true,
        });
        const tracker = getTracker(qc);
        await refreshSmartLists(qc, vars.accountId, {
          listId: vars.id,
          seq: vars._seq,
          updater: (prev) =>
            removeCachedList(prev, vars.id, vars.expectedUid, {
              accountId: vars.accountId,
              seenListKeys: tracker.seenListKeys,
            }),
        });
      }
    },
    onError: (err, vars) => {
      if (vars._seq !== undefined && getTracker(qc).cancelledSeqs.has(vars._seq)) return;
      recordBackgroundError(
        qc,
        vars.accountId,
        vars.opId,
        err,
        "Could not delete smart list.",
        { listId: vars.id, seq: vars._seq },
      );
      if (!(err instanceof RelayError) || !vars.accountId) return;
      if (err.status === 404) {
        const tracker = getTracker(qc);
        void refreshSmartLists(qc, vars.accountId, {
          listId: vars.id,
          seq: vars._seq,
          updater: (prev) =>
            removeCachedList(prev, vars.id, vars.expectedUid, {
              accountId: vars.accountId,
              seenListKeys: tracker.seenListKeys,
            }),
        });
      } else if (err.status === 409) {
        void refreshSmartLists(qc, vars.accountId);
      }
    },
  });
  const isPending = useAccountMutationPending(DELETE_MUT_KEY, accountId);
  const normalize = (arg: DeleteSmartListInput): NormalizedDeleteInput =>
    typeof arg === "number"
      ? {
          id: arg,
          deleteOfList: false,
          accountId: accountId ?? undefined,
          _seq: nextSmartListSeq(qc),
        }
      : {
          id: arg.id,
          opId: arg.opId,
          deleteOfList: Boolean(arg.deleteOfList),
          expectedUid: arg.expectedUid,
          accountId: arg.accountId ?? accountId ?? undefined,
          _seq: nextSmartListSeq(qc),
        };
  const cancelPaused = (targetAccountId?: string | null, opId?: string | null) => {
    const n = cancelPausedMutations(
      qc,
      DELETE_MUT_KEY,
      targetAccountId ?? accountId,
      opId,
    );
    if (n > 0) m.reset();
    return n;
  };
  return {
    ...m,
    isPending,
    cancelPaused,
    mutate: (arg: DeleteSmartListInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(normalize(arg), opts),
    mutateAsync: (arg: DeleteSmartListInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(normalize(arg), opts),
  };
}

export interface SetSmartListActiveInput {
  accountId?: string;
  opId?: string;
  id: number;
  active: boolean;
  expectedUid?: string | null;
}

interface SequencedSetActiveInput extends SetSmartListActiveInput {
  _seq?: number;
}

export function useSetSmartListActive(accountId: string | null) {
  const qc = useQueryClient();
  const m = useMutation<SmartList, Error, SequencedSetActiveInput>({
    mutationKey: ACTIVE_MUT_KEY,
    mutationFn: ({ id, active, expectedUid }) => {
      const qs = buildQuery({ expected_uid: expectedUid });
      return relay.post<SmartList>(
        `/admin/smart-lists/${id}/${active ? "activate" : "deactivate"}${qs}`,
        {},
      );
    },
    onSuccess: async (updated, vars) => {
      const target = updated?.account_id || vars.accountId;
      if (target) {
        clearSmartListBackgroundError(qc, target, {
          listId: vars.id,
          beforeSeq: vars._seq,
          recordSuccess: true,
        });
        await refreshSmartLists(qc, target, {
          listId: typeof updated?.id === "number" ? updated.id : vars.id,
          seq: vars._seq,
          updater: (prev) => upsertCachedList(prev, updated, vars.expectedUid, false),
        });
      }
    },
    onError: (err, vars) => {
      recordBackgroundError(
        qc,
        vars.accountId,
        vars.opId,
        err,
        "Something went wrong. Try again.",
        { listId: vars.id, seq: vars._seq },
      );
      if (!(err instanceof RelayError) || !vars.accountId) return;
      if (err.status === 404) {
        const tracker = getTracker(qc);
        void refreshSmartLists(qc, vars.accountId, {
          listId: vars.id,
          seq: vars._seq,
          updater: (prev) =>
            removeCachedList(prev, vars.id, vars.expectedUid, {
              accountId: vars.accountId,
              seenListKeys: tracker.seenListKeys,
            }),
        });
      } else if (err.status === 409) {
        void refreshSmartLists(qc, vars.accountId);
      }
    },
  });
  const isPending = useAccountMutationPending(ACTIVE_MUT_KEY, accountId);
  const stamp = (vars: SetSmartListActiveInput): SequencedSetActiveInput => ({
    ...vars,
    accountId: vars.accountId ?? accountId ?? undefined,
    _seq: nextSmartListSeq(qc),
  });
  return {
    ...m,
    isPending,
    mutate: (vars: SetSmartListActiveInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(stamp(vars), opts),
    mutateAsync: (vars: SetSmartListActiveInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(stamp(vars), opts),
  };
}

export type PreviewSmartListInput = SmartRules | { accountId?: string; rules: SmartRules };

interface NormalizedPreviewInput {
  accountId?: string;
  rules: SmartRules;
}

export function usePreviewSmartList(accountId: string | null) {
  const m = useMutation<SmartPreview, Error, NormalizedPreviewInput>({
    mutationFn: async ({ accountId: targetAccountId, rules }) => {
      if (!targetAccountId) throw new Error("No account selected");
      return relay.post<SmartPreview>("/admin/smart-lists/preview", {
        account_id: targetAccountId,
        rules,
      });
    },
  });
  const normalize = (arg: PreviewSmartListInput): NormalizedPreviewInput =>
    "match" in arg
      ? { rules: arg, accountId: accountId ?? undefined }
      : { rules: arg.rules, accountId: arg.accountId ?? accountId ?? undefined };
  return {
    ...m,
    mutate: (arg: PreviewSmartListInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(normalize(arg), opts),
    mutateAsync: (arg: PreviewSmartListInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(normalize(arg), opts),
  };
}

export function useRosterStatus(accountId: string | null) {
  return useQuery<RosterStatus>({
    queryKey: [ROSTER_KEY, accountId],
    enabled: !!accountId,
    staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.in_progress ? 3_000 : false),
    queryFn: ({ signal }) =>
      relay.get<RosterStatus>(
        `/admin/roster/${encodeURIComponent(accountId!)}/status`,
        undefined,
        signal,
      ),
  });
}

export type RefreshRosterInput = void | { accountId?: string };

export function useRefreshRoster(accountId: string | null) {
  const qc = useQueryClient();
  const m = useMutation<RosterCrawlResult, Error, { accountId?: string }>({
    mutationKey: ROSTER_MUT_KEY,
    mutationFn: async ({ accountId: targetAccountId }) => {
      if (!targetAccountId) throw new Error("No account selected");
      return relay.post<RosterCrawlResult>(
        `/admin/roster/${encodeURIComponent(targetAccountId)}/crawl`,
        {},
      );
    },
    onSuccess: async (_data, vars) => {
      if (vars.accountId) {
        await qc.cancelQueries({ queryKey: [ROSTER_KEY, vars.accountId] });
        void qc.invalidateQueries({ queryKey: [ROSTER_KEY, vars.accountId] });
        await refreshSmartLists(qc, vars.accountId);
      }
    },
  });
  const isPending = useAccountMutationPending(ROSTER_MUT_KEY, accountId);
  const normalize = (arg?: RefreshRosterInput): { accountId?: string } => ({
    accountId: (arg && typeof arg === "object" ? arg.accountId : undefined) ?? accountId ?? undefined,
  });
  return {
    ...m,
    isPending,
    mutate: (arg?: RefreshRosterInput, opts?: Parameters<typeof m.mutate>[1]) =>
      m.mutate(normalize(arg), opts),
    mutateAsync: (arg?: RefreshRosterInput, opts?: Parameters<typeof m.mutateAsync>[1]) =>
      m.mutateAsync(normalize(arg), opts),
  };
}

/** Expand a saved list to its current matching fan-id set — the mass composer
 *  calls this to turn an include/exclude chip into explicit userIds. Fails
 *  closed on missing/mismatched `account_id`, mismatched `uid` (when
 *  `expectedUid` is given, protecting against SQLite ID reuse), or
 *  missing/malformed `fan_ids` so stale or corrupt replies never drop
 *  exclusions, cross accounts, or target a replacement list. */
export async function resolveSmartList(
  id: number,
  expectedAccountId?: string,
  expectedUid?: string | null,
): Promise<FanId[]> {
  const uidTrim = typeof expectedUid === "string" ? expectedUid.trim() : "";
  const qs = uidTrim ? `?expected_uid=${encodeURIComponent(uidTrim)}` : "";
  const r = await relay.get<{
    list_id?: unknown;
    uid?: unknown;
    account_id?: unknown;
    fan_ids?: unknown;
    count?: unknown;
  }>(`/admin/smart-lists/${id}/resolve${qs}`);
  if (!r || typeof r !== "object" || Array.isArray(r)) {
    throw new Error("Smart List resolver returned an invalid response — nothing was sent.");
  }
  if (typeof r.account_id !== "string" || r.account_id.length === 0) {
    throw new Error("Smart List resolver returned an invalid account id — nothing was sent.");
  }
  if (expectedAccountId && r.account_id !== expectedAccountId) {
    throw new Error("Smart List belongs to a different account — nothing was sent.");
  }
  if (typeof r.list_id !== "number" || !Number.isSafeInteger(r.list_id) || r.list_id !== id) {
    throw new Error("Smart List resolver returned a mismatched list id — nothing was sent.");
  }
  if (uidTrim && (typeof r.uid !== "string" || r.uid !== uidTrim)) {
    throw new Error("Smart List was replaced or deleted — refresh and re-select before sending.");
  }
  if (!Array.isArray(r.fan_ids)) {
    throw new Error("Smart List resolver returned an invalid fan list — nothing was sent.");
  }
  const out: FanId[] = [];
  for (const x of r.fan_ids) {
    const parsed = parseWireFanId(x);
    if (parsed === null) {
      throw new Error("Smart List resolver returned an invalid fan id — nothing was sent.");
    }
    out.push(parsed);
  }
  if (typeof r.count !== "number" || !Number.isSafeInteger(r.count) || r.count !== out.length) {
    throw new Error("Smart List resolver returned an inconsistent fan count — nothing was sent.");
  }
  return out;
}
