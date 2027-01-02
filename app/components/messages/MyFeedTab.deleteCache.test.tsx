import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

const { relayGet, relayDelete } = vi.hoisted(() => ({
  relayGet: vi.fn(),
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
      post: vi.fn(async () => ({})),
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
    onDelete,
  }: {
    post: { id: number; text: string };
    onDelete: (id: number) => void;
  }) => (
    <div data-testid={`post-${post.id}`}>
      <span>{post.text}</span>
      <button type="button" onClick={() => onDelete(post.id)}>
        Delete {post.id}
      </button>
    </div>
  ),
}));

import { myFeedQueryKey } from "@/hooks/usePosts";
import { renderWithProviders } from "@/test-utils";
import MyFeedTab from "./MyFeedTab";

beforeEach(() => {
  relayGet.mockReset();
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

describe("MyFeedTab delete cache eviction (B48b-1)", () => {
  it("evicts the deleted post from every cached type filter for that account", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (String(path).startsWith("/api/of/v2/users/acc-a/posts")) {
        return {
          list: [{ id: 11, text: "post on A", rawText: "post on A", price: 0 }],
          hasMore: false,
        };
      }
      return { list: [], hasMore: false };
    });
    relayDelete.mockResolvedValue({});

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 60_000 },
        mutations: { retry: false },
      },
    });
    client.setQueryData(myFeedQueryKey("acc-b", "all"), {
      pages: [{ posts: [{ id: 11, text: "post on B" }], hasMore: false, nextCursor: null }],
      pageParams: [undefined],
    });

    renderWithProviders(<MyFeedTab />, client);

    expect(await screen.findByTestId("post-11")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Photos" }));
    await waitFor(() =>
      expect(client.getQueryData(myFeedQueryKey("acc-a", "photo"))).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("All", { selector: "button" }));
    expect(await screen.findByTestId("post-11")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete 11" }));
    await waitFor(() => expect(relayDelete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("post-11")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Photos" }));
    expect(screen.queryByTestId("post-11")).toBeNull();

    const otherAcc = client.getQueryData<{ pages: { posts: { id: number }[] }[] }>(
      myFeedQueryKey("acc-b", "all"),
    );
    expect(otherAcc?.pages[0].posts.map((p) => p.id)).toEqual([11]);
  });

  it("evicts from the originating account's cache even when switching models mid-delete", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (String(path).startsWith("/api/of/v2/users/acc-a/posts")) {
        return { list: [{ id: 11, text: "post on A", rawText: "post on A", price: 0 }], hasMore: false };
      }
      if (String(path).startsWith("/api/of/v2/users/acc-b/posts")) {
        return { list: [{ id: 11, text: "post on B", rawText: "post on B", price: 0 }], hasMore: false };
      }
      return { list: [], hasMore: false };
    });

    let resolveDelete!: (v: unknown) => void;
    relayDelete.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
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
    // Start deleting post 11 on acc-a, then switch to acc-b before the DELETE resolves.
    fireEvent.click(screen.getByRole("button", { name: "Delete 11" }));
    await waitFor(() => expect(relayDelete).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "acc-b" } });
    expect(await screen.findByText("post on B")).toBeInTheDocument();

    resolveDelete({});
    await waitFor(() => {
      const cacheA = client.getQueryData<{ pages: { posts: { id: number }[] }[] }>(
        myFeedQueryKey("acc-a", "all"),
      );
      expect(cacheA?.pages[0].posts.map((p) => p.id)).toEqual([]);
    });

    const cacheB = client.getQueryData<{ pages: { posts: { id: number }[] }[] }>(
      myFeedQueryKey("acc-b", "all"),
    );
    expect(cacheB?.pages[0].posts.map((p) => p.id)).toEqual([11]);
    expect(screen.getByText("post on B")).toBeInTheDocument();
  });
});
