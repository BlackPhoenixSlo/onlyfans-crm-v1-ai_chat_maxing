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

  emit(type: string, data?: string, lastEventId?: string) {
    const ev = data !== undefined ? new MessageEvent(type, { data, lastEventId }) : new Event(type);
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  refuse() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.(new Event("error"));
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

  it("a stale stream is reopened, and the new stream degrades again after 45s of silence", async () => {
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    FakeEventSource.instances[0].emit("ping");
    expect(eventBus.isConnected()).toBe(true);

    vi.advanceTimersByTime(51_000);
    expect(states[states.length - 1]).toBe(false);
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);

    FakeEventSource.instances[1].emit("ping");
    expect(states[states.length - 1]).toBe(true);
    vi.advanceTimersByTime(45_000);
    expect(eventBus.isConnected()).toBe(false);
    expect(states[states.length - 1]).toBe(false);

    off();
  });

  it("after a visibility flip back to true on a clock step-back, the stream still degrades on silence and is reopened", async () => {
    const { eventBus } = await import("./events");

    const states: boolean[] = [];
    const off = eventBus.onStateChange((c) => states.push(c));

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    FakeEventSource.instances[0].emit("ping");
    expect(eventBus.isConnected()).toBe(true);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    vi.setSystemTime(Date.now() + 50_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states[states.length - 1]).toBe(false);

    vi.setSystemTime(Date.now() - 10_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states[states.length - 1]).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(eventBus.isConnected()).toBe(false);
    expect(states[states.length - 1]).toBe(false);
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);

    off();
  });

  it("re-arms stale timer when a listener subscribes after a clock step-back", async () => {
    const { eventBus } = await import("./events");

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(60);
    FakeEventSource.instances[0].emit("ping");
    vi.advanceTimersByTime(30_000);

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

describe("eventBus self-reopen", () => {
  const origES = globalThis.EventSource;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0); // backoff delay = base / 2
    FakeEventSource.instances = [];
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as unknown as { EventSource: unknown }).EventSource = origES;
  });

  it("reopens a refused (CLOSED) stream with exponential backoff, reset by the first ping", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    expect(FakeEventSource.instances.length).toBe(1);

    FakeEventSource.instances[0].refuse();
    vi.advanceTimersByTime(499);
    expect(FakeEventSource.instances.length).toBe(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.instances.length).toBe(2);

    FakeEventSource.instances[1].refuse();
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.instances.length).toBe(2);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.instances.length).toBe(3);

    FakeEventSource.instances[2].emit("ping");
    expect(eventBus.isConnected()).toBe(true);
    FakeEventSource.instances[2].refuse();
    vi.advanceTimersByTime(500);
    expect(FakeEventSource.instances.length).toBe(4);
  });

  it("reopens a stream that opens but never sends its first ping", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    vi.advanceTimersByTime(45_000 + 500);
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);
  });

  it("never reopens without a principal", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].refuse();
    eventBus.setScope("all", null);
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.instances.length).toBe(1);
  });

  it("signals resume after an unintended drop or slow boot, not after a scope switch", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const off = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping");
    expect(resumes).toBe(0);

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[1].emit("ping");
    expect(resumes).toBe(0);

    FakeEventSource.instances[1].refuse();
    vi.advanceTimersByTime(500);
    FakeEventSource.instances[2].emit("ping");
    expect(resumes).toBe(1);

    eventBus.setScope("model:a2", "u1");
    vi.advanceTimersByTime(50 + 4_000);
    FakeEventSource.instances[3].emit("ping");
    expect(resumes).toBe(2);

    off();
  });

  it("a refusal inside the scope-switch window does not tear down the new stream later", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const off = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping");

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(10);
    FakeEventSource.instances[0].refuse();
    vi.advanceTimersByTime(40);
    expect(FakeEventSource.instances.length).toBe(2);
    FakeEventSource.instances[1].emit("ping");

    vi.advanceTimersByTime(5_000);
    FakeEventSource.instances[1].emit("ping");
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[1].readyState).toBe(FakeEventSource.OPEN);
    expect(eventBus.isConnected()).toBe(true);
    expect(resumes).toBeLessThanOrEqual(1);

    off();
  });

  it("an outage still open at a scope switch signals resume once on the new stream", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const off = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping");
    FakeEventSource.instances[0].refuse();
    for (const [i, delay] of [500, 1_000, 2_000, 4_000].entries()) {
      vi.advanceTimersByTime(delay);
      FakeEventSource.instances[i + 1].refuse();
    }

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    expect(resumes).toBe(0);
    FakeEventSource.instances.at(-1)!.emit("ping");
    FakeEventSource.instances.at(-1)!.emit("ping");
    expect(resumes).toBe(1);

    off();
  });

  it("a CONNECTING error on a new stream before its first ping still signals resume once", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const off = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping");

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[1];
    // Browser-level retry: the socket errors but stays CONNECTING (no reopen by us).
    es.readyState = FakeEventSource.CONNECTING;
    es.onerror?.(new Event("error"));
    vi.advanceTimersByTime(1_000);
    es.readyState = FakeEventSource.OPEN;
    es.emit("ping");
    es.emit("ping");
    expect(FakeEventSource.instances.length).toBe(2);
    expect(resumes).toBe(1);

    off();
  });

  it("a scope switch resets reopen backoff", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    for (const [i, delay] of [500, 1_000, 2_000, 4_000].entries()) {
      FakeEventSource.instances[i].refuse();
      vi.advanceTimersByTime(delay);
    }
    expect(FakeEventSource.instances.length).toBe(5);

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    expect(FakeEventSource.instances.length).toBe(6);
    FakeEventSource.instances[5].refuse();
    vi.advanceTimersByTime(500);
    expect(FakeEventSource.instances.length).toBe(7);
  });

  it("clean Last-Event-ID resume (resumed: true) skips onResumeAfterDrop and passes last_event_id on reopen", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const off = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping", JSON.stringify({ ts: 1, seq: "ep1:42", resumed: false }));
    vi.advanceTimersByTime(10_000); // past BOOT_GRACE_MS

    // Server refuses -> explicit reopen carries last_event_id=ep1:42
    FakeEventSource.instances[0].refuse();
    vi.advanceTimersByTime(500);
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[1].url).toContain("last_event_id=ep1%3A42");

    // Server signals clean replay -> no full refetch storm
    FakeEventSource.instances[1].emit("ping", JSON.stringify({ ts: 2, seq: "ep1:45", resumed: true, replayed: 3 }));
    expect(eventBus.isConnected()).toBe(true);
    expect(resumes).toBe(0);

    // Next drop where server cannot replay (resumed: false) -> fallback catch-up fires
    FakeEventSource.instances[1].refuse();
    vi.advanceTimersByTime(500);
    FakeEventSource.instances[2].emit("ping", JSON.stringify({ ts: 3, seq: "ep2:1", resumed: false, replayed: 0 }));
    expect(resumes).toBe(1);

    off();
  });

  it("advances the resume cursor when an event is dispatched, not when it is received", async () => {
    const { eventBus } = await import("./events");
    const cursor = () => (eventBus as unknown as { lastEventId: string | null }).lastEventId;
    const seen: Array<string | null> = [];
    const off = eventBus.on("api2_chat_message", () => { seen.push(cursor()); });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    const es = FakeEventSource.instances[0];
    es.emit("ping", JSON.stringify({ ts: 1, seq: "ep1:1", resumed: false }));
    es.emit("api2_chat_message", "{}", "ep1:2");
    es.emit("api2_chat_message", "{}", "ep1:3");
    expect(cursor()).toBe("ep1:1");

    vi.advanceTimersByTime(150);
    expect(seen).toEqual(["ep1:2", "ep1:3"]);

    off();
  });

  it("a new scope refused before its first ping does not resume with the old scope's cursor", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping", JSON.stringify({ ts: 1, seq: "ep1:42", resumed: false }));

    eventBus.setScope("model:a1", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[1].refuse();
    vi.advanceTimersByTime(500);
    expect(FakeEventSource.instances.length).toBe(3);
    expect(FakeEventSource.instances[2].url).toContain("scope=model%3Aa1");
    expect(FakeEventSource.instances[2].url).not.toContain("last_event_id");
  });

  it("serverNow() corrects a fast PC clock using ping.ts", async () => {
    const { eventBus } = await import("./events");
    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);

    // PC clock is 5 minutes ahead of server time
    const serverSec = Math.floor((Date.now() - 5 * 60_000) / 1000);
    FakeEventSource.instances[0].emit("ping", JSON.stringify({ ts: serverSec, seq: "ep1:1", resumed: false }));
    expect(Math.abs(eventBus.serverNow() - serverSec * 1000)).toBeLessThan(1_000);
  });

  it("principal change in setScope does not count as an outage or fire onResumeAfterDrop", async () => {
    const { eventBus } = await import("./events");
    let resumes = 0;
    const offResume = eventBus.onResumeAfterDrop(() => { resumes++; });

    eventBus.setScope("all", "u1");
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[0].emit("ping", JSON.stringify({ ts: 1, seq: "ep1:1", resumed: false }));
    expect(eventBus.isConnected()).toBe(true);

    // Switch principal: immediately closes old socket and calls notifyStateChange(true),
    // so an onStateChange subscriber attaching during the 50ms window must NOT mark an outage.
    eventBus.setScope("all", "u2");
    const offState = eventBus.onStateChange(() => {});
    vi.advanceTimersByTime(50);
    FakeEventSource.instances[1].emit("ping", JSON.stringify({ ts: 2, seq: "ep1:2", resumed: false }));
    expect(eventBus.isConnected()).toBe(true);
    expect(resumes).toBe(0);

    offState();
    offResume();
  });
});
