import type { QueryClient } from "@tanstack/react-query";

type CachedAccount = { id?: string; platform?: string | null };

function cachedAccountHits(qc: QueryClient, accountId: string): CachedAccount[] {
  const hits: CachedAccount[] = [];
  for (const q of qc.getQueryCache().findAll({ queryKey: ["accounts"] })) {
    const data = q.state.data as { accounts?: CachedAccount[] } | undefined;
    const hit = data?.accounts?.find((a) => a.id === accountId);
    if (hit) hits.push(hit);
  }
  return hits;
}

/** Read the cached platform ("onlyfans" | "fansly") for an account without
 *  triggering any network fetch. Only the owner ["accounts"] cache carries a
 *  platform; chatters fall through to deriveNumericOwnerId's snowflake guard. */
export function readAccountPlatform(
  qc: QueryClient,
  accountId: string,
): string | null {
  return cachedAccountHits(qc, accountId).find((a) => a.platform)?.platform ?? null;
}

/** A listed account without a platform predates the field and is OnlyFans.
 *  Unlisted (chatter sessions): guess from the id shape. */
export function isOnlyFansAccount(qc: QueryClient, accountId: string): boolean {
  const hits = cachedAccountHits(qc, accountId);
  if (hits.length > 0) return !hits.some((a) => a.platform === "fansly");
  return deriveNumericOwnerId(accountId) != null;
}

/** OnlyFans account IDs are the creator's numeric user id; derive it
 *  synchronously so chat open does not spend an OF /users/me round-trip.
 *  Fansly accounts (string snowflake ids) and non-numeric aliases return null
 *  and fall back to /users/me. */
export function deriveNumericOwnerId(
  accountId: string,
  platform?: string | null,
): number | null {
  if (platform === "fansly") return null;
  if (!/^\d+$/.test(accountId)) return null;
  const n = Number(accountId);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
