import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { UserProvider, useUser, wipeIdentityStorage } from "@/contexts/UserContext";
import { ownsStoredIdentity, PERSIST_EPOCH_KEY, tagPersistEpoch } from "@/lib/rqPersistSync";

type Body = {
  user_id?: string;
  username?: string;
  impersonating?: { real_user_id: string; real_username: string } | null;
} | null;

function jsonRes(body: Body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function Probe() {
  const { user, loading } = useUser();
  return (
    <div>
      <span data-testid="loading">{loading ? "loading" : "ready"}</span>
      <span data-testid="user">{user ? user.username : "none"}</span>
    </div>
  );
}

let nextMountId = 0;

function CachedQueryChild({ onMount }: { onMount?: (id: number) => void }) {
  const [mountId] = useState(() => ++nextMountId);
  useEffect(() => { onMount?.(mountId); }, [mountId, onMount]);
  const q = useQuery<{ id: number; text: string }[]>({
    queryKey: ["messages", "acct-alice", 99],
    queryFn: () => new Promise(() => {}),
    enabled: false,
  });
  return (
    <div>
      <span data-testid="mount-id">{mountId}</span>
      <span data-testid="child-msg">{q.data?.[0]?.text ?? "empty"}</span>
    </div>
  );
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
}

const ALICE = { user_id: "u1", username: "alice" };
const BOB = { user_id: "u2", username: "bob" };
const ALICE_IMP = {
  user_id: "u1",
  username: "alice",
  impersonating: { real_user_id: "founder", real_username: "root" },
};

describe("UserContext identity wipe on /auth/me principal transitions", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let qc: QueryClient;

  beforeEach(() => {
    nextMountId = 0;
    fetchMock = vi.fn();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    wipeIdentityStorage(); // the module remembers the last test's login
    window.localStorage.clear();
    window.sessionStorage.clear();
    setVisibility("visible");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    qc.clear();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  function renderWithQc(withChild = false) {
    return render(
      <QueryClientProvider client={qc}>
        <UserProvider>
          <Probe />
          {withChild && <CachedQueryChild />}
        </UserProvider>
      </QueryClientProvider>,
    );
  }

  function seedAliceData() {
    qc.setQueryData(["chats", "model", "acct-alice", null, null, null, 25], { pages: [{ rows: [{ id: 1 }] }] });
    qc.setQueryData(["messages", "acct-alice", 99], [{ id: 1, text: "alice-secret" }]);
    window.localStorage.setItem("chatterly:vault-state:acct-alice:99", JSON.stringify({ listId: 7 }));
    window.localStorage.setItem("chatterly:notif-history:v1", JSON.stringify({ "acct-alice": [{ id: "n1" }] }));
    window.localStorage.setItem("chatterly:theme", "light");
  }

  it("wipes caches/storage and remounts mounted useQuery children when focus /auth/me switches Alice -> Bob", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(BOB));
    seedAliceData();
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("alice-secret");
    const firstMountId = screen.getByTestId("mount-id").textContent;

    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(screen.getByTestId("mount-id").textContent).not.toBe(firstMountId);
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(qc.getQueryData(["chats", "model", "acct-alice", null, null, null, 25])).toBeUndefined();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
    expect(window.localStorage.getItem("chatterly:notif-history:v1")).toBeNull();
    expect(window.localStorage.getItem("chatterly:theme")).toBe("light");
  });

  it("wipes caches and remounts children when focus /auth/me returns 200 null (signed out in another tab)", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(null, 200));
    seedAliceData();
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("alice-secret");

    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("none")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
    expect(window.localStorage.getItem("chatterly:theme")).toBe("light");
  });

  it("wipes caches when focus /auth/me returns 401", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(null, 401));
    renderWithQc();
    expect(await screen.findByText("alice")).toBeInTheDocument();

    seedAliceData();
    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("none")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
  });

  it("wipes caches and remounts children when focus /auth/me detects an impersonation overlay start or stop", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes(ALICE))
      .mockResolvedValueOnce(jsonRes(ALICE_IMP));
    seedAliceData();
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    const firstMountId = screen.getByTestId("mount-id").textContent;

    act(() => { window.dispatchEvent(new Event("focus")); });

    await waitFor(() => {
      expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    });
    expect(screen.getByTestId("mount-id").textContent).not.toBe(firstMountId);
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
  });

  it("wipes stale caches and remounts when focus /auth/me transitions signed-out null -> Bob", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(null, 200)).mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc(true);
    await waitFor(() => expect(screen.getByTestId("loading")).toHaveTextContent("ready"));
    expect(screen.getByTestId("user")).toHaveTextContent("none");

    seedAliceData();
    const firstMountId = screen.getByTestId("mount-id").textContent;
    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(screen.getByTestId("mount-id").textContent).not.toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
    expect(window.localStorage.getItem("chatterly:theme")).toBe("light");
  });

  it("wipes caches on boot when optimistic authSnapshot painted Alice but /auth/me returns 200 null", async () => {
    window.localStorage.setItem(
      "chatterly:auth-snapshot:v1",
      JSON.stringify({ at: Date.now(), user: ALICE }),
    );
    seedAliceData();
    fetchMock.mockResolvedValueOnce(jsonRes(null, 200));
    renderWithQc(true);

    expect(await screen.findByText("none")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
    expect(window.localStorage.getItem("chatterly:theme")).toBe("light");
  });

  it("keeps signed-in user, saved state, and child mount on focus 502 and after recovery", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes(ALICE))
      .mockResolvedValueOnce(jsonRes(null, 502))
      .mockResolvedValueOnce(jsonRes(ALICE));
    seedAliceData();
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    const firstMountId = screen.getByTestId("mount-id").textContent;

    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("user")).toHaveTextContent("alice");
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(screen.getByTestId("child-msg")).toHaveTextContent("alice-secret");
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();

    // Recovery on next focus still preserves everything.
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId("user")).toHaveTextContent("alice");
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
  });

  it("keeps saved state and snapshot on boot 500, recovers without wipe for Alice, and still wipes if Bob signs in", async () => {
    window.localStorage.setItem(
      "chatterly:auth-snapshot:v1",
      JSON.stringify({ at: Date.now(), user: ALICE }),
    );
    seedAliceData();
    fetchMock
      .mockResolvedValueOnce(jsonRes(null, 500))
      .mockResolvedValueOnce(jsonRes(ALICE))
      .mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc(true);

    expect(await screen.findByText("none")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
    expect(window.localStorage.getItem("chatterly:auth-snapshot:v1")).not.toBeNull();

    // Recovery to Alice keeps everything intact.
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();

    // Later switch to Bob wipes Alice's state.
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
  });

  it("keeps saved state and snapshot on boot network error, and still wipes if a different user returns on focus", async () => {
    window.localStorage.setItem(
      "chatterly:auth-snapshot:v1",
      JSON.stringify({ at: Date.now(), user: ALICE }),
    );
    seedAliceData();
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc(true);

    expect(await screen.findByText("none")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
    expect(window.localStorage.getItem("chatterly:auth-snapshot:v1")).not.toBeNull();

    // principalRef stayed on Alice, so Bob arriving later still triggers wipe + remount.
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).toBeNull();
  });

  it("keeps saved state on boot 500 with NO snapshot (including impersonation) when focus recovers to the user", async () => {
    seedAliceData();
    fetchMock
      .mockResolvedValueOnce(jsonRes(null, 500))
      .mockResolvedValueOnce(jsonRes(ALICE));
    renderWithQc(true);

    await waitFor(() => expect(screen.getByTestId("loading")).toHaveTextContent("ready"));
    expect(screen.getByTestId("user")).toHaveTextContent("none");
    const firstMountId = screen.getByTestId("mount-id").textContent;
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();

    // First confirmed principal arrives on focus after boot 500 -> must NOT wipe saved state.
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
  });

  it("keeps saved state on boot 500 with NO snapshot while impersonating when focus recovers", async () => {
    seedAliceData();
    fetchMock
      .mockResolvedValueOnce(jsonRes(null, 500))
      .mockResolvedValueOnce(jsonRes(ALICE_IMP));
    renderWithQc(true);

    await waitFor(() => expect(screen.getByTestId("loading")).toHaveTextContent("ready"));
    const firstMountId = screen.getByTestId("mount-id").textContent;

    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
  });

  it("does NOT wipe caches or remount children on focus when /auth/me confirms the same principal", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(ALICE));
    seedAliceData();
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    const firstMountId = screen.getByTestId("mount-id").textContent;

    act(() => { window.dispatchEvent(new Event("focus")); });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual([{ id: 1, text: "alice-secret" }]);
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
  });

  function held() {
    let resolve!: (r: Response) => void;
    return { promise: new Promise<Response>((r) => { resolve = r; }), resolve: (r: Response) => resolve(r) };
  }

  it("ignores an older /auth/me answer that lands after a newer one", async () => {
    const boot = held();
    fetchMock.mockReturnValueOnce(boot.promise).mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc();
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(await screen.findByText("bob")).toBeInTheDocument();
    qc.setQueryData(["messages", "acct-bob", 1], [{ id: 1 }]);
    window.localStorage.setItem("chatterly:scope", "bob-scope");

    await act(async () => { boot.resolve(jsonRes(ALICE)); });

    expect(screen.getByTestId("user")).toHaveTextContent("bob");
    expect(qc.getQueryData(["messages", "acct-bob", 1])).toEqual([{ id: 1 }]);
    expect(window.localStorage.getItem("chatterly:scope")).toBe("bob-scope");
  });

  it.each([["the previous user", jsonRes(ALICE)], ["a failure", jsonRes(null, 502)]])(
    "ignores a probe that was in flight during login and answers with %s",
    async (_name, late) => {
      const boot = held();
      fetchMock.mockReturnValueOnce(boot.promise).mockResolvedValueOnce({
        ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(BOB)),
      } as unknown as Response);
      let login!: ReturnType<typeof useUser>["login"];
      function Grab() { login = useUser().login; return null; }
      render(
        <QueryClientProvider client={qc}>
          <UserProvider><Probe /><Grab /></UserProvider>
        </QueryClientProvider>,
      );
      await act(async () => { await login("bob", "pw"); });
      qc.setQueryData(["messages", "acct-bob", 1], [{ id: 1 }]);

      await act(async () => { boot.resolve(late); });

      expect(screen.getByTestId("user")).toHaveTextContent("bob");
      expect(qc.getQueryData(["messages", "acct-bob", 1])).toEqual([{ id: 1 }]);
    },
  );

  it("joins the login another window already switched to instead of wiping its storage", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    qc.setQueryData(["messages", "acct-alice", 99], [{ id: 1, text: "alice-secret" }]);
    window.sessionStorage.setItem("chatterly:group-slots", "alice");
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u2:");
    window.localStorage.setItem("chatterly:scope", "bob-scope");

    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(window.sessionStorage.getItem("chatterly:group-slots")).toBeNull();
    expect(window.localStorage.getItem("chatterly:scope")).toBe("bob-scope");
    expect(window.localStorage.getItem(PERSIST_EPOCH_KEY)).toBe("other-window#u2:");
  });

  it("rejoins the same login after an impersonation round trip elsewhere without losing drafts or unsent bubbles", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(ALICE));
    renderWithQc(true);
    expect(await screen.findByText("alice")).toBeInTheDocument();
    const thread = [{ id: 1, text: "hi" }, { id: -5, text: "not sent yet" }];
    act(() => { qc.setQueryData(["messages", "acct-alice", 99], thread); });
    const firstMountId = screen.getByTestId("mount-id").textContent;
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "impersonator-window#u1:");
    expect(ownsStoredIdentity()).toBe(false);

    act(() => { window.dispatchEvent(new Event("focus")); });

    await waitFor(() => {
      expect(qc.getQueryState(["messages", "acct-alice", 99])?.isInvalidated).toBe(true);
    });
    expect(ownsStoredIdentity()).toBe(true);
    expect(screen.getByTestId("mount-id").textContent).toBe(firstMountId);
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toEqual(thread);
  });

  it("still wipes shared storage when it belongs to a different user than this window", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValueOnce(jsonRes(BOB));
    renderWithQc();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u3:");
    window.localStorage.setItem("chatterly:scope", "carol-scope");

    act(() => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(window.localStorage.getItem("chatterly:scope")).toBeNull();
    expect(window.localStorage.getItem(PERSIST_EPOCH_KEY)).toMatch(/^(?!other-window).+#u2:$/);
  });

  const SNAPSHOT_KEY = "chatterly:auth-snapshot:v1";
  const savedUser = () => JSON.parse(window.localStorage.getItem(SNAPSHOT_KEY) ?? "null")?.user?.username;
  function otherWindowLogsInAsBob() {
    window.localStorage.setItem(PERSIST_EPOCH_KEY, "other-window#u2:");
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ at: Date.now(), user: BOB }));
    window.localStorage.setItem("chatterly:scope", "bob-scope");
  }

  it.each([["this window's old login", ALICE], ["a third login", { user_id: "u3", username: "carol" }]])(
    "drops a focus answer for %s once another window logged in, and asks again",
    async (_name, late) => {
      const probe = held();
      fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockReturnValueOnce(probe.promise).mockResolvedValueOnce(jsonRes(BOB));
      renderWithQc(true);
      expect(await screen.findByText("alice")).toBeInTheDocument();
      act(() => { window.dispatchEvent(new Event("focus")); });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      otherWindowLogsInAsBob();
      const written: unknown[] = [];
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k, v) {
        if (k === SNAPSHOT_KEY) written.push(JSON.parse(v).user.username);
      });

      await act(async () => { probe.resolve(jsonRes(late)); });
      vi.mocked(Storage.prototype.setItem).mockRestore();

      expect(await screen.findByText("bob")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(written.filter((u) => u !== "bob")).toEqual([]);
      expect(savedUser()).toBe("bob");
      expect(window.localStorage.getItem("chatterly:scope")).toBe("bob-scope");
      expect(window.localStorage.getItem(PERSIST_EPOCH_KEY)).toBe("other-window#u2:");
    },
  );

  function renderWithImpersonation() {
    let ctx!: ReturnType<typeof useUser>;
    function Grab() { ctx = useUser(); return null; }
    render(
      <QueryClientProvider client={qc}>
        <UserProvider><Probe /><Grab /></UserProvider>
      </QueryClientProvider>,
    );
    return () => ctx;
  }
  const FOUNDER = { user_id: "founder", username: "root" };
  const IMPERSONATE_OK = {
    ok: true, status: 200,
    text: () => Promise.resolve(JSON.stringify({ impersonating: ALICE })),
  } as unknown as Response;

  it.each([
    ["stopping", ALICE_IMP, jsonRes(null), FOUNDER, "founder:"],
    ["starting", FOUNDER, IMPERSONATE_OK, ALICE_IMP, "u1:founder"],
  ] as const)("asks again when another window switches login while %s an impersonation", async (what, before, switched, after, principal) => {
    const probe = held();
    fetchMock.mockResolvedValueOnce(jsonRes(before)).mockResolvedValueOnce(switched)
      .mockReturnValueOnce(probe.promise).mockResolvedValueOnce(jsonRes(after));
    const ctx = renderWithImpersonation();
    expect(await screen.findByText(before.username)).toBeInTheDocument();

    let done!: Promise<void>;
    act(() => { done = what === "stopping" ? ctx().stopImpersonating() : ctx().startImpersonating("u1", "pw"); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    window.localStorage.setItem(PERSIST_EPOCH_KEY, `other-window#${principal}`);
    await act(async () => { probe.resolve(jsonRes(after)); await done; });

    expect(screen.getByTestId("user")).toHaveTextContent(after.username);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(window.localStorage.getItem(PERSIST_EPOCH_KEY)).toBe(`other-window#${principal}`);
  });

  it("shows the impersonated user without saving him when /auth/me gives no answer", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(FOUNDER)).mockResolvedValueOnce(IMPERSONATE_OK)
      .mockResolvedValueOnce(jsonRes(null, 502));
    const ctx = renderWithImpersonation();
    expect(await screen.findByText("root")).toBeInTheDocument();
    await act(async () => { await ctx().startImpersonating("u1", "pw"); });
    expect(screen.getByTestId("user")).toHaveTextContent("alice");
    expect(window.localStorage.getItem(SNAPSHOT_KEY)).toBeNull();
  });

  it("asks at most twice per focus while other windows keep switching login", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE));
    renderWithQc();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    let n = 0;
    fetchMock.mockImplementation(async () => {
      window.localStorage.setItem(PERSIST_EPOCH_KEY, `window-${++n}#u2:`);
      return jsonRes(ALICE);
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(n).toBe(2);
  });

  it("gives the founder nothing of the user he impersonated when the page reloads after it expired", async () => {
    tagPersistEpoch("u1:founder");
    seedAliceData();
    window.localStorage.setItem("chatterly:scope", "alice-scope");
    const impersonatedEpoch = window.localStorage.getItem(PERSIST_EPOCH_KEY);
    expect(impersonatedEpoch).toMatch(/#u1:founder$/);
    fetchMock.mockResolvedValueOnce(jsonRes({ user_id: "founder", username: "root" }));
    renderWithQc(true);

    expect(await screen.findByText("root")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("empty");
    expect(qc.getQueryData(["messages", "acct-alice", 99])).toBeUndefined();
    expect(window.localStorage.getItem("chatterly:scope")).toBeNull();
    const epoch = window.localStorage.getItem(PERSIST_EPOCH_KEY)!;
    expect(epoch).toMatch(/#founder:$/);
    expect(epoch.split("#")[0]).not.toBe(impersonatedEpoch!.split("#")[0]);
  });

  it("keeps saved rows on a reload without a snapshot when the stored login is confirmed", async () => {
    tagPersistEpoch("u1:founder");
    seedAliceData();
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE_IMP));
    renderWithQc(true);

    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(screen.getByTestId("child-msg")).toHaveTextContent("alice-secret");
    expect(window.localStorage.getItem("chatterly:vault-state:acct-alice:99")).not.toBeNull();
  });
});
