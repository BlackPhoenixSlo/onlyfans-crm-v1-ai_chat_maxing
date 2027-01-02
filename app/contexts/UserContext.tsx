"use client";

/**
 * UserContext — "is anyone signed in" state for the friend-auth layer.
 *
 * Fetches /auth/me on mount. While `loading` is true the app shell
 * shows nothing (avoids a flash of the picker or app surface). When the
 * fetch returns:
 *   - user object → render children
 *   - null → redirect to /login (handled by the gate component)
 *
 * Login + logout are routed through here so consumers (TopNav, landing
 * form) don't have to know about the session cookie or refetch flow.
 *
 * Auth here is intentionally separate from the EmployeeContext picker
 * (which gates X-Employee-Id for audit). Order in providers.tsx:
 *   UserProvider → EmployeeProvider → ScopeProvider.
 */

import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  adoptStoredEpoch,
  bumpPersistEpoch,
  currentPrincipal,
  leaveStoredEpoch,
  ownsStoredIdentity,
  storedIdentityGuard,
  storedIdentityMovedTo,
  tagPersistEpoch,
} from "@/lib/rqPersistSync";
import { clearAuthSnapshot, readAuthSnapshot, writeAuthSnapshot } from "@/lib/authSnapshot";
import { CHUNK_RELOAD_COUNT_KEY, CHUNK_RELOAD_GUARD_KEY } from "@/lib/chunkReload";
import { resetCachedStorage } from "@/lib/cachedStorage";

// localStorage / sessionStorage keys to PRESERVE across identity switches.
// Anything else under the `chatterly:` or `chatterly-` prefix is wiped on
// every login / logout / register so a new identity boots with a fresh
// per-account state — vault picker MRU, scope selection, persisted React
// Query cache, notification history, etc.
//
// The previous wipe was a narrow two-key list; that left vault-state /
// scope / notification keys behind, which surfaced as a "not your account"
// 403 from the relay when the previous user's account_id sneaked into a
// fetch via stale cache. Aggressive identity-switch wiping closes that.
const IDENTITY_PRESERVE_KEYS = new Set<string>([
  "chatterly:theme",                            // UI preference
  "chatterly:share_token",                      // share-link gate
  CHUNK_RELOAD_GUARD_KEY,                       // chunk-load retry guard
  CHUNK_RELOAD_COUNT_KEY,
  "chatterly:lockedText-default-changed-seen",  // one-time notice
  "chatterly:emoji_recents",                    // UI preference
  "chatterly:chat-sort-mode",                   // UI preference
  "chatterly:fan-drawer-default-open",          // UI preference
  "chatterly:compact-media",                    // UI preference
]);

export interface ImpersonatingDTO {
  real_user_id: string;
  real_username: string;
}

export interface AuthedUserDTO {
  user_id: string;
  username: string;
  /** Master role. Used ONLY to decide whether a founder-only surface is worth
   *  drawing — the relay gates every one of them server-side regardless. While
   *  impersonating this is the impersonated user's role, so the founder stops
   *  seeing the server's house-key panel while wearing an agency's identity. */
  is_admin?: boolean;
  /** Present when the founder is currently viewing this user via the
   *  /admin/impersonate overlay. The relay restricts the session to
   *  read-only requests while this is non-null. */
  impersonating?: ImpersonatingDTO | null;
}

interface UserContextValue {
  user: AuthedUserDTO | null;
  loading: boolean;
  /** The server confirmed that no owner is signed in, so a chatter may be the
   *  principal. Not just `!user`: that is also true while /auth/me is failing. */
  signedOut: boolean;
  /** Commit a confirmed /chatter/me answer (null = no chatter either). */
  confirmChatter: (chatterId: string | null) => void;
  /** Sign in with a known username/password. Throws RelayError on 4xx. */
  login: (username: string, password: string) => Promise<AuthedUserDTO>;
  /** Register a new friend. Throws on conflict / validation error. */
  register: (username: string, password: string) => Promise<AuthedUserDTO>;
  logout: () => Promise<void>;
  /** Founder-only: start viewing as another user. Wipes all caches so
   *  the next render reads fresh data for the target. */
  startImpersonating: (userId: string, adminPassword: string) => Promise<void>;
  /** Founder-only: clear the impersonate cookie + caches and re-fetch
   *  the founder's own /auth/me. */
  stopImpersonating: () => Promise<void>;
}

interface AuthProbe {
  seq: number;
  /** A newer answer or a login in this window was applied meanwhile. */
  superseded: () => boolean;
  /** Superseded, or another window switched login meanwhile. */
  isStale: () => boolean;
}

const UserContext = createContext<UserContextValue | null>(null);

async function postJSON<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  const text = await r.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!r.ok) {
    const detail =
      (typeof parsed === "object" && parsed && "detail" in parsed)
        ? String((parsed as Record<string, unknown>).detail)
        : `HTTP ${r.status}`;
    throw new Error(detail);
  }
  return parsed as T;
}

/** Wipe every chatterly storage key not on the preserve allowlist.
 *  Shared between UserContext + ChatterContext so both principals get the
 *  same aggressive wipe on identity switch. With a server-confirmed
 *  `principal` (null = signed out) that another window already moved shared
 *  storage to, only this window's own state is dropped. */
export function wipeIdentityStorage(principal?: string | null): void {
  const joining = principal !== undefined && storedIdentityMovedTo(principal);
  for (const storage of [
    typeof window !== "undefined" && !joining ? window.localStorage : null,
    typeof window !== "undefined" ? window.sessionStorage : null,
  ]) {
    if (!storage) continue;
    try {
      const victims: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (!k) continue;
        if (
          !k.startsWith("chatterly:") &&
          !k.startsWith("chatterly-") &&
          !k.startsWith("of-owner:") &&
          k !== "vault.accountId"
        ) continue;
        if (IDENTITY_PRESERVE_KEYS.has(k)) continue;
        victims.push(k);
      }
      for (const k of victims) storage.removeItem(k);
    } catch { /* safari private / quota — best effort */ }
  }
  resetCachedStorage();
  if (joining) leaveStoredEpoch();
  else bumpPersistEpoch();
  if (joining && principal !== null) adoptStoredEpoch();
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const ctrl = navigator.serviceWorker.controller;
      if (ctrl) {
        ctrl.postMessage({ type: "clear-cache" });
      } else {
        navigator.serviceWorker.getRegistration().then((reg) => {
          const sw = reg?.active;
          if (sw) sw.postMessage({ type: "clear-cache" });
        }).catch(() => { /* ignore */ });
      }
    }
  } catch { /* ignore */ }
}

function wipeIdentityCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  principal?: string | null,
) {
  // Cancel in-flight queries first so their `onSuccess` doesn't race the
  // clear and re-seed cache with previous-identity data after we've
  // wiped. cancelQueries returns a promise; we don't await — synchronous
  // clear() below is sufficient because RQ marks cancelled fetches as
  // such, and dehydration only persists successes.
  try { queryClient.cancelQueries(); } catch { /* ignore */ }
  // Drop in-memory React Query cache (everything, including non-persisted
  // keys — a stale chat list from the previous user is just as wrong as
  // a stale account list).
  try { queryClient.clear(); } catch { /* ignore */ }
  // Wipe identity-bound localStorage + sessionStorage. Anything under the
  // `chatterly:` / `chatterly-` namespace that isn't a preserved UI
  // preference dies here — vault picker state, scope selection,
  // notification history, persisted RQ cache, etc.
  wipeIdentityStorage(principal);
}

function principalSignature(u: AuthedUserDTO | null): string | null {
  if (!u || !u.user_id) return null;
  return `${u.user_id}:${u.impersonating?.real_user_id ?? ""}`;
}

export function chatterPrincipal(chatterId: string): string {
  return `chatter:${chatterId}`;
}

export function UserProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthedUserDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const [epoch, setEpoch] = useState(0);
  // undefined = no confirmed answer yet; null = confirmed signed out.
  const principalRef = useRef<string | null | undefined>(undefined);
  // Every /auth/me probe and identity switch takes a number; an answer older
  // than the last one applied, or from before another window switched login,
  // describes a login that is already gone.
  const authSeqRef = useRef({ issued: 0, applied: 0 });
  const beginProbe = useCallback((): AuthProbe => {
    const seq = ++authSeqRef.current.issued;
    const sameStoredLogin = storedIdentityGuard();
    return {
      seq,
      superseded: () => seq < authSeqRef.current.applied,
      isStale: () => seq < authSeqRef.current.applied || !sameStoredLogin(),
    };
  }, []);
  const queryClient = useQueryClient();

  /** Commit a SERVER-CONFIRMED principal and keep the warm-boot snapshot
   *  in step with it. Every /auth/me answer and every login/register
   *  result goes through here so the two can't drift; synthesized stubs
   *  must not (see startImpersonating). */
  const applyAuthedUser = useCallback((next: AuthedUserDTO | null) => {
    principalRef.current = principalSignature(next);
    setUser(next);
    setSignedOut(next === null);
    writeAuthSnapshot(next);
    if (principalRef.current !== null) tagPersistEpoch(principalRef.current);
  }, []);

  /** Drop everything of the old login; probes already in flight no longer count. */
  const wipeForSwitch = useCallback(() => {
    authSeqRef.current.applied = ++authSeqRef.current.issued;
    wipeIdentityCaches(queryClient);
  }, [queryClient]);

  /** Bring memory and shared storage in line with a confirmed principal.
   *  `prev` is what this window held; undefined = never confirmed. */
  const settlePrincipal = useCallback((prev: string | null | undefined, next: string | null) => {
    const changed = prev !== undefined && prev !== next;
    const moved = next !== null && storedIdentityMovedTo(next);
    if (changed || (moved && prev === undefined)) {
      wipeIdentityCaches(queryClient, next);
      setEpoch((e) => e + 1);
    } else if (moved) {
      // Same login, restarted elsewhere (signed in again, impersonated and back).
      // Drafts and unsent bubbles stay; the rest may have been read under the
      // other cookie, so read it again.
      adoptStoredEpoch();
      void queryClient.invalidateQueries();
    }
  }, [queryClient]);

  const commitProbedUser = useCallback(
    (seq: number, next: AuthedUserDTO | null) => {
      authSeqRef.current.applied = seq;
      // First answer without a boot snapshot: the stored tag names whose rows this window restored.
      const prev = principalRef.current === undefined && next !== null
        ? currentPrincipal() : principalRef.current;
      settlePrincipal(prev, principalSignature(next));
      applyAuthedUser(next);
      // A chatter switch in another window always moves the stored epoch.
      if (next === null && !ownsStoredIdentity()) {
        void queryClient.invalidateQueries({ queryKey: ["chatter", "self"], exact: true });
      }
    },
    [applyAuthedUser, queryClient, settlePrincipal],
  );

  /** Ask the server who is signed in and commit the answer. An answer another
   *  window's login overtook is dropped and asked once more. */
  const probeAuthedUser = useCallback(
    async (isCancelled: () => boolean, onNoAnswer?: () => void) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const probe = beginProbe();
        let next: AuthedUserDTO | null | undefined;
        try {
          const r = await fetch("/auth/me", {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          // /auth/me returns 200 null when signed out; only 401 also means that,
          // a 5xx is no answer.
          if (r.ok) {
            const body = (await r.json()) as AuthedUserDTO | null;
            next = body && body.user_id ? body : null;
          } else if (r.status === 401) {
            next = null;
          }
        } catch { /* network hiccup: no answer */ }
        if (isCancelled() || probe.superseded()) return;
        if (probe.isStale()) continue;
        if (next === undefined) onNoAnswer?.();
        else commitProbedUser(probe.seq, next);
        return;
      }
    },
    [beginProbe, commitProbedUser],
  );

  const confirmChatter = useCallback((chatterId: string | null) => {
    if (principalRef.current !== null) return;
    const next = chatterId === null ? null : chatterPrincipal(chatterId);
    settlePrincipal(currentPrincipal(), next);
    if (next !== null) tagPersistEpoch(next);
  }, [settlePrincipal]);

  useEffect(() => {
    let cancelled = false;
    // Optimistic open. The gate below us renders nothing while `loading`
    // is true, which held back every persisted query cache in the app for
    // one full /auth/me round-trip on EVERY reload. A snapshot of the last
    // confirmed principal lets the shell (and the caches under it) paint
    // now; the probe still runs and still decides.
    //
    // Deliberately inside the effect rather than a lazy useState: the
    // server renders with no localStorage, so seeding first render from a
    // snapshot would be a hydration mismatch. This costs one frame after
    // hydration instead of a network round-trip.
    const snapshot = readAuthSnapshot();
    if (snapshot) {
      principalRef.current = principalSignature(snapshot);
      setUser(snapshot);
      setLoading(false);
    }
    // No answer on boot: drop the optimistic session but keep saved caches,
    // principalRef and snapshot.
    void probeAuthedUser(() => cancelled, () => setUser(null)).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [probeAuthedUser]);

  // Re-validate /auth/me when the tab regains focus / becomes visible so a
  // stale impersonation overlay (e.g. another tab stopped impersonating, or
  // the cookie expired) self-corrects without a full reload. This never
  // touches `loading` (so it can't reflash the picker) and never re-fetches
  // on its own result, so there's no refetch loop — it only fires on real
  // user focus/visibility events. The initial load stays owned by the mount
  // effect above.
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const revalidate = async () => {
      if (inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      // No answer keeps the current user; the next focus retries.
      try { await probeAuthedUser(() => cancelled); } finally { inFlight = false; }
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void revalidate();
      }
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [probeAuthedUser]);

  const login = useCallback(async (username: string, password: string) => {
    const dto = await postJSON<AuthedUserDTO>("/auth/login", { username, password });
    // Wipe any cache from the previous identity BEFORE flipping the user
    // state — otherwise the in-flight render reads the previous user's
    // data through the next paint.
    wipeForSwitch();
    applyAuthedUser(dto);
    return dto;
  }, [wipeForSwitch, applyAuthedUser]);

  const register = useCallback(async (username: string, password: string) => {
    const dto = await postJSON<AuthedUserDTO>("/auth/register", { username, password });
    wipeForSwitch();
    applyAuthedUser(dto);
    return dto;
  }, [wipeForSwitch, applyAuthedUser]);

  const logout = useCallback(async () => {
    try { await postJSON<unknown>("/auth/logout", {}); } catch { /* best effort */ }
    wipeForSwitch();
    applyAuthedUser(null);
    // Hard navigate so AuthGate evaluates from scratch. /auth/logout
    // now clears the chatter cookie defensively too, so a chatter ghost
    // could otherwise linger in cache (UserContext doesn't refetch
    // /auth/me after mount, ChatterContext's meQ races against the
    // cache wipe). A `.replace()` rather than `.assign()` so the back
    // button doesn't return to the signed-in URL.
    if (typeof window !== "undefined") {
      window.location.replace("/");
    }
  }, [wipeForSwitch, applyAuthedUser]);

  const startImpersonating = useCallback(
    async (userId: string, adminPassword: string) => {
      // Set the overlay first; the relay validates admin_password and
      // throws on 403/404 before any cookie is set. Then wipe caches —
      // the next /auth/me + every downstream fetch resolves to the
      // impersonated user.
      const dto = await postJSON<{ impersonating: { user_id: string; username: string } }>(
        "/admin/impersonate",
        { user_id: userId, admin_password: adminPassword },
      );
      wipeForSwitch();
      // Re-fetch /auth/me so `user.impersonating` flips on for the banner
      // without waiting for the next reload.
      await probeAuthedUser(() => false, () => {
        // /auth/me hiccup is benign — UI will resync on next route change.
        // Fall back to a synthesized stub so the banner still renders.
        // NOT via applyAuthedUser: this identity was never confirmed by
        // the server, and a snapshot of it would paint an overlay that
        // may already be gone on the next boot.
        clearAuthSnapshot();
        const stub = {
          user_id: dto.impersonating.user_id,
          username: dto.impersonating.username,
        };
        principalRef.current = principalSignature(stub);
        setUser(stub);
      });
    },
    [wipeForSwitch, probeAuthedUser],
  );

  const stopImpersonating = useCallback(async () => {
    try {
      await fetch("/admin/impersonate", {
        method: "DELETE",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
    } catch { /* best-effort */ }
    wipeForSwitch();
    // Re-fetch /auth/me so the founder's real identity is back in `user`.
    await probeAuthedUser(() => false);
  }, [wipeForSwitch, probeAuthedUser]);

  const value = useMemo<UserContextValue>(
    () => ({ user, loading, signedOut, confirmChatter, login, register, logout, startImpersonating, stopImpersonating }),
    [user, loading, signedOut, confirmChatter, login, register, logout, startImpersonating, stopImpersonating],
  );

  return (
    <UserContext.Provider value={value}>
      <Fragment key={epoch}>{children}</Fragment>
    </UserContext.Provider>
  );
}

export function useUser(): UserContextValue {
  const ctx = useContext(UserContext);
  if (!ctx) throw new Error("useUser called outside <UserProvider>");
  return ctx;
}

/** Non-throwing variant: returns null outside <UserProvider> instead of
 *  throwing. For hooks that only want the user *if one is mounted* (e.g. a
 *  per-principal cache key) and must stay usable in provider-less contexts. */
export function useOptionalUser(): UserContextValue | null {
  return useContext(UserContext);
}
