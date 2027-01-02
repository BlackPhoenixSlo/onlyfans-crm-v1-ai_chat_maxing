// @vitest-environment node
/**
 * AN ENRICH REPLY ONLY LANDS ON THE ACCOUNT IT WAS ASKED FOR, AND ONLY IN EMPTY BOXES.
 *
 * Enrich on A, switch to B, A's reply arrives: it used to fill B's form, and Save
 * then wrote A's facts under B. A box the operator typed into while the call was in
 * flight was overwritten too.
 */
import { describe, expect, it } from "vitest";
import { enrichFormPatch } from "@/components/automations/BrainPanel";

const reply = { account_id: "acct_a", proposed: { tattoos: "small tattoo on left ribs", job: "nurse" } };

describe("enrichFormPatch", () => {
  it("drops a reply once the panel has switched account", () => {
    expect(enrichFormPatch("acct_a", { accountId: "acct_b", facts: {} }, reply)).toBeNull();
  });

  it("drops a reply that names a different account", () => {
    expect(enrichFormPatch("acct_b", { accountId: "acct_b", facts: {} },
                           reply)).toBeNull();
  });

  it("fills only boxes that are still empty", () => {
    const p = enrichFormPatch("acct_a", { accountId: "acct_a", facts: { job: "barista", age: "24", tattoos: " " } }, reply);
    expect(p).toEqual({
      facts: { job: "barista", age: "24", tattoos: "small tattoo on left ribs" },
      filled: ["tattoos"],
    });
  });
});
