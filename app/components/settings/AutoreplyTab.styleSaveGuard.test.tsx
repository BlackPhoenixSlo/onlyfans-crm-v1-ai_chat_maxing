import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/relay", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/relay")>();
  return {
    ...mod,
    relay: { ...mod.relay, get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  };
});

import AutoreplyTab from "@/components/settings/AutoreplyTab";
import { relay } from "@/lib/relay";

const relayGet = relay.get as unknown as Mock;
const relayPut = relay.put as unknown as Mock;
const ACCT = "123456789";

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("StyleSection load gate (B40)", () => {
  it("disables Save and refuses to PUT when style-config failed to load", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/style-config")) {
        throw new Error("relay 500");
      }
      return { account_id: ACCT, config: { enabled: false }, defaults: {} };
    });
    relayPut.mockResolvedValue({ ok: true });

    const user = userEvent.setup();
    render(<AutoreplyTab accountId={ACCT} />, { wrapper });

    await waitFor(() =>
      expect(screen.getByText(/Human texting style/i)).toBeTruthy(),
    );

    const saveBtn = screen.getByRole("button", { name: /^Save$/i });
    expect(saveBtn).toBeDisabled();
    await user.click(saveBtn);
    expect(relayPut).not.toHaveBeenCalled();
    expect(screen.getByText(/never loaded/i)).toBeTruthy();
  });

  it("enables Save and persists loaded style config when style-config succeeds", async () => {
    relayGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/admin/style-config")) {
        return {
          account_id: ACCT,
          config: { strip_emojis: true, autoreply: true },
          defaults: { painful_texting: true },
        };
      }
      return { account_id: ACCT, config: { enabled: false }, defaults: {} };
    });
    relayPut.mockResolvedValue({ ok: true });

    const user = userEvent.setup();
    render(<AutoreplyTab accountId={ACCT} />, { wrapper });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Save$/i })).not.toBeDisabled(),
    );

    await user.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(relayPut).toHaveBeenCalled());
    const [path, body] = relayPut.mock.calls[0] as [string, { config: Record<string, unknown> }];
    expect(path).toContain("/admin/style-config");
    expect(body.config.strip_emojis).toBe(true);
    expect(body.config.autoreply).toBe(true);
  });
});
