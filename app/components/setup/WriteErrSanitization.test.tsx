import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";
import { RelayError } from "@/lib/relay";

const relayGet = vi.fn();
const relayPost = vi.fn();
const createOfFolderMock = vi.fn();
const updateReplyMock = vi.fn();
const deleteReplyMock = vi.fn();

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
  useUpdateSavedReply: () => ({ isPending: false, mutateAsync: updateReplyMock }),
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
vi.mock("@/components/vault/VaultTile", () => ({ default: () => null }));
vi.mock("@/hooks/useVaultMedia", () => ({
  useVaultLists: () => ({ data: { list: [] }, isLoading: false, refetch: vi.fn() }),
  useVaultMedia: () => ({
    items: [],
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
  invalidateVaultGrid: vi.fn(),
  mirrorItemsKey: () => ["vault-mirror"],
}));
vi.mock("@/hooks/useVaultSweep", () => ({
  describeSweepText: () => "",
  harvestSweepLabel: () => "",
  sweepAbortedNote: () => null,
  useVaultSweep: () => ({ running: false, status: null, start: vi.fn(), stop: vi.fn() }),
}));

import RemoteChallengePopup from "@/components/setup/RemoteChallengePopup";
import TemplatesTab from "@/components/settings/TemplatesTab";
import VaultManagePanel from "@/components/vault/VaultManagePanel";

class StubEventSource {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  close() {}
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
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
  updateReplyMock.mockReset();
  deleteReplyMock.mockReset();
  vi.restoreAllMocks();
});

describe("B47 follow-up: shared writeErr across Vault, Templates, and Remote OTP", () => {
  it("TemplatesTab hides raw proxy HTML 502 and raw JSON behind writeErr", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteReplyMock.mockRejectedValueOnce(
      new RelayError(502, "<html><body>502 Bad Gateway</body></html>", "<html><body>502 Bad Gateway</body></html>"),
    );

    renderWithProviders(<TemplatesTab />);
    const delBtn = await screen.findByRole("button", { name: /^Delete$/i });
    fireEvent.click(delBtn);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("HTTP 502");
    expect(alert.textContent?.toLowerCase()).not.toContain("<html");
    expect(alert.textContent).not.toContain("<");

    deleteReplyMock.mockRejectedValueOnce(
      new RelayError(
        400,
        { detail: { upstream_status: 400, upstream_body: '{"error":"raw_code"}' } },
        'upstream 400: {"error":"raw_code"}',
      ),
    );
    fireEvent.click(delBtn);
    await screen.findByText(/Failed to delete saved reply \(OnlyFans HTTP 400\)/i);
    expect(screen.getByRole("alert").textContent).not.toContain("{");

    deleteReplyMock.mockRejectedValueOnce(
      new RelayError(
        400,
        { detail: { upstream_status: 400, upstream_body: '{"error":{"message":"Template is locked"}}' } },
        'upstream 400: {"error":{"message":"Template is locked"}}',
      ),
    );
    fireEvent.click(delBtn);
    await screen.findByText(/Failed to delete saved reply: Template is locked/i);

    updateReplyMock.mockRejectedValueOnce(
      new RelayError(502, "<html><body>502 Bad Gateway</body></html>", "<html><body>502 Bad Gateway</body></html>"),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Save$/i }));

    const saveBanner = await screen.findByText(/Failed to save \(HTTP 502\)/i);
    expect(saveBanner.textContent).toBe("⚠ Failed to save (HTTP 502)");
    expect(saveBanner.textContent).not.toContain("Save failed:");
    expect(saveBanner.textContent?.toLowerCase()).not.toContain("<html");
  });

  it("RemoteChallengePopup hides proxy HTML 502 and raw JSON while keeping plain 404 detail", async () => {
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
      new RelayError(502, "<html><body>502 Bad Gateway</body></html>", "<html><body>502 Bad Gateway</body></html>"),
    );

    renderWithProviders(
      <RemoteChallengePopup jobId="job1" onClose={vi.fn()} onDone={vi.fn()} />,
    );

    const input = (await screen.findByPlaceholderText("123456")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: /^Submit$/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("HTTP 502");
    expect(alert.textContent?.toLowerCase()).not.toContain("<html");
    expect(alert.textContent).not.toContain("<");

    relayPost.mockRejectedValueOnce(
      new RelayError(400, { detail: '{"error":"bad_otp"}' }, '{"error":"bad_otp"}'),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Submit$/i }));
    await screen.findByText(/Failed to submit code \(HTTP 400\)/i);
    expect(screen.getByRole("alert").textContent).not.toContain("{");

    relayPost.mockRejectedValueOnce(
      new RelayError(404, { detail: "Login job expired" }, "Login job expired"),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Submit$/i }));
    await screen.findByText(/Failed to submit code: Login job expired/i);
  });

  it("VaultManagePanel rejects unclosed/nested tags after strip and shows plain 404 not_in_mirror detail", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("Test Folder");
    createOfFolderMock.mockRejectedValueOnce(
      new RelayError(
        502,
        { detail: { error: "of_create_failed", detail: '{"error":{"message":"<<b>script>"}}' } },
        '{"error":"of_create_failed"}',
      ),
    );

    renderWithProviders(<VaultManagePanel />);
    const btn = await screen.findByTitle("New folder");
    fireEvent.click(btn);

    const alert1 = await screen.findByRole("alert");
    expect(alert1.textContent).toContain("Failed to create folder (HTTP 502)");
    expect(alert1.textContent).not.toContain("<");
    expect(alert1.textContent).not.toContain(">");

    createOfFolderMock.mockRejectedValueOnce(
      new RelayError(
        502,
        { detail: { error: "of_create_failed", detail: '{"error":{"message":"<img src=x"}}' } },
        '{"error":"of_create_failed"}',
      ),
    );
    fireEvent.click(btn);
    await screen.findByText(/Failed to create folder \(HTTP 502\)/i);
    expect(screen.getByRole("alert").textContent).not.toContain("<");

    createOfFolderMock.mockRejectedValueOnce(
      new RelayError(
        404,
        {
          detail: {
            error: "not_in_mirror",
            detail: "these media are not in this model's vault — the page was probably showing another model",
            media_ids: [1],
          },
        },
        '{"error":"not_in_mirror"}',
      ),
    );
    fireEvent.click(btn);

    await screen.findByText(/these media are not in this model's vault/i);
  });
});
