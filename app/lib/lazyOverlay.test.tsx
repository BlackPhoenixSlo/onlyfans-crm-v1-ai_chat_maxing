import { useState, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import { createLazyOverlay } from "./lazyOverlay";

afterEach(() => cleanup());

describe("createLazyOverlay", () => {
  it("renders a preloaded component synchronously in the same commit as the click", async () => {
    const Panel = ({ label }: { label: string }) => <div data-testid="panel">{label}</div>;
    const loader = vi.fn(async () => Panel);
    const lazy = createLazyOverlay(loader);

    await lazy.preload();
    expect(loader).toHaveBeenCalledTimes(1);

    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>Open</button>
          {open && <lazy.Overlay label="ready" />}
        </div>
      );
    }

    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByTestId("panel")).toHaveTextContent("ready");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("deduplicates hover preload + immediate click into a single import", async () => {
    const Panel = () => <div data-testid="deduped">OK</div>;
    let resolveLoader!: (c: ComponentType<object>) => void;
    const loader = vi.fn(
      () => new Promise<ComponentType<object>>((r) => { resolveLoader = r; }),
    );
    const lazy = createLazyOverlay(loader);

    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button
            type="button"
            onMouseEnter={() => { void lazy.preload(); }}
            onClick={() => setOpen(true)}
          >
            Open
          </button>
          {open && <lazy.Overlay />}
        </div>
      );
    }

    render(<Host />);
    const btn = screen.getByRole("button", { name: "Open" });
    fireEvent.mouseEnter(btn);
    fireEvent.click(btn);
    expect(loader).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveLoader(Panel);
    });
    expect(screen.getByTestId("deduped")).toHaveTextContent("OK");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("handles closing during load without updating unmounted state, and caches for reopen", async () => {
    const Panel = () => <div data-testid="reopened">Ready</div>;
    let resolveLoader!: (c: ComponentType<object>) => void;
    const loader = vi.fn(
      () => new Promise<ComponentType<object>>((r) => { resolveLoader = r; }),
    );
    const lazy = createLazyOverlay(loader);

    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen((v) => !v)}>Toggle</button>
          {open && <lazy.Overlay />}
        </div>
      );
    }

    render(<Host />);
    const btn = screen.getByRole("button", { name: "Toggle" });
    fireEvent.click(btn);
    fireEvent.click(btn); // close while promise is still pending

    await act(async () => {
      resolveLoader(Panel);
    });
    expect(screen.queryByTestId("reopened")).toBeNull();

    // Reopen renders synchronously in the same commit from cache.
    fireEvent.click(btn);
    expect(screen.getByTestId("reopened")).toHaveTextContent("Ready");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("swallows preload and open rejections without auto-reload and offers user-clicked Reload page", async () => {
    const loader = vi.fn(async () => {
      throw new Error("ChunkLoadError: network offline");
    });
    const lazy = createLazyOverlay(loader);
    const onReload = vi.fn();

    const unhandled = vi.fn();
    const onUnhandled = () => unhandled();
    process.on("unhandledRejection", onUnhandled);
    try {
      const pre = await lazy.preload();
      expect(pre).toBeNull();
      expect(unhandled).not.toHaveBeenCalled();
      expect(onReload).not.toHaveBeenCalled();

      render(<lazy.Overlay errorMessage="Couldn't load panel." onReload={onReload} />);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't load panel.");
      expect(alert).toHaveTextContent(/unsaved text/i);
      expect(onReload).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
      expect(onReload).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
