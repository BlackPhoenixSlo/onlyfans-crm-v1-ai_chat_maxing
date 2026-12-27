import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";

const { relayGet, relayPost } = vi.hoisted(() => ({
  relayGet: vi.fn(),
  relayPost: vi.fn(),
}));

vi.mock("@/lib/relay", () => ({
  relay: {
    get: relayGet,
    post: relayPost,
    delete: vi.fn(async () => ({})),
  },
}));

import { QueryClient } from "@tanstack/react-query";

import { renderWithProviders } from "@/test-utils";
import * as LinesPickerMod from "./LinesPicker";
import { LinesPicker, linesPickerOverlay, pendingGenCountForTest } from "./LinesPicker";

beforeEach(() => {
  relayGet.mockReset();
  relayPost.mockReset();
  linesPickerOverlay.resetForTest();
  (LinesPickerMod as { resetLinesPickerPendingForTest?: () => void })
    .resetLinesPickerPendingForTest?.();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("LinesPicker poll cap & per-fan generating state", () => {
  it("stops polling and re-enables Generate at the 120s cap even when refetches re-render", async () => {
    vi.useFakeTimers();
    relayGet.mockResolvedValue({
      questions: [{ slot: "q1", text: "Static question" }],
      teases: [],
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-cap" fanId={10} onPick={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const genBtn = screen.getByRole("button", { name: /Generate new batch/i });
    await act(async () => {
      fireEvent.click(genBtn);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    // Advance past the 120s cap in 4s poll ticks so each refetch triggers a re-render.
    for (let i = 0; i < 31; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
    }

    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();

    const callsAtCap = relayGet.mock.calls.length;
    expect(callsAtCap).toBeGreaterThanOrEqual(20);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(relayGet.mock.calls.length).toBe(callsAtCap);
  });

  it("keys generating state by accountId/fanId across fan switches and remounts", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (String(path).includes("/101/lines")) {
        return { questions: [{ slot: "q1", text: "Fan A line" }], teases: [] };
      }
      return { questions: [], teases: [] };
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();

    // Start generating on fan A (acc-1 / 101).
    const view = renderWithProviders(
      <LinesPicker accountId="acc-1" fanId={101} onPick={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    const genA = await screen.findByRole("button", { name: /Generate new batch/i });
    fireEvent.click(genA);
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    // Switch to fan B (acc-1 / 202, no lines) on the same mounted instance -> must NOT be disabled.
    view.rerender(<LinesPicker accountId="acc-1" fanId={202} onPick={vi.fn()} />);
    const genB = await screen.findByRole("button", { name: /Generate new batch/i });
    expect(genB).toBeEnabled();

    // Same fanId under a different account (acc-2 / 101) -> must NOT be disabled.
    view.rerender(<LinesPicker accountId="acc-2" fanId={101} onPick={vi.fn()} />);
    const genOtherAcc = await screen.findByRole("button", { name: /Generate new batch/i });
    expect(genOtherAcc).toBeEnabled();

    // Unmount and remount back on fan A (as /inbox and /chat do when switching chats)
    // -> fan A's running batch must still disable the button so a second job isn't queued.
    view.unmount();
    renderWithProviders(<LinesPicker accountId="acc-1" fanId={101} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    const genAReturn = await screen.findByRole("button", { name: /Generating new batch/i });
    expect(genAReturn).toBeDisabled();
    fireEvent.click(genAReturn);
    expect(relayPost).toHaveBeenCalledTimes(1);
  });

  it("re-enables Generate when POST /lines/generate fails", async () => {
    relayGet.mockResolvedValue({
      questions: [{ slot: "q1", text: "Existing" }],
      teases: [],
    });
    relayPost.mockRejectedValueOnce(new Error("relay 500"));

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-err" fanId={30} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));

    const genBtn = await screen.findByRole("button", { name: /Generate new batch/i });
    fireEvent.click(genBtn);

    const retryBtn = await screen.findByRole("button", { name: /Generate new batch/i });
    expect(retryBtn).toBeEnabled();
    expect(relayPost).toHaveBeenCalledTimes(1);
  });

  it("re-enables Generate once a new batch lands from polling", async () => {
    vi.useFakeTimers();
    let call = 0;
    relayGet.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return { questions: [{ slot: "q1", text: "Old line" }], teases: [] };
      }
      return { questions: [{ slot: "q1", text: "Fresh line" }], teases: [] };
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-land" fanId={40} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Old line")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(relayGet).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Fresh line")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();
  });

  it("fetches one last time at the 120s deadline so a batch landing at 118s is shown", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    relayGet.mockImplementation(async () => {
      if (Date.now() - start >= 118_000) {
        return { questions: [{ slot: "q1", text: "Late batch at 118s" }], teases: [] };
      }
      return { questions: [{ slot: "q1", text: "Old line" }], teases: [] };
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-118" fanId={50} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Old line")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });

    // Advance 30 ticks (120s): batch lands at 118s, after the 116s tick and before the 120s tick.
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(screen.getByText("Late batch at 118s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();

    const callsAtCap = relayGet.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(relayGet.mock.calls.length).toBe(callsAtCap);
  });

  it("refetches once and clears after a wall-clock jump (tab sleep / remount past deadline)", async () => {
    vi.useFakeTimers();
    let landed = false;
    relayGet.mockImplementation(async () => {
      if (landed) {
        return { questions: [{ slot: "q1", text: "Slept batch" }], teases: [] };
      }
      return { questions: [{ slot: "q1", text: "Before sleep" }], teases: [] };
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    const view = renderWithProviders(<LinesPicker accountId="acc-sleep" fanId={60} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    // Case A: wall-clock jumps +180s while mounted (tab sleep), then next tick fires.
    landed = true;
    vi.setSystemTime(Date.now() + 180_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("Slept batch")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();

    // Case B: start another generation, unmount, jump wall-clock past deadline, remount.
    landed = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    view.unmount();

    const callsBeforeRemount = relayGet.mock.calls.length;
    landed = true;
    vi.setSystemTime(Date.now() + 180_000);
    renderWithProviders(<LinesPicker accountId="acc-sleep" fanId={60} onPick={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    // Immediate tick on remount must have triggered one final refetch and stopped polling.
    expect(relayGet.mock.calls.length).toBe(callsBeforeRemount + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(relayGet.mock.calls.length).toBe(callsBeforeRemount + 1);
  });

  it("keeps Generate disabled at the deadline until the final GET settles (no second paid POST)", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let releaseFinal!: (v: unknown) => void;
    relayGet.mockImplementation(() => {
      if (Date.now() - start >= 120_000) {
        return new Promise((r) => { releaseFinal = r; });
      }
      return Promise.resolve({ questions: [{ slot: "q1", text: "Old line" }], teases: [] });
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-final" fanId={70} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
    }
    const btn = screen.getByRole("button", { name: /Generating new batch/i });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(relayPost).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseFinal({ questions: [{ slot: "q1", text: "Old line" }], teases: [] });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();
  });

  it("two synchronous Generate clicks before a re-render send one POST", async () => {
    relayGet.mockResolvedValue({ questions: [{ slot: "q1", text: "Existing" }], teases: [] });
    relayPost.mockImplementation(() => new Promise(() => {}));

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-dbl" fanId={80} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await screen.findByText("Existing");
    const genBtn = screen.getByRole("button", { name: /Generate new batch/i });
    act(() => {
      genBtn.click();
      genBtn.click();
    });
    expect(relayPost).toHaveBeenCalledTimes(1);
  });

  it("does not allow Generate while no lines snapshot exists (first GET failed)", async () => {
    relayGet
      .mockRejectedValueOnce(new Error("relay 502"))
      .mockResolvedValue({ questions: [{ slot: "q1", text: "Old line" }], teases: [] });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-early" fanId={90} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    const genBtn = await screen.findByRole("button", { name: /Generate new batch/i });
    fireEvent.click(genBtn);
    expect(relayPost).not.toHaveBeenCalled();
    expect(genBtn).toBeDisabled();
  });

  it("prunes expired entries for fans that were left", async () => {
    vi.useFakeTimers();
    relayGet.mockResolvedValue({ questions: [{ slot: "q1", text: "Line" }], teases: [] });
    relayPost.mockResolvedValue({});
    await linesPickerOverlay.preload();

    for (const fanId of [1, 2, 3]) {
      const v = renderWithProviders(<LinesPicker accountId="acc-prune" fanId={fanId} onPick={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Lines" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
        await Promise.resolve();
      });
      v.unmount();
      vi.setSystemTime(Date.now() + 121_000);
    }
    expect(pendingGenCountForTest()).toBe(1);
  });

  it("a late rejection of an old generate does not clear a newer generation", async () => {
    vi.useFakeTimers();
    relayGet.mockResolvedValue({ questions: [{ slot: "q1", text: "Same" }], teases: [] });
    let rejectFirst!: (e: unknown) => void;
    relayPost
      .mockImplementationOnce(() => new Promise((_r, rej) => { rejectFirst = rej; }))
      .mockImplementation(() => new Promise(() => {}));

    await linesPickerOverlay.preload();
    renderWithProviders(<LinesPicker accountId="acc-late" fanId={95} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    for (let i = 0; i < 31; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    expect(relayPost).toHaveBeenCalledTimes(2);
    await act(async () => {
      rejectFirst(new Error("late 500"));
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();
  });
  it("a pre-generation refetch that only drops a consumed line keeps Generate disabled (one POST)", async () => {
    vi.useFakeTimers();
    let releaseFirst!: (v: unknown) => void;
    let afterFirst = { questions: [{ slot: "q2", text: "B" }], teases: [] as { slot: string; text: string }[] };
    relayGet.mockImplementation(() => {
      if (!releaseFirst) return new Promise((r) => { releaseFirst = r; });
      return Promise.resolve(afterFirst);
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client.setQueryData(
      ["fan-lines", "acc-stale", 77],
      { questions: [{ slot: "q1", text: "A" }, { slot: "q2", text: "B" }], teases: [] },
      { updatedAt: Date.now() - 120_000 },
    );
    renderWithProviders(<LinesPicker accountId="acc-stale" fanId={77} onPick={vi.fn()} />, client);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(relayGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    expect(relayPost).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseFirst({ questions: [{ slot: "q2", text: "B" }], teases: [] });
      await vi.advanceTimersByTimeAsync(1);
    });
    const btn = screen.getByRole("button", { name: /Generat/i });
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(relayPost).toHaveBeenCalledTimes(1);
    expect(btn).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    afterFirst = { questions: [{ slot: "q1", text: "Fresh" }], teases: [] };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(screen.getByRole("button", { name: /Generate new batch/i })).toBeEnabled();
  });

  it("a stalled final GET at the deadline stops blocking Generate after a bounded wait, across remounts", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    relayGet.mockImplementation(() => {
      if (Date.now() - start >= 120_000) return new Promise(() => {});
      return Promise.resolve({ questions: [{ slot: "q1", text: "Old line" }], teases: [] });
    });
    relayPost.mockResolvedValue({});

    await linesPickerOverlay.preload();
    const view = renderWithProviders(<LinesPicker accountId="acc-stall" fanId={71} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
    }
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    view.unmount();
    renderWithProviders(<LinesPicker accountId="acc-stall" fanId={71} onPick={vi.fn()} />, view.queryClient);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("button", { name: /Generating new batch/i })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pendingGenCountForTest()).toBe(0);
    const btn = screen.getByRole("button", { name: /Generate new batch/i });
    expect(btn).toBeEnabled();
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(relayPost).toHaveBeenCalledTimes(2);
  });

  it("prunes a left fan's finalizing entry past the hard ceiling even if its timer never fired", async () => {
    vi.useFakeTimers();
    let stall = false;
    relayGet.mockImplementation(() =>
      stall ? new Promise(() => {}) : Promise.resolve({ questions: [{ slot: "q1", text: "Line" }], teases: [] }),
    );
    relayPost.mockResolvedValue({});
    await linesPickerOverlay.preload();

    const a = renderWithProviders(<LinesPicker accountId="acc-pf" fanId={1} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    a.unmount();
    stall = true;
    vi.setSystemTime(Date.now() + 121_000);
    const a2 = renderWithProviders(<LinesPicker accountId="acc-pf" fanId={1} onPick={vi.fn()} />);
    a2.unmount();
    expect(pendingGenCountForTest()).toBe(1);

    stall = false;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    renderWithProviders(<LinesPicker accountId="acc-pf" fanId={2} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Lines" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Generate new batch/i }));
      await Promise.resolve();
    });
    expect(pendingGenCountForTest()).toBe(1);
  });
});
