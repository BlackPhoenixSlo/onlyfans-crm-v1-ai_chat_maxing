import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const sendMock = vi.fn();

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/lib/mediaUrl", () => ({ proxyImage: () => null, proxyImageThumb: () => null, proxyScrubFrame: () => null }));
vi.mock("@/lib/perfLog", () => ({ perfPaintOnce: vi.fn() }));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "acct_1" }));
vi.mock("@/hooks/useRosterCounts", () => ({
  useRosterCountActions: () => ({ refreshOne: vi.fn(), patchLocal: vi.fn() }),
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({
  readFanDrawerDefault: () => false,
  useFanDrawerDefault: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({ useTranslateStatus: () => ({ busy: false, failed: false }) }));
vi.mock("@/hooks/useChatMessages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatMessages")>();
  return {
    ...actual,
    messagesPaintKey: () => "k",
    useChatMessages: () => ({
      data: [
        { id: 101, text: "first msg", fromUser: { id: 7, name: "Fan" } },
        { id: 102, text: "second msg", fromUser: { id: 7, name: "Fan" } },
      ],
      isLoading: false,
      isError: false,
      error: null,
      isSuccess: true,
      isFetching: false,
      hasOlder: false,
      isLoadingOlder: false,
      loadOlder: vi.fn(),
      olderCursor: () => 101,
    }),
  };
});
vi.mock("@/hooks/useChatMessagesLocal", () => ({
  fetchOlderSeed: vi.fn().mockResolvedValue([]),
  mergeSeedIntoMessages: (p: unknown) => p,
  useChatMessagesLocal: () => ({ rows: [], isLoading: false }),
}));
vi.mock("@/hooks/useChatAttribution", () => ({ useChatAttribution: () => ({ data: null }) }));
vi.mock("@/hooks/useChatImageDesc", () => ({ useChatImageDesc: () => ({ data: null }) }));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: () => ({ send: sendMock, retry: vi.fn(), inflight: 0 }),
}));
vi.mock("@/hooks/useLikeMessage", () => ({ useLikeMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useTogglePinMessage", () => ({ useTogglePinMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useChatPinned", () => ({ useChatPinned: () => ({ data: [] }) }));
vi.mock("@/hooks/useUnsendMessage", () => ({ useUnsendMessage: () => ({ unsendOne: vi.fn(), unsendQueue: vi.fn() }) }));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: () => ({ data: [] }),
  scheduledToPseudoMessage: (s: unknown) => s,
  useCancelServerScheduled: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({ data: { id: 7, tags: [], custom_nickname: null, notes: "" }, isLoading: false }),
}));
vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: undefined, isSuccess: false }),
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));
vi.mock("@/hooks/useFanLines", () => ({ useFanLines: () => ({ consume: vi.fn() }) }));
vi.mock("./AiStatusStrip", () => ({ default: () => null }));
vi.mock("./ScheduledForChat", () => ({ ScheduledForChat: () => null }));
vi.mock("./ModelInfoButton", () => ({ ModelInfoButton: () => null }));
vi.mock("./PinnedPanel", () => ({
  PinnedBar: () => null,
  PinnedPopover: () => null,
  PinnedSidePanel: () => null,
}));
vi.mock("./MessageList", () => ({
  MessageList: ({ onQuoteReply }: { onQuoteReply?: (m: { id: number; text: string; fromUser: { id: number; name: string } }) => void }) => (
    <div>
      <button type="button" onClick={() => onQuoteReply?.({ id: 101, text: "first msg", fromUser: { id: 7, name: "Fan" } })}>
        Quote 101
      </button>
      <button type="button" onClick={() => onQuoteReply?.({ id: 102, text: "second msg", fromUser: { id: 7, name: "Fan" } })}>
        Quote 102
      </button>
    </div>
  ),
}));
vi.mock("./GifPicker", () => ({
  GifPickerButton: ({ onToggle }: { onToggle: () => void }) => (
    <button type="button" onClick={onToggle}>Open GIFs</button>
  ),
  GifPickerStrip: ({ onPick }: { onPick: (g: { id: string; thumbUrl: string; fullUrl: string; title: string }) => void }) => (
    <div>
      <button type="button" onClick={() => onPick({ id: "gif_1", thumbUrl: "", fullUrl: "", title: "g1" })}>Pick GIF 1</button>
      <button type="button" onClick={() => onPick({ id: "gif_2", thumbUrl: "", fullUrl: "", title: "g2" })}>Pick GIF 2</button>
    </div>
  ),
}));
vi.mock("./EmojiBar", () => ({
  EmojiQuickRow: () => null,
  EmojiPickerButton: () => null,
  insertAtCursor: vi.fn(),
}));
vi.mock("./TemplatePicker", () => ({
  TemplatePicker: () => null,
  templateMediaToVault: () => [],
  fromLocal: () => ({}),
}));
vi.mock("./LinesPicker", () => ({ LinesPicker: () => null }));
vi.mock("./TagCreatorsPicker", () => ({ TagCreatorsPicker: () => null, TaggedCreatorChips: () => null }));

import { ChatSurface } from "./ChatSurface";

describe("ChatSurface quote + multi-GIF send snapshot (NKP #130)", () => {
  afterEach(() => {
    cleanup();
    sendMock.mockReset();
  });

  it("keeps the original replyToMessageId on both GIFs even if a new quote is picked mid-flight", async () => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    window.localStorage.setItem("chatterly:lockedText-default-changed-seen", "1");
    let resolveFirst!: () => void;
    sendMock.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveFirst = res; }),
    );
    sendMock.mockResolvedValueOnce(undefined);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ChatSurface
          accountId="100001"
          fanId={7}
          chat={{ withUser: { id: 7, name: "Fan", username: "fan7" } } as never}
        />
      </QueryClientProvider>,
    );

    // Pick quote 101 + 2 GIFs
    fireEvent.click(screen.getByRole("button", { name: "Quote 101" }));
    fireEvent.click(screen.getByRole("button", { name: "Open GIFs" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Open GIFs" }));
    fireEvent.click(screen.getByRole("button", { name: "Pick GIF 2" }));

    // Submit -> GIF 1 is now in flight
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ giphyId: "gif_1", replyToMessageId: 101 }),
    );

    // User picks a DIFFERENT quote (102) while GIF 1 is still in flight
    fireEvent.click(screen.getByRole("button", { name: "Quote 102" }));

    // Finish GIF 1 -> trailing GIF 2 must still carry 101, NOT 102 or undefined
    await act(async () => {
      resolveFirst();
    });
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ giphyId: "gif_2", replyToMessageId: 101 }),
    );
    // The quote picked mid-flight belongs to the next message; the trailing send must not clear it.
    expect(screen.getByText(/second msg/)).toBeTruthy();
  });
});
