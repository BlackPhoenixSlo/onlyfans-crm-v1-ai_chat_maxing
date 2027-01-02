"""Validated 26-field Smart List DSL, pure evaluator, and platform capability matrix.

Transport-independent: domain validation raises `SmartListRuleError(ValueError)`
so both HTTP routers (`_validate_rules` -> HTTP 422) and internal Python / AI
callers share one exact source of truth without importing FastAPI routes or DB.
"""
from __future__ import annotations

import json
import math
from typing import Any, Iterable

from fastapi import HTTPException

from attribution_backfill import PPV_KINDS, TIP_KINDS

SUB_KINDS: tuple[str, ...] = ("subscription", "rebill")

_SUM_FIELDS: dict[str, tuple[str, ...] | None] = {
    "total_spend": None,
    "ppv_spend": PPV_KINDS,
    "tips_spend": TIP_KINDS,
    "subscription_spend": SUB_KINDS,
}
_LEDGER_MONEY: frozenset[str] = frozenset(_SUM_FIELDS) | frozenset({"highest_spend", "last_spend_amount"})
_SCOPED_DATES: frozenset[str] = frozenset({"last_purchase_at", "last_ppv_purchased_at", "last_tip_at"})
_DATE_FIELDS: frozenset[str] = _SCOPED_DATES | frozenset({
    "last_message_sent_at",
    "last_message_received_at",
    "last_manual_message_at",
    "last_online_at",
    "sub_start",
    "expires_at",
    "resubscribed_at",
    "idle_days",
})
_SCOPED: frozenset[str] = _LEDGER_MONEY | _SCOPED_DATES
_TIMEFRAME_FIELDS: frozenset[str] = _LEDGER_MONEY - frozenset({"last_spend_amount"})
_ENUMS: dict[str, tuple[str, ...]] = {
    "status": ("active", "expired"),
    "renew": ("on", "off"),
    "has_messaged_us": ("yes", "no"),
    "unreplied": ("yes", "no"),
}
_SPEND_FIELDS: frozenset[str] = _LEDGER_MONEY | frozenset({"lifetime_spend", "recent_spend"})
_NUMERIC_FIELDS: frozenset[str] = _SPEND_FIELDS | frozenset({"last_active_days", "ignored_ppvs"})
_TAG_FIELDS: frozenset[str] = frozenset({"tag"})
_FIELDS: frozenset[str] = _NUMERIC_FIELDS | _DATE_FIELDS | frozenset(_ENUMS) | _TAG_FIELDS

_NUMERIC_OPS: frozenset[str] = frozenset({">", ">=", "<", "<=", "==", "!=", "between"})
_DATE_OPS: frozenset[str] = frozenset({"within_last", "more_than", "between"})
_ENUM_OPS: frozenset[str] = frozenset({"==", "!="})
_TAG_OPS: frozenset[str] = frozenset({"has", "not_has"})

SCOPES: tuple[str, ...] = ("creator", "org")
TIMEFRAMES: tuple[str, ...] = ("all", "today", "yesterday", "this_week", "7d", "30d", "90d")

_MAX_RULES = 20
_MIN_WINDOW_DAYS = 1
_MAX_WINDOW_DAYS = 3650

PLATFORM_ONLYFANS = "onlyfans"
PLATFORM_FANSLY = "fansly"
_KNOWN_PLATFORMS = frozenset({PLATFORM_ONLYFANS, PLATFORM_FANSLY})

PLATFORM_LACKS_PREFIX = "platform_lacks:"
PLATFORM_UNKNOWN_PREFIX = "platform_unknown:"

_CHAT_FIELDS: frozenset[str] = frozenset({
    "tag",
    "last_active_days",
    "last_message_sent_at",
    "last_message_received_at",
    "last_manual_message_at",
    "unreplied",
    "has_messaged_us",
})

_FANSLY_FIELD_REFUSALS: dict[str, str] = {
    **dict.fromkeys(_SPEND_FIELDS | _SCOPED_DATES | {"idle_days"}, f"{PLATFORM_LACKS_PREFIX}tip_ledger"),
    "ignored_ppvs": f"{PLATFORM_LACKS_PREFIX}purchase_linkage",
    "renew": f"{PLATFORM_LACKS_PREFIX}renewal_state",
    "expires_at": f"{PLATFORM_LACKS_PREFIX}renewal_state",
    "resubscribed_at": f"{PLATFORM_LACKS_PREFIX}return_detection",
    "status": f"{PLATFORM_LACKS_PREFIX}lapse_detection",
    "last_online_at": f"{PLATFORM_LACKS_PREFIX}online_subscribers",
    "sub_start": f"{PLATFORM_LACKS_PREFIX}subscribers:paid_start",
}

PAID_START = f"{PLATFORM_LACKS_PREFIX}subscribers:paid_start"
UNKNOWN_FIELD = f"{PLATFORM_LACKS_PREFIX}rules:unknown_field"
SYNC_UNSUPPORTED = f"{PLATFORM_LACKS_PREFIX}list_sync"
RULE_REFUSALS: frozenset[str] = frozenset({PAID_START, UNKNOWN_FIELD})


class SmartListRuleError(ValueError):
    """Raised when Smart List rules fail schema, numeric, or storage validation."""


def _is_finite_number(v: Any) -> bool:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    try:
        return math.isfinite(float(v))
    except (TypeError, ValueError, OverflowError):
        return False


def _strict_number(field: str, v: Any) -> float:
    if isinstance(v, bool):
        raise SmartListRuleError(f"{field} value must be a finite number, not a boolean")
    if isinstance(v, (int, float)):
        try:
            x = float(v)
        except (TypeError, ValueError, OverflowError) as e:
            raise SmartListRuleError(f"{field} value must be finite") from e
    elif isinstance(v, str):
        s = v.strip()
        if not s or len(s) > 128:
            raise SmartListRuleError(f"{field} value must be a finite number")
        try:
            x = float(s)
        except (ValueError, OverflowError) as e:
            raise SmartListRuleError(f"{field} value must be a finite number") from e
    else:
        raise SmartListRuleError(f"{field} value must be a finite number")
    if not math.isfinite(x):
        raise SmartListRuleError(f"{field} value must be finite")
    return 0.0 if x == 0.0 else x


def _strict_window_days(raw: Any) -> int:
    if isinstance(raw, bool):
        raise SmartListRuleError("recent_spend days must be an integer between 1 and 3650")
    if isinstance(raw, int):
        n = raw
    elif isinstance(raw, str):
        s = raw.strip()
        if not s or not s.isascii() or not s.isdigit():
            raise SmartListRuleError("recent_spend days must be an integer between 1 and 3650")
        nz = s.lstrip("0")
        if not nz or len(nz) > 4:
            raise SmartListRuleError(
                f"recent_spend days must be between {_MIN_WINDOW_DAYS} and {_MAX_WINDOW_DAYS}"
            )
        n = int(nz)
    else:
        raise SmartListRuleError("recent_spend days must be an integer between 1 and 3650")
    if not (_MIN_WINDOW_DAYS <= n <= _MAX_WINDOW_DAYS):
        raise SmartListRuleError(
            f"recent_spend days must be between {_MIN_WINDOW_DAYS} and {_MAX_WINDOW_DAYS}"
        )
    return n


def _value_for(field: str, op: str, raw: Any) -> Any:
    if op != "between":
        return _strict_number(field, raw)
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise SmartListRuleError(f"{field} between needs [low, high]")
    lo, hi = _strict_number(field, raw[0]), _strict_number(field, raw[1])
    if lo > hi:
        raise SmartListRuleError(f"{field} between needs low <= high")
    return [lo, hi]


def _bounds(val: Any) -> list[float]:
    return list(val) if isinstance(val, list) else [val]


def fact_key(rule: dict) -> str:
    field = rule.get("field")
    if field in _LEDGER_MONEY or field in _SCOPED_DATES:
        scope = rule.get("scope") or "creator"
        if field == "last_spend_amount" or field in _SCOPED_DATES:
            return f"{field}:{scope}"
        return f"{field}:{scope}:{rule.get('timeframe') or 'all'}"
    return str(field)


def _num_cmp(a: float, op: str, b: Any) -> bool:
    if not math.isfinite(a):
        return False
    if op == "between":
        if not isinstance(b, (list, tuple)) or len(b) != 2:
            return False
        if not (_is_finite_number(b[0]) and _is_finite_number(b[1])):
            return False
        lo, hi = float(b[0]), float(b[1])
        return lo >= 0.0 and lo <= hi and lo <= a <= hi
    if not _is_finite_number(b):
        return False
    bv = float(b)
    if bv < 0.0:
        return False
    if op == ">":
        return a > bv
    if op == ">=":
        return a >= bv
    if op == "<":
        return a < bv
    if op == "<=":
        return a <= bv
    if op == "==":
        return a == bv
    if op == "!=":
        return a != bv
    # Fail closed on unknown ops: a bad rule can only shrink a segment, never widen it.
    return False


def _eval_rule(rule: dict, fan: dict) -> bool:
    if not isinstance(rule, dict):
        return False
    field = rule.get("field")
    op = rule.get("op")
    value = rule.get("value")

    if field in _LEDGER_MONEY:
        raw_cents = (fan.get("facts") or {}).get(fact_key(rule))
        if raw_cents is None and field not in _SUM_FIELDS:
            return False  # never bought: there is no last/highest purchase to compare
        cents = 0.0 if raw_cents is None else (float(raw_cents) if _is_finite_number(raw_cents) else math.nan)
        return _num_cmp(cents, op, value)

    if field in _DATE_FIELDS:
        raw_ago = (fan.get("facts") or {}).get(fact_key(rule))
        if raw_ago is None or not _is_finite_number(raw_ago):
            return False
        ago = float(raw_ago)
        if op == "within_last":
            return _is_finite_number(value) and float(value) >= 0.0 and 0.0 <= ago <= float(value)
        if op == "more_than":
            return _is_finite_number(value) and float(value) >= 0.0 and ago > float(value)
        if op == "within_next":
            return (
                field == "expires_at"
                and _is_finite_number(value)
                and float(value) >= 0.0
                and -float(value) <= ago < 0.0
            )
        if op == "between":
            if not isinstance(value, (list, tuple)) or len(value) != 2:
                return False
            if not (_is_finite_number(value[0]) and _is_finite_number(value[1])):
                return False
            lo, hi = float(value[0]), float(value[1])
            return lo >= 0.0 and lo <= hi and lo <= ago <= hi
        return False

    if field in _ENUMS:
        if not isinstance(value, str):
            return False
        want_s = value.strip().lower()
        if want_s not in _ENUMS[field]:
            return False
        cur = fan.get(field)
        if cur is None:
            cur = (fan.get("facts") or {}).get(field)
        if not isinstance(cur, str):
            return False
        cur_s = cur.strip().lower()
        if cur_s not in _ENUMS[field]:
            return False
        if op == "==":
            return cur_s == want_s
        if op == "!=":
            return cur_s != want_s
        return False

    if field == "lifetime_spend":
        raw_ls = fan.get("lifetime_spend")
        ls = 0.0 if raw_ls is None else (float(raw_ls) if _is_finite_number(raw_ls) else math.nan)
        return _num_cmp(ls, op, value)

    if field == "recent_spend":
        try:
            days = _strict_window_days(rule["days"] if "days" in rule and rule["days"] is not None else 30)
        except SmartListRuleError:
            return False
        rs = fan.get("recent_spend") or {}
        raw_rs = rs.get(days, rs.get(str(days), 0))
        cents = 0.0 if raw_rs is None else (float(raw_rs) if _is_finite_number(raw_rs) else math.nan)
        return _num_cmp(cents, op, value)

    if field == "last_active_days":
        la = fan.get("last_active_days")
        if la is None or not _is_finite_number(la):
            return False
        return _num_cmp(float(math.floor(la) if op in ("==", "!=") else la), op, value)

    if field == "ignored_ppvs":
        raw_cnt = (fan.get("facts") or {}).get("ignored_ppvs")
        if raw_cnt is None:
            raw_cnt = fan.get("ignored_ppvs")
        cnt = 0.0 if raw_cnt is None else (float(raw_cnt) if _is_finite_number(raw_cnt) else math.nan)
        return _num_cmp(cnt, op, value)

    if field == "tag":
        if not isinstance(value, str) or not value.strip():
            return False
        raw_tags = fan.get("tags")
        if raw_tags is None:
            tags: set[str] = set()
        elif isinstance(raw_tags, (list, tuple, set, frozenset)) and all(isinstance(t, str) for t in raw_tags):
            tags = {t.strip().lower() for t in raw_tags}
        else:
            # Malformed tag container fails closed for both `has` and `not_has`.
            return False
        present = value.strip().lower() in tags
        if op == "has":
            return present
        if op == "not_has":
            return not present
        return False

    return False


def _coerce_fan_id(raw: Any) -> int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    if isinstance(raw, str) and len(raw) <= 30 and raw.isascii() and raw.isdigit():
        iv = int(raw)
        return iv if iv > 0 else None
    return None


def resolve(rules_obj: dict | None, fans: Iterable[dict]) -> list[int]:
    """PURE evaluator returning sorted matching fan_ids.

    An intentionally empty valid rule set (`{}` / `{"match":"all","rules":[]}`)
    matches every valid fan. Any malformed rule payload fails closed (`[]`).
    """
    try:
        clean = validate_rules(rules_obj)
    except SmartListRuleError:
        return []
    rules = clean["rules"]
    match = clean["match"]

    out: list[int] = []
    for fan in fans:
        if not isinstance(fan, dict):
            continue
        fid = _coerce_fan_id(fan.get("fan_id"))
        if fid is None:
            continue
        if not rules:
            out.append(fid)
            continue
        results = [_eval_rule(r, fan) for r in rules]
        ok = all(results) if match == "all" else any(results)
        if ok:
            out.append(fid)
    return sorted(set(out))


def validate_rules(rules_obj: Any) -> dict:
    """Validate and normalize a Smart List rules payload. Raises `SmartListRuleError`."""
    if rules_obj is None:
        return {"match": "all", "rules": []}
    if not isinstance(rules_obj, dict):
        raise SmartListRuleError("rules must be an object")
    extra_top = set(rules_obj) - {"match", "rules"}
    if extra_top:
        raise SmartListRuleError(f"unsupported top-level key(s): {', '.join(sorted(extra_top))}")

    if "match" in rules_obj:
        raw_match = rules_obj["match"]
        if not isinstance(raw_match, str) or raw_match.strip().lower() not in ("all", "any"):
            raise SmartListRuleError("match must be 'all' or 'any'")
        match = raw_match.strip().lower()
    else:
        match = "all"

    if "rules" in rules_obj:
        raw = rules_obj["rules"]
        if not isinstance(raw, list):
            raise SmartListRuleError("rules.rules must be a list")
    else:
        raw = []

    if len(raw) > _MAX_RULES:
        raise SmartListRuleError(f"at most {_MAX_RULES} rules")

    clean: list[dict[str, Any]] = []
    for r in raw:
        if not isinstance(r, dict):
            raise SmartListRuleError("each rule must be an object")
        field = r.get("field")
        op = r.get("op")
        if not isinstance(field, str) or field not in _FIELDS:
            raise SmartListRuleError(f"unknown field {field!r}")
        if not isinstance(op, str):
            raise SmartListRuleError(f"{field} operator must be a string")

        allowed_keys = {"field", "op", "value"}
        if field == "recent_spend":
            allowed_keys.add("days")
        if field in _SCOPED:
            allowed_keys.add("scope")
        if field in _TIMEFRAME_FIELDS:
            allowed_keys.add("timeframe")
        bad_keys = set(r) - allowed_keys
        if bad_keys:
            raise SmartListRuleError(
                f"{field} does not accept key(s): {', '.join(sorted(bad_keys))}"
            )

        entry: dict[str, Any] = {"field": field, "op": op}
        if field in _NUMERIC_FIELDS:
            if op not in _NUMERIC_OPS:
                raise SmartListRuleError(
                    f"{field} needs a numeric operator ({', '.join(sorted(_NUMERIC_OPS))})"
                )
            entry["value"] = _value_for(field, op, r.get("value"))
            if min(_bounds(entry["value"])) < 0:
                raise SmartListRuleError(f"{field} value cannot be negative")
            if field == "recent_spend":
                days_raw = r["days"] if "days" in r and r["days"] is not None else 30
                entry["days"] = _strict_window_days(days_raw)
        elif field in _DATE_FIELDS:
            ops = _DATE_OPS | ({"within_next"} if field == "expires_at" else set())
            if op not in ops:
                raise SmartListRuleError(f"{field} needs one of {', '.join(sorted(ops))}")
            entry["value"] = _value_for(field, op, r.get("value"))
            if min(_bounds(entry["value"])) < 0:
                raise SmartListRuleError(f"{field} days cannot be negative")
        elif field in _ENUMS:
            if op not in _ENUM_OPS:
                raise SmartListRuleError(f"{field} needs == or !=")
            raw_val = r.get("value")
            if not isinstance(raw_val, str):
                raise SmartListRuleError(f"{field} must be one of {', '.join(_ENUMS[field])}")
            val = raw_val.strip().lower()
            if val not in _ENUMS[field]:
                raise SmartListRuleError(f"{field} must be one of {', '.join(_ENUMS[field])}")
            entry["value"] = val
        else:
            if op not in _TAG_OPS:
                raise SmartListRuleError("tag needs 'has' or 'not_has'")
            raw_val = r.get("value")
            if not isinstance(raw_val, str) or not raw_val.strip():
                raise SmartListRuleError("tag value cannot be blank")
            entry["value"] = raw_val.strip()

        if field in _SCOPED:
            raw_scope = r["scope"] if "scope" in r and r["scope"] is not None else "creator"
            if not isinstance(raw_scope, str) or raw_scope not in SCOPES:
                raise SmartListRuleError(f"scope must be one of {', '.join(SCOPES)}")
            entry["scope"] = raw_scope

        if field in _TIMEFRAME_FIELDS:
            raw_tf = r["timeframe"] if "timeframe" in r and r["timeframe"] is not None else "all"
            if not isinstance(raw_tf, str) or raw_tf not in TIMEFRAMES:
                raise SmartListRuleError(f"timeframe must be one of {', '.join(TIMEFRAMES)}")
            entry["timeframe"] = raw_tf

        clean.append(entry)

    return {"match": match, "rules": clean}


def _validate_rules(rules_obj: Any) -> dict:
    """FastAPI-friendly wrapper converting `SmartListRuleError` into HTTP 422."""
    try:
        return validate_rules(rules_obj)
    except SmartListRuleError as e:
        raise HTTPException(422, str(e)) from e


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"non-finite JSON constant {token!r}")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON key {k!r}")
        out[k] = v
    return out


def parse_stored_rules(rules_json: str | None) -> dict:
    """Strictly parse and validate persisted `smart_lists.rules_json`.

    Preserves intentionally empty valid rules (`"{}"` or `'{"match":"all","rules":[]}'`),
    but NEVER falls back to match-all on missing, blank, corrupt JSON, duplicate
    JSON keys, or schema-invalid stored rules.
    """
    if not isinstance(rules_json, str) or not rules_json.strip():
        raise SmartListRuleError("stored rules_json is missing or blank")
    try:
        parsed = json.loads(
            rules_json,
            parse_constant=_reject_json_constant,
            object_pairs_hook=_reject_duplicate_keys,
        )
    except (TypeError, ValueError) as e:
        raise SmartListRuleError("stored rules_json is corrupt JSON") from e
    if not isinstance(parsed, dict):
        raise SmartListRuleError("stored rules_json must decode to a JSON object")
    return validate_rules(parsed)


def _windows_in_rules(rules_obj: dict) -> set[int]:
    out: set[int] = set()
    for r in (rules_obj.get("rules") or []):
        if isinstance(r, dict) and r.get("field") == "recent_spend":
            try:
                raw_days = r["days"] if "days" in r and r["days"] is not None else 30
                out.add(_strict_window_days(raw_days))
            except SmartListRuleError:
                continue
    return out


def uses_subscription_facts(rules_obj: dict) -> bool:
    return any(
        isinstance(r, dict)
        and r.get("field") in ("status", "renew", "sub_start", "expires_at", "resubscribed_at", "idle_days")
        for r in (rules_obj.get("rules") or [])
    )


def uses_ignored_ppvs(rules_obj: dict) -> bool:
    return any(
        isinstance(r, dict) and r.get("field") == "ignored_ppvs"
        for r in (rules_obj.get("rules") or [])
    )


def _is_active_rule(rule: dict) -> bool:
    return (
        isinstance(rule, dict)
        and rule.get("field") == "status"
        and rule.get("op") == "=="
        and isinstance(rule.get("value"), str)
        and rule["value"].strip().lower() == "active"
    )


def requires_active_subscription(rules_obj: dict) -> bool:
    if not isinstance(rules_obj, dict):
        return False
    rules = rules_obj.get("rules") or []
    if not isinstance(rules, list) or not rules:
        return False
    combine = all if str(rules_obj.get("match") or "all").strip().lower() == "any" else any
    return combine(_is_active_rule(rule) for rule in rules)


def normalize_platform(platform: str | None) -> str:
    if platform is None:
        return PLATFORM_ONLYFANS
    if not isinstance(platform, str):
        return str(platform).strip().lower() or PLATFORM_ONLYFANS
    norm = platform.strip().lower()
    return norm or PLATFORM_ONLYFANS


def rules_refusal(platform: str | None, rules_obj: dict | None) -> str | None:
    """Return a refusal code if `rules_obj` uses a field unsupported for LOCAL
    resolution on `platform`, or None when supported.

    Kept intentionally separate from `sync_refusal`: Fansly supports local chat,
    tag, and `status == 'active'` segments while refusing OnlyFans list sync.
    """
    norm = normalize_platform(platform)
    if norm not in _KNOWN_PLATFORMS:
        return f"{PLATFORM_UNKNOWN_PREFIX}{norm}"
    if rules_obj is None:
        return None
    try:
        clean = validate_rules(rules_obj)
    except SmartListRuleError:
        return UNKNOWN_FIELD
    for rule in clean["rules"]:
        field = rule["field"]
        if norm == PLATFORM_ONLYFANS:
            continue
        # Fansly: chat/tag fields and `status == 'active'` work locally;
        # ledger, renewal, lapse, return, online, paid_start, purchase linkage are refused.
        if field in _CHAT_FIELDS or _is_active_rule(rule):
            continue
        return _FANSLY_FIELD_REFUSALS.get(field, UNKNOWN_FIELD)
    return None


def sync_refusal(platform: str | None) -> str | None:
    """Return a refusal code if remote list sync is unsupported on `platform`."""
    norm = normalize_platform(platform)
    if norm == PLATFORM_ONLYFANS:
        return None
    if norm == PLATFORM_FANSLY:
        return SYNC_UNSUPPORTED
    return f"{PLATFORM_UNKNOWN_PREFIX}{norm}"


def platform_field_holds(platform: str | None) -> dict[str, str]:
    """Map of `{field: refusal_code}` for fields that cannot be evaluated on `platform`."""
    norm = normalize_platform(platform)
    if norm == PLATFORM_ONLYFANS:
        return {}
    if norm == PLATFORM_FANSLY:
        return dict(_FANSLY_FIELD_REFUSALS)
    code = f"{PLATFORM_UNKNOWN_PREFIX}{norm}"
    return {f: code for f in sorted(_FIELDS)}
