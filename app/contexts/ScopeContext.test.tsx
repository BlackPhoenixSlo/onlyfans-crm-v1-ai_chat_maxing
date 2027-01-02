/**
 * The relay binds an event stream to the signed-in principal and answers 401
 * without one; EventSource never retries a 401. So: no stream while signed out,
 * and a fresh one whenever the principal changes.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const who = vi.hoisted(() => ({
  user: null as { user_id: string } | null,
  chatter: null as { chatter_id: string } | null,
}));
vi.mock("@/contexts/UserContext", () => ({ useUser: () => ({ user: who.user }) }));
vi.mock("@/contexts/ChatterContext", () => ({ useChatter: () => ({ chatter: who.chatter }) }));
const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));

import { ScopeProvider } from "@/contexts/ScopeContext";

class FakeEventSource {
  static OPEN = 1;
  static all: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  constructor(public url: string) { FakeEventSource.all.push(this); }
  addEventListener() {}
  close() { this.closed = true; }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens a stream per principal and none while signed out", () => {
  const view = render(<ScopeProvider><i /></ScopeProvider>);
  const settle = () => {
    view.rerender(<ScopeProvider><i /></ScopeProvider>);
    act(() => { vi.advanceTimersByTime(100); });
    return FakeEventSource.all.filter((e) => !e.closed).length;
  };

  expect(settle()).toBe(0);
  expect(FakeEventSource.all).toHaveLength(0);

  who.chatter = { chatter_id: "c1" };
  expect(settle()).toBe(1);
  expect(FakeEventSource.all).toHaveLength(1);
  expect(FakeEventSource.all[0].url).toContain("scope=all");

  who.user = { user_id: "u1" };
  expect(settle()).toBe(1);
  expect(FakeEventSource.all).toHaveLength(2);

  expect(settle()).toBe(1);
  expect(FakeEventSource.all).toHaveLength(2);

  who.user = null;
  who.chatter = null;
  expect(settle()).toBe(0);
});

it("a different principal never inherits the previous one's model scope", () => {
  who.user = null;
  who.chatter = null;
  FakeEventSource.all = [];
  window.localStorage.setItem("chatterly:scope:user:u1", "model:A1");
  window.localStorage.setItem("chatterly:scope", "model:A1");  // pre-fix unkeyed slot
  const view = render(<ScopeProvider><i /></ScopeProvider>);
  const open = () => {
    view.rerender(<ScopeProvider><i /></ScopeProvider>);
    act(() => { vi.advanceTimersByTime(100); });
    return FakeEventSource.all.filter((e) => !e.closed).map((e) => decodeURIComponent(e.url));
  };

  who.user = { user_id: "u1" };
  expect(open()).toEqual([expect.stringContaining("scope=model:A1")]);

  who.user = { user_id: "u2" };
  expect(open()).toEqual([expect.stringContaining("scope=all")]);
  const urls = FakeEventSource.all.map((e) => decodeURIComponent(e.url));
  expect(urls.filter((u) => u.includes("model:A1"))).toHaveLength(1);
  window.localStorage.clear();
});

it("a popout or /group for a model outside the persisted model scope streams all, without persisting it", () => {
  who.user = { user_id: "u1" };
  who.chatter = null;
  FakeEventSource.all = [];
  window.localStorage.setItem("chatterly:scope:user:u1", "model:B1");
  const view = render(<ScopeProvider><i /></ScopeProvider>);
  const openAt = (pathname: string) => {
    route.pathname = pathname;
    view.rerender(<ScopeProvider><i /></ScopeProvider>);
    act(() => { vi.advanceTimersByTime(100); });
    return FakeEventSource.all.filter((e) => !e.closed).map((e) => decodeURIComponent(e.url));
  };

  expect(openAt("/chat/A1/123")).toEqual([expect.stringContaining("scope=all")]);
  expect(openAt("/chat/B1/123")).toEqual([expect.stringContaining("scope=model:B1")]);
  expect(openAt("/group")).toEqual([expect.stringContaining("scope=all")]);
  expect(openAt("/inbox")).toEqual([expect.stringContaining("scope=model:B1")]);
  expect(window.localStorage.getItem("chatterly:scope:user:u1")).toBe("model:B1");
  route.pathname = "/";
  window.localStorage.clear();
});
