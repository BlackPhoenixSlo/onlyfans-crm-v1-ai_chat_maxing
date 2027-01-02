import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

import { MediaTile } from "@/components/chat/MediaTile";

class IOStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): unknown[] {
    return [];
  }
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", IOStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe("MediaTile lifecycle bugs", () => {
  it("clears failed state when proxiedUrl refreshes to a working signed URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: { get: () => null },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        blob: async () => new Blob(["img"], { type: "image/jpeg" }),
      });
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:fresh-1";
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};

    const { container, rerender } = render(
      <MediaTile
        mediaId="m-bug-1"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fa.jpg%3Fsig%3Dold&account_id=acc1"
        eager
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("failed");
    });

    rerender(
      <MediaTile
        mediaId="m-bug-1"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fa.jpg%3Fsig%3Dnew&account_id=acc1"
        eager
      />,
    );

    const img = await waitFor(() => {
      const el = container.querySelector("img");
      if (!el) throw new Error("expected img to recover after proxiedUrl refresh");
      return el as HTMLImageElement;
    });
    expect(img.getAttribute("src")).toBe("blob:fresh-1");
  });

  it("does not revoke an active blobUrl or refetch when eager flips true -> false", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(["img"], { type: "image/jpeg" }),
    }));
    const revokeMock = vi.fn();
    let seq = 0;
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => `blob:live-${++seq}`;
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = revokeMock;

    const { container, rerender } = render(
      <MediaTile
        mediaId="m-bug-2"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fb.jpg&account_id=acc1"
        eager
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:live-1");
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Newer media message arrives -> pickEagerMediaIds no longer includes m-bug-2.
    rerender(
      <MediaTile
        mediaId="m-bug-2"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fb.jpg&account_id=acc1"
        eager={false}
      />,
    );

    expect(revokeMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:live-1");
  });

  it("keeps the loaded image visible while a rotated URL for the same mediaId is pending", async () => {
    let resolveSecond!: (v: unknown) => void;
    const secondPromise = new Promise((res) => {
      resolveSecond = res;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        blob: async () => new Blob(["v1"], { type: "image/jpeg" }),
      })
      .mockReturnValueOnce(secondPromise);
    let seq = 0;
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => `blob:rot-${++seq}`;
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};

    const { container, rerender } = render(
      <MediaTile
        mediaId="m-bug-3"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fc.jpg%3Fsig%3D1&account_id=acc1"
        eager
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:rot-1");
    });

    rerender(
      <MediaTile
        mediaId="m-bug-3"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fc.jpg%3Fsig%3D2&account_id=acc1"
        eager
      />,
    );

    // While the rotated fetch is still pending, keep the existing image (no blank skeleton flash).
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:rot-1");

    resolveSecond({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(["v2"], { type: "image/jpeg" }),
    });
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:rot-2");
    });
  });

  it("shows skeleton (not old blob) after load -> failed refresh -> new pending URL", async () => {
    let resolveThird!: (v: unknown) => void;
    const thirdPromise = new Promise((res) => {
      resolveThird = res;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        blob: async () => new Blob(["v1"], { type: "image/jpeg" }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        headers: { get: () => null },
      })
      .mockReturnValueOnce(thirdPromise);
    let seq = 0;
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => `blob:rec-${++seq}`;
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};

    const { container, rerender } = render(
      <MediaTile
        mediaId="m-bug-4"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fd.jpg%3Fsig%3D1&account_id=acc1"
        eager
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:rec-1");
    });

    // Refresh fails -> clears old blobUrl and shows failed state.
    rerender(
      <MediaTile
        mediaId="m-bug-4"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fd.jpg%3Fsig%3D2&account_id=acc1"
        eager
      />,
    );
    await waitFor(() => {
      expect(container.textContent).toContain("failed");
    });

    // Next URL is pending -> must show skeleton, never the old revoked blob:rec-1.
    rerender(
      <MediaTile
        mediaId="m-bug-4"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fd.jpg%3Fsig%3D3&account_id=acc1"
        eager
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("failed");

    resolveThird({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(["v3"], { type: "image/jpeg" }),
    });
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:rec-2");
    });
  });

  it("drops the old picture at once when the tile is reused for another mediaId", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, blob: async () => new Blob(["a"], { type: "image/jpeg" }) })
      .mockReturnValueOnce(new Promise(() => {}));
    const revokeMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:first";
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = revokeMock;

    const { container, rerender } = render(<MediaTile mediaId="m-a" proxiedUrl="/img?u=a" eager />);
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:first");
    });

    rerender(<MediaTile mediaId="m-b" proxiedUrl="/img?u=b" eager />);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector("img")).toBeNull();
    expect(revokeMock).toHaveBeenCalledWith("blob:first");
  });

  it("starts an idle lazy tile immediately when eager flips false -> true", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      blob: async () => new Blob(["lazy"], { type: "image/jpeg" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:eager-up-1";
    (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => {};

    const { container, rerender } = render(
      <MediaTile
        mediaId="m-bug-5"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fe.jpg&account_id=acc1"
        eager={false}
      />,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();

    rerender(
      <MediaTile
        mediaId="m-bug-5"
        proxiedUrl="/img?u=https%3A%2F%2Fcdn.test%2Fe.jpg&account_id=acc1"
        eager
      />,
    );

    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:eager-up-1");
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
