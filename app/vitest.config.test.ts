import { expect, it } from "vitest";

import config from "./vitest.config";

it("a mistyped test path fails instead of passing with no tests", () => {
  expect((config as { test?: { passWithNoTests?: boolean } }).test?.passWithNoTests).toBeFalsy();
});
