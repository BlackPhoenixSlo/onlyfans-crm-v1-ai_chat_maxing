"""service/automations/sale_line.py — her own words around a sale.

Two moments, one writer. Right after a locked pack: 1 or 2 texts that make him want
to open it. After he opened one: a free line about what he just saw. Both are written
AFTER the media is chosen, from the vault's own descriptions and the chat, so they
cannot tease a set he is not getting. The count on the pack stays code's (`pack_claim`).

Every check drops the line, never repairs it, and "" is always a good answer: the
caller sends what it sent before this existed.
"""
from __future__ import annotations

import asyncio
import logging
import re
import zlib

from sqlalchemy import func, select

import llm_client                       # module import so tests can patch .chat
from db.engine import get_session
from db.models import Message, VaultSend
from jsonsafe import load_json
from skin_words import (
    BODY as _BODY, BRA as _BRA, NOTHING_ON as _NOTHING_ON, PARTS as _PARTS,
    SHOWN as _SHOWN, UNDER as _UNDER, UNDRESSED as _UNDRESSED,
)

from . import content_resolver
from ._common import (
    apply_word_restriction, load_painful_texting_flag, load_strip_emojis,
    load_voice_blocks, resolve_model,
    scan_offplatform, strip_emojis,
)
from ._funnel_routing import strip_html
from ._language import load_account_language
from ._wordfilter import filter_banned, load_banned_words
from .content_prompts import _thread_lines
from .pack_claim import plain_line, voice_line_ok
from .pack_sender import PACK_LANGUAGES

log = logging.getLogger("of-relay.automation.sale_line")

PURPOSE = "sale_line"
_THREAD_TAIL = 14
_MAX_CHARS, _MAX_WORDS = 200, 30
_TRIES = 2
# Both tries together. One call is 5 s at p99 (measured on prod, 2026-12-27), and a
# decided sale waits on this.
_TIMEOUT_S = 15.0

# A second offer, a promise about the next one, or a story about how the set came to
# be. None of it is in the descriptions, so none of it can be true on purpose.
_BAN = re.compile(
    r"unlock|\bpart (?:two|three)\b|\bnext (?:time|one|set)\b|\bsoon\b|\bfree\b"
    r"|\bgifts?\b|no charge|\bprice"
    r"|\b(?:bucks?|dollars?|cents?|quid|euros?|pounds?|money|cash|cheap|costs?|pay|paid"
    r"|spen[dt])\b|\bworth every\b"
    # The rules forbid her a number, so an amount with no currency on it goes too.
    r"|\b(?:(?:four|five|six|seven|eight|nine)(?:teen)?|ten|eleven|twelve|thirteen|fifteen"
    r"|eighteen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|grand)\b"
    r"|\btips?\b|\bclips?\b|\bvids?\b|\bsets\b|\bcustoms?\b|http|[#—–]"
    r"|\bjust (?:took|made|filmed|shot|recorded)\b"
    r"|\b(?:made|took|filmed|shot|recorded) (?:this|these|it|them)\b"
    r"|\bno(?:body| ?one) else\b|\bfirst (?:one|person|guy|man) to\b"
    r"|\bnever (?:show(?:ed|n)|sent|posted)\b|\bthank|\bwarn(?:ed)? (?:u|ya|you)\b"
    # Where in the set something is: MEDIA has no order she could know.
    r"|\b(?:first|second|third|fourth|fifth|last|final) (?:one|part|bit|few|two)\b"
    r"|\b(?:at|by|near) the end\b|\bmiddle\b|\bhalf ?way\b", re.I)

# What she can be wearing: one vocabulary for the claims and the descriptions. Only a
# garment counts as worn: "her clothes piled beside her" is nothing she has on.
_GARMENTS = (_UNDER + "|" + _BRA + r"|\b(?:shirts?|jeans|shorts|skirts?|dress(?:es)?|leggings|tights"
             r"|pants|lingerie|bikinis?|swimsuits?|bodysuits?|robes?|hoodies?|stockings|pantyhose"
             r"|fishnets?)\b")
_ANY_GARMENT = _GARMENTS + r"|\b(?:tops?|clothes|clothing)\b"

# "nude" is also a colour.
_WORN = (r"(?:[- ]\w+){0,2}[- ](?:colou?r\w*|tones?|toned|shades?|tops?|heels|shoes|nails|lip\w*"
         r"|polish|outfit|" + _GARMENTS + r")\b")
_THERE = (r"(?:(?:my|her|his|the) )?(?:\w+ )?(?:pussy|clit\w*|vagina|vulva|labia|genitals?"
          r"|crotch|groin|cock|penis|dick|panties|underwear|thong)\b")

# The descriptions say what is NOT there as well ("she is not touching herself"), so
# that part of the sentence is evidence of nothing. "no bra" is evidence, of skin.
_ABSENT = re.compile(
    r"(?:\b(?:no|not|never|without|neither|nor)\b|n't\b)"
    r"(?:(?P<garment> (?:a |any )?(?:" + _ANY_GARMENT + r")(?: (?:or|nor) (?:a |any )?(?:" + _ANY_GARMENT
    + r"))?)|[^.;\n]*)", re.I)

# Skin that is shown. One missing garment ("a dress with no bra") is not this.
_NUDE = (r"(?<!non[- ])(?<!semi[- ])(?<!almost )(?<!nearly )(?<!implied )(?<!partially )(?<!half[- ])"
         r"\b(?:" + _UNDRESSED + r"|nude(?!" + _WORN + r"))\b"
         r"|\b(?:" + _SHOWN + r") (?:" + _PARTS + "|" + _BODY + r")\b"
         r"|\b(?:" + _PARTS + r") (?:are |is )?(?:" + _SHOWN + r")\b"
         r"|" + _NOTHING_ON)

# (said in the line, has to be in the descriptions, may not be worn in them).
# "Topless, in panties and jeans" is shown skin, and still not "no panties".
_ACTS = tuple((re.compile(said, re.I), re.compile(shown, re.I), worn and re.compile(worn, re.I))
              for said, shown, worn in (
    (r"\b(?:toys?|dildo|vibrator|vibe)\b", r"\btoys?\b|dildo|vibrat|\bplug\b", None),
    (r"\b(?:naked|nude|topless|bare)\b", _NUDE, None),
    (r"\b(?:(?:fully|completely|totally|all) (?:naked|nude)|nothin[g']? (?:on|left)"
     r"|(?:every|it)thing off|no clothes)\b", _NUDE, _GARMENTS),
    (r"\bnothin[g']? under\w*", _NUDE, _UNDER + "|" + _BRA),
    (r"\bno " + _UNDER, _NUDE + r"|\b(?:no|without(?: any)?) " + _UNDER, _UNDER),
    (r"\bno " + _BRA, _NUDE + r"|\b(?:no|without(?: a)?) " + _BRA, _BRA),
    (r"\b(?:finger(?:s|ing)?|rubbing|touch(?:ing)? my ?self|playing with my ?self)\b",
     r"\bfingering|masturbat|\b(?:touch|rub)\w* (?:(?:my|her|him) ?self|" + _THERE + r")"
     r"|\b(?:fingers?|hands?) (?:(?:is|are) )?(?:\w+ )?"
     r"(?:(?:in|inside|into|down) " + _THERE + r"|between (?:(?:my|her|his|the) )?(?:legs|thighs)\b)", None),
    (r"\bsee (?:it all|everythin[g']?|all of (?:me|it))\b",
     r"\b(?:naked|nude|topless|bare|exposed|explicit|masturbat\w*|fingering|toys?|dildo)\b"
     r"|\btouching (?:her|him|my) ?self\b|" + _THERE, None),
    (r"\bsquirt", r"squirt", None),
    (r"\banal\b|\bass ?hole\b", r"\banal\b|\banus\b", None),
    (r"\b(?:i(?:'?m| was| am)? (?:gonna |about to |almost )?cum(?:ming)?|i came|me cum(?:ming)?)\b",
     r"\bcum(?:ming|shot)?\b|orgasm|climax|squirt", None),
    (r"\b(?:riding|fucking|sucking|blowjob|bj)\b",
     r"\briding\b|\bsex\b|penetrat|intercourse|\boral\b|\bsucking\b|blowjob|dildo", None),
    (r"\b(?:rewind|replay|press(?:ed|ing)? play|pause[ds]?)\b", r"\bvids?\b|\bvideo", None),
    (r"\bmoan\w*|\bhear(?:d|ing)? (?:me|my)\b", r"\bmoan|\baudio\b|\bvoice\b", None),
))

# One angle a line, drawn from the media, so two packs in a row do not read as one
# sentence with the nouns swapped.
_PACK_SHAPES = (
    "ONE text. The hot thing and your tease in the same breath.",
    "TWO texts. The hot thing, then your own honest reaction to it.",
    "TWO texts. The hot thing, then what you know it will do to him.",
    "TWO tiny texts, the way you type when you are shy about what you just sent.",
    "ONE or TWO texts. Act innocent about it, like it is no big deal.",
)
_AFTER_SHAPES = (
    "Ask which part of it got him.",
    "Bet that you know which part he went back to.",
    "Ask for one emoji that says how he is doing now.",
    "Tease him for going quiet after opening it.",
    "Give him two things from it and make him pick one.",
    "Ask where he was when he opened it.",
    "Go back to something he said earlier in the chat, now that he has seen it.",
)

_RULES = (
    "Rules: lowercase phone texting, plain words. It must fit "
    "only this chat and this media: a line you could send to anyone is wrong. Say only "
    "what MEDIA shows: every object, place, outfit, move or body part you name has to be "
    "written there, so no added weather, water, glass, sounds or story, and never say "
    "where in the set it is (you do not know the order): never first one, second one, last "
    "one, at first, by the end or at the end. What MEDIA shows is on you, never "
    "on him: it is your leggings, not his. If it is a different thing than he talked about, do not pretend it is the same. No "
    "number, no price, no words like pic, photo, video, clip or set. Never say you "
    "unlocked, made or took it for him, that he is the only one, or that it is free. "
    "Never hint that there is more, another part or a next time. Do not repeat his "
    "words back to him. No name and no pet name. Start and end it differently from "
    "every line in ALREADY SENT.")

_TASKS = {
    "pack": (
        "You just sent him a locked message. Its first line is written: it says how many and "
        "the theme. Now you text him about it, 1 or 2 short texts, 20 words at most in all.\n"
        "Pick the ONE hottest true thing in MEDIA and say it plainly and dirty, so he sees it "
        "in his head, mixed with how you feel or what it does to him. Never a list of what is "
        "in it, and never the same thing the first line says. As dirty as MEDIA is, no "
        "dirtier: unless it says naked, nude or bare, your clothes stay on.\n"
        "If his last messages give you something to play on (where he is, what he is doing, "
        "that he is alone, that he teased you), make it your answer to THAT. If not, do not "
        "force it. FAN lines are his life, not yours: he is the one at work or home alone, "
        "and never make up what you are doing right now. Never say you are typing, sending "
        "or filming this.\n"
        "Do not order him to find, check, watch or look for something, and do not explain or "
        "sell. It has to sound like you typed it with one thumb, a bit messy, not written.\n",
        "How it should sound (never copy these, they are other sets):\n"
        "[\"robe open, stockings on.. thats the whole outfit\", \"be nice\"]\n"
        "he is bored at work: [\"ok dont open this at ur desk then\", \"im bent over mine n "
        "that dress is not doin its job\"]\n"
        "[\"why did i keep the heels on lol\", \"hand in my panties n heels on, who does "
        "that\"]\n"
        "[\"one strap down n that look on my face.. yeah i knew exactly what i was doin\"]\n"
        "[\"the towel covers like.. nothing\", \"from behind its worse\"]\n"),
    "after": (
        "He paid for a locked message a few minutes ago and opened it. MEDIA is what he "
        "saw. Write the short text you send him now. It is not a thank you and not an "
        "offer. It asks him for something tiny he can answer in one word. ONE line, 4 to 18 "
        "words.\n",
        "How it should feel (never copy these): \"so.. bed or the mirror, which one got "
        "u\" / \"u went quiet, should i be worried lol\" / \"be honest did u look "
        "twice\".\n"),
}


def _words(text: str) -> list[str]:
    return re.findall(r"[^\W_]+", str(text or "").lower().replace("'", ""))


def _ending(text: str) -> tuple[str, ...]:
    return tuple(_words(text)[-3:])


def _opening(text: str) -> tuple[str, ...]:
    return tuple(_words(text)[:2])


def _quotes_him(line: str, his: list[str]) -> bool:
    mine = _words(line)
    grams = {tuple(mine[i:i + 4]) for i in range(len(mine) - 3)}
    return any(tuple(w[i:i + 4]) in grams for w in map(_words, his)
               for i in range(len(w) - 3))


def usable(text: str | None, *, shown: str, sent: list[str] = (),
           his: list[str] = ()) -> str:
    """The model's line, or "" when it may not go out as written."""
    said = [" ".join(x.split()) for x in str(text or "").strip().strip('"“”').split("\n")]
    line = " ".join(x for x in said if x)
    n = len(_words(line))
    if (not 2 <= n <= _MAX_WORDS or len(line) > _MAX_CHARS or not voice_line_ok(line)
            or _BAN.search(line) or scan_offplatform(line)):
        return ""
    there_is = _ABSENT.sub(lambda m: m[0] if m["garment"] else "", shown)
    worn = _ABSENT.sub("", shown)
    if any(said.search(line) and (not there.search(there_is) or (on and on.search(worn)))
           for said, there, on in _ACTS):
        return ""
    if (_ending(line) in {_ending(x) for x in sent}
            or _opening(line) in {_opening(x) for x in sent} or _quotes_him(line, his)):
        return ""
    return "\n".join(x for x in said if x)


async def _already_sent(account_id: str, fan_id: int, task: str) -> list[str]:
    """His last out-lines, then what the account's last packs said to anyone."""
    base = select(Message.body).where(
        Message.account_id == str(account_id), Message.direction == "out",
        Message.body != "").order_by(Message.created_at.desc())
    async with get_session() as s:
        rows = list((await s.execute(
            base.where(Message.fan_id == int(fan_id)).limit(8))).scalars())
        if task == "pack":
            rows += (await s.execute(base.where(
                Message.automation_kind == "pack_send",
                func.coalesce(Message.price_cents, 0) == 0).limit(12))).scalars()
    return list(dict.fromkeys(map(_her_line, rows)))


def _her_line(body: str) -> str:
    """All but the first line: on a pack that one is the count, never her words."""
    said = [strip_html(x) for x in re.split(r"<br\s*/?>|</p>|\n", body)]
    said = [" ".join(x.split()) for x in said if x]
    return " ".join(said[1:] or said)[:_MAX_CHARS]


# Each line is its own send, so the cap is counted after a text is split.
_BUBBLES = {"pack": 2, "after": 1}


def _shaped(got, task: str) -> str:
    """The texts the task asked for, one a line, or "" when the JSON is another shape."""
    items = got[:_BUBBLES[task]] if task == "pack" and isinstance(got, list) else [got]
    lines = [plain_line(x) for x in items]
    one_each = all(lines) and not any("\n" in x.strip() for x in items)  # a newline is 2 texts
    return "\n".join(lines) if one_each else ""


async def _write(task: str, account_id: str, fan_id: int, media_ids: list[int],
                 claim: str = "") -> str:
    described = await content_resolver._descriptions(str(account_id), list(media_ids))
    if not described:
        return ""
    voice = await load_voice_blocks(str(account_id))
    him = str(voice.voice or "").strip().lower() == "him"
    lines = await _thread_lines(str(account_id), int(fan_id), _THREAD_TAIL, voice.voice)
    sent = await _already_sent(account_id, fan_id, task)
    seed = zlib.crc32(f"{fan_id}:{min(media_ids)}:{len(media_ids)}".encode())
    shapes = _PACK_SHAPES if task == "pack" else _AFTER_SHAPES
    emoji = (not him and bool(seed // 7 % 2)
             and not await load_strip_emojis(str(account_id)))
    shown = list(dict.fromkeys(text for _, text in described))
    painful = (voice.painful_texting
               if await load_painful_texting_flag(str(account_id)) else "")
    job, feel = _TASKS[task]
    system = (
        f"You are a {'man' if him else 'woman'} on OnlyFans texting ONE fan. {job}"
        f"This time: {shapes[seed % len(shapes)]}\n{_RULES} "
        + ("One emoji if it fits, not 🙈 or 😏.\n" if emoji else "No emoji.\n") + feel
        + (f"HOW YOU TEXT:\n{painful}\n" if painful else "")
        + ('Reply as JSON: {"texts": ["...", "..."]}.' if task == "pack"
           else 'Reply as JSON: {"line": "..."}.'))
    user = ((f"FIRST LINE OF THE LOCKED MESSAGE: {claim}\n" if claim else "")
            + "MEDIA:\n" + "\n".join(f"- {t}" for t in shown[:8])
            + "\nCHAT:\n" + "\n".join(lines)
            + "\nALREADY SENT:\n" + "\n".join(f"- {x}" for x in sent))
    his = [x.partition(": ")[2] for x in lines if x.startswith("FAN")]
    model = await resolve_model(str(account_id), "content_resolver")
    banned, mode = await load_banned_words(str(account_id))
    for _ in range(_TRIES):
        res = await llm_client.chat(
            model=model,
            messages=[{"role": "system", "content": system},
                      {"role": "user", "content": user}],
            purpose=PURPOSE, account_id=str(account_id), fan_id=int(fan_id),
            response_format={"type": "json_object"}, temperature=0.9)
        said = res.parsed if isinstance(res.parsed, dict) else {}
        raw = _shaped(said.get("texts" if task == "pack" else "line"), task)
        line = usable(raw if emoji else strip_emojis(raw),
                      shown="\n".join([claim, *shown]), sent=sent, his=his)
        if line.count("\n") >= _BUBBLES[task]:
            line = ""
        said = filter_banned([line], banned, mode)[0]
        if line and said:
            return apply_word_restriction(said[0])
        log.info("sale line dropped task=%s account=%s fan=%s: %r", task,
                 account_id, fan_id, raw[:160])
    return ""


async def _or_nothing(line, task: str) -> str:
    try:
        return await asyncio.wait_for(line, _TIMEOUT_S)
    except Exception:  # noqa: BLE001 — the old wording is the floor, never silence
        log.warning("sale line failed task=%s", task, exc_info=True)
        return ""


async def for_pack(plan) -> str:
    """Her 1 or 2 texts right after a decided `PackPlan`, one a line."""
    return await _or_nothing(_for_pack(plan), "pack")


async def _for_pack(plan) -> str:
    return await _write("pack", plan.account_id, plan.fan_id, plan.media, plan.claim.text)


async def after_buy(account_id: str, fan_id: int, message_id: int | None) -> str:
    """The free line after he opened `message_id`. "" when nothing in it is described."""
    return await _or_nothing(_after_buy(account_id, fan_id, message_id), "after")


async def _after_buy(account_id: str, fan_id: int, message_id: int | None) -> str:
    if (message_id is None
            or await load_account_language(str(account_id)) not in PACK_LANGUAGES):
        return ""
    async with get_session() as s:
        ids = list((await s.execute(select(VaultSend.media_id).where(
            VaultSend.account_id == str(account_id), VaultSend.fan_id == int(fan_id),
            VaultSend.message_id == int(message_id)))).scalars())
        if not ids:
            msg = await s.get(Message, (str(account_id), int(fan_id), int(message_id)))
            ids = load_json(msg.media_ids, []) if msg is not None else []
    ids = [int(m) for m in ids if str(m).isdigit()]
    return await _write("after", account_id, fan_id, ids) if ids else ""
