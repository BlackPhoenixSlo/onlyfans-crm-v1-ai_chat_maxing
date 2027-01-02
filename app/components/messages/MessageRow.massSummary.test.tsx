import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import type { PaidMessageRow } from "@/hooks/usePaidMessages";

vi.mock("@/components/messages/FanAvatar", () => ({
  default: () => <div data-testid="avatar" />,
}));

import MessageRow from "@/components/messages/MessageRow";

afterEach(() => cleanup());

const BASE_ROW: PaidMessageRow = {
  account_id: "acct1",
  message_id: 1001,
  fan_id: 0,
  sent_at: "2026-08-01T12:00:00Z",
  price_cents: 1500,
  is_paid: false,
  purchased_at: null,
  body: "<p>hot video blast</p>",
  media_count: 2,
  sent_by_employee_id: null,
  employee_name: null,
  fan: { username: null, display_name: null, avatar_url: null },
};

describe("MessageRow collapsed mass broadcast handling (B45)", () => {
  it("renders MassSummaryRow instead of @0 UNPAID link to /chat/<account>/0 for is_mass_summary rows", () => {
    const { container } = render(
      <MessageRow
        row={{
          ...BASE_ROW,
          is_mass_summary: true,
          recipient_count: 42,
          viewed_count: 15,
          automation_kind: "send_mass_message",
        }}
      />,
    );

    expect(screen.queryByText(/@0/)).toBeNull();
    expect(screen.queryByText(/UNPAID/i)).toBeNull();
    expect(container.querySelector('a[href="/chat/acct1/0"]')).toBeNull();
    expect(screen.getByText("MASS")).toBeTruthy();
    expect(screen.getByText(/42 sent/i)).toBeTruthy();
  });

  it("still renders normal 1:1 PPV row with @username and chat link", () => {
    const { container } = render(
      <MessageRow
        row={{
          ...BASE_ROW,
          fan_id: 555,
          is_mass_summary: false,
          fan: { username: "john", display_name: "John", avatar_url: null },
        }}
      />,
    );

    expect(screen.getByText("@john")).toBeTruthy();
    expect(screen.getByText(/UNPAID/i)).toBeTruthy();
    expect(container.querySelector('a[href="/chat/acct1/555"]')).not.toBeNull();
  });
});
