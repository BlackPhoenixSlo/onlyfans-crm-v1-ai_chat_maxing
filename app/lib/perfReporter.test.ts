import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeObserverInstance {
  cb: (list: { getEntries: () => unknown[] }) => void;
  observedType: string | null;
  disconnected: boolean;
}

describe("perfReporter", () => {
  const observers: FakeObserverInstance[] = [];
  let origPO: typeof PerformanceObserver | undefined;
  let origMemory: unknown;
  let origLocks: unknown;
  let lockRequestMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    observers.length = 0;
    vi.resetModules();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/chat/73001/99887766?t=SHARE-SECRET&q=alice");

    origPO = globalThis.PerformanceObserver;
    class FakePerformanceObserver {
      static supportedEntryTypes = ["long-animation-frame", "longtask"];
      private inst: FakeObserverInstance;
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.inst = { cb, observedType: null, disconnected: false };
        observers.push(this.inst);
      }
      observe(opts: { type?: string }) {
        this.inst.observedType = opts.type ?? null;
      }
      disconnect() {
        this.inst.disconnected = true;
      }
    }
    globalThis.PerformanceObserver = FakePerformanceObserver as unknown as typeof PerformanceObserver;

    origMemory = (performance as Performance & { memory?: unknown }).memory;
    Object.defineProperty(performance, "memory", {
      configurable: true,
      value: {
        usedJSHeapSize: 128 * 1024 * 1024,
        totalJSHeapSize: 192 * 1024 * 1024,
        jsHeapSizeLimit: 4096 * 1024 * 1024,
      },
    });

    origLocks = (navigator as Navigator & { locks?: unknown }).locks;
    lockRequestMock = vi.fn((_name: string, cb: () => Promise<void>) => cb());
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: lockRequestMock,
        query: vi.fn(async () => ({
          held: [
            { name: "chatterly:open-tab:a" },
            { name: "chatterly:open-tab:b" },
            { name: "chatterly:open-tab:c" },
          ],
        })),
      },
    });
  });

  afterEach(() => {
    globalThis.PerformanceObserver = origPO as typeof PerformanceObserver;
    Object.defineProperty(performance, "memory", { configurable: true, value: origMemory });
    Object.defineProperty(navigator, "locks", { configurable: true, value: origLocks });
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it("reports long frames >100ms with sanitized script name, session age, open windows, RAM, and zero fan/creator data", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    window.sessionStorage.setItem("chatterly:perf-tab-opened-at", String(Date.now() - 45_000));

    const { perfSnapshot } = await import("./perfLog");
    const { installPerfReporter } = await import("./perfReporter");

    const teardown = installPerfReporter();
    await Promise.resolve();
    await Promise.resolve();

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(observers).toHaveLength(1);
    expect(observers[0].observedType).toBe("long-animation-frame");

    observers[0].cb({
      getEntries: () => [
        { duration: 95, blockingDuration: 45, scripts: [{ sourceURL: "https://x/_next/static/chunks/fast.js", duration: 90 }] },
        {
          duration: 184.4,
          blockingDuration: 134.2,
          scripts: [
            { sourceURL: "https://x/_next/static/chunks/small.js", duration: 12 },
            {
              sourceURL: "https://fastt.lol/_next/static/chunks/chat-73001.js?t=SECRET&fanId=99887766",
              sourceFunctionName: "reconcileRows",
              invoker: "https://fastt.lol/chat/73001/99887766?t=SECRET",
              invokerType: "event-listener",
              duration: 170,
            },
          ],
        },
      ],
    });

    const frames = perfSnapshot().filter((e) => e.kind === "rum.long_frame");
    expect(frames).toHaveLength(1);
    const meta = frames[0].meta ?? {};
    expect(meta.durationMs).toBe(184);
    expect(meta.blockingMs).toBe(134);
    expect(meta.script).toBe("/_next/static/chunks/chat-:id.js");
    expect(meta.fn).toBe("reconcileRows");
    expect(meta.invoker).toBe("/chat/:account/:fan");
    expect(meta.route).toBe("/chat/:account/:fan");
    expect(meta.openWindows).toBe(3);
    expect(meta.heapUsedMb).toBe(128);
    expect(Number(meta.sessionAgeS)).toBeGreaterThanOrEqual(44);

    const raw = JSON.stringify(frames[0]);
    for (const forbidden of ["73001", "99887766", "SHARE-SECRET", "SECRET", "alice", "fastt.lol"]) {
      expect(raw).not.toContain(forbidden);
    }

    teardown();
    expect(observers[0].disconnected).toBe(true);
  });

  it("strips DOM ids and attribute URLs from element invokers without patching history", async () => {
    const origPush = window.history.pushState;
    const origReplace = window.history.replaceState;
    const { installPerfReporter, sanitizeInvoker } = await import("./perfReporter");

    const teardown = installPerfReporter();
    expect(window.history.pushState).toBe(origPush);
    expect(window.history.replaceState).toBe(origReplace);

    expect(sanitizeInvoker("BUTTON#fan-whale_bob.onclick")).toBe("BUTTON.onclick");
    expect(sanitizeInvoker("IMG[src=https://onlyfans.com/whale_bob/avatar.jpg?x=1].onload")).toBe("IMG.onload");
    expect(sanitizeInvoker("DIV.card#fan-73001[data-u=whale_bob].onpointerdown")).toBe("DIV.onpointerdown");
    expect(sanitizeInvoker("IMG[src=https://onlyfans.com/whale_bob/avatar.jpg]")).toBe("IMG");
    expect(sanitizeInvoker("MessagePort.onmessage")).toBe("MessagePort.onmessage");
    expect(sanitizeInvoker("FrameRequestCallback")).toBe("FrameRequestCallback");

    teardown();
  });

  it("releases the tab lock on pagehide and re-acquires it on persisted pageshow (bfcache restore)", async () => {
    const { installPerfReporter } = await import("./perfReporter");
    const teardown = installPerfReporter();

    expect(lockRequestMock).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("pagehide"));
    const nonPersisted = new Event("pageshow");
    Object.defineProperty(nonPersisted, "persisted", { value: false });
    window.dispatchEvent(nonPersisted);
    expect(lockRequestMock).toHaveBeenCalledTimes(1);

    const persisted = new Event("pageshow");
    Object.defineProperty(persisted, "persisted", { value: true });
    window.dispatchEvent(persisted);
    expect(lockRequestMock).toHaveBeenCalledTimes(2);

    teardown();
  });

  it("falls back to longtask when long-animation-frame is unavailable and caps burst volume", async () => {
    (globalThis.PerformanceObserver as unknown as { supportedEntryTypes: string[] }).supportedEntryTypes = ["longtask"];
    const { perfSnapshot } = await import("./perfLog");
    const { installPerfReporter } = await import("./perfReporter");
    const teardown = installPerfReporter();

    expect(observers).toHaveLength(1);
    expect(observers[0].observedType).toBe("longtask");

    const burst = Array.from({ length: 40 }, () => ({
      duration: 150,
      attribution: [{ containerSrc: "https://fastt.lol/_next/static/chunks/inbox.js?x=1" }],
    }));
    observers[0].cb({ getEntries: () => burst });

    const frames = perfSnapshot().filter((e) => e.kind === "rum.long_frame");
    expect(frames).toHaveLength(30);
    expect(frames[0].meta?.entryType).toBe("longtask");
    expect(frames[0].meta?.script).toBe("/_next/static/chunks/inbox.js");

    teardown();
  });

  it("wires into perfBoot() and reports slow cold loads (>500ms)", async () => {
    vi.spyOn(performance, "getEntriesByType").mockImplementation((type: string) => {
      if (type === "navigation") {
        return [{ loadEventEnd: 820, domContentLoadedEventEnd: 410 }] as unknown as PerformanceEntryList;
      }
      return [];
    });

    const { perfBoot, perfSnapshot } = await import("./perfLog");
    perfBoot();
    await Promise.resolve();
    await Promise.resolve();

    expect(observers).toHaveLength(1);
    const cold = perfSnapshot().filter((e) => e.kind === "rum.slow_route" && e.meta?.navType === "load");
    expect(cold).toHaveLength(1);
    expect(cold[0].meta).toMatchObject({
      route: "/chat/:account/:fan",
      durationMs: 820,
      dclMs: 410,
      openWindows: 3,
      heapUsedMb: 128,
    });
    const { installPerfReporter } = await import("./perfReporter");
    installPerfReporter()();
  });
});
