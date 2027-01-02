import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

import { buildThumbSrcSet, proxyImageThumb, thumbBucket, withThumbWidth } from "@/lib/mediaUrl";
import { giphyThumbUrl } from "@/lib/ofMedia";

describe("right-sized thumbnail helpers", () => {
  it("keeps decoded size <= 2x physical pixels and >= 1x across DPR 1, 2, and 3", () => {
    const surfaces = [36, 64, 155, 188, 220, 292, 320];
    for (const dpr of [1, 2, 3]) {
      for (const cssPx of surfaces) {
        const b = thumbBucket(cssPx, dpr);
        const phys = cssPx * dpr;
        expect(b / phys).toBeLessThanOrEqual(2.0);
        expect(b / phys).toBeGreaterThanOrEqual(1.0);
      }
    }
  });

  it("builds /admin/img/thumb URLs with snapped width and optional fit", () => {
    const u = proxyImageThumb("https://cdn2.onlyfans.com/a.jpg", "acc1", 64, 1);
    expect(u).toContain("/admin/img/thumb?");
    expect(u).toContain("account_id=acc1");
    expect(u).toContain("w=72");

    const u3 = proxyImageThumb("https://cdn2.onlyfans.com/a.jpg", "acc1", 64, { dpr: 3, fit: "cover" });
    expect(u3).toContain("w=192");
    expect(u3).toContain("fit=cover");
  });

  it("appends w param to vault-ai still URLs, rewrites /img URLs, and builds srcSet", () => {
    expect(withThumbWidth("/admin/vault-ai/thumb?account_id=a&media_id=1", 220, 1))
      .toBe("/admin/vault-ai/thumb?account_id=a&media_id=1&w=256");
    expect(withThumbWidth("/admin/vault-ai/thumb?account_id=a&media_id=1", 292, { dpr: 3, fit: "cover" }))
      .toBe("/admin/vault-ai/thumb?account_id=a&media_id=1&w=1024&fit=cover");
    expect(withThumbWidth("/img?u=https%3A%2F%2Fcdn.test%2Fa.jpg&account_id=a", 155, 1))
      .toContain("/admin/img/thumb?");

    const ss = buildThumbSrcSet("/admin/vault-ai/thumb?account_id=a&media_id=1", [256, 512, 1024], "cover");
    expect(ss).toContain("w=256&fit=cover 256w");
    expect(ss).toContain("w=512&fit=cover 512w");
    expect(ss).toContain("w=1024&fit=cover 1024w");
  });

  it("uses Giphy 200w only when cssPx * min(dpr, 3) <= 200, else full giphy.gif", () => {
    expect(giphyThumbUrl("abc123", 100, 1)).toBe("https://media.giphy.com/media/abc123/200w.gif");
    expect(giphyThumbUrl("abc123", 100, 2)).toBe("https://media.giphy.com/media/abc123/200w.gif");
    expect(giphyThumbUrl("abc123", 100, 3)).toBe("https://media.giphy.com/media/abc123/giphy.gif");
    expect(giphyThumbUrl("abc123", 155, 1)).toBe("https://media.giphy.com/media/abc123/200w.gif");
    expect(giphyThumbUrl("abc123", 155, 2)).toBe("https://media.giphy.com/media/abc123/giphy.gif");
    expect(giphyThumbUrl("abc123", 155, 3)).toBe("https://media.giphy.com/media/abc123/giphy.gif");
    expect(giphyThumbUrl("https://klipy.test/x.gif", 100, 1)).toBe("https://klipy.test/x.gif");
  });

  it("sw-images.js intercepts /admin/img/thumb and keys by stripped URL + account + w + fit", async () => {
    const swCode = readFileSync(resolve(process.cwd(), "public/sw-images.js"), "utf8");
    const listeners: Record<string, (ev: unknown) => void> = {};
    const store = new Map<string, { ok: boolean; status: number; headers: Map<string, string>; clone: () => unknown; arrayBuffer: () => Promise<ArrayBuffer> }>();
    const sandbox = {
      self: {
        location: { origin: "https://app.test" },
        addEventListener: (name: string, fn: (ev: unknown) => void) => {
          listeners[name] = fn;
        },
        skipWaiting: () => {},
        clients: { claim: () => Promise.resolve() },
      },
      URL,
      Request: class FakeReq {
        url: string;
        constructor(u: URL | string) {
          this.url = String(u);
        }
      },
      caches: {
        open: async () => ({
          match: async (req: { url: string }) => store.get(req.url),
          put: async (req: { url: string }, resp: never) => { store.set(req.url, resp); },
        }),
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Map<string, string>(),
        clone: () => ({ arrayBuffer: async () => new ArrayBuffer(4), status: 200, statusText: "OK", headers: new Map() }),
        arrayBuffer: async () => new ArrayBuffer(4),
      }),
      Headers,
      Response,
      buildKeyRequest: undefined as unknown as (u: URL) => { url: string },
    };
    vm.runInNewContext(swCode + "\nthis.buildKeyRequest = buildKeyRequest;", sandbox);

    const k1 = sandbox.buildKeyRequest(
      new URL("https://app.test/admin/img/thumb?u=https%3A%2F%2Fcdn2.onlyfans.com%2Fp.jpg%3FPolicy%3D1&account_id=a1&w=128"),
    ).url;
    const k1Rot = sandbox.buildKeyRequest(
      new URL("https://app.test/admin/img/thumb?u=https%3A%2F%2Fcdn2.onlyfans.com%2Fp.jpg%3FPolicy%3D2&account_id=a1&w=128"),
    ).url;
    const kOtherW = sandbox.buildKeyRequest(
      new URL("https://app.test/admin/img/thumb?u=https%3A%2F%2Fcdn2.onlyfans.com%2Fp.jpg%3FPolicy%3D1&account_id=a1&w=256"),
    ).url;
    const kOtherAcc = sandbox.buildKeyRequest(
      new URL("https://app.test/admin/img/thumb?u=https%3A%2F%2Fcdn2.onlyfans.com%2Fp.jpg%3FPolicy%3D1&account_id=a2&w=128"),
    ).url;

    expect(k1).toBe(k1Rot);
    expect(k1).not.toBe(kOtherW);
    expect(k1).not.toBe(kOtherAcc);

    let respondedPromise: Promise<unknown> | null = null;
    listeners.fetch({
      request: { method: "GET", url: "https://app.test/admin/img/thumb?u=https%3A%2F%2Fcdn2.onlyfans.com%2Fp.jpg&account_id=a1&w=128" },
      respondWith: (p: Promise<unknown>) => {
        respondedPromise = p;
      },
    });
    expect(respondedPromise).not.toBeNull();
    await respondedPromise;
  });
});
