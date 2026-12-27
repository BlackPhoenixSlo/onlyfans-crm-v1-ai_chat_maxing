"use client";

import {
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

export interface LazyOverlayErrorProps {
  message?: string;
  className?: string;
  onReload?: () => void;
  extra?: ReactNode;
}

export function LazyOverlayError({
  message = "Couldn't load.",
  className,
  onReload,
  extra,
}: LazyOverlayErrorProps) {
  return (
    <div
      role="alert"
      className={
        className ??
        "rounded-lg border border-border bg-panel px-3 py-2 text-xs text-fg-dim shadow-lg flex items-center gap-2"
      }
    >
      <span>{message} Reloading discards unsaved text.</span>
      <button
        type="button"
        onClick={() => {
          if (onReload) onReload();
          else window.location.reload();
        }}
        className="text-accent hover:underline font-medium shrink-0"
      >
        Reload page
      </button>
      {extra}
    </div>
  );
}

export interface LazyOverlayHandle<P extends object> {
  preload: () => Promise<ComponentType<P> | null>;
  Overlay: ComponentType<
    P & {
      fallback?: ReactNode;
      errorMessage?: string;
      errorClassName?: string;
      errorExtra?: ReactNode;
      onReload?: () => void;
    }
  >;
  resetForTest: () => void;
}

/**
 * Module-cached lazy loader for overlays and popovers.
 *
 * Unlike `next/dynamic`, this bypasses React Suspense once the chunk is cached:
 * a preloaded overlay renders synchronously in the same commit as the click
 * without hitting React's ~300ms Suspense throttle. Failed imports are caught
 * locally (never firing an unhandled rejection into the layout's auto-reload
 * script or throwing into ErrorBoundary). Next 16.2.6 Turbopack caches rejected
 * chunk promises so a second `import()` never hits the network; the error UI
 * therefore offers a user-clicked "Reload page" button (never auto-reloading so
 * unsaved drafts are preserved until the user chooses to reload).
 */
export function createLazyOverlay<P extends object>(
  loader: () => Promise<ComponentType<P>>,
): LazyOverlayHandle<P> {
  let cached: ComponentType<P> | null = null;
  let inflight: Promise<ComponentType<P> | null> | null = null;

  function load(): Promise<ComponentType<P> | null> {
    if (cached) return Promise.resolve(cached);
    if (inflight) return inflight;
    let pending: Promise<ComponentType<P>>;
    try {
      pending = loader();
    } catch {
      return Promise.resolve(null);
    }
    inflight = pending
      .then((comp) => {
        cached = comp;
        inflight = null;
        return comp;
      })
      .catch(() => {
        inflight = null;
        return null;
      });
    return inflight;
  }

  function Overlay({
    fallback = null,
    errorMessage,
    errorClassName,
    errorExtra,
    onReload,
    ...rest
  }: P & {
    fallback?: ReactNode;
    errorMessage?: string;
    errorClassName?: string;
    errorExtra?: ReactNode;
    onReload?: () => void;
  }) {
    const [comp, setComp] = useState<ComponentType<P> | null>(() => cached);
    const [error, setError] = useState(false);

    // Reading `cached` during render lets a preloaded chunk paint in the exact
    // same commit as mounting, with zero effect round-trip.
    const Resolved = comp ?? cached;

    useEffect(() => {
      if (Resolved) return;
      let cancelled = false;
      void load().then((c) => {
        if (cancelled) return;
        if (c) setComp(() => c);
        else setError(true);
      });
      return () => {
        cancelled = true;
      };
    }, [Resolved]);

    if (Resolved) return <Resolved {...(rest as P)} />;
    if (error) {
      return (
        <LazyOverlayError
          message={errorMessage}
          className={errorClassName}
          onReload={onReload}
          extra={errorExtra}
        />
      );
    }
    return <>{fallback}</>;
  }

  return {
    preload: load,
    Overlay,
    resetForTest: () => {
      cached = null;
      inflight = null;
    },
  };
}
