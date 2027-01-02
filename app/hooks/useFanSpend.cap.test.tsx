import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn() },
}));

import { relay, type OFChatItem } from "@/lib/relay";
import { wipeIdentityStorage } from "@/contexts/UserContext";
import { useFanSpend } from "./useFanSpend";

const relayGet = relay.get as unknown as Mock;

function makeRow(accountId: string, fanId: number): OFChatItem {
  return {
    __accountId: accountId,
    withUser: { id: fanId, name: `Fan ${fanId}` },
  } as OFChatItem;
}

describe("useFanSpend stable per-account cache guard", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayGet.mockImplementation((url: string) => {
      const qs = new URL(url, "http://localhost").searchParams.get("ids") ?? "";
      const spend: Record<string, unknown> = {};
      for (const id of qs.split(",").filter(Boolean)) {
        spend[id] = {
          spend_cents: Number(id) * 10,
          last_purchase_at: null,
          subscription_status: "active",
          expired_at: null,
        };
      }
      return Promise.resolve({ spend });
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps one cache entry per account and fetches only newly-added fans across SSE arrivals", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const rows = [makeRow("acct1", 101), makeRow("acct1", 102)];
    const { result, rerender } = renderHook(
      ({ list }) => useFanSpend(list),
      { wrapper, initialProps: { list: rows } },
    );

    await waitFor(() => {
      expect(result.current.get("acct1:101")?.spend_cents).toBe(1010);
      expect(result.current.get("acct1:102")?.spend_cents).toBe(1020);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);

    let current = rows;
    for (let i = 0; i < 10; i++) {
      const fid = 200 + i;
      current = [makeRow("acct1", fid), ...current];
      rerender({ list: current });
      await waitFor(() => {
        expect(result.current.get(`acct1:${fid}`)?.spend_cents).toBe(fid * 10);
      });
    }

    const spendQueries = qc.getQueryCache().findAll({ queryKey: ["fan-spend"] });
    expect(spendQueries).toHaveLength(1);
    expect(spendQueries[0].queryKey).toEqual(["fan-spend", "acct1"]);

    const lastUrl = String(relayGet.mock.calls[relayGet.mock.calls.length - 1][0]);
    expect(new URL(lastUrl, "http://localhost").searchParams.get("ids")).toBe("209");

    // Refetch re-reads visible rows and drops hidden ones, whose money it did not re-check.
    rerender({ list: [makeRow("acct1", 101)] });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["fan-spend", "acct1"] });
    });
    expect(qc.getQueryCache().findAll({ queryKey: ["fan-spend"] })).toHaveLength(1);
    expect(result.current.get("acct1:101")?.spend_cents).toBe(1010);
    expect(Object.keys(
      qc.getQueryData<{ spend: Record<string, unknown> }>(["fan-spend", "acct1"])!.spend,
    )).toEqual(["101"]);
  });

  it("triggers a full re-read after 1h even when arrivals keep coming, updating expired subs", async () => {
    let now = Date.UTC(2026, 11, 28, 12, 0, 0);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let sub101 = "active";
    relayGet.mockImplementation((url: string) => {
      const qs = new URL(url, "http://localhost").searchParams.get("ids") ?? "";
      const spend: Record<string, unknown> = {};
      for (const id of qs.split(",").filter(Boolean)) {
        spend[id] = {
          spend_cents: Number(id) * 10,
          last_purchase_at: null,
          subscription_status: id === "101" ? sub101 : "active",
          expired_at: null,
        };
      }
      return Promise.resolve({ spend });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const rows = [makeRow("acct1", 101)];
    const { result, rerender } = renderHook(
      ({ list }) => useFanSpend(list),
      { wrapper, initialProps: { list: rows } },
    );

    await waitFor(() => {
      expect(result.current.get("acct1:101")?.subscription_status).toBe("active");
    });

    // Arrival at +30m merges incrementally without moving fullAt.
    now += 30 * 60 * 1000;
    rerender({ list: [makeRow("acct1", 101), makeRow("acct1", 201)] });
    await waitFor(() => {
      expect(result.current.get("acct1:201")?.spend_cents).toBe(2010);
    });

    // At +65m (>1h since initial fullAt), fan 101 expired -> next arrival forces full refetch.
    now += 35 * 60 * 1000;
    sub101 = "expired";
    rerender({ list: [makeRow("acct1", 101), makeRow("acct1", 201), makeRow("acct1", 202)] });
    await waitFor(() => {
      expect(result.current.get("acct1:101")?.subscription_status).toBe("expired");
    });
    expect(result.current.get("acct1:202")?.spend_cents).toBe(2020);
  });

  it("never drops visible rows past 500 and keeps visible rows ahead of off-screen rows", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const sixHundred = Array.from({ length: 600 }, (_, i) => makeRow("acct1", 1000 + i));
    const { result, rerender } = renderHook(
      ({ list }) => useFanSpend(list),
      { wrapper, initialProps: { list: sixHundred } },
    );

    await waitFor(() => {
      expect(result.current.size).toBe(600);
    });
    expect(result.current.get("acct1:1000")?.spend_cents).toBe(10000);
    expect(result.current.get("acct1:1599")?.spend_cents).toBe(15990);

    // Shrink visible list to the oldest 20 rows + 1 brand-new fan -> oldest 20 visible rows survive cap.
    const visibleOld = [
      ...Array.from({ length: 20 }, (_, i) => makeRow("acct1", 1000 + i)),
      makeRow("acct1", 9999),
    ];
    rerender({ list: visibleOld });
    await waitFor(() => {
      expect(result.current.get("acct1:9999")?.spend_cents).toBe(99990);
    });
    expect(result.current.size).toBe(500);
    for (let i = 0; i < 20; i++) {
      expect(result.current.get(`acct1:${1000 + i}`)?.spend_cents).toBe((1000 + i) * 10);
    }
  });

  it("retries a failed incremental spend-batch read once after 1s", async () => {
    let fail200Once = true;
    relayGet.mockImplementation((url: string) => {
      const qs = new URL(url, "http://localhost").searchParams.get("ids") ?? "";
      if (qs === "200" && fail200Once) {
        fail200Once = false;
        return Promise.reject(new Error("HTTP 503"));
      }
      const spend: Record<string, unknown> = {};
      for (const id of qs.split(",").filter(Boolean)) {
        spend[id] = {
          spend_cents: Number(id) * 10,
          last_purchase_at: null,
          subscription_status: "active",
          expired_at: null,
        };
      }
      return Promise.resolve({ spend });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ list }) => useFanSpend(list),
      { wrapper, initialProps: { list: [makeRow("acct1", 101)] } },
    );
    await waitFor(() => expect(result.current.get("acct1:101")?.spend_cents).toBe(1010));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rerender({ list: [makeRow("acct1", 101), makeRow("acct1", 200)] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_050);
    });
    expect(result.current.get("acct1:200")?.spend_cents).toBe(2000);
  });

  it("caches null for fans absent from DB so remounting does not re-fetch them", async () => {
    relayGet.mockImplementation((url: string) => {
      const qs = new URL(url, "http://localhost").searchParams.get("ids") ?? "";
      const spend: Record<string, unknown> = {};
      for (const id of qs.split(",").filter(Boolean)) {
        if (id === "999") continue; // absent from DB
        spend[id] = {
          spend_cents: Number(id) * 10,
          last_purchase_at: null,
          subscription_status: "active",
          expired_at: null,
        };
      }
      return Promise.resolve({ spend });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const rows = [makeRow("acct1", 101), makeRow("acct1", 999)];

    const first = renderHook(() => useFanSpend(rows), { wrapper });
    await waitFor(() => expect(first.result.current.get("acct1:101")?.spend_cents).toBe(1010));
    expect(first.result.current.get("acct1:999")).toBeUndefined();
    expect(relayGet).toHaveBeenCalledTimes(1);
    first.unmount();

    // Remounting with same QC must NOT re-ask for fan 999.
    const second = renderHook(() => useFanSpend(rows), { wrapper });
    await act(async () => { await Promise.resolve(); });
    expect(second.result.current.get("acct1:101")?.spend_cents).toBe(1010);
    expect(second.result.current.get("acct1:999")).toBeUndefined();
    expect(relayGet).toHaveBeenCalledTimes(1);
  });

  const idsOf = (url: unknown) =>
    (new URL(String(url), "http://localhost").searchParams.get("ids") ?? "").split(",").filter(Boolean);
  const entry = (cents: number) => ({
    spend_cents: cents, last_purchase_at: null, subscription_status: "active", expired_at: null,
  });
  function mount(list: OFChatItem[]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    return { qc, ...renderHook(({ list: l }) => useFanSpend(l), { wrapper, initialProps: { list } }) };
  }
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

  it("re-reads evicted fans on revisit without a request loop", async () => {
    const all = Array.from({ length: 600 }, (_, i) => makeRow("acct1", 1000 + i));
    const { result, rerender } = mount(all);
    await waitFor(() => expect(result.current.size).toBe(600));
    expect(relayGet).toHaveBeenCalledTimes(3);

    rerender({ list: [makeRow("acct1", 1000), makeRow("acct1", 9999)] });
    await waitFor(() => expect(result.current.get("acct1:9999")?.spend_cents).toBe(99990));
    expect(result.current.size).toBe(500);

    rerender({ list: all });
    await waitFor(() => {
      for (const r of all) expect(result.current.has(`acct1:${r.withUser.id}`)).toBe(true);
    });
    await settle();
    // 3 first load + 1 new fan + 1 chunk of the ~101 evicted ones.
    expect(relayGet).toHaveBeenCalledTimes(5);
  });

  it("asks once for a newly visible fan the DB does not know", async () => {
    relayGet.mockImplementation((url: string) => Promise.resolve({
      spend: Object.fromEntries(idsOf(url).filter((id) => id !== "999").map((id) => [id, entry(100)])),
    }));
    const { qc, result, rerender } = mount([makeRow("acct1", 101)]);
    await waitFor(() => expect(result.current.has("acct1:101")).toBe(true));
    rerender({ list: [makeRow("acct1", 101), makeRow("acct1", 999)] });
    await waitFor(() => expect(
      qc.getQueryData<{ spend: Record<string, unknown> }>(["fan-spend", "acct1"])?.spend,
    ).toHaveProperty("999", null));
    rerender({ list: [makeRow("acct1", 999)] });
    rerender({ list: [makeRow("acct1", 101), makeRow("acct1", 999)] });
    await settle();
    expect(relayGet).toHaveBeenCalledTimes(2);
  });

  it("shows the new spend after a sale landed while the fan was filtered out", async () => {
    let cents = 500;
    relayGet.mockImplementation((url: string) => Promise.resolve({
      spend: Object.fromEntries(idsOf(url).map((id) => [id, entry(cents)])),
    }));
    const both = [makeRow("acct1", 1), makeRow("acct1", 2)];
    const { qc, result, rerender } = mount(both);
    await waitFor(() => expect(result.current.get("acct1:1")?.spend_cents).toBe(500));

    rerender({ list: [makeRow("acct1", 2)] });
    cents = 1000;
    await act(async () => { await qc.invalidateQueries({ queryKey: ["fan-spend", "acct1"] }); });
    rerender({ list: both });
    await waitFor(() => expect(result.current.get("acct1:1")?.spend_cents).toBe(1000));
  });

  it("retries a chunk of the full read once after a transient failure and shows its new value", async () => {
    const all = Array.from({ length: 400 }, (_, i) => makeRow("acct1", 1000 + i));
    const { qc, result } = mount(all);
    await waitFor(() => expect(result.current.size).toBe(400));
    relayGet.mockClear();
    let failOnce = true;
    relayGet.mockImplementation(async (url: string) => {
      const ids = idsOf(url);
      if (ids.includes("1200") && failOnce) { failOnce = false; throw new Error("HTTP 503"); }
      return { spend: Object.fromEntries(ids.map((id) => [id, entry(7)])) };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      void qc.invalidateQueries({ queryKey: ["fan-spend", "acct1"] });
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(result.current.get("acct1:1200")?.spend_cents).toBe(7);
    expect(relayGet).toHaveBeenCalledTimes(3);
  });

  it("keeps old rows on screen during a refetch, and one failed chunk loses nothing", async () => {
    const all = Array.from({ length: 400 }, (_, i) => makeRow("acct1", 1000 + i));
    const { qc, result, rerender } = mount(all);
    await waitFor(() => expect(result.current.size).toBe(400));

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    relayGet.mockClear();
    relayGet.mockImplementation(async (url: string) => {
      await gate;
      const ids = idsOf(url);
      if (ids.includes("1200")) throw new Error("HTTP 503");
      return { spend: Object.fromEntries(ids.map((id) => [id, entry(7)])) };
    });
    await act(async () => {
      void qc.invalidateQueries({ queryKey: ["fan-spend", "acct1"] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(result.current.size).toBe(400);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(5_000); });
    expect(result.current.get("acct1:1000")?.spend_cents).toBe(7);
    expect(result.current.get("acct1:1200")?.spend_cents).toBe(12000);
    // Good chunk, bad chunk, its one retry. No loop.
    expect(relayGet).toHaveBeenCalledTimes(3);

    // The kept rows were not re-read: the first list change a minute later reads again.
    relayGet.mockClear();
    relayGet.mockImplementation(async (url: string) => ({ spend: Object.fromEntries(idsOf(url).map((id) => [id, entry(8)])) }));
    const failedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt + 30_000);
    rerender({ list: all.slice(1) });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(relayGet).not.toHaveBeenCalled();
    clock.mockReturnValue(failedAt + 61_000);
    rerender({ list: all });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(relayGet).toHaveBeenCalledTimes(2);
    expect(result.current.get("acct1:1200")?.spend_cents).toBe(8);
  });

  it("writes the successful chunks of an incremental read when another chunk keeps failing", async () => {
    const { result, rerender } = mount([makeRow("acct1", 1)]);
    await waitFor(() => expect(result.current.has("acct1:1")).toBe(true));
    relayGet.mockClear();
    relayGet.mockImplementation((url: string) => {
      const ids = idsOf(url);
      return ids.includes("1200")
        ? Promise.reject(new Error("HTTP 503"))
        : Promise.resolve({ spend: Object.fromEntries(ids.map((id) => [id, entry(7)])) });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rerender({ list: [makeRow("acct1", 1), ...Array.from({ length: 400 }, (_, i) => makeRow("acct1", 1000 + i))] });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.get("acct1:1000")?.spend_cents).toBe(7);
    expect(result.current.has("acct1:1200")).toBe(false);
    // Good chunk 1 + bad chunk 2 reads, then at most one more bad pair after the write. No loop.
    expect(relayGet.mock.calls.length).toBeLessThanOrEqual(5);
  });

  function holdFan3() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let cents = 500;
    relayGet.mockImplementation(async (url: string) => {
      const ids = idsOf(url);
      const readAt = cents;
      if (ids.join() === "3" && readAt === 500) await gate;
      return { spend: Object.fromEntries(ids.map((id) => [id, entry(readAt)])) };
    });
    return { release, sell: () => { cents = 1000; } };
  }
  const two = [makeRow("acct1", 1), makeRow("acct1", 2)];
  const three = [...two, makeRow("acct1", 3)];

  it("drops a new fan's read that a sale overtook while he was filtered out", async () => {
    const { release, sell } = holdFan3();
    const { qc, result, rerender } = mount(two);
    await waitFor(() => expect(result.current.size).toBe(2));
    rerender({ list: three });
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(2));
    rerender({ list: two });
    sell();
    await act(async () => { await qc.invalidateQueries({ queryKey: ["fan-spend", "acct1"] }); });
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 10)); });
    rerender({ list: three });
    await waitFor(() => expect(result.current.get("acct1:3")?.spend_cents).toBe(1000));
    await settle();
    expect(result.current.get("acct1:3")?.spend_cents).toBe(1000);
    // First read, the overtaken one, the sale's re-read, the fan again. No loop.
    expect(relayGet).toHaveBeenCalledTimes(4);
  });

  it("writes no spend read under the previous login", async () => {
    const { release } = holdFan3();
    const { qc, result, rerender } = mount(two);
    await waitFor(() => expect(result.current.size).toBe(2));
    rerender({ list: three });
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(2));
    wipeIdentityStorage();
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 10)); });
    expect(Object.keys(qc.getQueryData<{ spend: Record<string, unknown> }>(["fan-spend", "acct1"])!.spend)).toEqual(["1", "2"]);
  });
});
