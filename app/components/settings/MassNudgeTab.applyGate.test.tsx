import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";

import { renderWithProviders } from "@/test-utils";
import type { AutomationRule } from "@/hooks/useAutomations";

const bulkMutate = vi.fn(async () => ({ count: 2, every_seconds: 3600 }));
let mockRulesState: { data: AutomationRule[] | undefined; isError: boolean } = {
  data: undefined,
  isError: false,
};

vi.mock("@/hooks/useAccounts", () => ({
  useActiveAccounts: () => [
    { id: "acct1", nickname: "Alice", color: "#fff" },
    { id: "acct2", nickname: "Bella", color: "#fff" },
  ],
}));
vi.mock("@/hooks/useAutomations", () => ({
  useAutomationRules: () => mockRulesState,
  useCreateRule: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useUpdateRule: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useRunRuleNow: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useMassNudge", () => ({
  useMassNudgeBulk: () => ({ isPending: false, mutateAsync: bulkMutate }),
  useMassNudgePreview: () => ({ isPending: false, data: null, mutateAsync: vi.fn() }),
}));
vi.mock("@/components/automations/EditRuleJsonModal", () => ({
  EditRuleJsonButton: () => null,
}));
vi.mock("@/components/chat/VaultPicker", () => ({
  VaultPicker: () => null,
}));

import MassNudgeTab from "@/components/settings/MassNudgeTab";

afterEach(() => {
  cleanup();
  bulkMutate.mockClear();
  mockRulesState = { data: undefined, isError: false };
});

describe("MassNudgeTab roll-out gate (B36)", () => {
  it("disables Apply to models while rules have not loaded (or failed)", () => {
    mockRulesState = { data: undefined, isError: true };
    renderWithProviders(<MassNudgeTab />);

    const applyBtn = screen.getByRole("button", { name: /Apply to 2 models/i });
    expect(applyBtn).toBeDisabled();
    fireEvent.click(applyBtn);
    expect(bulkMutate).not.toHaveBeenCalled();
  });

  it("disables Apply to models when the form has unsaved edits (dirty)", () => {
    mockRulesState = {
      data: [{
        id: 10,
        account_id: "acct1",
        kind: "mass_nudge",
        name: "Mass Nudge",
        is_enabled: true,
        every_seconds: 3600,
        payload: { with_image: true, exclude_replied_hours: 12, exclude_inbound_hours: 12 },
      } as unknown as AutomationRule],
      isError: false,
        };
    renderWithProviders(<MassNudgeTab />);

    // Clean state: enabled
    const applyBtn = screen.getByRole("button", { name: /Apply to 2 models/i });
    expect(applyBtn).not.toBeDisabled();

    // Toggle "Attach per-slot image" checkbox → form is now dirty
    const imgCheckbox = screen.getByLabelText(/Attach per-slot image/i);
    fireEvent.click(imgCheckbox);

    expect(applyBtn).toBeDisabled();
    fireEvent.click(applyBtn);
    expect(bulkMutate).not.toHaveBeenCalled();
  });

  it("allows Apply to models when rules are loaded and form is clean", async () => {
    mockRulesState = {
      data: [{
        id: 10,
        account_id: "acct1",
        kind: "mass_nudge",
        name: "Mass Nudge",
        is_enabled: true,
        every_seconds: 3600,
        payload: { with_image: true, exclude_replied_hours: 12, exclude_inbound_hours: 12 },
      } as unknown as AutomationRule],
      isError: false,
        };
    renderWithProviders(<MassNudgeTab />);

    const applyBtn = screen.getByRole("button", { name: /Apply to 2 models/i });
    expect(applyBtn).not.toBeDisabled();
    fireEvent.click(applyBtn);
    await screen.findByText(/Mass Nudge set on 2 models/i);
    expect(bulkMutate).toHaveBeenCalledTimes(1);
  });
});
