import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

import VaultPreviewMedia from "@/components/vault/VaultPreviewMedia";
import { useAutoPauseVideo } from "@/hooks/useAutoPauseVideo";
import type { VaultMedia } from "@/lib/relay";

let ioCb: IntersectionObserverCallback | null = null;
let ioDisconnected = false;

class MockIO {
  constructor(cb: IntersectionObserverCallback) {
    ioCb = cb;
    ioDisconnected = false;
  }
  observe() {}
  unobserve() {}
  disconnect() {
    ioDisconnected = true;
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function Harness({ occluded = false, onPause }: { occluded?: boolean; onPause: () => void }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useAutoPauseVideo(ref, { occluded });
  return (
    <video
      ref={(node) => {
        if (node) node.pause = onPause;
        ref.current = node;
      }}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  ioCb = null;
  ioDisconnected = false;
  Object.defineProperty(document, "visibilityState", {
    value: "visible",
    configurable: true,
  });
  Object.defineProperty(document, "pictureInPictureElement", {
    value: null,
    configurable: true,
  });
});

describe("useAutoPauseVideo", () => {
  it("follows the newest entry of a batched observer callback", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const pause = vi.fn();
    render(<Harness onPause={pause} />);
    const batch = (...seen: boolean[]) => ioCb?.(
      seen.map((isIntersecting) => ({ isIntersecting }) as IntersectionObserverEntry), {} as IntersectionObserver,
    );
    batch(false, true);
    expect(pause).not.toHaveBeenCalled();
    batch(true, false);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("pauses when scrolled off-screen, occluded, or tab hidden", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const pause = vi.fn();
    const { rerender } = render(<Harness occluded={false} onPause={pause} />);
    expect(pause).not.toHaveBeenCalled();

    act(() => {
      ioCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(pause).toHaveBeenCalledTimes(1);

    rerender(<Harness occluded onPause={pause} />);
    expect(pause).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(pause).toHaveBeenCalledTimes(3);
  });

  it("exempts active Picture-in-Picture from off-screen, occluded, and tab-hidden pauses", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const pause = vi.fn();
    const { container, rerender } = render(<Harness occluded={false} onPause={pause} />);
    const video = container.querySelector("video")!;

    Object.defineProperty(document, "pictureInPictureElement", {
      value: video,
      configurable: true,
    });

    act(() => {
      ioCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    rerender(<Harness occluded onPause={pause} />);
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(pause).not.toHaveBeenCalled();
  });

  it("removes visibility listener and disconnects IntersectionObserver on unmount", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const pause = vi.fn();
    const { unmount } = render(<Harness occluded={false} onPause={pause} />);
    unmount();

    expect(ioDisconnected).toBe(true);
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(pause).not.toHaveBeenCalled();
  });

  it("wires VaultPreviewMedia occluded prop to pause its inline <video> and VaultManagePanel passes occluded={!!playMedia}", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const videoMedia: VaultMedia = {
      id: 901,
      type: "video",
      videoSources: { "720": "https://cdn2.onlyfans.com/v.mp4" },
      files: { full: { url: "https://cdn2.onlyfans.com/v.mp4" } },
    };
    const { container, rerender } = render(
      <VaultPreviewMedia media={videoMedia} accountId="acc1" onExpand={() => {}} occluded={false} />,
    );
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    const pause = vi.fn();
    video.pause = pause;

    rerender(
      <VaultPreviewMedia media={videoMedia} accountId="acc1" onExpand={() => {}} occluded={true} />,
    );
    expect(pause).toHaveBeenCalledTimes(1);

    const panelSrc = readFileSync(
      resolve(process.cwd(), "components/vault/VaultManagePanel.tsx"),
      "utf8",
    );
    expect(panelSrc).toMatch(/<VaultPreviewMedia[\s\S]*occluded=\{\!\!playMedia\}/);
  });
});
