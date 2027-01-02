"use client";

import { perfLog, perfOpId, perfTabContext, sanitizeRoutePath } from "./perfLog";

const LONG_FRAME_MS = 100;
const SLOW_ROUTE_LOAD_MS = 500;
const WINDOW_MS = 60_000;
const MAX_PER_MIN = 30;
const TAB_LOCK_PREFIX = "chatterly:open-tab:";
const ID_RE = /\d{3,}|[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}/g;

interface ScriptTimingLike {
  sourceURL?: string;
  sourceFunctionName?: string;
  invoker?: string;
  invokerType?: string;
  duration?: number;
}
interface LongFrameEntryLike extends PerformanceEntry {
  blockingDuration?: number;
  scripts?: ScriptTimingLike[];
  attribution?: Array<{ containerSrc?: string; name?: string }>;
}
interface MemoryLike { usedJSHeapSize?: number; totalJSHeapSize?: number }
export interface PerfReporterOptions {
  longFrameThresholdMs?: number;
  slowRouteLoadMs?: number;
}

export function sanitizeScriptName(raw?: string | null): string {
  const s = (raw || "").trim();
  if (!s) return "unknown";
  if (s.startsWith("blob:")) return "blob";
  if (s.startsWith("data:")) return "data";
  if (s.startsWith("chrome-extension:") || s.startsWith("moz-extension:")) return "extension";
  let path = s.split(/[?#]/, 1)[0] || "unknown";
  if (s.includes("://")) {
    try { path = new URL(s).pathname; } catch { /* keep stripped path */ }
  }
  if (path.startsWith("/chat/")) return sanitizeRoutePath(path);
  return (path.replace(ID_RE, ":id") || "unknown").slice(0, 120);
}

export function sanitizeInvoker(raw?: string | null): string | undefined {
  const s = (raw || "").trim();
  if (!s) return undefined;
  // Chrome LoAF serializes DOM element targets as TAG#id.onevent or
  // TAG[src=https://...].onevent; reduce to TAG.onevent (or TAG) so DOM ids
  // and media URLs cannot leak handles or account/fan identifiers.
  const elemHead = /^([A-Z][A-Z0-9-]*)[#.\[]/.exec(s);
  if (elemHead && (s.includes("#") || s.includes("["))) {
    const evtMatch = /\.(on[a-zA-Z0-9_]+)$/.exec(s);
    return evtMatch ? `${elemHead[1]}.${evtMatch[1]}` : elemHead[1];
  }
  if (s.includes("://") || s.startsWith("/") || s.includes("?")) return sanitizeScriptName(s);
  return s.replace(/@[\w.-]+/g, "@:user").replace(/\d{3,}/g, ":id").slice(0, 80);
}

function readHeapSnapshot(): { heapUsedMb?: number; heapTotalMb?: number } {
  const mem = typeof performance !== "undefined"
    ? (performance as Performance & { memory?: MemoryLike }).memory
    : undefined;
  if (!mem || typeof mem.usedJSHeapSize !== "number") return {};
  return {
    heapUsedMb: Math.round(mem.usedJSHeapSize / 104_857.6) / 10,
    ...(typeof mem.totalJSHeapSize === "number"
      ? { heapTotalMb: Math.round(mem.totalJSHeapSize / 104_857.6) / 10 }
      : {}),
  };
}

function sessionAgeS(): number {
  const openedAt = perfTabContext().tabOpenedAt;
  return openedAt ? Math.max(0, Math.round((Date.now() - openedAt) / 1000)) : 0;
}

function currentRoute(): string {
  return typeof window === "undefined" ? "/" : sanitizeRoutePath(window.location.pathname);
}

function pickTopScript(entry: LongFrameEntryLike): Record<string, string> {
  const scripts = entry.scripts;
  if (Array.isArray(scripts) && scripts.length > 0) {
    const top = scripts.reduce((a, b) => ((b?.duration ?? 0) > (a?.duration ?? 0) ? b : a));
    const out: Record<string, string> = { script: sanitizeScriptName(top?.sourceURL) };
    const fn = top?.sourceFunctionName?.trim();
    if (fn) out.fn = fn.slice(0, 64);
    const inv = sanitizeInvoker(top?.invoker);
    if (inv) out.invoker = inv;
    if (top?.invokerType) out.invokerType = String(top.invokerType).slice(0, 32);
    return out;
  }
  const attr = entry.attribution?.[0];
  return { script: sanitizeScriptName(attr?.containerSrc || attr?.name) };
}

let uninstallActive: (() => void) | null = null;
let cachedOpenWindows = 1;

export function installPerfReporter(opts: PerfReporterOptions = {}): () => void {
  if (typeof window === "undefined") return () => {};
  if (uninstallActive) return uninstallActive;

  const longFrameMs = opts.longFrameThresholdMs ?? LONG_FRAME_MS;
  const slowLoadMs = opts.slowRouteLoadMs ?? SLOW_ROUTE_LOAD_MS;
  const cleanups: Array<() => void> = [];
  const tabId = perfTabContext().tabId;
  cachedOpenWindows = 1;

  // Web Locks provide an OS-reaped per-tab presence marker with zero idle timers or storage writes.
  let releaseLock: (() => void) | null = null;
  let closed = false;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const hasWebLocks = Boolean(locks?.request && locks?.query);

  const refreshOpenWindows = (): void => {
    if (!hasWebLocks || !locks) return;
    void locks.query().then((snap) => {
      const held = (snap.held ?? []).filter((l) => l.name?.startsWith(TAB_LOCK_PREFIX));
      cachedOpenWindows = Math.max(1, held.length);
    }).catch(() => {});
  };

  const acquireLock = (): void => {
    if (!hasWebLocks || !locks || releaseLock) return;
    closed = false;
    try {
      void locks.request(`${TAB_LOCK_PREFIX}${tabId}`, () => new Promise<void>((resolve) => {
        if (closed) { resolve(); return; }
        releaseLock = resolve;
        refreshOpenWindows();
      })).catch(() => {});
    } catch { /* ignore */ }
  };

  acquireLock();

  const onPageHide = (): void => {
    if (closed) return;
    closed = true;
    if (releaseLock) { releaseLock(); releaseLock = null; }
  };
  const onPageShow = (ev: PageTransitionEvent): void => {
    if (ev.persisted) acquireLock();
    refreshOpenWindows();
  };
  const onVisible = (): void => { if (document.visibilityState === "visible") refreshOpenWindows(); };
  window.addEventListener("pagehide", onPageHide, { capture: true });
  window.addEventListener("pageshow", onPageShow, { capture: true });
  document.addEventListener("visibilitychange", onVisible, { capture: true });
  cleanups.push(() => {
    window.removeEventListener("pagehide", onPageHide, { capture: true });
    window.removeEventListener("pageshow", onPageShow, { capture: true });
    document.removeEventListener("visibilitychange", onVisible, { capture: true });
    onPageHide();
  });

  let windowStart = Date.now();
  let emittedInWindow = 0;
  let droppedFrames = 0;
  const baseContext = () => ({
    sessionAgeS: sessionAgeS(),
    openWindows: cachedOpenWindows,
    ...readHeapSnapshot(),
  });

  const emitLongFrame = (entry: LongFrameEntryLike, kind: "loaf" | "longtask"): void => {
    const durationMs = Math.round(entry.duration);
    if (!(durationMs > longFrameMs)) return;
    const now = Date.now();
    if (now - windowStart >= WINDOW_MS) { windowStart = now; emittedInWindow = 0; }
    if (emittedInWindow >= MAX_PER_MIN) { droppedFrames += 1; return; }
    emittedInWindow += 1;
    const dropped = droppedFrames;
    droppedFrames = 0;
    refreshOpenWindows();
    perfLog(perfOpId("rum.long_frame"), "rum.long_frame", "later", {
      durationMs,
      ...(typeof entry.blockingDuration === "number" ? { blockingMs: Math.round(entry.blockingDuration) } : {}),
      entryType: kind,
      ...pickTopScript(entry),
      route: currentRoute(),
      ...baseContext(),
      ...(dropped > 0 ? { dropped } : {}),
    });
  };

  if (typeof PerformanceObserver === "function") {
    const types = PerformanceObserver.supportedEntryTypes ?? [];
    const entryType = types.includes("long-animation-frame")
      ? "long-animation-frame"
      : types.includes("longtask") ? "longtask" : null;
    if (entryType) {
      try {
        const tag = entryType === "long-animation-frame" ? "loaf" : "longtask";
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) emitLongFrame(entry as LongFrameEntryLike, tag);
        });
        obs.observe({ type: entryType, buffered: true });
        cleanups.push(() => obs.disconnect());
      } catch { /* unsupported */ }
    }
  }

  const checkColdLoad = (): void => {
    try {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (!nav) return;
      const durationMs = Math.round(nav.loadEventEnd > 0 ? nav.loadEventEnd : nav.domContentLoadedEventEnd);
      if (!(durationMs > slowLoadMs)) return;
      refreshOpenWindows();
      perfLog(perfOpId("rum.slow_route"), "rum.slow_route", "painted", {
        navType: "load",
        route: currentRoute(),
        durationMs,
        dclMs: Math.round(nav.domContentLoadedEventEnd),
        ...baseContext(),
      });
    } catch { /* ignore */ }
  };
  if (document.readyState === "complete") {
    queueMicrotask(checkColdLoad);
  } else {
    const onLoad = () => { window.setTimeout(checkColdLoad, 0); };
    window.addEventListener("load", onLoad, { once: true });
    cleanups.push(() => window.removeEventListener("load", onLoad));
  }

  const teardown = (): void => {
    if (uninstallActive !== teardown) return;
    uninstallActive = null;
    for (const fn of cleanups) { try { fn(); } catch { /* ignore */ } }
  };
  uninstallActive = teardown;
  return teardown;
}
