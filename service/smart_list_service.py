"""Transport-independent Smart List resolver and scoped ledger service.

Single resolution seam for HTTP routes (`smart_lists_api`), background
automations (`auto_follow`, `smart_list_sync`), and future AI consumers.
Enforces strict persisted-rule parsing, platform capability checks, same-platform
agency cohort authorization, covering-index ledger queries, deterministic latest
spend across SQLite and PostgreSQL, and chunked keyset fan evaluation.

Cold-preview and roster-only semantics:
- Resolution NEVER triggers an upstream OnlyFans/Fansly crawl. It reads local
  tables and reports `roster_fresh` + `roster_crawled_at` so callers know
  whether subscription facts came from a fresh `subscriber_snapshot`
  (< `_SNAPSHOT_MAX_AGE_S`) or fell back to `fans` columns (while retaining historical `resubscribed_at`).
- Candidate fans come strictly from local `fans` rows for `account_id`. Fans
  present only in `subscriber_snapshot` without a `fans` row are not synthesized
  as phantom rows with fabricated zero/null chat or spend facts.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, case, func, literal_column, or_, select, text, update
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.sql.base import Executable
from sqlalchemy.sql.elements import ClauseElement

from attribution_backfill import PPV_KINDS, REVENUE_KINDS, TIP_KINDS, TRACKED_STATUSES
from automation_registry import kind_family
from db.engine import get_session
from db.models import (
    Account, AutomationRule, AutomationRun, Fan, Message, SmartList, SubscriberCrawl, SubscriberSnapshot,
    Transaction, User, UserAccount,
)
from smart_list_rules import (
    _LEDGER_MONEY, _SCOPED_DATES, _SUM_FIELDS, SmartListRuleError,
    _windows_in_rules, parse_stored_rules, resolve, rules_refusal,
    uses_ignored_ppvs, uses_subscription_facts, validate_rules,
)
import subscriber_roster

log = logging.getLogger("of-relay.smart_list_service")

# Partial covering index `ix_tx_acct_occ_stats` uses this exact literal predicate.
assert TRACKED_STATUSES == ("cleared", "pending"), TRACKED_STATUSES
_TRACKED_STATUS_SQL = text("transactions.status IN ('cleared', 'pending')")
_TX_COVERING_INDEX = "ix_tx_acct_occ_stats"
SMART_LIST_ORG_DENIED_KEY = "_smart_list_org_denied"


class _WithSqliteIndex(Executable, ClauseElement):
    """Emit SQLite `INDEXED BY <index>` so `ANALYZE` on multi-account `IN (...)`
    queries never falls back from covering `ix_tx_acct_occ_stats` to non-covering
    `ix_tx_account_time`. Compiles transparently on PostgreSQL."""

    is_select = True
    inherit_cache = False

    def __init__(self, stmt: Any, table_name: str, index_name: str):
        self.stmt = stmt
        self.table_name = table_name
        self.index_name = index_name


@compiles(_WithSqliteIndex, "sqlite")
def _compile_with_sqlite_index(element: _WithSqliteIndex, compiler, **kw) -> str:
    sql = compiler.process(element.stmt, **kw)
    patched, count = re.subn(
        rf"\bFROM\s+{re.escape(element.table_name)}\b",
        f"FROM {element.table_name} INDEXED BY {element.index_name}",
        sql,
        count=1,
    )
    if count != 1:
        raise RuntimeError(f"could not attach INDEXED BY {element.index_name} to SQL: {sql}")
    return patched


@compiles(_WithSqliteIndex)
def _compile_with_sqlite_index_other(element: _WithSqliteIndex, compiler, **kw) -> str:
    return compiler.process(element.stmt, **kw)

DELETING = "deleting"
# `smart_list_sync` runs every 30 min and skips a crawl younger than CRAWL_TTL_S
# (25 min), so a healthy account's roster peaks near 55 min old.
_SNAPSHOT_MAX_AGE_S = 60 * 60
_IGNORED_PPV_WINDOW_DAYS = 30
_FAN_CHUNK = 1000
_SNAP_CHUNK = 2000
_MAX_PUSHDOWN_DAYS = 365_000.0
_LAST_REVENUE = "_last_revenue_at"

_FACT_KINDS: dict[str, tuple[str, ...] | None] = {
    **_SUM_FIELDS,
    "highest_spend": None,
    "last_purchase_at": None,
    "last_ppv_purchased_at": PPV_KINDS,
    "last_tip_at": TIP_KINDS,
    _LAST_REVENUE: REVENUE_KINDS,
}

_FAN_COLS = (
    Fan.fan_id,
    Fan.tags,
    Fan.lifetime_spend_cents,
    Fan.last_message_received_at,
    Fan.last_message_sent_at,
    Fan.last_online_at,
    Fan.subscription_status,
    Fan.subscribed_at,
    Fan.subscription_expires_at,
    Fan.custom_nickname,
    Fan.generated_nickname,
    Fan.of_display_name,
    Fan.of_username,
)

_DATE_COL = {
    "last_message_sent_at": Fan.last_message_sent_at,
    "last_message_received_at": Fan.last_message_received_at,
    "last_online_at": Fan.last_online_at,
}


class SmartListError(ValueError):
    """Base domain error raised by `smart_list_service`."""


class SmartListNotFoundError(SmartListError):
    """Saved list does not exist, belongs to another account, or is deleting."""


class SmartListAccessError(SmartListError):
    """Caller lacks access to the account or full same-platform agency cohort."""


class SmartListPlatformError(SmartListError):
    """Account platform is unsupported or refuses one or more requested rules."""

    def __init__(self, reason: str, message: str | None = None):
        self.reason = reason
        super().__init__(message or f"smart list rules refused for platform: {reason}")


class SmartListCorruptError(SmartListError):
    """Persisted `rules_json` failed strict parsing or schema validation."""


class SmartListConcurrentError(SmartListError):
    """Underlying roster snapshot changed continuously during read; caller may retry."""


class SmartListStaleRosterError(SmartListError):
    """Subscription rules cannot be acted on without a fresh subscriber roster."""


@dataclass(frozen=True)
class PreviewSample:
    fan_id: int
    name: str
    lifetime_spend_cents: int
    last_active_days: float | None
    status: str | None


@dataclass(frozen=True)
class Resolution:
    account_id: str
    fan_ids: tuple[int, ...]
    count: int
    total_fans: int
    has_any_fans: bool
    over_cap: bool
    roster_fresh: bool
    roster_crawled_at: datetime | None
    sample: tuple[PreviewSample, ...] = ()
    list_id: int | None = None
    list_uid: str | None = None
    uses_org_scope: bool = False


def _dialect_name(session) -> str:
    bind = getattr(session, "bind", None)
    if bind is None:
        try:
            bind = session.get_bind()
        except Exception:
            bind = None
    return (bind.dialect.name if bind is not None else "sqlite").lower()


def _coerce_dt(val: Any) -> datetime | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        return subscriber_roster.naive_utc(val)
    if isinstance(val, str):
        return subscriber_roster.parse_iso_utc(val)
    return None


def _days_ago(dt: Any, now: datetime) -> float | None:
    naive = _coerce_dt(dt)
    if naive is None:
        return None
    return (now - naive).total_seconds() / 86400.0


def rules_use_org_scope(rules_obj: dict | None) -> bool:
    if not isinstance(rules_obj, dict):
        return False
    return any(
        isinstance(r, dict) and str(r.get("scope") or "creator").strip().lower() == "org"
        for r in (rules_obj.get("rules") or [])
    )


AUTO_FOLLOW_SOURCES_BY_ACTION: dict[str, frozenset[str]] = {
    "like_messages": frozenset({"recent_active", "fan_ids", "smart_list"}),
    "follow": frozenset({"all_stored", "expired", "recent_active", "fan_ids", "smart_list"}),
    "like_posts": frozenset(),
    "ping": frozenset(),
}

_MAX_SAFE_JS_INT = (1 << 53) - 1
MAX_INT64 = (1 << 63) - 1
ORPHANED_LEGACY_SMART_LIST_UID = "orphaned-legacy-smart-list"
_FAN_ID_LIST_KEYS = frozenset({
    "would_like_fans", "would_follow", "would_ping", "would_like",
    "fan_ids", "post_ids", "force_ids", "only_fan_ids", "refill_ids",
    "included_users", "excluded_users", "nudge_fan_ids",
})


def normalize_wire_fan_id_lists(val: Any, *, _in_fan_id_list: bool = False) -> Any:
    """Convert canonical base-10 int64 strings inside fan-ID list fields back
    to Python `int`s on import/restore so automation runners receive exact ints."""
    if isinstance(val, dict):
        return {
            k: normalize_wire_fan_id_lists(v, _in_fan_id_list=(k in _FAN_ID_LIST_KEYS))
            for k, v in val.items()
        }
    if isinstance(val, list):
        return [
            normalize_wire_fan_id_lists(v, _in_fan_id_list=_in_fan_id_list)
            for v in val
        ]
    if _in_fan_id_list and isinstance(val, str):
        if 1 <= len(val) <= 19 and val.isascii() and val.isdigit() and val[0] != "0":
            n = int(val)
            if 1 <= n <= MAX_INT64:
                return n
    return val


def parse_canonical_fan_id(v: Any) -> int:
    """Parse a positive signed int64 or canonical base-10 int64 string."""
    if isinstance(v, bool):
        raise SmartListRuleError("fan_id must be a positive integer")
    if isinstance(v, int):
        if 1 <= v <= MAX_INT64:
            return v
        raise SmartListRuleError("fan_id out of int64 range")
    if isinstance(v, str):
        if 1 <= len(v) <= 19 and v.isascii() and v.isdigit() and v[0] != "0":
            n = int(v)
            if 1 <= n <= MAX_INT64:
                return n
    raise SmartListRuleError("fan_id must be a positive integer or canonical base-10 string")


def parse_auto_follow_fan_ids(raw: Any) -> list[int]:
    """Strictly validate `targets.fan_ids`: must be a JSON array of valid fan IDs."""
    if not isinstance(raw, (list, tuple)):
        raise SmartListRuleError("targets.fan_ids must be a list of positive fan IDs")
    return [parse_canonical_fan_id(item) for item in raw]


def wire_safe_json_ids(val: Any, *, platform: str = "onlyfans", _in_fan_id_list: bool = False) -> Any:
    """Serialize any `> 2^53 - 1` integer (and Fansly fan-id list entries) as
    exact base-10 strings so JavaScript `JSON.parse` never collapses 19-digit
    snowflakes into a single float64 number."""
    is_fansly = str(platform or "").strip().lower() == "fansly"
    if isinstance(val, dict):
        return {
            k: wire_safe_json_ids(
                v, platform=platform, _in_fan_id_list=(k in _FAN_ID_LIST_KEYS),
            )
            for k, v in val.items()
        }
    if isinstance(val, list):
        return [
            wire_safe_json_ids(v, platform=platform, _in_fan_id_list=_in_fan_id_list)
            for v in val
        ]
    if not isinstance(val, bool) and isinstance(val, int):
        if abs(val) > _MAX_SAFE_JS_INT or (is_fansly and _in_fan_id_list):
            return str(val)
    return val


def wire_safe_json_text(raw: str | None, *, platform: str = "onlyfans") -> str | None:
    """Apply `wire_safe_json_ids` to a serialized JSON string when it contains
    any unsafe/Fansly fan IDs, leaving other JSON strings byte-identical."""
    if not raw:
        return raw
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return raw
    safe = wire_safe_json_ids(parsed, platform=platform)
    return raw if safe == parsed else json.dumps(safe)


def validate_auto_follow_targets(
    payload: Any,
    *,
    allow_none: bool = False,
) -> tuple[bool, Any, Any]:
    """Validate `auto_follow` payload `targets` shape and detect Smart List usage.

    Returns `(uses_smart_list, raw_smart_list_id, raw_smart_list_uid)`.
    Raises `SmartListRuleError` on non-dict payloads (including JSON `null`
    unless `allow_none=True`), non-dict `targets`, wrong-action keys (by
    presence, even when `null`), or invalid/unsupported `targets.source`.
    """
    if payload is None:
        if allow_none:
            return False, None, None
        raise SmartListRuleError("auto_follow payload must be a JSON object")
    if not isinstance(payload, dict):
        raise SmartListRuleError("auto_follow payload must be a JSON object")
    raw_action = payload.get("action")
    action = "like_messages" if raw_action is None or raw_action == "" else raw_action
    if not isinstance(action, str) or action not in AUTO_FOLLOW_SOURCES_BY_ACTION:
        raise SmartListRuleError(f"unsupported auto_follow action {action!r}")
    allowed_sources = AUTO_FOLLOW_SOURCES_BY_ACTION[action]

    if "targets" not in payload:
        return False, None, None
    targets = payload["targets"]
    if not isinstance(targets, dict):
        raise SmartListRuleError("targets must be a JSON object")

    _ALLOWED_TARGET_KEYS = frozenset({
        "source", "days", "smart_list_id", "smart_list_uid", "fan_ids", "post_ids",
    })
    unknown_keys = sorted(str(k) for k in targets.keys() if k not in _ALLOWED_TARGET_KEYS)
    if unknown_keys:
        raise SmartListRuleError(f"unsupported targets key(s): {', '.join(unknown_keys)}")

    if action == "ping" and targets:
        raise SmartListRuleError("targets is not supported for action 'ping'")

    sources: list[str] = []
    if "source" in targets:
        if not allowed_sources:
            raise SmartListRuleError(f"targets.source is not supported for action {action!r}")
        raw_src = targets["source"]
        if isinstance(raw_src, str):
            name = raw_src.strip()
            if not name:
                raise SmartListRuleError("targets.source cannot be blank")
            if name not in allowed_sources:
                raise SmartListRuleError(
                    f"unsupported targets.source {name!r} for action {action!r}"
                )
            sources = [name]
        elif isinstance(raw_src, (list, tuple)):
            if len(raw_src) == 0:
                raise SmartListRuleError("targets.source list cannot be empty")
            for item in raw_src:
                if not isinstance(item, str) or not item.strip():
                    raise SmartListRuleError("targets.source entries must be non-empty strings")
                name = item.strip()
                if name not in allowed_sources:
                    raise SmartListRuleError(
                        f"unsupported targets.source {name!r} for action {action!r}"
                    )
                sources.append(name)
        else:
            raise SmartListRuleError("targets.source must be a non-empty string or list of strings")

    effective_sources = (
        sources
        if "source" in targets
        else (
            ["recent_active"]
            if action == "like_messages"
            else (["all_stored"] if action == "follow" else [])
        )
    )

    # Old forms stored 0 for "default"; the runner reads it as absent too.
    if "days" in targets and (targets["days"] is False or targets["days"] != 0):
        if "recent_active" not in effective_sources:
            raise SmartListRuleError(
                f"targets.days requires targets.source to include 'recent_active' for action {action!r}"
            )
        raw_days = targets["days"]
        if (
            isinstance(raw_days, bool)
            or not isinstance(raw_days, (int, float))
            or (isinstance(raw_days, float) and not math.isfinite(raw_days))
        ):
            raise SmartListRuleError("targets.days must be a positive integer")
        days_int = int(raw_days)
        if days_int != raw_days or days_int < 1 or days_int > 36500:
            raise SmartListRuleError("targets.days must be a positive integer between 1 and 36500")

    if "post_ids" in targets:
        if action != "like_posts":
            raise SmartListRuleError(f"targets.post_ids is not supported for action {action!r}")
        parse_auto_follow_fan_ids(targets["post_ids"])

    has_sl_key = ("smart_list_id" in targets) or ("smart_list_uid" in targets)
    if has_sl_key:
        if "smart_list" not in allowed_sources:
            raise SmartListRuleError(f"smart_list target is not supported for action {action!r}")
        if "smart_list" not in sources:
            raise SmartListRuleError(
                "smart_list_id/smart_list_uid require targets.source to include 'smart_list'"
            )
    if "fan_ids" in sources or "fan_ids" in targets:
        if "fan_ids" not in allowed_sources:
            raise SmartListRuleError(f"targets.fan_ids is not supported for action {action!r}")
        if "fan_ids" not in sources:
            raise SmartListRuleError("targets.fan_ids requires targets.source to include 'fan_ids'")
        parse_auto_follow_fan_ids(targets.get("fan_ids"))
    uses_sl = ("smart_list" in sources) or has_sl_key
    if uses_sl:
        raw_sid = targets.get("smart_list_id")
        if (
            isinstance(raw_sid, bool)
            or not isinstance(raw_sid, int)
            or raw_sid <= 0
            or raw_sid > MAX_INT64
        ):
            raise SmartListRuleError("targets.smart_list_id must be a positive integer")
        if "smart_list_uid" in targets:
            raw_uid = targets["smart_list_uid"]
            if not isinstance(raw_uid, str) or not raw_uid.strip():
                raise SmartListRuleError("targets.smart_list_uid must be a non-empty string")
    return uses_sl, targets.get("smart_list_id"), targets.get("smart_list_uid")


def org_scoped_run_cond():
    """SQL: the run's stats carry the `org_scoped` marker (only ever written as true)."""
    return and_(
        AutomationRun.stats_json.is_not(None),
        AutomationRun.stats_json.like('%"org_scoped"%'),
    )


async def assert_automation_smart_list_access(
    s,
    account_id: str,
    kind: str,
    payload: Any,
    *,
    allowed_account_ids: Iterable[str] | None,
    require_live_list: bool = False,
) -> str | None:
    """Enforce target validation and agency-cohort authorization on `auto_follow`.

    Returns the validated live `SmartList.uid` from the single row loaded here
    so callers can pin `targets.smart_list_uid` without a second DB read."""
    if kind != "auto_follow":
        return None

    aid = str(account_id)
    if allowed_account_ids is not None:
        allowed_set = frozenset(str(x) for x in allowed_account_ids)
        if aid not in allowed_set:
            raise SmartListAccessError("not your account")
    else:
        allowed_set = None

    try:
        uses_sl, raw_sid, raw_uid = validate_auto_follow_targets(payload)
    except SmartListRuleError:
        if require_live_list:
            raise
        if allowed_set is not None:
            await org_account_ids(s, aid, allowed_account_ids=allowed_set)
        return None

    if not uses_sl:
        return None

    if isinstance(raw_sid, bool) or not isinstance(raw_sid, int) or raw_sid <= 0 or raw_sid > MAX_INT64:
        if require_live_list:
            raise SmartListRuleError("targets.smart_list_id must be a positive integer")
        if allowed_set is not None:
            await org_account_ids(s, aid, allowed_account_ids=allowed_set)
        return None

    row = await s.get(SmartList, raw_sid)
    if row is None or row.sync_state == DELETING:
        if require_live_list:
            raise SmartListNotFoundError("smart list not found")
        return None
    if str(row.account_id) != aid:
        if require_live_list:
            raise SmartListAccessError("smart list does not belong to this account")
        if allowed_set is not None:
            await org_account_ids(s, aid, allowed_account_ids=allowed_set)
        return None

    if raw_uid is not None:
        if not isinstance(raw_uid, str) or not raw_uid.strip():
            if require_live_list:
                raise SmartListRuleError("targets.smart_list_uid must be a non-empty string")
        elif row.uid != raw_uid.strip():
            if require_live_list:
                raise SmartListNotFoundError("smart list uid mismatch")

    try:
        parsed = parse_stored_rules(row.rules_json)
    except SmartListRuleError as e:
        if allowed_set is not None:
            await org_account_ids(s, aid, allowed_account_ids=allowed_set)
        if require_live_list:
            raise SmartListCorruptError(str(e)) from e
        return None

    if require_live_list:
        plat = subscriber_roster.account_platform(aid)
        refusal = rules_refusal(plat, parsed)
        if refusal is not None:
            raise SmartListPlatformError(refusal)

    if rules_use_org_scope(parsed):
        await org_account_ids(s, aid, allowed_account_ids=allowed_set)
    return row.uid if isinstance(row.uid, str) and row.uid.strip() else None


def _timeframe_start_end(tf: str, now: datetime) -> tuple[datetime | None, datetime | None]:
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    if tf == "today":
        return midnight, None
    if tf == "yesterday":
        return midnight - timedelta(days=1), midnight
    if tf == "this_week":
        return midnight - timedelta(days=midnight.weekday()), None
    if tf in ("7d", "30d", "90d"):
        return now - timedelta(days=int(tf[:-1])), None
    return None, None


async def org_account_ids(
    s,
    account_id: str,
    *,
    allowed_account_ids: Iterable[str] | None = None,
) -> list[str]:
    """Return the verified same-platform exclusive agency cohort for `account_id`.

    Fails closed (`SmartListAccessError`) when:
    - `account_id` has 0 or >1 billable owners (undefined / ambiguous agency),
    - `allowed_account_ids` is provided and does not cover EVERY account in the
      same-platform cohort (blocks restricted chatters from probing sibling spend).
    """
    from tenant_keys import billable_owners

    aid = str(account_id)
    allowed_set = (
        frozenset(str(x) for x in allowed_account_ids)
        if allowed_account_ids is not None
        else None
    )
    if allowed_set is not None and aid not in allowed_set:
        raise SmartListAccessError("not your account")

    owner_rows = (await s.execute(
        select(UserAccount.user_id, User.is_admin)
        .join(User, User.id == UserAccount.user_id)
        .where(UserAccount.account_id == aid)
    )).all()
    owners = billable_owners([(str(uid), bool(is_admin)) for uid, is_admin in owner_rows])
    if len(owners) == 0:
        raise SmartListAccessError("agency scope unavailable: account has no agency owner")
    if len(owners) > 1:
        raise SmartListAccessError("agency scope ambiguous: account has multiple billable owners")

    base_plat = subscriber_roster.account_platform(aid)
    siblings_sq = select(UserAccount.account_id).where(UserAccount.user_id == owners[0])
    links: dict[str, list[tuple[str, bool]]] = {}
    for sib_aid, uid, is_admin in (await s.execute(
        select(UserAccount.account_id, UserAccount.user_id, User.is_admin)
        .join(User, User.id == UserAccount.user_id)
        .join(Account, Account.id == UserAccount.account_id)
        .where(UserAccount.account_id.in_(siblings_sq))
    )).all():
        links.setdefault(str(sib_aid), []).append((str(uid), bool(is_admin)))

    cohort = {
        sib_aid
        for sib_aid, ls in links.items()
        if billable_owners(ls) == owners
        and subscriber_roster.account_platform(sib_aid) == base_plat
    }
    cohort.add(aid)
    ordered = sorted(cohort)

    if allowed_set is not None and not cohort.issubset(allowed_set):
        raise SmartListAccessError(
            "agency scope requires access to every creator in the agency"
        )
    return ordered


async def validate_rules_for_account(
    account_id: str,
    rules: Any,
    *,
    allowed_account_ids: Iterable[str] | None = None,
    allow_org_scope: bool = True,
    session=None,
) -> dict:
    """Validate DSL schema, platform capabilities, and agency cohort access."""
    if not isinstance(account_id, str) or not account_id.strip():
        raise SmartListRuleError("account_id is required")
    aid = account_id
    if allowed_account_ids is not None:
        allowed_set = frozenset(str(x) for x in allowed_account_ids)
        if aid not in allowed_set:
            raise SmartListAccessError("not your account")
    else:
        allowed_set = None

    clean = validate_rules(rules)
    plat = subscriber_roster.account_platform(aid)
    refusal = rules_refusal(plat, clean)
    if refusal is not None:
        raise SmartListPlatformError(refusal)

    if rules_use_org_scope(clean):
        if not allow_org_scope:
            raise SmartListAccessError("agency scope not permitted for this caller")
        if session is not None:
            await org_account_ids(session, aid, allowed_account_ids=allowed_set)
        else:
            async with get_session() as s:
                await org_account_ids(s, aid, allowed_account_ids=allowed_set)
    return clean


async def can_access_org_scope(
    account_id: str,
    *,
    allowed_account_ids: Iterable[str] | None = None,
    session=None,
) -> bool:
    """Non-raising probe used to filter unauthorized org lists from listings."""
    try:
        if session is not None:
            await org_account_ids(session, account_id, allowed_account_ids=allowed_account_ids)
        else:
            async with get_session() as s:
                await org_account_ids(s, account_id, allowed_account_ids=allowed_account_ids)
        return True
    except SmartListAccessError:
        return False


def _sqlite_norm_dt(col: Any) -> Any:
    """Normalize SQLite TEXT timestamps to fixed 26-char `YYYY-MM-DD HH:MM:SS.ffffff`.

    Uses only `col` so queries on `transactions.occurred_at` stay on
    `COVERING INDEX ix_tx_acct_occ_stats` and match PostgreSQL across
    whole/fractional seconds and `' '` vs `'T'`/`'Z'`/`'+00:00'` strings.
    """
    occ = func.replace(
        func.replace(func.replace(func.upper(col), "T", " "), "Z", ""),
        "+00:00",
        "",
    )
    return case(
        (func.instr(occ, ".") > 0, func.substr(occ.concat("000000"), 1, 26)),
        else_=occ.concat(".000000"),
    )


def _fact_col(field: str, *, is_sqlite: bool = False) -> Any:
    T, kinds = Transaction, _FACT_KINDS[field]
    if field in _SUM_FIELDS:
        return func.sum(
            T.amount_cents if kinds is None else case((T.kind.in_(kinds), T.amount_cents), else_=0)
        )
    if field == "highest_spend":
        return func.max(T.amount_cents)
    occ = _sqlite_norm_dt(T.occurred_at) if is_sqlite else T.occurred_at
    return func.max(occ if kinds is None else case((T.kind.in_(kinds), occ)))


def _tx_time_conds(
    start: datetime | None, end: datetime | None, *, is_sqlite: bool,
) -> list[Any]:
    """Dialect-exact occurred_at bounds that preserve covering-index range seeks."""
    T = Transaction
    conds: list[Any] = []
    if not is_sqlite:
        if start is not None:
            conds.append(T.occurred_at >= start)
        if end is not None:
            conds.append(T.occurred_at < end)
        return conds
    norm = _sqlite_norm_dt(T.occurred_at)
    if start is not None:
        if start > datetime.min + timedelta(seconds=1):
            seek_start = (start - timedelta(seconds=1)).strftime("%Y-%m-%d %H:%M:%S")
            conds.append(T.occurred_at >= seek_start)
        canon_start = start.strftime("%Y-%m-%d %H:%M:%S.%f")
        conds.append(norm >= canon_start)
    if end is not None:
        if end < datetime.max - timedelta(seconds=1):
            # +1s with 'T' is strictly greater than every ISO-8601 UTC encoding of < end
            # (including 'T...Z' where ASCII 'Z' > '.').
            seek_end = (end + timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S")
            conds.append(T.occurred_at < seek_end)
        canon_end = end.strftime("%Y-%m-%d %H:%M:%S.%f")
        conds.append(norm < canon_end)
    return conds


async def _ledger_facts(
    s,
    account_id: str,
    rules: list[dict],
    now: datetime,
    *,
    allowed_account_ids: Iterable[str] | None = None,
    org_ids: list[str] | None = None,
) -> dict[int, dict[str, Any]]:
    wanted: dict[tuple[str, str], set[str]] = {}
    last_scopes: set[str] = set()
    for r in rules:
        f = r.get("field")
        if f == "last_spend_amount":
            last_scopes.add(r.get("scope") or "creator")
        elif f in _SCOPED_DATES:
            wanted.setdefault((r.get("scope") or "creator", "all"), set()).add(f)
        elif f == "idle_days":
            wanted.setdefault(("creator", "all"), set()).add(_LAST_REVENUE)
        elif f in _LEDGER_MONEY:
            wanted.setdefault((r.get("scope") or "creator", r.get("timeframe") or "all"), set()).add(f)

    out: dict[int, dict[str, Any]] = {}
    if not wanted and not last_scopes:
        return out

    T = Transaction
    is_sqlite = _dialect_name(s) == "sqlite"
    # On SQLite, `+transactions.fan_id` prevents the planner from choosing
    # `ix_tx_fan_time` (which would table-lookup every row) so it uses covering
    # index `ix_tx_acct_occ_stats`. PostgreSQL groups cleanly on `T.fan_id`.
    by_fan = literal_column("+transactions.fan_id") if is_sqlite else T.fan_id

    if org_ids is None and (any(sc == "org" for sc, _ in wanted) or "org" in last_scopes):
        org_ids = await org_account_ids(s, account_id, allowed_account_ids=allowed_account_ids)

    def _base(scope: str) -> tuple[Any, ...]:
        ids = org_ids if scope == "org" else [str(account_id)]
        assert ids is not None
        acct_cond = T.account_id == ids[0] if len(ids) == 1 else T.account_id.in_(ids)
        return (acct_cond, T.fan_id.is_not(None), _TRACKED_STATUS_SQL)

    for (scope, tf), need in sorted(wanted.items()):
        start, end = _timeframe_start_end(tf, now)
        fields = sorted(need)
        q = (
            select(T.fan_id, *(_fact_col(f, is_sqlite=is_sqlite) for f in fields))
            .where(*_base(scope), *_tx_time_conds(start, end, is_sqlite=is_sqlite))
            .group_by(by_fan)
        )
        stmt = _WithSqliteIndex(q, "transactions", _TX_COVERING_INDEX) if is_sqlite else q
        for fid, *vals in (await s.execute(stmt)).all():
            facts = out.setdefault(int(fid), {})
            for field, v in zip(fields, vals):
                if field == _LAST_REVENUE:
                    facts[field] = _coerce_dt(v)
                elif field in _SCOPED_DATES:
                    facts[f"{field}:{scope}"] = _days_ago(v, now)
                else:
                    facts[f"{field}:{scope}:{tf}"] = int(v or 0)

    for scope in sorted(last_scopes):
        if is_sqlite:
            newest = func.max(func.printf("%s %020d", _sqlite_norm_dt(T.occurred_at), T.id))
            q_last = (
                select(T.fan_id, T.amount_cents, newest)
                .where(*_base(scope))
                .group_by(by_fan)
            )
            stmt_last = _WithSqliteIndex(q_last, "transactions", _TX_COVERING_INDEX)
            for fid, amt, _ in (await s.execute(stmt_last)).all():
                out.setdefault(int(fid), {})[f"last_spend_amount:{scope}"] = int(amt or 0)
        else:
            q_last = (
                select(T.fan_id, T.amount_cents)
                .distinct(T.fan_id)
                .where(*_base(scope))
                .order_by(T.fan_id.asc(), T.occurred_at.desc(), T.id.desc())
            )
            for fid, amt in (await s.execute(q_last)).all():
                out.setdefault(int(fid), {})[f"last_spend_amount:{scope}"] = int(amt or 0)

    return out


async def _ignored_ppv_counts(s, account_id: str, now: datetime) -> dict[int, int]:
    M = Message
    is_sqlite = _dialect_name(s) == "sqlite"
    cutoff = now - timedelta(days=_IGNORED_PPV_WINDOW_DAYS)
    created_expr = _sqlite_norm_dt(M.created_at) if is_sqlite else M.created_at
    cutoff_cond = (
        created_expr >= cutoff.strftime("%Y-%m-%d %H:%M:%S.%f")
        if is_sqlite else M.created_at >= cutoff
    )
    base = (
        M.account_id == str(account_id),
        M.direction == "out",
        M.price_cents > 0,
        M.is_unsent.is_(False),
        cutoff_cond,
    )
    paid = or_(M.is_paid.is_(True), M.purchased_at.is_not(None))
    last_paid = (
        select(M.fan_id.label("fan_id"), func.max(created_expr).label("last_paid_at"))
        .where(*base, paid)
        .group_by(M.fan_id)
        .subquery()
    )
    q = (
        select(M.fan_id, func.count())
        .outerjoin(last_paid, M.fan_id == last_paid.c.fan_id)
        .where(
            *base,
            or_(M.is_paid.is_(None), M.is_paid.is_(False)),
            M.purchased_at.is_(None),
            or_(last_paid.c.last_paid_at.is_(None), created_expr > last_paid.c.last_paid_at),
        )
        .group_by(M.fan_id)
    )
    return {int(fid): int(cnt or 0) for fid, cnt in (await s.execute(q)).all()}


async def _keyset_iter(s, base: Any, key: Any, chunk: int):
    last: int | None = None
    while True:
        q = base.order_by(key.asc()).limit(chunk)
        if last is not None:
            q = q.where(key > last)
        part = (await s.execute(q)).all()
        if not part:
            return
        yield part
        if len(part) < chunk:
            return
        last = int(part[-1][0])
        await asyncio.sleep(0)


async def _keyset(s, base: Any, key: Any, chunk: int) -> list[Any]:
    rows: list[Any] = []
    async for part in _keyset_iter(s, base, key, chunk):
        rows.extend(part)
    return rows


async def _snapshot(
    s,
    account_id: str,
    now: datetime,
    *,
    roster_fresh: bool = False,
    fan_ids: list[int] | None = None,
) -> tuple[dict[int, tuple[str | None, str | None, datetime | None, datetime | None, datetime | None]], bool, datetime | None]:
    aid = str(account_id)
    S = SubscriberSnapshot
    is_sqlite = _dialect_name(s) == "sqlite"
    seen_max_expr = _sqlite_norm_dt(S.seen_at) if is_sqlite else S.seen_at
    rows: list[Any] = []
    last: datetime | None = None
    settled = False
    # Verify the crawl watermark did not advance mid-read (concurrent refresh
    # committing under PostgreSQL READ COMMITTED or SQLite autocommit SELECTs).
    for attempt in range(8):
        crawl_before = _coerce_dt((await s.execute(
            select(SubscriberCrawl.crawled_at).where(SubscriberCrawl.account_id == aid)
        )).scalar_one_or_none())
        max_before = None
        if crawl_before is None:
            max_before = _coerce_dt((await s.execute(
                select(func.max(seen_max_expr)).where(S.account_id == aid)
            )).scalar())

        rows = []
        if fan_ids is not None:
            for i in range(0, len(fan_ids), 500):
                chunk = fan_ids[i:i + 500]
                rows.extend((await s.execute(
                    select(
                        S.fan_id, S.seen_at, S.renew_on, S.subscribe_at,
                        S.expired_at, S.resubscribed_at,
                    ).where(S.account_id == aid, S.fan_id.in_(chunk))
                )).all())
            last = crawl_before if crawl_before is not None else max_before
        else:
            rows = await _keyset(
                s,
                select(
                    S.fan_id, S.seen_at, S.renew_on, S.subscribe_at,
                    S.expired_at, S.resubscribed_at,
                ).where(S.account_id == aid),
                S.fan_id,
                _SNAP_CHUNK,
            )
            last = crawl_before if crawl_before is not None else max_before

        crawl_after = _coerce_dt((await s.execute(
            select(SubscriberCrawl.crawled_at).where(SubscriberCrawl.account_id == aid)
        )).scalar_one_or_none())
        if crawl_after == crawl_before:
            if crawl_before is not None:
                settled = True
                break
            max_after = _coerce_dt((await s.execute(
                select(func.max(seen_max_expr)).where(S.account_id == aid)
            )).scalar())
            if max_after == max_before:
                settled = True
                break
        await asyncio.sleep(0.01 if attempt >= 2 else 0)

    if not settled:
        raise SmartListConcurrentError("subscriber roster changed concurrently during read; retry")

    fresh = last is not None and (
        roster_fresh or (now - last).total_seconds() < _SNAPSHOT_MAX_AGE_S
    )

    out: dict[int, tuple[str | None, str | None, datetime | None, datetime | None, datetime | None]] = {}
    for fid, seen, renew_on, sub_at, exp_at, back_at in rows:
        if not fresh:
            out[int(fid)] = (None, None, None, None, back_at)
            continue
        active = _coerce_dt(seen) == last
        renew = None if not active or renew_on is None else ("on" if renew_on else "off")
        out[int(fid)] = ("active" if active else "expired", renew, sub_at, exp_at, back_at)
    return out, fresh, last


def _fan_pushdown(rules_obj: dict, now: datetime, *, is_sqlite: bool = False) -> list[Any]:
    rules = rules_obj.get("rules") or []
    if not rules or str(rules_obj.get("match") or "all").lower() == "any":
        return []
    conds: list[Any] = []
    for r in rules:
        field = r.get("field")
        op = r.get("op")
        val = r.get("value")
        if field == "lifetime_spend":
            if op == ">" and float(val) >= 0:
                conds.append(Fan.lifetime_spend_cents > float(val))
            elif op == ">=" and float(val) > 0:
                conds.append(Fan.lifetime_spend_cents >= float(val))
            elif op == "==" and float(val) > 0:
                conds.append(Fan.lifetime_spend_cents == float(val))
            elif op == "between" and float(val[0]) > 0:
                conds.append(Fan.lifetime_spend_cents.between(float(val[0]), float(val[1])))
        elif field == "last_active_days":
            conds.append(Fan.last_message_received_at.is_not(None))
            if op in ("<", "<=", "==", "between"):
                hi = float(val[1]) if op == "between" else float(val) + (op == "==")
                if 0.0 <= hi <= _MAX_PUSHDOWN_DAYS:
                    conds.append(Fan.last_message_received_at >= now - timedelta(days=hi, seconds=2))
        elif field in _DATE_COL:
            col = _DATE_COL[field]
            conds.append(col.is_not(None))
            if op in ("within_last", "between"):
                hi = float(val[1]) if op == "between" else float(val)
                if 0.0 <= hi <= _MAX_PUSHDOWN_DAYS:
                    conds.append(col >= now - timedelta(days=hi, seconds=2))
        elif field == "has_messaged_us":
            want_yes = (op == "==" and val == "yes") or (op == "!=" and val == "no")
            want_no = (op == "==" and val == "no") or (op == "!=" and val == "yes")
            if want_yes:
                conds.append(Fan.last_message_received_at.is_not(None))
            elif want_no:
                conds.append(Fan.last_message_received_at.is_(None))
        elif field == "unreplied":
            want = str(val or "").lower()
            if (op == "==" and want == "yes") or (op == "!=" and want == "no"):
                conds.append(Fan.last_message_received_at.is_not(None))
                # On SQLite, leave cross-column chronological comparison to Python so
                # equivalent timestamps with different textual encodings never mismatch.
                if not is_sqlite:
                    conds.append(or_(
                        Fan.last_message_sent_at.is_(None),
                        Fan.last_message_received_at > Fan.last_message_sent_at,
                    ))
            elif not is_sqlite and ((op == "==" and want == "no") or (op == "!=" and want == "yes")):
                conds.append(or_(
                    Fan.last_message_received_at.is_(None),
                    and_(
                        Fan.last_message_sent_at.is_not(None),
                        Fan.last_message_received_at <= Fan.last_message_sent_at,
                    ),
                ))
        elif field == "tag" and op == "has":
            conds.extend((Fan.tags.is_not(None), Fan.tags != "", Fan.tags != "[]"))
    return conds


def _effective_status(
    snap_status: str | None,
    row_status: str | None,
    *,
    fresh_roster: bool,
) -> str | None:
    if snap_status is not None:
        return snap_status
    if fresh_roster and isinstance(row_status, str) and row_status.strip().lower() == "active":
        return "expired"
    return row_status


def _normalise_fan(
    row: Any,
    now: datetime,
    recent_spend: dict[int, int],
    facts: dict[str, Any] | None = None,
    sub: tuple[str | None, str | None] = (None, None),
    *,
    fresh_roster: bool = False,
) -> dict[str, Any]:
    try:
        tags = json.loads(row.tags) if row.tags else []
    except Exception:
        tags = []
    recv = _coerce_dt(row.last_message_received_at)
    sent = _coerce_dt(row.last_message_sent_at)
    la: float | None = None
    if recv is not None:
        raw_la = _days_ago(recv, now)
        la = max(0.0, raw_la) if raw_la is not None else None
    unreplied = "yes" if recv is not None and (sent is None or recv > sent) else "no"
    snap_status, renew = sub
    eff_status = _effective_status(snap_status, row.subscription_status, fresh_roster=fresh_roster)
    return {
        "fan_id": int(row.fan_id),
        "lifetime_spend": int(row.lifetime_spend_cents or 0),
        "last_active_days": la,
        "has_messaged_us": "yes" if recv is not None else "no",
        "status": eff_status,
        "renew": renew,
        "unreplied": unreplied,
        "tags": tags if isinstance(tags, list) else [],
        "recent_spend": recent_spend,
        "facts": facts or {},
        "_name": (
            row.custom_nickname
            or row.generated_nickname
            or row.of_display_name
            or row.of_username
            or str(row.fan_id)
        ),
    }


def _build_fan_dict(
    row: Any,
    now: datetime,
    windows: set[int],
    spend_by_window: dict[int, dict[int, int]],
    manual_sent: dict[int, datetime | None],
    ledger: dict[int, dict[str, Any]],
    snap: dict[int, tuple[str | None, str | None, datetime | None, datetime | None, datetime | None]],
    ignored_ppvs: dict[int, int],
    *,
    need_ignored_ppvs: bool,
    need_manual: bool,
    fresh_roster: bool,
) -> dict[str, Any]:
    fid = int(row.fan_id)
    rs = {days: spend_by_window.get(days, {}).get(fid, 0) for days in windows}
    status, renew, sub_at, exp_at, back_at = snap.get(fid, (None, None, None, None, None))
    facts = dict(ledger.get(fid, {}))
    if need_ignored_ppvs:
        facts["ignored_ppvs"] = ignored_ppvs.get(fid, 0)
    facts["last_message_sent_at"] = _days_ago(row.last_message_sent_at, now)
    facts["last_message_received_at"] = _days_ago(row.last_message_received_at, now)
    facts["last_online_at"] = _days_ago(row.last_online_at, now)
    if need_manual:
        facts["last_manual_message_at"] = _days_ago(manual_sent.get(fid), now)
    facts["sub_start"] = _days_ago(sub_at or row.subscribed_at, now)
    facts["expires_at"] = _days_ago(exp_at or row.subscription_expires_at, now)
    facts["resubscribed_at"] = _days_ago(back_at, now)
    last_rev = _coerce_dt(facts.pop(_LAST_REVENUE, None))
    touched = [
        d for d in (last_rev, _coerce_dt(row.last_message_received_at), _coerce_dt(sub_at) or _coerce_dt(row.subscribed_at))
        if d is not None
    ]
    facts["idle_days"] = _days_ago(max(touched), now) if touched else None
    return _normalise_fan(row, now, rs, facts, (status, renew), fresh_roster=fresh_roster)


async def _load_recent_spend(
    s, account_id: str, windows: set[int], now: datetime,
) -> dict[int, dict[int, int]]:
    out: dict[int, dict[int, int]] = {}
    if not windows:
        return out
    is_sqlite = _dialect_name(s) == "sqlite"
    by_fan = literal_column("+transactions.fan_id") if is_sqlite else Transaction.fan_id
    for days in sorted(windows):
        cutoff = now - timedelta(days=days)
        q_rec = (
            select(Transaction.fan_id, func.sum(Transaction.amount_cents))
            .where(
                Transaction.account_id == str(account_id),
                Transaction.fan_id.is_not(None),
                _TRACKED_STATUS_SQL,
                *_tx_time_conds(cutoff, None, is_sqlite=is_sqlite),
            )
            .group_by(by_fan)
        )
        stmt_rec = _WithSqliteIndex(q_rec, "transactions", _TX_COVERING_INDEX) if is_sqlite else q_rec
        rows = (await s.execute(stmt_rec)).all()
        out[days] = {int(fid): int(total or 0) for fid, total in rows}
    return out


def pin_auto_follow_smart_list_uid(
    kind: str,
    payload: dict[str, Any],
    validated_uid: str | None,
) -> dict[str, Any]:
    """Stamp `validated_uid` (from the already-validated `SmartList` row) onto
    `targets.smart_list_uid` when omitted so concurrent ID replacement cannot
    be pinned by a second DB read."""
    if kind != "auto_follow" or not isinstance(payload, dict) or not validated_uid:
        return payload
    targets_raw = payload.get("targets")
    if not isinstance(targets_raw, dict):
        return payload
    existing = targets_raw.get("smart_list_uid")
    if isinstance(existing, str) and existing.strip():
        return payload
    out = dict(payload)
    targets = dict(targets_raw)
    targets["smart_list_uid"] = validated_uid.strip()
    out["targets"] = targets
    return out


async def resolve_rules(
    account_id: str,
    rules: Any,
    *,
    cap: int | None = None,
    preview_limit: int = 0,
    include_ids: bool = True,
    roster_fresh: bool = False,
    allowed_account_ids: Iterable[str] | None = None,
    allow_org_scope: bool = True,
    now: datetime | None = None,
    list_id: int | None = None,
    list_uid: str | None = None,
) -> Resolution:
    """Resolve `rules` for `account_id` with full validation, auth, chunking,
    optional cap enforcement, true total denominator, and accurate preview samples."""
    if not isinstance(account_id, str) or not account_id.strip():
        raise SmartListRuleError("account_id is required")
    if cap is not None:
        if isinstance(cap, bool) or not isinstance(cap, int) or cap < 0:
            raise ValueError("cap must be a non-negative integer")
    if isinstance(preview_limit, bool) or not isinstance(preview_limit, int) or preview_limit < 0:
        raise ValueError("preview_limit must be a non-negative integer")

    aid = account_id
    if now is not None:
        now_utc = subscriber_roster.naive_utc(now)
        if now_utc is None:
            raise ValueError("invalid now timestamp")
    else:
        now_utc = datetime.utcnow()
    clean = await validate_rules_for_account(
        aid,
        rules,
        allowed_account_ids=allowed_account_ids,
        allow_org_scope=allow_org_scope,
    )
    rule_list = clean["rules"]
    org_scoped = rules_use_org_scope(clean)

    async def _hydrate_empty_sample(s, sample_rows: list[Any]) -> tuple[list[PreviewSample], bool, datetime | None]:
        if not sample_rows:
            crawled = _coerce_dt((await s.execute(
                select(SubscriberCrawl.crawled_at).where(SubscriberCrawl.account_id == aid)
            )).scalar_one_or_none())
            fresh = crawled is not None and (
                roster_fresh or (now_utc - crawled).total_seconds() < _SNAPSHOT_MAX_AGE_S
            )
            return [], fresh, crawled
        sample_snap, sample_fresh, crawled = await _snapshot(
            s, aid, now_utc, roster_fresh=roster_fresh,
            fan_ids=[int(r.fan_id) for r in sample_rows],
        )
        items: list[PreviewSample] = []
        for row in sample_rows:
            fid = int(row.fan_id)
            s_status = sample_snap.get(fid, (None, None, None, None, None))[0]
            fdict = _normalise_fan(
                row, now_utc, {}, sub=(s_status, None), fresh_roster=sample_fresh,
            )
            items.append(PreviewSample(
                fan_id=fid,
                name=fdict["_name"],
                lifetime_spend_cents=fdict["lifetime_spend"],
                last_active_days=(
                    None if fdict["last_active_days"] is None
                    else round(fdict["last_active_days"], 1)
                ),
                status=fdict["status"],
            ))
        return items, sample_fresh, crawled

    async with get_session() as s:
        is_sqlite = _dialect_name(s) == "sqlite"
        if not rule_list:
            if preview_limit > 0:
                # Single-query atomic read when total <= preview_limit; otherwise
                # derive count/cap consistently so len(sample) <= count and cap is
                # never bypassed on concurrent inserts.
                fetched = list((await s.execute(
                    select(*_FAN_COLS)
                    .where(Fan.account_id == aid, Fan.fan_id > 0)
                    .order_by(Fan.fan_id.asc())
                    .limit(preview_limit + 1)
                )).all())
                if len(fetched) <= preview_limit:
                    actual_count = len(fetched)
                    over_cap = cap is not None and actual_count > cap
                    sample_out, is_fresh, crawled_at = await _hydrate_empty_sample(s, fetched)
                    return Resolution(
                        account_id=aid,
                        fan_ids=() if (over_cap or not include_ids) else tuple(int(r.fan_id) for r in fetched),
                        count=actual_count,
                        total_fans=actual_count,
                        has_any_fans=actual_count > 0,
                        over_cap=over_cap,
                        roster_fresh=is_fresh,
                        roster_crawled_at=crawled_at,
                        sample=tuple(sample_out),
                        list_id=list_id,
                        list_uid=list_uid,
                        uses_org_scope=org_scoped,
                    )

                sample_rows = fetched[:preview_limit]
                if not include_ids:
                    total = int((await s.execute(
                        select(func.count()).select_from(Fan).where(
                            Fan.account_id == aid, Fan.fan_id > 0,
                        )
                    )).scalar_one() or 0)
                    if total < len(sample_rows):
                        sample_rows = sample_rows[:total]
                    over_cap = cap is not None and total > cap
                    sample_out, is_fresh, crawled_at = await _hydrate_empty_sample(s, sample_rows)
                    return Resolution(
                        account_id=aid,
                        fan_ids=(),
                        count=total,
                        total_fans=total,
                        has_any_fans=total > 0,
                        over_cap=over_cap,
                        roster_fresh=is_fresh,
                        roster_crawled_at=crawled_at,
                        sample=tuple(sample_out),
                        list_id=list_id,
                        list_uid=list_uid,
                        uses_org_scope=org_scoped,
                    )

                collected: list[int] = []
                actual_count = 0
                over_cap = False
                async for part in _keyset_iter(
                    s,
                    select(Fan.fan_id).where(Fan.account_id == aid, Fan.fan_id > 0),
                    Fan.fan_id,
                    _SNAP_CHUNK,
                ):
                    actual_count += len(part)
                    if cap is not None and actual_count > cap:
                        over_cap = True
                        collected.clear()
                    elif not over_cap:
                        collected.extend(int(r[0]) for r in part)
                if actual_count < len(sample_rows):
                    sample_rows = sample_rows[:actual_count]
                sample_out, is_fresh, crawled_at = await _hydrate_empty_sample(s, sample_rows)
                return Resolution(
                    account_id=aid,
                    fan_ids=() if over_cap else tuple(collected),
                    count=actual_count,
                    total_fans=actual_count,
                    has_any_fans=actual_count > 0,
                    over_cap=over_cap,
                    roster_fresh=is_fresh,
                    roster_crawled_at=crawled_at,
                    sample=tuple(sample_out),
                    list_id=list_id,
                    list_uid=list_uid,
                    uses_org_scope=org_scoped,
                )

            total = int((await s.execute(
                select(func.count()).select_from(Fan).where(
                    Fan.account_id == aid, Fan.fan_id > 0,
                )
            )).scalar_one() or 0)
            crawled_at = _coerce_dt((await s.execute(
                select(SubscriberCrawl.crawled_at).where(SubscriberCrawl.account_id == aid)
            )).scalar_one_or_none())
            is_fresh = crawled_at is not None and (
                roster_fresh or (now_utc - crawled_at).total_seconds() < _SNAPSHOT_MAX_AGE_S
            )
            if total == 0:
                return Resolution(
                    account_id=aid, fan_ids=(), count=0, total_fans=0,
                    has_any_fans=False, over_cap=False, roster_fresh=is_fresh,
                    roster_crawled_at=crawled_at, sample=(),
                    list_id=list_id, list_uid=list_uid, uses_org_scope=org_scoped,
                )

            if cap is not None and total > cap:
                return Resolution(
                    account_id=aid, fan_ids=(), count=total, total_fans=total,
                    has_any_fans=True, over_cap=True, roster_fresh=is_fresh,
                    roster_crawled_at=crawled_at, sample=(),
                    list_id=list_id, list_uid=list_uid, uses_org_scope=org_scoped,
                )

            if not include_ids:
                return Resolution(
                    account_id=aid, fan_ids=(), count=total, total_fans=total,
                    has_any_fans=True, over_cap=False, roster_fresh=is_fresh,
                    roster_crawled_at=crawled_at, sample=(),
                    list_id=list_id, list_uid=list_uid, uses_org_scope=org_scoped,
                )

            # Enforce `cap` against the actual collected IDs too so concurrent
            # inserts between COUNT(*) and keyset scan can never bypass cap.
            collected = []
            actual_count = 0
            over_cap = False
            async for part in _keyset_iter(
                s,
                select(Fan.fan_id).where(Fan.account_id == aid, Fan.fan_id > 0),
                Fan.fan_id,
                _SNAP_CHUNK,
            ):
                actual_count += len(part)
                if cap is not None and actual_count > cap:
                    over_cap = True
                    collected.clear()
                elif not over_cap:
                    collected.extend(int(r[0]) for r in part)

            return Resolution(
                account_id=aid,
                fan_ids=() if over_cap else tuple(collected),
                count=actual_count,
                total_fans=actual_count,
                has_any_fans=actual_count > 0,
                over_cap=over_cap,
                roster_fresh=is_fresh,
                roster_crawled_at=crawled_at,
                sample=(),
                list_id=list_id,
                list_uid=list_uid,
                uses_org_scope=org_scoped,
            )

        windows = _windows_in_rules(clean)
        conds = _fan_pushdown(clean, now_utc, is_sqlite=is_sqlite)
        need_snap = uses_subscription_facts(clean)
        need_ignored_ppvs = uses_ignored_ppvs(clean)
        need_manual = any(r.get("field") == "last_manual_message_at" for r in rule_list)

        spend_by_window = await _load_recent_spend(s, aid, windows, now_utc)
        manual_sent: dict[int, datetime | None] = {}
        if need_manual:
            m_ts = _sqlite_norm_dt(Message.created_at) if is_sqlite else Message.created_at
            mrows = (await s.execute(
                select(Message.fan_id, func.max(m_ts))
                .where(
                    Message.account_id == aid,
                    Message.direction == "out",
                    Message.mass_run_id.is_(None),
                    Message.automation_kind.is_(None),
                    Message.is_unsent.is_(False),
                )
                .group_by(Message.fan_id)
            )).all()
            manual_sent = {int(fid): _coerce_dt(ts) for fid, ts in mrows}

        ledger = await _ledger_facts(
            s, aid, rule_list, now_utc, allowed_account_ids=allowed_account_ids,
        )
        if need_snap:
            snap, is_fresh, crawled_at = await _snapshot(
                s, aid, now_utc, roster_fresh=roster_fresh,
            )
        else:
            snap = {}
            crawled_at = _coerce_dt((await s.execute(
                select(SubscriberCrawl.crawled_at).where(SubscriberCrawl.account_id == aid)
            )).scalar_one_or_none())
            is_fresh = crawled_at is not None and (
                roster_fresh or (now_utc - crawled_at).total_seconds() < _SNAPSHOT_MAX_AGE_S
            )
        ignored_ppvs = await _ignored_ppv_counts(s, aid, now_utc) if need_ignored_ppvs else {}

        matched_ids: list[int] = []
        matched_count = 0
        over_cap = False
        scanned_fans = 0
        sample_dicts: list[dict[str, Any]] = []

        base = select(*_FAN_COLS).where(Fan.account_id == aid, Fan.fan_id > 0, *conds)
        async for part in _keyset_iter(s, base, Fan.fan_id, _FAN_CHUNK):
            scanned_fans += len(part)
            chunk_fans = [
                _build_fan_dict(
                    row, now_utc, windows, spend_by_window, manual_sent, ledger, snap,
                    ignored_ppvs, need_ignored_ppvs=need_ignored_ppvs,
                    need_manual=need_manual, fresh_roster=is_fresh,
                )
                for row in part
            ]
            chunk_matched = resolve(clean, chunk_fans)
            if not chunk_matched:
                continue
            matched_set = set(chunk_matched)
            matched_count += len(chunk_matched)
            if cap is not None and matched_count > cap:
                over_cap = True
                matched_ids.clear()
            elif include_ids and not over_cap:
                matched_ids.extend(chunk_matched)
            if preview_limit > 0 and len(sample_dicts) < preview_limit:
                for fdict in chunk_fans:
                    if fdict["fan_id"] in matched_set:
                        sample_dicts.append(fdict)
                        if len(sample_dicts) >= preview_limit:
                            break

        if conds:
            total_fans = int((await s.execute(
                select(func.count()).select_from(Fan).where(
                    Fan.account_id == aid, Fan.fan_id > 0,
                )
            )).scalar_one() or 0)
        else:
            total_fans = scanned_fans

        sample_out = []
        if preview_limit > 0 and sample_dicts:
            sample_snap = snap
            sample_fresh = is_fresh
            if not need_snap:
                sample_snap, sample_fresh, crawled_at = await _snapshot(
                    s, aid, now_utc, roster_fresh=roster_fresh,
                    fan_ids=[f["fan_id"] for f in sample_dicts],
                )
                is_fresh = sample_fresh
            for fdict in sample_dicts:
                fid = fdict["fan_id"]
                status = fdict["status"]
                if not need_snap:
                    s_status = sample_snap.get(fid, (None, None, None, None, None))[0]
                    status = _effective_status(s_status, status, fresh_roster=sample_fresh)
                sample_out.append(PreviewSample(
                    fan_id=fid,
                    name=fdict["_name"],
                    lifetime_spend_cents=fdict["lifetime_spend"],
                    last_active_days=(
                        None if fdict["last_active_days"] is None
                        else round(fdict["last_active_days"], 1)
                    ),
                    status=status,
                ))

        return Resolution(
            account_id=aid,
            fan_ids=() if (over_cap or not include_ids) else tuple(matched_ids),
            count=matched_count,
            total_fans=total_fans,
            has_any_fans=total_fans > 0,
            over_cap=over_cap,
            roster_fresh=is_fresh,
            roster_crawled_at=crawled_at,
            sample=tuple(sample_out),
            list_id=list_id,
            list_uid=list_uid,
            uses_org_scope=org_scoped,
        )


async def resolve_saved(
    account_id: str,
    list_id: int,
    *,
    cap: int | None = None,
    preview_limit: int = 0,
    roster_fresh: bool = False,
    allowed_account_ids: Iterable[str] | None = None,
    allow_org_scope: bool = True,
    expected_uid: str | None = None,
    refuse_match_all: bool = False,
    now: datetime | None = None,
) -> Resolution:
    """Resolve a saved SmartList fail-closed by `(account_id, list_id)`.

    Rejects missing, foreign, deleting, identity-mismatched, corrupt-JSON,
    platform-refused, or unauthorized-org lists, and subscription-based lists
    whose roster is stale (the `fans` fallback is only good enough for a preview).
    """
    aid = str(account_id)
    if allowed_account_ids is not None:
        allowed_set = frozenset(str(x) for x in allowed_account_ids)
        if aid not in allowed_set:
            raise SmartListAccessError("not your account")

    if isinstance(list_id, bool) or not isinstance(list_id, int) or list_id <= 0 or list_id > MAX_INT64:
        raise SmartListNotFoundError("smart list not found")

    async with get_session() as s:
        row = await s.get(SmartList, list_id)
        if (
            row is None
            or row.sync_state == DELETING
            or str(row.account_id) != aid
            or (expected_uid is not None and row.uid != expected_uid)
        ):
            raise SmartListNotFoundError("smart list not found")
        raw_rules = row.rules_json
        row_uid = row.uid

    try:
        parsed = parse_stored_rules(raw_rules)
    except SmartListRuleError as e:
        if not allow_org_scope:
            raise SmartListAccessError("agency scope not permitted for this caller") from e
        if allowed_account_ids is not None:
            async with get_session() as s:
                await org_account_ids(s, aid, allowed_account_ids=allowed_account_ids)
        raise SmartListCorruptError(str(e)) from e
    if refuse_match_all and not parsed["rules"]:
        raise SmartListRuleError(
            "This Smart List has no conditions, so it matches every fan. "
            "Add a condition, or target All fans."
        )

    res = await resolve_rules(
        aid,
        parsed,
        cap=cap,
        preview_limit=preview_limit,
        roster_fresh=roster_fresh,
        allowed_account_ids=allowed_account_ids,
        allow_org_scope=allow_org_scope,
        now=now,
        list_id=list_id,
        list_uid=row_uid,
    )
    if uses_subscription_facts(parsed) and not res.roster_fresh:
        raise SmartListStaleRosterError(
            "subscriber roster is out of date: press Refresh roster in Smart Lists, "
            "then try again"
        )
    return res


async def park_idle_sync_rule(s, account_id: str) -> bool:
    """Park the account's `smart_list_sync` rule inside the caller's transaction
    when zero active lists and zero `deleting` tombstones remain."""
    has_work = (
        select(SmartList.id)
        .where(
            SmartList.account_id == str(account_id),
            or_(SmartList.is_active.is_(True), SmartList.sync_state == DELETING),
        )
        .exists()
    )
    res = await s.execute(
        update(AutomationRule)
        .where(
            AutomationRule.account_id == str(account_id),
            AutomationRule.kind.in_(kind_family("smart_list_sync")),
            AutomationRule.is_enabled.is_(True),
            ~has_work,
        )
        .values(is_enabled=False)
        .execution_options(synchronize_session=False)
    )
    return (res.rowcount or 0) > 0
