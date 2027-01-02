import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = vi.fn();
const postMock = vi.fn().mockResolvedValue({ do_not_mass: true });
const deleteMock = vi.fn().mockResolvedValue({ do_not_mass: false });

vi.mock("@/lib/relay", () => ({
  relay: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
    delete: (...args: unknown[]) => deleteMock(...args),
  },
}));

import { useMassExclude } from "./useMassExclude";

function Probe({ accountId, fanId }: { accountId: string; fanId: number }) {
  const ppv = useMassExclude(accountId, fanId, "ppv");
  const dm = useMassExclude(accountId, fanId, "dm");
  return (
    <div>
      <span data-testid="ppv">{ppv.isOn ? "on" : "off"}</span>
      <span data-testid="dm">{dm.isOn ? "on" : "off"}</span>
      <button type="button" onClick={() => dm.toggle.mutate(true)}>
        toggle-dm
      </button>
      <button type="button" onClick={() => ppv.toggle.mutate(true)}>
        toggle-ppv
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockClear();
  deleteMock.mockClear();
});

describe("useMassExclude combined query", () => {
  it("fires 1 kind=both GET when both ppv and dm hooks mount and toggles one kind without clobbering the other", async () => {
    getMock.mockResolvedValue({ ppv: true, dm: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="100001" fanId={5001} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("ppv").textContent).toBe("on");
      expect(screen.getByTestId("dm").textContent).toBe("off");
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith(
      "/admin/do-not-mass?account_id=100001&fan_id=5001&kind=both",
      { accountId: "100001" },
    );

    getMock.mockResolvedValue({ ppv: true, dm: true });
    fireEvent.click(screen.getByText("toggle-dm"));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        "/admin/do-not-mass?account_id=100001&fan_id=5001&kind=dm",
        undefined,
        { accountId: "100001" },
      );
      expect(screen.getByTestId("ppv").textContent).toBe("on");
      expect(screen.getByTestId("dm").textContent).toBe("on");
    });
  });

  it("rolls back only its own kind when the other one was toggled meanwhile", async () => {
    getMock.mockResolvedValueOnce({ ppv: false, dm: false }).mockReturnValue(new Promise(() => {}));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <Probe accountId="100001" fanId={5001} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(qc.isFetching()).toBe(0));

    let failDm!: (e: Error) => void;
    postMock.mockReturnValueOnce(new Promise((_, reject) => { failDm = reject; }));
    fireEvent.click(screen.getByText("toggle-dm"));
    await waitFor(() => expect(screen.getByTestId("dm").textContent).toBe("on"));
    fireEvent.click(screen.getByText("toggle-ppv"));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    failDm(new Error("down"));

    await waitFor(() => expect(screen.getByTestId("dm").textContent).toBe("off"));
    expect(screen.getByTestId("ppv").textContent).toBe("on");
  });
});
