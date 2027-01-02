"""Per-(account_id, chat_id, X-Idempotency-Key) send deduplication.

Prevents double-sends on sequential retries, concurrent duplicate requests,
and client disconnects mid-flight while never caching upstream or guard
failures (409/502/503/504) so failed sends remain retryable.
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from fastapi import HTTPException

DEFAULT_TTL_S = 86400.0
MAX_ENTRIES = 2048
MAX_KEY_LEN = 128

CacheKey = tuple[str, str, int, str]


@dataclass
class _DoneEntry:
    expires_at: float
    fingerprint: str
    response: dict[str, Any]


@dataclass
class _InflightEntry:
    fingerprint: str
    task: asyncio.Task[dict[str, Any]]


_done: OrderedDict[CacheKey, _DoneEntry] = OrderedDict()
_inflight: dict[CacheKey, _InflightEntry] = {}


def parse_idempotency_key(raw: str | None) -> str | None:
    if not raw:
        return None
    key = raw.strip()
    if not key:
        return None
    if len(key) > MAX_KEY_LEN or any(ord(c) < 32 or ord(c) == 127 for c in key):
        raise HTTPException(status_code=400, detail="Invalid X-Idempotency-Key header")
    return key


def payload_fingerprint(payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _prune_expired(now: float) -> None:
    while _done:
        oldest_key, oldest_val = next(iter(_done.items()))
        if oldest_val.expires_at > now:
            break
        _done.pop(oldest_key, None)


def _store_done(cache_key: CacheKey, fingerprint: str, response: dict[str, Any], *, ttl_s: float) -> None:
    now = time.monotonic()
    _prune_expired(now)
    _done.pop(cache_key, None)
    _done[cache_key] = _DoneEntry(
        expires_at=now + ttl_s,
        fingerprint=fingerprint,
        response=response,
    )
    while len(_done) > MAX_ENTRIES:
        _done.popitem(last=False)


def _conflict() -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "error": "idempotency_key_conflict",
            "message": "X-Idempotency-Key was already used with a different message payload.",
        },
    )


def _consume_unretrieved(task: asyncio.Task[dict[str, Any]]) -> None:
    if not task.cancelled():
        task.exception()


async def execute_idempotent(
    *,
    principal: str,
    account_id: str,
    chat_id: int,
    idempotency_key: str,
    fingerprint: str,
    runner: Callable[[], Awaitable[dict[str, Any]]],
    ttl_s: float = DEFAULT_TTL_S,
) -> dict[str, Any]:
    cache_key: CacheKey = (principal, str(account_id), int(chat_id), idempotency_key)
    now = time.monotonic()
    _prune_expired(now)

    done_entry = _done.get(cache_key)
    if done_entry is not None and done_entry.expires_at > now:
        if done_entry.fingerprint != fingerprint:
            raise _conflict()
        return copy.deepcopy(done_entry.response)

    loop = asyncio.get_running_loop()
    inflight_entry = _inflight.get(cache_key)
    if inflight_entry is not None:
        if inflight_entry.task.get_loop() is not loop:
            _inflight.pop(cache_key, None)
        else:
            if inflight_entry.fingerprint != fingerprint:
                raise _conflict()
            res = await asyncio.shield(inflight_entry.task)
            return copy.deepcopy(res)

    async def _detached() -> dict[str, Any]:
        try:
            res = await runner()
            if isinstance(res, dict):
                _store_done(cache_key, fingerprint, copy.deepcopy(res), ttl_s=ttl_s)
            return res
        finally:
            cur = _inflight.get(cache_key)
            if cur is not None and cur.task is task:
                _inflight.pop(cache_key, None)

    task: asyncio.Task[dict[str, Any]] = asyncio.create_task(_detached())
    task.add_done_callback(_consume_unretrieved)
    _inflight[cache_key] = _InflightEntry(fingerprint=fingerprint, task=task)
    res = await asyncio.shield(task)
    return copy.deepcopy(res)


def clear_for_tests() -> None:
    _done.clear()
    _inflight.clear()
