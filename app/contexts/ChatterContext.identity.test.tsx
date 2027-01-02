import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { persistQueryClient } from "@tanstack/react-query-persist-client";
import { useState } from "react";

import { ChatterProvider, useChatter } from "@/contexts/ChatterContext";
import { UserProvider, useUser, wipeIdentityStorage } from "@/contexts/UserContext";
import { appendNotifHistory } from "@/lib/notifSettings";
import { createMergedStoragePersister, PERSIST_EPOCH_KEY } from "@/lib/rqPersistSync";

const CACHE_KEY = "chatterly-rq-cache";
const HISTORY_KEY = "chatterly:notif-history:v1";
const ALICE = { user_id: "u1", username: "alice" };
const chatterDto = (id: string) => ({
  chatter_id: id, username: `chatter-${id}`, display_name: null, color: null, owners: [],
});

let nextMountId = 0;
let nextEpoch = 0;
let ctx!: ReturnType<typeof useChatter>;

function Probe() {
  const { user } = useUser();
  ctx = useChatter();
  const [mountId] = useState(() => ++nextMountId);
  return (
    <div>
      <span data-testid="who">{user?.username ?? ctx.chatter?.username ?? "none"}</span>
      <span data-testid="mount">{mountId}</span>
    </div>
  );
}

describe("one shared-storage login for owners and chatters across windows", () => {
  let qc: QueryClient;
  let flushNow: () => void;
  let close: () => void;
  // What the server answers for the shared cookies right now.
  let owner: typeof ALICE | null;
  let chatter: ReturnType<typeof chatterDto> | null;
  let ownerStatus: number;
  let chatterStatus: number;

  beforeEach(async () => {
    wipeIdentityStorage();
    window.localStorage.clear();
    window.sessionStorage.clear();
    owner = null;
    chatter = null;
    ownerStatus = chatterStatus = 200;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/auth/me") return new Response(JSON.stringify(owner), { status: ownerStatus });
      if (url === "/chatter/me") return new Response(JSON.stringify(chatter), { status: chatterStatus });
      if (url === "/chatter/login") return new Response(JSON.stringify(chatter));
      return new Response("[]");
    }));
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const opts = { shouldDehydrateQuery: () => true };
    const p = createMergedStoragePersister({
      storage: window.localStorage, key: CACHE_KEY, queryClient: qc, buster: "t",
      maxAge: 1e9, maxIdleMs: 1e9, dehydrateOptions: opts,
    });
    const [unsub, restored] = persistQueryClient({
      queryClient: qc, persister: p.persister, maxAge: 1e9, buster: "t", dehydrateOptions: opts,
    });
    await restored;
    flushNow = p.flushNow;
    close = () => { unsub(); p.dispose(); };
  });

  afterEach(() => {
    cleanup();
    close();
    qc.clear();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function openWindow(who: string) {
    render(
      <QueryClientProvider client={qc}>
        <UserProvider><ChatterProvider><Probe /></ChatterProvider></UserProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent(who));
  }
  const storedEpoch = () => window.localStorage.getItem(PERSIST_EPOCH_KEY) ?? "";
  const mountId = () => screen.getByTestId("mount").textContent;
  const focus = async () => {
    act(() => { window.dispatchEvent(new Event("focus")); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  };
  /** Another window signs `principal` in: wipe, new epoch, then its own rows. */
  const otherWindowSignsIn = (principal: string) => {
    window.localStorage.clear();
    const epoch = `other-window-${++nextEpoch}#${principal}`;
    window.localStorage.setItem(PERSIST_EPOCH_KEY, epoch);
    window.localStorage.setItem("chatterly:scope", `scope of ${principal}`);
    return epoch;
  };
  const append = (id: string) => appendNotifHistory({
    id, accountId: "a1", type: "message", typeKey: "message",
    user: { id: 1, name: "Fan" }, text: "hi", createdAt: new Date().toISOString(),
  });
  const savedKeys = () => {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return [];
    return (JSON.parse(raw).clientState.queries as { queryKey: unknown[] }[]).map((q) => JSON.stringify(q.queryKey));
  };
  const save = (key: unknown[]) => {
    act(() => { qc.setQueryData(key, { ok: 1 }); });
    flushNow();
    return savedKeys().includes(JSON.stringify(key));
  };

  it("tags storage on chatter login, and an owner probe answering null does not strip the tag", async () => {
    ownerStatus = 502;
    await openWindow("none");
    chatter = chatterDto("c1");
    await act(async () => { await ctx.login("c1", "pw"); });
    const epoch = storedEpoch();
    expect(epoch).toMatch(/.#chatter:c1$/);
    ownerStatus = 200;
    await focus();
    expect(storedEpoch()).toBe(epoch);
    expect(screen.getByTestId("who")).toHaveTextContent("chatter-c1");
  });

  it("a login landing while the boot probes are still settling is not wiped by their older answer", async () => {
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      chatter = null;
      wipeIdentityStorage();
      qc.clear();
      await openWindow("none");
      chatter = chatterDto("c1");
      await act(async () => { await ctx.login("c1", "pw"); });
      seen.push(storedEpoch().split("#")[1] ?? "");
      cleanup();
    }
    expect(seen).toEqual(Array(10).fill("chatter:c1"));
  });

  it("keeps saving for a chatter who signed in again in another window", async () => {
    chatter = chatterDto("c1");
    await openWindow("chatter-c1");
    await waitFor(() => expect(storedEpoch()).toMatch(/#chatter:c1$/));
    const mounted = mountId();
    const epoch = otherWindowSignsIn("chatter:c1");

    // Before this window even gets focus, no bell entry is lost.
    append("n1");
    expect(window.localStorage.getItem(HISTORY_KEY)).toContain('"n1"');

    await focus();
    append("n2");
    expect(window.localStorage.getItem(HISTORY_KEY)).toContain('"n1"');
    expect(window.localStorage.getItem(HISTORY_KEY)).toContain('"n2"');
    expect(save(["fan", "a1", 1])).toBe(true);
    expect(mountId()).toBe(mounted);
    expect(storedEpoch()).toBe(epoch);
  });

  it("an old owner window focused after a chatter login leaves the chatter's storage alone", async () => {
    owner = ALICE;
    await openWindow("alice");
    qc.setQueryData(["messages", "acct-alice", 9], [{ id: 1 }]);
    owner = null;
    chatter = chatterDto("c1");
    const epoch = otherWindowSignsIn("chatter:c1");
    await focus();

    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("chatter-c1"));
    expect(qc.getQueryData(["messages", "acct-alice", 9])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:scope")).toBe("scope of chatter:c1");
    // Unchanged epoch: the chatter's own window still owns storage and saves.
    expect(storedEpoch()).toBe(epoch);
    expect(save(["fan", "a1", 2])).toBe(true);
    expect(savedKeys()).not.toContain('["messages","acct-alice",9]');
  });

  it("a signed-out answer that raced another owner's login never wipes that owner's storage", async () => {
    owner = ALICE;
    await openWindow("alice");
    owner = null;
    const epoch = otherWindowSignsIn("u3:");
    await focus();
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("none"));

    owner = { user_id: "u3", username: "carol" };
    await focus();
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("carol"));
    expect(window.localStorage.getItem("chatterly:scope")).toBe("scope of u3:");
    expect(storedEpoch()).toBe(epoch);
  });

  it("writes nothing while storage belongs to a different chatter, then joins it on focus", async () => {
    chatter = chatterDto("c1");
    await openWindow("chatter-c1");
    await waitFor(() => expect(storedEpoch()).toMatch(/#chatter:c1$/));
    const epoch = otherWindowSignsIn("chatter:c2");
    append("n1");
    expect(window.localStorage.getItem(HISTORY_KEY)).toBeNull();
    expect(save(["fan", "old", 1])).toBe(false);

    chatter = chatterDto("c2");
    await focus();
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("chatter-c2"));
    expect(qc.getQueryData(["fan", "old", 1])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:scope")).toBe("scope of chatter:c2");
    expect(storedEpoch()).toBe(epoch);
    expect(save(["fan", "new", 1])).toBe(true);
  });

  it("drops the chatter's data once when the chatter signed out in another window", async () => {
    chatter = chatterDto("c1");
    await openWindow("chatter-c1");
    qc.setQueryData(["messages", "a1", 9], [{ id: 1 }]);
    chatter = null;
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "signed-out-window");
    await focus();
    await waitFor(() => expect(screen.getByTestId("who")).toHaveTextContent("none"));
    expect(qc.getQueryData(["messages", "a1", 9])).toBeUndefined();
    const mounted = mountId();
    await focus();
    expect(mountId()).toBe(mounted);
  });

  it("does not sign a chatter out when /chatter/me fails", async () => {
    chatter = chatterDto("c1");
    await openWindow("chatter-c1");
    otherWindowSignsIn("chatter:c1");
    chatterStatus = 502;
    await focus();
    expect(screen.getByTestId("who")).toHaveTextContent("chatter-c1");
    chatterStatus = 200;
    await focus();
    expect(save(["fan", "a1", 3])).toBe(true);
  });
});
