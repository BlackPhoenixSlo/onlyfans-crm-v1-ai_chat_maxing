/**
 * UserContext — focus / visibility revalidation (frontend-review-lows fix).
 *
 * Pre-fix, UserProvider fetched /auth/me ONLY once on mount, so a stale
 * impersonation overlay (another tab stopped impersonating, the cookie
 * expired) lingered until a hard reload. The fix adds a second effect that
 * re-validates /auth/me when the tab regains focus / becomes visible. These
 * tests pin that contract — and would all fail against the pre-fix code,
 * which has no focus/visibility listener at all:
 *   • a window "focus" re-fetches /auth/me and adopts the fresh user;
 *   • visibilitychange revalidates while VISIBLE but is a no-op while HIDDEN;
 *   • an already-in-flight revalidation is not double-fired by a second focus
 *     (the `inFlight` guard);
 *   • the revalidate never flips `loading` back on (so it can't reflash the
 *     picker).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { UserProvider, useUser, wipeIdentityStorage } from "@/contexts/UserContext";

type Body = { user_id?: string; username?: string } | null;
function jsonRes(body: Body, ok = true) {
  return { ok, json: () => Promise.resolve(body) } as unknown as Response;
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

function renderProvider() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <UserProvider>
        <Probe />
      </UserProvider>
    </QueryClientProvider>,
  );
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
}

const ALICE = { user_id: "u1", username: "alice" };
const BOB = { user_id: "u2", username: "bob" };

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  setVisibility("visible");
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("UserContext focus/visibility revalidation", () => {
  it("re-fetches /auth/me on window focus and adopts the fresh user", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValue(jsonRes(BOB));
    renderProvider();

    // Mount fetch settled → the one and only fetch so far.
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event("focus")); });

    // The whole point of the fix: focus pulls a fresh /auth/me and swaps the
    // user in without a reload.
    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The revalidate never reflashes the picker: loading stays settled.
    expect(screen.getByTestId("loading")).toHaveTextContent("ready");
  });

  it("revalidates on visibilitychange while VISIBLE, but never while HIDDEN", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockResolvedValue(jsonRes(BOB));
    renderProvider();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hidden tab: neither a visibilitychange nor a focus should hit the network.
    setVisibility("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("user")).toHaveTextContent("alice");

    // Back to visible: a visibilitychange now revalidates.
    setVisibility("visible");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not double-fire while a revalidation is already in flight", async () => {
    let releaseFocus!: () => void;
    const pending = new Promise<Response>((resolve) => {
      releaseFocus = () => resolve(jsonRes(BOB));
    });
    fetchMock.mockResolvedValueOnce(jsonRes(ALICE)).mockReturnValueOnce(pending);
    renderProvider();
    expect(await screen.findByText("alice")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Two focus events back-to-back: the first starts the fetch and sets the
    // inFlight guard, so the second must be dropped (no second request).
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2); // mount + exactly one focus

    await act(async () => { releaseFocus(); await pending; });
    expect(await screen.findByText("bob")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2); // still no third fetch
  });
});

describe("wipeIdentityStorage", () => {
  it("clears per-fan vault-state and vault-mru while preserving theme", () => {
    window.localStorage.setItem(
      "chatterly:vault-state:acct-1:99",
      JSON.stringify({ listId: 4242, sort: "oldest", type: "video" }),
    );
    window.localStorage.setItem("chatterly:vault-mru:acct-1:99", JSON.stringify([4242]));
    window.localStorage.setItem("chatterly:theme", "dark");

    wipeIdentityStorage();

    expect(window.localStorage.getItem("chatterly:theme")).toBe("dark");
    expect(window.localStorage.getItem("chatterly:vault-state:acct-1:99")).toBeNull();
    expect(window.localStorage.getItem("chatterly:vault-mru:acct-1:99")).toBeNull();
  });
});
