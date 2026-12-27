import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

  emit(type: string) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(new Event(type));
    }
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

describe("eventBus stale timer", () => {
  const origES = globalThis.EventSource;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { EventSource: unknown }).EventSource = origES;
  });

  it("does not schedule a repeating setInterval while SSE pings arrive every 20s, and still degrades after 45s silence", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    const es = FakeEventSource.instances[0];
    expect(es).toBeDefined();

    // Backend sends a ping every 20s for 60s -> stays connected, 0 setIntervals used.
    es.emit("ping");
    expect(eventBus.isConnected()).toBe(true);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(20_000);
      es.emit("ping");
      expect(eventBus.isConnected()).toBe(true);
    }
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    // Stop sending pings for 45s -> one-shot stale timer fires and flips to false.
    vi.advanceTimersByTime(45_000);
    expect(eventBus.isConnected()).toBe(false);
    expect(states[states.length - 1]).toBe(false);

    off();
    setIntervalSpy.mockRestore();
  });

  it("re-arms stale timer when wall clock steps back so listeners still degrade to disconnected", async () => {
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    const es = FakeEventSource.instances[0];
    es.emit("ping");
    expect(eventBus.isConnected()).toBe(true);

    // Wall clock steps back 2s before the 45s timer fires.
    vi.setSystemTime(Date.now() - 2000);
    vi.advanceTimersByTime(60_000);
    expect(eventBus.isConnected()).toBe(false);
    expect(states[states.length - 1]).toBe(false);

    off();
  });

  it("re-evaluates connection state immediately when tab becomes visible", async () => {
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    const es = FakeEventSource.instances[0];
    es.emit("ping");
    expect(eventBus.isConnected()).toBe(true);

    // Simulate laptop sleep: wall clock jumps >45s without timers firing yet.
    vi.setSystemTime(Date.now() + 50_000);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states[states.length - 1]).toBe(false);

    off();
  });

  it("re-arms stale timer if visibilitychange flips connected back to true after clock step-back", async () => {
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    const es = FakeEventSource.instances[0];
    es.emit("ping");
    expect(eventBus.isConnected()).toBe(true);

    // 51s silence -> stale timer fires and clears itself, flipping connected to false.
    vi.advanceTimersByTime(51_000);
    expect(states[states.length - 1]).toBe(false);

    // Clock steps back 10s so (now - lastEventAt) is 41s (< 45s), then tab becomes visible.
    vi.setSystemTime(Date.now() - 10_000);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states[states.length - 1]).toBe(true);

    // Advance 60s with no new pings -> re-armed timer must flip back to false.
    vi.advanceTimersByTime(60_000);
    expect(eventBus.isConnected()).toBe(false);
    expect(states[states.length - 1]).toBe(false);

    off();
  });

  it("re-arms stale timer when a listener subscribes after a clock step-back", async () => {
    const { eventBus } = await import("./events");

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    FakeEventSource.instances[0].emit("ping");
    vi.advanceTimersByTime(51_000);
    expect(eventBus.isConnected()).toBe(false);

    vi.setSystemTime(Date.now() - 10_000);
    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));
    expect(states).toEqual([true]);

    vi.advanceTimersByTime(60_000);
    expect(states).toEqual([true, false]);

    off();
  });

  it("caps re-arm delay at 45s even after a -1h wall-clock step", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const { eventBus } = await import("./events");

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    const es = FakeEventSource.instances[0];
    es.emit("ping");

    // Step wall clock back 1 hour before the 45s timer fires.
    vi.setSystemTime(Date.now() - 3_600_000);
    setTimeoutSpy.mockClear();
    vi.advanceTimersByTime(45_000);

    const delays = setTimeoutSpy.mock.calls.map((c) => Number(c[1]));
    expect(delays.length).toBeGreaterThanOrEqual(1);
    expect(Math.max(...delays)).toBeLessThanOrEqual(45_000);
    setTimeoutSpy.mockRestore();
  });
});
