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

const SHARE_TOKEN_KEY = "chatterly:share_token";
let cachedToken: string | null | undefined;
let storageListenerBound = false;

function ensureStorageListener(): void {
  if (storageListenerBound || typeof window === "undefined") return;
  storageListenerBound = true;
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key === SHARE_TOKEN_KEY) {
      cachedToken = undefined;
    }
  });
}

export function resetShareTokenCache(): void {
  cachedToken = undefined;
}

/**
 * Read the share token from the URL or from a previously-stored localStorage
 * value. Mirrors the existing /ui/'s behavior so a user who pastes
 * `?t=...&...` once doesn't have to repeat it.
 */
export function resolveShareToken(): string | null {
  if (typeof window === "undefined") return null;
  ensureStorageListener();
  const search = window.location.search;
  if (search.includes("t=")) {
    const fromUrl = new URLSearchParams(search).get("t");
    if (fromUrl) {
      if (cachedToken !== fromUrl) {
        cachedToken = fromUrl;
        try {
          window.localStorage.setItem(SHARE_TOKEN_KEY, fromUrl);
        } catch {
          /* ignore quota / safari private */
        }
      }
      return fromUrl;
    }
  }
  if (cachedToken !== undefined) return cachedToken;
  try {
    cachedToken = window.localStorage.getItem(SHARE_TOKEN_KEY);
    return cachedToken;
  } catch {
    cachedToken = null;
    return null;
  }
}
