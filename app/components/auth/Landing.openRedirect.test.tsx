import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const replaceMock = vi.fn();
let nextParam: string | null = null;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock }),
  useSearchParams: () => ({
    get: (k: string) => (k === "next" ? nextParam : null),
  }),
}));

const loginMock = vi.fn();
const registerMock = vi.fn();
const chatterLoginMock = vi.fn();

vi.mock("@/contexts/UserContext", () => ({
  useUser: () => ({ login: loginMock, register: registerMock }),
}));

vi.mock("@/contexts/ChatterContext", () => ({
  useChatter: () => ({ login: chatterLoginMock }),
}));

import Landing from "@/components/auth/Landing";

async function submitLogin() {
  const user = userEvent.setup();
  render(<Landing />);
  await user.type(screen.getByLabelText(/Username/i), "alice");
  await user.type(screen.getByLabelText(/Password/i), "secret123");
  const submitButtons = screen.getAllByRole("button", { name: /^Sign in$/i });
  await user.click(submitButtons[submitButtons.length - 1]);
  await waitFor(() => expect(replaceMock).toHaveBeenCalled());
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  nextParam = null;
});

describe("Landing ?next= redirect validation (B41)", () => {
  it.each([
    "https://evil.example/phish",
    "//evil.example/phish",
    "/\\evil.example",
    "javascript:alert(1)",
    "/\t/evil.example",
    "/x/..//evil.example",
  ])("rejects unsafe ?next=%s and redirects to /inbox", async (badNext) => {
    nextParam = badNext;
    loginMock.mockResolvedValueOnce(undefined);
    await submitLogin();
    expect(replaceMock).toHaveBeenCalledWith("/inbox");
  });

  it("preserves safe same-origin relative paths", async () => {
    nextParam = "/chat/123/456?tab=vault";
    loginMock.mockResolvedValueOnce(undefined);
    await submitLogin();
    expect(replaceMock).toHaveBeenCalledWith("/chat/123/456?tab=vault");
  });
});
