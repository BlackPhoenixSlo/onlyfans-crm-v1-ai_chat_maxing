/**
 * useSmartListAudience — the mass composer's Smart-List include/exclude cluster,
 * lifted out of MassMessageComposer. These pin the behaviours a future edit
 * could silently break, and that decide WHO a mass send targets:
 *   • the query is disabled (null account) in all-models / compose-into-rule
 *     modes — segments are per-account and must not leak across a broadcast,
 *   • include and exclude are mutually exclusive (a list is one or the other),
 *   • resolveSmartLists() de-dupes across lists and short-circuits the empty set, and
 *   • picks reset when the account / all-models scope changes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

import type { SmartList } from "@/hooks/useSmartLists";
import type { FanId } from "@/lib/fanId";

// Hoisted so the vi.mock factory can reference them (vitest lifts mocks above
// imports). The hook composes useSmartLists (query) + resolveSmartList (expand).
const { useSmartListsMock, resolveSmartListMock } = vi.hoisted(() => ({
  useSmartListsMock: vi.fn(),
  resolveSmartListMock: vi.fn(),
}));

vi.mock("@/hooks/useSmartLists", () => ({
  useSmartLists: (accountId: string | null) => useSmartListsMock(accountId),
  resolveSmartList: (id: number, accountId?: string, expectedUid?: string | null) =>
    resolveSmartListMock(id, accountId, expectedUid),
}));

import { resolveSmartLists, useSmartListAudience } from "@/hooks/useSmartListAudience";

const seg = (id: number, name: string, uid?: string): SmartList => ({
  id, uid, account_id: "acct1", name,
  rules: { match: "all", rules: [] }, created_at: null, updated_at: null,
});
const SAMPLE = [seg(1, "Whales"), seg(2, "Lapsed")];
const RESOLVE_MAP: Record<number, FanId[]> = { 1: [10, 11, 12], 2: [12, 13] };

afterEach(() => {
  cleanup();
  useSmartListsMock.mockReset();
  resolveSmartListMock.mockReset();
});

function render(props: {
  accountId: string | null;
  allModels: boolean;
  composeMode: boolean;
  platform?: string | null;
}) {
  useSmartListsMock.mockReturnValue({ data: SAMPLE });
  resolveSmartListMock.mockImplementation(async (id: number) => RESOLVE_MAP[id] ?? []);
  return renderHook(
    (p: typeof props) =>
      useSmartListAudience(p.accountId, {
        allModels: p.allModels,
        composeMode: p.composeMode,
        platform: p.platform,
      }),
    { initialProps: props },
  );
}

describe("useSmartListAudience", () => {
  it("disables the query (null account) in all-models and compose-into-rule modes", () => {
    render({ accountId: "acct1", allModels: false, composeMode: false });
    expect(useSmartListsMock).toHaveBeenLastCalledWith("acct1");

    render({ accountId: "acct1", allModels: true, composeMode: false });
    expect(useSmartListsMock).toHaveBeenLastCalledWith(null);

    render({ accountId: "acct1", allModels: false, composeMode: true });
    expect(useSmartListsMock).toHaveBeenLastCalledWith(null);
  });

  it("keeps include and exclude mutually exclusive", () => {
    const { result } = render({ accountId: "acct1", allModels: false, composeMode: false });

    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([1]);
    expect([...result.current.exclude]).toEqual([]);

    // Excluding a list already included moves it across, not into both.
    act(() => result.current.toggleExclude(1));
    expect([...result.current.include]).toEqual([]);
    expect([...result.current.exclude]).toEqual([1]);

    // And back the other way.
    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([1]);
    expect([...result.current.exclude]).toEqual([]);

    // A second toggle removes it entirely.
    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([]);
  });

  it("resolveSmartLists() de-dupes across lists and short-circuits the empty set", async () => {
    resolveSmartListMock.mockImplementation(async (id: number) => RESOLVE_MAP[id] ?? []);

    expect(await resolveSmartLists([1, 2], "acct1", { 2: "uid-2" })).toEqual([10, 11, 12, 13]);
    expect(resolveSmartListMock).toHaveBeenCalledTimes(2);
    expect(resolveSmartListMock).toHaveBeenCalledWith(1, "acct1", undefined);
    expect(resolveSmartListMock).toHaveBeenCalledWith(2, "acct1", "uid-2");

    resolveSmartListMock.mockClear();
    expect(await resolveSmartLists([], "acct1")).toEqual([]);
    expect(resolveSmartListMock).not.toHaveBeenCalled();
  });

  it("preserves distinct adjacent 19-digit snowflake strings when deduplicating across lists", async () => {
    const sf1 = "7123456789012345601";
    const sf2 = "7123456789012345602";
    resolveSmartListMock.mockImplementation(async (id: number) => (id === 1 ? [sf1] : [sf1, sf2]));
    expect(await resolveSmartLists([1, 2], "acct1")).toEqual([sf1, sf2]);
  });

  it("disables Smart Lists on Fansly accounts", async () => {
    const { result, rerender } = render({
      accountId: "acct1", allModels: false, composeMode: false, platform: "onlyfans",
    });
    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([1]);

    rerender({ accountId: "fansly1", allModels: false, composeMode: false, platform: "fansly" });
    expect(useSmartListsMock).toHaveBeenLastCalledWith(null);
    expect(result.current.lists).toEqual([]);
    expect([...result.current.include]).toEqual([]);

    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([]);
  });

  it("resets picks when the account or all-models scope changes", () => {
    const { result, rerender } = render({ accountId: "acct1", allModels: false, composeMode: false });

    act(() => result.current.toggleInclude(1));
    expect([...result.current.include]).toEqual([1]);

    rerender({ accountId: "acct2", allModels: false, composeMode: false });
    expect([...result.current.include]).toEqual([]);
    expect([...result.current.exclude]).toEqual([]);

    act(() => result.current.toggleExclude(2));
    expect([...result.current.exclude]).toEqual([2]);

    rerender({ accountId: "acct2", allModels: true, composeMode: false });
    expect([...result.current.exclude]).toEqual([]);
  });

  it("freezes selected list uid at pick time even if list ID is reused later", async () => {
    useSmartListsMock.mockReturnValue({ data: [seg(3, "OrigFan11", "uid-A")] });
    resolveSmartListMock.mockResolvedValue([11]);
    const { result, rerender } = renderHook(
      (p: { accountId: string }) =>
        useSmartListAudience(p.accountId, { allModels: false, composeMode: false }),
      { initialProps: { accountId: "acct1" } },
    );

    act(() => result.current.toggleInclude(3));
    expect(result.current.selectedUids.get(3)).toBe("uid-A");

    // Simulate list 3 being deleted and ID 3 reused with a different UID on refetch
    useSmartListsMock.mockReturnValue({ data: [seg(3, "ReusedFan22", "uid-B")] });
    rerender({ accountId: "acct1" });

    expect(result.current.selectedUids.get(3)).toBe("uid-A");
  });
});
