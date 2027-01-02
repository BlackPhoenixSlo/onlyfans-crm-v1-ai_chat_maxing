import { describe, expect, it, vi } from "vitest";

import { boundedMapSet, boundedSetAdd } from "./boundedMap";
import { markNextRefresh, takeNextRefresh } from "./refreshBypass";
import { perfLog } from "./perfLog";

describe("boundedMap and module Map/Set caps", () => {
  it("boundedMapSet and boundedSetAdd enforce LRU cap", () => {
    const m = new Map<string, number>();
    for (let i = 1; i <= 5; i++) boundedMapSet(m, `k${i}`, i, 3);
    expect(Array.from(m.keys())).toEqual(["k3", "k4", "k5"]);
    // Touching k3 refreshes its recency so k4 is evicted next.
    boundedMapSet(m, "k3", 30, 3);
    boundedMapSet(m, "k6", 6, 3);
    expect(Array.from(m.keys())).toEqual(["k5", "k3", "k6"]);

    const s = new Set<number>();
    for (let i = 1; i <= 5; i++) boundedSetAdd(s, i, 3);
    expect(Array.from(s)).toEqual([3, 4, 5]);
    boundedSetAdd(s, 3, 3);
    boundedSetAdd(s, 6, 3);
    expect(Array.from(s)).toEqual([5, 3, 6]);
  });

  it("caps refreshBypass pending set at 200 entries", () => {
    for (let i = 0; i < 250; i++) markNextRefresh(`nh4-cap-${i}`);
    // Oldest entries (0..49) evicted; newest (50..249) retained.
    expect(takeNextRefresh("nh4-cap-0")).toBe(false);
    expect(takeNextRefresh("nh4-cap-49")).toBe(false);
    expect(takeNextRefresh("nh4-cap-249")).toBe(true);
    // Clean up remaining marks.
    for (let i = 50; i < 249; i++) takeNextRefresh(`nh4-cap-${i}`);
  });

  it("caps perfLog op timing maps so evicted opIds do not retain stale first-seen deltas", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValue(1_000);
    perfLog("nh4-old-op", "test", "requested");

    for (let i = 0; i < 510; i++) {
      nowSpy.mockReturnValue(2_000 + i);
      perfLog(`nh4-fill-${i}`, "test", "requested");
    }

    nowSpy.mockReturnValue(10_000);
    infoSpy.mockClear();
    perfLog("nh4-old-op", "test", "delivered");

    // If firstSeenByOp evicted nh4-old-op, totalMs resets to 0 instead of 9000ms.
    const line = String(infoSpy.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("Σ0ms");

    nowSpy.mockRestore();
    infoSpy.mockRestore();
  });
});
