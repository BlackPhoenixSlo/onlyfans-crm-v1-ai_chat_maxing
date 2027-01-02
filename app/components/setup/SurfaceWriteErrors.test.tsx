import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";

const relayGet = vi.fn();
const relayPost = vi.fn();
const createOfFolderMock = vi.fn();
const deleteReplyMock = vi.fn();
const invalidateVaultGridMock = vi.fn();

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: (...a: unknown[]) => relayGet(...a),
      post: (...a: unknown[]) => relayPost(...a),
    },
  };
});
vi.mock("@/lib/shareToken", () => ({ resolveShareToken: () => null }));
vi.mock("@/components/AccountChips", () => ({ AccountChips: () => null }));
vi.mock("@/components/chat/VaultPicker", () => ({
  VaultPicker: () => null,
  VaultVideoPreview: () => null,
}));
vi.mock("@/components/chat/TagCreatorsPicker", () => ({
  TagCreatorsPicker: () => null,
  TaggedCreatorChips: () => null,
}));
vi.mock("@/components/chat/EmojiBar", () => ({
  EmojiPickerButton: () => null,
  EmojiQuickRow: () => null,
  insertAtCursor: vi.fn(),
}));
vi.mock("@/components/chat/GifPicker", () => ({
  GifPickerButton: () => null,
  GifPickerStrip: () => null,
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acct1", nickname: "Alice", color: "#fff" }],
}));
vi.mock("@/hooks/useSavedReplies", () => ({
  useSavedReplies: () => ({
    data: [{ id: 7, title: "Greeting", text: "hey babe", price: 0, locked_text: false, media_ids: [], previews: [], tagged_users: [], gif_id: null, gif_url: null }],
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useCreateSavedReply: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateSavedReply: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeleteSavedReply: () => ({ isPending: false, mutateAsync: deleteReplyMock }),
}));
vi.mock("@/hooks/useTemplates", () => ({
  useTemplates: () => ({ data: [], isFetching: false, error: null, refetch: vi.fn() }),
  useReplyOnSubscribeFlag: () => ({ data: false }),
  useToggleReplyOnSubscribe: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpsertWelcome: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useDeleteWelcome: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
vi.mock("@/components/vault/VaultAccount", () => ({
  useVaultAccountId: () => "acct1",
}));
vi.mock("@/components/vault/VaultAiFoldersModal", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultDisputesModal", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultFlagsReviewModal", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultDuplicatesModal", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultPreviewMedia", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultPackPickerModal", () => ({ default: () => null }));
vi.mock("@/components/vault/VaultTile", () => ({
  default: ({ media, onCheck }: { media: { id: number }; onCheck?: (m: { id: number }) => void }) => (
    <button type="button" onClick={() => onCheck?.(media)}>
      Select {media.id}
    </button>
  ),
}));
vi.mock("@/hooks/useVaultMedia", () => ({
  useVaultLists: () => ({ data: { list: [] }, isLoading: false, refetch: vi.fn() }),
  useVaultMedia: () => ({
    items: [{ id: 42, type: "photo" }],
    hasMore: false,
    isLoading: false,
    isFetchingNextPage: false,
    loadMore: vi.fn(),
    retryMore: vi.fn(),
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/useVaultCache", () => ({
  addToOfFolder: vi.fn(),
  createOfFolder: (...a: unknown[]) => createOfFolderMock(...a),
  deleteOfFolder: vi.fn(),
  describeAllBody: () => ({}),
  describeMedia: vi.fn(),
  useOfFoldersMirror: () => ({ data: { folders: [] }, isLoading: false, refetch: vi.fn() }),
  fetchCollectStatus: vi.fn(async () => ({ run: null })),
  renameOfFolder: vi.fn(),
  reorderItems: vi.fn(),
  searchOf: vi.fn(),
  sortOfFolders: vi.fn(),
  startCollect: vi.fn(),
  useDescribePlan: () => ({ data: null, refetch: vi.fn() }),
  useMirrorItems: () => ({
    items: [],
    total: 0,
    hasMore: false,
    isLoading: false,
    isFetchingNextPage: false,
    loadMore: vi.fn(),
    refetch: vi.fn(),
  }),
  useVaultCacheSummary: () => ({ data: { count: 0 }, isLoading: false, refetch: vi.fn() }),
  cacheSummaryKey: () => ["vault-summary"],
  invalidateVaultGrid: (...a: unknown[]) => invalidateVaultGridMock(...a),
  mirrorItemsKey: () => ["vault-mirror"],
}));
vi.mock("@/hooks/useVaultSweep", () => ({
  describeSweepText: () => "",
  harvestSweepLabel: () => "",
  sweepAbortedNote: () => null,
  useVaultSweep: () => ({ running: false, status: null, start: vi.fn(), stop: vi.fn() }),
}));

import { RelayError } from "@/lib/relay";
import RemoteChallengePopup from "@/components/setup/RemoteChallengePopup";
import TemplatesTab from "@/components/settings/TemplatesTab";
import VaultManagePanel from "@/components/vault/VaultManagePanel";

class StubEventSource {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  close() {}
}

beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  relayGet.mockReset();
  relayPost.mockReset();
  createOfFolderMock.mockReset();
  deleteReplyMock.mockReset();
  invalidateVaultGridMock.mockReset();
  vi.restoreAllMocks();
});

describe("B47: surface write errors instead of swallowing them", () => {
  it("RemoteChallengePopup shows OTP submit error and preserves the typed code until success", async () => {
    vi.stubGlobal("EventSource", StubEventSource);
    relayGet.mockResolvedValue({
      id: "job1",
      kind: "login",
      state: "otp",
      message: "Waiting for 2FA",
      error: null,
      account_id: null,
      session_file: null,
      frame_w: 1366,
      frame_h: 900,
      has_frame: false,
      expires_at: Date.now() + 60_000,
    });
    relayPost.mockRejectedValueOnce(
      new RelayError(400, { detail: "OTP rejected by OF" }, "OTP rejected by OF"),
    );

    renderWithProviders(
      <RemoteChallengePopup jobId="job1" onClose={vi.fn()} onDone={vi.fn()} />,
    );

    const input = (await screen.findByPlaceholderText("123456")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: /^Submit$/i }));

    await screen.findByText(/OTP rejected by OF/i);
    expect(input.value).toBe("654321");

    // On subsequent success, code clears
    relayPost.mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: /^Submit$/i }));
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("TemplatesTab surfaces saved-reply delete errors to the user", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteReplyMock.mockRejectedValueOnce(
      new RelayError(500, { detail: "internal stack trace" }, "internal stack trace"),
    );

    renderWithProviders(<TemplatesTab />);
    const delBtn = await screen.findByRole("button", { name: /^Delete$/i });
    fireEvent.click(delBtn);

    await screen.findByText(/Failed to delete saved reply \(HTTP 500\)/i);
  });

  it("VaultManagePanel formats RelayError cleanly without raw JSON/URL/HTML and refreshes in finally", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("New Folder");
    const rawOfDetail = '429 for https://onlyfans.com/api2/v2/vault/lists\n{"error":{"code":429,"message":"Too many requests"}}';
    createOfFolderMock.mockRejectedValueOnce(
      new RelayError(
        502,
        { detail: { error: "of_create_failed", detail: rawOfDetail } },
        JSON.stringify({ error: "of_create_failed", detail: rawOfDetail }),
      ),
    );

    renderWithProviders(<VaultManagePanel />);
    const newFolderBtn = await screen.findByTitle("New folder");
    fireEvent.click(newFolderBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Failed to create folder: Too many requests");
    expect(alert.textContent).not.toContain("{");
    expect(alert.textContent?.toLowerCase()).not.toContain("http");
    expect(alert.textContent?.toLowerCase()).not.toContain("<html");
    expect(invalidateVaultGridMock).toHaveBeenCalledTimes(1);

    // Proxy HTML 502 must fall back to HTTP status without leaking HTML
    createOfFolderMock.mockRejectedValueOnce(
      new RelayError(502, "<html><body>502 Bad Gateway</body></html>", "<html><body>502 Bad Gateway</body></html>"),
    );
    fireEvent.click(newFolderBtn);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Failed to create folder (HTTP 502)"),
    );
    expect(screen.getByRole("alert").textContent?.toLowerCase()).not.toContain("<html");
    expect(invalidateVaultGridMock).toHaveBeenCalledTimes(2);
  });

  it("VaultManagePanel keeps selection and shows error when folder create returns added < selected.size", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("Half Done");
    createOfFolderMock.mockResolvedValueOnce({ account_id: "acct1", id: 99, name: "Half Done", added: 0 });

    renderWithProviders(<VaultManagePanel />);
    fireEvent.click(await screen.findByRole("button", { name: /^Select$/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Select 42" }));
    fireEvent.click(await screen.findByRole("button", { name: /\+ New OF folder with these/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Folder created, but the media was not added");
    // Selection preserved and folders refreshed
    expect(screen.getByRole("button", { name: /\+ New OF folder with these/i })).toBeInTheDocument();
    expect(invalidateVaultGridMock).toHaveBeenCalledTimes(1);
  });
});
