import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { loadControl } = vi.hoisted(() => ({
  loadControl: {
    reject: false,
    gate: null as Promise<unknown> | null,
    onAccess: null as (() => void) | null,
  },
}));

// The getter runs inside the overlay's `.then(m => m.EmojiPickerPopover)`;
// returning a pending promise there stalls the load without touching the
// module registry (resetModules + doMock raced with prior tests' imports).
vi.mock("./EmojiPickerPopover", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("./EmojiPickerPopover");
  return {
    get EmojiPickerPopover() {
      loadControl.onAccess?.();
      if (loadControl.reject) throw new Error("ChunkLoadError: emoji chunk failed");
      return loadControl.gate ?? actual.EmojiPickerPopover;
    },
  };
});

function stallPopover() {
  let release!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((r) => { markEntered = r; });
  loadControl.onAccess = markEntered;
  loadControl.gate = new Promise<void>((r) => { release = r; }).then(() =>
    vi.importActual<typeof import("./EmojiPickerPopover")>("./EmojiPickerPopover"),
  ).then((m) => m.EmojiPickerPopover);
  return { entered, release };
}

import { hasStaticValueImport } from "@/bundleGuard.testutil";
import { EmojiPickerButton, EmojiQuickRow, emojiPopoverOverlay } from "./EmojiBar";

beforeEach(() => {
  loadControl.reject = false;
  loadControl.gate = null;
  loadControl.onAccess = null;
  emojiPopoverOverlay.resetForTest();
});

afterEach(() => {
  cleanup();
});

describe("EmojiBar bundle split & behaviour", () => {
  it("forbids static value import of EmojiPickerPopover in EmojiBar.tsx", () => {
    const src = readFileSync(resolve(__dirname, "EmojiBar.tsx"), "utf8");
    expect(hasStaticValueImport(src, "./EmojiPickerPopover")).toBe(false);
  });

  it("renders EmojiQuickRow synchronously and inserts on click", async () => {
    const onInsert = vi.fn();
    render(<EmojiQuickRow onInsert={onInsert} />);
    await userEvent.click(screen.getAllByRole("button", { name: "🔥" })[0]);
    expect(onInsert).toHaveBeenCalledWith("🔥");
  });

  it("keeps the selected category tab across close and reopen", async () => {
    const onInsert = vi.fn();
    render(<EmojiPickerButton onInsert={onInsert} />);
    const btn = screen.getByRole("button", { name: "Emoji picker" });

    await userEvent.click(btn);
    await screen.findByPlaceholderText("Search emoji…");
    // Switch to food tab (🍕) — 🍎 is unique to the food grid.
    await userEvent.click(screen.getByTitle("food"));
    expect(await screen.findByRole("button", { name: "🍎" })).toBeInTheDocument();

    // Close and reopen: food tab must still be active.
    await userEvent.click(btn);
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();

    await userEvent.click(btn);
    expect(await screen.findByRole("button", { name: "🍎" })).toBeInTheDocument();
  });

  it("dismisses on click-away before the chunk resolves without stealing focus", async () => {
    const { release, entered } = stallPopover();
    render(
      <div>
        <textarea aria-label="Draft" />
        <EmojiPickerButton onInsert={vi.fn()} />
      </div>,
    );
    const textarea = screen.getByLabelText("Draft");
    fireEvent.click(screen.getByRole("button", { name: "Emoji picker" }));
    await act(async () => {
      await entered;
    });

    fireEvent.pointerDown(textarea);
    textarea.focus();
    await act(async () => {
      release();
      expect(await emojiPopoverOverlay.preload()).not.toBeNull();
    });
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();
    expect(document.activeElement).toBe(textarea);
  });

  it("dismisses on Escape before the chunk resolves", async () => {
    const { release, entered } = stallPopover();
    render(<EmojiPickerButton onInsert={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Emoji picker" }));
    await act(async () => {
      await entered;
    });
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => {
      release();
      expect(await emojiPopoverOverlay.preload()).not.toBeNull();
    });
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();
  });

  it("closes the open popover on Escape", async () => {
    render(<EmojiPickerButton onInsert={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Emoji picker" }));
    await screen.findByPlaceholderText("Search emoji…");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();
  });

  it("clicking an emoji in the popover inserts it and closes", async () => {
    const onInsert = vi.fn();
    render(<EmojiPickerButton onInsert={onInsert} />);
    await userEvent.click(screen.getByRole("button", { name: "Emoji picker" }));
    await screen.findByPlaceholderText("Search emoji…");
    await userEvent.click(screen.getByTitle("food"));
    await userEvent.click(screen.getByRole("button", { name: "🍎" }));
    expect(onInsert).toHaveBeenCalledWith("🍎");
    expect(screen.queryByPlaceholderText("Search emoji…")).toBeNull();
  });

  it("lists each emoji once in search results and in a category grid", async () => {
    render(<EmojiPickerButton onInsert={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Emoji picker" }));
    const search = await screen.findByPlaceholderText("Search emoji…");
    await userEvent.type(search, "peach");
    expect(screen.getAllByRole("button", { name: "🍑" })).toHaveLength(1);

    await userEvent.clear(search);
    await userEvent.type(search, "roasted");
    expect(screen.getAllByRole("button", { name: "🍠" })).toHaveLength(1);

    await userEvent.clear(search);
    await userEvent.click(screen.getByTitle("food"));
    expect(screen.getAllByRole("button", { name: "🍠" })).toHaveLength(1);
  });

  it("catches rejected chunk load without unhandledrejection and offers Reload page", async () => {
    loadControl.reject = true;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      render(<EmojiPickerButton onInsert={vi.fn()} />);
      const btn = screen.getByRole("button", { name: "Emoji picker" });

      // Hover preload rejection must be swallowed.
      fireEvent.mouseEnter(btn);
      expect(await emojiPopoverOverlay.preload()).toBeNull();
      // One macrotask lets Node report any unhandled rejection from that load.
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();

      // Click shows inline error alert with user-clicked Reload page (never auto-reloads).
      fireEvent.click(btn);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load emojis.");
      expect(alert).toHaveTextContent(/unsaved text/i);
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
