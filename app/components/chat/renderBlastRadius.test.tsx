import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let buttonRenders = 0;

vi.mock("@/components/ui/primitives", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/primitives")>();
  return {
    ...actual,
    Button: (props: React.ComponentProps<typeof actual.Button>) => {
      buttonRenders += 1;
      return <actual.Button {...props} />;
    },
  };
});

vi.mock("@/lib/relay", () => ({
  relay: {
    get: vi.fn().mockResolvedValue({ list: [], items: [] }),
    post: vi.fn().mockResolvedValue({}),
  },
  describeLoadError: () => "err",
}));
vi.mock("@/lib/mediaUrl", () => ({ proxyImage: () => null, proxyImageThumb: () => null, proxyScrubFrame: () => null }));
vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: undefined, isSuccess: false }),
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));
vi.mock("@/hooks/useFanLines", () => ({
  useFanLines: () => ({ data: [], consume: vi.fn() }),
}));
const useAiStatusSpy = vi.fn((..._args: unknown[]) => ({ data: null }));
const useScheduledSpy = vi.fn((..._args: unknown[]) => ({ data: [] }));
const useAiConfigSpy = vi.fn((..._args: unknown[]) => ({ data: null }));

vi.mock("@/hooks/useAiStatus", () => ({
  useAiStatus: (...args: unknown[]) => useAiStatusSpy(...args),
}));
vi.mock("@/hooks/useServerScheduledSends", () => ({
  useServerScheduledSends: (...args: unknown[]) => useScheduledSpy(...args),
  useCancelServerScheduled: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccountLabel: () => "acct_1" }));
vi.mock("@/hooks/useCatalog", () => ({
  useAccountAiConfig: (...args: unknown[]) => useAiConfigSpy(...args),
  useCatalog: () => ({ data: null }),
}));
vi.mock("./EmojiBar", () => ({
  EmojiQuickRow: () => null,
  EmojiPickerButton: () => null,
  insertAtCursor: (
    _el: HTMLTextAreaElement,
    cur: string,
    ins: string,
    set: (next: string) => void,
  ) => set(cur + ins),
}));

import { Composer } from "./Composer";
import { PinnedBar, PinnedPopover, PinnedSidePanel } from "./PinnedPanel";
import { FanDrawer } from "./FanDrawer";
import AiStatusStrip from "./AiStatusStrip";
import { ScheduledForChat } from "./ScheduledForChat";
import { ModelInfoButton } from "./ModelInfoButton";
import { TaggedCreatorChips } from "./TagCreatorsPicker";

const EMPTY_PINNED: never[] = [];
const EMPTY_TAGGED: never[] = [];
const NOOP = () => {};

describe("Render blast radius guards (NRB PR #3)", () => {
  beforeEach(() => {
    buttonRenders = 0;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("composer keystrokes after the first char render 0 Send Button updates, and opening GIF picker renders 0 Send Button updates", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSend = vi.fn();
    render(
      <QueryClientProvider client={qc}>
        <Composer accountId="100001" fanId={200500} onSend={onSend} />
      </QueryClientProvider>,
    );

    const ta = screen.getByPlaceholderText("Type a message…");
    // First character flips canSend false -> true (1 Button render expected).
    fireEvent.change(ta, { target: { value: "h" } });
    buttonRenders = 0;

    // Subsequent characters keep canSend === true -> 0 Button renders.
    for (const next of ["he", "hel", "hell", "hello", "hello ", "hello w"]) {
      fireEvent.change(ta, { target: { value: next } });
    }
    expect(buttonRenders).toBe(0);

    // Opening GIF picker re-renders Composer to mount GifPickerStrip,
    // but ComposerTextInput + Send Button must bail out (0 Button renders).
    const gifBtn = screen.getByRole("button", { name: "GIF picker" });
    fireEvent.click(gifBtn);
    expect(buttonRenders).toBe(0);
  });

  it("ChatSurface chrome components are memoized and render 0 times when parent state changes with stable props", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const REACT_MEMO = Symbol.for("react.memo");
    for (const Comp of [PinnedBar, PinnedPopover, PinnedSidePanel, FanDrawer, AiStatusStrip, ScheduledForChat, ModelInfoButton, TaggedCreatorChips]) {
      expect((Comp as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO);
    }

    function Harness() {
      const [tick, setTick] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setTick((t) => t + 1)}>
            bump {tick}
          </button>
          <PinnedBar pinned={EMPTY_PINNED} open={false} onToggle={NOOP} />
          <PinnedPopover pinned={EMPTY_PINNED} ownerUserId={100001} open={false} onClose={NOOP} onJumpTo={NOOP} />
          <PinnedSidePanel pinned={EMPTY_PINNED} ownerUserId={100001} onJumpTo={NOOP} />
          <AiStatusStrip accountId="100001" fanId={200500} />
          <ScheduledForChat accountId="100001" fanId={200500} />
          <ModelInfoButton accountId="100001" />
          <TaggedCreatorChips selected={EMPTY_TAGGED} onChange={NOOP} />
        </div>
      );
    }

    render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );

    useAiStatusSpy.mockClear();
    useScheduledSpy.mockClear();
    useAiConfigSpy.mockClear();

    fireEvent.click(screen.getByText("bump 0"));
    expect(screen.getByText("bump 1")).toBeTruthy();

    expect(useAiStatusSpy).toHaveBeenCalledTimes(0);
    expect(useScheduledSpy).toHaveBeenCalledTimes(0);
    expect(useAiConfigSpy).toHaveBeenCalledTimes(0);
  });
});
