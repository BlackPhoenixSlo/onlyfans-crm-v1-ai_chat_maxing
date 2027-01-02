import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

const { relayGet, relayPost, relayDelete } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  relayPost: vi.fn(),
  relayDelete: vi.fn(),
}));

vi.mock("@/lib/relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...actual,
    relay: {
      ...actual.relay,
      get: relayGet,
      put: vi.fn(async () => ({})),
      post: relayPost,
      delete: relayDelete,
    },
  };
});

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "acc-a", nickname: "A" },
    { id: "acc-b", nickname: "B" },
  ],
}));

vi.mock("@/components/messages/PostCard", () => ({
  PostCard: ({
    post,
    onTogglePin,
    pinning,
  }: {
    post: { id: number; text: string; isPinned?: boolean };
    onTogglePin: (p: { id: number; text: string; isPinned?: boolean }) => void;
    pinning?: boolean;
  }) => (
    <div data-testid={`post-${post.id}`}>
      <span>{post.text}</span>
      <span data-testid={`pinned-${post.id}`}>{post.isPinned ? "pinned" : "unpinned"}</span>
      <span data-testid={`pinning-${post.id}`}>{pinning ? "busy" : "idle"}</span>
      <button type="button" onClick={() => onTogglePin(post)}>
        TogglePin {post.id}
      </button>
    </div>
  ),
}));

import { myFeedQueryKey } from "@/hooks/usePosts";
import { renderWithProviders } from "@/test-utils";
import MyFeedTab from "./MyFeedTab";

beforeEach(() => {
  relayGet.mockReset();
  relayPost.mockReset();
  relayDelete.mockReset();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MyFeedTab pin mid-switch account isolation", () => {
  it("patches the originating account's cache when switching models mid-pin", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (String(path).startsWith("/api/of/v2/users/acc-a/posts")) {
        return {
          list: [{ id: 11, text: "post on A", rawText: "post on A", price: 0, isPinned: false }],
          hasMore: false,
        };
      }
      if (String(path).startsWith("/api/of/v2/users/acc-b/posts")) {
        return {
          list: [{ id: 11, text: "post on B", rawText: "post on B", price: 0, isPinned: false }],
          hasMore: false,
        };
      }
      return { list: [], hasMore: false };
    });

    let resolvePin!: (v: unknown) => void;
    relayPost.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePin = resolve;
        }),
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 60_000 },
        mutations: { retry: false },
      },
    });
    renderWithProviders(<MyFeedTab />, client);

    expect(await screen.findByText("post on A")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "TogglePin 11" }));
    await waitFor(() =>
      expect(relayPost).toHaveBeenCalledWith("/api/of/v2/posts/11/pin", undefined, {
        accountId: "acc-a",
      }),
    );

    // Switch to acc-b while pin for acc-a is still in flight.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "acc-b" } });
    expect(await screen.findByText("post on B")).toBeInTheDocument();
    const pinningWhileInFlight = screen.getByTestId("pinning-11").textContent;

    resolvePin({});
    await waitFor(() => {
      const cacheA = client.getQueryData<{ pages: { posts: { id: number; isPinned?: boolean }[] }[] }>(
        myFeedQueryKey("acc-a", "all"),
      );
      expect(cacheA?.pages[0].posts[0]?.isPinned).toBe(true);
    });

    const cacheB = client.getQueryData<{ pages: { posts: { id: number; isPinned?: boolean }[] }[] }>(
      myFeedQueryKey("acc-b", "all"),
    );
    expect(cacheB?.pages[0].posts[0]?.isPinned).toBe(false);
    expect(screen.getByTestId("pinned-11").textContent).toBe("unpinned");
    expect(pinningWhileInFlight).toBe("idle");
  });

  const pinned = () => screen.getByTestId("pinned-11").textContent;
  const mountPost = async (isPinned: boolean) => {
    relayGet.mockResolvedValue({
      list: [{ id: 11, text: "a post", rawText: "a post", price: 0, isPinned }],
      hasMore: false,
    });
    renderWithProviders(<MyFeedTab />);
    expect(await screen.findByText("a post")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "TogglePin 11" }));
  };

  it("unpins with DELETE on the same account and shows it unpinned", async () => {
    relayDelete.mockResolvedValue({});
    await mountPost(true);
    await waitFor(() => expect(relayDelete.mock.calls[0]?.slice(0, 2)).toEqual(
      ["/api/of/v2/posts/11/pin", { accountId: "acc-a" }]));
    expect(relayPost).not.toHaveBeenCalled();
    await waitFor(() => expect(pinned()).toBe("unpinned"));
  });

  it("leaves the post unpinned and says so when the pin fails", async () => {
    relayPost.mockRejectedValue(new Error("boom"));
    await mountPost(false);
    expect(await screen.findByText(/Pin failed: boom/)).toBeInTheDocument();
    expect(pinned()).toBe("unpinned");
    expect(screen.getByTestId("pinning-11").textContent).toBe("idle");
  });
});
