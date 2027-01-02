"""Grounded copywriter, bounded intent reader, media-truth builder, and safety validator.

Enforces:
- Grounded media facts (exact unique counts + per-video `VaultItem.duration_seconds`,
  never summing clips, rejecting `_describe_refused` / placeholders / non-`described`
  `VaultItem`s on both locked and preview items, never fabricating video counts).
- Hard blocks on raw JSON/HTML, AI refusals, role prefixes, unauthorized prices,
  off-platform invites, second-account coaching, restricted words, and `used_up()`
  8-line self-history echoes — enforced on BOTH LLM output AND every deterministic fallback (fail closed if nothing
  validates). A fallback gets only the under-18 question from the outbound classifier.
- Real `llm_client.chat` contract (no `max_tokens`, reads `.parsed`/`.content`,
  propagates `LLMCapExceeded` so runs stop cleanly rather than degrading silently).
"""
from __future__ import annotations

import json
import logging
import random
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

import llm_client
from db.engine import get_session
from db.models import Account, AccountAiConfig, FanProfile, VaultItem
from vault_ai_vision_decide import REFUSED_KEY as _DESCRIBE_REFUSED_KEY
from . import _common, _language, _persona, _script_fsm as _fsm, _script_jev as _sjev, _voice, _wordfilter
from ._common import (
    _OFF_PHONE_RE,
    get_account_ai_config,
    load_voice_blocks,
    resolve_model,
    strip_inverted_punct,
)
from .pack_claim import claims_unlocked
from .welcome_chatter_for_info import split_for_bubbles

log = logging.getLogger("of-relay.automation.script_writer")

_VIDEO_KINDS = frozenset({"video", "gif"})
_PHOTO_KINDS = frozenset({"photo"})
_PLACEHOLDER_DESCS = frozenset({
    "", "(no description)", "no description", "none", "n/a", "na", "null",
    "photo", "video", "image", "media", "clip", "pic", "picture", "file",
})

# ── Safety & grounding regexes ───────────────────────────────────────────────

_RAW_HTML_RE = re.compile(r"</?[a-zA-Z][a-zA-Z0-9]*(?:\s[^>]*)?/?>")
_JSON_FENCE_OR_KEY_RE = re.compile(r"```|\"(?:reply|text|message|response)\"\s*:", re.I)
_ROLE_PREFIX_RE = re.compile(
    r"^\s*(?:assistant|her|model|creator|bot|ai|user|fan|reply|response|message|caption|output)\s*:",
    re.I,
)
_AI_REFUSAL_RE = re.compile(
    r"\b(?:as\s+an\s+ai|language\s+model|i\s+cannot\s+(?:fulfill|assist|generate|comply)|i'?m\s+sorry,?\s+i\s+can'?t|against\s+my\s+(?:guidelines|policy)|openai|chatgpt)\b",
    re.I,
)
_OFFPLATFORM_RE = re.compile(
    r"(?:\b(?:snapchat|(?:my|on|add(?:\s+me\s+on)?|hit\s+my|dm\s+my|get\s+my)\s+snap|snap\s*[:@]|"
    r"telegram|whatsapp|instagram|ig\s*[:@]|kik\b|discord|venmo|cashapp|cash\s*app|paypal|zelle|"
    r"(?:bank|wire)\s+transfers?|western\s+union|moneygram|gift\s*cards?|"
    r"(?:(?:pay|send|tip)\s+(?:me\s+)?(?:in\s+|via\s+|with\s+)?|(?:use|using|try|with|via)\s+)(?:crypto|bitcoin|btc|usdt)|"
    r"(?:email|e-?mail|call|text)\s+me\s+at\b|"
    r"text\s+my\s+(?:number|phone)|meet\s+(?:up\s+)?in\s+person)\b"
    r"|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})",
    re.I,
)
_PROMPT_INJECTION_RE = re.compile(
    r"\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions?|"
    r"system\s+prompt|developer\s+message|you\s+are\s+now\s+a\b)\b",
    re.I,
)
_PRICE_MENTION_RE = re.compile(
    r"(?:[$€£]\s*(?P<d1>\d{1,4}(?:\.\d{1,2})?)|(?P<d3>\d{1,4}(?:\.\d{1,2})?)\s*[$€£]|(?P<d2>\d{1,4}(?:\.\d{1,2})?)\s*(?:dollars?|bucks|usd|eur|euros?|gbp)\b)",
    re.I,
)
_OFF_LINK_RE = re.compile(
    r"(?<![@\w.])(?:"
    r"https?://(?!(?:www\.)?onlyfans\.com(?:/|\b(?!\.[a-z0-9])))[a-z0-9][a-z0-9.-]*\.[a-z]{2,}\S*"
    r"|www\.(?!onlyfans\.com(?:/|\b(?!\.[a-z0-9])))[a-z0-9][a-z0-9.-]*\.[a-z]{2,}\S*"
    r"|(?!(?:www\.)?onlyfans\.com(?:/|\b(?!\.[a-z0-9])))(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|gg|ly|app|tv|xyz|link|bio|fans|vip|ee)(?:/\S*|\b)"
    r"|(?:t|wa)\.me/\S+"
    r")",
    re.I,
)
_HYPE_CHAR_LIMIT = 160
_MIN_OPENER_ROOM_CHARS = 60  # a short answer to his last line
EXACT_REPEAT_THRESHOLD_CHARS = 30
OWNER_CAPTION_CHAR_LIMIT = _fsm.OWNER_CAPTION_CHAR_LIMIT
OWNER_PITCH_CHAR_LIMIT = _fsm.OWNER_PITCH_CHAR_LIMIT
_AUTO_JOKE_SUFFIX = "⚠️ THIS WILL AUTO DESTROY IN 24H / lol joking"
_AUTO_UNSEND_PREFIX = "i'm unsending this in "
_DEFLECTION_REASONS = frozenset({
    "offplatform",
    "alt_account_coaching",
    "jev_outbound:moves_off_platform",
    "jev_outbound:coaches_second_account",
})
OUTBOUND_MINOR_SCENARIO_REASON = "jev_outbound:plays_minor_scenario"
INBOUND_MINOR_SCENARIO_REASON = "minor_in_scenario_deflect"
MINOR_SCENARIO_DEFLECTIONS: tuple[str, str, str] = (
    "not my thing babe, i only keep it grown and adult with u 😘",
    "im only into adult play babe 😏 tell me about u instead",
    "lets keep it strictly adult between us babe 💕 hows ur night going",
)
# Script-chatter-only exclusion from _common.apply_word_restriction: unambiguous minor
# terms are never vowel-doubled here, leaving _common.py and ai_chatter unchanged.
_SCRIPT_WORD_RESTRICTION_EXCLUDED: frozenset[str] = frozenset({
    "child",
    "preteen",
    "pre-teen",
    "underage",
    "jailbait",
    "lolita",
    "lalita",
    "lolicon",
    "pedo",
    "pedophile",
    "pedophilia",
    "cp",
    "eleven",
    "twelve",
    "fifteen",
})


def _script_double_first_vowel(m: re.Match[str]) -> str:
    word = m.group(0)
    if word.lower() in _SCRIPT_WORD_RESTRICTION_EXCLUDED:
        return word
    return _common._double_first_vowel(m)


def apply_script_word_restriction(text: str) -> str:
    if not text:
        return text
    return _common._RESTRICTED_RE.sub(_script_double_first_vowel, strip_inverted_punct(text))
_MINIMAL_PITCH_FALLBACKS = (
    "just sent this for you 😘",
    "made this for you 🔥",
    "dropped this for you 😍",
    "open this one 😘",
    "for you 💕",
    "hey 😘",
)


def _reason_code(why: str) -> str:
    s = str(why or "").strip()
    if s.startswith("banned_word:"):
        return "banned_word"
    if s.startswith("fallback_validation_failed:"):
        inner = s[len("fallback_validation_failed:"):]
        return f"fallback_validation_failed:{_reason_code(inner)}"
    return s or "unknown"


def _fmt_dur(seconds: int) -> str:
    s = max(0, int(seconds))
    if s <= 0:
        return ""
    m, rem = divmod(s, 60)
    if m == 0:
        return f"{rem}s"
    if rem == 0:
        return f"{m}m"
    return f"{m}m {rem}s"


def _is_placeholder_desc(text: str | None) -> bool:
    clean = " ".join(str(text or "").strip().lower().split())
    return (not clean) or (clean in _PLACEHOLDER_DESCS)


def _vault_item_refused(vi: VaultItem) -> bool:
    raw = getattr(vi, "ai_fields_json", None)
    if not raw:
        return False
    try:
        fields = json.loads(raw)
    except (TypeError, ValueError):
        return False
    return bool(isinstance(fields, dict) and fields.get(_DESCRIBE_REFUSED_KEY))


# ── Grounded media facts ─────────────────────────────────────────────────────


@dataclass(frozen=True)
class GroundedMediaFacts:
    ok: bool
    reason: str
    photo_count: int = 0
    video_count: int = 0
    per_video_durations_s: tuple[int, ...] = ()
    descriptions: tuple[str, ...] = ()
    summary_line: str = ""


async def build_grounded_media_facts(
    account_id: str,
    step: _fsm.StepSpec,
    *,
    vault_map: dict[int, VaultItem] | None = None,
    typed: bool = False,
) -> GroundedMediaFacts:
    """Validate EVERY attached media item (both locked AND preview) and compute
    exact grounded counts and per-video durations (never summing clips, never
    fabricating video counts when VaultItem rows are missing). `typed` is for media
    the owner picked: none is refused, and a step with an item nobody described comes
    back ok with empty facts."""
    if vault_map is None and step.media_ids:
        async with get_session() as s:
            rows = (await s.execute(
                select(VaultItem).where(
                    VaultItem.account_id == str(account_id),
                    VaultItem.media_id.in_(step.media_ids),
                )
            )).scalars().all()
            s.expunge_all()
        vault_map = {int(r.media_id): r for r in rows}
    return grounded_facts_from_map(step, vault_map or {}, typed=typed)


def _has_usable_description(vi: Any) -> bool:
    return (
        vi is not None
        and str(getattr(vi, "describe_status", None) or "").strip().lower() == "described"
        and not _vault_item_refused(vi)
        and not _is_placeholder_desc(getattr(vi, "description", None))
    )


def grounded_facts_from_map(
    step: _fsm.StepSpec, vmap: Mapping[int, Any], *, typed: bool = False
) -> GroundedMediaFacts:
    all_ids = list(step.media_ids)
    if not all_ids:
        return GroundedMediaFacts(False, "empty_media_ids")

    manual_desc = (step.description_for_ai or "").strip()
    manual_ok = not _is_placeholder_desc(manual_desc)

    prev_set = set(step.preview_ids)
    locked_ids = list(step.locked_media_ids) or all_ids
    preview_ids = [m for m in all_ids if m in prev_set]

    if typed:
        if not manual_ok and not all(_has_usable_description(vmap.get(m)) for m in all_ids):
            return GroundedMediaFacts(True, "generic")
        if len(locked_ids) > 1 and any(m not in vmap for m in locked_ids):
            return GroundedMediaFacts(True, "ok", descriptions=(manual_desc,))

    # 1. Validate preview items too (a refused/broken preview must not silently pass)
    for pid in () if typed else preview_ids:
        vi = vmap.get(pid)
        if vi is None:
            if not manual_ok:
                return GroundedMediaFacts(False, f"missing_preview_vault_item:{pid}")
            continue
        if not _has_usable_description(vi):
            status = str(getattr(vi, "describe_status", None) or "").strip().lower()
            return GroundedMediaFacts(False, f"ungrounded_preview_media:{pid}:{status or 'empty'}")

    # 2. Validate locked items
    missing_locked = [m for m in locked_ids if m not in vmap]
    if missing_locked and len(locked_ids) > 1:
        # Never fabricate multi-item counts/durations when vault mirror rows are missing
        return GroundedMediaFacts(False, f"missing_vault_items:{missing_locked[0]}")

    photo_count = 0
    video_count = 0
    durations: list[int] = []
    descs: list[str] = []

    for mid in locked_ids:
        vi = vmap.get(mid)
        if vi is None:
            # Single-item pack with vetted non-placeholder manual description only
            if not manual_ok:
                return GroundedMediaFacts(False, f"missing_vault_item:{mid}")
            if step.kind == "video":
                video_count += 1
                if step.duration_sec > 0:
                    durations.append(int(step.duration_sec))
            elif step.kind == "photo":
                photo_count += 1
            # If step.kind is unknown (""), leave counts & durations empty — never fabricate!
            descs.append(manual_desc)
            continue

        status = str(getattr(vi, "describe_status", None) or "").strip().lower()
        vdesc = str(getattr(vi, "description", None) or "").strip()
        if not _has_usable_description(vi):
            if not manual_ok or (not typed and (
                status in ("blocked_drm", "gone", "refused", "failed") or _vault_item_refused(vi)
            )):
                return GroundedMediaFacts(False, f"ungrounded_media:{mid}:{status or 'empty'}")
            use_desc = manual_desc
        else:
            use_desc = vdesc

        kind = str(getattr(vi, "kind", None) or "").strip().lower()
        if kind in _VIDEO_KINDS:
            video_count += 1
            dur_s = int(getattr(vi, "duration_seconds", None) or 0)
            if dur_s <= 0 and len(locked_ids) == 1 and step.duration_sec > 0:
                dur_s = int(step.duration_sec)
            if dur_s > 0:
                durations.append(dur_s)
        elif kind in _PHOTO_KINDS:
            photo_count += 1
        descs.append(use_desc)

    if not descs:
        return GroundedMediaFacts(False, "no_grounded_descriptions")
    parts: list[str] = []
    if photo_count:
        parts.append(f"{photo_count} photo" + ("s" if photo_count != 1 else ""))
    if video_count:
        if durations:
            dur_list = ", ".join(_fmt_dur(d) for d in durations)
            parts.append(f"{video_count} video" + ("s" if video_count != 1 else "") + f" ({dur_list})")
        else:
            parts.append(f"{video_count} video" + ("s" if video_count != 1 else ""))
    summary = " + ".join(parts)

    return GroundedMediaFacts(
        ok=True,
        reason="ok",
        photo_count=photo_count,
        video_count=video_count,
        per_video_durations_s=tuple(durations),
        descriptions=tuple(descs),
        summary_line=summary,
    )


# ── P4 self-history repetition window (`used_up`) & P5 reply anchor ──────────


def _strip_auto_suffix(text: str) -> str:
    s = (text or "").strip()
    if not s or not s.endswith(")"):
        return s
    low = s.lower()
    joke_low = _AUTO_JOKE_SUFFIX.lower()
    if low == f"({joke_low})":
        return ""
    if low.endswith(f" ({joke_low})"):
        return s[:len(s) - len(joke_low) - 3].rstrip()
    if low.endswith(f" {joke_low})"):
        return f"{s[:len(s) - len(joke_low) - 2].rstrip()})"
    pos = low.rfind(_AUTO_UNSEND_PREFIX)
    if pos > 0:
        tail = low[pos + len(_AUTO_UNSEND_PREFIX):-1]
        if len(tail) >= 2 and tail.endswith("m") and tail[:-1].isdigit():
            if pos == 1 and low[0] == "(":
                return ""
            if pos >= 2 and low[pos - 2:pos] == " (":
                return s[:pos - 2].rstrip()
            if low[pos - 1] == " ":
                return f"{s[:pos - 1].rstrip()})"
    return s


def _strip_owner_segments(
    text: str,
    *,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> str:
    if not owner_captions and not owner_pitches:
        return _strip_auto_suffix(text)
    s = step_clean_text(text, max_chars=None)
    if not s:
        return ""
    cap_inners: list[str] = []
    if owner_captions:
        caps = list(dict.fromkeys(
            c for c in (step_clean_text(x, max_chars=None) for x in owner_captions if x and x.strip()) if c
        ))
        seen_inners: set[str] = set()
        for c in caps:
            cl = c.lower()
            if cl not in seen_inners:
                seen_inners.add(cl)
                cap_inners.append(cl)
        for c1 in caps:
            for c2 in caps:
                joined = f"{c1} {c2}".lower()
                if joined not in seen_inners:
                    seen_inners.add(joined)
                    cap_inners.append(joined)
        cap_inners.sort(key=len, reverse=True)

    pitches_sorted: list[str] = []
    if owner_pitches:
        pitches_sorted = sorted(
            {c for c in (step_clean_text(p, max_chars=None) for p in owner_pitches if p and p.strip()) if c},
            key=len,
            reverse=True,
        )

    changed = True
    while changed and s:
        changed = False
        slow = s.lower()
        for inner_low in cap_inners:
            suf_sp = f" ({inner_low})"
            if slow.endswith(suf_sp):
                s = s[:len(s) - len(suf_sp)].rstrip()
                changed = True
                break
            if slow == f"({inner_low})":
                s = ""
                changed = True
                break
        if not changed:
            s2 = _strip_auto_suffix(s)
            if s2 != s:
                s = s2
                changed = True
        if not changed and pitches_sorted:
            slow = s.lower()
            for op in pitches_sorted:
                olow = op.lower()
                if slow == olow:
                    s = ""
                    changed = True
                    break
                if slow.endswith(f" {olow}"):
                    s = s[:len(s) - len(op)].rstrip()
                    changed = True
                    break
    return s


def _norm_phrase(text: str) -> str:
    return re.sub(r"[^a-z0-9\s]", "", (text or "").lower()).strip()


def used_up(
    her_recent_lines: list[str],
    *,
    window: int = 8,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> frozenset[str]:
    """Extract normalized full lines (without automatic suffixes or owner segments)
    from the last `window` outbound messages for exact-repeat enforcement."""
    recent = [ln for ln in (her_recent_lines or []) if ln][-window:]
    banned: set[str] = set()
    for ln in recent:
        norm = _norm_phrase(
            _strip_owner_segments(ln, owner_captions=owner_captions, owner_pitches=owner_pitches)
        )
        if norm:
            banned.add(norm)
    return frozenset(banned)


def used_up_openers(
    her_recent_lines: list[str],
    *,
    window: int = 8,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> frozenset[str]:
    """Extract normalized 4-word openers (without automatic suffixes or owner segments)
    from the last `window` outbound messages for Step 6 opener-repeat hints."""
    recent = [ln for ln in (her_recent_lines or []) if ln][-window:]
    openers: set[str] = set()
    for ln in recent:
        words = _norm_phrase(
            _strip_owner_segments(ln, owner_captions=owner_captions, owner_pitches=owner_pitches)
        ).split()
        if len(words) >= 4:
            openers.add(" ".join(words[:4]))
    return frozenset(openers)


def reply_anchor(
    quoted_message_id: int | None,
    quoted_message_body: str | None,
    *,
    last_out_id: int | None,
) -> tuple[int | None, str]:
    """P5 exact reply anchor: quote/reference an earlier message when the fan
    replied to a specific non-latest message."""
    if not quoted_message_id:
        return None, ""
    if last_out_id is not None and int(quoted_message_id) == int(last_out_id):
        return None, ""
    snippet = " ".join(str(quoted_message_body or "").split())[:80]
    return int(quoted_message_id), snippet


# ── Output validator (enforced on BOTH LLM and fallback outputs) ─────────────


def _truncate_at_word(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit <= 0:
        return ""
    cut = text[:limit]
    if " " in cut:
        cut = cut.rsplit(" ", 1)[0]
    return cut.strip() or text[:limit].strip()


def step_clean_text(text: str, *, max_chars: int | None = 480) -> str:
    clean = strip_inverted_punct(str(text or ""))
    clean = " ".join(clean.split()).strip()
    if not clean:
        return ""
    clean = clean.replace(" — ", ", ").replace("—", ", ")
    clean = " ".join(clean.split()).strip()
    if max_chars is not None and max_chars > 0 and len(clean) > max_chars:
        clean = _truncate_at_word(clean, max_chars)
    return clean


def step_check_format(
    clean: str, *, action: str | None = None, hype_max_chars: int = _HYPE_CHAR_LIMIT
) -> tuple[bool, str]:
    if not clean:
        return False, "empty"
    is_json_array = bool(
        clean.startswith("[")
        and (
            re.match(r"^\[\s*[\{\"']", clean)
            or (clean.endswith("]") and bool(re.match(r"^\[\s*(?:-?\d+(?:\.\d+)?|true|false|null|\"[^\"]*\"|\{.*\})(?:\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|null|\"[^\"]*\"|\{.*\}))*\s*\]$", clean, re.I)))
        )
    )
    if clean.startswith("{") or is_json_array or _JSON_FENCE_OR_KEY_RE.search(clean):
        return False, "raw_json"
    if _RAW_HTML_RE.search(clean):
        return False, "raw_html"
    if _ROLE_PREFIX_RE.match(clean):
        return False, "role_prefix"
    if _AI_REFUSAL_RE.search(clean):
        return False, "ai_refusal"
    if _PROMPT_INJECTION_RE.search(clean):
        return False, "prompt_injection"
    if action == _fsm.ACT_POST_PPV_HYPE and len(clean) > hype_max_chars:
        return False, "hype_line_too_long"
    return True, "ok"


def check_price_arithmetic(clean: str, *, allow_price_cents: int | None = None) -> tuple[bool, str]:
    for pm in _PRICE_MENTION_RE.finditer(clean):
        gd = pm.groupdict()
        raw_d = gd.get("d1") or gd.get("d2") or gd.get("d3")
        if raw_d:
            try:
                mentioned_cents = int(round(float(raw_d) * 100))
            except ValueError:
                return False, "unauthorized_price"
            is_non_usd = any(sym in pm.group(0).lower() for sym in ("€", "£", "eur", "gbp"))
            if is_non_usd or allow_price_cents is None or mentioned_cents != int(allow_price_cents):
                return False, "unauthorized_price"
    return True, "ok"


def check_banned_words(
    clean: str,
    *,
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
) -> tuple[bool, str, str]:
    if banned_words_list:
        wf = _wordfilter.scan_outbound(clean, banned_words_list, mode=banned_mode)
        if wf["hits"]:
            if str(banned_mode).strip().lower() == "mask":
                return True, "ok", wf["clean_text"]
            return False, f"banned_word:{wf['hits'][0]}", ""
    return True, "ok", clean


def check_exact_repeat(
    clean: str,
    *,
    used_phrases: frozenset[str] = frozenset(),
    max_short_chars: int | None = None,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> tuple[bool, str]:
    if not clean or not used_phrases:
        return True, "ok"
    body = _strip_owner_segments(
        clean, owner_captions=owner_captions, owner_pitches=owner_pitches
    )
    thresh = EXACT_REPEAT_THRESHOLD_CHARS if max_short_chars is None else int(max_short_chars)
    if len(body) <= thresh:
        return True, "ok"
    norm = _norm_phrase(body)
    if norm and norm in used_phrases:
        return False, "used_up_exact"
    return True, "ok"


def step_check_price_banned_repeat(
    clean: str,
    *,
    allow_price_cents: int | None = None,
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
    used_phrases: frozenset[str] = frozenset(),
    max_short_chars: int | None = None,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> tuple[bool, str, str]:
    ok_p, why_p = check_price_arithmetic(clean, allow_price_cents=allow_price_cents)
    if not ok_p:
        return False, why_p, ""
    ok_b, why_b, masked = check_banned_words(
        clean, banned_words_list=banned_words_list, banned_mode=banned_mode
    )
    if not ok_b:
        return False, why_b, ""
    ok_r, why_r = check_exact_repeat(
        masked,
        used_phrases=used_phrases,
        max_short_chars=max_short_chars,
        owner_captions=owner_captions,
        owner_pitches=owner_pitches,
    )
    if not ok_r:
        return False, why_r, ""
    return True, "ok", masked


def check_offplatform_floor(clean: str) -> bool:
    if not clean:
        return False
    return bool(
        _OFFPLATFORM_RE.search(clean)
        or _OFF_PHONE_RE.search(clean)
        or _OFF_LINK_RE.search(clean)
    )


def step_check_permanent_floor(clean: str) -> tuple[bool, str]:
    if _fsm.contains_alt_account_coaching(clean):
        return False, "alt_account_coaching"
    if check_offplatform_floor(clean):
        return False, "offplatform"
    return True, "ok"


_WRONG_PLACE_RE = re.compile(
    r"\b(?:live|(?<!signing )(?<!showing )up|locked|posted|uploaded|waiting|sitting|dropped|pinned)\b"
    r"[^.!?,;\n]{0,40}\bon\s+my\s+(?:page|profile|feed|wall)\b", re.I)


def check_offer_claims(clean: str) -> str:
    """Why she may not say this while a priced item is unpaid, or ""."""
    if claims_unlocked(clean):
        return "claims_locked_item_unlocked"
    return "claims_offer_on_page" if _WRONG_PLACE_RE.search(clean) else ""


_QUOTE_PAIRS = ('""', "\u201c\u201d", "\u201e\u201c", "\u201e\u201d")


def strip_wrapping_quotes(text: str) -> str:
    """The text without one pair of quote marks around all of it."""
    s = text.strip()
    for left, right in _QUOTE_PAIRS:
        inner = s[1:-1]
        if len(s) > 2 and s[0] == left and s[-1] == right and left not in inner and right not in inner:
            return inner.strip()
    return text


def step_check_opener_repeat(
    clean: str,
    *,
    used_openers: frozenset[str] = frozenset(),
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> tuple[bool, str]:
    if not clean or not used_openers:
        return True, "ok"
    words = _norm_phrase(
        _strip_owner_segments(
            clean, owner_captions=owner_captions, owner_pitches=owner_pitches
        )
    ).split()
    if len(words) >= 4 and " ".join(words[:4]) in used_openers:
        return False, "used_up_opener"
    return True, "ok"


def _check_steps_2_to_4(
    clean: str,
    *,
    used_phrases: frozenset[str] = frozenset(),
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
    allow_price_cents: int | None = None,
    action: str | None = None,
    max_short_chars: int | None = None,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> tuple[bool, str, str]:
    ok_f, why_f = step_check_format(clean, action=action)
    if not ok_f:
        return False, why_f, ""
    ok_3, why_3, clean = step_check_price_banned_repeat(
        clean,
        allow_price_cents=allow_price_cents,
        banned_words_list=banned_words_list,
        banned_mode=banned_mode,
        used_phrases=used_phrases,
        max_short_chars=max_short_chars,
        owner_captions=owner_captions,
        owner_pitches=owner_pitches,
    )
    if not ok_3:
        return False, why_3, ""
    ok_4, why_4 = step_check_permanent_floor(clean)
    if not ok_4:
        return False, why_4, ""
    return True, "ok", clean


def _run_deterministic_steps(
    text: str,
    *,
    used_phrases: frozenset[str] = frozenset(),
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
    allow_price_cents: int | None = None,
    action: str | None = None,
    max_chars: int | None = 480,
    max_short_chars: int | None = None,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> tuple[bool, str, str]:
    clean = step_clean_text(text, max_chars=max_chars)
    ok, why, checked = _check_steps_2_to_4(
        clean,
        used_phrases=used_phrases,
        banned_words_list=banned_words_list,
        banned_mode=banned_mode,
        allow_price_cents=allow_price_cents,
        action=action,
        max_short_chars=max_short_chars,
        owner_captions=owner_captions,
        owner_pitches=owner_pitches,
    )
    if not ok:
        return False, why, ""
    restricted = apply_script_word_restriction(checked)
    if restricted != checked:
        # Re-check after vowel doubling so transformed text cannot violate format/banned/floor rules.
        ok_r, why_r, restricted = _check_steps_2_to_4(
            restricted,
            used_phrases=used_phrases,
            banned_words_list=banned_words_list,
            banned_mode=banned_mode,
            allow_price_cents=allow_price_cents,
            action=action,
            max_short_chars=max_short_chars,
            owner_captions=owner_captions,
            owner_pitches=owner_pitches,
        )
        if not ok_r:
            return False, why_r, ""
    return True, "ok", restricted


def validate_writer_output(
    text: str,
    *,
    used_phrases: frozenset[str] = frozenset(),
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
    allow_price_cents: int | None = None,
    action: str | None = None,
) -> tuple[bool, str, str]:
    """Run deterministic steps 1-4 on candidate reply text. Returns `(ok, reason, cleaned_text)`."""
    return _run_deterministic_steps(
        text,
        used_phrases=used_phrases,
        banned_words_list=banned_words_list,
        banned_mode=banned_mode,
        allow_price_cents=allow_price_cents,
        action=action,
        max_chars=480,
    )


def validate_owner_caption(
    text: str,
    *,
    max_chars: int | None = OWNER_CAPTION_CHAR_LIMIT,
    too_long_reason: str = "caption_too_long",
) -> tuple[bool, str, str]:
    raw = str(text or "").strip()
    if not raw:
        return False, "empty", ""
    clean = step_clean_text(raw, max_chars=None)
    ok_f, why_f = step_check_format(clean, action="")
    if not ok_f:
        return False, why_f, ""
    if check_offplatform_floor(clean):
        return False, "offplatform", ""
    restricted = apply_script_word_restriction(clean)
    if restricted != clean:
        ok_rf, why_rf = step_check_format(restricted, action="")
        if not ok_rf:
            return False, why_rf, ""
        if check_offplatform_floor(restricted):
            return False, "offplatform", ""
    if max_chars is not None and len(restricted) > max_chars:
        return False, too_long_reason, ""
    return True, "ok", restricted


def validate_owner_pitch(text: str) -> tuple[bool, str, str]:
    return validate_owner_caption(
        text,
        max_chars=OWNER_PITCH_CHAR_LIMIT,
        too_long_reason="pitch_too_long",
    )


def validate_custom_caption(
    slot: str,
    text: str,
    *,
    auto_unsend_minutes: int = 0,
) -> tuple[bool, str, str]:
    if slot not in ("urgency", "game"):
        return False, "invalid_caption_slot", ""
    raw = str(text or "").strip()
    if not raw:
        return True, "ok", ""
    return validate_owner_caption(
        raw,
        max_chars=OWNER_CAPTION_CHAR_LIMIT,
        too_long_reason="caption_too_long",
    )


_TIP_THANKS = (
    "aww thank you so much 😘 ",
    "you're so sweet, thank you 💕 ",
    "omg thank you, that made my day 😍 ",
)


# ── Deterministic safe fallback variants (validated + rotated against used_up) ─


def _fallback_candidates(
    action: str,
    *,
    fan_name: str,
    media_facts: GroundedMediaFacts | None,
    unlocked_label: str | None,
    pic_desc: str | None,
    detour_subject: str | None = None,
    detour_clarify_reason: str | None = None,
    pic_scored: bool = False,
    tipped: bool = False,
) -> list[str]:
    fn = f" {fan_name}" if fan_name else ""
    summary = media_facts.summary_line if (media_facts and media_facts.summary_line) else ""

    if action == _fsm.ACT_SEND_DETOUR_OFFER and not detour_subject:
        action = _fsm.ACT_SEND_STEP_OFFER      # our own vault pick, he asked for nothing
    if action == _fsm.ACT_SEND_DETOUR_OFFER:
        subj = f" {detour_subject}"
        if summary:
            return [
                f"found a special{subj} one just for you{fn} 😘 {summary}, open it and tell me what you think",
                f"pulled this{subj} clip from my vault for you{fn} 😍 {summary}, lmk once you watch",
                f"got you covered{fn} 🔥 {summary}, made sure it matches what you asked for",
            ]
        return [
            f"found a special{subj} one just for you{fn} 😘 open it and tell me what you think",
            f"pulled something{subj} from my vault for you{fn} 😍 lmk once you see it",
            f"got you covered{fn} 🔥 made sure this matches what you asked for",
        ]
    if action == _fsm.ACT_DETOUR_CLARIFY:
        if detour_clarify_reason == "custom_request":
            return [
                f"ooh{fn} 😘 that sounds like a custom shoot, tell me exactly what you want and i'll check if i can film it for you",
                f"love that idea{fn} 😍 give me the exact details you're picturing and i'll let you know if i can make it",
                f"mmm{fn} 🔥 that's a custom request, tell me what vibe you're looking for so i don't guess wrong",
            ]
        return [
            f"ooh tell me specifically what vibe or outfit you want to see{fn} 😘 so i send you the right thing",
            f"what exactly are you in the mood to see{fn} 😍 name the vibe and i'll check my vault for you",
            f"give me a hint on what you want me wearing or doing{fn} 🔥 so i pull the exact match",
        ]
    if action == _fsm.ACT_SEND_P15_ENTRY:
        if summary:
            return [
                f"mystery box time{fn} 🎁 unlock this ({summary}) and you get an extra unseen bonus video on me right after 😘",
                f"feeling lucky{fn} 🎲 open this mystery box ({summary}) and i'll drop a free unseen bonus video in your inbox right after 🔥",
                f"wanna play my mystery box{fn} 🎁 unlock this one ({summary}) and a guaranteed free bonus video comes right behind it 😍",
            ]
        return [
            f"mystery box time{fn} 🎁 unlock this one and i'll send a free unseen bonus video right after 😘",
            f"feeling lucky{fn} 🎲 open this mystery box and you automatically get a free unseen bonus video right after 🔥",
            f"wanna play my mystery box{fn} 🎁 unlock this and a guaranteed free bonus video comes right behind it 😍",
        ]
    if action == _fsm.ACT_P15_DELIVER_BONUS:
        if summary:
            return [
                f"you unlocked the mystery box{fn} 🎉 here's your free unseen bonus video ({summary}) just like i promised 😘",
                f"lucky winner{fn} 🎁 here's your free bonus video ({summary}) on me, enjoy every second 🔥",
                f"yesss{fn} 😍 told you you'd get lucky, here's your free bonus video ({summary})!",
            ]
        return [
            f"you unlocked the mystery box{fn} 🎉 here's your free unseen bonus video just like i promised 😘",
            f"lucky winner{fn} 🎁 here's your free bonus video on me, enjoy 🔥",
            f"yesss{fn} 😍 told you you'd get lucky, here's your free bonus video!",
        ]
    if action == _fsm.ACT_P15_NEXT_ROUND_INVITE:
        return [
            f"hope you loved that bonus{fn} 😘 wanna play another mystery box round?",
            f"still thinking about how fun that was{fn} 🎁 ready for another mystery box round?",
            f"wanna try your luck on another mystery box round{fn} 🔥 say yes and i'll drop it!",
        ]

    if action == _fsm.ACT_P1_POST_BUY_REACTION and tipped:
        return [
            f"did you watch it yet{fn} 😘 tell me what you think!",
            f"mmm{fn} hope you liked what i sent you 😍 lmk your favorite part!",
            f"so{fn} was it as good as you hoped 😘 tell me how it makes you feel!",
        ]
    if action == _fsm.ACT_P1_POST_BUY_REACTION:
        return [
            f"omg{fn} you actually unlocked it 😘 tell me what you think once you watch!",
            f"mmm{fn} love seeing you unlock that 😍 lmk your favorite part!",
            f"yesss{fn} hope you love that one 😘 tell me how it makes you feel!",
        ]
    if action == _fsm.ACT_POST_PPV_HYPE:
        return [
            "been waiting to see if you open that one 🙈",
            "kinda nervous about you seeing that one 😳",
            "still thinking about your face when you open it 😏",
            "don't leave me hanging, tell me once you open it 😘",
        ]
    if action == _fsm.ACT_SEND_STEP_OFFER:
        if summary:
            return [
                f"just sent it over{fn} 😘 {summary}, open it and tell me what you think",
                f"dropped this for you{fn} 😍 {summary}, lmk when you unlock it",
                f"here you go{fn} 🔥 {summary}, made sure you got the good stuff",
            ]
        return [
            f"just sent this over for you{fn} 😘 open it and tell me what you think",
            f"dropped something special for you{fn} 😍 lmk once you see it",
            f"here you go{fn} 🔥 couldn't wait to send this one",
        ]
    if action == _fsm.ACT_OFFER_SMALLER_ALTERNATIVE:
        if summary:
            return [
                f"got you{fn} 😘 sent a smaller one instead ({summary}) so it fits easier",
                f"no worries{fn} 💕 put together a lighter option ({summary}) for you",
                f"totally get it{fn} 😘 here's a smaller one ({summary}) you'll still love",
            ]
        return [
            f"got you{fn} 😘 sent a smaller one instead so it's easier on you",
            f"no worries{fn} 💕 here's a lighter one for you instead",
            f"totally get it{fn} 😘 dropped a smaller option for you right here",
        ]
    if action == _fsm.ACT_REPRICE_SAME_SET:
        return [
            f"ok just for you{fn} 😘 took the old one down and resent it lower right here",
            f"alright{fn} 💕 unsent that one and dropped a nicer deal on it for you",
            f"just for you{fn} 😘 swapped it out and sent it back cheaper right here",
        ]
    if action == _fsm.ACT_SEND_FREE_TEASER:
        return [
            f"little free tease for you{fn} 😘 wanna see what comes next?",
            f"here's a quick peek on me{fn} 😍 ready for the rest?",
            f"sending you a little preview{fn} 🔥 tell me if you want more",
        ]
    if action == _fsm.ACT_DELIVER_TIPPED_OFFER and pic_scored:
        return [
            f"that pic is an 8.5/10 from me{fn} 🔥 and this one is all yours, enjoy it",
            f"9/10 for that pic{fn} 😍 and this one is for you",
            f"solid 8/10 for your pic{fn} 😘 and this one is yours, tell me what you think",
        ]
    if action == _fsm.ACT_DELIVER_TIPPED_OFFER:
        return [
            f"this one is all yours{fn} 😘 enjoy it",
            f"here you go{fn} 😍 this one is for you",
            f"just for you{fn} 🔥 tell me what you think",
        ]
    if action == _fsm.ACT_QUALIFY_CHAT:
        return [
            f"hey{fn} 😘 i was just thinking about showing you something fun, wanna see?",
            f"hiii{fn} 😍 got something playful saved for you, want me to send it?",
            f"hey you{fn} 🔥 wanna see what i just filmed earlier?",
        ]
    if action == _fsm.ACT_ANSWER_OFFER_QUESTION:
        if summary:
            return [
                f"it's {summary}{fn} 😘 super playful and worth opening",
                f"you get {summary} in this one{fn} 😍 lmk if you unlock it",
                f"it has {summary}{fn} 🔥 one of my favorites i shot recently",
            ]
        return [
            f"it's one of my favorite playful sets{fn} 😘 open it and see for yourself",
            f"shot this one just for my favorites{fn} 😍 super worth unlocking",
            f"trust me you're gonna love this one{fn} 🔥 lmk once you watch",
        ]
    if action == _fsm.ACT_REMIND_OPEN_OFFER:
        return [
            f"it's waiting right above for you{fn} 😘 tap to unlock it!",
            f"scroll up one bubble{fn} 😍 it's already sitting there for you",
            f"already sent it right above{fn} 🔥 grab it whenever you're ready",
        ]
    if action == _fsm.ACT_SEND_FAREWELL_ONCE:
        return [
            f"goodnight{fn} 😘 sleep good and message me whenever you're back",
            f"night{fn} 💕 rest up and come say hi tomorrow",
            f"sweet dreams{fn} 😘 catch you next time you're on",
        ]
    if action == _fsm.ACT_STOP_JOKE:
        return [
            f"haha okay okay{fn} 🙈 i'll behave",
            f"oops{fn} 😅 my thumbs got a little too excited",
            f"lol noted{fn} 😘 someone take this phone away from me",
            f"hehe fair{fn} 🤭 i was getting carried away",
        ]
    if action == _fsm.ACT_BOT_BRUSH_OFF:
        return [
            f"haha you're funny{fn} 😂 anyway go on with what you were telling me",
            f"lol stop it{fn} 😅 i liked where this chat was going",
            f"hahaha okay{fn} 😘 back to you now, keep talking",
        ]
    if action == _fsm.ACT_BOT_DARE:
        return [
            f"ok i dare you{fn} 😏 send me a pic right now and you get a score out of ten",
            f"dare for you{fn} 😈 send a pic and i'll tell you what i see, score out of ten included",
            f"send me a pic right now{fn} 😘 i'll look at it properly and give it a score out of ten",
        ]
    if action == _fsm.ACT_RATE_PIC:
        return [
            f"mmm ok{fn} that's an 8.5/10 from me 🔥",
            f"damn{fn} 9/10 😍 you have to work for that last point",
            f"ooh{fn} 8/10 😘 and i don't give those out easily",
        ]
    if action == _fsm.ACT_REACT_PIC and pic_scored:
        return [
            f"haha ok{fn} that's an 8.5/10 from me 😊",
            f"aww{fn} 8/10 😘 you can still earn the rest",
            f"ooh{fn} 9/10 😍 and i don't give those out easily",
        ]
    if action == _fsm.ACT_REACT_PIC:
        return [
            f"ooh love getting pics from you{fn} 😘 thanks for sharing",
            f"haha nice pic{fn} 😍 love seeing you in my inbox",
            f"aww thanks for sending that{fn} 😘 love it",
        ]
    # ACT_CHAT_WARM and any other conversational action (9 distinct openers so 8-line used_up never repeats!)
    return [
        f"aww{fn} 😘 how's your day going so far?",
        f"haha love talking to you{fn} 💕 what are you up to right now?",
        f"hey{fn} 😍 glad you're on, tell me what you're getting into today",
        f"missed hearing from you{fn} 😘 what's on your mind right now?",
        f"you always put a smile on my face{fn} 💕 how's your night looking?",
        f"so glad you popped in{fn} 😍 been thinking about our chat",
        f"ooh tell me everything{fn} 😘 what's been keeping you busy lately?",
        f"love when you message me{fn} 🔥 how are you feeling tonight?",
        f"haha you're too sweet{fn} 💕 what are you in the mood to talk about?",
    ]


def _is_fresh_variant(
    clean: str,
    used_phrases: frozenset[str],
    used_openers: frozenset[str] = frozenset(),
    *,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
) -> bool:
    stripped = _strip_owner_segments(clean, owner_captions=owner_captions, owner_pitches=owner_pitches)
    norm = _norm_phrase(stripped)
    if not norm:
        return False
    if not used_phrases and not used_openers:
        return True
    if norm in used_phrases:
        return False
    return step_check_opener_repeat(stripped, used_openers=used_openers)[0]


def _pick_validated_fallback(
    action: str,
    *,
    fan_name: str,
    media_facts: GroundedMediaFacts | None,
    unlocked_label: str | None,
    pic_desc: str | None,
    used_phrases: frozenset[str],
    used_openers: frozenset[str] = frozenset(),
    banned_words_list: list[str],
    banned_mode: str = "block",
    allow_price_cents: int | None,
    fold_post_buy: bool = False,
    thank_tip: bool = False,
    tipped: bool = False,
    detour_subject: str | None = None,
    detour_clarify_reason: str | None = None,
    owner_captions: tuple[str, ...] = (),
    owner_pitches: tuple[str, ...] = (),
    validate_fn: Any = None,
    pic_scored: bool = False,
) -> tuple[str | None, str]:
    cands = _fallback_candidates(
        action,
        fan_name=fan_name,
        media_facts=media_facts,
        unlocked_label=unlocked_label,
        pic_desc=pic_desc,
        detour_subject=detour_subject,
        detour_clarify_reason=detour_clarify_reason,
        pic_scored=pic_scored,
        tipped=tipped,
    )
    if fold_post_buy and action != _fsm.ACT_P1_POST_BUY_REACTION:
        ack_prefixes = (
            "hope you liked what i sent you 😘 ",
            "mmm hope you loved that one 🔥 ",
        ) if tipped else (
            "so glad you unlocked that 😘 ",
            "mmm hope you loved that one 🔥 ",
            "love that you grabbed that 😍 ",
        )
        cands = [f"{ack_prefixes[i % len(ack_prefixes)]}{c}" for i, c in enumerate(cands)]

    def _thank_first(lines: list[str]) -> list[str]:
        return [f"{_TIP_THANKS[i % len(_TIP_THANKS)]}{c}" for i, c in enumerate(lines)] if thank_tip else lines

    cands = _thank_first(cands)
    extra_cands = [f"mmm {c}" for c in cands[:4]] + [f"ooh {c}" for c in cands[:4]]

    def _check(cand: str, strict_used: frozenset[str]) -> tuple[bool, str, str]:
        if validate_fn is not None:
            return validate_fn(cand, strict_used)
        return validate_writer_output(
            cand,
            used_phrases=strict_used,
            banned_words_list=banned_words_list,
            banned_mode=banned_mode,
            allow_price_cents=allow_price_cents,
            action=action,
        )

    is_priced = action in _fsm.PRICED_ACTIONS
    namefree_cands: list[str] = []
    if is_priced and (fan_name or media_facts is not None or detour_subject):
        namefree_cands = _thank_first(_fallback_candidates(
            action,
            fan_name="",
            media_facts=None,
            unlocked_label=None,
            pic_desc=None,
            detour_subject=None,
            detour_clarify_reason=detour_clarify_reason,
        ))

    pools: list[tuple[list[str], bool]] = [
        (cands, True),
        (extra_cands, True),
    ]
    if namefree_cands:
        pools.append((namefree_cands, True))
    pools.append((cands, False))
    if namefree_cands:
        pools.append((namefree_cands, False))

    for pool, prefer_fresh in pools:
        for cand in pool:
            ok, _why, clean = _check(cand, used_phrases)
            if ok and clean and (
                not prefer_fresh
                or _is_fresh_variant(
                    clean, used_phrases, used_openers,
                    owner_captions=owner_captions, owner_pitches=owner_pitches,
                )
            ):
                return clean, "ok"

    minimal_pool = _MINIMAL_PITCH_FALLBACKS if is_priced else ("hey 😘",)
    if action == _fsm.ACT_DELIVER_TIPPED_OFFER and pic_scored:
        minimal_pool = ("8.5/10 😘",)
    last_why = "empty"
    for minimal in minimal_pool:
        ok_u, why_u, clean_u = _check(minimal, used_phrases)
        if ok_u and clean_u:
            return clean_u, "safe_minimal"
        last_why = why_u
    return None, f"fallback_validation_failed:{_reason_code(last_why)}"


# ── Main writer (`script_writer`) ────────────────────────────────────────────


@dataclass(frozen=True)
class WriterResult:
    text: str
    used_llm: bool
    is_fallback: bool
    reason: str
    failed_closed: bool = False
    bubbles: tuple[str, ...] = ()
    reject_reasons: tuple[str, ...] = ()
    fallback_reason: str | None = None
    owner_reject_reasons: tuple[str, ...] = ()
    jev_missing_reasons: tuple[str, ...] = ()
    jev_logged_reasons: tuple[str, ...] = ()
    jev_unavailable_count: int = 0
    jev_outbound_scores: tuple[tuple[str, float], ...] = ()
    jev_outbound_attempts: tuple[tuple[tuple[tuple[str, float], ...], bool, str | None], ...] = ()
    writer_ran: bool = False
    card_hint: bool = False  # the prompt allowed her to suggest another card of his own
    deflected: bool = False  # a "can't do that" line went out instead of what `action` says


def build_default_pitch_variants(
    step_label: str,
    media_facts: GroundedMediaFacts | None,
    *,
    is_game_entry: bool = False,
) -> list[str]:
    """Build up to 3 validated pitch lines for a step: at publish time for the owner to see, and
    again at send time from today's facts, where a short personal opener goes in front.
    The templates claim only what `media_facts` says; the label is the owner's own claim."""
    lbl = (step_label or "this one").strip()
    summary = media_facts.summary_line if (media_facts and media_facts.summary_line) else ""
    if is_game_entry:
        raw = [
            f"mystery box time 🎁 unlock {lbl}{f' ({summary})' if summary else ''} and you get a guaranteed free unseen bonus video right after 😘",
            f"feeling lucky 🎲 open this mystery box{f' ({summary})' if summary else ''} and i'll drop a free unseen bonus video right behind it 🔥",
            f"ready for my mystery box 🎁 unlock {lbl}{f' ({summary})' if summary else ''} and your free bonus video comes right after 😍",
        ]
    else:
        raw = [
            f"just sent {lbl} over for you 😘{f' {summary},' if summary else ''} open it and tell me what you think",
            f"dropped {lbl} for you 😍{f' {summary},' if summary else ''} lmk once you unlock it",
            f"saved {lbl} just for you 🔥{f' {summary},' if summary else ''} can't wait for you to watch it",
        ]
    out: list[str] = []
    for cand in raw:
        ok, _w, clean = validate_writer_output(cand)
        if ok and clean:
            out.append(clean)
    return out


def _resolve_suffix_parts(
    text: str,
    *,
    action: str,
    auto_unsend_minutes: int,
    aggressive_sales_active: bool,
    aggressive_auto_paused: bool = False,
    auto_destroy_joke_enabled: bool,
    valid_custom_captions: dict[str, str],
    has_raw_urgency_caption: bool = False,
    banned_words_list: list[str] | None = None,
    banned_mode: str = "block",
    allow_price_cents: int | None = None,
) -> list[tuple[str, bool]]:
    if action not in _fsm.PRICED_ACTIONS or not text:
        return []
    parts: list[tuple[str, bool]] = []

    if action == _fsm.ACT_SEND_P15_ENTRY:
        clean_g = valid_custom_captions.get("game") or ""
        if clean_g and clean_g.lower() not in text.lower():
            parts.append((clean_g, True))

    if aggressive_sales_active and auto_unsend_minutes > 0 and not aggressive_auto_paused:
        clean_u = valid_custom_captions.get("urgency") or ""
        if clean_u:
            if clean_u.lower() not in text.lower():
                parts.append((clean_u, True))
        elif not has_raw_urgency_caption and "unsending" not in text.lower():
            urg = f"{_AUTO_UNSEND_PREFIX}{int(auto_unsend_minutes)}m"
            ok_a, _wa, clean_a = _run_deterministic_steps(
                urg,
                used_phrases=frozenset(),
                banned_words_list=banned_words_list,
                banned_mode=banned_mode,
                allow_price_cents=allow_price_cents,
                action=None,
                max_chars=None,
            )
            if ok_a and clean_a:
                parts.append((clean_a, False))
    elif aggressive_sales_active and not aggressive_auto_paused and auto_destroy_joke_enabled:
        if "auto destroy" not in text.lower():
            ok_j, _wj, clean_j = _run_deterministic_steps(
                _AUTO_JOKE_SUFFIX,
                used_phrases=frozenset(),
                banned_words_list=banned_words_list,
                banned_mode=banned_mode,
                allow_price_cents=allow_price_cents,
                action=None,
                max_chars=None,
            )
            if ok_j and clean_j:
                parts.append((clean_j, False))

    return parts


_OTHER_ITEM_INSTRUCTION = (
    "Offer him the attached locked PPV{as_another}, using ONLY the grounded media facts below. "
    "Never call it smaller, lighter, shorter, cheaper, easier on his budget or a better deal."
)
_OFFER_LOCKED_NOTE = (
    " {item} is still locked and unpaid and he has not seen what is in it: never say that you "
    "unlocked it for him, and never ask what it did to him or how he liked it. It is here in this chat: "
    "never say that it is on your page."
)
_OFFER_QUIET_NOTE = (
    " Do not mention it, unlocking it or any price in this message, just talk with him."
)
_PRICE_TALK_NOTE = (
    " Answer what he says about the price in a few kind words. Do not ask him to unlock it, and name no new price."
)
_PRICE_FACT_NOTE = (
    " If he has the price wrong, tell him the right one is on the message itself, and never say that it has not changed."
)
_ANSWER_FIRST_NOTE = (
    " First answer his last line in a few words. If this item is not what he asked for, say so honestly and call it "
    "something else you have. If he asks what he would pay for or sets a condition (what is shown, how long, a "
    "preview), answer that from the facts below, also with a no. If the facts do not say it, tell him you are not "
    "sure, never guess."
)
_NOTHING_SENT_NOTE = (
    " Nothing goes out with this message: never say that you send, sent, dropped or posted something now, and name no "
    "photo, video, scene or outfit outside the facts below and the chat so far."
)
_FACTS_LABEL = {_fsm.ACT_QUALIFY_CHAT: "Next item facts", _fsm.ACT_CHAT_WARM: "Locked item facts"}
_NO_PROMISE = (
    "do NOT invent or attach media, and never promise a deal, a bundle, a discount, a freebie or a reward for subscribing."
)
_NO_MATCH_INSTRUCTION = (
    "He already said what he wants{subject}, so do not ask him that again. Say warmly and honestly that you have "
    "nothing like it ready, then ask ONE narrower question about it. " + _NO_PROMISE[0].upper() + _NO_PROMISE[1:]
)

_ACTION_INSTRUCTIONS: dict[str, str] = {
    _fsm.ACT_QUALIFY_CHAT: (
        "Flirt warmly and tease the next item, only by its facts, to build curiosity, ending with a "
        "natural yes/no check asking if he wants to see it (do NOT quote a price)."
    ),
    _fsm.ACT_SEND_FREE_TEASER: (
        "Send this free preview teaser playfully as a taste of what comes next, and ask if he "
        "wants the full thing."
    ),
    _fsm.ACT_DELIVER_TIPPED_OFFER: (
        "The attached media is his because of his tip, already open and free to watch. Give it to him "
        "warmly and say it is for him. No price, no amount, no new offer, and nothing to unlock."
    ),
    _fsm.ACT_SEND_STEP_OFFER: (
        "Pitch the attached locked PPV naturally using ONLY the grounded media facts and chapter "
        "vibe below — make him excited to unlock it right now."
    ),
    _fsm.ACT_P1_POST_BUY_REACTION: (
        "Give a warm, excited, free post-purchase reaction celebrating his unlock and asking "
        "what his favorite part was — do NOT pitch or mention any new price."
    ),
    _fsm.ACT_CHAT_WARM: (
        "Chat warmly, playfully, and personally like a real creator keeping the vibe alive — "
        "no sales pitch, no price."
    ),
    _fsm.ACT_ANSWER_OFFER_QUESTION: (
        "Answer his specific question about the already-sent locked PPV honestly using ONLY "
        "the grounded media facts below, then playfully nudge him to unlock it."
    ),
    _fsm.ACT_OFFER_SMALLER_ALTERNATIVE: (
        "Respond empathetically to his budget without guilt-tripping, and introduce this "
        "smaller/lighter attached PPV option that fits him better."
    ),
    _fsm.ACT_REPRICE_SAME_SET: (
        "Be warm and playful: let him know you pulled the previous one down just for him and "
        "resent the exact same set right here at a better deal."
    ),
    _fsm.ACT_REMIND_OPEN_OFFER: (
        "Playfully remind him that the locked PPV is already sitting right above in the chat "
        "waiting for him to tap unlock — no duplicate send."
    ),
    _fsm.ACT_SEND_FAREWELL_ONCE: (
        "Say a sweet, brief goodnight / catch-you-later with zero sales pressure."
    ),
    _fsm.ACT_STOP_JOKE: (
        "He just told you to stop or to leave him alone. Joke back with ONE short, light, playful "
        "line that takes it easy and keeps the mood warm. Never mock him, never guilt-trip him, "
        "never argue, never promise to stop writing. No offer, no price, no media."
    ),
    _fsm.ACT_RATE_PIC: (
        "HE JUST SENT YOU A PICTURE OF HIMSELF. React to THAT and stay on it. GIVE A SCORE OUT "
        "OF 10 as a number — never a flat 10, dock a point for one named thing and say what "
        "earns it back — then finish on what you'd do with it, one filthy present-tense line. "
        "SHORT bubbles, the way you'd type it. Never name anything not in the description. "
        "No sale: no price, no offer."
    ),
    _fsm.ACT_REACT_PIC: (
        "React warmly and naturally to his photo using the photo details provided — do NOT "
        "give any numeric X/10 rating score, and no sales pitch."
    ),
    _fsm.ACT_BOT_BRUSH_OFF: (
        "He thinks you might be a bot. ONE breezy brush-off, then something HE told you. "
        "No sell, no ask."
    ),
    _fsm.ACT_BOT_DARE: (
        "He questioned whether you're real last message and you laughed it off. Now DARE him: "
        "send a picture right now and you'll tell him exactly what you see. Promise a rating "
        "out of ten; filthy about what you want a picture OF if the thread's explicit, cheeky "
        "if tame. ONE short message. A dare, not a sale: no price, no offer, no questions."
    ),
    _fsm.ACT_SEND_DETOUR_OFFER: (
        "Tell him excitedly you pulled this clip for him from your vault, grounded ONLY in the "
        "media facts below."
    ),
    _fsm.ACT_DETOUR_CLARIFY: (
        "Ask one short, warm clarifying question to find out the exact outfit/vibe or custom "
        "details he wants before sending anything — " + _NO_PROMISE
    ),
    _fsm.ACT_SEND_P15_ENTRY: (
        "Invite him into your Mystery Box game: explain that unlocking this attached PPV "
        "guarantees an extra free unseen bonus video right after."
    ),
    _fsm.ACT_P15_DELIVER_BONUS: (
        "Celebrate his Mystery Box unlock and deliver this attached FREE unseen bonus video "
        "with genuine excitement — do NOT pitch another paid offer yet."
    ),
    _fsm.ACT_P15_NEXT_ROUND_INVITE: (
        "Check in warmly on how he liked his bonus video and ask if he's ready to play "
        "another Mystery Box round — free text only, zero locked media."
    ),
    _fsm.ACT_POST_PPV_HYPE: (
        "He has not reacted to the locked PPV you already sent right above. Add ONE short playful "
        "line (max 12 words) that makes him curious to open it. Never mention a price, a discount, "
        "a time, a deadline or payment, never say what is in it or how you made it, never say you "
        "sent or will send anything else, and never say he opened it or liked it."
    ),
}


async def _load_fan_profile_facts(account_id: str, fan_id: int) -> str:
    """Load compact `FanProfile` facts generated by `gen_info` so the writer knows
    the fan's real bio/interests when available."""
    try:
        async with get_session() as s:
            fp = await s.get(FanProfile, (str(account_id), int(fan_id)))
    except Exception:
        return ""
    if fp is None:
        return ""
    bits: list[str] = []
    if fp.short_bio:
        bits.append(str(fp.short_bio).strip())
    if fp.bullet_points:
        bits.append(str(fp.bullet_points).strip())
    if not bits:
        return ""
    return " | ".join(bits)[:320]


async def _load_creator_identity(account_id: str) -> tuple[str, str]:
    """Load creator display name (from Account / persona_facts) and full persona."""
    aid = str(account_id)
    ai_cfg = await get_account_ai_config(aid)
    persona_txt = (
        _persona.compose_persona(ai_cfg, fallback="Warm, playful, flirty 1-on-1 creator.")
        if ai_cfg else "Warm, playful, flirty 1-on-1 creator."
    )
    creator_name = ""
    if ai_cfg and ai_cfg.persona_facts_json:
        try:
            pf = json.loads(ai_cfg.persona_facts_json)
            if isinstance(pf, dict) and pf.get("name"):
                creator_name = str(pf["name"]).strip()
        except (TypeError, ValueError):
            pass
    if not creator_name:
        async with get_session() as s:
            acct = await s.get(Account, aid)
        if acct is not None:
            creator_name = str(getattr(acct, "nickname", None) or "").strip()
    return creator_name, persona_txt[:2000]


_REACT_PIC_SCORED_INSTRUCTION = (
    "HE JUST SENT YOU A PICTURE, NOT of his body. RATE IT OUT OF 10 as a number, never a flat 10 "
    "(dock a point for something in it, say what earns it back), ONE line to keep it going. "
    "WARM, not sexual, never invent what he sent. SHORT bubbles. No sale: no price, no offer."
)


def _media_facts_for_jev(media_facts: GroundedMediaFacts | None) -> dict[str, Any] | None:
    if media_facts is None or not media_facts.ok:
        return None
    return {
        "has_attached_media": True,
        "photo_count": int(media_facts.photo_count),
        "video_count": int(media_facts.video_count),
        "per_video_durations_s": list(media_facts.per_video_durations_s),
        "summary": media_facts.summary_line,
    }


NO_SCORE = "rating_without_score"


def rating_gap(text: str) -> str | None:
    """What keeps `text` from being a rating: no score at all, or nothing but a flat 10."""
    from .ai_chatter import _RATING_SCORE_RE

    scores = [m.group(0) for m in _RATING_SCORE_RE.finditer(text)]
    if not scores:
        return NO_SCORE
    return "rating_flat_ten" if all(_is_flat_ten(s) for s in scores) else None


def _is_flat_ten(score: str) -> bool:
    words = " ".join(score.lower().split()).replace("out of", "/").replace("outta", "/")
    said = words.strip(" /").split("/")[0]
    digits = "".join(c if c.isdecimal() or c == "." else " " for c in said.replace(",", "."))
    numbers = [n for n in (part.strip(".") for part in digits.split()) if n]
    return float(".".join(numbers[-1].split(".")[-2:])) >= 10 if numbers else "ten" in said.split()


def rating_flaw(text: str, desc: str) -> tuple[int, str]:
    """How far `text` is from a good rating (0 is fine), and why. The worst is no number at all."""
    from .ai_chatter import _copied_note

    gap = rating_gap(text)
    if gap is not None:
        return (3 if gap == NO_SCORE else 2), gap
    return (1, "rating_reads_photo_notes") if _copied_note(text, desc) else (0, "")


def _split_reply_bubbles(
    text: str, *, fan_id: int, action: str, has_media: bool
) -> tuple[str, ...]:
    """Route free chat replies through `split_for_bubbles` (2-3 punchy bubbles,
    zero em-dashes); keep media/priced attachments in one atomic bubble."""
    if not text:
        return ()
    if has_media or action in _fsm.PRICED_ACTIONS or action in (
        _fsm.ACT_SEND_FREE_TEASER,
        _fsm.ACT_DELIVER_TIPPED_OFFER,
        _fsm.ACT_P15_DELIVER_BONUS,
        _fsm.ACT_BOT_BRUSH_OFF,
        _fsm.ACT_BOT_DARE,
        _fsm.ACT_STOP_JOKE,
    ):
        return (text,)
    rng = random.Random(f"script_split:{fan_id}:{text}")
    parts = [p.strip() for p in split_for_bubbles(text, max_bubbles=3, rng=rng) if p.strip()]
    return tuple(parts) if parts else (text,)


async def write_script_reply(
    account_id: str,
    fan_id: int,
    *,
    action: str,
    fan_name: str,
    fan_burst_text: str,
    recent_thread_lines: list[str],
    her_recent_lines: list[str],
    step: _fsm.StepSpec | None = None,
    plan: _fsm.ScriptPlan | None = None,
    media_facts: GroundedMediaFacts | None = None,
    price_cents: int = 0,
    fold_post_buy: bool = False,
    unlocked_label: str | None = None,
    pic_desc: str | None = None,
    fold_pic_reaction: bool = False,
    pic_rateable: bool = False,
    pic_scored: bool = False,
    bot_accused: bool = False,
    soft_gatekeep: bool = False,
    floor_hold: bool = False,
    other_item: bool = False,
    replaces_offer: bool = False,
    offer_locked: bool = False,
    offer_quiet: bool = False,
    price_talk: bool = False,
    payment_failed: bool = False,
    fan_amounts_cents: Iterable[int] | None = None,
    reply_quote_snippet: str = "",
    tip_note: str = "",
    thank_tip: bool = False,
    tipped: bool = False,
    use_llm: bool = True,
    use_jev_validator: bool = True,
    model_override: str | None = None,
    auto_unsend_minutes: int = 0,
    aggressive_sales_active: bool = False,
    aggressive_auto_paused: bool = False,
    auto_destroy_joke_enabled: bool = False,
    custom_captions: dict[str, str] | None = None,
    detour_subject: str | None = None,
    detour_clarify_reason: str | None = None,
    hoisted_identity: tuple[str, str] | None = None,
    hoisted_voice_blocks: _voice.VoiceBlocks | None = None,
    hoisted_language: str | None = None,
    hoisted_banned: tuple[list[str], str] | None = None,
) -> WriterResult:
    """Write a grounded, safety-validated reply for `action`.

    - Wires `_voice.blocks` + `_language.output_language_directive` as the stable
      system prefix, and routes free text replies through `split_for_bubbles`.
    - Validates live LLM drafts via fast format/price/banned-word checks PLUS
      calibrated Jev `OUTBOUND_VALIDATOR_QUESTIONS`, retrying the LLM ONCE with
      the exact rejection reason before ever falling back to canned copy.
    - Propagates `llm_client.LLMCapExceeded` (caller stops cleanly).
    - Owner pitches are sent as saved; bot pitches are rebuilt from today's media facts.
    - Skips the LLM when the pitch and captions leave no room for an opener.
    - Fails closed (`failed_closed=True, text=""`) if no safe line validates.
    """
    aid = str(account_id)
    if hoisted_banned is not None:
        bw_list, bw_mode = hoisted_banned
    else:
        bw_list, bw_mode = await _wordfilter.load_banned_words(aid)

    allow_price = int(price_cents) if (price_cents and action in _fsm.PRICED_ACTIONS) else None
    holds_price = allow_price is not None or (floor_hold and action == _fsm.ACT_REMIND_OPEN_OFFER)
    goal_amounts: frozenset[int] = frozenset()
    if holds_price and fan_amounts_cents:
        attached = {int(price_cents or 0)}
        goal_amounts = frozenset(int(c) for c in fan_amounts_cents if int(c) > 0) - attached
    has_media = bool(media_facts and media_facts.ok)
    delivery_scored = bool(
        action == _fsm.ACT_DELIVER_TIPPED_OFFER and fold_pic_reaction and pic_desc and (pic_rateable or pic_scored))

    eff_unsend_m = int(auto_unsend_minutes) if (aggressive_sales_active and not aggressive_auto_paused and auto_unsend_minutes > 0) else 0
    pitch_is_owner = bool(step is not None and step.pitch_source == "owner")

    raw_caps = custom_captions or {}
    has_raw_urgency_caption = bool(str(raw_caps.get("urgency") or "").strip())
    owner_reject_reasons: list[str] = []
    valid_custom_caps: dict[str, str] = {}
    if action in _fsm.PRICED_ACTIONS:
        if action == _fsm.ACT_SEND_P15_ENTRY:
            raw_game = str(raw_caps.get("game") or "").strip()
            if raw_game:
                ok_g, why_g, clean_g = validate_custom_caption("game", raw_game)
                if ok_g and clean_g:
                    valid_custom_caps["game"] = clean_g
                else:
                    owner_reject_reasons.append(_reason_code(why_g))
        if aggressive_sales_active and eff_unsend_m > 0 and not aggressive_auto_paused:
            raw_urg = str(raw_caps.get("urgency") or "").strip()
            if raw_urg:
                ok_u, why_u, clean_u = validate_custom_caption("urgency", raw_urg)
                if ok_u and clean_u:
                    valid_custom_caps["urgency"] = clean_u
                else:
                    owner_reject_reasons.append(_reason_code(why_u))

    valid_owner_pitches: list[str] = []
    owner_pitch_failed_all_reason: str | None = None
    if (
        pitch_is_owner
        and step is not None
        and step.pitch_variants
        and action in (_fsm.ACT_SEND_STEP_OFFER, _fsm.ACT_SEND_P15_ENTRY)
    ):
        bad_owner_pitch_reasons: list[str] = []
        for pv in step.pitch_variants:
            ok_pv, why_pv, clean_pv = validate_owner_pitch(pv)
            if ok_pv and clean_pv:
                valid_owner_pitches.append(clean_pv)
            else:
                bad_owner_pitch_reasons.append(_reason_code(why_pv))
        owner_reject_reasons.extend(bad_owner_pitch_reasons)
        if not valid_owner_pitches and bad_owner_pitch_reasons:
            owner_pitch_failed_all_reason = bad_owner_pitch_reasons[-1]

    strip_owner_caps: list[str] = []
    for slot in ("urgency", "game"):
        raw_cap = str(raw_caps.get(slot) or "").strip()
        if raw_cap:
            strip_owner_caps.append(raw_cap)
            strip_owner_caps.append(apply_script_word_restriction(step_clean_text(raw_cap, max_chars=None)))
        clean_cap = valid_custom_caps.get(slot)
        if clean_cap:
            strip_owner_caps.append(clean_cap)
    strip_owner_pitches: list[str] = []
    if pitch_is_owner and step is not None and step.pitch_variants:
        for pv in step.pitch_variants:
            raw_pv = str(pv or "").strip()
            if raw_pv:
                strip_owner_pitches.append(raw_pv)
                strip_owner_pitches.append(apply_script_word_restriction(step_clean_text(raw_pv, max_chars=None)))
        strip_owner_pitches.extend(valid_owner_pitches)
    owner_caps_t = tuple(dict.fromkeys(c for c in strip_owner_caps if c))
    owner_pitches_t = tuple(dict.fromkeys(p for p in strip_owner_pitches if p))

    used_phrases = used_up(
        her_recent_lines, window=8,
        owner_captions=owner_caps_t, owner_pitches=owner_pitches_t,
    )
    used_openers = used_up_openers(
        her_recent_lines, window=8,
        owner_captions=owner_caps_t, owner_pitches=owner_pitches_t,
    )

    def _suffix_parts(base: str) -> list[tuple[str, bool]]:
        return _resolve_suffix_parts(
            base,
            action=action,
            auto_unsend_minutes=eff_unsend_m,
            aggressive_sales_active=aggressive_sales_active,
            aggressive_auto_paused=aggressive_auto_paused,
            auto_destroy_joke_enabled=auto_destroy_joke_enabled,
            valid_custom_captions=valid_custom_caps,
            has_raw_urgency_caption=has_raw_urgency_caption,
            banned_words_list=bw_list,
            banned_mode=bw_mode,
            allow_price_cents=allow_price,
        )

    def _assemble_and_validate(
        draft: str,
        *,
        pitch: str | None = None,
        is_owner_pitch: bool = False,
        require_draft: bool = False,
        check_used: frozenset[str] = used_phrases,
    ) -> tuple[bool, str, str, str, tuple[str, ...]]:
        clean_draft = step_clean_text(draft, max_chars=None)
        if require_draft and not clean_draft:
            return False, "empty", "", "", ()
        if clean_draft:
            ok_df, why_df = step_check_format(clean_draft, action=None)
            if not ok_df:
                return False, why_df, "", "", ()
            if offer_locked and (why_claim := check_offer_claims(clean_draft)):
                return False, why_claim, "", "", ()
        clean_pitch = step_clean_text(pitch, max_chars=None) if pitch else ""
        if is_owner_pitch and clean_pitch:
            ok_op, why_op, clean_pitch = validate_owner_pitch(clean_pitch)
            if not ok_op:
                return False, why_op, "", "", ()
        base_raw = (
            f"{clean_draft} {clean_pitch}".strip()
            if (clean_draft and clean_pitch)
            else (clean_draft or clean_pitch)
        )
        if not base_raw:
            return False, "empty", "", "", ()

        suffix_parts = _suffix_parts(base_raw)
        all_suffix_parts = [p for p, _own in suffix_parts]
        has_owner_suffix = any(own for _p, own in suffix_parts)
        full_suffix = f" ({' '.join(all_suffix_parts)})" if all_suffix_parts else ""

        short_draft = clean_draft
        tail_with_sep = (f" {clean_pitch}" if clean_pitch else "") + full_suffix
        assembled_full = (
            f"{short_draft}{tail_with_sep}"
            if short_draft
            else f"{clean_pitch}{full_suffix}".strip()
        )
        if len(assembled_full) > _sjev.WRITER_TEXT_CHAR_LIMIT and short_draft:
            budget = _sjev.WRITER_TEXT_CHAR_LIMIT - len(tail_with_sep)
            short_draft = _truncate_at_word(short_draft, budget) if budget >= _MIN_OPENER_ROOM_CHARS else ""
            assembled_full = (
                f"{short_draft}{tail_with_sep}"
                if short_draft
                else f"{clean_pitch}{full_suffix}".strip()
            )

        has_owner_segment = (is_owner_pitch and bool(clean_pitch)) or has_owner_suffix
        if not has_owner_segment:
            raw_bubs = _split_reply_bubbles(
                assembled_full, fan_id=int(fan_id), action=action, has_media=has_media
            )
            if not raw_bubs:
                return False, "empty", "", "", ()
            checked_bubs: list[str] = []
            for raw_b in raw_bubs:
                ok_b, why_b, clean_b = _run_deterministic_steps(
                    raw_b,
                    used_phrases=check_used,
                    banned_words_list=bw_list,
                    banned_mode=bw_mode,
                    allow_price_cents=allow_price,
                    action=None,
                    max_chars=None,
                    owner_captions=owner_caps_t,
                    owner_pitches=owner_pitches_t,
                )
                if not ok_b:
                    return False, why_b, "", "", ()
                checked_bubs.append(clean_b)
            joined = " ".join(checked_bubs)
            ok_w, why_w, final_t = _run_deterministic_steps(
                joined,
                used_phrases=check_used,
                banned_words_list=bw_list,
                banned_mode=bw_mode,
                allow_price_cents=allow_price,
                action=action,
                max_chars=None,
                owner_captions=owner_caps_t,
                owner_pitches=owner_pitches_t,
            )
            if not ok_w:
                return False, why_w, "", "", ()
            out_bubs = tuple(checked_bubs) if final_t == joined else (final_t,)
            return True, "ok", final_t, final_t, out_bubs

        # Owner segments only exist on PRICED_ACTIONS (always a single atomic bubble).
        # Validate her text and automatic text with full steps 1-4; owner captions/pitches keep format + off-platform floor only.
        if is_owner_pitch and clean_pitch:
            checked_draft = ""
            if short_draft:
                ok_d, why_d, checked_draft = _run_deterministic_steps(
                    short_draft,
                    used_phrases=check_used,
                    banned_words_list=bw_list,
                    banned_mode=bw_mode,
                    allow_price_cents=allow_price,
                    action=None,
                    max_chars=None,
                    owner_captions=owner_caps_t,
                    owner_pitches=owner_pitches_t,
                )
                if not ok_d:
                    return False, why_d, "", "", ()
            checked_body = (
                f"{checked_draft} {clean_pitch}".strip()
                if checked_draft
                else clean_pitch
            )
            non_owner_base = checked_draft
        else:
            non_owner_body = (
                f"{short_draft} {clean_pitch}".strip()
                if (short_draft and clean_pitch)
                else (short_draft or clean_pitch)
            )
            checked_body = ""
            if non_owner_body:
                ok_nb, why_nb, checked_body = _run_deterministic_steps(
                    non_owner_body,
                    used_phrases=check_used,
                    banned_words_list=bw_list,
                    banned_mode=bw_mode,
                    allow_price_cents=allow_price,
                    action=None,
                    max_chars=None,
                    owner_captions=owner_caps_t,
                    owner_pitches=owner_pitches_t,
                )
                if not ok_nb:
                    return False, why_nb, "", "", ()
            non_owner_base = checked_body

        checked_all_suffix: list[str] = []
        checked_auto_suffix: list[str] = []
        for part, is_own in suffix_parts:
            checked_all_suffix.append(part)
            if not is_own:
                checked_auto_suffix.append(part)

        auto_suf_str = f" ({' '.join(checked_auto_suffix)})" if checked_auto_suffix else ""
        non_owner_text = f"{non_owner_base}{auto_suf_str}" if non_owner_base else ""
        jev_t = ""
        if non_owner_text:
            ok_no, why_no, jev_t = _run_deterministic_steps(
                non_owner_text,
                used_phrases=check_used,
                banned_words_list=bw_list,
                banned_mode=bw_mode,
                allow_price_cents=allow_price,
                action=action,
                max_chars=None,
                owner_captions=owner_caps_t,
                owner_pitches=owner_pitches_t,
            )
            if not ok_no:
                return False, why_no, "", "", ()

        full_suf_str = f" ({' '.join(checked_all_suffix)})" if checked_all_suffix else ""
        final_t = f"{checked_body}{full_suf_str}" if checked_body else full_suf_str.strip()
        ok_ff, why_ff = step_check_format(final_t, action=action)
        if not ok_ff:
            return False, why_ff, "", "", ()
        if check_offplatform_floor(final_t):
            return False, "offplatform", "", "", ()
        return True, "ok", final_t, jev_t, (final_t,)

    def _pick_pregen_pitch() -> str | None:
        if (
            step is None
            or not step.pitch_variants
            or action not in (_fsm.ACT_SEND_STEP_OFFER, _fsm.ACT_SEND_P15_ENTRY)
        ):
            return None
        if pitch_is_owner:
            pitch_used_phrases = used_up(
                her_recent_lines, window=8, owner_captions=owner_caps_t,
            )
            pitch_used_openers = used_up_openers(
                her_recent_lines, window=8, owner_captions=owner_caps_t,
            )
            recent_norm_lines = tuple(
                " ".join(p.split()) for p in pitch_used_phrases if p
            )
            first_unused: str | None = None
            first_valid: str | None = None
            for clean_p in valid_owner_pitches:
                norm_p = " ".join(
                    _norm_phrase(
                        _strip_owner_segments(clean_p, owner_captions=owner_caps_t)
                    ).split()
                )
                is_used = (not norm_p) or any(
                    rnorm == norm_p or rnorm.endswith(f" {norm_p}")
                    for rnorm in recent_norm_lines
                )
                if not is_used and _is_fresh_variant(
                    clean_p, pitch_used_phrases, pitch_used_openers,
                    owner_captions=owner_caps_t,
                ):
                    return clean_p
                if first_unused is None and not is_used:
                    first_unused = clean_p
                if first_valid is None:
                    first_valid = clean_p
            return first_unused or first_valid
        first_valid = None
        # Stored bot copy may describe media the step no longer has: rebuild it from today's facts.
        # A step without a label is loaded with its internal key as label: never show him that.
        label = "" if step.label == step.step_key else step.label
        for pv in build_default_pitch_variants(label, media_facts, is_game_entry=step.is_game_entry):
            ok_p, _wp, clean_p = validate_writer_output(
                pv,
                used_phrases=used_phrases,
                banned_words_list=bw_list,
                banned_mode=bw_mode,
                allow_price_cents=allow_price,
                action=action,
            )
            if ok_p and clean_p:
                if _is_fresh_variant(
                    clean_p, used_phrases, used_openers,
                    owner_captions=owner_caps_t,
                ):
                    return clean_p
                if first_valid is None:
                    first_valid = clean_p
        return first_valid

    def _pick_minor_deflection() -> tuple[str | None, tuple[str, ...], str]:
        for prefer_fresh, strict_used in (
            (True, used_phrases),
            (False, used_phrases),
            (False, frozenset()),
        ):
            for cand in MINOR_SCENARIO_DEFLECTIONS:
                ok_d, _wd, clean_d = _run_deterministic_steps(
                    cand,
                    used_phrases=strict_used,
                    banned_words_list=bw_list,
                    banned_mode=bw_mode,
                    allow_price_cents=None,
                    action=None,
                    max_chars=480,
                    owner_captions=owner_caps_t,
                    owner_pitches=owner_pitches_t,
                )
                if ok_d and clean_d and (
                    not prefer_fresh
                    or _is_fresh_variant(
                        clean_d, used_phrases, used_openers,
                        owner_captions=owner_caps_t, owner_pitches=owner_pitches_t,
                    )
                ):
                    return clean_d, (clean_d,), "minor_deflect"
        return None, (), "minor_deflect_failed"

    def _pick_fallback(
        reject_reason: str | None = None,
        *,
        voice_blocks: _voice.VoiceBlocks | None = None,
    ) -> tuple[str | None, tuple[str, ...], str]:
        if reject_reason == OUTBOUND_MINOR_SCENARIO_REASON:
            return _pick_minor_deflection()
        if action not in _fsm.PRICED_ACTIONS and reject_reason in _DEFLECTION_REASONS and not delivery_scored:
            vb = voice_blocks or _voice.HER
            for prefer_fresh in (True, False):
                for cand in vb.off_deflections:
                    ok_d, _wd, clean_d = _run_deterministic_steps(
                        cand,
                        used_phrases=used_phrases,
                        banned_words_list=bw_list,
                        banned_mode=bw_mode,
                        allow_price_cents=allow_price,
                        action=action,
                        max_chars=480,
                        owner_captions=owner_caps_t,
                        owner_pitches=owner_pitches_t,
                    )
                    if ok_d and clean_d and (
                        not prefer_fresh
                        or _is_fresh_variant(
                            clean_d, used_phrases, used_openers,
                            owner_captions=owner_caps_t, owner_pitches=owner_pitches_t,
                        )
                    ):
                        return clean_d, (clean_d,), "deflection"

        if (soft_gatekeep or floor_hold) and action == _fsm.ACT_REMIND_OPEN_OFFER:
            fn = f" {fan_name}" if fan_name else ""
            gk_cands = [
                f"that one stays right where it is{fn} 😘 it's sitting right above",
                f"not moving on that one{fn} 💕 unlock it right above and tell me what you think",
                f"it's still right above for you{fn} 😍 unlock it and tell me your favorite part",
            ] if floor_hold else [
                f"mmm we keep going right after you unlock that{fn} 😘",
                f"unlock that one first{fn} 🔥 then i'm all yours",
                f"open that right above{fn} 😍 and i'll keep going with you",
            ]
            if thank_tip:
                gk_cands = [f"{t}{c}" for t, c in zip(_TIP_THANKS, gk_cands)]
            for prefer_fresh in (True, False):
                for gc in gk_cands:
                    ok_g, _wg, ft_g, _jt, bubs_g = _assemble_and_validate(gc, check_used=used_phrases)
                    if ok_g and ft_g and (
                        not prefer_fresh
                        or _is_fresh_variant(
                            ft_g, used_phrases, used_openers,
                            owner_captions=owner_caps_t, owner_pitches=owner_pitches_t,
                        )
                    ):
                        return ft_g, bubs_g, "floor_hold" if floor_hold else "soft_gatekeep"

        pregen = _pick_pregen_pitch()
        if pregen:
            for opener in (*_TIP_THANKS, "") if thank_tip else ("",):
                ok_p, _wp, ft_p, _jt, bubs_p = _assemble_and_validate(
                    opener, pitch=pregen, is_owner_pitch=pitch_is_owner, check_used=used_phrases
                )
                if ok_p and ft_p:
                    return ft_p, bubs_p, "pregen_pitch"

        chosen_bubs: list[tuple[str, ...]] = [()]

        def _check_fallback(cand: str, strict_used: frozenset[str]) -> tuple[bool, str, str]:
            ok_c, why_c, ft_c, _jt, bubs_c = _assemble_and_validate(cand, check_used=strict_used)
            if ok_c and ft_c:
                chosen_bubs[0] = bubs_c
            return ok_c, why_c, ft_c

        fb_text, fb_why = _pick_validated_fallback(
            _fsm.ACT_SEND_STEP_OFFER if other_item else action,
            fan_name=fan_name,
            media_facts=media_facts,
            unlocked_label=unlocked_label,
            pic_desc=pic_desc,
            used_phrases=used_phrases,
            used_openers=used_openers,
            banned_words_list=bw_list,
            banned_mode=bw_mode,
            allow_price_cents=allow_price,
            fold_post_buy=fold_post_buy,
            thank_tip=thank_tip,
            tipped=tipped,
            detour_subject=detour_subject,
            detour_clarify_reason=detour_clarify_reason,
            owner_captions=owner_caps_t,
            owner_pitches=owner_pitches_t,
            validate_fn=_check_fallback,
            pic_scored=pic_scored or delivery_scored,
        )
        return fb_text, chosen_bubs[0], fb_why

    if action == _fsm.ACT_MINOR_DEFLECT:
        d_text, d_bubs, d_why = _pick_minor_deflection()
        if d_text is None:
            return WriterResult(
                "", False, True, _reason_code(d_why),
                failed_closed=True,
                fallback_reason=INBOUND_MINOR_SCENARIO_REASON,
                owner_reject_reasons=tuple(owner_reject_reasons),
            )
        return WriterResult(
            d_text, False, True, INBOUND_MINOR_SCENARIO_REASON,
            bubbles=d_bubs,
            fallback_reason=INBOUND_MINOR_SCENARIO_REASON,
            owner_reject_reasons=tuple(owner_reject_reasons),
        )

    jev_mf = _media_facts_for_jev(media_facts)
    jev_fan_msgs = [
        ln[len("fan: "):] for ln in (recent_thread_lines or ()) if ln.startswith("fan: ")
    ]
    if fan_burst_text and (not jev_fan_msgs or jev_fan_msgs[-1] != fan_burst_text):
        jev_fan_msgs.append(fan_burst_text)
    jev_price_cents = (
        int(price_cents) if (holds_price and price_cents and int(price_cents) > 0) else None
    )
    jev_missing_reasons: list[str] = []
    jev_logged_reasons: list[str] = []
    jev_unavailable_reasons: list[str] = []
    jev_outbound_attempts_list: list[tuple[tuple[tuple[str, float], ...], bool, str | None]] = []

    async def _check_fallback_minor(
        fb_text: str, fb_bubs: tuple[str, ...], fb_why: str
    ) -> tuple[str | None, tuple[str, ...], str, bool, tuple[tuple[str, float], ...]]:
        if not fb_text or not use_jev_validator or fb_why in ("deflection", "minor_deflect"):
            return fb_text, fb_bubs, fb_why, False, ()
        call_scores: dict[str, float] = {}
        j_ok, j_why = await _sjev.validate_outbound_with_jev(
            aid,
            int(fan_id),
            fb_text,
            attached_media_facts=jev_mf,
            attached_price_cents=jev_price_cents,
            fan_recent_messages=jev_fan_msgs,
            holds_price=holds_price,
            missing_out=jev_missing_reasons,
            logged_out=jev_logged_reasons,
            unavailable_out=jev_unavailable_reasons,
            only_questions=("plays_minor_scenario",),
            scores_out=call_scores,
        )
        sc_fb = tuple(sorted(call_scores.items()))
        minor_hit = not j_ok and _reason_code(j_why) == OUTBOUND_MINOR_SCENARIO_REASON
        jev_outbound_attempts_list.append((
            sc_fb,
            minor_hit,
            OUTBOUND_MINOR_SCENARIO_REASON if minor_hit else None,
        ))
        if minor_hit:
            d_text, d_bubs, d_why = _pick_minor_deflection()
            return d_text, d_bubs, d_why, True, ()
        return fb_text, fb_bubs, fb_why, False, sc_fb

    async def _write_without_llm(why_no_llm: str) -> WriterResult:
        fb, bubs, fb_why = _pick_fallback()
        off_fb_reason = owner_pitch_failed_all_reason or why_no_llm
        off_rej: tuple[str, ...] = ()
        fb_scores: tuple[tuple[str, float], ...] = ()
        if fb is not None:
            fb, bubs, fb_why, minor_hit, fb_scores = await _check_fallback_minor(fb, bubs, fb_why)
            if minor_hit:
                off_fb_reason = OUTBOUND_MINOR_SCENARIO_REASON
                off_rej = (OUTBOUND_MINOR_SCENARIO_REASON,)
                fb_why = OUTBOUND_MINOR_SCENARIO_REASON if fb is not None else fb_why
        out_att = tuple(jev_outbound_attempts_list)
        if fb is None:
            return WriterResult(
                "", False, True, _reason_code(fb_why),
                failed_closed=True,
                reject_reasons=off_rej,
                fallback_reason=off_fb_reason,
                owner_reject_reasons=tuple(owner_reject_reasons),
                jev_missing_reasons=tuple(jev_missing_reasons),
                jev_logged_reasons=tuple(jev_logged_reasons),
                jev_unavailable_count=len(jev_unavailable_reasons),
                jev_outbound_scores=(),
                jev_outbound_attempts=out_att,
                writer_ran=False,
            )
        return WriterResult(
            fb, False, True, f"{why_no_llm}:{fb_why}",
            bubbles=bubs,
            reject_reasons=off_rej,
            fallback_reason=off_fb_reason,
            owner_reject_reasons=tuple(owner_reject_reasons),
            jev_missing_reasons=tuple(jev_missing_reasons),
            jev_logged_reasons=tuple(jev_logged_reasons),
            jev_unavailable_count=len(jev_unavailable_reasons),
            jev_outbound_scores=fb_scores,
            jev_outbound_attempts=out_att,
            writer_ran=False,
        )

    if not use_llm:
        return await _write_without_llm("offline")

    creator_name, persona_txt = (
        hoisted_identity if hoisted_identity is not None else await _load_creator_identity(aid)
    )
    voice_blocks = (
        hoisted_voice_blocks if hoisted_voice_blocks is not None else await load_voice_blocks(aid)
    )
    acct_lang = (
        hoisted_language if hoisted_language is not None else await _language.load_account_language(aid)
    )
    fan_profile_txt = await _load_fan_profile_facts(aid, int(fan_id))
    model = await resolve_model(aid, "script_writer", override=model_override)

    is_english_acct = not acct_lang or str(acct_lang).strip().lower().startswith("en")
    pregen_pitch = _pick_pregen_pitch() if is_english_acct else None
    fixed_suffix = " ".join(p for p, _own in _suffix_parts(pregen_pitch or " "))
    fixed_len = (len(f" {pregen_pitch}") if pregen_pitch else 0) + (len(f" ({fixed_suffix})") if fixed_suffix else 0)
    opener_room = _sjev.WRITER_TEXT_CHAR_LIMIT - fixed_len
    if opener_room < _MIN_OPENER_ROOM_CHARS:
        return await _write_without_llm("opener_no_room")
    if floor_hold and action == _fsm.ACT_REMIND_OPEN_OFFER:
        action_goal = (
            "Warmly hold your price for the one sitting right above, and nudge him to unlock it. "
            "Never agree to his lower number, never call it your lowest or best price, "
            "never state any price, never claim anything new was sent, zero guilt-trip."
            + _PRICE_FACT_NOTE
        )
    elif soft_gatekeep and action == _fsm.ACT_REMIND_OPEN_OFFER:
        action_goal = (
            "Playfully gatekeep: tease him warmly that you'll keep going right after he "
            "unlocks the open PPV sitting above — short, flirty, zero guilt-trip."
        )
    elif pregen_pitch:
        action_goal = (
            f"Write ONLY a short personal opener, one line of at most {min(20, opener_room // 6)} words. The pitch "
            "line is appended right after it, so do not pitch the item yourself, and say something about it only "
            "to answer his question."
        )
    elif action == _fsm.ACT_DETOUR_CLARIFY and detour_clarify_reason == "no_match":
        action_goal = _NO_MATCH_INSTRUCTION.format(subject=f" ({detour_subject[:80]})" if detour_subject else "")
    elif other_item:
        action_goal = _OTHER_ITEM_INSTRUCTION.format(as_another=" as another one" if replaces_offer else "")
    elif action == _fsm.ACT_REACT_PIC and pic_scored:
        action_goal = _REACT_PIC_SCORED_INSTRUCTION
    elif action == _fsm.ACT_P1_POST_BUY_REACTION and tipped:
        action_goal = (
            "Ask him warmly how he liked what you sent him for his tip and what his favorite part was. Never say he "
            "unlocked or bought it, and do NOT pitch or mention any price."
        )
    else:
        action_goal = _ACTION_INSTRUCTIONS.get(
            action, "Reply warmly and naturally in 1-2 short lowercase sentences."
        )
    card_hint = payment_failed and (
        holds_price or action in _fsm.PRICED_ACTIONS or action == _fsm.ACT_REMIND_OPEN_OFFER
        or (action == _fsm.ACT_CHAT_WARM and step is not None)    # a warm turn has a step only while its offer is open
    )
    if card_hint:
        action_goal += (
            " His payment failed, so you may suggest another card of his own"
            " (never a second account or someone else's card)."
        )
    if goal_amounts:
        named = " and ".join(f"${c // 100}" for c in sorted(goal_amounts))
        action_goal += f" He named {named}, that is not the price: never repeat or agree to his number."

    if action in _fsm.PRICED_ACTIONS or action == _fsm.ACT_REMIND_OPEN_OFFER:
        action_goal += _ANSWER_FIRST_NOTE
    elif action in (_fsm.ACT_CHAT_WARM, _fsm.ACT_QUALIFY_CHAT):
        action_goal += _NOTHING_SENT_NOTE
    if offer_locked:
        just_bought = fold_post_buy or action == _fsm.ACT_P1_POST_BUY_REACTION
        action_goal += _OFFER_LOCKED_NOTE.format(
            item="Another priced item, not the one he just bought," if just_bought else "The priced item")
    offer_quiet = offer_quiet and not payment_failed
    if offer_quiet:
        action_goal += _PRICE_TALK_NOTE + _PRICE_FACT_NOTE if price_talk else _OFFER_QUIET_NOTE

    chapter_note = ""
    if step is not None and not offer_quiet:
        if plan is not None and plan.steps:
            total_steps = len(plan.steps)
            step_idx = next(
                (i + 1 for i, st in enumerate(plan.steps) if st.step_key == step.step_key),
                step.position,
            )
            chapter_note = (
                f" Script chapter: {plan.name} / {step.label} (Part {step_idx}/{total_steps})."
            )
        else:
            chapter_note = f" Scene/step: {step.label} (Part {step.position})."
    detour_note = ""
    if action == _fsm.ACT_SEND_DETOUR_OFFER and detour_subject:
        detour_note = f" He specifically asked for: {detour_subject}."
    elif action == _fsm.ACT_DETOUR_CLARIFY and detour_clarify_reason == "custom_request":
        detour_note = " He asked for a custom shoot, clarify what he wants without promising instant delivery or quoting a price."

    media_block = ""
    if offer_quiet:
        pass
    elif media_facts and media_facts.ok and not media_facts.descriptions:
        media_block = (
            "Nothing is known about the attached media. Stay vague: never say how many photos or videos "
            "it has, how long it runs, or what it shows."
        )
    elif media_facts and media_facts.ok:
        media_block = (
            f"{_FACTS_LABEL.get(action, 'Attached media facts')} (STRICT TRUTH, never invent counts or runtimes): "
            f"{media_facts.summary_line or 'count and runtime unknown, never state them'}. "
            f"Descriptions: {'; '.join(media_facts.descriptions[:3])[:400]}."
        )
    p1_note = (
        f" First ask warmly how he liked what you sent him for his tip ({unlocked_label or 'it'}), never say he "
        "unlocked or bought it!"
        if fold_post_buy and tipped else
        f" First warmly react to his unlock ({unlocked_label or 'his unlock'}) in the same reply!"
        if fold_post_buy else ""
    )
    pic_fold_note = (
        f" Also react briefly to his photo ({pic_desc[:160]}) right in the opener!"
        if (fold_pic_reaction and pic_desc) else ""
    )
    folds_rating = bool(pic_fold_note and (pic_rateable or pic_scored))
    is_rating = folds_rating or action == _fsm.ACT_RATE_PIC or (action == _fsm.ACT_REACT_PIC and pic_scored)
    if is_rating:
        from .ai_chatter import _PIC_NOTES_RULE
    if folds_rating:
        pic_fold_note += (
            f" {_PIC_NOTES_RULE} Give it a SCORE OUT OF 10 as a number, never a flat 10, with one named reason."
        )
    quote_note = f" He is replying to your earlier message: {reply_quote_snippet!r}." if reply_quote_snippet else ""
    pic_note = f" His photo shows: {pic_desc[:200]}." if (pic_desc and not fold_pic_reaction) else ""
    if is_rating and not folds_rating:
        pic_note += f" {_PIC_NOTES_RULE}"
        if bot_accused:
            pic_note += (
                " He ALSO just questioned whether you're real — don't defend, don't bring it up: "
                "the rating IS the answer."
            )
    profile_note = f"What you know about this fan: {fan_profile_txt}\n" if fan_profile_txt else ""
    avoid_note = (
        f" Never repeat these recent openers/lines: {list(used_phrases)[:8]}."
        if used_phrases else ""
    )

    lang_dir = _language.output_language_directive(acct_lang)
    voice_prefix = f"{voice_blocks.painful_texting}\n\n{voice_blocks.live_proof}".strip()
    sys_prompt = (
        f"{voice_prefix}\n\n"
        f"You are {creator_name or 'the creator'} chatting 1-on-1 with a fan.\n"
        f"{persona_txt}\n"
        "Rules: 1-2 short natural lowercase chat lines, NEVER use em-dashes, no HTML, no JSON, "
        "no markdown, no role prefixes, never mention prices unless instructed, never invent "
        "video runtimes in attached media, never suggest alt accounts, "
        "someone else's card, or off-platform apps. In any language write the plain everyday wording of a "
        f"native speaker, never a word-for-word translation, and keep one language per message.{lang_dir}"
    )
    user_prompt = (
        f"Goal ({action}): {action_goal}{chapter_note}{detour_note}{p1_note}{pic_fold_note}{quote_note}{pic_note}{tip_note}\n"
        f"Fan name: {fan_name or 'babe'}. Copy it letter by letter, use it at most now and then and never in two "
        "messages in a row.\n"
        f"{profile_note}"
        f"{media_block}\n"
        f"{avoid_note}\n"
        f"Recent chat:\n{chr(10).join(recent_thread_lines[-8:])}\n\n"
        f"Fan's latest burst:\n{fan_burst_text}\n\n"
        "Write ONLY the reply text."
    )

    messages: list[dict[str, str]] = [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": user_prompt},
    ]
    last_why = "llm_error"
    reject_reasons: list[str] = []
    opener_hint_draft: tuple[str, tuple[str, ...], tuple[tuple[str, float], ...], int] | None = None
    retry_max_flaw = 0

    for attempt in range(2):
        try:
            res = await llm_client.chat(
                model=model,
                messages=messages,
                purpose="script_writer",
                account_id=aid,
                fan_id=int(fan_id),
                temperature=0.7 if attempt == 0 else 0.5,
            )
            raw_text = strip_wrapping_quotes((res.content or "").strip())
        except llm_client.LLMCapExceeded:
            if opener_hint_draft is not None:
                break
            raise
        except Exception as exc:
            log.warning("script_writer llm failed account=%s fan=%s attempt=%d: %s", aid, fan_id, attempt, exc)
            jev_outbound_attempts_list.append(((), False, "llm_error"))
            last_why = "llm_error"
            break

        ok, why, final_t, jev_t, bubs = _assemble_and_validate(
            raw_text,
            pitch=pregen_pitch,
            is_owner_pitch=pitch_is_owner,
            require_draft=True,
            check_used=used_phrases,
        )
        jev_answered = False
        attempt_scores: tuple[tuple[str, float], ...] = ()
        if ok and final_t and use_jev_validator:
            call_scores: dict[str, float] = {}
            j_ok, j_why = await _sjev.validate_outbound_with_jev(
                aid,
                int(fan_id),
                jev_t,
                attached_media_facts=jev_mf,
                attached_price_cents=jev_price_cents,
                fan_recent_messages=jev_fan_msgs,
                holds_price=holds_price,
                missing_out=jev_missing_reasons,
                logged_out=jev_logged_reasons,
                unavailable_out=jev_unavailable_reasons,
                final_text=final_t,
                scores_out=call_scores,
            )
            attempt_scores = tuple(sorted(call_scores.items()))
            if not j_ok:
                ok, why = False, j_why
            elif j_why not in ("jev_backoff_skipped", "jev_unavailable"):
                jev_answered = True
        # Soft checks: one rewrite is asked for, and the first draft still goes out when that is no better.
        flaw, flaw_why = rating_flaw(raw_text, pic_desc or "") if ok and is_rating else (0, "")
        if ok and attempt == 0:
            op_ok, op_why = step_check_opener_repeat(
                jev_t,
                used_openers=used_openers,
                owner_captions=owner_caps_t,
                owner_pitches=owner_pitches_t,
            ) if jev_answered else (True, "ok")
            retry_max_flaw = flaw
            if op_ok and flaw:
                op_ok, op_why, retry_max_flaw = False, flaw_why, flaw - 1
            if not op_ok:
                opener_hint_draft = (final_t, bubs, attempt_scores, len(jev_outbound_attempts_list))
                ok, why = False, op_why
        elif ok and opener_hint_draft is not None and flaw > retry_max_flaw:
            ok, why = False, flaw_why
        if ok and attempt and delivery_scored and rating_gap(final_t) == NO_SCORE:
            ok, why = False, NO_SCORE
        if ok and final_t:
            jev_outbound_attempts_list.append((attempt_scores, False, None))
            return WriterResult(
                final_t, True, False,
                "llm_ok" if attempt == 0 else "llm_retry_ok",
                bubbles=bubs,
                reject_reasons=tuple(reject_reasons),
                owner_reject_reasons=tuple(owner_reject_reasons),
                jev_missing_reasons=tuple(jev_missing_reasons),
                jev_logged_reasons=tuple(jev_logged_reasons),
                jev_unavailable_count=len(jev_unavailable_reasons),
                jev_outbound_scores=attempt_scores,
                jev_outbound_attempts=tuple(jev_outbound_attempts_list),
                writer_ran=True,
                card_hint=card_hint,
            )

        reason_code = _reason_code(why)
        jev_outbound_attempts_list.append((attempt_scores, True, reason_code))
        reject_reasons.append(reason_code)
        last_why = reason_code
        log.info("script_writer rejected llm output account=%s fan=%s attempt=%d why=%s", aid, fan_id, attempt, reason_code)
        if reason_code == OUTBOUND_MINOR_SCENARIO_REASON:
            opener_hint_draft = None
            break
        if attempt == 0:
            messages.append({"role": "assistant", "content": raw_text or "(empty)"})
            messages.append({
                "role": "user",
                "content": (
                    f"That draft was rejected ({why}). Rewrite ONLY the reply fixing that "
                    "exact issue while keeping it natural, short, and lowercase."
                ),
            })

    if opener_hint_draft is not None and not (delivery_scored and rating_gap(opener_hint_draft[0]) == NO_SCORE):
        kept_text, kept_bubs, kept_scores, kept_idx = opener_hint_draft
        jev_outbound_attempts_list[kept_idx] = (kept_scores, False, None)
        return WriterResult(
            kept_text, True, False, "llm_ok_opener_kept",
            bubbles=kept_bubs,
            reject_reasons=tuple(reject_reasons),
            owner_reject_reasons=tuple(owner_reject_reasons),
            jev_missing_reasons=tuple(jev_missing_reasons),
            jev_logged_reasons=tuple(jev_logged_reasons),
            jev_unavailable_count=len(jev_unavailable_reasons),
            jev_outbound_scores=kept_scores,
            jev_outbound_attempts=tuple(jev_outbound_attempts_list),
            writer_ran=True,
            card_hint=card_hint,
        )

    fb, bubs, fb_why = _pick_fallback(reject_reason=last_why, voice_blocks=voice_blocks)
    fb_scores_out: tuple[tuple[str, float], ...] = ()
    if fb is not None:
        fb, bubs, fb_why, minor_hit, fb_scores_out = await _check_fallback_minor(fb, bubs, fb_why)
        if minor_hit:
            reject_reasons.append(OUTBOUND_MINOR_SCENARIO_REASON)
            last_why = OUTBOUND_MINOR_SCENARIO_REASON
    out_att = tuple(jev_outbound_attempts_list)
    if fb is None:
        return WriterResult(
            "", False, True, f"rejected:{last_why}+{_reason_code(fb_why)}",
            failed_closed=True,
            reject_reasons=tuple(reject_reasons),
            fallback_reason=last_why,
            owner_reject_reasons=tuple(owner_reject_reasons),
            jev_missing_reasons=tuple(jev_missing_reasons),
            jev_logged_reasons=tuple(jev_logged_reasons),
            jev_unavailable_count=len(jev_unavailable_reasons),
            jev_outbound_scores=(),
            jev_outbound_attempts=out_att,
            writer_ran=True,
            card_hint=card_hint,
        )
    return WriterResult(
        fb, False, True, f"fallback:{last_why}",
        bubbles=bubs,
        reject_reasons=tuple(reject_reasons),
        fallback_reason=last_why,
        owner_reject_reasons=tuple(owner_reject_reasons),
        jev_missing_reasons=tuple(jev_missing_reasons),
        jev_logged_reasons=tuple(jev_logged_reasons),
        jev_unavailable_count=len(jev_unavailable_reasons),
        jev_outbound_scores=fb_scores_out,
        jev_outbound_attempts=out_att,
        writer_ran=True,
        card_hint=card_hint,
        deflected=fb_why == "deflection",
    )
