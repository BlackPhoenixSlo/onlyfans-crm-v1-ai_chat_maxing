"use client";

import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { fanIdFromParam, sameUserId, type FanId } from "@/lib/fanId";
import { deriveNumericOwnerId, readAccountPlatform } from "@/lib/ownerId";
import { setBoundedStorageItem } from "@/lib/boundedStorage";
import { ofMeQueryOptions } from "./useAccountAvatar";

const OWNER_ID_PREFIX = "of-owner:";
const MAX_OWNER_ID_KEYS = 64;
const ownerIdCacheKey = (accountId: string) => `${OWNER_ID_PREFIX}${accountId}`;

export function readCachedOwnerId(accountId: string): FanId | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ownerIdCacheKey(accountId));
    if (!raw) return null;
    return fanIdFromParam(raw);
  } catch {
    return null;
  }
}

/** The model's OF user id (message direction + sender): derived from a
 *  numeric OF account id, else /users/me, else the last cached id. */
export function useOwnerUserId(accountId: string) {
  const qc = useQueryClient();
  const derivedOwnerId = deriveNumericOwnerId(accountId, readAccountPlatform(qc, accountId));
  const meQ = useQuery({ ...ofMeQueryOptions(accountId), enabled: derivedOwnerId == null });
  const cachedOwnerId = useMemo(() => readCachedOwnerId(accountId), [accountId]);
  const meId = meQ.data?.id;
  useEffect(() => {
    if (meId == null || derivedOwnerId != null || sameUserId(meId, cachedOwnerId)) return;
    setBoundedStorageItem(OWNER_ID_PREFIX, ownerIdCacheKey(accountId), String(meId), MAX_OWNER_ID_KEYS);
  }, [accountId, meId, derivedOwnerId, cachedOwnerId]);
  return { ownerUserId: derivedOwnerId ?? meId ?? cachedOwnerId, me: meQ.data ?? null };
}
