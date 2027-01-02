import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const { userState, chatterState } = vi.hoisted(() => ({
  userState: { user: null as { user_id: string; username: string } | null, loading: false },
  chatterState: { chatter: null as { chatter_id: string } | null, loading: true },
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/inbox" }));
vi.mock("@/contexts/UserContext", () => ({ useUser: () => userState }));
vi.mock("@/contexts/ChatterContext", () => ({ useChatter: () => chatterState }));
vi.mock("@/components/auth/Landing", () => ({ default: () => <div>Landing</div> }));

import AuthGate from "@/components/auth/AuthGate";

describe("AuthGate boot guard", () => {
  beforeEach(() => {
    userState.user = null;
    userState.loading = false;
    chatterState.chatter = null;
    chatterState.loading = true;
  });
  afterEach(cleanup);

  it("opens immediately when user is resolved even if /chatter/me is still loading", () => {
    userState.user = { user_id: "u1", username: "owner" };
    userState.loading = false;
    chatterState.loading = true;

    render(
      <AuthGate>
        <div>AppShell</div>
      </AuthGate>,
    );
    expect(screen.getByText("AppShell")).toBeInTheDocument();
  });

  it("still waits when user is null and /chatter/me is still loading", () => {
    userState.user = null;
    userState.loading = false;
    chatterState.loading = true;

    const { container } = render(
      <AuthGate>
        <div>AppShell</div>
      </AuthGate>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  const renderGate = () => render(<AuthGate><div>AppShell</div></AuthGate>);

  it("renders Landing once both probes settle signed out", () => {
    chatterState.loading = false;
    renderGate();
    expect(screen.getByText("Landing")).toBeInTheDocument();
    expect(screen.queryByText("AppShell")).toBeNull();
  });

  it("opens for a chatter-only principal", () => {
    chatterState.loading = false;
    chatterState.chatter = { chatter_id: "c1" };
    renderGate();
    expect(screen.getByText("AppShell")).toBeInTheDocument();
  });

  it("renders nothing while the user probe is loading, even with /chatter/me settled", () => {
    userState.loading = true;
    chatterState.loading = false;
    chatterState.chatter = { chatter_id: "c1" };
    const { container } = renderGate();
    expect(container).toBeEmptyDOMElement();
  });
});
