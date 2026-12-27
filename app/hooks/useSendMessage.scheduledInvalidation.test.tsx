import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { relayPost } = vi.hoisted(() => ({ relayPost: vi.fn() }));
vi.mock("@/lib/relay", () => ({
  relay: { post: relayPost, get: vi.fn(), delete: vi.fn() },
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));

import { useSendMessage } from "./useSendMessage";

describe("useSendMessage OF-scheduled invalidation", () => {
  beforeEach(() => {
    relayPost.mockReset();
    relayPost.mockResolvedValue({ id: 99 });
  });
  afterEach(() => {
    cleanup();
  });

  it("invalidates ['scheduled', accountId] after scheduling an OF-side chat message", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, "invalidateQueries");
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const hookHandle = {
      appendLocal: vi.fn(),
      reconcileLocal: vi.fn(),
      failLocal: vi.fn(),
      dropLocal: vi.fn(),
      refresh: vi.fn(),
    } as never;

    const { result } = renderHook(
      () =>
        useSendMessage({
          accountId: "555001",
          fanId: 100001,
          fromUserId: 555001,
          fromUserName: "Model Alpha",
          hookHandle,
        }),
      { wrapper: Wrap },
    );

    const farFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    await act(async () => {
      await result.current.send({ text: "See you later", scheduledAt: farFuture });
    });

    expect(relayPost).toHaveBeenCalledWith(
      "/api/of/v2/chats/100001/messages/scheduled",
      expect.objectContaining({ text: "See you later", scheduled_date: farFuture }),
      expect.objectContaining({ accountId: "555001" }),
    );
    expect(spy).toHaveBeenCalledWith({ queryKey: ["scheduled", "555001"] });
  });
});
