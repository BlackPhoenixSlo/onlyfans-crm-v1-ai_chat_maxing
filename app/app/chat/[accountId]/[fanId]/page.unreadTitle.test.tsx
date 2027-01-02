import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/events", () => ({
  eventBus: {
    on: () => () => {},
    isConnected: () => true,
    onStateChange: () => () => {},
    onResumeAfterDrop: () => () => {},
  },
}));

vi.mock("@/components/chat/ChatSurface", () => ({
  ChatSurface: () => <div data-testid="chat-surface" />,
}));

vi.mock("@/hooks/useAccounts", () => ({
  useAccountLabel: () => "Fansly Creator",
  useActiveAccounts: () => [{ id: "700000000000000001", nickname: "Fansly Creator" }],
}));

vi.mock("@/hooks/useOFUser", () => ({
  useOFUser: () => ({ data: { id: "951404711209099264", name: "Fansly Fan", username: "ffan" } }),
}));

import ChatPopoutPage from "./page";
import type { OFMessage } from "@/lib/relay";

const ACCOUNT_ID = "700000000000000001";
const FAN_ID = "951404711209099264";

describe("ChatPopoutPage PopoutUnreadTitle Fansly snowflake ids", () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.title = "";
  });

  it("increments hidden-tab unread title for Fansly snowflake ids that collide under Number()", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Both 64-bit snowflakes round to 951605852249276400 under float64 Number().
    const initialMsg = {
      id: "951605852249276416",
      text: "first",
      fromUser: { id: FAN_ID, name: "Fansly Fan" },
      createdAt: "2026-06-01T10:00:00Z",
    } as OFMessage;
    const nextMsg = {
      id: "951605852249276420",
      text: "second",
      fromUser: { id: FAN_ID, name: "Fansly Fan" },
      createdAt: "2026-06-01T10:01:00Z",
    } as OFMessage;

    qc.setQueryData<OFMessage[]>(["messages", ACCOUNT_ID, FAN_ID], [initialMsg]);

    const params = Promise.resolve({ accountId: ACCOUNT_ID, fanId: FAN_ID });
    await act(async () => {
      render(
        <QueryClientProvider client={qc}>
          <Suspense fallback={null}>
            <ChatPopoutPage params={params} />
          </Suspense>
        </QueryClientProvider>,
      );
      await params;
    });

    await waitFor(() => expect(document.title).toBe("Fansly Fan · Fastt"));

    act(() => {
      qc.setQueryData<OFMessage[]>(["messages", ACCOUNT_ID, FAN_ID], [initialMsg, nextMsg]);
    });

    await waitFor(() => expect(document.title).toBe("(1) Fansly Fan · Fastt"));
  });
});
