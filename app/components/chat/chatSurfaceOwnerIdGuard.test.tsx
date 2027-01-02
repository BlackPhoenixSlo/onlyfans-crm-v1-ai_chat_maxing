import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { relayGet, messageListSpy, sendMessageSpy, chatMessagesData } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  messageListSpy: vi.fn(),
  sendMessageSpy: vi.fn(),
  chatMessagesData: { current: [] as unknown[] },
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    get: relayGet,
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "Model Alpha" }));
vi.mock("@/hooks/useRosterCounts", () => ({
  useRosterCountActions: () => ({ refreshOne: vi.fn(), patchLocal: vi.fn() }),
}));
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({ data: null, isLoading: false, update: { mutate: vi.fn() } }),
}));
vi.mock("@/hooks/useChatMessages", () => ({
  messagesPaintKey: () => "k",
  oldestRealId: () => null,
  useChatMessages: () => ({
    data: chatMessagesData.current,
    isLoading: false,
    isError: false,
    error: null,
    hasOlder: false,
    isLoadingOlder: false,
    isFetching: false,
    isSuccess: true,
    loadOlder: vi.fn(),
    olderCursor: () => null,
    refresh: vi.fn(),
  }),
}));
vi.mock("@/hooks/useChatMessagesLocal", () => ({
  fetchOlderSeed: vi.fn().mockResolvedValue([]),
  mergeSeedIntoMessages: (_p: unknown, r: unknown) => r,
  useChatMessagesLocal: () => ({ rows: [] }),
}));
vi.mock("@/hooks/useChatAttribution", () => ({ useChatAttribution: () => ({ data: null }) }));
vi.mock("@/hooks/useChatImageDesc", () => ({ useChatImageDesc: () => ({ data: null }) }));
vi.mock("@/hooks/useChatPinned", () => ({ useChatPinned: () => ({ data: [] }) }));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: () => ({ data: [] }),
  scheduledToPseudoMessage: () => ({}),
  useCancelServerScheduled: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: (args: unknown) => {
    sendMessageSpy(args);
    return { send: vi.fn(), retry: vi.fn(), inflight: 0 };
  },
}));
vi.mock("@/hooks/useLikeMessage", () => ({ useLikeMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useTogglePinMessage", () => ({ useTogglePinMessage: () => ({ toggle: vi.fn() }) }));
vi.mock("@/hooks/useUnsendMessage", () => ({
  useUnsendMessage: () => ({ unsendOne: vi.fn(), unsendQueue: vi.fn() }),
}));
vi.mock("@/hooks/useFanDrawerDefault", () => ({
  readFanDrawerDefault: () => false,
  useFanDrawerDefault: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslateStatus: () => ({ busy: false, failed: false }),
}));
vi.mock("./MessageList", () => ({
  MessageList: (props: { ownerUserId: number | null }) => {
    messageListSpy(props);
    return <div data-testid="messages" />;
  },
}));
vi.mock("./Composer", () => ({ Composer: () => <div data-testid="composer" /> }));
vi.mock("./FanDrawer", () => ({ FanDrawer: () => null }));
vi.mock("./ScheduledForChat", () => ({ ScheduledForChat: () => null }));
vi.mock("./AiStatusStrip", () => ({ default: () => null }));
vi.mock("./ModelInfoButton", () => ({ ModelInfoButton: () => null }));
vi.mock("./PinnedPanel", () => ({
  PinnedBar: () => null,
  PinnedPopover: () => null,
  PinnedSidePanel: () => null,
}));

import { ChatSurface } from "./ChatSurface";
import { GroupPane } from "@/components/group/GroupPane";

const CHAT = {
  withUser: { id: 100001, name: "Fan One", username: "fan_one", avatar: null },
  hasUnread: false,
} as never;

describe("ChatSurface & GroupPane /users/me guard", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
    relayGet.mockReset();
    messageListSpy.mockReset();
    sendMessageSpy.mockReset();
    chatMessagesData.current = [];
    relayGet.mockResolvedValue({ id: 999, name: "Fallback Model" });
  });
  afterEach(() => {
    cleanup();
  });

  it("ChatSurface derives ownerUserId=555001 without /users/me, passes it to MessageList & useSendMessage, and falls back for non-numeric or fansly accounts", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    render(<ChatSurface accountId="555001" fanId={100001} chat={CHAT} />, { wrapper: Wrap });
    await new Promise((r) => setTimeout(r, 25));

    expect(relayGet.mock.calls.some(([p]) => String(p) === "/api/of/v2/users/me")).toBe(false);
    expect(messageListSpy).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUserId: 555001 }),
    );
    expect(sendMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ fromUserId: 555001 }),
    );

    // Fansly platform must NOT use the numeric shortcut even if accountId is digits
    cleanup();
    qc.setQueryData(["accounts", "u1"], {
      accounts: [{ id: "777001", platform: "fansly", has_session: true }],
    });
    render(<ChatSurface accountId="777001" fanId={100001} chat={CHAT} />, { wrapper: Wrap });
    await waitFor(() =>
      expect(relayGet).toHaveBeenCalledWith("/api/of/v2/users/me", { accountId: "777001", priority: "background" }),
    );

    // Non-numeric alias also falls back to /users/me
    cleanup();
    render(<ChatSurface accountId="fansly_abc" fanId={100001} chat={CHAT} />, { wrapper: Wrap });
    await waitFor(() =>
      expect(relayGet).toHaveBeenCalledWith("/api/of/v2/users/me", { accountId: "fansly_abc", priority: "background" }),
    );
  });

  it("GroupPane skips /users/me for numeric OF accountId and aligns own messages on the right", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    chatMessagesData.current = [
      { id: 1, text: "my outbound msg", fromUser: { id: 555001 }, isFree: true, media: [] },
      { id: 2, text: "fan inbound msg", fromUser: { id: 100001 }, isFree: true, media: [] },
    ];

    render(
      <GroupPane accountId="555001" fanId={100001} onClose={vi.fn()} />,
      { wrapper: Wrap },
    );
    await new Promise((r) => setTimeout(r, 25));

    expect(relayGet.mock.calls.some(([p]) => String(p) === "/api/of/v2/users/me")).toBe(false);
    expect(sendMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ fromUserId: 555001 }),
    );

    const outRow = screen.getByText("my outbound msg").closest("div.flex");
    const inRow = screen.getByText("fan inbound msg").closest("div.flex");
    expect(outRow?.className).toContain("justify-end");
    expect(inRow?.className).toContain("justify-start");
  });
});
