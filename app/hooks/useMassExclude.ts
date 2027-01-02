"use client";

/**
 * useMassExclude — read + toggle a fan's membership on one of the account's two
 * system mass-exclude lists:
 *   kind="ppv" → MASSppvEXCLUDE  (skipped from mass PPV sends — priced broadcasts)
 *   kind="dm"  → MASSdmEXCLUDE   (skipped from mass DM sends + online blast)
 * Backed by a local kind='exclude' list mirrored to a same-named pinned OF list
 * (service/lists.py + audiences.exclude_list_fan_ids). Optimistic toggle;
 * account_id/fan_id/kind go in the query string (the relay's /admin/* endpoints
 * read them as params — the X-Account-Id header is for audit/scope only).
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { relay } from "@/lib/relay";
import { type FanId } from "@/lib/fanId";
import { identityGuard } from "@/lib/rqPersistSync";

export type MassExcludeKind = "ppv" | "dm";

interface MassExcludeResp {
  /** Backend endpoint is /admin/do-not-mass (kind param); response key is
   *  do_not_mass for backward-compat with the single-list callers. */
  do_not_mass: boolean;
  /** False when the OnlyFans-list mirror couldn't be synced (no session / OF
   *  down). The local exclusion still applies; the UI flags a pending sync. */
  of_synced?: boolean;
  of_list_id?: number | null;
}

interface MassExcludeBothResp {
  ppv: boolean;
  dm: boolean;
}

function url(accountId: string, fanId: FanId, kind: MassExcludeKind | "both") {
  return `/admin/do-not-mass?account_id=${encodeURIComponent(accountId)}&fan_id=${fanId}&kind=${kind}`;
}

export function useMassExclude(accountId: string, fanId: FanId, kind: MassExcludeKind) {
  const qc = useQueryClient();
  // Both kinds share one cached query per (account, fan) so FanDrawer and
  // ChatActionsMenu fire 1 HTTP call (kind=both) instead of 2 per chat open.
  const key = ["mass-exclude", accountId, fanId] as const;

  const q = useQuery({
    queryKey: key,
    enabled: !!accountId && !!fanId,
    staleTime: 60_000,
    queryFn: () => relay.get<MassExcludeBothResp>(url(accountId, fanId, "both"), { accountId }),
  });

  const toggle = useMutation({
    mutationFn: (next: boolean): Promise<MassExcludeResp> =>
      next
        ? relay.post<MassExcludeResp>(url(accountId, fanId, kind), undefined, { accountId })
        : relay.delete<MassExcludeResp>(url(accountId, fanId, kind), { accountId }),
    onMutate: async (next: boolean) => {
      const sameLogin = identityGuard();
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<MassExcludeBothResp>(key);
      const before = prev?.[kind] ?? false;
      qc.setQueryData<MassExcludeBothResp>(key, {
        ppv: prev?.ppv ?? false,
        dm: prev?.dm ?? false,
        [kind]: next,
      });
      return { before, sameLogin };
    },
    onError: (_e, _next, ctx) => {
      // Only this kind: the other one may have been toggled while this was in flight.
      if (ctx?.sameLogin()) {
        qc.setQueryData<MassExcludeBothResp>(key, (cur) => cur && { ...cur, [kind]: ctx.before });
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: key });
    },
  });

  return { isOn: !!q.data?.[kind], isLoading: q.isLoading, toggle };
}
