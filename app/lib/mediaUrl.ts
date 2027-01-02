/**
 * mediaUrl.ts — building the relay's image + scrub-frame URLs.
 *
 * Split out of relay.ts: these are URL builders for the browser's <img> tags,
 * not part of the typed fetch client. They share only `resolveShareToken`
 * with it, so keeping them here lets relay.ts be about transport and wire
 * shapes while this file owns "how do we point at a proxied asset".
 */

import { resolveShareToken } from "@/lib/shareToken";
import { isValidFanId, type FanId } from "@/lib/fanId";

type PreviewTile = { id: FanId; _claim?: unknown };

export function canBeFreePreview(m: PreviewTile): boolean {
  return !m._claim && isValidFanId(m.id);
}

/** The `previews` a paid send carries: the first `count` TILES on screen, minus those
 *  with no vault id yet. Counted before the filter, or a dropped tile would shift the
 *  window and send a locked one free. */
export function freePreviewIds(tiles: PreviewTile[], count: number): FanId[] {
  return tiles.slice(0, Math.max(0, count)).filter(canBeFreePreview).map((m) => m.id);
}

/**
 * Wrap an OF CDN URL so it loads through the relay's `/img` proxy. We have
 * to do this because OF signs CDN URLs with `AWS:SourceIp=<egress IP>/32` —
 * the browser's IP doesn't match the account's proxy egress, so the image
 * 403s. `/img` tunnels the fetch via the right account's HTTP client.
 *
 * Returns the original URL if either `url` or `accountId` is missing.
 */
export function proxyImage(url: string | null | undefined, accountId: string | null | undefined): string {
  if (!url) return "";
  // Browser-local URLs (blob:/data:) aren't fetchable through the relay
  // — they're already in the browser, just pass them through.
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  if (!accountId) return url;
  const tok = resolveShareToken();
  const params = new URLSearchParams();
  params.set("u", url);
  params.set("account_id", accountId);
  if (tok) params.set("t", tok);
  return `/img?${params.toString()}`;
}

export const THUMB_BUCKETS = [72, 128, 192, 256, 320, 384, 512, 640, 768, 1024, 1536] as const;

export type ThumbFit = "contain" | "cover";

export function thumbBucket(cssPx: number, dpr?: number): number {
  const rawDpr =
    dpr ?? (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
  const scale = Math.min(Math.max(rawDpr, 1), 3);
  const need = Math.ceil(Math.max(cssPx, 1) * scale);
  for (const b of THUMB_BUCKETS) {
    if (need <= b) return b;
  }
  return THUMB_BUCKETS[THUMB_BUCKETS.length - 1];
}

export function proxyImageThumb(
  url: string | null | undefined,
  accountId: string | null | undefined,
  cssPx: number,
  dprOrOpts?: number | { dpr?: number; fit?: ThumbFit },
): string {
  return withThumbWidth(proxyImage(url, accountId), cssPx, dprOrOpts);
}

export function withThumbWidth(
  url: string | null | undefined,
  cssPx: number,
  dprOrOpts?: number | { dpr?: number; fit?: ThumbFit },
): string {
  if (!url) return "";
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  const dpr = typeof dprOrOpts === "number" ? dprOrOpts : dprOrOpts?.dpr;
  const fit = typeof dprOrOpts === "object" ? dprOrOpts?.fit : undefined;
  const w = String(thumbBucket(cssPx, dpr));
  if (url.startsWith("/admin/vault-ai/thumb") || url.startsWith("/admin/vault-ai/image")) {
    const qIdx = url.indexOf("?");
    const params = new URLSearchParams(qIdx < 0 ? "" : url.slice(qIdx + 1));
    params.set("w", w);
    if (fit === "cover") params.set("fit", "cover");
    return `${qIdx < 0 ? url : url.slice(0, qIdx)}?${params.toString()}`;
  }
  if (url.startsWith("/img?")) {
    const params = new URLSearchParams(url.slice(5));
    params.set("w", w);
    if (fit === "cover") params.set("fit", "cover");
    return `/admin/img/thumb?${params.toString()}`;
  }
  return url;
}

export function buildThumbSrcSet(
  url: string | null | undefined,
  widths: readonly number[],
  fit: ThumbFit = "cover",
): string | undefined {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return undefined;
  const parts = widths.map((w) => `${withThumbWidth(url, w, { dpr: 1, fit })} ${thumbBucket(w, 1)}w`);
  return parts.join(", ");
}

/**
 * Build a URL for the i-th scrub frame (0..11) of a video. The relay
 * lazily extracts a 12-frame storyboard for each video on first hit;
 * subsequent fetches serve cached JPGs straight from disk. Returns ""
 * if we don't have everything we need to build the URL.
 *
 * Passing `duration` (seconds, from VaultMedia.duration which OF already
 * tells us in the vault listing) lets the relay skip its own ffprobe
 * step and start the extraction immediately.
 */
export function proxyScrubFrame(
  url: string | null | undefined,
  accountId: string | null | undefined,
  frameIdx: number,
  duration?: number | null,
  /** Per-hover session id. The cancel POST that fires on hover-end
   *  carries the SAME id so the server can scope the abort to this
   *  exact hover session — a delayed cancel from a previous hover of
   *  the same video can't abort a freshly-started build. */
  sessionId?: string | null,
): string {
  if (!url || !accountId) return "";
  if (url.startsWith("blob:") || url.startsWith("data:")) return "";
  const tok = resolveShareToken();
  const params = new URLSearchParams();
  params.set("u", url);
  params.set("account_id", accountId);
  params.set("i", String(frameIdx));
  if (typeof duration === "number" && duration > 0) {
    params.set("dur", String(duration));
  }
  if (sessionId) params.set("sid", sessionId);
  if (tok) params.set("t", tok);
  return `/img/scrub?${params.toString()}`;
}
