import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { mergeTopPage, useChatMessages } from "@/hooks/useChatMessages";
import { insertByCreatedAt } from "@/hooks/useInboxRealtime";
import { useSendMessage } from "@/hooks/useSendMessage";
import type { OFMessage, VaultMedia } from "@/lib/relay";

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

function workerOutboundRow(id: number, over: Partial<OFMessage> = {}): OFMessage {
  return {
    id,
    text: "hey",
    fromUser: { id: Number(ACCT), name: "Model" },
    toUser: { id: FAN },
    createdAt: new Date().toISOString(),
    media: [],
    mediaCount: 0,
    price: 0,
    ...over,
  } as OFMessage;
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

describe("useChatMessages id-based reconcile and worker-row isolation", () => {
  it("keeps a failed manual send visible when an outbound worker row with identical text arrives mid-flight", async () => {
    const httpAck = deferred<OFMessage>();
    relayPost.mockImplementation((path: string) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) return httpAck.promise;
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

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.sender.send({ text: "hey" });
    });

    // Worker row (automation / scheduled_send via events.publish_db_message) arrives with same text
    act(() => {
      client.setQueryData<OFMessage[]>(MSG_KEY, (prev = []) =>
        insertByCreatedAt(prev, workerOutboundRow(9001, { text: "hey" })),
      );
    });

    await act(async () => {
      httpAck.reject(new Error("upstream 502"));
      await sendPromise;
    });

    const settled = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(settled).toHaveLength(2);
    const workerRow = settled.find((m) => String(m.id) === "9001");
    const failedRow = settled.find((m) => Number(m.id) < 0);
    expect(workerRow).toBeDefined();
    expect(workerRow!._failed).toBeFalsy();
    expect(failedRow).toBeDefined();
    expect(failedRow!._failed).toBe(true);
  });

  it("keeps a failed GIF send visible and never stamps giphyId onto an empty-text worker media row", async () => {
    const httpAck = deferred<OFMessage>();
    relayPost.mockImplementation((path: string) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) return httpAck.promise;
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

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.sender.send({ text: "", giphyId: "gif123" });
    });

    // Worker media row without caption (publish_db_message emits text "" and mediaCount 0)
    act(() => {
      client.setQueryData<OFMessage[]>(MSG_KEY, (prev = []) =>
        insertByCreatedAt(prev, workerOutboundRow(9002, { text: "", mediaCount: 0 })),
      );
    });

    await act(async () => {
      httpAck.reject(new Error("upstream 502"));
      await sendPromise;
    });

    const settled = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(settled).toHaveLength(2);
    const workerRow = settled.find((m) => String(m.id) === "9002");
    const failedGif = settled.find((m) => Number(m.id) < 0);
    expect(workerRow).toBeDefined();
    expect(workerRow!.giphyId).toBeUndefined();
    expect(workerRow!._failed).toBeFalsy();
    expect(failedGif).toBeDefined();
    expect(failedGif!.giphyId).toBe("gif123");
    expect(failedGif!._failed).toBe(true);
  });

  it("collapses to 1 row and keeps authoritative HTTP fields when a poll returns the real row before HTTP ack", async () => {
    const httpAck = deferred<OFMessage>();
    relayPost.mockImplementation((path: string) => {
      if (path === `/api/of/v2/chats/${FAN}/messages`) return httpAck.promise;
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

    const attached: VaultMedia[] = [{
      id: 5001,
      type: "photo",
      files: {
        thumb: { url: "https://cdn.example/opt-thumb.jpg" },
        full: { url: "https://cdn.example/opt-full.jpg" },
      },
    }];
    const quotedSnap = { id: 10, text: "original", fromUser: { id: FAN, name: "Fan" } };

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.sender.send({
        text: "hello there",
        price: 15,
        lockedText: true,
        attached,
        previews: [5001],
        replyToMessageId: 10,
        replyToMessage: quotedSnap,
      });
    });

    // A background poll returns the real row 9003 before HTTP POST ack resolves
    act(() => {
      client.setQueryData<OFMessage[]>(MSG_KEY, (prev = []) =>
        mergeTopPage(prev, [{
          id: 9003,
          text: "<p>hello there</p>",
          fromUser: { id: Number(ACCT), name: "Model" },
          createdAt: new Date().toISOString(),
          price: 15,
          mediaCount: 1,
          media: [],
        }]),
      );
    });

    await act(async () => {
      httpAck.resolve({
        id: 9003,
        text: "<p>hello there</p>",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        price: 15,
        lockedText: true,
        previews: [5001],
        replyToMessageId: 10,
        replyToMessage: quotedSnap,
        releaseForms: [{ id: 88, name: "Collab", type: "user", partnerSource: "tag" }],
        mediaCount: 1,
        media: [{
          id: 5001,
          type: "photo",
          files: {
            thumb: { url: "https://cdn.example/server-thumb.jpg" },
            source: { url: "https://cdn.example/server-src.jpg" },
          },
        }],
      });
      await sendPromise;
    });

    const settled = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(settled).toHaveLength(1);
    expect(String(settled[0].id)).toBe("9003");
    expect(settled[0]._pending).toBe(false);
    expect(settled[0].media?.[0]?.files?.thumb?.url).toBe("https://cdn.example/server-thumb.jpg");
    expect(settled[0].lockedText).toBe(true);
    expect(settled[0].previews).toEqual([5001]);
    expect(settled[0].releaseForms).toEqual([{ id: 88, name: "Collab", type: "user", partnerSource: "tag" }]);
    expect(settled[0].replyToMessage?.id).toBe(10);
  });

  it("leaves a delivered cached row with _tempId -1 untouched on reconcile, failure, and drop of a new send numbered -1", () => {
    const delivered: OFMessage = {
      id: 9001,
      _tempId: -1,
      text: "<p>paid ppv</p>",
      fromUser: { id: Number(ACCT), name: "Model" },
      createdAt: new Date().toISOString(),
      media: [],
      mediaCount: 1,
      price: 20,
    };

    const { result } = renderHook(
      () => useChatMessages({ accountId: ACCT, fanId: FAN, enabled: false }),
      { wrapper },
    );

    // Success path: new send with tempId -1 reconciles to 9002 without touching 9001
    client.setQueryData<OFMessage[]>(MSG_KEY, [delivered]);
    act(() => {
      result.current.appendLocal({
        id: -1,
        _tempId: -1,
        _pending: true,
        text: "second send",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        media: [],
        mediaCount: 0,
        price: 0,
      });
      result.current.reconcileLocal(-1, {
        id: 9002,
        text: "<p>second send</p>",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        media: [],
        mediaCount: 0,
        price: 0,
      });
    });

    const afterSuccess = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(afterSuccess.map((m) => String(m.id))).toEqual(["9001", "9002"]);
    expect(afterSuccess[0].text).toBe("<p>paid ppv</p>");
    expect(afterSuccess[0].price).toBe(20);
    expect(afterSuccess[0]._failed).toBeFalsy();

    // Failure + drop path: new send with tempId -1 fails and is dropped without turning 9001 red or deleting it
    client.setQueryData<OFMessage[]>(MSG_KEY, [delivered]);
    act(() => {
      result.current.appendLocal({
        id: -1,
        _tempId: -1,
        _pending: true,
        text: "failing send",
        fromUser: { id: Number(ACCT), name: "Model" },
        createdAt: new Date().toISOString(),
        media: [],
        mediaCount: 0,
        price: 0,
      });
      result.current.failLocal(-1, { reason: "HTTP 502" });
    });

    const afterFail = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(afterFail).toHaveLength(2);
    const keep9001 = afterFail.find((m) => String(m.id) === "9001")!;
    const failNeg1 = afterFail.find((m) => String(m.id) === "-1")!;
    expect(keep9001._failed).toBeFalsy();
    expect(keep9001.price).toBe(20);
    expect(failNeg1._failed).toBe(true);

    act(() => {
      result.current.dropLocal(-1);
    });
    const afterDrop = client.getQueryData<OFMessage[]>(MSG_KEY)!;
    expect(afterDrop.map((m) => String(m.id))).toEqual(["9001"]);
  });
});
