import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

interface FakeCache {
  store: Map<string, { req: Request; resp: Response }>;
  putCalls: number;
  keysCalls: number;
  match: (req: Request) => Promise<Response | undefined>;
  put: (req: Request, resp: Response) => Promise<void>;
  keys: () => Promise<Request[]>;
  delete: (req: Request) => Promise<boolean>;
}

function loadSwHarness() {
  const cachesMap = new Map<string, FakeCache>();
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  let putWaiter: (() => void) | null = null;

  const makeCache = (): FakeCache => {
    const store = new Map<string, { req: Request; resp: Response }>();
    const cache: FakeCache = {
      store,
      putCalls: 0,
      keysCalls: 0,
      async match(req: Request) {
        const hit = store.get(req.url);
        return hit ? hit.resp.clone() : undefined;
      },
      async put(req: Request, resp: Response) {
        cache.putCalls++;
        store.delete(req.url);
        store.set(req.url, { req, resp: resp.clone() });
        const w = putWaiter;
        putWaiter = null;
        w?.();
      },
      async keys() {
        cache.keysCalls++;
        return Array.from(store.values(), (v) => v.req);
      },
      async delete(req: Request) {
        return store.delete(req.url);
      },
    };
    return cache;
  };

  const caches = {
    async open(name: string) {
      let c = cachesMap.get(name);
      if (!c) {
        c = makeCache();
        cachesMap.set(name, c);
      }
      return c;
    },
    async keys() {
      return Array.from(cachesMap.keys());
    },
    async delete(name: string) {
      return cachesMap.delete(name);
    },
  };

  const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
    status: 200,
    headers: { "content-type": "image/png" },
  }));

  const selfObj = {
    location: { origin: "http://127.0.0.1:3000" },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => {}) },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const src = readFileSync(resolve(process.cwd(), "public/sw-images.js"), "utf8");
  const ctx = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchMock,
    Request,
    Response,
    Headers,
    URL,
    Date,
    Promise,
    Number,
  });
  vm.runInContext(src, ctx);

  async function dispatchFetch(url: string, opts?: { waitForPut?: boolean }): Promise<Response> {
    let responsePromise: Promise<Response> | null = null;
    const putDone = opts?.waitForPut
      ? new Promise<void>((resolvePut) => { putWaiter = resolvePut; })
      : null;
    const req = new Request(url, { method: "GET" });
    for (const fn of listeners.get("fetch") ?? []) {
      fn({
        request: req,
        respondWith(p: Promise<Response>) {
          responsePromise = p;
        },
      });
    }
    if (!responsePromise) throw new Error(`SW did not intercept ${url}`);
    const resp = await responsePromise;
    if (putDone) {
      await putDone;
    } else {
      // Allow fire-and-forget putWithStamp / pruneCache microtasks to settle.
      await new Promise((r) => setTimeout(r, 0));
    }
    return resp;
  }

  return { cachesMap, fetchMock, dispatchFetch };
}

describe("sw-images.js entry cap and touch throttle", () => {
  it("caps Cache Storage at 3000 entries by evicting oldest keys and prunes only every 50th put", async () => {
    const { cachesMap, dispatchFetch } = loadSwHarness();
    // putsSincePrune starts at 49 so put #1, #51, ..., #3001, #3051 prune (62 calls).
    for (let i = 0; i < 3051; i++) {
      const inner = encodeURIComponent(`https://cdn.example/nh4/img_${i}.png?Policy=p1`);
      await dispatchFetch(`http://127.0.0.1:3000/img?u=${inner}&account_id=900001`, { waitForPut: true });
    }
    // Let the final pruneCache settle.
    await new Promise((r) => setTimeout(r, 10));

    const cache = cachesMap.get("chatterly-img-v3");
    expect(cache).toBeDefined();
    expect(cache!.store.size).toBeLessThanOrEqual(3000);
    // Pruning ran on first put + every 50th put thereafter (62 times), not on every put (3051).
    expect(cache!.keysCalls).toBe(62);
    // Newest asset kept, oldest asset evicted.
    expect(cache!.store.has("http://127.0.0.1:3000/img-cache-key/u/https://cdn.example/nh4/img_3050.png/900001")).toBe(true);
    expect(cache!.store.has("http://127.0.0.1:3000/img-cache-key/u/https://cdn.example/nh4/img_0.png/900001")).toBe(false);
  });

  it("prunes on the very first put after a service-worker restart when cache is already over cap", async () => {
    const restart = loadSwHarness();
    const preCache: FakeCache = {
      store: new Map(),
      putCalls: 0,
      keysCalls: 0,
      async match(req: Request) {
        const hit = preCache.store.get(req.url);
        return hit ? hit.resp.clone() : undefined;
      },
      async put(req: Request, resp: Response) {
        preCache.putCalls++;
        preCache.store.delete(req.url);
        preCache.store.set(req.url, { req, resp: resp.clone() });
      },
      async keys() {
        preCache.keysCalls++;
        return Array.from(preCache.store.values(), (v) => v.req);
      },
      async delete(req: Request) {
        return preCache.store.delete(req.url);
      },
    };
    const dummyResp = new Response(new Uint8Array([1]), { status: 200 });
    for (let i = 0; i < 3050; i++) {
      const k = `http://127.0.0.1:3000/img-cache-key/u/https://cdn.example/nh4/old_${i}.png/900001`;
      preCache.store.set(k, { req: new Request(k), resp: dummyResp });
    }
    restart.cachesMap.set("chatterly-img-v3", preCache);

    await restart.dispatchFetch(
      `http://127.0.0.1:3000/img?u=${encodeURIComponent("https://cdn.example/nh4/after_restart.png")}&account_id=900001`,
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(preCache.keysCalls).toBe(1);
    expect(preCache.store.size).toBe(3000);
    expect(preCache.store.has("http://127.0.0.1:3000/img-cache-key/u/https://cdn.example/nh4/old_0.png/900001")).toBe(false);
    expect(preCache.store.has("http://127.0.0.1:3000/img-cache-key/u/https://cdn.example/nh4/after_restart.png/900001")).toBe(true);
  });

  it("throttles touch-on-read cache rewrites for freshly cached images", async () => {
    const { cachesMap, dispatchFetch } = loadSwHarness();
    const inner = encodeURIComponent("https://cdn.example/nh4/hot_avatar.png?Policy=p1");
    const url = `http://127.0.0.1:3000/img?u=${inner}&account_id=900001`;

    await dispatchFetch(url);
    const cache = cachesMap.get("chatterly-img-v3")!;
    expect(cache.putCalls).toBe(1);

    // 10 hot cache hits within seconds must NOT rewrite the entry on every hit.
    for (let i = 0; i < 10; i++) {
      await dispatchFetch(url);
    }
    expect(cache.putCalls).toBe(1);
  });
});
