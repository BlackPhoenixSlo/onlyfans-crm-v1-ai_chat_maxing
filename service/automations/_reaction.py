"""His positive reaction on our latest burst, answered as a turn of his own (#24).

The relay's transcoder writes it into `fans.custom_fields`, ai_chatter reads it.
Both, and the Jev criteria that name a label, take every constant from here."""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select

from db.engine import get_session
from db.models import Fan

from .fan_state import fan_state, put_fan_state, set_fan_state

KEY = "_msg_reaction"
MAX_AGE = timedelta(hours=48)
LABELS: dict[str, str] = {
    "like": "[he liked your last message ❤️]",
    "heart_eyes": "[he reacted 😍 to your last message]",
    "thumb_up": "[he reacted 👍 to your last message]",
    "tongue": "[he reacted 😛 to your last message]",
    "wow": "[he reacted 😮 to your last message]",
}
POSITIVE = frozenset(LABELS)


def read(fan) -> dict[str, Any]:
    return fan_state(fan, KEY)


async def write(account_id: str, fan_id: int, state: dict[str, Any]) -> None:
    await set_fan_state(account_id, fan_id, KEY, state)


async def mark_attempted(account_id: str, fan_id: int, fan, now: datetime) -> None:
    """A paid draft answered this reaction, sent or not: it is not a turn again.

    Only the reaction `fan` was loaded with: one that landed since is a new turn,
    so the row is re-read and compared in the same transaction."""
    await _stamp(account_id, fan_id, fan, now)


async def clear_attempted(account_id: str, fan_id: int, fan) -> None:
    """Take `mark_attempted` back: the draft was parked, its wake answers it."""
    await _stamp(account_id, fan_id, fan, None)


async def _stamp(account_id: str, fan_id: int, fan, now: datetime | None) -> None:
    msg_id = read(fan).get("msg_id")
    if not msg_id:
        return
    async with get_session() as s:
        row = (await s.execute(select(Fan).where(
            Fan.account_id == str(account_id),
            Fan.fan_id == int(fan_id)))).scalar_one_or_none()
        st = fan_state(row, KEY)
        if row is None or st.get("msg_id") != msg_id:
            return
        st = {k: v for k, v in st.items() if k != "attempted_at"}
        if now is not None:
            st["attempted_at"] = now.isoformat()
        put_fan_state(row, KEY, st)
        await s.commit()
