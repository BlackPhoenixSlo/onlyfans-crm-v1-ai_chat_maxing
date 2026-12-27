import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

const { relayGet, relayPut } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  relayPut: vi.fn(async (_path: string, _body: unknown, _ctx?: unknown) => ({})),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [{ id: "acc-a", nickname: "A" }],
}));

vi.mock("@/lib/relay", () => ({
  relay: { get: relayGet, put: relayPut, post: vi.fn(), delete: vi.fn() },
}));

vi.mock("@/components/messages/PostCard", () => ({
  PostCard: ({ post, onEdit }: { post: { id: number; text: string }; onEdit: (p: unknown) => void }) => (
    <div data-testid={`post-${post.id}`}>
      {post.text}
      <button type="button" onClick={() => onEdit(post)}>Edit {post.id}</button>
    </div>
  ),
}));

import { renderWithProviders } from "@/test-utils";
import MyFeedTab from "./MyFeedTab";

beforeEach(() => {
  relayPut.mockClear();
  relayGet.mockReset();
  relayGet.mockImplementation(async (path: string) => {
    if (String(path).startsWith("/api/of/v2/users/acc-a/posts")) {
      return { list: [{ id: 11, text: "free post", rawText: "free post", price: 0 }], hasMore: false };
    }
    if (path === "/api/of/v2/posts/11") return { media: [{ id: 5 }] };
    return {};
  });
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

describe("MyFeedTab edit price cache", () => {
  it("a price saved after switching All→Videos is patched into the All cache, so the next edit PUTs it", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
    });
    renderWithProviders(<MyFeedTab />, client);

    fireEvent.click(await screen.findByRole("button", { name: "Edit 11" }));
    fireEvent.click(screen.getByRole("button", { name: "Videos" }));
    fireEvent.change(await screen.findByPlaceholderText("0"), { target: { value: "16" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(1));
    expect(relayPut.mock.calls[0][1]).toMatchObject({ price: 16 });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());

    // The type <label> wraps the buttons, so "All" (its first labelable child) is named by the label.
    fireEvent.click(screen.getByText("All", { selector: "button" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit 11" }));
    fireEvent.change(await screen.findByPlaceholderText("Post text…"), { target: { value: "edited text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(relayPut).toHaveBeenCalledTimes(2));
    expect(relayPut.mock.calls[1][1]).toMatchObject({ text: "edited text", price: 16 });
  });
});
