// The free teaser of a paid send, per composer: what goes out must be the tiles badged FREE.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";

const h = vi.hoisted(() => ({
  posts: [] as Array<[string, Record<string, unknown>]>,
  picked: [] as unknown[],
}));
vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: vi.fn(async (u: string) =>
        u.startsWith("/api/of/v2/lists") ? { list: [{ id: 7001, name: "VIP", type: "custom" }] } : {}),
      post: vi.fn(async (u: string, b: Record<string, unknown>) => { h.posts.push([u, b]); return { id: 1 }; }),
    },
  };
});
vi.mock("@/contexts/EmployeeContext", () => ({ useEmployee: () => ({ current: { id: 1 } }) }));
vi.mock("@/contexts/ScopeContext", () => ({
  useScope: () => ({ scope: { kind: "model", accountId: "A" } }),
}));
vi.mock("@/hooks/useAccounts", () => {
  const accounts = [
    { id: "A", nickname: "Alice", color: "#fff" },
    { id: "B", nickname: "Bella", color: "#fff" },
  ];
  return { useActiveAccounts: () => accounts };
});
vi.mock("@/hooks/useAllModelsInclude", () => ({
  useAllModelsInclude: () => ({ isIncluded: () => true, toggle: vi.fn() }),
}));
vi.mock("@/hooks/useFunnels", () => ({ useFunnels: () => ({ data: [] }) }));
vi.mock("@/hooks/usePaidPage", () => ({ usePaidPage: () => ({ isPaidPage: false }), PAID_PAGE_NOTE: "" }));
vi.mock("@/hooks/useVaultMedia", () => ({
  useVaultLists: (id: string | null) => ({
    data: { list: id ? [{ id: "951404711209099999", name: `Folder ${id}`, photosCount: 3 }] : [] },
    isLoading: false,
  }),
}));
vi.mock("@/components/chat/VaultPicker", () => ({
  VaultPicker: ({ open, onConfirm }: { open: boolean; onConfirm: (m: unknown[]) => void }) =>
    // The click must not reach the composer's backdrop, which closes and resets it.
    open ? (
      <button type="button" onClick={(e) => { e.stopPropagation(); onConfirm(h.picked); }}>confirm vault</button>
    ) : null,
}));

import { MassMessageComposer } from "@/components/compose/MassMessageComposer";
import { PostComposer } from "@/components/compose/PostComposer";
import { PremadeForm } from "@/components/compose/PremadeComposer";

const S1 = "951404711209099264";
const S2 = "951404711209099265";

beforeEach(() => { h.posts = []; h.picked = []; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const pickVault = async (open: RegExp = /Add from vault/) => {
  fireEvent.click(screen.getByRole("button", { name: open }));
  fireEvent.click(await screen.findByRole("button", { name: "confirm vault" }));
};

it("Use in rule keeps the free slot on its own tile when a pending upload is dropped", async () => {
  h.picked = [{ id: -1, type: "photo", _claim: { processId: "p" } }, { id: 11, type: "photo" }];
  const onComposePayload = vi.fn();
  renderWithProviders(
    <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={onComposePayload}
      initialPayload={{ text: "hi", price: 10, previews: [1], user_lists: ["fans"] }} />);
  await pickVault();
  fireEvent.click(screen.getByRole("button", { name: /Use in rule/i }));
  const p = onComposePayload.mock.calls[0][0] as Record<string, unknown>;
  expect(p.media_files).toEqual([11]);
  expect(p.previews).toBeUndefined();
});

it("a paid Fansly post sends its string-id teaser unlocked", async () => {
  h.picked = [{ id: S1, type: "photo" }, { id: S2, type: "photo" }];
  renderWithProviders(<PostComposer open onClose={vi.fn()} />);
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "hello" } });
  fireEvent.change(screen.getByPlaceholderText(/0 \(free\)/i), { target: { value: "10" } });
  await pickVault();
  fireEvent.click(await screen.findByRole("button", { name: /more free previews/i }));
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  await waitFor(() => expect(h.posts).toHaveLength(1));
  expect(h.posts[0][1]).toMatchObject({ media_files: [S1, S2], previews: [S1] });
});

it("re-composing a premade post keeps Fansly media and folder ids digit for digit", () => {
  const post = {
    text: "x", price: 10, media_files: [S1], media_folder_id: S2,
    preview_media_files: [S2], preview_media_folder_id: S1,
  };
  const onComposePayload = vi.fn();
  renderWithProviders(
    <PremadeForm kind="auto_posts" forcedAccountId="A" onComposePayload={onComposePayload}
      initialPayload={{ posts: [post] }} />);
  fireEvent.click(screen.getByRole("button", { name: /use in rule/i }));
  expect(onComposePayload).toHaveBeenCalledWith({ posts: [post] });
});

it("switching the premade account drops the old account's media, folders and lists", async () => {
  renderWithProviders(<PremadeForm kind="mass_premade" />);
  await waitFor(() => expect(screen.getByDisplayValue("Alice")).toBeInTheDocument());
  fireEvent.change(screen.getByPlaceholderText(/broadcast text/i), { target: { value: "x" } });
  h.picked = [{ id: 5, type: "photo" }];
  await pickVault(/Pick image pool/);
  expect(screen.getByRole("button", { name: /1 in pool/ })).toBeInTheDocument();
  fireEvent.change(screen.getByDisplayValue("— none —"), { target: { value: "951404711209099999" } });
  fireEvent.click((await screen.findAllByRole("checkbox", { name: /VIP/ }))[1]);
  fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "B" } });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: /enqueue/i }));
  await waitFor(() => expect(h.posts).toHaveLength(1));
  const body = h.posts[0][1] as { account_id: string; payload: { messages: Record<string, unknown>[] } };
  expect(body.account_id).toBe("B");
  const [m] = body.payload.messages;
  expect(m.media_files).toBeUndefined();
  expect(m.media_folder_id).toBeUndefined();
  expect(m.excluded_user_lists).toBeUndefined();
  expect(m.user_lists).toEqual(["fans", "following"]);
});

it("ALL models never copies one account's kept fan ids to another", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  renderWithProviders(
    <PremadeForm kind="mass_premade" forcedAccountId="A"
      initialPayload={{ messages: [{ text: "x", user_lists: ["fans"], included_users: [5], excluded_users: [6] }] }} />);
  fireEvent.click(screen.getByRole("checkbox", { name: /ALL models/ }));
  fireEvent.click(screen.getByRole("button", { name: /enqueue/i }));
  await waitFor(() => expect(h.posts).toHaveLength(2));
  for (const [, body] of h.posts) {
    expect(body.payload).toEqual({ dry_run: false, messages: [{ text: "x", user_lists: ["fans"] }] });
  }
});
