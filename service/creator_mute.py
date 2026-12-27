"""service/creator_mute.py — Detect & auto-mute OnlyFans models/creators using
profile info, page images (avatar + header banner), and chat messages via Jev
(`jev-1.14.0` on TypeSafe `/v1/systemone`).

Why: peer creators/models subscribe to free pages or message our accounts to
blast promos/S4S/PPVs. OF's `subscribedBy` flag is unreliable (real fans we
follow back carry it; models who subscribe to us get `subscribedOn=True` →
`source='fan'`). Evaluating profile metadata + avatar/header images + recent
inbound messages with Jev catches free-page models, promo accounts, and plain-
text creator pitches while protecting paying fans and operator unmute overrides.

Pure rules (questions, profile summary, deterministic rules, Jev decision) live
in creator_mute_rules.py.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Awaitable, Callable

import httpx
from sqlalchemy import or_, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

import llm_client
import llm_providers
import relay_cache
import vault_jev
from automations._common import (
    MUTED_CREATOR_REASON,
    OF_RESTRICTED_REASON,
    content_payer_fans,
    is_muted_creator,
    mark_muted_creator_skip,
    apply_mute_transition,
    fan_has_paid,
    of_mute_reading,
    reconcile_muted_creator_skip,
)
from creator_mute_rules import (
    BASE_QUESTIONS,
    PROMO_HTML_RE,
    PROMO_STRONG_HTML_RE,
    avatar_url,
    build_profile_summary,
    decide_from_jev,
    deterministic_rule,
    fan_source,
    has_creator_profile_flags,
    has_full_profile,
    header_url,
    int_val,
    jev_profile_view,
    num_price,
    of_spent_cents,
    strip_html,
)
from db.engine import get_session
from db.models import Fan, Message, SkipList

log = logging.getLogger("of-relay.creator_mute")

__all__ = [
    "MUTED_CREATOR_REASON", "OF_RESTRICTED_REASON", "build_profile_summary",
    "evaluate_and_automute_one", "run_scan", "start_scan_job", "maybe_auto_mute_on_inbound",
    "record_manual_mute_state", "of_ok", "clamp_limit", "new_job", "ScanAlreadyRunning",
]

DEFAULT_SUBS_CAP = 1000
MAX_SUBS_CAP = 5000
SUBS_PAGE_SIZE = 20
CHAT_META_CAP = 200
MAX_MESSAGES_FOR_JEV = 8

PURPOSE = "creator_mute"
JEV_TIMEOUT_S = 20.0
JEV_MAX_RETRIES = 1
RESERVE_TOKENS = 4000

IMG_EDGE = 768
IMG_MIN_EDGE = 280
IMG_MAX_EDGE = 1568
IMG_QUALITY = 85
IMG_TIMEOUT_S = 8.0
IMG_MAX_BYTES = 8 * 1024 * 1024

JEV_CONCURRENCY = 4
OF_PACE_S = 0.08
RECHECK_TTL_DAYS = 7
ERROR_COOLDOWN_S = 6 * 3600
INBOUND_TIMEOUT_S = 15.0
JOB_MAX_ITEMS = 1500
JOB_RETAIN_COUNT = 24

# Statuses a failed/undecided check may overwrite with 'error' / 'not_found'.
_STAMPABLE_STATUSES = ("fan", "error", "not_found")


# ── shared limits (scan + inbound) ──────────────────────────────────────────
# The account's ONE pinned client has a curl_cffi session that is not thread-safe.
# A per-account asyncio.Lock (FIFO) is taken BEFORE the worker thread starts, so
# waiters never park pool threads, and is released only when the thread really
# finishes — a cancelled caller (inbound timeout) cannot let a second call in.
_of_locks: dict[str, tuple[Any, asyncio.Lock]] = {}
_jev_sem_state: tuple[Any, asyncio.Semaphore] | None = None


def _of_lock(account_id: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    cur = _of_locks.get(account_id)
    if cur is None or cur[0] is not loop:
        cur = _of_locks[account_id] = (loop, asyncio.Lock())
    return cur[1]


class _Blocked:
    """_of_call's answer when its gate refused the call."""

    def __init__(self, why: str):
        self.why = why


async def _of_call(
    account_id: str, fn: Callable[..., Any], *args: Any,
    _gate: Callable[[], Awaitable[str | None]] | None = None, **kwargs: Any,
) -> Any:
    """`_gate` runs once the lock is held, right before dispatch: a queued mute
    must see a Stop or an operator unmute that landed while it waited."""
    lock = _of_lock(str(account_id))
    await lock.acquire()
    if _gate is not None:
        try:
            why = await _gate()
        except BaseException:
            lock.release()
            raise
        if why is not None:
            lock.release()
            return _Blocked(why)
    loop = asyncio.get_running_loop()
    work = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))

    def _release(f: asyncio.Future) -> None:
        if not f.cancelled():
            f.exception()  # mark retrieved: an abandoned call's error is not news
        loop.call_later(OF_PACE_S, lock.release)

    work.add_done_callback(_release)
    return await asyncio.shield(work)


def _jev_sem() -> asyncio.Semaphore:
    # asyncio primitives bind to one loop; rebuild if the loop changed (tests).
    global _jev_sem_state
    loop = asyncio.get_running_loop()
    if _jev_sem_state is None or _jev_sem_state[0] is not loop:
        _jev_sem_state = (loop, asyncio.Semaphore(JEV_CONCURRENCY))
    return _jev_sem_state[1]


def _of_error(resp: Any) -> str | None:
    """OF's error envelope on a 200 ({"error": {...}}), else None."""
    if isinstance(resp, dict) and resp.get("error"):
        return f"OF error: {str(resp.get('error'))[:150]}"
    return None


def of_ok(res: Any) -> bool:
    """False when OF answered a mute/unmute with an explicit failure body."""
    return not (isinstance(res, dict) and (res.get("success") is False or res.get("error")))


def clamp_limit(raw: Any) -> int:
    try:
        n = int(raw) if raw is not None else 0
    except (TypeError, ValueError):
        n = 0
    return DEFAULT_SUBS_CAP if n <= 0 else min(n, MAX_SUBS_CAP)


# ── images ──────────────────────────────────────────────────────────────────
def _shrink_jpeg(raw: bytes, edge: int = IMG_EDGE, quality: int = IMG_QUALITY) -> bytes | None:
    """Resize/pad profile image to satisfy Jev's dimension contract:
    min(w, h) >= 280 and max(w, h) <= 1568. Upscales only as far as the 280 floor."""
    if not raw or len(raw) > IMG_MAX_BYTES:
        return None
    try:
        from PIL import Image as PImage
        with PImage.open(io.BytesIO(raw)) as im:
            im = im.convert("RGB")
            w, h = im.size
            if w < 16 or h < 16:
                return None
            k = min(edge / max(w, h), 1.0)
            if min(w, h) * k < IMG_MIN_EDGE:
                k = IMG_MIN_EDGE / min(w, h)
            k = min(k, IMG_MAX_EDGE / max(w, h))
            nw, nh = max(1, round(w * k)), max(1, round(h * k))
            if (nw, nh) != (w, h):
                im = im.resize((nw, nh), PImage.LANCZOS)
            # Ultra-wide/tall banners can still have one side < 280 after capping the
            # long side at 1568; pad onto a dark canvas so Jev never 400s on dimensions.
            if nw < IMG_MIN_EDGE or nh < IMG_MIN_EDGE:
                pw, ph = max(nw, IMG_MIN_EDGE), max(nh, IMG_MIN_EDGE)
                canvas = PImage.new("RGB", (pw, ph), (20, 20, 20))
                canvas.paste(im, ((pw - nw) // 2, (ph - nh) // 2))
                im = canvas
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=quality)
            return buf.getvalue()
    except Exception:  # noqa: BLE001
        return None


async def _download_image_bytes(account_id: str, client: Any, url: str) -> bytes | None:
    """Fetch through the account's proxied client session only — never a direct
    connection (one account = one proxy)."""
    if not url or not url.startswith(("http://", "https://")):
        return None
    http_sess = getattr(client, "http", None)
    if http_sess is None:
        return None
    try:
        resp = await _of_call(
            account_id, http_sess.get, url,
            timeout=min(IMG_TIMEOUT_S, getattr(client, "timeout_s", IMG_TIMEOUT_S)),
        )
    except Exception:  # noqa: BLE001
        log.debug("creator_mute image fetch failed url=%s", url[:80])
        return None
    content = getattr(resp, "content", None)
    if getattr(resp, "status_code", 0) != 200 or not content or len(content) > IMG_MAX_BYTES:
        return None
    return await asyncio.to_thread(_shrink_jpeg, bytes(content))


async def fetch_profile_images(account_id: str, client: Any, user: dict[str, Any]) -> dict[str, bytes]:
    """Download + shrink the user's profile avatar and header banner for Jev,
    one after the other (shared client session)."""
    targets: list[tuple[str, str]] = []
    av = avatar_url(user)
    hd = header_url(user)
    if av:
        targets.append(("profile_avatar", av))
    if hd and hd != av:
        targets.append(("profile_header", hd))
    out: dict[str, bytes] = {}
    for k, url in targets:
        res = await _download_image_bytes(account_id, client, url)
        if res:
            out[k] = res
    return out


# ── Jev ─────────────────────────────────────────────────────────────────────
def _build_jev_payload(
    profile: dict[str, Any],
    messages: list[dict[str, Any]],
    images: dict[str, bytes],
) -> tuple[dict[str, Any], list[tuple[str, tuple[str | None, bytes, str]]] | None, dict[str, dict[str, Any]]]:
    questions: dict[str, dict[str, Any]] = {
        "is_of_model_or_creator": BASE_QUESTIONS["is_of_model_or_creator"],
    }
    if messages:
        questions["is_promo_or_creator_pitch"] = BASE_QUESTIONS["is_promo_or_creator_pitch"]
    if images:
        questions["looks_like_model_page_image"] = BASE_QUESTIONS["looks_like_model_page_image"]

    state: dict[str, Any] = {
        "profile": profile,
        "messages": messages,
    }
    if not images:
        body: dict[str, Any] = {
            "model": vault_jev.MODEL,
            "state": state,
            "questions": questions,
        }
        return body, None, questions

    assets: dict[str, dict[str, str]] = {}
    image_parts: list[tuple[str, tuple[str | None, bytes, str]]] = []
    for i, (key_name, img_bytes) in enumerate(images.items()):
        ref = f"<image:{i:032x}>"
        part = f"asset-{i}"
        state[key_name] = ref
        assets[ref] = {"type": "image", "part": part}
        image_parts.append((part, (part, img_bytes, "image/jpeg")))
    body = {
        "model": vault_jev.MODEL,
        "state": state,
        "questions": questions,
        "assets": assets,
    }
    req_bytes = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    files: list[tuple[str, tuple[str | None, bytes, str]]] = [
        ("request", (None, req_bytes, "application/json")),
        *image_parts,
    ]
    return body, files, questions


def _parse_jev_scores(data: dict[str, Any], questions: dict[str, dict[str, Any]]) -> dict[str, float]:
    import math
    answers = data.get("answers")
    if not isinstance(answers, dict):
        raise ValueError("missing answers object")
    scores: dict[str, float] = {}
    for qid in questions:
        raw = answers.get(qid)
        if not isinstance(raw, dict):
            raise ValueError(f"missing answer for {qid}")
        val = raw.get("noul")
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise ValueError(f"non-numeric noul for {qid}: {val!r}")
        p = float(val)
        if not math.isfinite(p) or not (0.0 <= p <= 1.0):
            raise ValueError(f"out-of-range noul for {qid}: {p!r}")
        scores[qid] = p
    return scores


async def _post_jev_system_one(
    account_id: str,
    fan_id: int,
    profile: dict[str, Any],
    messages: list[dict[str, Any]],
    images: dict[str, bytes],
) -> tuple[dict[str, float], int]:
    prov = llm_providers.PROVIDERS.get(vault_jev.PROVIDER)
    if prov is None:
        raise llm_client.LLMConfigError("typesafe provider missing")
    api_key = await llm_client._tenant_api_key(str(account_id), prov, purpose=PURPOSE)
    url = f"{prov.base_url.rstrip('/')}{vault_jev.SYSTEM_ONE_PATH}"
    body, files, questions = _build_jev_payload(profile, messages, images)

    hold = await llm_client.reserve_external(
        str(account_id),
        vault_jev.PROVIDER,
        vault_jev.MODEL,
        vault_jev.cost_millicents(RESERVE_TOKENS),
        purpose=PURPOSE,
        request={
            "fan_id": int(fan_id),
            "questions": list(questions),
            "images": list(images),
            "messages": len(messages),
        },
        endpoint=vault_jev.SYSTEM_ONE_PATH,
    )
    t0 = time.monotonic()
    tok = 0
    try:
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            **(vault_jev.HEADERS if files else {}),
        }
        resp = None
        async with httpx.AsyncClient(timeout=JEV_TIMEOUT_S) as hc:
            for attempt in range(JEV_MAX_RETRIES + 1):
                try:
                    if files:
                        resp = await hc.post(url, headers=headers, files=files)
                    else:
                        resp = await hc.post(
                            url,
                            headers={**headers, "Content-Type": "application/json"},
                            json=body,
                        )
                    if resp.status_code in (429, 500, 502, 503, 504) and attempt < JEV_MAX_RETRIES:
                        await asyncio.sleep(0.8 * (attempt + 1))
                        continue
                    break
                except (httpx.TimeoutException, httpx.TransportError):
                    if attempt < JEV_MAX_RETRIES:
                        await asyncio.sleep(0.8 * (attempt + 1))
                        continue
                    raise
        if resp is None:
            raise RuntimeError("no response from TypeSafe")
        if resp.status_code >= 400:
            raise llm_client.LLMHTTPError(
                f"typesafe HTTP {resp.status_code}: {(resp.text or '')[:300]}",
                status=resp.status_code,
            )
        parsed = resp.json()
        if not isinstance(parsed, dict):
            raise ValueError("Jev returned non-object JSON")
        # Billed before parsing: a malformed answer still cost its tokens.
        tok = int(((parsed.get("usage") or {}).get("input_tokens")) or 0)
        scores = _parse_jev_scores(parsed, questions)
        ms = int(round((time.monotonic() - t0) * 1000))
        await hold.done(
            vault_jev.cost_millicents(tok),
            tokens_in=tok,
            ok=True,
            latency_ms=ms,
            response=json.dumps({k: round(v, 3) for k, v in scores.items()}),
        )
        return scores, ms
    except BaseException as e:
        # BaseException: a wait_for timeout cancels us mid-call, and an unsettled
        # hold leaks its reservation against the daily cap.
        ms = int(round((time.monotonic() - t0) * 1000))
        await asyncio.shield(hold.done(
            vault_jev.cost_millicents(tok),
            tokens_in=tok,
            ok=False,
            error=f"{type(e).__name__}: {e}"[:300],
            latency_ms=ms,
        ))
        raise


async def classify_with_jev(
    account_id: str,
    fan_id: int,
    profile: dict[str, Any],
    messages: list[dict[str, Any]],
    images: dict[str, bytes],
) -> tuple[dict[str, float] | None, int, str | None, list[str]]:
    """Run Jev on (profile, messages, images) → (scores | None, latency_ms, error,
    images actually sent). Never raises an ordinary error: a failure returns
    scores=None + error. If TypeSafe rejects an image with HTTP 400 it retries
    once text-only."""
    used_imgs = list(images.keys())
    try:
        scores, ms = await _post_jev_system_one(account_id, fan_id, profile, messages, images)
        return scores, ms, None, used_imgs
    except llm_client.LLMHTTPError as e:
        if images and e.status == 400:
            try:
                scores, ms = await _post_jev_system_one(account_id, fan_id, profile, messages, {})
                return scores, ms, None, []
            except Exception as e2:  # noqa: BLE001
                return None, 0, f"{type(e2).__name__}: {e2}"[:200], []
        return None, 0, str(e)[:200], used_imgs
    except (llm_client.LLMConfigError, llm_client.LLMCapExceeded) as e:
        return None, 0, str(e)[:200], used_imgs
    except Exception as e:  # noqa: BLE001
        return None, 0, f"{type(e).__name__}: {e}"[:200], used_imgs


# ── messages ────────────────────────────────────────────────────────────────
def _msg_view(raw_body: str, price_usd: float, media_count: int) -> dict[str, Any] | None:
    text = strip_html(raw_body)[:280]
    if not text and price_usd <= 0 and media_count <= 0:
        return None
    return {
        "text": text,
        "price_usd": round(price_usd, 2),
        "media_count": media_count,
        "has_promo_formatting": bool(PROMO_HTML_RE.search(raw_body)),
        "has_strong_promo_html": bool(PROMO_STRONG_HTML_RE.search(raw_body)),
    }


def _sent_by_fan(m: dict[str, Any], fan_id: int) -> bool:
    """Positive attribution only. OF's `skip_users=all` often omits `fromUser.id`
    on outbound messages — an unattributed message is never the fan's."""
    fu = m.get("fromUser") or {}
    return (
        fu.get("id") is not None
        and str(fu.get("id")) == str(fan_id)
        and not m.get("isSentByMe")
    )


def _stored_row_by_fan(r: Any) -> bool:
    """A stored direction='in' row is the fan's only if its raw OF payload says
    so. The scrape stores any message whose fromUser.id isn't ours as 'in' —
    including our own outbound PPVs with an empty fromUser."""
    if str(getattr(r, "direction", "in") or "") != "in":
        return False
    raw = getattr(r, "raw_json", None)
    if raw:
        try:
            m = json.loads(raw)
        except (TypeError, ValueError):
            m = None
        if isinstance(m, dict):
            return _sent_by_fan(m, int(getattr(r, "fan_id")))
    return bool(str(getattr(r, "sender_name", "") or "").strip())


def _format_db_messages(rows: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for r in reversed(rows[-MAX_MESSAGES_FOR_JEV:]):
        if not _stored_row_by_fan(r):
            continue
        v = _msg_view(
            str(getattr(r, "body", "") or ""),
            int(getattr(r, "price_cents", 0) or 0) / 100.0,
            int(getattr(r, "media_count", 0) or 0),
        )
        if v:
            out.append(v)
    return out


def _is_tip(m: Any) -> bool:
    return isinstance(m, dict) and (bool(m.get("isTip")) or num_price(m.get("tipAmount")) > 0)


def _format_live_messages(msgs: list[dict[str, Any]], fan_id: int) -> list[dict[str, Any]]:
    """Keep ONLY messages positively sent by `fan_id` (see _sent_by_fan)."""
    out: list[dict[str, Any]] = []
    for m in reversed(msgs):
        if not _sent_by_fan(m, fan_id):
            continue
        v = _msg_view(
            str(m.get("text") or m.get("rawText") or ""),
            0.0 if _is_tip(m) else num_price(m.get("price")),
            int_val(m.get("mediaCount") or len(m.get("media") or [])),
        )
        if v:
            out.append(v)
        if len(out) >= MAX_MESSAGES_FOR_JEV:
            break
    return out


def _jev_message_view(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "text": m["text"],
            "price_usd": m["price_usd"],
            "media_count": m["media_count"],
            "has_promo_formatting": m["has_promo_formatting"],
        }
        for m in messages[-MAX_MESSAGES_FOR_JEV:]
    ]


def _last_msg_key(lm: dict[str, Any] | None) -> str:
    if not isinstance(lm, dict):
        return ""
    return str(lm.get("id") or lm.get("createdAt") or "")


# ── persistence ─────────────────────────────────────────────────────────────
async def _persist_verdict(
    account_id: str,
    fan_id: int,
    *,
    user: dict[str, Any],
    status: str,
    is_muted: bool | None,
    meta: dict[str, Any],
) -> bool:
    """Upsert a verdict unless a newer decision outranks it (an operator override
    beats everything; a sticky payer beats model / fan), then reconcile the
    muted_creator skip for model / fan. False = not written."""
    now = datetime.utcnow()
    meta_blob = json.dumps(meta, ensure_ascii=False, separators=(",", ":"))[:2000]
    update_set: dict[str, Any] = {
        "creator_check_status": status,
        "creator_check_at": now,
        "creator_check_json": meta_blob,
        "updated_at": now,
    }
    if user.get("username"):
        update_set["of_username"] = str(user["username"])
    if user.get("name"):
        update_set["of_display_name"] = str(user["name"])
    av = avatar_url(user)
    if av:
        update_set["avatar_url"] = av
    if is_muted is not None:
        update_set["is_muted"] = bool(is_muted)

    if status == "payer":
        # Same rule as _stamp_check: a payer stamp never overwrites a model or an
        # override (a muted model who later tips is an open owner decision).
        allowed = or_(Fan.creator_check_status.is_(None), Fan.creator_check_status.in_(_STAMPABLE_STATUSES))
    else:
        allowed = or_(Fan.creator_check_status.is_(None),
                      Fan.creator_check_status.notin_(("unmuted_override", "payer")))
    async with get_session() as s:
        res = await s.execute(
            sqlite_insert(Fan)
            .values(
                account_id=str(account_id),
                fan_id=int(fan_id),
                of_username=user.get("username"),
                of_display_name=user.get("name"),
                avatar_url=av,
                source=fan_source(user),
                is_muted=bool(is_muted) if is_muted is not None else False,
                creator_check_status=status,
                creator_check_at=now,
                creator_check_json=meta_blob,
            )
            .on_conflict_do_update(
                index_elements=["account_id", "fan_id"],
                set_=update_set,
                where=allowed,
            )
        )
        if not res.rowcount:
            return False
        if status in ("model", "fan"):
            row = (await s.execute(
                select(Fan.is_muted, Fan.source).where(
                    Fan.account_id == str(account_id), Fan.fan_id == int(fan_id))
            )).first()
            await reconcile_muted_creator_skip(s, account_id, fan_id,
                                               is_muted_creator(row[0], row[1], status), now=now)
    return True


async def _stamp_check(account_id: str, fan_id: int, status: str, reason: str) -> None:
    """Record a check outcome ('error' / 'not_found' / 'payer') so it is not
    repeated on every message. Never overwrites model / payer / operator override."""
    now = datetime.utcnow()
    vals = {
        "creator_check_status": status,
        "creator_check_at": now,
        "creator_check_json": json.dumps({"verdict": status, "reason": reason[:300]}),
    }
    async with get_session() as s:
        # Upsert: a scan subscriber may have no Fan row yet, and a dropped stamp
        # means the failed lookup repeats on every scan.
        await s.execute(
            sqlite_insert(Fan)
            .values(account_id=str(account_id), fan_id=int(fan_id), **vals)
            .on_conflict_do_update(
                index_elements=["account_id", "fan_id"],
                set_=vals,
                where=or_(Fan.creator_check_status.is_(None),
                          Fan.creator_check_status.in_(_STAMPABLE_STATUSES)),
            )
        )


def _spent(fan: Any) -> bool:
    return int(getattr(fan, "lifetime_spend_cents", 0) or 0) > 0


async def _is_payer(account_id: str, fan_id: int, fan: Any, *, paid: bool | None = None) -> bool:
    """Spend, sticky 'payer' status, or a tip / PPV unlock the spend rollup hasn't
    caught up with. `paid` = a content_payer_fans answer the caller already has."""
    if getattr(fan, "creator_check_status", None) == "payer":
        return True
    if paid is not None:
        return _spent(fan) or paid
    return await fan_has_paid(account_id, fan_id, getattr(fan, "lifetime_spend_cents", 0))


async def _protection(
    account_id: str, fan_id: int, fan: Any = None, *, persist: bool = True, paid: bool | None = None,
) -> str | None:
    """THE protected-fan check: 'payer' (_is_payer) or 'override' (operator
    unmute), else None. Reads the Fan row fresh unless the caller just did; a
    content buyer found here is stamped sticky 'payer' so he is not re-checked."""
    aid, fid = str(account_id), int(fan_id)
    if fan is None:
        async with get_session() as s:
            fan = await s.get(Fan, (aid, fid))
    status = getattr(fan, "creator_check_status", None)
    if status == "unmuted_override" and not _spent(fan):
        return "override"
    if await _is_payer(aid, fid, fan, paid=paid):
        if persist and status != "payer" and not _spent(fan):
            await _stamp_check(aid, fid, "payer", "content buyer (tip / PPV unlock)")
        return "payer"
    return None


def _cooldown_active(status: str | None, at: datetime | None) -> bool:
    if at is None:
        return False
    age = datetime.utcnow() - at
    if status == "error":
        return age < timedelta(seconds=ERROR_COOLDOWN_S)
    if status == "not_found":
        return age < timedelta(days=RECHECK_TTL_DAYS)
    return False


# ── one fan ─────────────────────────────────────────────────────────────────
async def evaluate_and_automute_one(
    account_id: str,
    fan_id: int,
    client: Any,
    *,
    seed_user: dict[str, Any] | None = None,
    db_messages: list[dict[str, Any]] | None = None,
    chat_muted: bool | None = None,
    chat_seen_at: datetime | None = None,
    content_paid: bool | None = None,
    chat_last_msg: dict[str, Any] | None = None,
    dry_run: bool = False,
    force_recheck: bool = False,
    cancel_check: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Inspect one subscriber/user using profile info, page images, and messages,
    call Jev when needed, and auto-mute on OF + DB if classified as a model.
    Undecided cases (lookup/Jev failure) return verdict 'error' and never mute.
    `chat_seen_at` = when the list page carrying `chat_muted` was fetched;
    `content_paid` = a preloaded content_payer_fans answer (None = look it up)."""
    t0 = time.monotonic()
    aid = str(account_id)
    fid = int(fan_id)

    # The one Fan read: a scan's candidate list can be minutes old.
    async with get_session() as s:
        db_fan = await s.get(Fan, (aid, fid))

    user: dict[str, Any] = dict(seed_user or {})
    local_spend_cents = int(getattr(db_fan, "lifetime_spend_cents", 0) or 0)
    source = str(getattr(db_fan, "source", "") or fan_source(user))
    existing_status = getattr(db_fan, "creator_check_status", None)
    existing_at = getattr(db_fan, "creator_check_at", None)
    db_muted = bool(getattr(db_fan, "is_muted", False))

    def _base_item(**kw: Any) -> dict[str, Any]:
        return {
            "fan_id": fid,
            "username": user.get("username") or getattr(db_fan, "of_username", None),
            "name": user.get("name") or getattr(db_fan, "of_display_name", None),
            "avatar": avatar_url(user) or getattr(db_fan, "avatar_url", None),
            "ms": int(round((time.monotonic() - t0) * 1000)),
            "at": datetime.utcnow().isoformat() + "Z",
            **kw,
        }

    def _guard_item(verdict: str, method: str, reason: str, *, is_model: bool = False,
                    spend_cents: int = 0, score: Any = None, **kw: Any) -> dict[str, Any]:
        return _base_item(**{
            "verdict": verdict,
            "is_model": is_model,
            "muted_now": False,
            "method": method,
            "score": score,
            "jev_scores": None,
            "reason": reason,
            "signals": {"spend_usd": round(spend_cents / 100.0, 2), "source": source},
            "jev_error": None,
            **kw,
        })

    def _payer_item(spend_cents: int) -> dict[str, Any]:
        why = f"paying fan (${spend_cents / 100:.2f}) — protected" if spend_cents > 0 else "paying fan — protected"
        return _guard_item("payer", "guard:payer", why, spend_cents=spend_cents, score=0.0)

    def _override_item() -> dict[str, Any]:
        return _guard_item("override", "guard:unmuted_override", "manually unmuted by operator — skipped")

    def _protected_item(why: str) -> dict[str, Any]:
        """THE item for a _protection / mute-gate answer."""
        if why == "cancelled":
            return _guard_item("cancelled", "guard:cancelled", "scan stopped before mute")
        return _payer_item(0) if why == "payer" else _override_item()

    async def _outranked() -> dict[str, Any]:
        # A verdict write was refused: a payer / override landed meanwhile.
        return _protected_item(await _protection(aid, fid, persist=False) or "override")

    async def _payer(spend_cents: int, why: str = "spend") -> dict[str, Any]:
        # Sticky: the next check must not depend on this seed carrying the spend again.
        if not dry_run and existing_status != "payer":
            await _persist_verdict(
                aid, fid, user=user, status="payer", is_muted=None,
                meta={"verdict": "payer", "spend_cents": spend_cents, "reason": why},
            )
        return _payer_item(spend_cents)

    async def _fetch_user() -> dict[str, Any] | None:
        """get_user into `user`; an error item when OF gave no usable profile."""
        try:
            fetched = await _of_call(aid, client.get_user, fid)
            bad = _of_error(fetched)
            if bad is None and not isinstance(fetched, dict):
                bad = f"unexpected profile body: {type(fetched).__name__}"
            if bad is None and fetched.get("id") is not None and str(fetched.get("id")) != str(fid):
                bad = f"profile for another user ({fetched.get('id')})"
            if bad is not None:
                raise RuntimeError(bad)
            user.update(fetched)
            return None
        except Exception as e:  # noqa: BLE001
            log.warning("creator_mute get_user failed account=%s fan=%s: %s", aid, fid, e)
            err_s = str(e)
            status_code = (
                getattr(getattr(e, "response", None), "status_code", None)
                or getattr(e, "status_code", None)
                or getattr(e, "status", None)
            )
            is_404 = status_code == 404 or "404 " in err_s or "User not found" in err_s
            reason = "user deleted / not found (404)" if is_404 else f"profile lookup failed: {err_s[:120]}"
            # Fail closed: without the profile there is no spend data to protect a payer.
            if not dry_run:
                await _stamp_check(aid, fid, "not_found" if is_404 else "error", reason)
            return _guard_item("error", "error:not_found" if is_404 else "error:get_user", reason)

    async def _verified_spend() -> dict[str, Any] | None:
        """Before any model write: OF's spend for this user (fetched when the seed
        lacks subscribedOnData). An item = stop here (payer or lookup error)."""
        if "subscribedOnData" not in user:
            err = await _fetch_user()
            if err is not None:
                return err
        spend = max(local_spend_cents, of_spent_cents(user))
        return await _payer(spend) if spend > 0 else None

    spend_cents = max(local_spend_cents, of_spent_cents(user))
    if spend_cents > 0:
        return await _payer(spend_cents)
    if isinstance(chat_last_msg, dict) and _sent_by_fan(chat_last_msg, fid) and _is_tip(chat_last_msg):
        return await _payer(0, "live tip")

    reading = of_mute_reading(
        chat_muted=chat_muted, db_is_muted=db_muted, source=getattr(db_fan, "source", None),
        status=existing_status, check_at=existing_at, snapshot_at=chat_seen_at,
    )
    if reading == "stale":
        chat_muted = None
    elif reading == "unmute":
        # The operator unmuted on OF after our mute: same transition as the UI toggle.
        if not dry_run:
            await _apply_mute_transition(aid, fid, muted=False)
        return _override_item()
    elif reading == "remute":
        new_status = existing_status
        if not dry_run:
            new_status = await _apply_mute_transition(aid, fid, muted=True)
        return _guard_item("already_muted", "already_muted", "re-muted on OnlyFans by operator",
                           is_model=new_status == "model")
    already_muted = bool(chat_muted) if chat_muted is not None else db_muted

    # The override wins over everything, Re-check all included.
    protected = await _protection(aid, fid, db_fan, persist=not dry_run, paid=content_paid)
    if protected is not None:
        return _protected_item(protected)

    if not force_recheck and _cooldown_active(existing_status, existing_at):
        return _guard_item(
            "error", f"cooldown:{existing_status}",
            "user not found (404) — retried later" if existing_status == "not_found"
            else "last check failed — retried later",
        )

    if already_muted and not force_recheck:
        known_model = (existing_status == "model" or source == "creator_we_follow")
        if not known_model and existing_status is None:
            quick_profile = build_profile_summary(user, source=source)
            quick_msgs = list(db_messages or [])
            if chat_last_msg and isinstance(chat_last_msg, dict):
                quick_msgs = (quick_msgs + _format_live_messages([chat_last_msg], fid))[-MAX_MESSAGES_FOR_JEV:]
            det_m, det_method, det_score, det_reason = deterministic_rule(
                quick_profile, quick_msgs, has_images=bool(avatar_url(user) or header_url(user)),
            )
            if det_m is True:
                # A model write + skip needs the same payer proof as a mute.
                stop = await _verified_spend()
                if stop is not None:
                    return stop
                protected = await _protection(aid, fid, persist=not dry_run)
                if protected is not None:
                    return _protected_item(protected)
                known_model = True
                if not dry_run and not await _persist_verdict(
                    aid, fid, user=user, status="model", is_muted=True,
                    meta={"verdict": "already_muted", "method": det_method, "score": det_score, "reason": det_reason},
                ):
                    return await _outranked()
        elif not dry_run and known_model:
            await mark_muted_creator_skip(aid, fid)
        return _guard_item(
            "already_muted", "already_muted", "chat already muted on OnlyFans", is_model=known_model,
        )

    # Cached fresh fan verdict when no new inbound message arrived since last check.
    cached_meta: dict[str, Any] = {}
    if existing_status == "fan":
        try:
            cached_meta = json.loads(getattr(db_fan, "creator_check_json", None) or "{}") or {}
        except Exception:  # noqa: BLE001
            cached_meta = {}
    last_in_at = getattr(db_fan, "last_message_received_at", None)
    new_live_inbound = bool(
        chat_last_msg
        and _format_live_messages([chat_last_msg], fid)
        and (not _last_msg_key(chat_last_msg)
             or _last_msg_key(chat_last_msg) != str(cached_meta.get("last_msg_key") or ""))
    )
    if (
        not force_recheck
        and existing_status == "fan"
        and existing_at is not None
        and (datetime.utcnow() - existing_at) < timedelta(days=RECHECK_TTL_DAYS)
        and (last_in_at is None or last_in_at <= existing_at)
        and not new_live_inbound
    ):
        return _base_item(
            verdict="fan",
            is_model=False,
            muted_now=False,
            method="cached:fan",
            score=cached_meta.get("score"),
            jev_scores=cached_meta.get("jev_scores"),
            reason=cached_meta.get("reason") or "previously checked — regular fan",
            signals=cached_meta.get("signals") or {"spend_usd": 0.0, "source": source},
            jev_error=None,
        )

    # A list row can look like a full profile and still lack the spend field.
    if not has_full_profile(user) or "subscribedOnData" not in user:
        err = await _fetch_user()
        if err is not None:
            return err

    # Re-check OF spend after full profile fetch so paying fans are always protected.
    spend_cents = max(local_spend_cents, of_spent_cents(user))
    if spend_cents > 0:
        return await _payer(spend_cents)

    # Gather inbound messages (local DB + chat preview + optional live fallback).
    messages: list[dict[str, Any]] = list(db_messages or [])
    if not messages and db_messages is None:
        async with get_session() as s:
            rows = (await s.execute(
                select(Message)
                .where(
                    Message.account_id == aid,
                    Message.fan_id == fid,
                    Message.direction == "in",
                )
                .order_by(Message.created_at.desc())
                .limit(MAX_MESSAGES_FOR_JEV)
            )).scalars().all()
        messages = _format_db_messages(list(rows))

    if chat_last_msg and isinstance(chat_last_msg, dict):
        live_one = _format_live_messages([chat_last_msg], fid)
        if live_one and (not messages or messages[-1]["text"] != live_one[-1]["text"]):
            messages = (messages + live_one)[-MAX_MESSAGES_FOR_JEV:]

    profile = build_profile_summary(user, source=source)
    has_img_urls = bool(avatar_url(user) or header_url(user))

    # Fast deterministic pass first.
    det_model, method, score, reason = deterministic_rule(profile, messages, has_images=has_img_urls)
    jev_scores: dict[str, float] | None = None
    jev_error: str | None = None
    images_checked: list[str] = []

    if det_model is None:
        # If we have no messages locally AND user might have unscraped DMs (e.g.
        # creator_we_follow or creator flags), grab one recent page from OF.
        if not messages and hasattr(client, "get_messages") and (
            source == "creator_we_follow"
            or has_creator_profile_flags(profile)
            or bool(user.get("lastSeen"))
        ):
            try:
                mp = await _of_call(aid, client.get_messages, fid, limit=10)
                live_list = mp.get("list") if isinstance(mp, dict) else (mp if isinstance(mp, list) else [])
                live_list = [m for m in (live_list or []) if isinstance(m, dict)]
                if any(_sent_by_fan(m, fid) and _is_tip(m) for m in live_list):
                    return await _payer(0, "live tip")
                if live_list:
                    messages = _format_live_messages(live_list, fid)
                    # Re-check fast deterministic rules in case live DMs contain PPV/promo HTML.
                    det_model, method, score, reason = deterministic_rule(
                        profile, messages, has_images=has_img_urls,
                    )
            except Exception:  # noqa: BLE001
                log.debug("creator_mute get_messages failed account=%s fan=%s", aid, fid)

    signals = {
        "subscribe_price": profile["subscribe_price_usd"],
        "posts_count": profile["posts_count"],
        "photos_count": profile["photos_count"],
        "videos_count": profile["videos_count"],
        "is_verified": profile["is_verified"],
        "is_performer": profile["is_performer"] or profile["is_real_performer"],
        "can_earn": profile["can_earn"],
        "messages_checked": len(messages),
        "images_checked": [],
        "spend_usd": 0.0,
        "source": source,
    }

    if det_model is None:
        images = await fetch_profile_images(aid, client, user)
        async with _jev_sem():
            jev_scores, _, jev_error, images_checked = await classify_with_jev(
                aid, fid, jev_profile_view(profile), _jev_message_view(messages), images,
            )
        signals["images_checked"] = [k.removeprefix("profile_") for k in images_checked]
        if jev_scores is None:
            # Jev unavailable: undecided — never mute on a regex, never cache 'fan'.
            reason = f"Jev unavailable — not decided ({jev_error or 'unknown error'})"
            if not dry_run:
                await _stamp_check(aid, fid, "error", reason)
            return _base_item(
                verdict="error", is_model=False, muted_now=False, method="error:jev",
                score=None, jev_scores=None, reason=reason, signals=signals, jev_error=jev_error,
            )
        is_model, score, reason = decide_from_jev(profile, jev_scores, images_checked, len(messages))
        method = "jev"
    else:
        is_model = det_model

    def _item(verdict: str, muted_now: bool = False, **kw: Any) -> dict[str, Any]:
        return _base_item(**{
            "verdict": verdict, "is_model": is_model, "muted_now": muted_now, "method": method,
            "score": score, "jev_scores": jev_scores, "reason": reason, "signals": signals,
            "jev_error": jev_error, **kw,
        })

    if not is_model:
        if not dry_run:
            written = await _persist_verdict(
                aid, fid, user=user, status="fan", is_muted=None,
                meta={
                    "verdict": "fan", "method": method, "score": score,
                    "jev_scores": jev_scores, "reason": reason, "signals": signals,
                    "last_msg_key": _last_msg_key(chat_last_msg),
                },
            )
            if not written:
                return await _outranked()
        return _item("fan")

    if dry_run:
        return _item("already_muted" if already_muted else "would_mute")

    async def _gate() -> str | None:
        # Runs under the OF lock right before dispatch: Jev, image fetches and the
        # lock queue take seconds; a Stop, tip or unmute may have landed.
        if cancel_check is not None and cancel_check():
            return "cancelled"
        return await _protection(aid, fid)

    async def _mute_and_persist() -> dict[str, Any]:
        muted_now = False
        if already_muted:
            why = await _gate()
            if why is not None:
                return _protected_item(why)
        else:
            try:
                res = await _of_call(aid, client.mute_chat, fid, _gate=_gate)
            except Exception as e:  # noqa: BLE001
                res, err = None, str(e)[:100]
            else:
                if isinstance(res, _Blocked):
                    return _protected_item(res.why)
                err = None if of_ok(res) else f"OF answered {str(res)[:100]}"
            if err is not None:
                log.warning("creator_mute mute_chat failed account=%s fan=%s: %s", aid, fid, err)
                await _stamp_check(aid, fid, "error", f"OF mute failed: {err}")
                return _item("error", mute_failed=True,
                             reason=f"detected model ({reason}) but OF mute failed: {err}")
            muted_now = True
        verdict = "muted" if muted_now else "already_muted"
        written = await _persist_verdict(
            aid, fid, user=user, status="model", is_muted=True,
            meta={
                "verdict": verdict, "method": method, "score": score,
                "jev_scores": jev_scores, "reason": reason, "signals": signals,
            },
        )
        if not written:
            return await _outranked()
        return _item(verdict, muted_now=muted_now)

    # Shielded: a caller timeout must not land between the OF mute and the DB write.
    return await asyncio.shield(_mute_and_persist())


# ── scan ────────────────────────────────────────────────────────────────────
def _page_items(resp: Any) -> tuple[list[dict[str, Any]], bool | None]:
    if isinstance(resp, list):
        return [r for r in resp if isinstance(r, dict)], None
    if isinstance(resp, dict):
        rows = resp.get("list")
        if not isinstance(rows, list):
            rows = resp.get("users")
        if isinstance(rows, list):
            hm = resp.get("hasMore")
            return [r for r in rows if isinstance(r, dict)], (bool(hm) if hm is not None else None)
    return [], False


async def _collect_candidates(
    client: Any,
    cap: int,
    *,
    account_id: str,
    cancel_check: Callable[[], bool] | None = None,
) -> tuple[list[dict[str, Any]], dict[int, bool], dict[int, datetime], dict[int, dict[str, Any]]]:
    """Fetch up to `cap` (already clamped) most-recent subscribers from OF
    (`/subscriptions/subscribers/latest`, falling back to `/subscriptions/subscribers`),
    plus recent chat metadata (`isMutedNotifications` + `lastMessage`) and any
    un-subbed inbox chats (such as `creator_we_follow` promo spammers) within the cap.
    Raises when OF listing failed and nothing was discovered."""
    candidates: list[dict[str, Any]] = []
    seen: set[int] = set()
    muted_by_id: dict[int, bool] = {}
    seen_at_by_id: dict[int, datetime] = {}
    last_msg_by_id: dict[int, dict[str, Any]] = {}
    by_id: dict[int, dict[str, Any]] = {}
    failures: list[str] = []

    async def call(fn: Callable[..., Any], **kw: Any) -> Any:
        return await _of_call(account_id, fn, **kw)

    # 1. Most recent subscribers (prefer `/subscriptions/subscribers/latest`, which
    #    actually orders newest-first; `/subscriptions/subscribers` sorts ascending by id).
    use_latest = hasattr(client, "latest_subscribers")
    offset = 0
    max_pages = max(1, (cap + SUBS_PAGE_SIZE - 1) // SUBS_PAGE_SIZE + 5)
    for _ in range(max_pages):
        if len(candidates) >= cap or (cancel_check and cancel_check()):
            break
        try:
            if use_latest:
                page = await call(client.latest_subscribers, limit=SUBS_PAGE_SIZE, offset=offset)
            else:
                page = await call(
                    client.subscribers,
                    type="active",
                    limit=SUBS_PAGE_SIZE,
                    offset=offset,
                    sort="-users.last_activity",
                )
            bad = _of_error(page)
            if bad is not None:
                raise RuntimeError(bad)
        except Exception as e:  # noqa: BLE001
            if use_latest and offset == 0:
                log.debug("creator_mute latest_subscribers failed, falling back to subscribers: %s", e)
                use_latest = False
                continue
            log.warning("creator_mute subscribers page offset=%d failed: %s", offset, e)
            if offset == 0:
                failures.append(f"subscribers: {e}"[:150])
            break
        rows, has_more = _page_items(page)
        if not rows:
            if use_latest and offset == 0:
                use_latest = False
                continue
            break
        added = 0
        for u in rows:
            uid = u.get("id")
            if uid is None:
                continue
            try:
                fid = int(uid)
            except (TypeError, ValueError):
                continue
            if fid in seen:
                continue
            seen.add(fid)
            candidates.append(u)
            by_id[fid] = u
            added += 1
            if len(candidates) >= cap:
                break
        if added == 0 or has_more is False:
            break
        offset += len(rows)

    # 2. Recent chats for live `isMutedNotifications` + `lastMessage` and any
    #    peer-creators we follow who aren't in our subscribers list.
    chat_cap = min(CHAT_META_CAP, max(cap, 40))
    chat_seen: set[int] = set()
    chat_offset = 0
    chat_pages = max(1, (chat_cap + SUBS_PAGE_SIZE - 1) // SUBS_PAGE_SIZE + 2)
    for _ in range(chat_pages):
        if len(chat_seen) >= chat_cap or (cancel_check and cancel_check()):
            break
        page_at = datetime.utcnow()
        try:
            page = await call(
                client.list_chats,
                limit=SUBS_PAGE_SIZE,
                offset=chat_offset,
                order="recent",
                skip_users=None,
            )
            bad = _of_error(page)
            if bad is not None:
                raise RuntimeError(bad)
        except Exception as e:  # noqa: BLE001
            log.debug("creator_mute list_chats offset=%d failed: %s", chat_offset, e)
            if chat_offset == 0:
                failures.append(f"list_chats: {e}"[:150])
            break
        rows, has_more = _page_items(page)
        if not rows:
            break
        added_chat = 0
        for ch in rows:
            wu = ch.get("withUser") if isinstance(ch.get("withUser"), dict) else {}
            cid = wu.get("id") or ch.get("id")
            if cid is None:
                continue
            try:
                fid = int(cid)
            except (TypeError, ValueError):
                continue
            if fid in chat_seen:
                continue
            chat_seen.add(fid)
            added_chat += 1
            if ch.get("isMutedNotifications") is not None:
                muted_by_id[fid] = bool(ch.get("isMutedNotifications"))
                seen_at_by_id[fid] = page_at
            lm = ch.get("lastMessage")
            if isinstance(lm, dict):
                last_msg_by_id[fid] = lm
            if fid in by_id and wu:
                # The chat row may carry fields (subscribedOnData) the subscriber row lacks.
                for k, v in wu.items():
                    by_id[fid].setdefault(k, v)
            if fid not in seen:
                if len(candidates) < cap:
                    seen.add(fid)
                    candidates.append(wu if wu.get("id") else {"id": fid})
                elif wu.get("subscribedBy") and not wu.get("subscribedOn") and not muted_by_id.get(fid):
                    # Unmuted peer-creator we follow in our recent inbox: keep total <= cap
                    # by placing them ahead of the oldest subscriber tail slot.
                    seen.add(fid)
                    candidates.insert(0, wu)
                    candidates = candidates[:cap]
        if added_chat == 0 or has_more is False:
            break
        chat_offset += len(rows)

    if not candidates and failures:
        raise RuntimeError("OnlyFans discovery failed: " + "; ".join(failures))
    return candidates[:cap], muted_by_id, seen_at_by_id, last_msg_by_id


async def _preload_db_context(
    account_id: str, fan_ids: list[int],
) -> tuple[dict[int, list[dict[str, Any]]], set[int]]:
    aid = str(account_id)
    msgs_map: dict[int, list[dict[str, Any]]] = {fid: [] for fid in fan_ids}
    if not fan_ids:
        return msgs_map, set()

    async with get_session() as s:
        for i in range(0, len(fan_ids), 200):
            chunk = fan_ids[i:i + 200]
            mrows = (await s.execute(
                select(Message)
                .where(
                    Message.account_id == aid,
                    Message.fan_id.in_(chunk),
                    Message.direction == "in",
                )
                .order_by(Message.fan_id, Message.created_at.desc())
            )).scalars().all()
            grouped: dict[int, list[Any]] = {}
            for m in mrows:
                bucket = grouped.setdefault(int(m.fan_id), [])
                if len(bucket) < MAX_MESSAGES_FOR_JEV:
                    bucket.append(m)
            for fid, rows in grouped.items():
                msgs_map[fid] = _format_db_messages(rows)

    paid_ids: set[int] = set()
    for i in range(0, len(fan_ids), 200):
        paid_ids |= await content_payer_fans(aid, fan_ids[i:i + 200])
    return msgs_map, paid_ids


@dataclass
class AutoMuteJob:
    job_id: str
    account_id: str
    limit: int
    dry_run: bool
    force_recheck: bool
    status: str = "running"          # running | done | cancelled | error
    phase: str = "fetching_subs"     # fetching_subs | scanning | done
    total_candidates: int = 0
    checked: int = 0
    muted: int = 0
    would_mute: int = 0
    already_muted: int = 0
    kept: int = 0
    skipped_payer: int = 0
    skipped_override: int = 0
    errors: int = 0
    mute_failed: int = 0
    jev_calls: int = 0
    error: str | None = None
    started_at: str = field(default_factory=lambda: datetime.utcnow().isoformat() + "Z")
    finished_at: str | None = None
    _seq: int = 0
    _items: list[dict[str, Any]] = field(default_factory=list)
    _cancel: bool = False
    _task: asyncio.Task | None = None

    @property
    def last_seq(self) -> int:
        return self._seq

    async def wait(self) -> dict[str, Any]:
        """Final snapshot once the scan task finishes."""
        if self._task is not None:
            # Shielded: a cancelled waiter (HTTP client gone) must not kill the scan.
            return await asyncio.shield(self._task)
        return self.snapshot()

    def push_item(self, item: dict[str, Any]) -> None:
        self._seq += 1
        entry = {"seq": self._seq, **item}
        self._items.append(entry)
        if len(self._items) > JOB_MAX_ITEMS:
            self._items = self._items[-JOB_MAX_ITEMS:]
        self.checked += 1
        v = item.get("verdict")
        if v == "muted":
            self.muted += 1
        elif v == "would_mute":
            self.would_mute += 1
        elif v == "already_muted":
            self.already_muted += 1
        elif v == "fan":
            self.kept += 1
        elif v == "payer":
            self.skipped_payer += 1
        elif v == "override":
            self.skipped_override += 1
        elif v == "error":
            self.errors += 1
        if item.get("mute_failed"):
            self.mute_failed += 1
        if item.get("method") == "jev":
            self.jev_calls += 1

    def mark_unmuted(self, fan_id: int) -> None:
        """An operator unmuted a fan this job muted: show it as an override."""
        for it in self._items:
            if int(it.get("fan_id") or 0) == int(fan_id) and it.get("verdict") == "muted":
                it["verdict"] = "override"
                it["muted_now"] = False
                it["reason"] = "unmuted by operator (override saved)"
                if self.muted > 0:
                    self.muted -= 1
                self.skipped_override += 1

    def snapshot(self, since: int = 0) -> dict[str, Any]:
        items = [it for it in self._items if int(it.get("seq", 0)) > since]
        return {
            "job_id": self.job_id,
            "account_id": self.account_id,
            "limit": self.limit,
            "dry_run": self.dry_run,
            "force_recheck": self.force_recheck,
            "status": self.status,
            "phase": "stopping" if (self._cancel and self.status == "running") else self.phase,
            "cancel_requested": self._cancel,
            "total_candidates": self.total_candidates,
            "checked": self.checked,
            "muted": self.muted,
            "would_mute": self.would_mute,
            "already_muted": self.already_muted,
            "kept": self.kept,
            "skipped_payer": self.skipped_payer,
            "skipped_override": self.skipped_override,
            "errors": self.errors,
            "mute_failed": self.mute_failed,
            "jev_calls": self.jev_calls,
            "error": self.error,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "last_seq": self._seq,
            "items": items,
        }


_jobs: dict[str, AutoMuteJob] = {}
_latest_by_account: dict[str, str] = {}


def _prune_jobs() -> None:
    if len(_jobs) <= JOB_RETAIN_COUNT:
        return
    done_ids = [
        jid for jid, j in _jobs.items()
        if j.status != "running" and _latest_by_account.get(j.account_id) != jid
    ]
    for jid in done_ids[:max(0, len(_jobs) - JOB_RETAIN_COUNT)]:
        _jobs.pop(jid, None)


def get_job(job_id: str, *, account_id: str | None = None) -> AutoMuteJob | None:
    j = _jobs.get(job_id)
    if j is None:
        return None
    if account_id is not None and str(j.account_id) != str(account_id):
        return None
    return j


def get_latest_job_for_account(account_id: str) -> AutoMuteJob | None:
    jid = _latest_by_account.get(str(account_id))
    return _jobs.get(jid) if jid else None


def cancel_job(job_id: str, *, account_id: str | None = None) -> AutoMuteJob | None:
    """Request a stop. The job stays 'running' (phase 'stopping') until its
    in-flight workers drain; no mute is written after the request."""
    j = get_job(job_id, account_id=account_id)
    if j is None:
        return None
    j._cancel = True
    return j


def new_job(
    account_id: str,
    *,
    limit: Any = None,
    dry_run: bool = False,
    force_recheck: bool = False,
) -> AutoMuteJob:
    """A fresh, unregistered scan job; the only place the limit is clamped."""
    return AutoMuteJob(
        job_id=f"am_{uuid.uuid4().hex[:10]}",
        account_id=str(account_id),
        limit=clamp_limit(limit),
        dry_run=bool(dry_run),
        force_recheck=bool(force_recheck),
    )


async def run_scan(job: AutoMuteJob, client: Any) -> dict[str, Any]:
    """Scan up to `job.limit` (default 1000) recent subscribers + recent chats,
    evaluate each with profile info + page images + messages + Jev, and mute
    every detected model/creator."""
    aid = job.account_id
    cap = job.limit
    dry_run = job.dry_run
    force_recheck = job.force_recheck

    def _cancelled() -> bool:
        return job._cancel

    try:
        job.phase = "fetching_subs"
        candidates, muted_by_id, seen_at_by_id, last_msg_by_id = await _collect_candidates(
            client, cap, account_id=aid, cancel_check=_cancelled,
        )
        if job._cancel:
            job.status = "cancelled"
            job.phase = "done"
            job.finished_at = datetime.utcnow().isoformat() + "Z"
            return job.snapshot()

        # Fallback to local DB fans only when OF listing succeeded but was empty.
        if not candidates:
            async with get_session() as s:
                frows = (await s.execute(
                    select(Fan)
                    .where(Fan.account_id == aid)
                    .order_by(Fan.last_message_received_at.desc(), Fan.updated_at.desc())
                    .limit(cap)
                )).scalars().all()
            candidates = [
                {
                    "id": int(f.fan_id),
                    "username": f.of_username,
                    "name": f.of_display_name,
                    "avatar": f.avatar_url,
                }
                for f in frows
            ]

        job.total_candidates = len(candidates)
        job.phase = "scanning"

        fan_ids = [int(u["id"]) for u in candidates if u.get("id") is not None]
        msgs_map, paid_ids = await _preload_db_context(aid, fan_ids)

        # Run in bounded windows so items stream into the popup in real time while
        # still keeping Jev calls parallelized up to JEV_CONCURRENCY.
        window = JEV_CONCURRENCY * 2
        for start in range(0, len(candidates), window):
            if job._cancel:
                break
            batch = candidates[start:start + window]

            async def _one(u: dict[str, Any]) -> dict[str, Any]:
                fid = int(u["id"])
                return await evaluate_and_automute_one(
                    aid,
                    fid,
                    client,
                    seed_user=u,
                    db_messages=msgs_map.get(fid),
                    chat_muted=muted_by_id.get(fid),
                    chat_seen_at=seen_at_by_id.get(fid),
                    content_paid=fid in paid_ids,
                    chat_last_msg=last_msg_by_id.get(fid),
                    dry_run=dry_run,
                    force_recheck=force_recheck,
                    cancel_check=_cancelled,
                )

            tasks = [asyncio.create_task(_one(u)) for u in batch]
            for fut in asyncio.as_completed(tasks):
                try:
                    item = await fut
                except Exception as e:  # noqa: BLE001
                    item = {
                        "fan_id": 0,
                        "username": None,
                        "name": None,
                        "avatar": None,
                        "verdict": "error",
                        "is_model": False,
                        "muted_now": False,
                        "method": "error",
                        "score": None,
                        "jev_scores": None,
                        "reason": f"{type(e).__name__}: {e}"[:150],
                        "signals": {},
                        "jev_error": None,
                        "ms": 0,
                        "at": datetime.utcnow().isoformat() + "Z",
                    }
                if item.get("verdict") != "cancelled":
                    job.push_item(item)

        if job.muted > 0 and not dry_run:
            relay_cache.invalidate("list_chats", aid)
            relay_cache.invalidate("roster_count", aid)

        job.status = "cancelled" if job._cancel else "done"
        if not job._cancel and job.mute_failed and job.muted == 0:
            job.status = "error"
            job.error = f"OnlyFans refused all {job.mute_failed} mutes"
        job.phase = "done"
        job.finished_at = datetime.utcnow().isoformat() + "Z"
        return job.snapshot()
    except asyncio.CancelledError:
        job.status = "cancelled"
        job.phase = "done"
        job.finished_at = datetime.utcnow().isoformat() + "Z"
        raise
    except Exception as e:  # noqa: BLE001
        log.warning("creator_mute scan failed account=%s: %s", aid, e, exc_info=True)
        job.status = "error"
        job.phase = "done"
        job.error = f"{type(e).__name__}: {e}"[:300]
        job.finished_at = datetime.utcnow().isoformat() + "Z"
        return job.snapshot()


def _running_scan(account_id: str) -> AutoMuteJob | None:
    """The account's scan that is really still running (a task that died
    without finalizing its status does not count)."""
    j = get_latest_job_for_account(account_id)
    if j is None or j.status != "running" or (j._task is not None and j._task.done()):
        return None
    return j


class ScanAlreadyRunning(Exception):
    def __init__(self, job: AutoMuteJob):
        super().__init__("an auto-mute scan with different settings is already running")
        self.job = job


def start_scan_job(
    account_id: str,
    client: Any,
    *,
    limit: int | None = None,
    dry_run: bool = False,
    force_recheck: bool = False,
) -> AutoMuteJob:
    """Start a scan, or reconnect to the account's running one when the settings
    match. Raises ScanAlreadyRunning when a scan with other settings is running."""
    job = new_job(account_id, limit=limit, dry_run=dry_run, force_recheck=force_recheck)
    existing = _running_scan(job.account_id)
    if existing is not None:
        if (existing.limit, existing.dry_run, existing.force_recheck) == (job.limit, job.dry_run, job.force_recheck):
            return existing
        raise ScanAlreadyRunning(existing)

    _jobs[job.job_id] = job
    _latest_by_account[job.account_id] = job.job_id
    _prune_jobs()
    job._task = asyncio.create_task(run_scan(job, client))
    return job


# ── inbound ─────────────────────────────────────────────────────────────────
_inbound_inflight: dict[tuple[str, int], tuple[Any, asyncio.Future]] = {}
# Per-fan "don't retry before" (monotonic) after a timeout behind a running scan,
# which writes no cooldown stamp.
_inbound_retry_after: dict[tuple[str, int], float] = {}
INBOUND_RETRY_FLOOR_S = 60.0


async def maybe_auto_mute_on_inbound(account_id: str, fan_id: int) -> bool:
    """Real-time guard called on inbound DMs for unchecked $0 senders.
    Returns True only when the sender is a confirmed, muted model. Never raises."""
    aid = str(account_id)
    fid = int(fan_id)
    key = (aid, fid)
    loop = asyncio.get_running_loop()
    # A burst of messages costs one lookup, and every caller waits for its
    # verdict: a False here lets the welcome / AI reply go out to a model.
    cur = _inbound_inflight.get(key)
    if cur is None or cur[0] is not loop:
        fut = asyncio.ensure_future(_inbound_guarded(aid, fid))
        _inbound_inflight[key] = (loop, fut)

        def _done(f: asyncio.Future, k: tuple[str, int] = key) -> None:
            if _inbound_inflight.get(k, (None, None))[1] is f:
                _inbound_inflight.pop(k, None)

        fut.add_done_callback(_done)
        cur = (loop, fut)
    return await asyncio.shield(cur[1])


async def _inbound_guarded(aid: str, fid: int) -> bool:
    try:
        until = _inbound_retry_after.get((aid, fid))
        if until is not None:
            if time.monotonic() < until:
                return False
            _inbound_retry_after.pop((aid, fid), None)
        return await _inbound_check(aid, fid)
    except Exception:  # noqa: BLE001
        log.debug("maybe_auto_mute_on_inbound failed account=%s fan=%s", aid, fid, exc_info=True)
        return False


async def _inbound_check(aid: str, fid: int) -> bool:
    async with get_session() as s:
        fan = await s.get(Fan, (aid, fid))
        skip_reason = (await s.execute(
            select(SkipList.reason).where(SkipList.account_id == aid, SkipList.fan_id == fid)
        )).scalar_one_or_none()
    if fan is None:
        return False
    status = getattr(fan, "creator_check_status", None)
    if _cooldown_active(status, getattr(fan, "creator_check_at", None)):
        return False
    if status == "fan":
        # Only re-check a previously-cleared fan if his newest message is priced
        # (a PPV) or carries creator-only promo-editor markup (a fan can type
        # "unlock this" too).
        async with get_session() as s:
            latest = (await s.execute(
                select(Message.body, Message.price_cents)
                .where(
                    Message.account_id == aid,
                    Message.fan_id == fid,
                    Message.direction == "in",
                )
                .order_by(Message.created_at.desc())
                .limit(1)
            )).first()
        latest_body, latest_price = (latest or (None, 0))
        if not (int(latest_price or 0) > 0 or (latest_body and PROMO_STRONG_HTML_RE.search(latest_body))):
            return False
    if await _protection(aid, fid, fan) is not None:
        return False
    if getattr(fan, "is_muted", False) and status == "model":
        if skip_reason is None:
            await mark_muted_creator_skip(aid, fid)
        return True

    import automation_executor as ax
    try:
        client = await asyncio.to_thread(ax._make_client, aid)
    except Exception:  # noqa: BLE001
        # No live OF session in this process (or unit test without session) → skip silently.
        return False

    try:
        res = await asyncio.wait_for(
            evaluate_and_automute_one(
                aid,
                fid,
                client,
                content_paid=False,
                dry_run=False,
                force_recheck=(status == "fan"),
            ),
            timeout=INBOUND_TIMEOUT_S,
        )
    except asyncio.TimeoutError:
        # Behind a running scan the wait is the OF queue, not this fan: no cooldown,
        # his next message retries.
        if _running_scan(aid) is None:
            await _stamp_check(aid, fid, "error", f"inbound check timed out after {INBOUND_TIMEOUT_S:.0f}s")
        else:
            now_m = time.monotonic()
            for k in [k for k, v in _inbound_retry_after.items() if v <= now_m]:
                _inbound_retry_after.pop(k, None)
            _inbound_retry_after[(aid, fid)] = now_m + INBOUND_RETRY_FLOOR_S
        return False
    if res.get("muted_now"):
        relay_cache.invalidate("list_chats", aid)
        relay_cache.invalidate("roster_count", aid)
        log.info(
            "inbound_auto_muted_model account=%s fan=%s method=%s reason=%s",
            aid, fid, res.get("method"), res.get("reason"),
        )
    return bool(res.get("is_model")) and res.get("verdict") in ("muted", "already_muted")


# ── operator toggles ────────────────────────────────────────────────────────
async def _apply_mute_transition(account_id: str, fan_id: int, *, muted: bool) -> str | None:
    async with get_session() as s:
        return await apply_mute_transition(s, account_id, fan_id, muted=muted)


async def record_manual_mute_state(account_id: str, fan_id: int, *, muted: bool) -> None:
    """Keep local Fan.is_muted, SkipList('muted_creator'), and operator override
    in sync immediately when an operator toggles mute in the UI. Any manual
    unmute saves the override and remembers the status it replaced
    (creator_check_json.override_of); a manual re-mute restores that status —
    'model' (and so the skip) only for a non-paying confirmed model."""
    aid = str(account_id)
    fid = int(fan_id)
    await _apply_mute_transition(aid, fid, muted=muted)
    if not muted:
        latest = get_latest_job_for_account(aid)
        if latest is not None:
            latest.mark_unmuted(fid)
    relay_cache.invalidate("list_chats", aid)
    relay_cache.invalidate("roster_count", aid)
