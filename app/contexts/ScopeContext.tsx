"use client";

/**
 * ScopeContext — current inbox scope: "all models" or a single model.
 *
 * Persists in localStorage, per principal, so refreshing keeps you in the
 * same view and a different user (sign-in, impersonation) never inherits a
 * model they may not hold — the relay 403s that stream and EventSource never
 * retries.
 * Drives:
 *   • Which `X-Account-Id` header gets sent on relay calls
 *   • Which SSE scope the EventSource subscribes to (eventBus.setScope)
 *   • Which IndexedDB queries filter (db.chats.where('accountId').equals(...))
 *
 * Phase B's Unified Inbox is built on top of this — switching scope
 * doesn't reload data, it just changes the filter the views apply.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import { eventBus, type Scope as EventScope } from "@/lib/events";
import { setErrorReportAccount } from "@/lib/errorReporter";
import { useChatter } from "@/contexts/ChatterContext";
import { useUser } from "@/contexts/UserContext";
import { setBoundedStorageItem } from "@/lib/boundedStorage";

const LS_KEY = "chatterly:scope";
const LS_PREFIX = `${LS_KEY}:`;
const MAX_SCOPE_KEYS = 16;
const ALL: Scope = { kind: "all" };
const lsKey = (principal: string) => `${LS_PREFIX}${principal}`;

export type Scope =
  | { kind: "all" }
  | { kind: "model"; accountId: string };

interface ScopeContextValue {
  scope: Scope;
  setScope: (s: Scope) => void;
  /** Convenience: the X-Account-Id header to send (null for "all"). */
  accountId: string | null;
  /** Convenience: the SSE scope string the relay expects. */
  eventScope: EventScope;
}

const ScopeContext = createContext<ScopeContextValue | null>(null);

function serialize(s: Scope): string {
  return s.kind === "all" ? "all" : `model:${s.accountId}`;
}
function parse(raw: string | null): Scope {
  if (!raw || raw === "all") return { kind: "all" };
  if (raw.startsWith("model:")) {
    const accountId = raw.slice("model:".length);
    if (accountId) return { kind: "model", accountId };
  }
  return { kind: "all" };
}

/** The stream a route needs. A popout (/chat/<aid>/…) for another model than
 *  the persisted one, or /group (panes across models), must not ride that
 *  model's stream: its pings would keep polls slow while the route's events
 *  never arrive. Widening is per tab and never persisted. */
function streamScope(s: Scope, pathname: string | null): EventScope {
  if (s.kind === "model" && pathname) {
    if (pathname === "/group" || pathname.startsWith("/group/")) return "all";
    const m = /^\/chat\/([^/]+)\//.exec(pathname);
    if (m && decodeURIComponent(m[1]) !== s.accountId) return "all";
  }
  return serialize(s) as EventScope;
}

export function ScopeProvider({ children }: { children: React.ReactNode }) {
  const { user } = useUser();
  const { chatter } = useChatter();
  const pathname = usePathname();
  // Same precedence as the relay: user, else chatter.
  const principal = user ? `user:${user.user_id}`
    : chatter ? `chatter:${chatter.chatter_id}` : null;
  // `owner` = the principal this scope was read for; until the read for a new
  // principal lands, the previous one's scope is never used.
  const [state, setState] = useState<{ owner: string | null; scope: Scope } | null>(null);

  // Hydrate from localStorage. Same pattern as EmployeeContext —
  // browser-only so we do it in an effect, not lazy state.
  useEffect(() => {
    let next = ALL;
    try {
      if (principal) next = parse(window.localStorage.getItem(lsKey(principal)));
    } catch { /* ignore */ }
    setState({ owner: principal, scope: next });
  }, [principal]);

  const current = state && state.owner === principal ? state.scope : null;
  const scope = current ?? ALL;

  // Push every scope change down to the SSE bus so events get filtered
  // server-side. This is fire-and-forget; the bus tears down + reopens.
  // Gated on the read for THIS principal so we never push a placeholder.
  useEffect(() => {
    if (!current) return;
    eventBus.setScope(streamScope(current, pathname), principal);
  }, [current, principal, pathname]);

  useEffect(() => {
    setErrorReportAccount(current?.kind === "model" ? current.accountId : null);
  }, [current]);

  const setScope = useCallback((s: Scope) => {
    setState((prev) => {
      if (prev?.owner) {
        setBoundedStorageItem(LS_PREFIX, lsKey(prev.owner), serialize(s), MAX_SCOPE_KEYS);
      }
      return { owner: prev?.owner ?? null, scope: s };
    });
  }, []);

  const value = useMemo<ScopeContextValue>(() => ({
    scope,
    setScope,
    accountId: scope.kind === "model" ? scope.accountId : null,
    eventScope: serialize(scope) as EventScope,
  }), [scope, setScope]);

  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

export function useScope(): ScopeContextValue {
  const ctx = useContext(ScopeContext);
  if (!ctx) throw new Error("useScope must be used inside <ScopeProvider>");
  return ctx;
}
