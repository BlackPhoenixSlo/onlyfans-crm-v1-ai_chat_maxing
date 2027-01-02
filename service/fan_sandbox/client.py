"""Fake OnlyFans wire client shared by the fan sandbox and the live simulator.

Zero service imports by design so it can be loaded inside any isolated worker or test.
"""
from __future__ import annotations

import datetime as _dt
from collections.abc import Callable
from typing import Any


class SandboxOFClient:
    """Fake OnlyFans wire client: never leaves localhost, returns realistic media objects.

    Owns ONE monotonic message-id counter shared by BOTH inbound fan messages
    and outbound sends (`next_id()`), matching real OnlyFans id ordering.
    """

    def __init__(
        self,
        start_mid: int = 850_000,
        *,
        account_id: str | None = None,
        id_source: Callable[[], int] | None = None,
        on_call: Callable[[str, dict[str, Any]], None] | None = None,
        now_fn: Callable[[], _dt.datetime] | None = None,
        prior_messages: list[dict[str, Any]] | None = None,
        initial_unopened: set[int] | None = None,
        vault_lists_source: Callable[..., list[dict[str, Any]]] | None = None,
        vault_media_source: Callable[..., list[dict[str, Any]]] | None = None,
    ):
        self.mid = start_mid
        self.account_id = account_id
        self.user_id = str(account_id or "")
        self.sent: list[dict[str, Any]] = []
        self._prior_messages: list[dict[str, Any]] = [dict(r) for r in (prior_messages or ())]
        self.unopened: set[int] = {int(x) for x in (initial_unopened or ())}
        self._unsent_ids: set[int] = set()
        self.timer: tuple[str, int] | None = None  # (kind, job) while a timer job runs
        self.reads: list[int] = []
        self.unsent: list[tuple[int, int | None, _dt.datetime]] = []
        self.calls: list[dict[str, Any]] = []
        self._id_source = id_source
        self._on_call = on_call
        self._now_fn = now_fn or (lambda: _dt.datetime.utcnow())
        self._vault_lists_source = vault_lists_source
        self._vault_media_source = vault_media_source

    def _record(
        self,
        method: str,
        payload: dict[str, Any],
        *,
        response: Any = None,
        error: str | None = None,
    ) -> None:
        entry = {
            "method": method,
            "payload": payload,
            "response": response,
            "error": error,
        }
        if self._on_call is not None:
            self._on_call(method, entry)
        self.calls.append(entry)

    def next_id(self) -> int:
        if self._id_source is not None:
            mid = int(self._id_source())
            if mid > self.mid:
                self.mid = mid
            return mid
        self.mid += 1
        return self.mid

    def send_message(self, fan_id: int, text: str, **kwargs: Any) -> dict[str, Any]:
        mid = self.next_id()
        media_files = list(kwargs.get("media_files") or kwargs.get("mediaFiles") or [])
        price = float(kwargs.get("price") or 0.0)
        rec = {
            "id": mid,
            "fan_id": int(fan_id),
            "text": text,
            "price": price,
            "media_files": media_files,
            **{k: v for k, v in kwargs.items() if k not in ("media_files", "mediaFiles", "price")},
            "timer": self.timer,
        }
        resp: dict[str, Any] = {"id": mid}
        if media_files:
            resp["media"] = [{"id": int(m)} for m in media_files]
        self._record("send_message", rec, response=resp)
        self.sent.append(rec)
        if price > 0:
            self.unopened.add(mid)
        return resp

    def get_messages(
        self,
        fan_id: int,
        limit: int = 20,
        before_id: int | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        fid = int(fan_id)
        by_id: dict[int, dict[str, Any]] = {}
        for r in (*self._prior_messages, *self.sent):
            mid = int(r["id"])
            if int(r["fan_id"]) != fid or mid in self._unsent_ids:
                continue
            if before_id is not None and mid >= int(before_id):
                continue
            by_id[mid] = r

        ordered = [by_id[k] for k in sorted(by_id.keys(), reverse=True)]
        page_size = max(1, int(limit or 20))
        page = ordered[:page_size]
        items: list[dict[str, Any]] = []
        for r in page:
            mid = int(r["id"])
            price = float(r.get("price") or 0.0)
            opened = mid not in self.unopened
            items.append({
                "id": mid, "isOpened": opened, "price": price,
                "isPaid": opened and (price > 0.0 or bool(r.get("is_paid"))),
            })
        resp = {
            "list": items,
            "hasMore": len(ordered) > page_size,
        }
        self._record(
            "get_messages",
            {"fan_id": fid, "limit": limit, "before_id": before_id, **kwargs},
            response={"count": len(items)},
        )
        return resp

    def unsend_message(self, message_id: int, with_user_id: int | None = None) -> dict[str, Any]:
        mid = int(message_id)
        self.unopened.discard(mid)
        self._unsent_ids.add(mid)
        for rec in self.sent:
            if rec["id"] == mid:
                rec.setdefault("unsent_after", self.mid)
        self.unsent.append((mid, with_user_id, self._now_fn()))
        resp = {"success": True}
        self._record(
            "unsend_message",
            {"message_id": mid, "with_user_id": with_user_id},
            response=resp,
        )
        return resp

    def mark_chat_read(self, chat_id: int) -> dict[str, Any]:
        self.reads.append(int(chat_id))
        resp = {"success": True}
        self._record("mark_chat_read", {"chat_id": int(chat_id)}, response=resp)
        return resp

    def set_fan_custom_name(self, user_id: int, name: str) -> dict[str, Any]:
        resp = {"success": True}
        self._record("set_fan_custom_name", {"user_id": int(user_id), "name": name}, response=resp)
        return resp

    def set_fan_note(self, user_id: int, note: str) -> dict[str, Any]:
        resp = {"success": True}
        self._record("set_fan_note", {"user_id": int(user_id), "note": note}, response=resp)
        return resp

    def vault_lists(self, *, view: str = "main", limit: int = 10, offset: int = 0):
        source = self._vault_lists_source
        items = source(limit=limit, offset=offset) if source else []
        self._record("vault_lists", {"view": view, "limit": limit, "offset": offset},
                     response={"count": len(items)})
        return {"list": items}

    def vault_media(self, *, list_id: int, type: str = "all", limit: int = 24, offset: int = 0):
        source = self._vault_media_source
        items = source(list_id=list_id, media_type=type, limit=limit, offset=offset) if source else []
        self._record("vault_media", {"list_id": list_id, "type": type, "limit": limit, "offset": offset},
                     response={"count": len(items)})
        return {"list": items}

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)

        def _unsupported(*args: Any, **kwargs: Any) -> Any:
            err = f"SandboxOFClient does not implement {name}"
            self._record(
                name,
                {
                    "args": [repr(a) for a in args],
                    "kwargs": {k: repr(v) for k, v in kwargs.items()},
                },
                error=err,
            )
            raise NotImplementedError(err)

        return _unsupported


_LiveSimOFClient = SandboxOFClient
