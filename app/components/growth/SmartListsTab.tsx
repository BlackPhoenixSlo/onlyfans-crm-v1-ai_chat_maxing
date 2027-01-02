"use client";

/**
 * SmartListsTab — Growth → Smart Lists.
 *
 * Saved dynamic fan segments with 26-field rules, 2-step create/edit flow,
 * grouped presets, live count preview, subscriber roster freshness/refresh,
 * background OnlyFans list sync controls, and platform capability gating.
 */

import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Banknote,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";

import { Badge, Button, Card, Input } from "@/components/ui/primitives";
import { errMsg } from "@/components/growth/_bits";
import {
  clearSmartListBackgroundError,
  nextSmartListSeq,
  normalizeSmartListName,
  setSmartListOpObserved,
  useSmartListBackgroundErrors,
  useSmartListOpPaused,
  useSmartListsPage,
  useCreateSmartList,
  useUpdateSmartList,
  useDeleteSmartList,
  useSetSmartListActive,
  usePreviewSmartList,
  useRosterStatus,
  useRefreshRoster,
  type SmartField,
  type SmartOp,
  type SmartRules,
  type SmartList,
  type SmartScope,
  type SmartTimeframe,
} from "@/hooks/useSmartLists";
import {
  EDITOR_PRESETS,
  ENUM_VALUES,
  FIELD_DEFS,
  FIELD_GROUPS,
  MAX_RULES,
  OP_LABEL,
  PRESET_GROUPS,
  PRESETS,
  TIMEFRAME_LABEL,
  buildRules,
  defOf,
  failureOf,
  fieldLabel,
  includesExpired,
  initEditor,
  normalizePlatform,
  opsFor,
  platformDisplayName,
  platformFieldHolds,
  ruleHold,
  rulesHold,
  rulesReducer,
  rulesValid,
  saveRefusal,
  summarizeRules,
  validateRule,
  type FieldHold,
  type GroupedPreset,
} from "@/components/growth/smartListEditorState";
import { cn } from "@/lib/utils";

let nextOpIdSeq = 0;
function mintOpId(prefix: string): string {
  nextOpIdSeq += 1;
  return `${prefix}-${Date.now()}-${nextOpIdSeq}`;
}

const SELECT_CLS =
  "max-w-full min-w-0 bg-bg border border-border rounded-lg px-2.5 py-1.5 text-sm text-fg max-md:py-2.5 max-md:text-base max-md:min-h-11 focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed";

export function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return "never";
  const normalized = /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return "never";
  return d.toLocaleString();
}

function SyncBadge({ list }: { list: SmartList }) {
  if (!list.is_active) return null;
  const s = list.sync_state;
  if (s === "ok") return <Badge color="ok">synced</Badge>;
  if (s === "error") return <Badge color="err">sync error</Badge>;
  if (s === "syncing") return <Badge color="info">syncing…</Badge>;
  if (s === "pending") return <Badge color="warn">catching up</Badge>;
  return <Badge color="muted">queued</Badge>;
}

type Draft =
  | { step: "pick"; key: number }
  | {
      step: "edit";
      key: number;
      editing: SmartList | null;
      name: string;
      rules: SmartRules | null;
    };

export default function SmartListsTab({
  accountId,
  creatorName,
  accountPlatform,
}: {
  accountId: string | null;
  creatorName?: string | null;
  accountPlatform?: string | null;
}) {
  const qc = useQueryClient();
  const pageQ = useSmartListsPage(accountId);
  const createM = useCreateSmartList(accountId);
  const updateM = useUpdateSmartList(accountId);
  const deleteM = useDeleteSmartList(accountId);
  const activeM = useSetSmartListActive(accountId);
  const rosterQ = useRosterStatus(accountId);
  const refreshRosterM = useRefreshRoster(accountId);
  const backgroundErrs = useSmartListBackgroundErrors(accountId);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    list: SmartList;
    key: number;
    opId: string | null;
  } | null>(null);
  const [deleteAlsoOf, setDeleteAlsoOf] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [search, setSearch] = useState("");
  const [localErrs, setLocalErrs] = useState<
    Array<{
      id: string;
      seq: number;
      message: string;
      code: string | null;
      listId?: number;
      listName?: string;
    }>
  >([]);
  const [rosterErr, setRosterErr] = useState<string | null>(null);
  const draftSeqRef = useRef(0);
  const deleteSeqRef = useRef(0);
  const localErrSeqRef = useRef(0);
  const lastLocalSuccessByNameRef = useRef<Map<string, number>>(new Map());
  const lastLocalSuccessByListIdRef = useRef<Map<string, number>>(new Map());
  const rosterSeqRef = useRef(0);
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const draftRef = useRef<Draft | null>(draft);
  draftRef.current = draft;
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const createBtnRef = useRef<HTMLButtonElement | null>(null);

  function captureReturnFocus(trigger?: HTMLElement | null) {
    const candidate =
      trigger && !trigger.closest('[role="dialog"]')
        ? trigger
        : (document.activeElement as HTMLElement | null);
    if (
      candidate &&
      candidate !== document.body &&
      !candidate.closest('[role="dialog"]')
    ) {
      returnFocusRef.current = candidate;
    }
  }
  type OpBucket = "active" | "del" | "roster" | "update";
  const [inFlight, setInFlight] = useState<Record<OpBucket, Record<string, number>>>({
    active: {},
    del: {},
    roster: {},
    update: {},
  });
  const inFlightTokensRef = useRef<Record<OpBucket, Record<string, Set<symbol>>>>({
    active: {},
    del: {},
    roster: {},
    update: {},
  });

  function syncBucketState(bucket: OpBucket, acct: string) {
    const count = inFlightTokensRef.current[bucket][acct]?.size ?? 0;
    setInFlight((prev) => {
      const copy = { ...prev[bucket] };
      if (count === 0) delete copy[acct];
      else copy[acct] = count;
      return { ...prev, [bucket]: copy };
    });
  }

  function clearInFlight(bucket: OpBucket, acct: string | null) {
    if (!acct) return;
    delete inFlightTokensRef.current[bucket][acct];
    syncBucketState(bucket, acct);
  }

  function trackInFlight(bucket: OpBucket, acct: string, fn: () => Promise<unknown>) {
    const existing = inFlightTokensRef.current[bucket][acct];
    if (existing && existing.size > 0) return null;
    const tok = Symbol();
    const set = new Set<symbol>([tok]);
    inFlightTokensRef.current[bucket][acct] = set;
    syncBucketState(bucket, acct);
    return (async () => {
      try {
        return await fn();
      } finally {
        const curSet = inFlightTokensRef.current[bucket][acct];
        if (curSet && curSet.delete(tok)) {
          if (curSet.size === 0) delete inFlightTokensRef.current[bucket][acct];
          syncBucketState(bucket, acct);
        }
      }
    })();
  }

  // Reset all transient modal/filter/error state whenever the selected account changes.
  useEffect(() => {
    draftSeqRef.current += 1;
    deleteSeqRef.current += 1;
    rosterSeqRef.current += 1;
    setDraft(null);
    setDeleteTarget(null);
    setDeleteAlsoOf(false);
    setShowPresets(false);
    setSearch("");
    setLocalErrs([]);
    setRosterErr(null);
  }, [accountId]);

  const lists = pageQ.data?.lists ?? [];
  const platform = normalizePlatform(pageQ.data?.platform ?? accountPlatform);
  const platformName = platformDisplayName(platform);
  const syncSupported = pageQ.data?.sync_supported ?? platform === "onlyfans";
  const maxActive = pageQ.data?.max_active ?? 0;
  // Prefer backend active_count so quota reflects active lists even if a
  // restricted chatter cannot see hidden org-scoped lists on the account.
  const activeCount =
    typeof pageQ.data?.active_count === "number"
      ? pageQ.data.active_count
      : lists.filter((l) => l.is_active).length;

  const needle = search.trim().toLowerCase();
  const shown = needle
    ? lists.filter((l) => l.name.toLowerCase().includes(needle))
    : lists;

  const openPicker = (trigger?: HTMLElement | null) => {
    captureReturnFocus(trigger);
    const key = ++draftSeqRef.current;
    setDraft({ step: "pick", key });
  };
  const openEditor = (
    editing: SmartList | null,
    name = "",
    rules: SmartRules | null = null,
    trigger?: HTMLElement | null,
  ) => {
    captureReturnFocus(trigger);
    const key = ++draftSeqRef.current;
    setDraft({
      step: "edit",
      key,
      editing,
      name: editing?.name ?? name,
      rules: editing ? editing.rules : rules,
    });
  };

  async function actActive(listId: number, fn: (opId: string) => Promise<unknown>) {
    if (!accountId) return;
    const originAccountId = accountId;
    const originPlatform = platform;
    const opId = mintOpId("act");
    const localSeq = ++localErrSeqRef.current;
    const bgSeq = nextSmartListSeq(qc);
    const run = trackInFlight("active", originAccountId, () => fn(opId));
    if (!run) return;
    setLocalErrs((prev) =>
      prev.filter((e) => !(e.listId === listId && e.seq < localSeq)),
    );
    clearSmartListBackgroundError(qc, originAccountId, {
      listId,
      beforeSeq: bgSeq,
    });
    try {
      await run;
      const k = `${originAccountId}:${listId}`;
      if (localSeq > (lastLocalSuccessByListIdRef.current.get(k) ?? 0)) {
        lastLocalSuccessByListIdRef.current.set(k, localSeq);
      }
      clearSmartListBackgroundError(qc, originAccountId, {
        listId,
        beforeSeq: bgSeq,
        recordSuccess: true,
      });
    } catch (e) {
      const k = `${originAccountId}:${listId}`;
      if (
        accountIdRef.current === originAccountId &&
        localSeq >= (lastLocalSuccessByListIdRef.current.get(k) ?? 0)
      ) {
        const entry = {
          id: opId,
          seq: localSeq,
          ...failureOf(e, "Something went wrong. Try again.", originPlatform),
          listId,
        };
        setLocalErrs((prev) => [...prev.filter((x) => x.id !== opId), entry]);
      }
    }
  }

  async function onRefreshRoster() {
    if (!accountId) return;
    const originAccountId = accountId;
    const run = trackInFlight("roster", originAccountId, () =>
      refreshRosterM.mutateAsync({ accountId: originAccountId }),
    );
    if (!run) return;
    const seq = ++rosterSeqRef.current;
    setRosterErr(null);
    try {
      await run;
    } catch (e) {
      if (rosterSeqRef.current === seq) {
        setRosterErr(errMsg(e, "Roster refresh failed."));
      }
    }
  }

  function openDeleteDialog(list: SmartList, trigger?: HTMLElement | null) {
    captureReturnFocus(trigger);
    const key = ++deleteSeqRef.current;
    setDeleteAlsoOf(false);
    setDeleteTarget({ list, key, opId: null });
  }

  async function confirmDelete() {
    if (!deleteTarget || !accountId) return;
    const originAccountId = accountId;
    const originPlatform = platform;
    const { list: target, key: delKey } = deleteTarget;
    const deleteOfList =
      syncSupported && deleteAlsoOf && target.of_list_id != null;
    const opId = mintOpId("del");
    const localSeq = ++localErrSeqRef.current;
    const bgSeq = nextSmartListSeq(qc);
    const run = trackInFlight("del", originAccountId, () =>
      deleteM.mutateAsync({
        accountId: originAccountId,
        opId,
        id: target.id,
        deleteOfList,
        expectedUid: target.uid ?? undefined,
      }),
    );
    if (!run) return;
    setDeleteTarget((cur) => (cur?.key === delKey ? { ...cur, opId } : cur));
    setLocalErrs((prev) =>
      prev.filter((e) => !(e.listId === target.id && e.seq < localSeq)),
    );
    clearSmartListBackgroundError(qc, originAccountId, {
      listId: target.id,
      beforeSeq: bgSeq,
    });
    try {
      await run;
      const k = `${originAccountId}:${target.id}`;
      if (localSeq > (lastLocalSuccessByListIdRef.current.get(k) ?? 0)) {
        lastLocalSuccessByListIdRef.current.set(k, localSeq);
      }
      clearSmartListBackgroundError(qc, originAccountId, {
        listId: target.id,
        beforeSeq: bgSeq,
        recordSuccess: true,
      });
      setDeleteTarget((cur) => (cur?.key === delKey ? null : cur));
      if (deleteSeqRef.current === delKey) setDeleteAlsoOf(false);
    } catch (e) {
      const k = `${originAccountId}:${target.id}`;
      if (
        accountIdRef.current === originAccountId &&
        localSeq >= (lastLocalSuccessByListIdRef.current.get(k) ?? 0)
      ) {
        const entry = {
          id: opId,
          seq: localSeq,
          ...failureOf(e, "Could not delete smart list.", originPlatform),
          listId: target.id,
        };
        setLocalErrs((prev) => [...prev.filter((x) => x.id !== opId), entry]);
      }
      setDeleteTarget((cur) => (cur?.key === delKey ? null : cur));
      if (deleteSeqRef.current === delKey) setDeleteAlsoOf(false);
    }
  }

  const roster = rosterQ.data;
  const activePending =
    activeM.isPending || Boolean(accountId && (inFlight.active[accountId] ?? 0) > 0);
  const deletePending =
    deleteM.isPending || Boolean(accountId && (inFlight.del[accountId] ?? 0) > 0);
  const updatePending =
    updateM.isPending || Boolean(accountId && (inFlight.update[accountId] ?? 0) > 0);
  const rowMutating = activePending || deletePending || updatePending;
  const rosterPending =
    refreshRosterM.isPending ||
    Boolean(accountId && (inFlight.roster[accountId] ?? 0) > 0);
  const deletePaused = useSmartListOpPaused("delete", deleteTarget?.opId ?? null);
  const displayedActionErrs = useMemo(() => {
    const out: Array<{
      key: string;
      bgId?: string;
      localId?: string;
      message: string;
      code: string | null;
    }> = [];
    const seenIds = new Set<string>();
    const localIds = new Set(localErrs.map((e) => e.id));
    for (const b of backgroundErrs) {
      const f = failureOf(b.error, b.fallback, platform);
      out.push({
        key: b.id,
        bgId: b.id,
        localId: localIds.has(b.id) ? b.id : undefined,
        ...f,
      });
      seenIds.add(b.id);
    }
    for (const l of localErrs) {
      if (seenIds.has(l.id)) continue;
      out.push({
        key: l.id,
        localId: l.id,
        message: l.message,
        code: l.code,
      });
      seenIds.add(l.id);
    }
    return out;
  }, [backgroundErrs, localErrs, platform]);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-fg">Smart Lists</h2>
          <p className="text-sm text-fg-dim">
            {syncSupported
              ? "Saved dynamic fan lists — build rules once, reuse them in mass messages and automations, or sync them to OnlyFans lists."
              : `Saved dynamic fan lists for ${platformName} — build rules once and reuse them in automations.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-52">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-dim"
              aria-hidden
            />
            <Input
              aria-label="Search list name"
              placeholder="Search list name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8 pr-8"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-dim hover:text-fg"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setShowPresets((v) => !v)}
            disabled={!accountId}
          >
            Presets
          </Button>
          <Button
            ref={createBtnRef}
            size="sm"
            variant="primary"
            onClick={(e) => openPicker(e.currentTarget)}
            disabled={!accountId}
          >
            <Plus className="h-4 w-4" aria-hidden />
            Create list
          </Button>
        </div>
      </header>

      {accountId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-elev-1/50 px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            {syncSupported && maxActive > 0 && (
              <span className="font-medium text-fg">
                {activeCount} / {maxActive} lists syncing to OnlyFans
              </span>
            )}
            {!syncSupported && (
              <span className="text-fg-dim">
                OnlyFans list sync isn&apos;t available on {platformName}. Saved lists still work locally in automations.
              </span>
            )}
            {roster && (
              <span className="flex items-center gap-1.5 text-fg-dim">
                <Badge color={roster.fresh ? "ok" : "warn"}>
                  {roster.fresh ? "Roster fresh" : "Roster stale"}
                </Badge>
                <span>
                  {roster.crawled_at
                    ? `Updated ${fmtWhen(roster.crawled_at)} · ${roster.active_count} active`
                    : "Not crawled yet"}
                </span>
              </span>
            )}
          </div>
          <Button
            size="sm"
            variant="ghost"
            disabled={rosterPending || roster?.in_progress}
            onClick={() => void onRefreshRoster()}
          >
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5",
                (rosterPending || roster?.in_progress) && "animate-spin",
              )}
              aria-hidden
            />
            {rosterPending || roster?.in_progress
              ? "Refreshing roster…"
              : "Refresh roster"}
          </Button>
        </div>
      )}

      {rosterErr && (
        <div role="alert" className="text-xs text-err">
          {rosterErr}
        </div>
      )}

      {showPresets && accountId && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-fg">Start from a preset</h3>
            <button
              type="button"
              onClick={() => setShowPresets(false)}
              className="text-fg-dim hover:text-fg"
              aria-label="Close presets"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {PRESET_GROUPS.map((g) => (
            <div key={g} className="space-y-1.5">
              <div className="text-[11px] uppercase tracking-wide text-fg-dim">{g}</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {PRESETS.filter((p) => p.group === g).map((p) => (
                  <PresetCard
                    key={p.name}
                    preset={p}
                    hold={rulesHold(p.rules.rules, platform)}
                    onPick={() => {
                      openEditor(null, p.name, p.rules);
                      setShowPresets(false);
                    }}
                  />
                ))}
              </div>
            </div>
          ))}
        </Card>
      )}

      {displayedActionErrs.length > 0 && (
        <div className="space-y-1.5">
          {displayedActionErrs.map((item) => (
            <div
              key={item.key}
              role="alert"
              data-refusal-code={item.code ?? undefined}
              className="flex items-start justify-between gap-2 rounded-lg border border-err/30 bg-err/10 px-3 py-2 text-xs text-err"
            >
              <span>{item.message}</span>
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={() => {
                  if (item.bgId) {
                    clearSmartListBackgroundError(qc, accountId, { id: item.bgId });
                  }
                  if (item.localId) {
                    setLocalErrs((prev) => prev.filter((e) => e.id !== item.localId));
                  }
                }}
                className="shrink-0 text-err/70 hover:text-err"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}

      {!accountId ? (
        <Card className="p-6 text-center text-sm text-fg-dim">
          No creator connected yet.
        </Card>
      ) : pageQ.isLoading ? (
        <div className="text-sm text-fg-dim py-4">Loading smart lists…</div>
      ) : pageQ.isError ? (
        <Card className="p-4 flex items-center justify-between gap-3 border-err/30">
          <span className="text-sm text-err">
            {errMsg(pageQ.error, "Failed to load smart lists.")}
          </span>
          <Button size="sm" variant="secondary" onClick={() => void pageQ.refetch()}>
            Retry
          </Button>
        </Card>
      ) : lists.length === 0 ? (
        <Card className="p-8 text-center space-y-3">
          <p className="text-sm text-fg-dim">You haven&apos;t created a smart list yet.</p>
          <Button size="sm" variant="primary" onClick={(e) => openPicker(e.currentTarget)}>
            <Plus className="h-4 w-4" aria-hidden />
            Create list
          </Button>
        </Card>
      ) : shown.length === 0 ? (
        <Card className="p-6 text-center text-sm text-fg-dim">
          No smart lists match &quot;{search}&quot;.
        </Card>
      ) : (
        <Card className="relative p-0 overflow-hidden">
          <div className="relative overflow-x-auto">
            <table aria-label="Smart lists" className="w-full min-w-[720px] text-left text-sm">
              <thead className="border-b border-border bg-bg-elev-1/60 text-[11px] uppercase tracking-wide text-fg-dim">
                <tr>
                  <th className="px-4 py-2.5 font-medium">List name</th>
                  <th className="px-4 py-2.5 font-medium">Criteria</th>
                  <th className="px-4 py-2.5 font-medium">Incl. expired</th>
                  <th className="px-4 py-2.5 font-medium">Fans</th>
                  <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {shown.map((l) => {
                  const isCorrupt = !l.rules || Boolean(l.rules_corrupt);
                  const locked = l.sync_state === "syncing";
                  const full = !l.is_active && maxActive > 0 && activeCount >= maxActive;
                  const held = l.rules ? rulesHold(l.rules.rules ?? [], platform) : null;
                  const syncDisabledReason = locked
                    ? "Syncing with OnlyFans — try again in a minute"
                    : !l.is_active && !syncSupported
                      ? `List sync is only available on OnlyFans`
                      : !l.is_active && isCorrupt
                        ? "Repair invalid rules before syncing"
                        : !l.is_active && held
                          ? held.reason
                          : full
                            ? `A maximum of ${maxActive} smart lists can sync`
                            : undefined;

                  return (
                    <tr key={l.id} className="hover:bg-bg-elev-1/40 transition-colors">
                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-2 font-medium text-fg">
                          <span>{l.name}</span>
                          {isCorrupt && <Badge color="err">invalid</Badge>}
                          <SyncBadge list={l} />
                        </div>
                        {l.is_active && (
                          <div className="mt-0.5 text-[11px] text-fg-dim">
                            Last updated {fmtWhen(l.synced_at)}
                          </div>
                        )}
                        {l.is_active && l.sync_error && (
                          <div className="mt-0.5 text-[11px] text-err">
                            {l.sync_error}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-xs text-fg-dim">
                        {summarizeRules(l.rules, platform)}
                      </td>
                      <td
                        className="px-4 py-3 align-top"
                        title={held?.reason}
                        data-refusal-code={held?.code}
                      >
                        {isCorrupt || held ? (
                          <span className="text-fg-dim">-</span>
                        ) : includesExpired(l.rules) ? (
                          <Badge color="ok">Includes</Badge>
                        ) : (
                          <Badge color="err">Excludes</Badge>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-fg">
                        {l.is_active && l.member_count != null ? l.member_count : "-"}
                      </td>
                      <td className="px-4 py-3 align-top">
                        <div className="flex items-center justify-end gap-1.5">
                          {l.is_active &&
                            l.sync_state === "error" &&
                            syncSupported &&
                            !isCorrupt &&
                            !held && (
                              <Button
                                size="sm"
                                variant="secondary"
                                aria-label={`Retry sync ${l.name}`}
                                disabled={rowMutating || locked}
                                onClick={() =>
                                  void actActive(l.id, (opId) =>
                                    activeM.mutateAsync({
                                      accountId: accountId ?? undefined,
                                      opId,
                                      id: l.id,
                                      active: true,
                                      expectedUid: l.uid ?? undefined,
                                    }),
                                  )
                                }
                              >
                                Retry
                              </Button>
                            )}
                          <Button
                            size="sm"
                            variant={l.is_active ? "secondary" : "ghost"}
                            aria-label={`${l.is_active ? "Stop syncing" : "Sync"} ${l.name}`}
                            title={syncDisabledReason}
                            disabled={rowMutating || Boolean(syncDisabledReason)}
                            onClick={() =>
                              void actActive(l.id, (opId) =>
                                activeM.mutateAsync({
                                  accountId: accountId ?? undefined,
                                  opId,
                                  id: l.id,
                                  active: !l.is_active,
                                  expectedUid: l.uid ?? undefined,
                                }),
                              )
                            }
                          >
                            {l.is_active ? "Stop sync" : "Sync"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Edit ${l.name}`}
                            title={locked ? "Syncing with OnlyFans — try again in a minute" : "Edit"}
                            disabled={locked || rowMutating}
                            onClick={(e) => openEditor(l, "", null, e.currentTarget)}
                            className="relative"
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden />
                            <span className="sr-only">Edit</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete ${l.name}`}
                            title={locked ? "Syncing with OnlyFans — try again in a minute" : "Delete"}
                            disabled={locked || rowMutating}
                            onClick={(e) => openDeleteDialog(l, e.currentTarget)}
                            className="relative text-fg-dim hover:text-err"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            <span className="sr-only">Delete</span>
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {draft?.step === "pick" && accountId && (
        <SmartListTypePicker
          creatorName={creatorName}
          platform={platform}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={createBtnRef}
          onClose={() => setDraft(null)}
          onPick={(name, rules) => openEditor(null, name, rules)}
        />
      )}

      {draft?.step === "edit" && accountId && (() => {
        const liveRow =
          draft.editing && pageQ.data
            ? (lists.find(
                (l) =>
                  l.id === draft.editing!.id &&
                  (!draft.editing!.uid || !l.uid || l.uid === draft.editing!.uid),
              ) ?? null)
            : undefined;
        return (
        <SmartListEditor
          key={`${accountId}:${draft.key}`}
          accountId={accountId}
          creatorName={creatorName?.trim() || null}
          platform={platform}
          editing={draft.editing}
          liveRow={liveRow}
          initialName={draft.name}
          initialRules={draft.rules}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={createBtnRef}
          onReloadLatest={liveRow ? () => openEditor(liveRow) : undefined}
          onCancelQueued={(opId) => {
            if (draft.editing) {
              updateM.cancelPaused?.(accountId, opId);
              clearInFlight("update", accountId);
            } else {
              createM.cancelPaused?.(accountId, opId);
            }
            setDraft(null);
          }}
          onBack={draft.editing ? undefined : () => openPicker()}
          onClose={() => setDraft(null)}
          onSave={async (name, rules, opId) => {
            const draftKey = draft.key;
            const originAcct = accountId;
            const originPlatform = platform;
            const isEditing = Boolean(draft.editing);
            const editId = draft.editing?.id;
            const normName = normalizeSmartListName(name) || undefined;
            const localSeq = ++localErrSeqRef.current;
            const bgSeq = nextSmartListSeq(qc);
            try {
              if (draft.editing) {
                const payload =
                  rules === undefined
                    ? {
                        accountId: originAcct,
                        opId,
                        id: draft.editing.id,
                        name,
                        ...(draft.editing.uid ? { expectedUid: draft.editing.uid } : {}),
                        ...(draft.editing.updated_at
                          ? { expectedUpdatedAt: draft.editing.updated_at }
                          : {}),
                      }
                    : {
                        accountId: originAcct,
                        opId,
                        id: draft.editing.id,
                        name,
                        rules,
                        ...(draft.editing.uid ? { expectedUid: draft.editing.uid } : {}),
                        ...(draft.editing.updated_at
                          ? { expectedUpdatedAt: draft.editing.updated_at }
                          : {}),
                      };
                const run = trackInFlight("update", originAcct, () =>
                  updateM.mutateAsync(payload),
                );
                if (!run) return;
                await run;
                if (editId !== undefined) {
                  const k = `${originAcct}:${editId}`;
                  if (localSeq > (lastLocalSuccessByListIdRef.current.get(k) ?? 0)) {
                    lastLocalSuccessByListIdRef.current.set(k, localSeq);
                  }
                }
                setLocalErrs((prev) =>
                  prev.filter((e) => !(e.listId === editId && e.seq < localSeq)),
                );
                clearSmartListBackgroundError(qc, originAcct, {
                  listId: editId,
                  beforeSeq: bgSeq,
                  recordSuccess: true,
                });
              } else {
                await createM.mutateAsync({
                  accountId: originAcct,
                  opId,
                  name,
                  rules: rules ?? { match: "all", rules: [] },
                });
                if (normName) {
                  const k = `${originAcct}:${normName}`;
                  if (localSeq > (lastLocalSuccessByNameRef.current.get(k) ?? 0)) {
                    lastLocalSuccessByNameRef.current.set(k, localSeq);
                  }
                  setLocalErrs((prev) =>
                    prev.filter(
                      (e) => !(e.listName === normName && e.seq < localSeq),
                    ),
                  );
                  clearSmartListBackgroundError(qc, originAcct, {
                    listName: normName,
                    beforeSeq: bgSeq,
                    recordSuccess: true,
                  });
                }
              }
              setDraft((cur) => (cur?.key === draftKey ? null : cur));
            } catch (e) {
              const superseded =
                editId !== undefined
                  ? localSeq <
                    (lastLocalSuccessByListIdRef.current.get(`${originAcct}:${editId}`) ?? 0)
                  : Boolean(
                      normName &&
                        localSeq <
                          (lastLocalSuccessByNameRef.current.get(`${originAcct}:${normName}`) ?? 0),
                    );
              if (
                !superseded &&
                draftRef.current?.key !== draftKey &&
                accountIdRef.current === originAcct
              ) {
                const entry = {
                  id: opId,
                  seq: localSeq,
                  ...failureOf(
                    e,
                    isEditing
                      ? "Unable to save smart list. Try again."
                      : "Unable to create smart list. Try again.",
                    originPlatform,
                  ),
                  ...(editId !== undefined
                    ? { listId: editId }
                    : { listName: normName }),
                };
                setLocalErrs((prev) => [...prev.filter((x) => x.id !== opId), entry]);
              }
              throw e;
            }
          }}
        />
        );
      })()}

      {deleteTarget && (
        <ModalShell
          title="Delete smart list?"
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={createBtnRef}
          closeDisabled={deletePending && !deletePaused}
          onClose={() => {
            if (deletePending && deletePaused) {
              deleteM.cancelPaused?.(accountId, deleteTarget.opId);
              clearInFlight("del", accountId);
              setDeleteTarget(null);
              setDeleteAlsoOf(false);
            } else if (!deletePending) {
              setDeleteTarget(null);
              setDeleteAlsoOf(false);
            }
          }}
          footer={
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={deletePending && !deletePaused}
                onClick={() => {
                  if (deletePending && deletePaused) {
                    deleteM.cancelPaused?.(accountId, deleteTarget.opId);
                    clearInFlight("del", accountId);
                  }
                  setDeleteTarget(null);
                  setDeleteAlsoOf(false);
                }}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={deletePending}
                onClick={() => void confirmDelete()}
              >
                {deletePending ? (deletePaused ? "Queued offline…" : "Deleting…") : "Delete"}
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-sm text-fg">
            <p>
              &quot;{deleteTarget.list.name}&quot; will be deleted. Messages already sent are not affected.
            </p>
            {syncSupported && deleteTarget.list.of_list_id != null && (
              <label
                className={cn(
                  "flex items-center gap-2 text-sm text-fg",
                  deletePending && "opacity-50 cursor-not-allowed",
                )}
              >
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-accent"
                  disabled={deletePending}
                  checked={deleteAlsoOf}
                  onChange={(e) => {
                    if (!deletePending) setDeleteAlsoOf(e.target.checked);
                  }}
                />
                Also delete the OnlyFans list
              </label>
            )}
          </div>
        </ModalShell>
      )}
    </div>
  );
}

const FOCUSABLE_SEL =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)).filter(
    (el) =>
      !el.matches(":disabled") &&
      !el.closest("[hidden],[inert],fieldset[disabled]") &&
      el.tabIndex >= 0,
  );
}

function ModalShell({
  title,
  ariaLabel,
  returnFocusRef,
  fallbackFocusRef,
  closeDisabled = false,
  onClose,
  footer,
  children,
}: {
  title: ReactNode;
  ariaLabel?: string;
  returnFocusRef?: { current: HTMLElement | null };
  fallbackFocusRef?: { current: HTMLElement | null };
  closeDisabled?: boolean;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useRef(`sl-modal-${Math.random().toString(36).slice(2)}`).current;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;

  // Move focus into the modal on open, trap Tab/Shift+Tab and focusin inside
  // the dialog so background controls cannot be activated via keyboard, and
  // restore focus to the page trigger when the last modal closes (even across
  // Picker -> Editor transitions).
  useEffect(() => {
    const localPrev = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!closeDisabledRef.current) onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const el = dialogRef.current;
      if (!el) return;
      const items = getFocusableElements(el);
      if (items.length === 0) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!active || !el.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === el)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = dialogRef.current;
      if (!el) return;
      const target = e.target as Node | null;
      if (target && !el.contains(target)) {
        const items = getFocusableElements(el);
        (items[0] ?? el).focus();
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocusIn);
      if (!document.querySelector('[role="dialog"][aria-modal="true"]')) {
        const target =
          (returnFocusRef?.current && returnFocusRef.current.isConnected
            ? returnFocusRef.current
            : null) ??
          (localPrev && localPrev !== document.body && localPrev.isConnected
            ? localPrev
            : null) ??
          (fallbackFocusRef?.current && fallbackFocusRef.current.isConnected
            ? fallbackFocusRef.current
            : null);
        if (returnFocusRef) returnFocusRef.current = null;
        target?.focus();
      }
    };
  }, [returnFocusRef, fallbackFocusRef]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3"
      onMouseDown={(e) => {
        if (!closeDisabled && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : titleId}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-panel shadow-xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h3 id={titleId} className="text-base font-semibold text-fg">
            {title}
          </h3>
          <button
            type="button"
            disabled={closeDisabled}
            onClick={() => {
              if (!closeDisabled) onClose();
            }}
            aria-label="Close"
            className="text-fg-dim hover:text-fg disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className="overflow-y-auto overflow-x-hidden px-5 py-4">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

function PresetCard({
  preset,
  hold,
  onPick,
}: {
  preset: GroupedPreset;
  hold: FieldHold | null;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={Boolean(hold)}
      title={hold?.reason ?? preset.hint}
      data-refusal-code={hold?.code}
      onClick={onPick}
      className={cn(
        "w-full rounded-lg border border-border px-3 py-2 text-left transition-colors",
        hold
          ? "cursor-not-allowed opacity-50"
          : "hover:border-accent hover:bg-bg-elev-1",
      )}
    >
      <div className="text-xs font-medium text-fg">{preset.name}</div>
      <div className="mt-0.5 text-[11px] text-fg-dim">
        {hold ? hold.reason : preset.hint}
      </div>
    </button>
  );
}

const STARTER_CARDS: ReadonlyArray<{
  title: string;
  desc: string;
  icon: typeof Banknote;
  name: string;
  rules: SmartRules | null;
}> = [
  {
    title: "Segment by total spend",
    desc: "Group fans by their spending power",
    icon: Banknote,
    name: "",
    rules: { match: "all", rules: [{ field: "lifetime_spend", op: ">=", value: 10000 }] },
  },
  {
    title: "New fans",
    desc: "Group fans who recently subscribed",
    icon: UserPlus,
    name: "New fans",
    rules: {
      match: "all",
      rules: [
        { field: "status", op: "==", value: "active" },
        { field: "sub_start", op: "within_last", value: 7 },
      ],
    },
  },
  {
    title: "Start from scratch",
    desc: "Build custom criteria with a clean list",
    icon: SlidersHorizontal,
    name: "",
    rules: null,
  },
];

function SmartListTypePicker({
  creatorName,
  platform,
  returnFocusRef,
  fallbackFocusRef,
  onClose,
  onPick,
}: {
  creatorName?: string | null;
  platform: string;
  returnFocusRef?: { current: HTMLElement | null };
  fallbackFocusRef?: { current: HTMLElement | null };
  onClose: () => void;
  onPick: (name: string, rules: SmartRules | null) => void;
}) {
  const titleText = creatorName
    ? `Create smart list for ${creatorName}`
    : "Create smart list";
  return (
    <ModalShell
      title={
        creatorName ? (
          <>
            Create smart list for <span className="text-accent">{creatorName}</span>
          </>
        ) : (
          "Create smart list"
        )
      }
      ariaLabel={titleText}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      onClose={onClose}
      footer={
        <Button size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {STARTER_CARDS.map((card) => {
            const Icon = card.icon;
            const hold = card.rules ? rulesHold(card.rules.rules, platform) : null;
            return (
              <button
                key={card.title}
                type="button"
                disabled={Boolean(hold)}
                title={hold?.reason ?? card.desc}
                data-refusal-code={hold?.code}
                onClick={() => onPick(card.name, card.rules)}
                className={cn(
                  "flex flex-col items-center rounded-xl border border-border bg-bg-elev-1 px-4 py-5 text-center transition-colors",
                  hold
                    ? "cursor-not-allowed opacity-50"
                    : "hover:border-accent hover:bg-bg-elev-2",
                )}
              >
                <Icon className="mb-3 h-7 w-7 text-accent" aria-hidden />
                <span className="text-sm font-medium text-fg">{card.title}</span>
                <span className="mt-1.5 text-xs leading-snug text-fg-dim">
                  {hold ? hold.reason : card.desc}
                </span>
              </button>
            );
          })}
        </div>

        <div className="space-y-2 border-t border-border pt-4">
          <div className="text-xs text-fg-dim">Quick presets</div>
          <div role="group" aria-label="Quick presets" className="flex flex-wrap gap-1.5">
            {EDITOR_PRESETS.map((p) => {
              const pHold = rulesHold(p.rules.rules, platform);
              return (
                <button
                  key={p.name}
                  type="button"
                  title={pHold?.reason ?? p.hint}
                  disabled={Boolean(pHold)}
                  data-refusal-code={pHold?.code}
                  onClick={() => onPick(p.name, p.rules)}
                  className={cn(
                    "rounded-full border border-border px-2.5 py-1 text-xs text-fg transition-colors",
                    pHold
                      ? "cursor-not-allowed opacity-50"
                      : "hover:border-accent hover:text-accent",
                  )}
                >
                  {p.name}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </ModalShell>
  );
}

function SmartListEditor({
  accountId,
  creatorName,
  platform,
  editing,
  liveRow,
  initialName,
  initialRules,
  returnFocusRef,
  fallbackFocusRef,
  onReloadLatest,
  onCancelQueued,
  onBack,
  onClose,
  onSave,
}: {
  accountId: string;
  creatorName?: string | null;
  platform: string;
  editing: SmartList | null;
  liveRow?: SmartList | null;
  initialName: string;
  initialRules: SmartRules | null;
  returnFocusRef?: { current: HTMLElement | null };
  fallbackFocusRef?: { current: HTMLElement | null };
  onReloadLatest?: () => void;
  onCancelQueued?: (opId: string | null) => void;
  onBack?: () => void;
  onClose: () => void;
  onSave: (name: string, rules: SmartRules | undefined, opId: string) => Promise<void>;
}) {
  const qc = useQueryClient();
  const previewM = usePreviewSmartList(accountId);
  const isCorrupt = editing !== null && editing.rules === null;
  const [repairing, setRepairing] = useState(false);
  const [st, dispatch] = useReducer(rulesReducer, null, () =>
    initEditor(initialName, initialRules, platform),
  );
  const [busy, setBusy] = useState(false);
  const [saveOpId, setSaveOpId] = useState<string | null>(null);
  const saveOpIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const opSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setSmartListOpObserved(qc, saveOpIdRef.current, false);
    };
  }, [qc]);
  useEffect(() => {
    if (!saveOpId) return;
    setSmartListOpObserved(qc, saveOpId, true);
    return () => {
      setSmartListOpObserved(qc, saveOpId, false);
    };
  }, [qc, saveOpId]);
  const savePaused = useSmartListOpPaused(editing ? "update" : "create", saveOpId);

  const editDispatch = (action: Parameters<typeof dispatch>[0]) => {
    if (busyRef.current) return;
    dispatch(action);
  };

  const holds = useMemo(() => platformFieldHolds(platform), [platform]);
  const initialWireRules = useMemo(() => {
    if (!editing?.rules) return null;
    return JSON.stringify(buildRules(initEditor(editing.name, editing.rules, platform)));
  }, [editing, platform]);

  const currentWireRules = useMemo(() => buildRules(st), [st]);
  const rulesChanged = useMemo(() => {
    if (editing === null) return true;
    if (isCorrupt) return repairing;
    return JSON.stringify(currentWireRules) !== initialWireRules;
  }, [editing, isCorrupt, repairing, currentWireRules, initialWireRules]);

  const valid = rulesValid(st);
  const hold = isCorrupt && !repairing ? null : rulesHold(st.rows, platform);
  const corruptBlocked = isCorrupt && !repairing;
  const externallyDeleted = !busy && editing !== null && liveRow === null;
  const externallyChanged = useMemo(() => {
    if (busy || !editing || !liveRow) return false;
    return (
      (liveRow.updated_at ?? null) !== (editing.updated_at ?? null) ||
      liveRow.name !== editing.name ||
      JSON.stringify(liveRow.rules) !== JSON.stringify(editing.rules)
    );
  }, [busy, editing, liveRow]);
  const lockDismiss = busy && !savePaused;
  const lockDismissRef = useRef(lockDismiss);
  lockDismissRef.current = lockDismiss;

  async function doPreview() {
    if (busyRef.current || corruptBlocked || hold || !valid) return;
    const rev = st.rev;
    const opSeq = ++opSeqRef.current;
    dispatch({ type: "start", opSeq });
    const wire =
      editing?.rules && !rulesChanged ? editing.rules : buildRules(st);
    try {
      const data = await previewM.mutateAsync({ accountId, rules: wire });
      if (mountedRef.current) dispatch({ type: "previewed", rev, opSeq, data });
    } catch (e) {
      if (mountedRef.current) {
        dispatch({
          type: "previewFailed",
          rev,
          opSeq,
          ...failureOf(e, "Preview failed.", platform),
        });
      }
    }
  }

  async function save() {
    if (busyRef.current) return;
    if (externallyDeleted) {
      dispatch({
        type: "saveFailed",
        opSeq: ++opSeqRef.current,
        message: "This smart list was deleted elsewhere.",
      });
      return;
    }
    if (externallyChanged) {
      dispatch({
        type: "saveFailed",
        opSeq: ++opSeqRef.current,
        message:
          "This smart list was updated elsewhere — reload the latest version before saving.",
      });
      return;
    }
    if (corruptBlocked) {
      dispatch({
        type: "saveFailed",
        opSeq: ++opSeqRef.current,
        message: "Stored rules are invalid — click Replace rules to repair or delete this list.",
      });
      return;
    }
    if (hold) {
      dispatch({
        type: "saveFailed",
        opSeq: ++opSeqRef.current,
        message: hold.reason,
        code: hold.code,
      });
      return;
    }
    const reason = saveRefusal(st);
    if (reason) {
      dispatch({ type: "saveRefused", reason });
      return;
    }
    const saveSeq = ++opSeqRef.current;
    const opId = mintOpId(editing ? "upd" : "crt");
    saveOpIdRef.current = opId;
    setSmartListOpObserved(qc, opId, true);
    setSaveOpId(opId);
    dispatch({ type: "start", opSeq: saveSeq });
    busyRef.current = true;
    setBusy(true);
    try {
      await onSave(st.name.trim(), rulesChanged ? buildRules(st) : undefined, opId);
    } catch (e) {
      if (mountedRef.current) {
        dispatch({
          type: "saveFailed",
          opSeq: ++opSeqRef.current,
          ...failureOf(
            e,
            editing
              ? "Unable to save smart list. Try again."
              : "Unable to create smart list. Try again.",
            platform,
          ),
        });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  const titleText = editing
    ? "Edit smart list"
    : creatorName
      ? `Create smart list for ${creatorName}`
      : "Create smart list";

  return (
    <ModalShell
      title={
        editing ? (
          "Edit smart list"
        ) : creatorName ? (
          <>
            Create smart list for <span className="text-accent">{creatorName}</span>
          </>
        ) : (
          "Create smart list"
        )
      }
      ariaLabel={titleText}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      closeDisabled={lockDismiss}
      onClose={() => {
        if (!lockDismissRef.current) onClose();
      }}
      footer={
        <>
          {onBack && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (!busyRef.current) onBack();
              }}
              className="mr-auto"
            >
              Back
            </Button>
          )}
          {busy && savePaused ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onCancelQueued?.(saveOpId);
                }}
              >
                Cancel save
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={onClose}
              >
                Close (stays queued)
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={lockDismiss}
              onClick={() => {
                if (!lockDismissRef.current) onClose();
              }}
            >
              Cancel
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            onClick={() => void save()}
            disabled={
              busy ||
              corruptBlocked ||
              externallyDeleted ||
              externallyChanged ||
              !valid ||
              Boolean(hold)
            }
          >
            {busy
              ? savePaused
                ? "Queued offline…"
                : "Saving…"
              : editing
                ? "Save changes"
                : "Create smart list"}
          </Button>
        </>
      }
    >
      {(externallyChanged || externallyDeleted) && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-fg"
        >
          <span>
            {externallyDeleted
              ? "This smart list was deleted elsewhere."
              : "This smart list was updated elsewhere. Reload the latest version before saving so you don't overwrite newer changes."}
          </span>
          {externallyChanged && onReloadLatest && (
            <Button size="sm" variant="secondary" onClick={onReloadLatest}>
              Reload latest
            </Button>
          )}
        </div>
      )}
      <fieldset
        disabled={busy}
        className="m-0 min-w-0 w-full max-w-full space-y-5 border-0 p-0"
      >
        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-fg" htmlFor="smart-list-name">
            Smart list name
          </label>
          <Input
            id="smart-list-name"
            value={st.name}
            placeholder="e.g. Active whales"
            onChange={(e) => editDispatch({ type: "name", name: e.target.value })}
          />
          {st.nameErr && (
            <span role="alert" className="block text-xs text-err">
              This is a required field
            </span>
          )}
        </div>

        {corruptBlocked ? (
          <div className="rounded-xl border border-err/40 bg-err/5 p-3.5 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-medium text-err">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
              Stored rules are invalid and cannot be saved without replacing them.
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                if (busyRef.current) return;
                setRepairing(true);
                editDispatch({ type: "replaceCorrupt", platform });
              }}
            >
              Replace rules
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <div>
              <div className="text-sm font-medium text-fg">Criteria</div>
              <p className="mt-0.5 text-xs text-fg-dim">
                {st.match === "any"
                  ? "Fans who meet any of the conditions are included on the list."
                  : "Fans must meet all the conditions to be included on the list."}
              </p>
            </div>

            <label className="inline-flex items-center gap-2 text-sm text-fg">
              <input
                type="checkbox"
                checked={st.match === "any"}
                onChange={(e) =>
                  editDispatch({ type: "match", match: e.target.checked ? "any" : "all" })
                }
                className="h-4 w-4 accent-accent"
              />
              Match any condition
            </label>

            {st.rows.length === 0 && (
              <div className="rounded-lg border border-border bg-bg-elev-1/60 px-3 py-2 text-xs text-fg-dim">
                No conditions — matches every fan on this account.
              </div>
            )}

            <div className="space-y-2">
              {st.rows.map((r, i) => {
                const d = defOf(r.field);
                const unit =
                  d.kind === "money"
                    ? "$"
                    : d.kind === "tag"
                      ? "tag"
                      : d.kind === "count"
                        ? "count"
                        : "days";
                const rowErr = validateRule(r);
                const rHold = ruleHold(r, platform);
                const isFanslyStatus =
                  platform === "fansly" && r.field === "status";

                return (
                  <div
                    key={i}
                    className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-bg-elev-1/30 p-2"
                  >
                    <select
                      aria-label="Condition"
                      className={cn(SELECT_CLS, "w-full sm:w-auto sm:max-w-xs")}
                      value={r.field}
                      onChange={(e) =>
                        editDispatch({
                          type: "field",
                          i,
                          field: e.target.value as SmartField,
                        })
                      }
                    >
                      {FIELD_GROUPS.map((g) => (
                        <optgroup key={g} label={g}>
                          {FIELD_DEFS.filter((f) => f.group === g).map((f) => {
                            const h = holds[f.field];
                            return (
                              <option
                                key={f.field}
                                value={f.field}
                                disabled={Boolean(h)}
                                title={h?.reason}
                                data-refusal-code={h?.code}
                              >
                                {h ? h.reason : fieldLabel(f, platform)}
                              </option>
                            );
                          })}
                        </optgroup>
                      ))}
                    </select>

                    <select
                      aria-label="Operator"
                      className={SELECT_CLS}
                      value={r.op}
                      onChange={(e) =>
                        editDispatch({
                          type: "row",
                          i,
                          patch: { op: e.target.value as SmartOp },
                        })
                      }
                    >
                      {opsFor(r.field).map((op) => (
                        <option
                          key={op}
                          value={op}
                          disabled={isFanslyStatus && op !== "=="}
                        >
                          {OP_LABEL[op] ?? op}
                        </option>
                      ))}
                    </select>

                    {d.kind === "enum" ? (
                      <select
                        aria-label="Value"
                        className={SELECT_CLS}
                        value={r.value}
                        onChange={(e) =>
                          editDispatch({
                            type: "row",
                            i,
                            patch: { value: e.target.value },
                          })
                        }
                      >
                        {(ENUM_VALUES[r.field] ?? []).map((v) => (
                          <option
                            key={v}
                            value={v}
                            disabled={isFanslyStatus && v !== "active"}
                          >
                            {v}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        aria-label="Value"
                        className="w-28"
                        value={r.value}
                        onChange={(e) =>
                          editDispatch({
                            type: "row",
                            i,
                            patch: { value: e.target.value },
                          })
                        }
                        placeholder={unit}
                      />
                    )}

                    {r.op === "between" && (
                      <>
                        <span className="text-xs text-fg-dim">and</span>
                        <Input
                          aria-label="Upper value"
                          className="w-28"
                          value={r.value2}
                          onChange={(e) =>
                            editDispatch({
                              type: "row",
                              i,
                              patch: { value2: e.target.value },
                            })
                          }
                          placeholder={unit}
                        />
                      </>
                    )}

                    {d.kind === "date" && (
                      <span className="text-xs text-fg-dim">
                        {r.op === "more_than" || r.op === "between"
                          ? "days ago"
                          : "days"}
                      </span>
                    )}

                    {r.field === "recent_spend" && (
                      <span className="flex items-center gap-1 text-xs text-fg-dim">
                        in last
                        <Input
                          aria-label="Days"
                          className="w-16"
                          value={r.days}
                          onChange={(e) =>
                            editDispatch({
                              type: "row",
                              i,
                              patch: { days: e.target.value },
                            })
                          }
                        />
                        days
                      </span>
                    )}

                    {d.timeframe && (
                      <select
                        aria-label="Timeframe"
                        className={SELECT_CLS}
                        value={r.timeframe}
                        onChange={(e) =>
                          editDispatch({
                            type: "row",
                            i,
                            patch: { timeframe: e.target.value as SmartTimeframe },
                          })
                        }
                      >
                        {(Object.keys(TIMEFRAME_LABEL) as SmartTimeframe[]).map((t) => (
                          <option key={t} value={t}>
                            {TIMEFRAME_LABEL[t]}
                          </option>
                        ))}
                      </select>
                    )}

                    {d.scoped && (
                      <select
                        aria-label="Scope"
                        className={SELECT_CLS}
                        value={r.scope}
                        onChange={(e) =>
                          editDispatch({
                            type: "row",
                            i,
                            patch: { scope: e.target.value as SmartScope },
                          })
                        }
                      >
                        <option value="creator">this creator</option>
                        <option value="org">whole agency</option>
                      </select>
                    )}

                    {st.rows.length > 1 && (
                      <button
                        type="button"
                        aria-label="Remove condition"
                        onClick={() => editDispatch({ type: "remove", i })}
                        className="ml-auto grid h-7 w-7 place-items-center rounded text-fg-dim hover:bg-bg-elev-2 hover:text-err"
                      >
                        <X className="h-4 w-4" aria-hidden />
                      </button>
                    )}

                    {rowErr && (
                      <span role="alert" className="w-full text-xs text-err">
                        {rowErr}
                      </span>
                    )}
                    {!rowErr && rHold && (
                      <span
                        role="alert"
                        data-refusal-code={rHold.code}
                        className="w-full text-xs text-warn"
                      >
                        {rHold.reason}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {st.rows.length < MAX_RULES && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => editDispatch({ type: "add", platform })}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
                Add condition
              </Button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void doPreview()}
            disabled={busy || previewM.isPending || corruptBlocked || !valid || Boolean(hold)}
            title={hold?.reason}
            data-refusal-code={hold?.code}
          >
            {previewM.isPending ? "Counting…" : "Preview count"}
          </Button>
          {st.preview && (
            <span className="text-sm text-fg">
              <b>{st.preview.count}</b>
              <span className="text-fg-dim"> / {st.preview.total_fans} fans match</span>
            </span>
          )}
          {st.preview && st.preview.roster_fresh === false && (
            <span className="text-xs text-warn">
              Roster is stale — refresh roster for up-to-date subscription filters.
            </span>
          )}
        </div>

        {st.preview && st.preview.sample.length > 0 && (
          <div className="text-xs text-fg-dim">
            Sample: {st.preview.sample.slice(0, 8).map((s) => s.name).join(", ")}
            {st.preview.count > 8 && " …"}
          </div>
        )}

        {st.err && (
          <div
            role="alert"
            data-refusal-code={st.errCode ?? undefined}
            className="text-xs text-err"
          >
            {st.err}
          </div>
        )}
      </fieldset>
    </ModalShell>
  );
}
