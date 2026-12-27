import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { relayGet } = vi.hoisted(() => ({ relayGet: vi.fn() }));
vi.mock("@/lib/relay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay")>()),
  relay: { get: relayGet },
}));

import { markNextRefresh, takeNextRefresh } from "@/lib/refreshBypass";
import { useOFUser } from "@/hooks/useOFUser";
import { useFanChatMedia } from "@/hooks/useFanChatMedia";
import { useLastPurchases } from "@/hooks/useLastPurchases";
import { useScheduledMessages } from "@/hooks/useScheduledMessages";

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, wrapper };
}

const HOOK_CASES: Array<{
  name: string;
  key: string;
  run: () => unknown;
  runOther: () => unknown;
}> = [
  {
    name: "useOFUser",
    key: "of-user:a:7",
    run: () => useOFUser("a", 7),
    runOther: () => useOFUser("a", 8),
  },
  {
    name: "useFanChatMedia",
    key: "fan-chat-media:a:7:true",
    run: () => useFanChatMedia("a", 7, { purchased: true }),
    runOther: () => useFanChatMedia("a", 8, { purchased: true }),
  },
  {
    name: "useLastPurchases",
    key: "last-purchases:a",
    run: () => useLastPurchases(["a"]),
    runOther: () => useLastPurchases(["b"]),
  },
  {
    name: "useScheduledMessages",
    key: "scheduled:a",
    run: () => useScheduledMessages(["a"]),
    runOther: () => useScheduledMessages(["b"]),
  },
];

const OK_BODY = { list: [], hasMore: false, id: 7 };

describe.each(HOOK_CASES)("refresh bypass retry guard: $name", ({ key, run, runOther }) => {
  beforeEach(() => {
    relayGet.mockReset();
    takeNextRefresh(key);
  });
  afterEach(() => {
    cleanup();
    takeNextRefresh(key);
  });

  it("re-marks on failure so retry: 1 still passes { refresh: true }, then clears mark", async () => {
    relayGet
      .mockRejectedValueOnce(new Error("transient 502"))
      .mockResolvedValue(OK_BODY);

    markNextRefresh(key);
    const { qc, wrapper } = makeWrapper();
    renderHook(run, { wrapper });

    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(2));
    expect(relayGet.mock.calls.map((c) => c[3]?.refresh === true)).toEqual([true, true]);
    expect(takeNextRefresh(key)).toBe(false);

    // Other fan/account stays unmarked
    relayGet.mockClear();
    renderHook(runOther, { wrapper: makeWrapper().wrapper });
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(1));
    expect(relayGet.mock.calls[0][3]?.refresh).not.toBe(true);
    qc.clear();
  });
});
