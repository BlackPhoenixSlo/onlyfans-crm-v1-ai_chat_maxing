import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";

const linkProps: Array<{ href: string; prefetch?: boolean }> = [];
const prefetchMock = vi.fn();

vi.mock("next/link", () => ({
  default: ({ href, prefetch, children, ...rest }: any) => {
    linkProps.push({ href: String(href), prefetch });
    return (
      <a
        href={String(href)}
        data-prefetch={prefetch === undefined ? "default" : String(prefetch)}
        {...rest}
      >
        {children}
      </a>
    );
  },
  useLinkStatus: () => ({ pending: false }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useRouter: () => ({ prefetch: prefetchMock }),
}));

vi.mock("@/contexts/EmployeeContext", () => ({
  useEmployee: () => ({ current: { id: 1, display_name: "Alex", color: "#fff" }, clear: vi.fn() }),
}));
vi.mock("@/contexts/UserContext", () => ({
  useUser: () => ({ user: { user_id: "u1", username: "owner", is_admin: true }, logout: vi.fn() }),
}));
vi.mock("@/contexts/ChatterContext", () => ({
  useChatter: () => ({ chatter: null, logout: vi.fn() }),
}));
vi.mock("@/hooks/useTheme", () => ({
  useTheme: () => ({ theme: "dark", toggle: vi.fn() }),
}));
vi.mock("@/hooks/useBlurMode", () => ({
  useBlurMode: () => ["off", vi.fn()],
  readLastOnBlurMode: () => "blur",
}));
vi.mock("@/components/ScopeSwitcher", () => ({ default: () => null }));
vi.mock("@/components/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/ErrorBadge", () => ({ ErrorBadge: () => null }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));

import TopNav from "./TopNav";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  linkProps.length = 0;
  prefetchMock.mockClear();
});

describe("TopNav Link prefetch", () => {
  it("disables automatic RSC prefetch on desktop nav/logo links and prefetches on hover, focus, and touchstart", () => {
    const { container } = render(<TopNav />);
    expect(linkProps.length).toBeGreaterThanOrEqual(5);
    for (const lp of linkProps) {
      expect(lp.prefetch, `Desktop Link to ${lp.href} should set prefetch={false}`).toBe(false);
    }

    const logoLink = container.querySelector('a[href="/"]')!;
    const messagesLink = container.querySelector('a[href="/messages"]')!;
    expect(logoLink).toBeTruthy();
    expect(messagesLink).toBeTruthy();

    fireEvent.mouseEnter(messagesLink);
    expect(prefetchMock).toHaveBeenCalledWith("/messages");

    prefetchMock.mockClear();
    fireEvent.focus(messagesLink);
    expect(prefetchMock).toHaveBeenCalledWith("/messages");

    prefetchMock.mockClear();
    fireEvent.touchStart(logoLink);
    expect(prefetchMock).toHaveBeenCalledWith("/");
  });

  it("keeps default prefetch on phone menu links since they only mount when opened", () => {
    const { getByLabelText, container } = render(<TopNav />);
    const menuBtn = getByLabelText("Open menu");
    fireEvent.click(menuBtn);

    const mobileNavLinks = container.querySelectorAll("div.lg\\:hidden nav a[data-prefetch]");
    expect(mobileNavLinks.length).toBeGreaterThanOrEqual(4);
    mobileNavLinks.forEach((a) => {
      expect(
        a.getAttribute("data-prefetch"),
        `Phone menu Link ${a.getAttribute("href")} should not disable prefetch`,
      ).toBe("default");
    });
  });
});
