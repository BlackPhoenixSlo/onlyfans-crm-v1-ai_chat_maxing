import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { useMinWidth } from "./useMinWidth";

function Probe({ px }: { px: number }) {
  const ok = useMinWidth(px);
  return <div data-testid="val">{String(ok)}</div>;
}

function installMatchMedia(initialWidth: number) {
  let width = initialWidth;
  const listeners = new Set<{ query: string; fn: (e: MediaQueryListEvent) => void }>();
  const removeSpy = vi.fn();
  const evalQuery = (q: string) => {
    const m = q.match(/min-width:\s*(\d+)px/);
    return m ? width >= Number(m[1]) : false;
  };
  const orig = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    get matches() {
      return evalQuery(q);
    },
    media: q,
    addEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
      listeners.add({ query: q, fn });
    },
    removeEventListener: (_ev: string, fn: (e: MediaQueryListEvent) => void) => {
      removeSpy(q, fn);
      for (const item of listeners) {
        if (item.query === q && item.fn === fn) listeners.delete(item);
      }
    },
  }));
  return {
    removeSpy,
    setWidth(next: number) {
      width = next;
      act(() => {
        for (const item of listeners) {
          item.fn({ matches: evalQuery(item.query), media: item.query } as MediaQueryListEvent);
        }
      });
    },
    restore() {
      window.matchMedia = orig;
    },
  };
}

describe("useMinWidth", () => {
  afterEach(cleanup);

  it("evaluates px thresholds and updates on change events for 768 and 1024", () => {
    const vp = installMatchMedia(767);
    try {
      const r1 = render(<Probe px={768} />);
      expect(screen.getByTestId("val").textContent).toBe("false");
      vp.setWidth(768);
      expect(screen.getByTestId("val").textContent).toBe("true");
      vp.setWidth(767);
      expect(screen.getByTestId("val").textContent).toBe("false");
      r1.unmount();
      expect(vp.removeSpy).toHaveBeenCalledTimes(1);

      vp.setWidth(1023);
      render(<Probe px={1024} />);
      expect(screen.getByTestId("val").textContent).toBe("false");
      vp.setWidth(1024);
      expect(screen.getByTestId("val").textContent).toBe("true");
    } finally {
      vp.restore();
    }
  });

  it("a client mount on desktop reports true on its very first render (no flash)", () => {
    const vp = installMatchMedia(1280);
    const seen: boolean[] = [];
    function FirstRender() {
      seen.push(useMinWidth(768));
      return null;
    }
    try {
      render(<FirstRender />);
      expect(seen[0]).toBe(true);
    } finally {
      vp.restore();
    }
  });
});
