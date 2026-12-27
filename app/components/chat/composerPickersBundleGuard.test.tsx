import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { failFlags, linesGate, relayPost } = vi.hoisted(() => ({
  failFlags: { tpl: false, gif: false, tag: false, lines: false },
  linesGate: { promise: null as Promise<unknown> | null },
  relayPost: vi.fn(async () => ({})),
}));

vi.mock("./TemplatePickerPopover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./TemplatePickerPopover")>();
  return {
    get TemplatePickerPopover() {
      if (failFlags.tpl) throw new Error("ChunkLoadError: templates");
      return actual.TemplatePickerPopover;
    },
  };
});

vi.mock("./GifPickerStripPanel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./GifPickerStripPanel")>();
  return {
    get GifPickerStripPanel() {
      if (failFlags.gif) throw new Error("ChunkLoadError: gifs");
      return actual.GifPickerStripPanel;
    },
  };
});

vi.mock("./TagCreatorsPopover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./TagCreatorsPopover")>();
  return {
    get TagCreatorsPopover() {
      if (failFlags.tag) throw new Error("ChunkLoadError: tag");
      return actual.TagCreatorsPopover;
    },
  };
});

vi.mock("./LinesPickerPopover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./LinesPickerPopover")>();
  return {
    get LinesPickerPopover() {
      if (failFlags.lines) throw new Error("ChunkLoadError: lines");
      return linesGate.promise ?? actual.LinesPickerPopover;
    },
  };
});

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn(async (path: string) => {
      const p = String(path);
      if (p.includes("tagged-friend-users")) return { items: [] };
      if (p.includes("/admin/saved-replies")) {
        return {
          list: [
            {
              id: 7,
              title: "VIP Bundle",
              text: "Unlock this set",
              price: 15,
              locked_text: true,
              media: [{ id: 101, type: "photo", files: null }],
              previews: [101],
              tagged_users: [7],
              gif_id: null,
              gif_url: null,
              script_id: "vip",
              script_step: 2,
            },
          ],
        };
      }
      if (p.endsWith("/lines")) {
        return { questions: [{ slot: "q1", text: "How was your day?" }], teases: [] };
      }
      return [];
    }),
    post: relayPost,
  },
  gifTrending: vi.fn(async () => ({ data: [], pagination: { offset: 0, total_count: 0 } })),
  gifSearch: vi.fn(async () => ({ data: [], pagination: { offset: 0, total_count: 0 } })),
}));

import { hasStaticValueImport } from "@/bundleGuard.testutil";
import { renderWithProviders } from "@/test-utils";
import { TemplatePicker, templatePickerOverlay } from "./TemplatePicker";
import { GifPickerStrip, gifStripOverlay } from "./GifPicker";
import { TagCreatorsPicker, tagCreatorsOverlay } from "./TagCreatorsPicker";
import { LinesPicker, linesPickerOverlay, resetLinesPickerPendingForTest } from "./LinesPicker";

const DIR = __dirname;

beforeEach(() => {
  failFlags.tpl = false;
  failFlags.gif = false;
  failFlags.tag = false;
  failFlags.lines = false;
  linesGate.promise = null;
  relayPost.mockClear();
  templatePickerOverlay.resetForTest();
  gifStripOverlay.resetForTest();
  tagCreatorsOverlay.resetForTest();
  linesPickerOverlay.resetForTest();
  resetLinesPickerPendingForTest();
});

afterEach(() => cleanup());

describe("Composer picker bundle boundaries & behaviour", () => {
  it("forbids static value imports of the four lazy popover/panel modules", () => {
    expect(hasStaticValueImport(readFileSync(resolve(DIR, "TemplatePicker.tsx"), "utf8"), "./TemplatePickerPopover")).toBe(false);
    expect(hasStaticValueImport(readFileSync(resolve(DIR, "GifPicker.tsx"), "utf8"), "./GifPickerStripPanel")).toBe(false);
    expect(hasStaticValueImport(readFileSync(resolve(DIR, "TagCreatorsPicker.tsx"), "utf8"), "./TagCreatorsPopover")).toBe(false);
    expect(hasStaticValueImport(readFileSync(resolve(DIR, "LinesPicker.tsx"), "utf8"), "./LinesPickerPopover")).toBe(false);
  });

  it("keeps TemplatePicker search input immediately typeable even when chunk fails, and offers Reload page", async () => {
    failFlags.tpl = true;
    renderWithProviders(<TemplatePicker accountId="acc-1" onPick={vi.fn()} />);
    fireEvent.click(screen.getByTitle("Insert saved template"));

    // Search input renders synchronously in the shell — zero lost keystrokes.
    const input = screen.getByPlaceholderText("Search templates…");
    await userEvent.type(input, "hello");
    expect(input).toHaveValue("hello");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load templates.");
    expect(alert).toHaveTextContent(/unsaved text/i);
    expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
  });

  it("picks a priced media template by click and by Enter with full metadata intact", async () => {
    const onPick = vi.fn();
    renderWithProviders(<TemplatePicker accountId="acc-1" onPick={onPick} />);

    fireEvent.click(screen.getByTitle("Insert saved template"));
    const row = await screen.findByRole("button", { name: /VIP Bundle/i });
    fireEvent.click(row);

    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0]).toMatchObject({
      source: "local",
      title: "VIP Bundle",
      text: "Unlock this set",
      price: 15,
      lockedText: true,
      mediaCount: 1,
      previews: [101],
      taggedUsers: [7],
      scriptId: "vip",
      scriptStep: 2,
    });

    // Reopen and pick the same template via Enter in the search input.
    fireEvent.click(screen.getByTitle("Insert saved template"));
    const input = screen.getByPlaceholderText("Search templates…");
    await screen.findByRole("button", { name: /VIP Bundle/i });
    await userEvent.type(input, "vip{Enter}");

    expect(onPick).toHaveBeenCalledTimes(2);
    expect(onPick.mock.calls[1][0]).toMatchObject({
      source: "local",
      title: "VIP Bundle",
      price: 15,
      mediaCount: 1,
      previews: [101],
      taggedUsers: [7],
      scriptId: "vip",
      scriptStep: 2,
    });
  });

  it("holds Enter typed before the popover chunk resolves and picks the first match once it lands", async () => {
    const onPick = vi.fn();
    renderWithProviders(<TemplatePicker accountId="acc-1" onPick={onPick} />);
    fireEvent.click(screen.getByTitle("Insert saved template"));
    const input = screen.getByPlaceholderText("Search templates…");
    fireEvent.change(input, { target: { value: "vip" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
    await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
    expect(onPick.mock.calls[0][0]).toMatchObject({ title: "VIP Bundle", price: 15 });
    expect(screen.queryByPlaceholderText("Search templates…")).toBeNull();
  });

  it("keeps GifPickerStrip and TagCreatorsPicker inputs immediately typeable and dismissible via Escape", async () => {
    failFlags.gif = true;
    const onClose = vi.fn();
    renderWithProviders(<GifPickerStrip accountId="acc-1" onPick={vi.fn()} onClose={onClose} />);
    const gifInput = screen.getByPlaceholderText("Search GIFs…");
    await userEvent.type(gifInput, "kiss");
    expect(gifInput).toHaveValue("kiss");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load GIFs.");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    cleanup();
    failFlags.tag = true;
    renderWithProviders(<TagCreatorsPicker accountId="acc-1" selected={[]} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTitle("Tag other creators in this message"));
    const tagInput = screen.getByPlaceholderText("Search creators to tag…");
    await userEvent.type(tagInput, "alice");
    expect(tagInput).toHaveValue("alice");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load creators.");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Search creators to tag…")).toBeNull();
  });

  it("preserves LinesPicker generating state across close and reopen without firing a second generate job", async () => {
    renderWithProviders(<LinesPicker accountId="acc-1" fanId={42} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));

    const genBtn = await screen.findByRole("button", { name: /Generate new batch/i });
    fireEvent.click(genBtn);
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();
    expect(relayPost).toHaveBeenCalledTimes(1);
    expect(relayPost).toHaveBeenCalledWith("/admin/fans/acc-1/42/lines/generate");

    // Click outside to close, then reopen — button must remain disabled.
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("button", { name: /Generating new batch/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    const reopenedBtn = screen.getByRole("button", { name: /Generating new batch/i });
    expect(reopenedBtn).toBeDisabled();
    fireEvent.click(reopenedBtn);
    expect(relayPost).toHaveBeenCalledTimes(1);
  });

  it("dismisses LinesPicker on Escape while the import is still loading and stays closed once it resolves", async () => {
    let release!: (c: unknown) => void;
    linesGate.promise = new Promise((r) => { release = r; });
    renderWithProviders(<LinesPicker accountId="acc-1" fanId={42} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Loading…")).toBeNull();
    const actual = await vi.importActual<typeof import("./LinesPickerPopover")>("./LinesPickerPopover");
    await act(async () => {
      release(actual.LinesPickerPopover);
      await linesPickerOverlay.preload();
    });
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("button", { name: /Generate new batch/i })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("handles a rejected LinesPicker import with a local alert", async () => {
    failFlags.lines = true;
    renderWithProviders(<LinesPicker accountId="acc-1" fanId={42} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load lines.");
  });

  it("drops a held Enter when Escape clears the search, so no unrelated template is applied", async () => {
    const onPick = vi.fn();
    renderWithProviders(<TemplatePicker accountId="acc-1" onPick={onPick} />);
    fireEvent.click(screen.getByTitle("Insert saved template"));
    await screen.findByRole("button", { name: /VIP Bundle/i });
    const input = screen.getByPlaceholderText("Search templates…");
    fireEvent.change(input, { target: { value: "zzz-no-match" } });
    await screen.findByText(/No templates match/);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    await act(async () => {});
    expect(onPick).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
    expect(screen.getByRole("button", { name: /VIP Bundle/i })).toBeInTheDocument();
  });
});
