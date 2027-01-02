"use client";

/**
 * useSmartListAudience — the mass composer's Smart-List include/exclude cluster.
 *
 * A Smart List is a saved fan-id segment (spend / recency / status / tag). This
 * hook owns the two picked sets, keeps them mutually exclusive (a list is
 * include OR exclude, never both), resets them when the account / all-models
 * scope changes; resolveSmartLists turns picks into fan ids on send. Lifting
 * it out of MassMessageComposer keeps the composer about message + audience-chip
 * assembly and gives the segment mechanics one testable home next to
 * useSmartLists.
 *
 * The query is disabled (null account) in all-models and compose-into-rule
 * modes: segments are per-account, and useInRule() freezes a rule payload
 * without resolving them, so offering the picker there would silently drop the
 * pick.
 */

import { useCallback, useEffect, useState } from "react";

import { useSmartLists, resolveSmartList, type SmartList } from "@/hooks/useSmartLists";
import { dedupeFanIds, type FanId } from "@/lib/fanId";

/** Toggle `id` in a copy of `s` — add if absent, remove if present. */
function toggled(s: Set<number>, id: number): Set<number> {
  const next = new Set(s);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}

/** Drop `id` from `s`, preserving the reference when `id` isn't there — the
 *  set that didn't change shouldn't force a re-render. */
function without(s: Set<number>, id: number): Set<number> {
  if (!s.has(id)) return s;
  const next = new Set(s); next.delete(id); return next;
}

export interface SmartListAudience {
  /** Saved segments for the picker ([] until loaded, or while disabled). */
  lists: SmartList[];
  include: Set<number>;
  exclude: Set<number>;
  /** Frozen `uid` captured at selection time per picked Smart List ID. */
  selectedUids: ReadonlyMap<number, string>;
  /** Toggle a list in `include`; a list can't be in both, so this also drops
   *  it from `exclude`. */
  toggleInclude: (id: number) => void;
  /** Toggle a list in `exclude`; symmetric — also drops it from `include`. */
  toggleExclude: (id: number) => void;
  /** Picked lists that no longer exist. Sending refuses them. */
  deletedIds: number[];
}

/** The de-duped fan ids of the picked lists. `uids` are the ones frozen at pick
 *  time, so a list deleted and replaced since is refused, not resolved. */
export async function resolveSmartLists(
  ids: number[],
  accountId: string,
  uids?: Record<number, string>,
): Promise<FanId[]> {
  const arrays = await Promise.all(ids.map((id) => resolveSmartList(id, accountId, uids?.[id])));
  return dedupeFanIds(arrays.flat());
}

export function useSmartListAudience(
  accountId: string | null,
  {
    allModels,
    composeMode,
    platform,
  }: { allModels: boolean; composeMode: boolean; platform?: string | null },
): SmartListAudience {
  const isFansly = (platform ?? "onlyfans").toLowerCase() === "fansly";
  const listsQ = useSmartLists(allModels || composeMode || isFansly ? null : accountId);
  const lists = isFansly ? [] : (listsQ.data ?? []);
  const [selection, setSelection] = useState<{
    include: Set<number>;
    exclude: Set<number>;
    uids: Map<number, string>;
  }>(() => ({ include: new Set(), exclude: new Set(), uids: new Map() }));

  // Segments are per-account and OnlyFans-only — a scope/platform change invalidates picks.
  useEffect(() => {
    setSelection({ include: new Set(), exclude: new Set(), uids: new Map() });
  }, [accountId, allModels, isFansly]);

  const toggleInclude = useCallback((id: number) => {
    if (isFansly) return;
    const listUid = lists.find((l) => l.id === id)?.uid;
    setSelection((prev) => {
      const removing = prev.include.has(id);
      const nextUids = new Map(prev.uids);
      if (removing) nextUids.delete(id);
      else if (typeof listUid === "string" && listUid.trim()) nextUids.set(id, listUid.trim());
      return {
        include: toggled(prev.include, id),
        exclude: without(prev.exclude, id),
        uids: nextUids,
      };
    });
  }, [isFansly, lists]);

  const toggleExclude = useCallback((id: number) => {
    if (isFansly) return;
    const listUid = lists.find((l) => l.id === id)?.uid;
    setSelection((prev) => {
      const removing = prev.exclude.has(id);
      const nextUids = new Map(prev.uids);
      if (removing) nextUids.delete(id);
      else if (typeof listUid === "string" && listUid.trim()) nextUids.set(id, listUid.trim());
      return {
        include: without(prev.include, id),
        exclude: toggled(prev.exclude, id),
        uids: nextUids,
      };
    });
  }, [isFansly, lists]);

  const deletedIds = listsQ.data
    ? [...selection.include, ...selection.exclude].filter((id) => !lists.some((l) => l.id === id))
    : [];

  return {
    lists,
    include: selection.include,
    exclude: selection.exclude,
    selectedUids: selection.uids,
    toggleInclude,
    toggleExclude,
    deletedIds,
  };
}
