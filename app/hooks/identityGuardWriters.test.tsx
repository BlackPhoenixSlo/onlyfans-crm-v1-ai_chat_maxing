import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const settle = vi.hoisted(() => ({ calls: [] as Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> }));
vi.mock("@/lib/relay", () => {
  const held = () => new Promise((resolve, reject) => { settle.calls.push({ resolve, reject }); });
  return {
    relay: { get: vi.fn(held), post: vi.fn(held), put: vi.fn(held), patch: vi.fn(held), delete: vi.fn(held) },
    RelayError: class RelayError extends Error {},
  };
});

import { wipeIdentityStorage } from "@/contexts/UserContext";
import type { OFMessage } from "@/lib/relay";
import { useDescribeImage } from "./useChatImageDesc";
import { useChatMessages } from "./useChatMessages";
import { useFan } from "./useFan";
import { useLikeMessage } from "./useLikeMessage";
import { useMassExclude } from "./useMassExclude";
import { rosterCountsKey, useRosterCountActions } from "./useRosterCounts";
import { useSaveScriptChatterConfig } from "./useScriptChatter";
import { useSaveSecrets } from "./useSecrets";
import { useToggleReplyOnSubscribe } from "./useTemplates";
import { useSaveTenantKeys } from "./useTenantKeys";
import { useTogglePinMessage } from "./useTogglePinMessage";
import { useUnsendMessage } from "./useUnsendMessage";
import { useSaveVaultAiConfig } from "./useVaultAiConfig";

const A = "acct1";
const F = 42;
const msg = (id: number, over: Partial<OFMessage> = {}) => ({
  id, text: `m${id}`, fromUser: { id: 7 }, createdAt: `2026-12-28T10:00:${String(id).padStart(2, "0")}Z`, media: [], ...over,
} as unknown as OFMessage);
const thread = ["messages", A, F];
const mutate = (r: { mutate: (v: never) => void }, v: unknown) => r.mutate(v as never);

interface Case {
  name: string;
  key: readonly unknown[];
  /** What the previous login had cached. */
  before?: unknown;
  /** What the next login has cached when the old answer lands. */
  after: unknown;
  start: () => () => void;
  answer: unknown;
}

const failed = new Error("HTTP 502");
const cases: Case[] = [
  { name: "a refused like", key: thread, before: [msg(5)], after: [msg(5, { isLiked: true })], answer: failed,
    start: () => { const { result } = hook(() => useLikeMessage(A, F)); return () => void result.current.toggle(msg(5)); } },
  { name: "a refused pin", key: thread, before: [msg(5)], after: [msg(5, { isPinned: true })], answer: failed,
    start: () => { const { result } = hook(() => useTogglePinMessage(A, F)); return () => void result.current.toggle(msg(5)); } },
  { name: "a refused unsend", key: thread, before: [msg(5)], after: [msg(6)], answer: failed,
    start: () => { const { result } = hook(() => useUnsendMessage(A, F)); return () => void result.current.unsendOne(msg(5)).catch(() => {}); } },
  { name: "an older page", key: thread, before: [msg(5)], after: [msg(6)], answer: { list: [msg(1)], hasMore: false },
    start: () => { const { result } = hook(() => useChatMessages({ accountId: A, fanId: F, enabled: false })); return () => void result.current.loadOlder(); } },
  { name: "a saved fan", key: ["fan", A, F], after: { fan_id: F, notes: "new" }, answer: { fan_id: F, notes: "old login" },
    start: () => { const { result } = hook(() => useFan(A, F)); return () => mutate(result.current.update, { notes: "old login" }); } },
  { name: "saved tenant keys", key: ["my-llm-keys"], after: { mine: true }, answer: { old: true },
    start: () => { const { result } = hook(() => useSaveTenantKeys()); return () => mutate(result.current, {}); } },
  { name: "saved house keys", key: ["secrets"], after: { mine: true }, answer: { old: true },
    start: () => { const { result } = hook(() => useSaveSecrets()); return () => mutate(result.current, {}); } },
  { name: "a saved vault AI config", key: ["vault-ai-config", A], after: { mine: true }, answer: { old: true },
    start: () => { const { result } = hook(() => useSaveVaultAiConfig(A)); return () => mutate(result.current, {}); } },
  { name: "a saved script config", key: ["script-chatter", "config", A], after: { mine: true }, answer: { account_id: A, old: true },
    start: () => { const { result } = hook(() => useSaveScriptChatterConfig(A)); return () => mutate(result.current, {}); } },
  { name: "an image description", key: ["msg-image-desc", A, F], after: { by_msg_id: {} }, answer: { image_desc: "old login" },
    start: () => { const { result } = hook(() => useDescribeImage(A, F)); return () => mutate(result.current, { messageId: 5 }); } },
  { name: "a roster badge", key: rosterCountsKey("anon"), after: { counts: {} }, answer: { counts: { [A]: { unread: 9 } } },
    start: () => { const { result } = hook(() => useRosterCountActions()); return () => void result.current.refreshOne(A, { force: true }); } },
  { name: "a refused mass exclude", key: ["mass-exclude", A, F], before: { ppv: false, dm: false }, after: { ppv: true, dm: true }, answer: failed,
    start: () => { const { result } = hook(() => useMassExclude(A, F, "dm")); return () => mutate(result.current.toggle, true); } },
  { name: "a refused welcome toggle", key: ["reply-on-subscribe", A], before: false, after: true, answer: failed,
    start: () => { const { result } = hook(() => useToggleReplyOnSubscribe(A)); return () => mutate(result.current, true); } },
];

let qc: QueryClient;
function hook<T>(render: () => T) {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return renderHook(render, { wrapper });
}

describe("answers that land after an identity wipe", () => {
  beforeEach(() => {
    settle.calls.length = 0;
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, enabled: false } } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function run(c: Case, nextLoginHas: unknown) {
    if (c.before !== undefined) qc.setQueryData(c.key, c.before);
    const go = c.start();
    settle.calls.length = 0;
    await act(async () => { go(); });
    expect(settle.calls).toHaveLength(1);

    cleanup();
    qc.clear();
    wipeIdentityStorage();
    if (nextLoginHas !== undefined) qc.setQueryData(c.key, nextLoginHas);
    await act(async () => {
      const { resolve, reject } = settle.calls[0];
      if (c.answer === failed) reject(failed); else resolve(c.answer);
      await new Promise((r) => setTimeout(r, 5));
    });
    return qc.getQueryData(c.key);
  }

  it.each(cases)("$name changes nothing the next login has cached", async (c) => {
    expect(await run(c, c.after)).toEqual(c.after);
  });

  it.each(cases)("$name creates no cache entry", async (c) => {
    expect(await run(c, undefined)).toBeUndefined();
  });

  it.each(cases)("$name still lands without a wipe", async (c) => {
    const seeded = c.before ?? c.after;
    qc.setQueryData(c.key, seeded);
    const go = c.start();
    settle.calls.length = 0;
    await act(async () => { go(); });
    const optimistic = JSON.stringify(qc.getQueryData(c.key));
    await act(async () => {
      if (c.answer === failed) settle.calls[0].reject(failed); else settle.calls[0].resolve(c.answer);
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(JSON.stringify(qc.getQueryData(c.key))).not.toBe(optimistic);
  });
});
