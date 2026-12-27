"""
Fansly backend for the relay — the per-account bridge to the shim.

`_load_client(account_id)` returns an `OFClient` for OnlyFans accounts. For
accounts whose meta says `platform == "fansly"`, it returns a `FanslyShimClient`
instead (see fansly/fansly_shim.py) — same read surface, OF-shaped output, so the
inbox route works unchanged.

This module is the seam that keeps the two worlds apart:
  • the Fansly code lives in the sibling `fansly/` package (kept separate so it
    can be reviewed / open-sourced independently); we add it to the path here,
    in one place, rather than scattering sys.path edits.
  • each Fansly account's captured session lives beside its OF cousins, at
    service/sessions/accounts/<id>/fansly_session.json — written by the
    login-capture extension's Fansly path.

Nothing here runs for OnlyFans accounts; importing it has no effect until a
Fansly account is actually loaded.
"""
from __future__ import annotations

import functools
import json
import sys
import threading
from pathlib import Path
from typing import TYPE_CHECKING

import accounts as account_registry

_HERE = Path(__file__).resolve().parent
_FANSLY_PKG = _HERE.parent / "fansly"
if str(_FANSLY_PKG) not in sys.path:
    sys.path.insert(0, str(_FANSLY_PKG))

if TYPE_CHECKING:
    from fansly_shim import FanslyShimClient

SESSION_FILENAME = "fansly_session.json"

_lock = threading.Lock()
_pool: dict[str, FanslyShimClient] = {}


def session_path(account_id: str) -> Path:
    """Where this Fansly account's captured session lives — next to its OF
    cousins under the account dir."""
    return account_registry.account_dir(account_id) / SESSION_FILENAME


def is_fansly(account_id: str) -> bool:
    return account_registry.get_platform(account_id) == "fansly"


@functools.cache
def client_class() -> type[FanslyShimClient]:
    """The shim plus the relay_cache busts OFClient's writes own. Kept on this
    side so fansly/ stays free of service imports; built lazily because
    importing the shim pulls requests and friends (test_ncs_lazy_fansly_import)."""
    import relay_cache
    from fansly_shim import FanslyShimClient

    bust = relay_cache.bust_for

    class RelayFanslyClient(FanslyShimClient):
        def send_message(self, chat_id, *a, **k):
            out = super().send_message(chat_id, *a, **k)
            bust(self, relay_cache.invalidate_sent, chat_id,
                 media=bool(k.get("media_files")))
            return out

        def send_mass_message(self, *a, **k):
            out = super().send_mass_message(*a, **k)
            bust(self, relay_cache.invalidate_sent, media=bool(k.get("media_files")))
            return out

        def unsend_message(self, message_id, with_user_id=None):
            out = super().unsend_message(message_id, with_user_id)
            bust(self, relay_cache.invalidate_unsend, with_user_id)
            return out

        def set_fan_note(self, user_id, note):
            out = super().set_fan_note(user_id, note)
            bust(self, relay_cache.invalidate_fan, user_id, profile=True)
            return out

        def set_fan_custom_name(self, user_id, name):
            out = super().set_fan_custom_name(user_id, name)
            bust(self, relay_cache.invalidate_fan, user_id, profile=True)
            return out

        def follow_user(self, user_id, **k):
            out = super().follow_user(user_id, **k)
            bust(self, relay_cache.invalidate_fan, user_id, profile=True)
            return out

        def unfollow_user(self, user_id, **k):
            out = super().unfollow_user(user_id, **k)
            bust(self, relay_cache.invalidate_fan, user_id, profile=True)
            return out

        def add_user_to_list(self, list_id, user_id, **k):
            out = super().add_user_to_list(list_id, user_id, **k)
            bust(self, relay_cache.invalidate_lists, user_id)
            return out

        def remove_user_from_list(self, list_id, user_id, **k):
            out = super().remove_user_from_list(list_id, user_id, **k)
            bust(self, relay_cache.invalidate_lists, user_id)
            return out

        def create_list(self, *a, **k):
            out = super().create_list(*a, **k)
            bust(self, relay_cache.invalidate_lists)
            return out

        def create_post(self, *a, **k):
            out = super().create_post(*a, **k)
            bust(self, relay_cache.invalidate_schedules)
            return out

        def delete_post(self, *a, **k):
            out = super().delete_post(*a, **k)
            bust(self, relay_cache.invalidate_schedules)
            return out

        def cancel_scheduled(self, *a, **k):
            out = super().cancel_scheduled(*a, **k)
            bust(self, relay_cache.invalidate_schedules)
            return out

    return RelayFanslyClient


def get_client(account_id: str) -> FanslyShimClient:
    """Return (and cache) the shim client for a Fansly account.

    Raises FileNotFoundError when the account has no captured Fansly session —
    the same signal `_load_client` already translates into a structured 503, so
    the "capture a session" remedy path is shared with OnlyFans."""
    with _lock:
        cached = _pool.get(account_id)
        if cached is not None:
            return cached

        path = session_path(account_id)
        if not path.exists():
            raise FileNotFoundError(
                f"account {account_id} has no Fansly session at {path.name} — "
                f"capture one with the login extension (Fansly tab)"
            )

        from fansly_client import FanslySession
        data = json.loads(path.read_text())
        session = FanslySession(data, path)
        client = client_class()(session)
        # Reuse the captured device id; only hit /device/id if we truly lack one.
        if not session.device_id:
            client.ensure_device_id()
        _pool[account_id] = client
        return client


def drop(account_id: str | None = None) -> None:
    """Evict a cached client (e.g. after a fresh capture is written).

    `None` evicts every account, matching client_pool.evict — which is what
    calls this, so one invalidation covers both platforms' pools."""
    with _lock:
        if account_id is None:
            _pool.clear()
        else:
            _pool.pop(account_id, None)
