import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const relayGet = vi.fn();
const relayPost = vi.fn();

vi.mock("@/lib/relay", async (orig) => {
  const actual = await orig<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      ...actual.relay,
      get: (...args: unknown[]) => relayGet(...args),
      post: (...args: unknown[]) => relayPost(...args),
    },
  };
});
vi.mock("@/hooks/useInboxRealtime", () => ({ useInboxRealtime: () => {} }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/components/chat/ChatList", () => ({
  ChatList: () => <div data-testid="chat-list" />,
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "Model" }));
vi.mock("@/hooks/useChatMessages", () => ({
  useChatMessages: () => ({
    data: [],
    isLoading: false,
    isPending: false,
    isFetching: false,
    error: null,
    hasMore: false,
    loadingOlder: false,
    loadOlder: vi.fn(),
    refresh: vi.fn(),
    appendLocal: vi.fn(),
    reconcileLocal: vi.fn(),
    failLocal: vi.fn(),
    dropLocal: vi.fn(),
  }),
}));
vi.mock("@/hooks/useSendMessage", () => ({
  useSendMessage: () => ({ send: vi.fn(), retry: vi.fn(), inflight: 0 }),
}));
vi.mock("@/hooks/useChatAttribution", () => ({
  useChatAttribution: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useFan", () => ({ useFan: () => ({ data: null }) }));
vi.mock("@/hooks/useTranslateMode", () => ({ useTranslateMode: () => [false, vi.fn()] }));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslateStatus: () => ({ pending: false, error: false }),
}));
vi.mock("@/components/chat/MessageList", () => ({
  MessageList: () => <div data-testid="msg-list" />,
}));
vi.mock("@/components/chat/Composer", () => ({
  Composer: () => <div data-testid="composer" />,
}));

import GroupChatPage from "./page";
import { GROUP_REPLACE_EVENT } from "@/lib/groupChannel";

const SLOTS = [
  { accountId: "789937824869654528", fanId: "951404711209099264" },
  { accountId: "789937824869654528", fanId: "951404711209099265" },
  { accountId: "1000001", fanId: 50001 },
];

const mqListeners = new Set<() => void>();
let lgUpNow = false;

function setViewport(lgUp: boolean) {
  lgUpNow = lgUp;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query === "(min-width: 1024px)" ? lgUpNow : false,
      media: query,
      addEventListener: (_: string, cb: () => void) => { mqListeners.add(cb); },
      removeEventListener: (_: string, cb: () => void) => { mqListeners.delete(cb); },
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
}

function markReadCalls() {
  return relayPost.mock.calls.filter(([path]) => String(path).endsWith("/mark-as-read"));
}

async function renderGroup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <GroupChatPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(view.getAllByTitle("Open full chat in new tab").length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 20));
  return view;
}

describe("GroupChatPage mark-as-read only for visible panes", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/group");
    window.sessionStorage.setItem("chatterly:group-slots", JSON.stringify(SLOTS));
    relayGet.mockReset();
    relayGet.mockResolvedValue({});
    relayPost.mockReset();
    relayPost.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    mqListeners.clear();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it("phone width marks only the active pane read", async () => {
    setViewport(false);
    const view = await renderGroup();
    expect(view.getAllByTitle("Open full chat in new tab")).toHaveLength(1);
    expect(markReadCalls()).toHaveLength(1);
    expect(markReadCalls()[0][0]).toBe("/api/of/v2/chats/50001/mark-as-read");
  });

  it("desktop width marks each visible pane read once", async () => {
    setViewport(true);
    const view = await renderGroup();
    expect(view.getAllByTitle("Open full chat in new tab")).toHaveLength(3);
    expect(markReadCalls()).toHaveLength(3);
  });

  it("phone-width replace marks only the landing pane read", async () => {
    window.sessionStorage.setItem("chatterly:group-slots", JSON.stringify([SLOTS[0]]));
    setViewport(false);
    await renderGroup();
    expect(markReadCalls()).toHaveLength(1);

    const next = [
      { accountId: "1000001", fanId: 11 },
      { accountId: "1000001", fanId: 12 },
      { accountId: "1000001", fanId: 13 },
    ];
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GROUP_REPLACE_EVENT, { detail: { slots: next } }));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(markReadCalls().slice(1).map(([p]) => p)).toEqual(["/api/of/v2/chats/13/mark-as-read"]);
  });

  it("a pane draft survives crossing the desktop breakpoint", async () => {
    setViewport(true);
    const view = await renderGroup();
    const draftBox = () => view.container.querySelectorAll("textarea")[0] as HTMLTextAreaElement;
    fireEvent.change(draftBox(), { target: { value: "half typed" } });

    act(() => { lgUpNow = false; mqListeners.forEach((cb) => cb()); });
    expect(view.container.querySelectorAll("textarea")).toHaveLength(1);
    act(() => { lgUpNow = true; mqListeners.forEach((cb) => cb()); });

    expect(view.container.querySelectorAll("textarea")).toHaveLength(3);
    expect(draftBox().value).toBe("half typed");
  });
});
