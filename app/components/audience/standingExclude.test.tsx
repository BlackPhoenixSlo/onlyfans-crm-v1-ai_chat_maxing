// The standing MASSPPVEXCLUDE exclude in both mass-send forms: never silently
// missing, never re-ticked against the operator.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { makeTestQueryClient, renderWithProviders } from "@/test-utils";

type List = { id: number; name: string; type: string };
const list = (id: number, name: string): List => ({ id, name, type: "custom" });

const h = vi.hoisted(() => ({
  gets: [] as string[],
  posts: [] as Array<[string, Record<string, unknown>]>,
  lists: (() => []) as (account: string) => unknown[] | Promise<never>,
  /** Raw answers of the lists read, per page. */
  pages: null as unknown[] | null,
  smartLists: [] as unknown[],
  postGate: null as Promise<void> | null,
  refuse: null as [status: number, detail: string] | null,
}));
vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  // A refusal goes through the real response parsing.
  const refused = (path: string) => {
    const [status, detail] = h.refuse!;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ detail }), { status }));
    return mod.relay.get(path);
  };
  return {
    ...mod,
    relay: {
      ...mod.relay,
      get: async (path: string, ctx?: { accountId?: string }) => {
        h.gets.push(path);
        const url = new URL(path, "http://x");
        if (url.pathname === "/api/of/v2/lists") {
          if (h.pages) return h.pages[Number(url.searchParams.get("offset")) ? 1 : 0];
          const all = await h.lists(ctx!.accountId!);
          const at = Number(url.searchParams.get("offset") ?? 0);
          return { list: all.slice(at, at + 50), hasMore: all.length > at + 50 };
        }
        if (url.pathname.endsWith("/resolve")) return refused(path);
        if (url.pathname === "/admin/smart-lists") return { lists: h.smartLists };
        return {};
      },
      post: async (u: string, b: Record<string, unknown>) => { h.posts.push([u, b]); await h.postGate; return h.refuse ? refused(u) : { id: 1 }; },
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
vi.mock("@/components/chat/VaultPicker", () => ({ VaultPicker: () => null }));

import { FunnelLaunchPanel } from "@/components/automations/FunnelLaunchPanel";
import { MassMessageComposer } from "@/components/compose/MassMessageComposer";

const FUNNEL = { id: 7, name: "F", description: null, opening_message: "hey", step_count: 1 };
const STANDING = list(999, "MASSppvEXCLUDE");
const smart = (id: number, name: string) => ({ id, uid: `u${id}`, account_id: "A", name, rules: null });

beforeEach(() => {
  h.gets = []; h.posts = []; h.smartLists = [];
  h.lists = () => [list(1, "VIP"), STANDING];
  h.refuse = null;
  h.pages = null;
  h.postGate = null;
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const typeText = () =>
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "hello" } });
const sent = async (n = 1) => {
  await waitFor(() => expect(h.posts).toHaveLength(n));
  return h.posts[n - 1][1];
};
const composer = {
  open: (client = makeTestQueryClient()) => {
    renderWithProviders(<MassMessageComposer open onClose={vi.fn()} />, client);
    typeText();
  },
  go: () => screen.getByRole("button", { name: "Broadcast" }),
  untick: () => fireEvent.click(screen.getAllByRole("checkbox", { name: /MASSppvEXCLUDE/ })[1]),
};
const panel = {
  open: (client = makeTestQueryClient()) => {
    renderWithProviders(<FunnelLaunchPanel funnel={FUNNEL} accountId="A" onClose={vi.fn()} />, client);
  },
  go: () => screen.getByRole("button", { name: /Start funnel/ }),
  untick: () => fireEvent.click(
    within(screen.getByText("Exclude").parentElement!).getByRole("button", { name: "MASSppvEXCLUDE" })),
};

describe.each([["composer", composer], ["funnel launch panel", panel]])("%s", (_name, form) => {
  it("finds the standing list past the first 50 lists", async () => {
    h.lists = () => [...Array.from({ length: 60 }, (_, i) => list(i + 1, `L${i + 1}`)), STANDING];
    form.open();
    await waitFor(() => expect(form.go()).toBeEnabled());
    fireEvent.click(form.go());
    expect((await sent()).excluded_user_lists).toEqual(["999"]);
  });

  it("reads the lists again on open, so a cached copy without the list is not trusted", async () => {
    const client = makeTestQueryClient();
    client.setQueryDefaults(["fan-lists"], { gcTime: Infinity });
    client.setQueryData(["fan-lists", "A"], [list(1, "VIP")]);
    form.open(client);
    expect(form.go()).toBeDisabled();
    expect(screen.getByText("Loading lists…")).toBeInTheDocument();
    await waitFor(() => expect(form.go()).toBeEnabled());
    fireEvent.click(form.go());
    expect((await sent()).excluded_user_lists).toEqual(["999"]);
  });

  it("holds the send after a failed read until Retry works", async () => {
    h.lists = () => Promise.reject(new Error("down"));
    form.open();
    expect(await screen.findByText(/MASSPPVEXCLUDE is not excluded/)).toBeInTheDocument();
    expect(form.go()).toBeDisabled();
    h.lists = () => [STANDING];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(form.go()).toBeEnabled());
    fireEvent.click(form.go());
    expect((await sent()).excluded_user_lists).toEqual(["999"]);
  });

  it.each([
    ["an error envelope", [{ error: "x" }]],
    ["an error envelope as page 2", [{ list: [list(1, "VIP")], hasMore: true }, { error: "x" }]],
    ["an empty page 2 after a promise of more", [{ list: [list(1, "VIP")], hasMore: true }, []]],
  ])("holds the send when the list read ends in %s", async (_n, pages) => {
    h.pages = pages;
    form.open();
    expect(await screen.findByText(/MASSPPVEXCLUDE is not excluded/)).toBeInTheDocument();
    expect(form.go()).toBeDisabled();
  });

  it("sends without it only after the operator says so", async () => {
    h.lists = () => Promise.reject(new Error("down"));
    form.open();
    fireEvent.click(await screen.findByRole("button", { name: "Continue without it" }));
    fireEvent.click(form.go());
    expect((await sent()).excluded_user_lists).toEqual([]);
  });

  it("leaves it unticked once the operator unticked it", async () => {
    const client = makeTestQueryClient();
    form.open(client);
    await waitFor(() => expect(form.go()).toBeEnabled());
    form.untick();
    await client.invalidateQueries({ queryKey: ["fan-lists"] });
    fireEvent.click(form.go());
    expect((await sent()).excluded_user_lists).toEqual([]);
  });

  it("does not offer the send path's own Auto_Exclude_N lists", async () => {
    h.lists = () => [list(1, "VIP"), list(2, "Auto_Exclude_1"), STANDING];
    form.open();
    expect(await screen.findAllByText("VIP")).toHaveLength(2);
    expect(screen.queryByText("Auto_Exclude_1")).toBeNull();
  });
});

describe("composer only", () => {
  it("ticks it again after a detour over ALL models or another account", async () => {
    composer.open();
    await waitFor(() => expect(composer.go()).toBeEnabled());
    const all = screen.getByRole("checkbox", { name: /ALL models/ });
    fireEvent.click(all);
    fireEvent.click(all);
    await waitFor(() => expect(composer.go()).toBeEnabled());
    expect(screen.getAllByRole("checkbox", { name: /MASSppvEXCLUDE/ })[1]).toBeChecked();

    fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "B" } });
    await waitFor(() => expect(composer.go()).toBeEnabled());
    fireEvent.change(screen.getByDisplayValue("Bella"), { target: { value: "A" } });
    await waitFor(() => expect(composer.go()).toBeEnabled());
    fireEvent.click(composer.go());
    expect(await sent()).toMatchObject({ excluded_user_lists: ["999"] });
  });

  it("an error leaves Retry and Continue on screen, and does not follow to another account", async () => {
    h.refuse = [422, "A was refused"];
    composer.open();
    await waitFor(() => expect(composer.go()).toBeEnabled());
    fireEvent.click(composer.go());
    expect(await screen.findByText("A was refused")).toBeInTheDocument();
    h.lists = () => Promise.reject(new Error("down"));
    fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "B" } });
    expect(await screen.findByRole("button", { name: "Continue without it" })).toBeInTheDocument();
    expect(screen.queryByText("A was refused")).toBeNull();
  });

  it("shows A's late refusal next to B's failed list read", async () => {
    h.refuse = [422, "A was refused"];
    let release = () => {};
    h.postGate = new Promise<void>((r) => { release = r; });
    composer.open();
    await waitFor(() => expect(composer.go()).toBeEnabled());
    fireEvent.click(composer.go());
    await sent();
    h.lists = () => Promise.reject(new Error("down"));
    fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "B" } });
    release();
    expect(await screen.findByText("A was refused")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Continue without it" })).toBeInTheDocument();
  });

  it("keeps a selected Auto_Exclude_N visible, and a rule's own choice to not exclude", async () => {
    h.lists = () => [list(2, "Auto_Exclude_1"), STANDING];
    const onComposePayload = vi.fn();
    renderWithProviders(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={onComposePayload}
        initialPayload={{ text: "x", user_lists: ["fans"], excluded_user_lists: ["2"] }} />);
    expect(await screen.findByText(/does not exclude MASSPPVEXCLUDE/)).toBeInTheDocument();
    expect(screen.getAllByText("Auto_Exclude_1")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Use in rule" }));
    expect(onComposePayload.mock.calls[0][0].excluded_user_lists).toEqual(["2"]);
  });

  it("hands back what a rule's JSON holds beyond the form", async () => {
    const onComposePayload = vi.fn();
    const extra = { included_users: [5], excluded_users: [6], user_ids: [7], online_only: true, exclude_replied_hours: 0 };
    renderWithProviders(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={onComposePayload}
        initialPayload={{ text: "x", user_lists: [], excluded_user_lists: [], ...extra }} />);
    expect(screen.getByText(/Kept from the rule's JSON: included_users/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use in rule" }));
    expect(onComposePayload.mock.calls[0][0]).toMatchObject({ user_lists: [], ...extra });
  });
});

describe("composer in a rule", () => {
  it.each([{ included_users: [5] }, { list_ids: [7] }, { recent_chat_hours: 24 }])("does not widen a rule without user_lists (%j)", async (audience) => {
    const onComposePayload = vi.fn();
    renderWithProviders(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={onComposePayload}
        initialPayload={{ text: "x", ...audience }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Use in rule" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Use in rule" }));
    expect(onComposePayload.mock.calls[0][0]).toMatchObject({ user_lists: [], ...audience });
  });

  it("refuses a rule whose last list was removed when only online_only is left", async () => {
    renderWithProviders(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={vi.fn()}
        initialPayload={{ text: "x", user_lists: ["fans"], excluded_user_lists: [], online_only: true, filters: { online: 1 } }} />);
    const use = screen.getByRole("button", { name: "Use in rule" });
    await waitFor(() => expect(use).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /All fans/ }));
    expect(use).toBeDisabled();
  });

  it("sends what the form shows over the rule's saved value", async () => {
    const onComposePayload = vi.fn();
    renderWithProviders(
      <MassMessageComposer open onClose={vi.fn()} forcedAccountId="A" onComposePayload={onComposePayload}
        initialPayload={{ text: "old", price: 5, locked_text: true, user_lists: ["fans"], excluded_user_lists: [], excluded_users: [6] }} />);
    fireEvent.change(screen.getByDisplayValue("old"), { target: { value: "new" } });
    fireEvent.change(screen.getByDisplayValue("5"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Use in rule" }));
    const sentPayload = onComposePayload.mock.calls[0][0];
    expect(sentPayload).toMatchObject({ text: "new", price: 0, locked_text: false, excluded_users: [6] });
    expect(sentPayload).not.toHaveProperty("user_ids");
  });
});

describe("composer Smart Lists", () => {
  const pick = async (name: string) => {
    fireEvent.click((await screen.findAllByRole("button", { name }))[0]);
    await waitFor(() => expect(composer.go()).toBeEnabled());
  };

  it.each([
    ["409 stale roster", 409, "The fan roster is 3 hours old. Press Refresh roster in Smart Lists, then send again."],
    ["422 no conditions", 422, "Smart List has no conditions, so it would match every fan."],
  ])("shows why a list was refused (%s) and sends nothing", async (_n, status, text) => {
    h.smartLists = [smart(3, "Whales")];
    h.refuse = [status, text];
    composer.open();
    await pick("Whales");
    fireEvent.click(composer.go());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(h.posts).toHaveLength(0);
  });

  it("shows the fan ids a refused mass send names, and stays open", async () => {
    const text = "2 excluded fans could not be fenced: 101, 102. Nothing was sent.";
    h.refuse = [422, text];
    composer.open();
    await waitFor(() => expect(composer.go()).toBeEnabled());
    fireEvent.click(composer.go());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(composer.go()).toBeEnabled();
  });

  it("says the picked Smart List is the whole reach", async () => {
    h.smartLists = [smart(3, "Whales")];
    composer.open();
    expect(await screen.findByText(/system audience/)).toBeInTheDocument();
    await pick("Whales");
    expect(screen.getByText(/only the fans in the Smart List you/)).toBeInTheDocument();
    expect(screen.queryByText(/system audience/)).toBeNull();
  });

  it("shows a picked list that was deleted, and lets go of it", async () => {
    h.smartLists = [smart(3, "Whales")];
    const client = makeTestQueryClient();
    composer.open(client);
    await pick("Whales");
    h.smartLists = [];
    await client.invalidateQueries({ queryKey: ["smart-lists"] });
    fireEvent.click(await screen.findByRole("button", { name: /Deleted list/ }));
    expect(screen.queryByRole("button", { name: /Deleted list/ })).toBeNull();
    expect(screen.getByText(/system audience/)).toBeInTheDocument();
  });
});
