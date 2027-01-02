import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";
import type { PickedTemplate } from "@/components/chat/TemplatePicker";

const PAID_TPL: PickedTemplate = {
  source: "local",
  title: "Paid PPV",
  text: "unlock this hot video",
  displayText: "unlock this hot video",
  mediaCount: 1,
  isWelcome: false,
  price: 19,
  lockedText: true,
  media: [{ id: 501, type: "photo" }],
  previews: [],
  taggedUsers: [42],
  gifId: "gif-1",
  gifUrl: "https://g/1.gif",
};

const FREE_TPL: PickedTemplate = {
  source: "local",
  title: "Free hello",
  text: "hey babe how are you",
  displayText: "hey babe how are you",
  mediaCount: 1,
  isWelcome: false,
  price: 0,
  lockedText: false,
  media: [{ id: 502, type: "photo" }],
  previews: [],
  taggedUsers: [],
  gifId: null,
  gifUrl: null,
};

const postSpy = vi.fn(async (..._a: unknown[]) => ({ id: 123 }));

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, post: (...a: unknown[]) => postSpy(...a), get: vi.fn(async () => ({})) },
  };
});
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1 } }),
}));
vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acct1", nickname: "A", color: "#fff" }],
}));
vi.mock("@/hooks/useAllModelsInclude", () => ({
  useAllModelsInclude: () => ({ isIncluded: () => true, toggle: vi.fn() }),
}));
vi.mock("@/hooks/useSmartListAudience", () => ({
  useSmartListAudience: () => ({
    lists: [], include: new Set(), exclude: new Set(), selectedUids: new Map(), deletedIds: [],
  }),
}));
vi.mock("@/hooks/useFunnels", () => ({
  useFunnels: () => ({ data: [] }),
}));
vi.mock("@/hooks/usePaidPage", () => ({
  usePaidPage: () => ({ isPaidPage: false }),
  PAID_PAGE_NOTE: "",
}));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: { kind: "one", accountId: "acct1" } }),
}));
vi.mock("@/components/audience/fanLists", () => ({
  ListColumn: () => null,
  SYSTEM_AUDIENCES: [{ id: "fans", label: "Fans" }],
  SysChip: () => null,
  MASS_EXCLUDE_LIST_NAME: "MASSPPVEXCLUDE",
  StandingExcludeNote: () => null,
  useStandingExclude: () => ({ customLists: [], isLoading: false, listId: null, ready: true, failed: false, waiting: false }),
}));
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));
vi.mock("@/components/chat/EmojiBar", () => ({
  EmojiPickerButton: () => null,
  EmojiQuickRow: () => null,
  insertAtCursor: vi.fn(),
}));
vi.mock("@/components/chat/GifPicker", () => ({
  GifPickerButton: () => null,
  GifPickerStrip: () => null,
}));
vi.mock("@/components/chat/TagCreatorsPicker", () => ({
  TagCreatorsPicker: () => null,
  TaggedCreatorChips: ({ selected }: { selected: { id: number; name: string }[] }) => (
    <div data-testid="tagged-chips">{selected.map((c) => c.name).join(",")}</div>
  ),
}));
vi.mock("@/components/chat/TemplatePicker", () => ({
  TemplatePicker: ({ onPick }: { onPick: (t: PickedTemplate) => void }) => (
    <div>
      <button type="button" onClick={() => onPick(PAID_TPL)}>Pick Paid</button>
      <button type="button" onClick={() => onPick(FREE_TPL)}>Pick Free</button>
    </div>
  ),
  templateMediaToVault: (t: PickedTemplate) => t.media.map((m) => ({ id: m.id, type: m.type })),
}));

import { MassMessageComposer } from "@/components/compose/MassMessageComposer";
import { PostComposer } from "@/components/compose/PostComposer";

afterEach(() => {
  cleanup();
  postSpy.mockClear();
});

describe("Composer template reset (B44)", () => {
  it("MassMessageComposer clears price, lockedText, tags and GIF when switching paid -> free template", () => {
    const onComposePayload = vi.fn();
    renderWithProviders(
      <MassMessageComposer
        open
        onClose={vi.fn()}
        forcedAccountId="acct1"
        onComposePayload={onComposePayload}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pick Paid" }));
    expect(screen.getByTestId("tagged-chips").textContent).toContain("user42");

    fireEvent.click(screen.getByRole("button", { name: "Pick Free" }));

    // Tags and GIF must be cleared
    expect(screen.queryByTestId("tagged-chips")).toBeNull();
    // Submit composed payload — free template must NOT carry paid template's price/locked_text/giphyId
    fireEvent.click(screen.getByRole("button", { name: /Use in rule/i }));
    expect(onComposePayload).toHaveBeenCalledTimes(1);
    const payload = onComposePayload.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.price ?? 0).toBe(0);
    expect(payload.locked_text ?? false).toBe(false);
    expect(payload.giphy_id ?? payload.giphyId ?? null).toBeNull();
    expect(payload.user_tags ?? payload.tagged_users ?? []).toEqual([]);
  });

  it("PostComposer clears price and tags when switching paid -> free template", async () => {
    renderWithProviders(<PostComposer open onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Pick Paid" }));
    expect(screen.getByTestId("tagged-chips").textContent).toContain("user42");

    fireEvent.click(screen.getByRole("button", { name: "Pick Free" }));
    expect(screen.queryByTestId("tagged-chips")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Post$/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
    const body = postSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(body.price ?? 0).toBe(0);
    expect(body.user_tags ?? body.tagged_users ?? []).toEqual([]);
  });
});
