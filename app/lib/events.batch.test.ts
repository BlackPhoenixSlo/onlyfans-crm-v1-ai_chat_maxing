import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyManager } from "@tanstack/react-query";

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<(ev: Event) => void>>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  emit(type: string, data: unknown) {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    const ev = new MessageEvent(type, { data: raw });
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

describe("EventBus frame batching", () => {
  const origES = globalThis.EventSource;
  const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");

  function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    setVisibility("visible");
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { EventSource: unknown }).EventSource = origES;
    if (origVis) Object.defineProperty(document, "visibilityState", origVis);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
    vi.restoreAllMocks();
  });

  it("batches 20 same-frame events into 1 notifyManager.batch flush and preserves cross-type order", async () => {
    const { eventBus } = await import("./events");
    const { isInEventBatch, onEventBatchEnd } = await import("./eventBatch");

    const batchSpy = vi.spyOn(notifyManager, "batch");
    const seen: string[] = [];
    let batchEnds = 0;

    const offA = eventBus.on("api2_chat_message", (e) => {
      expect(isInEventBatch()).toBe(true);
      seen.push(`msg:${e.seq}`);
    });
    const offB = eventBus.on("toasts", (e) => {
      expect(isInEventBatch()).toBe(true);
      seen.push(`toast:${e.seq}`);
    });
    const offC = eventBus.on("transaction_recorded", (e) => {
      expect(isInEventBatch()).toBe(true);
      seen.push(`tx:${e.seq}`);
    });
    const offEnd = onEventBatchEnd(() => { batchEnds++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[0];

    const expected: string[] = [];
    for (let i = 0; i < 20; i++) {
      const kind = i % 3 === 0 ? "api2_chat_message" : i % 3 === 1 ? "toasts" : "transaction_recorded";
      const tag = i % 3 === 0 ? "msg" : i % 3 === 1 ? "toast" : "tx";
      expected.push(`${tag}:${i}`);
      es.emit(kind, { seq: i });
    }

    expect(seen.length).toBe(0);

    vi.advanceTimersByTime(20);
    expect(seen).toEqual(expected);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchEnds).toBe(1);
    expect(isInEventBatch()).toBe(false);

    offA(); offB(); offC(); offEnd();
  });

  it("MUST #1: flushes via 100ms fallback timer when page reports visible but rAF never fires", async () => {
    const { eventBus } = await import("./events");
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 123);

    const seen: number[] = [];
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[0];

    es.emit("api2_chat_message", { seq: 1 });
    es.emit("api2_chat_message", { seq: 2 });
    vi.advanceTimersByTime(50);
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(60);
    expect(seen).toEqual([1, 2]);
    off();
  });

  it("MUST #2: flushes buffered events immediately on visibilitychange -> hidden", async () => {
    const { eventBus } = await import("./events");
    const seen: number[] = [];
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("api2_chat_message", { seq: 7 });
    expect(seen).toEqual([]);

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(seen).toEqual([7]);
    off();
  });

  it("flushes in a hidden/background tab via timer without stalling on rAF", async () => {
    const { eventBus } = await import("./events");
    setVisibility("hidden");
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame");

    const seen: number[] = [];
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[0];

    es.emit("api2_chat_message", { seq: 1 });
    es.emit("api2_chat_message", { seq: 2 });
    expect(rafSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(seen).toEqual([1, 2]);
    off();
  });

  it("MUST #3: same-principal scope switch flushes buffered events; principal change drops them and closes socket", async () => {
    const { eventBus } = await import("./events");
    const seen: string[] = [];
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(String(e.__account_id)); });

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    const es1 = FakeEventSource.instances[0];

    // Same-principal scope switch: model:a1 -> all must flush buffered a1 event (0 lost)
    es1.emit("api2_chat_message", { __account_id: "a1" });
    eventBus.setScope("all", "u1");
    expect(seen).toEqual(["a1"]);

    vi.advanceTimersByTime(50);
    const es2 = FakeEventSource.instances[1];

    // Principal change (sign-out): buffered event must be dropped and socket closed immediately
    es2.emit("api2_chat_message", { __account_id: "a2" });
    eventBus.setScope("all", null);
    expect(es2.readyState).toBe(FakeEventSource.CLOSED);
    vi.advanceTimersByTime(150);
    expect(seen).toEqual(["a1"]);
    off();
  });

  it("flushes buffered frames synchronously on pagehide", async () => {
    const { eventBus } = await import("./events");
    const { onEventBatchEnd } = await import("./eventBatch");

    const seen: number[] = [];
    let endCalled = 0;
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });
    const offEnd = onEventBatchEnd(() => { endCalled++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("api2_chat_message", { seq: 42 });
    expect(seen).toEqual([]);

    window.dispatchEvent(new Event("pagehide"));
    expect(seen).toEqual([42]);
    expect(endCalled).toBe(1);

    off(); offEnd();
  });

  it("one throwing handler or batch-end hook does not drop the rest of the batch", async () => {
    const { eventBus } = await import("./events");
    const { isInEventBatch, onEventBatchEnd } = await import("./eventBatch");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const seen: number[] = [];
    let secondEnd = 0;
    const offBad = eventBus.on("api2_chat_message", () => { throw new Error("boom"); });
    const offGood = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });
    const offEndBad = onEventBatchEnd(() => { throw new Error("end boom"); });
    const offEndGood = onEventBatchEnd(() => { secondEnd++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[0];
    es.emit("api2_chat_message", { seq: 1 });
    es.emit("api2_chat_message", { seq: 2 });

    vi.advanceTimersByTime(20);
    expect(seen).toEqual([1, 2]);
    expect(secondEnd).toBe(1);
    expect(isInEventBatch()).toBe(false);
    expect(errSpy).toHaveBeenCalled();

    offBad(); offGood(); offEndBad(); offEndGood();
  });

  it("an onEventBatchWrap wrapper that throws before next() does not lose the batch", async () => {
    const { eventBus } = await import("./events");
    const { onEventBatchWrap } = await import("./eventBatch");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const seen: number[] = [];
    const off = eventBus.on("api2_chat_message", (e) => { seen.push(Number(e.seq)); });
    const offWrap = onEventBatchWrap(() => { throw new Error("wrapper boom before next"); });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("api2_chat_message", { seq: 7 });
    vi.advanceTimersByTime(20);

    expect(seen).toEqual([7]);
    expect(errSpy).toHaveBeenCalled();

    off(); offWrap();
  });
});
