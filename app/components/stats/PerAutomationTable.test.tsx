import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import PerAutomationTable from "./PerAutomationTable";

const mockGet = vi.fn();
vi.mock("@/lib/relay", () => ({ relay: { get: (...a: unknown[]) => mockGet(...a) } }));

const row = (automation: string, cost_cents: number) => ({
  automation, messages_sent: 0, revenue_cents: 0, llm_calls: 1, tokens_in: 10, tokens_out: 5,
  cost_millicents: cost_cents * 100, cost_cents,
});

afterEach(cleanup);

describe("PerAutomationTable", () => {
  it("names the spend of the test fan on its own lines", async () => {
    const rows = [
      row("ai_chatter", 300), row("sandbox:ai_chatter", 20), row("sandbox:script_jev_turn", 10),
      row("sandbox:script_writer", 5), row("sandbox:script_jev_outbound", 4),
      row("sandbox:script_jev_photo", 3), row("sandbox:jev_ask", 2),
    ];
    mockGet.mockResolvedValue({
      rows,
      totals: { messages_sent: 0, revenue_cents: 0, llm_calls: 7, cost_millicents: 34400, cost_cents: 344 },
    });
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PerAutomationTable from={null} to={null} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Test fan: AI Chatter")).toBeTruthy();
    expect(screen.getByText("AI Chatter")).toBeTruthy();
    expect(screen.getByText("Test fan: Script Chatter: reading messages")).toBeTruthy();
    expect(container.textContent).not.toMatch(/sandbox|script_|jev/);
  });
});
