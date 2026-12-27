"use client";

/**
 * useAccountAvatar — per-account OF profile avatar fetch for the inbox
 * roster icon strip + ScopeSwitcher rows.
 *
 * Hits `/api/of/v2/users/me` with `X-Account-Id` pinned to the requested
 * account. Shares the persisted `["of-me", accountId]` cache key with
 * `ChatSurface`, `GroupPane`, and `useAccountProfile` (1h `staleTime` so
 * rotating signed avatar URLs refresh cleanly, `retry: 1` so an in-flight
 * blip recovers instead of stranding an open chat). Carries
 * `priority: "background"` so it never beats a user-initiated fetch into
 * the relay's per-account lane.
 */

import { useQuery } from "@tanstack/react-query";

import { relay } from "@/lib/relay";

export interface AccountAvatar {
  id?: number;
  name?: string | null;
  username?: string | null;
  avatar?: string | null;
  avatarThumbs?: { c50?: string | null; c144?: string | null } | null;
}

export function useAccountAvatar(accountId: string | null | undefined) {
  return useQuery<AccountAvatar | null>({
    queryKey: ["of-me", accountId] as const,
    enabled: !!accountId,
    queryFn: () =>
      relay.get<AccountAvatar>(
        "/api/of/v2/users/me",
        { accountId: accountId!, priority: "background" },
      ),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

/** Pull the best-available thumbnail URL out of an `AccountAvatar`. Falls
 *  through c50 → c144 → bare `avatar`. Returns null if all empty. */
export function pickAvatarUrl(a: AccountAvatar | null | undefined): string | null {
  if (!a) return null;
  return a.avatarThumbs?.c50 || a.avatarThumbs?.c144 || a.avatar || null;
}
