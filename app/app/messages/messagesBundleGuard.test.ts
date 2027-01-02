// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hasStaticValueImport } from "@/bundleGuard.testutil";
import { sanitizePriceInput } from "@/lib/priceInput";

const APP_ROOT = resolve(__dirname, "../..");

function readApp(rel: string): string {
  return readFileSync(resolve(APP_ROOT, rel), "utf8");
}

describe("/messages bundle boundary guards", () => {
  it("does not statically value-import non-default tabs in /messages/page.tsx", () => {
    const src = readApp("app/messages/page.tsx");
    for (const tab of [
      "TipsTab",
      "AllMessagesTab",
      "CustomsTab",
      "PostsTab",
      "MyFeedTab",
      "TopPostsTab",
    ]) {
      expect(
        hasStaticValueImport(src, `@/components/messages/${tab}`),
        `${tab} must not be statically value-imported`,
      ).toBe(false);
    }
  });

  it("does not pull chat Composer into the /messages modals for sanitizePriceInput", () => {
    for (const rel of [
      "components/messages/EditPostModal.tsx",
      "components/compose/PostComposer.tsx",
      "components/compose/MassMessageComposer.tsx",
      "components/compose/PremadeComposer.tsx",
    ]) {
      expect(hasStaticValueImport(readApp(rel), "@/components/chat/Composer"), rel).toBe(false);
    }
    expect(sanitizePriceInput("")).toBe("");
    expect(sanitizePriceInput("12.56")).toBe("12.56");
    expect(sanitizePriceInput("12,56")).toBe("12.56");
    expect(sanitizePriceInput("+$12.3.4abc")).toBe("12.34");
  });

  it("does not statically value-import PostComposer or EditPostModal into MyFeedTab", () => {
    const src = readApp("components/messages/MyFeedTab.tsx");
    expect(hasStaticValueImport(src, "@/components/compose/PostComposer")).toBe(false);
    expect(hasStaticValueImport(src, "@/components/messages/EditPostModal")).toBe(false);
  });
});
