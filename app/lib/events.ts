/**
 * events.ts — EventSource client + a typed dispatcher.
 *
 * The browser opens one EventSource per session (per scope). The relay's
 * `/events?scope=...` endpoint feeds it. When an event arrives, dispatch
 * fires per-event-type listeners *and* a wildcard catch-all.
 *
 * Reconnect: EventSource auto-retries a dropped socket, but never one the
 * relay refused (CLOSED) or one that stays open yet silent; those the bus
 * reopens itself with jittered exponential backoff. `onResumeAfterDrop`
 * tells consumers when the stream is back after an unintended outage so
 * they can refetch what they missed.
 *
 * Concurrency: a single EventSource per scope; multiple components
 * subscribe to the same one via `on(eventType, fn)`. Clean up by calling
 * the returned unsubscriber on unmount.
 */

import { runInEventBatch } from "./eventBatch";
import { resolveShareToken } from "./shareToken";

export type Scope = "all" | `model:${string}`;

export interface EventEnvelope {
  __account_id?: string;
  __account_name?: string;
  __account_color?: string;
  [key: string]: unknown;
}

type Listener = (e: EventEnvelope, rawType: string) => void;

// 2.25× the 20 s backend heartbeat: two missed pings absorb network/GC
// hiccups before isConnected degrades. Tighter than this is jittery;
// looser delays the offline-poll kick-in.
const STALE_MS = 45_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// A first connect slower than this counts as an outage: caches fetched at
// boot may already miss events that landed before the stream was up.
const BOOT_GRACE_MS = 3_000;

class EventBus {
  private es: EventSource | null = null;
  private currentScope: Scope | null = null;
  private currentPrincipal: string | null = null;
  // Listeners keyed by event_type. The wildcard "*" key catches everything.
  private byType = new Map<string, Set<Listener>>();
  // Reconnect throttle — EventSource handles its own backoff for socket
  // failures, but our explicit `.close()` calls when scope changes need
  // to avoid thrash if the user clicks the model switcher rapidly.
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  // Last time ANY SSE frame arrived (including the named `ping` heartbeat).
  // Drives `isConnected()` — see STALE_MS. Socket-OPEN alone does NOT bump
  // this: a reconnected socket with a hung upstream pump must read as
  // disconnected so heavier-poll consumers kick in.
  private lastEventAt = 0;
  // Mirror of the last value reported to state listeners, so
  // `notifyStateChange` only fires on real transitions.
  private lastReportedConnected = false;
  private staleCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private stateListeners = new Set<(connected: boolean) => void>();
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = BACKOFF_MIN_MS;
  private dropped = false;
  private openedAt = 0;
  private lastEventId: string | null = null;
  private serverClockOffsetMs = 0;
  private resumeListeners = new Set<() => void>();
  private pendingFrames: Array<{ type: string; raw: string; eventId?: string }> = [];
  private flushRafId: number | null = null;
  private flushTimerId: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          this.notifyStateChange();
        } else if (this.pendingFrames.length > 0) {
          this.flushPending();
        }
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => {
        if (this.pendingFrames.length > 0) this.flushPending();
      });
    }
  }

  /** Server-aligned epoch ms (corrected from SSE `ping.ts` so a fast/slow PC
   *  clock does not skew age checks like NotificationToaster's stale cutoff). */
  serverNow(): number {
    return Date.now() - this.serverClockOffsetMs;
  }

  /** True iff the SSE socket is OPEN *and* an event has arrived within
   *  STALE_MS. A half-dead pipe (socket open, upstream stalled) reads false. */
  isConnected(): boolean {
    const fresh = Date.now() - this.lastEventAt < STALE_MS;
    return this.es !== null && this.es.readyState === EventSource.OPEN && fresh;
  }

  /** Subscribe to connection state transitions. Fires immediately with
   *  the current state, then again on every open/close. Returns an
   *  unsubscriber the caller MUST call on unmount. */
  onStateChange(fn: (connected: boolean) => void): () => void {
    this.notifyStateChange();
    this.stateListeners.add(fn);
    try { fn(this.isConnected()); } catch { /* ignore listener errors */ }
    return () => { this.stateListeners.delete(fn); };
  }

  /** Fires when the stream is live again after an unintended outage (drop,
   *  refusal, silent stall, or a slow first connect) — never after a
   *  setScope() switch alone. */
  onResumeAfterDrop(fn: () => void): () => void {
    this.resumeListeners.add(fn);
    return () => { this.resumeListeners.delete(fn); };
  }

  private notifyStateChange(intentional = false) {
    const next = this.isConnected();
    if (next === this.lastReportedConnected) return;
    this.lastReportedConnected = next;
    if (next && this.staleCheckTimer == null) this.armStaleTimer();
    if (!next && !intentional) this.dropped = true;
    for (const fn of this.stateListeners) {
      try { fn(next); } catch (err) { console.error("[events] state listener error", err); }
    }
    if (next && (this.dropped || Date.now() - this.openedAt > BOOT_GRACE_MS)) {
      this.dropped = false;
      for (const fn of this.resumeListeners) {
        try { fn(); } catch (err) { console.error("[events] resume listener error", err); }
      }
    }
  }

  private bumpLastEventAt() {
    this.lastEventAt = Date.now();
    this.backoffMs = BACKOFF_MIN_MS;
    this.armStaleTimer();
    this.notifyStateChange();
  }

  private clearStaleTimer() {
    if (this.staleCheckTimer != null) {
      clearTimeout(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }
  }

  private armStaleTimer(delay = STALE_MS) {
    this.clearStaleTimer();
    this.staleCheckTimer = setTimeout(() => {
      this.staleCheckTimer = null;
      this.notifyStateChange();
      if (this.isConnected()) {
        this.armStaleTimer(Math.max(1, Math.min(STALE_MS, STALE_MS - (Date.now() - this.lastEventAt))));
      } else {
        this.scheduleReopen();
      }
    }, delay);
  }

  private scheduleReopen() {
    if (!this.currentScope || !this.currentPrincipal || this.reopenTimer != null) return;
    this.dropped = true;
    this.clearStaleTimer();
    this.es?.close();
    this.es = null;
    this.notifyStateChange();
    const delay = this.backoffMs / 2 + Math.random() * (this.backoffMs / 2);
    this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    this.reopenTimer = setTimeout(() => {
      this.reopenTimer = null;
      this.reconnect(false);
    }, delay);
  }

  /** Switch the live scope. Idempotent — same scope + principal is a no-op.
   *  The relay picks the stream's accounts from the signed-in principal and
   *  answers 401 without one, which EventSource never retries. So a principal
   *  change reopens the stream, and signed out (null) keeps it closed. */
  setScope(scope: Scope, principal: string | null) {
    if (this.currentScope === scope && this.currentPrincipal === principal) return;
    const principalChanged = this.currentPrincipal !== principal;
    this.currentScope = scope;
    this.currentPrincipal = principal;
    if (principalChanged) {
      // Drop buffered frames and close the old principal's socket immediately
      // so old-principal events can never flush after sign-out or identity switch.
      this.dropPendingFrames();
      this.clearStaleTimer();
      this.lastEventId = null;
      if (this.es) {
        this.es.close();
        this.es = null;
      }
      this.notifyStateChange(true);
    } else {
      // Same principal changing scope (e.g. model:A -> all): flush buffered
      // events before switching so nothing already received is lost.
      this.flushPending();
    }
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.reconnect(true), 50);
  }

  /** Tear down + reopen: on purpose for scope changes, or as the backoff
   *  retry of a dead stream. */
  private reconnect(intentional: boolean) {
    // Whichever path got here owns the next stream; a pending restart or
    // backoff reopen would otherwise tear it down later.
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.clearStaleTimer();
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    // Force the freshness window closed so consumers see "disconnected"
    // until the first event lands on the new socket.
    this.lastEventAt = 0;
    if (intentional) {
      // New scope/principal: backoff restarts, but an unresolved outage stays
      // owed so the next live stream still signals a catch-up. Reset the cursor
      // so we don't ask to resume a different scope/principal's sequence.
      this.openedAt = Date.now();
      this.backoffMs = BACKOFF_MIN_MS;
      this.lastEventId = null;
    }
    this.notifyStateChange(intentional);
    const scope = this.currentScope;
    if (!scope || !this.currentPrincipal) return;
    const tok = resolveShareToken();
    const qs = new URLSearchParams({ scope });
    if (tok) qs.set("t", tok);
    if (!intentional && this.lastEventId) qs.set("last_event_id", this.lastEventId);
    const url = `/events?${qs.toString()}`;
    const es = new EventSource(url);
    this.es = es;
    // Watchdog: a socket that never delivers its first ping is reopened too.
    this.armStaleTimer();

    // Relay sets the SSE `event:` line to the OF event type. We listen
    // on a wildcard via `onmessage`, and ALSO add specific listeners
    // when callers ask for them — those use addEventListener on the
    // event-type name directly (DOM API, not our dispatcher).
    //
    // Deliberately do NOT bump lastEventAt on onopen alone: a reconnect
    // can succeed while the upstream pump is hung, and the freshness
    // boundary is what catches that.
    es.onopen = () => {
      if (this.es !== es) return;
      this.notifyStateChange();
    };
    es.onmessage = (msg) => {
      if (this.es !== es) return;
      this.bumpLastEventAt();
      this.enqueue("message", msg.data, msg.lastEventId || undefined);
    };
    es.onerror = () => {
      if (this.es !== es) return;
      // Reset freshness so isConnected flips false while the browser retries
      // underneath (CONNECTING, watched by the stale timer). CLOSED means the
      // browser gave up (refused / non-200), so we reopen ourselves.
      // Always an outage: our own teardowns close() first, which never fires
      // onerror. Marked here because a stream that was not yet reported
      // connected (boot, right after setScope) wouldn't flip state below.
      this.dropped = true;
      this.clearStaleTimer();
      this.lastEventAt = 0;
      this.notifyStateChange();
      this.dispatch("__error", JSON.stringify({ readyState: es.readyState }));
      if (es.readyState === EventSource.CLOSED) this.scheduleReopen();
      else this.armStaleTimer();
    };

    // Backend heartbeat — bump freshness, do NOT dispatch (no consumer
    // should care about pings). When the relay cleanly replayed all missed
    // events via Last-Event-ID (`resumed: true`), clear `dropped` before
    // notifyStateChange so consumers skip the full refetch storm.
    es.addEventListener("ping", (msg) => {
      if (this.es !== es) return;
      try {
        const parsed = JSON.parse((msg as MessageEvent).data) as {
          ts?: unknown;
          seq?: unknown;
          resumed?: unknown;
        };
        if (typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
          this.serverClockOffsetMs = Date.now() - parsed.ts * 1000;
        }
        if (typeof parsed.seq === "string" && parsed.seq) {
          this.lastEventId = parsed.seq;
        }
        if (parsed.resumed === true) {
          this.dropped = false;
          this.openedAt = Date.now();
        }
      } catch { /* ignore malformed ping */ }
      this.bumpLastEventAt();
    });

    // Re-register every known type-listener against the new EventSource.
    for (const type of this.byType.keys()) {
      if (type === "*" || type === "__error") continue;
      this.attachNativeListener(es, type);
    }
  }

  private attachNativeListener(es: EventSource, type: string) {
    es.addEventListener(type, (msg) => {
      if (this.es !== es) return;
      const ev = msg as MessageEvent;
      this.bumpLastEventAt();
      this.enqueue(type, ev.data, ev.lastEventId || undefined);
    });
  }

  private cancelFlushHandle() {
    if (this.flushRafId != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.flushRafId);
    }
    this.flushRafId = null;
    if (this.flushTimerId != null && typeof clearTimeout === "function") {
      clearTimeout(this.flushTimerId);
    }
    this.flushTimerId = null;
  }

  private dropPendingFrames() {
    this.cancelFlushHandle();
    this.pendingFrames = [];
  }

  private enqueue(type: string, raw: string, eventId?: string) {
    this.pendingFrames.push({ type, raw, eventId });
    if (this.flushRafId != null || this.flushTimerId != null) return;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (!hidden && typeof requestAnimationFrame === "function") {
      this.flushRafId = requestAnimationFrame(() => {
        this.flushRafId = null;
        this.flushPending();
      });
      // Fallback cap for windows that report visible while rAF is suspended
      // (display:none, offscreen iframe, backgroundThrottling:false shells).
      this.flushTimerId = setTimeout(() => {
        this.flushTimerId = null;
        this.flushPending();
      }, 100);
    } else {
      this.flushTimerId = setTimeout(() => {
        this.flushTimerId = null;
        this.flushPending();
      }, 0);
    }
  }

  private flushPending() {
    this.cancelFlushHandle();
    if (this.pendingFrames.length === 0) return;
    const batch = this.pendingFrames;
    this.pendingFrames = [];
    runInEventBatch(() => {
      for (let i = 0; i < batch.length; i++) {
        if (batch[i].eventId) this.lastEventId = batch[i].eventId!;
        this.dispatch(batch[i].type, batch[i].raw);
      }
    });
  }

  private dispatch(type: string, raw: string) {
    let parsed: EventEnvelope = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { __raw: raw } as EventEnvelope;
    }
    const exact = this.byType.get(type);
    const wild = this.byType.get("*");
    if (exact) for (const fn of exact) safe(fn, parsed, type);
    if (wild) for (const fn of wild) safe(fn, parsed, type);
  }

  /**
   * Subscribe to an event type. `"*"` catches every event.
   * Returns an unsubscriber the caller MUST call on unmount.
   */
  on(type: string, fn: Listener): () => void {
    if (!this.byType.has(type)) {
      this.byType.set(type, new Set());
      // If we already have a live EventSource, register the named-event
      // listener on it now so new subscribers don't miss types they care
      // about that the wildcard onmessage doesn't see.
      if (this.es && type !== "*" && type !== "__error") {
        this.attachNativeListener(this.es, type);
      }
    }
    this.byType.get(type)!.add(fn);
    return () => {
      this.byType.get(type)?.delete(fn);
    };
  }
}

function safe(fn: Listener, e: EventEnvelope, type: string) {
  try {
    fn(e, type);
  } catch (err) {
    console.error("[events] listener error", err);
  }
}

// Module-level singleton — only one EventSource regardless of how many
// components subscribe.
export const eventBus = new EventBus();
