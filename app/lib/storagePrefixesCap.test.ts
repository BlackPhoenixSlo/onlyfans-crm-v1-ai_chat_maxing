import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { recordSchedule } from "./scheduleHistory";
import {
  GROUP_HEARTBEAT_TTL_MS,
  GROUP_TAB_KEY_PREFIX,
  readAllLiveGroupTabs,
  writeGroupTabRegistry,
} from "./groupChannel";
import { useOwnerUserId } from "@/hooks/useOwnerUserId";

function countKeys(prefix: string): number {
  let n = 0;
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (k && k.startsWith(prefix)) n++;
  }
  return n;
}

describe("dynamic localStorage prefix caps", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("caps chatterly:schedule:history:* scopes at 32", () => {
    for (let i = 0; i < 50; i++) {
      recordSchedule(`scope-${i}`, "2026-12-28T12:00");
    }
    expect(countKeys("chatterly:schedule:history:")).toBeLessThanOrEqual(32);
    expect(window.localStorage.getItem("chatterly:schedule:history:scope-49")).not.toBeNull();
    expect(window.localStorage.getItem("chatterly:schedule:history:scope-0")).toBeNull();
  });

  it("prunes stale chatterly:group-tab:* keys and caps live keys at 16", () => {
    const now = Date.now();
    const deadHb = now - GROUP_HEARTBEAT_TTL_MS * 10;
    for (let i = 0; i < 20; i++) {
      window.localStorage.setItem(
        `${GROUP_TAB_KEY_PREFIX}dead-${i}`,
        JSON.stringify({ tabId: `dead-${i}`, createdAt: deadHb, heartbeat: deadHb, slots: [] }),
      );
    }
    window.localStorage.setItem(`${GROUP_TAB_KEY_PREFIX}corrupt`, "{not-json");

    expect(readAllLiveGroupTabs()).toEqual([]);
    expect(countKeys(GROUP_TAB_KEY_PREFIX)).toBe(0);

    for (let i = 0; i < 24; i++) {
      writeGroupTabRegistry(`live-${i}`, now + i, []);
    }
    expect(countKeys(GROUP_TAB_KEY_PREFIX)).toBeLessThanOrEqual(16);
    expect(window.localStorage.getItem(`${GROUP_TAB_KEY_PREFIX}live-23`)).not.toBeNull();
  });

  it("caps of-owner:* keys written by useOwnerUserId at 64", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    for (let i = 0; i < 80; i++) {
      const aid = `alias-${i}`;
      qc.setQueryData(["of-me", aid], { id: 10_000 + i });
      const { unmount } = renderHook(() => useOwnerUserId(aid), { wrapper });
      unmount();
    }
    expect(countKeys("of-owner:")).toBeLessThanOrEqual(64);
    expect(window.localStorage.getItem("of-owner:alias-79")).toBe("10079");
    expect(window.localStorage.getItem("of-owner:alias-0")).toBeNull();
  });
});
