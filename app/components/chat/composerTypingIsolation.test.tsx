import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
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
      return (
        <button type="button" data-testid="mock-emoji" onClick={() => props.onInsert("🔥")}>
          🔥
        </button>
      );
    },
    EmojiPickerButton: () => {
      counts.emojiPickerButton += 1;
      return <button type="button" data-testid="mock-emoji-btn">😊</button>;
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

vi.mock("@/hooks/useSavedReplies", () => ({
  useSavedReplies: () => ({ data: undefined }),
}));

vi.mock("@/hooks/useFanLines", () => ({
  useFanLines: () => ({ consume: vi.fn() }),
}));

import { Composer, type ComposerApi, type SendArgs } from "./Composer";

function resetCounts() {
  counts.emojiQuickRow = 0;
  counts.emojiPickerButton = 0;
  counts.gifPickerButton = 0;
  counts.templatePicker = 0;
  counts.linesPicker = 0;
  counts.tagCreatorsPicker = 0;
}

function mountComposer(onSend: (args: SendArgs) => void | Promise<void> = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiRef = createRef<ComposerApi | null>();
  const view = render(
    <QueryClientProvider client={qc}>
      <Composer accountId="100001" fanId={200001} onSend={onSend} composerApiRef={apiRef} />
    </QueryClientProvider>,
  );
  return { ...view, apiRef, onSend };
}

describe("Composer typing isolation (NKP)", () => {
  beforeEach(() => {
    window.localStorage.setItem("chatterly:lockedText-default-changed-seen", "1");
    resetCounts();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("re-renders 0 toolbar/picker siblings and makes 0 storage calls across 20 textarea keystrokes", () => {
    const onSend = vi.fn();
    mountComposer(onSend);
    const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;

    resetCounts();
    const getSpy = vi.spyOn(Storage.prototype, "getItem");
    const setSpy = vi.spyOn(Storage.prototype, "setItem");

    let val = "";
    for (let i = 0; i < 20; i++) {
      val += String.fromCharCode(97 + (i % 26));
      fireEvent.change(ta, { target: { value: val } });
    }

    expect(ta.value).toBe(val);
    expect(counts).toEqual({
      emojiQuickRow: 0,
      emojiPickerButton: 0,
      gifPickerButton: 0,
      templatePicker: 0,
      linesPicker: 0,
      tagCreatorsPicker: 0,
    });
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith({ text: val });
    expect(ta.value).toBe("");
  });

  it("re-renders 0 toolbar/picker siblings on price input and schedule input keystrokes", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T12:00:00"));
    try {
      mountComposer();
      const priceInput = screen.getByLabelText("PPV price") as HTMLInputElement;

      resetCounts();
      for (const v of ["1", "12", "12.", "12.5", "12.50"]) {
        fireEvent.change(priceInput, { target: { value: v } });
      }
      expect(priceInput.value).toBe("12.50");
      expect(counts).toEqual({
        emojiQuickRow: 0,
        emojiPickerButton: 0,
        gifPickerButton: 0,
        templatePicker: 0,
        linesPicker: 0,
        tagCreatorsPicker: 0,
      });

      fireEvent.click(screen.getByTitle("Schedule send for later"));
      const schedInput = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      expect(schedInput).toBeTruthy();

      resetCounts();
      for (const v of ["2027-01-15T12:30", "2027-01-15T12:31", "2027-01-15T12:32"]) {
        fireEvent.change(schedInput, { target: { value: v } });
      }
      expect(schedInput.value).toBe("2027-01-15T12:32");
      expect(counts).toEqual({
        emojiQuickRow: 0,
        emojiPickerButton: 0,
        gifPickerButton: 0,
        templatePicker: 0,
        linesPicker: 0,
        tagCreatorsPicker: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports emoji insertion and imperative applyTemplate via composerApiRef", () => {
    const onSend = vi.fn();
    const { apiRef } = mountComposer(onSend);
    const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;

    fireEvent.change(ta, { target: { value: "hi " } });
    fireEvent.click(screen.getByTestId("mock-emoji"));
    expect(ta.value).toContain("🔥");

    act(() => {
      apiRef.current?.applyTemplate({
        source: "local",
        text: "template body",
        displayText: "template body",
        mediaCount: 0,
        price: 15,
        lockedText: true,
        isWelcome: false,
        media: [],
        previews: [],
        taggedUsers: [],
      });
    });
    expect(ta.value).toBe("template body");
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({ text: "template body", price: 15, lockedText: true }),
    );
  });

  it("preserves schedule value across close/reopen, clears it after successful send, and keeps edits after failed send", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-10T12:00:00"));
    try {
      const onSend = vi.fn().mockResolvedValueOnce(undefined);
      mountComposer(onSend);
      const clockBtn = screen.getByTitle("Schedule send for later");
      const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;

      // Path 1: set schedule, close clock, reopen clock -> keeps value and sends scheduled
      fireEvent.click(clockBtn);
      const sched1 = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      fireEvent.change(sched1, { target: { value: "2027-01-15T12:30" } });
      fireEvent.click(clockBtn); // close
      fireEvent.click(clockBtn); // reopen
      const sched2 = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      expect(sched2.value).toBe("2027-01-15T12:30");

      fireEvent.change(ta, { target: { value: "scheduled hello" } });
      expect(screen.getByRole("button", { name: "Schedule" })).toBeTruthy();
      await act(async () => {
        fireEvent.keyDown(ta, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "scheduled hello",
          scheduledAt: new Date("2027-01-15T12:30").toISOString(),
        }),
      );

      // Guard: reopening the clock after a successful scheduled send must show an empty field
      fireEvent.click(clockBtn);
      const sched3 = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      expect(sched3.value).toBe("");

      // Path 2: failed schedule -> edit time -> close -> reopen -> keeps edited time, not old time
      onSend.mockRejectedValueOnce(new Error("400 refused"));
      fireEvent.change(sched3, { target: { value: "2027-01-15T12:30" } });
      fireEvent.change(ta, { target: { value: "will fail" } });
      await act(async () => {
        fireEvent.keyDown(ta, { key: "Enter" });
      });
      const schedAfterFail = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      expect(schedAfterFail.value).toBe("2027-01-15T12:30");
      fireEvent.change(schedAfterFail, { target: { value: "2027-01-16T14:00" } });
      fireEvent.click(clockBtn); // close
      fireEvent.click(clockBtn); // reopen
      const schedReopened = document.querySelector('input[type="datetime-local"]') as HTMLInputElement;
      expect(schedReopened.value).toBe("2027-01-16T14:00");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never sends now when the chosen schedule time lapses while typing", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-15T12:00:00"));
      const onSend = vi.fn();
      mountComposer(onSend);
      fireEvent.click(screen.getByTitle("Schedule send for later"));
      fireEvent.click(screen.getByRole("button", { name: "+5m" }));
      const ta = screen.getByPlaceholderText("Type a message…") as HTMLTextAreaElement;
      fireEvent.change(ta, { target: { value: "hello" } });
      expect(screen.getByRole("button", { name: "Schedule" })).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(5 * 60_000 + 100);
      });
      expect(screen.getByText("Pick a future time")).toBeTruthy();
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(onSend).toHaveBeenCalledTimes(0);
      expect(screen.getByText(/Scheduled time has passed/)).toBeTruthy();
      expect(ta.value).toBe("hello");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not put contain: layout on [data-composer-area] (avoids stacking context clipping popovers)", () => {
    mountComposer();
    const area = document.querySelector("[data-composer-area]") as HTMLElement;
    expect(area.style.contain).not.toContain("layout");
  });
});
