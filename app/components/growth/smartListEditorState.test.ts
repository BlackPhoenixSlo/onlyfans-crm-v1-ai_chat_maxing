import { describe, expect, it } from "vitest";

import {
  EDITOR_PRESETS,
  EMPTY_RULE,
  ENUM_VALUES,
  FIELD_DEFS,
  MAX_RULES,
  PRESETS,
  buildRules,
  defaultRuleForPlatform,
  failureOf,
  fieldLabel,
  formatCents,
  includesExpired,
  initEditor,
  opsFor,
  platformFieldHolds,
  ruleHold,
  rulesHold,
  rulesReducer,
  rulesValid,
  saveRefusal,
  summarizeRules,
  validateRule,
  type Action,
  type EditorState,
  type RuleUI,
} from "@/components/growth/smartListEditorState";
import type { SmartField, SmartPreview } from "@/hooks/useSmartLists";
import { RelayError } from "@/lib/relay";

const P: SmartPreview = { count: 7, total_fans: 50, sample: [] };
const between = (value: string, value2: string): RuleUI => ({
  ...EMPTY_RULE,
  op: "between",
  value,
  value2,
});
const rule = (patch: Partial<RuleUI>): RuleUI => ({ ...EMPTY_RULE, ...patch });

describe("FIELD_DEFS parity with 26-field backend DSL", () => {
  it("defines all 26 fields with exact scoped & timeframe flags", () => {
    expect(FIELD_DEFS).toHaveLength(26);
    const names = new Set(FIELD_DEFS.map((f) => f.field));
    expect(names.size).toBe(26);
    const scoped = FIELD_DEFS.filter((f) => f.scoped).map((f) => f.field).sort();
    expect(scoped).toEqual([
      "highest_spend",
      "last_ppv_purchased_at",
      "last_purchase_at",
      "last_spend_amount",
      "last_tip_at",
      "ppv_spend",
      "subscription_spend",
      "tips_spend",
      "total_spend",
    ]);
    const tf = FIELD_DEFS.filter((f) => f.timeframe).map((f) => f.field).sort();
    expect(tf).toEqual([
      "highest_spend",
      "ppv_spend",
      "subscription_spend",
      "tips_spend",
      "total_spend",
    ]);
  });

  it("includes within_next only for expires_at", () => {
    expect(opsFor("expires_at")).toContain("within_next");
    for (const f of FIELD_DEFS) {
      if (f.field !== "expires_at") {
        expect(opsFor(f.field)).not.toContain("within_next");
      }
    }
  });
});

describe("validateRule", () => {
  it.each<[string, RuleUI, string | null]>([
    ["non-between money", EMPTY_RULE, null],
    ["money negative", rule({ value: "-5" }), "Cannot be negative"],
    ["money empty", rule({ value: " " }), "Enter a value"],
    ["money non-number", rule({ value: "abc" }), "The value must be a number"],
    ["money Infinity", rule({ value: "Infinity" }), "The value must be a number"],
    ["between valid", between("10", "50"), null],
    ["between equal", between("10", "10"), null],
    ["between missing upper", between("10", ""), "Enter both bounds"],
    ["between missing lower", between(" ", "50"), "Enter both bounds"],
    ["between non-number", between("10", "abc"), "Bounds must be numbers"],
    ["between negative", between("-1", "50"), "Cannot be negative"],
    ["between inverted", between("50", "10"), "The upper bound must be at least the lower one"],
    ["days valid", rule({ field: "last_active_days", value: "7" }), null],
    ["days negative", rule({ field: "last_active_days", value: "-1" }), "Cannot be negative"],
    ["days empty", rule({ field: "last_active_days", value: "" }), "Enter a value"],
    ["date fractional", rule({ field: "last_message_received_at", op: "within_last", value: "0.25" }), null],
    ["date fractional between", rule({ field: "last_online_at", op: "between", value: "0.25", value2: "0.5" }), null],
    ["date negative", rule({ field: "sub_start", op: "within_last", value: "-2" }), "Cannot be negative"],
    ["recent_spend valid days", rule({ field: "recent_spend", days: "14" }), null],
    ["recent_spend empty days", rule({ field: "recent_spend", days: "" }), "Enter a whole number of days (1–3650)"],
    ["recent_spend fractional days", rule({ field: "recent_spend", days: "7.5" }), "Enter a whole number of days (1–3650)"],
    ["recent_spend 0 days", rule({ field: "recent_spend", days: "0" }), "Days must be between 1 and 3650"],
    ["recent_spend > 3650 days", rule({ field: "recent_spend", days: "4000" }), "Days must be between 1 and 3650"],
    ["count valid", rule({ field: "ignored_ppvs", op: ">=", value: "3" }), null],
    ["count zero", rule({ field: "ignored_ppvs", op: "==", value: "0" }), null],
    ["count negative", rule({ field: "ignored_ppvs", op: ">=", value: "-1" }), "Cannot be negative"],
    ["count fractional (backend-valid)", rule({ field: "ignored_ppvs", op: ">=", value: "2.5" }), null],
    ["enum valid", rule({ field: "unreplied", op: "==", value: "yes" }), null],
    ["enum invalid", rule({ field: "status", op: "==", value: "" }), "Choose a valid option"],
    ["tag blank refused", rule({ field: "tag", op: "has", value: "  " }), "Enter a tag"],
    ["tag valid", rule({ field: "tag", op: "has", value: "vip" }), null],
  ])("%s", (_, r, want) => {
    expect(validateRule(r)).toBe(want);
  });
});

const previewed = (): EditorState =>
  rulesReducer(initEditor("Whales", null), { type: "previewed", rev: 0, data: P });

describe("rulesReducer", () => {
  it.each<[string, Action]>([
    ["value edit", { type: "row", i: 0, patch: { value: "200" } }],
    ["op edit", { type: "row", i: 0, patch: { op: "<=" } }],
    ["field change", { type: "field", i: 0, field: "status" }],
    ["match toggle", { type: "match", match: "any" }],
    ["add condition", { type: "add" }],
    ["remove condition", { type: "remove", i: 0 }],
  ])("%s drops preview and error, bumps rev", (_, action) => {
    const s = rulesReducer({ ...previewed(), err: "boom", errCode: "x" }, action);
    expect(s.preview).toBeNull();
    expect(s.err).toBeNull();
    expect(s.errCode).toBeNull();
    expect(s.rev).toBe(1);
  });

  it("drops stale preview answers and errors from older revisions", () => {
    const edited = rulesReducer(initEditor("W", null), {
      type: "row",
      i: 0,
      patch: { value: "5" },
    });
    expect(rulesReducer(edited, { type: "previewed", rev: 0, data: P })).toBe(edited);
    expect(
      rulesReducer(edited, { type: "previewFailed", rev: 0, message: "old err" }),
    ).toBe(edited);
    expect(rulesReducer(edited, { type: "previewed", rev: 1, data: P }).preview).toBe(P);
    expect(
      rulesReducer(edited, {
        type: "previewFailed",
        rev: 1,
        message: "bad",
        code: "platform_lacks:tip_ledger",
      }),
    ).toMatchObject({ preview: null, err: "bad", errCode: "platform_lacks:tip_ledger" });

    // Failed preview clears stale prior preview count and sample
    const hadPreview = rulesReducer(edited, { type: "previewed", rev: 1, data: P });
    expect(hadPreview.preview).toBe(P);
    const failedAfter = rulesReducer(hadPreview, {
      type: "previewFailed",
      rev: 1,
      message: "503 unavailable",
    });
    expect(failedAfter.preview).toBeNull();
    expect(failedAfter.err).toBe("503 unavailable");
  });

  it("drops delayed preview results that started before a newer save error (opSeq guard)", () => {
    let s = initEditor("W", null);
    s = rulesReducer(s, { type: "start", opSeq: 1 }); // preview #1 starts
    s = rulesReducer(s, { type: "start", opSeq: 2 }); // save starts
    s = rulesReducer(s, { type: "saveFailed", opSeq: 3, message: "409 syncing" });
    // Delayed preview #1 (same rev=0, older opSeq=1) must not clear save error or overwrite preview
    expect(rulesReducer(s, { type: "previewed", rev: 0, opSeq: 1, data: P })).toBe(s);
    expect(
      rulesReducer(s, { type: "previewFailed", rev: 0, opSeq: 1, message: "old preview err" }),
    ).toBe(s);
    expect(s.err).toBe("409 syncing");
    expect(s.preview).toBeNull();
  });

  it("preserves intentionally empty saved rules (`rules: []`) on initEditor", () => {
    const s = initEditor("Everyone", { match: "all", rules: [] }, "onlyfans");
    expect(s.rows).toEqual([]);
    expect(buildRules(s)).toEqual({ match: "all", rules: [] });
    expect(saveRefusal(s)).toBeNull();
  });

  it("uses a Fansly-valid default rule when starting from scratch on Fansly", () => {
    const s = initEditor("", null, "fansly");
    expect(s.rows).toEqual([defaultRuleForPlatform("fansly")]);
    expect(rulesHold(s.rows, "fansly")).toBeNull();
    expect(rulesValid(s)).toBe(true);
  });

  it("caps conditions at MAX_RULES (20)", () => {
    let s = initEditor("Max", null, "onlyfans");
    for (let i = 0; i < MAX_RULES + 5; i++) {
      s = rulesReducer(s, { type: "add", platform: "onlyfans" });
    }
    expect(s.rows).toHaveLength(MAX_RULES);
  });

  it("round-trips every PRESET and EDITOR_PRESET cleanly", () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(20);
    expect(EDITOR_PRESETS.length).toBeGreaterThanOrEqual(5);
    for (const preset of PRESETS) {
      const s = initEditor(preset.name, preset.rules, "onlyfans");
      expect(saveRefusal(s)).toBeNull();
      expect(buildRules(s)).toEqual(preset.rules);
    }
  });
});

describe("formatting & lossless round-trip", () => {
  it("preserves fractional & sub-cent money and fractional counts losslessly without float noise", () => {
    expect(formatCents(9949)).toBe("$99.49");
    expect(formatCents(9949.1)).toBe("$99.491");
    expect(formatCents(0.5)).toBe("$0.005");
    expect(formatCents(5e-324)).toBe("$5e-326");
    expect(formatCents(10000)).toBe("$100");
    expect(formatCents(0)).toBe("$0");
    const rules = {
      match: "all" as const,
      rules: [
        {
          field: "total_spend" as const,
          op: ">=" as const,
          value: 9949.1,
          scope: "org" as const,
          timeframe: "30d" as const,
        },
        {
          field: "lifetime_spend" as const,
          op: "between" as const,
          value: [1999, 9949.1] as [number, number],
        },
        {
          field: "ignored_ppvs" as const,
          op: ">=" as const,
          value: 2.5,
        },
        {
          field: "lifetime_spend" as const,
          op: ">=" as const,
          value: 5e-324,
        },
      ],
    };
    const s = initEditor("Sub-cent & fractional", rules, "onlyfans");
    expect(saveRefusal(s)).toBeNull();
    expect(s.rows[0]).toMatchObject({ value: "99.491", scope: "org", timeframe: "30d" });
    expect(s.rows[1]).toMatchObject({ value: "19.99", value2: "99.491" });
    expect(s.rows[2]).toMatchObject({ value: "2.5" });
    expect(s.rows[3]).toMatchObject({ value: "5e-326" });
    // Toggling match mode must keep every numeric threshold (including 5e-324) byte-identical
    const toggled = rulesReducer(s, { type: "match", match: "any" });
    expect(buildRules(toggled)).toEqual({ ...rules, match: "any" });
    expect(buildRules(toggled).rules[3].value).toBe(5e-324);
    expect(validateRule(rule({ value: "1e308" }))).toBe("The value must be a number");
    expect(validateRule(rule({ value: "1e-326" }))).toBe(
      "Number is too small to represent",
    );
    expect(validateRule(rule({ value: "-1e-326" }))).toBe("Cannot be negative");
    expect(validateRule(rule({ field: "last_active_days", value: "1e-324" }))).toBe(
      "Number is too small to represent",
    );
    expect(validateRule(rule({ field: "last_active_days", value: "-1e-324" }))).toBe(
      "Cannot be negative",
    );
    expect(validateRule(rule({ value: "0" }))).toBeNull();
    expect(validateRule(rule({ value: "5e-326" }))).toBeNull();
    expect(validateRule(between("5e-326", "0"))).toBe(
      "The upper bound must be at least the lower one",
    );
    expect(summarizeRules({ match: "all", rules: [rules.rules[0]] }, "onlyfans")).toBe(
      "Total spend >= $99.491 (last 30 days) [agency]",
    );
  });

  it("computes includesExpired accurately across all/any match modes", () => {
    const active = { field: "status" as const, op: "==" as const, value: "active" };
    const spend = { field: "lifetime_spend" as const, op: ">=" as const, value: 100 };
    expect(includesExpired({ match: "all", rules: [] })).toBe(true);
    expect(includesExpired({ match: "all", rules: [spend, active] })).toBe(false);
    expect(includesExpired({ match: "any", rules: [spend, active] })).toBe(true);
    expect(includesExpired({ match: "any", rules: [active] })).toBe(false);
    expect(includesExpired(null)).toBe(true);
  });

  it("names platform in lifetime_spend label", () => {
    const ls = FIELD_DEFS.find((f) => f.field === "lifetime_spend")!;
    expect(fieldLabel(ls, "onlyfans")).toBe("Lifetime spend (OnlyFans total)");
    expect(fieldLabel(ls, "fansly")).toBe("Lifetime spend (Fansly total)");
    expect(ENUM_VALUES.unreplied).toEqual(["yes", "no"]);
  });
});

describe("Fansly capability holds parity with backend smart_list_rules.py", () => {
  it("allows all 26 fields on OnlyFans", () => {
    expect(platformFieldHolds("onlyfans")).toEqual({});
    expect(
      rulesHold(
        FIELD_DEFS.map((f) => ({ field: f.field })),
        "onlyfans",
      ),
    ).toBeNull();
  });

  it("allows chat/tag fields and status==active on Fansly, refuses ledger/renewal/lapse/online/paid_start", () => {
    const allowedOnFansly: SmartField[] = [
      "tag",
      "last_active_days",
      "last_message_sent_at",
      "last_message_received_at",
      "last_manual_message_at",
      "unreplied",
      "has_messaged_us",
    ];
    for (const f of allowedOnFansly) {
      expect(ruleHold({ field: f }, "fansly")).toBeNull();
    }
    expect(ruleHold({ field: "status", op: "==", value: "active" }, "fansly")).toBeNull();
    expect(ruleHold({ field: "status", op: "==", value: "expired" }, "fansly")?.code).toBe(
      "platform_lacks:lapse_detection",
    );
    expect(ruleHold({ field: "status", op: "!=", value: "active" }, "fansly")?.code).toBe(
      "platform_lacks:lapse_detection",
    );
    expect(ruleHold({ field: "lifetime_spend" }, "fansly")?.code).toBe(
      "platform_lacks:tip_ledger",
    );
    expect(ruleHold({ field: "ignored_ppvs" }, "fansly")?.code).toBe(
      "platform_lacks:purchase_linkage",
    );
    expect(ruleHold({ field: "renew" }, "fansly")?.code).toBe(
      "platform_lacks:renewal_state",
    );
    expect(ruleHold({ field: "expires_at" }, "fansly")?.code).toBe(
      "platform_lacks:renewal_state",
    );
    expect(ruleHold({ field: "resubscribed_at" }, "fansly")?.code).toBe(
      "platform_lacks:return_detection",
    );
    expect(ruleHold({ field: "last_online_at" }, "fansly")?.code).toBe(
      "platform_lacks:online_subscribers",
    );
    expect(ruleHold({ field: "sub_start" }, "fansly")?.code).toBe(
      "platform_lacks:subscribers:paid_start",
    );
  });

  it("refuses all fields on an unknown platform", () => {
    expect(ruleHold({ field: "tag" }, "myfans")?.code).toBe("platform_unknown:myfans");
  });
});

describe("failureOf", () => {
  it("extracts SmartListPlatformError {detail: {reason, message}} into plain prose + code", () => {
    const err = new RelayError(
      422,
      { detail: { reason: "platform_lacks:tip_ledger", message: "refused" } },
      '{"reason":"platform_lacks:tip_ledger"}',
    );
    expect(failureOf(err, "Failed", "fansly")).toEqual({
      message: "Spend and purchase filters: not on Fansly",
      code: "platform_lacks:tip_ledger",
    });
  });

  it("handles plain string detail and Error fallbacks", () => {
    const err = new RelayError(409, { detail: "this smart list is syncing with OnlyFans" }, "conflict");
    expect(failureOf(err, "Failed", "onlyfans")).toEqual({
      message: "this smart list is syncing with OnlyFans",
      code: null,
    });
    expect(failureOf(new Error("offline"), "Failed", "onlyfans")).toEqual({
      message: "offline",
      code: null,
    });
  });
});
