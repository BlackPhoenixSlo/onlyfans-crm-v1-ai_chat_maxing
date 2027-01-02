// @vitest-environment node
import { describe, expect, it } from "vitest";

import { deriveNumericOwnerId } from "./ownerId";

describe("deriveNumericOwnerId", () => {
  it("derives an OF numeric id, but not an 18-digit Fansly snowflake even without a cached platform", () => {
    expect(deriveNumericOwnerId("555001")).toBe(555001);
    expect(deriveNumericOwnerId("412345678901234567")).toBeNull();
    expect(deriveNumericOwnerId("555001", "fansly")).toBeNull();
  });
});
