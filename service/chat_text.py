"""service/chat_text.py — the break/tag/lead-punct rules shared by the LLM chat
cleaner (`llm_client._clean_chat_text`) and the bubble splitter
(`welcome_chatter_for_info.split_for_bubbles`). One copy so the two can't drift.
A pure leaf: `re` only. Preserves `<3`, `;)`, `>>OFFER`, `SELL:`, `STICKER:`.
"""
from __future__ import annotations

import re

# Scraped-HTML fine-tune leaks: block tags + bare `<>` / `</>` become line breaks.
BLOCK_TAG_RE = re.compile(
    r"</?(?:p|div|br|li|ul|ol|hr|h[1-6]|blockquote|tr|td|th)\b[^>\n]*>|</?\s*>",
    re.IGNORECASE,
)
INLINE_TAG_RE = re.compile(
    r"</?(?:span|b|i|em|strong|u|s|a|font|small|big|mark|code|pre|sub|sup)\b[^>\n]*>",
    re.IGNORECASE,
)
# Any other real tag (`<picture>`, `<img src=x>`); needs a letter after `<`.
ANY_TAG_RE = re.compile(r"</?[A-Za-z][A-Za-z0-9-]*(?:[^\S\n][^<>\n]*)?/?>")
PIPE_BREAK_RE = re.compile(r"[ \t]+\|[ \t]+")
SEMI_BREAK_RE = re.compile(r";[ \t]+")
# A marker's payload is read to end of line by its parser, so its line is never
# split or trimmed (`SELL: yes | unsure` must not become `SELL: yes`). A bare
# `offer 20` (id then `;`/`|`/end of line) counts: ai_chatter reads an id ending
# its line as an offer, so a break after it would manufacture one. Prose like
# `offer 1k <x>` is not a marker.
PROTOCOL_MARKER_RE = re.compile(
    r"(?:SELL|STICKERS?)[ \t]*:|>>[ \t]*OFFER|\bOFFER[ \t]+\d+[ \t]*(?:[;|]|$)", re.IGNORECASE)
# Leading `,`/`;` residue, but never the `;` of a wink (`;)`, `;P`).
LEAD_PUNCT_RE = re.compile(r"^(?:,+|;+(?![)DPp3(-]))\s*")


def has_marker(line: str) -> bool:
    return bool(PROTOCOL_MARKER_RE.search(line))


def strip_any_tags(line: str) -> str:
    """ANY_TAG_RE on the prose before a marker only (`STICKER: <shy>` keeps its payload)."""
    m = PROTOCOL_MARKER_RE.search(line)
    if not m:
        return ANY_TAG_RE.sub("", line)
    return ANY_TAG_RE.sub("", line[:m.start()]) + line[m.start():]


def break_tags(text: str) -> str:
    """Block tags → newline, inline tags removed."""
    if "<" not in text and ">" not in text:
        return text
    return INLINE_TAG_RE.sub("", BLOCK_TAG_RE.sub("\n", text))


def break_clauses(text: str) -> str:
    """Spaced pipes and non-wink semicolons → newline, except on marker lines."""
    if "|" not in text and ";" not in text:
        return text
    return "\n".join(
        ln if has_marker(ln) else SEMI_BREAK_RE.sub("\n", PIPE_BREAK_RE.sub("\n", ln))
        for ln in text.split("\n")
    )
