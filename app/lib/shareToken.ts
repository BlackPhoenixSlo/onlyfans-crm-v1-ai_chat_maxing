/**
 * shareToken.ts — the read-only share link's token.
 *
 * Its own module because both the fetch client (relay.ts) and the image URL
 * builders (mediaUrl.ts) need it; keeping it in either one would make the
 * other import a module it otherwise has no business depending on.
 *
 * The token arrives as `?t=` on the share URL and is remembered in
 * localStorage so it survives in-app navigation that drops the query string.
 */

import { cachedStorageKey } from "./cachedStorage";

const stored = cachedStorageKey<string | null>(
  "chatterly:share_token",
  (raw) => raw,
  (token) => token,
  null,
);

/**
 * Read the share token from the URL or from a previously-stored localStorage
 * value. Mirrors the existing /ui/'s behavior so a user who pastes
 * `?t=...&...` once doesn't have to repeat it.
 */
export function resolveShareToken(): string | null {
  if (typeof window === "undefined") return null;
  const search = window.location.search;
  if (search.includes("t=")) {
    const fromUrl = new URLSearchParams(search).get("t");
    if (fromUrl) {
      // A failed write drops the cache, so the next call retries it.
      if (stored.read() !== fromUrl) stored.write(fromUrl);
      return fromUrl;
    }
  }
  return stored.read();
}
