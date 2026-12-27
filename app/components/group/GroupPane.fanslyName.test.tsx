import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const relayGet = vi.fn();

vi.mock("@/lib/relay", async (orig) => {
  const actual = await orig<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      ...actual.relay,
      get: (...args: unknown[]) => relayGet(...args),
    },
  };
});
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "Fansly Model" }));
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
vi.mock("@/hooks/useFan", () => ({
  useFan: () => ({ data: null }),
}));
vi.mock("@/hooks/useTranslateMode", () => ({
  useTranslateMode: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useTranslations", () => ({
  useTranslateStatus: () => ({ pending: false, error: false }),
}));
vi.mock("@/components/chat/MessageList", () => ({
  MessageList: () => <div data-testid="msg-list" />,
}));
vi.mock("@/components/chat/Composer", () => ({
  Composer: () => <div data-testid="composer" />,
}));

import { GroupPane } from "./GroupPane";

describe("GroupPane Fansly snowflake name fetch", () => {
  beforeEach(() => {
    relayGet.mockReset();
    relayGet.mockResolvedValue({
      "951404711209099264": {
        id: "951404711209099264",
        name: "Fansly Fan",
        username: "fanslyfan",
      },
    });
  });

  it("enables user lookup and renders the fan name for string snowflake fanIds", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { findByText } = render(
      <QueryClientProvider client={qc}>
        <GroupPane
          accountId="789937824869654528"
          fanId="951404711209099264"
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(relayGet).toHaveBeenCalledWith(
        "/api/of/v2/users/list?ids=951404711209099264&view=m",
        { accountId: "789937824869654528" },
      );
    });
    expect(await findByText("Fansly Fan")).toBeTruthy();
  });
});
