import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, it } from "vitest";

// web/app.js is a plain script, so the test lifts the one function out of it.
const src = readFileSync(resolve(__dirname, "../../web/app.js"), "utf8");
const fn = /^function healthPill\(j\) \{[\s\S]*?^\}/m.exec(src);
const healthPill = new Function(`${fn?.[0]}; return healthPill;`)() as (j: object) => [string, string];

it("the legacy health pill never shows undefined for a signed-out answer", () => {
  expect(healthPill({ ok: true, persist: {} })).toEqual(["pill warn", "signed out"]);
  expect(healthPill({ ok: true, user_id: 7, name: "N" })).toEqual(["pill ok", "ok · N (#7)"]);
  expect(healthPill({ ok: false, error: "upstream" })).toEqual(["pill err", "upstream"]);
});
