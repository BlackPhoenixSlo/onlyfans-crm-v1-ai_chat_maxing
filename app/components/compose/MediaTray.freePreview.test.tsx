import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";

import type { VaultMedia } from "@/lib/relay";
import { renderWithProviders } from "@/test-utils";
import { MediaTray } from "./MediaTray";

afterEach(() => {
  cleanup();
});

describe("MediaTray free-preview badge (B48b-4)", () => {
  it("does not badge a still-processing _claim upload as FREE", () => {
    const pendingUpload: VaultMedia = {
      id: -1,
      type: "photo",
      _claim: { processId: "proc-1", host: "cdn", name: "u.jpg" },
    };
    const readyVault: VaultMedia = {
      id: 555,
      type: "photo",
    };

    renderWithProviders(
      <MediaTray
        accountId="acc-a"
        attached={[pendingUpload, readyVault]}
        onChange={vi.fn()}
        onOpenVaultPicker={vi.fn()}
        price={10}
        previewCount={2}
        onPreviewCountChange={vi.fn()}
      />,
    );

    const freeBadges = screen.getAllByText("FREE");
    const paidBadges = screen.getAllByText("$10");
    expect(freeBadges).toHaveLength(1);
    expect(paidBadges).toHaveLength(1);
  });
});
