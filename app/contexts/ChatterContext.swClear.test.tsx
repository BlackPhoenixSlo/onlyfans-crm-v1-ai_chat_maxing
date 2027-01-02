import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";
import { ChatterProvider, useChatter } from "@/contexts/ChatterContext";
import { wipeIdentityStorage } from "@/contexts/UserContext";

const origSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (origSw) {
    Object.defineProperty(navigator, "serviceWorker", origSw);
  } else {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  }
});

describe("ChatterContext + wipeIdentityStorage SW cache clear (B43)", () => {
  it("posts { type: 'clear-cache' } to the image service worker on chatter login and logout", async () => {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage },
        getRegistration: vi.fn(async () => ({ active: { postMessage } })),
      },
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/chatter/login")) {
        return new Response(JSON.stringify({
          chatter_id: "c1",
          username: "ch1",
          display_name: "Ch1",
          owners: [],
        }), { status: 200 });
      }
      if (url.includes("/chatter/logout")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("null", { status: 200 });
    }));

    // Prevent jsdom navigation errors on logout's window.location.replace("/")
    const replaceSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, replace: replaceSpy },
    });

    let ctx!: ReturnType<typeof useChatter>;
    function Harness() {
      ctx = useChatter();
      return null;
    }

    renderWithProviders(
      <ChatterProvider>
        <Harness />
      </ChatterProvider>,
    );

    await act(async () => {
      await ctx.login("ch1", "pw");
    });
    expect(postMessage).toHaveBeenCalledWith({ type: "clear-cache" });

    postMessage.mockClear();
    await act(async () => {
      await ctx.logout();
    });
    expect(postMessage).toHaveBeenCalledWith({ type: "clear-cache" });
  });

  it("falls back to getRegistration().active when navigator.serviceWorker.controller is null", async () => {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: null,
        getRegistration: vi.fn(async () => ({ active: { postMessage } })),
      },
    });

    wipeIdentityStorage();

    await waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "clear-cache" }));
  });
});
