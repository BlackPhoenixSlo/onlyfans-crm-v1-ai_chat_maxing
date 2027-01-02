import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { postMock, resolveSmartListMock, useSmartListsMock } = vi.hoisted(() => ({
  postMock: vi.fn(),
  resolveSmartListMock: vi.fn(),
  useSmartListsMock: vi.fn(),
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    post: (...args: unknown[]) => postMock(...args),
    get: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("@/hooks/useSmartLists", () => ({
  useSmartLists: (accountId: string | null) => useSmartListsMock(accountId),
  resolveSmartList: (id: number, accountId?: string) => resolveSmartListMock(id, accountId),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "acct1", nickname: "Model A", has_session: true },
    { id: "acct2", nickname: "Model B", has_session: true },
    { id: "fansly1", nickname: "Fansly Model", platform: "fansly", has_session: true },
  ],
}));

vi.mock("@/hooks/useAllModelsInclude", () => ({
  useAllModelsInclude: () => ({ isIncluded: () => true }),
}));

vi.mock("@/hooks/useFunnels", () => ({
  useFunnels: () => ({ data: [] }),
}));

vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 7 } }),
}));

vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: "acct1", setScope: vi.fn() }),
}));

vi.mock("@/components/audience/fanLists", () => ({
  SYSTEM_AUDIENCES: [{ id: "fans", label: "Fans" }, { id: "following", label: "Following" }],
  ListColumn: () => null,
  SysChip: ({ label }: { label: string }) => <span>{label}</span>,
  MASS_EXCLUDE_LIST_NAME: "MASSPPVEXCLUDE",
  StandingExcludeNote: () => null,
  useStandingExclude: () => ({ customLists: [], isLoading: false, listId: null, ready: true, failed: false, waiting: false }),
}));

vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));
vi.mock("@/components/chat/EmojiBar", () => ({
  EmojiPickerButton: () => null,
  EmojiQuickRow: () => null,
  insertAtCursor: () => "",
}));
vi.mock("@/components/chat/GifPicker", () => ({
  GifPickerButton: ({ onToggle }: { onToggle: () => void }) => (
    <button type="button" onClick={onToggle}>Toggle GIF</button>
  ),
  GifPickerStrip: ({ onPick }: { onPick: (g: { id: string; thumbUrl: string; fullUrl: string; title: string }) => void }) => (
    <div>
      <button type="button" onClick={() => onPick({ id: "gif-1", thumbUrl: "https://example.com/1.gif", fullUrl: "https://example.com/1.gif", title: "First GIF" })}>
        Pick GIF 1
      </button>
      <button type="button" onClick={() => onPick({ id: "gif-2", thumbUrl: "https://example.com/2.gif", fullUrl: "https://example.com/2.gif", title: "Second GIF" })}>
        Pick GIF 2
      </button>
    </div>
  ),
}));
vi.mock("@/components/chat/TemplatePicker", () => ({
  TemplatePicker: () => null,
  templateMediaToVault: () => [],
}));
vi.mock("@/components/chat/TagCreatorsPicker", () => ({
  TagCreatorsPicker: () => null,
  TaggedCreatorChips: () => null,
}));
vi.mock("@/lib/scheduleHistory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduleHistory")>();
  return { ...actual, recordSchedule: vi.fn() };
});
vi.mock("@/lib/isPhone", () => ({ isPhoneViewport: () => false }));

import { MassMessageComposer, buildMassQueueBody, type MassBodyInput } from "./MassMessageComposer";

const BASE_INPUT: MassBodyInput = {
  text: "hello whales",
  scheduledIso: null,
  includes: ["fans", "following"],
  excludes: ["999"],
  effectivePrice: 25,
  effectiveLockedText: true,
  previews: [101],
  mediaFiles: [101, 102],
  taggedCreators: [{ id: 55 }],
  funnelId: 9,
  giphyId: "gif-1",
  online: true,
  onlineOnly: true,
  unreadLimit: "50",
  recentChatHours: "24",
  recentChatLimit: "100",
  excludeRepliedHours: "4",
  excludeInboundHours: "2",
  unsendAfterHours: "12",
  extraUserIds: [],
  extraExcludeUserIds: [],
};

afterEach(() => {
  cleanup();
  postMock.mockReset();
  resolveSmartListMock.mockReset();
  useSmartListsMock.mockReset();
  vi.restoreAllMocks();
});

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
}

describe("buildMassQueueBody", () => {
  it("sets require_recipients and suppresses additive online knobs when a Smart List is the audience", () => {
    const body = buildMassQueueBody({
      ...BASE_INPUT,
      extraUserIds: [10, 20],
      extraExcludeUserIds: [30],
    });
    expect(body.require_recipients).toBe(true);
    expect(body.user_lists).toEqual([]);
    expect(body.user_ids).toEqual([10, 20]);
    expect(body.excluded_users).toEqual([30]);
    expect(body.excluded_user_lists).toEqual(["999"]);
    // Additive filters suppressed
    expect(body.online_only).toBeUndefined();
    expect(body.unread_limit).toBeUndefined();
    expect(body.recent_chat_hours).toBeUndefined();
    expect(body.recent_chat_limit).toBeUndefined();
    // Subtractive guards & auto-unsend preserved
    expect(body.exclude_replied_hours).toBe(4);
    expect(body.exclude_inbound_hours).toBe(2);
    expect(body.unsend_after_hours).toBe(12);
  });

  it("keeps additive online knobs for ordinary list broadcasts", () => {
    const body = buildMassQueueBody(BASE_INPUT);
    expect(body.require_recipients).toBeUndefined();
    expect(body.user_lists).toEqual(["fans", "following"]);
    expect(body.online_only).toBe(true);
    expect(body.unread_limit).toBe(50);
    expect(body.recent_chat_hours).toBe(24);
    expect(body.recent_chat_limit).toBe(100);
  });

  it("strips price, text, media, tags, previews, and funnel for trailing GIF sends", () => {
    const body = buildMassQueueBody({
      ...BASE_INPUT,
      extraUserIds: [10, 20],
      extraExcludeUserIds: [30],
      giphyId: "gif-2",
      gifOnly: true,
    });
    expect(body.text).toBe("");
    expect(body.price).toBe(0);
    expect(body.locked_text).toBe(false);
    expect(body.media_files).toEqual([]);
    expect(body.previews).toBeUndefined();
    expect(body.tagged_users).toBeUndefined();
    expect(body.funnel_id).toBeUndefined();
    expect(body.giphy_id).toBe("gif-2");
    expect(body.require_recipients).toBe(true);
    expect(body.user_ids).toEqual([10, 20]);
    expect(body.excluded_users).toEqual([30]);
    expect(body.follow_up_of_mass_run_id).toBeUndefined();

    const anchored = buildMassQueueBody({
      ...BASE_INPUT,
      extraUserIds: [10, 20],
      giphyId: "gif-2",
      gifOnly: true,
      followUpOfMassRunId: 42,
    });
    expect(anchored.follow_up_of_mass_run_id).toBe(42);
  });
});

describe("MassMessageComposer Smart List + GIF flow", () => {
  it("resolves Smart Lists once, anchors trailing GIFs to _mass_run_id, and surfaces partial GIF failure without re-arming Broadcast", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockReturnValue({
      data: [{
        id: 1, account_id: "acct1", name: "Whales",
        rules: { match: "all", rules: [] }, created_at: null, updated_at: null,
      }],
    });
    resolveSmartListMock.mockResolvedValue([101, 102]);
    postMock
      .mockResolvedValueOnce({ id: 1, _mass_run_id: 42 })
      .mockRejectedValueOnce(new Error("OF GIF error"));

    const onClose = vi.fn();
    render(wrap(
      <MassMessageComposer
        open
        onClose={onClose}
        forcedAccountId="acct1"
        mode="online"
      />,
    ));

    // Type message + paid price
    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), {
      target: { value: "paid drop" },
    });
    fireEvent.change(screen.getByPlaceholderText("0 (free)"), {
      target: { value: "15" },
    });
    // Pick Smart List include (first "Whales" button is in include column)
    fireEvent.click(screen.getAllByRole("button", { name: "Whales" })[0]);
    // Open GIF strip and pick 2 GIFs (first rides primary, second is trailing free GIF)
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 2" }));
    // Broadcast
    fireEvent.click(screen.getByRole("button", { name: "Broadcast" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Main broadcast sent");
    });

    // Resolved ONCE with accountId check, NOT twice for primary + GIF 2
    expect(resolveSmartListMock).toHaveBeenCalledTimes(1);
    expect(resolveSmartListMock).toHaveBeenCalledWith(1, "acct1");

    // Two POSTs: primary paid drop + free trailing GIF anchored to _mass_run_id
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock.mock.calls[0][1]).toMatchObject({
      text: "paid drop",
      price: 15,
      giphy_id: "gif-1",
      user_ids: [101, 102],
      user_lists: [],
      require_recipients: true,
    });
    expect(postMock.mock.calls[0][1].online_only).toBeUndefined();
    expect(postMock.mock.calls[1][1]).toMatchObject({
      text: "",
      price: 0,
      giphy_id: "gif-2",
      follow_up_of_mass_run_id: 42,
      user_ids: [101, 102],
      user_lists: [],
      require_recipients: true,
    });

    // Modal stays open to surface partial failure, and Broadcast button is gone (never re-armed)
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Broadcast" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("caps GIFs to 1 in all-models mode instead of silently discarding extras", () => {
    useSmartListsMock.mockReturnValue({ data: [] });
    render(wrap(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="acct1" />,
    ));
    fireEvent.click(screen.getByRole("checkbox", { name: /Broadcast from ALL models/i }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 2" }));
    expect(screen.getAllByRole("button", { name: "Remove GIF" })).toHaveLength(1);
    expect(screen.getByText(/1 max in this mode/i)).toBeInTheDocument();
  });

  it("invalidates the submitted account's cache even if the user switches accounts mid-POST", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockReturnValue({ data: [] });
    let finishPost!: (v: unknown) => void;
    postMock.mockImplementation(() => new Promise((r) => { finishPost = r; }));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invSpy = vi.spyOn(qc, "invalidateQueries");
    render(
      <QueryClientProvider client={qc}>
        <MassMessageComposer open onClose={vi.fn()} />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), {
      target: { value: "hi" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Broadcast" }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

    // Switch account select while POST is in flight
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "acct2" } });
    finishPost({ id: 9, _mass_run_id: 99 });

    await waitFor(() => expect(invSpy).toHaveBeenCalled());
    const pred = (invSpy.mock.calls[0][0] as unknown as { predicate: (q: { queryKey: unknown[] }) => boolean }).predicate;
    expect(pred({ queryKey: ["mass-messages", "acct1"] })).toBe(true);
    expect(pred({ queryKey: ["mass-messages", "acct2"] })).toBe(false);
  });

  it("snapshots the entire confirmed Smart List submission so switching accounts mid-resolve cannot widen or cross accounts", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockImplementation((aid: string | null) => ({
      data: aid === "acct1"
        ? [{ id: 1, account_id: "acct1", name: "Whales", rules: { match: "all", rules: [] }, created_at: null, updated_at: null }]
        : [{ id: 2, account_id: "acct2", name: "Other", rules: { match: "all", rules: [] }, created_at: null, updated_at: null }],
    }));
    let finishResolve!: (ids: number[]) => void;
    resolveSmartListMock.mockImplementation(() => new Promise<number[]>((r) => { finishResolve = r; }));
    postMock.mockResolvedValue({ id: 77, _mass_run_id: 88 });

    render(wrap(<MassMessageComposer open onClose={vi.fn()} />));

    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), { target: { value: "$15 drop" } });
    fireEvent.change(screen.getByPlaceholderText("0 (free)"), { target: { value: "15" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Whales" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Broadcast" }));

    await waitFor(() => expect(resolveSmartListMock).toHaveBeenCalledWith(1, "acct1"));
    // Switch account while Smart List resolution is still pending
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "acct2" } });
    finishResolve([501, 502]);

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0][2]).toMatchObject({ accountId: "acct1" });
    expect(postMock.mock.calls[0][1]).toMatchObject({
      text: "$15 drop",
      price: 15,
      user_lists: [],
      user_ids: [501, 502],
      require_recipients: true,
    });
  });

  it("hides GIF picker in composeMode and reports scheduled partial GIF failures as scheduled", async () => {
    useSmartListsMock.mockReturnValue({ data: [] });
    const { unmount } = render(wrap(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="acct1" onComposePayload={vi.fn()} />,
    ));
    expect(screen.queryByRole("button", { name: "Toggle GIF" })).toBeNull();
    unmount();

    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockReturnValue({
      data: [{ id: 1, account_id: "acct1", name: "Whales", rules: { match: "all", rules: [] }, created_at: null, updated_at: null }],
    });
    resolveSmartListMock.mockResolvedValue([101]);
    postMock
      .mockResolvedValueOnce({ id: 1, _mass_run_id: 55 })
      .mockRejectedValueOnce(new Error("GIF fail"));

    const { container } = render(wrap(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="acct1" />,
    ));
    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), { target: { value: "later drop" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Whales" })[0]);
    const dt = container.querySelector('input[type="datetime-local"]')!;
    fireEvent.change(dt, { target: { value: "2027-02-01T15:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Main broadcast scheduled/i);
    });
    const alertEl = screen.getByRole("alert");
    expect(alertEl).toHaveTextContent("2027-02-01T15:00");
    // Alert must be pinned directly before footer (outside the scroll body) so it's visible without scrolling
    const footerEl = container.querySelector("footer")!;
    expect(alertEl.nextElementSibling).toBe(footerEl);
    expect(screen.queryByRole("button", { name: "Schedule" })).toBeNull();
  });

  it("surfaces post-send auto-unsend warning pinned above footer without re-arming Broadcast", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockReturnValue({ data: [] });
    postMock.mockResolvedValueOnce({
      id: 99,
      _mass_run_id: 77,
      _auto_unsend_warning: "Broadcast sent, but scheduling auto-unsend failed — cancel manually if needed.",
    });

    const onClose = vi.fn();
    const { container } = render(wrap(
      <MassMessageComposer open onClose={onClose} forcedAccountId="acct1" mode="online" />,
    ));
    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), { target: { value: "flash sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Broadcast" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/auto-unsend failed/i);
    });
    expect(screen.getByRole("alert").nextElementSibling).toBe(container.querySelector("footer"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Broadcast" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("collects _auto_unsend_warning and _bookkeeping_warning from trailing GIF responses", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useSmartListsMock.mockReturnValue({
      data: [{ id: 1, account_id: "acct1", name: "Whales", rules: { match: "all", rules: [] }, created_at: null, updated_at: null }],
    });
    resolveSmartListMock.mockResolvedValue([101]);
    postMock
      .mockResolvedValueOnce({ id: 1, _mass_run_id: 42 })
      .mockResolvedValueOnce({
        id: 2,
        _auto_unsend_warning: "Auto-unsend failed on trailing GIF",
        _bookkeeping_warning: true,
      });

    const onClose = vi.fn();
    const { container } = render(wrap(
      <MassMessageComposer open onClose={onClose} forcedAccountId="acct1" mode="online" />,
    ));
    fireEvent.change(screen.getByPlaceholderText("What's the broadcast?"), { target: { value: "drop" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Whales" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle GIF" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Broadcast" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Auto-unsend failed on trailing GIF/i);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/local tracking failed/i);
    expect(screen.getByRole("alert").nextElementSibling).toBe(container.querySelector("footer"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Broadcast" })).toBeNull();
  });

  it("disables Smart List audiences and mass broadcasts for Fansly accounts", () => {
    useSmartListsMock.mockReturnValue({
      data: [{ id: 1, account_id: "fansly1", name: "Whales", rules: { match: "all", rules: [] }, created_at: null, updated_at: null }],
    });
    render(wrap(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="fansly1" />,
    ));
    expect(screen.getByText(/Fansly does not support mass broadcasts/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Whales" })).toBeNull();
    expect(screen.getByRole("button", { name: "Broadcast" })).toBeDisabled();
    expect(postMock).not.toHaveBeenCalled();
  });
});
