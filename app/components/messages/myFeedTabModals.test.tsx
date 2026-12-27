import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

const { relayPut, posts } = vi.hoisted(() => {
  return {
    relayPut: vi.fn(async () => ({})),
    posts: {
      "acc-a": [{ id: 11, text: "post on A" }],
      "acc-b": [{ id: 22, text: "post on B" }],
    } as Record<string, { id: number; text: string }[]>,
  };
});

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "acc-a", nickname: "A" },
    { id: "acc-b", nickname: "B" },
  ],
}));

vi.mock("@/lib/relay", () => ({
  relay: { get: vi.fn(async () => ({})), put: relayPut, post: vi.fn(), delete: vi.fn() },
}));

vi.mock("@/hooks/usePosts", async (importOriginal) => ({
  myFeedQueryKey: (await importOriginal<typeof import("@/hooks/usePosts")>()).myFeedQueryKey,
  postPlainText: (p: { text?: string }) => p.text ?? "",
  useMyFeed: (accountId: string | null) => ({
    data: accountId ? { pages: [{ posts: posts[accountId] ?? [], hasMore: false, nextCursor: null }] } : undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("@/components/messages/PostCard", () => ({
  PostCard: ({ post, onEdit }: { post: { id: number; text: string }; onEdit: (p: unknown) => void }) => (
    <div data-testid={`post-${post.id}`}>
      {post.text}
      <button type="button" onClick={() => onEdit(post)}>Edit {post.id}</button>
    </div>
  ),
}));

vi.mock("@/components/compose/PostComposer", async () => {
  throw new Error("Failed to load chunk /_next/static/chunks/post-composer.js");
});

import { renderWithProviders } from "@/test-utils";
import MyFeedTab from "./MyFeedTab";

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MyFeedTab lazy modals", () => {
  it("a failed PostComposer chunk shows a local error and keeps the feed rendered", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderWithProviders(<MyFeedTab />);
      expect(await screen.findByTestId("post-11")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "+ New post" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load the post composer.");
      expect(screen.getByTestId("post-11")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("edit started on account A keeps A even if the selector switches to B before the modal chunk loads", async () => {
    renderWithProviders(<MyFeedTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit 11" }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "acc-b" } });
    expect(await screen.findByTestId("post-22")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut).toHaveBeenCalledWith("/api/of/v2/posts/11", expect.anything(), { accountId: "acc-a" });
  });
});
