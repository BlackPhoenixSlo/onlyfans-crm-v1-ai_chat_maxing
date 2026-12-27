import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/useInboxRealtime", () => ({ useInboxRealtime: () => {} }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/components/chat/ChatList", () => ({
  ChatList: () => <div data-testid="chat-list" />,
}));
vi.mock("@/components/group/GroupPane", () => ({
  GroupPane: ({ accountId, fanId }: { accountId: string; fanId: number | string }) => (
    <div data-testid={`pane-${accountId}-${String(fanId)}`} />
  ),
}));

import GroupChatPage from "./page";

describe("GroupChatPage sessionStorage slot reload", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/group");
  });

  it("preserves Fansly string snowflake fanIds across reload", async () => {
    const fanslySlot = { accountId: "789937824869654528", fanId: "951404711209099264" };
    const ofSlot = { accountId: "1000001", fanId: 50001 };
    window.sessionStorage.setItem(
      "chatterly:group-slots",
      JSON.stringify([fanslySlot, ofSlot]),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { getAllByTestId } = render(
      <QueryClientProvider client={qc}>
        <GroupChatPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getAllByTestId("pane-1000001-50001").length).toBeGreaterThan(0);
      expect(getAllByTestId("pane-789937824869654528-951404711209099264").length).toBeGreaterThan(0);
    });

    const persisted = JSON.parse(window.sessionStorage.getItem("chatterly:group-slots") || "[]");
    expect(persisted).toEqual([fanslySlot, ofSlot]);
  });

  it("deduplicates string/number equivalent fanIds and drops invalid strings", async () => {
    window.sessionStorage.setItem(
      "chatterly:group-slots",
      JSON.stringify([
        { accountId: "1000001", fanId: "50001" },
        { accountId: "1000001", fanId: 50001 },
        { accountId: "1000001", fanId: "abc" },
        { accountId: "1000001", fanId: " " },
        { accountId: "1000001", fanId: "0" },
        { accountId: "1000001", fanId: "../x" },
      ]),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { getAllByTestId, queryByTestId } = render(
      <QueryClientProvider client={qc}>
        <GroupChatPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getAllByTestId("pane-1000001-50001").length).toBeGreaterThan(0);
    });

    expect(queryByTestId("pane-1000001-abc")).toBeNull();
    expect(queryByTestId("pane-1000001-0")).toBeNull();
    expect(queryByTestId("pane-1000001-../x")).toBeNull();

    const persisted = JSON.parse(window.sessionStorage.getItem("chatterly:group-slots") || "[]");
    expect(persisted).toEqual([{ accountId: "1000001", fanId: 50001 }]);
  });
});
