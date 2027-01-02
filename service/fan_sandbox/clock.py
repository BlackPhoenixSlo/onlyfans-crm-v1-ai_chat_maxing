"""Process-wide shifted clock and SQLite CURRENT_TIMESTAMP sync for fan_sandbox workers.

Zero service imports at module load time so `install()` runs right after the
read-only meta check and before `guards.install()` and the first service import.
"""
from __future__ import annotations

import copyreg
import datetime as _dt_mod
import math
import sqlite3
import threading
from typing import Any

REAL_DATETIME = _dt_mod.datetime
_REAL_TIMEDELTA = _dt_mod.timedelta
_REAL_TIMEZONE = _dt_mod.timezone

_LOCK = threading.RLock()
_OFFSET_S: float = 0.0


def real_utcnow() -> _dt_mod.datetime:
    return REAL_DATETIME.utcnow()


def _current_utc_real() -> _dt_mod.datetime:
    with _LOCK:
        offset = _OFFSET_S
    return REAL_DATETIME.utcnow() + _REAL_TIMEDELTA(seconds=offset)


class _ShiftedDatetimeMeta(type):
    """Answer `isinstance` / `issubclass` for plain C `datetime` values created
    by SQLAlchemy and compiled libraries while keeping `date` distinct."""

    def __instancecheck__(cls, inst: Any) -> bool:
        return isinstance(inst, REAL_DATETIME)

    def __subclasscheck__(cls, sub: type) -> bool:
        return issubclass(sub, REAL_DATETIME)


class ShiftedDatetime(REAL_DATETIME, metaclass=_ShiftedDatetimeMeta):
    @classmethod
    def _from_real(cls, dt: _dt_mod.datetime) -> "ShiftedDatetime":
        return cls(
            dt.year,
            dt.month,
            dt.day,
            dt.hour,
            dt.minute,
            dt.second,
            dt.microsecond,
            dt.tzinfo,
            fold=dt.fold,
        )

    @classmethod
    def utcnow(cls) -> "ShiftedDatetime":
        return cls._from_real(_current_utc_real())

    @classmethod
    def now(cls, tz: Any = None) -> "ShiftedDatetime":
        # Shift in UTC first, then convert so skipping over a DST transition stays exact.
        shifted_utc = _current_utc_real().replace(tzinfo=_REAL_TIMEZONE.utc)
        if tz is None:
            return cls._from_real(shifted_utc.astimezone().replace(tzinfo=None))
        return cls._from_real(shifted_utc.astimezone(tz))

    @classmethod
    def today(cls) -> "ShiftedDatetime":
        return cls.now()

    @classmethod
    def __get_pydantic_core_schema__(cls, _source_type: Any, _handler: Any) -> Any:
        from pydantic_core import core_schema

        return core_schema.datetime_schema()


def _validate_non_negative(seconds: float, label: str = "seconds") -> float:
    parsed = float(seconds)
    if not math.isfinite(parsed):
        raise ValueError(f"{label} must be finite, got {seconds!r}")
    if parsed < 0.0:
        raise ValueError(f"sandbox clock can only move forward ({label}={parsed})")
    return parsed


def _unpickle_real_datetime(payload: bytes, tzinfo: Any = None) -> _dt_mod.datetime:
    if tzinfo is None:
        return REAL_DATETIME(payload)
    return REAL_DATETIME(payload, tzinfo)


def _reduce_real_datetime(dt: _dt_mod.datetime) -> tuple[Any, tuple[Any, ...]]:
    # Plain C datetime.__reduce_ex__ references global `datetime.datetime`, which
    # fails pickle's identity check once `datetime.datetime` is swapped.
    return (_unpickle_real_datetime, REAL_DATETIME.__reduce_ex__(dt, 4)[1])


def _adapt_shifted_datetime(dt: _dt_mod.datetime) -> str:
    return dt.isoformat(" ")


def install(initial_offset_s: float = 0.0) -> None:
    """Replace `datetime.datetime` process-wide BEFORE importing service code."""
    global _OFFSET_S
    offset = _validate_non_negative(initial_offset_s, "initial_offset_s")
    with _LOCK:
        _OFFSET_S = offset
        copyreg.pickle(REAL_DATETIME, _reduce_real_datetime)
        sqlite3.register_adapter(ShiftedDatetime, _adapt_shifted_datetime)
        _dt_mod.datetime = ShiftedDatetime  # type: ignore[misc]


def utcnow() -> ShiftedDatetime:
    return ShiftedDatetime.utcnow()


def get_offset_s() -> float:
    with _LOCK:
        return _OFFSET_S


def set_offset_s(offset_s: float) -> float:
    global _OFFSET_S
    parsed = _validate_non_negative(offset_s, "offset_s")
    with _LOCK:
        if parsed < _OFFSET_S:
            raise ValueError(
                f"sandbox clock can only move forward ({parsed} < {_OFFSET_S})"
            )
        _OFFSET_S = parsed
        return _OFFSET_S


def _as_naive_utc(dt: _dt_mod.datetime) -> _dt_mod.datetime:
    if dt.tzinfo is not None:
        return dt.astimezone(_REAL_TIMEZONE.utc).replace(tzinfo=None)
    return REAL_DATETIME(
        dt.year,
        dt.month,
        dt.day,
        dt.hour,
        dt.minute,
        dt.second,
        dt.microsecond,
    )


def advance_to(target_utc: _dt_mod.datetime) -> tuple[float, float]:
    """Move the clock forward so `utcnow() >= target_utc`. Never moves backward.
    Returns `(new_offset_s, delta_s)`."""
    global _OFFSET_S
    target = _as_naive_utc(target_utc)
    with _LOCK:
        real_now_dt = REAL_DATETIME.utcnow()
        cur_now_dt = real_now_dt + _REAL_TIMEDELTA(seconds=_OFFSET_S)
        if target <= cur_now_dt:
            return _OFFSET_S, 0.0
        needed = (target - real_now_dt).total_seconds()
        # Guard against IEEE-754 float rounding landing 1us short of target_utc.
        while real_now_dt + _REAL_TIMEDELTA(seconds=needed) < target:
            needed = math.nextafter(needed, math.inf)
        if needed < _OFFSET_S:
            return _OFFSET_S, 0.0
        delta = needed - _OFFSET_S
        _OFFSET_S = needed
        return _OFFSET_S, delta


def format_offset_s(offset_s: float) -> str:
    parsed = _validate_non_negative(offset_s, "offset_s")
    text = f"{parsed:.6f}".rstrip("0").rstrip(".")
    return text or "0"


def _shifted_now_sql_expr() -> str:
    return (
        "datetime('now', printf('+%f seconds', "
        "COALESCE((SELECT CAST(value AS REAL) FROM fan_sandbox_meta "
        "WHERE key = 'clock_offset_s'), 0.0)))"
    )


def install_sqlite_clock_triggers(conn: sqlite3.Connection) -> int:
    """Install idempotent SQLite triggers on every table with `CURRENT_TIMESTAMP`
    server defaults so raw SQL inserts/updates relying on `CURRENT_TIMESTAMP`
    record sandbox time using standard SQLite built-ins (no custom UDF needed)."""
    from db.models import Base

    existing_tables = {
        str(r[0])
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }
    existing_triggers = {
        str(r[0])
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'").fetchall()
    }
    now_expr = _shifted_now_sql_expr()
    offset_pos = (
        "COALESCE((SELECT CAST(value AS REAL) FROM fan_sandbox_meta "
        "WHERE key = 'clock_offset_s'), 0.0) > 0.0"
    )
    created = 0

    for table_name, table in Base.metadata.tables.items():
        if table_name not in existing_tables:
            continue
        ins_name = f"_sb_clk_ins_{table_name}"
        upd_name = f"_sb_clk_upd_{table_name}"
        if ins_name in existing_triggers and upd_name in existing_triggers:
            continue
        ts_cols: list[str] = []
        for col in table.columns:
            sd = col.server_default
            if sd is None:
                continue
            arg_obj = getattr(sd, "arg", None)
            raw_arg = (str(arg_obj) if arg_obj is not None else "").upper()
            if "CURRENT_TIMESTAMP" in raw_arg:
                ts_cols.append(col.name)
        if not ts_cols:
            continue

        when_ins = " OR ".join(f'NEW."{c}" = CURRENT_TIMESTAMP' for c in ts_cols)
        set_ins = ", ".join(
            f'"{c}" = CASE WHEN NEW."{c}" = CURRENT_TIMESTAMP THEN {now_expr} ELSE NEW."{c}" END'
            for c in ts_cols
        )
        if ins_name not in existing_triggers:
            conn.execute(
                f'CREATE TRIGGER IF NOT EXISTS "{ins_name}" '
                f'AFTER INSERT ON "{table_name}" '
                f"FOR EACH ROW WHEN {when_ins} "
                f"BEGIN "
                f'UPDATE "{table_name}" SET {set_ins} '
                f"WHERE rowid = NEW.rowid AND {offset_pos}; "
                f"END;"
            )
            created += 1

        if upd_name not in existing_triggers:
            upd_cols_sql = ", ".join(f'"{c}"' for c in ts_cols)
            conn.execute(
                f'CREATE TRIGGER IF NOT EXISTS "{upd_name}" '
                f'AFTER UPDATE OF {upd_cols_sql} ON "{table_name}" '
                f"FOR EACH ROW WHEN {when_ins} "
                f"BEGIN "
                f'UPDATE "{table_name}" SET {set_ins} '
                f"WHERE rowid = NEW.rowid AND {offset_pos}; "
                f"END;"
            )
            created += 1

    return created
