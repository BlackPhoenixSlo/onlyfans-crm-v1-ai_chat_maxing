// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

const {
  useSmartListsPageMock,
  createAsyncMock,
  createCancelPausedMock,
  updateAsyncMock,
  updateCancelPausedMock,
  deleteAsyncMock,
  deleteCancelPausedMock,
  setActiveAsyncMock,
  previewAsyncMock,
  useRosterStatusMock,
  refreshRosterAsyncMock,
  useSmartListOpPausedMock,
  useSmartListBackgroundErrorsMock,
  setSmartListOpObservedMock,
  clearSmartListBackgroundErrorMock,
  nextSmartListSeqMock,
} = vi.hoisted(() => {
  let seq = 0;
  return {
    useSmartListsPageMock: vi.fn(),
    createAsyncMock: vi.fn(),
    createCancelPausedMock: vi.fn(),
    updateAsyncMock: vi.fn(),
    updateCancelPausedMock: vi.fn(),
    deleteAsyncMock: vi.fn(),
    deleteCancelPausedMock: vi.fn(),
    setActiveAsyncMock: vi.fn(),
    previewAsyncMock: vi.fn(),
    useRosterStatusMock: vi.fn(),
    refreshRosterAsyncMock: vi.fn(),
    useSmartListOpPausedMock: vi.fn(),
    useSmartListBackgroundErrorsMock: vi.fn(),
    setSmartListOpObservedMock: vi.fn(),
    clearSmartListBackgroundErrorMock: vi.fn(),
    nextSmartListSeqMock: vi.fn(() => ++seq),
  };
});

vi.mock("@/hooks/useSmartLists", () => ({
  useSmartListsPage: (accountId: string | null) => useSmartListsPageMock(accountId),
  useCreateSmartList: () => ({
    mutateAsync: createAsyncMock,
    cancelPaused: createCancelPausedMock,
    isPending: false,
    isPaused: false,
  }),
  useUpdateSmartList: () => ({
    mutateAsync: updateAsyncMock,
    cancelPaused: updateCancelPausedMock,
    isPending: false,
    isPaused: false,
  }),
  useDeleteSmartList: () => ({
    mutateAsync: deleteAsyncMock,
    cancelPaused: deleteCancelPausedMock,
    isPending: false,
    isPaused: false,
  }),
  useSetSmartListActive: () => ({ mutateAsync: setActiveAsyncMock, isPending: false }),
  usePreviewSmartList: () => ({ mutateAsync: previewAsyncMock, isPending: false }),
  useRosterStatus: (accountId: string | null) => useRosterStatusMock(accountId),
  useRefreshRoster: () => ({ mutateAsync: refreshRosterAsyncMock, isPending: false }),
  useSmartListOpPaused: (kind: string, opId: string | null) =>
    useSmartListOpPausedMock(kind, opId),
  useSmartListBackgroundErrors: (accountId: string | null) =>
    useSmartListBackgroundErrorsMock(accountId),
  setSmartListOpObserved: (...args: unknown[]) => setSmartListOpObservedMock(...args),
  clearSmartListBackgroundError: (...args: unknown[]) =>
    clearSmartListBackgroundErrorMock(...args),
  nextSmartListSeq: () => nextSmartListSeqMock(),
  normalizeSmartListName: (name: string | null | undefined) =>
    String(name ?? "")
      .replace(/\p{Cf}/gu, "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase(),
}));

import SmartListsTab from "./SmartListsTab";
import type { SmartList, SmartListsPage } from "@/hooks/useSmartLists";
import { RelayError } from "@/lib/relay";

const BASE_LISTS: SmartList[] = [
  {
    id: 1,
    uid: "uid-1",
    account_id: "acct1",
    name: "Whales",
    rules: { match: "all", rules: [{ field: "lifetime_spend", op: ">=", value: 10000 }] },
    created_at: null,
    updated_at: null,
    is_active: false,
    of_list_id: null,
    sync_state: null,
    sync_error: null,
    synced_at: null,
    member_count: null,
  },
  {
    id: 2,
    uid: "uid-2",
    account_id: "acct1",
    name: "Active only",
    rules: { match: "all", rules: [{ field: "status", op: "==", value: "active" }] },
    created_at: null,
    updated_at: null,
    is_active: true,
    of_list_id: 88,
    sync_state: "ok",
    sync_error: null,
    synced_at: "2026-12-30T05:00:00",
    member_count: 42,
  },
];

function mockPage(overrides: Partial<SmartListsPage> = {}) {
  useSmartListsPageMock.mockReturnValue({
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    data: {
      lists: BASE_LISTS,
      platform: "onlyfans",
      max_active: 10,
      active_count: 1,
      sync_supported: true,
      ...overrides,
    },
  });
}

function renderTab(
  accountId: string | null = "acct1",
  props: { creatorName?: string | null; accountPlatform?: string | null } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <SmartListsTab accountId={accountId} {...props} />
    </QueryClientProvider>,
  );
}

describe("SmartListsTab", () => {
  beforeEach(() => {
    useSmartListsPageMock.mockReset();
    createAsyncMock.mockReset().mockResolvedValue({});
    createCancelPausedMock.mockReset();
    updateAsyncMock.mockReset().mockResolvedValue({});
    updateCancelPausedMock.mockReset();
    deleteAsyncMock.mockReset().mockResolvedValue({});
    deleteCancelPausedMock.mockReset();
    useSmartListOpPausedMock.mockReset().mockReturnValue(false);
    useSmartListBackgroundErrorsMock.mockReset().mockReturnValue([]);
    setSmartListOpObservedMock.mockReset();
    clearSmartListBackgroundErrorMock.mockReset();
    setActiveAsyncMock.mockReset().mockResolvedValue({});
    previewAsyncMock
      .mockReset()
      .mockResolvedValue({ count: 5, total_fans: 20, roster_fresh: true, sample: [] });
    useRosterStatusMock.mockReset().mockReturnValue({
      data: {
        account_id: "acct1",
        platform: "onlyfans",
        fresh: true,
        crawled_at: "2026-12-30T06:00:00",
        age_seconds: 60,
        last_crawl_was_empty: false,
        active_count: 120,
        total_snapshot_count: 150,
        in_progress: false,
      },
    });
    refreshRosterAsyncMock.mockReset().mockResolvedValue({ roster: "crawled", listed: 120 });
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    cleanup();
  });

  it("renders table with quota counter, sync badges, search filter, and roster refresh", async () => {
    mockPage({ active_count: 3, max_active: 10 });
    renderTab("acct1", { creatorName: "Mary" });

    expect(screen.getByText("3 / 10 lists syncing to OnlyFans")).toBeTruthy();
    expect(screen.getByText("Roster fresh")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Smart lists" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "List name",
      "Criteria",
      "Incl. expired",
      "Fans",
      "Actions",
    ]);

    const whalesRow = screen.getByText("Whales").closest("tr")!;
    expect(within(whalesRow).getByText("Includes")).toBeTruthy();
    const activeRow = screen.getByText("Active only").closest("tr")!;
    expect(within(activeRow).getByText("Excludes")).toBeTruthy();
    expect(within(activeRow).getByText("synced")).toBeTruthy();
    expect(within(activeRow).getByText("42")).toBeTruthy();

    // Search filters rows and clears
    const search = screen.getByPlaceholderText("Search list name") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "wha" } });
    expect(screen.queryByText("Active only")).toBeNull();
    expect(screen.getByText("Whales")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("Active only")).toBeTruthy();

    // Refresh roster button hits crawl endpoint with explicit origin accountId
    fireEvent.click(screen.getByRole("button", { name: /Refresh roster/i }));
    await waitFor(() =>
      expect(refreshRosterAsyncMock).toHaveBeenCalledWith({ accountId: "acct1" }),
    );
  });

  it("runs 2-step create flow (picker -> editor) with live preview and saves rules", async () => {
    mockPage();
    renderTab("acct1", { creatorName: "Mary" });

    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    const picker = screen.getByRole("dialog", { name: "Create smart list for Mary" });
    expect(within(picker).getByRole("button", { name: /Segment by total spend/ })).toBeTruthy();
    fireEvent.click(within(picker).getByRole("button", { name: /Start from scratch/ }));

    const dlg = screen.getByRole("dialog", { name: "Create smart list for Mary" });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    expect(within(dlg).getByRole("alert").textContent).toBe("This is a required field");

    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: " Big spenders " },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Preview count" }));
    await waitFor(() =>
      expect(within(dlg).getByText(/\/ 20 fans match/)).toBeTruthy(),
    );

    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() =>
      expect(createAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          name: "Big spenders",
          rules: {
            match: "all",
            rules: [{ field: "lifetime_spend", op: ">=", value: 10000 }],
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("drops stale preview results when rules change before the preview promise resolves", async () => {
    let resolveFirst!: (v: unknown) => void;
    previewAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveFirst = r; }),
    );
    mockPage();
    renderTab("acct1");

    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    const dlg = screen.getByRole("dialog", { name: "Create smart list" });

    fireEvent.click(within(dlg).getByRole("button", { name: "Preview count" }));
    // Edit rule BEFORE first preview resolves -> bumps rev
    fireEvent.change(within(dlg).getByLabelText("Value"), { target: { value: "250" } });
    resolveFirst({ count: 99, total_fans: 100, sample: [] });

    await waitFor(() => expect(previewAsyncMock).toHaveBeenCalledTimes(1));
    expect(within(dlg).queryByText(/\/ 100 fans match/)).toBeNull();
  });

  it("populates editor from grouped presets panel", async () => {
    mockPage();
    renderTab("acct1");

    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    fireEvent.click(screen.getByText("Expiring soon"));
    const dlg = screen.getByRole("dialog", { name: "Create smart list" });
    expect((within(dlg).getByLabelText("Smart list name") as HTMLInputElement).value).toBe(
      "Expiring soon",
    );
    expect(
      within(dlg)
        .getAllByRole("combobox", { name: "Condition" })
        .map((el) => (el as HTMLSelectElement).value),
    ).toEqual(["expires_at", "renew"]);
  });

  it("handles sync activate/deactivate, syncing lock, retry sync, and delete with OF checkbox + expectedUid", async () => {
    mockPage({
      lists: [
        BASE_LISTS[0],
        BASE_LISTS[1],
        {
          ...BASE_LISTS[0],
          id: 3,
          uid: "uid-3",
          name: "In Flight",
          is_active: true,
          sync_state: "syncing",
        },
        {
          ...BASE_LISTS[0],
          id: 4,
          uid: "uid-4",
          name: "Errored",
          is_active: true,
          sync_state: "error",
          sync_error: "429 rate limited",
        },
      ],
      active_count: 3,
      max_active: 10,
    });
    renderTab("acct1");

    // Sync Whales passes expectedUid, opId, and accountId
    fireEvent.click(screen.getByRole("button", { name: "Sync Whales" }));
    await waitFor(() =>
      expect(setActiveAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 1,
          active: true,
          expectedUid: "uid-1",
        }),
      ),
    );

    // Syncing row locks Sync, Edit, and Delete
    expect((screen.getByRole("button", { name: "Stop syncing In Flight" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Edit In Flight" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Delete In Flight" }) as HTMLButtonElement).disabled).toBe(true);

    // Errored row offers Retry sync
    expect(screen.getByText("429 rate limited")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry sync Errored" }));
    await waitFor(() =>
      expect(setActiveAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 4,
          active: true,
          expectedUid: "uid-4",
        }),
      ),
    );

    // Delete Active only with OF list checkbox ticked passes deleteOfList: true + expectedUid
    fireEvent.click(screen.getByRole("button", { name: "Delete Active only" }));
    const delDlg = screen.getByRole("dialog", { name: "Delete smart list?" });
    fireEvent.click(within(delDlg).getByLabelText("Also delete the OnlyFans list"));
    fireEvent.click(within(delDlg).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(deleteAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 2,
          deleteOfList: true,
          expectedUid: "uid-2",
        }),
      ),
    );
  });

  it("gates Fansly: disables sync, hides OF delete checkbox, disables unsupported fields & presets, and starts scratch with valid Fansly rule", async () => {
    mockPage({
      platform: "fansly",
      sync_supported: false,
      max_active: 10,
      active_count: 0,
      lists: [
        {
          id: 10,
          uid: "fn-10",
          account_id: "fn1",
          name: "Fansly Active",
          rules: { match: "all", rules: [{ field: "status", op: "==", value: "active" }] },
          created_at: null,
          updated_at: null,
          is_active: false,
          of_list_id: 99,
          sync_state: null,
          sync_error: null,
          synced_at: null,
          member_count: null,
        },
      ],
    });
    renderTab("fn1", { accountPlatform: "fansly" });

    expect(screen.getByText(/OnlyFans list sync isn't available on Fansly/i)).toBeTruthy();
    expect(screen.queryByText(/mass messages/i)).toBeNull();
    expect(screen.queryByText(/lists syncing to OnlyFans/)).toBeNull();

    // Sync button disabled on Fansly
    const syncBtn = screen.getByRole("button", { name: "Sync Fansly Active" }) as HTMLButtonElement;
    expect(syncBtn.disabled).toBe(true);

    // Delete modal hides "Also delete the OnlyFans list" checkbox even if of_list_id is non-null
    fireEvent.click(screen.getByRole("button", { name: "Delete Fansly Active" }));
    const delDlg = screen.getByRole("dialog", { name: "Delete smart list?" });
    expect(within(delDlg).queryByLabelText("Also delete the OnlyFans list")).toBeNull();
    fireEvent.click(within(delDlg).getByRole("button", { name: "Cancel" }));

    // Presets panel disables spend/renewal presets on Fansly while enabling chat presets
    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    expect((screen.getByText("Expiring soon").closest("button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText("Whales").closest("button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText("Waiting on reply").closest("button") as HTMLButtonElement).disabled).toBe(false);

    // Start from scratch on Fansly initializes a Fansly-valid rule & disables held fields in dropdown
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    const picker = screen.getByRole("dialog", { name: "Create smart list" });
    expect((within(picker).getByRole("button", { name: /Segment by total spend/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(picker).getByRole("button", { name: /Start from scratch/ }));

    const dlg = screen.getByRole("dialog", { name: "Create smart list" });
    const condSelect = within(dlg).getByRole("combobox", { name: "Condition" }) as HTMLSelectElement;
    expect(condSelect.value).toBe("last_active_days");
    expect(condSelect.className).toContain("max-w-full");
    expect(condSelect.className).toContain("min-w-0");
    expect(condSelect.className).toContain("w-full");
    const opts = Array.from(condSelect.querySelectorAll("option"));
    expect(opts.find((o) => o.value === "lifetime_spend")?.disabled).toBe(true);
    expect(opts.find((o) => o.value === "last_online_at")?.disabled).toBe(true);
    expect(opts.find((o) => o.value === "tag")?.disabled).toBe(false);
    expect(opts.find((o) => o.value === "status")?.disabled).toBe(false);
    expect((within(dlg).getByRole("button", { name: "Preview count" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("renders corrupt smart lists without crashing and blocks Save until Replace rules is clicked", () => {
    mockPage({
      lists: [
        {
          id: 99,
          uid: "uid-bad",
          account_id: "acct1",
          name: "Broken List",
          rules: null,
          rules_corrupt: true,
          created_at: null,
          updated_at: null,
          is_active: true,
          sync_state: "error",
          sync_error: "corrupt rules",
        },
        BASE_LISTS[0],
      ],
      active_count: 1,
    });

    renderTab("acct1");
    expect(screen.getByText("Broken List")).toBeTruthy();
    expect(screen.getByText("invalid")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry sync Broken List" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit Broken List" }));
    const dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    const saveBtn = within(dlg).getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    fireEvent.click(within(dlg).getByRole("button", { name: "Replace rules" }));
    expect(saveBtn.disabled).toBe(false);
  });

  it("sends a name-only PATCH when rules are edited and reverted, or when renaming a v2 org/30d/$99.49 list", async () => {
    const v2Rules = {
      match: "all" as const,
      rules: [
        {
          field: "total_spend" as const,
          scope: "org" as const,
          timeframe: "30d" as const,
          op: ">=" as const,
          value: 9949,
        },
      ],
    };
    mockPage({
      lists: [
        {
          id: 7,
          uid: "uid-7",
          account_id: "acct1",
          name: "Org 30d Whales",
          rules: v2Rules,
          created_at: null,
          updated_at: null,
          is_active: false,
        },
      ],
      active_count: 0,
    });

    renderTab("acct1");
    expect(screen.getByText(/\[agency\]/)).toBeTruthy();
    expect(screen.getByText(/last 30 days/)).toBeTruthy();
    expect(screen.getByText(/\$99\.49/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit Org 30d Whales" }));
    const dlg = screen.getByRole("dialog", { name: "Edit smart list" });

    // Edit value and revert back to exact original value
    const valInput = within(dlg).getByLabelText("Value");
    fireEvent.change(valInput, { target: { value: "250" } });
    fireEvent.change(valInput, { target: { value: "99.49" } });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Org 30d Renamed" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(updateAsyncMock).toHaveBeenCalledTimes(1));
    expect(updateAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acct1",
        id: 7,
        name: "Org 30d Renamed",
        expectedUid: "uid-7",
      }),
    );
  });

  it("preserves sub-cent thresholds on match toggle and permits rename-only save on fractional ignored_ppvs", async () => {
    const subCentList: SmartList = {
      id: 11,
      uid: "uid-11",
      account_id: "acct1",
      name: "Sub-cent",
      rules: {
        match: "all",
        rules: [
          { field: "total_spend", op: ">=", value: 9949.1, scope: "creator", timeframe: "all" },
        ],
      },
      created_at: null,
      updated_at: null,
      is_active: false,
    };
    const fracCountList: SmartList = {
      id: 12,
      uid: "uid-12",
      account_id: "acct1",
      name: "Frac PPV",
      rules: {
        match: "all",
        rules: [{ field: "ignored_ppvs", op: ">=", value: 2.5 }],
      },
      created_at: null,
      updated_at: null,
      is_active: false,
    };
    mockPage({ lists: [subCentList, fracCountList], active_count: 0 });
    renderTab("acct1");

    // Toggling match mode must keep 9949.1 cents verbatim (no rounding to 9949)
    fireEvent.click(screen.getByRole("button", { name: "Edit Sub-cent" }));
    let dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    fireEvent.click(within(dlg).getByLabelText("Match any condition"));
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updateAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 11,
          name: "Sub-cent",
          rules: {
            match: "any",
            rules: [
              { field: "total_spend", op: ">=", value: 9949.1, scope: "creator", timeframe: "all" },
            ],
          },
          expectedUid: "uid-11",
        }),
      ),
    );

    // Renaming a list with ignored_ppvs >= 2.5 succeeds with name-only PATCH
    updateAsyncMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Edit Frac PPV" }));
    dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Frac PPV Renamed" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updateAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 12,
          name: "Frac PPV Renamed",
          expectedUid: "uid-12",
        }),
      ),
    );
  });

  it("ignores delayed save completion from an older draft after A->B->A switch and keeps newer 409 save errors intact when an older preview finishes", async () => {
    let resolveSlowSave!: (v: unknown) => void;
    createAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveSlowSave = r; }),
    );
    mockPage();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );

    // Start slow save on acct1
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    let dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "First draft" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(createAsyncMock).toHaveBeenCalledTimes(1));

    // Switch acct1 -> acct2 -> acct1 and open a fresh unsaved draft
    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct2" />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Newer unsaved draft" },
    });

    // Old save resolves now — must NOT close the newer draft!
    await act(async () => {
      resolveSlowSave({ id: 99, account_id: "acct1" });
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog", { name: "Create smart list" })).toBeTruthy();
    expect((within(dlg).getByLabelText("Smart list name") as HTMLInputElement).value).toBe(
      "Newer unsaved draft",
    );

    // Now test delayed preview resolving AFTER a 409 save error on the same editor
    let resolveSlowPreview!: (v: unknown) => void;
    previewAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveSlowPreview = r; }),
    );
    createAsyncMock.mockRejectedValueOnce(
      new RelayError(409, { detail: "this smart list is syncing" }, "conflict"),
    );

    fireEvent.click(within(dlg).getByRole("button", { name: "Preview count" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() =>
      expect(within(dlg).getByRole("alert").textContent).toBe("this smart list is syncing"),
    );

    // Delayed preview resolves — must NOT clear the 409 error!
    await act(async () => {
      resolveSlowPreview({ count: 12, total_fans: 50, sample: [] });
      await Promise.resolve();
    });
    expect(within(dlg).getByRole("alert").textContent).toBe("this smart list is syncing");
    expect(within(dlg).queryByText(/\/ 50 fans match/)).toBeNull();
  });

  it("moves focus into modal on open, traps Tab/Shift+Tab, disables editor inputs during save, and blocks duplicate A ops across A->C->A", async () => {
    let resolveSlowActA!: (v: unknown) => void;
    let resolveSlowSave!: (v: unknown) => void;
    setActiveAsyncMock
      .mockImplementationOnce(() => new Promise((r) => { resolveSlowActA = r; }))
      .mockResolvedValueOnce({ id: 33, account_id: "acctC" });
    updateAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveSlowSave = r; }),
    );
    mockPage();

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );

    // 1. Opening modal moves focus inside dialog and traps focus from background buttons
    const createBtn = screen.getByRole("button", { name: "Create list" });
    createBtn.focus();
    fireEvent.click(createBtn);
    const picker = screen.getByRole("dialog", { name: "Create smart list" });
    expect(picker.contains(document.activeElement)).toBe(true);

    // Attempting to focus background Sync button pulls focus back inside modal
    const bgSyncBtn = screen.getByRole("button", { name: "Sync Whales" });
    fireEvent.focusIn(bgSyncBtn);
    expect(picker.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));

    // 2. Pending save disables editor inputs AND blocks Escape/Close/Cancel dismissal
    fireEvent.click(screen.getByRole("button", { name: "Edit Whales" }));
    const editDlg = screen.getByRole("dialog", { name: "Edit smart list" });
    const nameInput = within(editDlg).getByLabelText("Smart list name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Queued name" } });
    fireEvent.click(within(editDlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(nameInput.matches(":disabled")).toBe(true));
    expect((within(editDlg).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(editDlg).getByRole("button", { name: "Close" }) as HTMLButtonElement).disabled).toBe(true);
    // Pressing Escape while saving must NOT dismiss the modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Edit smart list" })).toBeTruthy();
    // Even a synthetic change event while busy must be ignored
    fireEvent.change(nameInput, { target: { value: "Later name" } });
    expect(nameInput.value).toBe("Queued name");
    await act(async () => {
      resolveSlowSave({ id: 1, account_id: "acct1" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 3. Start sync on acct1 -> Edit/Delete/Sync locked on acct1; complete sync on acctC; return -> acct1 still locked!
    fireEvent.click(screen.getByRole("button", { name: "Sync Whales" }));
    await waitFor(() => expect(setActiveAsyncMock).toHaveBeenCalledTimes(1));
    expect((screen.getByRole("button", { name: "Edit Whales" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Delete Whales" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acctC" />
      </QueryClientProvider>,
    );
    const syncOnC = screen.getByRole("button", { name: "Sync Whales" }) as HTMLButtonElement;
    expect(syncOnC.disabled).toBe(false);
    fireEvent.click(syncOnC);
    await waitFor(() => expect(setActiveAsyncMock).toHaveBeenCalledTimes(2));

    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );
    const syncBackOnA = screen.getByRole("button", { name: "Sync Whales" }) as HTMLButtonElement;
    expect(syncBackOnA.disabled).toBe(true);
    fireEvent.click(syncBackOnA);
    expect(setActiveAsyncMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSlowActA({ id: 1, account_id: "acct1" });
      await Promise.resolve();
    });
    await waitFor(() => expect(syncBackOnA.disabled).toBe(false));

    // 4. Picker -> Editor -> Escape restores focus to the Create list trigger (not BODY)
    createBtn.focus();
    fireEvent.click(createBtn);
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    expect(screen.getByRole("dialog", { name: "Create smart list" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(createBtn);

    // 5. OnlyFans delete checkbox is disabled while DELETE is in flight
    let resolveSlowDel!: (v: unknown) => void;
    deleteAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveSlowDel = r; }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete Active only" }));
    const delDlg = screen.getByRole("dialog", { name: "Delete smart list?" });
    const checkbox = within(delDlg).getByLabelText(
      "Also delete the OnlyFans list",
    ) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    fireEvent.click(within(delDlg).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(checkbox.disabled).toBe(true));
    // Synthetic uncheck while deleting must keep checked=true
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    await act(async () => {
      resolveSlowDel({ deleted: 2 });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("blocks stale overwrites when another tab updates the list, allows Reload latest, and keeps offline saves dismissible", async () => {
    const initialRow: SmartList = {
      id: 11,
      uid: "uid-11",
      account_id: "acct1",
      name: "Sub-cent",
      rules: {
        match: "all",
        rules: [
          { field: "total_spend", op: ">=", value: 9949.1, scope: "creator", timeframe: "all" },
        ],
      },
      created_at: null,
      updated_at: "2026-12-30T08:15:02",
      is_active: false,
    };
    const updatedRow: SmartList = {
      ...initialRow,
      rules: {
        match: "all",
        rules: [
          { field: "total_spend", op: ">=", value: 50000, scope: "creator", timeframe: "all" },
        ],
      },
      updated_at: "2026-12-30T08:15:05",
    };
    mockPage({ lists: [initialRow], active_count: 0 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );

    // 1. Open editor on $99.491, then background poll delivers Tab B's $500 update
    fireEvent.click(screen.getByRole("button", { name: "Edit Sub-cent" }));
    let dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    mockPage({ lists: [updatedRow], active_count: 0 });
    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );

    expect(within(dlg).getByText(/updated elsewhere/i)).toBeTruthy();
    expect((within(dlg).getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);

    // Reload latest loads $500 and re-enables Save with updated expectedUpdatedAt
    fireEvent.click(within(dlg).getByRole("button", { name: "Reload latest" }));
    dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    expect((within(dlg).getByLabelText("Value") as HTMLInputElement).value).toBe("500");
    fireEvent.click(within(dlg).getByLabelText("Match any condition"));
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updateAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acct1",
          id: 11,
          name: "Sub-cent",
          rules: {
            match: "any",
            rules: [
              { field: "total_spend", op: ">=", value: 50000, scope: "creator", timeframe: "all" },
            ],
          },
          expectedUid: "uid-11",
          expectedUpdatedAt: "2026-12-30T08:15:05",
        }),
      ),
    );

    // 2. Offline paused save offers Cancel save vs Close (stays queued) and surfaces 409 on page banner if dismissed
    let rejectQueuedPatch!: (err: unknown) => void;
    updateAsyncMock.mockImplementationOnce(
      () => new Promise((_r, rej) => { rejectQueuedPatch = rej; }),
    );
    useSmartListOpPausedMock.mockImplementation(
      (kind: string, opId: string | null) => Boolean(opId && (kind === "update" || kind === "delete")),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Sub-cent" }));
    dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Offline edit" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(within(dlg).getByRole("button", { name: "Queued offline…" })).toBeTruthy(),
    );
    expect(within(dlg).getByRole("button", { name: "Cancel save" })).toBeTruthy();
    expect(within(dlg).getByRole("button", { name: "Close (stays queued)" })).toBeTruthy();
    expect((within(dlg).getByRole("button", { name: "Close" }) as HTMLButtonElement).disabled).toBe(false);
    // Dismiss keeping it queued, then simulate 409 rejection on reconnect
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => {
      rejectQueuedPatch(
        new RelayError(409, { detail: "this smart list was updated elsewhere" }, "conflict"),
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "this smart list was updated elsewhere",
      ),
    );
    // Successful same-tab retry clears the stale dismissed-save 409 banner
    useSmartListOpPausedMock.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Edit Sub-cent" }));
    dlg = screen.getByRole("dialog", { name: "Edit smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Retried OK" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();

    // 3. Offline paused DELETE Cancel calls cancelPaused with the specific opId
    useSmartListOpPausedMock.mockImplementation(
      (kind: string, opId: string | null) => Boolean(opId && kind === "delete"),
    );
    deleteAsyncMock.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Delete Sub-cent" }));
    const delDlg = screen.getByRole("dialog", { name: "Delete smart list?" });
    fireEvent.click(within(delDlg).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(within(delDlg).getByRole("button", { name: "Queued offline…" })).toBeTruthy(),
    );
    fireEvent.click(within(delDlg).getByRole("button", { name: "Cancel" }));
    expect(deleteCancelPausedMock).toHaveBeenCalledWith("acct1", expect.any(String));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 4. In-flight online DELETE that loses connectivity keeps Cancel disabled (isOpPaused=false)
    let resolveWireDel!: (v: unknown) => void;
    deleteAsyncMock.mockImplementationOnce(
      () => new Promise((r) => { resolveWireDel = r; }),
    );
    useSmartListOpPausedMock.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete Sub-cent" }));
    const delDlg2 = screen.getByRole("dialog", { name: "Delete smart list?" });
    fireEvent.click(within(delDlg2).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(within(delDlg2).getByRole("button", { name: "Deleting…" })).toBeTruthy(),
    );
    await act(async () => {
      onlineManager.setOnline(false);
    });
    expect((within(delDlg2).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(delDlg2).getByRole("button", { name: "Close" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      resolveWireDel({ deleted: 11 });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 5. Multiple persisted background errors ALL render visibly (no overwrite)
    useSmartListBackgroundErrorsMock.mockReturnValue([
      {
        id: "bg-1",
        seq: 1,
        error: new RelayError(409, { detail: "first queued create conflict" }, "conflict 1"),
        fallback: "Unable to create smart list. Try again.",
      },
      {
        id: "bg-2",
        seq: 2,
        error: new RelayError(409, { detail: "second queued create conflict" }, "conflict 2"),
        fallback: "Unable to create smart list. Try again.",
      },
    ]);
    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
      "first queued create conflict",
      "second queued create conflict",
    ]);

    // 6. Local Sync 409 is NOT overwritten by an unrelated dismissed CREATE 409,
    //    and older CREATE 200 never clears a newer same-name CREATE 409, while
    //    a newer retry with collapsed internal whitespace DOES clear it!
    useSmartListBackgroundErrorsMock.mockReturnValue([]);
    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );
    setActiveAsyncMock.mockRejectedValueOnce(
      new RelayError(409, { detail: "syncing lock conflict" }, "sync-409"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync Sub-cent" }));
    await waitFor(() =>
      expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
        "syncing lock conflict",
      ]),
    );

    // Queue CREATE #1 ("Loyal  Fans") offline, dismiss keeping queued, then queue CREATE #2 ("Loyal  Fans")
    let resolveOlderCreate!: (v: unknown) => void;
    let rejectNewerCreate!: (err: unknown) => void;
    createAsyncMock
      .mockImplementationOnce(() => new Promise((r) => { resolveOlderCreate = r; }))
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectNewerCreate = rej; }));
    useSmartListOpPausedMock.mockImplementation(
      (kind: string, opId: string | null) => Boolean(opId && kind === "create"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Loyal  Fans" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(createAsyncMock).toHaveBeenCalledTimes(1));
    fireEvent.click(within(dlg).getByRole("button", { name: "Close (stays queued)" }));

    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Loyal  Fans" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(createAsyncMock).toHaveBeenCalledTimes(2));
    fireEvent.click(within(dlg).getByRole("button", { name: "Close (stays queued)" }));

    // Newer CREATE rejects 409 -> BOTH Sync 409 and CREATE 409 are visible!
    await act(async () => {
      rejectNewerCreate(
        new RelayError(409, { detail: "a smart list named 'Loyal  Fans' already exists" }, "dup-409"),
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
        "syncing lock conflict",
        "a smart list named 'Loyal  Fans' already exists",
      ]),
    );

    // Older CREATE 200 settles AFTER newer 409 -> MUST preserve BOTH alerts!
    await act(async () => {
      resolveOlderCreate({ id: 77, account_id: "acct1", name: "Loyal  Fans" });
      await Promise.resolve();
    });
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
      "syncing lock conflict",
      "a smart list named 'Loyal  Fans' already exists",
    ]);

    // Newer retry with collapsed whitespace ("Loyal Fans") succeeds -> clears ONLY the duplicate-name alert, keeping Sync 409!
    useSmartListOpPausedMock.mockReturnValue(false);
    createAsyncMock.mockResolvedValueOnce({ id: 78, account_id: "acct1", name: "Loyal Fans" });
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Loyal Fans" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
      "syncing lock conflict",
    ]);

    // 7. Older CREATE 409 arriving AFTER an identical newer retry succeeded 200 MUST NOT restore a stale alert
    let rejectOlderLate409!: (err: unknown) => void;
    createAsyncMock
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectOlderLate409 = rej; }))
      .mockResolvedValueOnce({ id: 79, account_id: "acct1", name: "Return group" });
    useSmartListOpPausedMock.mockImplementation(
      (kind: string, opId: string | null) => Boolean(opId && kind === "create"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Return group" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(createAsyncMock).toHaveBeenCalledTimes(4));
    fireEvent.click(within(dlg).getByRole("button", { name: "Close (stays queued)" }));

    // Newer retry succeeds 200 first
    useSmartListOpPausedMock.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    fireEvent.click(screen.getByRole("button", { name: /Start from scratch/ }));
    dlg = screen.getByRole("dialog", { name: "Create smart list" });
    fireEvent.change(within(dlg).getByLabelText("Smart list name"), {
      target: { value: "Return group" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Create smart list" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Earlier 409 arrives LAST -> must stay suppressed (only unrelated sync conflict remains)
    await act(async () => {
      rejectOlderLate409(
        new RelayError(409, { detail: "a smart list named 'Return group' already exists" }, "late-409"),
      );
      await Promise.resolve();
    });
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toEqual([
      "syncing lock conflict",
    ]);
  });

  it("resets open modals, presets, search, and errors when accountId changes (M1)", async () => {
    setActiveAsyncMock.mockRejectedValueOnce(new RelayError(409, { detail: "quota full" }, "quota full"));
    mockPage();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct1" />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByPlaceholderText("Search list name"), {
      target: { value: "wha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    fireEvent.click(screen.getByRole("button", { name: "Sync Whales" }));
    await waitFor(() => expect(screen.getByText("quota full")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Create list" }));
    expect(screen.getByRole("dialog")).toBeTruthy();

    rerender(
      <QueryClientProvider client={qc}>
        <SmartListsTab accountId="acct2" />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Start from a preset")).toBeNull();
    expect(screen.queryByText("quota full")).toBeNull();
    expect((screen.getByPlaceholderText("Search list name") as HTMLInputElement).value).toBe("");
  });
});
