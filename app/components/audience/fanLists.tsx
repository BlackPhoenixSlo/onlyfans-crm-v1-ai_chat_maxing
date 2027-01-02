"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { relay } from "@/lib/relay";

/**
 * The house fan-list picker parts, shared by every surface that targets an OF
 * audience (the Mass Messages composer, the PPV Library broadcast). Extracted
 * from MassMessageComposer so there is ONE definition of each rule below — a
 * second copy drifts, and the drift is silent: both versions keep sending.
 *
 * ⚠️ The include/exclude halves are NOT symmetric, and the asymmetry is OF's:
 *
 *   • `userLists` (include) accepts the built-in audience NAMES "fans" /
 *     "following" as well as custom list ids.
 *   • `excludedLists` (exclude) accepts list IDS ONLY. A built-in name placed
 *     there is silently DROPPED by OF — the send succeeds, and the exclusion
 *     protects nobody.
 *
 * So system audiences are include-only (no exclude state to offer), and a
 * caller that persists an exclusion must refuse a name rather than store one
 * that cannot work.
 *
 * IDS COME FROM OF, NOT FROM US. `/api/of/v2/lists` returns OF's own list ids —
 * the ones `userLists`/`excludedLists` resolve against. `/admin/lists` returns
 * our LOCAL primary keys, which are also plain integers, so swapping the
 * endpoint would be accepted silently by every layer while naming a different
 * folder (or none at all). Do not swap it.
 */

export interface FanList {
  id: number | string;
  name?: string;
  /** OF tags lists as 'custom' or 'build-in' (sic) — case-spelling varies. */
  type?: string;
  usersCount?: number;
}

/** OF returns either `{list:[…]}` or a bare array depending on params. */
export type ListsResp = { list?: FanList[]; hasMore?: boolean } | FanList[];

/** OF-recognised virtual audience IDs. The /lists endpoint does NOT
 *  return these — they're hardcoded server-side names that `userLists`
 *  accepts. We expose two OF guarantees on every account: All fans and
 *  Following. The desktop app advertises five (adding `recent`, `online`,
 *  `tagged`) but those depend on per-account state and `online` was
 *  intentionally dropped on user request — the "currently online" filter
 *  isn't actionable for scheduled / mass sends. */
export const SYSTEM_AUDIENCES: Array<{ id: string; label: string }> = [
  { id: "fans",      label: "All fans"  },
  { id: "following", label: "Following" },
];

/** What a broadcast targets when its audience was never configured — the
 *  historical fans + following. Mirrors `audiences.BROADCAST_LISTS` server-side,
 *  and is DERIVED from the chips above so the picker and the default can't drift
 *  into disagreeing about which built-ins exist. */
export const DEFAULT_BROADCAST_LISTS: string[] = SYSTEM_AUDIENCES.map((a) => a.id);

/** Names that should float to the top of the custom-list columns, in
 *  this priority order. Exact lowercase match only — a list named
 *  "fans" sorts first, but variations like "allFans" / "All fans"
 *  stay in alphabetical so they don't crowd the top. */
const TOP_LIST_NAMES: string[] = [
  "fans",
  "following",
];

function topRank(name: string): number {
  const i = TOP_LIST_NAMES.indexOf(name.toLowerCase());
  return i === -1 ? TOP_LIST_NAMES.length : i;
}

/** The standing "never mass PPV" list, kept per account under this name (matched
 *  case-insensitively). Pre-ticked as an exclude; the operator may untick it. */
export const MASS_EXCLUDE_LIST_NAME = "MASSPPVEXCLUDE";

/** `Auto_Exclude_N` are the send path's own scratch lists (service/audiences.py),
 *  refilled for every blast: never something to pick. One that is already
 *  selected stays visible, so it can be unticked. */
export function pickableLists(lists: FanList[], selected: Set<string>): FanList[] {
  return lists.filter(
    (l) => !/^auto_exclude_\d+$/i.test(String(l.name ?? "").trim()) || selected.has(String(l.id)),
  );
}

/** Every list of the account. OF pages at 50, so an account with more would
 *  otherwise lose lists without a word. */
async function fetchFanLists(accountId: string): Promise<FanList[]> {
  const lists = new Map<string, FanList>();
  let promised: boolean | undefined;
  for (let offset = 0; ;) {
    const r = await relay.get<ListsResp>(
      `/api/of/v2/lists?limit=50&offset=${offset}`,
      { accountId },
    );
    const page = Array.isArray(r) ? r : r?.list;
    if (!Array.isArray(page)) throw new Error("OnlyFans sent an unreadable page of lists.");
    const hasMore = Array.isArray(r) ? undefined : r?.hasMore;
    const before = lists.size;
    for (const l of page) lists.set(String(l.id), l);
    if (hasMore === false) return [...lists.values()];
    if (lists.size === before) {
      if (hasMore ?? promised) throw new Error("OnlyFans promised more lists but sent none.");
      return [...lists.values()];
    }
    promised = hasMore;
    offset += page.length;
  }
}

/** The account's CUSTOM lists — OF's built-ins filtered out and sorted the
 *  house way. Shared cache key, so opening the composer and the PPV tab in one
 *  session costs one OF read, not two. `fresh` reads again on every mount. */
export function useFanLists(accountId: string | null | undefined, { fresh = false } = {}) {
  const listsQ = useQuery<FanList[]>({
    queryKey: ["fan-lists", accountId ?? ""],
    enabled: !!accountId,
    staleTime: fresh ? 0 : 5 * 60_000,
    refetchOnMount: fresh ? "always" : true,
    queryFn: () => fetchFanLists(accountId!),
  });

  const customLists = useMemo(() => {
    // OF sometimes tags the built-in "fans"/"following" lists with a type the
    // type-filter misses; drop any whose id already names a system audience so
    // they don't show as redundant custom chips sharing a SYSTEM_AUDIENCES id.
    const systemIds = new Set(SYSTEM_AUDIENCES.map((a) => a.id));
    const filtered = (listsQ.data ?? []).filter(
      (l) =>
        l.type !== "build-in" &&
        l.type !== "built-in" &&
        !systemIds.has(String(l.id)),
    );
    // Sort: Fans → Following first (mirrors system-audience order), then
    // alphabetical. Catches lists the user manually re-created under those
    // names too.
    return filtered.slice().sort((a, b) => {
      const an = (a.name ?? "").toLowerCase();
      const bn = (b.name ?? "").toLowerCase();
      const ra = topRank(an);
      const rb = topRank(bn);
      if (ra !== rb) return ra - rb;
      return an.localeCompare(bn);
    });
  }, [listsQ.data]);

  return { customLists, isLoading: listsQ.isLoading, listsQ };
}

/**
 * The lists of a mass send, plus the standing MASS_EXCLUDE_LIST_NAME exclude:
 * `tick` is called with its id once per visit to an account, from a read made
 * after the form opened (a cached copy may predate the list). `ready` gates the
 * send: it opens when that read succeeded, or when it failed and the operator
 * chose to continue. After that the exclude is the operator's to untick.
 *
 * `skip` = the excludes come from a saved rule, which already holds the
 * operator's choice: nothing to tick, so nothing to wait for.
 */
export function useStandingExclude(
  accountId: string | null | undefined,
  tick: (listId: string) => void,
  { skip = false } = {},
) {
  const { customLists, listsQ } = useFanLists(accountId, { fresh: true });
  const [settledFor, setSettledFor] = useState<string | null>(null);
  const ready = !!accountId && (skip || settledFor === accountId);
  const match = listsQ.data?.find(
    (l) => String(l.name ?? "").trim().toUpperCase() === MASS_EXCLUDE_LIST_NAME,
  );
  const listId = match ? String(match.id) : null;

  // Leaving an account clears its excludes, so coming back must tick again.
  useEffect(() => () => setSettledFor(null), [accountId]);

  function settle() {
    if (listId) tick(listId);
    setSettledFor(accountId ?? null);
  }
  const freshRead = listsQ.isFetchedAfterMount && listsQ.isSuccess && !listsQ.isFetching;
  useEffect(() => {
    if (accountId && !ready && freshRead) settle();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, ready, freshRead]);

  return {
    customLists,
    isLoading: listsQ.isLoading,
    /** The standing list's id, or null when the account has none. */
    listId,
    ready,
    /** The read failed and there is nothing (yet) to show for it. */
    failed: listsQ.isError && !listsQ.isFetching && (!ready || !listsQ.data),
    waiting: !!accountId && !ready,
    retry: () => { setSettledFor(null); void listsQ.refetch(); },
    proceed: settle,
  };
}

/** Why the send is held, and the way out. Renders nothing once it is not. */
export function StandingExcludeNote({ gate }: { gate: ReturnType<typeof useStandingExclude> }) {
  if (!gate.failed) {
    return gate.waiting ? <span className="text-[11px] text-fg-dim">Loading lists…</span> : null;
  }
  return (
    <span role="alert" className="flex flex-wrap items-center gap-2 text-[11px] text-err">
      {!gate.waiting
        ? "Couldn't load lists."
        : gate.listId
          ? "Couldn't refresh lists, the last known ones may be out of date."
          : `Couldn't load lists, ${MASS_EXCLUDE_LIST_NAME} is not excluded.`}
      <button type="button" onClick={gate.retry} className="underline text-fg hover:text-accent">
        Retry
      </button>
      {gate.waiting && (
        <button type="button" onClick={gate.proceed} className="underline text-fg hover:text-accent">
          {gate.listId ? "Use the last known lists" : "Continue without it"}
        </button>
      )}
    </span>
  );
}

/** A system-audience chip. Include-only by construction: OF ignores these
 *  inside `excludedLists`, so there is no exclude state to render. */
export function SysChip({
  state, onClick, label, disabled = false,
}: {
  state: "off" | "in";
  onClick: () => void;
  label: string;
  disabled?: boolean;
}) {
  const stateStyles = {
    off: "bg-transparent text-fg-dim border-border hover:border-border-light",
    in:  "bg-accent/15 text-accent border-accent/30",
  };
  const prefix = state === "in" ? "+ " : "";
  const hint = state === "off" ? "OF built-in" : "included";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title="Click to toggle: off → include → off"
      className={
        "px-2 py-1 rounded-full border text-[11px] flex items-center gap-1.5 transition-colors " +
        "disabled:opacity-40 " + stateStyles[state]
      }
    >
      <span>{prefix}{label}</span>
      <span className="opacity-60 no-underline">· {hint}</span>
    </button>
  );
}

/** One checkbox column of custom lists (the include or the exclude side). */
export function ListColumn({
  lists, loading, selected, onToggle, emptyLabel, disabled = false,
}: {
  lists: FanList[];
  loading: boolean;
  selected: Set<string>;
  onToggle: (id: string) => void;
  emptyLabel: string;
  disabled?: boolean;
}) {
  if (loading) return <div className="text-[11px] text-fg-dim">Loading…</div>;
  const shown = pickableLists(lists, selected);
  if (shown.length === 0) {
    return <div className="text-[11px] text-fg-dim italic">{emptyLabel}</div>;
  }
  return (
    <div className="flex flex-col gap-1 max-h-none sm:max-h-32 overflow-visible sm:overflow-y-auto pr-1">
      {shown.map((l) => {
        const id = String(l.id);
        const checked = selected.has(id);
        return (
          <label
            key={id}
            className="flex items-center gap-1.5 text-xs cursor-pointer hover:bg-bg-elev-1/40 rounded px-1 min-h-[40px] sm:min-h-auto py-2 sm:py-0.5"
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled}
              onChange={() => onToggle(id)}
            />
            <span className="flex-1 truncate">{l.name || `List #${id}`}</span>
            <span className="text-[10px] text-fg-dim shrink-0">({l.usersCount ?? 0})</span>
          </label>
        );
      })}
    </div>
  );
}
