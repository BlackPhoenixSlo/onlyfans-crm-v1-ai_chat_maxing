import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import { MediaTile } from "@/components/chat/MediaTile";

let ioCb: IntersectionObserverCallback | null = null;

class MockIO {
  constructor(cb: IntersectionObserverCallback) {
    ioCb = cb;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  ioCb = null;
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe("MediaTile off-screen unloading", () => {
  it("revokes blobUrl and unmounts img when scrolled off-screen", async () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const revokeMock = vi.fn();
    let seq = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        blob: async () => new Blob(["x"], { type: "image/jpeg" }),
      })),
    );
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => `blob:tile-${++seq}`;
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = revokeMock;

    const { container } = render(
      <MediaTile
        mediaId="off-1"
        proxiedUrl="/admin/img/thumb?u=https%3A%2F%2Fcdn.test%2Fx.jpg&account_id=a&w=128"
        eager={false}
      />,
    );

    expect(container.querySelector("img")).toBeNull();

    act(() => {
      ioCb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:tile-1");
    });

    act(() => {
      ioCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });

    await waitFor(() => {
      expect(container.querySelector("img")).toBeNull();
    });
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock).toHaveBeenCalledWith("blob:tile-1");

    // Scrolling back in reloads; unmounting revokes the new blob exactly once.
    act(() => {
      ioCb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:tile-2");
    });
    cleanup();
    expect(revokeMock).toHaveBeenCalledTimes(2);
    expect(revokeMock).toHaveBeenLastCalledWith("blob:tile-2");
  });
});
