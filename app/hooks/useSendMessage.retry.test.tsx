import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { useChatMessages } from "@/hooks/useChatMessages";
import { useSendMessage } from "@/hooks/useSendMessage";
import { wipeIdentityStorage } from "@/contexts/UserContext";
import { adoptStoredEpoch, PERSIST_EPOCH_KEY } from "@/lib/rqPersistSync";
import type { OFChatItem, OFMessage, RelayContext, VaultMedia } from "@/lib/relay";

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn(() => Promise.resolve({ list: [], hasMore: false })),
    post: vi.fn(),
  },
  RelayError: class RelayError extends Error {
    status: number;
    body: unknown;
    constructor(status: number, body: unknown, message?: string) {
      super(message || `relay ${status}`);
      this.status = status;
      this.body = body;
    }
  },
}));
vi.mock("@/lib/events", () => ({
  eventBus: { isConnected: () => true, onStateChange: () => () => {} },
}));
vi.mock("@/lib/perfLog", () => ({
  perfOpId: () => "op",
  perfLog: () => {},
  perfDelivered: () => {},
  perfError: () => {},
  perfPaintPending: () => {},
  perfPaintOnce: () => {},
}));
vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 101, display_name: "Alice" } }),
}));

import { relay } from "@/lib/relay";
const relayPost = relay.post as unknown as Mock;

const ACCT = "70101";
const FAN = 200001;
const MSG_KEY = ["messages", ACCT, FAN] as const;

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData<OFMessage[]>(MSG_KEY, []);
  relayPost.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useSendMessage retry dedup, field preservation, and chat-switch recovery", () => {
  it("blocks double-click on retry() so only one HTTP POST fires and reuses X-Idempotency-Key", async () => {
    const retryDeferred = deferred<OFMessage>();
    let sendCalls = 0;
    const seenKeys: Array<string | null | undefined> = [];
    relayPost.mockImplementation((path: string, _body: unknown, ctx?: RelayContext) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) {
        sendCalls += 1;
        seenKeys.push(ctx?.idempotencyKey);
        if (sendCalls === 1) return Promise.reject(new Error("temporary 502"));
        return retryDeferred.promise;
      }
      return Promise.resolve({ ok: true });
    });

    const { result } = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { hookHandle, sender };
    }, { wrapper });

    await act(async () => {
      await result.current.sender.send({ text: "retry me" });
    });

    const failedRows = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]._failed).toBe(true);
    const failedTempId = failedRows[0]._tempId!;

    // Double-click retry synchronously in the same tick
    let r1!: Promise<void>;
    let r2!: Promise<void>;
    act(() => {
      r1 = result.current.sender.retry(failedTempId);
      r2 = result.current.sender.retry(failedTempId);
    });

    expect(sendCalls).toBe(2); // 1 initial + 1 retry (NOT 3!)
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);

    await act(async () => {
      retryDeferred.resolve({
        id: 8001,
        text: "<p>retry me</p>",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        media: [],
        mediaCount: 0,
        price: 0,
      });
      await Promise.all([r1, r2]);
    });

    const settled = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(settled).toHaveLength(1);
    expect(String(settled[0].id)).toBe("8001");
  });

  it("recovers failed retry after chat switch (unmount/remount) and never collides tempId on subsequent sends", async () => {
    let calls = 0;
    relayPost.mockImplementation((path: string, body: { text?: string }) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("fail once"));
        return Promise.resolve({
          id: 8100 + calls,
          text: `<p>${body?.text ?? ""}</p>`,
          fromUser: { id: Number(ACCT), name: "Model" },
          createdAt: new Date().toISOString(),
          media: [],
          mediaCount: 0,
          price: 0,
        });
      }
      return Promise.resolve({ ok: true });
    });

    const hook1 = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { hookHandle, sender };
    }, { wrapper });

    await act(async () => {
      await hook1.result.current.sender.send({ text: "first failed" });
    });
    const failedTempId = client.getQueryData<OFMessage[]>(MSG_KEY)![0]._tempId!;

    // Simulate switching away to another chat (unmounts ChatSurface + useSendMessage)
    hook1.unmount();

    // Return to the same chat (remounts fresh useSendMessage over the cached messages)
    const hook2 = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { hookHandle, sender };
    }, { wrapper });

    // Sending a new message must NOT collide with failedTempId or clobber the failed bubble
    await act(async () => {
      await hook2.result.current.sender.send({ text: "second ok" });
    });
    const afterSecond = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond.some((m) => m._tempId === failedTempId && m._failed)).toBe(true);
    expect(afterSecond.some((m) => String(m.id) === "8102")).toBe(true);

    // Retrying the original failed bubble must still work after the chat switch
    await act(async () => {
      await hook2.result.current.sender.retry(failedTempId);
    });
    const afterRetry = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(afterRetry).toHaveLength(2);
    expect(afterRetry.some((m) => String(m.id) === "8103")).toBe(true);
    expect(afterRetry.every((m) => !m._failed)).toBe(true);
  });

  it("isolates retry stash by (accountId, fanId) so one chat cannot retry another account's failed send", async () => {
    relayPost.mockRejectedValueOnce(new Error("fail acct1"));

    const h1 = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { sender };
    }, { wrapper });

    await act(async () => {
      await h1.result.current.sender.send({ text: "acct1 secret" });
    });
    const failedTempId = client.getQueryData<OFMessage[]>(MSG_KEY)![0]._tempId!;

    client.setQueryData<OFMessage[]>(["messages", "99999", FAN], []);
    const h2 = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: "99999", fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: "99999",
        fanId: FAN,
        fromUserId: 99999,
        fromUserName: "Other",
        hookHandle,
      });
      return { sender };
    }, { wrapper });

    await act(async () => {
      await h2.result.current.sender.retry(failedTempId);
    });
    // Only the initial failed send happened; cross-account retry was a no-op
    expect(relayPost).toHaveBeenCalledTimes(1);
  });

  it("preserves lockedText, previews, replyToMessage, and giphyId on initial optimistic bubble and retry", async () => {
    const retryDeferred = deferred<OFMessage>();
    let n = 0;
    relayPost.mockImplementation((path: string) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) {
        n += 1;
        return n === 1 ? Promise.reject(new Error("fail once")) : retryDeferred.promise;
      }
      return Promise.resolve({ ok: true });
    });

    const { result } = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { sender };
    }, { wrapper });

    const attached: VaultMedia[] = [{
      id: 5001,
      type: "photo",
      files: { thumb: { url: "https://cdn.example/t.jpg" } },
    }];
    const quotedSnap = { id: 44, text: "quoted fan msg", fromUser: { id: FAN, name: "Fan" } };

    await act(async () => {
      await result.current.sender.send({
        text: "ppv text",
        price: 25,
        lockedText: true,
        attached,
        previews: [5001],
        replyToMessageId: 44,
        replyToMessage: quotedSnap,
        giphyId: "gif123",
      });
    });

    const initial = client.getQueryData<OFMessage[]>(MSG_KEY)![0];
    expect(initial.lockedText).toBe(true);
    expect(initial.previews).toEqual([5001]);
    expect(initial.replyToMessage).toEqual(quotedSnap);
    expect(initial.giphyId).toBe("gif123");

    let retryPromise!: Promise<void>;
    act(() => {
      retryPromise = result.current.sender.retry(initial._tempId!);
    });

    const retrying = client.getQueryData<OFMessage[]>(MSG_KEY)![0];
    expect(retrying._pending).toBe(true);
    expect(retrying.lockedText).toBe(true);
    expect(retrying.previews).toEqual([5001]);
    expect(retrying.replyToMessage).toEqual(quotedSnap);
    expect(retrying.giphyId).toBe("gif123");

    await act(async () => {
      retryDeferred.resolve({
        id: 8200,
        text: "<p>ppv text</p>",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        price: 25,
        lockedText: true,
        previews: [5001],
        replyToMessageId: 44,
        replyToMessage: quotedSnap,
        giphyId: "gif123",
        media: [{ id: 5001, type: "photo", files: { thumb: { url: "https://cdn.example/t.jpg" } } }],
        mediaCount: 1,
      });
      await retryPromise;
    });
  });

  it("matches string vs number fanId in patchChatListAfterSend via sameUserId", async () => {
    relayPost.mockResolvedValue({
      id: 8300,
      text: "<p>hi</p>",
      fromUser: { id: Number(ACCT), name: "Model" },
      createdAt: new Date().toISOString(),
      media: [],
      mediaCount: 0,
      price: 0,
    });

    const key = ["chats", "all", ACCT, null, null, null, 30] as const;
    const row: OFChatItem = {
      __accountId: ACCT,
      withUser: { id: String(FAN), name: "Fan" },
      hasUnread: true,
      unreadMessagesCount: 2,
      lastMessage: { id: 1, text: "old", fromUser: { id: String(FAN) }, createdAt: "2026-06-04T00:00:00Z" },
    };
    client.setQueryData(key, { pages: [{ rows: [row], hasMore: false }], pageParams: [undefined] });

    const { result } = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { sender };
    }, { wrapper });

    await act(async () => {
      await result.current.sender.send({ text: "hi" });
    });

    const updated = (client.getQueryData<{ pages: Array<{ rows: OFChatItem[] }> }>(key))!.pages[0].rows[0];
    expect(updated.lastMessage?.text).toBe("hi");
    expect(updated.hasUnread).toBe(false);
  });

  it("forwards idempotencyKey as X-Idempotency-Key header in relay.post", async () => {
    const actualRelay = await vi.importActual<typeof import("@/lib/relay")>("@/lib/relay");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 1 }), { status: 200 }),
    );
    try {
      await actualRelay.relay.post(
        "/api/of/v2/chats/200001/messages",
        { text: "hi" },
        { accountId: ACCT, idempotencyKey: "idem-abc-123" },
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const init = fetchSpy.mock.calls[0][1];
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Idempotency-Key")).toBe("idem-abc-123");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("never reuses tempId -1 after reload/popout when a delivered cached row kept _tempId -1", async () => {
    vi.resetModules();
    const { QueryClient: FreshQC, QueryClientProvider: FreshProvider } = await import("@tanstack/react-query");
    const { relay: freshRelay } = await import("@/lib/relay");
    const { useChatMessages: freshUseChatMessages } = await import("@/hooks/useChatMessages");
    const { useSendMessage: freshUseSendMessage } = await import("@/hooks/useSendMessage");

    const freshPost = freshRelay.post as unknown as Mock;
    let calls = 0;
    freshPost.mockImplementation((path: string) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            id: 9002,
            text: "<p>after reload ok</p>",
            fromUser: { id: Number(ACCT), name: "Model" },
            createdAt: new Date().toISOString(),
            media: [],
            mediaCount: 0,
            price: 0,
          });
        }
        return Promise.reject(new Error("after reload fail"));
      }
      return Promise.resolve({ ok: true });
    });

    const freshClient = new FreshQC({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    freshClient.setQueryData<OFMessage[]>(MSG_KEY, [
      {
        id: 9001,
        _tempId: -1,
        text: "<p>delivered ppv</p>",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        media: [],
        mediaCount: 1,
        price: 20,
      },
    ]);

    function freshWrapper({ children }: { children: ReactNode }) {
      return <FreshProvider client={freshClient}>{children}</FreshProvider>;
    }

    const { result } = renderHook(() => {
      const hookHandle = freshUseChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = freshUseSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { sender };
    }, { wrapper: freshWrapper });

    await act(async () => {
      await result.current.sender.send({ text: "after reload ok" });
    });
    await act(async () => {
      await result.current.sender.send({ text: "after reload fail" });
    });

    const rows = freshClient.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(rows).toHaveLength(3);
    const ppv = rows.find((m) => String(m.id) === "9001");
    expect(ppv).toBeDefined();
    expect(ppv!.price).toBe(20);
    expect(ppv!._failed).toBeFalsy();
    expect(rows.some((m) => String(m.id) === "9002")).toBe(true);
    const failed = rows.find((m) => m._failed);
    expect(failed).toBeDefined();
    expect(Number(failed!.id)).toBeLessThan(-1);
  });

  function renderSender() {
    return renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      const sender = useSendMessage({
        accountId: ACCT,
        fanId: FAN,
        fromUserId: Number(ACCT),
        fromUserName: "Model",
        hookHandle,
      });
      return { hookHandle, sender };
    }, { wrapper });
  }

  it.each(["resolve", "reject"] as const)(
    "never recreates the thread when the identity was wiped mid-send (%s)",
    async (outcome) => {
      const post = deferred<OFMessage>();
      relayPost.mockImplementation((path: string) =>
        path === `/api/of/v2/chats/${FAN}/messages` ? post.promise : Promise.resolve({ ok: true }));
      const hook = renderSender();
      let sending!: Promise<unknown>;
      act(() => { sending = hook.result.current.sender.send({ text: "old login" }); });
      const tempId = client.getQueryData<OFMessage[]>(MSG_KEY)![0]._tempId!;
      hook.unmount();
      client.clear();

      await act(async () => {
        if (outcome === "resolve") {
          post.resolve({ id: 9901, text: "old login", fromUser: { id: Number(ACCT) }, createdAt: new Date().toISOString() } as OFMessage);
        } else {
          post.reject(new Error("boom"));
        }
        await sending;
      });
      hook.result.current.sender.cancelOptimistic(tempId);

      expect(client.getQueryCache().findAll({ queryKey: ["messages"] })).toHaveLength(0);
    },
  );

  it("never recreates the thread when an older page lands after an identity wipe", async () => {
    const page = deferred<{ list: OFMessage[]; hasMore: boolean }>();
    (relay.get as unknown as Mock).mockReturnValueOnce(page.promise);
    client.setQueryData<OFMessage[]>(MSG_KEY, [
      { id: 500, text: "head", fromUser: { id: FAN }, createdAt: "2026-06-04T00:00:00Z" } as OFMessage,
    ]);
    const hook = renderSender();
    let loading!: Promise<unknown>;
    act(() => { loading = hook.result.current.hookHandle.loadOlder(); });
    hook.unmount();
    client.clear();
    await act(async () => {
      page.resolve({ list: [{ id: 400, text: "old login", fromUser: { id: FAN }, createdAt: "2026-06-03T00:00:00Z" } as OFMessage], hasMore: false });
      await loading;
    });
    expect(client.getQueryCache().findAll({ queryKey: ["messages"] })).toHaveLength(0);
  });

  it("retries within the relay's 24h key memory but never after it", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      relayPost.mockRejectedValue(new Error("lost response"));
      const { result } = renderSender();
      await act(async () => { await result.current.sender.send({ text: "maybe delivered" }); });
      const tempId = client.getQueryData<OFMessage[]>(MSG_KEY)![0]._tempId!;
      expect(relayPost).toHaveBeenCalledTimes(1);

      now += 22 * 60 * 60 * 1000;
      await act(async () => { await result.current.sender.retry(tempId); });
      expect(relayPost).toHaveBeenCalledTimes(2);

      now += 2 * 60 * 60 * 1000;
      await act(async () => { await result.current.sender.retry(tempId); });
      expect(relayPost).toHaveBeenCalledTimes(2);
      expect(client.getQueryData<OFMessage[]>(MSG_KEY)![0]).toMatchObject({
        _failed: true,
        _pending: false,
        _failedReason: "Too old to retry safely. Check the chat, then send it again.",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("explains a retry whose payload is gone (201 failed sends) instead of doing nothing", async () => {
    relayPost.mockRejectedValue(new Error("offline"));
    const { result } = renderSender();
    await act(async () => {
      for (let i = 0; i < 201; i++) await result.current.sender.send({ text: `m${i}` });
    });
    const rows = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(rows).toHaveLength(201);
    const posts = relayPost.mock.calls.length;

    await act(async () => { await result.current.sender.retry(rows[0]._tempId!); });
    expect(relayPost).toHaveBeenCalledTimes(posts);
    expect(client.getQueryData<OFMessage[]>(MSG_KEY)![0]).toMatchObject({
      _failed: true,
      _failedReason: "Can't retry this one. Check the chat, then send it again.",
    });

    await act(async () => { await result.current.sender.retry(rows[200]._tempId!); });
    expect(relayPost).toHaveBeenCalledTimes(posts + 1);
  });

  it.each([
    ["is accepted", (d: ReturnType<typeof deferred<OFMessage>>) => d.resolve({
      id: 9001, text: "<p>old login</p>", fromUser: { id: Number(ACCT), name: "Model" },
      createdAt: new Date().toISOString(), media: [], mediaCount: 0, price: 0,
    })],
    ["fails", (d: ReturnType<typeof deferred<OFMessage>>) => d.reject(new Error("502"))],
  ])("keeps an old login's send out of the same thread opened by the next login when it %s", async (_name, answer) => {
    const post = deferred<OFMessage>();
    relayPost.mockImplementation((path: string) =>
      path === `/api/of/v2/chats/${FAN}/messages` ? post.promise : Promise.resolve({ ok: true }));
    const { result } = renderHook(() => {
      const hookHandle = useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false });
      return useSendMessage({ accountId: ACCT, fanId: FAN, fromUserId: Number(ACCT), fromUserName: "Model", hookHandle });
    }, { wrapper });
    let sent!: Promise<void>;
    act(() => { sent = result.current.send({ text: "old login" }); });
    expect(client.getQueryData<OFMessage[]>(MSG_KEY)).toHaveLength(1);

    client.clear();
    wipeIdentityStorage();
    const next = [{ id: 5, text: "next login", createdAt: "2026-12-28T10:00:00Z" }] as unknown as OFMessage[];
    client.setQueryData<OFMessage[]>(MSG_KEY, next);
    await act(async () => { answer(post); await sent.catch(() => {}); });

    expect(client.getQueryData<OFMessage[]>(MSG_KEY)).toEqual(next);
  });

  it("reconciles a send that was in flight when this window rejoined the same login", async () => {
    const post = deferred<OFMessage>();
    relayPost.mockImplementation((path: string) =>
      path === `/api/of/v2/chats/${FAN}/messages` ? post.promise : Promise.resolve({ ok: true }));
    const { result } = renderSender();
    let sent!: Promise<void>;
    act(() => { sent = result.current.sender.send({ text: "same login" }); });
    expect(client.getQueryData<OFMessage[]>(MSG_KEY)![0]._pending).toBe(true);

    window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u1:");
    adoptStoredEpoch();
    await act(async () => {
      post.resolve({
        id: 9100, text: "<p>same login</p>", fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(), media: [], mediaCount: 0, price: 0,
      } as OFMessage);
      await sent;
    });

    const rows = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(rows.map((m) => String(m.id))).toEqual(["9100"]);
    expect(rows[0]._pending).toBeFalsy();
  });
});
