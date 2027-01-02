"use client";

/**
 * useAccountAvatar — per-account OF profile avatar fetch for the inbox
 * roster icon strip + ScopeSwitcher rows.
 *
 * The one fetcher for `["of-me", accountId]` (/api/of/v2/users/me, pinned to
 * the account, background lane). Shared by ChatSurface/GroupPane (via
 * useOwnerUserId) and useAccountProfile, so options never drift per caller.
 */

import { queryOptions, useQuery } from "@tanstack/react-query";

import type { FanId } from "@/lib/fanId";
import { relay } from "@/lib/relay";

export interface OfProfile {
  id?: FanId;
  username?: string | null;
  name?: string | null;
  avatar?: string | null;
  avatarThumbs?: { c50?: string | null; c144?: string | null } | null;
  /** OF's own truth: the model's monthly subscription price in cents,
   *  or null if subscriptions aren't enabled. 0 ≡ free page. */
  subscribePrice?: number | null;
  /** Convenience flag mirroring OF's profile view. True when subscribe
   *  is free (subscribePrice == 0). */
  isFree?: boolean | null;
}

export function ofMeQueryOptions(accountId: string | null | undefined) {
  return queryOptions<OfProfile | null>({
    queryKey: ["of-me", accountId] as const,
    enabled: !!accountId,
    queryFn: () =>
      relay.get<OfProfile>(
        "/api/of/v2/users/me",
        { accountId: accountId!, priority: "background" },
      ),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

export function useAccountAvatar(accountId: string | null | undefined) {
  return useQuery(ofMeQueryOptions(accountId));
}

/** Pull the best-available thumbnail URL out of an `OfProfile`. Falls
 *  through c50 → c144 → bare `avatar`. Returns null if all empty. */
export function pickAvatarUrl(a: OfProfile | null | undefined): string | null {
  if (!a) return null;
  return a.avatarThumbs?.c50 || a.avatarThumbs?.c144 || a.avatar || null;
}
