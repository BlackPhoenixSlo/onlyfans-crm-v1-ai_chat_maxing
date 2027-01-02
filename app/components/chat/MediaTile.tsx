"use client";

/**
 * MediaTile — image tile that owns its own fetch lifecycle.
 *
 * Exists instead of a plain <img loading="lazy"> to ABORT ON CHAT SWITCH.
 * loading="lazy" defers START, but once a fetch is in flight the browser
 * does NOT cancel it when the <img> unmounts or scrolls offscreen. Clicking
 * from chat A to chat B leaves A's 30 image fetches grinding for another
 * 10s, holding all 6 browser HTTP slots against chat B's new /messages
 * call. AbortController in the cleanup function makes unmount = cancel =
 * chat B's slots freed.
 *
 * Priority: `eager` tiles fire immediately with fetchpriority="high".
 * The rest wait until an IntersectionObserver sees the placeholder enter
 * a 300px-rootMargin window, then fire with fetchpriority="low", and
 * unload/revoke their blob URL once scrolled outside that window.
 */

import { useEffect, useRef, useState } from "react";
import { sameUserId } from "@/lib/fanId";
import { cn } from "@/lib/utils";
import { observeNear } from "@/lib/observeNear";

// Reserved skeleton box. The real per-image dimensions are NOT known on
// first paint (they only land later with message_media dims / T-GRID), so
// we reserve a neutral MIN-HEIGHT rather than a hard aspect-ratio. An
// aspect-[4/5] would letterbox wide images and just move the reflow; a
// min-height floor keeps the box non-zero so the bytes paint into a box
// that's already there and the text below never bounces. The image fills
// the (parent-sized) box with object-cover. This is a standalone floor —
// the caller (MediaStrip) sizes the actual box via a definite-height
// parent + the h-full baked below, so placeholder and image always match.
const SKELETON_MIN_H = "min-h-[6rem]";

interface MediaTileProps {
  mediaId: number | string | null | undefined;
  proxiedUrl: string;         // already wrapped by proxyImage()
  eager: boolean;
  className?: string;
  alt?: string;
}

export function MediaTile({
  mediaId,
  proxiedUrl,
  eager,
  className,
  alt = "",
}: MediaTileProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [inView, setInView] = useState(eager);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const eagerRef = useRef(eager);
  eagerRef.current = eager;
  const loadedMediaIdRef = useRef(mediaId);
  const activeBlobRef = useRef<string | null>(null);

  const revokeActiveBlob = () => {
    if (activeBlobRef.current) {
      URL.revokeObjectURL(activeBlobRef.current);
      activeBlobRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      revokeActiveBlob();
    };
  }, []);

  useEffect(() => {
    if (rootRef.current) return observeNear(rootRef.current, 300, setInView);
  }, []);

  useEffect(() => {
    if (eager) setInView(true);
  }, [eager]);

  useEffect(() => {
    setFailed(false);
    const mediaChanged = loadedMediaIdRef.current !== mediaId;
    loadedMediaIdRef.current = mediaId;
    if (!proxiedUrl || !inView) {
      revokeActiveBlob();
      setBlobUrl(null);
      return;
    }
    if (mediaChanged) {
      revokeActiveBlob();
      setBlobUrl(null);
    }
    const ctrl = new AbortController();
    let cancelled = false;

    const fetchOnce = async (): Promise<void> => {
      const resp = await fetch(proxiedUrl, {
        signal: ctrl.signal,
        // Supported on Chromium/Safari/FF 132+; older browsers ignore it
        // harmlessly. TypeScript DOM lib accepts it from TS 5.4+.
        priority: eagerRef.current ? "high" : "low",
      });
      if (!resp.ok) {
        if (!cancelled) {
          revokeActiveBlob();
          setBlobUrl(null);
          setFailed(true);
        }
        return;
      }
      const blob = await resp.blob();
      if (cancelled) return;
      const createdBlobUrl = URL.createObjectURL(blob);
      if (activeBlobRef.current && activeBlobRef.current !== createdBlobUrl) {
        URL.revokeObjectURL(activeBlobRef.current);
      }
      activeBlobRef.current = createdBlobUrl;
      setBlobUrl(createdBlobUrl);
    };

    const start = async () => {
      try {
        await fetchOnce();
      } catch (e) {
        // AbortError is the common case (chat switch, scroll-away).
        // It's not an error, don't paint the failed state.
        if (e instanceof DOMException && e.name === "AbortError") return;
        if (!cancelled) {
          revokeActiveBlob();
          setBlobUrl(null);
          setFailed(true);
        }
      }
    };

    void start();

    return () => {
      cancelled = true;
      ctrl.abort();
    };
    // Deliberately exclude eager from deps: flipping it true -> false when a
    // newer message arrives must not revoke an active blobUrl or refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxiedUrl, mediaId, inView]);

  if (failed) {
    return (
      <div
        ref={rootRef}
        className={cn(
          "w-full h-full bg-bg/30 rounded-md grid place-items-center text-[10px] opacity-70",
          SKELETON_MIN_H,
          className,
        )}
      >
        failed
      </div>
    );
  }
  return (
    <div
      ref={rootRef}
      className={cn(
        "w-full h-full",
        !blobUrl && "bg-bg/30 rounded-md",
        !blobUrl && SKELETON_MIN_H,
        !blobUrl && className,
      )}
    >
      {blobUrl ? (
        <img
          src={blobUrl}
          alt={alt}
          decoding="async"
          className={cn("w-full h-full object-cover", className)}
        />
      ) : null}
    </div>
  );
}

/**
 * Pick the media ids that should fetch eagerly when a chat opens. The
 * rule: most recent inbound message's first media, plus most recent
 * outbound message's first media. Walks newest → oldest, stops as soon
 * as it has one of each.
 *
 * If a chat has only inbound media, only that one is eager. If it has
 * none, the set is empty and every tile lazy-loads via the
 * IntersectionObserver path.
 */
export function pickEagerMediaIds(
  messages: { id: number | string; fromUser?: { id?: number | string };
              media?: { id?: number | string }[] }[],
  ownerUserId: number | string | null,
): Set<string> {
  const out = new Set<string>();
  let haveOut = false;
  let haveIn = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const firstMediaId = m.media?.[0]?.id;
    if (firstMediaId == null) continue;
    const isOutgoing = sameUserId(m.fromUser?.id, ownerUserId);
    if (isOutgoing && !haveOut) {
      out.add(String(firstMediaId));
      haveOut = true;
    } else if (!isOutgoing && !haveIn) {
      out.add(String(firstMediaId));
      haveIn = true;
    }
    if (haveOut && haveIn) break;
  }
  return out;
}
