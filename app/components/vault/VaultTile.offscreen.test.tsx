import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

import VaultTile from "@/components/vault/VaultTile";
import { VaultAiCaptionOverlay } from "@/components/chat/VaultPicker";
import type { VaultMedia } from "@/lib/relay";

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
});

describe("VaultTile off-screen unloading and caption layer", () => {
  it("unmounts img when tile scrolls off-screen and remounts on re-entry", () => {
    vi.stubGlobal("IntersectionObserver", MockIO);
    const media: VaultMedia = {
      id: 12345,
      type: "photo",
      _thumb: "/admin/vault-ai/thumb?account_id=acc1&media_id=12345",
      files: { thumb: { url: "https://cdn2.onlyfans.com/t.jpg" } },
    };

    const { container } = render(<VaultTile media={media} accountId="acc1" />);
    expect(container.querySelector("img")).toBeNull();

    act(() => {
      ioCb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector("img")).not.toBeNull();

    act(() => {
      ioCb?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders VaultAiCaptionOverlay without per-tile backdrop-blur compositor layer", () => {
    const { container } = render(
      <VaultAiCaptionOverlay caption={{ text: "Test caption", tags: ["tag1"] }} />,
    );
    expect(container.innerHTML).not.toContain("backdrop-blur");
  });
});
