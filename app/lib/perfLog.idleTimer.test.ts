import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("perfLog idle timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not run a repeating setInterval when idle, and flushes queued events via a one-shot timeout", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    const { perfLog } = await import("./perfLog");

    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Initial tab-open event flushes after 10s; then 60s of idle triggers 0 further fetches.
    vi.advanceTimersByTime(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Queueing a new event arms a one-shot flush 10s later.
    perfLog("op-1", "chat.messages", "requested", { count: 1 });
    vi.advanceTimersByTime(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
