// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const { getMock, postMock, patchMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  deleteMock: vi.fn(),
}));

vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      get: (...args: unknown[]) => getMock(...args),
      post: (...args: unknown[]) => postMock(...args),
      patch: (...args: unknown[]) => patchMock(...args),
      delete: (...args: unknown[]) => deleteMock(...args),
    },
  };
});

import { RelayError } from "@/lib/relay";
import {
  clearSmartListBackgroundError,
  compareBackendUtc,
  isSyncInProgress,
  normalizeSmartListName,
  parseBackendUtcMs,
  resolveSmartList,
  setSmartListOpObserved,
  useCreateSmartList,
  useDeleteSmartList,
  usePreviewSmartList,
  useRefreshRoster,
  useRosterStatus,
  useSetSmartListActive,
  useSmartListBackgroundErrors,
  useSmartListOpPaused,
  useSmartListsPage,
  useUpdateSmartList,
  type SmartListsPage,
} from "./useSmartLists";

function makeWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return { qc, wrapper };
}

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  getMock.mockReset();
  postMock.mockReset();
  patchMock.mockReset();
  deleteMock.mockReset();
});

describe("isSyncInProgress (M1 polling predicate)", () => {
  it("treats null, queued, syncing, and pending active lists as in-progress", () => {
    expect(isSyncInProgress({ is_active: true, sync_state: null })).toBe(true);
    expect(isSyncInProgress({ is_active: true, sync_state: "queued" })).toBe(true);
    expect(isSyncInProgress({ is_active: true, sync_state: "syncing" })).toBe(true);
    expect(isSyncInProgress({ is_active: true, sync_state: "pending" })).toBe(true);
  });

  it("stops polling for ok, error, or inactive lists", () => {
    expect(isSyncInProgress({ is_active: true, sync_state: "ok" })).toBe(false);
    expect(isSyncInProgress({ is_active: true, sync_state: "error" })).toBe(false);
    expect(isSyncInProgress({ is_active: false, sync_state: "queued" })).toBe(false);
    expect(isSyncInProgress({ is_active: false, sync_state: "syncing" })).toBe(false);
  });
});

describe("useSmartListsPage & lifecycle hooks", () => {
  it("fetches full page metadata and polls when a list is queued", async () => {
    getMock.mockResolvedValue({
      lists: [
        {
          id: 1,
          uid: "u1",
          account_id: "acct1",
          name: "Whales",
          rules: { match: "all", rules: [] },
          created_at: null,
          updated_at: null,
          is_active: true,
          sync_state: "queued",
        },
      ],
      platform: "onlyfans",
      max_active: 10,
      active_count: 1,
      sync_supported: true,
    });
    const { wrapper } = makeWrapper();
    const { result } = renderHook(() => useSmartListsPage("acct1"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject({
      platform: "onlyfans",
      max_active: 10,
      active_count: 1,
      sync_supported: true,
    });
    expect(getMock).toHaveBeenCalledWith(
      "/admin/smart-lists?account_id=acct1",
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("forwards expected_uid and delete_of_list query params on mutations", async () => {
    patchMock.mockResolvedValue({ id: 5, account_id: "acct1" });
    postMock.mockResolvedValue({ id: 5, account_id: "acct1" });
    deleteMock.mockResolvedValue({ deleted: 5 });

    const { wrapper } = makeWrapper();
    const upd = renderHook(() => useUpdateSmartList("acct1"), { wrapper });
    await upd.result.current.mutateAsync({
      id: 5,
      name: "New",
      expectedUid: "uid-5",
      expectedUpdatedAt: "2026-12-30T08:00:00",
    });
    expect(patchMock).toHaveBeenCalledWith(
      "/admin/smart-lists/5?expected_uid=uid-5&expected_updated_at=2026-12-30T08%3A00%3A00",
      {
        name: "New",
      },
    );

    const act = renderHook(() => useSetSmartListActive("acct1"), { wrapper });
    await act.result.current.mutateAsync({ id: 5, active: true, expectedUid: "uid-5" });
    expect(postMock).toHaveBeenCalledWith(
      "/admin/smart-lists/5/activate?expected_uid=uid-5",
      {},
    );
    await act.result.current.mutateAsync({ id: 5, active: false, expectedUid: "uid-5" });
    expect(postMock).toHaveBeenCalledWith(
      "/admin/smart-lists/5/deactivate?expected_uid=uid-5",
      {},
    );

    const del = renderHook(() => useDeleteSmartList("acct1"), { wrapper });
    await del.result.current.mutateAsync({
      id: 5,
      deleteOfList: true,
      expectedUid: "uid-5",
    });
    expect(deleteMock).toHaveBeenCalledWith(
      "/admin/smart-lists/5?delete_of_list=true&expected_uid=uid-5",
    );

    await del.result.current.mutateAsync(6);
    expect(deleteMock).toHaveBeenCalledWith("/admin/smart-lists/6");
  });

  it("fetches roster status and triggers on-demand roster crawl", async () => {
    getMock.mockResolvedValue({
      account_id: "acct1",
      platform: "onlyfans",
      fresh: true,
      crawled_at: "2026-12-30T06:00:00",
      age_seconds: 120,
      last_crawl_was_empty: false,
      active_count: 55,
      total_snapshot_count: 80,
      in_progress: false,
    });
    postMock.mockResolvedValue({ roster: "crawled", listed: 55, returned: 2 });

    const { wrapper } = makeWrapper();
    const st = renderHook(() => useRosterStatus("acct1"), { wrapper });
    await waitFor(() => expect(st.result.current.isSuccess).toBe(true));
    expect(getMock).toHaveBeenCalledWith(
      "/admin/roster/acct1/status",
      undefined,
      expect.any(AbortSignal),
    );
    expect(st.result.current.data?.active_count).toBe(55);

    const ref = renderHook(() => useRefreshRoster("acct1"), { wrapper });
    await ref.result.current.mutateAsync();
    expect(postMock).toHaveBeenCalledWith("/admin/roster/acct1/crawl", {});
  });

  it("polls roster status while in_progress=true and stops once complete", async () => {
    vi.useFakeTimers();
    getMock
      .mockResolvedValueOnce({
        account_id: "acct1",
        platform: "onlyfans",
        fresh: false,
        crawled_at: null,
        age_seconds: null,
        last_crawl_was_empty: false,
        active_count: 0,
        total_snapshot_count: 0,
        in_progress: true,
      })
      .mockResolvedValueOnce({
        account_id: "acct1",
        platform: "onlyfans",
        fresh: true,
        crawled_at: "2026-12-30T06:05:00",
        age_seconds: 1,
        last_crawl_was_empty: false,
        active_count: 42,
        total_snapshot_count: 50,
        in_progress: false,
      });

    const { wrapper } = makeWrapper();
    const st = renderHook(() => useRosterStatus("acct1"), { wrapper });
    await vi.waitFor(() => expect(st.result.current.data?.in_progress).toBe(true));
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await vi.waitFor(() => expect(st.result.current.data?.in_progress).toBe(false));
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(st.result.current.data?.active_count).toBe(42);

    // No further polling once in_progress is false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("executes offline-paused create, preview, and roster refresh against the origin account after switching accounts", async () => {
    postMock
      .mockResolvedValueOnce({ id: 9, account_id: "acctA", name: "Offline List" })
      .mockResolvedValueOnce({ roster: "crawled", listed: 10 })
      .mockResolvedValueOnce({ count: 3, total_fans: 10, sample: [] });

    const { qc, wrapper } = makeWrapper();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    onlineManager.setOnline(false);

    const createHook = renderHook(({ id }) => useCreateSmartList(id), {
      initialProps: { id: "acctA" as string | null },
      wrapper,
    });
    const refreshHook = renderHook(({ id }) => useRefreshRoster(id), {
      initialProps: { id: "acctA" as string | null },
      wrapper,
    });
    const previewHook = renderHook(({ id }) => usePreviewSmartList(id), {
      initialProps: { id: "acctA" as string | null },
      wrapper,
    });

    const createP = createHook.result.current.mutateAsync({
      name: "Offline List",
      rules: { match: "all", rules: [] },
    });
    const refreshP = refreshHook.result.current.mutateAsync();
    const previewP = previewHook.result.current.mutateAsync({ match: "all", rules: [] });

    // Switch active account from acctA -> acctB while offline
    createHook.rerender({ id: "acctB" });
    refreshHook.rerender({ id: "acctB" });
    previewHook.rerender({ id: "acctB" });
    expect(postMock).not.toHaveBeenCalled();

    // Reconnect and resume paused mutations
    onlineManager.setOnline(true);
    await qc.resumePausedMutations();
    await Promise.all([createP, refreshP, previewP]);

    expect(postMock).toHaveBeenNthCalledWith(1, "/admin/smart-lists", {
      account_id: "acctA",
      name: "Offline List",
      rules: { match: "all", rules: [] },
    });
    expect(postMock).toHaveBeenNthCalledWith(2, "/admin/roster/acctA/crawl", {});
    expect(postMock).toHaveBeenNthCalledWith(3, "/admin/smart-lists/preview", {
      account_id: "acctA",
      rules: { match: "all", rules: [] },
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["smart-lists", "acctA"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["roster-status", "acctA"] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["smart-lists", "acctB"] });
  });

  it("cancels an in-flight initial list GET on create so stale data never overwrites the new list", async () => {
    let resolveStaleGet!: (v: unknown) => void;
    const staleList = {
      id: 1,
      uid: "u1",
      account_id: "acctA",
      name: "Existing",
      rules: { match: "all", rules: [] },
      created_at: null,
      updated_at: null,
      is_active: false,
    };
    const createdList = {
      id: 2,
      uid: "u2",
      account_id: "acctA",
      name: "Just created",
      rules: { match: "all", rules: [] },
      created_at: null,
      updated_at: null,
      is_active: false,
    };
    getMock
      .mockImplementationOnce(
        () => new Promise((r) => { resolveStaleGet = r; }),
      )
      .mockResolvedValueOnce({
        lists: [staleList, createdList],
        platform: "onlyfans",
        max_active: 10,
        active_count: 0,
        sync_supported: true,
      });
    postMock.mockResolvedValueOnce(createdList);

    const { wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const createHook = renderHook(() => useCreateSmartList("acctA"), { wrapper });

    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    await createHook.result.current.mutateAsync({
      name: "Just created",
      rules: { match: "all", rules: [] },
    });
    // Now resolve the stale first GET AFTER create completed
    resolveStaleGet({
      lists: [staleList],
      platform: "onlyfans",
      max_active: 10,
      active_count: 0,
      sync_supported: true,
    });

    await waitFor(() =>
      expect(pageHook.result.current.data?.lists.map((l) => l.name)).toEqual([
        "Existing",
        "Just created",
      ]),
    );
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("keeps per-account isPending true for A after completing an operation on C and returning to A", async () => {
    let resolveA!: (v: unknown) => void;
    postMock
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockResolvedValueOnce({ id: 33, account_id: "acctC", is_active: true });

    const { wrapper } = makeWrapper();
    const actHook = renderHook(({ id }) => useSetSmartListActive(id), {
      initialProps: { id: "acctA" as string | null },
      wrapper,
    });

    const pA = actHook.result.current.mutateAsync({
      id: 11,
      active: true,
      expectedUid: "u11",
    });
    await waitFor(() => expect(actHook.result.current.isPending).toBe(true));

    // Switch to C: C is not pending and completes its own activation
    actHook.rerender({ id: "acctC" });
    expect(actHook.result.current.isPending).toBe(false);
    await actHook.result.current.mutateAsync({
      id: 33,
      active: true,
      expectedUid: "u33",
    });
    expect(actHook.result.current.isPending).toBe(false);

    // Return to A while A's request is still pending: isPending must STILL be true
    actHook.rerender({ id: "acctA" });
    expect(actHook.result.current.isPending).toBe(true);

    resolveA({ id: 11, account_id: "acctA", is_active: true });
    await pA;
    await waitFor(() => expect(actHook.result.current.isPending).toBe(false));
  });

  it("updates cached list data immediately on PATCH before a slow refetch GET settles", async () => {
    const initialList = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Sub-cent",
      rules: {
        match: "all" as const,
        rules: [
          {
            field: "total_spend" as const,
            op: ">=" as const,
            value: 9949.1,
            scope: "creator" as const,
            timeframe: "all" as const,
          },
        ],
      },
      created_at: null,
      updated_at: null,
      is_active: false,
    };
    const updatedList = {
      ...initialList,
      rules: {
        match: "all" as const,
        rules: [
          {
            field: "total_spend" as const,
            op: ">=" as const,
            value: 50000,
            scope: "creator" as const,
            timeframe: "all" as const,
          },
        ],
      },
    };
    let resolveSlowRefetch!: (v: unknown) => void;
    getMock
      .mockResolvedValueOnce({
        lists: [initialList],
        platform: "onlyfans",
        max_active: 10,
        active_count: 0,
        sync_supported: true,
      })
      .mockImplementationOnce(
        () => new Promise((r) => { resolveSlowRefetch = r; }),
      );
    patchMock.mockResolvedValueOnce(updatedList);

    const { wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const updateHook = renderHook(() => useUpdateSmartList("acctA"), { wrapper });

    await waitFor(() =>
      expect(pageHook.result.current.data?.lists[0].rules?.rules[0].value).toBe(9949.1),
    );

    await updateHook.result.current.mutateAsync({
      id: 11,
      name: "Sub-cent",
      rules: updatedList.rules,
      expectedUid: "uid-11",
    });

    // Even BEFORE the slow refetch GET resolves, cached data MUST reflect 50000!
    await waitFor(() =>
      expect(pageHook.result.current.data?.lists[0].rules?.rules[0].value).toBe(50000),
    );
    resolveSlowRefetch({
      lists: [updatedList],
      platform: "onlyfans",
      max_active: 10,
      active_count: 0,
      sync_supported: true,
    });
  });

  it("ignores out-of-order older mutation replies, preserves hidden-list active_count quota via deltas, and clears rules_corrupt on repair", async () => {
    const initialList = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Sub-cent",
      rules: null,
      rules_corrupt: true,
      created_at: null,
      updated_at: "2026-12-30T00:00:00",
      is_active: false,
    };
    const repairedList = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Sub-cent",
      rules: {
        match: "all" as const,
        rules: [{ field: "lifetime_spend" as const, op: ">=" as const, value: 50000 }],
      },
      created_at: null,
      updated_at: "2026-12-30T00:00:02",
      is_active: false,
    };
    const olderDeactivateReply = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Sub-cent",
      rules: {
        match: "all" as const,
        rules: [{ field: "total_spend" as const, op: ">=" as const, value: 9949.1 }],
      },
      created_at: null,
      updated_at: "2026-12-30T00:00:01",
      is_active: false,
    };

    let resolveOlderDeactivate!: (v: unknown) => void;
    // Initial GET has 10 hidden active lists (active_count=10) + 1 visible inactive corrupt list
    getMock
      .mockResolvedValueOnce({
        lists: [initialList],
        platform: "onlyfans",
        max_active: 10,
        active_count: 10,
        sync_supported: true,
      })
      .mockImplementation(() => new Promise(() => {}));
    postMock.mockImplementationOnce(
      () => new Promise((r) => { resolveOlderDeactivate = r; }),
    );
    patchMock.mockResolvedValueOnce(repairedList);
    deleteMock.mockResolvedValueOnce({ deleted: 11 });

    const { wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const actHook = renderHook(() => useSetSmartListActive("acctA"), { wrapper });
    const updHook = renderHook(() => useUpdateSmartList("acctA"), { wrapper });
    const delHook = renderHook(() => useDeleteSmartList("acctA"), { wrapper });

    await waitFor(() => expect(pageHook.result.current.data?.active_count).toBe(10));

    // 1. Start older deactivate first (stays in flight), then complete newer PATCH repair
    const pOld = actHook.result.current.mutateAsync({
      id: 11,
      active: false,
      expectedUid: "uid-11",
    });
    await updHook.result.current.mutateAsync({
      id: 11,
      name: "Sub-cent",
      rules: repairedList.rules,
      expectedUid: "uid-11",
    });

    // Repair clears stale rules_corrupt AND preserves hidden active_count=10 (delta 0)
    await waitFor(() => {
      const data = pageHook.result.current.data!;
      expect(data.active_count).toBe(10);
      expect(data.lists[0].rules_corrupt).toBe(false);
      expect(data.lists[0].rules?.rules[0].value).toBe(50000);
    });

    // 2. Older deactivate resolves late — MUST NOT overwrite newer 50000 value with 9949.1
    resolveOlderDeactivate(olderDeactivateReply);
    await pOld;
    expect(pageHook.result.current.data?.lists[0].rules?.rules[0].value).toBe(50000);
    expect(pageHook.result.current.data?.active_count).toBe(10);

    // 3. Deleting the visible inactive list MUST keep hidden active_count=10 (delta 0)
    await delHook.result.current.mutateAsync({ id: 11, expectedUid: "uid-11" });
    await waitFor(() => {
      const data = pageHook.result.current.data!;
      expect(data.lists).toHaveLength(0);
      expect(data.active_count).toBe(10);
    });
  });

  it("does not remove a reused-ID replacement list with a different UID on delayed DELETE", async () => {
    const replacement = {
      id: 11,
      uid: "uid-new",
      account_id: "acctA",
      name: "Replacement",
      rules: { match: "all" as const, rules: [] },
      created_at: null,
      updated_at: "2026-12-30T08:20:00",
      is_active: true,
    };
    getMock
      .mockResolvedValueOnce({
        lists: [replacement],
        platform: "onlyfans",
        max_active: 10,
        active_count: 2,
        sync_supported: true,
      })
      .mockImplementation(() => new Promise(() => {}));
    deleteMock.mockResolvedValueOnce({ deleted: 11 });

    const { qc, wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const delHook = renderHook(() => useDeleteSmartList("acctA"), { wrapper });

    await waitFor(() => expect(pageHook.result.current.data?.active_count).toBe(2));

    // Delayed DELETE for uid-old settles against cache now containing uid-new
    await delHook.result.current.mutateAsync({ id: 11, expectedUid: "uid-old" });
    const cached = qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"]);
    expect(cached?.lists).toEqual([replacement]);
    expect(cached?.active_count).toBe(2);
  });

  it("removes a deleted list from cache immediately on 404 PATCH and cancels paused offline DELETE on cancelPaused", async () => {
    const existing = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Gone elsewhere",
      rules: { match: "all" as const, rules: [] },
      created_at: null,
      updated_at: "2026-12-30T08:20:00",
      is_active: true,
    };
    getMock
      .mockResolvedValueOnce({
        lists: [existing],
        platform: "onlyfans",
        max_active: 10,
        active_count: 1,
        sync_supported: true,
      })
      .mockImplementation(() => new Promise(() => {}));
    patchMock.mockRejectedValueOnce(new RelayError(404, { detail: "smart list not found" }, "not found"));
    deleteMock.mockResolvedValue({ deleted: 11 });

    const { qc, wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const updHook = renderHook(() => useUpdateSmartList("acctA"), { wrapper });
    const delHook = renderHook(() => useDeleteSmartList("acctA"), { wrapper });

    await waitFor(() => expect(pageHook.result.current.data?.lists).toHaveLength(1));

    // Unpolled external deletion -> PATCH 404 immediately removes row from cache
    await expect(
      updHook.result.current.mutateAsync({
        id: 11,
        name: "Edit stale",
        expectedUid: "uid-11",
      }),
    ).rejects.toThrow();
    await waitFor(() => {
      const cached = qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"]);
      expect(cached?.lists).toEqual([]);
      expect(cached?.active_count).toBe(0);
    });

    // Offline DELETE cancelled via cancelPaused MUST NOT execute on reconnect
    onlineManager.setOnline(false);
    void delHook.result.current
      .mutateAsync({ id: 11, deleteOfList: true, expectedUid: "uid-11" })
      .catch(() => {});
    await waitFor(() => expect(delHook.result.current.isPending).toBe(true));

    expect(delHook.result.current.cancelPaused("acctA")).toBe(1);
    await waitFor(() => expect(delHook.result.current.isPending).toBe(false));

    onlineManager.setOnline(true);
    await qc.resumePausedMutations();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("scopes cancelPaused to one opId, distinguishes in-flight vs paused on connection drop, parses naive UTC timestamps independent of local timezone, and preserves background errors across unmount/remount", async () => {
    // 1. Naive UTC vs offset-aware timestamp & exact microsecond ordering
    expect(compareBackendUtc("2099-12-30T08:00:00.000001", "2099-12-30T10:00:00+02:00")).toBe(1);
    expect(compareBackendUtc("2099-12-30T08:00:00.000001", "2099-12-30T08:00:00.000002")).toBe(-1);
    expect(parseBackendUtcMs("2099-12-30T08:00:00.000000")).toBe(
      parseBackendUtcMs("2099-12-30T10:00:00+02:00"),
    );

    const beforeOffset = {
      id: 11,
      uid: "uid-11",
      account_id: "acctA",
      name: "Before offset",
      rules: { match: "all" as const, rules: [] },
      created_at: null,
      updated_at: "2099-12-30T10:00:00+02:00",
      is_active: false,
    };
    const afterOffset = {
      ...beforeOffset,
      name: "After offset",
      updated_at: "2099-12-30T08:00:00.000001",
    };
    getMock
      .mockResolvedValueOnce({
        lists: [beforeOffset],
        platform: "onlyfans",
        max_active: 10,
        active_count: 0,
        sync_supported: true,
      })
      .mockImplementation(() => new Promise(() => {}));
    patchMock.mockResolvedValueOnce(afterOffset);

    const { qc, wrapper } = makeWrapper();
    const pageHook = renderHook(() => useSmartListsPage("acctA"), { wrapper });
    const updHook = renderHook(() => useUpdateSmartList("acctA"), { wrapper });
    await waitFor(() => expect(pageHook.result.current.data?.lists[0].name).toBe("Before offset"));

    await updHook.result.current.mutateAsync({
      id: 11,
      name: "After offset",
      expectedUid: "uid-11",
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists[0].name).toBe(
      "After offset",
    );

    // Delayed PATCH with .000001 MUST NOT overwrite polled .000002 version in cache
    qc.setQueryData<SmartListsPage>(["smart-lists", "acctA"], (prev) => ({
      ...prev!,
      lists: [{ ...afterOffset, name: "Polled v2", updated_at: "2099-12-30T08:00:00.000002" }],
    }));
    patchMock.mockResolvedValueOnce({
      ...afterOffset,
      name: "Stale v1",
      updated_at: "2099-12-30T08:00:00.000001",
    });
    await updHook.result.current.mutateAsync({
      id: 11,
      name: "Stale v1",
      expectedUid: "uid-11",
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists[0].name).toBe(
      "Polled v2",
    );

    // Delayed activation MUST NOT overwrite polled "syncing" back to "queued" at equal updated_at
    const syncingRow = {
      ...afterOffset,
      name: "Polled v2",
      is_active: true,
      sync_state: "syncing" as const,
      updated_at: "2099-12-30T08:00:00.000002",
    };
    qc.setQueryData<SmartListsPage>(["smart-lists", "acctA"], (prev) => ({
      ...prev!,
      lists: [syncingRow],
      active_count: 1,
    }));
    postMock.mockResolvedValueOnce({
      ...syncingRow,
      sync_state: "queued" as const,
    });
    const actSyncHook = renderHook(() => useSetSmartListActive("acctA"), { wrapper });
    await actSyncHook.result.current.mutateAsync({
      id: 11,
      active: true,
      expectedUid: "uid-11",
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists[0].sync_state).toBe(
      "syncing",
    );

    // Delayed unchanged PATCH MUST NOT regress polled "syncing" back to "ok" at equal updated_at
    patchMock.mockResolvedValueOnce({
      ...syncingRow,
      sync_state: "ok" as const,
    });
    await updHook.result.current.mutateAsync({
      id: 11,
      name: "Polled v2",
      expectedUid: "uid-11",
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists[0].sync_state).toBe(
      "syncing",
    );

    // Delayed PATCH MUST NOT resurrect an externally deleted list after GET confirmed lists: []
    qc.setQueryData<SmartListsPage>(["smart-lists", "acctA"], (prev) => ({
      ...prev!,
      lists: [],
      active_count: 0,
      server_time: "2099-12-30T08:00:05.000000",
    }));
    patchMock.mockResolvedValueOnce({
      ...afterOffset,
      name: "Resurrected?",
      updated_at: "2099-12-30T08:00:00.000009",
    });
    await updHook.result.current.mutateAsync({
      id: 11,
      name: "Resurrected?",
      expectedUid: "uid-11",
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists).toEqual([]);

    // Delayed CREATE MUST NOT resurrect an externally deleted list after GET confirmed removal
    // (both via server_time even when Tab A never saw it, and via seenListKeys when GET saw & deleted it),
    // while a brand-new list reusing the same SQLite ID with a new UID & newer created_at IS inserted.
    const crtResurrectHook = renderHook(() => useCreateSmartList("acctA"), { wrapper });
    postMock.mockResolvedValueOnce({
      id: 55,
      uid: "uid-ghost",
      account_id: "acctA",
      name: "Deleted Elsewhere",
      rules: { match: "all", rules: [] },
      created_at: "2099-12-30T08:00:01.000000",
      updated_at: "2099-12-30T08:00:01.000000",
      is_active: false,
    });
    await crtResurrectHook.result.current.mutateAsync({
      opId: "crt-ghost-ts",
      name: "Deleted Elsewhere",
      rules: { match: "all", rules: [] },
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists).toEqual([]);

    // Seen-then-deleted variant without server_time (frozen/absent clock)
    getMock.mockResolvedValueOnce({
      lists: [
        {
          id: 56,
          uid: "uid-seen",
          account_id: "acctA",
          name: "Seen Then Deleted",
          rules: { match: "all", rules: [] },
          created_at: null,
          updated_at: null,
          is_active: false,
        },
      ],
      platform: "onlyfans",
      max_active: 10,
      active_count: 0,
      sync_supported: true,
    });
    await pageHook.result.current.refetch();
    qc.setQueryData<SmartListsPage>(["smart-lists", "acctA"], (prev) => ({
      ...prev!,
      lists: [],
      active_count: 0,
      server_time: null,
    }));
    postMock.mockResolvedValueOnce({
      id: 56,
      uid: "uid-seen",
      account_id: "acctA",
      name: "Seen Then Deleted",
      rules: { match: "all", rules: [] },
      created_at: null,
      updated_at: null,
      is_active: false,
    });
    await crtResurrectHook.result.current.mutateAsync({
      opId: "crt-ghost-seen",
      name: "Seen Then Deleted",
      rules: { match: "all", rules: [] },
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists).toEqual([]);

    // Fresh list reusing id=55 with a new UID and newer timestamp inserts immediately
    qc.setQueryData<SmartListsPage>(["smart-lists", "acctA"], (prev) => ({
      ...prev!,
      lists: [],
      active_count: 0,
      server_time: "2099-12-30T08:00:05.000000",
    }));
    postMock.mockResolvedValueOnce({
      id: 55,
      uid: "uid-fresh-55",
      account_id: "acctA",
      name: "Fresh Reused ID",
      rules: { match: "all", rules: [] },
      created_at: "2099-12-30T08:00:06.000000",
      updated_at: "2099-12-30T08:00:06.000000",
      is_active: false,
    });
    await crtResurrectHook.result.current.mutateAsync({
      opId: "crt-fresh-55",
      name: "Fresh Reused ID",
      rules: { match: "all", rules: [] },
    });
    expect(qc.getQueryData<SmartListsPage>(["smart-lists", "acctA"])?.lists.map((l) => l.uid)).toEqual([
      "uid-fresh-55",
    ]);

    // Older CREATE 200 resolving AFTER newer same-name CREATE 409 MUST preserve the newer 409,
    // while a still-newer retry with collapsed whitespace / Cf chars clears it!
    expect(normalizeSmartListName("  Loyal\u200b  Fans\t")).toBe("loyal fans");
    let resolveOlderCreate!: (v: unknown) => void;
    postMock
      .mockImplementationOnce(() => new Promise((r) => { resolveOlderCreate = r; }))
      .mockRejectedValueOnce(
        new RelayError(409, { detail: "a smart list named 'Loyal  Fans' already exists" }, "dup-newer"),
      );
    const pOldCreate = crtResurrectHook.result.current.mutateAsync({
      opId: "crt-older-100",
      name: "Loyal  Fans",
      rules: { match: "all", rules: [] },
    });
    await crtResurrectHook.result.current
      .mutateAsync({
        opId: "crt-newer-500",
        name: "Loyal  Fans",
        rules: { match: "all", rules: [] },
      })
      .catch(() => {});
    const seqBgHook = renderHook(() => useSmartListBackgroundErrors("acctA"), { wrapper });
    expect(seqBgHook.result.current.map((e) => e.id)).toEqual(["crt-newer-500"]);

    resolveOlderCreate({
      id: 77,
      uid: "uid-77",
      account_id: "acctA",
      name: "Loyal  Fans",
      rules: { match: "all", rules: [] },
      created_at: "2099-12-30T08:00:07.000000",
      updated_at: "2099-12-30T08:00:07.000000",
      is_active: false,
    });
    await pOldCreate;
    // Older 200 MUST NOT clear newer 409!
    expect(seqBgHook.result.current.map((e) => e.id)).toEqual(["crt-newer-500"]);

    // Newer retry with collapsed internal whitespace clears the earlier duplicate-name 409!
    postMock.mockResolvedValueOnce({
      id: 78,
      uid: "uid-78",
      account_id: "acctA",
      name: "Loyal Fans",
      rules: { match: "all", rules: [] },
      created_at: "2099-12-30T08:00:08.000000",
      updated_at: "2099-12-30T08:00:08.000000",
      is_active: false,
    });
    await crtResurrectHook.result.current.mutateAsync({
      opId: "crt-retry-collapsed",
      name: "Loyal Fans",
      rules: { match: "all", rules: [] },
    });
    await waitFor(() => expect(seqBgHook.result.current).toEqual([]));

    // Older CREATE 409 arriving AFTER a newer same-name retry already succeeded 200
    // MUST be suppressed (never restore stale conflict alert), while a later NEW attempt
    // failing 409 STILL records normally!
    let rejectOlder409!: (err: unknown) => void;
    postMock
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectOlder409 = rej; }))
      .mockResolvedValueOnce({
        id: 79,
        uid: "uid-79",
        account_id: "acctA",
        name: "Return group",
        rules: { match: "all", rules: [] },
        created_at: "2099-12-30T08:00:09.000000",
        updated_at: "2099-12-30T08:00:09.000000",
        is_active: false,
      })
      .mockRejectedValueOnce(
        new RelayError(409, { detail: "a smart list named 'Return group' already exists" }, "later-409"),
      );
    const pStale409 = crtResurrectHook.result.current
      .mutateAsync({
        opId: "crt-stale-409",
        name: "Return  group",
        rules: { match: "all", rules: [] },
      })
      .catch(() => {});
    // Newer retry succeeds 200 FIRST
    await crtResurrectHook.result.current.mutateAsync({
      opId: "crt-retry-200",
      name: "Return group",
      rules: { match: "all", rules: [] },
    });
    // Now deliver the older 409 LAST -> MUST stay suppressed!
    rejectOlder409(
      new RelayError(409, { detail: "a smart list named 'Return  group' already exists" }, "stale-409"),
    );
    await pStale409;
    expect(seqBgHook.result.current).toEqual([]);

    // A genuinely NEWER attempt failing 409 after the retry STILL surfaces
    await crtResurrectHook.result.current
      .mutateAsync({
        opId: "crt-subsequent-409",
        name: "Return group",
        rules: { match: "all", rules: [] },
      })
      .catch(() => {});
    await waitFor(() =>
      expect(seqBgHook.result.current.map((e) => e.id)).toEqual(["crt-subsequent-409"]),
    );
    clearSmartListBackgroundError(qc, "acctA");

    // 2. Scoped cancelPaused(acct, opId): queue Create A + Create B + Create C offline, cancel ONLY B -> A & C both post and preserve BOTH 409 errors!
    postMock.mockClear();
    postMock
      .mockRejectedValueOnce(new RelayError(409, { detail: "duplicate A" }, "conflict A"))
      .mockRejectedValueOnce(new RelayError(409, { detail: "duplicate C" }, "conflict C"));
    onlineManager.setOnline(false);
    const crtHook = renderHook(() => useCreateSmartList("acctA"), { wrapper });
    const opAP = crtHook.result.current
      .mutateAsync({ opId: "crt-A", name: "Keep A", rules: { match: "all", rules: [] } })
      .catch(() => {});
    void crtHook.result.current
      .mutateAsync({ opId: "crt-B", name: "Cancel B", rules: { match: "all", rules: [] } })
      .catch(() => {});
    const opCP = crtHook.result.current
      .mutateAsync({ opId: "crt-C", name: "Keep C", rules: { match: "all", rules: [] } })
      .catch(() => {});

    const pausedB = renderHook(() => useSmartListOpPaused("create", "crt-B"), { wrapper });
    await waitFor(() => expect(pausedB.result.current).toBe(true));

    expect(crtHook.result.current.cancelPaused("acctA", "crt-B")).toBe(1);
    await waitFor(() => expect(pausedB.result.current).toBe(false));

    // Simulate closing/unmounting SmartListsTab (Overview roundtrip) before reconnect
    setSmartListOpObserved(qc, "crt-A", false);
    setSmartListOpObserved(qc, "crt-C", false);
    onlineManager.setOnline(true);
    await qc.resumePausedMutations();
    await Promise.all([opAP, opCP]);

    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock).toHaveBeenNthCalledWith(1, "/admin/smart-lists", {
      account_id: "acctA",
      name: "Keep A",
      rules: { match: "all", rules: [] },
    });
    expect(postMock).toHaveBeenNthCalledWith(2, "/admin/smart-lists", {
      account_id: "acctA",
      name: "Keep C",
      rules: { match: "all", rules: [] },
    });

    // Newly mounted subscriber sees BOTH 409 errors (second does not overwrite first!)
    const bgErrsHook = renderHook(() => useSmartListBackgroundErrors("acctA"), { wrapper });
    expect(bgErrsHook.result.current).toHaveLength(2);
    expect(bgErrsHook.result.current.map((e) => (e.error as RelayError).message)).toEqual([
      "conflict A",
      "conflict C",
    ]);

    // Sync activation returning 409 while unmounted (Overview) ALSO records in background errors
    postMock.mockRejectedValueOnce(new RelayError(409, { detail: "quota full" }, "quota full"));
    const actHook = renderHook(() => useSetSmartListActive("acctA"), { wrapper });
    await actHook.result.current
      .mutateAsync({ id: 11, active: true, opId: "act-bg", expectedUid: "uid-11" })
      .catch(() => {});
    await waitFor(() => expect(bgErrsHook.result.current).toHaveLength(3));
    expect((bgErrsHook.result.current[2].error as RelayError).message).toBe("quota full");

    clearSmartListBackgroundError(qc, "acctA");
    await waitFor(() => expect(bgErrsHook.result.current).toEqual([]));

    // 4. Eleven distinct queued CREATE conflicts preserve all 11 (none silently dropped),
    //    and an unrelated CREATE success does NOT clear an earlier failed CREATE's alert!
    for (let i = 1; i <= 11; i++) {
      postMock.mockRejectedValueOnce(
        new RelayError(409, { detail: `conflict-${i}` }, `conflict-${i}`),
      );
    }
    postMock.mockResolvedValueOnce({
      id: 99,
      uid: "u99",
      account_id: "acctA",
      name: "Unrelated OK",
      rules: { match: "all", rules: [] },
      created_at: null,
      updated_at: "2099-12-30T08:05:00",
      is_active: false,
    });
    for (let i = 1; i <= 11; i++) {
      await crtHook.result.current
        .mutateAsync({ opId: `bulk-${i}`, name: `Dup ${i}`, rules: { match: "all", rules: [] } })
        .catch(() => {});
    }
    await waitFor(() => expect(bgErrsHook.result.current).toHaveLength(11));
    expect((bgErrsHook.result.current[0].error as RelayError).message).toBe("conflict-1");
    expect((bgErrsHook.result.current[10].error as RelayError).message).toBe("conflict-11");

    // Unrelated successful CREATE preserves all 11 earlier conflicts
    await crtHook.result.current.mutateAsync({
      opId: "ok-unrelated",
      name: "Unrelated OK",
      rules: { match: "all", rules: [] },
    });
    expect(bgErrsHook.result.current).toHaveLength(11);

    // Retrying Dup 1 successfully clears ONLY conflict-1 (10 remain)
    postMock.mockResolvedValueOnce({
      id: 100,
      uid: "u100",
      account_id: "acctA",
      name: "Dup 1",
      rules: { match: "all", rules: [] },
      created_at: null,
      updated_at: "2099-12-30T08:05:01",
      is_active: false,
    });
    await crtHook.result.current.mutateAsync({
      opId: "retry-dup-1",
      name: "Dup 1",
      rules: { match: "all", rules: [] },
    });
    await waitFor(() => expect(bgErrsHook.result.current).toHaveLength(10));
    expect(bgErrsHook.result.current.map((e) => (e.error as RelayError).message)).not.toContain(
      "conflict-1",
    );
    clearSmartListBackgroundError(qc, "acctA");

    // 3. Online in-flight DELETE that loses connection mid-flight MUST NOT report isPaused=true
    let resolveInFlightDel!: (v: unknown) => void;
    deleteMock.mockImplementationOnce(() => new Promise((r) => { resolveInFlightDel = r; }));
    const delHook = renderHook(() => useDeleteSmartList("acctA"), { wrapper });
    const delPausedHook = renderHook(() => useSmartListOpPaused("delete", "del-wire"), {
      wrapper,
    });
    const delP = delHook.result.current.mutateAsync({
      id: 11,
      opId: "del-wire",
      deleteOfList: true,
      expectedUid: "uid-11",
    });
    await waitFor(() => expect(delHook.result.current.isPending).toBe(true));
    expect(delPausedHook.result.current).toBe(false);

    // Drop connection while DELETE is already in flight on the wire
    onlineManager.setOnline(false);
    expect(delPausedHook.result.current).toBe(false);
    expect(delHook.result.current.cancelPaused("acctA", "del-wire")).toBe(0);

    onlineManager.setOnline(true);
    resolveInFlightDel({ deleted: 11 });
    await delP;
  });
});

describe("resolveSmartList", () => {
  it("returns fan_ids when account_id matches and fan_ids is a valid integer array", async () => {
    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [10, 20], count: 2 });
    await expect(resolveSmartList(5, "acct1")).resolves.toEqual([10, 20]);
    expect(getMock).toHaveBeenCalledWith("/admin/smart-lists/5/resolve");
  });

  it("rejects missing, null, non-string, or array-valued account_id", async () => {
    getMock.mockResolvedValue({ list_id: 5, fan_ids: [10], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid account id/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: null, fan_ids: [10], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid account id/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: ["acct1"], fan_ids: [10], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid account id/i);
  });

  it("rejects mismatched account_id or mismatched list_id", async () => {
    getMock.mockResolvedValue({ list_id: 5, account_id: "acct2", fan_ids: [10], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/different account/i);

    getMock.mockResolvedValue({ list_id: 99, account_id: "acct1", fan_ids: [10], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/mismatched list id/i);
  });

  it("rejects missing, malformed, zero/negative/unsafe fan_ids, or inconsistent count", async () => {
    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", count: 0 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan list/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: "10", count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan list/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [10, "bad"], count: 2 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan id/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [0], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan id/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [-3], count: 1 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan id/i);

    getMock.mockResolvedValue({
      list_id: 5,
      account_id: "acct1",
      fan_ids: [Number.MAX_SAFE_INTEGER + 2],
      count: 1,
    });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan id/i);

    getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [10, 20], count: 5 });
    await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/inconsistent fan count/i);
  });

  it("preserves adjacent 19-digit Fansly snowflake strings without float64 precision loss", async () => {
    const sf1 = "7123456789012345601";
    const sf2 = "7123456789012345602";
    getMock.mockResolvedValue({
      list_id: 5,
      account_id: "fansly1",
      platform: "fansly",
      fan_ids: [sf1, sf2],
      count: 2,
    });
    const out = await resolveSmartList(5, "fansly1");
    expect(out).toEqual([sf1, sf2]);
    expect(out[0]).not.toBe(out[1]);
  });

  it("rejects leading-zero, negative, zero, oversized, and non-digit string fan_ids", async () => {
    for (const bad of ["0", "0123", "-5", " 123", "9223372036854775808", "1e10", true]) {
      getMock.mockResolvedValue({ list_id: 5, account_id: "acct1", fan_ids: [bad], count: 1 });
      await expect(resolveSmartList(5, "acct1")).rejects.toThrow(/invalid fan id/i);
    }
  });

  it("passes expected_uid query param and rejects mismatched uid responses on list ID reuse", async () => {
    getMock.mockResolvedValue({
      list_id: 3,
      uid: "uid-A",
      account_id: "acct1",
      fan_ids: [11],
      count: 1,
    });
    await expect(resolveSmartList(3, "acct1", "uid-A")).resolves.toEqual([11]);
    expect(getMock).toHaveBeenLastCalledWith("/admin/smart-lists/3/resolve?expected_uid=uid-A");

    getMock.mockResolvedValue({
      list_id: 3,
      uid: "uid-B",
      account_id: "acct1",
      fan_ids: [22],
      count: 1,
    });
    await expect(resolveSmartList(3, "acct1", "uid-A")).rejects.toThrow(/replaced or deleted/i);
  });
});
