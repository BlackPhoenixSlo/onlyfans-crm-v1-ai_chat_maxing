import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { relayPost, relayDelete, relayGet } = vi.hoisted(() => ({
  relayPost: vi.fn(), relayDelete: vi.fn(), relayGet: vi.fn(),
}));
vi.mock("@/lib/relay", () => ({
  relay: { post: relayPost, get: relayGet, delete: relayDelete },
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Chatter" } }),
}));

import { useSendMessage } from "./useSendMessage";
import { useCancelMassMessage } from "./useMassMessages";
import { useScheduledMessages } from "./useScheduledMessages";
import { scheduledSendsKey, useServerScheduledSends } from "./useServerScheduledSends";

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
    expect(spy).not.toHaveBeenCalledWith({ queryKey: scheduledSendsKey("555001", 100001) });
  });

  it("also invalidates the server-scheduled list when the schedule returns a job_id (Fansly)", async () => {
    relayPost.mockResolvedValue({ job_id: "job-1" });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, "invalidateQueries");
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useSendMessage({
          accountId: "555001",
          fanId: 100001,
          fromUserId: 555001,
          fromUserName: "Model Alpha",
          hookHandle: { appendLocal: vi.fn(), reconcileLocal: vi.fn(), failLocal: vi.fn(), dropLocal: vi.fn(), refresh: vi.fn() } as never,
        }),
      { wrapper: Wrap },
    );

    const farFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    await act(async () => {
      await result.current.send({ text: "Later", scheduledAt: farFuture });
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: scheduledSendsKey("555001", 100001) });
  });

  it("a schedule made while the calendar's first GET is in flight still shows up", async () => {
    let resolveFirst!: (v: unknown) => void;
    relayGet.mockReset();
    relayGet
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValue({
        list: [{ type: "chat", publishDateTime: "2030-01-01T00:00:00Z", entity: { id: 5, text: "Later" } }],
      });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({
        cal: useScheduledMessages(["555001"]),
        send: useSendMessage({
          accountId: "555001",
          fanId: 100001,
          fromUserId: 555001,
          fromUserName: "Model Alpha",
          hookHandle: { appendLocal: vi.fn(), reconcileLocal: vi.fn(), failLocal: vi.fn(), dropLocal: vi.fn(), refresh: vi.fn() } as never,
        }),
      }),
      { wrapper: Wrap },
    );
    await waitFor(() => expect(relayGet).toHaveBeenCalledTimes(1));

    const farFuture = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    await act(async () => {
      await result.current.send.send({ text: "Later", scheduledAt: farFuture });
    });
    await act(async () => { resolveFirst({ list: [] }); });

    await waitFor(() => expect(result.current.cal.rows.map((r) => r.id)).toEqual([5]));
    expect(relayGet).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["near-term (server executor)", 5 * 60 * 1000, { id: 1 }],
    ["Fansly long-term (job_id)", 2 * 60 * 60 * 1000, { job_id: 42 }],
  ])("a %s schedule made while the first scheduled-sends GET is in flight still shows up", async (_label, delay, postResp) => {
    let resolveFirst!: (v: unknown) => void;
    relayPost.mockResolvedValue(postResp);
    relayGet.mockReset();
    relayGet.mockImplementation((path: string) => {
      if (!path.startsWith("/api/of/v2/scheduled-sends")) return Promise.resolve({ list: [] });
      if (!resolveFirst) return new Promise((r) => { resolveFirst = r; });
      return Promise.resolve({ list: [{ job_id: 42, run_at: "2030-01-01T00:00:00Z", text: "Later" }] });
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({
        sends: useServerScheduledSends("555001", 100001),
        send: useSendMessage({
          accountId: "555001",
          fanId: 100001,
          fromUserId: 555001,
          fromUserName: "Model Alpha",
          hookHandle: { appendLocal: vi.fn(), reconcileLocal: vi.fn(), failLocal: vi.fn(), dropLocal: vi.fn(), refresh: vi.fn() } as never,
        }),
      }),
      { wrapper: Wrap },
    );
    await waitFor(() => expect(resolveFirst).toBeTypeOf("function"));

    const at = new Date(Date.now() + delay).toISOString();
    await act(async () => {
      await result.current.send.send({ text: "Later", scheduledAt: at });
    });
    await act(async () => { resolveFirst({ list: [] }); });

    await waitFor(() => expect(result.current.sends.data?.map((r) => r.job_id)).toEqual([42]));
    const sendsGets = relayGet.mock.calls.filter(([p]) => String(p).startsWith("/api/of/v2/scheduled-sends"));
    expect(sendsGets).toHaveLength(2);
  });

  it("cancelling a queued mass message invalidates the scheduled calendar", async () => {
    relayDelete.mockResolvedValue({});
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, "invalidateQueries");
    const Wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useCancelMassMessage(), { wrapper: Wrap });

    await act(async () => {
      await result.current.mutateAsync({ id: 7, accountId: "555001" });
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: ["scheduled", "555001"] });
  });
});
