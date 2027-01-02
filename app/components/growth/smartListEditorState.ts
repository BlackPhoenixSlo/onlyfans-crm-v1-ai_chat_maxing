import type {
  SmartField,
  SmartOp,
  SmartPreview,
  SmartRule,
  SmartRules,
  SmartScope,
  SmartTimeframe,
} from "@/hooks/useSmartLists";
import { errMsg } from "@/components/growth/_bits";
import { RelayError } from "@/lib/relay";

export type Kind = "money" | "days" | "count" | "date" | "enum" | "tag";

export interface FieldDef {
  field: SmartField;
  label: string;
  group: "Spend" | "Activity" | "Subscription" | "Tags";
  kind: Kind;
  scoped?: boolean;
  timeframe?: boolean;
}

export const FIELD_GROUPS: ReadonlyArray<FieldDef["group"]> = [
  "Spend",
  "Activity",
  "Subscription",
  "Tags",
];

export const FIELD_DEFS: ReadonlyArray<FieldDef> = [
  { field: "lifetime_spend",     group: "Spend", label: "Lifetime spend (OnlyFans total)", kind: "money" },
  { field: "total_spend",        group: "Spend", label: "Total spend",                     kind: "money", scoped: true, timeframe: true },
  { field: "ppv_spend",          group: "Spend", label: "Messages / PPV spend",            kind: "money", scoped: true, timeframe: true },
  { field: "tips_spend",         group: "Spend", label: "Tips spend",                      kind: "money", scoped: true, timeframe: true },
  { field: "subscription_spend", group: "Spend", label: "Subscription spend",              kind: "money", scoped: true, timeframe: true },
  { field: "highest_spend",      group: "Spend", label: "Highest single purchase",         kind: "money", scoped: true, timeframe: true },
  { field: "last_spend_amount",  group: "Spend", label: "Last purchase amount",            kind: "money", scoped: true },
  { field: "recent_spend",       group: "Spend", label: "Spend in the last N days",        kind: "money" },

  { field: "last_purchase_at",         group: "Activity", label: "Last purchase",                       kind: "date", scoped: true },
  { field: "last_ppv_purchased_at",    group: "Activity", label: "Last PPV purchased",                  kind: "date", scoped: true },
  { field: "last_tip_at",              group: "Activity", label: "Last tip",                            kind: "date", scoped: true },
  { field: "last_message_sent_at",     group: "Activity", label: "Last message sent",                   kind: "date" },
  { field: "last_message_received_at", group: "Activity", label: "Last message from fan",               kind: "date" },
  { field: "last_manual_message_at",   group: "Activity", label: "Last manual message sent",            kind: "date" },
  { field: "unreplied",                group: "Activity", label: "Waiting on reply",                    kind: "enum" },
  { field: "last_online_at",           group: "Activity", label: "Last seen online",                    kind: "date" },
  { field: "has_messaged_us",          group: "Activity", label: "Has messaged us",                     kind: "enum" },
  { field: "ignored_ppvs",             group: "Activity", label: "Ignored recent PPVs",                 kind: "count" },
  { field: "last_active_days",         group: "Activity", label: "Days since active",                   kind: "days" },
  { field: "idle_days",                group: "Activity", label: "Last purchase, message or subscribe", kind: "date" },

  { field: "status",          group: "Subscription", label: "Subscription status",  kind: "enum" },
  { field: "renew",           group: "Subscription", label: "Auto-renew",           kind: "enum" },
  { field: "sub_start",       group: "Subscription", label: "Subscribed",           kind: "date" },
  { field: "expires_at",      group: "Subscription", label: "Subscription expires", kind: "date" },
  { field: "resubscribed_at", group: "Subscription", label: "Resubscribed",         kind: "date" },

  { field: "tag", group: "Tags", label: "Tag", kind: "tag" },
];

const FIELD_MAP = new Map<string, FieldDef>(FIELD_DEFS.map((f) => [f.field, f]));

export const MAX_RULES = 20;
const MIN_WINDOW_DAYS = 1;
const MAX_WINDOW_DAYS = 3650;

export const ENUM_VALUES: Partial<Record<SmartField, readonly string[]>> = {
  status: ["active", "expired"],
  renew: ["on", "off"],
  has_messaged_us: ["yes", "no"],
  unreplied: ["yes", "no"],
};

export const TIMEFRAME_LABEL: Record<SmartTimeframe, string> = {
  all: "all time",
  today: "today",
  yesterday: "yesterday",
  this_week: "this week",
  "7d": "last 7 days",
  "30d": "last 30 days",
  "90d": "last 90 days",
};

export const OP_LABEL: Partial<Record<SmartOp, string>> = {
  within_last: "in the last",
  more_than: "more than",
  within_next: "in the next",
  has: "has",
  not_has: "doesn't have",
};

const NUMERIC_OPS: SmartOp[] = [">=", "<=", ">", "<", "==", "!=", "between"];

// Exact parity with `service/smart_list_rules.py._FANSLY_FIELD_REFUSALS`.
// `status` is handled per-rule (`status == active` is allowed on Fansly; any
// other status op/value is refused with `platform_lacks:lapse_detection`).
const FANSLY_FIELD_REFUSALS: Partial<Record<SmartField, string>> = {
  lifetime_spend: "platform_lacks:tip_ledger",
  total_spend: "platform_lacks:tip_ledger",
  ppv_spend: "platform_lacks:tip_ledger",
  tips_spend: "platform_lacks:tip_ledger",
  subscription_spend: "platform_lacks:tip_ledger",
  highest_spend: "platform_lacks:tip_ledger",
  last_spend_amount: "platform_lacks:tip_ledger",
  recent_spend: "platform_lacks:tip_ledger",
  last_purchase_at: "platform_lacks:tip_ledger",
  last_ppv_purchased_at: "platform_lacks:tip_ledger",
  last_tip_at: "platform_lacks:tip_ledger",
  idle_days: "platform_lacks:tip_ledger",
  ignored_ppvs: "platform_lacks:purchase_linkage",
  renew: "platform_lacks:renewal_state",
  expires_at: "platform_lacks:renewal_state",
  resubscribed_at: "platform_lacks:return_detection",
  last_online_at: "platform_lacks:online_subscribers",
  sub_start: "platform_lacks:subscribers:paid_start",
};

const KNOWN_PLATFORMS = new Set(["onlyfans", "fansly"]);

export function normalizePlatform(platform?: string | null): string {
  const norm = (platform ?? "").trim().toLowerCase();
  return norm || "onlyfans";
}

export function platformDisplayName(platform?: string | null): string {
  const norm = normalizePlatform(platform);
  if (norm === "onlyfans") return "OnlyFans";
  if (norm === "fansly") return "Fansly";
  return platform?.trim() || "this platform";
}

export function fieldLabel(def: FieldDef, platform?: string | null): string {
  if (def.field === "lifetime_spend") {
    return `Lifetime spend (${platformDisplayName(platform)} total)`;
  }
  return def.label;
}

export function defOf(field: SmartField): FieldDef {
  return FIELD_MAP.get(field) ?? FIELD_DEFS[0];
}

export function opsFor(field: SmartField): SmartOp[] {
  const k = defOf(field).kind;
  if (k === "money" || k === "days" || k === "count") return NUMERIC_OPS;
  if (k === "date") {
    return field === "expires_at"
      ? ["within_next", "within_last", "more_than", "between"]
      : ["within_last", "more_than", "between"];
  }
  if (k === "enum") return ["==", "!="];
  return ["has", "not_has"];
}

export interface FieldHold {
  code: string;
  reason: string;
}

export type FieldHolds = Partial<Record<SmartField, FieldHold>>;

export function platformFieldHolds(platform?: string | null): FieldHolds {
  const norm = normalizePlatform(platform);
  if (norm === "onlyfans") return {};
  const label = platformDisplayName(norm);
  const out: FieldHolds = {};
  if (!KNOWN_PLATFORMS.has(norm)) {
    const code = `platform_unknown:${norm}`;
    for (const f of FIELD_DEFS) {
      out[f.field] = { code, reason: `${f.label}: platform '${norm}' isn't recognised` };
    }
    return out;
  }
  // Fansly
  for (const f of FIELD_DEFS) {
    const code = FANSLY_FIELD_REFUSALS[f.field];
    if (code) {
      out[f.field] = { code, reason: `${fieldLabel(f, norm)}: not on ${label}` };
    }
  }
  return out;
}

export function ruleHold(
  rule: { field: SmartField; op?: SmartOp; value?: unknown },
  platform?: string | null,
): FieldHold | null {
  const norm = normalizePlatform(platform);
  if (norm === "onlyfans") return null;
  if (!KNOWN_PLATFORMS.has(norm)) {
    return {
      code: `platform_unknown:${norm}`,
      reason: `This creator's platform ('${norm}') isn't recognised`,
    };
  }
  // Fansly: chat/tag fields + `status == "active"` work locally.
  if (rule.field === "status") {
    const val = typeof rule.value === "string" ? rule.value.trim().toLowerCase() : "";
    if (rule.op === "==" && val === "active") return null;
    return {
      code: "platform_lacks:lapse_detection",
      reason: "Expired or non-active status filters: not on Fansly",
    };
  }
  const holds = platformFieldHolds(norm);
  return holds[rule.field] ?? null;
}

export function rulesHold(
  rows: ReadonlyArray<{ field: SmartField; op?: SmartOp; value?: unknown }>,
  platform?: string | null,
): FieldHold | null {
  for (const r of rows) {
    const h = ruleHold(r, platform);
    if (h) return h;
  }
  return null;
}

const REFUSAL_LABELS: Record<string, string> = {
  tip_ledger: "Spend and purchase filters",
  purchase_linkage: "Ignored PPV filters",
  renewal_state: "Subscription renewal filters",
  return_detection: "Resubscribed filters",
  lapse_detection: "Expired status filters",
  online_subscribers: "Last seen online",
  "subscribers:paid_start": "Subscription start date",
  list_sync: "OnlyFans list sync",
};

function formatRefusalCode(code: string, platform?: string | null): string {
  const pLabel = platformDisplayName(platform);
  if (code.startsWith("platform_unknown:")) {
    return "This creator's platform isn't recognised";
  }
  if (code.startsWith("platform_lacks:")) {
    const rest = code.slice("platform_lacks:".length);
    const known = REFUSAL_LABELS[rest];
    if (known) return `${known}: not on ${pLabel}`;
    const clean = rest.split(":")[0].replace(/_/g, " ");
    return `${clean}: not on ${pLabel}`;
  }
  if (code.startsWith("not_built:")) {
    const rest = code.slice("not_built:".length).replace(/_/g, " ");
    return `${rest}: not available on ${pLabel} yet`;
  }
  return code;
}

export function failureOf(
  err: unknown,
  fallback: string,
  platform?: string | null,
): { message: string; code: string | null } {
  if (err instanceof RelayError && err.body && typeof err.body === "object") {
    const detail = (err.body as Record<string, unknown>).detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const obj = detail as Record<string, unknown>;
      const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
      const message = typeof obj.message === "string" ? obj.message.trim() : "";
      if (reason) {
        const isCode =
          reason.startsWith("platform_lacks:") ||
          reason.startsWith("platform_unknown:") ||
          reason.startsWith("not_built:");
        return {
          message: isCode ? formatRefusalCode(reason, platform) : message || reason,
          code: reason,
        };
      }
      if (message) return { message, code: null };
    }
    if (typeof detail === "string" && detail.trim()) {
      const s = detail.trim();
      if (
        s.startsWith("platform_lacks:") ||
        s.startsWith("platform_unknown:") ||
        s.startsWith("not_built:")
      ) {
        return { message: formatRefusalCode(s, platform), code: s };
      }
      return { message: s, code: null };
    }
  }
  return { message: errMsg(err, fallback), code: null };
}

export interface RuleUI {
  field: SmartField;
  op: SmartOp;
  value: string;
  value2: string;
  days: string;
  scope: SmartScope;
  timeframe: SmartTimeframe;
}

export const EMPTY_RULE: RuleUI = {
  field: "lifetime_spend",
  op: ">=",
  value: "100",
  value2: "",
  days: "30",
  scope: "creator",
  timeframe: "all",
};

export function defaultRuleForPlatform(platform?: string | null): RuleUI {
  if (normalizePlatform(platform) === "fansly") {
    return {
      field: "last_active_days",
      op: "<=",
      value: "7",
      value2: "",
      days: "30",
      scope: "creator",
      timeframe: "all",
    };
  }
  return { ...EMPTY_RULE };
}

function defaultValue(field: SmartField): string {
  const k = defOf(field).kind;
  if (k === "enum") return ENUM_VALUES[field]![0];
  if (k === "tag") return "";
  if (k === "count") return "3";
  return k === "money" ? "100" : "30";
}

// Exact base-10 decimal/exponent shift (÷100 / ×100) avoids binary float noise
// like `19.99 * 100 === 1998.9999999999998` and preserves all backend-valid
// finite floats — including sub-cent `9949.1` and subnormal `5e-324` cents.
export function centsToDollars(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return "";
  if (n === 0) return "0";
  const sign = n < 0 ? "-" : "";
  const absStr = String(Math.abs(n));
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(absStr);
  if (!m) return String(Number((n / 100).toPrecision(15)));
  if (m[3] !== undefined) {
    const exp = Number(m[3]) - 2;
    const mantissa = m[2] ? `${m[1]}.${m[2]}` : m[1];
    return `${sign}${mantissa}e${exp >= 0 ? `+${exp}` : exp}`;
  }
  const intPart = m[1].padStart(3, "0");
  const whole = intPart.slice(0, -2).replace(/^0+(?=\d)/, "");
  const frac = (intPart.slice(-2) + (m[2] ?? "")).replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""}`;
}

export function dollarsToCents(raw: string): number {
  const s = raw.trim();
  if (!s) return Number.NaN;
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s);
  if (m && (m[2].length > 0 || (m[3] ?? "").length > 0)) {
    const sign = m[1] === "-" ? "-" : "";
    if (m[4] !== undefined) {
      const exp = Number(m[4]) + 2;
      const mantissa = m[3] ? `${m[2] || "0"}.${m[3]}` : m[2] || "0";
      const v = Number(`${sign}${mantissa}e${exp}`);
      return v === 0 ? 0 : v;
    }
    const intPart = m[2] || "0";
    const fracPart = m[3] ?? "";
    const shifted =
      fracPart.length <= 2
        ? intPart + fracPart.padEnd(2, "0")
        : `${intPart}${fracPart.slice(0, 2)}.${fracPart.slice(2)}`;
    const v = Number(`${sign}${shifted}`);
    return v === 0 ? 0 : v;
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return Number.NaN;
  const scaled = Number((n * 100).toPrecision(15));
  return scaled === 0 ? 0 : scaled;
}

export function toUI(r: SmartRule): RuleUI {
  const d = defOf(r.field);
  const money = d.kind === "money";
  const show = (v: unknown) => {
    if (v === undefined || v === null) return "";
    return money ? centsToDollars(v) : String(v);
  };
  const pair = Array.isArray(r.value) ? r.value : null;
  return {
    field: r.field,
    op: r.op,
    value: pair ? show(pair[0]) : show(r.value),
    value2: pair ? show(pair[1]) : "",
    days: String(r.days ?? 30),
    scope: r.scope ?? "creator",
    timeframe: r.timeframe ?? "all",
  };
}

export function fromUI(r: RuleUI): SmartRule {
  const d = defOf(r.field);
  if (d.kind === "enum") {
    return { field: r.field, op: r.op, value: r.value.trim().toLowerCase() };
  }
  if (d.kind === "tag") {
    return { field: r.field, op: r.op, value: r.value.trim() };
  }
  const num = (s: string) => {
    if (d.kind === "money") return dollarsToCents(s);
    const n = Number(s.trim());
    return n === 0 ? 0 : n;
  };
  const out: SmartRule = {
    field: r.field,
    op: r.op,
    value: r.op === "between" ? [num(r.value), num(r.value2)] : num(r.value),
  };
  if (d.scoped) out.scope = r.scope;
  if (d.timeframe) out.timeframe = r.timeframe;
  if (r.field === "recent_spend") {
    out.days = Math.min(MAX_WINDOW_DAYS, Math.max(MIN_WINDOW_DAYS, Math.round(Number(r.days.trim()))));
  }
  return out;
}

const DECIMAL_NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const SYNTACTIC_ZERO_RE = /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?$/i;

function validateNumericBound(
  raw: string,
  isMoney: boolean,
  nanMessage: string,
): { value: number } | { error: string } {
  if (!DECIMAL_NUM_RE.test(raw)) return { error: nanMessage };
  const isZero = SYNTACTIC_ZERO_RE.test(raw);
  if (raw.startsWith("-") && !isZero) return { error: "Cannot be negative" };
  const parsed = isMoney ? dollarsToCents(raw) : Number(raw);
  if (!Number.isFinite(parsed)) return { error: nanMessage };
  if (parsed < 0) return { error: "Cannot be negative" };
  if (!isZero && parsed === 0) return { error: "Number is too small to represent" };
  return { value: parsed };
}

export function validateRule(r: RuleUI): string | null {
  const def = defOf(r.field);
  if (def.kind === "enum") {
    const allowed = ENUM_VALUES[r.field] ?? [];
    if (!allowed.includes(r.value.trim().toLowerCase())) return "Choose a valid option";
    return null;
  }
  if (def.kind === "tag") {
    if (!r.value.trim()) return "Enter a tag";
    return null;
  }
  const lo = r.value.trim();
  const hi = r.value2.trim();
  const isMoney = def.kind === "money";
  if (r.op === "between") {
    if (!lo || !hi) return "Enter both bounds";
    const loRes = validateNumericBound(lo, isMoney, "Bounds must be numbers");
    if ("error" in loRes) return loRes.error;
    const hiRes = validateNumericBound(hi, isMoney, "Bounds must be numbers");
    if ("error" in hiRes) return hiRes.error;
    if (hiRes.value < loRes.value) {
      return "The upper bound must be at least the lower one";
    }
  } else {
    if (!lo) return "Enter a value";
    const loRes = validateNumericBound(lo, isMoney, "The value must be a number");
    if ("error" in loRes) return loRes.error;
  }
  if (r.field === "recent_spend") {
    const dStr = r.days.trim();
    if (!/^\d+$/.test(dStr)) return "Enter a whole number of days (1–3650)";
    const dNum = Number(dStr);
    if (!Number.isSafeInteger(dNum) || dNum < MIN_WINDOW_DAYS || dNum > MAX_WINDOW_DAYS) {
      return "Days must be between 1 and 3650";
    }
  }
  return null;
}

export function formatCents(raw: unknown): string {
  const cents = Number(raw);
  if (!Number.isFinite(cents)) return "$0";
  const sign = cents < 0 ? "-" : "";
  const exact = centsToDollars(Math.abs(cents));
  if (/[eE]/.test(exact)) return `${sign}$${exact}`;
  const [intPart, fracPart] = exact.split(".");
  const intFmt = Number(intPart).toLocaleString("en-US");
  if (!fracPart) return `${sign}$${intFmt}`;
  const padded = fracPart.length === 1 ? `${fracPart}0` : fracPart;
  return `${sign}$${intFmt}.${padded}`;
}

export function describeRule(r: SmartRule, platform?: string | null): string {
  const d = defOf(r.field);
  const fmt = (v: unknown) => (d.kind === "money" ? formatCents(v) : String(v ?? ""));
  const val = Array.isArray(r.value) ? `${fmt(r.value[0])}–${fmt(r.value[1])}` : fmt(r.value);
  const unit =
    d.kind === "date"
      ? r.op === "more_than" || r.op === "between"
        ? " days ago"
        : " days"
      : "";
  let s = `${fieldLabel(d, platform)} ${OP_LABEL[r.op] ?? r.op} ${val}${unit}`;
  if (r.field === "recent_spend") s += ` (${r.days ?? 30}d)`;
  if (d.timeframe && r.timeframe && r.timeframe !== "all") {
    s += ` (${TIMEFRAME_LABEL[r.timeframe] ?? r.timeframe})`;
  }
  if (d.scoped && r.scope === "org") s += " [agency]";
  return s;
}

export function summarizeRules(rules: SmartRules | null, platform?: string | null): string {
  if (!rules) return "invalid rules — edit to repair or delete";
  if (!rules.rules?.length) return "everyone (no filters)";
  return rules.rules
    .map((r) => describeRule(r, platform))
    .join(rules.match === "any" ? " OR " : " AND ");
}

const isActiveOnlyRule = (r: SmartRule) =>
  r.field === "status" &&
  ((r.op === "==" && r.value === "active") || (r.op === "!=" && r.value === "expired"));

export function includesExpired(rules: SmartRules | null): boolean {
  if (!rules) return true;
  const rs = rules.rules ?? [];
  if (!rs.length) return true;
  return rules.match === "any" ? !rs.every(isActiveOnlyRule) : !rs.some(isActiveOnlyRule);
}

export interface EditorPreset {
  name: string;
  hint: string;
  rules: SmartRules;
}

export interface GroupedPreset extends EditorPreset {
  group: string;
}

const all = (...rules: SmartRule[]): SmartRules => ({ match: "all", rules });

export const EDITOR_PRESETS: ReadonlyArray<EditorPreset> = [
  {
    name: "New sub, never chatted",
    hint: "Active, subscribed ≤ 7 days ago, never messaged",
    rules: all(
      { field: "status", op: "==", value: "active" },
      { field: "sub_start", op: "within_last", value: 7 },
      { field: "has_messaged_us", op: "==", value: "no" },
    ),
  },
  {
    name: "Whale gone silent",
    hint: "Lifetime $500+, no reply in 14+ days",
    rules: all(
      { field: "lifetime_spend", op: ">=", value: 50000 },
      { field: "last_active_days", op: ">", value: 14 },
    ),
  },
  {
    name: "Tipped last 48h",
    hint: "Tipped in the last 2 days",
    rules: all({ field: "last_tip_at", op: "within_last", value: 2, scope: "creator" }),
  },
  {
    name: "Ignored 3+ PPVs",
    hint: "3 or more unpaid recent PPVs",
    rules: all({ field: "ignored_ppvs", op: ">=", value: 3 }),
  },
  {
    name: "Active buyers (30d)",
    hint: "Purchased a PPV in the last 30 days",
    rules: all({ field: "last_ppv_purchased_at", op: "within_last", value: 30, scope: "creator" }),
  },
  {
    name: "Waiting on reply",
    hint: "Fans waiting on a reply from us",
    rules: all({ field: "unreplied", op: "==", value: "yes" }),
  },
  {
    name: "Recently active (7d)",
    hint: "Active in chat in the last 7 days",
    rules: all({ field: "last_active_days", op: "<=", value: 7 }),
  },
];

export const PRESETS: ReadonlyArray<GroupedPreset> = [
  { group: "Spend segments", name: "Non-spenders", hint: "Lifetime spend $0",
    rules: all({ field: "lifetime_spend", op: "==", value: 0 }) },
  { group: "Spend segments", name: "Low spenders", hint: "Lifetime $1–$99",
    rules: all({ field: "lifetime_spend", op: "between", value: [100, 9999] }) },
  { group: "Spend segments", name: "Mid spenders", hint: "Lifetime $100–$499",
    rules: all({ field: "lifetime_spend", op: "between", value: [10000, 49999] }) },
  { group: "Spend segments", name: "Whales", hint: "Lifetime $500+",
    rules: all({ field: "lifetime_spend", op: ">=", value: 50000 }) },
  { group: "Sub length", name: "Subscribed under 1 month", hint: "Active, started ≤ 30 days ago",
    rules: all({ field: "status", op: "==", value: "active" }, { field: "sub_start", op: "within_last", value: 30 }) },
  { group: "Sub length", name: "Subscribed 1–6 months", hint: "Active, started 30–180 days ago",
    rules: all({ field: "status", op: "==", value: "active" }, { field: "sub_start", op: "between", value: [30, 180] }) },
  { group: "Sub length", name: "Subscribed 6+ months", hint: "Active, started > 180 days ago",
    rules: all({ field: "status", op: "==", value: "active" }, { field: "sub_start", op: "more_than", value: 180 }) },
  { group: "Lifecycle", name: "New fans", hint: "Subscribed in the last 7 days",
    rules: all({ field: "status", op: "==", value: "active" }, { field: "sub_start", op: "within_last", value: 7 }) },
  { group: "Lifecycle", name: "Expiring soon", hint: "Expires in 7 days, auto-renew off",
    rules: all({ field: "expires_at", op: "within_next", value: 7 }, { field: "renew", op: "==", value: "off" }) },
  { group: "Lifecycle", name: "Recently expired", hint: "Expired in the last 30 days",
    rules: all({ field: "status", op: "==", value: "expired" }, { field: "expires_at", op: "within_last", value: 30 }) },
  { group: "Lifecycle", name: "Resubscribed", hint: "Came back in the last 30 days",
    rules: all({ field: "resubscribed_at", op: "within_last", value: 30 }) },
  { group: "Lifecycle", name: "Ghost audience", hint: "Active, no purchase, message or subscribe in 30+ days",
    rules: all({ field: "status", op: "==", value: "active" }, { field: "idle_days", op: "more_than", value: 30 }) },
  { group: "Smart Tags", name: "$ fans", hint: "Spent $1–$99 in the last 30 days",
    rules: all({ field: "total_spend", op: "between", value: [100, 9999], scope: "creator", timeframe: "30d" }) },
  { group: "Smart Tags", name: "$$ fans", hint: "Spent $100–$499 in the last 30 days",
    rules: all({ field: "total_spend", op: "between", value: [10000, 49999], scope: "creator", timeframe: "30d" }) },
  { group: "Smart Tags", name: "$$$ fans", hint: "Spent $500+ in the last 30 days",
    rules: all({ field: "total_spend", op: ">=", value: 50000, scope: "creator", timeframe: "30d" }) },
  ...EDITOR_PRESETS.map((p) => ({ group: "Engagement", ...p })),
];

export const PRESET_GROUPS = Array.from(new Set(PRESETS.map((p) => p.group)));

export interface EditorState {
  name: string;
  nameErr: boolean;
  match: "all" | "any";
  rows: RuleUI[];
  // Preview/error answers tagged with an older rev or superseded opSeq are dropped
  // so a delayed preview can never erase a newer save error or newer preview.
  rev: number;
  opSeq: number;
  preview: SmartPreview | null;
  err: string | null;
  errCode: string | null;
}

export type SaveRefusal = "name" | "rules";

export type Action =
  | { type: "name"; name: string }
  | { type: "saveRefused"; reason: SaveRefusal }
  | { type: "match"; match: "all" | "any" }
  | { type: "field"; i: number; field: SmartField }
  | { type: "row"; i: number; patch: Partial<Omit<RuleUI, "field">> }
  | { type: "add"; platform?: string | null }
  | { type: "remove"; i: number }
  | { type: "replaceCorrupt"; platform?: string | null }
  | { type: "previewed"; rev: number; opSeq?: number; data: SmartPreview }
  | { type: "previewFailed"; rev: number; opSeq?: number; message: string; code?: string | null }
  | { type: "start"; opSeq?: number }
  | { type: "saveFailed"; opSeq?: number; message: string; code?: string | null };

export function initEditor(
  name: string,
  rules: SmartRules | null,
  platform?: string | null,
): EditorState {
  // Preserve intentionally empty saved rules (`rules: []`) verbatim so
  // renaming an "everyone" segment never overwrites it with a default rule.
  const rows =
    rules !== null
      ? (rules.rules ?? []).map(toUI)
      : [defaultRuleForPlatform(platform)];
  return {
    name,
    nameErr: false,
    match: rules?.match ?? "all",
    rows,
    rev: 0,
    opSeq: 0,
    preview: null,
    err: null,
    errCode: null,
  };
}

const edited = (
  s: EditorState,
  patch: Partial<Pick<EditorState, "rows" | "match">>,
): EditorState => ({
  ...s,
  ...patch,
  rev: s.rev + 1,
  opSeq: s.opSeq + 1,
  preview: null,
  err: null,
  errCode: null,
});

export function rulesReducer(s: EditorState, a: Action): EditorState {
  switch (a.type) {
    case "name":
      return { ...s, name: a.name, nameErr: false };
    case "saveRefused":
      return a.reason === "name" && !s.nameErr ? { ...s, nameErr: true } : s;
    case "match":
      return a.match === s.match ? s : edited(s, { match: a.match });
    case "field":
      return edited(s, {
        rows: s.rows.map((r, j) =>
          j === a.i
            ? {
                ...r,
                field: a.field,
                op: opsFor(a.field)[0],
                value: defaultValue(a.field),
                value2: "",
              }
            : r,
        ),
      });
    case "row":
      return edited(s, {
        rows: s.rows.map((r, j) => (j === a.i ? { ...r, ...a.patch } : r)),
      });
    case "add":
      if (s.rows.length >= MAX_RULES) return s;
      return edited(s, { rows: [...s.rows, defaultRuleForPlatform(a.platform)] });
    case "remove":
      return edited(s, { rows: s.rows.filter((_, j) => j !== a.i) });
    case "replaceCorrupt":
      return edited(s, { match: "all", rows: [defaultRuleForPlatform(a.platform)] });
    case "previewed":
      if (a.rev !== s.rev) return s;
      if (a.opSeq !== undefined && a.opSeq !== s.opSeq) return s;
      return { ...s, preview: a.data, err: null, errCode: null };
    case "previewFailed":
      if (a.rev !== s.rev) return s;
      if (a.opSeq !== undefined && a.opSeq !== s.opSeq) return s;
      return { ...s, preview: null, err: a.message, errCode: a.code ?? null };
    case "start": {
      const nextSeq = a.opSeq ?? s.opSeq + 1;
      return { ...s, opSeq: nextSeq, err: null, errCode: null };
    }
    case "saveFailed": {
      const nextSeq = a.opSeq ?? s.opSeq + 1;
      return { ...s, opSeq: nextSeq, err: a.message, errCode: a.code ?? null };
    }
  }
}

export const rulesValid = (s: Pick<EditorState, "rows">): boolean =>
  s.rows.length <= MAX_RULES && s.rows.every((r) => validateRule(r) === null);

export const saveRefusal = (s: Pick<EditorState, "name" | "rows">): SaveRefusal | null =>
  !s.name.trim() ? "name" : rulesValid(s) ? null : "rules";

export const buildRules = (s: Pick<EditorState, "match" | "rows">): SmartRules => ({
  match: s.match,
  rules: s.rows.map(fromUI),
});
