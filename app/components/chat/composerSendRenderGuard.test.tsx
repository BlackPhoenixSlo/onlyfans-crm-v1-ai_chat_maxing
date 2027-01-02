import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";

const counts = {
  emojiQuickRow: 0,
  emojiPickerButton: 0,
  gifPickerButton: 0,
  templatePicker: 0,
  linesPicker: 0,
  tagCreatorsPicker: 0,
};

vi.mock("./EmojiBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./EmojiBar")>();
  return {
    ...actual,
    EmojiQuickRow: (props: Parameters<typeof actual.EmojiQuickRow>[0]) => {
      counts.emojiQuickRow += 1;
      return <button type="button" onClick={() => props.onInsert("🔥")}>🔥</button>;
    },
    EmojiPickerButton: () => {
      counts.emojiPickerButton += 1;
      return <button type="button">😊</button>;
    },
  };
});

vi.mock("./GifPicker", () => ({
  GifPickerButton: () => {
    counts.gifPickerButton += 1;
    return <button type="button">GIF</button>;
  },
  GifPickerStrip: () => null,
}));

vi.mock("./TemplatePicker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./TemplatePicker")>();
  return {
    ...actual,
    TemplatePicker: () => {
      counts.templatePicker += 1;
      return <button type="button">Templates</button>;
    },
  };
});

vi.mock("./LinesPicker", () => ({
  LinesPicker: () => {
    counts.linesPicker += 1;
    return <button type="button">Lines</button>;
  },
}));

vi.mock("./TagCreatorsPicker", () => ({
  TagCreatorsPicker: () => {
    counts.tagCreatorsPicker += 1;
    return <button type="button">@</button>;
  },
  TaggedCreatorChips: () => null,
}));

vi.mock("@/hooks/useFanVaultHistory", () => ({
  useFanVaultHistory: () => ({ data: undefined, isSuccess: false }),
}));
vi.mock("@/hooks/useSavedReplies", () => ({ useSavedReplies: () => ({ data: undefined }) }));
vi.mock("@/hooks/useFanLines", () => ({ useFanLines: () => ({ consume: vi.fn() }) }));

import { Composer, type ComposerApi, type SendArgs } from "./Composer";

function resetCounts() {
  counts.emojiQuickRow = 0;
  counts.emojiPickerButton = 0;
  counts.gifPickerButton = 0;
  counts.templatePicker = 0;
  counts.linesPicker = 0;
  counts.tagCreatorsPicker = 0;
}

describe("Composer plain-text submit render guard (NSL)", () => {
  beforeEach(() => {
    window.localStorage.setItem("chatterly:lockedText-default-changed-seen", "1");
    resetCounts();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("re-renders 0 Composer toolbar/picker siblings on plain-text submit and blocks double-Enter", () => {
    const onSend = vi.fn<(args: SendArgs) => void>();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const apiRef = createRef<ComposerApi | null>();
    render(
      <QueryClientProvider client={qc}>
        <Composer accountId="100001" fanId={200001} onSend={onSend} composerApiRef={apiRef} />
      </QueryClientProvider>,
    );
    const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;

    resetCounts();
    act(() => {
      fireEvent.change(ta, { target: { value: "hello fast" } });
      fireEvent.keyDown(ta, { key: "Enter" });
      fireEvent.keyDown(ta, { key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith({ text: "hello fast" });
    expect(ta.value).toBe("");
    expect(counts).toEqual({
      emojiQuickRow: 0,
      emojiPickerButton: 0,
      gifPickerButton: 0,
      templatePicker: 0,
      linesPicker: 0,
      tagCreatorsPicker: 0,
    });
  });
});
