// @vitest-environment node
import { describe, expect, it } from "vitest";

import { aiStatusPollMs, type AiStatus } from "./useAiStatus";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
const status = (until: string | null, freeAt: string | null) =>
  ({ until, next_action: null, cadence: { enabled: true, daily: { free_at: freeAt } } }) as unknown as AiStatus;

describe("aiStatusPollMs", () => {
  it("polls 15s only when a daily hold or pause lifts within a minute", () => {
    expect(aiStatusPollMs(status(null, at(30_000)), true, NOW)).toBe(15_000);
    expect(aiStatusPollMs(status(at(45_000), null), true, NOW)).toBe(15_000);
    expect(aiStatusPollMs(status(null, at(2 * 3_600_000)), true, NOW)).toBe(60_000);
    expect(aiStatusPollMs(status(null, at(-3_600_000)), true, NOW)).toBe(60_000);
    expect(aiStatusPollMs(status(null, null), false, NOW)).toBe(15_000);
  });
});
