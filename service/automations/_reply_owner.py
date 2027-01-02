from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import json
import logging
from collections import defaultdict
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from typing import Any, Iterable, NamedTuple

from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from automation_registry import (
    COMPETING_CHAT_KINDS,
    OWNED_CHAT_KINDS,
    SCRIPT_CHAT_KIND,
    canonical_kind,
    kind_family,
)
from db.engine import _is_sqlite, get_session
from db.models import (
    AccountAiConfig,
    AutomationRule,
    ContentOffer,
    PendingOffer,
    ReplyOwnerAssignment,
    ScheduledJob,
    ScriptFanState,
)

log = logging.getLogger("of-relay.automation.reply_owner")

VALID_REPLY_OWNERS = frozenset({"split", "script", "draining", "off"})
RECONCILABLE_ISSUER_KINDS = frozenset({"ai_chatter", "script_chatter"})
# Single canonical offer-status sets shared across dedup, rollback, and reconcile.
LIVE_OFFER_STATUSES = ("open", "superseded")
# Reversed offers remain settleable if a chargeback/dispute later clears.
SETTLABLE_OFFER_STATUSES = ("open", "superseded", "expired", "reversed")

_ADMITTED_RUNS: dict[tuple[str, str], int] = defaultdict(int)
_ADMITTED_EVENTS: dict[tuple[str, str], asyncio.Event] = {}
_TRUSTED_ADMISSION: contextvars.ContextVar[tuple[str, str, int] | None] = (
    contextvars.ContextVar("reply_owner_trusted_admission", default=None)
)


@contextlib.contextmanager
def trusted_admission_context(account_id: str, kind: str, epoch: int | None):
    """Trusted ContextVar set ONLY by `automation_executor.run_once` after admission."""
    if epoch is None:
        yield
        return
    tok = _TRUSTED_ADMISSION.set((str(account_id), canonical_kind(kind), int(epoch)))
    try:
        yield
    finally:
        _TRUSTED_ADMISSION.reset(tok)


def current_trusted_admission(account_id: str, kind: str) -> int | None:
    cur = _TRUSTED_ADMISSION.get()
    if cur is None:
        return None
    aid, k, ep = cur
    if aid == str(account_id) and k == canonical_kind(kind):
        return ep
    return None


async def account_allows_kind_in_session(
    s, account_id: str, kind: str
) -> tuple[bool, int, str]:
    """Read `reply_owner` inside the caller's write-locked session (atomic with mutations)."""
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True, 0, "unmanaged"
    row = await s.get(AccountAiConfig, str(account_id), populate_existing=True)
    if row is None:
        return decide_account_allows(None, 0, canon)
    return decide_account_allows(
        norm_reply_owner(row.reply_owner),
        int(row.reply_epoch or 0),
        canon,
    )


class ReplyOwnerReadError(RuntimeError):
    """Owner state is unknown. A job must retry on this, never be cancelled or
    stamped with a made-up epoch."""


class OwnerState(NamedTuple):
    mode: str | None   # None (legacy) | 'split' | 'script' | 'draining' | 'off'
    epoch: int
    config: dict[str, Any]


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {}
    except (TypeError, ValueError):
        return {}


def norm_reply_owner(raw: str | None) -> str | None:
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if not s:
        return None
    if s in VALID_REPLY_OWNERS:
        return s
    log.error("reply_owner_invalid value=%r — failing closed as 'off'", raw)
    return "off"


def decide_account_allows(
    mode: str | None, epoch: int, kind: str
) -> tuple[bool, int, str]:
    """Pure single-source owner table: may `kind` run under `(mode, epoch)`?"""
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True, 0, "unmanaged"
    if epoch < 0:
        return False, epoch, "reply_owner_read_error"
    if mode is None:
        if canon == SCRIPT_CHAT_KIND:
            return False, epoch, "reply_owner_legacy"
        return True, epoch, "legacy"
    if mode == "script":
        if canon == SCRIPT_CHAT_KIND:
            return True, epoch, "script"
        return False, epoch, "reply_owner_script"
    if mode == "split":
        return True, epoch, "split"
    return False, epoch, f"reply_owner_{mode}"


async def load_owner_state(account_id: str, *, fresh: bool = False) -> OwnerState:
    from automations._common import get_account_ai_config

    try:
        row = await get_account_ai_config(str(account_id), fresh=fresh)
    except Exception:
        log.error("reply_owner_read_failed account=%s — failing closed", account_id, exc_info=True)
        return OwnerState("off", -1, {})
    if row is None:
        return OwnerState(None, 0, {})
    mode = norm_reply_owner(getattr(row, "reply_owner", None))
    epoch = int(getattr(row, "reply_epoch", 0) or 0)
    cfg = _parse_json_dict(getattr(row, "script_chatter_config_json", None))
    return OwnerState(mode, epoch, cfg)


async def load_known_owner_state(account_id: str) -> OwnerState:
    """Fresh owner state, raising `ReplyOwnerReadError` when it cannot be read."""
    st = await load_owner_state(account_id, fresh=True)
    if st.epoch < 0:
        raise ReplyOwnerReadError(f"reply_owner unreadable account={account_id}")
    return st


def _split_params(cfg: dict[str, Any]) -> tuple[str, set[int] | None, float]:
    """Return (experiment_id, pilot_allowlist_or_None, split_ratio).

    An explicit `pilot_allowlist: []` returns `set()` (NOT None), keeping 100% of
    fans in control instead of flipping to a hash split.
    """
    exp_id = str(cfg.get("experiment_id") or "default").strip() or "default"
    allow: set[int] | None = None
    if "pilot_allowlist" in cfg and cfg["pilot_allowlist"] is not None:
        allow = set()
        raw_allow = cfg["pilot_allowlist"]
        if isinstance(raw_allow, (list, tuple, set)):
            for x in raw_allow:
                if isinstance(x, bool):
                    continue
                try:
                    allow.add(int(x))
                except (TypeError, ValueError):
                    pass
    try:
        # Default 0.0 unless explicitly configured so an unconfigured split never enrolls blindly.
        ratio = float(cfg.get("split_ratio", 0.0))
    except (TypeError, ValueError):
        ratio = 0.0
    ratio = min(1.0, max(0.0, ratio))
    return exp_id, allow, ratio


def compute_split_arm(
    cfg: dict[str, Any], account_id: str, fan_id: int
) -> tuple[str, str, str]:
    """Pure deterministic arm computation → (experiment_id, arm, cohort)."""
    exp_id, allow, ratio = _split_params(cfg)
    fid = int(fan_id)
    if allow is not None:
        return exp_id, ("script" if fid in allow else "control"), "pilot"
    digest = hashlib.sha256(f"{exp_id}:{account_id}:{fid}".encode("utf-8")).digest()
    bucket = int.from_bytes(digest[:4], "big") % 10_000
    arm = "script" if bucket < int(round(ratio * 10_000)) else "control"
    return exp_id, arm, "split"


_SPLIT_BATCH_SIZE = 400


async def _ensure_split_arms(
    account_id: str,
    fan_ids: Iterable[int],
    cfg: dict[str, Any],
    *,
    assign: bool = True,
    strict: bool = False,
) -> dict[int, str]:
    """Fetch sticky split arms for `fan_ids`, chunking SELECT and INSERT to stay
    well below SQLite's bind-variable ceiling (32,766) on large account sweeps."""
    ids = list(dict.fromkeys(int(f) for f in fan_ids))
    if not ids:
        return {}
    aid = str(account_id)
    exp_id, _allow, _ratio = _split_params(cfg)
    arms: dict[int, str] = {}
    try:
        async with get_session() as s:
            for i in range(0, len(ids), _SPLIT_BATCH_SIZE):
                chunk = ids[i:i + _SPLIT_BATCH_SIZE]
                rows = (await s.execute(
                    select(ReplyOwnerAssignment.fan_id, ReplyOwnerAssignment.arm).where(
                        ReplyOwnerAssignment.experiment_id == exp_id,
                        ReplyOwnerAssignment.account_id == aid,
                        ReplyOwnerAssignment.fan_id.in_(chunk),
                    )
                )).all()
                for fid, arm in rows:
                    arms[int(fid)] = str(arm)
            missing = [fid for fid in ids if fid not in arms]
            if missing and assign:
                now = datetime.utcnow()
                for i in range(0, len(missing), _SPLIT_BATCH_SIZE):
                    chunk = missing[i:i + _SPLIT_BATCH_SIZE]
                    to_insert = []
                    for fid in chunk:
                        _e, arm, cohort = compute_split_arm(cfg, aid, fid)
                        to_insert.append({
                            "experiment_id": exp_id,
                            "account_id": aid,
                            "fan_id": fid,
                            "arm": arm,
                            "cohort": cohort,
                            "assigned_at": now,
                        })
                    await s.execute(
                        sqlite_insert(ReplyOwnerAssignment)
                        .values(to_insert)
                        .on_conflict_do_nothing(
                            index_elements=["experiment_id", "account_id", "fan_id"]
                        )
                    )
                    rows2 = (await s.execute(
                        select(ReplyOwnerAssignment.fan_id, ReplyOwnerAssignment.arm).where(
                            ReplyOwnerAssignment.experiment_id == exp_id,
                            ReplyOwnerAssignment.account_id == aid,
                            ReplyOwnerAssignment.fan_id.in_(chunk),
                        )
                    )).all()
                    for fid, arm in rows2:
                        arms[int(fid)] = str(arm)
        return arms
    except Exception as exc:
        log.error("split_arms_failed account=%s — failing closed", aid, exc_info=True)
        if strict:
            raise ReplyOwnerReadError(f"split assignment unreadable account={aid}") from exc
        return {}


async def get_or_assign_split_arm(
    account_id: str,
    fan_id: int,
    cfg: dict[str, Any],
    *,
    assign: bool = True,
) -> str | None:
    arms = await _ensure_split_arms(account_id, [int(fan_id)], cfg, assign=assign)
    return arms.get(int(fan_id))


async def owner_for_fan(
    account_id: str,
    fan_id: int,
    *,
    fresh: bool = False,
    assign: bool = True,
    state: OwnerState | None = None,
) -> tuple[str, int]:
    """Return (effective_bucket, epoch) where bucket is 'legacy' | 'script' | 'none'."""
    st = state if state is not None else await load_owner_state(account_id, fresh=fresh)
    if st.epoch < 0 or st.mode in ("draining", "off"):
        return "none", st.epoch
    if st.mode is None:
        return "legacy", st.epoch
    if st.mode == "script":
        return "script", st.epoch
    if st.mode == "split":
        arm = await get_or_assign_split_arm(account_id, fan_id, st.config, assign=assign)
        if arm == "script":
            return "script", st.epoch
        if arm == "control":
            return "legacy", st.epoch
        return "none", st.epoch
    return "none", st.epoch


async def account_allows_kind(
    account_id: str,
    kind: str,
    *,
    fresh: bool = False,
    state: OwnerState | None = None,
) -> tuple[bool, int, str]:
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True, 0, "unmanaged"
    st = state if state is not None else await load_owner_state(account_id, fresh=fresh)
    return decide_account_allows(st.mode, st.epoch, canon)


async def kind_allowed_for_fan(
    account_id: str,
    kind: str,
    fan_id: int,
    *,
    fresh: bool = False,
    assign: bool = True,
    state: OwnerState | None = None,
) -> bool:
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True
    bucket, _epoch = await owner_for_fan(
        account_id, fan_id, fresh=fresh, assign=assign, state=state
    )
    if bucket == "none":
        return False
    if canon == SCRIPT_CHAT_KIND:
        return bucket == "script"
    return bucket == "legacy"


async def still_owns_fan(
    account_id: str,
    kind: str,
    fan_id: int,
    *,
    admitted_epoch: int | None = None,
) -> bool:
    """Fresh pre-send ownership & epoch recheck (called under lease immediately before wire write)."""
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True
    st = await load_owner_state(account_id, fresh=True)
    if st.epoch < 0:
        return False
    if admitted_epoch is not None and st.epoch != admitted_epoch:
        return False
    return await kind_allowed_for_fan(
        account_id, canon, fan_id, fresh=True, assign=False, state=st
    )


async def filter_fans_for_kind(
    account_id: str,
    kind: str,
    fan_ids: Iterable[int],
    *,
    fresh: bool = False,
    assign: bool = True,
    state: OwnerState | None = None,
    strict: bool = False,
) -> list[int]:
    """`assign=False` (dry runs) routes an unassigned fan by the arm he would get,
    without storing it. `strict` raises `ReplyOwnerReadError` when the split cannot be
    read, instead of returning nobody."""
    ids = [int(f) for f in fan_ids]
    canon = canonical_kind(kind)
    if not ids or canon not in OWNED_CHAT_KINDS:
        return ids
    st = state if state is not None else await load_owner_state(account_id, fresh=fresh)
    if st.epoch < 0 or st.mode in ("draining", "off"):
        return []
    if st.mode is None:
        return [] if canon == SCRIPT_CHAT_KIND else ids
    if st.mode == "script":
        return ids if canon == SCRIPT_CHAT_KIND else []
    if st.mode != "split":
        return []

    want_arm = "script" if canon == SCRIPT_CHAT_KIND else "control"
    arms = await _ensure_split_arms(account_id, ids, st.config, assign=assign, strict=strict)
    if not assign:
        arms = {fid: compute_split_arm(st.config, account_id, fid)[1] for fid in ids} | arms
    return [fid for fid in ids if arms.get(fid) == want_arm]


async def stamp_job_payload(
    account_id: str, kind: str, payload: dict[str, Any] | None
) -> dict[str, Any]:
    """Attach `_reply_epoch` / `_reply_owner` when an account uses reply_owner or script_chatter.

    Untouched legacy accounts (`reply_owner=NULL`, `reply_epoch=0`) stay byte-identical.
    """
    out = dict(payload or {})
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return out
    st = await load_known_owner_state(account_id)
    if st.mode is None and st.epoch == 0 and canon != SCRIPT_CHAT_KIND:
        return out
    if "_reply_epoch" not in out:
        out["_reply_epoch"] = st.epoch
    if "_reply_owner" not in out:
        out["_reply_owner"] = st.mode
    return out


def _safe_id_list(raw: Any) -> list[int] | None:
    """Coerce payload scope value safely (list/set/tuple/scalar int). Returns None if malformed."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return [int(raw)]
    if isinstance(raw, (list, tuple, set)):
        out: list[int] = []
        for x in raw:
            if isinstance(x, bool):
                continue
            try:
                out.append(int(x))
            except (TypeError, ValueError):
                return None
        return out
    return None


async def validate_job_admission(
    account_id: str,
    kind: str,
    payload: dict[str, Any] | None,
) -> tuple[bool, str | None, dict[str, Any]]:
    """Single owner/epoch/scope admission gate. Stamps `_admitted_epoch` on approval.

    Returns (allowed, skip_reason, sanitized_payload). Never raises on malformed IDs;
    raises `ReplyOwnerReadError` when the owner state or the split cannot be read.
    """
    p = dict(payload or {})
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        return True, None, p

    st = await load_known_owner_state(account_id)

    stamped_epoch = p.get("_reply_epoch")
    if stamped_epoch is not None:
        try:
            if int(stamped_epoch) != st.epoch:
                return False, "stale_reply_epoch", p
        except (TypeError, ValueError):
            return False, "stale_reply_epoch", p

    # Issuer-only reconciliation (settling owed legacy/script offers after drain/switch)
    # is restricted strictly to offer-issuing engines and still obeys epoch validation.
    reconcile_issuer = p.get("_reconcile_issuer")
    if reconcile_issuer is not None:
        rec_canon = canonical_kind(str(reconcile_issuer))
        if rec_canon not in RECONCILABLE_ISSUER_KINDS or rec_canon != canon:
            return False, "reconcile_issuer_mismatch", p
        p["_admitted_epoch"] = st.epoch
        return True, None, p

    allowed, _ep, why = decide_account_allows(st.mode, st.epoch, canon)
    if not allowed:
        return False, why, p

    if st.mode == "split":
        # A rule saved with `only_fan_ids: []` means "no scope", as it does for
        # legacy accounts. Every engine still filters its sweep per owner.
        if isinstance(p.get("only_fan_ids"), (list, tuple, set)) and not p["only_fan_ids"]:
            del p["only_fan_ids"]
        raw_only = p.get("only_fan_ids")
        if raw_only is not None:
            ids = _safe_id_list(raw_only)
            if ids is None:
                return False, "malformed_scope", p
            if not ids:
                return False, "empty_owner_scope", p
            kept = await filter_fans_for_kind(
                account_id, canon, ids, fresh=True, assign=True, state=st, strict=True
            )
            if not kept:
                return False, "empty_owner_scope", p
            p["only_fan_ids"] = kept

        raw_force = p.get("force_ids")
        if raw_force is not None:
            fids = _safe_id_list(raw_force)
            if fids is None:
                return False, "malformed_scope", p
            if not fids:
                # In split mode, an explicitly empty `force_ids: []` must NOT
                # fall through to an unrestricted watcher/sweep (legacy `mode=None`
                # still preserves its existing behavior because this branch only
                # runs under `st.mode == "split"`).
                if p.get("only_fan_ids") is None:
                    return False, "empty_owner_scope", p
            else:
                kept_force = await filter_fans_for_kind(
                    account_id, canon, fids, fresh=True, assign=True, state=st, strict=True
                )
                if not kept_force and p.get("only_fan_ids") is None:
                    return False, "forced_owner_conflict", p
                p["force_ids"] = kept_force

    p["_admitted_epoch"] = st.epoch
    return True, None, p


def inflight_admitted_count(account_id: str, kind: str | None = None) -> int:
    aid = str(account_id)
    if kind is not None:
        return _ADMITTED_RUNS.get((aid, canonical_kind(kind)), 0)
    return sum(cnt for (a, _k), cnt in _ADMITTED_RUNS.items() if a == aid)


@asynccontextmanager
async def track_admitted_run(account_id: str, kind: str):
    canon = canonical_kind(kind)
    if canon not in OWNED_CHAT_KINDS:
        yield
        return
    key = (str(account_id), canon)
    _ADMITTED_RUNS[key] += 1
    ev = _ADMITTED_EVENTS.get(key)
    if ev is not None:
        ev.clear()
    try:
        yield
    finally:
        _ADMITTED_RUNS[key] = max(0, _ADMITTED_RUNS[key] - 1)
        if _ADMITTED_RUNS[key] == 0:
            ev = _ADMITTED_EVENTS.pop(key, None)
            if ev is not None:
                ev.set()


async def wait_for_inflight_drain(account_id: str, *, timeout_s: float = 5.0) -> bool:
    aid = str(account_id)
    deadline = asyncio.get_running_loop().time() + max(0.0, timeout_s)
    while inflight_admitted_count(aid) > 0:
        remaining = deadline - asyncio.get_running_loop().time()
        if remaining <= 0:
            return False
        waiters = []
        for (a, k), cnt in list(_ADMITTED_RUNS.items()):
            if a == aid and cnt > 0:
                ev = _ADMITTED_EVENTS.setdefault((a, k), asyncio.Event())
                waiters.append(asyncio.create_task(ev.wait()))
        if not waiters:
            return True
        done, pending = await asyncio.wait(waiters, timeout=remaining)
        for t in pending:
            t.cancel()
        if not done:
            return inflight_admitted_count(aid) == 0
    return True


async def _open_offers_count_in_session(s, account_id: str, issuer_kind: str) -> int:
    aid = str(account_id)
    canon = canonical_kind(issuer_kind)
    if canon == "ai_chatter":
        rows = (await s.execute(
            select(ContentOffer.id).where(
                ContentOffer.account_id == aid,
                ContentOffer.status == "open",
                (ContentOffer.issuer_kind.is_(None) | (ContentOffer.issuer_kind == "ai_chatter")),
            )
        )).all()
    else:
        rows = (await s.execute(
            select(ContentOffer.id).where(
                ContentOffer.account_id == aid,
                ContentOffer.status.in_(LIVE_OFFER_STATUSES),
                ContentOffer.issuer_kind == canon,
            )
        )).all()
    return len(rows)


async def has_open_offers_for_issuer(account_id: str, issuer_kind: str) -> int:
    async with get_session() as s:
        return await _open_offers_count_in_session(s, account_id, issuer_kind)


async def _owed_p15_count_in_session(s, account_id: str) -> int:
    from . import _script_fsm as _fsm
    aid = str(account_id)
    rows = (await s.execute(
        select(ScriptFanState.state_json).where(
            ScriptFanState.account_id == aid,
            ScriptFanState.state_json.is_not(None),
        )
    )).scalars().all()
    cnt = 0
    for raw in rows:
        if not raw or "p15_owed" not in raw:
            continue
        try:
            blob = json.loads(raw)
        except (TypeError, ValueError):
            continue
        cnt += len(_fsm.owed_ids_from_blob(blob))
    return cnt


def _is_preserved_paid_obligation_job(kind: str, payload_json: str | None) -> bool:
    if canonical_kind(kind) != SCRIPT_CHAT_KIND or not payload_json:
        return False
    try:
        pl = json.loads(payload_json)
    except (TypeError, ValueError):
        return False
    return (
        isinstance(pl, dict)
        and pl.get("timer") == "p15_bonus"
        and pl.get("_reconcile_issuer") == SCRIPT_CHAT_KIND
    )


async def apply_owner_transition_in_session(
    s,
    account_id: str,
    target_owner: str | None,
    *,
    config_patch: dict[str, Any] | None = None,
    sync_rules: bool = True,
    allow_open_script_rollback: bool = False,
    min_epoch: int = 0,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Transactional core shared by `switch_reply_owner` and `settings_transfer_api`.

    Caller MUST hold the write lock (e.g. BEGIN IMMEDIATE on SQLite). Never moves
    `reply_epoch` backwards, checks open script offers inside the transaction,
    preserves/restores parked legacy rules, cancels outgoing jobs, clears
    PendingOffers, and enqueues issuer-only reconciliation when outgoing issuers
    still have open offers.
    """
    from automation_rules_api import ensure_kind_rule

    aid = str(account_id)
    target = None if target_owner in (None, "") else str(target_owner).strip().lower()
    if target is not None and target not in VALID_REPLY_OWNERS:
        raise ValueError(f"invalid reply_owner: {target_owner!r}")

    if target is None and not allow_open_script_rollback:
        from ._script_reconcile import blocking_script_offers_in_session
        open_script = await blocking_script_offers_in_session(s, aid)
        owed_p15 = await _owed_p15_count_in_session(s, aid)
        if open_script > 0 or owed_p15 > 0:
            raise ValueError(
                f"cannot rollback to legacy while {open_script} script_chatter offer(s) "
                f"and {owed_p15} owed P15 bonus delivery(s) remain open; "
                "drain and settle owed deliveries first"
            )

    now = now or datetime.utcnow()
    # populate_existing ensures we never read a pre-lock cached identity-map copy.
    row = await s.get(AccountAiConfig, aid, populate_existing=True)
    prev_owner = norm_reply_owner(getattr(row, "reply_owner", None)) if row is not None else None
    prev_epoch = int(getattr(row, "reply_epoch", 0) or 0) if row is not None else 0
    new_epoch = max(prev_epoch, int(min_epoch or 0)) + 1

    cur_cfg = _parse_json_dict(getattr(row, "script_chatter_config_json", None) if row else None)
    if config_patch:
        cur_cfg.update(config_patch)

    # Track exact rule IDs (plus their kinds for deleted/recreated fallback)
    # parked by transitions so rollback / script->split restores ONLY the rules
    # that were originally enabled, while still recovering if a rule was deleted
    # and recreated via settings restore.
    parked_rule_ids: list[int] = [
        int(rid) for rid in (cur_cfg.get("_parked_rule_ids") or [])
        if isinstance(rid, int) and not isinstance(rid, bool)
    ]
    parked_rule_kinds: dict[str, str] = {
        str(k): canonical_kind(str(v))
        for k, v in (cur_cfg.get("_parked_rule_kinds") or {}).items()
        if canonical_kind(str(v)) in COMPETING_CHAT_KINDS
    }
    parked_before_kinds: list[str] = [
        str(k) for k in (cur_cfg.get("_parked_rules") or [])
        if canonical_kind(str(k)) in COMPETING_CHAT_KINDS
    ]

    # Every transition bumps `reply_epoch`, which invalidates ALL pre-bump
    # stamped owned-chat pending jobs (`stale_reply_epoch`). Cancel pending jobs
    # across ALL OWNED_CHAT_KINDS so no stale-epoch pending job can survive and
    # suppress a fresh inbound dispatch via `imminent_pending_job` dedup.
    outgoing_family: list[str] = []
    for k in OWNED_CHAT_KINDS:
        outgoing_family.extend(kind_family(k))

    cancelled_jobs = 0
    if outgoing_family:
        pending_rows = (await s.execute(
            select(ScheduledJob.id, ScheduledJob.kind, ScheduledJob.payload_json).where(
                ScheduledJob.account_id == aid,
                ScheduledJob.kind.in_(outgoing_family),
                ScheduledJob.status == "pending",
            )
        )).all()
        cancel_ids = [
            int(jid) for jid, jkind, jpl in pending_rows
            if not _is_preserved_paid_obligation_job(str(jkind), jpl)
        ]
        if cancel_ids:
            res = await s.execute(
                update(ScheduledJob)
                .where(ScheduledJob.id.in_(cancel_ids))
                .values(status="cancelled", last_error=f"reply_owner_switch:{target or 'legacy'}")
            )
            cancelled_jobs = int(res.rowcount or 0)

    cleared_pending = 0
    if target in ("script", "draining", "off"):
        res_p = await s.execute(
            delete(PendingOffer).where(PendingOffer.account_id == aid)
        )
        cleared_pending = int(res_p.rowcount or 0)

    rule_actions: dict[str, str] = {}
    if sync_rules:
        if target in ("script", "draining", "off"):
            # Snapshot exact enabled competing rule IDs before parking them.
            enabled_rows = (await s.execute(
                select(AutomationRule.id, AutomationRule.kind).where(
                    AutomationRule.account_id == aid,
                    AutomationRule.is_enabled.is_(True),
                )
            )).all()
            newly_parked = [
                (int(rid), canonical_kind(rk)) for rid, rk in enabled_rows
                if canonical_kind(rk) in COMPETING_CHAT_KINDS
            ]
            if newly_parked:
                parked_rule_ids = sorted(set(parked_rule_ids) | {rid for rid, _ in newly_parked})
                for rid, rk in newly_parked:
                    parked_rule_kinds[str(rid)] = rk
                cur_cfg["_parked_rule_ids"] = parked_rule_ids
                cur_cfg["_parked_rule_kinds"] = parked_rule_kinds
                cur_cfg.setdefault("_parked_at", now.isoformat())
                cur_cfg.pop("_parked_rules", None)

        async def _restore_parked_rules() -> None:
            parked_at_dt: datetime | None = None
            raw_pa = cur_cfg.get("_parked_at")
            if raw_pa:
                try:
                    parked_at_dt = datetime.fromisoformat(str(raw_pa))
                except ValueError:
                    parked_at_dt = None
            if parked_rule_ids:
                rows_to_restore = (await s.execute(
                    select(AutomationRule).where(
                        AutomationRule.account_id == aid,
                        AutomationRule.id.in_(parked_rule_ids),
                    )
                )).scalars().all()
                restored_ids: set[int] = set()
                restored_kinds: set[str] = set()
                for r_obj in rows_to_restore:
                    rk = canonical_kind(r_obj.kind)
                    if rk in COMPETING_CHAT_KINDS:
                        r_obj.is_enabled = True
                        restored_ids.add(int(r_obj.id))
                        restored_kinds.add(rk)
                        rule_actions[rk] = "restored"
                # If a parked rule ID was deleted & recreated AFTER parking (e.g.
                # settings restore), re-enable that replacement row ONLY; never
                # synthesize a deleted rule or enable an older disabled sibling.
                missing_ids = [rid for rid in parked_rule_ids if rid not in restored_ids]
                for rid in missing_ids:
                    mk = parked_rule_kinds.get(str(rid))
                    if mk and mk not in restored_kinds and parked_at_dt is not None:
                        repl = (await s.execute(
                            select(AutomationRule).where(
                                AutomationRule.account_id == aid,
                                AutomationRule.kind.in_(kind_family(mk)),
                                AutomationRule.is_enabled.is_(False),
                                AutomationRule.created_at >= parked_at_dt,
                            ).order_by(AutomationRule.id.asc()).limit(1)
                        )).scalar_one_or_none()
                        if repl is not None:
                            repl.is_enabled = True
                            rule_actions[mk] = "restored_replacement"
                            restored_kinds.add(mk)
                            continue
                    log.warning("parked_rule_id_missing account=%s rule_id=%s", aid, rid)
            elif parked_before_kinds:
                for k in parked_before_kinds:
                    rule_actions[k] = await ensure_kind_rule(s, aid, k, enable=True)
            cur_cfg.pop("_parked_rule_ids", None)
            cur_cfg.pop("_parked_rule_kinds", None)
            cur_cfg.pop("_parked_at", None)
            cur_cfg.pop("_parked_rules", None)

        if target == "script":
            rule_actions["script_chatter"] = await ensure_kind_rule(s, aid, "script_chatter", enable=True)
            for k in sorted(COMPETING_CHAT_KINDS):
                rule_actions[k] = await ensure_kind_rule(s, aid, k, enable=False)
        elif target == "split":
            rule_actions["script_chatter"] = await ensure_kind_rule(s, aid, "script_chatter", enable=True)
            await _restore_parked_rules()
        elif target in ("draining", "off"):
            for k in sorted(OWNED_CHAT_KINDS):
                rule_actions[k] = await ensure_kind_rule(s, aid, k, enable=False)
        elif target is None:
            rule_actions["script_chatter"] = await ensure_kind_rule(s, aid, "script_chatter", enable=False)
            await _restore_parked_rules()

    cfg_json = (
        json.dumps(cur_cfg)
        if (cur_cfg or config_patch is not None or (row and row.script_chatter_config_json))
        else None
    )
    values: dict[str, Any] = {
        "reply_owner": target,
        "reply_epoch": new_epoch,
        "updated_at": now,
    }
    if cfg_json is not None:
        values["script_chatter_config_json"] = cfg_json
    await s.execute(
        sqlite_insert(AccountAiConfig)
        .values(account_id=aid, utc_offset=0, **values)
        .on_conflict_do_update(index_elements=["account_id"], set_=values)
    )

    # Enqueue issuer-only reconciliation for any outgoing offer issuer that still
    # has open offers so owed deliveries settle cleanly without opening normal chat.
    reconcile_queued: list[str] = []
    for issuer in sorted(RECONCILABLE_ISSUER_KINDS):
        ok_now, _ep, _why = decide_account_allows(target, new_epoch, issuer)
        needs_rec = await _open_offers_count_in_session(s, aid, issuer) > 0
        if not needs_rec and issuer == SCRIPT_CHAT_KIND:
            needs_rec = await _owed_p15_count_in_session(s, aid) > 0
        if not ok_now and needs_rec:
            s.add(ScheduledJob(
                account_id=aid,
                kind=issuer,
                payload_json=json.dumps({
                    "_reconcile_issuer": issuer,
                    "_reply_epoch": new_epoch,
                    "_reply_owner": target,
                }),
                run_at=now,
                status="pending",
            ))
            reconcile_queued.append(issuer)

    return {
        "account_id": aid,
        "prev_owner": prev_owner,
        "reply_owner": target,
        "reply_epoch": new_epoch,
        "cancelled_jobs": cancelled_jobs,
        "cleared_pending_offers": cleared_pending,
        "rule_actions": rule_actions,
        "reconcile_queued": reconcile_queued,
    }


async def switch_reply_owner(
    account_id: str,
    target_owner: str | None,
    *,
    config_patch: dict[str, Any] | None = None,
    sync_rules: bool = True,
    wait_inflight_s: float = 0.0,
    allow_open_script_rollback: bool = False,
) -> dict[str, Any]:
    """Atomically transition AccountAiConfig.reply_owner under BEGIN IMMEDIATE."""
    from automations._common import _RUN_AI_CONFIG_CACHE

    aid = str(account_id)
    async with get_session() as s:
        if _is_sqlite:
            await s.execute(text("BEGIN IMMEDIATE"))
        out = await apply_owner_transition_in_session(
            s,
            aid,
            target_owner,
            config_patch=config_patch,
            sync_rules=sync_rules,
            allow_open_script_rollback=allow_open_script_rollback,
        )

    cache = _RUN_AI_CONFIG_CACHE.get()
    if cache is not None:
        cache.pop(aid, None)

    if wait_inflight_s > 0:
        drained = await wait_for_inflight_drain(aid, timeout_s=wait_inflight_s)
    else:
        drained = inflight_admitted_count(aid) == 0
    out["inflight_drained"] = drained
    return out


async def maybe_enqueue_script_offer_reconcile(
    account_id: str,
    fan_id: int,
    message_id: int | None = None,
) -> bool:
    """When a PPV payment lands for an open/superseded `script_chatter` offer,
    enqueue an immediate issuer-only reconciliation job so P1 starts without
    waiting for a 60s sweep AND draining/rollback offers settle post-switch.

    Zero overhead for legacy `reply_owner=NULL` accounts (single indexed lookup).
    """
    aid, fid = str(account_id), int(fan_id)
    now = datetime.utcnow()
    async with get_session() as s:
        q = select(ContentOffer.id).where(
            ContentOffer.account_id == aid,
            ContentOffer.fan_id == fid,
            ContentOffer.issuer_kind == SCRIPT_CHAT_KIND,
            ContentOffer.status.in_(SETTLABLE_OFFER_STATUSES),
        )
        if message_id is not None:
            q = q.where(ContentOffer.offer_message_id == int(message_id))
        hit = (await s.execute(q.limit(1))).first()
        if hit is None:
            return False

        # Dedup if an identical issuer reconcile job for this fan is already pending.
        pending = (await s.execute(
            select(ScheduledJob.payload_json).where(
                ScheduledJob.account_id == aid,
                ScheduledJob.kind == SCRIPT_CHAT_KIND,
                ScheduledJob.status == "pending",
                ScheduledJob.run_at <= now + timedelta(seconds=15),
            ).limit(20)
        )).scalars().all()
        for raw_pl in pending:
            try:
                pl = json.loads(raw_pl or "{}")
            except (TypeError, ValueError):
                continue
            if pl.get("_reconcile_issuer") != SCRIPT_CHAT_KIND:
                continue
            only = pl.get("only_fan_ids")
            if not only or fid in {int(x) for x in only}:
                return False

        cfg_row = await s.get(AccountAiConfig, aid)
        owner = norm_reply_owner(cfg_row.reply_owner) if cfg_row is not None else None
        epoch = int(cfg_row.reply_epoch or 0) if cfg_row is not None else 0
        s.add(ScheduledJob(
            account_id=aid,
            kind=SCRIPT_CHAT_KIND,
            payload_json=json.dumps({
                "only_fan_ids": [fid],
                "_reconcile_issuer": SCRIPT_CHAT_KIND,
                "_reply_epoch": epoch,
                "_reply_owner": owner,
            }),
            run_at=now,
            status="pending",
        ))
    try:
        import automation_executor as _ax
        _ax.wake_supervisor()
    except Exception:
        pass
    return True
