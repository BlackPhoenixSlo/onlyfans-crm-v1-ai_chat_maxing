import type { QueryClient } from "@tanstack/react-query";

/** Read the cached platform ("onlyfans" | "fansly") for an account without
 *  triggering any network fetch. Checks both owner and chatter account caches. */
export function readAccountPlatform(
  qc: QueryClient,
  accountId: string,
): string | null {
  for (const q of qc.getQueryCache().findAll({ queryKey: ["accounts"] })) {
    const data = q.state.data as { accounts?: Array<{ id?: string; platform?: string | null }> } | undefined;
    const hit = data?.accounts?.find((a) => a.id === accountId);
    if (hit?.platform) return hit.platform;
  }
  const chatterList = qc.getQueryData<Array<{ account_id?: string; platform?: string | null }>>([
    "chatter",
    "self",
    "accounts",
  ]);
  const cHit = chatterList?.find((a) => a.account_id === accountId);
  if (cHit?.platform) return cHit.platform;
  return null;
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
