import { describe, expect, it } from "vitest";

import { canBeFreePreview, freePreviewIds } from "@/lib/mediaUrl";

const SNOWFLAKE = "951404711209099264";

describe("free previews", () => {
  it("accepts numeric and Fansly string ids, refuses pending uploads and non-ids", () => {
    expect(canBeFreePreview({ id: 7 })).toBe(true);
    expect(canBeFreePreview({ id: SNOWFLAKE })).toBe(true);
    // Each half of the rule on its own: a claim with a positive id, a bad id with no claim.
    expect(canBeFreePreview({ id: 7, _claim: { processId: "p" } })).toBe(false);
    expect(canBeFreePreview({ id: 0 })).toBe(false);
    expect(canBeFreePreview({ id: -1 })).toBe(false);
  });

  it("counts tiles, not usable ids, so the tile after a pending one stays locked", () => {
    const pending = { id: -1, _claim: { processId: "p" } };
    expect(freePreviewIds([pending, { id: 11 }], 1)).toEqual([]);
    expect(freePreviewIds([pending, { id: 11 }, { id: 12 }], 2)).toEqual([11]);
  });

  it("sends the exact string ids of a Fansly teaser", () => {
    expect(freePreviewIds([{ id: SNOWFLAKE }, { id: "951404711209099265" }], 1)).toEqual([SNOWFLAKE]);
  });
});
